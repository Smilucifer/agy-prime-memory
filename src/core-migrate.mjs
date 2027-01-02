// Offline adapter. The native distribution never imports the legacy runtime.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CoreStore, digest, fail, identifier, uid } from './core-store.mjs';
import { explicitPreference, topicId } from './core-learning.mjs';
import { recordChoice } from './decisions.mjs';
import { isExcludedWorkspacePath, resolveRealPathForMatch } from './config.mjs';
import { computeExternalExtKey, EXTERNAL_SOURCE_ID_RE } from './external-memory.mjs';
import { shortId, sessionKey } from './memory-policy.mjs';
import { atomicWriteTextSync } from './atomic-file.mjs';
import { exportLegacy, compareExport, tombstone, validateLegacyExportable } from './legacy-roundtrip.mjs';

const personal = 'jarvis2-personal';
const hash = (...parts) => digest(JSON.stringify(parts));
const write = (destination, body) => atomicWriteTextSync(destination, JSON.stringify(body, null, 2) + '\n', { mode: 0o600 });
const read = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const statusFile = dir => path.join(dir, 'migration.json');
const optional = (file, fallback) => fs.existsSync(file) ? read(file) : fallback;
const HEX64 = /^[a-f0-9]{64}$/;
const HEX40 = /^[a-f0-9]{40}$/;
const HEX16 = /^[a-f0-9]{16}$/;
const ALLOWED_ATTESTATION_KINDS = new Set([
  'host_commit_receipt',
  'jarvis-pm-commit-evidence.v1',
  'legacy_dispatch_export',
  'signed_attestation',
]);

function lines(file, repairs) {
  if (!fs.existsSync(file)) return [];
  if (!fs.lstatSync(file).isFile()) fail('invalid_journal');
  const result = [];
  let number = 0;
  const text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));
  for (const raw of text.split(/\r?\n/)) {
    number++;
    if (!raw.trim()) continue;
    const prefix = repairs && raw.match(/^\0+(?=\{)/)?.[0];
    let item;
    try { item = JSON.parse(prefix ? raw.slice(prefix.length) : raw); }
    catch { fail('invalid_journal'); }
    if (!item || typeof item !== 'object') fail('invalid_journal');
    if (prefix) {
      const entry = { file: path.basename(file), line: number, zeros: prefix.length, sha256: digest(raw) };
      repairs.set(item, entry);
    }
    result.push(item);
  }
  return result;
}

const time = x => x == null || x === '' ? null : Number.isFinite(+x) ? +x : Date.parse(x);
const fileHash = file => digest(fs.readFileSync(file));
const turnRef = (source, session, ws, n, role) =>
  hash(String(source || '').trim().toLowerCase(), session, ws, n, role);

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err?.code === 'EPERM'; }
}

function assertNoLiveDaemon(dir) {
  const desc = optional(path.join(dir, 'agy-prime-memory-daemon.json'), null);
  if (desc && Number.isInteger(desc.pid) && desc.pid !== process.pid && isPidAlive(desc.pid)) {
    fail('stop_daemon_first');
  }
}

function checkRepair(version, r, workspace, repairs) {
  if (!repairs.has(version)) return;
  if (!r || version.id !== r.record_id || version.content !== r.content ||
     version.family !== r.family || version.type !== r.type || (version.version ?? 0) !== r.version ||
     resolveRealPathForMatch(version.workspaceId || '') !== workspace ||
     (version.scope || 'global') !== r.scope || (version.extKey || '') !== (r.ext_key || '') ||
     (version.repoKeyName || '') !== (r.repo_key_name || '') ||
     (version.repoKeyOwner || '') !== (r.repo_key_owner || '') ||
     (version.applicability || '') !== (r.applicability || '')) fail('unverified_repair');
}

// The archive is private. Do not place anchors, repository names or legacy
// metadata inside public record attributes. A legacy reference is not consent.
function rememberBaseline(db, r, meta, restricted, journal) {
  const { metadata_json, content, ...fields } = r;
  const baseline = JSON.stringify({ ...fields, journal, contentHash: digest(content), metadata: meta });
  db.run('INSERT INTO legacy_rows VALUES(?,?,?,?)', r.record_id, baseline, digest(baseline), Number(restricted));
  const anchors = meta.dsh_source_anchors ?? [];
  if (!Array.isArray(anchors)) fail('invalid_legacy_evidence');
  for (const anchor of anchors) {
    db.run('INSERT OR IGNORE INTO evidence(record,turn,blocked) VALUES(?,?,1)',
      r.record_id, 'legacy:' + hash(anchor));
  }
}

function archiveOrphan(db, id, entries, plan) {
  const allowed = plan.sources ?? ['secondbrain', personal];
  if (entries.some(v => isExcludedWorkspacePath(v.workspaceId, plan.excludedWorkspaces) ||
      (v.metadata?.origin === 'external-http' && !allowed.includes(v.metadata.externalSource)))) return;
  const payload = JSON.stringify(entries);
  db.run('INSERT INTO legacy_orphans VALUES(?,?,?)', id, payload, digest(payload));
  db.run("INSERT INTO quarantine VALUES('legacy_orphan',?,'missing_main_record')", id);
  for (const entry of entries) {
    if (entry.extKey) db.run("INSERT OR IGNORE INTO quarantine VALUES('legacy_key',?,'unconfirmed_key')", entry.extKey);
  }
}

function frozen(file, fn) {
  if (!fs.existsSync(file) || !fs.lstatSync(file).isFile() ||
      ['-wal', '-journal'].some(s => fs.existsSync(file + s) && fs.statSync(file + s).size)) {
    fail('consistent_offline_copy_required');
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; BEGIN');
    if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') fail('invalid_snapshot');
    return fn(db);
  } finally { db.close(); }
}

function readHost(plan) {
  const bindings = new Map();
  const tombstones = new Set();
  const activeSaveBindings = new Set();
  if (!plan) return { bindings, tombstones, activeSaveBindings };
  frozen(plan.receipts, db => {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    const hasSaveBindings = tables.has('save_bindings');
    if (hasSaveBindings) {
      for (const r of db.prepare('SELECT keyHash, fingerprint FROM save_bindings').all()) {
        if (typeof r.keyHash !== 'string' || !HEX40.test(r.keyHash)) continue;
        if (r.fingerprint === '') tombstones.add(r.keyHash);
        else if (typeof r.fingerprint === 'string' && r.fingerprint.length > 0) activeSaveBindings.add(r.keyHash);
      }
    }
    if (tables.has('receipts') && plan.scope) {
      const cols = new Set(db.prepare('PRAGMA table_info(receipts)').all().map(c => c.name));
      const hasRetiredCols = cols.has('retired') && cols.has('retiredAt');
      for (const r of db.prepare('SELECT * FROM receipts WHERE scope=?').all(plan.scope)) {
        const key = hash(plan.scope, r.id);
        if (computeExternalExtKey(personal, key) !== r.keyHash || bindings.has(r.keyHash)) fail('invalid_host_binding');
        const retiredReceipt = hasRetiredCols && Number(r.retired) === 1;
        if (retiredReceipt) {
          const validRetiredAt = Number.isFinite(Number(r.retiredAt)) && Number(r.retiredAt) > 0;
          const tombstonePresent = !hasSaveBindings || tombstones.has(r.keyHash);
          const invalidRetiredReceipt = !validRetiredAt || activeSaveBindings.has(r.keyHash) || !tombstonePresent;
          bindings.set(r.keyHash, { ...r, key, retiredReceipt: true, invalidRetiredReceipt });
        } else {
          bindings.set(r.keyHash, { ...r, key, retiredReceipt: false, tombstoneConflict: tombstones.has(r.keyHash) });
        }
      }
    }
    if (tables.has('assistant_preferences') && plan.space) {
      const r = db.prepare('SELECT * FROM assistant_preferences WHERE space=?').get(plan.space);
      if (r) {
        const key = identifier(r.externalKey);
        const index = computeExternalExtKey(personal, key);
        if (bindings.has(index)) fail('ambiguous_host_key');
        bindings.set(index, { ...r, key, preferences: true, retiredPreference: false, tombstoneConflict: tombstones.has(index) });
      }
    }
    if (tables.has('retired_preferences') && plan.space) {
      for (const rp of db.prepare('SELECT * FROM retired_preferences WHERE space=?').all(plan.space)) {
        const key = identifier(rp.externalKey);
        const index = computeExternalExtKey(personal, key);
        if (rp.keyHash !== index) fail('invalid_host_binding');
        if (bindings.has(index)) fail('ambiguous_host_key');
        const validRetiredAt = Number.isFinite(Number(rp.retiredAt)) && Number(rp.retiredAt) > 0;
        const tombstonePresent = !hasSaveBindings || tombstones.has(index);
        const invalidRetiredReceipt = !validRetiredAt || activeSaveBindings.has(index) || !tombstonePresent;
        bindings.set(index, { ...rp, key, preferences: true, retiredPreference: true, invalidRetiredReceipt });
      }
    }
  });
  return { bindings, tombstones, activeSaveBindings };
}

function collect(dir) {
  const daily = new Map(), journal = new Map(), repairs = new Map();
  const records = path.join(dir, 'records');
  if (fs.existsSync(records) && !fs.lstatSync(records).isDirectory()) fail('invalid_journal');
  for (const name of fs.existsSync(records) ? fs.readdirSync(records) : []) {
    if (!name.endsWith('.jsonl')) continue;
    for (const item of lines(path.join(records, name), repairs)) {
      const id = identifier(item.id);
      if (!daily.has(id)) daily.set(id, []);
      daily.get(id).push(item);
    }
  }
  for (const event of lines(path.join(dir, 'retire-journal.jsonl'))) {
    if (typeof event.ts === 'string') event.ts = Date.parse(event.ts);
    if (!['restore', 'retire'].includes(event.ev) || !Number.isFinite(event.ts)) fail('invalid_journal');
    const id = identifier(event.id);
    const old = journal.get(id);
    if (old && (old.ts > event.ts || (old.ts === event.ts && old.ev !== event.ev) || old.ev === 'ambiguous')) {
      journal.set(id, { ev: 'ambiguous' });
    } else journal.set(id, event);
  }
  return { daily, journal, repairs };
}

