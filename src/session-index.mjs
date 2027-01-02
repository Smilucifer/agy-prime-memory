import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { isExcludedWorkspacePath, resolveRealPathForMatch } from './config.mjs';
import { extractCleanUserText } from './transcript-parser.mjs';

const SCHEMA_VERSION = 1;
const MAX_TURN_CHARS = 24000;
const MAX_ZSTD_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_TERMS = 6;

export function normalizeWorkspacePath(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\/\//i, '').replace(/^file:\/\//i, '');
    try {
      s = decodeURIComponent(s);
    } catch {
      // keep raw string if malformed percent-encoding
    }
  }
  s = s.replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^\/[a-zA-Z]:\//.test(s)) {
    s = s.slice(1);
  }
  if (/^[a-zA-Z]:/.test(s)) {
    s = s[0].toLowerCase() + s.slice(1);
  }
  return s.toLowerCase();
}

export function workspaceDisplayName(wsPath) {
  const norm = normalizeWorkspacePath(wsPath);
  if (!norm) return 'Global';
  const parts = norm.split('/').filter(Boolean);
  return parts[parts.length - 1] || norm;
}

export function isWorkspaceExcluded(wsPath, excludedList) {
  if (!Array.isArray(excludedList) || excludedList.length === 0) return false;
  if (isExcludedWorkspacePath(wsPath, excludedList)) return true;
  const norm = normalizeWorkspacePath(wsPath);
  if (!norm) return false;
  for (const rawEx of excludedList) {
    const ex = normalizeWorkspacePath(rawEx);
    if (!ex) continue;
    if (norm === ex || norm.startsWith(`${ex}/`)) return true;
  }
  return false;
}

export function encodeDshBucketName(wsPath) {
  const norm = normalizeWorkspacePath(wsPath);
  if (!norm) return '';
  const encoded = norm
    .replace(/^([a-z]):\//, (_, drive) => `${drive.toUpperCase()}-`)
    .replace(/\//g, '-')
    .replace(/[^\x20-\x7E]/g, (ch) => `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
  return `--${encoded}--`;
}

export function isDshBucketExcluded(bucketName, excludedList) {
  if (!bucketName || !Array.isArray(excludedList) || excludedList.length === 0) return false;
  const bLower = String(bucketName).toLowerCase();
  for (const rawEx of excludedList) {
    const enc = encodeDshBucketName(rawEx).toLowerCase();
    if (!enc) continue;
    if (bLower === enc) return true;
  }
  return false;
}

function isDshBucketMaybeExcludedPrefix(bucketName, excludedList) {
  if (!bucketName || !Array.isArray(excludedList) || excludedList.length === 0) return false;
  const bLower = String(bucketName).toLowerCase();
  for (const rawEx of excludedList) {
    const enc = encodeDshBucketName(rawEx).toLowerCase();
    if (!enc || !enc.endsWith('--')) continue;
    const prefix = enc.slice(0, -2); // strip trailing '--'
    if (bLower.startsWith(`${prefix}-`)) return true;
  }
  return false;
}

function peekDshSessionCwd(zstdFilePath) {
  let fd;
  try {
    fd = fs.openSync(zstdFilePath, 'r');
    const chunk = Buffer.alloc(65536);
    const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, 0);
    if (bytesRead <= 0) return '';
    const { buffer } = zlib.zstdDecompressSync(chunk.subarray(0, bytesRead), { info: true });
    if (!buffer || buffer.length === 0) return '';
    const text = buffer.toString('utf8');
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const obj = JSON.parse(trimmed);
      const cwd = obj?.cwd || obj?.workspacePath || obj?.workspace || '';
      if (typeof cwd === 'string' && cwd.trim()) return cwd.trim();
      return '';
    }
    return '';
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function decodeDshBucketName(bucket) {
  if (!bucket || typeof bucket !== 'string') return '';
  let inner = bucket.replace(/^--/, '').replace(/--$/, '');
  if (!inner) return '';
  inner = inner.replace(/~([0-9A-Fa-f]{4})/g, (_, hex) => {
    try {
      return String.fromCharCode(parseInt(hex, 16));
    } catch {
      return _;
    }
  });
  const m = inner.match(/^([A-Za-z])-(.+)$/);
  if (m) {
    return `${m[1]}:/${m[2].replace(/-/g, '/')}`;
  }
  return inner.replace(/-/g, '/');
}

export function decompressAllZstdFrames(buf, maxBytes = MAX_ZSTD_OUTPUT_BYTES) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return '';
  const chunks = [];
  let pos = 0;
  let totalOut = 0;
  while (pos < buf.length) {
    const { buffer, engine } = zlib.zstdDecompressSync(buf.subarray(pos), { info: true });
    const consumed = engine?.bytesWritten || 0;
    if (consumed <= 0) break;
    if (buffer?.length) {
      totalOut += buffer.length;
      if (totalOut > maxBytes) {
        const allow = buffer.length - (totalOut - maxBytes);
        if (allow > 0) chunks.push(buffer.subarray(0, allow));
        break;
      }
      chunks.push(buffer);
    }
    pos += consumed;
  }
  return Buffer.concat(chunks).toString('utf8');
}

function clampTurnText(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  return s.length > MAX_TURN_CHARS ? `${s.slice(0, MAX_TURN_CHARS)}\n[...truncated]` : s;
}

function escapeLike(str) {
  return String(str).replace(/[\\%_]/g, '\\$&');
}

function escapeFtsPhrase(str) {
  return `"${String(str).replace(/"/g, '""')}"`;
}

export function tokenizeQuery(rawQuery) {
  const q = String(rawQuery || '').trim();
  if (!q) return [];
  const terms = [];
  const re = /"([^"]+)"|(\S+)/g;
  let m;
  while ((m = re.exec(q)) !== null && terms.length < MAX_TERMS) {
    const t = (m[1] ?? m[2] ?? '').trim();
    if (t) terms.push(t);
  }
  return [...new Set(terms)];
}

export function buildSnippet(text, terms, radius = 140) {
  const clean = String(text || '').replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (!terms || terms.length === 0) {
    return clean.length > radius * 2 ? `${clean.slice(0, radius * 2)}…` : clean;
  }
  const lower = clean.toLowerCase();
  let bestIdx = -1;
  let bestLen = 0;
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx;
      bestLen = term.length;
    }
  }
  if (bestIdx === -1) {
    return clean.length > radius * 2 ? `${clean.slice(0, radius * 2)}…` : clean;
  }
  const start = Math.max(0, bestIdx - radius);
  const end = Math.min(clean.length, bestIdx + bestLen + radius);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

