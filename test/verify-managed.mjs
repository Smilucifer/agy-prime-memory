import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadPluginConfig, normalizeLibraryBinding } from '../src/config.mjs';
import { CoreStore, digest, preflightManagedLibrary, toSqliteRwUri } from '../src/core-store.mjs';
import { PrimeMemoryEngine } from '../src/core-engine.mjs';

const CORE_STORE_URL = pathToFileURL(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/core-store.mjs'),
).href;
const ENV_KEYS = ['PLUGIN_DATA', 'HOME', 'USERPROFILE', 'AGY_PRIME_MEMORY_CONFIG', 'DSH_HOME'];

function fileSha256(filePath) {
  return digest(fs.readFileSync(filePath));
}

function createSandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-managed-'));
  const saved = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const pluginData = path.join(root, 'plugin-data');
  const homeDir = path.join(root, 'home');
  const dshHome = path.join(root, 'dsh');
  const configPath = path.join(root, 'config.json');
  process.env.PLUGIN_DATA = pluginData;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.AGY_PRIME_MEMORY_CONFIG = configPath;
  process.env.DSH_HOME = dshHome;

  t.after(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const writeConfig = (obj) => {
    fs.writeFileSync(configPath, JSON.stringify(obj, null, 2), 'utf8');
  };

  const assertNoUnrelatedWrites = () => {
    assert.equal(fs.existsSync(path.join(pluginData, 'memory')), false, 'must not create default unmanaged memory dir');
    assert.equal(fs.existsSync(homeDir), false, 'must not write to HOME/USERPROFILE');
    assert.equal(fs.existsSync(dshHome), false, 'must not write to DSH_HOME');
  };

  return { root, pluginData, homeDir, dshHome, configPath, writeConfig, assertNoUnrelatedWrites };
}

function createSyntheticLibrary(dir, {
  phase = 'active',
  state = 'open',
  migrationOverrides = null,
  journalModeDelete = false,
} = {}) {
  const store = new CoreStore(dir);
  let identity;
  try {
    if (state !== 'open') {
      store.tx(() => store.set('state', state));
    }
    identity = store.identity();
  } finally {
    store.close();
  }
  const dbFile = path.join(dir, 'prime.sqlite');
  if (journalModeDelete) {
    const raw = new DatabaseSync(dbFile);
    try {
      raw.exec('PRAGMA journal_mode=DELETE');
    } finally {
      raw.close();
    }
  }
  const migFile = path.join(dir, 'migration.json');
  if (phase !== null) {
    const manifest = {
      library_id: identity.library_id,
      generation: identity.generation,
      phase,
      ...(migrationOverrides || {}),
    };
    fs.writeFileSync(migFile, JSON.stringify(manifest, null, 2), 'utf8');
  }
  return { dir, dbFile, migFile, ...identity };
}

test('malformed libraryBinding fails closed in loadPluginConfig, CoreStore, and PrimeMemoryEngine.init', async t => {
  const sb = createSandbox(t);
  const memDir = path.join(sb.root, 'managed-a');

  const badBindings = [
    null,
    '',
    'lib-1',
    42,
    true,
    [],
    {},
    { library_id: 'lib-1' },
    { generation: 'gen-1' },
    { library_id: '', generation: 'gen-1' },
    { library_id: '   ', generation: 'gen-1' },
    { library_id: ' lib-1 ', generation: 'gen-1' },
    { library_id: 'lib-1\n', generation: 'gen-1' },
    { library_id: 'lib-1', generation: 'gen-1\x00' },
    { library_id: 123, generation: 'gen-1' },
    { library_id: 'lib-1', generation: 'gen-1', extra: 'unexpected' },
  ];

  for (const libraryBinding of badBindings) {
    sb.writeConfig({ kernel: 'independent', memoryDir: memDir, libraryBinding });
    assert.throws(() => loadPluginConfig(), err => err?.code === 'invalid_library_binding');
    assert.throws(() => normalizeLibraryBinding(libraryBinding), err => err?.code === 'invalid_library_binding');
  }

  // Missing explicit memoryDir (even when dshMemoryDir is set)
  sb.writeConfig({
    kernel: 'independent',
    dshMemoryDir: memDir,
    libraryBinding: { library_id: 'lib-1', generation: 'gen-1' },
  });
  assert.throws(() => loadPluginConfig(), err => err?.code === 'invalid_library_binding');

  // Empty/whitespace memoryDir
  sb.writeConfig({
    kernel: 'independent',
    memoryDir: '   ',
    libraryBinding: { library_id: 'lib-1', generation: 'gen-1' },
  });
  assert.throws(() => loadPluginConfig(), err => err?.code === 'invalid_library_binding');

  // Non-independent kernel with libraryBinding
  sb.writeConfig({
    kernel: 'legacy',
    memoryDir: memDir,
    libraryBinding: { library_id: 'lib-1', generation: 'gen-1' },
  });
  assert.throws(() => loadPluginConfig(), err => err?.code === 'invalid_library_binding');

  // Direct JS construction with malformed binding fails closed before touching disk
  assert.throws(
    () => new CoreStore(memDir, { libraryBinding: null }),
    err => err?.code === 'invalid_library_binding',
  );
  assert.throws(
    () => new CoreStore(memDir, { importing: true, libraryBinding: { library_id: 'a', generation: 'b' } }),
    err => err?.code === 'invalid_library_binding',
  );

  const badEngine = new PrimeMemoryEngine({
    kernel: 'independent',
    memoryDir: memDir,
    _soulDataDir: path.join(memDir, 'souls'),
    libraryBinding: null,
  });
  await assert.rejects(() => badEngine.init(), err => err?.code === 'invalid_library_binding');
  assert.equal(badEngine.ready, false);
  assert.equal(fs.existsSync(memDir), false);
  sb.assertNoUnrelatedWrites();
});

