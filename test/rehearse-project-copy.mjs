#!/usr/bin/env node
// Reusable offline PM-J1 rehearsal driver for a scratch copy of a v1 independent library.
// Never opens scratchRoot/input with SQLite, never writes to input/ or project roots,
// never starts HTTP/daemon/model/network services, and emits only aggregate counts/codes.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isExcludedWorkspacePath, loadPluginConfig, resolveRealPathForMatch } from '../src/config.mjs';
import { assertLabLocation, labIdentity } from '../src/project-lab.mjs';
import { CoreStore, digest, schemaVersion, uid } from '../src/core-store.mjs';
import { PrimeMemoryEngine } from '../src/core-engine.mjs';
import { decisionText, projectDecision, relevantDecision, topicKey } from '../src/decisions.mjs';
import { ExternalMemoryError } from '../src/external-memory.mjs';
import { projectRequest, projectSelfCheck } from '../src/project-api.mjs';
import {
  authorizeProject,
  capabilities as projectCapabilities,
  entries as scopeEntries,
  registerProject,
  scope as loadScope,
  source as projectSource,
  validateDecision,
} from '../src/project-registry.mjs';
import { admissible, coversProject, locationFor, verifiedChild } from '../src/project-scope.mjs';
import { buildPackage } from '../src/project-transfer.mjs';
import { fingerprint, parseProject } from '../src/project-wire.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'ascii');
const WIRE_MAX_BYTES = 65536;
const FULL_RIGHTS = ['read', 'archive', 'learn', 'restrict', 'transfer'];
const FULL_PERMISSIONS = { archive: true, learn: true, search: true, recall: true, history_read: true };
const SANDBOX_ENV_KEYS = ['PLUGIN_DATA', 'HOME', 'USERPROFILE', 'AGY_PRIME_MEMORY_CONFIG', 'DSH_HOME', 'PLUGIN_ROOT'];
const SIDECAR_EXACT_NAMES = new Set([
  'prime.sqlite-wal',
  'prime.sqlite-shm',
  'prime.sqlite-journal',
  'project-checkpoint.json',
  'agy-prime-memory-daemon.json',
  'agy-prime-memory-daemon.lock',
  'prime-host.json',
  'memory.db',
  'records',
  'snapshot.json',
]);
const DAEMON_MARKER_FILES = [
  'agy-prime-memory-daemon.json',
  'agy-prime-memory-daemon.lock',
  'prime-host.json',
];
const SAFE_CODE_RE = /^[a-z][a-z0-9_]{1,63}$/;

export class RehearsalError extends Error {
  constructor(code, statusCode = 400) {
    const safe = SAFE_CODE_RE.test(String(code || '')) ? String(code) : 'rehearsal_failed';
    super(safe);
    this.name = 'RehearsalError';
    this.code = safe;
    this.statusCode = statusCode;
  }
}

export function sanitizeErrorCode(err) {
  if (err instanceof RehearsalError && SAFE_CODE_RE.test(err.code)) return err.code;
  if (err instanceof ExternalMemoryError && SAFE_CODE_RE.test(String(err.code || ''))) return err.code;
  return 'rehearsal_failed';
}

function normalizeNativePath(p) {
  let out = String(p || '');
  if (process.platform === 'win32') {
    if (out.startsWith('\\\\?\\UNC\\')) out = '\\\\' + out.slice(8);
    else if (out.startsWith('\\\\?\\')) out = out.slice(4);
  }
  const root = path.parse(out).root;
  if (out !== root) {
    while (out.length > root.length && (out.endsWith(path.sep) || out.endsWith('/'))) {
      out = out.slice(0, -1);
    }
  }
  return out;
}

function stripTrailingSep(p) {
  const resolved = path.resolve(p);
  const root = path.parse(resolved).root;
  if (resolved === root) return resolved;
  let out = resolved;
  while (out.length > root.length && (out.endsWith(path.sep) || out.endsWith('/'))) {
    out = out.slice(0, -1);
  }
  return out;
}

