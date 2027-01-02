import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  FORBIDDEN_DISTRIBUTION_ENTRIES,
  getDistributionFiles,
  packCore,
} from '../scripts/pack-core.mjs';
import { __internal as supervisorInternal } from '../scripts/supervise.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walkFiles(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    const full = path.join(base, entry.name);
    if (entry.isDirectory()) {
      walkFiles(dir, full, out);
    } else {
      out.push(path.relative(dir, full).replace(/\\/g, '/'));
    }
  }
  return out.sort();
}

function makeSandboxEnv(root, pluginDir, extra = {}) {
  const homeDir = path.join(root, 'home');
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  const env = { ...process.env };
  const clear =
    /^(PLUGIN_DATA|PLUGIN_ROOT|HOME|USERPROFILE|LOCALAPPDATA|AGY_PRIME_MEMORY_CONFIG|DSH_HOME|NODE_PATH|PRIME_MEMORY_BYPASS|AGY_PRIME_MEMORY_STANDALONE|AGY_PRIME_MEMORY_USE_DAEMON)$/i;
  for (const key of Object.keys(env)) {
    if (clear.test(key)) delete env[key];
  }
  return {
    ...env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    LOCALAPPDATA: localAppData,
    PLUGIN_DATA: path.join(root, 'plugin-data'),
    PLUGIN_ROOT: pluginDir,
    DSH_HOME: path.join(root, 'dsh-decoy'),
    NODE_PATH: '',
    PRIME_MEMORY_BYPASS: '0',
    ...extra,
  };
}

function plantLegacyDecoys(root, env) {
  const marker = path.join(root, 'poison-decoy-triggered.marker');
  const poisonSource = `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)}, 'triggered', 'utf8');\nthrow new Error('POISON_LEGACY_PACKAGE_LOADED');\n`;

  const targets = [
    path.join(env.DSH_HOME, 'profiles', 'desktop', 'node_modules', 'dsh-prime-memory', 'dist', 'index.js'),
    path.join(env.PLUGIN_DATA, 'runtime', 'node_modules', 'dsh-prime-memory', 'dist', 'index.js'),
    path.join(env.HOME, '.dsh', 'node_modules', 'dsh-prime-memory', 'dist', 'index.js'),
  ];
  for (const file of targets) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, poisonSource, 'utf8');
  }

  for (const memDir of [path.join(env.DSH_HOME, 'memory'), path.join(env.HOME, '.dsh', 'memory')]) {
    fs.mkdirSync(path.join(memDir, 'records'), { recursive: true });
    fs.writeFileSync(path.join(memDir, 'memory.db'), 'legacy-sqlite-decoy', 'utf8');
  }

  return marker;
}

async function startHttpDaemon(args, cwd, env, descriptorPath, timeoutMs = 10_000) {
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && child.exitCode === null) {
    if (fs.existsSync(descriptorPath)) {
      try {
        const desc = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'));
        if (desc.pid === child.pid && desc.ready === true) {
          return { child, desc };
        }
      } catch {
        // descriptor still being written
      }
    }
    await wait(30);
  }

  if (child.exitCode === null && !child.signalCode) {
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }
  throw new Error(`Daemon failed to become ready (${args.join(' ')}): ${stderr}`);
}

async function stopChild(child) {
  if (child && child.exitCode === null && !child.signalCode) {
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }
}