test('valid active managed library boots cleanly, persists records, and restarts cleanly', async t => {
  const sb = createSandbox(t);
  const lib = createSyntheticLibrary(path.join(sb.root, 'active-lib'));
  sb.writeConfig({
    memoryDir: lib.dir,
    libraryBinding: { library_id: lib.library_id, generation: lib.generation },
    distill: { enabled: false },
  });

  const cfg = loadPluginConfig();
  assert.equal(cfg.kernel, 'independent');
  assert.deepEqual(cfg.libraryBinding, { library_id: lib.library_id, generation: lib.generation });
  assert.equal(Object.isFrozen(cfg.libraryBinding), true);

  const engine = new PrimeMemoryEngine(cfg);
  await engine.init();
  try {
    assert.equal(engine.ready, true);
    const sc = engine.getSelfCheck();
    assert.equal(sc.library_id, lib.library_id);
    assert.equal(sc.generation, lib.generation);
    assert.equal(sc.memoryDir, lib.dir);
    engine.addMemory({ content: 'managed binding persists sapphire_901' });
    assert.equal(engine.searchL1({ query: 'sapphire_901' }).results.length, 1);
  } finally {
    await engine.dispose();
  }

  // Reopen with fresh loadPluginConfig + PrimeMemoryEngine.init
  const engine2 = new PrimeMemoryEngine(loadPluginConfig());
  await engine2.init();
  try {
    assert.equal(engine2.searchL1({ query: 'sapphire_901' }).results.length, 1);
  } finally {
    await engine2.dispose();
  }
  sb.assertNoUnrelatedWrites();
});

test('preserves legitimate first-run fresh unmanaged DB provisioning without migration.json', async t => {
  const sb = createSandbox(t);
  const freshDir = path.join(sb.root, 'fresh-unmanaged');
  assert.equal(fs.existsSync(freshDir), false);

  sb.writeConfig({ kernel: 'independent', memoryDir: freshDir, distill: { enabled: false } });
  const cfg = loadPluginConfig();
  assert.equal(cfg.kernel, 'independent');
  assert.equal(cfg.libraryBinding, undefined);

  const engine = new PrimeMemoryEngine(cfg);
  await engine.init();
  try {
    assert.equal(engine.ready, true);
    assert.equal(fs.existsSync(path.join(freshDir, 'prime.sqlite')), true);
    assert.equal(fs.existsSync(path.join(freshDir, 'migration.json')), false);
    engine.addMemory({ content: 'unmanaged first run quartz_404' });
    assert.equal(engine.searchL1({ query: 'quartz_404' }).results.length, 1);
  } finally {
    await engine.dispose();
  }

  // Missing explicit AGY_PRIME_MEMORY_CONFIG (outside PLUGIN_DATA/config.json) must fail closed
  // rather than silently bootstrapping an empty default library.
  fs.unlinkSync(sb.configPath);
  assert.throws(() => loadPluginConfig(), err => err?.code === 'missing_explicit_config');
  sb.assertNoUnrelatedWrites();

  // Explicit default PLUGIN_DATA/config.json (first-run absent) still resolves to PLUGIN_DATA/memory
  process.env.AGY_PRIME_MEMORY_CONFIG = path.join(sb.pluginData, 'config.json');
  const explicitDefaultCfg = loadPluginConfig();
  assert.equal(explicitDefaultCfg.kernel, 'independent');
  assert.equal(explicitDefaultCfg.libraryBinding, undefined);
  assert.equal(explicitDefaultCfg.memoryDir, path.join(sb.pluginData, 'memory'));

  // Unset AGY_PRIME_MEMORY_CONFIG (no config.json) still provisions PLUGIN_DATA/memory
  delete process.env.AGY_PRIME_MEMORY_CONFIG;
  const defaultCfg = loadPluginConfig();
  assert.equal(defaultCfg.kernel, 'independent');
  assert.equal(defaultCfg.libraryBinding, undefined);
  assert.equal(defaultCfg.memoryDir, path.join(sb.pluginData, 'memory'));
  const defaultEngine = new PrimeMemoryEngine(defaultCfg);
  await defaultEngine.init();
  try {
    assert.equal(defaultEngine.ready, true);
    assert.equal(fs.existsSync(path.join(sb.pluginData, 'memory', 'prime.sqlite')), true);
  } finally {
    await defaultEngine.dispose();
  }
});

