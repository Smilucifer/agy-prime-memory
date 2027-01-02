import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CoreStore } from '../src/core-store.mjs';
import { registerProject } from '../src/project-registry.mjs';
import { freeze, snapshot, transfer, restore } from '../src/core-recovery.mjs';
import { __internal as supervisor } from '../scripts/supervise.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const write = (p, obj) => fs.writeFileSync(p, JSON.stringify(obj));
function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'pm-phase1-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const dir = path.join(root, 'library');
  const cfg = { kernel: 'independent', memoryDir: dir, excludedWorkspaces: [] };
  const plan = {
    root: path.join(root, 'workspace'), profile_id: 'demo', workspace_id: 'sample',
    controller_id: 'desktop', writers_stopped: true, legacy_reconciled: true,
    rights: ['read', 'archive', 'learn', 'restrict', 'transfer'],
    permissions: { archive: true, learn: true, search: true, recall: true, history_read: true },
  };
  fs.mkdirSync(plan.root);
  const config = path.join(root, 'config.json');
  const input = path.join(root, 'plan.json');
  const grant = path.join(root, 'grant.json');
  write(config, cfg);
  write(input, plan);
  function cli(action, target = dir, cwd = repo) {
    const args = ['--no-warnings', 'scripts/project.mjs', action, target];
    if (action === 'bind') args.push(input, grant);
    const r = spawnSync(process.execPath, args, { cwd, windowsHide: true, encoding: 'utf8', timeout: 8000,
      env: { ...process.env, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
        PLUGIN_DATA: path.join(root, 'data'), PLUGIN_ROOT: cwd, DSH_HOME: path.join(root, 'no-legacy'),
        AGY_PRIME_MEMORY_CONFIG: config } });
    assert.ifError(r.error);
    assert.ok([0, 1].includes(r.status));
    return { code: r.status, ...JSON.parse(r.status ? r.stderr : r.stdout) };
  }
  return { root, dir, cfg, config, plan, grant, cli };
}

test('unmarked format 1 never becomes a lab via bind, config flags, API, or init over existing data', t => {
  const { dir, cfg, plan, grant, cli, config } = fixture(t);
  const regular = new CoreStore(dir);
  const previous = regular.identity();
  const key = regular.grant('secondbrain');
  const fake = { ...cfg, projectLab: true, createProjectLab: true };
  assert.throws(() => registerProject(regular, plan, fake), /project_lab_required/);
  regular.close();
  write(config, fake);
  const file = path.join(dir, 'prime.sqlite');
  const before = fs.readFileSync(file);
  assert.equal(cli('init-lab').error, 'target_exists');
  assert.equal(cli('bind').error, 'project_lab_required');
  assert.throws(() => new CoreStore(dir, { createProjectLab: true }));
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.existsSync(grant), false);
  assert.equal(fs.existsSync(path.join(dir, 'project-checkpoint.json')), false);
  const reopened = new CoreStore(dir);
  try {
    assert.deepEqual(reopened.identity(), previous);
    assert.equal(reopened.authorize(key.token).grant_id, key.grant_id);
    assert.equal(reopened.one('PRAGMA user_version').user_version, 1);
    assert.equal(reopened.one("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'j1_%'").n, 0);
    assert.equal(freeze(reopened).proof.frozen, true);
  } finally { reopened.close(); }
});

test('only fresh explicit labs can bind; schema 2 survives restart and rejects single-library rollback', async t => {
  const { dir, cli, grant, root } = fixture(t);
  const packed = path.join(root, 'runtime');
  const run = spawnSync(process.execPath, ['scripts/pack-core.mjs', packed], { cwd: repo, windowsHide: true });
  assert.equal(run.status, 0);
  for (const p of ['scripts/supervise.mjs','scripts/Start-PrimeMemory.ps1','src/project-lab.mjs',
    'scripts/project-recovery.mjs','docs/managed-libraries.md','docs/project-wire.md']) {
    assert.ok(fs.statSync(path.join(packed,p)).isFile());
  }
  const created = cli('init-lab', dir, packed);
  assert.equal(created.initialized, true);
  assert.equal(cli('init-lab', dir, packed).error, 'target_exists');
  assert.equal(cli('bind', dir, packed).code, 0);
  assert.ok(fs.existsSync(grant));
  if (process.env.PM_TEST_PREVIOUS) {
    const previous = path.resolve(process.env.PM_TEST_PREVIOUS, 'src', 'core-store.mjs');
    const { CoreStore: Previous } = await import(pathToFileURL(previous).href);
    const file = path.join(dir, 'prime.sqlite');
    const before = fs.readFileSync(file);
    for (const options of [{}, { maintenance: true }]) {
      assert.throws(() => new Previous(dir, options), /unknown_library_format/);
    }
    assert.deepEqual(fs.readFileSync(file), before);
  }
  const opened = new CoreStore(dir);
  try {
    assert.equal(opened.one('PRAGMA user_version').user_version, 2);
    assert.equal(opened.identity().library_id, created.library_id);
    assert.equal(opened.one('SELECT count(*) n FROM j1_scopes').n, 1);
    assert.throws(() => freeze(opened), /project_recovery_requires_host/);
    const role = path.join(root, 'primary');
    assert.throws(() => snapshot(opened, role), /project_lab_required/);
    assert.equal(fs.existsSync(role), false);
    const backup = path.join(root, 'backup');
    snapshot(opened, backup);
    assert.throws(() => restore(backup, role), /project_recovery_requires_host/);
    assert.equal(fs.existsSync(role), false);
  } finally { opened.close(); }
  assert.throws(() => new CoreStore(dir, { maintenance: true }), /project_recovery_requires_host/);
  fs.renameSync(path.join(dir, 'project-checkpoint.json'), path.join(root, 'detached'));
  assert.throws(() => new CoreStore(dir), /project_checkpoint_mismatch/);
});

