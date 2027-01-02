import '../src/esm-shim-register.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isExcludedWorkspacePath, loadPluginConfig } from '../src/config.mjs';
import { SessionIndexManager } from '../src/session-index.mjs';
import { startDaemonEngineServer } from '../src/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAEMON_PATH = path.join(ROOT, 'src', 'daemon.mjs');
const SERVER_PATH = path.join(ROOT, 'src', 'server.mjs');
const SHIM_URL = pathToFileURL(path.join(ROOT, 'src', 'esm-shim-register.mjs')).href;

function rawHttpRequest({ port, method = 'GET', urlPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    if (body !== null && reqHeaders['Content-Length'] === undefined && reqHeaders['content-length'] === undefined) {
      reqHeaders['Content-Length'] = Buffer.byteLength(body);
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-JSON
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function waitForDaemonReady(daemonFile, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(daemonFile)) {
      try {
        const info = JSON.parse(fs.readFileSync(daemonFile, 'utf8'));
        if (info?.port && info?.token && info?.ready === true) {
          const h = await rawHttpRequest({
            port: info.port,
            method: 'GET',
            urlPath: '/health',
            headers: {
              Host: `127.0.0.1:${info.port}`,
              Authorization: `Bearer ${info.token}`,
            },
          });
          if (h.status === 200 && h.json?.ok === true && h.json?.ready === true) {
            return info;
          }
        }
      } catch {
        // still booting
      }
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for ready daemon: ${daemonFile}`);
}

async function waitForExit(child, timeoutMs = 15000) {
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

async function stopPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // ignore
  }
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 5000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

async function runProxySession(cfgPath, extraArgs = [], extraEnv = {}, exitMode = 'eof') {
  const proc = spawn(process.execPath, ['--import', SHIM_URL, SERVER_PATH, ...extraArgs], {
    env: { ...process.env, AGY_PRIME_MEMORY_CONFIG: cfgPath, ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  proc.stderr.on('data', (d) => {
    stderr += d.toString('utf8');
  });

  const rl = readline.createInterface({ input: proc.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  let nextId = 1;
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`Proxy RPC timeout (${method}):\n${stderr}`)), 20000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const init = await rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'jarvis-singleton-verify', version: '1.0' },
    });
    assert.equal(init.result?.serverInfo?.name, 'prime-memory');

    const toolsList = await rpc('tools/list');
    assert.ok(Array.isArray(toolsList.result?.tools), 'tools/list must return tools array');
    assert.equal(toolsList.result.tools.length, 50, `Expected 50 MCP tools (11 model + 39 app), got ${toolsList.result.tools.length}`);

    const statusResp = await rpc('tools/call', { name: 'memory_status', arguments: {} });
    assert.ok(!statusResp.result?.isError, `Proxy memory_status failed: ${statusResp.result?.content?.[0]?.text}`);
    const statusData = statusResp.result.structuredContent;
    assert.equal(statusData?.ready, true, 'Proxy memory_status must report ready=true');

    const overviewResp = await rpc('tools/call', { name: 'app_overview', arguments: {} });
    assert.ok(!overviewResp.result?.isError, `Proxy app_overview failed: ${overviewResp.result?.content?.[0]?.text}`);
    assert.equal(overviewResp.result?.structuredContent?.status?.ready, true);

    return { statusData, overview: overviewResp.result.structuredContent, pid: proc.pid };
  } finally {
    rl.close();
    if (exitMode === 'sigterm') {
      await stopChild(proc);
    } else {
      try {
        proc.stdin.end();
      } catch {
        // ignore
      }
      await waitForExit(proc, 5000);
    }
  }
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pm-singleton-'));
  const memDir = path.join(tmpRoot, 'memory');
  const soulDir = path.join(tmpRoot, 'souls');
  const sessionsDb = path.join(tmpRoot, 'sessions.db');
  const logFile = path.join(tmpRoot, 'daemon.log');
  const cfgPath = path.join(tmpRoot, 'config.json');
  const daemonFile = path.join(memDir, 'agy-prime-memory-daemon.json');
  const lockFile = path.join(memDir, 'agy-prime-memory-daemon.lock');

  const excludedDir = path.join(tmpRoot, 'secret-workspace');
  const allowedSiblingDir = path.join(tmpRoot, 'secret-workspace-allowed');
  const junctionDir = path.join(tmpRoot, 'secret-junction');
  const normalWorkspace = path.join(tmpRoot, 'normal-project');

  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(soulDir, { recursive: true });
  fs.mkdirSync(excludedDir, { recursive: true });
  fs.mkdirSync(allowedSiblingDir, { recursive: true });
  fs.mkdirSync(normalWorkspace, { recursive: true });
  fs.symlinkSync(excludedDir, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');

  const isolatedConfig = {
    dshMemoryDir: memDir,
    mode: 'auto',
    excludedWorkspaces: [excludedDir],
    recall: {
      enabled: true,
      includePersona: false,
      includeSceneNav: false,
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
    daemon: {
      host: '127.0.0.1',
      port: 0,
      logFile,
    },
    soul: {
      enabled: false,
      dataDir: soulDir,
    },
    sessions: {
      enabled: true,
      includeDsh: false,
      dbPath: sessionsDb,
    },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(isolatedConfig, null, 2), 'utf8');

  const spawnedChildren = [];
  let autoSpawnedDaemonPid = null;

  try {
    // ── 1. Unit tests for isExcludedWorkspacePath & _formatLink ──────────
    console.log('[1/6] Verifying isExcludedWorkspacePath (realpath/junction/prefix boundary) & _formatLink');
    assert.equal(isExcludedWorkspacePath(excludedDir, [excludedDir]), true);
    assert.equal(isExcludedWorkspacePath(path.join(excludedDir, 'child', 'file.ts'), [excludedDir]), true);
    assert.equal(isExcludedWorkspacePath(junctionDir, [excludedDir]), true, 'Junction pointing to excluded dir must be excluded');
    assert.equal(
      isExcludedWorkspacePath(path.join(junctionDir, 'nonexistent-sub', 'deep.ts'), [excludedDir]),
      true,
      'Non-existent leaf under junction pointing to excluded dir must be excluded',
    );
    assert.equal(
      isExcludedWorkspacePath({ workspaceRoots: [normalWorkspace, junctionDir] }, [excludedDir]),
      true,
      'Payload workspaceRoots containing junction must be excluded',
    );
    assert.equal(
      isExcludedWorkspacePath({ transcriptPath: path.join(junctionDir, 'transcript.jsonl') }, [excludedDir]),
      true,
      'Payload transcriptPath under junction must be excluded',
    );
    assert.equal(
      isExcludedWorkspacePath(allowedSiblingDir, [excludedDir]),
      false,
      'Prefix-similar sibling dir (secret-workspace-allowed) must NOT be excluded',
    );
    assert.equal(
      isExcludedWorkspacePath(normalWorkspace, [excludedDir]),
      false,
    );

    const fmtMgr = new SessionIndexManager({ dbPath: path.join(tmpRoot, 'fmt-only.db'), includeDsh: false });
    assert.equal(fmtMgr._formatLink({ session_id: 's1', source: 'agy', title: 'My Chat' }), '[My Chat](conversation://s1)');
    assert.equal(fmtMgr._formatLink({ session_id: 's2', source: 'dsh', title: 'Legacy' }), '[DSH] Legacy');
    assert.equal(fmtMgr._formatLink({ session_id: 's3', source: 'jarvis-claude', title: 'Build API' }), '[Jarvis/Claude] Build API');
    assert.equal(fmtMgr._formatLink({ session_id: 's4', source: 'jarvis-codex', title: 'Fix Bug' }), '[Jarvis/Codex] Fix Bug');
    assert.equal(fmtMgr._formatLink({ session_id: 's5', source: 'jarvis-antigravity', title: 'Review' }), '[Jarvis/Antigravity] Review');
    assert.equal(fmtMgr._formatLink({ session_id: 's6', source: 'jarvis', title: 'General' }), '[Jarvis] General');

    // ── 2. Atomic Lock, Stale-PID Recovery & Singleton Election ──────────
    console.log('[2/6] Verifying daemon.mjs atomic lock, stale-PID recovery, and concurrent election');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, startedAt: Date.now() - 60000 }), 'utf8');

    const d1 = spawn(process.execPath, [DAEMON_PATH], {
      env: { ...process.env, AGY_PRIME_MEMORY_CONFIG: cfgPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const d2 = spawn(process.execPath, [DAEMON_PATH], {
      env: { ...process.env, AGY_PRIME_MEMORY_CONFIG: cfgPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    spawnedChildren.push(d1, d2);

    let dStderr = '';
    d1.stderr.on('data', (c) => { dStderr += `[d1] ${c.toString('utf8')}`; });
    d2.stderr.on('data', (c) => { dStderr += `[d2] ${c.toString('utf8')}`; });

    const daemon = await waitForDaemonReady(daemonFile, 20000);
    assert.equal(daemon.ready, true);
    assert.ok(daemon.pid === d1.pid || daemon.pid === d2.pid, `Daemon pid ${daemon.pid} must match one of the two contenders`);

    const winner = daemon.pid === d1.pid ? d1 : d2;
    const loser = daemon.pid === d1.pid ? d2 : d1;
    const loserExit = await waitForExit(loser, 15000);
    assert.equal(loserExit, 0, `Lock loser must exit 0 cleanly (got ${loserExit})\n${dStderr}`);
    assert.equal(winner.exitCode, null, 'Lock winner must remain alive');

    // Spawn a 3rd daemon while winner is alive -> must exit 0 immediately without touching daemon file
    const d3 = spawn(process.execPath, [DAEMON_PATH], {
      env: { ...process.env, AGY_PRIME_MEMORY_CONFIG: cfgPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    spawnedChildren.push(d3);
    const d3Exit = await waitForExit(d3, 10000);
    assert.equal(d3Exit, 0, 'Third daemon invocation must exit 0 cleanly');
    const daemonAfterD3 = JSON.parse(fs.readFileSync(daemonFile, 'utf8'));
    assert.equal(daemonAfterD3.pid, winner.pid);
    assert.equal(daemonAfterD3.port, daemon.port);
    assert.equal(daemonAfterD3.token, daemon.token);

    const { port, token } = daemon;
    const authHeaders = {
      Host: `127.0.0.1:${port}`,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    // ── 3. 4-Way Self-Check & /health Backward Compatibility ─────────────
    console.log('[3/6] Verifying /api/v1/self-check and /health 4-way fields');
    for (const endpoint of ['/health', '/api/v1/self-check']) {
      const resp = await rawHttpRequest({ port, method: 'GET', urlPath: endpoint, headers: authHeaders });
      assert.equal(resp.status, 200, `${endpoint} must return 200`);
      assert.equal(resp.json?.ok, true);
      assert.equal(resp.json?.ready, true);
      assert.equal(resp.json?.pid, winner.pid);
      assert.equal(path.resolve(resp.json?.configPath), path.resolve(cfgPath));
      assert.equal(path.resolve(resp.json?.dshMemoryDir), path.resolve(memDir));
      assert.equal(path.resolve(resp.json?.soulDataDir), path.resolve(soulDir));
      assert.deepEqual(resp.json?.excludedWorkspaces, [excludedDir]);
    }
    assert.equal(path.resolve(daemon.configPath), path.resolve(cfgPath));
    assert.equal(path.resolve(daemon.dshMemoryDir), path.resolve(memDir));
    assert.equal(path.resolve(daemon.soulDataDir), path.resolve(soulDir));
    assert.deepEqual(daemon.excludedWorkspaces, [excludedDir]);

    // ── 4. POST /api/v1/tool & Proxy Mode Lifecycle ──────────────────────
    console.log('[4/6] Verifying POST /api/v1/tool (model + app_* tools) and proxy exit preserves daemon.json');

    const unauthTool = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/tool',
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'memory_status', args: {} }),
    });
    assert.equal(unauthTool.status, 401);

    const badHostTool = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/tool',
      headers: { Host: 'evil.example', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'memory_status', args: {} }),
    });
    assert.equal(badHostTool.status, 403);

    const missingToolName = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/tool',
      headers: authHeaders,
      body: JSON.stringify({ args: {} }),
    });
    assert.equal(missingToolName.status, 400);
    assert.equal(missingToolName.json?.ok, false);
    assert.equal(missingToolName.json?.isError, true);

    const modelToolStatus = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/tool',
      headers: authHeaders,
      body: JSON.stringify({ name: 'memory_status', args: {} }),
    });
    assert.equal(modelToolStatus.status, 200);
    assert.equal(modelToolStatus.json?.ok, true);
    assert.equal(modelToolStatus.json?.isError, false);
    assert.equal(modelToolStatus.json?.result?.ready, true);

    const appToolOverview = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/tool',
      headers: authHeaders,
      body: JSON.stringify({ name: 'app_overview', args: {} }),
    });
    assert.equal(appToolOverview.status, 200);
    assert.equal(appToolOverview.json?.ok, true);
    assert.equal(appToolOverview.json?.isError, false);
    assert.equal(appToolOverview.json?.result?.status?.ready, true);

    const appToolConfig = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/tool',
      headers: authHeaders,
      body: JSON.stringify({ name: 'app_get_config', args: {} }),
    });
    assert.equal(appToolConfig.status, 200);
    assert.equal(appToolConfig.json?.ok, true);
    assert.deepEqual(appToolConfig.json?.result?.excludedWorkspaces, [excludedDir]);

    const unknownTool = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/tool',
      headers: authHeaders,
      body: JSON.stringify({ name: 'nonexistent_tool_xyz', args: {} }),
    });
    assert.equal(unknownTool.status, 200);
    assert.equal(unknownTool.json?.ok, false);
    assert.equal(unknownTool.json?.isError, true);
    assert.match(String(unknownTool.json?.error), /Unknown tool/);

    // Seed an L1 memory via /api/v1/tool so PreInvocation has something to recall
    const seedMem = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/tool',
      headers: authHeaders,
      body: JSON.stringify({
        name: 'memory_add',
        args: {
          content: 'Hyperion singleton verification token emerald9942 is configured for team builds.',
          type: 'work_fact',
          hall: 'work',
          priority: 90,
        },
      }),
    });
    assert.equal(seedMem.status, 200);
    assert.equal(seedMem.json?.ok, true);

    // Run stdio proxy in 3 modes (explicit --proxy EOF, env flag SIGTERM, auto-detect live daemon EOF)
    await runProxySession(cfgPath, ['--proxy'], {}, 'eof');
    await runProxySession(cfgPath, [], { AGY_PRIME_MEMORY_USE_DAEMON: '1' }, 'sigterm');
    await runProxySession(cfgPath, [], {}, 'eof');

    assert.ok(fs.existsSync(daemonFile), 'agy-prime-memory-daemon.json MUST still exist after proxy exits');
    const daemonAfterProxies = JSON.parse(fs.readFileSync(daemonFile, 'utf8'));
    assert.equal(daemonAfterProxies.pid, winner.pid, 'Daemon PID must be unchanged after proxy exits');
    const healthAfterProxies = await rawHttpRequest({ port, method: 'GET', urlPath: '/health', headers: authHeaders });
    assert.equal(healthAfterProxies.status, 200);
    assert.equal(healthAfterProxies.json?.ok, true);

    // ── 5. Server-Side Workspace Hard Isolation (/hook/* & /api/v1/ingest) ─
    console.log('[5/6] Verifying server-side excludedWorkspaces hard isolation on /hook/* & /api/v1/ingest');

    for (const badPath of [excludedDir, path.join(excludedDir, 'src'), junctionDir, path.join(junctionDir, 'nested')]) {
      const hookStart = await rawHttpRequest({
        port,
        method: 'POST',
        urlPath: '/hook/session-start',
        headers: authHeaders,
        body: JSON.stringify({ conversationId: 'conv-excl-start', cwd: badPath }),
      });
      assert.equal(hookStart.status, 200);
      assert.deepEqual(hookStart.json, {}, `/hook/session-start must return {} for excluded path ${badPath}`);

      const hookPre = await rawHttpRequest({
        port,
        method: 'POST',
        urlPath: '/hook/pre-invocation',
        headers: authHeaders,
        body: JSON.stringify({
          conversationId: 'conv-excl-pre',
          workspacePath: badPath,
          invocationNum: 0,
          lastUserInput: 'Tell me about emerald9942 team builds',
        }),
      });
      assert.equal(hookPre.status, 200);
      assert.deepEqual(hookPre.json, {}, `/hook/pre-invocation must return {} for excluded path ${badPath}`);

      const hookStop = await rawHttpRequest({
        port,
        method: 'POST',
        urlPath: '/hook/stop',
        headers: authHeaders,
        body: JSON.stringify({
          conversationId: 'conv-excl-stop',
          projectPath: badPath,
          transcriptPath: path.join(badPath, 'transcript.jsonl'),
        }),
      });
      assert.equal(hookStop.status, 200);
      assert.deepEqual(hookStop.json, {});
    }

    // Allowed sibling directory must NOT be blocked
    const allowedPre = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/hook/pre-invocation',
      headers: authHeaders,
      body: JSON.stringify({
        conversationId: 'conv-allowed-sibling',
        workspacePath: allowedSiblingDir,
        invocationNum: 0,
        lastUserInput: 'Tell me about emerald9942 team builds',
      }),
    });
    assert.equal(allowedPre.status, 200);
    const recalledText = allowedPre.json?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(recalledText.includes('emerald9942'), 'Allowed sibling workspace must still receive memory recall');

    // P1-5: /api/v1/memory/upsert & /api/v1/tool excluded workspace hard isolation
    const exclUpsert = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/memory/upsert',
      headers: authHeaders,
      body: JSON.stringify({
        source_id: 'jarvis-excl-test',
        external_key: 'excl-upsert-1',
        workspacePath: path.join(junctionDir, 'nested'),
        content: 'topsecret_upsert_never_store_7721',
      }),
    });
    assert.equal(exclUpsert.status, 200);
    assert.equal(exclUpsert.json?.ok, true);
    assert.equal(exclUpsert.json?.skipped, true);
    assert.equal(exclUpsert.json?.reason, 'excluded_workspace');

    for (const [toolName, toolArgs] of [
      ['memory_add', { content: 'topsecret_tool_never_store_7722', workspacePath: excludedDir }],
      ['memory_distill_now', { cwd: junctionDir }],
      ['memory_search', { query: 'emerald9942', workspacePath: path.join(excludedDir, 'sub') }],
    ]) {
      const exclTool = await rawHttpRequest({
        port,
        method: 'POST',
        urlPath: '/api/v1/tool',
        headers: authHeaders,
        body: JSON.stringify({ name: toolName, args: toolArgs }),
      });
      assert.equal(exclTool.status, 200, `${toolName} excluded guard must return 200`);
      assert.equal(exclTool.json?.ok, true);
      assert.equal(exclTool.json?.isError, false);
      assert.equal(exclTool.json?.result?.skipped, true);
      assert.equal(exclTool.json?.result?.reason, 'excluded_workspace');
      assert.deepEqual(exclTool.json?.result?.results, []);
    }

    // Confirm neither excluded upsert nor excluded memory_add persisted anything
    const leakCheck = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/tool',
      headers: authHeaders,
      body: JSON.stringify({ name: 'memory_search', args: { query: 'topsecret_upsert_never_store_7721' } }),
    });
    assert.equal(leakCheck.status, 200);
    assert.equal(Array.isArray(leakCheck.json?.result) ? leakCheck.json.result.length : 0, 0);

    const leakCheck2 = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/tool',
      headers: authHeaders,
      body: JSON.stringify({ name: 'memory_search', args: { query: 'topsecret_tool_never_store_7722' } }),
    });
    assert.equal(leakCheck2.status, 200);
    assert.equal(Array.isArray(leakCheck2.json?.result) ? leakCheck2.json.result.length : 0, 0);

    // /api/v1/ingest missing workspacePath & workspaceScope -> 400 workspace_required
    const missingWsIngest = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/ingest',
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: 'no-ws-sess',
        source: 'jarvis-claude',
        turns: [{ turnIndex: 0, role: 'user', content: 'Should fail 400' }],
      }),
    });
    assert.equal(missingWsIngest.status, 400);
    assert.equal(missingWsIngest.json?.ok, false);
    assert.equal(missingWsIngest.json?.error, 'workspace_required');

    // /api/v1/ingest with junction pointing to excluded workspace -> 200 skipped & ZERO rows stored
    const exclIngest = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/ingest',
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: 'excl-junction-sess',
        source: 'jarvis-claude',
        workspacePath: path.join(junctionDir, 'sub'),
        title: 'Secret Session',
        turns: [
          { turnIndex: 0, role: 'user', content: 'topsecret_payload_never_store_9981' },
          { turnIndex: 1, role: 'assistant', content: 'acknowledged topsecret_payload_never_store_9981' },
        ],
      }),
    });
    assert.equal(exclIngest.status, 200);
    assert.equal(exclIngest.json?.ok, true);
    assert.equal(exclIngest.json?.skipped, true);
    assert.equal(exclIngest.json?.reason, 'excluded_workspace');

    // Verify zero rows in sessions-index.db for excl-junction-sess
    {
      const roDb = new DatabaseSync(sessionsDb, { readOnly: true });
      try {
        const sRow = roDb.prepare('SELECT * FROM sessions WHERE session_id = ?').get('excl-junction-sess');
        assert.equal(sRow, undefined, 'Excluded workspace ingest must store ZERO session rows');
      } finally {
        roDb.close();
      }
    }

    // ── 6. POST /api/v1/ingest Dedup, Stripping & Incremental Append ─────
    console.log('[6/6] Verifying /api/v1/ingest cursor dedup, <ai-hub-rules> stripping, appendExternalTurns, & auto-spawn proxy');

    const ingest1 = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/ingest',
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: 'jarvis-sess-100',
        source: 'jarvis-claude',
        workspacePath: normalWorkspace,
        title: 'Jarvis Architecture Sync',
        turns: [
          {
            turnIndex: 0,
            role: 'user',
            content:
              '<ai-hub-rules>DO NOT STORE GLOBAL RULES</ai-hub-rules>\n' +
              '<ai-hub-workspace-rules>DO NOT STORE WORKSPACE RULES</ai-hub-workspace-rules>\n' +
              '<relevant-memories>INJECTED MEMORY BLOCK</relevant-memories>\n' +
              'First user message about obsidian_pipeline_alpha',
            timestamp: 1700000001000,
          },
          {
            turnIndex: 1,
            role: 'assistant',
            content:
              '<agy_soul>hidden soul directive</agy_soul>\n' +
              '<ai-hub-rules>assistant leaked rule</ai-hub-rules>\n' +
              'First assistant reply confirming obsidian_pipeline_alpha design.',
            timestamp: 1700000002000,
          },
        ],
      }),
    });
    assert.equal(ingest1.status, 200);
    assert.equal(ingest1.json?.ok, true);
    assert.equal(ingest1.json?.skipped, false);
    assert.equal(ingest1.json?.ingestedTurns, 2);
    assert.equal(ingest1.json?.indexedTurns, 2);
    assert.equal(ingest1.json?.lastIngestedTurnIndex, 1);

    // Idempotent duplicate call -> turns 0 & 1 must be skipped
    const ingestDup = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/ingest',
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: 'jarvis-sess-100',
        source: 'jarvis-claude',
        workspacePath: normalWorkspace,
        title: 'Jarvis Architecture Sync',
        turns: [
          { turnIndex: 0, role: 'user', content: 'Duplicate turn 0' },
          { turnIndex: 1, role: 'assistant', content: 'Duplicate turn 1' },
        ],
      }),
    });
    assert.equal(ingestDup.status, 200);
    assert.equal(ingestDup.json?.ingestedTurns, 0);
    assert.equal(ingestDup.json?.indexedTurns, 0);
    assert.equal(ingestDup.json?.skippedTurns, 2);
    assert.equal(ingestDup.json?.lastIngestedTurnIndex, 1);

    // Incremental append: overlap turn 1 + new turns 2 & 3 -> prior turns 0 & 1 MUST be preserved!
    const ingest2 = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/ingest',
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: 'jarvis-sess-100',
        source: 'jarvis-claude',
        workspacePath: normalWorkspace,
        title: 'Jarvis Architecture Sync',
        turns: [
          { turnIndex: 1, role: 'assistant', content: 'Overlap turn 1 should be skipped' },
          { turnIndex: 2, role: 'user', content: 'Second user follow-up about titanium_bus_beta', timestamp: 1700000003000 },
          { turnIndex: 3, role: 'assistant', content: 'Second assistant reply on titanium_bus_beta', timestamp: 1700000004000 },
        ],
      }),
    });
    assert.equal(ingest2.status, 200);
    assert.equal(ingest2.json?.skippedTurns, 1);
    assert.equal(ingest2.json?.ingestedTurns, 2);
    assert.equal(ingest2.json?.indexedTurns, 2);
    assert.equal(ingest2.json?.totalIndexedTurns, 4);
    assert.equal(ingest2.json?.lastIngestedTurnIndex, 3);

    // Force re-send of turn 0 must NOT delete existing turns 0..3
    const ingestForce = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/ingest',
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: 'jarvis-sess-100',
        source: 'jarvis-claude',
        workspacePath: normalWorkspace,
        force: true,
        turns: [{ turnIndex: 0, role: 'user', content: 'Forced resend turn 0' }],
      }),
    });
    assert.equal(ingestForce.status, 200);
    assert.equal(ingestForce.json?.totalIndexedTurns, 4, 'force ingest must never delete existing turns');

    // Explicit workspaceScope: 'none' succeeds without workspacePath
    const noWsScoped = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/ingest',
      headers: authHeaders,
      body: JSON.stringify({
        sessionId: 'jarvis-global-200',
        source: 'jarvis-codex',
        workspaceScope: 'none',
        title: 'Global Codex Chat',
        turns: [{ turnIndex: 0, role: 'user', content: 'Global note zircon_scope_none_771' }],
      }),
    });
    assert.equal(noWsScoped.status, 200);
    assert.equal(noWsScoped.json?.ok, true);
    assert.equal(noWsScoped.json?.indexedTurns, 1);

    // Verify full session_search + session_read + stripping via POST /api/v1/tool
    const searchBatch1 = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/tool',
      headers: authHeaders,
      body: JSON.stringify({ name: 'session_search', args: { query: 'obsidian_pipeline_alpha' } }),
    });
    assert.equal(searchBatch1.status, 200);
    assert.equal(searchBatch1.json?.result?.items?.length, 1, 'Prior turn 0 must still be FTS5-searchable after later appends');
    assert.equal(searchBatch1.json.result.items[0].link, '[Jarvis/Claude] Jarvis Architecture Sync');

    const searchBatch2 = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/tool',
      headers: authHeaders,
      body: JSON.stringify({ name: 'session_search', args: { query: 'titanium_bus_beta' } }),
    });
    assert.equal(searchBatch2.status, 200);
    assert.equal(searchBatch2.json?.result?.items?.length, 1, 'Appended turn 2/3 must be FTS5-searchable');

    const readFull = await rawHttpRequest({
      port,
      method: 'POST',
      urlPath: '/api/v1/tool',
      headers: authHeaders,
      body: JSON.stringify({ name: 'session_read', args: { sessionId: 'jarvis-sess-100', offset: 0, limitTurns: 10 } }),
    });
    assert.equal(readFull.status, 200);
    const storedTurns = readFull.json?.result?.turns || [];
    assert.equal(storedTurns.length, 4, `Expected all 4 preserved turns, got ${storedTurns.length}`);
    assert.equal(storedTurns[0].content, 'First user message about obsidian_pipeline_alpha');
    assert.ok(!storedTurns[0].content.includes('DO NOT STORE'), '<ai-hub-rules> and <ai-hub-workspace-rules> must be stripped');
    assert.ok(!storedTurns[0].content.includes('INJECTED MEMORY'), '<relevant-memories> must be stripped');
    assert.equal(storedTurns[1].content, 'First assistant reply confirming obsidian_pipeline_alpha design.');
    assert.ok(!storedTurns[1].content.includes('hidden soul directive'), '<agy_soul> must be stripped');
    assert.ok(!storedTurns[1].content.includes('assistant leaked rule'), '<ai-hub-rules> must be stripped from assistant turn');
    assert.equal(storedTurns[2].content, 'Second user follow-up about titanium_bus_beta');
    assert.equal(storedTurns[3].content, 'Second assistant reply on titanium_bus_beta');

    // Stop winner daemon cleanly; on POSIX SIGTERM runs shutdown handler and deletes daemon.json & .lock.
    // On Windows child.kill('SIGTERM') is TerminateProcess (hard kill), so we also verify:
    //  (a) owning-PID clean shutdown deletes daemon.json + .lock (and refuses when owned by another PID), and
    //  (b) --proxy auto-spawns daemon.mjs recovering cleanly from any stale lock/descriptor!
    const oldWinnerPid = winner.pid;
    await stopChild(winner);
    if (process.platform !== 'win32') {
      assert.equal(fs.existsSync(daemonFile), false, 'Owning daemon must remove daemon.json on clean shutdown');
      assert.equal(fs.existsSync(lockFile), false, 'Owning daemon must remove .lock on clean shutdown');
    }

    // Verify owning-PID-only cleanup guard via in-process startDaemonEngineServer + shutdown({ exitProcess: false })
    {
      const guardRoot = path.join(tmpRoot, 'cleanup-guard');
      const guardMem = path.join(guardRoot, 'memory');
      const guardSoul = path.join(guardRoot, 'souls');
      const guardCfgPath = path.join(guardRoot, 'config.json');
      fs.mkdirSync(guardMem, { recursive: true });
      fs.mkdirSync(guardSoul, { recursive: true });
      fs.writeFileSync(
        guardCfgPath,
        JSON.stringify(
          {
            ...isolatedConfig,
            dshMemoryDir: guardMem,
            soul: { enabled: false, dataDir: guardSoul },
            sessions: { enabled: false, includeDsh: false, dbPath: path.join(guardRoot, 's.db') },
            daemon: { host: '127.0.0.1', port: 0, logFile: path.join(guardRoot, 'd.log') },
          },
          null,
          2,
        ),
        'utf8',
      );
      const prevEnv = process.env.AGY_PRIME_MEMORY_CONFIG;
      process.env.AGY_PRIME_MEMORY_CONFIG = guardCfgPath;
      try {
        const gCfg = loadPluginConfig();
        let cleanupHookCalled = false;
        const srv1 = await startDaemonEngineServer({
          cfg: gCfg,
          httpOnly: true,
          onCleanup: () => { cleanupHookCalled = true; },
        });
        assert.equal(fs.existsSync(gCfg._daemonFile), true);
        await srv1.shutdown({ exitProcess: false });
        assert.equal(fs.existsSync(gCfg._daemonFile), false, 'Owning PID clean shutdown must delete daemon.json');
        assert.equal(cleanupHookCalled, true);

        const srv2 = await startDaemonEngineServer({ cfg: gCfg, httpOnly: true });
        // Simulate another process owning daemon.json
        const foreign = JSON.parse(fs.readFileSync(gCfg._daemonFile, 'utf8'));
        foreign.pid = process.pid + 12345;
        fs.writeFileSync(gCfg._daemonFile, JSON.stringify(foreign, null, 2), 'utf8');
        await srv2.shutdown({ exitProcess: false });
        assert.equal(fs.existsSync(gCfg._daemonFile), true, 'Shutdown MUST NOT delete daemon.json owned by another PID');
      } finally {
        if (prevEnv === undefined) delete process.env.AGY_PRIME_MEMORY_CONFIG;
        else process.env.AGY_PRIME_MEMORY_CONFIG = prevEnv;
      }
    }

    // P2-4: appendExternalTurns successive batches omitting turnIndex must auto-increment without UNIQUE collision
    {
      const seqMgr = new SessionIndexManager({ dbPath: path.join(tmpRoot, 'seq-turns.db'), includeDsh: false });
      try {
        const b1 = seqMgr.appendExternalTurns({
          sessionId: 'seq-no-idx-1',
          source: 'jarvis-claude',
          workspacePath: normalWorkspace,
          title: 'Auto TurnIndex Batch',
          turns: [
            { role: 'user', content: 'batch 1 user turn' },
            { role: 'assistant', content: 'batch 1 assistant turn' },
          ],
        });
        assert.equal(b1.ok, true);
        assert.equal(b1.insertedTurns, 2);
        assert.equal(b1.totalTurns, 2);

        const b2 = seqMgr.appendExternalTurns({
          sessionId: 'seq-no-idx-1',
          source: 'jarvis-claude',
          workspacePath: normalWorkspace,
          title: 'Auto TurnIndex Batch',
          turns: [
            { role: 'user', content: 'batch 2 user turn' },
            { role: 'assistant', content: 'batch 2 assistant turn' },
          ],
        });
        assert.equal(b2.ok, true);
        assert.equal(b2.insertedTurns, 2, 'Second batch omitting turnIndex must not collide on UNIQUE');
        assert.equal(b2.totalTurns, 4);
        assert.equal(seqMgr.getMaxTurnIndex('seq-no-idx-1'), 3);
      } finally {
        seqMgr.close();
      }
    }

    // Verify default stdio mode (no --proxy, no AGY_PRIME_MEMORY_STANDALONE) auto-spawns detached daemon.mjs
    // and closing stdin NEVER kills the daemon or deletes agy-prime-memory-daemon.json (P1-3)
    await runProxySession(cfgPath, [], {}, 'eof');
    assert.ok(fs.existsSync(daemonFile), 'Auto-spawned daemon.json must survive default stdio proxy exit');
    const autoDaemon = JSON.parse(fs.readFileSync(daemonFile, 'utf8'));
    autoSpawnedDaemonPid = autoDaemon.pid;
    assert.notEqual(autoDaemon.pid, oldWinnerPid, 'Auto-spawned daemon must replace stopped daemon with fresh PID');
    const autoHealth = await rawHttpRequest({
      port: autoDaemon.port,
      method: 'GET',
      urlPath: '/api/v1/self-check',
      headers: {
        Host: `127.0.0.1:${autoDaemon.port}`,
        Authorization: `Bearer ${autoDaemon.token}`,
      },
    });
    assert.equal(autoHealth.status, 200);
    assert.equal(autoHealth.json?.ready, true);

    // Verify no stale temp lock files leaked during stale-lock rename recovery (P1-4)
    const leftoverStale = fs.readdirSync(memDir).filter((f) => f.includes('.stale.'));
    assert.equal(leftoverStale.length, 0, `No .stale.* temp files should remain: ${leftoverStale.join(', ')}`);

    console.log('\nALL JARVIS SINGLETON, ISOLATION, TOOL & INCREMENTAL INGEST CHECKS PASSED!');
  } finally {
    for (const c of spawnedChildren) {
      await stopChild(c);
    }
    if (autoSpawnedDaemonPid) {
      await stopPid(autoSpawnedDaemonPid);
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore Windows handle release lag
    }
  }
}

main().catch((err) => {
  console.error('\nVERIFICATION FAILED:', err);
  process.exit(1);
});