test('fails closed on missing, nonregular, symlink, zero-byte, and unknown databases without creating or mutating files', async t => {
  const sb = createSandbox(t);
  const realLib = createSyntheticLibrary(path.join(sb.root, 'real-active'), { journalModeDelete: true });
  const realHash = fileSha256(realLib.dbFile);
  const binding = { library_id: realLib.library_id, generation: realLib.generation };

  // 1. Missing directory -> must NOT create directory or DB
  const missingDir = path.join(sb.root, 'does-not-exist');
  sb.writeConfig({ kernel: 'independent', memoryDir: missingDir, libraryBinding: binding });
  const engMissingDir = new PrimeMemoryEngine(loadPluginConfig());
  await assert.rejects(() => engMissingDir.init(), err => err?.code === 'missing_library_directory');
  assert.equal(fs.existsSync(missingDir), false);

  // 2. Non-directory memoryDir (regular file)
  const fileAsDir = path.join(sb.root, 'file-as-dir');
  fs.writeFileSync(fileAsDir, 'not a dir', 'utf8');
  sb.writeConfig({ kernel: 'independent', memoryDir: fileAsDir, libraryBinding: binding });
  await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'invalid_library_directory');

  // 3. Symlink / junction directory pointing to valid active library
  const junctionDir = path.join(sb.root, 'linked-lib-dir');
  fs.symlinkSync(realLib.dir, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');
  sb.writeConfig({ kernel: 'independent', memoryDir: junctionDir, libraryBinding: binding });
  await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'symlink_library_directory');
  assert.equal(fileSha256(realLib.dbFile), realHash);
  assert.equal(fs.existsSync(path.join(realLib.dir, 'souls')), false);

  // 4. Missing prime.sqlite (even with valid active migration.json) -> must NOT create prime.sqlite or souls
  const noDbDir = path.join(sb.root, 'no-db-dir');
  fs.mkdirSync(noDbDir);
  fs.writeFileSync(path.join(noDbDir, 'migration.json'), JSON.stringify({ ...binding, phase: 'active' }));
  sb.writeConfig({ kernel: 'independent', memoryDir: noDbDir, libraryBinding: binding });
  await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'missing_library');
  assert.equal(fs.existsSync(path.join(noDbDir, 'prime.sqlite')), false);
  assert.equal(fs.existsSync(path.join(noDbDir, 'souls')), false);

  // 5. Non-regular prime.sqlite (directory)
  const dirAsDb = path.join(sb.root, 'dir-as-db');
  fs.mkdirSync(path.join(dirAsDb, 'prime.sqlite'), { recursive: true });
  fs.writeFileSync(path.join(dirAsDb, 'migration.json'), JSON.stringify({ ...binding, phase: 'active' }));
  sb.writeConfig({ kernel: 'independent', memoryDir: dirAsDb, libraryBinding: binding });
  await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'nonregular_library_database');

  // 6. Symlink/junction prime.sqlite
  const symDbDir = path.join(sb.root, 'symlink-db-dir');
  fs.mkdirSync(symDbDir);
  fs.writeFileSync(path.join(symDbDir, 'migration.json'), JSON.stringify({ ...binding, phase: 'active' }));
  const dummyTargetDir = path.join(sb.root, 'dummy-target-dir');
  fs.mkdirSync(dummyTargetDir);
  let fileSymlinkTested = false;
  try {
    fs.symlinkSync(realLib.dbFile, path.join(symDbDir, 'prime.sqlite'), 'file');
    fileSymlinkTested = true;
  } catch (err) {
    if (!['EPERM', 'EACCES'].includes(err?.code)) throw err;
    // Non-elevated Windows fallback: junction still exercises lstatSync().isSymbolicLink()
    fs.symlinkSync(dummyTargetDir, path.join(symDbDir, 'prime.sqlite'), 'junction');
  }
  sb.writeConfig({ kernel: 'independent', memoryDir: symDbDir, libraryBinding: binding });
  await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'symlink_library_database');
  if (fileSymlinkTested) {
    assert.equal(fileSha256(realLib.dbFile), realHash);
  }

  // 7. Zero-byte prime.sqlite -> fails closed, remains 0 bytes, no WAL/SHM
  const zeroDir = path.join(sb.root, 'zero-db-dir');
  fs.mkdirSync(zeroDir);
  fs.writeFileSync(path.join(zeroDir, 'migration.json'), JSON.stringify({ ...binding, phase: 'active' }));
  fs.writeFileSync(path.join(zeroDir, 'prime.sqlite'), '');
  sb.writeConfig({ kernel: 'independent', memoryDir: zeroDir, libraryBinding: binding });
  await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'empty_library_database');
  assert.equal(fs.statSync(path.join(zeroDir, 'prime.sqlite')).size, 0);
  assert.equal(fs.existsSync(path.join(zeroDir, 'prime.sqlite-wal')), false);
  assert.equal(fs.existsSync(path.join(zeroDir, 'souls')), false);

  // 8. Corrupt non-SQLite prime.sqlite -> fails closed, bytes unchanged
  const corruptDir = path.join(sb.root, 'corrupt-db-dir');
  fs.mkdirSync(corruptDir);
  fs.writeFileSync(path.join(corruptDir, 'migration.json'), JSON.stringify({ ...binding, phase: 'active' }));
  const corruptFile = path.join(corruptDir, 'prime.sqlite');
  fs.writeFileSync(corruptFile, 'this is definitely not a sqlite database file');
  const corruptHash = fileSha256(corruptFile);
  sb.writeConfig({ kernel: 'independent', memoryDir: corruptDir, libraryBinding: binding });
  await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'unknown_library_format');
  assert.equal(fileSha256(corruptFile), corruptHash);

  // 9. Foreign SQLite database (no meta table, user_version=1, and wrong format) -> fails closed, bytes unchanged
  for (const [name, setupSql] of [
    ['foreign-uv0', 'CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT)'],
    ['foreign-uv1-nometa', 'PRAGMA user_version=1; CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT)'],
    ['foreign-bad-format', "PRAGMA user_version=1; CREATE TABLE meta(name TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES('format','other')"],
  ]) {
    const fDir = path.join(sb.root, name);
    fs.mkdirSync(fDir);
    fs.writeFileSync(path.join(fDir, 'migration.json'), JSON.stringify({ ...binding, phase: 'active' }));
    const fFile = path.join(fDir, 'prime.sqlite');
    const fdb = new DatabaseSync(fFile);
    fdb.exec(setupSql);
    fdb.close();
    const beforeHash = fileSha256(fFile);
    sb.writeConfig({ kernel: 'independent', memoryDir: fDir, libraryBinding: binding });
    await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'unknown_library_format');
    assert.equal(fileSha256(fFile), beforeHash);
    assert.equal(fs.existsSync(path.join(fDir, 'souls')), false);
  }

  // 10. Legacy directory (memory.db present) fails closed
  const legacyDir = path.join(sb.root, 'legacy-dir');
  fs.mkdirSync(legacyDir);
  fs.writeFileSync(path.join(legacyDir, 'memory.db'), 'legacy');
  fs.writeFileSync(path.join(legacyDir, 'migration.json'), JSON.stringify({ ...binding, phase: 'active' }));
  sb.writeConfig({ kernel: 'independent', memoryDir: legacyDir, libraryBinding: binding });
  await assert.rejects(async () => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'legacy_directory_requires_migration');
  assert.equal(fs.existsSync(path.join(legacyDir, 'prime.sqlite')), false);

  sb.assertNoUnrelatedWrites();
});