function parseDshSessionContent(rawText, fallbackId, fallbackWorkspace) {
  const lines = rawText.split(/\r?\n/);
  let sessionId = fallbackId;
  let cwd = fallbackWorkspace || '';
  let createdAt = 0;
  let updatedAt = 0;
  let providerTitle = '';
  let fallbackTitle = '';
  let isSubagent = false;

  const turns = [];
  let turnSeq = 0;

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (typeof obj.time === 'number' && obj.time > updatedAt) {
      updatedAt = obj.time;
    }

    if (obj.type === 'session') {
      if (obj.id) sessionId = String(obj.id);
      if (obj.cwd) cwd = String(obj.cwd);
      if (typeof obj.createdAt === 'number') {
        createdAt = obj.createdAt;
        if (!updatedAt) updatedAt = obj.createdAt;
      }
      if (obj.origin === 'subagent' || (Number(obj.delegationDepth) || 0) > 0) {
        isSubagent = true;
        return { isSubagent: true, sessionId, cwd, createdAt, updatedAt, title: '', turns: [] };
      }
      continue;
    }

    if (obj.type === 'session/title') {
      const t = String(obj.data?.title || '').trim();
      if (t) {
        if (obj.data?.source?.kind === 'provider') providerTitle = t;
        else fallbackTitle = t;
      }
      continue;
    }

    if (obj.type === 'user/message') {
      const srcKind = obj.data?.source?.kind || obj.data?.message?.source?.kind || '';
      if (srcKind !== 'user') continue;
      const parts = obj.data?.content || obj.data?.message?.content || [];
      const text = Array.isArray(parts)
        ? parts
            .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
            .map((p) => p.text.trim())
            .filter(Boolean)
            .join('\n')
        : '';
      const clean = clampTurnText(extractCleanUserText(text) || text);
      if (clean) {
        turns.push({
          turnIndex: turnSeq++,
          role: 'user',
          content: clean,
          timestamp: typeof obj.time === 'number' ? obj.time : updatedAt || createdAt,
        });
      }
      continue;
    }

    if (obj.type === 'assistant/message') {
      const parts = obj.data?.message?.content || obj.data?.content || [];
      if (!Array.isArray(parts)) continue;
      const text = parts
        .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text.trim())
        .filter(Boolean)
        .join('\n\n');
      const clean = clampTurnText(text);
      if (clean) {
        turns.push({
          turnIndex: turnSeq++,
          role: 'assistant',
          content: clean,
          timestamp: typeof obj.time === 'number' ? obj.time : updatedAt || createdAt,
        });
      }
    }
  }

  const firstUser = turns.find((t) => t.role === 'user')?.content || '';
  const title =
    providerTitle ||
    fallbackTitle ||
    (firstUser ? firstUser.replace(/\s+/g, ' ').slice(0, 60) : sessionId);

  return {
    isSubagent,
    sessionId,
    cwd,
    createdAt: createdAt || updatedAt || Date.now(),
    updatedAt: updatedAt || createdAt || Date.now(),
    title,
    turns,
  };
}

function parseAgyTranscriptFile(transcriptPath, conversationId, meta = null) {
  const raw = fs.readFileSync(transcriptPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const turns = [];
  let createdAt = 0;
  let updatedAt = 0;

  for (const line of lines) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const step = typeof entry.step_index === 'number' ? entry.step_index : turns.length;
    const ts = entry.created_at ? Date.parse(entry.created_at) || 0 : 0;
    if (ts > 0) {
      if (!createdAt || ts < createdAt) createdAt = ts;
      if (ts > updatedAt) updatedAt = ts;
    }

    if (entry.type === 'USER_INPUT' && entry.source === 'USER_EXPLICIT') {
      const text = clampTurnText(extractCleanUserText(entry.content));
      if (text) {
        turns.push({ turnIndex: step, role: 'user', content: text, timestamp: ts });
      }
    } else if (entry.type === 'PLANNER_RESPONSE' && entry.source === 'MODEL') {
      const text = clampTurnText(entry.content);
      if (text) {
        turns.push({ turnIndex: step, role: 'assistant', content: text, timestamp: ts });
      }
    }
  }

  const stat = fs.statSync(transcriptPath);
  const firstUser = turns.find((t) => t.role === 'user')?.content || '';
  const title =
    (meta?.title && meta.title.trim()) ||
    (firstUser ? firstUser.replace(/\s+/g, ' ').slice(0, 60) : conversationId);
  const wsPath = meta?.workspacePath || '';

  return {
    sessionId: conversationId,
    title,
    workspacePath: wsPath,
    createdAt: createdAt || stat.birthtimeMs || stat.mtimeMs,
    updatedAt: Math.max(updatedAt, meta?.lastModifiedMs || 0, stat.mtimeMs),
    turns,
  };
}

function parseAgySummaryRow(r) {
  if (!r) return null;
  let workspacePath = '';
  try {
    const uris = JSON.parse(r.workspace_uris || '[]');
    if (Array.isArray(uris) && uris.length > 0) {
      workspacePath = String(uris[0] || '');
    }
  } catch {
    // ignore invalid json
  }
  const lastModifiedMs = r.last_modified_time ? Date.parse(r.last_modified_time) || 0 : 0;
  const isSubagent = Boolean(r.parent_conversation_id) || (Number(r.nesting_depth) || 0) > 0;
  return {
    title: String(r.title || '').trim(),
    workspacePath,
    lastModifiedMs,
    isSubagent,
  };
}

