import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPluginConfig, resolveRealPathForMatch } from '../src/config.mjs';
import { PrimeMemoryEngine } from '../src/core-engine.mjs';
import { CoreStore, uid } from '../src/core-store.mjs';
import { registerProject } from '../src/project-registry.mjs';
import {
  applySandboxedEnv,
  runRehearsal,
  sha256File,
} from './rehearse-project-copy.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..');
const DRIVER_PATH = path.join(TEST_DIR, 'rehearse-project-copy.mjs');

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const HEX64_RE = /\b[0-9a-f]{64}\b/i;
const WIN_DRIVE_RE = /[A-Za-z]:[\\/]/;
const SQL_RE = /\b(?:SELECT|INSERT|UPDATE|DELETE|PRAGMA|CREATE\s+TABLE)\b/i;
const STACK_RE = /\n\s+at\s+/;

function assertNoSensitiveLeaks(rawText, canaries = []) {
  const text = String(rawText || '');
  assert.doesNotMatch(text, UUID_RE, 'output must not contain UUIDs');
  assert.doesNotMatch(text, HEX64_RE, 'output must not contain 64-hex tokens or digests');
  assert.doesNotMatch(text, WIN_DRIVE_RE, 'output must not contain Windows paths');
  assert.doesNotMatch(text, SQL_RE, 'output must not contain SQL statements');
  assert.doesNotMatch(text, STACK_RE, 'output must not contain stack traces');
  for (const forbidden of ['prime.sqlite', 'pm-j1-lab.json', 'plan.json', 'run-', 'rehearsal-ws-', 'rehearsal-profile']) {
    assert.equal(text.includes(forbidden), false, `output must not leak "${forbidden}"`);
  }
  for (const canary of canaries) {
    if (!canary) continue;
    assert.equal(text.includes(canary), false, `output must not leak canary "${canary}"`);
  }
}

function makeSandboxTemp(t, prefix = 'pm-j1-rehearse-test-') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });
  return base;
}

