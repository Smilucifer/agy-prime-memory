#!/usr/bin/env node
/**
 * Dual-role independent Prime Memory daemon supervisor (primary + personal).
 *
 * Usage:
 *   node scripts/supervise.mjs <absoluteRoot>
 *   node scripts/supervise.mjs <absoluteRoot> --once
 *   node scripts/supervise.mjs <absoluteRoot> --status [--ttl-ms <ms>]
 *
 * Pure Node.js builtins only. Never imports src/server.mjs or probeHealthyDaemon.
 */
import { spawn } from 'node:child_process';
import { assertNoLegacyConfigFields, predatesBoot } from '../src/config.mjs';
import { resolveDescriptorMemoryDir } from '../src/host-contract.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROLES = ['primary', 'personal'];
const VALID_MODES = new Set(['auto', 'work', 'chat', 'off']);
const STATUS_SCHEMA = 'pm-supervisor-status.v1';
const PROBE_SCHEMA = 'pm-supervisor-probe.v1';
const MAX_PROBE_BYTES = 1024;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT_DIR = path.resolve(SCRIPT_DIR, '..');
const DAEMON_SCRIPT = path.resolve(SCRIPT_DIR, '..', 'src', 'daemon.mjs');

const knownSecrets = new Set();

function rememberSecret(secret) {
  if (typeof secret !== 'string' || secret.length < 8) return;
  if (knownSecrets.size >= 64) {
    const oldest = knownSecrets.values().next().value;
    if (oldest !== undefined) knownSecrets.delete(oldest);
  }
  knownSecrets.add(secret);
}

function parseIntEnv(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function getRuntimeOptions() {
  const pollIntervalMs = parseIntEnv('PM_SUPERVISOR_POLL_MS', 1000, 100, 30_000);
  const baseBackoffMs = parseIntEnv('PM_SUPERVISOR_BASE_BACKOFF_MS', 1000, 50, 60_000);
  const maxBackoffMs = parseIntEnv('PM_SUPERVISOR_MAX_BACKOFF_MS', 30_000, baseBackoffMs, 300_000);
  const maxRestarts = parseIntEnv('PM_SUPERVISOR_MAX_RESTARTS', 5, 1, 50);
  const restartWindowMs = parseIntEnv('PM_SUPERVISOR_RESTART_WINDOW_MS', 300_000, 1000, 3_600_000);
  const stableResetMs = parseIntEnv('PM_SUPERVISOR_STABLE_RESET_MS', 30_000, 500, 300_000);
  const startupTimeoutMs = parseIntEnv('PM_SUPERVISOR_STARTUP_TIMEOUT_MS', 20_000, 2000, 120_000);
  const healthTimeoutMs = parseIntEnv('PM_SUPERVISOR_HEALTH_TIMEOUT_MS', 2000, 300, 15_000);
  const probeTimeoutMs = parseIntEnv('PM_SUPERVISOR_PROBE_TIMEOUT_MS', 1000, 100, 5000);
  const defaultStatusTtlMs = Math.max(15_000, pollIntervalMs * 5);
  const statusTtlMs = parseIntEnv('PM_SUPERVISOR_STATUS_TTL_MS', defaultStatusTtlMs, 500, 300_000);
  const maxLogBytes = parseIntEnv('PM_SUPERVISOR_MAX_LOG_BYTES', 256 * 1024, 4096, 10 * 1024 * 1024);
  return {
    pollIntervalMs,
    baseBackoffMs,
    maxBackoffMs,
    maxRestarts,
    restartWindowMs,
    stableResetMs,
    startupTimeoutMs,
    healthTimeoutMs,
    probeTimeoutMs,
    statusTtlMs,
    maxLogBytes,
  };
}

function canonicalPath(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s) return '';
  const resolved = path.resolve(s);
  let real = resolved;
  try {
    real = fs.realpathSync.native(resolved);
  } catch {
    const tail = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      tail.push(path.basename(cur));
      cur = parent;
      try {
        const ancestorReal = fs.realpathSync.native(cur);
        real = path.join(ancestorReal, ...tail.reverse());
        break;
      } catch {
        // walk up
      }
    }
  }
  if (process.platform === 'win32') {
    if (real.startsWith('\\\\?\\UNC\\')) {
      real = `\\\\${real.slice(8)}`;
    } else if (real.startsWith('\\\\?\\')) {
      real = real.slice(4);
    }
  }
  const parsedRoot = path.parse(real).root;
  if (real !== parsedRoot) {
    while (real.length > parsedRoot.length && (real.endsWith(path.sep) || real.endsWith('/'))) {
      real = real.slice(0, -1);
    }
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function isValidIdentifier(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    value === value.trim() &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}

function parseStrictBinding(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length !== 2 || !Object.hasOwn(raw, 'library_id') || !Object.hasOwn(raw, 'generation')) {
    return null;
  }
  if (!isValidIdentifier(raw.library_id) || !isValidIdentifier(raw.generation)) {
    return null;
  }
  return {
    library_id: raw.library_id,
    generation: raw.generation,
  };
}

function isLocalIPv4(host) {
  if (typeof host !== 'string') return false;
  const trimmed = host.trim();
  if (!net.isIPv4(trimmed)) return false;
  return trimmed.startsWith('127.');
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // spin fallback
    }
  }
}

function atomicWriteTextSync(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    const opts = process.platform !== 'win32' ? { encoding: 'utf8', mode: 0o600 } : 'utf8';
    fs.writeFileSync(tmp, content, opts);
    let lastErr = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        fs.renameSync(tmp, filePath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        const code = err?.code;
        if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 5) {
          sleepSync(25 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        break;
      } catch {
        sleepSync(20 * (attempt + 1));
      }
    }
    throw err;
  }
}

function readJsonFileSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { ok: false, reason: 'missing' };
    const st = fs.statSync(filePath);
    if (!st.isFile()) return { ok: false, reason: 'not_a_file' };
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'not_an_object' };
    }
    return { ok: true, data: parsed };
  } catch (err) {
    if (err instanceof SyntaxError) return { ok: false, reason: 'invalid_json' };
    return { ok: false, reason: 'read_error' };
  }
}

function readRegularJsonFileSafe(filePath) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: false, reason: 'missing' };
    return { ok: false, reason: 'read_error' };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: 'symlink' };
  if (!st.isFile()) return { ok: false, reason: 'not_a_file' };
  return readJsonFileSafe(filePath);
}

function readIdentityPins(root) {
  const pinsPath = path.join(root, 'identities.json');
  const read = readRegularJsonFileSafe(pinsPath);
  if (!read.ok) {
    return {
      ok: false,
      reason: read.reason === 'missing' ? 'missing_identity_pins' : 'invalid_identity_pins',
      path: pinsPath,
    };
  }
  return { ok: true, data: read.data, path: pinsPath };
}

