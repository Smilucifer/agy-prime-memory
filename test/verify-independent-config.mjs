import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULT_CONFIG, loadPluginConfig, resolveDefaultMemoryDir } from '../src/config.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_KEYS = [
  'PLUGIN_DATA',
  'PLUGIN_ROOT',
  'HOME',
  'USERPROFILE',
  'LOCALAPPDATA',
  'AGY_PRIME_MEMORY_CONFIG',
  'DSH_HOME',
  'PRIME_MEMORY_BYPASS',
];

function createSandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-indep-cfg-'));
  const saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];

  const pluginData = path.join(root, 'plugin-data');
  const homeDir = path.join(root, 'home');
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  const dshHome = path.join(root, 'dsh-home');
  const configPath = path.join(root, 'config.json');

  process.env.PLUGIN_DATA = pluginData;
  process.env.PLUGIN_ROOT = REPO_ROOT;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.LOCALAPPDATA = localAppData;
  process.env.DSH_HOME = dshHome;
  process.env.AGY_PRIME_MEMORY_CONFIG = configPath;
  process.env.PRIME_MEMORY_BYPASS = '0';

  t.after(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const writeJson = (filePath, value) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  };

  const childEnv = (extra = {}) => ({
    ...process.env,
    PLUGIN_DATA: pluginData,
    PLUGIN_ROOT: REPO_ROOT,
    HOME: homeDir,
    USERPROFILE: homeDir,
    LOCALAPPDATA: localAppData,
    DSH_HOME: dshHome,
    AGY_PRIME_MEMORY_CONFIG: configPath,
    PRIME_MEMORY_BYPASS: '0',
    ...extra,
  });

  return { root, pluginData, homeDir, localAppData, dshHome, configPath, writeJson, childEnv };
}

test('default independent config never probes DSH_HOME, ~/.dsh, or legacy package paths', (t) => {
  const sb = createSandbox(t);

  // Populate decoy legacy directories and package paths in both DSH_HOME and HOME/.dsh.
  const decoyDshMem = path.join(sb.dshHome, 'memory');
  const decoyHomeDshMem = path.join(sb.homeDir, '.dsh', 'memory');
  const decoyPkg = path.join(sb.dshHome, 'profiles', 'desktop', 'node_modules', 'dsh-prime-memory', 'dist');
  fs.mkdirSync(path.join(decoyDshMem, 'records'), { recursive: true });
  fs.writeFileSync(path.join(decoyDshMem, 'memory.db'), 'legacy-db', 'utf8');
  fs.mkdirSync(decoyHomeDshMem, { recursive: true });
  fs.writeFileSync(path.join(decoyHomeDshMem, 'memory.db'), 'legacy-home-db', 'utf8');
  fs.mkdirSync(decoyPkg, { recursive: true });
  fs.writeFileSync(path.join(decoyPkg, 'index.js'), 'export {};\n', 'utf8');

  assert.equal(Object.hasOwn(DEFAULT_CONFIG, 'dshMemoryDir'), false);
  assert.equal(Object.hasOwn(DEFAULT_CONFIG, 'dshPrimeMemoryPkg'), false);
  assert.equal(Object.hasOwn(DEFAULT_CONFIG.sessions, 'includeDsh'), false);

  delete process.env.AGY_PRIME_MEMORY_CONFIG;
  const cfg = loadPluginConfig();
  const expectedMemDir = path.join(sb.pluginData, 'memory');

  assert.equal(cfg.kernel, 'independent');
  assert.equal(cfg.memoryDir, expectedMemDir);
  assert.equal(resolveDefaultMemoryDir(), expectedMemDir);
  assert.equal(cfg.dshMemoryDir, undefined);
  assert.equal(cfg.dshPrimeMemoryPkg, undefined);
  assert.equal(Object.hasOwn(cfg.sessions, 'includeDsh'), false);
  assert.equal(cfg._daemonFile, path.join(expectedMemDir, 'agy-prime-memory-daemon.json'));
  assert.equal(cfg._lockFile, path.join(expectedMemDir, 'agy-prime-memory-daemon.lock'));
  assert.equal(cfg._cursorFile, path.join(expectedMemDir, 'agy-transcript-cursors.json'));
  assert.equal(cfg._logFile, path.join(expectedMemDir, 'agy-prime-memory.log'));
  assert.equal(cfg._sessionIndexDb, path.join(expectedMemDir, 'prime.sqlite'));
  assert.equal(cfg._soulDataDir, path.join(expectedMemDir, 'souls'));
  assert.equal(fs.existsSync(expectedMemDir), false);
});

