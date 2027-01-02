import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { loadPluginConfig } from '../src/config.mjs';

const ENV_KEYS = ['LOCALAPPDATA', 'PLUGIN_DATA', 'HOME', 'USERPROFILE', 'AGY_PRIME_MEMORY_CONFIG', 'DSH_HOME'];

function createIsolatedEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-host-'));
  const saved = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const pluginData = path.join(root, 'plugin-data');
  const homeDir = path.join(root, 'home');
  const dshHome = path.join(root, 'dsh');
  process.env.LOCALAPPDATA = path.join(homeDir, 'AppData', 'Local');
  process.env.PLUGIN_DATA = pluginData;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.DSH_HOME = dshHome;
  process.env.AGY_PRIME_MEMORY_CONFIG = path.join(root, 'host.json');

  t.after(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  return { root, pluginData, homeDir, dshHome };
}

test('host and supervisor share a pinned primary; missing, paused and changed libraries stay offline', t => {
  const { root, pluginData } = createIsolatedEnv(t);
  const host = path.join(root, 'host.json');
  const target = path.join(root, 'primary.json');
  const binding = { library_id: 'managed-primary', generation: 'g1' };
  const cfg = { kernel: 'independent', mode: 'auto', memoryDir: path.join(root, 'primary'), libraryBinding: binding };
  const write = (p, obj) => fs.writeFileSync(p, JSON.stringify(obj));

  // Missing explicit AGY_PRIME_MEMORY_CONFIG must fail closed and never bootstrap default library
  process.env.AGY_PRIME_MEMORY_CONFIG = host;
  assert.throws(() => loadPluginConfig(), { code: 'missing_explicit_config' });
  assert.equal(fs.existsSync(path.join(pluginData, 'memory')), false);

  write(host, { ...cfg, managedConfig: target });
  write(path.join(root, 'identities.json'), { primary: binding });
  assert.throws(() => loadPluginConfig(), { code: 'invalid_managed_config' });
  write(target, cfg);
  assert.equal(loadPluginConfig()._configPath, target);
  write(target, { ...cfg, libraryBinding: { ...binding, generation: 'g2' } });
  assert.throws(() => loadPluginConfig(), { code: 'managed_config_mismatch' });
  process.env.AGY_PRIME_MEMORY_CONFIG = target;
  assert.throws(() => loadPluginConfig(), { code: 'managed_config_mismatch' });
  write(target, { ...cfg, libraryBinding: undefined });
  assert.throws(() => loadPluginConfig(), { code: 'invalid_library_binding' });
  write(target, cfg);
  fs.writeFileSync(path.join(root, 'paused'), '');
  assert.throws(() => loadPluginConfig(), { code: 'managed_library_paused' });
  assert.equal(fs.existsSync(cfg.memoryDir), false);
  assert.equal(fs.existsSync(path.join(pluginData, 'memory')), false);
});