function sanitizeText(raw, maxLen = 240) {
  if (raw === undefined || raw === null) return '';
  let out = String(raw)
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '');

  for (const secret of knownSecrets) {
    if (secret && out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }

  // Strip memory/persona/soul context blocks if anything ever echoed them.
  out = out.replace(
    /<(?:relevant-memories|user-persona|agy_soul|ai-hub-rules|ai-hub-workspace-rules|scene-navigation)[^>]*>[\s\S]*$/gi,
    '[REDACTED_BLOCK]',
  );

  // Redact Authorization headers and bare bearer tokens.
  out = out.replace(/(authorization\s*[:=]\s*)(?:bearer|basic|token)\s+[^\s"',;]+/gi, '$1[REDACTED]');
  out = out.replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');

  // Redact URL credentials and secret query parameters.
  out = out.replace(/(\bhttps?:\/\/)([^\s/@:]+:[^\s/@]+@)/gi, '$1***@');
  out = out.replace(/([?&](?:api_?key|key|token|secret)=)([^&\s"'}]+)/gi, '$1[REDACTED]');

  // Redact API keys and long hex secrets (daemon/grant tokens are 48/64 hex chars; UUIDs have hyphens).
  out = out.replace(/(?<![A-Za-z0-9_])sk-[A-Za-z0-9_-]{12,}/g, 'sk-[REDACTED]');
  out = out.replace(/(?<![A-Za-z0-9_])sk_[A-Za-z0-9_-]{16,}/g, 'sk_[REDACTED]');
  out = out.replace(/(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]');
  out = out.replace(/(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{16,}/g, 'hf_[REDACTED]');
  out = out.replace(/(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{20,}/g, '[REDACTED]');
  out = out.replace(/(?<![A-Za-z0-9_-])[a-fA-F0-9]{32,}(?![A-Za-z0-9_-])/g, '[REDACTED_HEX]');

  // Redact key-value secret fields.
  out = out.replace(
    /(?<![A-Za-z0-9_])((?:direct)?api[_-]?key|secret|token|password|passwd|cookie|grant_token)(["']?\s*[:=]\s*["']?)([^\s"',}]+)(["']?)/gi,
    (_m, k, sep, _val, q) => `${k}${sep}[REDACTED]${q}`,
  );

  // Redact JSON user record payload fields so user memories/transcripts cannot leak into logs.
  out = out.replace(
    /("(?:content|snippet|lastUserInput|body|transcript|prompt|query|message|text)"\s*:\s*")((?:\\.|[^"\\])*)(")/gi,
    '$1[REDACTED]$3',
  );

  out = out.replace(/\s+/g, ' ').trim();
  if (out.length > maxLen) {
    out = `${out.slice(0, Math.max(0, maxLen - 3))}...`;
  }
  return out;
}

function createBoundedLogger(root, maxLogBytes) {
  const logsDir = path.join(root, 'logs');
  const logFile = path.join(logsDir, 'supervisor.log');
  const rotatedFile = path.join(logsDir, 'supervisor.log.1');

  function rotateIfNeeded(nextBytes) {
    try {
      if (!fs.existsSync(logFile)) return;
      const st = fs.statSync(logFile);
      if (st.size + nextBytes <= maxLogBytes) return;
      try {
        if (fs.existsSync(rotatedFile)) fs.unlinkSync(rotatedFile);
      } catch {
        // ignore
      }
      try {
        fs.renameSync(logFile, rotatedFile);
      } catch {
        try {
          fs.truncateSync(logFile, 0);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore rotation errors
    }
  }

  return {
    log(event, fields = {}) {
      try {
        fs.mkdirSync(logsDir, { recursive: true });
        const safeFields = {};
        for (const [k, v] of Object.entries(fields)) {
          if (/token|secret|password|apikey|api_key|authorization|cookie/i.test(k)) continue;
          if (v === undefined) continue;
          if (typeof v === 'string') {
            safeFields[k] = sanitizeText(v, 220);
          } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
            safeFields[k] = v;
          } else {
            safeFields[k] = sanitizeText(JSON.stringify(v), 220);
          }
        }
        let line = JSON.stringify({
          ts: new Date().toISOString(),
          supervisorPid: process.pid,
          event: sanitizeText(event, 64),
          ...safeFields,
        });
        if (line.length > 640) {
          line = `${line.slice(0, 637)}...`;
        }
        const payload = `${line}\n`;
        rotateIfNeeded(Buffer.byteLength(payload, 'utf8'));
        fs.appendFileSync(logFile, payload, 'utf8');
      } catch {
        // never crash supervisor on log I/O error
      }
    },
  };
}

function isPaused(root) {
  try {
    return fs.existsSync(path.join(root, 'paused'));
  } catch {
    return false;
  }
}

function validateRoleSpec(root, role, pinsRead = readIdentityPins(root)) {
  const configPath = path.join(root, `${role}.json`);
  const expectedMemoryDir = path.join(root, role);
  const canonicalExpectedMemoryDir = canonicalPath(expectedMemoryDir);
  const canonicalConfigPath = canonicalPath(configPath);
  const dbPath = path.join(expectedMemoryDir, 'prime.sqlite');
  const migrationPath = path.join(expectedMemoryDir, 'migration.json');
  const daemonFile = path.join(expectedMemoryDir, 'agy-prime-memory-daemon.json');
  const lockFile = path.join(expectedMemoryDir, 'agy-prime-memory-daemon.lock');

  const baseFail = (reason, extra = {}) => ({
    ok: false,
    role,
    reason,
    configPath,
    canonicalConfigPath,
    memoryDir: expectedMemoryDir,
    canonicalMemoryDir: canonicalExpectedMemoryDir,
    dbPath,
    migrationPath,
    daemonFile,
    lockFile,
    libraryBinding: null,
    migrationPhase: null,
    ...extra,
  });

  if (!pinsRead.ok) {
    return baseFail(pinsRead.reason);
  }
  if (!Object.hasOwn(pinsRead.data, role)) {
    return baseFail('missing_identity_pin');
  }
  const pinnedBinding = parseStrictBinding(pinsRead.data[role]);
  if (!pinnedBinding) {
    return baseFail('invalid_identity_pin');
  }

  const cfgRead = readRegularJsonFileSafe(configPath);
  if (!cfgRead.ok) {
    return baseFail(cfgRead.reason === 'missing' ? 'missing_role_config' : 'invalid_role_config');
  }
  const cfg = cfgRead.data;

  if (cfg.kernel !== 'independent') {
    return baseFail('unsupported_kernel');
  }
  try {
    assertNoLegacyConfigFields(cfg);
  } catch (err) {
    return baseFail(err?.code || 'legacy_config_unsupported');
  }
  if (typeof cfg.memoryDir !== 'string' || !cfg.memoryDir.trim() || !path.isAbsolute(cfg.memoryDir.trim())) {
    return baseFail('invalid_memory_dir');
  }
  if (canonicalPath(cfg.memoryDir) !== canonicalExpectedMemoryDir) {
    return baseFail('memory_dir_mismatch');
  }
  if (cfg.mode !== undefined && (typeof cfg.mode !== 'string' || !VALID_MODES.has(cfg.mode))) {
    return baseFail('invalid_mode');
  }
  if (
    cfg.daemon !== undefined &&
    cfg.daemon !== null &&
    typeof cfg.daemon === 'object' &&
    cfg.daemon.host !== undefined &&
    cfg.daemon.host !== '' &&
    !isLocalIPv4(cfg.daemon.host)
  ) {
    return baseFail('non_local_daemon_host');
  }

  const libraryBinding = parseStrictBinding(cfg.libraryBinding);
  if (!libraryBinding) {
    return baseFail('invalid_library_binding');
  }

  if (libraryBinding.library_id !== pinnedBinding.library_id) {
    return baseFail('identity_pin_library_id_mismatch', { libraryBinding });
  }
  if (libraryBinding.generation !== pinnedBinding.generation) {
    return baseFail('identity_pin_generation_mismatch', { libraryBinding });
  }

  try {
    const dirStat = fs.lstatSync(expectedMemoryDir);
    if (dirStat.isSymbolicLink()) {
      return baseFail('symlink_library_directory', { libraryBinding });
    }
    if (!dirStat.isDirectory()) {
      return baseFail('missing_library', { libraryBinding });
    }
  } catch {
    return baseFail('missing_library', { libraryBinding });
  }

  if (
    fs.existsSync(path.join(expectedMemoryDir, 'memory.db')) ||
    fs.existsSync(path.join(expectedMemoryDir, 'records'))
  ) {
    return baseFail('legacy_directory_detected', { libraryBinding });
  }

  try {
    const dbStat = fs.lstatSync(dbPath);
    if (dbStat.isSymbolicLink()) {
      return baseFail('symlink_library_database', { libraryBinding });
    }
    if (!dbStat.isFile() || dbStat.size <= 0) {
      return baseFail('empty_or_invalid_library', { libraryBinding });
    }
  } catch {
    return baseFail('missing_library', { libraryBinding });
  }

  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      const sideStat = fs.lstatSync(`${dbPath}${suffix}`);
      if (sideStat.isSymbolicLink()) {
        return baseFail('symlink_library_database', { libraryBinding });
      }
      if (!sideStat.isFile()) {
        return baseFail('nonregular_library_database', { libraryBinding });
      }
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      return baseFail('empty_or_invalid_library', { libraryBinding });
    }
  }

  const migRead = readRegularJsonFileSafe(migrationPath);
  if (!migRead.ok) {
    return baseFail(
      migRead.reason === 'missing' ? 'missing_migration_manifest' : 'invalid_migration_manifest',
      { libraryBinding },
    );
  }
  const mig = migRead.data;
  const migrationPhase = typeof mig.phase === 'string' ? mig.phase : null;
  for (const key of ['directory', 'memoryDir', 'targetDir']) {
    if (Object.hasOwn(mig, key) && (typeof mig[key] !== 'string' || !mig[key].trim() ||
        canonicalPath(mig[key]) !== canonicalExpectedMemoryDir)) {
      return baseFail('migration_directory_mismatch', { libraryBinding, migrationPhase });
    }
  }
  if (migrationPhase !== 'active') {
    return baseFail('migration_not_active', { libraryBinding, migrationPhase });
  }
  if (mig.library_id !== libraryBinding.library_id) {
    return baseFail('migration_library_id_mismatch', { libraryBinding, migrationPhase });
  }
  if (mig.generation !== libraryBinding.generation) {
    return baseFail('migration_generation_mismatch', { libraryBinding, migrationPhase });
  }

  return {
    ok: true,
    role,
    reason: 'valid',
    configPath,
    canonicalConfigPath,
    memoryDir: expectedMemoryDir,
    canonicalMemoryDir: canonicalExpectedMemoryDir,
    dbPath,
    migrationPath,
    daemonFile,
    lockFile,
    libraryBinding,
    migrationPhase,
  };
}

function validateBothRolesDetailed(root) {
  const pins = readIdentityPins(root);
  const specs = {
    primary: validateRoleSpec(root, 'primary', pins),
    personal: validateRoleSpec(root, 'personal', pins),
  };
  if (
    specs.primary.ok &&
    specs.personal.ok &&
    (specs.primary.canonicalMemoryDir === specs.personal.canonicalMemoryDir ||
      specs.primary.libraryBinding.library_id === specs.personal.libraryBinding.library_id)
  ) {
    specs.primary = { ...specs.primary, ok: false, reason: 'duplicate_role_binding' };
    specs.personal = { ...specs.personal, ok: false, reason: 'duplicate_role_binding' };
  }
  return { pins, specs };
}

function validateBothRoles(root) {
  return validateBothRolesDetailed(root).specs;
}

const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');

function stripWinExtendedPrefix(p) {
  if (process.platform !== 'win32') return p;
  if (p.startsWith('\\\\?\\UNC\\')) return `\\\\${p.slice(8)}`;
  if (p.startsWith('\\\\?\\')) return p.slice(4);
  return p;
}

function toSqliteRwUri(filePath) {
  const resolved = stripWinExtendedPrefix(path.resolve(filePath));
  return `${pathToFileURL(resolved).href}?mode=rw`;
}

function isLockedSqliteError(err) {
  const msg = String(err?.message || '');
  const baseCode = typeof err?.errcode === 'number' ? err.errcode & 0xff : null;
  return /locked|busy/i.test(msg) || baseCode === 5 || baseCode === 6;
}

function hasSqliteMagicHeader(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, buf, 0, 16, 0);
    return bytesRead === 16 && buf.equals(SQLITE_HEADER_MAGIC);
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function checkRegularOfflineDb(spec) {
  let dirStat;
  try {
    dirStat = fs.lstatSync(spec.memoryDir);
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: false, reason: 'missing_library' };
    return { ok: false, reason: 'library_unreadable' };
  }
  if (dirStat.isSymbolicLink()) return { ok: false, reason: 'symlink_library_directory' };
  if (!dirStat.isDirectory()) return { ok: false, reason: 'invalid_library_directory' };

  let dbStat;
  try {
    dbStat = fs.lstatSync(spec.dbPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: false, reason: 'missing_library' };
    return { ok: false, reason: 'library_unreadable' };
  }
  if (dbStat.isSymbolicLink()) return { ok: false, reason: 'symlink_library_database' };
  if (!dbStat.isFile()) return { ok: false, reason: 'nonregular_library_database' };
  if (dbStat.size < 100 || !hasSqliteMagicHeader(spec.dbPath)) {
    return { ok: false, reason: 'empty_or_invalid_library' };
  }

  for (const suffix of ['-wal', '-shm', '-journal']) {
    let sideStat;
    try {
      sideStat = fs.lstatSync(`${spec.dbPath}${suffix}`);
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      return { ok: false, reason: 'library_unreadable' };
    }
    if (sideStat.isSymbolicLink()) return { ok: false, reason: 'symlink_library_database' };
    if (!sideStat.isFile()) return { ok: false, reason: 'nonregular_library_database' };
  }

  return { ok: true };
}

function readDbIdentityWithHandle(db, spec) {
  if (
    !isValidIdentifier(spec?.libraryBinding?.library_id) ||
    !isValidIdentifier(spec?.libraryBinding?.generation)
  ) {
    return { ok: false, reason: 'invalid_library_binding' };
  }
  db.exec('PRAGMA busy_timeout = 300;');
  const uv = db.prepare('PRAGMA user_version').get()?.user_version;
  if (uv !== 1) {
    return { ok: false, reason: 'unknown_library_format' };
  }
  const rows = db
    .prepare(
      "SELECT name, value FROM meta WHERE name IN ('format', 'library_id', 'generation', 'directory', 'state', 'project_lab', 'project_checkpoint')",
    )
    .all();
  const meta = Object.create(null);
  for (const row of rows) {
    if (row && typeof row.name === 'string') meta[row.name] = row.value;
  }
  if (meta.format !== 'prime-independent' || Object.hasOwn(meta, 'project_lab') ||
      Object.hasOwn(meta, 'project_checkpoint') ||
      db.prepare("SELECT 1 FROM sqlite_master WHERE name='j1_scopes'").get()) {
    return { ok: false, reason: 'unknown_library_format' };
  }
  if (meta.state !== 'open') {
    return { ok: false, reason: 'library_not_open' };
  }
  if (meta.directory !== spec.canonicalMemoryDir) {
    return { ok: false, reason: 'library_directory_mismatch' };
  }
  if (meta.library_id !== spec.libraryBinding.library_id) {
    return { ok: false, reason: 'library_id_mismatch' };
  }
  if (meta.generation !== spec.libraryBinding.generation) {
    return { ok: false, reason: 'library_generation_mismatch' };
  }
  return {
    ok: true,
    reason: 'db_verified',
    library_id: meta.library_id,
    generation: meta.generation,
    state: meta.state,
  };
}

function verifyOfflineDbIdentity(spec, { allowWalRecovery = false } = {}) {
  const preCheck = checkRegularOfflineDb(spec);
  if (!preCheck.ok) {
    return preCheck;
  }

  // SQLite may rebuild shared memory even on a read-only handle. Only the
  // recovery path may open an offline database with a pending WAL.
  if (!allowWalRecovery && fs.existsSync(spec.dbPath + '-wal')) {
    return { ok: false, reason: 'wal_recovery_needed' };
  }
  let db = null;
  let needsWalRecovery = false;
  try {
    db = new DatabaseSync(spec.dbPath, { readOnly: true });
    db.exec('PRAGMA query_only = ON;');
    return readDbIdentityWithHandle(db, spec);
  } catch (err) {
    const msg = String(err?.message || '');
    if (isLockedSqliteError(err)) {
      return { ok: false, reason: 'competing_live_writer', locked: true };
    }
    const hasWalSidecar = fs.existsSync(`${spec.dbPath}-wal`);
    const baseCode = typeof err?.errcode === 'number' ? err.errcode & 0xff : null;
    if (
      /readonly/i.test(msg) ||
      baseCode === 8 ||
      (hasWalSidecar && (baseCode === 14 || /unable to open/i.test(msg)))
    ) {
      needsWalRecovery = true;
    } else if (/no such table/i.test(msg)) {
      return { ok: false, reason: 'invalid_library_schema' };
    } else {
      return { ok: false, reason: 'library_unreadable' };
    }
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
    db = null;
  }

  // After an abrupt daemon crash (SIGKILL), SQLite WAL recovery requires a mode=rw open (NO creation).
  // Never run this in read-only --once/--status mode; always re-verify with lstat + magic header and PRAGMA query_only=ON.
  if (needsWalRecovery) {
    if (!allowWalRecovery) {
      return { ok: false, reason: 'wal_recovery_needed' };
    }
    const recheck = checkRegularOfflineDb(spec);
    if (!recheck.ok) {
      return recheck;
    }
    try {
      db = new DatabaseSync(toSqliteRwUri(spec.dbPath));
      db.exec('PRAGMA busy_timeout = 300; PRAGMA query_only = ON;');
      return readDbIdentityWithHandle(db, spec);
    } catch (err) {
      const msg = String(err?.message || '');
      if (isLockedSqliteError(err)) {
        return { ok: false, reason: 'competing_live_writer', locked: true };
      }
      if (!fs.existsSync(spec.dbPath)) {
        return { ok: false, reason: 'missing_library' };
      }
      if (/no such table/i.test(msg)) {
        return { ok: false, reason: 'invalid_library_schema' };
      }
      return { ok: false, reason: 'library_unreadable' };
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  return { ok: false, reason: 'library_unreadable' };
}

function httpGetHealthNoRedirect(host, port, token, timeoutMs = 2000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = http.request(
      {
        hostname: host,
        port,
        family: 4,
        method: 'GET',
        path: '/health',
        agent: false,
        headers: {
          Host: `${host}:${port}`,
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          Connection: 'close',
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400) {
          res.resume();
          finish({ ok: false, reason: 'health_redirect_rejected', status });
          return;
        }
        const chunks = [];
        let totalBytes = 0;
        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > 65_536) {
            req.destroy();
            finish({ ok: false, reason: 'health_response_too_large', status });
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (status !== 200) {
            finish({
              ok: false,
              reason:
                status === 401 || status === 403 ? 'health_unauthorized' : `health_http_${status}`,
              status,
            });
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              finish({ ok: false, reason: 'health_invalid_json', status });
              return;
            }
            finish({ ok: true, status, json: parsed });
          } catch {
            finish({ ok: false, reason: 'health_invalid_json', status });
          }
        });
        res.on('error', () => finish({ ok: false, reason: 'health_response_error', status }));
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish({ ok: false, reason: 'health_timeout', status: 0 });
    });

    req.on('error', (err) => {
      const code = String(err?.code || 'error')
        .toLowerCase()
        .replace(/[^a-z0-9_]/g, '');
      finish({ ok: false, reason: `health_connect_${code || 'error'}`, status: 0 });
    });

    req.end();
  });
}

async function probeRoleDaemon(spec, timeoutMs = 2000) {
  const descRead = readJsonFileSafe(spec.daemonFile);
  if (!descRead.ok) {
    return {
      ok: false,
      status: descRead.reason === 'missing' ? 'missing' : 'invalid_descriptor',
      reason: descRead.reason === 'missing' ? 'daemon_offline' : 'invalid_daemon_descriptor',
      pid: null,
      host: null,
      port: null,
      pidAlive: false,
    };
  }

  const desc = descRead.data;
  if (typeof desc.token === 'string') rememberSecret(desc.token);

  const pid = Number.isInteger(desc.pid) && desc.pid > 0 ? desc.pid : null;
  const port = Number.isInteger(desc.port) && desc.port >= 1 && desc.port <= 65_535 ? desc.port : null;
  const host = typeof desc.host === 'string' ? desc.host.trim() : '';

  if (pid === null) {
    return {
      ok: false,
      status: 'invalid_descriptor',
      reason: 'invalid_daemon_pid',
      pid: null,
      host: null,
      port,
      pidAlive: false,
    };
  }

  const pidAlive = !predatesBoot(desc.startedAt) && isPidAlive(pid);
  if (!pidAlive) {
    return {
      ok: false,
      status: 'dead',
      reason: 'daemon_pid_dead',
      pid,
      host: isLocalIPv4(host) ? host : null,
      port,
      pidAlive: false,
    };
  }

  if (!isLocalIPv4(host)) {
    return {
      ok: false,
      status: 'mismatch',
      reason: 'non_local_ipv4_host',
      pid,
      host: null,
      port,
      pidAlive: true,
    };
  }

  if (port === null) {
    return {
      ok: false,
      status: 'invalid_descriptor',
      reason: 'invalid_daemon_port',
      pid,
      host,
      port: null,
      pidAlive: true,
    };
  }

  if (typeof desc.token !== 'string' || !desc.token.trim()) {
    return {
      ok: false,
      status: 'invalid_descriptor',
      reason: 'missing_daemon_token',
      pid,
      host,
      port,
      pidAlive: true,
    };
  }

  if (desc.ready !== true) {
    return {
      ok: false,
      status: 'not_ready',
      reason: 'daemon_descriptor_not_ready',
      pid,
      host,
      port,
      pidAlive: true,
    };
  }

  if (desc.kernel !== undefined && desc.kernel !== 'independent') {
    return {
      ok: false,
      status: 'mismatch',
      reason: 'descriptor_kernel_mismatch',
      pid,
      host,
      port,
      pidAlive: true,
    };
  }

  const descMem = resolveDescriptorMemoryDir(desc);
  if (!descMem.ok || !descMem.dir || canonicalPath(descMem.dir) !== spec.canonicalMemoryDir) {
    return {
      ok: false,
      status: 'mismatch',
      reason: 'descriptor_memory_dir_mismatch',
      pid,
      host,
      port,
      pidAlive: true,
    };
  }

  if (
    typeof desc.configPath === 'string' &&
    desc.configPath.trim() &&
    canonicalPath(desc.configPath) !== spec.canonicalConfigPath
  ) {
    return {
      ok: false,
      status: 'mismatch',
      reason: 'descriptor_config_path_mismatch',
      pid,
      host,
      port,
      pidAlive: true,
    };
  }

  if (desc.library_id !== spec.libraryBinding.library_id) {
    return {
      ok: false,
      status: 'mismatch',
      reason: 'descriptor_library_id_mismatch',
      pid,
      host,
      port,
      pidAlive: true,
    };
  }

  if (desc.generation !== spec.libraryBinding.generation) {
    return {
      ok: false,
      status: 'mismatch',
      reason: 'descriptor_generation_mismatch',
      pid,
      host,
      port,
      pidAlive: true,
    };
  }

  const resp = await httpGetHealthNoRedirect(host, port, desc.token, timeoutMs);
  if (!resp.ok) {
    return {
      ok: false,
      status: 'health_failed',
      reason: resp.reason,
      pid,
      host,
      port,
      pidAlive: true,
    };
  }

  const health = resp.json;
  if (health.ok !== true || health.ready !== true) {
    return {
      ok: false,
      status: 'not_ready',
      reason: 'health_not_ready',
      pid,
      host,
      port,
      pidAlive: true,
    };
  }

  if (health.kernel !== 'independent') {
    return {
      ok: false,
      status: 'mismatch',
      reason: 'health_kernel_mismatch',
      pid,
      host,
      port,
      pidAlive: true,
    };
  }

  if (health.pid !== pid || !isPidAlive(health.pid)) {
    return {
      ok: false,
      status: 'mismatch',
      reason: 'health_pid_mismatch',
      pid,
      host,
      port,
      pidAlive: true,
    };
  }

  if (health.library_id !== spec.libraryBinding.library_id) {
    return {
      ok: false,
      status: 'mismatch',
      reason: 'health_library_id_mismatch',
      pid,
      host,
      port,
      pidAlive: true,
    };
  }

  if (health.generation !== spec.libraryBinding.generation) {
    return {
      ok: false,
      status: 'mismatch',
      reason: 'health_generation_mismatch',
      pid,
      host,
      port,
      pidAlive: true,
    };
  }

  const healthMem = resolveDescriptorMemoryDir(health);
  if (!healthMem.ok || !healthMem.dir || canonicalPath(healthMem.dir) !== spec.canonicalMemoryDir) {
    return {
      ok: false,
      status: 'mismatch',
      reason: 'health_memory_dir_mismatch',
      pid,
      host,
      port,
      pidAlive: true,
    };
  }

  if (
    typeof health.configPath !== 'string' ||
    !health.configPath.trim() ||
    canonicalPath(health.configPath) !== spec.canonicalConfigPath
  ) {
    return {
      ok: false,
      status: 'mismatch',
      reason: 'health_config_path_mismatch',
      pid,
      host,
      port,
      pidAlive: true,
    };
  }

  return {
    ok: true,
    status: 'ok',
    reason: 'healthy',
    pid: health.pid,
    host,
    port,
    pidAlive: true,
    library_id: health.library_id,
    generation: health.generation,
  };
}

function checkCompetingLock(spec, ownTrackedPid) {
  try {
    if (!fs.existsSync(spec.lockFile)) return { busy: false, pid: null, reason: null };
    const raw = fs.readFileSync(spec.lockFile, 'utf8').trim();
    let lockPid = null;
    if (/^\d+$/.test(raw)) {
      lockPid = Number.parseInt(raw, 10);
    } else if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (predatesBoot(parsed?.startedAt)) return { busy: false, pid: null, reason: null };
        if (Number.isInteger(parsed?.pid) && parsed.pid > 0) lockPid = parsed.pid;
      } catch {
        lockPid = null;
      }
    }
    if (lockPid !== null) {
      if (lockPid === ownTrackedPid) return { busy: false, pid: lockPid, reason: null };
      if (isPidAlive(lockPid)) {
        return { busy: true, pid: lockPid, reason: 'competing_live_writer' };
      }
      return { busy: false, pid: null, reason: null };
    }
    const stat = fs.statSync(spec.lockFile);
    if (Date.now() - stat.mtimeMs < 3000) {
      return { busy: true, pid: null, reason: 'competing_writer_starting' };
    }
    return { busy: false, pid: null, reason: null };
  } catch {
    return { busy: false, pid: null, reason: null };
  }
}

function computeRootHash(root) {
  return crypto.createHash('sha256').update(canonicalPath(root)).digest('hex');
}

function getWindowsPipePath(rootOrHash, { isHash = false } = {}) {
  const hash = isHash ? String(rootOrHash).slice(0, 32) : computeRootHash(rootOrHash).slice(0, 32);
  return `\\\\.\\pipe\\agy-pm-supervisor-${hash}`;
}

function makePosixProbeBasename(rootHash, instanceId) {
  const instTag = crypto.createHash('sha256').update(String(instanceId)).digest('hex').slice(0, 12);
  return `pms-${String(rootHash).slice(0, 16)}-${instTag}.sock`;
}

function resolvePosixProbeDir() {
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  const dirName = `pm-sup-${uid}`;
  const rawBases = [];
  const tmp = os.tmpdir();
  if (typeof tmp === 'string' && tmp.trim() && path.isAbsolute(tmp.trim())) {
    rawBases.push(tmp.trim());
  }
  rawBases.push('/tmp');

  const seenBases = new Set();
  const realBases = [];
  for (const base of rawBases) {
    let resolved;
    try {
      resolved = fs.realpathSync.native(base);
    } catch {
      continue;
    }
    if (seenBases.has(resolved)) continue;
    seenBases.add(resolved);
    realBases.push(resolved);
  }

  for (const base of realBases) {
    const dir = path.join(base, dirName);
    // Keep "<dir>/pms-<16>-<12>.sock" within BSD/macOS 104-byte sun_path limit.
    if (Buffer.byteLength(dir, 'utf8') + 1 + 38 > 100) continue;
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) continue;
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        // ignore chmod failure on non-standard fs
      }
      return dir;
    } catch {
      continue;
    }
  }

  for (const base of realBases) {
    if (Buffer.byteLength(base, 'utf8') + 1 + 38 > 100) continue;
    try {
      const st = fs.lstatSync(base);
      if (!st.isSymbolicLink() && st.isDirectory()) return base;
    } catch {
      continue;
    }
  }
  return null;
}