test('fails closed on wrong library_id, generation, DB directory, or non-open state with zero DB mutation', async t => {
  const sb = createSandbox(t);
  const lib = createSyntheticLibrary(path.join(sb.root, 'identity-lib'), { journalModeDelete: true });
  const beforeHash = fileSha256(lib.dbFile);

  // Wrong library_id (even if migration.json was forged to match binding)
  const wrongIdBinding = { library_id: 'wrong-library-id', generation: lib.generation };
  fs.writeFileSync(lib.migFile, JSON.stringify({ ...wrongIdBinding, phase: 'active' }));
  sb.writeConfig({ kernel: 'independent', memoryDir: lib.dir, libraryBinding: wrongIdBinding });
  await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'library_binding_mismatch');
  assert.equal(fileSha256(lib.dbFile), beforeHash);
  assert.equal(fs.existsSync(path.join(lib.dir, 'souls')), false);

  // Wrong generation (even if migration.json was forged to match binding)
  const wrongGenBinding = { library_id: lib.library_id, generation: 'wrong-generation' };
  fs.writeFileSync(lib.migFile, JSON.stringify({ ...wrongGenBinding, phase: 'active' }));
  sb.writeConfig({ kernel: 'independent', memoryDir: lib.dir, libraryBinding: wrongGenBinding });
  await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'library_binding_mismatch');
  assert.equal(fileSha256(lib.dbFile), beforeHash);

  // Copied library in a different directory (DB meta.directory mismatch)
  const copiedDir = path.join(sb.root, 'copied-elsewhere');
  fs.mkdirSync(copiedDir);
  fs.copyFileSync(lib.dbFile, path.join(copiedDir, 'prime.sqlite'));
  fs.writeFileSync(
    path.join(copiedDir, 'migration.json'),
    JSON.stringify({ library_id: lib.library_id, generation: lib.generation, phase: 'active' }),
  );
  const copiedHash = fileSha256(path.join(copiedDir, 'prime.sqlite'));
  sb.writeConfig({
    kernel: 'independent',
    memoryDir: copiedDir,
    libraryBinding: { library_id: lib.library_id, generation: lib.generation },
  });
  await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'library_requires_rebind');
  assert.equal(fileSha256(path.join(copiedDir, 'prime.sqlite')), copiedHash);
  assert.equal(fs.existsSync(path.join(copiedDir, 'souls')), false);

  // Non-open DB state ('verified' / 'frozen') even if migration.json claims active
  for (const state of ['verified', 'frozen', 'importing']) {
    const restricted = createSyntheticLibrary(path.join(sb.root, 'state-' + state), {
      phase: 'active',
      state,
      journalModeDelete: true,
    });
    const rHash = fileSha256(restricted.dbFile);
    sb.writeConfig({
      kernel: 'independent',
      memoryDir: restricted.dir,
      libraryBinding: { library_id: restricted.library_id, generation: restricted.generation },
    });
    await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'library_restricted');
    assert.equal(fileSha256(restricted.dbFile), rHash);
    assert.equal(fs.existsSync(path.join(restricted.dir, 'souls')), false);
  }

  sb.assertNoUnrelatedWrites();
});