function migrateRows(db, source, plan, bundle) {
  const { daily, journal, repairs } = collect(source);
  let duplicateRetired = 0, restricted = 0, tombstonesMigrated = 0;
  const hostState = plan.restored
    ? { bindings: plan.restored, tombstones: new Set() }
    : readHost(plan.jarvis);
  const host = hostState.bindings;
  const tombstones = hostState.tombstones;
  const counts = { active: 0, retired: 0, quarantined: 0, excluded: 0 };
  const quarantine = (ref, reason) => db.run("INSERT OR REPLACE INTO quarantine VALUES('legacy',?,?)", ref, reason);
  const allowed = new Set(plan.sources || ['secondbrain', personal]);
  frozen(path.join(source, 'memory.db'), legacy => {
    for (const r of legacy.prepare('SELECT * FROM l1_records ORDER BY record_id').iterate()) {
      const id = identifier(r.record_id);
      const versions = daily.get(id) || [];
      const event = journal.get(id);
      daily.delete(id);
      journal.delete(id);
      const meta = JSON.parse(r.metadata_json || '{}');
      const workspace = resolveRealPathForMatch(r.workspace_id || '');
      for (const v of versions) checkRepair(v, r, workspace, repairs);
      const external = meta.origin === 'external-http';
      const owner = external ? meta.externalSource : '@local';
      if (isExcludedWorkspacePath(workspace, plan.excludedWorkspaces) || (external && !allowed.has(owner))) {
        counts.excluded++; continue;
      }
      if (external && (!EXTERNAL_SOURCE_ID_RE.test(owner) || !HEX40.test(r.ext_key))) fail('unbound_external_row');
      const binding = owner === personal ? host.get(r.ext_key) : null;
      const legacyTombstone = owner === personal && !binding && tombstones.has(r.ext_key);
      const decision = external ? null : recordChoice({ id, metadata: meta, type: r.type, family: r.family, content: r.content });
      const topic = decision?.topic || explicitPreference(r.content);
      let key = external ? (binding?.key ?? '@legacy:' + r.ext_key) : topic ? topicId(workspace, topic) :
        'manual:' + digest(JSON.stringify([workspace, r.content]));
      const retired = !!meta.dsh_superseded;
      let state = retired || decision?.withdrawn ? 'retired' : 'active';
      const disagreement = versions.some(v => (v.version ?? 0) > r.version ||
        ((v.version ?? 0) === r.version && (v.content !== r.content ||
          resolveRealPathForMatch(v.workspaceId || '') !== workspace || (external && v.extKey !== r.ext_key))));
      const personalInvalid = owner === personal && (
        meta.recallPolicy !== 'search_only' || r.type !== 'episodic' || r.scene_name !== personal ||
        (!binding && !legacyTombstone) ||
        (binding && (
          binding.tombstoneConflict || binding.invalidRetiredReceipt ||
          (binding.nativeId && binding.nativeId !== id) ||
          ![binding.fingerprint, binding.previous].includes(hash(r.content)) ||
          ((binding.retiredReceipt || binding.retiredPreference) && !retired) ||
          (binding.retiredPreference && !r.content.startsWith('Jarvis assistant preferences v1\n')) ||
          (binding.returning && binding.retired && !retired)
        )) ||
        (legacyTombstone && !retired)
      );
      if (disagreement || (!versions.length && !retired) || event?.ev === 'ambiguous' ||
        (event?.hash && event.hash !== tombstone(r.content)) || (event?.extKey && event.extKey !== r.ext_key) ||
        (event && (event.ev === 'retire') !== retired) || (r.scope === 'workspace') !== !!workspace ||
        (external && workspace) || (!external && r.ext_key) || personalInvalid) {
        state = 'quarantined';
      }
      let content = r.content;
      let adopted;
      if (state === 'quarantined' && owner === personal) content = '';
      if (legacyTombstone && state !== 'quarantined') {
        tombstonesMigrated++;
      } else if (binding && state !== 'quarantined') {
        const verified = { externalKey: key, recordId: id, state, fingerprint: hash(content) };
        if (binding.returning) {
          // A verified return preserves the original key but cannot bind a host automatically.
          if (binding.retired) tombstonesMigrated++;
        } else if (binding.retiredPreference) {
          // Preserve retired preference key and retired state without overwriting active preferences.
          tombstonesMigrated++;
        } else if (binding.preferences) {
          const prefix = 'Jarvis assistant preferences v1\n';
          if (!content.startsWith(prefix)) fail('invalid_old_preference');
          const { priority, focusMinutes, meetingMinutes, deadlineMinutes, briefTime } = JSON.parse(content.slice(prefix.length));
          if (!['balanced', 'starred'].includes(priority)) fail('invalid_priority');
          content = 'Jarvis assistant preferences v2\n' + JSON.stringify({ priority });
          bundle.preferences = {
            ...verified, fingerprint: hash(content), paused: !!binding.paused,
            local: { focusMinutes, meetingMinutes, deadlineMinutes, briefTime },
          };
          adopted = bundle.preferences;
        } else {
          adopted = { ...verified, id: binding.id, citation: binding.retiredReceipt ? null : binding.citation };
          bundle.entries.push(adopted);
          if (binding.retiredReceipt) tombstonesMigrated++;
        }
        host.delete(r.ext_key);
      }
      const previous = db.record(owner, key);
      if (previous) {
        // Preserve the canonical withdrawal as the key guard, and each old ID
        // as a separate retired row. Never choose between active versions.
        if (external || state !== 'retired' || previous.state !== 'retired' ||
          previous.content !== content || previous.workspace !== workspace) fail('ambiguous_legacy_topic');
        key = '@retired:' + digest(id);
        duplicateRetired++;
      }
      if (state === 'quarantined') quarantine(id, 'conflicting_evidence');

      const starts = time(r.valid_from), expires = time(r.valid_to);
      if (Number.isNaN(starts) || Number.isNaN(expires)) fail('unverified_time');
      const created = time(r.created_time), updated = time(r.updated_time);
      if (!Number.isFinite(created) || !Number.isFinite(updated)) fail('unverified_timestamp');
      const saved = db.save({
        owner, key, id, workspace, type: r.type, content, state, starts, expires,
        policy: meta.recallPolicy === 'search_only' || decision?.withdrawn ? 'search_only' : 'default',
        attributes: {
          scene_name: r.scene_name, priority: r.priority, hall: meta.hall || 'general', tags: meta.tags || [],
          legacyVersion: r.version, legacyFamily: r.family, ...(topic ? { topic } : {}),
        },
      }, [], { created, updated });
      const limited = !workspace && (r.applicability === 'this-repo' ||
        (!!r.repo_key_name && r.applicability !== 'cross-project'));
      if (limited) restricted++;
      rememberBaseline(db, r, meta, limited, event);
      if (adopted) adopted.revision = saved.revision;
      if (external) db.run('INSERT INTO legacy_keys VALUES(?,?,?,?)', owner, r.ext_key, key, saved.revision);
      counts[state]++;
    }
  });
  const reserve = key => {
    if (key) db.run("INSERT OR IGNORE INTO quarantine VALUES('legacy_key',?,'unconfirmed_key')", key);
  };
  for (const id of new Set([...daily.keys(), ...journal.keys()])) {
    const entries = daily.get(id) || [];
    for (const v of entries) checkRepair(v, null, '', repairs);
    if (entries.length && !journal.has(id)) {
      archiveOrphan(db, id, entries, plan);
      continue;
    }
    quarantine(id, 'missing_main_record');
    reserve(journal.get(id)?.extKey);
    for (const entry of daily.get(id) || []) reserve(entry.extKey);
  }
  for (const k of host.keys()) { quarantine(k, 'unconfirmed_host_receipt'); reserve(k); }
  return { counts, duplicateRetired, restricted, tombstonesMigrated, repairs: [...repairs.values()] };
}

// Paired file hashes prove only that the two offline files were not swapped.
// They never certify unattested turns in a shared index as authorized history.
function verifyIndexBinding(source, plan) {
  if (!plan.indexBinding) return false;
  const { origin, memory, sessions } = plan.indexBinding;
  if (!plan.sessions || !plan.origin || !origin ||
    resolveRealPathForMatch(origin) !== resolveRealPathForMatch(plan.origin) ||
    fileHash(path.join(source, 'memory.db')) !== memory || fileHash(plan.sessions) !== sessions) {
    fail('invalid_index_binding');
  }
  return true;
}

