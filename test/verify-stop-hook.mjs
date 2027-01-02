import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAEMON_SCRIPT = path.join(REPO_ROOT, 'src', 'daemon.mjs');

function requestJson({ port, method = 'GET', urlPath = '/', token = '', body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const headers = {
      Host: `127.0.0.1:${port}`,
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, text, json });
        });
      },
    );
    req.setTimeout(10_000, () => {
      req.destroy(new Error(`HTTP timeout for ${method} ${urlPath}`));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function waitForDaemonReady(daemonFile, child, getStderr, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `Standalone daemon exited before ready (code=${child.exitCode}, signal=${child.signalCode}): ${getStderr()}`,
      );
    }
    if (fs.existsSync(daemonFile)) {
      try {
        const info = JSON.parse(fs.readFileSync(daemonFile, 'utf8').replace(/^\uFEFF/, ''));
        if (info?.pid === child.pid && info?.ready === true && info?.port > 0 && info?.token) {
          const health = await requestJson({
            port: info.port,
            method: 'GET',
            urlPath: '/health',
            token: info.token,
          });
          if (health.status === 200 && health.json?.ok === true && health.json?.ready === true) {
            return info;
          }
        }
      } catch {
        // Descriptor or HTTP listener still initializing.
      }
    }
    await sleep(60);
  }
  throw new Error(`Timed out waiting for standalone daemon ready (${daemonFile}): ${getStderr()}`);
}

async function stopDaemon(child, daemonInfo) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exitPromise = once(child, 'exit').catch(() => {});
  if (daemonInfo?.port && daemonInfo?.token) {
    try {
      await requestJson({
        port: daemonInfo.port,
        method: 'POST',
        urlPath: '/api/v1/shutdown',
        token: daemonInfo.token,
      });
    } catch {
      // Fall through to signal termination.
    }
  }
  const exitedGracefully = await Promise.race([
    exitPromise.then(() => true),
    sleep(4000).then(() => false),
  ]);
  if (!exitedGracefully && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    const exitedTerm = await Promise.race([
      exitPromise.then(() => true),
      sleep(2000).then(() => false),
    ]);
    if (!exitedTerm && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      await exitPromise;
    }
  }
}