test('fails closed on migration.json missing, symlink, malformed, wrong phase, wrong identity, or wrong directory', async t => {
  const sb = createSandbox(t);
  const lib = createSyntheticLibrary(path.join(sb.root, 'mig-checks'), { phase: null, journalModeDelete: true });
  const binding = { library_id: lib.library_id, generation: lib.generation };
  const beforeHash = fileSha256(lib.dbFile);
  sb.writeConfig({ kernel: 'independent', memoryDir: lib.dir, libraryBinding: binding });

  // 1. Missing migration.json
  await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'missing_migration_manifest');
  assert.equal(fileSha256(lib.dbFile), beforeHash);

  // 2. Symlink/junction migration.json
  const linkTarget = path.join(sb.root, 'mig-target');
  fs.mkdirSync(linkTarget);
  fs.symlinkSync(linkTarget, lib.migFile, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'symlink_migration_manifest');
  if (process.platform === 'win32') fs.rmdirSync(lib.migFile);
  else fs.unlinkSync(lib.migFile);

  // 3. Empty & malformed JSON
  for (const raw of ['', '{bad json', '[]', '"active"']) {
    fs.writeFileSync(lib.migFile, raw, 'utf8');
    await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'invalid_migration_manifest');
  }

  // 4. Wrong phase (must be strictly 'active')
  for (const phase of ['verified', 'incomplete', 'rehearsal', 'rollback_verified', '', undefined]) {
    const obj = phase === undefined ? { ...binding } : { ...binding, phase };
    fs.writeFileSync(lib.migFile, JSON.stringify(obj), 'utf8');
    await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'migration_not_active');
  }

  // 5. Wrong library_id or generation in migration.json
  fs.writeFileSync(lib.migFile, JSON.stringify({ library_id: 'other', generation: lib.generation, phase: 'active' }));
  await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'migration_identity_mismatch');

  fs.writeFileSync(lib.migFile, JSON.stringify({ library_id: lib.library_id, generation: 'other', phase: 'active' }));
  await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'migration_identity_mismatch');

  // 6. Wrong directory / memoryDir in migration.json
  const wrongDir = path.join(sb.root, 'other-dir');
  fs.writeFileSync(lib.migFile, JSON.stringify({ ...binding, phase: 'active', directory: wrongDir }));
  await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'migration_directory_mismatch');

  fs.writeFileSync(lib.migFile, JSON.stringify({ ...binding, phase: 'active', memoryDir: wrongDir }));
  await assert.rejects(() => new PrimeMemoryEngine(loadPluginConfig()).init(), err => err?.code === 'migration_directory_mismatch');

  assert.equal(fileSha256(lib.dbFile), beforeHash);
  assert.equal(fs.existsSync(path.join(lib.dir, 'souls')), false);

  // 7. Matching directory in migration.json succeeds
  fs.writeFileSync(lib.migFile, JSON.stringify({ ...binding, phase: 'active', directory: lib.dir }));
  const engine = new PrimeMemoryEngine(loadPluginConfig());
  await engine.init();
  try {
    assert.equal(engine.ready, true);
  } finally {
    await engine.dispose();
  }
  sb.assertNoUnrelatedWrites();
});

