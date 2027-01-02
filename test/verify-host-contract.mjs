import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPluginConfig, resolveRealPathForMatch } from '../src/config.mjs';
import { PrimeMemoryEngine } from '../src/core-engine.mjs';
import {
  HOST_DESCRIPTOR_FILE,
  assertIndependentKernel,
  assertManagedDaemonConfig,
  isValidHookDaemonDescriptor,
  matchesExpectedDaemon,
  readDaemonDescriptor,
  readHostDescriptor,
} from '../src/host-contract.mjs';
import {
  ensureDaemonRunning,
  isPidAlive,
  probeHealthyDaemon,
  probeLiveDaemon,
  startDaemonEngineServer,
} from '../src/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK_CLIENT = path.join(ROOT, 'src', 'hook-client.mjs');
const ENV_KEYS = [
  'PLUGIN_DATA',
  'PLUGIN_ROOT',
  'HOME',
  'USERPROFILE',
  'AGY_PRIME_MEMORY_CONFIG',
  'DSH_HOME',
  'PRIME_MEMORY_BYPASS',
  'NO_PROXY',
];

function createIsolatedConfig(root, name, extra = {}) {
  const memDir = path.join(root, name);
  const cfgPath = path.join(root, `${name}.config.json`);
  const pluginData = path.join(root, 'plugin-data');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(pluginData, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(
    cfgPath,
    JSON.stringify(
      {
        kernel: 'independent',
        memoryDir: memDir,
        mode: 'auto',
        daemon: { host: '127.0.0.1', port: 0 },
        distill: { enabled: true, modelEnabled: false },
        embedding: { allowLocalModels: false, remote: { enabled: false } },
        soul: { enabled: false },
        sessions: { enabled: true },
        ...extra,
      },
      null,
      2,
    ),
    'utf8',
  );

  const saved = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.PLUGIN_DATA = pluginData;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.AGY_PRIME_MEMORY_CONFIG = cfgPath;
  process.env.DSH_HOME = path.join(root, 'no-legacy-dsh');
  process.env.PRIME_MEMORY_BYPASS = '0';
  process.env.NO_PROXY = '*';
  try {
    return { cfg: loadPluginConfig(), memDir, cfgPath };
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

async function httpJson(port, urlPath, { method = 'GET', token = '', body } = {}) {
  const headers = { Host: `127.0.0.1:${port}` };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const resp = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers,
    redirect: 'error',
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await resp.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: resp.status, text, json };
}

function createFixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'pm-host-contract-'));
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) {
      await fn().catch(() => {});
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6 });
  });
  return {
    root,
    track(fn) {
      cleanups.push(fn);
    },
  };
}