function unlinkPosixProbeSafe(socketPath) {
  if (typeof socketPath !== 'string' || !socketPath) return;
  try {
    const st = fs.lstatSync(socketPath);
    if (!st.isSymbolicLink() && st.isSocket()) {
      if (typeof process.getuid !== 'function' || st.uid === process.getuid()) {
        fs.unlinkSync(socketPath);
      }
    }
  } catch {
    // ignore ENOENT or race
  }
}

function cleanupStalePosixProbes(probeDir, rootHash, keepBasename) {
  const prefix = `pms-${String(rootHash).slice(0, 16)}-`;
  try {
    for (const name of fs.readdirSync(probeDir)) {
      if (name === keepBasename) continue;
      if (!name.startsWith(prefix) || !name.endsWith('.sock')) continue;
      unlinkPosixProbeSafe(path.join(probeDir, name));
    }
  } catch {
    // never fail startup on stale probe cleanup
  }
}

function validatePosixProbePath(probePath, rootHash, instanceId) {
  if (typeof probePath !== 'string' || !probePath.trim()) {
    return { ok: false, reason: 'missing_probe_path' };
  }
  if (probePath !== probePath.trim() || /[\x00-\x1f\x7f]/.test(probePath)) {
    return { ok: false, reason: 'invalid_probe_path' };
  }
  if (!path.isAbsolute(probePath) || Buffer.byteLength(probePath, 'utf8') > 103) {
    return { ok: false, reason: 'invalid_probe_path' };
  }
  const expectedBase = makePosixProbeBasename(rootHash, instanceId);
  if (path.basename(probePath) !== expectedBase) {
    return { ok: false, reason: 'probe_path_mismatch' };
  }
  let st;
  try {
    st = fs.lstatSync(probePath);
  } catch (err) {
    return { ok: false, reason: err?.code === 'ENOENT' ? 'probe_unreachable' : 'probe_stat_error' };
  }
  if (st.isSymbolicLink() || !st.isSocket()) {
    return { ok: false, reason: 'invalid_probe_socket' };
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    return { ok: false, reason: 'probe_owner_mismatch' };
  }
  return { ok: true, path: probePath };
}