test('mode=rw URI never creates missing DB and post-preflight TOCTOU swaps fail closed with zero mutation', async t => {
  const sb = createSandbox(t);

  // Direct Node 24 SQLite URI mode=rw check: must fail and must NOT create missing DB
  const absentDir = path.join(sb.root, 'uri-dir');
  fs.mkdirSync(absentDir);
  const absentFile = path.join(absentDir, 'prime.sqlite');
  const uri = toSqliteRwUri(absentFile);
  assert.match(uri, /^file:\/\/\/.*\?mode=rw$/);
  assert.throws(() => new DatabaseSync(uri));
  assert.equal(fs.existsSync(absentFile), false);

  // Post-preflight deletion: writer must fail closed and must NOT recreate prime.sqlite
  const delLib = createSyntheticLibrary(path.join(sb.root, 'toctou-del'), { journalModeDelete: true });
  const delBinding = { library_id: delLib.library_id, generation: delLib.generation };
  assert.equal(preflightManagedLibrary(delLib.dir, delBinding).file, delLib.dbFile);
  assert.throws(
    () => new CoreStore(delLib.dir, {
      libraryBinding: delBinding,
      _onAfterPreflight: () => fs.unlinkSync(delLib.dbFile),
    }),
    err => err?.code === 'missing_library',
  );
  assert.equal(fs.existsSync(delLib.dbFile), false);

  // Post-preflight DB swap to wrong identity in DELETE mode: writer rechecks BEFORE WAL/DDL and mutates 0 bytes
  const targetLib = createSyntheticLibrary(path.join(sb.root, 'toctou-swap-target'), { journalModeDelete: true });
  const decoyLib = createSyntheticLibrary(path.join(sb.root, 'toctou-swap-decoy'), { journalModeDelete: true });
  const decoyBytes = fs.readFileSync(decoyLib.dbFile);
  const decoyHash = digest(decoyBytes);
  const swapBinding = { library_id: targetLib.library_id, generation: targetLib.generation };
  assert.throws(
    () => new CoreStore(targetLib.dir, {
      libraryBinding: swapBinding,
      _onAfterPreflight: () => fs.writeFileSync(targetLib.dbFile, decoyBytes),
    }),
    err => err?.code === 'library_binding_mismatch',
  );
  assert.equal(fileSha256(targetLib.dbFile), decoyHash);
  assert.equal(fs.existsSync(targetLib.dbFile + '-wal'), false);

  // Post-preflight migration.json phase tamper: fails closed with 0 DB bytes mutated
  const migLib = createSyntheticLibrary(path.join(sb.root, 'toctou-mig'), { journalModeDelete: true });
  const migBeforeHash = fileSha256(migLib.dbFile);
  const migBinding = { library_id: migLib.library_id, generation: migLib.generation };
  assert.throws(
    () => new CoreStore(migLib.dir, {
      libraryBinding: migBinding,
      _onAfterPreflight: () => {
        fs.writeFileSync(migLib.migFile, JSON.stringify({ ...migBinding, phase: 'verified' }));
      },
    }),
    err => err?.code === 'migration_not_active',
  );
  assert.equal(fileSha256(migLib.dbFile), migBeforeHash);
  sb.assertNoUnrelatedWrites();
});