function readAgySummaryMetadata(summariesDbPath) {
  const map = new Map();
  if (!summariesDbPath || !fs.existsSync(summariesDbPath)) return map;
  let db = null;
  try {
    db = new DatabaseSync(summariesDbPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT conversation_id, title, workspace_uris, last_modified_time, parent_conversation_id, nesting_depth
         FROM conversation_summaries`,
      )
      .all();
    for (const r of rows) {
      const parsed = parseAgySummaryRow(r);
      if (parsed) map.set(String(r.conversation_id), parsed);
    }
  } catch {
    // non-fatal; transcript files still indexable without summary db
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
  return map;
}

function readAgySummaryOne(summariesDbPath, conversationId) {
  if (!summariesDbPath || !conversationId || !fs.existsSync(summariesDbPath)) return null;
  let db = null;
  try {
    db = new DatabaseSync(summariesDbPath, { readOnly: true });
    const row = db
      .prepare(
        `SELECT conversation_id, title, workspace_uris, last_modified_time, parent_conversation_id, nesting_depth
         FROM conversation_summaries
         WHERE conversation_id = ?
         LIMIT 1`,
      )
      .get(String(conversationId));
    return parseAgySummaryRow(row);
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

const yieldTick = () => new Promise((resolve) => setImmediate(resolve));
const sleepAsync = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class SessionIndexManager {
  constructor(opts = {}) {
    this.dbPath =
      opts.dbPath ||
      path.join(
        os.homedir(),
        '.gemini',
        'antigravity',
        'plugin_data',
        'prime-memory',
        'sessions-index.db',
      );
    this.agyBrainDir =
      opts.agyBrainDir || path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
    this.agySummariesDb =
      opts.agySummariesDb ||
      path.join(os.homedir(), '.gemini', 'antigravity', 'conversation_summaries.db');
    this.dshSessionsDir = opts.dshSessionsDir || path.join(os.homedir(), '.dsh', 'sessions');
    this.includeDsh = opts.includeDsh !== false;
    this.syncIntervalMs = Number.isFinite(opts.syncIntervalMs) ? opts.syncIntervalMs : 20000;
    this.getExcludedWorkspaces =
      typeof opts.getExcludedWorkspaces === 'function' ? opts.getExcludedWorkspaces : () => [];
    this.shouldPause = typeof opts.shouldPause === 'function' ? opts.shouldPause : () => false;
    this.logger = opts.logger || { info() {}, warn() {}, error() {} };

    this.db = null;
    this.lastAgyQuickSyncAt = 0;
    this.syncState = {
      running: false,
      lastSyncAt: 0,
      lastDurationMs: 0,
      indexedFiles: 0,
      skippedFiles: 0,
      errors: 0,
      lastError: '',
    };
    this._syncPromise = null;
    this._disposed = false;
  }

  init() {
    if (this.db) return;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    try {
      this._openAndMigrate();
    } catch (err) {
      // External sessions have no file to rescan. Never delete an unreadable index or WAL.
      try { this.db?.close(); } catch {}
      this.db = null;
      throw err;
    }
  }

  _openAndMigrate() {
    this.db = new DatabaseSync(this.dbPath);
    const meta = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").get();
    if (meta) {
      const version = this.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
      if (version?.value !== String(SCHEMA_VERSION)) throw new Error('Unsupported session index schema');
    } else if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()) {
      throw new Error('Unrecognized session index, preserving existing file');
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 3000;
      PRAGMA temp_store = MEMORY;
      PRAGMA foreign_keys = ON;
      BEGIN IMMEDIATE;
    `);
    if (!meta) {
      this.db.exec(`
        CREATE TABLE meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE sessions (
          session_id TEXT PRIMARY KEY,
          source TEXT NOT NULL,
          title TEXT NOT NULL,
          workspace_path TEXT NOT NULL,
          workspace_name TEXT NOT NULL,
          file_path TEXT NOT NULL,
          file_size INTEGER NOT NULL,
          file_mtime_ms INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          turn_count INTEGER NOT NULL DEFAULT 0,
          is_excluded INTEGER NOT NULL DEFAULT 0
        );

        CREATE INDEX idx_sessions_source_updated ON sessions(source, updated_at DESC);
        CREATE INDEX idx_sessions_workspace ON sessions(workspace_name, updated_at DESC);

        CREATE TABLE turns (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          turn_index INTEGER NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          UNIQUE(session_id, turn_index, role)
        );

        CREATE INDEX idx_turns_session_order ON turns(session_id, turn_index ASC);

        CREATE VIRTUAL TABLE turns_fts USING fts5(
          content,
          content='turns',
          content_rowid='id',
          tokenize='trigram'
        );

        CREATE TRIGGER turns_ai AFTER INSERT ON turns BEGIN
          INSERT INTO turns_fts(rowid, content) VALUES (new.id, new.content);
        END;

        CREATE TRIGGER turns_ad AFTER DELETE ON turns BEGIN
          INSERT INTO turns_fts(turns_fts, rowid, content) VALUES('delete', old.id, old.content);
        END;

        CREATE TRIGGER turns_au AFTER UPDATE ON turns BEGIN
          INSERT INTO turns_fts(turns_fts, rowid, content) VALUES('delete', old.id, old.content);
          INSERT INTO turns_fts(rowid, content) VALUES (new.id, new.content);
        END;
      `);

      this.db
        .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)")
        .run(String(SCHEMA_VERSION));
    }
    // Additive to v1, with no second copy of the user's text. Exclusion purges cascade.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pm_dispatch (
        turn_id INTEGER PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
        library TEXT NOT NULL,
        mode TEXT NOT NULL,
        force INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS pm_approved_reply (
        turn_id INTEGER PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
        parent_id INTEGER NOT NULL REFERENCES turns(id) ON DELETE CASCADE
      );
      COMMIT;
    `);
  }

  close() {
    this._disposed = true;
    try {
      this.db?.close();
    } catch {
      // ignore
    }
    this.db = null;
  }

  _getExistingMeta(sessionId) {
    return this.db
      .prepare(
        'SELECT file_size, file_mtime_ms, is_excluded, turn_count FROM sessions WHERE session_id = ?',
      )
      .get(sessionId);
  }

  getMaxTurnIndex(sessionId) {
    if (this._disposed || !sessionId || typeof sessionId !== 'string') return -1;
    if (!this.db) this.init();
    const row = this.db
      .prepare('SELECT MAX(turn_index) AS maxIdx FROM turns WHERE session_id = ?')
      .get(sessionId.trim());
    return typeof row?.maxIdx === 'number' ? row.maxIdx : -1;
  }

  appendExternalTurns({ sessionId, source = 'jarvis', workspacePath = '', title = '', turns = [], dispatch } = {}) {
    if (this._disposed || !sessionId || typeof sessionId !== 'string' || !sessionId.trim()) {
      return { ok: false, insertedTurns: 0, totalTurns: 0 };
    }
    if (!this.db) this.init();

    const excludedList = this.getExcludedWorkspaces();
    if (workspacePath && isWorkspaceExcluded(workspacePath, excludedList)) {
      return { ok: true, skipped: true, reason: 'excluded_workspace', insertedTurns: 0, totalTurns: 0 };
    }

    const sid = sessionId.trim();
    const src = String(source || 'jarvis').trim().toLowerCase() || 'jarvis';
    const normWs = process.platform === 'win32' ? normalizeWorkspacePath(workspacePath) : workspacePath;
    const wsName = workspaceDisplayName(normWs);
    const cleanTitle = String(title || '').trim() || sid;
    const now = Date.now();

    const normalizedTurns = [];
    if (Array.isArray(turns)) {
      const baseTurnIndex = (this.getMaxTurnIndex(sid) ?? -1) + 1;
      for (let i = 0; i < turns.length; i++) {
        const t = turns[i];
        if (!t || typeof t !== 'object') continue;
        const content = clampTurnText(String(t.content || '').trim());
        if (!content) continue;
        const hasTurnIndex =
          t.turnIndex !== undefined &&
          t.turnIndex !== null &&
          t.turnIndex !== '' &&
          Number.isFinite(Number(t.turnIndex));
        const turnIndex = Number.isInteger(t.turnIndex)
          ? t.turnIndex
          : hasTurnIndex
            ? Math.floor(Number(t.turnIndex))
            : baseTurnIndex + i;
        const role = t.role === 'assistant' ? 'assistant' : 'user';
        const tsRaw =
          typeof t.timestamp === 'number' && Number.isFinite(t.timestamp)
            ? t.timestamp
            : typeof t.timestamp === 'string' && t.timestamp.trim()
              ? Date.parse(t.timestamp) || now
              : now;
        normalizedTurns.push({
          turnIndex,
          role,
          content,
          skipDistill: t.skipDistill === true,
          timestamp: Math.floor(tsRaw),
        });
      }
    }

    const createdAt = normalizedTurns.length > 0 ? normalizedTurns[0].timestamp : now;
    const maxTurnTs =
      normalizedTurns.length > 0
        ? normalizedTurns.reduce((acc, t) => Math.max(acc, t.timestamp), createdAt)
        : now;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const owner = this.db.prepare('SELECT source, workspace_path FROM sessions WHERE session_id=?').get(sid);
      // Version 1 stored a caller's lexical path, including directory junctions.
      // Only bind that spelling to a canonical path after checking both identities.
      if (owner && (owner.source !== src ||
          isWorkspaceExcluded(owner.workspace_path, excludedList) ||
          resolveRealPathForMatch(owner.workspace_path) !== resolveRealPathForMatch(normWs))) {
        throw new Error('Session source or workspace changed');
      }
      // NEVER use INSERT OR REPLACE on sessions because turns has ON DELETE CASCADE!
      this.db
        .prepare(
          `INSERT INTO sessions
             (session_id, source, title, workspace_path, workspace_name, file_path, file_size, file_mtime_ms, created_at, updated_at, turn_count, is_excluded)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, 0)
           ON CONFLICT(session_id) DO UPDATE SET
             workspace_path = excluded.workspace_path,
             workspace_name = excluded.workspace_name,
             title = CASE
               WHEN excluded.title != '' AND excluded.title != excluded.session_id THEN excluded.title
               ELSE sessions.title
             END,
             file_mtime_ms = MAX(sessions.file_mtime_ms, excluded.file_mtime_ms),
             is_excluded = 0`,
        )
        .run(
          sid,
          src,
          cleanTitle,
          normWs,
          wsName,
          `external://${src}/${sid}`,
          now,
          Math.floor(createdAt),
          Math.floor(maxTurnTs),
        );

      let insertedTurns = 0;
      let earliest = Infinity;
      let latest = -Infinity;
      const accepted = [];
      if (normalizedTurns.length > 0) {
        const ins = this.db.prepare(
          `INSERT OR IGNORE INTO turns (session_id, turn_index, role, content, timestamp)
           VALUES (?, ?, ?, ?, ?)`,
        );
        const schedule = dispatch && this.db.prepare(
          'INSERT INTO pm_dispatch(turn_id, library, mode, force) VALUES (?, ?, ?, ?)',
        );
        let parentId = null;
        for (const t of normalizedTurns) {
          if (t.role === 'user') parentId = null;
          const res = ins.run(sid, t.turnIndex, t.role, t.content, t.timestamp);
          if (!res.changes) continue;
          insertedTurns++;
          earliest = Math.min(earliest, t.timestamp);
          latest = Math.max(latest, t.timestamp);
          if (schedule && !t.skipDistill) {
            if (t.role === 'user') parentId = res.lastInsertRowid;
            else {
              if (!parentId) continue;
              this.db.prepare('INSERT INTO pm_approved_reply VALUES (?,?)').run(res.lastInsertRowid, parentId);
            }
            schedule.run(res.lastInsertRowid, dispatch.library, dispatch.mode, Number(dispatch.force));
            accepted.push(t);
          }
        }
      }

      // The unique insert count is exact inside this transaction. Replays
      // must neither rescan long sessions nor advance their activity date.
      if (insertedTurns) {
        this.db.prepare(`
          UPDATE sessions SET turn_count = turn_count + ?,
            created_at = MIN(created_at, ?), updated_at = MAX(updated_at, ?)
          WHERE session_id = ?
        `).run(insertedTurns, earliest, latest, sid);
      }
      const totalTurns = this.db.prepare('SELECT turn_count FROM sessions WHERE session_id=?').get(sid).turn_count;

      this.db.exec('COMMIT');
      return { ok: true, skipped: false, insertedTurns, totalTurns, ...(dispatch ? { accepted } : {}) };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  _upsertSession({
    sessionId,
    source,
    title,
    workspacePath,
    filePath,
    fileSize,
    fileMtimeMs,
    createdAt,
    updatedAt,
    turns,
    isExcluded,
  }) {
    const normWs = normalizeWorkspacePath(workspacePath);
    const wsName = workspaceDisplayName(normWs);
    const effectiveTurns = isExcluded ? [] : turns;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM turns WHERE session_id = ?').run(sessionId);
      this.db
        .prepare(
          `INSERT OR REPLACE INTO sessions
           (session_id, source, title, workspace_path, workspace_name, file_path, file_size, file_mtime_ms, created_at, updated_at, turn_count, is_excluded)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          sessionId,
          source,
          String(title || sessionId),
          normWs,
          wsName,
          filePath,
          fileSize,
          fileMtimeMs,
          Math.floor(createdAt || 0),
          Math.floor(updatedAt || 0),
          effectiveTurns.length,
          isExcluded ? 1 : 0,
        );

      if (effectiveTurns.length > 0) {
        const ins = this.db.prepare(
          `INSERT OR REPLACE INTO turns (session_id, turn_index, role, content, timestamp)
           VALUES (?, ?, ?, ?, ?)`,
        );
        for (const t of effectiveTurns) {
          ins.run(
            sessionId,
            Number(t.turnIndex) || 0,
            t.role === 'assistant' ? 'assistant' : 'user',
            t.content,
            Math.floor(t.timestamp || 0),
          );
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  _deleteSession(sessionId) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM turns WHERE session_id = ?').run(sessionId);
      this.db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  applyExcludedWorkspaces(excludedList = null) {
    if (!this.db) return { purgedSessions: 0, purgedTurns: 0 };
    const list = Array.isArray(excludedList) ? excludedList : this.getExcludedWorkspaces();
    if (!Array.isArray(list) || list.length === 0) {
      return { purgedSessions: 0, purgedTurns: 0 };
    }

    const candidates = this.db
      .prepare('SELECT session_id, workspace_path, is_excluded FROM sessions WHERE is_excluded = 0')
      .all();
    const toPurge = candidates.filter((row) => isWorkspaceExcluded(row.workspace_path, list));
    if (toPurge.length === 0) {
      return { purgedSessions: 0, purgedTurns: 0 };
    }

    let purgedSessions = 0;
    let purgedTurns = 0;
    const delTurns = this.db.prepare('DELETE FROM turns WHERE session_id = ?');
    const markSession = this.db.prepare(
      'UPDATE sessions SET is_excluded = 1, turn_count = 0 WHERE session_id = ?',
    );

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of toPurge) {
        const res = delTurns.run(row.session_id);
        purgedTurns += Number(res?.changes || 0);
        markSession.run(row.session_id);
        purgedSessions += 1;
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }

    return { purgedSessions, purgedTurns };
  }

  /** Fast single-session incremental index triggered from Stop Hook. */
  indexAgyConversation(conversationId, transcriptPath) {
    if (this._disposed || !conversationId || !transcriptPath) return false;
    if (!this.db) this.init();
    if (!fs.existsSync(transcriptPath)) return false;

    const stat = fs.statSync(transcriptPath);
    const excludedList = this.getExcludedWorkspaces();
    const meta = readAgySummaryOne(this.agySummariesDb, conversationId);
    if (meta?.isSubagent) return false;

    const isExcluded = isWorkspaceExcluded(meta?.workspacePath || '', excludedList);
    const existing = this._getExistingMeta(conversationId);
    if (
      existing &&
      existing.file_size === stat.size &&
      existing.file_mtime_ms === Math.floor(stat.mtimeMs) &&
      Boolean(existing.is_excluded) === isExcluded
    ) {
      return false;
    }

    const parsed = parseAgyTranscriptFile(transcriptPath, conversationId, meta);
    if (!isExcluded && parsed.turns.length === 0) return false;

    this._upsertSession({
      sessionId: parsed.sessionId,
      source: 'agy',
      title: parsed.title,
      workspacePath: parsed.workspacePath,
      filePath: transcriptPath,
      fileSize: stat.size,
      fileMtimeMs: Math.floor(stat.mtimeMs),
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
      turns: parsed.turns,
      isExcluded,
    });
    return true;
  }

  async _yieldSafely() {
    await yieldTick();
    let waited = 0;
    while (!this._disposed && this.shouldPause() && waited < 3000) {
      await sleepAsync(30);
      waited += 30;
    }
  }

  async sync({ force = false, sources = ['agy', 'dsh'] } = {}) {
    if (this._disposed) return this.getStatus();
    if (!this.db) this.init();
    if (this._syncPromise) return this._syncPromise;

    const run = async () => {
      const started = Date.now();
      this.syncState.running = true;
      this.syncState.lastError = '';
      let indexed = 0;
      let skipped = 0;
      let errors = 0;

      const excludedList = this.getExcludedWorkspaces();
      const seenIds = new Set();
      const srcSet = new Set(sources);
      const completedSources = new Set();
      const failedDshBucketPrefixes = [];

      try {
        // 1. Sync AGY transcripts
        if (srcSet.has('agy') && fs.existsSync(this.agyBrainDir)) {
          let entries = null;
          try {
            entries = fs.readdirSync(this.agyBrainDir, { withFileTypes: true });
          } catch (err) {
            errors++;
            this.logger.warn(`[session-index] AGY dir enumeration failed: ${err.message}`);
          }
          if (entries) {
            const metaMap = readAgySummaryMetadata(this.agySummariesDb);
            for (const ent of entries) {
              if (this._disposed) break;
              if (!ent.isDirectory()) continue;
              const cid = ent.name;
              const tp = path.join(this.agyBrainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
              if (!fs.existsSync(tp)) continue;

              const meta = metaMap.get(cid) || null;
              if (meta?.isSubagent) continue;

              seenIds.add(cid);
              try {
                const stat = fs.statSync(tp);
                const isExcluded = isWorkspaceExcluded(meta?.workspacePath || '', excludedList);
                const existing = this._getExistingMeta(cid);
                if (
                  !force &&
                  existing &&
                  existing.file_size === stat.size &&
                  existing.file_mtime_ms === Math.floor(stat.mtimeMs) &&
                  Boolean(existing.is_excluded) === isExcluded
                ) {
                  skipped++;
                  continue;
                }
                const parsed = parseAgyTranscriptFile(tp, cid, meta);
                if (!isExcluded && parsed.turns.length === 0) {
                  skipped++;
                  continue;
                }
                this._upsertSession({
                  sessionId: parsed.sessionId,
                  source: 'agy',
                  title: parsed.title,
                  workspacePath: parsed.workspacePath,
                  filePath: tp,
                  fileSize: stat.size,
                  fileMtimeMs: Math.floor(stat.mtimeMs),
                  createdAt: parsed.createdAt,
                  updatedAt: parsed.updatedAt,
                  turns: parsed.turns,
                  isExcluded,
                });
                indexed++;
              } catch (err) {
                errors++;
                this.logger.warn(`[session-index] AGY index error (${cid}): ${err.message}`);
              }
              await this._yieldSafely();
            }
            if (!this._disposed) {
              completedSources.add('agy');
            }
            this.lastAgyQuickSyncAt = Date.now();
          }
        }

        // 2. Sync DSH zstd sessions
        if (srcSet.has('dsh') && this.includeDsh && fs.existsSync(this.dshSessionsDir)) {
          let buckets = null;
          try {
            buckets = fs.readdirSync(this.dshSessionsDir, { withFileTypes: true });
          } catch (err) {
            errors++;
            this.logger.warn(`[session-index] DSH dir enumeration failed: ${err.message}`);
          }
          if (buckets) {
            for (const bEnt of buckets) {
              if (this._disposed) break;
              if (!bEnt.isDirectory()) continue;
              const bucketName = bEnt.name;
              const bucketPath = path.join(this.dshSessionsDir, bucketName);
              const fallbackWs = decodeDshBucketName(bucketName);
              const bucketExcluded = isDshBucketExcluded(bucketName, excludedList);
              const bucketMaybeExcluded =
                !bucketExcluded && isDshBucketMaybeExcludedPrefix(bucketName, excludedList);

              let sessionDirs = [];
              try {
                sessionDirs = fs.readdirSync(bucketPath, { withFileTypes: true });
              } catch {
                failedDshBucketPrefixes.push(bucketPath + path.sep);
                continue;
              }

              for (const sEnt of sessionDirs) {
                if (this._disposed) break;
                if (!sEnt.isDirectory()) continue;
                const rawSid = sEnt.name;
                if (rawSid.startsWith('mnemon-')) continue;

                const zstdPath = path.join(bucketPath, rawSid, 'session.v4.jsonl.zstd');
                if (!fs.existsSync(zstdPath)) continue;

                const dbSid = `dsh:${rawSid}`;
                seenIds.add(dbSid);

                try {
                  const stat = fs.statSync(zstdPath);
                  const existing = this._getExistingMeta(dbSid);

                  let effectiveExcluded = bucketExcluded;
                  let peekedCwd = '';
                  if (!effectiveExcluded && bucketMaybeExcluded) {
                    peekedCwd = peekDshSessionCwd(zstdPath);
                    if (peekedCwd && isWorkspaceExcluded(peekedCwd, excludedList)) {
                      effectiveExcluded = true;
                    }
                  }

                  if (
                    !force &&
                    existing &&
                    existing.file_size === stat.size &&
                    existing.file_mtime_ms === Math.floor(stat.mtimeMs) &&
                    Boolean(existing.is_excluded) === effectiveExcluded
                  ) {
                    skipped++;
                    continue;
                  }

                  if (effectiveExcluded) {
                    this._upsertSession({
                      sessionId: dbSid,
                      source: 'dsh',
                      title: rawSid,
                      workspacePath: peekedCwd || fallbackWs,
                      filePath: zstdPath,
                      fileSize: stat.size,
                      fileMtimeMs: Math.floor(stat.mtimeMs),
                      createdAt: stat.birthtimeMs || stat.mtimeMs,
                      updatedAt: stat.mtimeMs,
                      turns: [],
                      isExcluded: true,
                    });
                    skipped++;
                    await this._yieldSafely();
                    continue;
                  }

                  const buf = fs.readFileSync(zstdPath);
                  const decoded = decompressAllZstdFrames(buf);
                  const parsed = parseDshSessionContent(decoded, rawSid, fallbackWs);
                  if (parsed.isSubagent || parsed.turns.length === 0) {
                    if (existing) this._deleteSession(dbSid);
                    skipped++;
                    await this._yieldSafely();
                    continue;
                  }

                  const finalExcluded = isWorkspaceExcluded(parsed.cwd || fallbackWs, excludedList);
                  this._upsertSession({
                    sessionId: dbSid,
                    source: 'dsh',
                    title: parsed.title,
                    workspacePath: parsed.cwd || fallbackWs,
                    filePath: zstdPath,
                    fileSize: stat.size,
                    fileMtimeMs: Math.floor(stat.mtimeMs),
                    createdAt: parsed.createdAt,
                    updatedAt: parsed.updatedAt,
                    turns: parsed.turns,
                    isExcluded: finalExcluded,
                  });
                  indexed++;
                } catch (err) {
                  errors++;
                  this.logger.warn(`[session-index] DSH index error (${rawSid}): ${err.message}`);
                }
                await this._yieldSafely();
              }
            }
            if (!this._disposed) {
              completedSources.add('dsh');
            }
          }
        }

        // 3. Prune sessions whose files were removed on disk (only for sources whose scan completed)
        if (!this._disposed && completedSources.size > 0) {
          const placeholders = [...completedSources].map(() => '?').join(',');
          const rows = this.db
            .prepare(`SELECT session_id, source, file_path FROM sessions WHERE source IN (${placeholders})`)
            .all(...completedSources);
          for (const r of rows) {
            if (!completedSources.has(r.source)) continue;
            if (
              r.source === 'dsh' &&
              failedDshBucketPrefixes.length > 0 &&
              failedDshBucketPrefixes.some((pfx) => String(r.file_path || '').startsWith(pfx))
            ) {
              continue;
            }
            if (!seenIds.has(r.session_id)) {
              this._deleteSession(r.session_id);
            }
          }
        }

        this.db
          .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('last_sync_at', ?)")
          .run(String(Date.now()));
      } catch (err) {
        this.syncState.lastError = err.message;
        errors++;
        this.logger.error(`[session-index] sync failed: ${err.message}`);
      } finally {
        this.syncState.running = false;
        this.syncState.lastSyncAt = Date.now();
        this.syncState.lastDurationMs = this.syncState.lastSyncAt - started;
        this.syncState.indexedFiles = indexed;
        this.syncState.skippedFiles = skipped;
        this.syncState.errors = errors;
      }

      return this.getStatus();
    };

    this._syncPromise = run().finally(() => {
      this._syncPromise = null;
    });
    return this._syncPromise;
  }

  async ensureFreshAgy() {
    if (this._disposed) return;
    if (!this.db) this.init();
    if (this._syncPromise) return;
    if (Date.now() - this.lastAgyQuickSyncAt < this.syncIntervalMs) return;
    await this.sync({ force: false, sources: ['agy'] });
  }

  getStatus() {
    if (!this.db) this.init();
    const counts = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN is_excluded = 0 THEN 1 ELSE 0 END) AS activeSessions,
           SUM(CASE WHEN is_excluded = 0 AND source = 'agy' THEN 1 ELSE 0 END) AS agySessions,
           SUM(CASE WHEN is_excluded = 0 AND source = 'dsh' THEN 1 ELSE 0 END) AS dshSessions,
           SUM(CASE WHEN is_excluded = 0 AND source NOT IN ('agy', 'dsh') THEN 1 ELSE 0 END) AS externalSessions,
           SUM(CASE WHEN is_excluded = 1 THEN 1 ELSE 0 END) AS excludedSessions,
           SUM(CASE WHEN is_excluded = 0 THEN turn_count ELSE 0 END) AS totalTurns
         FROM sessions`,
      )
      .get();

    const workspaces = this.db
      .prepare(
        `SELECT workspace_name AS name, workspace_path AS path, COUNT(*) AS count
         FROM sessions
         WHERE is_excluded = 0
         GROUP BY workspace_path
         ORDER BY count DESC
         LIMIT 30`,
      )
      .all();

    let dbSizeBytes = 0;
    try {
      if (fs.existsSync(this.dbPath)) dbSizeBytes = fs.statSync(this.dbPath).size;
    } catch {
      // ignore
    }

    return {
      dbPath: this.dbPath,
      dbSizeBytes,
      includeDsh: this.includeDsh,
      counts: {
        activeSessions: Number(counts?.activeSessions || 0),
        agySessions: Number(counts?.agySessions || 0),
        dshSessions: Number(counts?.dshSessions || 0),
        externalSessions: Number(counts?.externalSessions || 0),
        excludedSessions: Number(counts?.excludedSessions || 0),
        totalTurns: Number(counts?.totalTurns || 0),
      },
      workspaces,
      sync: { ...this.syncState },
    };
  }

  _formatLink(session) {
    const title = session.title || session.session_id;
    if (session.source === 'agy') {
      const safeTitle = String(title).replace(/[\[\]]/g, '');
      return `[${safeTitle}](conversation://${session.session_id})`;
    }
    if (session.source === 'dsh') {
      return `[DSH] ${title}`;
    }
    const rawSource = String(session.source || '').trim();
    if (!rawSource) {
      return `[DSH] ${title}`;
    }
    const label = rawSource
      .split(/[-_/:]+/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
      .join('/');
    return `[${label}] ${title}`;
  }

  async search({
    query = '',
    source = 'all',
    workspace = '',
    role = 'all',
    limit = 10,
    refreshAgy = true,
  } = {}) {
    if (!this.db) this.init();
    if (refreshAgy) {
      await this.ensureFreshAgy();
    }

    const cappedLimit = Math.max(1, Math.min(30, Number(limit) || 10));
    const excludedList = this.getExcludedWorkspaces();
    const terms = tokenizeQuery(query);
    const rawSource = typeof source === 'string' ? source.trim().toLowerCase() : 'all';
    const srcFilter = rawSource && rawSource !== 'all' ? rawSource : 'all';
    const roleFilter = role === 'user' || role === 'assistant' ? role : 'all';
    const wsFilter = String(workspace || '').trim().toLowerCase();

    const appendSourceCond = (condsArr, paramsArr, colName) => {
      if (srcFilter === 'all') return;
      if (srcFilter === 'jarvis') {
        condsArr.push(`(${colName} IN (?, ?) OR ${colName} LIKE ?)`);
        paramsArr.push('jarvis', 'jarvis2', 'jarvis-%');
      } else {
        condsArr.push(`${colName} = ?`);
        paramsArr.push(srcFilter);
      }
    };

    // Empty query: list most recent sessions
    if (terms.length === 0) {
      const conds = ['is_excluded = 0'];
      const params = [];
      appendSourceCond(conds, params, 'source');
      if (wsFilter) {
        conds.push('(LOWER(workspace_name) LIKE ? ESCAPE \'\\\' OR LOWER(workspace_path) LIKE ? ESCAPE \'\\\')');
        const pat = `%${escapeLike(wsFilter)}%`;
        params.push(pat, pat);
      }
      const rows = this.db
        .prepare(
          `SELECT * FROM sessions WHERE ${conds.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`,
        )
        .all(...params, cappedLimit * 2);

      const items = [];
      for (const s of rows) {
        if (isWorkspaceExcluded(s.workspace_path, excludedList)) continue;
        const firstTurn = this.db
          .prepare(
            'SELECT turn_index, role, content, timestamp FROM turns WHERE session_id = ? ORDER BY turn_index ASC LIMIT 1',
          )
          .get(s.session_id);
        items.push({
          sessionId: s.session_id,
          source: s.source,
          title: s.title,
          workspacePath: s.workspace_path,
          workspaceName: s.workspace_name,
          updatedAt: s.updated_at,
          turnCount: s.turn_count,
          link: this._formatLink(s),
          matches: firstTurn
            ? [
                {
                  turnIndex: firstTurn.turn_index,
                  role: firstTurn.role,
                  timestamp: firstTurn.timestamp,
                  snippet: buildSnippet(firstTurn.content, [], 110),
                },
              ]
            : [],
        });
        if (items.length >= cappedLimit) break;
      }
      return {
        query,
        strategy: 'recent',
        totalSessions: items.length,
        items,
      };
    }

    const longTerms = terms.filter((t) => t.length >= 3);
    const shortTerms = terms.filter((t) => t.length < 3);
    const strategy =
      longTerms.length > 0 && shortTerms.length === 0
        ? 'trigram_fts5'
        : longTerms.length > 0
          ? 'trigram_fts5+like_short'
          : 'like_short_fallback';

    const where = ['s.is_excluded = 0'];
    const params = [];

    appendSourceCond(where, params, 's.source');
    if (roleFilter !== 'all') {
      where.push('t.role = ?');
      params.push(roleFilter);
    }
    if (wsFilter) {
      where.push(
        "(LOWER(s.workspace_name) LIKE ? ESCAPE '\\' OR LOWER(s.workspace_path) LIKE ? ESCAPE '\\')",
      );
      const pat = `%${escapeLike(wsFilter)}%`;
      params.push(pat, pat);
    }

    let turnRows = [];
    if (longTerms.length > 0) {
      const ftsExpr = longTerms.map(escapeFtsPhrase).join(' AND ');
      const shortConds = shortTerms.map(() => "LOWER(t.content) LIKE ? ESCAPE '\\'");
      const shortParams = shortTerms.map((t) => `%${escapeLike(t.toLowerCase())}%`);
      const allWhere = ['turns_fts MATCH ?', ...where, ...shortConds].join(' AND ');
      const sql = `
        WITH raw_hits AS (
          SELECT
            t.id, t.session_id, t.turn_index, t.role, t.content, t.timestamp,
            s.source, s.title, s.workspace_path, s.workspace_name, s.updated_at, s.turn_count,
            bm25(turns_fts) AS rank
          FROM turns_fts
          JOIN turns t ON t.id = turns_fts.rowid
          JOIN sessions s ON s.session_id = t.session_id
          WHERE ${allWhere}
        ),
        ranked AS (
          SELECT
            *,
            ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY rank ASC, turn_index DESC, id DESC) AS rn,
            COUNT(*) OVER (PARTITION BY session_id) AS session_hits,
            MIN(rank) OVER (PARTITION BY session_id) AS best_rank
          FROM raw_hits
        )
        SELECT *
        FROM ranked
        WHERE rn <= 3
        ORDER BY best_rank ASC, updated_at DESC, session_id ASC, rn ASC
        LIMIT ?
      `;
      turnRows = this.db.prepare(sql).all(ftsExpr, ...params, ...shortParams, cappedLimit * 6);
    } else {
      const shortConds = shortTerms.map(() => "LOWER(t.content) LIKE ? ESCAPE '\\'");
      const shortParams = shortTerms.map((t) => `%${escapeLike(t.toLowerCase())}%`);
      const allWhere = [...where, ...shortConds].join(' AND ');
      const sql = `
        WITH ranked AS (
          SELECT
            t.id, t.session_id, t.turn_index, t.role, t.content, t.timestamp,
            s.source, s.title, s.workspace_path, s.workspace_name, s.updated_at, s.turn_count,
            0.0 AS rank,
            ROW_NUMBER() OVER (PARTITION BY t.session_id ORDER BY t.turn_index DESC, t.id DESC) AS rn,
            COUNT(*) OVER (PARTITION BY t.session_id) AS session_hits
          FROM turns t
          JOIN sessions s ON s.session_id = t.session_id
          WHERE ${allWhere}
        )
        SELECT *
        FROM ranked
        WHERE rn <= 3
        ORDER BY updated_at DESC, session_id ASC, rn ASC
        LIMIT ?
      `;
      turnRows = this.db.prepare(sql).all(...params, ...shortParams, cappedLimit * 6);
    }

    // Also include title matches (so searching a session title always surfaces it)
    const titleWhere = ['is_excluded = 0'];
    const titleParams = [];
    appendSourceCond(titleWhere, titleParams, 'source');
    if (wsFilter) {
      titleWhere.push(
        "(LOWER(workspace_name) LIKE ? ESCAPE '\\' OR LOWER(workspace_path) LIKE ? ESCAPE '\\')",
      );
      const pat = `%${escapeLike(wsFilter)}%`;
      titleParams.push(pat, pat);
    }
    for (const term of terms) {
      titleWhere.push("LOWER(title) LIKE ? ESCAPE '\\'");
      titleParams.push(`%${escapeLike(term.toLowerCase())}%`);
    }
    const titleSessions = this.db
      .prepare(
        `SELECT * FROM sessions WHERE ${titleWhere.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(...titleParams, cappedLimit);

    // Aggregate hits by session
    const bySession = new Map();
    for (const s of titleSessions) {
      if (isWorkspaceExcluded(s.workspace_path, excludedList)) continue;
      bySession.set(s.session_id, {
        sessionId: s.session_id,
        source: s.source,
        title: s.title,
        workspacePath: s.workspace_path,
        workspaceName: s.workspace_name,
        updatedAt: s.updated_at,
        turnCount: s.turn_count,
        link: this._formatLink(s),
        titleHit: true,
        hitCount: 0,
        bestRank: -10,
        matches: [],
      });
    }

    for (const row of turnRows) {
      if (isWorkspaceExcluded(row.workspace_path, excludedList)) continue;
      const rowHits = Number(row.session_hits) || 0;
      let bucket = bySession.get(row.session_id);
      if (!bucket) {
        bucket = {
          sessionId: row.session_id,
          source: row.source,
          title: row.title,
          workspacePath: row.workspace_path,
          workspaceName: row.workspace_name,
          updatedAt: row.updated_at,
          turnCount: row.turn_count,
          link: this._formatLink(row),
          titleHit: false,
          hitCount: rowHits,
          bestRank: typeof row.rank === 'number' ? row.rank : 0,
          matches: [],
        };
        bySession.set(row.session_id, bucket);
      } else {
        if (rowHits > bucket.hitCount) bucket.hitCount = rowHits;
        if (typeof row.rank === 'number' && row.rank < bucket.bestRank) {
          bucket.bestRank = row.rank;
        }
      }

      if (bucket.matches.length < 2) {
        bucket.matches.push({
          turnIndex: row.turn_index,
          role: row.role,
          timestamp: row.timestamp,
          snippet: buildSnippet(row.content, terms, 140),
        });
      }
      if (bucket.matches.length > bucket.hitCount) {
        bucket.hitCount = bucket.matches.length;
      }
    }

    // Backfill preview snippet for title-only hits
    for (const item of bySession.values()) {
      if (item.matches.length === 0) {
        const firstTurn = this.db
          .prepare(
            'SELECT turn_index, role, content, timestamp FROM turns WHERE session_id = ? ORDER BY turn_index ASC LIMIT 1',
          )
          .get(item.sessionId);
        if (firstTurn) {
          item.matches.push({
            turnIndex: firstTurn.turn_index,
            role: firstTurn.role,
            timestamp: firstTurn.timestamp,
            snippet: buildSnippet(firstTurn.content, terms, 120),
          });
        }
      }
    }

    const sorted = [...bySession.values()]
      .sort((a, b) => {
        if (a.titleHit !== b.titleHit) return a.titleHit ? -1 : 1;
        if (a.bestRank !== b.bestRank) return a.bestRank - b.bestRank;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      })
      .slice(0, cappedLimit)
      .map(({ bestRank, ...rest }) => rest);

    return {
      query,
      terms,
      strategy,
      totalSessions: sorted.length,
      items: sorted,
    };
  }

  read({
    sessionId,
    readbackPath,
    aroundTurn,
    startTurn,
    endTurn,
    offset,
    limitTurns,
    window = 2,
    maxChars = 12000,
  } = {}) {
    if (!this.db) this.init();
    if (!sessionId || typeof sessionId !== 'string') {
      throw new Error('sessionId is required');
    }

    const session = this.db
      .prepare('SELECT * FROM sessions WHERE session_id = ?')
      .get(sessionId.trim());
    if (!session) {
      throw new Error(`Session not found in index: ${sessionId}`);
    }

    const excludedList = this.getExcludedWorkspaces();
    if (session.is_excluded || isWorkspaceExcluded(session.workspace_path, excludedList)) {
      throw new Error('Access denied: session belongs to an excluded workspace');
    }

    // Lost acknowledgements are reconciled with an exact read per role. Do not
    // materialize the rest of a long session merely to compare its last message.
    const exact = offset == null && aroundTurn == null && Number.isInteger(startTurn) && startTurn === endTurn;
    const before = exact ? this.db.prepare(
      'SELECT COUNT(*) AS n FROM turns WHERE session_id = ? AND turn_index < ?',
    ).get(session.session_id, startTurn).n : 0;
    const allTurns = exact
      ? this.db.prepare(
          'SELECT turn_index, role, content, timestamp FROM turns WHERE session_id = ? AND turn_index = ? ORDER BY id',
        ).all(session.session_id, startTurn)
      : this.db.prepare(
          'SELECT turn_index, role, content, timestamp FROM turns WHERE session_id = ? ORDER BY turn_index ASC, id ASC',
        ).all(session.session_id);
    const winRadius = Math.max(0, Math.min(12, Number(window) || 2));
    const charBudget = Math.max(1000, Math.min(40000, Number(maxChars) || 12000));
    const hasLimitTurns =
      limitTurns !== undefined &&
      limitTurns !== null &&
      limitTurns !== '' &&
      Number.isFinite(Number(limitTurns)) &&
      Number(limitTurns) > 0;
    const cappedLimitTurns = hasLimitTurns
      ? Math.max(1, Math.min(50, Math.floor(Number(limitTurns))))
      : null;

    let sliceStart = 0;
    let sliceEnd = allTurns.length;

    if (offset !== undefined && offset !== null && offset !== '' && Number.isFinite(Number(offset))) {
      sliceStart = Math.max(0, Math.min(allTurns.length, Math.floor(Number(offset))));
      const defaultCount = winRadius * 2 + 1;
      const count = cappedLimitTurns ?? defaultCount;
      sliceEnd = Math.min(allTurns.length, sliceStart + count);
    } else if (
      Number.isFinite(Number(aroundTurn)) &&
      aroundTurn !== undefined &&
      aroundTurn !== null &&
      aroundTurn !== ''
    ) {
      const target = Number(aroundTurn);
      let pos = allTurns.findIndex((t) => t.turn_index >= target);
      if (pos === -1) pos = Math.max(0, allTurns.length - 1);
      sliceStart = Math.max(0, pos - winRadius);
      sliceEnd = Math.min(allTurns.length, pos + winRadius + 1);
    } else if (
      (startTurn !== undefined && startTurn !== null && startTurn !== '') ||
      (endTurn !== undefined && endTurn !== null && endTurn !== '')
    ) {
      const sVal =
        startTurn !== undefined && startTurn !== null && startTurn !== ''
          ? Number(startTurn)
          : -Infinity;
      const eVal =
        endTurn !== undefined && endTurn !== null && endTurn !== '' ? Number(endTurn) : Infinity;
      const filtered = [];
      for (let i = 0; i < allTurns.length; i++) {
        if (allTurns[i].turn_index >= sVal && allTurns[i].turn_index <= eVal) {
          filtered.push(i);
        }
      }
      if (filtered.length > 0) {
        sliceStart = filtered[0];
        sliceEnd = filtered[filtered.length - 1] + 1;
      } else {
        sliceStart = 0;
        sliceEnd = 0;
      }
    } else {
      sliceStart = 0;
      sliceEnd = Math.min(allTurns.length, cappedLimitTurns ?? 12);
    }

    const selected = [];
    let usedChars = 0;
    let truncated = false;
    for (let i = sliceStart; i < sliceEnd; i++) {
      const t = allTurns[i];
      const remaining = charBudget - usedChars;
      if (remaining <= 100 && selected.length > 0) {
        truncated = true;
        break;
      }
      const text =
        t.content.length > remaining
          ? `${t.content.slice(0, Math.max(200, remaining - 20))}\n[...truncated]`
          : t.content;
      usedChars += text.length;
      selected.push({
        turnIndex: t.turn_index,
        role: t.role,
        timestamp: t.timestamp,
        content: text,
      });
    }

    if (exact && allTurns.length) sliceStart = before;
    const actualSliceEnd = sliceStart + selected.length;
    const totalTurns = exact ? session.turn_count : allTurns.length;
    const link = this._formatLink(session);
    const citationLines = [
      `> 引用历史会话：${link}（工作区：${session.workspace_name}，来源：${session.source.toUpperCase()}）`,
      ...selected.map(
        (t) =>
          `[${t.role === 'user' ? 'User' : 'Assistant'} #${t.turnIndex}] ${t.content.replace(/\s+/g, ' ').slice(0, 320)}`,
      ),
    ];

    return {
      sessionId: session.session_id,
      source: session.source,
      title: session.title,
      // Jarvis compares the original spelling on lost-ack reconciliation.
      workspacePath: session.source === 'jarvis2' && readbackPath &&
        !isWorkspaceExcluded(readbackPath, excludedList) &&
        resolveRealPathForMatch(readbackPath) === resolveRealPathForMatch(session.workspace_path)
        ? normalizeWorkspacePath(readbackPath) : session.workspace_path,
      workspaceName: session.workspace_name,
      createdAt: session.created_at,
      updatedAt: session.updated_at,
      totalTurns,
      sliceStart,
      sliceEnd: actualSliceEnd,
      link,
      hasBefore: sliceStart > 0,
      hasAfter: actualSliceEnd < totalTurns,
      truncated,
      turns: selected,
      citationBlock: citationLines.join('\n'),
    };
  }
}