function buildProbePayloadBuffer(instance) {
  return Buffer.from(
    `${JSON.stringify({
      schema: PROBE_SCHEMA,
      pid: instance.pid,
      startedAtMs: instance.startedAtMs,
      instanceId: instance.instanceId,
      rootHash: instance.rootHash,
    })}\n`,
    'utf8',
  );
}

function createProbeNetServer(instance) {
  const payload = buildProbePayloadBuffer(instance);
  const activeSockets = new Set();
  const server = net.createServer((socket) => {
    if (activeSockets.size >= 64) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      return;
    }
    activeSockets.add(socket);
    let rxBytes = 0;
    socket.once('close', () => activeSockets.delete(socket));
    socket.on('error', () => {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    });
    socket.on('data', (chunk) => {
      rxBytes += chunk.length;
      if (rxBytes > 256) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
    });
    socket.setTimeout(500, () => {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    });
    try {
      socket.end(payload);
    } catch {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
  });

  function closeAll() {
    for (const sock of activeSockets) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    activeSockets.clear();
    try {
      server.close();
    } catch {
      // ignore
    }
  }

  return { server, closeAll };
}

function probeSupervisorEndpointOnce(endpointPath, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let socket = null;
    let timer = null;
    const chunks = [];
    let totalBytes = 0;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (socket) {
        try {
          socket.removeAllListeners();
          socket.on('error', () => {});
          socket.destroy();
        } catch {
          // ignore
        }
        socket = null;
      }
      resolve(result);
    };

    const tryParseBuffer = () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const nlIdx = text.indexOf('\n');
      const line = (nlIdx >= 0 ? text.slice(0, nlIdx) : text).trim();
      if (!line) return { ok: false, reason: 'probe_empty' };
      try {
        const parsed = JSON.parse(line);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { ok: false, reason: 'probe_invalid' };
        }
        return { ok: true, data: parsed };
      } catch {
        return { ok: false, reason: 'probe_invalid' };
      }
    };

    timer = setTimeout(() => {
      finish({ ok: false, reason: 'probe_timeout' });
    }, timeoutMs);
    timer.unref?.();

    try {
      socket = net.createConnection({ path: endpointPath });
    } catch (err) {
      finish({ ok: false, reason: 'probe_connect_error', code: err?.code || null });
      return;
    }

    socket.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_PROBE_BYTES) {
        finish({ ok: false, reason: 'probe_too_large' });
        return;
      }
      chunks.push(chunk);
      if (chunk.includes(0x0a)) {
        finish(tryParseBuffer());
      }
    });

    socket.once('end', () => {
      finish(tryParseBuffer());
    });

    socket.once('error', (err) => {
      if (chunks.length > 0) {
        const parsed = tryParseBuffer();
        if (parsed.ok) {
          finish(parsed);
          return;
        }
      }
      const code = err?.code || null;
      if (code === 'ENOENT' || code === 'ECONNREFUSED') {
        finish({ ok: false, reason: 'probe_unreachable', code });
        return;
      }
      if (code === 'EBUSY' || code === 'EAGAIN') {
        finish({ ok: false, reason: 'probe_busy', code, retryable: true });
        return;
      }
      finish({
        ok: false,
        reason: 'probe_error',
        code,
        retryable: code === 'EPIPE' || code === 'ECONNRESET',
      });
    });

    socket.once('close', () => {
      if (!settled) {
        finish(tryParseBuffer());
      }
    });
  });
}

async function probeSupervisorEndpoint(endpointPath, timeoutMs = 1000) {
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 1000;
  const deadline = Date.now() + effectiveTimeout;
  let lastResult = { ok: false, reason: 'probe_timeout' };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ok: false, reason: 'probe_timeout' };
    const res = await probeSupervisorEndpointOnce(endpointPath, remaining);
    if (res.ok || !res.retryable) return res;
    lastResult = res;
    const waitMs = Math.min(35 * (attempt + 1), deadline - Date.now());
    if (waitMs <= 0) break;
    await new Promise((r) => setTimeout(r, waitMs));
  }
  return lastResult;
}

