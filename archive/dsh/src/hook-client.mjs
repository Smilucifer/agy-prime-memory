import fs from 'node:fs';
import {
  loadPluginConfig,
  formatHostForUrl,
  predatesBoot,
  isExcludedWorkspacePath,
} from './config.mjs';

/**
 * Ultra-lightweight fail-open hook client for Antigravity hooks.json.
 *
 * Usage:
 *   node hook-client.mjs session-start
 *   node hook-client.mjs pre-invocation
 *   node hook-client.mjs stop
 *
 * Guarantees:
 * - Anti-recursion: exits {} immediately when PRIME_MEMORY_BYPASS=1.
 * - Zero overhead on tool follow-up steps: PreInvocation exits {} when invocationNum !== 0.
 * - Strict short timeouts + fail-open: ALWAYS outputs valid JSON {} and exits 0 on any error.
 */

function failOpen() {
  process.stdout.write('{}\n');
  process.exit(0);
}

if (process.env.PRIME_MEMORY_BYPASS === '1') {
  failOpen();
}

const eventName = process.argv[2] || '';
if (!eventName) failOpen();

async function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(''));
    setTimeout(() => resolve(data), 500).unref();
  });
}

function loadHookConfig() {
  const cfg = loadPluginConfig();
  return { daemonFile: cfg._daemonFile, excludedWorkspaces: cfg.excludedWorkspaces, binding: cfg.libraryBinding };
}

function isExcludedWorkspace(payload, excludedList) {
  return isExcludedWorkspacePath(payload, excludedList);
}

async function main() {
  const raw = await readStdin();
  let payload = {};
  try {
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {
    failOpen();
  }

  const { daemonFile, excludedWorkspaces, binding } = loadHookConfig();
  if (isExcludedWorkspace(payload, excludedWorkspaces)) {
    failOpen();
  }

  // Gate PreInvocation strictly on turn start (invocationNum === 0)
  if (eventName === 'pre-invocation') {
    if (typeof payload.invocationNum === 'number' && payload.invocationNum !== 0) {
      failOpen();
    }
  }

  if (!fs.existsSync(daemonFile)) failOpen();

  let daemon;
  try {
    daemon = JSON.parse(fs.readFileSync(daemonFile, 'utf8'));
  } catch {
    failOpen();
  }
  if (!daemon?.port || !daemon?.token) failOpen();
  if (binding) {
    if (!daemon.ready || predatesBoot(daemon.startedAt) || daemon.library_id !== binding.library_id || daemon.generation !== binding.generation ||
        daemon.host !== '127.0.0.1' || !Number.isSafeInteger(daemon.pid) || daemon.pid <= 0) failOpen();
    try { process.kill(daemon.pid, 0); } catch { failOpen(); }
  }

  const timeoutMs = eventName === 'stop' ? 600 : eventName === 'session-start' ? 1500 : 1800;
  const host = formatHostForUrl(daemon.host);

  try {
    const resp = await fetch(`http://${host}:${daemon.port}/hook/${eventName}`, {
      method: 'POST', redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemon.token}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) failOpen();
    const out = await resp.json();
    process.stdout.write(`${JSON.stringify(out || {})}\n`);
  } catch {
    failOpen();
  }
}

main().catch(() => failOpen());