function buildSandboxEnvForDir(baseDir, label = 'env') {
  const envRoot = path.join(baseDir, label);
  const pluginData = path.join(envRoot, 'plugin-data');
  const home = path.join(envRoot, 'home');
  const dshHome = path.join(envRoot, 'dsh');
  const memDir = path.join(envRoot, 'memory');
  const configPath = path.join(envRoot, 'config.json');
  for (const d of [envRoot, pluginData, home, dshHome]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(configPath, JSON.stringify({
    kernel: 'independent',
    memoryDir: memDir,
    mode: 'auto',
    excludedWorkspaces: [],
    recall: { enabled: true },
    distill: { enabled: true, modelEnabled: false, idleSeconds: 3600 },
    embedding: { allowLocalModels: false, localFeatures: false, remote: { enabled: false } },
    daemon: { host: '127.0.0.1', port: 0 },
    soul: { enabled: false },
    sessions: { enabled: true, includeDsh: false },
  }, null, 2), 'utf8');
  return {
    envMap: {
      PLUGIN_DATA: pluginData,
      HOME: home,
      USERPROFILE: home,
      AGY_PRIME_MEMORY_CONFIG: configPath,
      DSH_HOME: dshHome,
      PLUGIN_ROOT: REPO_ROOT,
    },
    memDir,
    configPath,
  };
}

async function createSyntheticScratchLab(baseDir, { roots, populate, makeV2 = false }) {
  const origin = buildSandboxEnvForDir(baseDir, 'origin-env');
  const restore = applySandboxedEnv(origin.envMap);
  let engine = null;
  try {
    const cfg = loadPluginConfig();
    if (makeV2) new CoreStore(cfg.memoryDir, { createProjectLab: true }).close();
    engine = new PrimeMemoryEngine(cfg);
    engine.logger = { info() {}, warn() {}, error() {}, debug() {} };
    await engine.init();
    if (populate) {
      await populate({ engine, db: engine.store, cfg });
    }
    if (makeV2) {
      registerProject(engine.store, {
        root: roots[0],
        controller_id: 'origin-ctrl',
        profile_id: 'origin-prof',
        workspace_id: 'origin-ws',
        rights: ['read', 'archive', 'learn', 'restrict', 'transfer'],
        permissions: { archive: true, learn: true, search: true, recall: true, history_read: true },
        writers_stopped: true,
        legacy_reconciled: true,
      }, cfg);
    }
    // Recover WAL cleanly and close so the copied input is a closed offline DB without sidecars.
    engine.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;');
    await engine.dispose();
    engine = null;
  } finally {
    await engine?.dispose();
    restore();
  }

  const originSqlite = path.join(origin.memDir, 'prime.sqlite');
  assert.equal(fs.existsSync(originSqlite), true);

  const scratchRoot = path.join(baseDir, 'canary-scratch-lab');
  const inputDir = path.join(scratchRoot, 'input');
  fs.mkdirSync(inputDir, { recursive: true });
  const inputSqlite = path.join(inputDir, 'prime.sqlite');
  fs.copyFileSync(originSqlite, inputSqlite, fs.constants.COPYFILE_EXCL);

  const inputSha256 = sha256File(inputSqlite);
  const markerPath = path.join(scratchRoot, 'pm-j1-lab.json');
  fs.writeFileSync(markerPath, JSON.stringify({
    isolated: true,
    sha256: inputSha256,
  }, null, 2), 'utf8');

  const planPath = path.join(scratchRoot, 'plan.json');
  fs.writeFileSync(planPath, JSON.stringify({ roots }, null, 2), 'utf8');

  return { scratchRoot, inputDir, inputSqlite, inputSha256, markerPath, planPath };
}

function runDriverCli(baseDir, args, label = 'cli-env') {
  const cliSandbox = buildSandboxEnvForDir(baseDir, label + '-' + uid().slice(0, 8));
  const childEnv = {
    ...process.env,
    ...cliSandbox.envMap,
  };
  return spawnSync(process.execPath, [DRIVER_PATH, ...args], {
    cwd: REPO_ROOT,
    env: childEnv,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
  });
}

test('guardrails reject bad marker, sha mismatch, containment escape, symlinks, sidecars, and invalid plans without leaking paths', async t => {
  const base = makeSandboxTemp(t);
  const proj = path.join(base, 'projects', 'canary-guard-proj');
  fs.mkdirSync(proj, { recursive: true });
  const lab = await createSyntheticScratchLab(base, { roots: [proj] });
  const canaries = ['canary-guard-proj', 'canary-scratch-lab', path.basename(base)];

  const expectCliError = (args, expectedCode, label) => {
    const res = runDriverCli(base, args, label);
    assert.equal(res.status, 1, `${label}: expected exit 1, got ${res.status} stdout=${res.stdout} stderr=${res.stderr}`);
    assert.equal(res.stdout.trim(), '', `${label}: expected empty stdout on fatal error`);
    assertNoSensitiveLeaks(res.stderr, canaries);
    const parsed = JSON.parse(res.stderr);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error, expectedCode, `${label}: expected ${expectedCode}, got ${parsed.error}`);
    assert.equal(sha256File(lab.inputSqlite), lab.inputSha256, `${label}: input sqlite must stay untouched`);
  };

  // Check isolation before the driver creates the run directory or copies any data.
  const pairFile = path.join(base, 'identities.json');
  fs.writeFileSync(pairFile, '{}');
  expectCliError([lab.scratchRoot, lab.planPath], 'project_lab_required', 'managed-ancestor');
  assert.equal(fs.readdirSync(lab.scratchRoot).some(name => name.startsWith('run-')), false);
  fs.unlinkSync(pairFile);

  // Missing CLI args
  expectCliError([lab.scratchRoot], 'usage_scratch_and_plan_required', 'missing-arg');

  // Plan outside scratchRoot
  const outsidePlan = path.join(base, 'outside-plan.json');
  fs.writeFileSync(outsidePlan, JSON.stringify({ roots: [proj] }), 'utf8');
  expectCliError([lab.scratchRoot, outsidePlan], 'plan_outside_scratch', 'outside-plan');

  // Plan inside input/
  const inInputPlan = path.join(lab.inputDir, 'plan.json');
  fs.writeFileSync(inInputPlan, JSON.stringify({ roots: [proj] }), 'utf8');
  expectCliError([lab.scratchRoot, inInputPlan], 'plan_inside_input', 'plan-in-input');
  fs.unlinkSync(inInputPlan);

  // Missing lab marker
  const markerBackup = fs.readFileSync(lab.markerPath);
  fs.unlinkSync(lab.markerPath);
  expectCliError([lab.scratchRoot, lab.planPath], 'missing_lab_marker', 'missing-marker');

  // isolated: false
  fs.writeFileSync(lab.markerPath, JSON.stringify({ isolated: false, sha256: lab.inputSha256 }), 'utf8');
  expectCliError([lab.scratchRoot, lab.planPath], 'invalid_lab_marker', 'isolated-false');

  // Wrong sha256
  fs.writeFileSync(lab.markerPath, JSON.stringify({ isolated: true, sha256: '0'.repeat(64) }), 'utf8');
  expectCliError([lab.scratchRoot, lab.planPath], 'marker_sha256_mismatch', 'bad-sha');
  fs.writeFileSync(lab.markerPath, markerBackup);

  // Sidecars in input/
  for (const sidecar of [
    'prime.sqlite-wal',
    'prime.sqlite-shm',
    'prime.sqlite-journal',
    'project-checkpoint.json',
    'agy-prime-memory-daemon.lock',
    'prime-host.json',
  ]) {
    const p = path.join(lab.inputDir, sidecar);
    fs.writeFileSync(p, 'sidecar', 'utf8');
    try {
      expectCliError([lab.scratchRoot, lab.planPath], 'input_sidecar_forbidden', 'sidecar-' + sidecar);
    } finally {
      fs.unlinkSync(p);
    }
  }

  // Unexpected entry in input/
  const extraFile = path.join(lab.inputDir, 'stray.txt');
  fs.writeFileSync(extraFile, 'stray', 'utf8');
  expectCliError([lab.scratchRoot, lab.planPath], 'unexpected_input_entry', 'unexpected-input');
  fs.unlinkSync(extraFile);

  // Directory junction / symlink checks (works without elevation on Windows 11)
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const scratchLink = path.join(base, 'scratch-link');
  fs.symlinkSync(lab.scratchRoot, scratchLink, linkType);
  expectCliError([scratchLink, path.join(scratchLink, 'plan.json')], 'symlink_forbidden', 'scratch-symlink');

  // Symlinked directory inside scratchRoot holding plan.json
  const realPlanSub = path.join(base, 'outside-sub');
  fs.mkdirSync(realPlanSub, { recursive: true });
  fs.writeFileSync(path.join(realPlanSub, 'nested-plan.json'), JSON.stringify({ roots: [proj] }), 'utf8');
  const linkedPlanDir = path.join(lab.scratchRoot, 'plan-link-dir');
  fs.symlinkSync(realPlanSub, linkedPlanDir, linkType);
  expectCliError([lab.scratchRoot, path.join(linkedPlanDir, 'nested-plan.json')], 'plan_outside_scratch', 'linked-plan-dir');
  fs.rmSync(linkedPlanDir, { recursive: true, force: true });

  // Symlinked directory inside scratchRoot pointing back inside scratchRoot
  const internalPlanDir = path.join(lab.scratchRoot, 'plans-real');
  fs.mkdirSync(internalPlanDir, { recursive: true });
  fs.writeFileSync(path.join(internalPlanDir, 'p.json'), JSON.stringify({ roots: [proj] }), 'utf8');
  const internalLink = path.join(lab.scratchRoot, 'plans-link');
  fs.symlinkSync(internalPlanDir, internalLink, linkType);
  expectCliError([lab.scratchRoot, path.join(internalLink, 'p.json')], 'symlink_forbidden', 'internal-link-dir');
  fs.rmSync(internalLink, { recursive: true, force: true });
  fs.rmSync(internalPlanDir, { recursive: true, force: true });

  // Symlink entry inside input/
  const dummyTarget = path.join(base, 'dummy-dir');
  fs.mkdirSync(dummyTarget, { recursive: true });
  const inputSubLink = path.join(lab.inputDir, 'sub-link');
  fs.symlinkSync(dummyTarget, inputSubLink, linkType);
  expectCliError([lab.scratchRoot, lab.planPath], 'input_symlink_forbidden', 'input-sub-symlink');
  fs.rmSync(inputSubLink, { recursive: true, force: true });

  // scratchRoot/input itself as symlink/junction
  const linkedInputScratch = path.join(base, 'linked-input-scratch');
  fs.mkdirSync(linkedInputScratch, { recursive: true });
  fs.writeFileSync(path.join(linkedInputScratch, 'pm-j1-lab.json'), JSON.stringify({
    isolated: true,
    sha256: lab.inputSha256,
  }), 'utf8');
  const linkedInputPlan = path.join(linkedInputScratch, 'plan.json');
  fs.writeFileSync(linkedInputPlan, JSON.stringify({ roots: [proj] }), 'utf8');
  fs.symlinkSync(lab.inputDir, path.join(linkedInputScratch, 'input'), linkType);
  expectCliError([linkedInputScratch, linkedInputPlan], 'input_symlink_forbidden', 'input-dir-symlink');

  // File symlink for plan.json (if OS privilege permits)
  const fileLinkPlan = path.join(lab.scratchRoot, 'plan-file-link.json');
  let createdFileSymlink = false;
  try {
    fs.symlinkSync(lab.planPath, fileLinkPlan, 'file');
    createdFileSymlink = true;
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
  }
  if (createdFileSymlink) {
    expectCliError([lab.scratchRoot, fileLinkPlan], 'symlink_forbidden', 'plan-file-symlink');
    fs.unlinkSync(fileLinkPlan);
  }

  // Invalid plans
  const emptyRootsPlan = path.join(lab.scratchRoot, 'empty-roots.json');
  fs.writeFileSync(emptyRootsPlan, JSON.stringify({ roots: [] }), 'utf8');
  expectCliError([lab.scratchRoot, emptyRootsPlan], 'invalid_plan', 'empty-roots');
  const relRootsPlan = path.join(lab.scratchRoot, 'rel-roots.json');
  fs.writeFileSync(relRootsPlan, JSON.stringify({ roots: ['relative/path'] }), 'utf8');
  expectCliError([lab.scratchRoot, relRootsPlan], 'invalid_plan', 'rel-roots');

  // Non-SQLite file with matching marker sha256
  const bogusLab = path.join(base, 'bogus-lab');
  fs.mkdirSync(path.join(bogusLab, 'input'), { recursive: true });
  const bogusFile = path.join(bogusLab, 'input', 'prime.sqlite');
  fs.writeFileSync(bogusFile, 'not a sqlite database file at all', 'utf8');
  fs.writeFileSync(path.join(bogusLab, 'pm-j1-lab.json'), JSON.stringify({
    isolated: true,
    sha256: sha256File(bogusFile),
  }), 'utf8');
  const bogusPlan = path.join(bogusLab, 'plan.json');
  fs.writeFileSync(bogusPlan, JSON.stringify({ roots: [proj] }), 'utf8');
  expectCliError([bogusLab, bogusPlan], 'invalid_input_sqlite', 'non-sqlite');
});