async function verifyLiveSupervisor(root, status, opts) {
  const supervisorPid =
    Number.isInteger(status.supervisorPid) && status.supervisorPid > 0 ? status.supervisorPid : null;
  if (supervisorPid === null) {
    return { alive: false, reason: 'missing_supervisor_pid' };
  }

  if (
    typeof status.root !== 'string' ||
    status.root.trim() === '' ||
    canonicalPath(status.root) !== canonicalPath(root)
  ) {
    return { alive: false, reason: 'root_mismatch' };
  }

  const startedAtMs =
    Number.isSafeInteger(status.startedAtMs) && status.startedAtMs > 0 ? status.startedAtMs : null;
  if (startedAtMs === null) {
    return { alive: false, reason: 'missing_started_at' };
  }
  if (predatesBoot(startedAtMs)) {
    return { alive: false, reason: 'predates_boot' };
  }
  if (Object.hasOwn(status, 'startedAt') && status.startedAt !== null && status.startedAt !== undefined) {
    if (typeof status.startedAt !== 'string' || !status.startedAt.trim()) {
      return { alive: false, reason: 'started_at_mismatch' };
    }
    const parsedStartedAt = Date.parse(status.startedAt);
    if (!Number.isFinite(parsedStartedAt) || parsedStartedAt !== startedAtMs) {
      return { alive: false, reason: 'started_at_mismatch' };
    }
  }

  const instanceId =
    isValidIdentifier(status.supervisorInstanceId) &&
    status.supervisorInstanceId.length >= 16 &&
    status.supervisorInstanceId.length <= 128
      ? status.supervisorInstanceId
      : null;
  if (instanceId === null) {
    return { alive: false, reason: 'missing_instance_id' };
  }

  if (!isPidAlive(supervisorPid)) {
    return { alive: false, reason: 'pid_dead' };
  }

  const expectedRootHash = computeRootHash(root);
  let endpointPath;
  if (process.platform === 'win32') {
    endpointPath = getWindowsPipePath(expectedRootHash, { isHash: true });
  } else {
    const pathCheck = validatePosixProbePath(status.supervisorProbe, expectedRootHash, instanceId);
    if (!pathCheck.ok) {
      return { alive: false, reason: pathCheck.reason };
    }
    endpointPath = pathCheck.path;
  }

  const probe = await probeSupervisorEndpoint(endpointPath, opts?.probeTimeoutMs ?? 1000);
  if (!probe.ok) {
    return { alive: false, reason: probe.reason };
  }

  const resp = probe.data;
  if (resp.schema !== PROBE_SCHEMA) {
    return { alive: false, reason: 'probe_schema_mismatch' };
  }
  if (!Number.isSafeInteger(resp.pid) || resp.pid !== supervisorPid || !isPidAlive(resp.pid)) {
    return { alive: false, reason: 'pid_mismatch' };
  }
  if (
    !Number.isSafeInteger(resp.startedAtMs) ||
    resp.startedAtMs !== startedAtMs ||
    predatesBoot(resp.startedAtMs)
  ) {
    return { alive: false, reason: 'started_at_mismatch' };
  }
  if (typeof resp.instanceId !== 'string' || resp.instanceId !== instanceId) {
    return { alive: false, reason: 'instance_id_mismatch' };
  }
  if (typeof resp.rootHash !== 'string' || resp.rootHash !== expectedRootHash) {
    return { alive: false, reason: 'root_mismatch' };
  }

  return { alive: true, reason: 'ok' };
}

async function acquireSingletonLock(root, instance = null) {
  const rootHash = instance?.rootHash || computeRootHash(root);
  const probeInstance = {
    pid: Number.isSafeInteger(instance?.pid) ? instance.pid : process.pid,
    startedAtMs: Number.isSafeInteger(instance?.startedAtMs) ? instance.startedAtMs : Date.now(),
    instanceId: isValidIdentifier(instance?.instanceId) ? instance.instanceId : crypto.randomUUID(),
    rootHash,
  };

  if (process.platform === 'win32') {
    const pipePath = getWindowsPipePath(rootHash, { isHash: true });
    return new Promise((resolve) => {
      const { server, closeAll } = createProbeNetServer(probeInstance);
      const onErr = (err) => {
        closeAll();
        resolve({
          ok: false,
          reason: err?.code === 'EADDRINUSE' ? 'singleton_locked' : 'singleton_error',
        });
      };
      server.once('error', onErr);
      server.listen({ path: pipePath, exclusive: true }, () => {
        server.off('error', onErr);
        server.on('error', () => {
          // keep running; never crash on transient pipe errors
        });
        let released = false;
        resolve({
          ok: true,
          kind: 'named_pipe',
          probePath: null,
          release() {
            if (released) return;
            released = true;
            closeAll();
          },
        });
      });
    });
  }

  // POSIX fallback: SQLite BEGIN IMMEDIATE exclusive lock (auto-released by kernel on crash),
  // paired with a per-instance isolated Unix domain socket for fast liveness probes.
  const lockDbPath = path.join(root, '.supervisor.lock.sqlite');
  let db = null;
  try {
    db = new DatabaseSync(lockDbPath);
    db.exec('PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE;');
    db.exec('BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS lock_holder(id INTEGER PRIMARY KEY, pid INTEGER);');
    db.prepare('INSERT OR REPLACE INTO lock_holder VALUES(1, ?)').run(process.pid);
  } catch (err) {
    try {
      db?.close();
    } catch {
      // ignore
    }
    const msg = String(err?.message || '');
    return {
      ok: false,
      reason: /locked|busy/i.test(msg) ? 'singleton_locked' : 'singleton_error',
    };
  }

  const releaseDb = () => {
    try {
      db.exec('COMMIT');
    } catch {
      // ignore
    }
    try {
      db.close();
    } catch {
      // ignore
    }
  };

  const probeDir = resolvePosixProbeDir();
  if (!probeDir) {
    releaseDb();
    return { ok: false, reason: 'singleton_probe_dir_error' };
  }

  const probeBasename = makePosixProbeBasename(rootHash, probeInstance.instanceId);
  const probePath = path.join(probeDir, probeBasename);
  if (Buffer.byteLength(probePath, 'utf8') > 103) {
    releaseDb();
    return { ok: false, reason: 'singleton_probe_path_too_long' };
  }

  try {
    fs.lstatSync(probePath);
    releaseDb();
    return { ok: false, reason: 'singleton_probe_collision' };
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      releaseDb();
      return { ok: false, reason: 'singleton_probe_error' };
    }
  }

  cleanupStalePosixProbes(probeDir, rootHash, probeBasename);

  const probeResult = await new Promise((resolve) => {
    const { server, closeAll } = createProbeNetServer(probeInstance);
    const onErr = () => {
      closeAll();
      resolve({ ok: false, reason: 'singleton_probe_listen_error' });
    };
    server.once('error', onErr);
    server.listen(probePath, () => {
      server.off('error', onErr);
      server.on('error', () => {
        // keep running; never crash on transient socket errors
      });
      try {
        fs.chmodSync(probePath, 0o600);
      } catch {
        // ignore chmod failure on non-standard fs
      }
      resolve({ ok: true, closeAll });
    });
  });

  if (!probeResult.ok) {
    unlinkPosixProbeSafe(probePath);
    releaseDb();
    return { ok: false, reason: probeResult.reason };
  }

  let released = false;
  return {
    ok: true,
    kind: 'sqlite_immediate',
    probePath,
    release() {
      if (released) return;
      released = true;
      probeResult.closeAll();
      unlinkPosixProbeSafe(probePath);
      releaseDb();
    },
  };
}

function buildIsolatedChildEnv(spec) {
  const env = { ...process.env };
  const stripPattern =
    /^(PRIME_MEMORY_BYPASS|AGY_PRIME_MEMORY_CONFIG|PLUGIN_ROOT|PLUGIN_DATA|DSH_HOME|AGY_PRIME_MEMORY_AUTO_RESTART|AGY_PRIME_MEMORY_STANDALONE|AGY_PRIME_MEMORY_USE_DAEMON|HF_HUB_OFFLINE)$/i;
  for (const key of Object.keys(env)) {
    if (stripPattern.test(key)) {
      delete env[key];
    }
  }
  env.AGY_PRIME_MEMORY_CONFIG = spec.configPath;
  env.PLUGIN_ROOT = PLUGIN_ROOT_DIR;
  env.PLUGIN_DATA = spec.memoryDir;
  env.AGY_PRIME_MEMORY_AUTO_RESTART = '0';
  env.HF_HUB_OFFLINE = '1';
  return env;
}

async function runOnceCheck(root, opts) {
  const checkedAtMs = Date.now();
  const checkedAt = new Date(checkedAtMs).toISOString();
  const paused = isPaused(root);
  const { pins, specs } = validateBothRolesDetailed(root);
  const roles = {};

  for (const role of ROLES) {
    const spec = specs[role];
    if (!spec.ok) {
      roles[role] = {
        role,
        state: 'offline',
        ok: false,
        ready: false,
        pid: null,
        host: null,
        port: null,
        reason: spec.reason,
        library_id: spec.libraryBinding?.library_id ?? null,
        generation: spec.libraryBinding?.generation ?? null,
        migrationPhase: spec.migrationPhase,
      };
      continue;
    }

    const probe = await probeRoleDaemon(spec, opts.healthTimeoutMs);
    if (probe.ok) {
      roles[role] = {
        role,
        state: 'ok',
        ok: true,
        ready: true,
        pid: probe.pid,
        host: probe.host,
        port: probe.port,
        reason: 'healthy',
        library_id: probe.library_id,
        generation: probe.generation,
        migrationPhase: spec.migrationPhase,
      };
      continue;
    }

    let reason = probe.reason;
    if (!probe.pidAlive) {
      // Diagnostic mode must not create SQLite sidecars on an offline library.
      const dbCheck = checkRegularOfflineDb(spec);
      if (!dbCheck.ok) {
        reason = dbCheck.reason;
      }
    }

    roles[role] = {
      role,
      state: 'offline',
      ok: false,
      ready: false,
      pid: probe.pidAlive ? probe.pid : null,
      host: probe.host,
      port: probe.port,
      reason,
      library_id: spec.libraryBinding.library_id,
      generation: spec.libraryBinding.generation,
      migrationPhase: spec.migrationPhase,
    };
  }

  const rolesOk = roles.primary.ok === true && roles.personal.ok === true;
  const allOk = !paused && rolesOk;
  const reason = paused
    ? 'paused'
    : !pins.ok
      ? pins.reason
      : allOk
        ? 'ready'
        : 'role_offline';
  const output = {
    schema: STATUS_SCHEMA,
    mode: 'once',
    root,
    checkedAt,
    checkedAtMs,
    paused,
    ok: allOk,
    ready: allOk,
    reason,
    roles,
  };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  process.exitCode = allOk ? 0 : 1;
}