function validateHistoryAttestation(att, { canonicalOrigin, library, originSha256, memoryDbHash = null, sessionsDbHash = null }) {
  if (!att || typeof att !== 'object' || Array.isArray(att)) fail('missing_history_attestation');
  if (!att.origin || resolveRealPathForMatch(att.origin) !== canonicalOrigin) fail('invalid_history_attestation');
  if (att.libraryShortId !== library || att.memoryDirSha256 !== originSha256) fail('invalid_history_attestation');
  if (memoryDbHash != null && att.memoryDbSha256 !== memoryDbHash) fail('invalid_history_attestation');
  if (att.sessionsDbSha256 != null && sessionsDbHash != null && att.sessionsDbSha256 !== sessionsDbHash) {
    fail('invalid_history_attestation');
  }
  if (!Array.isArray(att.allowedSources) || !att.allowedSources.length) fail('invalid_history_attestation');
  const allowedSources = new Set(att.allowedSources.map(s => identifier(String(s), 'source').toLowerCase()));
  const allowEmptyWorkspace = att.allowEmptyWorkspace === true;
  let notBefore = null;
  if (att.notBefore != null) {
    if (!Number.isSafeInteger(att.notBefore) || att.notBefore < 0) fail('invalid_history_attestation');
    notBefore = att.notBefore;
  }
  const evSrc = typeof att.evidenceSource === 'string' ? att.evidenceSource.trim() : '';
  if (!evSrc || ['index_derived', 'content_only', 'file_hash_only'].includes(evSrc.toLowerCase())) {
    fail('invalid_history_attestation');
  }
  return { allowedSources, allowEmptyWorkspace, notBefore, evidenceSource: evSrc };
}

function loadAttestedProofs(plan, ctx) {
  const hasInline = Array.isArray(plan.history) && plan.history.length > 0;
  const hasFiles = Array.isArray(plan.historyEvidenceFiles) && plan.historyEvidenceFiles.length > 0;
  const proofs = new Map();
  let foreignEvidenceLines = 0;

  let notBefore = null;
  if (plan.libraryCreatedAt != null) {
    if (!Number.isSafeInteger(plan.libraryCreatedAt) || plan.libraryCreatedAt < 0) fail('invalid_history_attestation');
    notBefore = plan.libraryCreatedAt;
  }

  let scope = null;
  if (plan.historyAttestation || hasInline || hasFiles) {
    if (ctx.requireExplicitOrigin && !plan.origin) fail('missing_history_attestation');
    scope = validateHistoryAttestation(plan.historyAttestation, ctx);
    if (scope.notBefore != null) {
      notBefore = notBefore == null ? scope.notBefore : Math.max(notBefore, scope.notBefore);
    }
  }

  if (hasInline) {
    for (const p of plan.history) {
      if (!p || typeof p !== 'object' || Array.isArray(p)) fail('invalid_history_proof');
      const src = identifier(String(p.source || ''), 'source').toLowerCase();
      const session = identifier(p.session, 'session');
      if (!Object.hasOwn(p, 'workspace') || typeof p.workspace !== 'string' ||
          !Number.isSafeInteger(p.turnIndex) || p.turnIndex < 0 ||
          !['user', 'assistant'].includes(p.role) ||
          typeof p.sha256 !== 'string' || !HEX64.test(p.sha256)) {
        fail('invalid_history_proof');
      }
      const libShort = p.libraryShortId ?? p.library?.library_short_id ?? null;
      const libDirHash = p.memoryDirSha256 ?? p.library?.memory_dir_sha256 ?? null;
      const entryOrigin = p.origin ?? p.library?.origin ?? null;
      if (libShort == null && libDirHash == null) fail('missing_library_binding');
      if (libShort != null && libShort !== ctx.library) fail('foreign_history_proof');
      if (libDirHash != null && libDirHash !== ctx.originSha256) fail('foreign_history_proof');
      if (entryOrigin != null && resolveRealPathForMatch(entryOrigin) !== ctx.canonicalOrigin) {
        fail('foreign_history_proof');
      }
      const ev = p.attestation ?? p.evidence;
      if (!ev || typeof ev !== 'object' || !ALLOWED_ATTESTATION_KINDS.has(ev.kind) ||
          typeof ev.producer !== 'string' || !ev.producer.trim() ||
          !Number.isSafeInteger(ev.recordedAt) || ev.recordedAt <= 0) {
        fail('unverified_history_provenance');
      }
      const hasEvidenceId = typeof ev.evidenceId === 'string' && ev.evidenceId.trim().length > 0;
      const hasAck = ev.ack && typeof ev.ack === 'object' &&
        (Number(ev.ack.ingestedTurns) > 0 || Number(ev.ack.indexedTurns) > 0);
      if (!hasEvidenceId && !hasAck) fail('unverified_history_provenance');
      if (notBefore != null && ev.recordedAt < notBefore) fail('early_history_proof');
      if (!scope.allowedSources.has(src)) fail('history_source_not_allowed');
      const ws = resolveRealPathForMatch(p.workspace);
      if (p.workspace_sha256 != null && p.workspace_sha256 !== digest(ws)) fail('invalid_history_proof');
      if (!ws && !(scope.allowEmptyWorkspace && p.workspaceScope === 'none')) {
        fail('empty_workspace_not_authorized');
      }
      let ts = null;
      if (p.timestamp != null) {
        if (!Number.isSafeInteger(p.timestamp)) fail('invalid_history_proof');
        if (notBefore != null && p.timestamp < notBefore) fail('early_history_proof');
        ts = p.timestamp;
      }
      const ref = turnRef(src, session, ws, p.turnIndex, p.role);
      if (proofs.has(ref)) fail('invalid_history_proof');
      proofs.set(ref, {
        sha256: p.sha256,
        timestamp: ts,
        kind: ev.kind,
        producer: ev.producer.trim(),
        recordedAt: ev.recordedAt,
        allowEmpty: !ws,
      });
    }
  }

  if (hasFiles) {
    for (const file of plan.historyEvidenceFiles) {
      if (typeof file !== 'string' || !fs.existsSync(file) || !fs.lstatSync(file).isFile()) {
        fail('invalid_history_proof');
      }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));
      for (const raw of text.split(/\r?\n/)) {
        if (!raw.trim()) continue;
        let entry;
        try { entry = JSON.parse(raw); } catch { fail('invalid_history_proof'); }
        if (!entry || typeof entry !== 'object' || entry.schema !== 'jarvis-pm-commit-evidence.v1') {
          fail('invalid_history_proof');
        }
        const lib = entry.library;
        if (!lib || typeof lib !== 'object' ||
            typeof lib.library_short_id !== 'string' || !HEX16.test(lib.library_short_id) ||
            typeof lib.memory_dir_sha256 !== 'string' || !HEX64.test(lib.memory_dir_sha256)) {
          fail('invalid_history_proof');
        }
        const shortMatch = lib.library_short_id === ctx.library;
        const dirMatch = lib.memory_dir_sha256 === ctx.originSha256;
        if (shortMatch !== dirMatch) fail('invalid_history_proof');
        if (!shortMatch) { foreignEvidenceLines++; continue; }
        if (!entry.ack || typeof entry.ack !== 'object' ||
            !(Number(entry.ack.ingestedTurns) > 0 || Number(entry.ack.indexedTurns) > 0)) {
          fail('unverified_history_provenance');
        }
        if (typeof entry.producer !== 'string' || !entry.producer.trim() ||
            !Number.isSafeInteger(entry.recordedAt) || entry.recordedAt <= 0) {
          fail('unverified_history_provenance');
        }
        if (notBefore != null && entry.recordedAt < notBefore) fail('early_history_proof');
        const src = identifier(String(entry.source || ''), 'source').toLowerCase();
        if (!scope.allowedSources.has(src)) fail('history_source_not_allowed');
        const session = identifier(entry.session, 'session');
        const rawWs = typeof entry.workspace === 'string' ? entry.workspace : '';
        const ws = resolveRealPathForMatch(rawWs);
        if (typeof entry.workspace_sha256 !== 'string' || entry.workspace_sha256 !== digest(ws)) {
          fail('invalid_history_proof');
        }
        if (!ws && !scope.allowEmptyWorkspace) fail('empty_workspace_not_authorized');
        if (!Array.isArray(entry.turns) || !entry.turns.length) fail('invalid_history_proof');
        for (const t of entry.turns) {
          if (!t || typeof t !== 'object' || !Number.isSafeInteger(t.turnIndex) || t.turnIndex < 0 ||
              !['user', 'assistant'].includes(t.role) || typeof t.sha256 !== 'string' || !HEX64.test(t.sha256)) {
            fail('invalid_history_proof');
          }
          const ref = turnRef(src, session, ws, t.turnIndex, t.role);
          const existing = proofs.get(ref);
          if (existing) {
            if (existing.sha256 !== t.sha256) fail('invalid_history_proof');
            continue;
          }
          proofs.set(ref, {
            sha256: t.sha256,
            timestamp: null,
            kind: 'jarvis-pm-commit-evidence.v1',
            producer: entry.producer.trim(),
            recordedAt: entry.recordedAt,
            allowEmpty: !ws,
          });
        }
      }
    }
  }

  return { proofs, notBefore, foreignEvidenceLines, hasScope: Boolean(scope) };
}