test('full multi-root CLI rehearsal covers existing rules, tombstones, isolated records, empty-rule synthetic decision, abort, roundtrip, restarts, old-path closure, non-overwrite, and zero leaks', async t => {
  const base = makeSandboxTemp(t);
  const root0 = path.join(base, 'projects', 'canary-proj-alpha');
  const root1 = path.join(base, 'projects', 'canary-proj-beta');
  fs.mkdirSync(root0, { recursive: true });
  fs.mkdirSync(path.join(root1, '.git'), { recursive: true });

  const fakeToken = 'sk-' + 'CANARY'.repeat(5);
  const canaries = [
    'canary-proj-alpha',
    'canary-proj-beta',
    'canary-scratch-lab',
    'CANARY_TURN_SECRET',
    'CANARY_WORK_FACT',
    'canary_secret@example.com',
    'CANARY_ROOT1_NOTE',
    fakeToken,
    'canary-legacy-sess',
    'vitest',
    'pnpm',
    path.basename(base),
  ];

  const lab = await createSyntheticScratchLab(base, {
    roots: [root0, root1],
    populate({ engine, db }) {
      // Root 0: 1 active project_rule + 1 retired project_rule + 1 isolated non-rule + legacy sessions
      engine.ingestExternalTurns({
        workspacePath: root0,
        source: 'jarvis2',
        sessionId: 'canary-legacy-sess-0',
        turns: [
          { turnIndex: 0, role: 'user', content: '以后用 pnpm' },
          { turnIndex: 1, role: 'assistant', content: '好的 CANARY_TURN_SECRET' },
        ],
      });
      const r2 = engine.ingestExternalTurns({
        workspacePath: root0,
        source: 'jarvis2',
        sessionId: 'canary-legacy-sess-1',
        turns: [
          { turnIndex: 0, role: 'user', content: '测试框架默认使用 vitest' },
          { turnIndex: 1, role: 'assistant', content: '好的' },
        ],
      }).changes[0];
      engine.deleteMemory({ ids: [r2.id], expected_revision: r2.revision });
      engine.addMemory({
        workspacePath: root0,
        content: 'CANARY_WORK_FACT canary_secret@example.com',
        type: 'work_fact',
      });
      // Root 1: no project_rule, 1 isolated non-rule
      engine.addMemory({
        workspacePath: root1,
        content: 'CANARY_ROOT1_NOTE ' + fakeToken,
        type: 'work_fact',
      });
      // Global personal preference + legacy external grant (must be severed)
      engine.addMemory({ content: '记住我喜欢美式咖啡' });
      db.grant('jarvis2-personal', ['read', 'write']);
    },
  });

  const res1 = runDriverCli(base, [lab.scratchRoot, lab.planPath], 'run1');
  assert.equal(res1.status, 0, `expected exit 0, got ${res1.status} stderr=${res1.stderr} stdout=${res1.stdout}`);
  assert.equal(res1.stderr, '', 'expected empty stderr on clean rehearsal');
  assertNoSensitiveLeaks(res1.stdout, canaries);

  const report = JSON.parse(res1.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.rehearsal_completed, true);
  assert.deepEqual(report.summary, {
    roots_total: 2,
    roots_registered: 2,
    roots_blocked: 0,
    roots_rehearsal_passed: 2,
    roots_rehearsal_failed: 0,
  });

  assert.equal(report.input_integrity.marker_valid, true);
  assert.equal(report.input_integrity.input_sha256_matched_marker, true);
  assert.equal(report.input_integrity.input_untouched_post_run, true);
  assert.equal(report.input_integrity.pre_state, 'open');

  assert.equal(report.sandbox_isolation.no_daemon_files_created, true);
  assert.equal(report.sandbox_isolation.project_dirs_untouched, true);
  assert.equal(report.sandbox_isolation.grants_severed, 1);
  assert.equal(report.sandbox_isolation.grants_remaining, 0);
  assert.equal(report.sandbox_isolation.legacy_identity_rotated, true);

  assert.equal(report.legacy_preservation.all_preserved, true);
  assert.equal(report.legacy_preservation.records_unchanged, true);
  assert.equal(report.legacy_preservation.sessions_unchanged, true);
  assert.equal(report.legacy_preservation.turns_unchanged, true);
  assert.equal(report.legacy_preservation.history_unchanged, true);
  assert.equal(report.legacy_preservation.evidence_unchanged, true);
  assert.equal(report.legacy_preservation.legacy_tables_unchanged, true);

  assert.equal(report.events_integrity.input_chain_valid, true);
  assert.equal(report.events_integrity.pre_prefix_preserved, true);
  assert.equal(report.events_integrity.post_chain_valid, true);
  assert.ok(report.events_integrity.added_count > 0);

  assert.equal(report.post_checks.user_version, 2);
  assert.equal(report.post_checks.checkpoint_present, true);
  assert.equal(report.post_checks.checkpoint_matches_db, true);
  assert.equal(report.post_checks.integrity_check_ok, true);

  assert.equal(report.isolation_summary.total_isolated_legacy_records, 2);
  assert.equal(report.isolation_summary.managed_leaked_in_list_records, 0);
  assert.equal(report.isolation_summary.managed_leaked_in_graph, 0);
  assert.equal(report.isolation_summary.cross_scope_denials_passed, true);

  // Root 0 assertions
  const r0 = report.roots[0];
  assert.equal(r0.root_index, 0);
  assert.equal(r0.registered, true);
  assert.equal(r0.blockers.total, 0);
  assert.equal(r0.adopted.active_count, 1);
  assert.equal(r0.adopted.retired_count, 1);
  assert.equal(r0.adopted.isolated_count, 1);
  assert.equal(r0.adopted.retired_without_body_all, true);
  assert.equal(r0.synthetic_decision.triggered, false);
  assert.equal(r0.old_path_closure_pre.passed, true);
  assert.ok(r0.old_path_closure_pre.direct_record_ids_checked >= 1);
  assert.ok(r0.old_path_closure_pre.direct_sessions_checked >= 1);
  assert.equal(r0.precommit_abort.passed, true);
  assert.equal(r0.roundtrip.passed, true);
  assert.equal(r0.roundtrip.active_count, 1);
  assert.equal(r0.roundtrip.retired_count, 1);
  assert.equal(r0.roundtrip.active_digest_preserved, true);
  assert.equal(r0.roundtrip.tombstones_digest_preserved, true);
  assert.equal(r0.roundtrip.entries_digest_preserved, true);
  assert.equal(r0.roundtrip.tombstone_revive_denied, true);
  assert.equal(r0.roundtrip.tampered_chunk_denied, true);
  assert.equal(r0.roundtrip.weaker_manifest_denied, true);
  assert.equal(r0.roundtrip.host_control_stripped, true);
  assert.equal(r0.roundtrip.host_archive_ok, true);
  assert.equal(r0.roundtrip.restarts_verified, true);
  assert.equal(r0.stale_request_denials.passed, true);
  assert.equal(r0.old_path_closure_post.passed, true);
  assert.equal(r0.rehearsal_passed, true);

  // Root 1 assertions (no existing rules -> separately reported synthetic decision)
  const r1 = report.roots[1];
  assert.equal(r1.root_index, 1);
  assert.equal(r1.registered, true);
  assert.equal(r1.adopted.active_count, 0);
  assert.equal(r1.adopted.retired_count, 0);
  assert.equal(r1.adopted.isolated_count, 1);
  assert.equal(r1.synthetic_decision.triggered, true);
  assert.equal(r1.synthetic_decision.passed, true);
  assert.equal(r1.synthetic_decision.created_active, 1);
  assert.equal(r1.synthetic_decision.created_tombstone, 1);
  assert.equal(r1.precommit_abort.passed, true);
  assert.equal(r1.roundtrip.passed, true);
  assert.equal(r1.roundtrip.active_count, 1);
  assert.equal(r1.roundtrip.retired_count, 1);
  assert.equal(r1.roundtrip.entries_digest_preserved, true);
  assert.equal(r1.rehearsal_passed, true);

  // Verify zero writes to project dirs and input/
  assert.deepEqual(fs.readdirSync(root0), []);
  assert.deepEqual(fs.readdirSync(root1), ['.git']);
  assert.deepEqual(fs.readdirSync(lab.inputDir), ['prime.sqlite']);
  assert.equal(sha256File(lab.inputSqlite), lab.inputSha256);

  // Second run creates a second unique run-<uid> without overwriting the first
  const res2 = runDriverCli(base, [lab.scratchRoot, lab.planPath], 'run2');
  assert.equal(res2.status, 0, `second run failed: ${res2.stderr}`);
  const runDirs = fs.readdirSync(lab.scratchRoot).filter(n => n.startsWith('run-'));
  assert.equal(runDirs.length, 2);
});