async function runStatusConsumer(root, opts, ttlOverrideMs) {
  const statusPath = path.join(root, 'status.json');
  const nowMs = Date.now();
  const pausedMarker = isPaused(root);
  const read = readJsonFileSafe(statusPath);

  if (!read.ok) {
    const missingReason = read.reason === 'missing' ? 'status_missing' : 'status_invalid';
    const out = {
      schema: STATUS_SCHEMA,
      mode: 'status',
      root,
      checkedAt: new Date(nowMs).toISOString(),
      checkedAtMs: nowMs,
      ok: false,
      ready: false,
      stale: true,
      paused: pausedMarker,
      supervisorPid: null,
      supervisorAlive: false,
      supervisorInstanceId: null,
      supervisorCheckReason: missingReason,
      ageMs: null,
      ttlMs: ttlOverrideMs ?? opts.statusTtlMs,
      reason: missingReason,
      roles: null,
    };
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }

  const status = read.data;
  const effectiveTtlMs =
    ttlOverrideMs ??
    (Number.isFinite(status.ttlMs) && status.ttlMs > 0 ? status.ttlMs : opts.statusTtlMs);
  const tsMs =
    Number.isFinite(status.heartbeatAtMs)
      ? status.heartbeatAtMs
      : Number.isFinite(status.updatedAtMs)
        ? status.updatedAtMs
        : typeof status.updatedAt === 'string'
          ? Date.parse(status.updatedAt)
          : NaN;
  const ageMs = Number.isFinite(tsMs) ? nowMs - tsMs : null;
  const stale = ageMs === null || ageMs > effectiveTtlMs || ageMs < -5000;

  const supervisorPid =
    Number.isInteger(status.supervisorPid) && status.supervisorPid > 0 ? status.supervisorPid : null;
  const paused = pausedMarker || status.paused === true;
  const statusStopped = status.reason === 'supervisor_stopped';
  const rootMismatch =
    typeof status.root !== 'string' ||
    status.root.trim() === '' ||
    canonicalPath(status.root) !== canonicalPath(root);

  const { pins, specs } = validateBothRolesDetailed(root);

  const sanitizeRoleView = (r, roleName) => ({
    role: roleName,
    state: r?.state === 'ok' ? 'ok' : 'offline',
    ok: r?.state === 'ok' && r?.ok === true,
    ready: r?.state === 'ok' && r?.ready === true,
    pid: Number.isInteger(r?.pid) && r.pid > 0 ? r.pid : null,
    pidAlive: false,
    healthOk: false,
    host: typeof r?.host === 'string' && isLocalIPv4(r.host) ? r.host : null,
    port: Number.isInteger(r?.port) ? r.port : null,
    reason: typeof r?.reason === 'string' ? sanitizeText(r.reason, 80) : 'unknown',
    heartbeatAt: typeof r?.heartbeatAt === 'string' ? r.heartbeatAt : null,
    heartbeatAtMs: Number.isFinite(r?.heartbeatAtMs) ? r.heartbeatAtMs : null,
    library_id: isValidIdentifier(r?.library_id) ? r.library_id : null,
    generation: isValidIdentifier(r?.generation) ? r.generation : null,
    restartCount: Number.isInteger(r?.restartCount) ? r.restartCount : 0,
    backoffMs: Number.isFinite(r?.backoffMs) ? r.backoffMs : 0,
    lastExitCode: Number.isInteger(r?.lastExitCode) ? r.lastExitCode : null,
    lastExitSignal: typeof r?.lastExitSignal === 'string' ? r.lastExitSignal : null,
  });

  const evaluateRole = async (roleName) => {
    const snap = sanitizeRoleView(status.roles?.[roleName], roleName);
    const spec = specs[roleName];
    const snapshotPidAlive = snap.pid !== null && isPidAlive(snap.pid);
    snap.pidAlive = snapshotPidAlive;

    if (paused || statusStopped) {
      const inactiveReason = !spec.ok
        ? spec.reason
        : snap.reason &&
            snap.reason !== 'healthy' &&
            snap.reason !== 'ok' &&
            snap.reason !== 'ready' &&
            snap.reason !== 'unknown'
          ? snap.reason
          : statusStopped
            ? 'supervisor_stopped'
            : 'paused';
      return {
        ...snap,
        state: 'offline',
        ok: false,
        ready: false,
        healthOk: false,
        reason: inactiveReason,
      };
    }

    if (!spec.ok) {
      return {
        ...snap,
        state: 'offline',
        ok: false,
        ready: false,
        healthOk: false,
        reason: spec.reason,
      };
    }

    if (snap.state !== 'ok' || !snap.ok || !snap.ready) {
      return {
        ...snap,
        state: 'offline',
        ok: false,
        ready: false,
        healthOk: false,
      };
    }

    if (!snapshotPidAlive) {
      return {
        ...snap,
        state: 'offline',
        ok: false,
        ready: false,
        pidAlive: false,
        healthOk: false,
        reason: 'role_pid_dead',
      };
    }

    const probe = await probeRoleDaemon(spec, opts.healthTimeoutMs);
    if (!probe.ok) {
      return {
        ...snap,
        state: 'offline',
        ok: false,
        ready: false,
        healthOk: false,
        reason: probe.reason,
      };
    }

    if (probe.pid !== snap.pid) {
      return {
        ...snap,
        state: 'offline',
        ok: false,
        ready: false,
        healthOk: false,
        reason: 'role_pid_mismatch',
      };
    }

    if (snap.port !== null && probe.port !== snap.port) {
      return {
        ...snap,
        state: 'offline',
        ok: false,
        ready: false,
        healthOk: false,
        reason: 'role_port_mismatch',
      };
    }

    if (
      (snap.library_id !== null && snap.library_id !== spec.libraryBinding.library_id) ||
      (snap.generation !== null && snap.generation !== spec.libraryBinding.generation)
    ) {
      return {
        ...snap,
        state: 'offline',
        ok: false,
        ready: false,
        healthOk: false,
        reason: 'status_identity_mismatch',
      };
    }

    return {
      ...snap,
      state: 'ok',
      ok: true,
      ready: true,
      pid: probe.pid,
      pidAlive: true,
      healthOk: true,
      host: probe.host,
      port: probe.port,
      library_id: probe.library_id,
      generation: probe.generation,
      reason: 'healthy',
    };
  };

  const [supervisorCheck, primary, personal] = await Promise.all([
    verifyLiveSupervisor(root, status, opts),
    evaluateRole('primary'),
    evaluateRole('personal'),
  ]);
  const supervisorAlive = supervisorCheck.alive;
  const roles = { primary, personal };
  const rolesOk = roles.primary.ok === true && roles.personal.ok === true;

  let reason = 'ready';
  if (paused) reason = 'paused';
  else if (stale) reason = 'stale_status';
  else if (rootMismatch) reason = 'status_root_mismatch';
  else if (statusStopped) reason = 'supervisor_stopped';
  else if (!supervisorAlive) reason = 'supervisor_not_running';
  else if (!pins.ok) reason = pins.reason;
  else if (!rolesOk || status.ok !== true || status.ready !== true) reason = 'role_offline';

  const ready =
    !stale &&
    !rootMismatch &&
    !statusStopped &&
    supervisorAlive &&
    !paused &&
    pins.ok &&
    rolesOk &&
    status.ok === true &&
    status.ready === true;

  const out = {
    schema: STATUS_SCHEMA,
    mode: 'status',
    root,
    checkedAt: new Date(nowMs).toISOString(),
    checkedAtMs: nowMs,
    updatedAt: typeof status.updatedAt === 'string' ? status.updatedAt : null,
    updatedAtMs: Number.isFinite(status.updatedAtMs) ? status.updatedAtMs : null,
    heartbeatAt: typeof status.heartbeatAt === 'string' ? status.heartbeatAt : null,
    heartbeatAtMs: Number.isFinite(status.heartbeatAtMs) ? status.heartbeatAtMs : null,
    heartbeatSeq: Number.isInteger(status.heartbeatSeq) ? status.heartbeatSeq : 0,
    supervisorPid,
    supervisorAlive,
    supervisorInstanceId:
      isValidIdentifier(status.supervisorInstanceId) ? status.supervisorInstanceId : null,
    supervisorCheckReason: supervisorCheck.reason,
    paused,
    stale,
    ageMs,
    ttlMs: effectiveTtlMs,
    ok: ready,
    ready,
    reason,
    roles,
  };

  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  process.exitCode = ready ? 0 : 1;
}

function createRoleState(role) {
  return {
    role,
    child: null,
    spawnedPid: null,
    spawningSinceMs: 0,
    wasHealthy: false,
    crashRecordedForCurrentRun: false,
    restartCount: 0,
    windowStartMs: 0,
    backoffMs: 0,
    nextRestartAtMs: 0,
    healthySinceMs: 0,
    exhausted: false,
    lastExitCode: null,
    lastExitSignal: null,
    lastLoggedReason: null,
    lastStatus: {
      role,
      state: 'offline',
      ok: false,
      ready: false,
      pid: null,
      host: null,
      port: null,
      reason: 'initializing',
      heartbeatAt: null,
      heartbeatAtMs: null,
      library_id: null,
      generation: null,
      restartCount: 0,
      backoffMs: 0,
      lastExitCode: null,
      lastExitSignal: null,
    },
  };
}

function buildRoleStatus(state, spec, overrides) {
  const nowMs = Date.now();
  const isOk = overrides.state === 'ok';
  return {
    role: state.role,
    state: isOk ? 'ok' : 'offline',
    ok: isOk,
    ready: isOk,
    pid: Number.isInteger(overrides.pid) ? overrides.pid : null,
    host: typeof overrides.host === 'string' && isLocalIPv4(overrides.host) ? overrides.host : null,
    port: Number.isInteger(overrides.port) ? overrides.port : null,
    reason: sanitizeText(overrides.reason || (isOk ? 'healthy' : 'offline'), 80),
    heartbeatAt: new Date(nowMs).toISOString(),
    heartbeatAtMs: nowMs,
    library_id: spec?.libraryBinding?.library_id ?? overrides.library_id ?? null,
    generation: spec?.libraryBinding?.generation ?? overrides.generation ?? null,
    restartCount: state.restartCount,
    backoffMs: state.backoffMs,
    lastExitCode: state.lastExitCode,
    lastExitSignal: state.lastExitSignal,
  };
}