test('three hosts share one independent daemon with consistent identity, strict descriptors, boundary aliases, and no credential leaks', async (t) => {
  const fx = createFixture(t);
  const { cfg, memDir } = createIsolatedConfig(fx.root, 'shared-lib');
  const workspace = path.join(fx.root, 'project-a');
  fs.mkdirSync(workspace, { recursive: true });

  const srv = await startDaemonEngineServer({ cfg, httpOnly: true });
  fx.track(() => srv.shutdown({ exitProcess: false }));

  const identity = srv.engine.store.identity();
  const jarvisGrant = srv.engine.store.grant('jarvis2-personal', ['read', 'write', 'restore']);
  const secondBrainGrant = srv.engine.store.grant('secondbrain', ['read', 'write', 'context']);

  // Seed one global default memory (visible in context), one search_only, one project-scoped
  srv.engine.addMemory({ content: 'cobalt shared global preference' });
  srv.engine.addMemory({ content: 'cobalt private manual note', recall_policy: 'search_only' });
  srv.engine.addMemory({ content: 'cobalt project local rule', workspacePath: workspace });

  // Strict descriptor schemas & identity consistency
  const hostDesc = readHostDescriptor(memDir);
  assert.ok(hostDesc);
  assert.deepEqual(Object.keys(hostDesc).sort(), [
    'generation',
    'host',
    'library_id',
    'pid',
    'port',
    'ready',
  ]);
  assert.equal(hostDesc.library_id, identity.library_id);
  assert.equal(hostDesc.generation, identity.generation);
  assert.equal(hostDesc.pid, process.pid);
  assert.equal(hostDesc.port, srv.port);
  assert.equal(hostDesc.ready, true);
  assert.equal(Object.hasOwn(hostDesc, 'token'), false);

  const daemonDesc = readDaemonDescriptor(cfg._daemonFile);
  assert.ok(daemonDesc);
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
  assert.equal(daemonDesc.library_id, identity.library_id);
  assert.equal(daemonDesc.generation, identity.generation);
  assert.equal(daemonDesc.pid, process.pid);
  assert.equal(daemonDesc.port, srv.port);
  assert.equal(resolveRealPathForMatch(daemonDesc.dshMemoryDir), resolveRealPathForMatch(memDir));

  // Host 1: Daemon token (AGY / Jarvis Hook / Supervisor)
  const daemonHealth = await httpJson(srv.port, '/health', { token: srv.token });
  const daemonSelfCheck = await httpJson(srv.port, '/api/v1/self-check', { token: srv.token });
  for (const res of [daemonHealth, daemonSelfCheck]) {
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.ready, true);
    assert.equal(res.json.kernel, 'independent');
    assert.equal(res.json.pid, process.pid);
    assert.equal(res.json.library_id, identity.library_id);
    assert.equal(res.json.generation, identity.generation);
    assert.equal(resolveRealPathForMatch(res.json.memoryDir), resolveRealPathForMatch(memDir));
    assert.equal(resolveRealPathForMatch(res.json.dshMemoryDir), resolveRealPathForMatch(memDir));
    assert.equal(res.text.includes(srv.token), false, 'daemon token must never leak in health/self-check');
    assert.equal(res.text.includes(jarvisGrant.token), false);
    assert.equal(res.text.includes(secondBrainGrant.token), false);
  }

  // Host 2: Jarvis 2.0 Personal grant token (strict baseline source self-check fields)
  const jarvisCheck = await httpJson(srv.port, '/api/v1/self-check', { token: jarvisGrant.token });
  const jarvisHealth = await httpJson(srv.port, '/health', { token: jarvisGrant.token });
  for (const res of [jarvisCheck, jarvisHealth]) {
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.json).sort(), [
      'capabilities',
      'generation',
      'grant_id',
      'library_id',
      'ok',
      'pid',
      'ready',
      'rights',
      'source_id',
    ]);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.ready, true);
    assert.equal(res.json.pid, process.pid);
    assert.equal(res.json.library_id, identity.library_id);
    assert.equal(res.json.generation, identity.generation);
    assert.equal(res.json.source_id, 'jarvis2-personal');
    assert.equal(res.json.grant_id, jarvisGrant.grant_id);
    assert.equal(res.json.rights.includes('context'), false);
    assert.equal(res.json.visible_count, undefined);
    assert.equal(res.text.includes(srv.token), false);
    assert.equal(res.text.includes(jarvisGrant.token), false);
  }

  // Host 3: SecondBrain V2 grant token (strict baseline source self-check fields)
  const sbCheck = await httpJson(srv.port, '/api/v1/self-check', { token: secondBrainGrant.token });
  const sbHealth = await httpJson(srv.port, '/health', { token: secondBrainGrant.token });
  for (const res of [sbCheck, sbHealth]) {
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.json).sort(), [
      'capabilities',
      'generation',
      'grant_id',
      'library_id',
      'ok',
      'pid',
      'ready',
      'rights',
      'source_id',
      'visible_count',
    ]);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.ready, true);
    assert.equal(res.json.pid, process.pid);
    assert.equal(res.json.library_id, identity.library_id);
    assert.equal(res.json.generation, identity.generation);
    assert.equal(res.json.source_id, 'secondbrain');
    assert.equal(res.json.grant_id, secondBrainGrant.grant_id);
    assert.equal(res.json.rights.includes('context'), true);
    assert.equal(res.json.visible_count, 1);
    assert.equal(res.text.includes(srv.token), false);
    assert.equal(res.text.includes(secondBrainGrant.token), false);
  }

  // Verify prime-host.json raw file contains no daemon or grant secrets
  const rawHostFile = fs.readFileSync(path.join(memDir, HOST_DESCRIPTOR_FILE), 'utf8');
  assert.equal(rawHostFile.includes(srv.token), false);
  assert.equal(rawHostFile.includes(jarvisGrant.token), false);
  assert.equal(rawHostFile.includes(secondBrainGrant.token), false);
});

