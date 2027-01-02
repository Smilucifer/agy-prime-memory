import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadPluginConfig, resolveRealPathForMatch } from '../src/config.mjs';
import { CoreStore } from '../src/core-store.mjs';
import {
  assertManagedDaemonConfig,
  ensureDaemonRunning,
  formatRedactedCrashSummary,
  isPidAlive,
  probeHealthyDaemon,
  probeLiveDaemon,
  startDaemonEngineServer,
  waitForHealthyDaemon,
} from '../src/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAEMON_PATH = path.join(ROOT, 'src', 'daemon.mjs');
const SERVER_URL = pathToFileURL(path.join(ROOT, 'src', 'server.mjs')).href;
const CONFIG_URL = pathToFileURL(path.join(ROOT, 'src', 'config.mjs')).href;

function makeSandboxEnv(root, configPath, extra = {}) {
  const pluginData = path.join(root, 'plugin-data');
  const homeDir = path.join(root, 'home');
  const dshHome = path.join(root, 'no-legacy-dsh');
  fs.mkdirSync(pluginData, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  return {
    ...process.env,
    PLUGIN_DATA: pluginData,
    HOME: homeDir,
    USERPROFILE: homeDir,
    AGY_PRIME_MEMORY_CONFIG: configPath,
    DSH_HOME: dshHome,
    PRIME_MEMORY_BYPASS: '0',
    NO_PROXY: '*',
    ...extra,
  };
}

function loadConfigWithEnv(env) {
  const saved = {};
  const keys = [
    'PLUGIN_DATA',
    'PLUGIN_ROOT',
    'HOME',
    'USERPROFILE',
    'AGY_PRIME_MEMORY_CONFIG',
    'DSH_HOME',
    'PRIME_MEMORY_BYPASS',
  ];
  for (const k of keys) {
    saved[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    return loadPluginConfig();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

async function withCodeVersion(version, fn) {
  const prev = process.env.AGY_PRIME_MEMORY_CODE_VERSION;
  if (version === undefined) delete process.env.AGY_PRIME_MEMORY_CODE_VERSION;
  else process.env.AGY_PRIME_MEMORY_CODE_VERSION = version;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.AGY_PRIME_MEMORY_CODE_VERSION;
    else process.env.AGY_PRIME_MEMORY_CODE_VERSION = prev;
  }
}

function initSyntheticLibrary(memDir) {
  const store = new CoreStore(memDir);
  const identity = store.identity();
  store.close();
  fs.writeFileSync(path.join(memDir, 'migration.json'), JSON.stringify({ phase: 'active', ...identity }));
  return identity;
}

async function waitForExit(child, timeoutMs = 15_000) {
  if (!child) return null;
  if (child.exitCode !== null) return child.exitCode;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for child pid=${child.pid} to exit`));
    }, timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function waitForPidExit(pid, timeoutMs = 8_000) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 80));
  }
  return !isPidAlive(pid);
}

async function stopDaemonGracefully(info) {
  if (!info) return;
  if (info.port && info.token) {
    try {
      await fetch(`http://127.0.0.1:${info.port}/api/v1/shutdown`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${info.token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(2000),
      });
    } catch {
      // ignore if already stopped
    }
  }
  if (Number.isInteger(info.pid) && info.pid > 0 && info.pid !== process.pid) {
    const exited = await waitForPidExit(info.pid, 5000);
    if (!exited) {
      try {
        process.kill(info.pid, 'SIGKILL');
      } catch {
        // ignore
      }
      await waitForPidExit(info.pid, 3000);
    }
  }
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill('SIGKILL');
  } catch {
    // ignore
  }
  try {
    await waitForExit(child, 5000);
  } catch {
    // ignore
  }
}

function createFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-daemon-ready-'));
  const children = [];
  const daemons = [];
  const servers = [];
  t.after(async () => {
    for (const d of daemons.splice(0)) {
      await stopDaemonGracefully(d);
    }
    for (const s of servers.splice(0)) {
      await new Promise((resolve) => s.close(() => resolve()));
    }
    for (const c of children.splice(0)) {
      await stopChild(c);
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return { root, children, daemons, servers };
}

test('probeLiveDaemon is read-only, validates /health PID+binding+memoryDir, blocks redirects, and preserves strict descriptor schemas', async (t) => {
  const { root, children, daemons, servers } = createFixture(t);
  const memDir = path.join(root, 'lib-a');
  const identity = initSyntheticLibrary(memDir);
  const cfgPath = path.join(root, 'config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      kernel: 'independent',
      memoryDir: memDir,
      libraryBinding: identity,
      daemon: { host: '127.0.0.1', port: 0 },
    }),
    'utf8',
  );
  const env = makeSandboxEnv(root, cfgPath, { AGY_PRIME_MEMORY_CODE_VERSION: 'v-live-1' });
  const cfg = loadConfigWithEnv(env);

  const proc = spawn(process.execPath, [DAEMON_PATH], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  children.push(proc);
  let stderr = '';
  proc.stderr.on('data', (c) => {
    stderr += c.toString('utf8');
  });

  const live = await waitForHealthyDaemon(cfg._daemonFile, 15_000, { cfg });
  assert.ok(live, `Managed daemon failed to become ready: ${stderr}`);
  daemons.push(live);

  // Verify strict schemas on prime-host.json and agy-prime-memory-daemon.json (no extra keys).
  const hostDesc = JSON.parse(fs.readFileSync(path.join(memDir, 'prime-host.json'), 'utf8'));
  assert.deepEqual(Object.keys(hostDesc).sort(), [
    'generation',
    'host',
    'library_id',
    'pid',
    'port',
    'ready',
  ]);
  const daemonDesc = JSON.parse(fs.readFileSync(cfg._daemonFile, 'utf8'));
  assert.deepEqual(Object.keys(daemonDesc).sort(), [
    'codeVersion',
    'configPath',
    'dshMemoryDir',
    'excludedWorkspaces',
    'generation',
    'host',
    'library_id',
    'pid',
    'port',
    'ready',
    'soulDataDir',
    'startedAt',
    'token',
  ]);

  // Verify /health with daemon token returns .pid, .library_id, .generation, .ready, .memoryDir
  const healthResp = await fetch(`http://127.0.0.1:${live.port}/health`, {
    headers: { Authorization: `Bearer ${live.token}` },
    redirect: 'error',
  });
  assert.equal(healthResp.status, 200);
  const health = await healthResp.json();
  assert.equal(health.ok, true);
  assert.equal(health.ready, true);
  assert.equal(health.pid, proc.pid);
  assert.equal(health.library_id, identity.library_id);
  assert.equal(health.generation, identity.generation);
  assert.equal(resolveRealPathForMatch(health.memoryDir), resolveRealPathForMatch(memDir));

  // probeLiveDaemon has zero side effects even when local codeVersion differs
  await withCodeVersion('v-live-different', async () => {
    const probed = await probeLiveDaemon(cfg._daemonFile, 1200, { cfg });
    assert.ok(probed);
    assert.equal(probed.pid, proc.pid);
    assert.equal(proc.exitCode, null);

    // Mismatched library_id or generation must return null without disturbing the daemon
    const wrongLib = await probeLiveDaemon(cfg._daemonFile, 1200, {
      expectedBinding: { library_id: 'other-lib', generation: identity.generation },
      expectedMemoryDir: memDir,
    });
    assert.equal(wrongLib, null);

    const wrongGen = await probeLiveDaemon(cfg._daemonFile, 1200, {
      expectedBinding: { library_id: identity.library_id, generation: 'other-gen' },
      expectedMemoryDir: memDir,
    });
    assert.equal(wrongGen, null);
    assert.equal(proc.exitCode, null);
  });

  // Never follow HTTP redirects on /health
  let redirectTargetHits = 0;
  const targetSrv = http.createServer((_req, res) => {
    redirectTargetHits++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        ready: true,
        pid: process.pid,
        library_id: identity.library_id,
        generation: identity.generation,
        memoryDir: memDir,
      }),
    );
  });
  targetSrv.listen(0, '127.0.0.1');
  await once(targetSrv, 'listening');
  servers.push(targetSrv);

  const redirectSrv = http.createServer((_req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${targetSrv.address().port}/health` });
    res.end();
  });
  redirectSrv.listen(0, '127.0.0.1');
  await once(redirectSrv, 'listening');
  servers.push(redirectSrv);

  const redirectDescFile = path.join(root, 'redirect-daemon.json');
  fs.writeFileSync(
    redirectDescFile,
    JSON.stringify({
      host: '127.0.0.1',
      port: redirectSrv.address().port,
      token: 'synthetic-token',
      pid: process.pid,
      ready: true,
      library_id: identity.library_id,
      generation: identity.generation,
      dshMemoryDir: memDir,
    }),
    'utf8',
  );
  assert.equal(await probeLiveDaemon(redirectDescFile, 1200, { cfg }), null);
  assert.equal(redirectTargetHits, 0, 'probeLiveDaemon must never follow redirects');

  // /health PID mismatch must be rejected
  const wrongPidSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        ready: true,
        pid: process.pid + 999999,
        library_id: identity.library_id,
        generation: identity.generation,
        memoryDir: memDir,
      }),
    );
  });
  wrongPidSrv.listen(0, '127.0.0.1');
  await once(wrongPidSrv, 'listening');
  servers.push(wrongPidSrv);

  const wrongPidDescFile = path.join(root, 'wrong-pid-daemon.json');
  fs.writeFileSync(
    wrongPidDescFile,
    JSON.stringify({
      host: '127.0.0.1',
      port: wrongPidSrv.address().port,
      token: 'synthetic-token',
      pid: process.pid,
      ready: true,
      library_id: identity.library_id,
      generation: identity.generation,
      dshMemoryDir: memDir,
    }),
    'utf8',
  );
  assert.equal(await probeLiveDaemon(wrongPidDescFile, 1200, { cfg }), null);

  // Graceful stop removes owned descriptors + lock
  await stopDaemonGracefully(live);
  assert.equal(await waitForExit(proc, 8000), 0);
  assert.equal(fs.existsSync(path.join(memDir, 'prime-host.json')), false);
  assert.equal(fs.existsSync(cfg._daemonFile), false);
  assert.equal(fs.existsSync(cfg._lockFile), false);
});

test('healthy managed daemon is never stopped by differing codeVersion or unmanaged clients, while valid unmanaged keeps version restart without signalling unrelated processes', async (t) => {
  const { root, children, daemons, servers } = createFixture(t);

  // Part A: Managed daemon resists version mismatch and unmanaged client probes/daemon startups
  const managedDir = path.join(root, 'managed-lib');
  const managedId = initSyntheticLibrary(managedDir);
  const managedCfgPath = path.join(root, 'managed.json');
  fs.writeFileSync(
    managedCfgPath,
    JSON.stringify({
      kernel: 'independent',
      memoryDir: managedDir,
      libraryBinding: managedId,
      daemon: { host: '127.0.0.1', port: 0 },
    }),
    'utf8',
  );
  const managedEnv = makeSandboxEnv(root, managedCfgPath, {
    AGY_PRIME_MEMORY_CODE_VERSION: 'v-managed-old',
  });
  const managedCfg = loadConfigWithEnv(managedEnv);

  const managedProc = spawn(process.execPath, [DAEMON_PATH], {
    env: managedEnv,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  children.push(managedProc);
  const managedLive = await waitForHealthyDaemon(managedCfg._daemonFile, 15_000, { cfg: managedCfg });
  assert.ok(managedLive, 'Managed daemon must become ready');
  daemons.push(managedLive);

  await withCodeVersion('v-managed-new', async () => {
    // Unmanaged caller calling probeHealthyDaemon must NOT stop healthy managed daemon
    const fromUnmanaged = await probeHealthyDaemon(managedCfg._daemonFile, 1200);
    assert.ok(fromUnmanaged);
    assert.equal(fromUnmanaged.pid, managedProc.pid);
    assert.equal(managedProc.exitCode, null);

    // Managed caller calling probeHealthyDaemon must NOT stop healthy managed daemon
    const fromManaged = await probeHealthyDaemon(managedCfg._daemonFile, 1200, {
      cfg: managedCfg,
      allowVersionRestart: true,
    });
    assert.ok(fromManaged);
    assert.equal(fromManaged.pid, managedProc.pid);
    assert.equal(managedProc.exitCode, null);
  });

  // Unmanaged daemon.mjs with different codeVersion pointing at the managed dir must exit 0 without stopping it
  const unmanagedCfgPointingToManaged = path.join(root, 'unmanaged-on-managed.json');
  fs.writeFileSync(
    unmanagedCfgPointingToManaged,
    JSON.stringify({
      kernel: 'independent',
      memoryDir: managedDir,
      daemon: { host: '127.0.0.1', port: 0 },
    }),
    'utf8',
  );
  const intruder = spawn(process.execPath, [DAEMON_PATH], {
    env: makeSandboxEnv(root, unmanagedCfgPointingToManaged, {
      AGY_PRIME_MEMORY_CODE_VERSION: 'v-intruder-diff',
    }),
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  children.push(intruder);
  assert.equal(await waitForExit(intruder, 10_000), 0);
  assert.equal(managedProc.exitCode, null, 'Healthy managed daemon must stay alive');
  const stillAlive = await probeLiveDaemon(managedCfg._daemonFile, 1200, { cfg: managedCfg });
  assert.equal(stillAlive?.pid, managedProc.pid);

  await stopDaemonGracefully(managedLive);
  assert.equal(await waitForExit(managedProc, 8000), 0);

  // Part B: Valid unmanaged daemon preserves explicit version restart while probeLiveDaemon stays non-mutating
  const unmanagedDir = path.join(root, 'unmanaged-lib');
  const unmanagedCfgPath = path.join(root, 'unmanaged.json');
  fs.writeFileSync(
    unmanagedCfgPath,
    JSON.stringify({
      kernel: 'independent',
      memoryDir: unmanagedDir,
      daemon: { host: '127.0.0.1', port: 0 },
    }),
    'utf8',
  );
  const unmanagedEnv = makeSandboxEnv(root, unmanagedCfgPath, {
    AGY_PRIME_MEMORY_CODE_VERSION: 'v-unmanaged-1',
  });
  const unmanagedCfg = loadConfigWithEnv(unmanagedEnv);

  const unmanagedProc = spawn(process.execPath, [DAEMON_PATH], {
    env: unmanagedEnv,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  children.push(unmanagedProc);
  const unmanagedLive = await waitForHealthyDaemon(unmanagedCfg._daemonFile, 15_000);
  assert.ok(unmanagedLive, 'Unmanaged daemon must become ready');
  daemons.push(unmanagedLive);

  await withCodeVersion('v-unmanaged-2', async () => {
    // probeLiveDaemon and allowVersionRestart:false do NOT restart
    assert.equal((await probeLiveDaemon(unmanagedCfg._daemonFile, 1200))?.pid, unmanagedProc.pid);
    assert.equal(
      (await probeHealthyDaemon(unmanagedCfg._daemonFile, 1200, { allowVersionRestart: false }))?.pid,
      unmanagedProc.pid,
    );
    assert.equal(unmanagedProc.exitCode, null);

    // Explicit version restart stops valid unmanaged daemon cleanly
    const restarted = await probeHealthyDaemon(unmanagedCfg._daemonFile, 1200, {
      allowVersionRestart: true,
    });
    assert.equal(restarted, null);
    assert.equal(await waitForExit(unmanagedProc, 8000), 0);
  });

  // Part C: Never signal an unrelated live process when /api/v1/shutdown fails
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  children.push(sleeper);
  assert.ok(isPidAlive(sleeper.pid));

  const mockSrv = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          ready: true,
          pid: sleeper.pid,
          codeVersion: 'v-unrelated-old',
        }),
      );
      return;
    }
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'shutdown_refused' }));
  });
  mockSrv.listen(0, '127.0.0.1');
  await once(mockSrv, 'listening');
  servers.push(mockSrv);

  const unrelatedDesc = path.join(root, 'unrelated-daemon.json');
  fs.writeFileSync(
    unrelatedDesc,
    JSON.stringify({
      host: '127.0.0.1',
      port: mockSrv.address().port,
      token: 'mock-token',
      pid: sleeper.pid,
      ready: true,
      codeVersion: 'v-unrelated-old',
    }),
    'utf8',
  );

  await withCodeVersion('v-unrelated-new', async () => {
    await probeHealthyDaemon(unrelatedDesc, 800, { allowVersionRestart: true });
  });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(sleeper.exitCode, null, 'Unrelated process must never be signalled');
  assert.equal(isPidAlive(sleeper.pid), true);
});

test('managed caller enforces pinned binding on attach and refuses stale mismatched credentials', async (t) => {
  const { root, children, daemons } = createFixture(t);

  const dirA = path.join(root, 'lib-a');
  const dirB = path.join(root, 'lib-b');
  const idA = initSyntheticLibrary(dirA);
  const idB = initSyntheticLibrary(dirB);

  const cfgAPath = path.join(root, 'cfg-a.json');
  const cfgBPath = path.join(root, 'cfg-b.json');
  fs.writeFileSync(
    cfgAPath,
    JSON.stringify({
      kernel: 'independent',
      memoryDir: dirA,
      libraryBinding: idA,
      daemon: { host: '127.0.0.1', port: 0 },
    }),
    'utf8',
  );
  fs.writeFileSync(
    cfgBPath,
    JSON.stringify({
      kernel: 'independent',
      memoryDir: dirB,
      libraryBinding: idB,
      daemon: { host: '127.0.0.1', port: 0 },
    }),
    'utf8',
  );

  const envA = makeSandboxEnv(root, cfgAPath);
  const envB = makeSandboxEnv(root, cfgBPath);
  const cfgA = loadConfigWithEnv(envA);
  const cfgB = loadConfigWithEnv(envB);

  const procA = spawn(process.execPath, [DAEMON_PATH], {
    env: envA,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  children.push(procA);
  const liveA = await waitForHealthyDaemon(cfgA._daemonFile, 15_000, { cfg: cfgA });
  assert.ok(liveA);
  daemons.push(liveA);

  // Plant Library A's live descriptor into Library B's directory (mismatched live credentials)
  fs.copyFileSync(cfgA._daemonFile, cfgB._daemonFile);

  // Managed caller for Library B must refuse to attach/proxy to Library A and must NOT stop Library A
  await assert.rejects(
    () => ensureDaemonRunning(cfgB, 5000),
    (err) => err?.code === 'daemon_binding_mismatch',
  );
  assert.equal(procA.exitCode, null, 'Daemon A must remain untouched');
  assert.equal((await probeLiveDaemon(cfgA._daemonFile, 1200, { cfg: cfgA }))?.pid, procA.pid);

  // Now replace Library B's descriptor with stale DEAD credentials; ensureDaemonRunning must recover and boot B
  fs.writeFileSync(
    cfgB._daemonFile,
    JSON.stringify({
      host: '127.0.0.1',
      port: 1,
      token: 'stale-dead-token',
      pid: 999999,
      ready: true,
      library_id: idB.library_id,
      generation: 'stale-old-generation',
      dshMemoryDir: dirB,
    }),
    'utf8',
  );

  // Run ensureDaemonRunning with sandbox env applied temporarily so detached daemon.mjs inherits sandbox env
  const envKeys = [
    'PLUGIN_DATA',
    'HOME',
    'USERPROFILE',
    'AGY_PRIME_MEMORY_CONFIG',
    'DSH_HOME',
    'PRIME_MEMORY_BYPASS',
    'NO_PROXY',
  ];
  const savedEnv = {};
  for (const k of envKeys) {
    savedEnv[k] = process.env[k];
    process.env[k] = envB[k];
  }
  let liveB;
  try {
    liveB = await ensureDaemonRunning(cfgB, 15_000);
  } finally {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
  assert.ok(liveB);
  daemons.push(liveB);
  assert.notEqual(liveB.pid, liveA.pid);
  assert.equal(liveB.health.library_id, idB.library_id);
  assert.equal(liveB.health.generation, idB.generation);
  assert.equal(resolveRealPathForMatch(liveB.health.memoryDir), resolveRealPathForMatch(dirB));

  // Verify startDaemonEngineServer refuses mismatched libraryBinding on disk without writing descriptors
  await stopDaemonGracefully(liveB);
  const wrongCfgPath = path.join(root, 'cfg-b-wrong.json');
  fs.writeFileSync(
    wrongCfgPath,
    JSON.stringify({
      kernel: 'independent',
      memoryDir: dirB,
      libraryBinding: { library_id: idB.library_id, generation: 'wrong-generation' },
      daemon: { host: '127.0.0.1', port: 0 },
    }),
    'utf8',
  );
  const wrongCfg = loadConfigWithEnv(makeSandboxEnv(root, wrongCfgPath));
  await assert.rejects(() => startDaemonEngineServer({ cfg: wrongCfg, httpOnly: true }));
  assert.equal(fs.existsSync(wrongCfg._daemonFile), false);
  assert.equal(fs.existsSync(path.join(dirB, 'prime-host.json')), false);
});

test('managed daemon never starts in missing memory directory and never creates it', async (t) => {
  const { root, children } = createFixture(t);
  const missingDir = path.join(root, 'missing-managed-memory-dir');
  const cfgPath = path.join(root, 'missing-cfg.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      kernel: 'independent',
      memoryDir: missingDir,
      libraryBinding: { library_id: 'lib-missing-1', generation: 'gen-missing-1' },
      daemon: { host: '127.0.0.1', port: 0 },
    }),
    'utf8',
  );
  const env = makeSandboxEnv(root, cfgPath);
  const syntheticMissingCfg = {
    kernel: 'independent',
    memoryDir: missingDir,
    dshMemoryDir: missingDir,
    libraryBinding: { library_id: 'lib-missing-1', generation: 'gen-missing-1' },
    daemon: { host: '127.0.0.1', port: 0 },
    _configPath: cfgPath,
    _daemonFile: path.join(missingDir, 'agy-prime-memory-daemon.json'),
    _lockFile: path.join(missingDir, 'agy-prime-memory-daemon.lock'),
  };

  assert.throws(
    () => assertManagedDaemonConfig(syntheticMissingCfg),
    (err) => err?.code === 'managed_memory_dir_missing',
  );
  await assert.rejects(
    () => startDaemonEngineServer({ cfg: syntheticMissingCfg, httpOnly: true }),
    (err) => err?.code === 'managed_memory_dir_missing',
  );
  await assert.rejects(
    () => ensureDaemonRunning(syntheticMissingCfg, 3000),
    (err) => err?.code === 'managed_memory_dir_missing',
  );
  assert.equal(fs.existsSync(missingDir), false, 'Missing memoryDir must not be created');

  const proc = spawn(process.execPath, [DAEMON_PATH], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  children.push(proc);
  let stderr = '';
  proc.stderr.on('data', (c) => {
    stderr += c.toString('utf8');
  });
  const code = await waitForExit(proc, 10_000);
  assert.equal(code, 1);
  assert.equal(fs.existsSync(missingDir), false, 'daemon.mjs must not create missing managed memoryDir');
  assert.match(stderr, /managed crash \(kind=startup_error,/);
  assert.equal(stderr.includes(missingDir), false, 'Managed startup crash log must not leak local paths');
});

test('cleans owned descriptors and lock on uncaughtException and synchronous exit with redacted managed crash logs', async (t) => {
  const { root, children } = createFixture(t);

  // Unit check for formatRedactedCrashSummary secret redaction
  const secretErr = new Error(
    'boom Authorization: Bearer fake_bearer_secret_9876543210 sk-fake-secret-key-abcdef123456 token=fake_token_xyz987654321',
  );
  secretErr.code = 'deadbeef0123456789deadbeef0123456789';
  const summary = formatRedactedCrashSummary('uncaughtException', secretErr);
  assert.equal(summary, '[agy-prime-memory] managed crash (kind=uncaughtException, name=Error, code=none)');

  // Part A: uncaughtException in managed daemon cleans owned descriptors + lock and redacts secrets
  const crashDir = path.join(root, 'crash-lib');
  const crashId = initSyntheticLibrary(crashDir);
  const crashCfgPath = path.join(root, 'crash-cfg.json');
  fs.writeFileSync(
    crashCfgPath,
    JSON.stringify({
      kernel: 'independent',
      memoryDir: crashDir,
      libraryBinding: crashId,
      daemon: { host: '127.0.0.1', port: 0 },
    }),
    'utf8',
  );
  const crashEnv = makeSandboxEnv(root, crashCfgPath);
  const crashCfg = loadConfigWithEnv(crashEnv);

  const crashScriptPath = path.join(root, 'run-crash.mjs');
  fs.writeFileSync(
    crashScriptPath,
    [
      `import fs from 'node:fs';`,
      `import path from 'node:path';`,
      `import { loadPluginConfig } from ${JSON.stringify(CONFIG_URL)};`,
      `import { startDaemonEngineServer } from ${JSON.stringify(SERVER_URL)};`,
      `const cfg = loadPluginConfig();`,
      `fs.writeFileSync(cfg._lockFile, JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + '\\n', 'utf8');`,
      `const releaseLock = () => { try { const cur = JSON.parse(fs.readFileSync(cfg._lockFile, 'utf8')); if (cur.pid === process.pid) fs.unlinkSync(cfg._lockFile); } catch {} };`,
      `await startDaemonEngineServer({ cfg, httpOnly: true, onCleanup: releaseLock, installCrashHandlers: true });`,
      `if (!fs.existsSync(cfg._daemonFile) || !fs.existsSync(path.join(cfg.memoryDir, 'prime-host.json'))) process.exit(99);`,
      `setTimeout(() => {`,
      `  const err = new Error('Authorization: Bearer fake_bearer_secret_9876543210 sk-fake-secret-key-abcdef123456 token=fake_token_xyz987654321');`,
      `  err.code = 'E_SYNTHETIC_CRASH';`,
      `  throw err;`,
      `}, 50);`,
    ].join('\n'),
    'utf8',
  );

  const crashProc = spawn(process.execPath, [crashScriptPath], {
    env: crashEnv,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  children.push(crashProc);
  let crashStderr = '';
  crashProc.stderr.on('data', (c) => {
    crashStderr += c.toString('utf8');
  });
  assert.equal(await waitForExit(crashProc, 15_000), 1);
  assert.equal(fs.existsSync(path.join(crashDir, 'prime-host.json')), false);
  assert.equal(fs.existsSync(crashCfg._daemonFile), false);
  assert.equal(fs.existsSync(crashCfg._lockFile), false);
  assert.match(crashStderr, /managed crash \(kind=uncaughtException, name=Error, code=E_SYNTHETIC_CRASH\)/);
  assert.equal(crashStderr.includes('fake_bearer_secret_9876543210'), false);
  assert.equal(crashStderr.includes('sk-fake-secret-key-abcdef123456'), false);
  assert.equal(crashStderr.includes('fake_token_xyz987654321'), false);

  // Part B: synchronous process.exit(2) cleans owned descriptors + lock
  const exitScriptPath = path.join(root, 'run-sync-exit.mjs');
  fs.writeFileSync(
    exitScriptPath,
    [
      `import fs from 'node:fs';`,
      `import path from 'node:path';`,
      `import { loadPluginConfig } from ${JSON.stringify(CONFIG_URL)};`,
      `import { startDaemonEngineServer } from ${JSON.stringify(SERVER_URL)};`,
      `const cfg = loadPluginConfig();`,
      `fs.writeFileSync(cfg._lockFile, JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + '\\n', 'utf8');`,
      `const releaseLock = () => { try { const cur = JSON.parse(fs.readFileSync(cfg._lockFile, 'utf8')); if (cur.pid === process.pid) fs.unlinkSync(cfg._lockFile); } catch {} };`,
      `await startDaemonEngineServer({ cfg, httpOnly: true, onCleanup: releaseLock, installCrashHandlers: true });`,
      `if (!fs.existsSync(cfg._daemonFile) || !fs.existsSync(path.join(cfg.memoryDir, 'prime-host.json'))) process.exit(99);`,
      `process.exit(2);`,
    ].join('\n'),
    'utf8',
  );

  const exitProc = spawn(process.execPath, [exitScriptPath], {
    env: crashEnv,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  children.push(exitProc);
  assert.equal(await waitForExit(exitProc, 15_000), 2);
  assert.equal(fs.existsSync(path.join(crashDir, 'prime-host.json')), false);
  assert.equal(fs.existsSync(crashCfg._daemonFile), false);
  assert.equal(fs.existsSync(crashCfg._lockFile), false);

  // Part C: shutdown must not remove descriptors owned by a different PID
  const srv = await startDaemonEngineServer({ cfg: crashCfg, httpOnly: true });
  const hostPath = path.join(crashDir, 'prime-host.json');
  const foreignHost = JSON.parse(fs.readFileSync(hostPath, 'utf8'));
  foreignHost.pid = process.pid + 54321;
  fs.writeFileSync(hostPath, JSON.stringify(foreignHost), 'utf8');
  const foreignDaemon = JSON.parse(fs.readFileSync(crashCfg._daemonFile, 'utf8'));
  foreignDaemon.pid = process.pid + 54321;
  fs.writeFileSync(crashCfg._daemonFile, JSON.stringify(foreignDaemon), 'utf8');

  await srv.shutdown({ exitProcess: false });
  assert.equal(fs.existsSync(hostPath), true, 'Must not delete prime-host.json owned by another PID');
  assert.equal(fs.existsSync(crashCfg._daemonFile), true, 'Must not delete daemon.json owned by another PID');
});