test('identities.json UTF-8 BOM, Windows path normalization, type guards, and missing explicit config guard', t => {
  const { root, pluginData } = createIsolatedEnv(t);
  const host = path.join(root, 'host.json');
  const primaryCfgPath = path.join(root, 'primary.json');
  const personalCfgPath = path.join(root, 'personal.json');
  const pinsPath = path.join(root, 'identities.json');
  const primaryDir = path.join(root, 'primary');
  const personalDir = path.join(root, 'personal');
  const primaryBinding = { library_id: 'managed-primary', generation: 'g1' };
  const personalBinding = { library_id: 'managed-personal', generation: 'g2' };

  const writeRaw = (p, text) => fs.writeFileSync(p, text, 'utf8');
  const writeJson = (p, obj, bom = false) => writeRaw(p, `${bom ? '\uFEFF' : ''}${JSON.stringify(obj)}`);

  // UTF-8 BOM in identities.json, host.json, primary.json, and personal.json
  writeJson(pinsPath, { primary: primaryBinding, personal: personalBinding }, true);

  const primaryDirVariant = process.platform === 'win32'
    ? `${primaryDir.replaceAll('\\', '/').toUpperCase()}/`
    : `${primaryDir}${path.sep}`;
  const primaryCfgVariant = process.platform === 'win32'
    ? primaryCfgPath.replaceAll('\\', '/').toLowerCase()
    : path.join(root, '.', 'primary.json');

  writeJson(
    primaryCfgPath,
    {
      kernel: 'independent',
      mode: 'auto',
      memoryDir: primaryDirVariant,
      libraryBinding: primaryBinding,
    },
    true,
  );
  writeJson(
    host,
    {
      kernel: 'independent',
      mode: 'auto',
      memoryDir: primaryDir,
      libraryBinding: primaryBinding,
      managedConfig: primaryCfgVariant,
    },
    true,
  );

  process.env.AGY_PRIME_MEMORY_CONFIG = host;
  const loadedFromHost = loadPluginConfig();
  assert.equal(loadedFromHost._configPath, primaryCfgPath);
  assert.deepEqual(loadedFromHost.libraryBinding, primaryBinding);

  // Direct primary.json (including uppercase filename on Windows) enforces BOM identities.json + path match
  process.env.AGY_PRIME_MEMORY_CONFIG = process.platform === 'win32'
    ? path.join(root, 'PRIMARY.JSON')
    : primaryCfgPath;
  const loadedPrimary = loadPluginConfig();
  assert.deepEqual(loadedPrimary.libraryBinding, primaryBinding);

  // Direct personal.json with BOM identities.json + path variant succeeds
  writeJson(
    personalCfgPath,
    {
      kernel: 'independent',
      mode: 'auto',
      memoryDir: process.platform === 'win32' ? personalDir.replaceAll('\\', '/') : `${personalDir}${path.sep}`,
      libraryBinding: personalBinding,
    },
    true,
  );
  process.env.AGY_PRIME_MEMORY_CONFIG = personalCfgPath;
  const loadedPersonal = loadPluginConfig();
  assert.deepEqual(loadedPersonal.libraryBinding, personalBinding);

  // Non-string / relative memoryDir and non-string managedConfig fail closed without TypeError
  for (const badMemDir of [null, 123, ['primary'], '', '   ', 'primary']) {
    writeJson(primaryCfgPath, {
      kernel: 'independent',
      mode: 'auto',
      memoryDir: badMemDir,
      libraryBinding: primaryBinding,
    });
    process.env.AGY_PRIME_MEMORY_CONFIG = host;
    assert.throws(() => loadPluginConfig(), { code: 'managed_config_mismatch' });
    process.env.AGY_PRIME_MEMORY_CONFIG = primaryCfgPath;
    assert.throws(() => loadPluginConfig(), { code: 'managed_config_mismatch' });
  }

  for (const badManagedConfig of [null, 42, {}, '   ']) {
    writeJson(host, {
      kernel: 'independent',
      mode: 'auto',
      memoryDir: primaryDir,
      libraryBinding: primaryBinding,
      managedConfig: badManagedConfig,
    });
    process.env.AGY_PRIME_MEMORY_CONFIG = host;
    assert.throws(() => loadPluginConfig(), { code: 'invalid_managed_config' });
  }

  // Restore valid primary.json, then verify malformed/non-object identities.json fails closed cleanly
  writeJson(primaryCfgPath, {
    kernel: 'independent',
    mode: 'auto',
    memoryDir: primaryDir,
    libraryBinding: primaryBinding,
  });
  process.env.AGY_PRIME_MEMORY_CONFIG = primaryCfgPath;
  for (const badPins of ['null', '[]', '{not json']) {
    writeRaw(pinsPath, `\uFEFF${badPins}`);
    assert.throws(() => loadPluginConfig(), { code: 'invalid_managed_config' });
  }

  // Restore valid identities.json, then verify uppercase PRIMARY.JSON still respects paused marker on Windows
  writeJson(pinsPath, { primary: primaryBinding, personal: personalBinding }, true);
  fs.writeFileSync(path.join(root, 'paused'), '', 'utf8');
  process.env.AGY_PRIME_MEMORY_CONFIG = process.platform === 'win32'
    ? path.join(root, 'PRIMARY.JSON')
    : primaryCfgPath;
  assert.throws(() => loadPluginConfig(), { code: 'managed_library_paused' });

  // Missing explicit AGY_PRIME_MEMORY_CONFIG path fails closed without creating default memory dir
  process.env.AGY_PRIME_MEMORY_CONFIG = path.join(root, 'missing-dir', 'primary.json');
  assert.throws(() => loadPluginConfig(), { code: 'missing_explicit_config' });
  assert.equal(fs.existsSync(path.join(pluginData, 'memory')), false);
});

test('missing identity manifest blocks both direct and host-first startup', t => {
  const { root } = createIsolatedEnv(t);
  const role = path.join(root, 'primary.json');
  const alias = path.join(root, 'host.json');
  const cfg = { kernel: 'independent', memoryDir: path.join(root, 'primary'),
    libraryBinding: { library_id: 'managed-primary', generation: 'g1' } };
  fs.writeFileSync(role, JSON.stringify(cfg));
  fs.writeFileSync(alias, JSON.stringify({ ...cfg, managedConfig: role }));
  for (const file of [alias, role]) {
    process.env.AGY_PRIME_MEMORY_CONFIG = file;
    assert.throws(() => loadPluginConfig(), { code: 'invalid_managed_config' });
  }
  assert.equal(fs.existsSync(cfg.memoryDir), false);
});

test('resetting an installed Windows plugin does not provision a second empty library', t => {
  if (process.platform !== 'win32') return;
  const { homeDir } = createIsolatedEnv(t);
  const root = path.join(process.env.LOCALAPPDATA, 'PrimeMemory');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'identities.json'), '{}');
  const host = path.join(homeDir, '.gemini', 'config', 'plugins', 'prime-memory', 'config.json');
  delete process.env.AGY_PRIME_MEMORY_CONFIG;
  delete process.env.PLUGIN_DATA;
  assert.throws(() => loadPluginConfig(), { code: 'managed_config_mismatch' });
  fs.mkdirSync(path.dirname(host), { recursive: true });
  fs.writeFileSync(host, '{}');
  assert.throws(() => loadPluginConfig(), { code: 'managed_config_mismatch' });
});