test('UI config save preserves previous libraryBinding and memoryDir unchanged without exposing credentials', async t => {
  const sb = createSandbox(t);
  const lib = createSyntheticLibrary(path.join(sb.root, 'ui-save-lib'));
  const distillSecret = 'sk-synthetic-distill-secret-999999';
  const embedSecret = 'sk-synthetic-embed-secret-888888';
  const originalBinding = { library_id: lib.library_id, generation: lib.generation };

  sb.writeConfig({
    kernel: 'independent',
    memoryDir: lib.dir,
    libraryBinding: originalBinding,
    mode: 'auto',
    distill: {
      enabled: true,
      direct: { baseURL: 'http://127.0.0.1:9/v1', apiKey: distillSecret, model: 'demo' },
    },
    embedding: {
      remote: { enabled: false, baseURL: 'http://127.0.0.1:9/v1', apiKey: embedSecret, model: 'demo' },
    },
  });

  const engine = new PrimeMemoryEngine(loadPluginConfig());
  await engine.init();
  try {
    const initialSanitized = engine.getSanitizedConfig();
    assert.equal(JSON.stringify(initialSanitized).includes(distillSecret), false);
    assert.equal(JSON.stringify(initialSanitized).includes(embedSecret), false);

    // Attempt UI config save with both legitimate changes and forbidden binding/credential overrides
    const saved = engine.updateConfig({
      mode: 'work',
      recall: { enabled: false },
      distill: { enabled: false, direct: { apiKey: 'sk-tampered-000000' } },
      embedding: { remote: { apiKey: 'sk-tampered-111111' } },
      kernel: 'legacy',
      memoryDir: path.join(sb.root, 'hijack-dir'),
      dshMemoryDir: path.join(sb.root, 'hijack-dir'),
      libraryBinding: { library_id: 'hijacked-id', generation: 'hijacked-gen' },
    });

    assert.equal(saved.mode, 'work');
    assert.equal(saved.recall.enabled, false);
    assert.equal(saved.distill.enabled, false);
    assert.equal(JSON.stringify(saved).includes(distillSecret), false);
    assert.equal(JSON.stringify(saved).includes(embedSecret), false);
    assert.equal(JSON.stringify(saved).includes('sk-tampered'), false);

    const persisted = JSON.parse(fs.readFileSync(sb.configPath, 'utf8'));
    assert.equal(persisted.kernel, 'independent');
    assert.equal(persisted.memoryDir, lib.dir);
    assert.deepEqual(persisted.libraryBinding, originalBinding);
    assert.equal(persisted.mode, 'work');
    assert.equal(persisted.recall.enabled, false);
    assert.equal(persisted.distill.enabled, false);
    assert.equal(persisted.distill.direct.apiKey, distillSecret);
    assert.equal(persisted.embedding.remote.apiKey, embedSecret);
  } finally {
    await engine.dispose();
  }

  // Reloading after UI save still binds cleanly to the exact same managed library
  const reloadedCfg = loadPluginConfig();
  assert.deepEqual(reloadedCfg.libraryBinding, originalBinding);
  assert.equal(reloadedCfg.mode, 'work');
  const engine2 = new PrimeMemoryEngine(reloadedCfg);
  await engine2.init();
  try {
    assert.equal(engine2.ready, true);
    assert.equal(engine2.getSelfCheck().library_id, lib.library_id);
  } finally {
    await engine2.dispose();
  }
  sb.assertNoUnrelatedWrites();
});