test('lab access is bound to real directory, generation and library, including kernel callers', t => {
  const { root, dir, cfg, plan, cli, grant } = fixture(t);
  const db = new CoreStore(dir, { createProjectLab: true });
  try {
    for (const key of ['generation','library_id','directory']) {
      const original = db.meta(key);
      db.set(key, 'other');
      assert.throws(() => registerProject(db, plan, cfg), /project_lab_required/);
      db.set(key, original);
    }
    for (const patch of [{ libraryBinding: db.identity() },{ managedConfig: 'primary.json' },
      { memoryDir: path.join(root, 'other') }]) {
      assert.throws(() => registerProject(db, plan, { ...cfg, ...patch }), /project_lab_required/);
    }
    assert.equal(db.one('PRAGMA user_version').user_version, 1);
  } finally { db.close(); }
  for (const f of [path.join(dir, 'migration.json'), path.join(root, 'identities.json'),
                   path.join(root, 'paused'), path.join(root, 'personal.json')]) {
    write(f, {});
    assert.equal(cli('bind').error, 'project_lab_required');
    fs.unlinkSync(f);
  }
  assert.equal(fs.existsSync(grant), false);
});

test('managed preflights reject even a format 1 lab with an apparently matching manifest', t => {
  const { dir } = fixture(t);
  const db = new CoreStore(dir, { createProjectLab: true });
  const identity = db.identity();
  const canonicalMemoryDir = db.dir;
  db.close();
  write(path.join(dir, 'migration.json'), { phase: 'active', ...identity });
  assert.throws(() => new CoreStore(dir, { libraryBinding: identity }), /unknown_library_format/);
  const check = supervisor.verifyOfflineDbIdentity({
    memoryDir: dir, canonicalMemoryDir, libraryBinding: identity, dbPath: path.join(dir, 'prime.sqlite')
  }, { allowWalRecovery: true });
  assert.equal(check.reason, 'unknown_library_format');
});

test('no lab provisioning inside either role, plugin storage or supervised roots, including a parent alias', t => {
  const { root, cli, cfg, config } = fixture(t);
  const pair = path.join(root, 'pair');
  fs.mkdirSync(pair);
  write(path.join(pair, 'identities.json'), {});
  const link = path.join(root,'pair-link');
  fs.symlinkSync(pair, link, process.platform === 'win32' ? 'junction' : 'dir');
  for (const p of ['primary','personal','pair/extra','pair-link/extra','PrimeMemory/shadow',
      '.gemini/antigravity/plugin_data/other/library']) {
    const target = path.resolve(root,p);
    fs.mkdirSync(path.dirname(target), {recursive:true});
    write(config, { ...cfg, memoryDir: target });
    assert.equal(cli('init-lab', target).error, 'project_lab_required');
    assert.equal(fs.existsSync(target), false);
  }
});

test('initialization requires an explicit independent config outside plugin data', t => {
  const { root, dir, cfg, config, cli } = fixture(t);
  fs.mkdirSync(path.join(root,'data'));
  const fallback = path.join(root, 'data', 'memory');
  for (const [settings, target] of [
    [{ kernel: 'independent' }, fallback],
    [{ memoryDir: dir }, dir],
    [{ ...cfg, memoryDir: fallback }, fallback],
    [{ ...cfg, memoryDir: './relative-library' }, dir],
  ]) {
    write(config, settings);
    assert.equal(cli('init-lab', target).error, 'project_lab_required');
    assert.equal(fs.existsSync(target), false);
  }
});

test('a v1 clone does not inherit the original lab permission', t => {
  const { root, dir, cfg, config, cli, grant } = fixture(t);
  const clone = path.join(root, 'copy');
  const db = new CoreStore(dir, { createProjectLab: true });
  try { transfer(db, clone, 'clone'); } finally { db.close(); }
  write(config, { ...cfg, memoryDir: clone });
  assert.equal(cli('bind', clone).error, 'project_lab_required');
  assert.equal(fs.existsSync(grant), false);
  write(config, cfg);
  assert.equal(cli('bind', dir).code, 0);
});