function applyCrashBackoff(state, opts, code, signal, nowMs) {
  if (state.windowStartMs > 0 && nowMs - state.windowStartMs > opts.restartWindowMs) {
    state.restartCount = 0;
    state.exhausted = false;
    state.windowStartMs = 0;
  }
  if (state.windowStartMs === 0) state.windowStartMs = nowMs;
  state.restartCount += 1;
  state.lastExitCode = Number.isInteger(code) ? code : null;
  state.lastExitSignal = typeof signal === 'string' ? signal : null;
  state.healthySinceMs = 0;
  state.wasHealthy = false;
  state.crashRecordedForCurrentRun = true;

  if (state.restartCount >= opts.maxRestarts) {
    state.exhausted = true;
    state.backoffMs = 0;
    state.nextRestartAtMs = state.windowStartMs + opts.restartWindowMs;
  } else {
    state.backoffMs = Math.min(
      opts.maxBackoffMs,
      opts.baseBackoffMs * 2 ** Math.max(0, state.restartCount - 1),
    );
    state.nextRestartAtMs = nowMs + state.backoffMs;
  }
}

function normalizeInactiveRoleStatus(roleStatus, inactiveReason) {
  if (!roleStatus || typeof roleStatus !== 'object') {
    return {
      state: 'offline',
      ok: false,
      ready: false,
      reason: inactiveReason,
    };
  }
  const existingReason = typeof roleStatus.reason === 'string' ? roleStatus.reason.trim() : '';
  const keepReason =
    existingReason &&
    existingReason !== 'healthy' &&
    existingReason !== 'ok' &&
    existingReason !== 'ready' &&
    existingReason !== 'unknown';
  return {
    ...roleStatus,
    state: 'offline',
    ok: false,
    ready: false,
    reason: keepReason ? existingReason : inactiveReason,
  };
}

function buildSupervisorStatusPayload({
  root,
  supervisorPid,
  startedAt,
  startedAtMs,
  supervisorInstanceId = null,
  supervisorProbe = null,
  nowMs = Date.now(),
  heartbeatSeq,
  ttlMs,
  paused = false,
  stopped = false,
  reasonOverride = null,
  roles,
}) {
  const nowIso = new Date(nowMs).toISOString();
  const isStopped = Boolean(stopped) || reasonOverride === 'supervisor_stopped';
  const isPausedState = Boolean(paused) || reasonOverride === 'paused';
  const inactiveReason = isStopped ? 'supervisor_stopped' : isPausedState ? 'paused' : null;
  const primary = inactiveReason
    ? normalizeInactiveRoleStatus(roles.primary, inactiveReason)
    : roles.primary;
  const personal = inactiveReason
    ? normalizeInactiveRoleStatus(roles.personal, inactiveReason)
    : roles.personal;
  const allOk = !isPausedState && !isStopped && primary.state === 'ok' && personal.state === 'ok';
  const reason =
    reasonOverride ||
    (isStopped ? 'supervisor_stopped' : isPausedState ? 'paused' : allOk ? 'ready' : 'role_offline');

  return {
    schema: STATUS_SCHEMA,
    root,
    supervisorPid,
    startedAt,
    startedAtMs,
    ...(isValidIdentifier(supervisorInstanceId) ? { supervisorInstanceId } : {}),
    ...(typeof supervisorProbe === 'string' && supervisorProbe.trim() ? { supervisorProbe } : {}),
    updatedAt: nowIso,
    updatedAtMs: nowMs,
    heartbeatAt: nowIso,
    heartbeatAtMs: nowMs,
    heartbeatSeq,
    ttlMs,
    paused: isPausedState,
    ok: allOk,
    ready: allOk,
    reason,
    roles: {
      primary,
      personal,
    },
  };
}