test('package.json files allowlist, scripts, and pack-core manifest stay strictly independent', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-dist-manifest-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));

  assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0, 'package.json must define an explicit files allowlist');
  assert.equal(
    pkg.files.some((entry) => /[*?\[]/.test(entry)),
    false,
    'package.json files must enumerate exact paths with no wildcards',
  );
  assert.ok(pkg.files.includes('src/host-contract.mjs'), 'package.json files must include src/host-contract.mjs');
  assert.ok(pkg.files.includes('src/esm-shim-register.mjs'), 'package.json files must include src/esm-shim-register.mjs');
  for (const soulMod of [
    'src/soul/compiler.mjs',
    'src/soul/manager.mjs',
    'src/soul/market.mjs',
    'src/soul/store.mjs',
    'src/soul/yaml-md.mjs',
  ]) {
    assert.ok(pkg.files.includes(soulMod), `package.json files must explicitly list ${soulMod}`);
  }

  const manifestFiles = getDistributionFiles(REPO_ROOT);
  assert.deepEqual([...pkg.files].sort(), [...manifestFiles].sort());

  for (const forbidden of FORBIDDEN_DISTRIBUTION_ENTRIES) {
    assert.equal(
      pkg.files.some((entry) => entry === forbidden || entry.startsWith(`${forbidden}/`)),
      false,
      `package.json files must not include ${forbidden}`,
    );
  }

  for (const archivedScript of [
    'migrate',
    'test:migration',
    'test:legacy',
    'test:app',
    'test:sessions',
    'test:external',
    'test:singleton',
    'test:lifecycle',
  ]) {
    assert.equal(Object.hasOwn(pkg.scripts, archivedScript), false, `archived script ${archivedScript} must not remain in root package.json`);
  }

  for (const keptScript of [
    'setup',
    'core',
    'supervise',
    'project',
    'project:recovery',
    'pack:core',
    'test',
    'test:core',
    'test:operations',
    'test:project',
    'test:joint-recovery',
    'test:soul',
    'test:hosts',
    'test:phase2',
  ]) {
    assert.equal(typeof pkg.scripts[keptScript], 'string', `missing required script ${keptScript}`);
  }

  assert.match(pkg.scripts.test, /--test-concurrency=2/);
  assert.match(pkg.scripts.test, /verify-independent-config\.mjs/);
  assert.match(pkg.scripts.test, /verify-host-contract\.mjs/);
  assert.match(pkg.scripts.test, /verify-distribution\.mjs/);
  assert.doesNotMatch(pkg.scripts.test, /verify-hosts\.mjs/);
  assert.doesNotMatch(pkg.scripts.test, /verify-soul\.mjs/);
  assert.equal(pkg.scripts['test:phase2'], 'npm run test:core && npm run test:hosts');

  const packedDir = path.join(root, 'packed');
  packCore(packedDir, REPO_ROOT);

  const actualPacked = walkFiles(packedDir);
  assert.deepEqual(actualPacked, [...manifestFiles, 'package.json'].sort());
  assert.equal(fs.existsSync(path.join(packedDir, 'node_modules')), false);

  // Verify accidental private/unlisted files (even under src/soul/) are never packed.
  const stagedRepo = path.join(root, 'staged-repo');
  for (const rel of [...manifestFiles, 'package.json']) {
    const dest = path.join(stagedRepo, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, rel), dest);
  }
  const accidentalPrivateFiles = [
    'src/soul/private-unlisted.mjs',
    'src/private-notes.mjs',
    'config.json',
    '.env',
    'souls/personal-card.md',
    'archive/dsh/legacy.mjs',
    'test/private.mjs',
  ];
  for (const rel of accidentalPrivateFiles) {
    const dest = path.join(stagedRepo, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, 'private-do-not-ship\n', 'utf8');
  }
  const packedFromStaged = path.join(root, 'packed-from-staged');
  packCore(packedFromStaged, stagedRepo);
  const actualFromStaged = walkFiles(packedFromStaged);
  assert.deepEqual(actualFromStaged, [...manifestFiles, 'package.json'].sort());
  for (const rel of accidentalPrivateFiles) {
    assert.equal(fs.existsSync(path.join(packedFromStaged, rel)), false, `unlisted file must not be packed: ${rel}`);
  }

  const packedPkg = JSON.parse(fs.readFileSync(path.join(packedDir, 'package.json'), 'utf8'));
  assert.equal(packedPkg.primeIndependent, true);
  assert.equal(packedPkg.dependencies, undefined);
  assert.equal(packedPkg.devDependencies, undefined);
  assert.equal(packedPkg.scripts.postinstall, undefined);
  assert.equal(packedPkg.scripts.install, undefined);
});