test('multi-chunk roundtrip (>12 rules) verifies chunk ordering, restart resume, premature commit denial, and search_only visibility', async t => {
  const base = makeSandboxTemp(t);
  const root = path.join(base, 'projects', 'canary-multichunk');
  fs.mkdirSync(root, { recursive: true });

  const lab = await createSyntheticScratchLab(base, {
    roots: [root],
    populate({ engine, db }) {
      let firstRuleId = null;
      for (let i = 0; i < 14; i += 1) {
        const topic = 'tool' + String.fromCharCode(97 + i);
        const res = engine.ingestExternalTurns({
          workspacePath: root,
          source: 'jarvis2',
          sessionId: 'mc-sess-' + i,
          turns: [
            { turnIndex: 0, role: 'user', content: `${topic}默认使用 synth1` },
            { turnIndex: 1, role: 'assistant', content: '好的' },
          ],
        });
        if (i === 0) firstRuleId = res.changes[0].id;
      }
      assert.ok(firstRuleId);
      db.run("UPDATE records SET policy='search_only' WHERE id=?", firstRuleId);

      const retired = engine.ingestExternalTurns({
        workspacePath: root,
        source: 'jarvis2',
        sessionId: 'mc-sess-retired',
        turns: [
          { turnIndex: 0, role: 'user', content: 'toolz默认使用 synth1' },
          { turnIndex: 1, role: 'assistant', content: '好的' },
        ],
      }).changes[0];
      engine.deleteMemory({ ids: [retired.id], expected_revision: retired.revision });
    },
  });

  const { report } = await runRehearsal(lab.scratchRoot, lab.planPath);
  assert.equal(report.ok, true);
  const r = report.roots[0];
  assert.equal(r.adopted.active_count, 14);
  assert.equal(r.adopted.retired_count, 1);
  assert.equal(r.adopted.search_only_count, 1);
  assert.equal(r.roundtrip.passed, true);
  assert.equal(r.roundtrip.forward_chunk_count, 2);
  assert.equal(r.roundtrip.reverse_chunk_count, 2);
  assert.equal(r.roundtrip.out_of_order_chunk_denied, true);
  assert.equal(r.roundtrip.multi_chunk_restart_ok, true);
  assert.equal(r.roundtrip.premature_commit_denied, true);
  assert.equal(r.roundtrip.counts_preserved, true);
  assert.equal(r.roundtrip.active_digest_preserved, true);
  assert.equal(r.roundtrip.tombstones_digest_preserved, true);
  assert.equal(r.roundtrip.entries_digest_preserved, true);
  assert.equal(r.roundtrip.recall_visibility_ok, true);
  assertNoSensitiveLeaks(JSON.stringify(report), ['canary-multichunk', 'toola', 'toolz', 'synth1']);
});