test('HTTP /hook/stop ingests one pair and survives invalid transcripts and repeat stops', async (t) => {
  const tmpBase = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmpBase, 'pm-stop-hook-'));
  const pluginDataDir = path.join(root, 'plugin-data');
  const memoryDir = path.join(root, 'memory');
  const dshHomeDir = path.join(root, 'dsh-home');
  const workspaceDir = path.join(root, 'workspace');
  const configPath = path.join(root, 'config.json');
  const daemonFile = path.join(memoryDir, 'agy-prime-memory-daemon.json');
  const sqlitePath = path.join(memoryDir, 'prime.sqlite');

  for (const dir of [pluginDataDir, memoryDir, dshHomeDir, workspaceDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        kernel: 'independent',
        memoryDir,
        daemon: {
          host: '127.0.0.1',
          port: 0,
          logFile: path.join(memoryDir, 'agy-prime-memory.log'),
        },
        distill: {
          enabled: true,
          modelEnabled: false,
        },
        embedding: {
          allowLocalModels: false,
          remote: { enabled: false },
        },
        sessions: {
          enabled: true,
          includeDsh: false,
        },
        soul: {
          enabled: false,
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  const sandboxEnv = {
    PLUGIN_DATA: pluginDataDir,
    HOME: root,
    USERPROFILE: root,
    AGY_PRIME_MEMORY_CONFIG: configPath,
    DSH_HOME: dshHomeDir,
  };
  const savedEnv = {};
  for (const key of Object.keys(sandboxEnv)) {
    savedEnv[key] = Object.hasOwn(process.env, key) ? process.env[key] : undefined;
    process.env[key] = sandboxEnv[key];
  }

  const childEnv = {
    ...process.env,
    ...sandboxEnv,
    PRIME_MEMORY_BYPASS: '0',
    AGY_PRIME_MEMORY_AUTO_RESTART: '0',
    HF_HUB_OFFLINE: '1',
    NO_PROXY: '*',
  };

  let child = null;
  let daemonInfo = null;

  t.after(async () => {
    await stopDaemon(child, daemonInfo);
    for (const [key, prev] of Object.entries(savedEnv)) {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
    assert.equal(path.dirname(fs.realpathSync.native(root)), tmpBase);
    assert.match(path.basename(root), /^pm-stop-hook-/);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const conversationId = 'conv-stop-pair-001';
  const userText = 'Synthetic stop hook user prompt alpha-914.';
  const assistantText = 'Synthetic stop hook assistant reply beta-914.';
  const validTranscriptPath = path.join(root, 'valid-transcript.jsonl');
  fs.writeFileSync(
    validTranscriptPath,
    `${[
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-01-01T00:00:00.000Z',
        content: `<USER_REQUEST>\n${userText}\n</USER_REQUEST>`,
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-01-01T00:00:01.000Z',
        content: assistantText,
      }),
    ].join('\n')}\n`,
    'utf8',
  );

  const malformedTranscriptPath = path.join(root, 'malformed-transcript.jsonl');
  fs.writeFileSync(malformedTranscriptPath, '{not valid json\nnot-json-at-all\n', 'utf8');

  const unreadableTranscriptDir = path.join(root, 'secret-transcript-dir-marker');
  fs.mkdirSync(unreadableTranscriptDir, { recursive: true });

  let stderr = '';
  child = spawn(process.execPath, [DAEMON_SCRIPT], {
    cwd: REPO_ROOT,
    env: childEnv,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  daemonInfo = await waitForDaemonReady(daemonFile, child, () => stderr);
  assert.equal(daemonInfo.pid, child.pid);
  assert.equal(daemonInfo.ready, true);

  const healthBefore = await requestJson({
    port: daemonInfo.port,
    method: 'GET',
    urlPath: '/health',
    token: daemonInfo.token,
  });
  assert.equal(healthBefore.status, 200);
  assert.equal(healthBefore.json?.ok, true);
  assert.equal(healthBefore.json?.ready, true);
  assert.equal(healthBefore.json?.kernel, 'independent');

  const stop1 = await requestJson({
    port: daemonInfo.port,
    method: 'POST',
    urlPath: '/hook/stop',
    token: daemonInfo.token,
    body: {
      conversationId,
      transcriptPath: validTranscriptPath,
      workspacePath: workspaceDir,
    },
  });
  assert.equal(stop1.status, 200);
  assert.deepEqual(stop1.json, {});

  let sessionRead = null;
  const ingestDeadline = Date.now() + 5000;
  while (Date.now() < ingestDeadline) {
    assert.equal(child.exitCode, null, `Daemon exited after first /hook/stop: ${stderr}`);
    const resp = await requestJson({
      port: daemonInfo.port,
      method: 'POST',
      urlPath: '/api/v1/tool',
      token: daemonInfo.token,
      body: {
        name: 'session_read',
        args: {
          sessionId: conversationId,
          source: 'agy',
          workspacePath: workspaceDir,
        },
      },
    });
    if (resp.status === 200 && resp.json?.ok === true && resp.json?.result?.totalTurns === 2) {
      sessionRead = resp.json.result;
      break;
    }
    await sleep(40);
  }
  assert.ok(sessionRead, `Expected exactly one ingested pair (2 turns); stderr=${stderr}`);
  assert.equal(sessionRead.totalTurns, 2);
  assert.deepEqual(
    sessionRead.turns.map((turn) => ({
      turnIndex: turn.turnIndex,
      role: turn.role,
      content: turn.content,
    })),
    [
      { turnIndex: 0, role: 'user', content: userText },
      { turnIndex: 1, role: 'assistant', content: assistantText },
    ],
  );

  const stopMalformed = await requestJson({
    port: daemonInfo.port,
    method: 'POST',
    urlPath: '/hook/stop',
    token: daemonInfo.token,
    body: {
      conversationId: 'conv-stop-malformed-002',
      transcriptPath: malformedTranscriptPath,
      workspacePath: workspaceDir,
    },
  });
  assert.equal(stopMalformed.status, 200);
  assert.deepEqual(stopMalformed.json, {});

  const stopUnreadable = await requestJson({
    port: daemonInfo.port,
    method: 'POST',
    urlPath: '/hook/stop',
    token: daemonInfo.token,
    body: {
      conversationId: 'conv-stop-unreadable-003',
      transcriptPath: unreadableTranscriptDir,
      workspacePath: workspaceDir,
    },
  });
  assert.equal(stopUnreadable.status, 200);
  assert.deepEqual(stopUnreadable.json, {});

  const warnDeadline = Date.now() + 5000;
  while (Date.now() < warnDeadline) {
    assert.equal(child.exitCode, null, `Daemon exited after invalid transcript /hook/stop: ${stderr}`);
    if (stderr.includes('[agy-prime-memory] transcript ingestion failed')) break;
    await sleep(30);
  }
  assert.match(stderr, /\[agy-prime-memory\] transcript ingestion failed/);
  assert.doesNotMatch(stderr, /EISDIR|secret-transcript-dir-marker|alpha-914|beta-914|TypeError|is not a function/i);

  const stop2 = await requestJson({
    port: daemonInfo.port,
    method: 'POST',
    urlPath: '/hook/stop',
    token: daemonInfo.token,
    body: {
      conversationId,
      transcriptPath: validTranscriptPath,
      workspacePath: workspaceDir,
    },
  });
  assert.equal(stop2.status, 200);
  assert.deepEqual(stop2.json, {});

  await sleep(250);
  assert.equal(child.exitCode, null, `Daemon exited after second /hook/stop: ${stderr}`);
  assert.equal(child.signalCode, null);

  const healthAfter = await requestJson({
    port: daemonInfo.port,
    method: 'GET',
    urlPath: '/health',
    token: daemonInfo.token,
  });
  assert.equal(healthAfter.status, 200);
  assert.equal(healthAfter.json?.ok, true);
  assert.equal(healthAfter.json?.ready, true);
  assert.equal(healthAfter.json?.pid, child.pid);

  const statusResp = await requestJson({
    port: daemonInfo.port,
    method: 'POST',
    urlPath: '/api/v1/tool',
    token: daemonInfo.token,
    body: { name: 'app_session_status', args: {} },
  });
  assert.equal(statusResp.status, 200);
  assert.equal(statusResp.json?.ok, true);
  assert.equal(statusResp.json?.result?.totalTurns, 2);

  const sessionReadAfter = await requestJson({
    port: daemonInfo.port,
    method: 'POST',
    urlPath: '/api/v1/tool',
    token: daemonInfo.token,
    body: {
      name: 'session_read',
      args: {
        sessionId: conversationId,
        source: 'agy',
        workspacePath: workspaceDir,
      },
    },
  });
  assert.equal(sessionReadAfter.status, 200);
  assert.equal(sessionReadAfter.json?.ok, true);
  assert.equal(sessionReadAfter.json?.result?.totalTurns, 2);

  await stopDaemon(child, daemonInfo);
  assert.equal(child.exitCode, 0, `Expected clean daemon shutdown, got code=${child.exitCode}: ${stderr}`);
  assert.doesNotMatch(stderr, /TypeError|is not a function|UnhandledPromiseRejection/i);

  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const turnRows = db
      .prepare('SELECT n, role, content FROM turns ORDER BY n ASC, role DESC')
      .all();
    assert.equal(turnRows.length, 2);
    assert.deepEqual(
      turnRows.map((row) => ({ n: row.n, role: row.role, content: row.content })),
      [
        { n: 0, role: 'user', content: userText },
        { n: 1, role: 'assistant', content: assistantText },
      ],
    );
  } finally {
    db.close();
  }
});