test('source and packed distribution run without node_modules, ignore poisoned DSH decoys, and perform no auto-install', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-dist-nodeps-'));
  let child = null;
  t.after(async () => {
    await stopChild(child);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const packedDir = path.join(root, 'packed');
  packCore(packedDir, REPO_ROOT);

  // Check source setup with poisoned DSH_HOME decoys.
  const srcEnv = makeSandboxEnv(root, REPO_ROOT);
  const decoyMarker = plantLegacyDecoys(root, srcEnv);
  const srcSetupOut = execFileSync(process.execPath, ['scripts/setup.mjs'], {
    cwd: REPO_ROOT,
    env: srcEnv,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });
  assert.match(srcSetupOut, /Independent kernel ready/i);
  assert.match(srcSetupOut, /No downloads/i);
  assert.equal(fs.existsSync(decoyMarker), false);

  // Check packed distribution setup + runtime with zero node_modules and poisoned decoys.
  const memDir = path.join(root, 'indep-lib');
  const cfgPath = path.join(root, 'indep-config.json');
  fs.writeFileSync(cfgPath, `${JSON.stringify({ kernel: 'independent', memoryDir: memDir })}\n`, 'utf8');

  const packedEnv = makeSandboxEnv(root, packedDir, {
    PLUGIN_DATA: path.join(root, 'packed-data'),
    AGY_PRIME_MEMORY_CONFIG: cfgPath,
  });

  const packedSetupOut = execFileSync(process.execPath, ['scripts/setup.mjs'], {
    cwd: packedDir,
    env: packedEnv,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });
  assert.match(packedSetupOut, /Independent kernel ready/i);
  assert.equal(fs.existsSync(path.join(packedDir, 'node_modules')), false);
  assert.equal(fs.existsSync(path.join(packedEnv.PLUGIN_DATA, 'runtime')), false);

  const descriptorPath = path.join(memDir, 'agy-prime-memory-daemon.json');
  const started = await startHttpDaemon(['src/boot.mjs', '--http-only'], packedDir, packedEnv, descriptorPath);
  child = started.child;

  const selfCheckRes = await fetch(`http://127.0.0.1:${started.desc.port}/api/v1/self-check`, {
    headers: { authorization: `Bearer ${started.desc.token}` },
  });
  assert.equal(selfCheckRes.status, 200);
  const selfCheck = await selfCheckRes.json();
  assert.equal(selfCheck.kernel, 'independent');

  const ingestRes = await fetch(`http://127.0.0.1:${started.desc.port}/api/v1/ingest`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${started.desc.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      source: 'distribution-test',
      sessionId: 'sess-1',
      workspacePath: root,
      turns: [{ role: 'user', turnIndex: 1, content: '以后用 pnpm' }],
    }),
  });
  assert.equal(ingestRes.status, 200);
  const ingestBody = await ingestRes.json();
  assert.equal(ingestBody.indexedTurns, 1);

  await stopChild(child);
  child = null;

  assert.equal(fs.existsSync(decoyMarker), false, 'poisoned legacy package decoy must never be loaded');
  assert.equal(fs.existsSync(path.join(packedDir, 'node_modules')), false);
  assert.equal(fs.existsSync(path.join(packedEnv.PLUGIN_DATA, 'runtime')), false);
  assert.equal(fs.existsSync(path.join(root, 'node_modules')), false);
});

test('packed distribution rejects legacy configs without creating empty prime.sqlite databases', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-dist-reject-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

  const packedDir = path.join(root, 'packed');
  packCore(packedDir, REPO_ROOT);

  const legacyDir = path.join(root, 'existing-legacy-dir');
  fs.mkdirSync(path.join(legacyDir, 'records'), { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'memory.db'), 'legacy-db', 'utf8');

  const cases = [
    {
      name: 'legacy_kernel',
      targetDir: path.join(root, 'case-legacy-kernel'),
      cfg: { kernel: 'legacy', memoryDir: path.join(root, 'case-legacy-kernel') },
    },
    {
      name: 'dsh_memory_dir',
      targetDir: path.join(root, 'case-dsh-dir'),
      cfg: {
        kernel: 'independent',
        memoryDir: path.join(root, 'case-dsh-dir'),
        dshMemoryDir: legacyDir,
      },
    },
    {
      name: 'dsh_pkg_path',
      targetDir: path.join(root, 'case-dsh-pkg'),
      cfg: {
        kernel: 'independent',
        memoryDir: path.join(root, 'case-dsh-pkg'),
        dshPrimeMemoryPkg: path.join(root, 'fake-pkg'),
      },
    },
    {
      name: 'legacy_dir_with_memory_db',
      targetDir: legacyDir,
      cfg: { kernel: 'independent', memoryDir: legacyDir },
    },
  ];

  for (const tc of cases) {
    const cfgPath = path.join(root, `${tc.name}.json`);
    fs.writeFileSync(cfgPath, `${JSON.stringify(tc.cfg)}\n`, 'utf8');
    const env = makeSandboxEnv(root, packedDir, {
      AGY_PRIME_MEMORY_CONFIG: cfgPath,
    });
    const res = spawnSync(process.execPath, ['src/boot.mjs', '--http-only'], {
      cwd: packedDir,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    });
    assert.notEqual(res.status, 0, `${tc.name} must fail fast`);
    assert.equal(
      fs.existsSync(path.join(tc.targetDir, 'prime.sqlite')),
      false,
      `${tc.name} must not create an empty prime.sqlite`,
    );
  }
});