async function createHotWalViaSigkill(libDir, binding, key, content, env) {
  const script = [
    `import { CoreStore } from ${JSON.stringify(CORE_STORE_URL)};`,
    `const store = new CoreStore(${JSON.stringify(libDir)}, { libraryBinding: ${JSON.stringify(binding)} });`,
    `store.tx(() => store.save({ owner: '@local', key: ${JSON.stringify(key)}, content: ${JSON.stringify(content)} }));`,
    `process.stdout.write('READY\\n');`,
    `setInterval(() => {}, 10_000);`,
  ].join('\n');

  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for hot-WAL writer child: ${stderr}`));
      }, 10_000);
      const onData = () => {
        if (stdout.includes('READY\n')) {
          clearTimeout(timer);
          child.stdout.off('data', onData);
          child.off('exit', onExit);
          resolve();
        }
      };
      const onExit = (code, signal) => {
        clearTimeout(timer);
        child.stdout.off('data', onData);
        reject(new Error(`Hot-WAL writer child exited early (code=${code}, signal=${signal}): ${stderr}`));
      };
      child.stdout.on('data', onData);
      child.once('exit', onExit);
      onData();
    });
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      await once(child, 'exit').catch(() => {});
    }
  }
}

test('preflightManagedLibrary recovers hot-WAL SQLITE_READONLY_RECOVERY (264) safely without auto-creation or mutating invalid files', async t => {
  const sb = createSandbox(t);
  const childEnv = {
    ...process.env,
    PLUGIN_DATA: sb.pluginData,
    HOME: sb.homeDir,
    USERPROFILE: sb.homeDir,
    AGY_PRIME_MEMORY_CONFIG: sb.configPath,
    DSH_HOME: sb.dshHome,
  };

  // 1. Hot-WAL SIGKILL -> raw readOnly open may throw SQLITE_READONLY_RECOVERY (264),
  //    while preflightManagedLibrary recovers safely via mode=rw + PRAGMA query_only=ON
  const lib = createSyntheticLibrary(path.join(sb.root, 'hot-wal-active'));
  const binding = { library_id: lib.library_id, generation: lib.generation };
  sb.writeConfig({
    kernel: 'independent',
    memoryDir: lib.dir,
    libraryBinding: binding,
    distill: { enabled: false },
  });

  await createHotWalViaSigkill(lib.dir, binding, 'hot-wal-1', 'hot wal survived sigkill emerald_777', childEnv);
  const walFile = `${lib.dbFile}-wal`;
  assert.equal(fs.existsSync(walFile), true, 'SIGKILLed WAL writer must leave hot -wal sidecar');
  assert.ok(fs.statSync(walFile).size > 0, 'hot -wal sidecar must be non-empty');

  let roErr = null;
  let rawRo = null;
  try {
    rawRo = new DatabaseSync(lib.dbFile, { readOnly: true });
    rawRo.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1500');
    rawRo.prepare('PRAGMA user_version').get();
    rawRo.prepare("SELECT value FROM meta WHERE name='format'").get();
  } catch (err) {
    roErr = err;
  } finally {
    rawRo?.close();
  }
  // A writable, valid shared-memory index can make the raw read succeed.
  // Exercise SQLite's recovery error deterministically on those platforms.
  if (roErr) assert.equal(roErr.errcode, 264);
  const prepare = DatabaseSync.prototype.prepare;
  const mock = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...args) {
    if (sql === 'PRAGMA user_version' && this.isOpen !== false) {
      throw Object.assign(new Error('SQLITE_READONLY_RECOVERY'), { errcode: 264 });
    }
    return prepare.call(this, sql, ...args);
  }, { times: 1 });
  let pre;
  try {
    pre = preflightManagedLibrary(lib.dir, binding);
    assert.ok(mock.mock.callCount() >= 1);
    assert.equal(mock.mock.calls[0].error?.errcode, 264);
  } finally { mock.mock.restore(); }
  assert.equal(pre.file, lib.dbFile);

  // 2. Host-first PrimeMemoryEngine.init() restart directly after a second hot-WAL SIGKILL
  await createHotWalViaSigkill(lib.dir, binding, 'hot-wal-2', 'host first restart sapphire_888', childEnv);
  assert.equal(fs.existsSync(walFile), true);
  assert.ok(fs.statSync(walFile).size > 0);

  const engine = new PrimeMemoryEngine(loadPluginConfig());
  await engine.init();
  try {
    assert.equal(engine.ready, true);
    assert.equal(engine.searchL1({ query: 'emerald_777' }).results.length, 1);
    assert.equal(engine.searchL1({ query: 'sapphire_888' }).results.length, 1);
  } finally {
    await engine.dispose();
  }

  // 3. Hot-WAL SIGKILLed library with mismatched binding still fails closed
  const mismatchLib = createSyntheticLibrary(path.join(sb.root, 'hot-wal-mismatch'));
  const mismatchBinding = { library_id: mismatchLib.library_id, generation: mismatchLib.generation };
  await createHotWalViaSigkill(mismatchLib.dir, mismatchBinding, 'hot-wal-m', 'mismatch data', childEnv);
  const wrongBinding = { library_id: 'wrong-lib-id', generation: mismatchLib.generation };
  fs.writeFileSync(mismatchLib.migFile, JSON.stringify({ ...wrongBinding, phase: 'active' }), 'utf8');
  assert.throws(
    () => preflightManagedLibrary(mismatchLib.dir, wrongBinding),
    err => err?.code === 'library_binding_mismatch',
  );

  // 4. Missing prime.sqlite (even with a stray -wal file) never auto-creates prime.sqlite
  const missingDbDir = path.join(sb.root, 'wal-no-db');
  fs.mkdirSync(missingDbDir);
  fs.writeFileSync(path.join(missingDbDir, 'migration.json'), JSON.stringify({ ...binding, phase: 'active' }), 'utf8');
  fs.writeFileSync(path.join(missingDbDir, 'prime.sqlite-wal'), Buffer.alloc(64, 0xaa));
  assert.throws(
    () => preflightManagedLibrary(missingDbDir, binding),
    err => err?.code === 'missing_library',
  );
  assert.equal(fs.existsSync(path.join(missingDbDir, 'prime.sqlite')), false);

  // 5. Corrupt non-SQLite file (>=100 bytes) with a stray -wal file fails header check without mutation
  const corruptWalDir = path.join(sb.root, 'wal-corrupt-db');
  fs.mkdirSync(corruptWalDir);
  fs.writeFileSync(path.join(corruptWalDir, 'migration.json'), JSON.stringify({ ...binding, phase: 'active' }), 'utf8');
  const corruptDb = path.join(corruptWalDir, 'prime.sqlite');
  const corruptWal = `${corruptDb}-wal`;
  fs.writeFileSync(corruptDb, Buffer.alloc(256, 0x58));
  fs.writeFileSync(corruptWal, Buffer.alloc(64, 0x59));
  const corruptDbHash = fileSha256(corruptDb);
  const corruptWalHash = fileSha256(corruptWal);
  assert.throws(
    () => preflightManagedLibrary(corruptWalDir, binding),
    err => err?.code === 'unknown_library_format',
  );
  assert.equal(fileSha256(corruptDb), corruptDbHash);
  assert.equal(fileSha256(corruptWal), corruptWalHash);

  sb.assertNoUnrelatedWrites();
});