test('config.example.json and current valid independent configs load cleanly', (t) => {
  const sb = createSandbox(t);
  const exampleRaw = fs.readFileSync(path.join(REPO_ROOT, 'config.example.json'), 'utf8');
  const exampleObj = JSON.parse(exampleRaw);

  assert.equal(exampleObj.kernel, 'independent');
  assert.equal(Object.hasOwn(exampleObj, 'dshMemoryDir'), false);
  assert.equal(Object.hasOwn(exampleObj, 'dshPrimeMemoryPkg'), false);
  assert.equal(Object.hasOwn(exampleObj.sessions || {}, 'includeDsh'), false);

  sb.writeJson(sb.configPath, exampleObj);
  const exampleCfg = loadPluginConfig();
  assert.equal(exampleCfg.kernel, 'independent');
  assert.equal(exampleCfg.memoryDir, path.join(sb.pluginData, 'memory'));

  // Current independent configs that still carry sessions.includeDsh=false remain compatible.
  const customDir = path.join(sb.root, 'synthetic-lib');
  sb.writeJson(sb.configPath, {
    kernel: 'independent',
    memoryDir: customDir,
    sessions: { enabled: true, includeDsh: false },
  });
  const compatCfg = loadPluginConfig();
  assert.equal(compatCfg.kernel, 'independent');
  assert.equal(compatCfg.memoryDir, customDir);
  assert.equal(Object.hasOwn(compatCfg.sessions, 'includeDsh'), false);
  assert.equal(fs.existsSync(customDir), false);
});

test('explicit legacy kernel and unsupported kernels fail closed without creating any directory', (t) => {
  const sb = createSandbox(t);
  const targetDir = path.join(sb.root, 'should-not-exist');

  for (const cfg of [
    { kernel: 'legacy' },
    { kernel: 'legacy', memoryDir: targetDir },
    { kernel: 'dsh', memoryDir: targetDir },
    { kernel: '', memoryDir: targetDir },
  ]) {
    sb.writeJson(sb.configPath, cfg);
    assert.throws(() => loadPluginConfig(), (err) => err?.code === 'unsupported_kernel');
  }

  assert.equal(fs.existsSync(targetDir), false);
  assert.equal(fs.existsSync(path.join(sb.pluginData, 'memory')), false);
});

test('legacy-only fields and conflicting residual fields fail closed instead of falling back to an empty library', (t) => {
  const sb = createSandbox(t);
  const legacyDir = path.join(sb.root, 'legacy-target');
  const validDir = path.join(sb.root, 'independent-target');
  const fakePkg = path.join(sb.root, 'fake-dsh-pkg');

  const rejectedConfigs = [
    // Legacy-only configs must never be ignored or redirected to PLUGIN_DATA/memory.
    { dshMemoryDir: legacyDir },
    { dshMemoryDir: '' },
    { dshPrimeMemoryPkg: fakePkg },
    { dshMemoryDir: legacyDir, dshPrimeMemoryPkg: fakePkg },
    { sessions: { enabled: true, includeDsh: true } },
    // Residual legacy fields alongside a valid independent config must be explicitly rejected.
    { kernel: 'independent', memoryDir: validDir, dshMemoryDir: legacyDir },
    { kernel: 'independent', memoryDir: validDir, dshMemoryDir: validDir },
    { kernel: 'independent', memoryDir: validDir, dshMemoryDir: '' },
    { kernel: 'independent', memoryDir: validDir, dshPrimeMemoryPkg: fakePkg },
    { kernel: 'independent', memoryDir: validDir, dshPrimeMemoryPkg: '' },
    { kernel: 'independent', memoryDir: validDir, sessions: { enabled: true, includeDsh: true } },
  ];

  for (const cfg of rejectedConfigs) {
    sb.writeJson(sb.configPath, cfg);
    assert.throws(() => loadPluginConfig(), (err) => err?.code === 'legacy_config_unsupported');
  }

  // Non-string, whitespace-only, or control-character memoryDir fails closed without falling back.
  for (const badMemDir of [null, 123, true, {}, ['dir'], '   ', 'bad\x00dir', 'bad\ndir', 'bad\tdir']) {
    sb.writeJson(sb.configPath, { kernel: 'independent', memoryDir: badMemDir });
    assert.throws(() => loadPluginConfig(), (err) => err?.code === 'invalid_memory_dir');
  }

  // Managed host alias and pinned role configs also reject residual legacy fields.
  const pairRoot = path.join(sb.root, 'managed-pair');
  const primaryDir = path.join(pairRoot, 'primary');
  const primaryCfg = path.join(pairRoot, 'primary.json');
  const hostCfg = path.join(pairRoot, 'host.json');
  const pinsPath = path.join(pairRoot, 'identities.json');
  const binding = { library_id: 'syn-primary', generation: 'g1' };

  sb.writeJson(pinsPath, { primary: binding });
  sb.writeJson(primaryCfg, { kernel: 'independent', memoryDir: primaryDir, libraryBinding: binding });
  sb.writeJson(hostCfg, {
    kernel: 'independent',
    memoryDir: primaryDir,
    libraryBinding: binding,
    managedConfig: primaryCfg,
    dshMemoryDir: legacyDir,
  });
  process.env.AGY_PRIME_MEMORY_CONFIG = hostCfg;
  assert.throws(() => loadPluginConfig(), (err) => err?.code === 'legacy_config_unsupported');

  sb.writeJson(hostCfg, {
    kernel: 'independent',
    memoryDir: primaryDir,
    libraryBinding: binding,
    managedConfig: primaryCfg,
  });
  sb.writeJson(primaryCfg, {
    kernel: 'independent',
    memoryDir: primaryDir,
    libraryBinding: binding,
    dshPrimeMemoryPkg: fakePkg,
  });
  assert.throws(() => loadPluginConfig(), (err) => err?.code === 'legacy_config_unsupported');

  assert.equal(fs.existsSync(legacyDir), false);
  assert.equal(fs.existsSync(validDir), false);
  assert.equal(fs.existsSync(primaryDir), false);
  assert.equal(fs.existsSync(path.join(sb.pluginData, 'memory')), false);
});