test('AGY legacy --import ./src/esm-shim-register.mjs compatibility works in packed distribution', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-dist-agy-shim-'));
  let child = null;
  t.after(async () => {
    await stopChild(child);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const packedDir = path.join(root, 'packed');
  packCore(packedDir, REPO_ROOT);

  const memDir = path.join(root, 'agy-lib');
  const cfgPath = path.join(root, 'agy-config.json');
  fs.writeFileSync(cfgPath, `${JSON.stringify({ kernel: 'independent', memoryDir: memDir })}\n`, 'utf8');
  const env = makeSandboxEnv(root, packedDir, {
    AGY_PRIME_MEMORY_CONFIG: cfgPath,
  });

  const noop = spawnSync(
    process.execPath,
    ['--import', './src/esm-shim-register.mjs', '-e', "console.log('shim-noop-ok')"],
    { cwd: packedDir, env, encoding: 'utf8', windowsHide: true, timeout: 5000 },
  );
  assert.equal(noop.status, 0, noop.stderr);
  assert.match(noop.stdout, /shim-noop-ok/);

  const descriptorPath = path.join(memDir, 'agy-prime-memory-daemon.json');
  const started = await startHttpDaemon(
    ['--import', './src/esm-shim-register.mjs', './src/server.mjs', '--http-only'],
    packedDir,
    env,
    descriptorPath,
  );
  child = started.child;

  const res = await fetch(`http://127.0.0.1:${started.desc.port}/api/v1/self-check`, {
    headers: { authorization: `Bearer ${started.desc.token}` },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.kernel, 'independent');

  await stopChild(child);
  child = null;
});

test('J1 experimental project lab stays isolated from format-1 libraries and supervise strips DSH_HOME', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-dist-j1-sup-'));
  let child = null;
  t.after(async () => {
    await stopChild(child);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const packedDir = path.join(root, 'packed');
  packCore(packedDir, REPO_ROOT);

  // 1) Create a standard format-1 library via packed distribution.
  const normalDir = path.join(root, 'normal-lib');
  const normalCfg = path.join(root, 'normal-config.json');
  fs.writeFileSync(normalCfg, `${JSON.stringify({ kernel: 'independent', memoryDir: normalDir })}\n`, 'utf8');
  const normalEnv = makeSandboxEnv(root, packedDir, {
    AGY_PRIME_MEMORY_CONFIG: normalCfg,
  });

  const descriptorPath = path.join(normalDir, 'agy-prime-memory-daemon.json');
  const started = await startHttpDaemon(['src/boot.mjs', '--http-only'], packedDir, normalEnv, descriptorPath);
  child = started.child;
  await stopChild(child);
  child = null;

  // Attempt J1 project bind/init-lab against the normal format-1 library -> must be rejected.
  const projectWs = path.join(root, 'workspace');
  fs.mkdirSync(projectWs, { recursive: true });
  const planPath = path.join(root, 'project-plan.json');
  fs.writeFileSync(
    planPath,
    `${JSON.stringify({
      root: projectWs,
      profile_id: 'dist-demo',
      workspace_id: 'dist-sample',
      controller_id: 'desktop',
      writers_stopped: true,
      legacy_reconciled: true,
      rights: ['read', 'archive', 'learn', 'restrict', 'transfer'],
      permissions: { archive: true, learn: true, search: true, recall: true, history_read: true },
    })}\n`,
    'utf8',
  );
  const normalGrant = path.join(root, 'normal-grant.json');

  const rejectInitOverNormal = spawnSync(
    process.execPath,
    ['scripts/project.mjs', 'init-lab', normalDir],
    { cwd: packedDir, env: normalEnv, encoding: 'utf8', windowsHide: true, timeout: 8000 },
  );
  assert.notEqual(rejectInitOverNormal.status, 0, 'format-1 library must reject init-lab');

  const rejectNormalBind = spawnSync(
    process.execPath,
    ['scripts/project.mjs', 'bind', normalDir, planPath, normalGrant],
    { cwd: packedDir, env: normalEnv, encoding: 'utf8', windowsHide: true, timeout: 8000 },
  );
  assert.notEqual(rejectNormalBind.status, 0, 'format-1 library must reject J1 project bind');
  assert.equal(fs.existsSync(normalGrant), false);

  // Verify normal library remains format 1 with no j1_* tables.
  const normalDb = new DatabaseSync(path.join(normalDir, 'prime.sqlite'), { readOnly: true });
  try {
    assert.equal(normalDb.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(normalDb.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'j1_%'").get().n, 0);
  } finally {
    normalDb.close();
  }

  // 2) Initialize a dedicated J1 experimental lab library in a new directory and bind it -> user_version=2.
  const labDir = path.join(root, 'j1-lab');
  const labCfg = path.join(root, 'j1-lab-config.json');
  fs.writeFileSync(labCfg, `${JSON.stringify({ kernel: 'independent', memoryDir: labDir })}\n`, 'utf8');
  const labEnv = makeSandboxEnv(root, packedDir, {
    AGY_PRIME_MEMORY_CONFIG: labCfg,
  });

  const initRes = spawnSync(process.execPath, ['scripts/project.mjs', 'init-lab', labDir], {
    cwd: packedDir,
    env: labEnv,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
  });
  assert.equal(initRes.status, 0, initRes.stderr);
  const initJson = JSON.parse(initRes.stdout);
  assert.equal(initJson.initialized, true);

  const labBeforeBind = new DatabaseSync(path.join(labDir, 'prime.sqlite'), { readOnly: true });
  try {
    assert.equal(labBeforeBind.prepare('PRAGMA user_version').get().user_version, 1);
    assert.ok(labBeforeBind.prepare("SELECT value FROM meta WHERE name='project_lab'").get()?.value);
    assert.equal(labBeforeBind.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'j1_%'").get().n, 0);
  } finally {
    labBeforeBind.close();
  }

  const labGrant = path.join(root, 'lab-grant.json');
  const bindRes = spawnSync(process.execPath, ['scripts/project.mjs', 'bind', labDir, planPath, labGrant], {
    cwd: packedDir,
    env: labEnv,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
  });
  assert.equal(bindRes.status, 0, bindRes.stderr);
  assert.equal(fs.existsSync(labGrant), true);

  const labAfterBind = new DatabaseSync(path.join(labDir, 'prime.sqlite'), { readOnly: true });
  try {
    assert.equal(labAfterBind.prepare('PRAGMA user_version').get().user_version, 2);
    assert.equal(labAfterBind.prepare('SELECT count(*) n FROM j1_scopes').get().n, 1);
  } finally {
    labAfterBind.close();
  }

  // 3) Verify supervise.mjs strips inherited DSH_HOME and never assigns a new DSH_HOME.
  const prevDsh = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(root, 'inherited-dsh-decoy');
  try {
    const childEnv = supervisorInternal.buildIsolatedChildEnv({
      configPath: normalCfg,
      memoryDir: normalDir,
    });
    assert.equal(Object.hasOwn(childEnv, 'DSH_HOME'), false, 'supervise must strip and not assign DSH_HOME');
    assert.equal(childEnv.AGY_PRIME_MEMORY_CONFIG, normalCfg);
    assert.equal(childEnv.PLUGIN_DATA, normalDir);
    assert.equal(childEnv.AGY_PRIME_MEMORY_AUTO_RESTART, '0');
    assert.equal(childEnv.HF_HUB_OFFLINE, '1');
  } finally {
    if (prevDsh === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDsh;
  }
});
