import fs from 'node:fs';
import path from 'node:path';
import {
  expandHome,
  formatHostForUrl,
  resolveConfigPath,
  resolveDefaultMemoryDir,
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

function normalizeWinPath(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    try {
      s = decodeURIComponent(s.replace(/^file:\/\//i, ''));
    } catch {
      s = s.replace(/^file:\/\//i, '');
    }
    if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(s)) {
      s = s.slice(1);
    }
  }
  s = expandHome(s);
  let resolved = path.resolve(s).replace(/\\/g, '/');
  if (!/^([a-zA-Z]:)?\/$/.test(resolved)) {
    resolved = resolved.replace(/\/+$/, '');
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function loadHookConfig() {
  const cfgPath = resolveConfigPath();
  let memDir = '';
  let excludedWorkspaces = [];
  try {
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
      if (typeof cfg?.dshMemoryDir === 'string' && cfg.dshMemoryDir.trim()) {
        memDir = path.resolve(expandHome(cfg.dshMemoryDir.trim()));
      }
      if (Array.isArray(cfg?.excludedWorkspaces)) {
        excludedWorkspaces = cfg.excludedWorkspaces.map(normalizeWinPath).filter(Boolean);
      }
    }
  } catch {
    // use default
  }
  if (!memDir) {
    memDir = resolveDefaultMemoryDir();
  }
  return {
    daemonFile: path.join(memDir, 'agy-prime-memory-daemon.json'),
    excludedWorkspaces,
  };
}

function isExcludedWorkspace(payload, excludedList) {
  if (!excludedList || excludedList.length === 0) return false;
  const candidates = [];
  if (typeof payload?.cwd === 'string' && payload.cwd) candidates.push(payload.cwd);
  if (Array.isArray(payload?.workspacePaths)) {
    for (const wp of payload.workspacePaths) {
      if (typeof wp === 'string' && wp) candidates.push(wp);
    }
  }
  for (const raw of candidates) {
    const norm = normalizeWinPath(raw);
    if (!norm) continue;
    for (const ex of excludedList) {
      const prefix = ex.endsWith('/') ? ex : `${ex}/`;
      if (norm === ex || norm.startsWith(prefix)) return true;
    }
  }
  return false;
}

async function main() {
  const raw = await readStdin();
  let payload = {};
  try {
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {
    failOpen();
  }

  const { daemonFile, excludedWorkspaces } = loadHookConfig();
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

  const timeoutMs = eventName === 'stop' ? 600 : eventName === 'session-start' ? 1500 : 1800;
  const host = formatHostForUrl(daemon.host);

  try {
    const resp = await fetch(`http://${host}:${daemon.port}/hook/${eventName}`, {
      method: 'POST',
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