test('strict token separation and per-host route/scope permissions without expanding SecondBrain interface', async (t) => {
  const fx = createFixture(t);
  const { cfg } = createIsolatedConfig(fx.root, 'auth-lib');
  const workspace = path.join(fx.root, 'ws-auth');
  fs.mkdirSync(workspace, { recursive: true });

  const srv = await startDaemonEngineServer({ cfg, httpOnly: true });
  fx.track(() => srv.shutdown({ exitProcess: false }));

  const identity = srv.engine.store.identity();
  const jarvisGrant = srv.engine.store.grant('jarvis2-personal', ['read', 'write', 'restore']);
  const sbGrant = srv.engine.store.grant('secondbrain', ['read', 'write', 'context']);

  srv.engine.addMemory({ content: 'amber shared context item' });
  srv.engine.addMemory({ content: 'amber private search only', recall_policy: 'search_only' });
  srv.engine.addMemory({ content: 'amber project only', workspacePath: workspace });

  // Unauthenticated and forged tokens are rejected
  for (const route of ['/health', '/api/v1/self-check', '/api/v1/tool', '/api/v1/ingest', '/api/v2/context']) {
    const method = route === '/health' || route === '/api/v1/self-check' ? 'GET' : 'POST';
    const noAuth = await httpJson(srv.port, route, { method, body: method === 'POST' ? {} : undefined });
    assert.equal(noAuth.status, 401, `expected 401 without auth on ${route}`);
    const badAuth = await httpJson(srv.port, route, {
      method,
      token: 'forged-token-000000',
      body: method === 'POST' ? {} : undefined,
    });
    assert.equal(badAuth.status, 401, `expected 401 with forged auth on ${route}`);
  }

  // 1. Daemon token: AGY MCP tool + Jarvis 2.0 Hook /api/v1/ingest + AGY Hooks succeed; v2 / v1/memory/* forbidden
  const ingestRes = await httpJson(srv.port, '/api/v1/ingest', {
    method: 'POST',
    token: srv.token,
    body: {
      source: 'jarvis2',
      sessionId: 'j2-contract-1',
      workspacePath: workspace,
      turns: [
        { turnIndex: 0, role: 'user', content: '以后用 pnpm' },
        { turnIndex: 1, role: 'assistant', content: '好的' },
      ],
    },
  });
  assert.equal(ingestRes.status, 200);
  assert.equal(ingestRes.json.indexedTurns, 2);

  const preInv = await httpJson(srv.port, '/hook/pre-invocation', {
    method: 'POST',
    token: srv.token,
    body: { conversationId: 'agy-1', workspacePath: workspace, lastUserInput: '安装依赖' },
  });
  assert.equal(preInv.status, 200);
  assert.match(JSON.stringify(preInv.json), /pnpm/);

  for (const forbiddenForDaemon of [
    '/api/v1/memory/resolve',
    '/api/v1/memory/upsert',
    '/api/v1/memory/retire',
    '/api/v2/context',
    '/api/v2/memory/upsert',
    '/api/v2/project/policy',
  ]) {
    const res = await httpJson(srv.port, forbiddenForDaemon, {
      method: 'POST',
      token: srv.token,
      body: { ...identity },
    });
    assert.equal(res.status, 403, `daemon token must be forbidden on ${forbiddenForDaemon}`);
    assert.equal(res.json.error, 'source_grant_required');
  }
  assert.equal(
    (
      await httpJson(srv.port, '/v1/chat/completions', {
        method: 'POST',
        token: srv.token,
        body: { messages: [] },
      })
    ).status,
    401,
  );

  // 2. Jarvis 2.0 personal grant: personal confirmed write + retire + restore allowed; unconfirmed/default policy & non-personal routes denied
  const jBase = { ...identity, source_id: 'jarvis2-personal', grant_id: jarvisGrant.grant_id, external_key: 'jp-1' };
  const jUnconfirmed = await httpJson(srv.port, '/api/v2/memory/upsert', {
    method: 'POST',
    token: jarvisGrant.token,
    body: {
      ...jBase,
      operation_id: 'j-op-unconfirmed',
      if_absent: true,
      content: 'unconfirmed note',
      recall_policy: 'search_only',
    },
  });
  assert.equal(jUnconfirmed.status, 403);
  assert.equal(jUnconfirmed.json.error, 'confirmed_personal_memory_required');

  const jCreate = await httpJson(srv.port, '/api/v2/memory/upsert', {
    method: 'POST',
    token: jarvisGrant.token,
    body: {
      ...jBase,
      operation_id: 'j-op-1',
      if_absent: true,
      content: 'personal note violet',
      recall_policy: 'search_only',
      user_confirmed: true,
    },
  });
  assert.equal(jCreate.status, 200);
  assert.equal(jCreate.json.status, 'committed');

  const jReadTool = await httpJson(srv.port, '/api/v1/tool', {
    method: 'POST',
    token: jarvisGrant.token,
    body: {
      name: 'app_get_record',
      args: { ...jBase, id: jCreate.json.id, expected_revision: jCreate.json.revision },
    },
  });
  assert.equal(jReadTool.status, 200);
  assert.equal(jReadTool.json.result.content, 'personal note violet');

  const jRetire = await httpJson(srv.port, '/api/v2/memory/retire', {
    method: 'POST',
    token: jarvisGrant.token,
    body: { ...jBase, operation_id: 'j-op-2', id: jCreate.json.id, expected_revision: jCreate.json.revision },
  });
  assert.equal(jRetire.status, 200);
  assert.equal(jRetire.json.status, 'committed');

  const jRestore = await httpJson(srv.port, '/api/v2/memory/restore', {
    method: 'POST',
    token: jarvisGrant.token,
    body: {
      ...jBase,
      operation_id: 'j-op-3',
      id: jCreate.json.id,
      expected_revision: jRetire.json.revision,
      user_confirmed: true,
    },
  });
  assert.equal(jRestore.status, 200);
  assert.equal(jRestore.json.status, 'committed');

  assert.equal(
    (
      await httpJson(srv.port, '/api/v2/context', {
        method: 'POST',
        token: jarvisGrant.token,
        body: { ...jBase, query: 'amber' },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await httpJson(srv.port, '/api/v1/ingest', {
        method: 'POST',
        token: jarvisGrant.token,
        body: { workspaceScope: 'none', sessionId: 'x', turns: [] },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await httpJson(srv.port, '/api/v1/tool', {
        method: 'POST',
        token: jarvisGrant.token,
        body: { name: 'memory_search', args: { query: 'amber' } },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await httpJson(srv.port, '/api/v2/project/policy', {
        method: 'POST',
        token: jarvisGrant.token,
        body: {},
      })
    ).status,
    403,
  );

  // 3. SecondBrain grant: scoped context + v2 upsert/retire allowed; restore/ingest/hooks/extra tools/cross-source denied
  const sbBase = { ...identity, source_id: 'secondbrain', grant_id: sbGrant.grant_id, external_key: 'sb-1' };
  const sbCtx = await httpJson(srv.port, '/api/v2/context', {
    method: 'POST',
    token: sbGrant.token,
    body: { ...identity, source_id: 'secondbrain', grant_id: sbGrant.grant_id, query: 'amber' },
  });
  assert.equal(sbCtx.status, 200);
  assert.equal(sbCtx.json.items.length, 1);
  assert.match(sbCtx.json.items[0].snippet, /shared context item/);

  const sbCreate = await httpJson(srv.port, '/api/v2/memory/upsert', {
    method: 'POST',
    token: sbGrant.token,
    body: { ...sbBase, operation_id: 'sb-op-1', if_absent: true, content: 'secondbrain note' },
  });
  assert.equal(sbCreate.status, 200);
  assert.equal(sbCreate.json.status, 'committed');

  const sbRetire = await httpJson(srv.port, '/api/v2/memory/retire', {
    method: 'POST',
    token: sbGrant.token,
    body: { ...sbBase, operation_id: 'sb-op-2', id: sbCreate.json.id, expected_revision: sbCreate.json.revision },
  });
  assert.equal(sbRetire.status, 200);
  assert.equal(sbRetire.json.status, 'committed');

  // SecondBrain lacks 'restore' right -> 403
  assert.equal(
    (
      await httpJson(srv.port, '/api/v2/memory/restore', {
        method: 'POST',
        token: sbGrant.token,
        body: {
          ...sbBase,
          operation_id: 'sb-op-3',
          id: sbCreate.json.id,
          expected_revision: sbRetire.json.revision,
          user_confirmed: true,
        },
      })
    ).status,
    403,
  );

  // SecondBrain cannot call extra routes or tools beyond current contract
  for (const [route, body] of [
    ['/api/v1/ingest', { workspaceScope: 'none', sessionId: 's', turns: [] }],
    ['/api/v1/shutdown', {}],
    ['/hook/session-start', {}],
    ['/hook/pre-invocation', { lastUserInput: 'amber' }],
    ['/hook/stop', {}],
    ['/api/v1/tool', { name: 'memory_search', args: { query: 'amber' } }],
    ['/api/v1/tool', { name: 'memory_add', args: { content: 'bad' } }],
    ['/api/v1/tool', { name: 'app_overview', args: {} }],
    ['/api/v1/tool', { name: 'app_get_config', args: {} }],
    ['/api/v2/project/policy', {}],
  ]) {
    const res = await httpJson(srv.port, route, { method: 'POST', token: sbGrant.token, body });
    assert.equal(res.status, 403, `SecondBrain grant must be blocked on ${route}`);
  }

  // Cross-source isolation & scope injection rejection
  assert.equal(
    (
      await httpJson(srv.port, '/api/v1/memory/resolve', {
        method: 'POST',
        token: sbGrant.token,
        body: { ...identity, source_id: 'jarvis2-personal', external_key: 'jp-1' },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await httpJson(srv.port, '/api/v1/memory/resolve', {
        method: 'POST',
        token: sbGrant.token,
        body: { ...sbBase, external_key: 'jp-1' },
      })
    ).json.state,
    'absent',
  );
  assert.equal(
    (
      await httpJson(srv.port, '/api/v1/memory/resolve', {
        method: 'POST',
        token: sbGrant.token,
        body: { ...sbBase, workspacePath: workspace },
      })
    ).status,
    400,
  );

  // When recall is disabled or mode=off, SecondBrain context right is dynamically withheld
  srv.engine.updateConfig({ mode: 'off' });
  const offCheck = await httpJson(srv.port, '/api/v1/self-check', { token: sbGrant.token });
  assert.equal(offCheck.status, 200);
  assert.equal(offCheck.json.rights.includes('context'), false);
  assert.equal(offCheck.json.visible_count, undefined);
  assert.equal(
    (
      await httpJson(srv.port, '/api/v2/context', {
        method: 'POST',
        token: sbGrant.token,
        body: { ...identity, source_id: 'secondbrain', grant_id: sbGrant.grant_id, query: 'amber' },
      })
    ).status,
    403,
  );
});

test('programmatic legacy kernel is rejected, internal config requires memoryDir only, and esm-shim-register is a clean no-op', async (t) => {
  const fx = createFixture(t);
  const memDir = path.join(fx.root, 'never-created-legacy');
  const dshOnlyDir = path.join(fx.root, 'never-created-dsh-only');

  // Explicit legacy kernel rejected across all programmatic entry points
  assert.throws(
    () => assertIndependentKernel({ kernel: 'legacy', memoryDir: memDir }),
    (err) => err?.code === 'unsupported_kernel',
  );
  assert.throws(
    () => new PrimeMemoryEngine({ kernel: 'legacy', memoryDir: memDir }),
    (err) => err?.code === 'unsupported_kernel',
  );
  await assert.rejects(
    () =>
      startDaemonEngineServer({
        cfg: { kernel: 'legacy', memoryDir: memDir, daemon: { host: '127.0.0.1', port: 0 } },
        httpOnly: true,
      }),
    (err) => err?.code === 'unsupported_kernel',
  );
  await assert.rejects(
    () =>
      ensureDaemonRunning(
        { kernel: 'legacy', memoryDir: memDir, _daemonFile: path.join(memDir, 'agy-prime-memory-daemon.json') },
        1000,
      ),
    (err) => err?.code === 'unsupported_kernel',
  );
  await assert.rejects(
    () =>
      probeLiveDaemon(path.join(memDir, 'agy-prime-memory-daemon.json'), 500, {
        cfg: { kernel: 'legacy', memoryDir: memDir },
      }),
    (err) => err?.code === 'unsupported_kernel',
  );
  assert.throws(
    () =>
      assertManagedDaemonConfig({
        kernel: 'legacy',
        memoryDir: memDir,
        libraryBinding: { library_id: 'lib-1', generation: 'gen-1' },
      }),
    (err) => err?.code === 'library_binding_requires_independent_kernel',
  );

  // Internal server/engine config never falls back to dshMemoryDir when memoryDir is absent
  const dshOnlyEngine = new PrimeMemoryEngine({ kernel: 'independent', dshMemoryDir: dshOnlyDir });
  await assert.rejects(() => dshOnlyEngine.init(), (err) => err?.code === 'missing_memory_dir');
  await assert.rejects(
    () =>
      startDaemonEngineServer({
        cfg: { kernel: 'independent', dshMemoryDir: dshOnlyDir, daemon: { host: '127.0.0.1', port: 0 } },
        httpOnly: true,
      }),
    (err) => err?.code === 'missing_memory_dir',
  );
  assert.throws(
    () =>
      assertManagedDaemonConfig({
        kernel: 'independent',
        dshMemoryDir: dshOnlyDir,
        libraryBinding: { library_id: 'lib-1', generation: 'gen-1' },
      }),
    (err) => err?.code === 'managed_memory_dir_missing',
  );
  assert.equal(fs.existsSync(memDir), false);
  assert.equal(fs.existsSync(dshOnlyDir), false);

  // Existing AGY MCP command compatibility: node --import ./src/esm-shim-register.mjs works with no shim
  const res = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', './src/esm-shim-register.mjs', '-e', 'process.stdout.write("compat-ok")'],
      { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code, stdout, stderr }));
  });
  assert.equal(res.code, 0, `esm-shim-register failed: ${res.stderr}`);
  assert.equal(res.stdout, 'compat-ok');
});

test('directory/binding/kernel mismatch, two-library isolation, and no legacy 404 SIGTERM kill', async (t) => {
  const fx = createFixture(t);
  const a = createIsolatedConfig(fx.root, 'lib-alpha');
  const b = createIsolatedConfig(fx.root, 'lib-beta');

  const srvA = await startDaemonEngineServer({ cfg: a.cfg, httpOnly: true });
  fx.track(() => srvA.shutdown({ exitProcess: false }));
  const srvB = await startDaemonEngineServer({ cfg: b.cfg, httpOnly: true });
  fx.track(() => srvB.shutdown({ exitProcess: false }));

  const idA = srvA.engine.store.identity();
  const idB = srvB.engine.store.identity();
  assert.notEqual(idA.library_id, idB.library_id);

  // Directory and binding mismatch rejected by probeLiveDaemon
  assert.ok(await probeLiveDaemon(a.cfg._daemonFile, 1200, { cfg: a.cfg }));
  assert.equal(await probeLiveDaemon(a.cfg._daemonFile, 1200, { expectedMemoryDir: b.memDir }), null);
  assert.equal(
    await probeLiveDaemon(a.cfg._daemonFile, 1200, { expectedBinding: idB, expectedMemoryDir: a.memDir }),
    null,
  );

  // Cross-library token and identity isolation
  const grantA = srvA.engine.store.grant('secondbrain', ['read', 'write', 'context']);
  assert.equal(
    (await httpJson(srvB.port, '/api/v1/self-check', { token: grantA.token })).status,
    401,
  );
  assert.equal(
    (
      await httpJson(srvA.port, '/api/v1/memory/resolve', {
        method: 'POST',
        token: grantA.token,
        body: { ...idB, source_id: 'secondbrain', external_key: 'k' },
      })
    ).status,
    409,
  );

  // Hook descriptor validation rejects directory/identity/kernel mismatches
  const descA = readDaemonDescriptor(a.cfg._daemonFile);
  assert.equal(
    isValidHookDaemonDescriptor(descA, { binding: idA, expectedMemoryDir: a.memDir }),
    true,
  );
  assert.equal(
    isValidHookDaemonDescriptor(descA, { binding: idA, expectedMemoryDir: b.memDir }),
    false,
  );
  assert.equal(
    isValidHookDaemonDescriptor(descA, { binding: idB, expectedMemoryDir: a.memDir }),
    false,
  );
  assert.equal(
    isValidHookDaemonDescriptor({ ...descA, kernel: 'legacy' }, { expectedMemoryDir: a.memDir }),
    false,
  );
  assert.equal(
    matchesExpectedDaemon(
      descA,
      { ok: true, ready: true, pid: process.pid, kernel: 'legacy', ...idA, memoryDir: a.memDir },
      { expectedMemoryDir: a.memDir },
    ),
    false,
  );

  // Legacy daemon returning 404 on /api/v1/shutdown must NEVER be SIGTERM-killed on codeVersion mismatch
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  fx.track(async () => {
    if (sleeper.exitCode === null) {
      try {
        sleeper.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  });
  assert.equal(isPidAlive(sleeper.pid), true);

  let shutdownAttempts = 0;
  const mock404Id = { library_id: 'lib-mock-404', generation: 'gen-mock-404' };
  const mock404 = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          ready: true,
          kernel: 'independent',
          pid: sleeper.pid,
          ...mock404Id,
          codeVersion: 'v-old-404',
          memoryDir: a.memDir,
        }),
      );
      return;
    }
    shutdownAttempts++;
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  mock404.listen(0, '127.0.0.1');
  await once(mock404, 'listening');
  fx.track(() => new Promise((resolve) => mock404.close(() => resolve())));

  const mockDescPath = path.join(fx.root, 'mock-404-daemon.json');
  fs.writeFileSync(
    mockDescPath,
    JSON.stringify({
      host: '127.0.0.1',
      port: mock404.address().port,
      token: 'mock-404-token',
      pid: sleeper.pid,
      ready: true,
      ...mock404Id,
      codeVersion: 'v-old-404',
      dshMemoryDir: a.memDir,
      startedAt: Date.now(),
    }),
    'utf8',
  );

  const prevCodeVersion = process.env.AGY_PRIME_MEMORY_CODE_VERSION;
  process.env.AGY_PRIME_MEMORY_CODE_VERSION = 'v-new-independent';
  try {
    const probed = await probeHealthyDaemon(mockDescPath, 1000, { allowVersionRestart: true });
    assert.equal(probed, null);
  } finally {
    if (prevCodeVersion === undefined) delete process.env.AGY_PRIME_MEMORY_CODE_VERSION;
    else process.env.AGY_PRIME_MEMORY_CODE_VERSION = prevCodeVersion;
  }

  await new Promise((r) => setTimeout(r, 150));
  assert.equal(shutdownAttempts, 1);
  assert.equal(sleeper.exitCode, null, '404 shutdown response must never fall back to SIGTERM kill');
  assert.equal(isPidAlive(sleeper.pid), true);
});

test('unmanaged legacy descriptors without identity/ready and health without kernel are rejected before requests (including real hook-client)', async (t) => {
  const fx = createFixture(t);
  const { cfg, memDir, cfgPath } = createIsolatedConfig(fx.root, 'legacy-reject-lib');
  fs.mkdirSync(memDir, { recursive: true });

  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  fx.track(async () => {
    if (sleeper.exitCode === null) {
      try {
        sleeper.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  });
  assert.equal(isPidAlive(sleeper.pid), true);

  let healthHits = 0;
  let hookHits = 0;
  let shutdownHits = 0;
  let healthPayload = {
    ok: true,
    ready: true,
    pid: sleeper.pid,
    dshMemoryDir: memDir,
  };

  const mockSrv = http.createServer((req, res) => {
    if (req.url === '/health') {
      healthHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(healthPayload));
      return;
    }
    if (req.url?.startsWith('/hook/')) {
      hookHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: 'LEGACY_SHOULD_NOT_DELIVER' } }] }));
      return;
    }
    if (req.url === '/api/v1/shutdown') {
      shutdownHits++;
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  mockSrv.listen(0, '127.0.0.1');
  await once(mockSrv, 'listening');
  fx.track(() => new Promise((resolve) => mockSrv.close(() => resolve())));
  const mockPort = mockSrv.address().port;

  const runHookClient = (payload) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [HOOK_CLIENT, 'pre-invocation'], {
        cwd: ROOT,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PLUGIN_DATA: path.join(fx.root, 'plugin-data'),
          HOME: path.join(fx.root, 'home'),
          USERPROFILE: path.join(fx.root, 'home'),
          AGY_PRIME_MEMORY_CONFIG: cfgPath,
          DSH_HOME: path.join(fx.root, 'no-legacy-dsh'),
          PRIME_MEMORY_BYPASS: '0',
          NO_PROXY: '*',
        },
      });
      let stdout = '';
      child.stdout.on('data', (c) => {
        stdout += c.toString('utf8');
      });
      child.once('error', reject);
      child.once('exit', (code) => resolve({ code, stdout }));
      child.stdin.end(JSON.stringify(payload));
    });

  // 1. Frozen legacy DSH descriptor: valid port/loopback/token/live PID/ready:true/dshMemoryDir/startedAt, NO library_id/generation
  const legacyDshDesc = {
    host: '127.0.0.1',
    port: mockPort,
    token: 'legacy-dsh-token',
    pid: sleeper.pid,
    ready: true,
    dshMemoryDir: memDir,
    startedAt: Date.now(),
  };
  fs.writeFileSync(cfg._daemonFile, JSON.stringify(legacyDshDesc), 'utf8');

  assert.equal(isValidHookDaemonDescriptor(legacyDshDesc, { expectedMemoryDir: memDir }), false);
  assert.equal(isValidHookDaemonDescriptor(legacyDshDesc), false);
  assert.equal(matchesExpectedDaemon(legacyDshDesc, healthPayload, { expectedMemoryDir: memDir }), false);
  assert.equal(matchesExpectedDaemon(legacyDshDesc, healthPayload), false);
  assert.equal(await probeLiveDaemon(cfg._daemonFile, 1000, { cfg }), null);
  assert.equal(await probeLiveDaemon(cfg._daemonFile, 1000), null);

  const prevVer = process.env.AGY_PRIME_MEMORY_CODE_VERSION;
  process.env.AGY_PRIME_MEMORY_CODE_VERSION = 'v-check-no-shutdown';
  try {
    assert.equal(await probeHealthyDaemon(cfg._daemonFile, 1000, { cfg, allowVersionRestart: true }), null);
  } finally {
    if (prevVer === undefined) delete process.env.AGY_PRIME_MEMORY_CODE_VERSION;
    else process.env.AGY_PRIME_MEMORY_CODE_VERSION = prevVer;
  }

  // Real hook-client must fail open with {} and NEVER send an HTTP request to legacy endpoint
  const hookLegacy = await runHookClient({ conversationId: 'c1', invocationNum: 0, lastUserInput: 'hello' });
  assert.equal(hookLegacy.code, 0);
  assert.equal(hookLegacy.stdout.trim(), '{}');
  assert.equal(healthHits, 0, 'legacy descriptor without identity must be rejected before /health');
  assert.equal(hookHits, 0, 'hook-client must never POST to legacy descriptor without identity');
  assert.equal(shutdownHits, 0, 'legacy descriptor must never trigger /api/v1/shutdown');
  assert.equal(sleeper.exitCode, null);

  // 2. Descriptor missing `ready` (even with valid library_id & generation) -> rejected before any request
  const missingReadyDesc = {
    host: '127.0.0.1',
    port: mockPort,
    token: 'no-ready-token',
    pid: sleeper.pid,
    library_id: 'lib-no-ready',
    generation: 'gen-no-ready',
    dshMemoryDir: memDir,
    startedAt: Date.now(),
  };
  fs.writeFileSync(cfg._daemonFile, JSON.stringify(missingReadyDesc), 'utf8');
  assert.equal(isValidHookDaemonDescriptor(missingReadyDesc, { expectedMemoryDir: memDir }), false);
  assert.equal(await probeLiveDaemon(cfg._daemonFile, 1000, { cfg }), null);
  const hookNoReady = await runHookClient({ conversationId: 'c2', invocationNum: 0, lastUserInput: 'hello' });
  assert.equal(hookNoReady.code, 0);
  assert.equal(hookNoReady.stdout.trim(), '{}');
  assert.equal(healthHits, 0, 'descriptor missing ready must be rejected before /health');
  assert.equal(hookHits, 0, 'hook-client must reject descriptor missing ready before POST');

  // 3. Descriptor missing directory -> rejected before any request
  const missingDirDesc = {
    host: '127.0.0.1',
    port: mockPort,
    token: 'no-dir-token',
    pid: sleeper.pid,
    ready: true,
    library_id: 'lib-no-dir',
    generation: 'gen-no-dir',
    startedAt: Date.now(),
  };
  fs.writeFileSync(cfg._daemonFile, JSON.stringify(missingDirDesc), 'utf8');
  assert.equal(isValidHookDaemonDescriptor(missingDirDesc), false);
  assert.equal(await probeLiveDaemon(cfg._daemonFile, 1000), null);
  assert.equal(healthHits, 0, 'descriptor missing directory must be rejected before /health');

  // 4. Valid independent descriptor (NO `kernel` field on descriptor!) + /health matching identity/pid/dir BUT missing `kernel`
  const validDescNoKernel = {
    host: '127.0.0.1',
    port: mockPort,
    token: 'id-ok-token',
    pid: sleeper.pid,
    ready: true,
    library_id: 'lib-id-ok',
    generation: 'gen-id-ok',
    dshMemoryDir: memDir,
    startedAt: Date.now(),
  };
  healthPayload = {
    ok: true,
    ready: true,
    pid: sleeper.pid,
    library_id: 'lib-id-ok',
    generation: 'gen-id-ok',
    memoryDir: memDir,
    dshMemoryDir: memDir,
  };
  fs.writeFileSync(cfg._daemonFile, JSON.stringify(validDescNoKernel), 'utf8');
  assert.equal(matchesExpectedDaemon(validDescNoKernel, healthPayload, { expectedMemoryDir: memDir }), false);
  assert.equal(await probeLiveDaemon(cfg._daemonFile, 1000, { cfg }), null);
  assert.equal(await probeHealthyDaemon(cfg._daemonFile, 1000, { cfg, allowVersionRestart: true }), null);
  assert.equal(shutdownHits, 0, 'health missing kernel must never trigger shutdown or SIGTERM');
  assert.equal(sleeper.exitCode, null);

  // 5. Same descriptor (still NO `kernel` on descriptor) + /health reporting kernel: 'independent' -> accepted!
  healthPayload = { ...healthPayload, kernel: 'independent' };
  assert.equal(matchesExpectedDaemon(validDescNoKernel, healthPayload, { expectedMemoryDir: memDir }), true);
  const okLive = await probeLiveDaemon(cfg._daemonFile, 1000, { cfg });
  assert.ok(okLive, 'valid independent descriptor without descriptor.kernel must be accepted when /health reports kernel independent');
  assert.equal(okLive.library_id, 'lib-id-ok');
  assert.equal(okLive.generation, 'gen-id-ok');
});