function migrateHistory(db, source, plan, restoredQuarantinedHistory = 0) {
  const isRollbackReturn = Boolean(plan._rollbackReturn);
  const isRehearsal = plan.rehearsal === true;
  const isQuarantineUnbound = plan.quarantineUnboundHistory === true || plan.historyMode === 'quarantine_unbound';
  const isRecordsOnly = plan.recordsOnly === true;
  if (isRecordsOnly && (plan.sessions || isQuarantineUnbound || isRehearsal ||
      plan.history?.length || plan.historyEvidenceFiles?.length)) {
    fail('conflicting_history_mode');
  }
  if (isRehearsal && isQuarantineUnbound) fail('conflicting_history_mode');
  if (isRollbackReturn && (isRehearsal || isQuarantineUnbound)) fail('conflicting_history_mode');

  const canonicalOrigin = isRollbackReturn && plan._rollbackReturn.priorOrigin
    ? plan._rollbackReturn.priorOrigin
    : resolveRealPathForMatch(plan.origin || source);
  const library = isRollbackReturn && plan._rollbackReturn.priorOriginShortId
    ? plan._rollbackReturn.priorOriginShortId
    : shortId(canonicalOrigin);
  const originSha256 = isRollbackReturn && plan._rollbackReturn.priorOriginSha256
    ? plan._rollbackReturn.priorOriginSha256
    : digest(canonicalOrigin);

  db.set('legacy_origin', canonicalOrigin);
  db.set('legacy_origin_short_id', library);
  db.set('legacy_origin_sha256', originSha256);

  const indexBindingVerified = isRollbackReturn ? false : verifyIndexBinding(source, plan);
  const history = {
    source: isRecordsOnly ? 'records_only' : (plan.sessions ? 'per_turn' : 'not_supplied'),
    mode: isRollbackReturn ? 'rollback_return' : isRehearsal ? 'rehearsal' :
      isQuarantineUnbound ? 'quarantine_unbound' : isRecordsOnly ? 'records_only' : 'strict',
    legacyProvenance: isRecordsOnly ? 'records_only' : 'unverified',
    total: 0,
    imported: 0,
    legacyImported: 0,
    nativeImported: 0,
    quarantined: restoredQuarantinedHistory,
    excluded: 0,
    foreign: 0,
    unbound: 0,
    missing: 0,
    early: 0,
    sessions: 0,
    titles: 0,
    indexBindingVerified,
    emptyDispatchTable: false,
    ...(isRehearsal ? { rehearsed: 0 } : {}),
  };
  const pending = new Set();

  if (isRollbackReturn) {
    const rb = plan._rollbackReturn;
    if (rb.memoryHash) db.set('legacy_memory_sha256', rb.memoryHash);
    if (rb.sessionsHash) db.set('legacy_sessions_sha256', rb.sessionsHash);
    const expectedTurns = new Map(rb.turnMap);
    frozen(plan.sessions, index => {
      history.total = index.prepare('SELECT count(*) n FROM turns').get().n;
      history.missing = index.prepare(`SELECT coalesce(sum(s.turn_count-coalesce(t.actual,0)),0) n
        FROM sessions s LEFT JOIN (SELECT session_id,count(*) actual FROM turns GROUP BY session_id) t
        USING(session_id) WHERE s.is_excluded=0 AND s.turn_count>coalesce(t.actual,0)`).get().n;
      history.excludedSessions = index.prepare('SELECT count(*) n FROM sessions WHERE is_excluded<>0').get().n;
      const rows = index.prepare(`SELECT s.session_id AS session,s.source,s.workspace_path AS ws,s.is_excluded,s.title,
        t.turn_index AS n,t.role,t.content,t.timestamp FROM sessions s JOIN turns t USING(session_id)`).iterate();
      for (const r of rows) {
        const ws = resolveRealPathForMatch(r.ws);
        const ref = turnRef(r.source, r.session, ws, r.n, r.role);
        if (r.is_excluded || isExcludedWorkspacePath(ws, plan.excludedWorkspaces)) {
          expectedTurns.delete(ref);
          history.excluded++;
          continue;
        }
        const verified = expectedTurns.get(ref);
        if (!verified || verified.sha256 !== digest(r.content)) fail('rollback_history_mismatch');
        expectedTurns.delete(ref);
        if (!Number.isSafeInteger(r.n) || r.n < 0 || !['user', 'assistant'].includes(r.role) ||
            typeof r.content !== 'string' || !r.content.trim()) fail('invalid_history_turn');
        const sid = hash(identifier(r.source), identifier(r.session));
        const id = hash(sid, r.n, r.role);
        db.run('INSERT OR IGNORE INTO sessions VALUES(?,?,?,?,?)', sid, r.source, r.session, ws, verified.title);
        db.run('INSERT OR IGNORE INTO legacy_sessions VALUES(?,?)', sid, r.ws);
        db.run("INSERT INTO turns VALUES(?,?,?,?,?,?,?,NULL,NULL,'deny',?)", id, sid, r.n, r.role, r.content,
          r.timestamp, digest(r.content), db.meta('epoch'));
        db.run('INSERT INTO history VALUES(?,?)', id, r.content);
        db.run('INSERT OR REPLACE INTO history_provenance VALUES(?,?)', id, verified.originKind);
        history.imported++;
        if (verified.originKind === 'native') history.nativeImported++;
        else history.legacyImported++;
      }
      if (expectedTurns.size !== 0 ||
          history.total !== history.imported + history.excluded ||
          db.one('SELECT count(*) n FROM history').n !== history.imported ||
          db.one('SELECT count(*) n FROM turns').n !== history.imported) {
        fail('rollback_history_mismatch');
      }
      history.sessions = db.one('SELECT count(*) n FROM sessions').n;
      history.titles = db.one("SELECT count(*) n FROM sessions WHERE title<>''").n;
    });
    const prior = rb.priorLegacyMode || 'records_only';
    history.legacyProvenance = prior;
    if (prior === 'records_only') {
      history.source = history.nativeImported > 0 ? 'records_only_with_native' : 'records_only';
    } else if (prior === 'quarantined_only') {
      history.source = history.nativeImported > 0 ? 'quarantined_with_native' : 'quarantined_only';
    } else if (prior === 'quarantined_partial') {
      history.source = history.nativeImported > 0 ? 'quarantined_partial_with_native' : 'quarantined_partial';
    } else {
      history.source = 'rollback_return';
    }
    db.set('legacy_history_mode', history.legacyProvenance);
  } else {
    const memoryDbHash = fileHash(path.join(source, 'memory.db'));
    const sessionsDbHash = plan.sessions ? fileHash(plan.sessions) : null;
    db.set('legacy_memory_sha256', memoryDbHash);
    if (sessionsDbHash) db.set('legacy_sessions_sha256', sessionsDbHash);
    const { proofs, notBefore, foreignEvidenceLines } = loadAttestedProofs(plan, {
      canonicalOrigin, library, originSha256, memoryDbHash, sessionsDbHash, requireExplicitOrigin: true,
    });
    if (foreignEvidenceLines > 0) history.foreignEvidenceLines = foreignEvidenceLines;

    if (plan.sessions) {
      let hasDispatch = false;
      let hasAttested = false;
      const quarantinedByReason = {};
      const quarantinedBySource = {};

      frozen(plan.sessions, index => {
        const dispatch = index.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pm_dispatch'").get();
        const dispatchCount = dispatch ? index.prepare('SELECT count(*) n FROM pm_dispatch').get().n : 0;
        history.emptyDispatchTable = !dispatch || dispatchCount === 0;
        const foreignSessions = new Set(dispatch ? index.prepare(`SELECT DISTINCT session_id FROM turns t
          JOIN pm_dispatch d ON d.turn_id=t.id WHERE d.library<>?`).all(library).map(r => r.session_id) : []);
        history.total = index.prepare('SELECT count(*) n FROM turns').get().n;
        history.missing = index.prepare(`SELECT coalesce(sum(s.turn_count-coalesce(t.actual,0)),0) n
          FROM sessions s LEFT JOIN (SELECT session_id,count(*) actual FROM turns GROUP BY session_id) t
          USING(session_id) WHERE s.is_excluded=0 AND s.turn_count>coalesce(t.actual,0)`).get().n;
        history.excludedSessions = index.prepare('SELECT count(*) n FROM sessions WHERE is_excluded<>0').get().n;

        const rawRows = index.prepare(`SELECT s.session_id AS session,s.source,s.workspace_path AS ws,s.is_excluded,s.title,
          t.turn_index AS n,t.role,t.content,t.timestamp,${dispatch ? 'd.library' : 'NULL AS library'}
          FROM sessions s JOIN turns t USING(session_id)
          ${dispatch ? 'LEFT JOIN pm_dispatch d ON d.turn_id=t.id' : ''}`).all();

        const prepared = new Map();
        const classified = [];
        const provenSessions = new Set();
        const unprovenSessions = new Set();

        for (const r of rawRows) {
          if (!prepared.has(r.session)) {
            const ws = resolveRealPathForMatch(r.ws);
            prepared.set(r.session, { ws, skip: r.is_excluded || isExcludedWorkspacePath(ws, plan.excludedWorkspaces) });
          }
          const { ws, skip } = prepared.get(r.session);
          if (skip) { history.excluded++; continue; }
          if (r.library != null && r.library !== library) { history.foreign++; continue; }

          const ref = turnRef(r.source, r.session, ws, r.n, r.role);
          const proof = proofs.get(ref);
          if (proof) {
            if (proof.sha256 !== digest(r.content)) fail('invalid_history_proof');
            if (proof.timestamp != null && proof.timestamp !== r.timestamp) fail('invalid_history_proof');
            if (notBefore != null && r.timestamp < notBefore) fail('early_history_proof');
            proofs.delete(ref);
            hasAttested = true;
            provenSessions.add(r.session);
            classified.push({ r, ws, ref, status: 'proven', originKind: 'legacy_attested', fromDispatch: false });
          } else if (r.library === library) {
            if (notBefore != null && r.timestamp < notBefore) {
              history.early++;
              unprovenSessions.add(r.session);
              classified.push({ r, ws, ref, status: 'unproven', reason: 'early_history_before_library' });
            } else {
              hasDispatch = true;
              provenSessions.add(r.session);
              classified.push({ r, ws, ref, status: 'proven', originKind: 'legacy_dispatch', fromDispatch: true });
            }
          } else {
            let reason = 'unverified_provenance';
            if (notBefore != null && r.timestamp < notBefore) {
              history.early++;
              reason = 'early_history_before_library';
            } else if (!ws) {
              reason = 'empty_workspace_unproven';
            } else if (foreignSessions.has(r.session)) {
              reason = 'mixed_session_unproven';
            } else if (history.emptyDispatchTable) {
              reason = 'empty_dispatch_table';
            }
            unprovenSessions.add(r.session);
            classified.push({ r, ws, ref, status: 'unproven', reason });
          }
        }

        const mixedSessions = new Set(foreignSessions);
        for (const s of provenSessions) {
          if (unprovenSessions.has(s)) mixedSessions.add(s);
        }

        for (const item of classified) {
          const { r, ws, ref } = item;
          if (isRehearsal) {
            if (!Number.isSafeInteger(r.n) || r.n < 0 || !['user', 'assistant'].includes(r.role) ||
                typeof r.content !== 'string' || !r.content.trim()) fail('invalid_history_turn');
            history.rehearsed++;
            if (item.status === 'unproven') history.unbound++;
            continue;
          }
          if (item.status === 'proven') {
            if (!Number.isSafeInteger(r.n) || r.n < 0 || !['user', 'assistant'].includes(r.role) ||
                typeof r.content !== 'string' || !r.content.trim()) fail('invalid_history_turn');
            const sid = hash(identifier(r.source), identifier(r.session));
            const id = hash(sid, r.n, r.role);
            const title = mixedSessions.has(r.session) ? '' : r.title;
            db.run('INSERT OR IGNORE INTO sessions VALUES(?,?,?,?,?)', sid, r.source, r.session, ws, title);
            db.run('INSERT OR IGNORE INTO legacy_sessions VALUES(?,?)', sid, r.ws);
            db.run("INSERT INTO turns VALUES(?,?,?,?,?,?,?,NULL,NULL,'deny',?)", id, sid, r.n, r.role, r.content,
              r.timestamp, digest(r.content), db.meta('epoch'));
            db.run('INSERT INTO history VALUES(?,?)', id, r.content);
            db.run('INSERT OR REPLACE INTO history_provenance VALUES(?,?)', id, item.originKind);
            history.imported++;
            history.legacyImported++;
            if (item.fromDispatch) {
              pending.add('pm_' + shortId(sessionKey(r.source, r.session, ws)) + '_t' + r.n + '_' + r.role[0]);
            }
          } else if (isQuarantineUnbound) {
            if (!Number.isSafeInteger(r.n) || r.n < 0 || !['user', 'assistant'].includes(r.role) ||
                typeof r.content !== 'string' || !r.content.trim()) fail('invalid_history_turn');
            const src = identifier(r.source).toLowerCase();
            const session = identifier(r.session, 'session');
            const contentSha = digest(r.content);
            const payloadObj = {
              source: src,
              session,
              workspace: ws,
              originalWorkspace: r.ws,
              title: mixedSessions.has(r.session) ? '' : r.title,
              turnIndex: r.n,
              role: r.role,
              content: r.content,
              timestamp: r.timestamp,
              mixed: mixedSessions.has(r.session),
            };
            const payload = JSON.stringify(payloadObj);
            db.run(`INSERT OR REPLACE INTO legacy_history_quarantine VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
              ref, src, session, ws, r.ws, r.n, r.role, r.timestamp, contentSha, item.reason, payload, digest(payload));
            db.run("INSERT OR REPLACE INTO quarantine VALUES('legacy_history',?,?)", ref, item.reason);
            history.quarantined++;
            quarantinedByReason[item.reason] = (quarantinedByReason[item.reason] || 0) + 1;
            quarantinedBySource[src] = (quarantinedBySource[src] || 0) + 1;
          } else {
            history.unbound++;
          }
        }

        if (!isRehearsal) {
          if (history.total !== history.imported + history.quarantined + history.foreign + history.excluded + history.unbound ||
              db.one('SELECT count(*) n FROM history').n !== history.imported ||
              db.one('SELECT count(*) n FROM turns').n !== history.imported ||
              db.one('SELECT count(*) n FROM legacy_history_quarantine').n !== history.quarantined) {
            fail('history_coverage');
          }
        }
        history.sessions = db.one('SELECT count(*) n FROM sessions').n;
        history.titles = db.one("SELECT count(*) n FROM sessions WHERE title<>''").n;
      });

      if (isRehearsal) {
        history.source = indexBindingVerified ? 'rehearsal_index_binding' : 'rehearsal';
        history.legacyProvenance = 'rehearsal';
      } else if (isQuarantineUnbound) {
        history.quarantinedByReason = quarantinedByReason;
        history.quarantinedBySource = quarantinedBySource;
        if (history.imported === 0 && history.quarantined > 0) {
          history.source = 'quarantined_only';
          history.legacyProvenance = 'quarantined_only';
        } else if (history.imported > 0 && history.quarantined > 0) {
          history.source = 'quarantined_partial';
          history.legacyProvenance = 'quarantined_partial';
        } else if (history.imported > 0) {
          history.source = hasAttested && !hasDispatch ? 'attested' : 'per_turn';
          history.legacyProvenance = history.source;
        } else {
          history.source = 'empty';
          history.legacyProvenance = 'empty';
        }
      } else {
        history.source = hasAttested && !hasDispatch ? 'attested' : 'per_turn';
        history.legacyProvenance = history.source;
      }
      db.set('legacy_history_mode', history.legacyProvenance);
    } else if (isRecordsOnly) {
      db.set('legacy_history_mode', 'records_only');
    } else {
      db.set('legacy_history_mode', 'not_supplied');
    }
    if (proofs.size) fail('missing_history_proof');
  }

  const buckets = optional(path.join(source, 'pending.json'), { buckets: {} }).buckets;
  for (const bucket of Object.values(buckets)) {
    for (const m of bucket) {
      if (!isExcludedWorkspacePath(m.pmWorkspace, plan.excludedWorkspaces)) pending.add(m.id || digest(JSON.stringify(m)));
    }
  }
  for (const id of pending) db.run("INSERT OR IGNORE INTO quarantine VALUES('task',?,'unverified_consent')", digest(id));
  const cursors = optional(path.join(source, 'agy-transcript-cursors.json'), {});
  for (const [id, step] of Object.entries(cursors)) {
    db.run("INSERT OR IGNORE INTO quarantine VALUES('cursor',?,?)", digest(id), JSON.stringify(step));
  }
  return { tasks: pending.size, history };
}

function contentProof(db) {
  const sum = createHash('sha256');
  for (const table of ['records', 'legacy_keys', 'sessions', 'turns', 'quarantine', 'scopes', 'events',
    'receipts', 'guards', 'jobs', 'grants', 'facts', 'history', 'legacy_rows', 'legacy_orphans',
    'legacy_sessions', 'legacy_history_quarantine', 'history_provenance', 'evidence', 'pm_vectors']) {
    sum.update(table);
    for (const r of db.db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').iterate()) {
      sum.update(JSON.stringify(r) + '\n');
    }
  }
  return sum.digest('hex');
}

function separate(source, destination) {
  const root = resolveRealPathForMatch(source);
  const out = resolveRealPathForMatch(destination);
  if (!root || !out || root === out || out.startsWith(root + path.sep)) fail('separate_destination_required');
}

export function migrate(source, destination, plan = {}) {
  separate(source, destination);
  if (fs.existsSync(path.join(source, 'agy-prime-memory-daemon.json'))) fail('stop_or_copy_first');
  plan = returnPlan(source, { ...plan, restored: undefined, _rollbackReturn: undefined });
  fs.mkdirSync(destination, { mode: 0o700 });
  const db = new CoreStore(destination, { importing: true });
  try {
    const id = uid();
    const bundle = { ...db.identity(), id, owner: plan.jarvis ? identifier(plan.jarvis.owner, 'profile') : undefined, entries: [] };
    const report = db.tx(() => {
      const audit = migrateRows(db, source, plan, bundle);
      let restoredQuarantinedHistory = 0;
      if (plan.restored) {
        restoredQuarantinedHistory = restoreArchives(db, source, plan).restoredQuarantinedHistory;
      }
      const { counts } = audit;
      const { tasks, history } = migrateHistory(db, source, plan, restoredQuarantinedHistory);
      let phase;
      if (plan.rehearsal === true) {
        phase = 'rehearsal';
      } else {
        const whollyForeign = history.foreign > 0 && history.imported === 0 && history.quarantined === 0;
        const incomplete = history.unbound > 0 || history.missing > 0 ||
          history.source === 'not_supplied' || whollyForeign;
        phase = incomplete ? 'incomplete' : 'verified';
      }
      if (db.one('PRAGMA integrity_check').integrity_check !== 'ok' ||
          db.one('SELECT count(*) n FROM facts').n !== counts.active) fail('migration_verification_failed');
      if (plan.jarvis) write(path.join(destination, 'jarvis-rebind.json'), bundle);
      const result = {
        ...db.identity(), id, phase, activatable: phase === 'verified', ...audit, tasks, history,
        contentHash: contentProof(db),
        orphans: db.one('SELECT count(*) n FROM legacy_orphans').n,
        quarantinedHistory: db.one('SELECT count(*) n FROM legacy_history_quarantine').n,
        ...(plan.jarvis ? { bundleHash: hash(bundle) } : {}),
        ...(plan._rollbackReturn ? { rollbackCheckpointSha256: plan._rollbackReturn.checkpointSha256 } : {}),
        bySource: db.all('SELECT owner,state,count(*) n FROM records GROUP BY owner,state'),
        turns: db.one('SELECT count(*) n FROM turns').n,
        withheld: db.all('SELECT kind,count(*) n FROM quarantine GROUP BY kind'),
        checkpoint: db.one('SELECT max(seq) n FROM events').n || 0,
      };
      db.set('manifest', JSON.stringify(result));
      db.set('state', phase);
      return result;
    });
    write(statusFile(destination), report);
    return report;
  } finally { db.close(); }
}

export function activate(dir, id) {
  if (!fs.existsSync(path.join(dir, 'prime.sqlite'))) fail('missing_library');
  assertNoLiveDaemon(dir);
  const db = new CoreStore(dir, { maintenance: true });
  try {
    const report = JSON.parse(db.meta('manifest') || 'null');
    if (!report || id !== report.id || db.meta('directory') !== db.dir ||
      !['verified', 'incomplete', 'rehearsal', 'open'].includes(db.meta('state'))) fail('migration_manifest_mismatch');
    if (db.meta('state') === 'rehearsal' || report.phase === 'rehearsal') fail('cannot_activate_rehearsal');
    if (db.meta('state') !== 'open') db.tx(() => {
      if (report.generation !== db.meta('generation') || report.library_id !== db.meta('library_id') ||
        contentProof(db) !== report.contentHash ||
        (report.bundleHash && hash(read(path.join(dir, 'jarvis-rebind.json'))) !== report.bundleHash) ||
        db.one('PRAGMA integrity_check').integrity_check !== 'ok' ||
        (db.one('SELECT max(seq) n FROM events').n || 0) !== report.checkpoint) fail('migration_manifest_mismatch');
      if (db.meta('state') !== 'verified' || report.phase !== 'verified' ||
          report.history?.unbound !== 0 || (report.history?.missing || 0) !== 0) {
        fail('history_coverage');
      }
      db.set('state', 'open'); db.event({ kind: 'cutover', id });
    });
    const next = { ...report, phase: 'active' };
    write(statusFile(dir), next);
    return next;
  } finally { db.close(); }
}

export function verifyQuarantinedHistory(dir, proofPlan, { promote = false } = {}) {
  if (!fs.existsSync(path.join(dir, 'prime.sqlite'))) fail('missing_library');
  if (!proofPlan || typeof proofPlan !== 'object') fail('invalid_history_attestation');
  assertNoLiveDaemon(dir);
  const db = new CoreStore(dir, { maintenance: true });
  try {
    if (db.meta('directory') !== db.dir) fail('library_requires_rebind');
    if (db.meta('state') !== 'open') fail('library_restricted', 503);
    const canonicalOrigin = db.meta('legacy_origin');
    const library = db.meta('legacy_origin_short_id');
    const originSha256 = db.meta('legacy_origin_sha256');
    if (!canonicalOrigin || !library || !originSha256) fail('missing_legacy_origin');
    if (proofPlan.historyAttestation?.library_id != null &&
        proofPlan.historyAttestation.library_id !== db.identity().library_id) {
      fail('invalid_history_attestation');
    }

    const memoryDbHash = db.meta('legacy_memory_sha256');
    const sessionsDbHash = db.meta('legacy_sessions_sha256');
    if (!memoryDbHash || !sessionsDbHash) fail('missing_legacy_snapshot');
    const { proofs, notBefore, foreignEvidenceLines, hasScope } = loadAttestedProofs(proofPlan, {
      canonicalOrigin, library, originSha256, memoryDbHash, sessionsDbHash, requireExplicitOrigin: false,
    });
    if (!hasScope) fail('missing_history_attestation');

    const quarantinedRows = db.all('SELECT * FROM legacy_history_quarantine ORDER BY rowid');
    const matches = [];
    const remainingPerSession = new Map();

    for (const row of quarantinedRows) {
      if (digest(row.payload) !== row.checksum) fail('quarantine_integrity_failed');
      const parsed = JSON.parse(row.payload);
      if (digest(parsed.content) !== row.content_sha256 ||
          turnRef(row.source, row.session, row.workspace, row.turn_index, row.role) !== row.ref ||
          parsed.source !== row.source || parsed.session !== row.session || parsed.workspace !== row.workspace ||
          parsed.turnIndex !== row.turn_index || parsed.role !== row.role || parsed.timestamp !== row.timestamp ||
          parsed.originalWorkspace !== row.original_workspace) fail('quarantine_integrity_failed');
      const sk = hash(row.source, row.session);
      const proof = proofs.get(row.ref);
      if (proof) {
        if (proof.sha256 !== row.content_sha256) fail('invalid_history_proof');
        if (proof.timestamp != null && proof.timestamp !== row.timestamp) fail('invalid_history_proof');
        if (notBefore != null && row.timestamp < notBefore) fail('early_history_proof');
        if (!row.workspace && !proof.allowEmpty) fail('empty_workspace_not_authorized');
        proofs.delete(row.ref);
        matches.push({ row, parsed, sk });
      } else {
        remainingPerSession.set(sk, (remainingPerSession.get(sk) || 0) + 1);
      }
    }

    let promoted = 0;
    let skippedExcluded = 0;
    if (promote && matches.length > 0) {
      db.tx(() => {
        const epoch = db.meta('epoch');
        for (const { row, parsed, sk } of matches) {
          if (isExcludedWorkspacePath(row.workspace, proofPlan.excludedWorkspaces)) {
            skippedExcluded++;
            continue;
          }
          const sid = hash(identifier(row.source), identifier(row.session));
          const id = hash(sid, row.turn_index, row.role);
          const session = db.one('SELECT sid,workspace FROM sessions WHERE source=? AND session=?', row.source, row.session);
          if (session && (session.sid !== sid || session.workspace !== row.workspace)) fail('history_session_conflict');
          if (db.one('SELECT 1 FROM turns WHERE id=? OR (sid=? AND n=? AND role=?)', id, sid, row.turn_index, row.role)) {
            fail('history_turn_conflict');
          }
          const stillMixed = parsed.mixed || (remainingPerSession.get(sk) || 0) > 0;
          const title = stillMixed ? '' : (parsed.title || '');
          db.run('INSERT OR IGNORE INTO sessions VALUES(?,?,?,?,?)', sid, row.source, row.session, row.workspace, title);
          db.run('INSERT OR IGNORE INTO legacy_sessions VALUES(?,?)', sid, row.original_workspace);
          db.run("INSERT INTO turns VALUES(?,?,?,?,?,?,?,NULL,NULL,'deny',?)", id, sid, row.turn_index,
            row.role, parsed.content, row.timestamp, row.content_sha256, epoch);
          db.run('DELETE FROM history WHERE id=?', id);
          db.run('INSERT INTO history VALUES(?,?)', id, parsed.content);
          db.run("INSERT OR REPLACE INTO history_provenance VALUES(?,'legacy_promoted')", id);
          db.run('DELETE FROM legacy_history_quarantine WHERE ref=?', row.ref);
          db.run("DELETE FROM quarantine WHERE kind='legacy_history' AND ref=?", row.ref);
          promoted++;
        }
        if (promoted > 0) {
          if (db.one('SELECT count(*) n FROM legacy_history_quarantine').n === 0) {
            db.set('legacy_history_mode', 'attested');
          } else if (db.meta('legacy_history_mode') === 'quarantined_only') {
            db.set('legacy_history_mode', 'quarantined_partial');
          }
          db.event({ kind: 'history_verified', promoted });
        }
      });
    }

    return {
      ok: true,
      promote: Boolean(promote),
      matched: matches.length,
      promoted,
      skippedExcluded,
      remainingQuarantined: db.one('SELECT count(*) n FROM legacy_history_quarantine').n,
      unmatchedProofs: proofs.size,
      foreignEvidenceLines,
    };
  } finally { db.close(); }
}

const checkpointFile = dir => path.join(dir, 'native-checkpoint', 'prime.sqlite');

// Verification always reads the persisted DB, journal and session archive. The
// immutable checkpoint is the comparison baseline, not the projected output.
function checkExport(dir, report) {
  const checkpoint = checkpointFile(dir);
  if (!fs.existsSync(checkpoint) || fileHash(checkpoint) !== report.checkpointSha256) fail('rollback_checkpoint_mismatch');
  return frozen(checkpoint, original => {
    if (report.provenance) {
      const expected = buildRollbackProvenance({
        one: sql => original.prepare(sql).get(),
        meta: key => original.prepare('SELECT value FROM meta WHERE name=?').get(key)?.value,
      });
      if (Object.keys(expected).some(k => report.provenance[k] !== expected[k])) fail('rollback_provenance_mismatch');
    }
    const head = original.prepare('SELECT seq,chain FROM events ORDER BY seq DESC LIMIT 1').get();
    const meta = original.prepare('SELECT value FROM meta WHERE name=?');
    if ((head?.seq || 0) !== report.proof.seq || (head?.chain ?? null) !== report.proof.chain ||
       !report.proof.frozen || meta.get('state')?.value !== 'frozen' ||
       meta.get('library_id')?.value !== report.proof.library_id ||
       meta.get('generation')?.value !== report.proof.generation ||
       original.prepare('SELECT count(*) n FROM receipts').get().n !== report.receipts) fail('rollback_proof_mismatch');
    return frozen(path.join(dir, 'memory.db'), legacy => frozen(path.join(dir, 'sessions-index.db'), index =>
      compareExport(original, legacy, index, collect, dir)));
  });
}

export function verifyRollback(dir) {
  const report = read(statusFile(dir));
  if (report.phase !== 'rollback_verified') fail('rollback_unverified');
  const result = checkExport(dir, report);
  if (report.records !== result.records || report.turns !== result.turns) fail('rollback_manifest_mismatch');
  return report;
}

// The legacy DB cannot represent historical operation identities or detached
// evidence. Keep those in a frozen checkpoint. Never restore old credentials.
function returnPlan(source, plan) {
  const status = optional(statusFile(source), null);
  if (!status && !fs.existsSync(checkpointFile(source))) return plan;
  const verifiedStatus = verifyRollback(source);
  const sessions = path.join(source, 'sessions-index.db');
  if (plan.sessions && resolveRealPathForMatch(plan.sessions) !== resolveRealPathForMatch(sessions)) {
    fail('rollback_history_mismatch');
  }
  const restored = new Map();
  const turnMap = new Map();
  let memoryHash, sessionsHash;
  let priorLegacyMode = verifiedStatus.provenance?.legacyHistoryMode || null;
  let priorOrigin = verifiedStatus.provenance?.legacyOrigin || null;
  let priorOriginShortId = verifiedStatus.provenance?.legacyOriginShortId || null;
  let priorOriginSha256 = verifiedStatus.provenance?.legacyOriginSha256 || null;

  frozen(checkpointFile(source), db => {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    const meta = db.prepare('SELECT value FROM meta WHERE name=?');
    memoryHash = meta.get('legacy_memory_sha256')?.value;
    sessionsHash = meta.get('legacy_sessions_sha256')?.value;
    priorLegacyMode = priorLegacyMode || meta.get('legacy_history_mode')?.value || null;
    priorOrigin = priorOrigin || meta.get('legacy_origin')?.value || null;
    priorOriginShortId = priorOriginShortId || meta.get('legacy_origin_short_id')?.value || null;
    priorOriginSha256 = priorOriginSha256 || meta.get('legacy_origin_sha256')?.value || null;

    for (const r of db.prepare(`SELECT r.owner, r.key, r.id, r.content, r.state, k.hash AS oldHash
      FROM records r LEFT JOIN legacy_keys k ON k.owner=r.owner AND k.local_key=r.key
      WHERE r.owner=?`).iterate(personal)) {
      const extHash = r.oldHash || computeExternalExtKey(personal, r.key);
      restored.set(extHash, {
        key: r.key,
        nativeId: r.id,
        fingerprint: hash(r.content),
        returning: true,
        retired: r.state === 'retired',
      });
    }

    const hasProv = tables.has('history_provenance');
    for (const t of db.prepare(`SELECT s.source, s.session, s.workspace, s.title,
      coalesce(l.original_path, s.workspace) AS original_workspace,
      t.n, t.role, t.content ${hasProv ? ', p.origin_kind' : ", NULL AS origin_kind"}
      FROM turns t JOIN sessions s USING(sid)
      LEFT JOIN legacy_sessions l USING(sid)
      ${hasProv ? 'LEFT JOIN history_provenance p ON p.turn_id=t.id' : ''}
      WHERE t.content<>''`).iterate()) {
      const ref = turnRef(t.source, t.session, t.workspace, t.n, t.role);
      turnMap.set(ref, {
        sha256: digest(t.content),
        originKind: t.origin_kind || 'legacy_dispatch',
        title: t.title,
        originalWorkspace: t.original_workspace,
      });
    }
  });

  return {
    ...plan,
    origin: priorOrigin || resolveRealPathForMatch(source),
    sessions,
    restored,
    _rollbackReturn: {
      sourceDir: source,
      checkpointSha256: verifiedStatus.checkpointSha256,
      memoryHash, sessionsHash,
      turnMap,
      priorLegacyMode: priorLegacyMode || (turnMap.size === 0 ? 'records_only' : 'per_turn'),
      priorOrigin,
      priorOriginShortId,
      priorOriginSha256,
    },
  };
}

function restoreArchives(db, source, plan) {
  let restoredQuarantinedHistory = 0;
  frozen(checkpointFile(source), original => {
    const tables = new Set(original.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    for (const row of original.prepare('SELECT * FROM legacy_orphans').iterate()) {
      if (digest(row.payload) !== row.checksum) fail('rollback_orphan_mismatch');
      archiveOrphan(db, row.ref, JSON.parse(row.payload), plan);
    }
    for (const row of original.prepare("SELECT * FROM quarantine WHERE kind IN ('task','cursor','legacy_key')").iterate()) {
      db.run('INSERT OR IGNORE INTO quarantine VALUES(?,?,?)', row.kind, row.ref, row.reason);
    }
    if (tables.has('legacy_history_quarantine')) {
      for (const row of original.prepare('SELECT * FROM legacy_history_quarantine').iterate()) {
        if (digest(row.payload) !== row.checksum) fail('rollback_quarantine_mismatch');
        if (isExcludedWorkspacePath(row.workspace, plan.excludedWorkspaces)) continue;
        db.run('INSERT OR REPLACE INTO legacy_history_quarantine VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
          row.ref, row.source, row.session, row.workspace, row.original_workspace,
          row.turn_index, row.role, row.timestamp, row.content_sha256, row.reason, row.payload, row.checksum);
        db.run("INSERT OR REPLACE INTO quarantine VALUES('legacy_history',?,?)", row.ref, row.reason);
        restoredQuarantinedHistory++;
      }
    }
  });
  return { restoredQuarantinedHistory };
}

export function collectRollbackBlockers(db) {
  const integrity = db.one('PRAGMA integrity_check').integrity_check;
  const blockers = {
    guards: db.one('SELECT count(*) n FROM guards').n,
    pausedScopes: db.one('SELECT count(*) n FROM scopes WHERE paused<>0').n,
    nonExpressibleRecords: db.one("SELECT count(*) n FROM records WHERE state NOT IN ('active','retired')").n,
    legacyQuarantine: db.one("SELECT count(*) n FROM quarantine WHERE kind='legacy'").n,
    jobs: db.one('SELECT count(*) n FROM jobs').n,
  };
  let exportError = null;
  if (integrity !== 'ok') {
    exportError = 'invalid_snapshot';
  } else {
    try {
      validateLegacyExportable(db.db);
    } catch (err) {
      exportError = err.code || err.message;
    }
  }
  const hasBlockers = Object.values(blockers).some(n => n > 0);
  return { ok: !hasBlockers && !exportError, blockers, exportError };
}

function assertRollbackExpressible(db) {
  const check = collectRollbackBlockers(db);
  if (check.exportError === 'invalid_snapshot') fail('invalid_snapshot');
  if (Object.values(check.blockers).some(n => n > 0)) fail('cannot_represent_in_legacy');
  if (check.exportError) fail(check.exportError);
}

async function loadLegacyMemoryDb(pkg) {
  if (!pkg || !path.isAbsolute(pkg)) fail('explicit_legacy_package_required');
  const entry = path.join(pkg, 'dist', 'store', 'sqlite.js');
  if (!fs.existsSync(entry) || !fs.lstatSync(entry).isFile()) fail('invalid_legacy_package');
  await import('./esm-shim-register.mjs');
  const mod = await import(pathToFileURL(entry).href);
  if (typeof mod?.MemoryDb !== 'function') fail('invalid_legacy_package');
  return mod.MemoryDb;
}

function buildRollbackProvenance(db) {
  const legacyTurns = db.one(`SELECT count(*) n FROM turns t
    LEFT JOIN history_provenance p ON p.turn_id=t.id
    WHERE t.content<>'' AND coalesce(p.origin_kind,'legacy_dispatch')<>'native'`).n;
  const nativeTurns = db.one(`SELECT count(*) n FROM turns t
    JOIN history_provenance p ON p.turn_id=t.id
    WHERE t.content<>'' AND p.origin_kind='native'`).n;
  const quarantinedTurns = db.one('SELECT count(*) n FROM legacy_history_quarantine').n;
  const legacyHistoryMode = db.meta('legacy_history_mode') ||
    (legacyTurns === 0 && quarantinedTurns === 0 ? 'records_only' : 'per_turn');
  return {
    legacyHistoryMode,
    legacyTurns,
    nativeTurns,
    quarantinedTurns,
    legacyOrigin: db.meta('legacy_origin') || null,
    legacyOriginShortId: db.meta('legacy_origin_short_id') || null,
    legacyOriginSha256: db.meta('legacy_origin_sha256') || null,
  };
}

function headPosition(db) {
  return db.one('SELECT seq,chain FROM events ORDER BY seq DESC LIMIT 1') || { seq: 0, chain: null };
}

function verifyFreezeProofMatchesDb(db, freezeRecord) {
  const identity = db.identity();
  const head = headPosition(db);
  const p = freezeRecord?.proof;
  if (!p || !p.frozen || p.library_id !== identity.library_id || p.generation !== identity.generation ||
      p.seq !== head.seq || (p.chain ?? null) !== (head.chain ?? null)) {
    fail('rollback_proof_mismatch');
  }
}

// Never publish recovery metadata in a directory that another process won or replaced.
function ownedRollbackStatus(record) {
  const dir = record.destination;
  if (!dir || !fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory() ||
      resolveRealPathForMatch(dir) !== dir || !fs.existsSync(statusFile(dir)) ||
      !fs.lstatSync(statusFile(dir)).isFile()) return null;
  let status;
  try { status = read(statusFile(dir)); } catch { return null; }
  return status?.rollback_id === record.rollback_id ? status : null;
}

function executeRollbackExport(db, destination, MemoryDb, freezeRecord, hooks = {}) {
  const proof = freezeRecord.proof;
  const rollbackId = freezeRecord.rollback_id;
  const canonicalDest = resolveRealPathForMatch(destination);
  const provenance = buildRollbackProvenance(db);

  try {
    hooks.afterFreeze?.();
    fs.mkdirSync(destination, { mode: 0o700 });
    write(statusFile(destination), { phase: 'rollback_staging', rollback_id: rollbackId, proof, provenance });
    fs.mkdirSync(path.join(destination, 'native-checkpoint'), { mode: 0o700 });
    const checkpoint = checkpointFile(destination);
    db.run('VACUUM INTO ?', checkpoint);
    const checkpointSha256 = fileHash(checkpoint);
    const receipts = db.one('SELECT count(*) n FROM receipts').n;
    write(statusFile(destination), {
      phase: 'checkpoint_ready', rollback_id: rollbackId, proof, receipts, checkpointSha256, provenance,
    });
    hooks.afterCheckpoint?.();
    exportLegacy(db.db, destination, MemoryDb);
    write(statusFile(destination), {
      phase: 'exported', rollback_id: rollbackId, proof, receipts, checkpointSha256, provenance,
    });
    hooks.afterExport?.();
    const baseline = { proof, receipts, checkpointSha256 };
    const checked = checkExport(destination, baseline);
    hooks.afterVerify?.();
    const result = {
      phase: 'rollback_verified', rollback_id: rollbackId, ...baseline, ...checked, provenance, automaticCutover: false,
    };
    const manifestHash = digest(JSON.stringify(result));
    // Point of no return: commit 'publishing' in source DB BEFORE writing 'rollback_verified'
    // to destination. From this instant on, abortRollback is permanently forbidden.
    db.tx(() => {
      db.set('rollback_freeze', JSON.stringify({
        ...freezeRecord,
        status: 'publishing',
        destination: canonicalDest,
        checkpointSha256,
        receipts,
        manifestHash,
      }));
    });
    hooks.beforePublishManifest?.();
    write(statusFile(destination), result);
    db.tx(() => {
      db.set('rollback_freeze', JSON.stringify({
        ...freezeRecord,
        status: 'published',
        destination: canonicalDest,
        checkpointSha256,
        receipts,
        manifestHash,
        publishedAt: Date.now(),
      }));
    });
    return result;
  } catch (err) {
    const errCode = err?.code || err?.message || 'rollback_failed';
    const latest = JSON.parse(db.meta('rollback_freeze') || 'null');
    if (latest && latest.status !== 'publishing' && latest.status !== 'published') {
      try {
        db.tx(() => {
          db.set('rollback_freeze', JSON.stringify({
            ...latest,
            status: 'failed',
            destination: canonicalDest,
            error: errCode,
            failedAt: Date.now(),
          }));
        });
      } catch { /* keep frozen */ }
      if (ownedRollbackStatus(latest)) {
        try {
          const cp = checkpointFile(destination);
          write(statusFile(destination), {
            phase: 'rollback_failed',
            rollback_id: rollbackId,
            error: errCode,
            proof,
            ...(fs.existsSync(cp) ? { checkpointSha256: fileHash(cp) } : {}),
            provenance,
          });
        } catch { /* preserve existing partial failure site */ }
      }
    }
    throw err;
  }
}

export async function rollbackCheck(dir, pkg) {
  if (!fs.existsSync(path.join(dir, 'prime.sqlite'))) fail('missing_library');
  await loadLegacyMemoryDb(pkg);
  const db = new CoreStore(dir, { maintenance: true });
  try {
    if (db.meta('directory') !== db.dir) fail('library_requires_rebind');
    const state = db.meta('state');
    const check = collectRollbackBlockers(db);
    return {
      ok: state === 'open' && check.ok,
      state,
      ...db.identity(),
      blockers: check.blockers,
      exportError: check.exportError,
      records: db.one('SELECT count(*) n FROM records').n,
      turns: db.one('SELECT count(*) n FROM turns').n,
      quarantinedHistory: db.one('SELECT count(*) n FROM legacy_history_quarantine').n,
      rollbackFreeze: JSON.parse(db.meta('rollback_freeze') || 'null'),
    };
  } finally { db.close(); }
}

export async function rollback(dir, destination, pkg, options = {}) {
  separate(dir, destination);
  if (!fs.existsSync(path.join(dir, 'prime.sqlite'))) fail('missing_library');
  assertNoLiveDaemon(dir);
  if (fs.existsSync(destination)) fail('target_exists');
  const MemoryDb = await loadLegacyMemoryDb(pkg);
  const db = new CoreStore(dir, { maintenance: true });
  try {
    if (db.meta('directory') !== db.dir) fail('library_requires_rebind');
    const freezeRecord = db.tx(() => {
      if (db.meta('state') !== 'open') fail('library_restricted');
      if (fs.existsSync(destination)) fail('target_exists');
      assertRollbackExpressible(db);
      db.set('state', 'frozen');
      const proof = { ...db.identity(), ...headPosition(db), frozen: true };
      const rec = {
        rollback_id: uid(),
        status: 'exporting',
        destination: resolveRealPathForMatch(destination),
        proof,
        startedAt: Date.now(),
      };
      db.set('rollback_freeze', JSON.stringify(rec));
      return rec;
    });
    return executeRollbackExport(db, destination, MemoryDb, freezeRecord, options._testHooks);
  } finally { db.close(); }
}

export async function resumeRollback(dir, newDestination, pkg, options = {}) {
  separate(dir, newDestination);
  if (!fs.existsSync(path.join(dir, 'prime.sqlite'))) fail('missing_library');
  assertNoLiveDaemon(dir);
  const MemoryDb = await loadLegacyMemoryDb(pkg);
  const db = new CoreStore(dir, { maintenance: true });
  try {
    if (db.meta('directory') !== db.dir) fail('library_requires_rebind');
    if (db.meta('state') !== 'frozen') fail('library_not_frozen');
    const freezeRecord = JSON.parse(db.meta('rollback_freeze') || 'null');
    if (!freezeRecord) fail('cannot_resume_non_rollback');
    if (freezeRecord.status === 'published') fail('rollback_already_published');
    verifyFreezeProofMatchesDb(db, freezeRecord);

    const prevDest = freezeRecord.destination;
    const prevStatus = ownedRollbackStatus(freezeRecord);
    if (prevStatus?.phase === 'rollback_verified') {
      verifyRollback(prevDest);
      db.tx(() => {
        db.set('rollback_freeze', JSON.stringify({ ...freezeRecord, status: 'published', publishedAt: Date.now() }));
      });
      if (resolveRealPathForMatch(newDestination) === prevDest) return prevStatus;
      fail('rollback_already_published');
    }

    // Complete an interrupted publish on the exact same verified destination.
    if (freezeRecord.status === 'publishing' && resolveRealPathForMatch(newDestination) === prevDest) {
      if (!prevStatus) fail('rollback_destination_mismatch');
      const provenance = buildRollbackProvenance(db);
      const baseline = {
        proof: freezeRecord.proof,
        receipts: freezeRecord.receipts,
        checkpointSha256: freezeRecord.checkpointSha256,
      };
      const checked = checkExport(prevDest, baseline);
      const result = {
        phase: 'rollback_verified', rollback_id: freezeRecord.rollback_id,
        ...baseline, ...checked, provenance, automaticCutover: false,
      };
      if (digest(JSON.stringify(result)) !== freezeRecord.manifestHash) fail('rollback_manifest_mismatch');
      write(statusFile(prevDest), result);
      db.tx(() => {
        db.set('rollback_freeze', JSON.stringify({ ...freezeRecord, status: 'published', publishedAt: Date.now() }));
      });
      return result;
    }

    if (fs.existsSync(newDestination)) fail('target_exists');
    assertRollbackExpressible(db);
    if (prevStatus) {
      try {
        write(statusFile(prevDest), {
          phase: 'rollback_superseded',
          rollback_id: freezeRecord.rollback_id,
          supersededBy: resolveRealPathForMatch(newDestination),
          proof: freezeRecord.proof,
        });
      } catch { /* keep forensic site */ }
    }
    const nextRecord = {
      ...freezeRecord,
      status: freezeRecord.status === 'publishing' ? 'publishing' : 'exporting',
      destination: resolveRealPathForMatch(newDestination),
      retriedAt: Date.now(),
    };
    db.tx(() => db.set('rollback_freeze', JSON.stringify(nextRecord)));
    return executeRollbackExport(db, newDestination, MemoryDb, nextRecord, options._testHooks);
  } finally { db.close(); }
}

export function abortRollback(dir) {
  if (!fs.existsSync(path.join(dir, 'prime.sqlite'))) fail('missing_library');
  assertNoLiveDaemon(dir);
  const db = new CoreStore(dir, { maintenance: true });
  try {
    if (db.meta('directory') !== db.dir) fail('library_requires_rebind');
    if (db.meta('state') !== 'frozen') fail('library_not_frozen');
    const freezeRecord = JSON.parse(db.meta('rollback_freeze') || 'null');
    if (!freezeRecord) fail('cannot_unfreeze_non_rollback');
    if (freezeRecord.status === 'publishing' || freezeRecord.status === 'published') {
      fail('rollback_already_published');
    }
    verifyFreezeProofMatchesDb(db, freezeRecord);

    const prevDest = freezeRecord.destination;
    const prevStatus = ownedRollbackStatus(freezeRecord);
    if (prevStatus) {
      if (prevStatus?.phase === 'rollback_verified') {
        db.tx(() => {
          db.set('rollback_freeze', JSON.stringify({ ...freezeRecord, status: 'published', publishedAt: Date.now() }));
        });
        fail('rollback_already_published');
      }
      write(statusFile(prevDest), {
        phase: 'rollback_aborted',
        rollback_id: freezeRecord.rollback_id,
        abortedAt: Date.now(),
        priorPhase: prevStatus?.phase || 'unknown',
        proof: freezeRecord.proof,
      });
    }

    return db.tx(() => {
      db.set('state', 'open');
      db.run("DELETE FROM meta WHERE name='rollback_freeze'");
      db.event({ kind: 'rollback_aborted', rollback_id: freezeRecord.rollback_id });
      return { ok: true, ...db.identity(), state: 'open', aborted_rollback_id: freezeRecord.rollback_id };
    });
  } finally { db.close(); }
}