async function runSupervisor(root, opts) {
  if (!fs.existsSync(DAEMON_SCRIPT)) {
    process.stderr.write(`[pm-supervisor] missing daemon entrypoint: ${DAEMON_SCRIPT}\n`);
    process.exitCode = 1;
    return;
  }

  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const supervisorInstanceId = crypto.randomUUID();
  const rootHash = computeRootHash(root);

  const lock = await acquireSingletonLock(root, {
    pid: process.pid,
    startedAtMs,
    instanceId: supervisorInstanceId,
    rootHash,
  });
  if (!lock.ok) {
    process.stderr.write(
      `[pm-supervisor] ${lock.reason}: another supervisor instance is active for this root\n`,
    );
    process.exitCode = 1;
    return;
  }

  const logger = createBoundedLogger(root, opts.maxLogBytes);
  const statusPath = path.join(root, 'status.json');
  let heartbeatSeq = 0;
  let stopping = false;
  let wakeSleep = null;

  const roleStates = {
    primary: createRoleState('primary'),
    personal: createRoleState('personal'),
  };

  function notifyWake() {
    if (wakeSleep) {
      const fn = wakeSleep;
      wakeSleep = null;
      fn();
    }
  }

  function detachTrackedChildren() {
    for (const role of ROLES) {
      const st = roleStates[role];
      if (!st.child) continue;
      try {
        st.child.unref?.();
      } catch {
        // ignore
      }
      st.child = null;
    }
  }

  function writeStatusSnapshot({ paused = false, stopped = false, reasonOverride = null } = {}) {
    heartbeatSeq += 1;
    const payload = buildSupervisorStatusPayload({
      root,
      supervisorPid: process.pid,
      startedAt,
      startedAtMs,
      supervisorInstanceId,
      supervisorProbe: lock.probePath || null,
      heartbeatSeq,
      ttlMs: opts.statusTtlMs,
      paused,
      stopped,
      reasonOverride,
      roles: {
        primary: roleStates.primary.lastStatus,
        personal: roleStates.personal.lastStatus,
      },
    });
    atomicWriteTextSync(statusPath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  function logRoleTransition(state, event, fields = {}) {
    const key = `${event}:${fields.reason || ''}:${fields.pid || ''}`;
    if (state.lastLoggedReason === key) return;
    state.lastLoggedReason = key;
    logger.log(event, { role: state.role, ...fields });
  }

  async function probeSnapshotOnly() {
    const specs = validateBothRoles(root);
    for (const role of ROLES) {
      const spec = specs[role];
      const st = roleStates[role];
      if (!spec.ok) {
        st.lastStatus = buildRoleStatus(st, spec, { state: 'offline', reason: spec.reason });
        continue;
      }
      const probe = await probeRoleDaemon(spec, opts.healthTimeoutMs);
      if (probe.ok) {
        st.lastStatus = buildRoleStatus(st, spec, {
          state: 'ok',
          pid: probe.pid,
          host: probe.host,
          port: probe.port,
          reason: 'healthy',
        });
      } else {
        st.lastStatus = buildRoleStatus(st, spec, {
          state: 'offline',
          pid: probe.pidAlive ? probe.pid : null,
          host: probe.host,
          port: probe.port,
          reason: probe.reason,
        });
      }
    }
  }

  function spawnRoleDaemon(spec, state) {
    // Re-check pause, identities.json pin/spec, and DB existence immediately before spawning.
    if (isPaused(root)) {
      state.lastStatus = buildRoleStatus(state, spec, { state: 'offline', reason: 'paused' });
      return;
    }
    const freshSpec = validateBothRoles(root)[state.role];
    if (
      !freshSpec.ok ||
      freshSpec.libraryBinding.library_id !== spec.libraryBinding.library_id ||
      freshSpec.libraryBinding.generation !== spec.libraryBinding.generation
    ) {
      const reason = !freshSpec.ok ? freshSpec.reason : 'identity_pin_changed';
      logRoleTransition(state, 'role_preflight_failed', { reason });
      state.lastStatus = buildRoleStatus(state, freshSpec, {
        state: 'offline',
        reason,
      });
      return;
    }

    const childEnv = buildIsolatedChildEnv(spec);
    let child;
    try {
      child = spawn(process.execPath, ['--no-warnings', DAEMON_SCRIPT], {
        cwd: PLUGIN_ROOT_DIR,
        env: childEnv,
        detached: true,
        windowsHide: true,
        // A detached daemon must survive closing the supervisor's pipes.
        stdio: 'ignore',
      });
    } catch (err) {
      const nowMs = Date.now();
      applyCrashBackoff(state, opts, null, null, nowMs);
      logger.log('role_spawn_error', {
        role: state.role,
        reason: sanitizeText(err?.code || err?.message || 'spawn_failed', 120),
        restartCount: state.restartCount,
        backoffMs: state.backoffMs,
      });
      state.lastStatus = buildRoleStatus(state, spec, {
        state: 'offline',
        reason: 'spawn_failed',
      });
      return;
    }

    const spawnedPid = child.pid ?? null;
    state.child = child;
    state.spawnedPid = spawnedPid;
    state.spawningSinceMs = Date.now();
    state.wasHealthy = false;
    state.crashRecordedForCurrentRun = false;
    state.lastLoggedReason = null;

    logger.log('role_spawned', {
      role: state.role,
      pid: spawnedPid,
      restartCount: state.restartCount,
    });

    child.once('error', (err) => {
      if (state.child === child) state.child = null;
      if (state.spawnedPid === spawnedPid) state.spawnedPid = null;
      if (!stopping && !isPaused(root) && !state.crashRecordedForCurrentRun) {
        applyCrashBackoff(state, opts, null, null, Date.now());
      }
      logger.log('role_child_error', {
        role: state.role,
        pid: spawnedPid,
        reason: sanitizeText(err?.code || err?.message || 'child_error', 120),
        restartCount: state.restartCount,
        backoffMs: state.backoffMs,
      });
      notifyWake();
    });

    child.once('exit', (code, signal) => {
      if (state.child === child) state.child = null;
      if (state.spawnedPid === spawnedPid) state.spawnedPid = null;
      if (!stopping && !isPaused(root) && !state.crashRecordedForCurrentRun) {
        applyCrashBackoff(state, opts, code, signal, Date.now());
      }
      logger.log('role_child_exited', {
        role: state.role,
        pid: spawnedPid,
        exitCode: Number.isInteger(code) ? code : null,
        signal: typeof signal === 'string' ? signal : null,
        restartCount: state.restartCount,
        backoffMs: state.backoffMs,
        exhausted: state.exhausted,
      });
      notifyWake();
    });

    state.lastStatus = buildRoleStatus(state, spec, {
      state: 'offline',
      pid: spawnedPid,
      reason: 'starting',
    });
  }

  async function reconcileRole(spec, state) {
    const nowMs = Date.now();
    if (!spec.ok) {
      state.healthySinceMs = 0;
      state.wasHealthy = false;
      logRoleTransition(state, 'role_preflight_failed', { reason: spec.reason });
      state.lastStatus = buildRoleStatus(state, spec, {
        state: 'offline',
        reason: spec.reason,
      });
      return;
    }

    const probe = await probeRoleDaemon(spec, opts.healthTimeoutMs);
    if (probe.ok) {
      if (!state.wasHealthy) {
        logger.log('role_healthy', {
          role: state.role,
          pid: probe.pid,
          port: probe.port,
          adopted: state.spawnedPid !== probe.pid,
        });
      }
      state.wasHealthy = true;
      state.crashRecordedForCurrentRun = false;
      state.lastLoggedReason = 'healthy';
      if (state.healthySinceMs === 0) {
        state.healthySinceMs = nowMs;
      } else if (state.restartCount > 0 && nowMs - state.healthySinceMs >= opts.stableResetMs) {
        state.restartCount = 0;
        state.windowStartMs = 0;
        state.backoffMs = 0;
        state.nextRestartAtMs = 0;
        state.exhausted = false;
        logger.log('role_backoff_reset', { role: state.role, pid: probe.pid });
      }
      state.lastStatus = buildRoleStatus(state, spec, {
        state: 'ok',
        pid: probe.pid,
        host: probe.host,
        port: probe.port,
        reason: 'healthy',
      });
      return;
    }

    // Detect crash/loss of a previously healthy (possibly adopted) daemon.
    if (state.wasHealthy && !state.crashRecordedForCurrentRun) {
      applyCrashBackoff(state, opts, null, null, nowMs);
      logger.log('role_health_lost', {
        role: state.role,
        pid: probe.pid,
        reason: probe.reason,
        restartCount: state.restartCount,
        backoffMs: state.backoffMs,
        exhausted: state.exhausted,
      });
    }
    state.healthySinceMs = 0;

    // Wait while our own spawned child is still booting.
    if (state.child && state.child.exitCode === null && state.spawnedPid && isPidAlive(state.spawnedPid)) {
      if (nowMs - state.spawningSinceMs < opts.startupTimeoutMs) {
        state.lastStatus = buildRoleStatus(state, spec, {
          state: 'offline',
          pid: state.spawnedPid,
          host: probe.host,
          port: probe.port,
          reason: 'starting',
        });
        return;
      }
      logRoleTransition(state, 'role_startup_timeout', {
        pid: state.spawnedPid,
        reason: 'startup_timeout',
      });
      state.lastStatus = buildRoleStatus(state, spec, {
        state: 'offline',
        pid: state.spawnedPid,
        host: probe.host,
        port: probe.port,
        reason: 'startup_timeout',
      });
      return;
    }

    // Never kill unknown live PID and never spawn a competing writer alongside it.
    if (probe.pidAlive && probe.pid !== state.spawnedPid) {
      logRoleTransition(state, 'role_blocked_live_pid', {
        pid: probe.pid,
        port: probe.port,
        reason: probe.reason,
      });
      state.lastStatus = buildRoleStatus(state, spec, {
        state: 'offline',
        pid: probe.pid,
        host: probe.host,
        port: probe.port,
        reason: probe.reason,
      });
      return;
    }

    const lockCheck = checkCompetingLock(spec, state.spawnedPid);
    if (lockCheck.busy) {
      logRoleTransition(state, 'role_blocked_lock', {
        pid: lockCheck.pid,
        reason: lockCheck.reason,
      });
      state.lastStatus = buildRoleStatus(state, spec, {
        state: 'offline',
        pid: lockCheck.pid,
        reason: lockCheck.reason,
      });
      return;
    }

    // Offline DB verification before spawning (no empty DB creation, no competing writer).
    const dbCheck = verifyOfflineDbIdentity(spec, { allowWalRecovery: true });
    if (!dbCheck.ok) {
      logRoleTransition(state, 'role_db_check_failed', { reason: dbCheck.reason });
      state.lastStatus = buildRoleStatus(state, spec, {
        state: 'offline',
        reason: dbCheck.reason,
      });
      return;
    }

    if (isPaused(root)) {
      state.lastStatus = buildRoleStatus(state, spec, { state: 'offline', reason: 'paused' });
      return;
    }

    if (state.windowStartMs > 0 && nowMs - state.windowStartMs > opts.restartWindowMs) {
      state.restartCount = 0;
      state.windowStartMs = 0;
      state.backoffMs = 0;
      state.nextRestartAtMs = 0;
      state.exhausted = false;
    }

    if (state.exhausted || state.restartCount >= opts.maxRestarts) {
      state.exhausted = true;
      logRoleTransition(state, 'role_restart_exhausted', {
        reason: 'restart_backoff_exhausted',
        restartCount: state.restartCount,
      });
      state.lastStatus = buildRoleStatus(state, spec, {
        state: 'offline',
        reason: 'restart_backoff_exhausted',
      });
      return;
    }

    if (nowMs < state.nextRestartAtMs) {
      state.lastStatus = buildRoleStatus(state, spec, {
        state: 'offline',
        reason: 'restart_backoff',
      });
      return;
    }

    spawnRoleDaemon(spec, state);
  }

  const signals =
    process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM'];
  const onSignal = (sig) => {
    if (stopping) return;
    stopping = true;
    logger.log('supervisor_signal', { signal: sig });
    notifyWake();
  };
  for (const sig of signals) process.on(sig, onSignal);

  try {
    // Immediate pause check before any launches.
    if (isPaused(root)) {
      await probeSnapshotOnly();
      logger.log('supervisor_paused_on_start', { reason: 'paused' });
      writeStatusSnapshot({ paused: true, reasonOverride: 'paused' });
      return;
    }

    logger.log('supervisor_started', {
      lockKind: lock.kind,
      pollIntervalMs: opts.pollIntervalMs,
      statusTtlMs: opts.statusTtlMs,
    });

    while (!stopping) {
      if (isPaused(root)) {
        await probeSnapshotOnly();
        logger.log('supervisor_paused_exit', { reason: 'paused' });
        writeStatusSnapshot({ paused: true, reasonOverride: 'paused' });
        detachTrackedChildren();
        return;
      }

      const { pins, specs } = validateBothRolesDetailed(root);
      await Promise.all([
        reconcileRole(specs.primary, roleStates.primary),
        reconcileRole(specs.personal, roleStates.personal),
      ]);

      if (isPaused(root)) {
        logger.log('supervisor_paused_exit', { reason: 'paused' });
        writeStatusSnapshot({ paused: true, reasonOverride: 'paused' });
        detachTrackedChildren();
        return;
      }

      try {
        writeStatusSnapshot({ paused: false, reasonOverride: !pins.ok ? pins.reason : null });
      } catch (err) {
        // Keep supervising healthy children while the consumer ages out the
        // last good heartbeat. A later cycle can publish again.
        logger.log('status_unavailable', { reason: sanitizeText(err?.code || 'write_failed', 64) });
      }

      if (stopping) break;

      const anyStarting = ROLES.some((r) => roleStates[r].lastStatus.reason === 'starting');
      const sleepMs = anyStarting ? Math.min(opts.pollIntervalMs, 250) : opts.pollIntervalMs;
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          wakeSleep = null;
          resolve();
        }, sleepMs);
        wakeSleep = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }

    logger.log('supervisor_stopped', { reason: 'supervisor_stopped' });
    writeStatusSnapshot({
      paused: isPaused(root),
      stopped: true,
      reasonOverride: 'supervisor_stopped',
    });
    detachTrackedChildren();
  } finally {
    for (const sig of signals) process.off(sig, onSignal);
    detachTrackedChildren();
    lock.release();
  }
}

function parseCliArgs(argv) {
  let rootArg = null;
  let onceMode = false;
  let statusMode = false;
  let ttlOverrideMs = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--once') {
      onceMode = true;
    } else if (arg === '--status') {
      statusMode = true;
    } else if (arg === '--ttl-ms') {
      const next = argv[i + 1];
      if (!next || !/^\d+$/.test(next)) {
        return { error: 'invalid_ttl_ms' };
      }
      ttlOverrideMs = Number.parseInt(next, 10);
      if (ttlOverrideMs <= 0) return { error: 'invalid_ttl_ms' };
      i += 1;
    } else if (arg.startsWith('--ttl-ms=')) {
      const val = arg.slice('--ttl-ms='.length);
      if (!/^\d+$/.test(val)) return { error: 'invalid_ttl_ms' };
      ttlOverrideMs = Number.parseInt(val, 10);
      if (ttlOverrideMs <= 0) return { error: 'invalid_ttl_ms' };
    } else if (arg.startsWith('-')) {
      return { error: `unknown_flag:${arg}` };
    } else if (rootArg === null) {
      rootArg = arg;
    } else {
      return { error: 'too_many_arguments' };
    }
  }

  if (!rootArg) return { error: 'missing_root' };
  if (!path.isAbsolute(rootArg)) return { error: 'root_must_be_absolute' };
  if (onceMode && statusMode) return { error: 'conflicting_modes' };

  return {
    root: path.resolve(rootArg),
    onceMode,
    statusMode,
    ttlOverrideMs,
  };
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.error) {
    process.stderr.write(
      `[pm-supervisor] ${parsed.error}\n` +
        'Usage: node scripts/supervise.mjs <absoluteRoot> [--once | --status [--ttl-ms <ms>]]\n',
    );
    process.exitCode = 1;
    return;
  }

  const { root, onceMode, statusMode, ttlOverrideMs } = parsed;
  try {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      process.stderr.write('[pm-supervisor] root_not_found: root directory does not exist\n');
      process.exitCode = 1;
      return;
    }
  } catch {
    process.stderr.write('[pm-supervisor] root_unreadable\n');
    process.exitCode = 1;
    return;
  }

  const opts = getRuntimeOptions();
  if (onceMode) {
    await runOnceCheck(root, opts);
    return;
  }
  if (statusMode) {
    await runStatusConsumer(root, opts, ttlOverrideMs);
    return;
  }
  await runSupervisor(root, opts);
}

export const __internal = {
  PROBE_SCHEMA,
  toSqliteRwUri,
  readIdentityPins,
  validateRoleSpec,
  validateBothRoles,
  validateBothRolesDetailed,
  verifyOfflineDbIdentity,
  buildSupervisorStatusPayload,
  buildIsolatedChildEnv,
  probeRoleDaemon,
  computeRootHash,
  getWindowsPipePath,
  makePosixProbeBasename,
  validatePosixProbePath,
  acquireSingletonLock,
  probeSupervisorEndpoint,
  verifyLiveSupervisor,
};

const isMain =
  typeof process.argv[1] === 'string' &&
  process.argv[1].length > 0 &&
  canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url));

if (isMain) {
  main().catch((err) => {
    process.stderr.write(`[pm-supervisor] fatal: ${sanitizeText(err?.message || String(err), 200)}\n`);
    process.exitCode = 1;
  });
}