test('conflicting memoryDir and dshMemoryDir alias is rejected before HTTP probe, in hook entry, and in matchesExpectedDaemon', async (t) => {
  const fx = createFixture(t);
  const dirA = path.join(fx.root, 'dir-a');
  const dirB = path.join(fx.root, 'dir-b');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  const identity = { library_id: 'lib-conflict-1', generation: 'gen-conflict-1' };

  let healthHits = 0;
  let healthMode = 'matching';
  const mockSrv = http.createServer((_req, res) => {
    healthHits++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (healthMode === 'conflicting_health') {
      res.end(
        JSON.stringify({
          ok: true,
          ready: true,
          kernel: 'independent',
          pid: process.pid,
          ...identity,
          memoryDir: dirA,
          dshMemoryDir: dirB,
        }),
      );
      return;
    }
    res.end(
      JSON.stringify({
        ok: true,
        ready: true,
        kernel: 'independent',
        pid: process.pid,
        ...identity,
        memoryDir: dirA,
        dshMemoryDir: dirA,
      }),
    );
  });
  mockSrv.listen(0, '127.0.0.1');
  await once(mockSrv, 'listening');
  fx.track(() => new Promise((resolve) => mockSrv.close(() => resolve())));
  const mockPort = mockSrv.address().port;

  // 1. Conflicting memoryDir vs dshMemoryDir in daemon descriptor -> rejected BEFORE fetch (healthHits === 0)
  const conflictDesc = {
    host: '127.0.0.1',
    port: mockPort,
    token: 'conflict-token',
    pid: process.pid,
    ready: true,
    ...identity,
    memoryDir: dirA,
    dshMemoryDir: dirB,
  };
  const conflictDescFile = path.join(fx.root, 'conflict-daemon.json');
  fs.writeFileSync(conflictDescFile, JSON.stringify(conflictDesc), 'utf8');

  assert.equal(await probeLiveDaemon(conflictDescFile, 1000, { expectedMemoryDir: dirA }), null);
  assert.equal(await probeLiveDaemon(conflictDescFile, 1000), null);
  assert.equal(healthHits, 0, 'probeLiveDaemon must reject conflicting descriptor memoryDir/dshMemoryDir before HTTP request');

  // Hook entry and matchesExpectedDaemon also consistently reject conflicting descriptor fields
  assert.equal(isValidHookDaemonDescriptor(conflictDesc, { expectedMemoryDir: dirA }), false);
  assert.equal(isValidHookDaemonDescriptor(conflictDesc), false);
  assert.equal(isValidHookDaemonDescriptor(conflictDesc, { binding: identity, expectedMemoryDir: dirA }), false);
  assert.equal(
    matchesExpectedDaemon(
      conflictDesc,
      { ok: true, ready: true, kernel: 'independent', pid: process.pid, ...identity, memoryDir: dirA, dshMemoryDir: dirA },
      { expectedMemoryDir: dirA },
    ),
    false,
  );

  // One empty + one non-empty also rejected
  const partialEmptyDesc = { ...conflictDesc, memoryDir: dirA, dshMemoryDir: '' };
  assert.equal(isValidHookDaemonDescriptor(partialEmptyDesc), false);
  assert.equal(
    matchesExpectedDaemon(
      partialEmptyDesc,
      { ok: true, ready: true, kernel: 'independent', pid: process.pid, ...identity, memoryDir: dirA },
    ),
    false,
  );

  // 2. Equivalent memoryDir & dshMemoryDir (path separator variant) succeeds
  const equivVariant = process.platform === 'win32' ? dirA.replaceAll('\\', '/') : `${dirA}${path.sep}`;
  const validDesc = { ...conflictDesc, memoryDir: dirA, dshMemoryDir: equivVariant };
  const validDescFile = path.join(fx.root, 'valid-equiv-daemon.json');
  fs.writeFileSync(validDescFile, JSON.stringify(validDesc), 'utf8');
  assert.equal(isValidHookDaemonDescriptor(validDesc, { binding: identity, expectedMemoryDir: dirA }), true);
  assert.ok(await probeLiveDaemon(validDescFile, 1000, { expectedBinding: identity, expectedMemoryDir: dirA }));
  assert.equal(healthHits, 1);

  // 3. Conflicting memoryDir vs dshMemoryDir in /health response -> rejected by matchesExpectedDaemon & probeLiveDaemon
  healthMode = 'conflicting_health';
  assert.equal(
    matchesExpectedDaemon(
      validDesc,
      { ok: true, ready: true, kernel: 'independent', pid: process.pid, ...identity, memoryDir: dirA, dshMemoryDir: dirB },
      { expectedMemoryDir: dirA },
    ),
    false,
  );
  assert.equal(await probeLiveDaemon(validDescFile, 1000, { expectedMemoryDir: dirA }), null);
  assert.equal(healthHits, 2);
});