test('real registration blockers are never bypassed and report exact per-root blocker counts and reasons alongside clean roots', async t => {
  const base = makeSandboxTemp(t);
  const rootPausedJobs = path.join(base, 'projects', 'canary-blocked-jobs');
  const rootBadRules = path.join(base, 'projects', 'canary-blocked-rules');
  const mainRepo = path.join(base, 'projects', 'canary-main-repo');
  const rootWorktree = path.join(base, 'projects', 'canary-linked-wt');
  const rootClean = path.join(base, 'projects', 'canary-clean-root');

  for (const d of [rootPausedJobs, rootBadRules, rootWorktree, rootClean]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const wtGitDir = path.join(mainRepo, '.git', 'worktrees', 'linked');
  fs.mkdirSync(wtGitDir, { recursive: true });
  fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..', 'utf8');
  fs.writeFileSync(path.join(rootWorktree, '.git'), 'gitdir: ' + wtGitDir, 'utf8');

  const lab = await createSyntheticScratchLab(base, {
    roots: [rootPausedJobs, rootBadRules, rootWorktree, rootClean],
    populate({ engine, db }) {
      // Root 0: paused scope + 2 pending jobs
      engine.ingestExternalTurns({
        workspacePath: rootPausedJobs,
        source: 'jarvis2',
        sessionId: 'blk-job-1',
        turns: [
          { turnIndex: 0, role: 'user', content: '项目背景信息一' },
          { turnIndex: 1, role: 'assistant', content: '收到' },
        ],
      });
      engine.ingestExternalTurns({
        workspacePath: rootPausedJobs,
        source: 'jarvis2',
        sessionId: 'blk-job-2',
        turns: [
          { turnIndex: 0, role: 'user', content: '项目背景信息二' },
          { turnIndex: 1, role: 'assistant', content: '收到' },
        ],
      });
      const ws0 = resolveRealPathForMatch(rootPausedJobs);
      const userTurns = db.all(
        "SELECT t.id FROM turns t JOIN sessions s ON t.sid=s.sid WHERE s.workspace=? AND t.role='user'",
        ws0,
      );
      assert.equal(userTurns.length, 2);
      for (const row of userTurns) {
        db.run("INSERT INTO jobs VALUES(?,?,?,'work')", row.id, db.meta('epoch'), db.meta('generation'));
      }
      db.run(
        'INSERT INTO scopes(workspace,revision,paused,pending) VALUES(?,?,1,1) ON CONFLICT(workspace) DO UPDATE SET paused=1',
        ws0,
        uid(),
      );

      // Root 1: unverified active project_rule + temporal project_rule
      const ws1 = resolveRealPathForMatch(rootBadRules);
      db.save({
        owner: '@local',
        key: 'bad-rule-1',
        workspace: ws1,
        type: 'project_rule',
        content: '这是一条无法验证的自由文本规则',
        state: 'active',
        policy: 'default',
        attributes: { topic: '构建脚本' },
      });
      db.save({
        owner: '@local',
        key: 'bad-rule-2',
        workspace: ws1,
        type: 'project_rule',
        content: '代码风格默认使用 prettier。',
        state: 'active',
        policy: 'default',
        expires: Date.now() + 86400000,
        attributes: { topic: '代码风格' },
      });
    },
  });

  const canaries = [
    'canary-blocked-jobs',
    'canary-blocked-rules',
    'canary-linked-wt',
    'canary-clean-root',
    '构建脚本',
    '代码风格',
    'prettier',
  ];

  const res = runDriverCli(base, [lab.scratchRoot, lab.planPath], 'blockers');
  assert.equal(res.status, 1, 'blocked roots should cause exit 1 while emitting complete report');
  assert.equal(res.stderr, '');
  assertNoSensitiveLeaks(res.stdout, canaries);

  const report = JSON.parse(res.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.rehearsal_completed, true);
  assert.deepEqual(report.summary, {
    roots_total: 4,
    roots_registered: 1,
    roots_blocked: 3,
    roots_rehearsal_passed: 1,
    roots_rehearsal_failed: 0,
  });
  assert.equal(report.pre_checks.jobs_count, 2);
  assert.equal(report.post_checks.jobs_count_post_register, 2);
  assert.equal(report.legacy_preservation.all_preserved, true);

  // Root 0: paused + 2 pending jobs
  assert.equal(report.roots[0].registered, false);
  assert.equal(report.roots[0].register_error, 'unresolved_legacy_scope');
  assert.equal(report.roots[0].blockers.by_reason.paused_legacy_scope, 1);
  assert.equal(report.roots[0].blockers.by_reason.pending_legacy_jobs, 2);
  assert.equal(report.roots[0].blockers.total, 3);

  // Root 1: unverified rule + missing evidence + temporal rule
  assert.equal(report.roots[1].registered, false);
  assert.equal(report.roots[1].register_error, 'unverified_legacy_rule');
  assert.equal(report.roots[1].blockers.by_reason.unparseable_legacy_rule_content, 1);
  assert.equal(report.roots[1].blockers.by_reason.missing_verified_evidence, 1);
  assert.equal(report.roots[1].blockers.by_reason.temporal_legacy_rule, 1);
  assert.equal(report.roots[1].blockers.total, 3);

  // Root 2: linked worktree
  assert.equal(report.roots[2].registered, false);
  assert.equal(report.roots[2].register_error, 'ambiguous_workspace');
  assert.equal(report.roots[2].blockers.by_reason.linked_worktree, 1);
  assert.equal(report.roots[2].blockers.total, 1);

  // Root 3: clean root registered and passed full rehearsal
  assert.equal(report.roots[3].registered, true);
  assert.equal(report.roots[3].rehearsal_passed, true);
  assert.equal(report.roots[3].synthetic_decision.triggered, true);
  assert.equal(report.roots[3].roundtrip.passed, true);
});

test('refuses v2 input library without touching input or leaking details', async t => {
  const base = makeSandboxTemp(t);
  const root = path.join(base, 'projects', 'canary-v2-proj');
  fs.mkdirSync(root, { recursive: true });
  const lab = await createSyntheticScratchLab(base, { roots: [root], makeV2: true });

  const res = runDriverCli(base, [lab.scratchRoot, lab.planPath], 'v2-refuse');
  assert.equal(res.status, 1);
  assert.equal(res.stdout.trim(), '');
  assertNoSensitiveLeaks(res.stderr, ['canary-v2-proj', 'canary-scratch-lab']);
  const errObj = JSON.parse(res.stderr);
  assert.equal(errObj.ok, false);
  assert.equal(errObj.error, 'project_recovery_requires_host');
  assert.equal(sha256File(lab.inputSqlite), lab.inputSha256);
});

test('keepOpen exports reusable session and joint-recovery controller state cleanly', async t => {
  const base = makeSandboxTemp(t);
  const root = path.join(base, 'projects', 'canary-joint-hook');
  fs.mkdirSync(root, { recursive: true });
  const lab = await createSyntheticScratchLab(base, {
    roots: [root],
    populate({ engine }) {
      engine.ingestExternalTurns({
        workspacePath: root,
        source: 'jarvis2',
        sessionId: 'joint-sess-0',
        turns: [
          { turnIndex: 0, role: 'user', content: '以后用 pnpm' },
          { turnIndex: 1, role: 'assistant', content: '好的' },
        ],
      });
    },
  });

  const { report, session } = await runRehearsal(lab.scratchRoot, lab.planPath, { keepOpen: true });
  try {
    assert.equal(report.ok, true);
    assertNoSensitiveLeaks(JSON.stringify(report), ['canary-joint-hook', 'pnpm']);
    assert.ok(session);
    assert.equal(session.controllers.size, 1);
    const checkpoint = session.getCheckpointBytes();
    assert.ok(checkpoint);
    assert.equal(checkpoint, session.getEngine().store.meta('project_checkpoint'));
    const jointStates = session.getJointRecoveryStates();
    const state0 = jointStates.get(0);
    assert.ok(state0);
    assert.equal(state0.root_index, 0);
    assert.equal(state0.last_policy.owner, 'native');
    assert.equal(state0.host_doc.entries.length, 1);
    assert.equal(state0.host_doc.entries[0].value, 'pnpm');
    assert.equal(session.verifyInputUntouched().ok, true);
  } finally {
    await session.close();
  }
  // Confirm store closed cleanly after session.close() by reopening directly in read/open mode.
  const verifyDb = new CoreStore(session.dbDir);
  try {
    assert.equal(verifyDb.one('PRAGMA user_version').user_version, 2);
  } finally {
    verifyDb.close();
  }
});