function pathKey(p) {
  const norm = normalizeNativePath(p);
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function isSameOrInside(child, parent) {
  const c = pathKey(child);
  const p = pathKey(parent);
  if (c === p) return true;
  const prefix = p.endsWith(path.sep) ? p : p + path.sep;
  return c.startsWith(prefix);
}

function isStrictlyInside(child, parent) {
  const c = pathKey(child);
  const p = pathKey(parent);
  if (c === p) return false;
  const prefix = p.endsWith(path.sep) ? p : p + path.sep;
  return c.startsWith(prefix);
}

function lstatSafe(target) {
  try {
    return fs.lstatSync(stripTrailingSep(target));
  } catch {
    return null;
  }
}

function realpathSafe(target) {
  try {
    return normalizeNativePath(fs.realpathSync.native(stripTrailingSep(target)));
  } catch {
    return null;
  }
}

function assertNoSymlinkUpTo(targetPath, stopRealPath, outsideCode) {
  let cur = stripTrailingSep(targetPath);
  const stopKey = pathKey(stopRealPath);
  for (let depth = 0; depth < 64; depth += 1) {
    const st = lstatSafe(cur);
    if (!st) throw new RehearsalError(outsideCode);
    if (st.isSymbolicLink()) throw new RehearsalError('symlink_forbidden');
    const curReal = realpathSafe(cur);
    if (!curReal) throw new RehearsalError(outsideCode);
    if (pathKey(curReal) === stopKey) return true;
    if (!isStrictlyInside(curReal, stopRealPath)) throw new RehearsalError(outsideCode);
    const parent = path.dirname(cur);
    if (parent === cur) throw new RehearsalError(outsideCode);
    cur = parent;
  }
  throw new RehearsalError(outsideCode);
}

export function sha256File(filePath) {
  const hash = createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(65536);
  try {
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function readHeaderBytes(filePath, length) {
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(length);
  try {
    const n = fs.readSync(fd, buf, 0, length, 0);
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

function readUtf8JsonObject(filePath, invalidCode) {
  let raw;
  try {
    const bytes = fs.readFileSync(filePath);
    if (bytes.length > 4 * 1024 * 1024) throw new RehearsalError(invalidCode);
    raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');
  } catch (err) {
    if (err instanceof RehearsalError) throw err;
    throw new RehearsalError(invalidCode);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RehearsalError(invalidCode);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RehearsalError(invalidCode);
  }
  return parsed;
}

function isSidecarName(name) {
  const lower = String(name || '').toLowerCase();
  if (SIDECAR_EXACT_NAMES.has(lower)) return true;
  if (/^prime\.sqlite[-.]/.test(lower)) return true;
  if (/(?:-wal|-shm|-journal|\.lock)$/.test(lower)) return true;
  return false;
}

function inspectInputDirectory(inputReal) {
  const entries = fs.readdirSync(inputReal);
  let hasSqlite = false;
  for (const name of entries) {
    const full = path.join(inputReal, name);
    const st = lstatSafe(full);
    if (!st) throw new RehearsalError('invalid_input_dir');
    if (st.isSymbolicLink()) throw new RehearsalError('input_symlink_forbidden');
    if (isSidecarName(name)) throw new RehearsalError('input_sidecar_forbidden');
    if (name !== 'prime.sqlite') throw new RehearsalError('unexpected_input_entry');
    if (!st.isFile()) throw new RehearsalError('invalid_input_sqlite');
    hasSqlite = true;
  }
  if (!hasSqlite) throw new RehearsalError('missing_input_sqlite');
  return entries.slice().sort();
}

export function validateAndPrepareScratchCopy(scratchRoot, planPath) {
  if (typeof scratchRoot !== 'string' || !scratchRoot.trim() ||
      typeof planPath !== 'string' || !planPath.trim()) {
    throw new RehearsalError('usage_scratch_and_plan_required');
  }

  const repoReal = realpathSafe(REPO_ROOT);
  if (!repoReal) throw new RehearsalError('repo_root_unavailable');

  const scratchStat = lstatSafe(scratchRoot);
  if (!scratchStat) throw new RehearsalError('missing_scratch_root');
  if (scratchStat.isSymbolicLink()) throw new RehearsalError('symlink_forbidden');
  if (!scratchStat.isDirectory()) throw new RehearsalError('invalid_scratch_root');
  const scratchReal = realpathSafe(scratchRoot);
  if (!scratchReal) throw new RehearsalError('invalid_scratch_root');

  if (isSameOrInside(scratchReal, repoReal) || isSameOrInside(repoReal, scratchReal)) {
    throw new RehearsalError('scratch_inside_repo');
  }

  const planStat = lstatSafe(planPath);
  if (!planStat) throw new RehearsalError('missing_plan_file');
  if (planStat.isSymbolicLink()) throw new RehearsalError('symlink_forbidden');
  if (!planStat.isFile()) throw new RehearsalError('invalid_plan_file');
  assertLabLocation(scratchReal);
  const planReal = realpathSafe(planPath);
  if (!planReal) throw new RehearsalError('invalid_plan_file');
  if (isSameOrInside(planReal, repoReal)) throw new RehearsalError('plan_inside_repo');
  if (!isStrictlyInside(planReal, scratchReal)) throw new RehearsalError('plan_outside_scratch');
  assertNoSymlinkUpTo(planPath, scratchReal, 'plan_outside_scratch');

  const markerPath = path.join(scratchReal, 'pm-j1-lab.json');
  const markerStat = lstatSafe(markerPath);
  if (!markerStat) throw new RehearsalError('missing_lab_marker');
  if (markerStat.isSymbolicLink()) throw new RehearsalError('symlink_forbidden');
  if (!markerStat.isFile()) throw new RehearsalError('invalid_lab_marker');
  const markerReal = realpathSafe(markerPath);
  if (!markerReal || !isStrictlyInside(markerReal, scratchReal)) {
    throw new RehearsalError('invalid_lab_marker');
  }

  const inputPath = path.join(scratchReal, 'input');
  const inputStat = lstatSafe(inputPath);
  if (!inputStat) throw new RehearsalError('missing_input_dir');
  if (inputStat.isSymbolicLink()) throw new RehearsalError('input_symlink_forbidden');
  if (!inputStat.isDirectory()) throw new RehearsalError('invalid_input_dir');
  const inputReal = realpathSafe(inputPath);
  if (!inputReal || !isStrictlyInside(inputReal, scratchReal)) {
    throw new RehearsalError('invalid_input_dir');
  }

  if (isSameOrInside(planReal, inputReal)) throw new RehearsalError('plan_inside_input');

  const inputEntries = inspectInputDirectory(inputReal);
  const inputSqlitePath = path.join(inputReal, 'prime.sqlite');
  const inputSqliteReal = realpathSafe(inputSqlitePath);
  if (!inputSqliteReal || !isStrictlyInside(inputSqliteReal, inputReal)) {
    throw new RehearsalError('invalid_input_sqlite');
  }

  const marker = readUtf8JsonObject(markerReal, 'invalid_lab_marker');
  if (marker.isolated !== true || typeof marker.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(marker.sha256)) {
    throw new RehearsalError('invalid_lab_marker');
  }

  const inputSha256 = sha256File(inputSqliteReal);
  if (inputSha256 !== marker.sha256) throw new RehearsalError('marker_sha256_mismatch');

  const header = readHeaderBytes(inputSqliteReal, SQLITE_HEADER.length);
  if (header.length !== SQLITE_HEADER.length || !header.equals(SQLITE_HEADER)) {
    throw new RehearsalError('invalid_input_sqlite');
  }

  const plan = readUtf8JsonObject(planReal, 'invalid_plan');
  if (!Array.isArray(plan.roots) || plan.roots.length === 0 ||
      plan.roots.some(r => typeof r !== 'string' || !r.trim() || !path.isAbsolute(r))) {
    throw new RehearsalError('invalid_plan');
  }

  const runDir = path.join(scratchReal, 'run-' + uid());
  // No recursive flag: guarantees brand-new directory and prevents overwrite.
  fs.mkdirSync(runDir, { mode: 0o700 });
  const runReal = realpathSafe(runDir);
  if (!runReal || !isStrictlyInside(runReal, scratchReal)) {
    throw new RehearsalError('run_dir_containment_failed');
  }

  const pluginDataDir = path.join(runReal, 'plugin-data');
  const dbDir = path.join(runReal, 'db');
  const homeDir = path.join(runReal, 'home');
  const dshHomeDir = path.join(runReal, 'dsh');
  for (const sub of [pluginDataDir, dbDir, homeDir, dshHomeDir]) {
    fs.mkdirSync(sub, { mode: 0o700 });
  }

  assertLabLocation(dbDir);
  const copySqlitePath = path.join(dbDir, 'prime.sqlite');
  fs.copyFileSync(inputSqliteReal, copySqlitePath, fs.constants.COPYFILE_EXCL);
  const copyStat = lstatSafe(copySqlitePath);
  if (!copyStat || copyStat.isSymbolicLink() || !copyStat.isFile()) {
    throw new RehearsalError('copy_verification_failed');
  }
  const copyReal = realpathSafe(copySqlitePath);
  if (!copyReal || !isStrictlyInside(copyReal, runReal)) {
    throw new RehearsalError('copy_containment_failed');
  }
  const copySha256 = sha256File(copyReal);
  if (copySha256 !== inputSha256) throw new RehearsalError('copy_sha256_mismatch');

  const configPath = path.join(runReal, 'config.json');

  function verifyInputUntouched() {
    try {
      const currentEntries = inspectInputDirectory(inputReal);
      const currentSha = sha256File(inputSqliteReal);
      return {
        ok: currentSha === inputSha256 &&
            currentEntries.length === inputEntries.length &&
            currentEntries.every((v, i) => v === inputEntries[i]),
        entries_unchanged: currentEntries.length === inputEntries.length &&
            currentEntries.every((v, i) => v === inputEntries[i]),
        sha256_unchanged: currentSha === inputSha256,
      };
    } catch {
      return { ok: false, entries_unchanged: false, sha256_unchanged: false };
    }
  }

  return {
    scratchReal,
    inputReal,
    inputSqlitePath: inputSqliteReal,
    inputSha256,
    runDir: runReal,
    pluginDataDir,
    dbDir,
    homeDir,
    dshHomeDir,
    configPath,
    roots: plan.roots.slice(),
    verifyInputUntouched,
  };
}

export function createSandboxedEnv(layout) {
  const configObj = {
    kernel: 'independent',
    memoryDir: layout.dbDir,
    mode: 'auto',
    excludedWorkspaces: [],
    recall: {
      enabled: true,
      includePersona: true,
      includeSceneNav: true,
    },
    distill: {
      enabled: true,
      modelEnabled: false,
      idleSeconds: 3600,
    },
    embedding: {
      allowLocalModels: false,
      localFeatures: false,
      remote: { enabled: false },
    },
    daemon: {
      host: '127.0.0.1',
      port: 0,
    },
    soul: {
      enabled: false,
    },
    sessions: {
      enabled: true,
      includeDsh: false,
    },
  };
  fs.writeFileSync(layout.configPath, JSON.stringify(configObj, null, 2), { flag: 'wx', mode: 0o600 });
  return {
    PLUGIN_DATA: layout.pluginDataDir,
    HOME: layout.homeDir,
    USERPROFILE: layout.homeDir,
    AGY_PRIME_MEMORY_CONFIG: layout.configPath,
    DSH_HOME: layout.dshHomeDir,
    PLUGIN_ROOT: REPO_ROOT,
  };
}

export function applySandboxedEnv(envMap) {
  const saved = {};
  for (const key of SANDBOX_ENV_KEYS) {
    saved[key] = Object.hasOwn(process.env, key) ? process.env[key] : undefined;
    if (envMap[key] === undefined) delete process.env[key];
    else process.env[key] = envMap[key];
  }
  return function restoreEnv() {
    for (const key of SANDBOX_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
}

export function verifyEventChain(db, prefixLimit = null) {
  let prevChain = null;
  let expectedSeq = 0;
  let valid = true;
  let count = 0;
  let headSeq = 0;
  const prefixHash = createHash('sha256');
  const fullHash = createHash('sha256');
  for (const row of db.db.prepare('SELECT seq, effect, chain FROM events ORDER BY seq ASC').iterate()) {
    count += 1;
    expectedSeq += 1;
    if (row.seq !== expectedSeq) valid = false;
    else {
      const expected = digest(JSON.stringify([prevChain ?? undefined, row.seq, row.effect]));
      if (row.chain !== expected) valid = false;
    }
    prevChain = row.chain;
    headSeq = row.seq;
    const serialized = JSON.stringify([row.seq, row.effect, row.chain]) + '\n';
    fullHash.update(serialized);
    if (prefixLimit !== null && count <= prefixLimit) {
      prefixHash.update(serialized);
    }
  }
  return {
    count,
    valid,
    head_seq: headSeq,
    full_sha256: fullHash.digest('hex'),
    prefix_sha256: prefixLimit !== null && count >= prefixLimit ? prefixHash.digest('hex') : null,
  };
}

function hashQueryRows(db, sql) {
  const hash = createHash('sha256');
  let count = 0;
  for (const row of db.db.prepare(sql).iterate()) {
    hash.update(JSON.stringify(row));
    hash.update('\n');
    count += 1;
  }
  return { count, sha256: hash.digest('hex') };
}

function tableExists(db, name) {
  return !!db.one("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name=?", name);
}

export function inspectDatabaseState(db, preEventCount = null) {
  const userVersion = db.one('PRAGMA user_version').user_version;
  const integrityOk = db.one('PRAGMA integrity_check').integrity_check === 'ok';
  const recordsHash = hashQueryRows(
    db,
    'SELECT id,owner,key,revision,state,content,type,workspace,policy,attributes,starts,expires,created,updated FROM records ORDER BY id ASC',
  );
  const factsHash = hashQueryRows(db, 'SELECT id,content FROM facts ORDER BY id ASC');
  const sessionsHash = hashQueryRows(db, 'SELECT sid,source,session,workspace,title FROM sessions ORDER BY sid ASC');
  const turnsHash = hashQueryRows(
    db,
    'SELECT id,sid,n,role,content,stamp,fingerprint,parent,interaction,permission,epoch FROM turns ORDER BY id ASC',
  );
  const historyHash = hashQueryRows(db, 'SELECT id,content FROM history ORDER BY id ASC');
  const evidenceHash = hashQueryRows(db, 'SELECT record,turn,blocked FROM evidence ORDER BY record ASC, turn ASC');
  const guardsHash = hashQueryRows(db, 'SELECT owner,key,revision FROM guards ORDER BY owner ASC, key ASC');
  const receiptsHash = hashQueryRows(
    db,
    'SELECT generation,source,operation,key,fingerprint,result FROM receipts ORDER BY generation ASC, source ASC, operation ASC',
  );
  const quarantineHash = hashQueryRows(db, 'SELECT kind,ref,reason FROM quarantine ORDER BY kind ASC, ref ASC');
  const legacyKeysHash = hashQueryRows(
    db,
    'SELECT owner,hash,local_key,revision FROM legacy_keys ORDER BY owner ASC, hash ASC',
  );
  const legacyRowsHash = hashQueryRows(
    db,
    'SELECT record,baseline,checksum,restricted FROM legacy_rows ORDER BY record ASC',
  );
  const legacyOrphansHash = hashQueryRows(
    db,
    'SELECT ref,payload,checksum FROM legacy_orphans ORDER BY ref ASC',
  );
  const legacySessionsHash = hashQueryRows(
    db,
    'SELECT sid,original_path FROM legacy_sessions ORDER BY sid ASC',
  );
  const legacyHistoryQuarantineHash = hashQueryRows(
    db,
    'SELECT ref,source,session,workspace,original_workspace,turn_index,role,timestamp,content_sha256,reason,payload,checksum FROM legacy_history_quarantine ORDER BY ref ASC',
  );
  const historyProvenanceHash = hashQueryRows(
    db,
    'SELECT turn_id,origin_kind FROM history_provenance ORDER BY turn_id ASC',
  );

  const eventChain = verifyEventChain(db, preEventCount);
  const hasJ1 = tableExists(db, 'j1_scopes');
  let j1Summary = {
    scopes_count: 0,
    entries_count: 0,
    active_entries_count: 0,
    retired_entries_count: 0,
    history_rows_count: 0,
    operations_count: 0,
    transfers_count: 0,
  };
  if (hasJ1) {
    let activeEntries = 0;
    let retiredEntries = 0;
    for (const row of db.db.prepare('SELECT item FROM j1_entries').iterate()) {
      const parsed = JSON.parse(row.item);
      if (parsed.state === 'active') activeEntries += 1;
      else if (parsed.state === 'retired') retiredEntries += 1;
    }
    j1Summary = {
      scopes_count: db.one('SELECT count(*) AS n FROM j1_scopes').n,
      entries_count: db.one('SELECT count(*) AS n FROM j1_entries').n,
      active_entries_count: activeEntries,
      retired_entries_count: retiredEntries,
      history_rows_count: db.one('SELECT count(*) AS n FROM j1_history').n,
      operations_count: db.one('SELECT count(*) AS n FROM j1_operations').n,
      transfers_count: db.one('SELECT count(*) AS n FROM j1_transfers').n,
    };
  }

  return {
    user_version: userVersion,
    integrity_check_ok: integrityOk,
    grants_count: db.one('SELECT count(*) AS n FROM grants').n,
    records: {
      total: recordsHash.count,
      active: db.one("SELECT count(*) AS n FROM records WHERE state='active'").n,
      retired: db.one("SELECT count(*) AS n FROM records WHERE state='retired'").n,
      quarantined: db.one("SELECT count(*) AS n FROM records WHERE state='quarantined'").n,
      local_total: db.one("SELECT count(*) AS n FROM records WHERE owner='@local'").n,
      external_total: db.one("SELECT count(*) AS n FROM records WHERE owner!='@local'").n,
      project_rule_total: db.one("SELECT count(*) AS n FROM records WHERE owner='@local' AND type='project_rule'").n,
      eligible_total: db.one('SELECT count(*) AS n FROM eligible_records').n,
    },
    sessions_count: sessionsHash.count,
    turns_count: turnsHash.count,
    history_fts_count: historyHash.count,
    evidence_count: evidenceHash.count,
    evidence_blocked_count: db.one('SELECT count(*) AS n FROM evidence WHERE blocked=1').n,
    jobs_count: db.one('SELECT count(*) AS n FROM jobs').n,
    scopes_count: db.one('SELECT count(*) AS n FROM scopes').n,
    scopes_paused_count: db.one('SELECT count(*) AS n FROM scopes WHERE paused<>0').n,
    quarantine_count: quarantineHash.count,
    guards_count: guardsHash.count,
    receipts_count: receiptsHash.count,
    legacy_rows_count: legacyRowsHash.count,
    legacy_rows_restricted_count: db.one('SELECT count(*) AS n FROM legacy_rows WHERE restricted<>0').n,
    legacy_orphans_count: legacyOrphansHash.count,
    legacy_sessions_count: legacySessionsHash.count,
    legacy_history_quarantine_count: legacyHistoryQuarantineHash.count,
    legacy_keys_count: legacyKeysHash.count,
    pm_vectors_count: db.one('SELECT count(*) AS n FROM pm_vectors').n,
    events: {
      count: eventChain.count,
      valid: eventChain.valid,
      head_seq: eventChain.head_seq,
    },
    j1: j1Summary,
    _digests: {
      records: recordsHash.sha256,
      facts: factsHash.sha256,
      sessions: sessionsHash.sha256,
      turns: turnsHash.sha256,
      history: historyHash.sha256,
      evidence: evidenceHash.sha256,
      guards: guardsHash.sha256,
      receipts: receiptsHash.sha256,
      quarantine: quarantineHash.sha256,
      legacy_keys: legacyKeysHash.sha256,
      legacy_rows: legacyRowsHash.sha256,
      legacy_orphans: legacyOrphansHash.sha256,
      legacy_sessions: legacySessionsHash.sha256,
      legacy_history_quarantine: legacyHistoryQuarantineHash.sha256,
      history_provenance: historyProvenanceHash.sha256,
      events_full: eventChain.full_sha256,
      events_prefix: eventChain.prefix_sha256,
    },
  };
}

export function verifyLegacyPreservation(pre, post) {
  const recordsUnchanged = pre._digests.records === post._digests.records &&
    pre._digests.facts === post._digests.facts;
  const sessionsUnchanged = pre._digests.sessions === post._digests.sessions;
  const turnsUnchanged = pre._digests.turns === post._digests.turns &&
    pre._digests.history_provenance === post._digests.history_provenance;
  const historyUnchanged = pre._digests.history === post._digests.history;
  const evidenceUnchanged = pre._digests.evidence === post._digests.evidence;
  const legacyTablesUnchanged =
    pre._digests.guards === post._digests.guards &&
    pre._digests.receipts === post._digests.receipts &&
    pre._digests.quarantine === post._digests.quarantine &&
    pre._digests.legacy_keys === post._digests.legacy_keys &&
    pre._digests.legacy_rows === post._digests.legacy_rows &&
    pre._digests.legacy_orphans === post._digests.legacy_orphans &&
    pre._digests.legacy_sessions === post._digests.legacy_sessions &&
    pre._digests.legacy_history_quarantine === post._digests.legacy_history_quarantine;
  return {
    records_count_pre: pre.records.total,
    records_count_post: post.records.total,
    records_unchanged: recordsUnchanged,
    sessions_count_pre: pre.sessions_count,
    sessions_count_post: post.sessions_count,
    sessions_unchanged: sessionsUnchanged,
    turns_count_pre: pre.turns_count,
    turns_count_post: post.turns_count,
    turns_unchanged: turnsUnchanged,
    history_fts_count_pre: pre.history_fts_count,
    history_fts_count_post: post.history_fts_count,
    history_unchanged: historyUnchanged,
    evidence_count_pre: pre.evidence_count,
    evidence_count_post: post.evidence_count,
    evidence_unchanged: evidenceUnchanged,
    legacy_tables_unchanged: legacyTablesUnchanged,
    all_preserved: recordsUnchanged && sessionsUnchanged && turnsUnchanged &&
      historyUnchanged && evidenceUnchanged && legacyTablesUnchanged,
  };
}

function rebindThrowawayCopy(dbDir) {
  const db = new CoreStore(dbDir, { maintenance: true });
  try {
    const version = db.one('PRAGMA user_version').user_version;
    if (version !== schemaVersion) throw new RehearsalError('input_not_v1_independent');
    if (db.meta('format') !== 'prime-independent') throw new RehearsalError('unknown_library_format');
    if (db.one('PRAGMA integrity_check').integrity_check !== 'ok') throw new RehearsalError('input_integrity_failed');
    const preState = db.meta('state');
    if (!['open', 'snapshot'].includes(preState)) throw new RehearsalError('invalid_input_library_state');

    const preIdentity = db.identity();
    const preEvents = verifyEventChain(db);
    let severedGrants = 0;

    db.tx(() => {
      severedGrants = db.one('SELECT count(*) AS n FROM grants').n;
      db.run('DELETE FROM grants');
      db.set('directory', db.dir);
      db.set('state', 'open');
      db.set('library_id', uid());
      db.set('generation', uid());
      db.set('epoch', uid());
      // Only the throwaway copy, after rotating both IDs and removing all grants.
      assertLabLocation(db.dir);
      db.set('project_lab', labIdentity(db));
      db.event({ kind: 'rehearsal_rebind', severed_grants: severedGrants });
    });

    const postIdentity = db.identity();
    const grantsRemaining = db.one('SELECT count(*) AS n FROM grants').n;
    return {
      pre_state: preState,
      input_events_count: preEvents.count,
      input_events_valid: preEvents.valid,
      input_events_sha256: preEvents.full_sha256,
      grants_severed: severedGrants,
      grants_remaining: grantsRemaining,
      legacy_identity_rotated: postIdentity.library_id !== preIdentity.library_id &&
        postIdentity.generation !== preIdentity.generation,
    };
  } finally {
    db.close();
  }
}

function classifyLocationFailure(rootPath) {
  if (typeof rootPath !== 'string' || !path.isAbsolute(rootPath) || /^[/\\]{2}/.test(rootPath) ||
      (process.platform === 'win32' && rootPath.slice(2).includes(':'))) {
    return 'invalid_root';
  }
  const resolved = resolveRealPathForMatch(rootPath);
  if (/^[/\\]{2}/.test(resolved)) return 'nonlocal_root';
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stat) return 'root_not_found';
  if (!stat.isDirectory()) return 'root_not_directory';
  if (resolved === path.parse(resolved).root) return 'filesystem_root';
  const gitMarker = path.join(resolved, '.git');
  const gitStat = fs.statSync(gitMarker, { throwIfNoEntry: false });
  if (gitStat && !gitStat.isDirectory()) {
    if (gitStat.size > 4096) return 'invalid_git_marker';
    let text = '';
    try { text = fs.readFileSync(gitMarker, 'utf8').trim(); } catch { return 'invalid_git_marker'; }
    const m = /^gitdir: (.+)$/.exec(text);
    if (!m) return 'invalid_git_marker';
    const gitDir = path.resolve(resolved, m[1]);
    const common = path.join(gitDir, 'commondir');
    if (!fs.statSync(common, { throwIfNoEntry: false })) return 'unknown_git_directory';
    return 'linked_worktree';
  }
  let cur = path.dirname(resolved);
  while (true) {
    if (fs.statSync(path.join(cur, '.git'), { throwIfNoEntry: false })) {
      return 'nested_inside_git_repo';
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return 'ambiguous_workspace';
}

export function analyzeRootBlockers(db, rootPath, cfg, registeredLocations = []) {
  const byReason = Object.create(null);
  const addBlocker = (code, count = 1) => {
    if (count <= 0) return;
    byReason[code] = (byReason[code] || 0) + count;
  };
  const inventory = {
    covered_legacy_workspaces: 0,
    legacy_records_total: 0,
    legacy_project_rules_total: 0,
    legacy_project_rules_active: 0,
    legacy_project_rules_retired: 0,
    legacy_project_rules_other: 0,
    legacy_non_rule_records_isolated: 0,
    legacy_sessions_count: 0,
    legacy_turns_count: 0,
  };

  let location = null;
  try {
    location = locationFor(rootPath);
  } catch {
    addBlocker(classifyLocationFailure(rootPath));
    return {
      location: null,
      blockers: { total: Object.values(byReason).reduce((a, b) => a + b, 0), by_reason: { ...byReason } },
      inventory,
      legacySample: { recordIds: [], sessions: [] },
    };
  }

  if (!admissible(location, cfg.excludedWorkspaces)) addBlocker('excluded_workspace');
  if (coversProject(location, db.dir) || isExcludedWorkspacePath(location.root, [db.dir])) {
    addBlocker('library_overlaps_root');
  }
  if (db.one('SELECT 1 FROM grants WHERE source=?', projectSource)) {
    addBlocker('reserved_source');
  }

  for (const other of registeredLocations) {
    if (coversProject(other, location.root) || coversProject(location, other.root)) {
      addBlocker('workspace_already_managed');
      break;
    }
  }

  const allWorkspaces = db.all(`SELECT workspace FROM scopes
    UNION SELECT workspace FROM sessions
    UNION SELECT workspace FROM records WHERE owner='@local'`);
  const occupied = new Set();
  const sampleRecordIds = [];
  const sampleSessions = [];

  const validId = v => typeof v === 'string' && v.length > 0 && v.length <= 256 &&
    v === v.trim() && !/[\x00-\x1f]/.test(v);

  for (const { workspace: ws } of allWorkspaces) {
    if (!ws || !coversProject(location, ws)) continue;
    inventory.covered_legacy_workspaces += 1;

    const sessRows = db.all('SELECT sid, session, source FROM sessions WHERE workspace=?', ws);
    inventory.legacy_sessions_count += sessRows.length;
    for (const s of sessRows) {
      if (sampleSessions.length < 3 && validId(s.session)) {
        sampleSessions.push({ sessionId: s.session, source: s.source });
      }
    }
    const turnCount = db.one(
      'SELECT count(*) AS n FROM turns t JOIN sessions s ON t.sid=s.sid WHERE s.workspace=?',
      ws,
    ).n;
    inventory.legacy_turns_count += turnCount;

    let childOk = false;
    try {
      childOk = verifiedChild(location, ws);
    } catch {
      childOk = false;
    }
    if (!childOk) addBlocker('unverified_child_workspace');
    if (db.one('SELECT 1 FROM scopes WHERE workspace=? AND paused=1', ws)) {
      addBlocker('paused_legacy_scope');
    }
    const pendingJobs = db.one(
      'SELECT count(*) AS n FROM jobs j JOIN turns t ON j.turn=t.id JOIN sessions s ON t.sid=s.sid WHERE s.workspace=?',
      ws,
    ).n;
    if (pendingJobs > 0) addBlocker('pending_legacy_jobs', pendingJobs);

    for (const r of db.all("SELECT * FROM records WHERE owner='@local' AND workspace=?", ws)) {
      inventory.legacy_records_total += 1;
      if (sampleRecordIds.length < 3 && r.state === 'active' && validId(r.id)) {
        sampleRecordIds.push(r.id);
      }
      if (r.type !== 'project_rule') {
        inventory.legacy_non_rule_records_isolated += 1;
        continue;
      }
      inventory.legacy_project_rules_total += 1;
      if (r.state === 'active') inventory.legacy_project_rules_active += 1;
      else if (r.state === 'retired') inventory.legacy_project_rules_retired += 1;
      else inventory.legacy_project_rules_other += 1;

      let topic = null;
      let attrsValid = true;
      try {
        topic = JSON.parse(r.attributes).topic;
      } catch {
        attrsValid = false;
      }

      let metaBlocked = false;
      if (!attrsValid || typeof topic !== 'string' || !topic) {
        addBlocker('invalid_rule_topic');
        metaBlocked = true;
      }
      if (!db.one('SELECT 1 FROM eligible_records WHERE id=?', r.id)) {
        addBlocker('ineligible_legacy_rule');
        metaBlocked = true;
      }
      if (!['active', 'retired'].includes(r.state)) {
        addBlocker('invalid_rule_state');
        metaBlocked = true;
      }
      if (!['default', 'search_only'].includes(r.policy)) {
        addBlocker('invalid_rule_policy');
        metaBlocked = true;
      }
      if (r.starts !== null || r.expires !== null) {
        addBlocker('temporal_legacy_rule');
        metaBlocked = true;
      }
      if (typeof topic === 'string' && topic) {
        const tk = topicKey(topic);
        if (occupied.has(tk)) addBlocker('ambiguous_legacy_topic');
        else occupied.add(tk);
      }
      if (metaBlocked) continue;

      if (r.state === 'retired') {
        try {
          validateDecision(topic, 'none');
        } catch {
          addBlocker('unsupported_retired_rule_topic');
        }
        continue;
      }

      const d = projectDecision(r.content.split('。')[0]);
      const ev = db.one(
        `SELECT t.id FROM evidence e JOIN turns t ON t.id=e.turn JOIN sessions s ON s.sid=t.sid
         WHERE e.record=? AND e.blocked=0 AND t.permission='allow' AND t.role='user' AND s.workspace=?`,
        r.id,
        ws,
      );
      if (!d?.value || d.topic !== topic) {
        addBlocker('unparseable_legacy_rule_content');
      } else {
        if (decisionText(topic, d.value) !== r.content) {
          addBlocker('noncanonical_legacy_rule_content');
        }
        try {
          validateDecision(topic, d.value);
        } catch {
          addBlocker('unsupported_project_rule');
        }
      }
      if (!ev) addBlocker('missing_verified_evidence');
    }
  }

  const total = Object.values(byReason).reduce((a, b) => a + b, 0);
  return {
    location,
    blockers: { total, by_reason: { ...byReason } },
    inventory,
    legacySample: { recordIds: sampleRecordIds, sessions: sampleSessions },
  };
}

export function summarizeEntries(items) {
  const sorted = items.slice().sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  const active = [];
  const retired = [];
  let searchOnlyCount = 0;
  let defaultCount = 0;
  let retiredWithoutBodyAll = true;
  for (const item of sorted) {
    if (item.visibility === 'search_only') searchOnlyCount += 1;
    else if (item.visibility === 'default') defaultCount += 1;
    if (item.state === 'active') {
      active.push({
        ref: item.ref,
        revision: item.revision,
        topic: item.topic,
        value: item.value,
        visibility: item.visibility,
        expires: item.expires,
        evidence_ref: item.evidence_ref,
        withdrawn_at: item.withdrawn_at,
      });
    } else if (item.state === 'retired') {
      if ('value' in item) retiredWithoutBodyAll = false;
      retired.push({
        ref: item.ref,
        revision: item.revision,
        topic: item.topic,
        visibility: item.visibility,
        expires: item.expires,
        evidence_ref: item.evidence_ref,
        withdrawn_at: item.withdrawn_at,
      });
    }
  }
  return {
    total_count: sorted.length,
    active_count: active.length,
    retired_count: retired.length,
    search_only_count: searchOnlyCount,
    default_count: defaultCount,
    retired_without_body_all: retiredWithoutBodyAll,
    _digests: {
      entries: fingerprint(sorted),
      active: fingerprint(active),
      tombstones: fingerprint(retired),
    },
  };
}

export class SimulatedJarvisController {
  constructor({ rootIndex, grant, getEngine }) {
    this.rootIndex = rootIndex;
    this.grant = {
      binding: { ...grant.binding },
      grant_id: grant.grant_id,
      rights: [...grant.rights],
      token: grant.token,
    };
    this.getEngine = getEngine;
    this._opSeq = 0;
    this._txSeq = 0;
    this.hostDoc = {
      revision: 'host-rev-0',
      entries: [],
      manifest_digest: null,
    };
    this.lastPolicy = null;
    this.lastTransfer = null;
  }

  nextOpId(prefix = 'op') {
    this._opSeq += 1;
    return `rehearsal-${this.rootIndex}-${prefix}-${this._opSeq}`;
  }

  nextTransferId(prefix = 'tx') {
    this._txSeq += 1;
    return `rehearsal-${this.rootIndex}-${prefix}-${this._txSeq}`;
  }

  fixedBinding() {
    const { epoch: _epoch, ...fixed } = this.grant.binding;
    return fixed;
  }

  selfCheck() {
    const engine = this.getEngine();
    const ctx = authorizeProject(engine.store, this.grant.token);
    if (!ctx) throw new RehearsalError('self_check_unauthorized', 401);
    const info = projectSelfCheck(engine.store, ctx);
    const capsMatch = projectCapabilities.every(cap => info.capabilities.includes(cap)) &&
      info.capabilities.length === projectCapabilities.length;
    const idMatch = info.ok === true &&
      info.ready === true &&
      info.source_id === projectSource &&
      info.grant_id === this.grant.grant_id &&
      info.binding_id === this.grant.binding.binding_id &&
      info.library_id === this.grant.binding.library_id &&
      info.generation === this.grant.binding.generation;
    return { ok: capsMatch && idMatch, capabilities_count: info.capabilities.length };
  }

  call(route, body, { token = this.grant.token, rawBytes = null } = {}) {
    const bytes = rawBytes ?? Buffer.from(JSON.stringify(body), 'utf8');
    if (bytes.length > WIRE_MAX_BYTES) throw new RehearsalError('wire_payload_too_large', 413);
    const parsed = parseProject(bytes);
    return projectRequest(this.getEngine(), token, '/api/v2/project/' + route, parsed);
  }

  expectError(fn, expectedCode, expectedStatus = null) {
    try {
      fn();
      return false;
    } catch (err) {
      if (!(err instanceof ExternalMemoryError)) return false;
      if (expectedCode && err.code !== expectedCode) return false;
      if (expectedStatus !== null && err.statusCode !== expectedStatus) return false;
      return true;
    }
  }

  syncPolicy() {
    const pol = this.call('policy', { binding: this.fixedBinding() });
    this.grant.binding = { ...pol.binding };
    this.lastPolicy = pol;
    return pol;
  }

  buildCommitBody({ operation_id = this.nextOpId('commit'), mode = 'native_learn', archive = true,
    session_id, interaction_id, userContent, assistantContent = '好的', observed_revision, extra = {} }) {
    return {
      binding: { ...this.grant.binding },
      operation_id,
      mode,
      archive,
      session_id: session_id ?? this.nextOpId('sess'),
      interaction_id: interaction_id ?? this.nextOpId('int'),
      turns: [
        { turn_index: 0, role: 'user', content: userContent },
        { turn_index: 1, role: 'assistant', parent_turn_index: 0, content: assistantContent },
      ],
      ...(observed_revision !== undefined ? { observed_revision } : {}),
      ...extra,
    };
  }

  commit(body, opts) {
    return this.call('commit', body, opts);
  }

  resolve(commitBody, opts) {
    return this.call('resolve', {
      binding: { ...this.grant.binding },
      target_operation_id: commitBody.operation_id,
      target_epoch: commitBody.binding.epoch,
      request_digest: fingerprint(commitBody),
    }, opts);
  }

  cancel(commitBody, opId = this.nextOpId('cancel'), opts) {
    return this.call('cancel', {
      binding: { ...this.grant.binding },
      operation_id: opId,
      target_operation_id: commitBody.operation_id,
      target_epoch: commitBody.binding.epoch,
      request_digest: fingerprint(commitBody),
    }, opts);
  }

  read(purpose = 'project_search', query = '', limit = 30, extra = {}, opts) {
    return this.call('read', {
      binding: { ...this.grant.binding },
      purpose,
      query,
      limit,
      ...extra,
    }, opts);
  }

  transferBody(action, extra = {}) {
    const pol = this.syncPolicy();
    return {
      binding: { ...pol.binding },
      action,
      operation_id: this.nextOpId(action),
      ...(action === 'restrict' ? {} : { expected_revision: pol.scope_revision }),
      ...(pol.transfer_id ? { transfer_id: pol.transfer_id } : {}),
      ...extra,
    };
  }

  transfer(action, extra = {}, opts) {
    const res = this.call('transfer', this.transferBody(action, extra), opts);
    this.grant.binding = { ...res.binding };
    this.lastTransfer = res;
    return res;
  }

  status(transferId, bindingOverride = this.grant.binding, opts) {
    return this.call('transfer', {
      binding: { ...bindingOverride },
      action: 'status',
      transfer_id: transferId,
    }, opts);
  }

  beginTransfer(targetOwner, { transferId = this.nextTransferId(targetOwner), sourceRevision = null } = {}) {
    const pol = this.syncPolicy();
    const srcRev = sourceRevision ?? (targetOwner === 'host' ? pol.scope_revision : this.hostDoc.revision);
    return this.transfer('begin', {
      transfer_id: transferId,
      target_owner: targetOwner,
      source_revision: srcRev,
      writers_stopped: true,
      backup_verified: true,
      operations_settled: true,
    });
  }

  exportAllPages(beginReply) {
    const items = [];
    let cursor = 0;
    let pageCount = 0;
    let manifest = null;
    let allChunkDigestsValid = true;
    while (cursor !== null) {
      const page = this.call('transfer', {
        binding: { ...beginReply.binding },
        action: 'export',
        transfer_id: beginReply.transfer_id,
        cursor,
      });
      pageCount += 1;
      manifest = page.manifest;
      const expectedChunkDigest = fingerprint({
        index: page.chunk.index,
        count: page.chunk.count,
        items: page.chunk.items,
      });
      if (page.chunk.chunk_digest !== expectedChunkDigest ||
          page.manifest.chunk_digests[page.chunk.index] !== page.chunk.chunk_digest ||
          page.manifest_digest !== fingerprint(page.manifest)) {
        allChunkDigestsValid = false;
      }
      items.push(...page.chunk.items);
      cursor = page.next_cursor;
      if (pageCount > 128) throw new RehearsalError('export_page_limit_exceeded');
    }
    const rebuilt = buildPackage(beginReply.binding, beginReply, items, beginReply.isolated_count);
    const rebuiltMatches = rebuilt.manifest_digest === beginReply.manifest_digest &&
      manifest && fingerprint(manifest) === beginReply.manifest_digest;
    return {
      manifest,
      manifest_digest: beginReply.manifest_digest,
      items,
      page_count: pageCount,
      all_chunk_digests_valid: allChunkDigestsValid,
      rebuilt_manifest_matched: rebuiltMatches,
    };
  }

  stageFromNative(beginReply, targetRevision) {
    return this.transfer('stage', {
      manifest_digest: beginReply.manifest_digest,
      source_revision: beginReply.source_revision,
      target_revision: targetRevision,
      restriction_digest: beginReply.restriction_digest,
      received: true,
    });
  }

  stageFromHost(beginReply, items, targetRevision) {
    const pkg = buildPackage(beginReply.binding, beginReply, items, beginReply.isolated_count);
    let lastReply = null;
    let firstChunkBody = null;
    for (let i = 0; i < pkg.chunks.length; i += 1) {
      const body = this.transferBody('stage', {
        manifest_digest: pkg.manifest_digest,
        source_revision: beginReply.source_revision,
        target_revision: targetRevision,
        restriction_digest: beginReply.restriction_digest,
        manifest: pkg.manifest,
        chunk: pkg.chunks[i],
      });
      if (i === 0) firstChunkBody = body;
      lastReply = this.call('transfer', body);
      this.grant.binding = { ...lastReply.binding };
      this.lastTransfer = lastReply;
    }
    return { pkg, reply: lastReply, firstChunkBody };
  }

  commitTransfer(stagedReply) {
    const payload = this.transferBody('commit', {
      manifest_digest: stagedReply.manifest_digest,
      source_revision: stagedReply.source_revision,
      target_revision: stagedReply.target_revision,
      restriction_digest: stagedReply.restriction_digest,
    });
    const reply = this.call('transfer', payload);
    this.grant.binding = { ...reply.binding };
    this.lastTransfer = reply;
    return { payload, reply };
  }

  ackTransfer(commitReply) {
    return this.transfer('ack', {
      manifest_digest: commitReply.manifest_digest,
      source_revision: commitReply.source_revision,
      target_revision: commitReply.target_revision,
      restriction_digest: commitReply.restriction_digest,
      published: true,
    });
  }

  abortTransfer(txReply) {
    return this.transfer('abort', {
      source_revision: txReply.source_revision,
      source_verified: true,
    });
  }

  restrict(kind, targetRef, observedRevision, transferId) {
    return this.transfer('restrict', {
      kind,
      target_ref: targetRef,
      observed_revision: observedRevision,
      ...(transferId ? { transfer_id: transferId } : {}),
    });
  }

  reconcile(restrictReply, extra = {}) {
    return this.transfer('reconcile', {
      restriction_digest: restrictReply.restriction_digest,
      ...(restrictReply.transfer_id
        ? { source_revision: restrictReply.source_revision }
        : { target_operation_id: restrictReply.operation_id }),
      writers_stopped: true,
      restrictions_applied: true,
      ...extra,
    });
  }

  resume() {
    return this.transfer('resume', { writers_stopped: true });
  }

  // Exportable in-memory host state for layering joint-recovery tests later.
  // Never printed in sanitized rehearsal output.
  getJointRecoveryState() {
    return {
      root_index: this.rootIndex,
      binding: { ...this.grant.binding },
      grant_id: this.grant.grant_id,
      rights: [...this.grant.rights],
      token: this.grant.token,
      last_policy: this.lastPolicy ? structuredClone(this.lastPolicy) : null,
      last_transfer: this.lastTransfer ? structuredClone(this.lastTransfer) : null,
      host_doc: {
        revision: this.hostDoc.revision,
        manifest_digest: this.hostDoc.manifest_digest,
        entries: structuredClone(this.hostDoc.entries),
      },
    };
  }
}

function readScopeEntries(db, bindingId) {
  return scopeEntries(db, loadScope(db, bindingId));
}

function runOldPathClosureChecks({ engine, root, preSnapshot, legacySample, registeredLocations }) {
  const db = engine.store;
  const virtualChild = path.join(root, '__pm_j1_rehearsal_virtual_child__');
  const rootExcluded = engine.excluded(root) === true;
  const childExcluded = engine.excluded(virtualChild) === true;

  const preInvRootEmpty = Object.keys(engine.handlePreInvocation({
    workspacePath: root,
    lastUserInput: '安装依赖',
  })).length === 0;
  const preInvChildEmpty = Object.keys(engine.handlePreInvocation({
    workspacePath: virtualChild,
    lastUserInput: '安装依赖',
  })).length === 0;

  const ingestRoot = engine.ingestExternalTurns({
    workspacePath: root,
    source: 'jarvis2',
    sessionId: 'rehearsal-old-blocked-root',
    turns: [
      { turnIndex: 0, role: 'user', content: '以后用 pnpm' },
      { turnIndex: 1, role: 'assistant', content: '好的' },
    ],
  });
  const ingestChild = engine.ingestExternalTurns({
    workspacePath: virtualChild,
    source: 'jarvis2',
    sessionId: 'rehearsal-old-blocked-child',
    turns: [
      { turnIndex: 0, role: 'user', content: '以后用 pnpm' },
      { turnIndex: 1, role: 'assistant', content: '好的' },
    ],
  });
  const legacyIngestBlocked = ingestRoot.skipped === true &&
    ingestRoot.terminal === true &&
    ingestRoot.discard_payload === true &&
    ingestRoot.indexedTurns === 0 &&
    ingestChild.skipped === true &&
    ingestChild.terminal === true &&
    ingestChild.indexedTurns === 0;

  const addThrows = target => {
    try {
      engine.addMemory({ workspacePath: target, content: '以后用 pnpm' });
      return false;
    } catch (err) {
      return err instanceof ExternalMemoryError && err.code === 'excluded_workspace';
    }
  };
  const legacyAddBlocked = addThrows(root) && addThrows(virtualChild);

  const searchEmpty = engine.keywordSearch({ workspacePath: root, query: 'pnpm' }).results.length === 0 &&
    engine.keywordSearch({ workspacePath: virtualChild, query: 'pnpm' }).results.length === 0;
  const sessionSearchEmpty = engine.searchSessions({ workspacePath: root, query: '' }).total === 0;
  const snapshotEmpty = db.snapshot(root).items.length === 0 && db.snapshot(virtualChild).items.length === 0;
  const summaryEmpty = db.summary(root) === '' && db.summary(virtualChild) === '';

  let readSceneBlocked = false;
  try {
    engine.readScene({ name: root });
  } catch (err) {
    readSceneBlocked = err instanceof ExternalMemoryError && err.code === 'excluded_workspace';
  }

  const stalePublishBlocked = preSnapshot ? db.publish(preSnapshot, 'rehearsal-stale-summary') === false : true;

  let directRecordIdsChecked = 0;
  let directRecordIdsBlocked = 0;
  for (const id of legacySample.recordIds) {
    directRecordIdsChecked += 1;
    try {
      engine.getRecordById({ id });
    } catch (err) {
      if (err instanceof ExternalMemoryError && err.code === 'record_unavailable') {
        directRecordIdsBlocked += 1;
      }
    }
  }

  let directSessionsChecked = 0;
  let directSessionsBlocked = 0;
  for (const s of legacySample.sessions) {
    directSessionsChecked += 1;
    try {
      engine.readSession({ sessionId: s.sessionId, source: s.source });
    } catch (err) {
      if (err instanceof ExternalMemoryError && err.code === 'session_unavailable') {
        directSessionsBlocked += 1;
      }
    }
  }

  const siblingProbe = stripTrailingSep(root) + '-rehearsal-unmanaged-boundary';
  const siblingCoveredByAny = registeredLocations.some(loc => coversProject(loc, siblingProbe));
  const siblingBoundaryClean = siblingCoveredByAny ? true : engine.excluded(siblingProbe) === false;

  const passed = rootExcluded &&
    childExcluded &&
    preInvRootEmpty &&
    preInvChildEmpty &&
    legacyIngestBlocked &&
    legacyAddBlocked &&
    searchEmpty &&
    sessionSearchEmpty &&
    snapshotEmpty &&
    summaryEmpty &&
    readSceneBlocked &&
    stalePublishBlocked &&
    directRecordIdsBlocked === directRecordIdsChecked &&
    directSessionsBlocked === directSessionsChecked &&
    siblingBoundaryClean;

  return {
    passed,
    root_excluded: rootExcluded,
    child_excluded: childExcluded,
    pre_invocation_empty: preInvRootEmpty && preInvChildEmpty,
    legacy_ingest_blocked: legacyIngestBlocked,
    legacy_add_blocked: legacyAddBlocked,
    legacy_search_empty: searchEmpty,
    legacy_session_search_empty: sessionSearchEmpty,
    snapshot_empty: snapshotEmpty,
    summary_empty: summaryEmpty,
    read_scene_blocked: readSceneBlocked,
    stale_publish_blocked: stalePublishBlocked,
    direct_record_ids_checked: directRecordIdsChecked,
    direct_record_ids_blocked: directRecordIdsBlocked,
    direct_sessions_checked: directSessionsChecked,
    direct_sessions_blocked: directSessionsBlocked,
    sibling_boundary_clean: siblingBoundaryClean,
  };
}

function runSyntheticDecisionPhase(controller) {
  controller.syncPolicy();
  const notRetainedDenied = controller.expectError(
    () => controller.commit(controller.buildCommitBody({
      userContent: 'buildtool默认使用 synth0',
      extra: { retain: false },
    })),
    'not_retained',
    403,
  );
  const archiveFalseDenied = controller.expectError(
    () => controller.commit(controller.buildCommitBody({
      archive: false,
      userContent: 'buildtool默认使用 synth0',
    })),
    'unsupported',
    400,
  );

  const createBody = controller.buildCommitBody({
    userContent: 'buildtool默认使用 synth1',
  });
  const created = controller.commit(createBody);
  const createdActive = created.status === 'committed' &&
    created.archive === 'stored' &&
    created.learning === 'applied' &&
    created.current === 'active' &&
    Boolean(created.record_id && created.revision);

  const replay = controller.commit(createBody);
  const idempotentReplayOk = JSON.stringify(replay) === JSON.stringify(created);
  const resolved = controller.resolve(createBody);
  const resolveOk = JSON.stringify(resolved) === JSON.stringify(created);

  const conflictDenied = controller.expectError(
    () => controller.commit({ ...createBody, mode: 'archive_only' }),
    'operation_conflict',
    409,
  );

  const cancelTargetBody = controller.buildCommitBody({
    userContent: 'buildtool默认使用 synth9',
  });
  const beforeCancelUnknown = controller.resolve(cancelTargetBody).status === 'unknown';
  const cancelRes = controller.cancel(cancelTargetBody);
  const cancelledCommit = controller.commit(cancelTargetBody);
  const cancelVerified = beforeCancelUnknown &&
    cancelRes.target.status === 'cancelled' &&
    cancelledCommit.status === 'cancelled';

  const secondCreateBody = controller.buildCommitBody({
    userContent: 'linttool默认使用 lint1',
  });
  const secondCreated = controller.commit(secondCreateBody);
  const retireBody = controller.buildCommitBody({
    userContent: '取消 linttool 的默认约定',
    observed_revision: secondCreated.revision,
  });
  const retired = controller.commit(retireBody);
  const retiredResolved = controller.resolve(secondCreateBody);
  const createdTombstone = secondCreated.current === 'active' &&
    retired.status === 'committed' &&
    retired.learning === 'applied' &&
    retired.current === 'retired' &&
    retiredResolved.current === 'retired';

  const searchActive = controller.read('project_search', 'buildtool', 10);
  const recallActive = controller.read('project_recall', 'buildtool', 10);
  const searchRetired = controller.read('project_search', 'linttool', 10);
  const historyRead = controller.read('history', '', 10, { session_id: createBody.session_id });

  const searchHit = searchActive.items.length === 1 && searchRetired.items.length === 0;
  const recallHit = recallActive.items.length === 1;
  const historyStored = historyRead.items.length === 2;

  const passed = notRetainedDenied &&
    archiveFalseDenied &&
    createdActive &&
    idempotentReplayOk &&
    resolveOk &&
    conflictDenied &&
    cancelVerified &&
    createdTombstone &&
    searchHit &&
    recallHit &&
    historyStored;

  return {
    triggered: true,
    reason: 'no_existing_project_rules',
    passed,
    created_active: createdActive ? 1 : 0,
    created_tombstone: createdTombstone ? 1 : 0,
    not_retained_denied: notRetainedDenied,
    archive_false_denied: archiveFalseDenied,
    idempotent_replay_ok: idempotentReplayOk,
    resolve_ok: resolveOk,
    operation_conflict_denied: conflictDenied,
    cancel_verified: cancelVerified,
    search_hit: searchHit,
    recall_hit: recallHit,
    history_stored: historyStored,
  };
}

async function runPrecommitAbortPhase(controller, restartEngine, getDb) {
  const beforePolicy = controller.syncPolicy();
  const preBinding = { ...beforePolicy.binding };
  const preEntries = summarizeEntries(readScopeEntries(getDb(), preBinding.binding_id));

  const began = controller.beginTransfer('host', {
    transferId: controller.nextTransferId('abort'),
  });
  const beganFrozen = began.step === 'frozen' &&
    began.phase === 'frozen' &&
    began.binding.epoch !== preBinding.epoch;

  const frozenReadDenied = controller.expectError(
    () => controller.read('project_search', '', 10),
    'permission_denied',
    403,
  );
  const frozenCommitDenied = controller.expectError(
    () => controller.commit(controller.buildCommitBody({
      mode: 'archive_only',
      userContent: 'frozen check',
    })),
    'permission_denied',
    403,
  );
  const staleDuringFreezeDenied = controller.expectError(
    () => controller.call('read', {
      binding: preBinding,
      purpose: 'project_search',
      query: '',
      limit: 10,
    }),
    'stale_epoch',
    409,
  );

  const exported = controller.exportAllPages(began);
  const staged = controller.stageFromNative(began, 'abort-target-1');
  const stagedOk = staged.step === 'staged';

  await restartEngine();
  const postRestartPol = controller.syncPolicy();
  const restartKeptFrozen = postRestartPol.phase === 'frozen' &&
    postRestartPol.owner === 'native' &&
    postRestartPol.transfer_id === began.transfer_id;
  const postRestartReadDenied = controller.expectError(
    () => controller.read('project_search', '', 10),
    'permission_denied',
    403,
  );

  const stagedBinding = { ...postRestartPol.binding };
  const aborted = controller.abortTransfer(staged);
  const abortedOk = aborted.step === 'aborted' &&
    aborted.owner === 'native' &&
    aborted.phase === 'active' &&
    aborted.active_transfer_id === null &&
    aborted.binding.epoch !== stagedBinding.epoch;

  const statusAfterAbort = controller.status(began.transfer_id, preBinding);
  const statusVerified = statusAfterAbort.step === 'aborted' && statusAfterAbort.decision === null;

  const staleCommitAfterAbortDenied = controller.expectError(
    () => controller.call('transfer', {
      binding: stagedBinding,
      action: 'commit',
      operation_id: controller.nextOpId('stale-commit'),
      expected_revision: staged.scope_revision,
      transfer_id: began.transfer_id,
      manifest_digest: began.manifest_digest,
      source_revision: began.source_revision,
      target_revision: 'abort-target-1',
      restriction_digest: began.restriction_digest,
    }),
    'transfer_conflict',
    409,
  );
  const staleReadAfterAbortDenied = controller.expectError(
    () => controller.call('read', {
      binding: preBinding,
      purpose: 'project_search',
      query: '',
      limit: 10,
    }),
    'stale_epoch',
    409,
  );

  const postEntries = summarizeEntries(readScopeEntries(getDb(), preBinding.binding_id));
  const rollbackPreserved = postEntries._digests.entries === preEntries._digests.entries &&
    postEntries.active_count === preEntries.active_count &&
    postEntries.retired_count === preEntries.retired_count;
  const nativeReadRestored = controller.read('project_search', '', 30).items.length ===
    Math.min(30, postEntries.active_count);

  const passed = beganFrozen &&
    frozenReadDenied &&
    frozenCommitDenied &&
    staleDuringFreezeDenied &&
    exported.all_chunk_digests_valid &&
    exported.rebuilt_manifest_matched &&
    stagedOk &&
    restartKeptFrozen &&
    postRestartReadDenied &&
    abortedOk &&
    statusVerified &&
    staleCommitAfterAbortDenied &&
    staleReadAfterAbortDenied &&
    rollbackPreserved &&
    nativeReadRestored;

  return {
    passed,
    began_frozen: beganFrozen,
    frozen_denials_ok: frozenReadDenied && frozenCommitDenied && staleDuringFreezeDenied,
    export_digests_ok: exported.all_chunk_digests_valid && exported.rebuilt_manifest_matched,
    staged_ok: stagedOk,
    restart_while_staged_ok: restartKeptFrozen && postRestartReadDenied,
    aborted_ok: abortedOk,
    status_verified: statusVerified,
    stale_after_abort_denied: staleCommitAfterAbortDenied && staleReadAfterAbortDenied,
    rollback_entries_preserved: rollbackPreserved,
    native_read_restored: nativeReadRestored,
  };
}

async function runRoundtripPhase({
  controller,
  restartEngine,
  getEngine,
  root,
  preSnapshot,
  legacySample,
  registeredLocations,
}) {
  const getDb = () => getEngine().store;
  const prePol = controller.syncPolicy();
  const preBinding = { ...prePol.binding };
  const preEntries = summarizeEntries(readScopeEntries(getDb(), preBinding.binding_id));
  const preIsolatedCount = prePol.isolated_count;

  // Phase 1: native -> host
  const fwdBegin = controller.beginTransfer('host', {
    transferId: controller.nextTransferId('forward'),
  });
  const fwdFrozenOk = fwdBegin.step === 'frozen' &&
    fwdBegin.phase === 'frozen' &&
    fwdBegin.binding.epoch !== preBinding.epoch;

  await restartEngine();
  const fwdAfterFreezeRestart = controller.syncPolicy();
  const freezeRestartOk = fwdAfterFreezeRestart.phase === 'frozen' &&
    fwdAfterFreezeRestart.transfer_id === fwdBegin.transfer_id;

  const fwdExport = controller.exportAllPages(fwdBegin);
  const exportedSummary = summarizeEntries(fwdExport.items);
  const forwardExportDigestMatched = fwdExport.all_chunk_digests_valid &&
    fwdExport.rebuilt_manifest_matched &&
    fwdExport.manifest.entry_count === preEntries.total_count &&
    fwdExport.manifest.withdrawn_count === preEntries.retired_count &&
    fwdExport.manifest.isolated_count === preIsolatedCount &&
    exportedSummary._digests.entries === preEntries._digests.entries &&
    exportedSummary._digests.active === preEntries._digests.active &&
    exportedSummary._digests.tombstones === preEntries._digests.tombstones &&
    exportedSummary.retired_without_body_all === true;

  controller.hostDoc = {
    revision: 'host-rev-1',
    entries: structuredClone(fwdExport.items),
    manifest_digest: fwdExport.manifest_digest,
  };

  const fwdStaged = controller.stageFromNative(fwdBegin, controller.hostDoc.revision);
  const wrongTargetCommitDenied = controller.expectError(
    () => controller.transfer('commit', {
      manifest_digest: fwdStaged.manifest_digest,
      source_revision: fwdStaged.source_revision,
      target_revision: 'wrong-target-rev',
      restriction_digest: fwdStaged.restriction_digest,
    }),
    'transfer_conflict',
    409,
  );

  const { payload: fwdCommitPayload, reply: fwdCommitted } = controller.commitTransfer(fwdStaged);
  const fwdCommitOk = fwdCommitted.step === 'committed' &&
    fwdCommitted.decision?.owner === 'host' &&
    fwdCommitted.phase === 'frozen';

  await restartEngine();
  const statusCrossEpoch = controller.status(fwdBegin.transfer_id, preBinding);
  const commitRestartOk = statusCrossEpoch.step === 'committed' &&
    statusCrossEpoch.decision?.owner === 'host';
  const commitReplayReply = controller.call('transfer', fwdCommitPayload);
  const commitIdempotentOk = commitReplayReply.step === 'committed' &&
    commitReplayReply.original?.step === 'committed';
  const postCommitAbortDenied = controller.expectError(
    () => controller.abortTransfer(fwdCommitted),
    'decision_final',
    409,
  );
  const preAckReadDenied = controller.expectError(
    () => controller.read('project_search', '', 10),
    'permission_denied',
    403,
  );

  const fwdAck = controller.ackTransfer(fwdCommitted);
  const hostPol = controller.syncPolicy();
  const hostBinding = { ...hostPol.binding };
  const hostModeActive = fwdAck.step === 'active' &&
    hostPol.owner === 'host' &&
    hostPol.phase === 'active' &&
    hostPol.learn === false &&
    hostPol.search === false &&
    hostPol.recall === false &&
    hostPol.archive === true &&
    hostPol.history_read === true &&
    hostPol.host_permissions?.learn === true &&
    hostPol.host_permissions?.search === true &&
    hostPol.host_permissions?.recall === true;

  // Verify PM stripped active bodies into control metadata while in host mode.
  const hostDbEntries = readScopeEntries(getDb(), preBinding.binding_id);
  const hostControlStripped = hostDbEntries.length === preEntries.total_count &&
    hostDbEntries.every(item => !('value' in item) &&
      (item.state === 'active' ? typeof item.value_digest === 'string' : !('value_digest' in item)));

  const hostNativeLearnDenied = controller.expectError(
    () => controller.commit(controller.buildCommitBody({
      mode: 'native_learn',
      userContent: 'buildtool默认使用 deniedhost',
    })),
    'permission_denied',
    403,
  );
  const hostSearchDenied = controller.expectError(
    () => controller.read('project_search', '', 10),
    'permission_denied',
    403,
  );
  const hostRecallDenied = controller.expectError(
    () => controller.read('project_recall', '安装依赖', 10),
    'permission_denied',
    403,
  );
  const hostNotRetainedDenied = controller.expectError(
    () => controller.commit(controller.buildCommitBody({
      mode: 'archive_only',
      userContent: 'no retain in host mode',
      extra: { retain: false },
    })),
    'not_retained',
    403,
  );

  const hostArchiveBody = controller.buildCommitBody({
    mode: 'archive_only',
    userContent: 'rehearsal host archive turn',
    assistantContent: 'rehearsal host archive ack',
  });
  const hostArchiveReceipt = controller.commit(hostArchiveBody);
  const hostHistoryItems = controller.read('history', '', 10, { session_id: hostArchiveBody.session_id }).items;
  const hostArchiveOk = hostArchiveReceipt.status === 'committed' &&
    hostArchiveReceipt.archive === 'stored' &&
    hostArchiveReceipt.learning === 'not_requested' &&
    hostArchiveReceipt.current === 'none' &&
    hostHistoryItems.length === 2;

  const oldPathInHost = runOldPathClosureChecks({
    engine: getEngine(),
    root,
    preSnapshot,
    legacySample,
    registeredLocations,
  });

  // Phase 2: host -> native
  const backBegin = controller.beginTransfer('native', {
    transferId: controller.nextTransferId('reverse'),
    sourceRevision: controller.hostDoc.revision,
  });
  const backFrozenOk = backBegin.step === 'frozen' &&
    backBegin.phase === 'frozen' &&
    backBegin.source_owner === 'host' &&
    backBegin.target_owner === 'native';
  const exportInHostSourceDenied = controller.expectError(
    () => controller.call('transfer', {
      binding: { ...backBegin.binding },
      action: 'export',
      transfer_id: backBegin.transfer_id,
      cursor: 0,
    }),
    'export_unavailable',
    403,
  );

  const reverseItems = structuredClone(controller.hostDoc.entries);
  const reversePkg = buildPackage(backBegin.binding, backBegin, reverseItems, backBegin.isolated_count);
  const reverseTargetRevision = 'native-rev-1';

  let tamperedChunkDenied = true;
  let weakerManifestDenied = true;
  let tombstoneReviveDenied = null;
  let outOfOrderChunkDenied = null;

  if (reverseItems.length > 0) {
    const tamperedItems = structuredClone(reversePkg.chunks[0].items);
    tamperedItems[0] = { ...tamperedItems[0], revision: uid() };
    tamperedChunkDenied = controller.expectError(
      () => controller.transfer('stage', {
        manifest_digest: reversePkg.manifest_digest,
        source_revision: backBegin.source_revision,
        target_revision: reverseTargetRevision,
        restriction_digest: backBegin.restriction_digest,
        manifest: reversePkg.manifest,
        chunk: { ...reversePkg.chunks[0], items: tamperedItems },
      }),
      'transfer_conflict',
      409,
    );

    const emptyPkg = buildPackage(backBegin.binding, backBegin, [], backBegin.isolated_count);
    weakerManifestDenied = controller.expectError(
      () => controller.transfer('stage', {
        manifest_digest: emptyPkg.manifest_digest,
        source_revision: backBegin.source_revision,
        target_revision: reverseTargetRevision,
        restriction_digest: backBegin.restriction_digest,
        manifest: emptyPkg.manifest,
        chunk: emptyPkg.chunks[0],
      }),
      'weaker_manifest',
      409,
    );

    if (reversePkg.chunks.length > 1) {
      outOfOrderChunkDenied = controller.expectError(
        () => controller.transfer('stage', {
          manifest_digest: reversePkg.manifest_digest,
          source_revision: backBegin.source_revision,
          target_revision: reverseTargetRevision,
          restriction_digest: backBegin.restriction_digest,
          manifest: reversePkg.manifest,
          chunk: reversePkg.chunks[1],
        }),
        'transfer_conflict',
        409,
      );
    }

    const retiredIdx = reverseItems.findIndex(item => item.state === 'retired');
    if (retiredIdx !== -1 && reverseItems.length <= 12) {
      const revivedItems = structuredClone(reverseItems);
      revivedItems[retiredIdx] = {
        ...revivedItems[retiredIdx],
        state: 'active',
        value: 'synthrevive',
        revision: uid(),
        withdrawn_at: null,
      };
      const revivedPkg = buildPackage(backBegin.binding, backBegin, revivedItems, backBegin.isolated_count);
      tombstoneReviveDenied = controller.expectError(
        () => controller.transfer('stage', {
          manifest_digest: revivedPkg.manifest_digest,
          source_revision: backBegin.source_revision,
          target_revision: reverseTargetRevision,
          restriction_digest: backBegin.restriction_digest,
          manifest: revivedPkg.manifest,
          chunk: revivedPkg.chunks[0],
        }),
        'weaker_manifest',
        409,
      );
    }
  }

  let backStaged = null;
  let firstChunkIdempotentOk = true;
  let multiChunkRestartOk = null;
  let prematureCommitDenied = null;

  if (reversePkg.chunks.length === 1) {
    const stagedResult = controller.stageFromHost(backBegin, reverseItems, reverseTargetRevision);
    backStaged = stagedResult.reply;
  } else {
    const firstChunkBody = controller.transferBody('stage', {
      manifest_digest: reversePkg.manifest_digest,
      source_revision: backBegin.source_revision,
      target_revision: reverseTargetRevision,
      restriction_digest: backBegin.restriction_digest,
      manifest: reversePkg.manifest,
      chunk: reversePkg.chunks[0],
    });
    const firstReply = controller.call('transfer', firstChunkBody);
    controller.grant.binding = { ...firstReply.binding };
    controller.lastTransfer = firstReply;

    await restartEngine();
    const replayChunk = controller.call('transfer', firstChunkBody);
    firstChunkIdempotentOk = firstReply.next_index === 1 &&
      replayChunk.next_index === 1 &&
      replayChunk.original?.next_index === 1;
    multiChunkRestartOk = firstChunkIdempotentOk;

    prematureCommitDenied = controller.expectError(
      () => controller.transfer('commit', {
        manifest_digest: reversePkg.manifest_digest,
        source_revision: backBegin.source_revision,
        target_revision: reverseTargetRevision,
        restriction_digest: backBegin.restriction_digest,
      }),
      'step_conflict',
      409,
    );

    let lastReply = firstReply;
    for (let i = 1; i < reversePkg.chunks.length; i += 1) {
      const body = controller.transferBody('stage', {
        manifest_digest: reversePkg.manifest_digest,
        source_revision: backBegin.source_revision,
        target_revision: reverseTargetRevision,
        restriction_digest: backBegin.restriction_digest,
        manifest: reversePkg.manifest,
        chunk: reversePkg.chunks[i],
      });
      lastReply = controller.call('transfer', body);
      controller.grant.binding = { ...lastReply.binding };
      controller.lastTransfer = lastReply;
    }
    backStaged = lastReply;
  }
  const backStagedOk = backStaged.step === 'staged' &&
    backStaged.manifest_digest === reversePkg.manifest_digest;

  const { reply: backCommitted } = controller.commitTransfer(backStaged);
  const backCommittedOk = backCommitted.step === 'committed' &&
    backCommitted.decision?.owner === 'native' &&
    backCommitted.phase === 'frozen';

  await restartEngine();
  const backCommitPol = controller.syncPolicy();
  const backCommitRestartOk = backCommitPol.phase === 'frozen' &&
    backCommitPol.transfer_id === backBegin.transfer_id;
  const backCommitReadDenied = controller.expectError(
    () => controller.read('project_search', '', 10),
    'permission_denied',
    403,
  );
  const backPostCommitAbortDenied = controller.expectError(
    () => controller.abortTransfer(backCommitted),
    'decision_final',
    409,
  );

  const backAck = controller.ackTransfer(backCommitted);
  await restartEngine();
  const postPol = controller.syncPolicy();
  const nativeRestoredOk = backAck.step === 'active' &&
    postPol.owner === 'native' &&
    postPol.phase === 'active' &&
    postPol.learn === true &&
    postPol.search === true &&
    postPol.recall === true &&
    postPol.binding.epoch !== preBinding.epoch &&
    postPol.binding.epoch !== hostBinding.epoch;

  const postItems = readScopeEntries(getDb(), preBinding.binding_id);
  const postEntries = summarizeEntries(postItems);

  const countsPreserved = postEntries.total_count === preEntries.total_count &&
    postEntries.active_count === preEntries.active_count &&
    postEntries.retired_count === preEntries.retired_count &&
    postEntries.search_only_count === preEntries.search_only_count &&
    postEntries.default_count === preEntries.default_count &&
    postPol.isolated_count === preIsolatedCount;
  const activeDigestPreserved = postEntries._digests.active === preEntries._digests.active;
  const tombstonesDigestPreserved = postEntries._digests.tombstones === preEntries._digests.tombstones &&
    postEntries.retired_without_body_all === true;
  const entriesDigestPreserved = postEntries._digests.entries === preEntries._digests.entries;
  const manifestDigestsDistinct = fwdBegin.manifest_digest !== reversePkg.manifest_digest;

  const postSearchCount = controller.read('project_search', '', 30).items.length;
  const postSearchMatches = postSearchCount === Math.min(30, postEntries.active_count);

  let recallVisibilityOk = true;
  const defaultActive = postItems.find(item => item.state === 'active' && item.visibility === 'default');
  if (defaultActive) {
    const snippet = decisionText(defaultActive.topic, defaultActive.value);
    const probeQuery = topicKey(defaultActive.topic) === '包管理器' ? '安装依赖' : defaultActive.topic;
    if (relevantDecision({ family: 'work', type: 'project_rule', content: snippet }, probeQuery)) {
      const recallHits = controller.read('project_recall', probeQuery, 30).items;
      if (!recallHits.some(hit => hit.ref === defaultActive.ref)) recallVisibilityOk = false;
    }
  }
  const searchOnlyActive = postItems.find(item => item.state === 'active' && item.visibility === 'search_only');
  if (searchOnlyActive) {
    const probeQuery = topicKey(searchOnlyActive.topic) === '包管理器' ? '安装依赖' : searchOnlyActive.topic;
    const recallHits = controller.read('project_recall', probeQuery, 30).items;
    const searchHits = controller.read('project_search', searchOnlyActive.topic, 30).items;
    if (recallHits.some(hit => hit.ref === searchOnlyActive.ref) ||
        !searchHits.some(hit => hit.ref === searchOnlyActive.ref)) {
      recallVisibilityOk = false;
    }
  }

  // Stale request denials after roundtrip
  const stalePreForwardReadDenied = controller.expectError(
    () => controller.call('read', { binding: preBinding, purpose: 'project_search', query: '', limit: 10 }),
    'stale_epoch',
    409,
  );
  const staleHostReadDenied = controller.expectError(
    () => controller.call('read', { binding: hostBinding, purpose: 'project_search', query: '', limit: 10 }),
    'stale_epoch',
    409,
  );
  const stalePreForwardPolicyDenied = controller.expectError(
    () => controller.call('policy', { binding: preBinding }),
    'stale_epoch',
    409,
  );
  const stalePreForwardCommitDenied = controller.expectError(
    () => controller.call('commit', {
      ...controller.buildCommitBody({ mode: 'archive_only', userContent: 'stale commit test' }),
      binding: preBinding,
    }),
    'stale_epoch',
    409,
  );
  const wrongBindingDenied = controller.expectError(
    () => controller.call('policy', { binding: { ...postPol.binding, profile_id: 'other-profile' } }),
    'binding_mismatch',
    403,
  );
  const badTokenDenied = controller.expectError(
    () => controller.call('policy', { binding: postPol.binding }, { token: '0'.repeat(64) }),
    'unauthorized',
    401,
  );

  const staleRequestDenials = {
    passed: stalePreForwardReadDenied &&
      staleHostReadDenied &&
      stalePreForwardPolicyDenied &&
      stalePreForwardCommitDenied &&
      wrongBindingDenied &&
      badTokenDenied,
    stale_pre_forward_read_denied: stalePreForwardReadDenied,
    stale_host_read_denied: staleHostReadDenied,
    stale_policy_epoch_denied: stalePreForwardPolicyDenied,
    stale_commit_epoch_denied: stalePreForwardCommitDenied,
    binding_mismatch_denied: wrongBindingDenied,
    invalid_token_denied: badTokenDenied,
  };

  const oldPathPostRoundtrip = runOldPathClosureChecks({
    engine: getEngine(),
    root,
    preSnapshot,
    legacySample,
    registeredLocations,
  });

  const roundtripPassed = fwdFrozenOk &&
    freezeRestartOk &&
    forwardExportDigestMatched &&
    wrongTargetCommitDenied &&
    fwdCommitOk &&
    commitRestartOk &&
    commitIdempotentOk &&
    postCommitAbortDenied &&
    preAckReadDenied &&
    hostModeActive &&
    hostControlStripped &&
    hostNativeLearnDenied &&
    hostSearchDenied &&
    hostRecallDenied &&
    hostNotRetainedDenied &&
    hostArchiveOk &&
    oldPathInHost.passed &&
    backFrozenOk &&
    exportInHostSourceDenied &&
    tamperedChunkDenied &&
    weakerManifestDenied &&
    (outOfOrderChunkDenied === null || outOfOrderChunkDenied === true) &&
    (tombstoneReviveDenied === null || tombstoneReviveDenied === true) &&
    backStagedOk &&
    firstChunkIdempotentOk &&
    (multiChunkRestartOk === null || multiChunkRestartOk === true) &&
    (prematureCommitDenied === null || prematureCommitDenied === true) &&
    backCommittedOk &&
    backCommitRestartOk &&
    backCommitReadDenied &&
    backPostCommitAbortDenied &&
    nativeRestoredOk &&
    countsPreserved &&
    activeDigestPreserved &&
    tombstonesDigestPreserved &&
    entriesDigestPreserved &&
    manifestDigestsDistinct &&
    postSearchMatches &&
    recallVisibilityOk &&
    staleRequestDenials.passed &&
    oldPathPostRoundtrip.passed;

  return {
    roundtrip: {
      passed: roundtripPassed,
      forward_ok: fwdFrozenOk && freezeRestartOk && forwardExportDigestMatched && fwdCommitOk && commitRestartOk && commitIdempotentOk,
      forward_chunk_count: fwdExport.page_count,
      forward_export_digest_matched: forwardExportDigestMatched,
      wrong_target_commit_denied: wrongTargetCommitDenied,
      post_commit_abort_denied: postCommitAbortDenied && backPostCommitAbortDenied,
      host_mode_enforced: hostModeActive && hostControlStripped && hostNativeLearnDenied && hostSearchDenied && hostRecallDenied && hostNotRetainedDenied,
      host_control_stripped: hostControlStripped,
      host_archive_ok: hostArchiveOk,
      host_old_path_closed: oldPathInHost.passed,
      reverse_ok: backFrozenOk && exportInHostSourceDenied && backStagedOk && firstChunkIdempotentOk && backCommittedOk && backCommitRestartOk && backCommitReadDenied && nativeRestoredOk,
      reverse_chunk_count: reversePkg.chunks.length,
      tampered_chunk_denied: tamperedChunkDenied,
      weaker_manifest_denied: weakerManifestDenied,
      out_of_order_chunk_denied: outOfOrderChunkDenied,
      multi_chunk_restart_ok: multiChunkRestartOk,
      premature_commit_denied: prematureCommitDenied,
      tombstone_revive_denied: tombstoneReviveDenied,
      counts_preserved: countsPreserved,
      active_count: postEntries.active_count,
      retired_count: postEntries.retired_count,
      search_only_count: postEntries.search_only_count,
      isolated_count: postPol.isolated_count,
      active_digest_preserved: activeDigestPreserved,
      tombstones_digest_preserved: tombstonesDigestPreserved,
      entries_digest_preserved: entriesDigestPreserved,
      manifest_digests_distinct: manifestDigestsDistinct,
      post_search_matches: postSearchMatches,
      recall_visibility_ok: recallVisibilityOk,
      restarts_verified: freezeRestartOk && commitRestartOk && backCommitRestartOk && nativeRestoredOk,
    },
    stale_request_denials: staleRequestDenials,
    old_path_closure_post: oldPathPostRoundtrip,
  };
}

function statRootsReadOnly(roots) {
  return roots.map(root => {
    try {
      const st = fs.statSync(root, { bigint: true });
      return {
        exists: true,
        is_dir: st.isDirectory(),
        dev: String(st.dev),
        ino: String(st.ino),
        mtime_ns: String(st.mtimeNs),
      };
    } catch {
      return { exists: false };
    }
  });
}

function checkNoDaemonFiles(dirs) {
  for (const dir of dirs) {
    for (const file of DAEMON_MARKER_FILES) {
      if (fs.existsSync(path.join(dir, file))) return false;
    }
  }
  return true;
}

function createSilentEngine(cfg) {
  const engine = new PrimeMemoryEngine(cfg);
  engine.logger = { info() {}, warn() {}, error() {}, debug() {} };
  return engine;
}

export async function runRehearsal(scratchRoot, planPath, options = {}) {
  const keepOpen = options.keepOpen === true;
  const layout = validateAndPrepareScratchCopy(scratchRoot, planPath);
  const preRootStats = statRootsReadOnly(layout.roots);

  const envMap = createSandboxedEnv(layout);
  const restoreEnv = applySandboxedEnv(envMap);

  let engine = null;
  let released = false;

  const cleanup = async () => {
    if (released) return;
    released = true;
    try {
      await engine?.dispose();
    } finally {
      engine = null;
      restoreEnv();
    }
  };

  try {
    const rebindReport = rebindThrowawayCopy(layout.dbDir);
    const cfg = loadPluginConfig();
    if (cfg.kernel !== 'independent' ||
        resolveRealPathForMatch(cfg.memoryDir) !== resolveRealPathForMatch(layout.dbDir)) {
      throw new RehearsalError('sandbox_config_mismatch');
    }

    // Offline phase: inspect pre-state & register ALL roots BEFORE PrimeMemoryEngine.init(),
    // so applyPolicy() never masks pending legacy jobs or paused scopes.
    let preDbState;
    let postRegisterJobsCount = 0;
    const rootRecords = [];
    const registeredLocations = [];
    const preSnapshots = new Map();
    const legacySamples = new Map();
    const grantsByRootIndex = new Map();
    const managedLocalRecordIds = new Set();

    const offlineDb = new CoreStore(layout.dbDir);
    try {
      preDbState = inspectDatabaseState(offlineDb);
      const localRows = offlineDb.all("SELECT id, workspace FROM records WHERE owner='@local'");

      for (let i = 0; i < layout.roots.length; i += 1) {
        const root = layout.roots[i];
        const diag = analyzeRootBlockers(offlineDb, root, cfg, registeredLocations);
        legacySamples.set(i, diag.legacySample);
        if (diag.location) {
          preSnapshots.set(i, offlineDb.snapshot(root));
        }

        const regPlan = {
          root,
          controller_id: 'rehearsal-jarvis-sim',
          profile_id: 'rehearsal-profile',
          workspace_id: 'rehearsal-ws-' + i,
          rights: [...FULL_RIGHTS],
          permissions: { ...FULL_PERMISSIONS },
          writers_stopped: true,
          legacy_reconciled: true,
        };

        let grant = null;
        let registerError = null;
        try {
          grant = registerProject(offlineDb, regPlan, cfg);
        } catch (err) {
          registerError = sanitizeErrorCode(err);
        }

        if (grant) {
          const registeredScope = loadScope(offlineDb, grant.binding.binding_id);
          registeredLocations.push(registeredScope.location);
          grantsByRootIndex.set(i, grant);
          for (const row of localRows) {
            if (row.workspace && coversProject(registeredScope.location, row.workspace)) {
              managedLocalRecordIds.add(row.id);
            }
          }
          const adoptedSummary = summarizeEntries(readScopeEntries(offlineDb, grant.binding.binding_id));
          rootRecords.push({
            root_index: i,
            registered: true,
            register_error: null,
            blockers: diag.blockers,
            legacy_inventory: diag.inventory,
            adopted: {
              total_count: adoptedSummary.total_count,
              active_count: adoptedSummary.active_count,
              retired_count: adoptedSummary.retired_count,
              search_only_count: adoptedSummary.search_only_count,
              default_count: adoptedSummary.default_count,
              retired_without_body_all: adoptedSummary.retired_without_body_all,
              isolated_count: registeredScope.state.isolated,
            },
            self_check: null,
            old_path_closure_pre: null,
            synthetic_decision: { triggered: false, reason: 'existing_project_rules_present' },
            precommit_abort: null,
            roundtrip: null,
            stale_request_denials: null,
            old_path_closure_post: null,
            rehearsal_passed: false,
          });
        } else {
          rootRecords.push({
            root_index: i,
            registered: false,
            register_error: registerError,
            blockers: diag.blockers,
            legacy_inventory: diag.inventory,
            adopted: null,
            self_check: null,
            old_path_closure_pre: null,
            synthetic_decision: { triggered: false, reason: 'registration_blocked' },
            precommit_abort: null,
            roundtrip: null,
            stale_request_denials: null,
            old_path_closure_post: null,
            rehearsal_passed: false,
          });
        }
      }
      postRegisterJobsCount = offlineDb.one('SELECT count(*) AS n FROM jobs').n;
    } finally {
      offlineDb.close();
    }

    // Boot real PrimeMemoryEngine in-process (no HTTP server, no daemon, no model, no network).
    engine = createSilentEngine(cfg);
    await engine.init();

    const restartEngine = async () => {
      await engine.dispose();
      engine = createSilentEngine(cfg);
      await engine.init();
      return engine;
    };
    const getEngine = () => engine;
    const getDb = () => engine.store;

    const controllers = new Map();
    for (const [rootIndex, grant] of grantsByRootIndex.entries()) {
      controllers.set(rootIndex, new SimulatedJarvisController({
        rootIndex,
        grant,
        getEngine,
      }));
    }

    for (const rec of rootRecords) {
      if (!rec.registered) continue;
      const idx = rec.root_index;
      const root = layout.roots[idx];
      const controller = controllers.get(idx);

      rec.self_check = controller.selfCheck();
      controller.syncPolicy();

      rec.old_path_closure_pre = runOldPathClosureChecks({
        engine: getEngine(),
        root,
        preSnapshot: preSnapshots.get(idx) ?? null,
        legacySample: legacySamples.get(idx) ?? { recordIds: [], sessions: [] },
        registeredLocations,
      });

      if (rec.adopted.total_count === 0) {
        rec.synthetic_decision = runSyntheticDecisionPhase(controller);
      }

      rec.precommit_abort = await runPrecommitAbortPhase(controller, restartEngine, getDb);

      const rt = await runRoundtripPhase({
        controller,
        restartEngine,
        getEngine,
        root,
        preSnapshot: preSnapshots.get(idx) ?? null,
        legacySample: legacySamples.get(idx) ?? { recordIds: [], sessions: [] },
        registeredLocations,
      });
      rec.roundtrip = rt.roundtrip;
      rec.stale_request_denials = rt.stale_request_denials;
      rec.old_path_closure_post = rt.old_path_closure_post;

      rec.rehearsal_passed = Boolean(
        rec.self_check?.ok &&
        rec.old_path_closure_pre?.passed &&
        (!rec.synthetic_decision.triggered || rec.synthetic_decision.passed) &&
        rec.precommit_abort?.passed &&
        rec.roundtrip?.passed &&
        rec.stale_request_denials?.passed &&
        rec.old_path_closure_post?.passed,
      );
    }

    // Cross-scope isolation checks when >= 2 roots are registered.
    let crossScopeDenialsPassed = null;
    const registeredIndices = [...controllers.keys()];
    if (registeredIndices.length >= 2) {
      const a = controllers.get(registeredIndices[0]);
      const b = controllers.get(registeredIndices[1]);
      const polA = a.syncPolicy();
      const polB = b.syncPolicy();
      const aDeniedOnB = a.expectError(
        () => a.call('policy', { binding: polB.binding }),
        'binding_mismatch',
        403,
      );
      const bDeniedOnA = b.expectError(
        () => b.call('read', { binding: polA.binding, purpose: 'project_search', query: '', limit: 10 }),
        'binding_mismatch',
        403,
      );
      crossScopeDenialsPassed = aDeniedOnB && bDeniedOnA;
    }

    // Check managed legacy records never leak into global listRecords or graph overview.
    let managedLeakedInList = 0;
    let managedLeakedInGraph = 0;
    if (managedLocalRecordIds.size > 0) {
      for (const tab of ['active', 'retired']) {
        for (let page = 1; ; page += 1) {
          const res = engine.listRecords({ tab, page, pageSize: 100 });
          for (const item of res.items) {
            if (managedLocalRecordIds.has(item.id)) managedLeakedInList += 1;
          }
          if (res.items.length === 0 || page * 100 >= res.total) break;
        }
      }
      const graph = engine.getGraphOverview();
      for (const node of graph.nodes) {
        if (managedLocalRecordIds.has(node.id)) managedLeakedInGraph += 1;
      }
    }

    const postDbState = inspectDatabaseState(engine.store, preDbState.events.count);
    const inputPrefixCheck = verifyEventChain(engine.store, rebindReport.input_events_count);
    const legacyPreservation = verifyLegacyPreservation(preDbState, postDbState);

    const checkpointPath = path.join(layout.dbDir, 'project-checkpoint.json');
    const checkpointPresent = fs.existsSync(checkpointPath);
    const dbCheckpointMeta = engine.store.meta('project_checkpoint') || null;
    const checkpointMatchesDb = registeredIndices.length > 0
      ? checkpointPresent && fs.readFileSync(checkpointPath, 'utf8') === dbCheckpointMeta
      : !checkpointPresent && dbCheckpointMeta === null;

    if (!keepOpen) {
      await cleanup();
    }

    const postRootStats = statRootsReadOnly(layout.roots);
    const projectDirsUntouched = preRootStats.length === postRootStats.length &&
      preRootStats.every((pre, i) => JSON.stringify(pre) === JSON.stringify(postRootStats[i]));
    const inputCheck = layout.verifyInputUntouched();
    const noDaemonFiles = checkNoDaemonFiles([layout.dbDir, layout.pluginDataDir, layout.runDir]);

    const rootsRegistered = rootRecords.filter(r => r.registered).length;
    const rootsBlocked = rootRecords.length - rootsRegistered;
    const rootsRehearsalPassed = rootRecords.filter(r => r.registered && r.rehearsal_passed).length;
    const rootsRehearsalFailed = rootsRegistered - rootsRehearsalPassed;

    const inputPrefixPreserved = rebindReport.input_events_sha256 === inputPrefixCheck.prefix_sha256;
    const eventsPrefixPreserved = preDbState._digests.events_full === postDbState._digests.events_prefix &&
      inputPrefixPreserved;
    const eventsIntegrityOk = rebindReport.input_events_valid &&
      preDbState.events.valid &&
      postDbState.events.valid &&
      eventsPrefixPreserved &&
      postDbState.events.count >= preDbState.events.count;

    const globalChecksPassed = Boolean(
      inputCheck.ok &&
      noDaemonFiles &&
      projectDirsUntouched &&
      rebindReport.grants_remaining === 0 &&
      rebindReport.legacy_identity_rotated &&
      legacyPreservation.all_preserved &&
      eventsIntegrityOk &&
      postDbState.integrity_check_ok &&
      checkpointMatchesDb &&
      managedLeakedInList === 0 &&
      managedLeakedInGraph === 0 &&
      (crossScopeDenialsPassed === null || crossScopeDenialsPassed === true),
    );

    const overallOk = globalChecksPassed &&
      rootsBlocked === 0 &&
      rootsRehearsalFailed === 0 &&
      rootsRegistered === rootRecords.length;

    const totalIsolated = rootRecords.reduce((sum, r) => sum + (r.adopted?.isolated_count ?? 0), 0);

    const report = {
      ok: overallOk,
      rehearsal_completed: true,
      summary: {
        roots_total: rootRecords.length,
        roots_registered: rootsRegistered,
        roots_blocked: rootsBlocked,
        roots_rehearsal_passed: rootsRehearsalPassed,
        roots_rehearsal_failed: rootsRehearsalFailed,
      },
      input_integrity: {
        marker_valid: true,
        input_sha256_matched_marker: true,
        input_untouched_post_run: inputCheck.ok,
        input_entries_unchanged: inputCheck.entries_unchanged,
        input_sha256_unchanged: inputCheck.sha256_unchanged,
        pre_state: rebindReport.pre_state,
      },
      sandbox_isolation: {
        copy_inside_scratch: true,
        plan_inside_scratch_outside_repo: true,
        no_daemon_files_created: noDaemonFiles,
        project_dirs_untouched: projectDirsUntouched,
        grants_severed: rebindReport.grants_severed,
        grants_remaining: rebindReport.grants_remaining,
        legacy_identity_rotated: rebindReport.legacy_identity_rotated,
      },
      pre_checks: {
        user_version: preDbState.user_version,
        integrity_check_ok: preDbState.integrity_check_ok,
        records: preDbState.records,
        sessions_count: preDbState.sessions_count,
        turns_count: preDbState.turns_count,
        history_fts_count: preDbState.history_fts_count,
        evidence_count: preDbState.evidence_count,
        jobs_count: preDbState.jobs_count,
        scopes_count: preDbState.scopes_count,
        scopes_paused_count: preDbState.scopes_paused_count,
        quarantine_count: preDbState.quarantine_count,
        guards_count: preDbState.guards_count,
        receipts_count: preDbState.receipts_count,
        legacy_rows_count: preDbState.legacy_rows_count,
        legacy_rows_restricted_count: preDbState.legacy_rows_restricted_count,
        legacy_orphans_count: preDbState.legacy_orphans_count,
        legacy_sessions_count: preDbState.legacy_sessions_count,
        legacy_history_quarantine_count: preDbState.legacy_history_quarantine_count,
        events_count: preDbState.events.count,
        events_chain_valid: preDbState.events.valid,
      },
      post_checks: {
        user_version: postDbState.user_version,
        integrity_check_ok: postDbState.integrity_check_ok,
        checkpoint_present: checkpointPresent,
        checkpoint_matches_db: checkpointMatchesDb,
        jobs_count_post_register: postRegisterJobsCount,
        jobs_count_post_boot: postDbState.jobs_count,
        scopes_count: postDbState.scopes_count,
        j1: postDbState.j1,
      },
      legacy_preservation: legacyPreservation,
      events_integrity: {
        input_count: rebindReport.input_events_count,
        pre_register_count: preDbState.events.count,
        post_count: postDbState.events.count,
        added_count: postDbState.events.count - rebindReport.input_events_count,
        input_chain_valid: rebindReport.input_events_valid,
        pre_chain_valid: preDbState.events.valid,
        pre_prefix_preserved: eventsPrefixPreserved,
        post_chain_valid: postDbState.events.valid,
      },
      isolation_summary: {
        total_isolated_legacy_records: totalIsolated,
        managed_leaked_in_list_records: managedLeakedInList,
        managed_leaked_in_graph: managedLeakedInGraph,
        cross_scope_denials_passed: crossScopeDenialsPassed,
      },
      roots: rootRecords,
    };

    if (!keepOpen) {
      return { report };
    }

    const session = {
      runDir: layout.runDir,
      dbDir: layout.dbDir,
      configPath: layout.configPath,
      scratchReal: layout.scratchReal,
      cfg,
      engine,
      controllers,
      getEngine,
      restartEngine,
      openStore(storeOpts = {}) {
        return new CoreStore(layout.dbDir, storeOpts);
      },
      getCheckpointBytes() {
        return fs.existsSync(checkpointPath) ? fs.readFileSync(checkpointPath, 'utf8') : null;
      },
      getJointRecoveryStates() {
        const states = new Map();
        for (const [rootIndex, ctrl] of controllers.entries()) {
          states.set(rootIndex, ctrl.getJointRecoveryState());
        }
        return states;
      },
      verifyInputUntouched: layout.verifyInputUntouched,
      close: cleanup,
    };

    return { report, session };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const entry = realpathSafe(path.resolve(process.argv[1]));
    const self = realpathSafe(fileURLToPath(import.meta.url));
    return Boolean(entry && self && pathKey(entry) === pathKey(self));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const args = process.argv.slice(2);
  (async () => {
    try {
      if (args.length !== 2) throw new RehearsalError('usage_scratch_and_plan_required');
      const { report } = await runRehearsal(args[0], args[1]);
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      process.exitCode = report.ok ? 0 : 1;
    } catch (err) {
      process.stderr.write(JSON.stringify({ ok: false, error: sanitizeErrorCode(err) }) + '\n');
      process.exitCode = 1;
    }
  })();
}
