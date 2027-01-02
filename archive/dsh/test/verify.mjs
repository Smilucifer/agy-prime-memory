import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import * as agyProxy from '../src/agy-llm-proxy.mjs';
import { resolveConfigPath } from '../src/config.mjs';
import { ensureRuntimeInstalledForBoot, writeRuntimeReadyMarker } from '../src/runtime-setup.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BOOT_SCRIPT = path.join(ROOT, 'src', 'boot.mjs');
const HOOK_CLIENT = path.join(ROOT, 'src', 'hook-client.mjs');

function runHookClient(eventName, payload, baseEnv, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [HOOK_CLIENT, eventName], {
      env: { ...process.env, ...baseEnv, ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d.toString('utf8')));
    child.stderr.on('data', (d) => (err += d.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout: out.trim(), stderr: err.trim() });
    });
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

function seedSyntheticMemoryDir(memDir) {
  fs.mkdirSync(path.join(memDir, 'scenes', 'work'), { recursive: true });
  fs.mkdirSync(path.join(memDir, 'scenes', 'chat'), { recursive: true });

  fs.writeFileSync(
    path.join(memDir, 'persona-work.md'),
    [
      '# Engineering Operating Doctrine',
      '',
      '- Prefer isolated reproducible tests before changing production behavior.',
      '- Keep database write paths serialized and resilient under WAL mode.',
      '- Apply circuit breakers and exponential backoff with jitter on upstream retries.',
    ].join('\n') + '\n',
    'utf8',
  );

  fs.writeFileSync(
    path.join(memDir, 'persona-chat.md'),
    [
      '# User Profile',
      '',
      '- Prefers concise, mechanism-first technical explanations with reproducible examples.',
      '- Enjoys reading systems design notes and distributed storage architecture.',
    ].join('\n') + '\n',
    'utf8',
  );

  fs.writeFileSync(
    path.join(memDir, 'scenes', 'work', 'backend-reliability.md'),
    [
      '-----META-START-----',
      'created: 2026-01-10',
      'updated: 2026-01-15',
      'summary: 微服务断路器、重试退避策略与 SQLite WAL 并发写入规范',
      'heat: 5',
      '-----META-END-----',
      '',
      '# 后端可靠性工程笔记',
      '',
      '- 下游调用异常连续触发阈值时启用断路器快速熔断，结合指数退避与随机抖动。',
      '- SQLite WAL 模式下配置合理 busy_timeout，避免多写入竞争导致锁超时。',
    ].join('\n') + '\n',
    'utf8',
  );

  fs.writeFileSync(
    path.join(memDir, 'scenes', 'chat', 'reading-notes.md'),
    [
      '-----META-START-----',
      'created: 2026-01-12',
      'updated: 2026-01-16',
      'summary: 系统设计与数据库内核阅读摘要',
      'heat: 3',
      '-----META-END-----',
      '',
      '# 阅读笔记',
      '',
      '- 关注存储引擎日志结构、WAL 恢复与全文索引分段设计。',
    ].join('\n') + '\n',
    'utf8',
  );
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pm-verify-'));
  const memDir = path.join(tmpRoot, 'memory');
  const soulDir = path.join(tmpRoot, 'souls');
  const sessionsDb = path.join(tmpRoot, 'sessions.db');
  const logFile = path.join(tmpRoot, 'daemon.log');
  const cfgPath = path.join(tmpRoot, 'config.json');
  const excludedDir = path.join(tmpRoot, 'excluded-workspace');
  const daemonFile = path.join(memDir, 'agy-prime-memory-daemon.json');
  const realDshDaemonFile = path.join(os.homedir(), '.dsh', 'memory', 'agy-prime-memory-daemon.json');

  const hadRealDaemon = fs.existsSync(realDshDaemonFile);
  const realDaemonBefore = hadRealDaemon ? fs.readFileSync(realDshDaemonFile, 'utf8') : null;

  fs.mkdirSync(soulDir, { recursive: true });
  fs.mkdirSync(excludedDir, { recursive: true });
  seedSyntheticMemoryDir(memDir);

  // 0a. Unit regression: resolveConfigPath() isolation under explicit PLUGIN_DATA & AGY Market layout
  {
    const isoPluginData = path.join(tmpRoot, 'isolated-plugin-data');
    const marketPluginData = path.join(tmpRoot, 'plugin_data', 'smilucifer--agy-prime-memory');
    const marketRootWithCfg = path.join(tmpRoot, 'market-root-with-cfg');
    const marketRootNoCfg = path.join(tmpRoot, 'market-root-no-cfg');
    const hostGlobalCfg = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'prime-memory', 'config.json');
    fs.mkdirSync(isoPluginData, { recursive: true });
    fs.mkdirSync(marketPluginData, { recursive: true });
    fs.mkdirSync(marketRootWithCfg, { recursive: true });
    fs.mkdirSync(marketRootNoCfg, { recursive: true });
    const marketRootCfgPath = path.join(marketRootWithCfg, 'config.json');
    fs.writeFileSync(marketRootCfgPath, '{}\n', 'utf8');

    const prevCfgEnv = process.env.AGY_PRIME_MEMORY_CONFIG;
    const prevDataEnv = process.env.PLUGIN_DATA;
    const prevRootEnv = process.env.PLUGIN_ROOT;
    try {
      delete process.env.AGY_PRIME_MEMORY_CONFIG;
      delete process.env.PLUGIN_ROOT;
      process.env.PLUGIN_DATA = isoPluginData;
      const resolved = resolveConfigPath();
      assert.equal(
        resolved,
        path.join(isoPluginData, 'config.json'),
        `resolveConfigPath() must not bleed into default host config when PLUGIN_DATA is set, got ${resolved}`,
      );

      // AGY Market isolated PLUGIN_DATA + existing $PLUGIN_ROOT/config.json must hit $PLUGIN_ROOT/config.json
      process.env.PLUGIN_DATA = marketPluginData;
      process.env.PLUGIN_ROOT = marketRootWithCfg;
      const resolvedMarketWithRootCfg = resolveConfigPath();
      assert.equal(
        resolvedMarketWithRootCfg,
        marketRootCfgPath,
        `resolveConfigPath() must hit $PLUGIN_ROOT/config.json when present under isolated PLUGIN_DATA, got ${resolvedMarketWithRootCfg}`,
      );

      // AGY Market isolated PLUGIN_DATA + absent $PLUGIN_ROOT/config.json must return $PLUGIN_DATA/config.json
      process.env.PLUGIN_ROOT = marketRootNoCfg;
      const resolvedMarketFallback = resolveConfigPath();
      assert.equal(
        resolvedMarketFallback,
        path.join(marketPluginData, 'config.json'),
        `resolveConfigPath() must return $PLUGIN_DATA/config.json when $PLUGIN_ROOT/config.json is absent, got ${resolvedMarketFallback}`,
      );
      assert.notEqual(
        path.resolve(resolvedMarketFallback),
        path.resolve(hostGlobalCfg),
        'resolveConfigPath() must never bleed into host global ~/.gemini/config/plugins/prime-memory/config.json',
      );
    } finally {
      if (prevCfgEnv === undefined) delete process.env.AGY_PRIME_MEMORY_CONFIG;
      else process.env.AGY_PRIME_MEMORY_CONFIG = prevCfgEnv;
      if (prevDataEnv === undefined) delete process.env.PLUGIN_DATA;
      else process.env.PLUGIN_DATA = prevDataEnv;
      if (prevRootEnv === undefined) delete process.env.PLUGIN_ROOT;
      else process.env.PLUGIN_ROOT = prevRootEnv;
    }
    console.log('0a. resolveConfigPath() explicit PLUGIN_DATA & AGY Market isolation OK');
  }

  // 0b. Unit regression: validateAgyBin / resolveAgyBin metacharacters, fail-closed missing path & relative resolution
  {
    for (const badBin of ['agy&calc.exe', 'C:\\tools\\agy|whoami.cmd', 'agy^bad.bat']) {
      assert.throws(
        () => agyProxy.resolveAgyBin(badBin),
        /./,
        `resolveAgyBin must reject dangerous metacharacter path: ${badBin}`,
      );
      if (typeof agyProxy.validateAgyBin === 'function') {
        assert.throws(
          () => agyProxy.validateAgyBin(badBin),
          /./,
          `validateAgyBin must reject dangerous metacharacter path: ${badBin}`,
        );
      }
    }
    assert.doesNotThrow(() => agyProxy.resolveAgyBin(''));
    assert.doesNotThrow(() => agyProxy.resolveAgyBin('agy'));

    const missingExplicitBin = path.join(tmpRoot, 'missing-agy.exe');
    assert.throws(
      () => agyProxy.resolveAgyBin(missingExplicitBin),
      /./,
      `resolveAgyBin must fail-closed when explicit path executable does not exist: ${missingExplicitBin}`,
    );

    const fakeBinDir = path.join(tmpRoot, 'fake-bin');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const fakeBinFile = process.platform === 'win32' ? 'fake-agy.exe' : 'fake-agy';
    const fakeBinAbs = path.join(fakeBinDir, fakeBinFile);
    fs.writeFileSync(fakeBinAbs, '', 'utf8');
    const prevCwd = process.cwd();
    try {
      process.chdir(tmpRoot);
      const relBin = `.${path.sep}fake-bin${path.sep}${fakeBinFile}`;
      assert.equal(path.isAbsolute(relBin), false, 'Fixture relative bin path must be relative');
      const resolvedRel = agyProxy.resolveAgyBin(relBin);
      assert.equal(
        path.isAbsolute(resolvedRel),
        true,
        `resolveAgyBin must return an absolute path for existing relative executable, got ${resolvedRel}`,
      );
      assert.equal(
        fs.realpathSync(resolvedRel),
        fs.realpathSync(fakeBinAbs),
        `resolveAgyBin must resolve relative executable to expected target file, got ${resolvedRel}`,
      );
    } finally {
      process.chdir(prevCwd);
    }
    console.log('0b. validateAgyBin / resolveAgyBin metacharacter, fail-closed & relative path guards OK');
  }

  // 0c. Unit regression: ensureRuntimeInstalledForBoot() offline guards & stale lock recovery
  {
    const bootTmpData = path.join(tmpRoot, 'boot-auto-setup-data');
    const bootExplicitCfg = path.join(tmpRoot, 'boot-explicit-pkg-config.json');
    const bootEmptyCfg = path.join(tmpRoot, 'boot-empty-pkg-config.json');
    fs.mkdirSync(bootTmpData, { recursive: true });
    fs.writeFileSync(
      bootExplicitCfg,
      JSON.stringify({ dshPrimeMemoryPkg: path.join(tmpRoot, 'custom-pkg') }, null, 2),
      'utf8',
    );
    fs.writeFileSync(bootEmptyCfg, JSON.stringify({ dshPrimeMemoryPkg: '' }, null, 2), 'utf8');

    const prevBypass = process.env.PRIME_MEMORY_BYPASS;
    const prevAutoSetup = process.env.AGY_PRIME_MEMORY_AUTO_SETUP;
    const prevCfgEnv = process.env.AGY_PRIME_MEMORY_CONFIG;
    const prevDataEnv = process.env.PLUGIN_DATA;
    try {
      process.env.PLUGIN_DATA = bootTmpData;
      process.env.AGY_PRIME_MEMORY_CONFIG = bootEmptyCfg;

      // 1) PRIME_MEMORY_BYPASS=1 -> bypass
      process.env.PRIME_MEMORY_BYPASS = '1';
      delete process.env.AGY_PRIME_MEMORY_AUTO_SETUP;
      const bypassRes = await ensureRuntimeInstalledForBoot({
        isAlreadyInstalled: () => false,
        installer: () => {
          throw new Error('installer must not run when PRIME_MEMORY_BYPASS=1');
        },
      });
      assert.equal(bypassRes.action, 'bypass');

      // 2) AGY_PRIME_MEMORY_AUTO_SETUP=0 -> disabled
      delete process.env.PRIME_MEMORY_BYPASS;
      process.env.AGY_PRIME_MEMORY_AUTO_SETUP = '0';
      const disabledRes = await ensureRuntimeInstalledForBoot({
        isAlreadyInstalled: () => false,
        installer: () => {
          throw new Error('installer must not run when AGY_PRIME_MEMORY_AUTO_SETUP=0');
        },
      });
      assert.equal(disabledRes.action, 'disabled');

      // 3) Explicit non-empty dshPrimeMemoryPkg in config -> explicit-config
      delete process.env.AGY_PRIME_MEMORY_AUTO_SETUP;
      process.env.AGY_PRIME_MEMORY_CONFIG = bootExplicitCfg;
      const explicitRes = await ensureRuntimeInstalledForBoot({
        isAlreadyInstalled: () => false,
        installer: () => {
          throw new Error('installer must not run when dshPrimeMemoryPkg is explicitly configured');
        },
      });
      assert.equal(explicitRes.action, 'explicit-config');

      // 4) Invalid JSON config.json -> invalid-config (must not auto-install)
      const bootBadCfg = path.join(tmpRoot, 'boot-bad-config.json');
      fs.writeFileSync(bootBadCfg, '{ broken json', 'utf8');
      process.env.AGY_PRIME_MEMORY_CONFIG = bootBadCfg;
      const badCfgRes = await ensureRuntimeInstalledForBoot({
        isAlreadyInstalled: () => false,
        installer: () => {
          throw new Error('installer must not run when config.json is invalid JSON');
        },
      });
      assert.equal(badCfgRes.action, 'invalid-config');

      // 5) Stale .setup.lock (>240s) must be cleared atomically without deadlock and cleaned up in finally
      process.env.AGY_PRIME_MEMORY_CONFIG = bootEmptyCfg;
      const runtimeDir = path.join(bootTmpData, 'runtime');
      const lockPath = path.join(runtimeDir, '.setup.lock');
      fs.mkdirSync(runtimeDir, { recursive: true });
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, timestamp: '2020-01-01T00:00:00.000Z' }), 'utf8');
      const staleTime = new Date(Date.now() - 300_000);
      fs.utimesSync(lockPath, staleTime, staleTime);

      let installerCalls = 0;
      const installedRes = await ensureRuntimeInstalledForBoot({
        isAlreadyInstalled: () => false,
        installer: (targetDir) => {
          installerCalls += 1;
          assert.equal(path.resolve(targetDir), path.resolve(runtimeDir));
          const entry = path.join(targetDir, 'node_modules', 'dsh-prime-memory', 'dist', 'index.js');
          const cordisPkg = path.join(targetDir, 'node_modules', '@deepseek-ai', 'cordis', 'package.json');
          fs.mkdirSync(path.dirname(entry), { recursive: true });
          fs.mkdirSync(path.dirname(cordisPkg), { recursive: true });
          fs.writeFileSync(entry, 'export {};\n', 'utf8');
          fs.writeFileSync(cordisPkg, '{"name":"@deepseek-ai/cordis"}\n', 'utf8');
        },
      });
      assert.equal(installedRes.action, 'installed');
      assert.equal(
        path.resolve(installedRes.pkgDir),
        path.resolve(path.join(runtimeDir, 'node_modules', 'dsh-prime-memory')),
      );
      assert.equal(installerCalls, 1, 'Offline mock installer should be called exactly once');
      assert.equal(fs.existsSync(path.join(runtimeDir, '.runtime-ready.json')), true, 'Ready marker must be written');
      assert.equal(fs.existsSync(lockPath), false, 'Stale lock file must be cleaned up after setup');

      // 6) Live lock wait: waiter must NOT short-circuit on partial dist/index.js until .runtime-ready.json appears
      const partialData = path.join(tmpRoot, 'boot-live-lock-data');
      const partialRuntime = path.join(partialData, 'runtime');
      const partialEntry = path.join(partialRuntime, 'node_modules', 'dsh-prime-memory', 'dist', 'index.js');
      const partialCordis = path.join(partialRuntime, 'node_modules', '@deepseek-ai', 'cordis', 'package.json');
      const partialLock = path.join(partialRuntime, '.setup.lock');
      fs.mkdirSync(path.dirname(partialEntry), { recursive: true });
      fs.writeFileSync(partialEntry, 'export {};\n', 'utf8');
      fs.writeFileSync(partialLock, JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }), 'utf8');

      process.env.PLUGIN_DATA = partialData;
      let waiterInstallerCalled = false;
      let peerFinished = false;
      setTimeout(() => {
        fs.mkdirSync(path.dirname(partialCordis), { recursive: true });
        fs.writeFileSync(partialCordis, '{"name":"@deepseek-ai/cordis"}\n', 'utf8');
        writeRuntimeReadyMarker(partialRuntime);
        peerFinished = true;
        try {
          fs.unlinkSync(partialLock);
        } catch {}
      }, 120);
      const waitRes = await ensureRuntimeInstalledForBoot({
        isAlreadyInstalled: () => false,
        lockPollIntervalMs: 30,
        lockWaitMaxMs: 3000,
        installer: () => {
          waiterInstallerCalled = true;
        },
      });
      assert.equal(waitRes.action, 'already-installed');
      assert.equal(waiterInstallerCalled, false, 'Waiter must not re-run installer once peer finishes');
      assert.equal(peerFinished, true, 'Waiter must wait for peer ready marker instead of partial dist/index.js');

      // 7) Force-reinstall lock gate: even if old .runtime-ready.json exists on disk while .setup.lock is held,
      //    outer fast-path must NOT bypass the lock (default real detection path, no isAlreadyInstalled mock!)
      const prevDshHome = process.env.DSH_HOME;
      const prevPluginRoot = process.env.PLUGIN_ROOT;
      try {
        process.env.DSH_HOME = path.join(tmpRoot, 'nonexistent-dsh-home');
        process.env.PLUGIN_ROOT = path.join(tmpRoot, 'nonexistent-plugin-root');
        const forceData = path.join(tmpRoot, 'boot-force-lock-data');
        const forceRuntime = path.join(forceData, 'runtime');
        const forceEntry = path.join(forceRuntime, 'node_modules', 'dsh-prime-memory', 'dist', 'index.js');
        const forceCordis = path.join(forceRuntime, 'node_modules', '@deepseek-ai', 'cordis', 'package.json');
        const forceLock = path.join(forceRuntime, '.setup.lock');
        fs.mkdirSync(path.dirname(forceEntry), { recursive: true });
        fs.mkdirSync(path.dirname(forceCordis), { recursive: true });
        fs.writeFileSync(forceEntry, 'export {};\n', 'utf8');
        fs.writeFileSync(forceCordis, '{"name":"@deepseek-ai/cordis"}\n', 'utf8');
        writeRuntimeReadyMarker(forceRuntime);
        fs.writeFileSync(forceLock, JSON.stringify({ pid: process.pid, timestamp: new Date().toISOString() }), 'utf8');

        process.env.PLUGIN_DATA = forceData;
        let forcePeerDone = false;
        let forceWaiterRanInstaller = false;
        setTimeout(() => {
          forcePeerDone = true;
          try {
            fs.unlinkSync(forceLock);
          } catch {}
        }, 100);
        const forceWaitRes = await ensureRuntimeInstalledForBoot({
          lockPollIntervalMs: 25,
          lockWaitMaxMs: 3000,
          installer: () => {
            forceWaiterRanInstaller = true;
          },
        });
        assert.equal(forceWaitRes.action, 'already-installed');
        assert.equal(forcePeerDone, true, 'Boot must wait for active .setup.lock even when stale ready marker is present');
        assert.equal(forceWaiterRanInstaller, false);

        // 8) UTF-8 BOM config.json must still enforce excludedWorkspaces in hook-client.mjs
        const bomCfgPath = path.join(tmpRoot, 'bom-config.json');
        const bomExcluded = path.join(tmpRoot, 'secret-bom-workspace');
        fs.writeFileSync(
          bomCfgPath,
          `\uFEFF${JSON.stringify({ dshMemoryDir: path.join(tmpRoot, 'bom-mem'), excludedWorkspaces: [bomExcluded] }, null, 2)}`,
          'utf8',
        );
        const bomHook = await runHookClient(
          'pre-invocation',
          { conversationId: 'bom-conv', invocationNum: 0, workspacePaths: [bomExcluded], lastUserInput: 'test' },
          { AGY_PRIME_MEMORY_CONFIG: bomCfgPath },
        );
        assert.equal(bomHook.code, 0);
        assert.equal(bomHook.stdout, '{}', 'BOM config.json must not break hook-client excludedWorkspaces');
      } finally {
        if (prevDshHome === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = prevDshHome;
        if (prevPluginRoot === undefined) delete process.env.PLUGIN_ROOT;
        else process.env.PLUGIN_ROOT = prevPluginRoot;
      }

      process.env.PLUGIN_DATA = bootTmpData;
    } finally {
      if (prevBypass === undefined) delete process.env.PRIME_MEMORY_BYPASS;
      else process.env.PRIME_MEMORY_BYPASS = prevBypass;
      if (prevAutoSetup === undefined) delete process.env.AGY_PRIME_MEMORY_AUTO_SETUP;
      else process.env.AGY_PRIME_MEMORY_AUTO_SETUP = prevAutoSetup;
      if (prevCfgEnv === undefined) delete process.env.AGY_PRIME_MEMORY_CONFIG;
      else process.env.AGY_PRIME_MEMORY_CONFIG = prevCfgEnv;
      if (prevDataEnv === undefined) delete process.env.PLUGIN_DATA;
      else process.env.PLUGIN_DATA = prevDataEnv;
    }
    console.log('0c. ensureRuntimeInstalledForBoot() bypass, disabled, explicit-config & stale-lock guards OK');
  }

  // Deliberately leave dshPrimeMemoryPkg as "" to cover empty-string auto-resolution regression
  const isolatedConfig = {
    dshMemoryDir: memDir,
    dshPrimeMemoryPkg: '',
    mode: 'auto',
    excludedWorkspaces: [excludedDir],
    daemon: {
      host: '127.0.0.1',
      port: 0,
      logFile,
    },
    recall: {
      enabled: true,
      includePersona: true,
      includeSceneNav: true,
      maxResults: 6,
      scoreThreshold: 0.05,
      maxCharsPerMemory: 600,
      maxTotalRecallChars: 4000,
      timeoutMs: 2000,
      decayHalfLifeDays: 30,
    },
    distill: {
      enabled: false,
    },
    embedding: {
      mirror: 'https://hf-mirror.com',
      proxy: '',
      allowLocalModels: true,
      remote: {
        enabled: false,
        baseURL: '',
        apiKey: '',
        model: '',
        dimensions: 0,
        inputType: '',
      },
    },
    soul: {
      enabled: false,
      dataDir: soulDir,
    },
    sessions: {
      enabled: false,
      includeDsh: false,
      dbPath: sessionsDb,
    },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(isolatedConfig, null, 2), 'utf8');

  const isolatedEnv = {
    // This suite checks descriptor ownership and terminates the child itself.
    // The default detached process is exercised by verify-jarvis-singleton.
    AGY_PRIME_MEMORY_STANDALONE: '1',
    AGY_PRIME_MEMORY_USE_DAEMON: '0',
    AGY_PRIME_MEMORY_CONFIG: cfgPath,
    PLUGIN_DATA: tmpRoot,
    PLUGIN_ROOT: ROOT,
  };

  console.log(`1. Spawning isolated MCP + HTTP server via src/boot.mjs in ${tmpRoot}...`);
  const server = spawn('node', [BOOT_SCRIPT], {
    env: { ...process.env, ...isolatedEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let serverStderr = '';
  server.stderr.on('data', (d) => {
    serverStderr += d.toString('utf8');
  });

  const rl = readline.createInterface({ input: server.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const res = pending.get(msg.id);
      pending.delete(msg.id);
      res(msg);
    }
  });

  let nextId = 1;
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 15000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    // 1. MCP initialize & version check
    const initResp = await rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'verify', version: '1.0' },
    });
    assert.equal(initResp.result.serverInfo.name, 'prime-memory');
    assert.equal(initResp.result.serverInfo.version, '0.3.0');
    console.log('   MCP initialize OK:', initResp.result.serverInfo);

    // 2. tools/list
    const listResp = await rpc('tools/list');
    const toolNames = listResp.result.tools.map((t) => t.name);
    for (const requiredTool of [
      'memory_open_dashboard',
      'memory_search',
      'memory_read_scene',
      'memory_list_scenes',
      'memory_add',
      'memory_delete',
      'memory_status',
      'memory_distill_now',
      'session_search',
      'session_read',
      'soul_control',
    ]) {
      assert.ok(toolNames.includes(requiredTool), `Missing expected MCP tool: ${requiredTool}`);
    }
    console.log(`   MCP tools/list OK (${toolNames.length} total tools)`);

    // 3. Daemon isolation check (written only inside tmpRoot, never touching ~/.dsh/memory)
    assert.ok(fs.existsSync(daemonFile), 'Isolated daemon descriptor file should exist');
    const daemonInfo = JSON.parse(fs.readFileSync(daemonFile, 'utf8'));
    assert.ok(daemonInfo.port > 0 && typeof daemonInfo.token === 'string' && daemonInfo.token.length > 0);
    assert.equal(daemonInfo.pid, server.pid, 'Isolated daemon file should belong to test server');
    if (hadRealDaemon) {
      assert.equal(
        fs.readFileSync(realDshDaemonFile, 'utf8'),
        realDaemonBefore,
        'Real ~/.dsh/memory daemon file must not be modified',
      );
    } else {
      assert.equal(
        fs.existsSync(realDshDaemonFile),
        false,
        'Real ~/.dsh/memory daemon file must not be created',
      );
    }
    console.log(`   Isolated HTTP daemon OK on 127.0.0.1:${daemonInfo.port} (real ~/.dsh/memory untouched)`);

    // 4. Write 2 neutral memories via memory_add & verify exact hits via memory_search
    const add1 = await rpc('tools/call', {
      name: 'memory_add',
      arguments: {
        content:
          '微服务断路器与重试退避策略：当下游服务连续失败达到阈值时应快速熔断，并采用指数退避加随机抖动避免惊群效应。',
        type: 'work_method',
        scene_name: '后端架构',
        hall: 'work',
        priority: 90,
      },
    });
    assert.ok(!add1.result.isError, 'First memory_add should succeed');

    const add2 = await rpc('tools/call', {
      name: 'memory_add',
      arguments: {
        content:
          'SQLite WAL 并发锁机制：开启 WAL 模式后读事务与写事务可并发执行，但多写入方需设置 busy_timeout 并串行化写锁，防止 SQLITE_BUSY 报错。',
        type: 'work_fact',
        scene_name: '存储引擎',
        hall: 'work',
        priority: 85,
      },
    });
    assert.ok(!add2.result.isError, 'Second memory_add should succeed');

    const search1Resp = await rpc('tools/call', {
      name: 'memory_search',
      arguments: { query: '微服务断路器 重试退避', limit: 5 },
    });
    const hits1 = JSON.parse(search1Resp.result.content[0].text);
    assert.ok(
      hits1.some((h) => h.content.includes('微服务断路器')),
      `Expected memory_search hit for circuit breaker, got ${JSON.stringify(hits1)}`,
    );

    const search2Resp = await rpc('tools/call', {
      name: 'memory_search',
      arguments: { query: 'SQLite WAL 并发锁', limit: 5 },
    });
    const hits2 = JSON.parse(search2Resp.result.content[0].text);
    assert.ok(
      hits2.some((h) => h.content.includes('SQLite WAL')),
      `Expected memory_search hit for SQLite WAL, got ${JSON.stringify(hits2)}`,
    );
    console.log(`   memory_add + memory_search OK (hits: ${hits1.length}, ${hits2.length})`);

    // 5. Verify memory_status counts & embedding summary
    const statusResp = await rpc('tools/call', { name: 'memory_status', arguments: {} });
    const status = JSON.parse(statusResp.result.content[0].text);
    assert.ok(status.counts.l1Active >= 2, `Expected counts.l1Active >= 2, got ${status.counts.l1Active}`);
    assert.ok(
      status.embedding && typeof status.embedding === 'object',
      `Expected memory_status.embedding summary object, got ${JSON.stringify(status.embedding)}`,
    );
    assert.equal(
      typeof status.embedding.dims,
      'number',
      `Expected memory_status.embedding.dims numeric field, got ${JSON.stringify(status.embedding)}`,
    );
    console.log(
      '   memory_status OK:',
      JSON.stringify(status.counts),
      'embedding=',
      JSON.stringify(status.embedding),
    );

    // 6. Verify memory_list_scenes & memory_read_scene
    const scenesResp = await rpc('tools/call', { name: 'memory_list_scenes', arguments: {} });
    const scenes = JSON.parse(scenesResp.result.content[0].text);
    assert.ok(scenes.work.some((s) => s.file === 'backend-reliability.md'), 'Expected synthetic work scene');
    assert.ok(scenes.chat.some((s) => s.file === 'reading-notes.md'), 'Expected synthetic chat scene');
    const personaResp = await rpc('tools/call', {
      name: 'memory_read_scene',
      arguments: { name: 'persona-work.md' },
    });
    assert.ok(personaResp.result.content[0].text.includes('Engineering Operating Doctrine'));
    console.log(
      `   memory_list_scenes & memory_read_scene OK (work=${scenes.work.length}, chat=${scenes.chat.length})`,
    );

    // 7. Hook: SessionStart
    const t0 = Date.now();
    const hStart = await runHookClient(
      'session-start',
      {
        conversationId: 'verify-conv-001',
        hookEventName: 'SessionStart',
      },
      isolatedEnv,
    );
    assert.equal(hStart.code, 0);
    const startObj = JSON.parse(hStart.stdout);
    const startText = startObj.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(startText.includes('<user-persona>'), 'SessionStart must inject <user-persona>');
    assert.ok(startText.includes('<scene-navigation>'), 'SessionStart must inject <scene-navigation>');
    console.log(`   Hook SessionStart OK in ${Date.now() - t0}ms (injected ${startText.length} chars)`);

    // 8. Hook: PreInvocation (invocationNum === 0 -> hits <relevant-memories>)
    const t1 = Date.now();
    const hPre0 = await runHookClient(
      'pre-invocation',
      {
        conversationId: 'verify-conv-001',
        invocationNum: 0,
        lastUserInput: '请帮我总结微服务断路器与重试退避策略以及 SQLite WAL 并发锁机制',
        hookEventName: 'PreInvocation',
      },
      isolatedEnv,
    );
    assert.equal(hPre0.code, 0);
    const pre0Obj = JSON.parse(hPre0.stdout);
    const pre0Text = pre0Obj.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(pre0Text.includes('<relevant-memories>'), 'Expected <relevant-memories> injection');
    assert.ok(
      pre0Text.includes('微服务断路器') || pre0Text.includes('SQLite WAL'),
      'Expected seeded memory content in PreInvocation injection',
    );
    console.log(`   Hook PreInvocation (turn 0) OK in ${Date.now() - t1}ms (injected ${pre0Text.length} chars)`);

    // 9. Hook: PreInvocation (invocationNum === 1 -> must short-circuit to {})
    const t2 = Date.now();
    const hPre1 = await runHookClient(
      'pre-invocation',
      {
        conversationId: 'verify-conv-001',
        invocationNum: 1,
        lastUserInput: '微服务断路器',
        hookEventName: 'PreInvocation',
      },
      isolatedEnv,
    );
    assert.equal(hPre1.stdout, '{}');
    console.log(`   Hook PreInvocation (turn 1 gate) OK in ${Date.now() - t2}ms -> {}`);

    // 10. Hook: PRIME_MEMORY_BYPASS=1 anti-recursion guard
    const hBypass = await runHookClient(
      'pre-invocation',
      {
        conversationId: 'verify-conv-002',
        invocationNum: 0,
        lastUserInput: '微服务断路器',
      },
      isolatedEnv,
      { PRIME_MEMORY_BYPASS: '1' },
    );
    assert.equal(hBypass.stdout, '{}');
    console.log('   Hook PRIME_MEMORY_BYPASS=1 anti-recursion guard OK -> {}');

    // 11. Hook: excludedWorkspaces isolation guard
    const hExcluded = await runHookClient(
      'pre-invocation',
      {
        conversationId: 'verify-conv-003',
        invocationNum: 0,
        cwd: excludedDir,
        workspacePaths: [excludedDir],
        lastUserInput: '微服务断路器',
      },
      isolatedEnv,
    );
    assert.equal(hExcluded.stdout, '{}', 'Excluded workspace must short-circuit to {}');
    console.log('   Hook excludedWorkspaces guard OK -> {}');

    // 12. Hook: Stop (must return {} immediately without blocking)
    const t3 = Date.now();
    const hStop = await runHookClient(
      'stop',
      {
        conversationId: 'verify-conv-001',
        transcriptPath: '',
        terminationReason: 'NO_TOOL_CALL',
      },
      isolatedEnv,
    );
    assert.equal(hStop.stdout, '{}');
    console.log(`   Hook Stop (non-blocking) OK in ${Date.now() - t3}ms -> {}`);

    // 13. localProxyToken privilege separation: daemon.json token must NOT authorize /v1/chat/completions
    const proxyRejectResp = await fetch(`http://127.0.0.1:${daemonInfo.port}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemonInfo.token}`,
      },
      body: JSON.stringify({
        model: 'gemini-4-hydrogen-low',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    });
    assert.equal(
      proxyRejectResp.status,
      401,
      `daemon.json token must be rejected with HTTP 401 on /v1/chat/completions, got ${proxyRejectResp.status}`,
    );
    console.log('   localProxyToken privilege separation OK (/v1/chat/completions rejected daemon token with 401)');

    // Optional live test of agy-cli proxy (only when --test-agy is passed)
    if (process.argv.includes('--test-agy')) {
      console.log('2. Testing live agy-cli /v1/chat/completions proxy...');
      const tAgy = Date.now();
      const resp = await fetch(`http://127.0.0.1:${daemonInfo.port}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemonInfo.token}`,
        },
        body: JSON.stringify({
          model: 'gemini-4-hydrogen-low',
          messages: [
            { role: 'system', content: 'Output strictly valid JSON: {"ok": true}' },
            { role: 'user', content: 'ping' },
          ],
        }),
      });
      assert.equal(resp.status, 200, `Expected 200, got ${resp.status}`);
      const data = await resp.json();
      const content = data.choices?.[0]?.message?.content || '';
      console.log(`   agy-cli proxy OK in ${((Date.now() - tAgy) / 1000).toFixed(1)}s ->`, content.slice(0, 120));
      assert.ok(content.includes('ok'), 'Expected JSON reply containing ok');
    }

    console.log('\nALL ISOLATED VERIFICATION CHECKS PASSED!');
  } finally {
    server.stdin.end();
    await new Promise((r) => {
      server.once('exit', r);
      setTimeout(() => {
        try {
          server.kill('SIGKILL');
        } catch {}
        r();
      }, 3000);
    });
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
    if (serverStderr.trim()) {
      console.log('Server stderr:\n', serverStderr.trim());
    }
  }
}

main().catch((err) => {
  console.error('VERIFICATION FAILED:', err);
  process.exit(1);
});