test('legacy memory.db or records directory fails closed for both explicit and default memoryDir', (t) => {
  const sb = createSandbox(t);

  // 1. Explicit memoryDir with memory.db
  const legacyDbDir = path.join(sb.root, 'explicit-legacy-db');
  fs.mkdirSync(legacyDbDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDbDir, 'memory.db'), 'legacy', 'utf8');
  sb.writeJson(sb.configPath, { kernel: 'independent', memoryDir: legacyDbDir });
  assert.throws(() => loadPluginConfig(), (err) => err?.code === 'legacy_directory_requires_migration');
  assert.equal(fs.existsSync(path.join(legacyDbDir, 'prime.sqlite')), false);

  // 2. Explicit memoryDir with records/
  const legacyRecordsDir = path.join(sb.root, 'explicit-legacy-records');
  fs.mkdirSync(path.join(legacyRecordsDir, 'records'), { recursive: true });
  sb.writeJson(sb.configPath, { kernel: 'independent', memoryDir: legacyRecordsDir });
  assert.throws(() => loadPluginConfig(), (err) => err?.code === 'legacy_directory_requires_migration');
  assert.equal(fs.existsSync(path.join(legacyRecordsDir, 'prime.sqlite')), false);

  // 3. Default PLUGIN_DATA/memory with memory.db
  const defaultMemDir = path.join(sb.pluginData, 'memory');
  fs.mkdirSync(defaultMemDir, { recursive: true });
  fs.writeFileSync(path.join(defaultMemDir, 'memory.db'), 'legacy', 'utf8');
  delete process.env.AGY_PRIME_MEMORY_CONFIG;
  assert.throws(() => loadPluginConfig(), (err) => err?.code === 'legacy_directory_requires_migration');
  assert.equal(fs.existsSync(path.join(defaultMemDir, 'prime.sqlite')), false);
});

test('setup.mjs only self-checks SQLite and FTS5 without installing packages or creating any library', (t) => {
  const sb = createSandbox(t);
  const missingConfig = path.join(sb.root, 'does-not-exist.json');
  const out = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'setup.mjs')], {
    cwd: REPO_ROOT,
    env: sb.childEnv({ AGY_PRIME_MEMORY_CONFIG: missingConfig }),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });

  assert.match(out, /SQLite and FTS5 available/i);
  assert.match(out, /No downloads/i);

  const setupUrl = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'setup.mjs')).href;
  for (const oldVersion of ['20.19.0', '22.15.9']) {
    const res = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `Object.defineProperty(process, 'versions', { value: { ...process.versions, node: ${JSON.stringify(oldVersion)} }, configurable: true }); await import(${JSON.stringify(setupUrl)});`,
      ],
      {
        cwd: REPO_ROOT,
        env: sb.childEnv({ AGY_PRIME_MEMORY_CONFIG: missingConfig }),
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10_000,
      },
    );
    assert.ifError(res.error);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /22\.16\.0/);
    assert.match(res.stderr, new RegExp(oldVersion.replaceAll('.', '\\.')));
  }

  assert.equal(fs.existsSync(path.join(sb.pluginData, 'memory')), false);
  assert.equal(fs.existsSync(path.join(sb.pluginData, 'runtime')), false);
  assert.equal(fs.existsSync(missingConfig), false);
});

test('daemon fails closed on misused legacy configs without creating directories or lock files', (t) => {
  const sb = createSandbox(t);
  const legacyDir = path.join(sb.root, 'daemon-legacy-dir');
  const otherDir = path.join(sb.root, 'daemon-other-dir');

  for (const badCfg of [
    { dshMemoryDir: legacyDir },
    { kernel: 'legacy', memoryDir: otherDir },
    { kernel: 'independent', memoryDir: otherDir, dshMemoryDir: legacyDir },
  ]) {
    sb.writeJson(sb.configPath, badCfg);
    const res = spawnSync(process.execPath, [path.join(REPO_ROOT, 'src', 'daemon.mjs')], {
      cwd: REPO_ROOT,
      env: sb.childEnv(),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    });
    assert.ifError(res.error);
    assert.notEqual(res.status, 0);
  }

  assert.equal(fs.existsSync(legacyDir), false);
  assert.equal(fs.existsSync(otherDir), false);
  assert.equal(fs.existsSync(path.join(sb.pluginData, 'memory')), false);
});
