import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { atomicWriteTextSync } from './atomic-file.mjs';
import { isExcludedWorkspacePath, resolveRealPathForMatch as real } from './config.mjs';
import { CoreStore, digest, fail, identifier, uid } from './core-store.mjs';
import { assertLabLocation, assertProjectLab, labIdentity } from './project-lab.mjs';
import { source as PROJECT_SOURCE } from './project-registry.mjs';
import { admissible, coversProject } from './project-scope.mjs';
import { checksum, fields, fingerprint, number, parseProject } from './project-wire.mjs';

export const HOST_PROOF_SCHEMA = 'pm-j1-host-recovery-proof.v1';
export const HOST_HIGH_WATER_SCHEMA = 'pm-j1-host-high-water.v1';
export const HOST_TRUST_SCHEMA = 'pm-j1-host-trust.v1';
export const HOST_HIGH_WATER_CHALLENGE_SCHEMA = 'pm-j1-host-high-water-challenge.v1';
export const HOST_PUBLISH_CHALLENGE_SCHEMA = 'pm-j1-host-publish-challenge.v1';
export const HOST_PUBLISH_RECEIPT_SCHEMA = 'pm-j1-host-publish-receipt.v1';
export const JOINT_RECOVERY_VERSION = 1;

const MAX_CLOCK_SKEW_MS = 60_000;
const DEFAULT_PROOF_TTL_MS = 3_600_000;
const DEFAULT_CHALLENGE_TTL_MS = MAX_CLOCK_SKEW_MS;
const CLAIM_LOCK_TIMEOUT_MS = 150;
const ALLOWED_TAIL_EVENTS = new Set([
  'record',
  'guard',
  'operation',
  'grant',
  'revoke',
  'project_operation',
  'project_grant',
  'project_revoke',
]);
const IGNORED_LOGICAL_META_KEYS = new Set([
  'state',
  'project_checkpoint',
  'joint_recovery',
  'joint_recovery_target',
]);
const FORBIDDEN_ADAPTER_KINDS = new Set([
  'snapshot',
  'snapshot_bundled',
  'snapshot-bundled',
  'unsigned',
  'self',
  'unknown',
  'none',
  'local-db',
]);
const SUSPICIOUS_SNAPSHOT_RE = /(?:host[-_]?proof|high[-_]?water|claims|joint[-_]?recovery)/i;

const dbFile = dir => path.join(dir, 'prime.sqlite');
const checkpointFile = dir => path.join(dir, 'project-checkpoint.json');
const snapshotManifestFile = dir => path.join(dir, 'snapshot.json');
const recoveryMarkerFile = dir => path.join(dir, 'joint-recovery.json');

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback wait
    }
  }
}

function nowTimestamp(nowFn) {
  const value = typeof nowFn === 'function' ? nowFn() : Date.now();
  return number(value, 0);
}

function dirIdentity(dir) {
  const stat = fs.statSync(dir, { bigint: true });
  if (!stat.isDirectory() || !stat.ino) fail('missing_directory_identity', 409);
  return `${stat.dev}/${stat.ino}`;
}

function beneathOrEqual(child, parent) {
  if (child === parent) return true;
  const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep;
  return child.startsWith(prefix);
}

function pathsOverlap(a, b) {
  const ra = real(a);
  const rb = real(b);
  if (!ra || !rb) return true;
  return beneathOrEqual(ra, rb) || beneathOrEqual(rb, ra);
}

function assertNonOverlapping(namedPaths, code = 'overlapping_paths', status = 400) {
  const valid = namedPaths.filter(([, p]) => typeof p === 'string' && p.trim());
  for (let i = 0; i < valid.length; i++) {
    for (let j = i + 1; j < valid.length; j++) {
      if (pathsOverlap(valid[i][1], valid[j][1])) fail(code, status);
    }
  }
}

function assertTrustIsolation(libraryPaths, trustPaths) {
  for (const libPath of libraryPaths) {
    if (!libPath) continue;
    for (const trustPath of trustPaths) {
      if (!trustPath) continue;
      if (pathsOverlap(libPath, trustPath)) fail('untrusted_proof_location', 403);
    }
  }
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

function assertNoLiveDaemon(dir) {
  for (const name of ['agy-prime-memory-daemon.json', 'prime-host.json']) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) continue;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (parsed && Number.isInteger(parsed.pid) && parsed.pid !== process.pid && isPidAlive(parsed.pid)) {
      fail('stop_daemon_first', 409);
    }
  }
}

function readStrictJsonFile(filePath, missingCode = 'missing_file') {
  if (!filePath || !fs.existsSync(filePath) || !fs.lstatSync(filePath).isFile()) {
    fail(missingCode, 400);
  }
  return parseProject(fs.readFileSync(filePath));
}

function openReadOnlySqlite(filePath, { requireOfflineClean = false } = {}) {
  if (!fs.existsSync(filePath) || !fs.lstatSync(filePath).isFile()) {
    fail('missing_library', 404);
  }
  let target = filePath;
  if (requireOfflineClean) {
    for (const suffix of ['-wal', '-journal']) {
      const sidecar = filePath + suffix;
      if (fs.existsSync(sidecar) && fs.statSync(sidecar).size > 0) {
        fail('consistent_offline_copy_required', 409);
      }
    }
    const uri = pathToFileURL(path.resolve(filePath));
    uri.searchParams.set('immutable', '1');
    target = uri.href;
  }
  const db = new DatabaseSync(target, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1500');
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

function assertExistingLibraryDir(dir, missingCode = 'missing_library') {
  if (typeof dir !== 'string' || !dir.trim()) fail(missingCode, 404);
  if (!fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory()) fail(missingCode, 404);
  const file = dbFile(dir);
  if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) fail(missingCode, 404);
}

function openExistingStore(dir, opts, missingCode = 'missing_library') {
  assertExistingLibraryDir(dir, missingCode);
  return new CoreStore(dir, opts);
}

function queryAll(dbOrRaw, sql, ...args) {
  const raw = dbOrRaw?.db ?? dbOrRaw;
  return raw.prepare(sql).all(...args);
}

function queryOne(dbOrRaw, sql, ...args) {
  const raw = dbOrRaw?.db ?? dbOrRaw;
  return raw.prepare(sql).get(...args);
}

function tableSet(dbOrRaw) {
  return new Set(
    queryAll(dbOrRaw, "SELECT name FROM sqlite_master WHERE type='table'").map(r => r.name),
  );
}

function computeLogicalStateDigest(dbOrRaw, { maxEventSeq = null } = {}) {
  const tables = tableSet(dbOrRaw);
  const hash = crypto.createHash('sha256');
  const feed = (section, rows) => {
    hash.update(section + '\0');
    hash.update(JSON.stringify(rows));
    hash.update('\n');
  };

  const metaRows = queryAll(dbOrRaw, 'SELECT name, value FROM meta ORDER BY name')
    .filter(r => !IGNORED_LOGICAL_META_KEYS.has(r.name));
  feed('meta', metaRows);

  const specs = [
    ['grants', 'SELECT source, grant_id, token_hash, rights FROM grants ORDER BY source'],
    ['records', 'SELECT id, owner, key, revision, state, content, type, workspace, policy, attributes, starts, expires, created, updated FROM records ORDER BY id'],
    ['guards', 'SELECT owner, key, revision FROM guards ORDER BY owner, key'],
    ['receipts', 'SELECT generation, source, operation, key, fingerprint, result FROM receipts ORDER BY generation, source, operation'],
    ['sessions', 'SELECT sid, source, session, workspace, title FROM sessions ORDER BY sid'],
    ['turns', 'SELECT id, sid, n, role, content, stamp, fingerprint, parent, interaction, permission, epoch FROM turns ORDER BY id'],
    ['jobs', 'SELECT turn, epoch, generation, mode FROM jobs ORDER BY turn'],
    ['evidence', 'SELECT record, turn, blocked FROM evidence ORDER BY record, turn'],
    ['scopes', 'SELECT workspace, revision, paused FROM scopes ORDER BY workspace'],
    ['quarantine', 'SELECT kind, ref, reason FROM quarantine ORDER BY kind, ref'],
    ['j1_scopes', 'SELECT id, location, state, grant_id, token_hash, rights FROM j1_scopes ORDER BY id'],
    ['j1_entries', 'SELECT scope, ref, topic_key, item FROM j1_entries ORDER BY scope, ref'],
    ['j1_operations', 'SELECT scope, op, kind, hash, grant_id, result FROM j1_operations ORDER BY scope, op'],
    ['j1_history', 'SELECT scope, session, interaction, n, role, ref, content FROM j1_history ORDER BY scope, session, n'],
    ['j1_transfers', 'SELECT scope, id, state FROM j1_transfers ORDER BY scope, id'],
    ['legacy_keys', 'SELECT owner, hash, local_key, revision FROM legacy_keys ORDER BY owner, hash'],
    ['legacy_rows', 'SELECT record, baseline, checksum, restricted FROM legacy_rows ORDER BY record'],
    ['legacy_orphans', 'SELECT ref, payload, checksum FROM legacy_orphans ORDER BY ref'],
    ['legacy_sessions', 'SELECT sid, original_path FROM legacy_sessions ORDER BY sid'],
    ['legacy_history_quarantine', 'SELECT ref, source, session, workspace, original_workspace, turn_index, role, timestamp, content_sha256, reason, payload, checksum FROM legacy_history_quarantine ORDER BY ref'],
    ['history_provenance', 'SELECT turn_id, origin_kind FROM history_provenance ORDER BY turn_id'],
  ];

  for (const [name, sql] of specs) {
    feed(name, tables.has(name) ? queryAll(dbOrRaw, sql) : []);
  }

  const eventRows = maxEventSeq === null
    ? queryAll(dbOrRaw, 'SELECT seq, effect, chain FROM events ORDER BY seq ASC')
    : queryAll(dbOrRaw, 'SELECT seq, effect, chain FROM events WHERE seq<=? ORDER BY seq ASC', maxEventSeq);
  feed('events', eventRows);

  return hash.digest('hex');
}

function canonicalTrustPaths(adapter) {
  return [...new Set((adapter.trustPaths || []).map(p => real(p)))].sort();
}

function sqlMeta(rawDb, name) {
  return rawDb.prepare('SELECT value FROM meta WHERE name=?').get(name)?.value ?? null;
}

function headPosition(db) {
  return db.one('SELECT seq,chain FROM events ORDER BY seq DESC LIMIT 1') || { seq: 0, chain: null };
}

function rawHeadPosition(rawDb) {
  return rawDb.prepare('SELECT seq,chain FROM events ORDER BY seq DESC LIMIT 1').get() || { seq: 0, chain: null };
}

function failWithDetails(code, status, details) {
  try {
    fail(code, status);
  } catch (err) {
    err.details = details;
    throw err;
  }
}

export function computePublicKeyDigest(publicKeyPem) {
  if (typeof publicKeyPem !== 'string' || !publicKeyPem.trim()) fail('invalid_public_key', 403);
  let keyObj;
  try {
    keyObj = crypto.createPublicKey(publicKeyPem);
  } catch {
    fail('invalid_public_key', 403);
  }
  if (keyObj.asymmetricKeyType !== 'ed25519') fail('invalid_public_key', 403);
  return digest(keyObj.export({ type: 'spki', format: 'der' }));
}

export function computeProofPayloadDigest(unsignedPayload) {
  if (!unsignedPayload || typeof unsignedPayload !== 'object' || Array.isArray(unsignedPayload)) {
    fail('invalid_proof_payload', 400);
  }
  const copy = { ...unsignedPayload };
  delete copy.payload_digest;
  delete copy.signature;
  return fingerprint(copy);
}

export function computeWithdrawalDigest(entries) {
  if (!Array.isArray(entries)) fail('invalid_entries', 400);
  const withdrawals = entries
    .filter(item => item && item.state === 'retired')
    .map(item => {
      if ('value' in item || 'value_digest' in item) fail('retired_body', 409);
      return {
        ref: identifier(item.ref, 'ref'),
        topic: identifier(item.topic, 'topic'),
        revision: identifier(item.revision, 'revision'),
        visibility: ['default', 'search_only'].includes(item.visibility)
          ? item.visibility
          : fail('unsupported_entry', 409),
        withdrawn_at: number(item.withdrawn_at, 0),
        evidence_ref: identifier(item.evidence_ref, 'evidence_ref'),
      };
    })
    .sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  return {
    withdrawal_count: withdrawals.length,
    withdrawal_digest: fingerprint(withdrawals),
    withdrawals,
  };
}

export function generateSyntheticHostKeyPair(key_id = `key-${uid()}`) {
  const id = identifier(key_id, 'key_id');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    key_id: id,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

function signEnvelope(payload, { privateKeyPem, key_id, expectedSchema }) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    fail('invalid_proof_payload', 400);
  }
  if (payload.schema !== expectedSchema) fail('invalid_schema', 400);
  if (typeof privateKeyPem !== 'string' || !privateKeyPem.trim()) fail('invalid_signing_key', 400);
  const keyId = identifier(key_id, 'key_id');
  const unsigned = { ...payload };
  delete unsigned.payload_digest;
  delete unsigned.signature;
  const payload_digest = fingerprint(unsigned);
  const sig = crypto.sign(null, Buffer.from(payload_digest, 'utf8'), privateKeyPem).toString('base64');
  return {
    ...unsigned,
    payload_digest,
    signature: {
      algorithm: 'ed25519',
      key_id: keyId,
      value: sig,
    },
  };
}

export function signSyntheticHostProof(payload, { privateKeyPem, key_id }) {
  return signEnvelope(payload, { privateKeyPem, key_id, expectedSchema: HOST_PROOF_SCHEMA });
}

export function signSyntheticHighWater(payload, { privateKeyPem, key_id }) {
  return signEnvelope(payload, { privateKeyPem, key_id, expectedSchema: HOST_HIGH_WATER_SCHEMA });
}

export function signSyntheticPublishReceipt(payload, { privateKeyPem, key_id }) {
  return signEnvelope(payload, { privateKeyPem, key_id, expectedSchema: HOST_PUBLISH_RECEIPT_SCHEMA });
}

export function verifySignedEnvelope(envelope, { publicKeyPem, key_id, expectedSchema } = {}) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    fail('invalid_proof_signature', 403);
  }
  if (expectedSchema && envelope.schema !== expectedSchema) fail('invalid_schema', 400);
  if (typeof publicKeyPem !== 'string' || !publicKeyPem.trim()) fail('invalid_public_key', 403);
  const sig = envelope.signature;
  if (!sig || typeof sig !== 'object' || Array.isArray(sig)) fail('invalid_proof_signature', 403);
  fields(sig, ['algorithm', 'key_id', 'value']);
  if (sig.algorithm !== 'ed25519') fail('invalid_proof_signature', 403);
  identifier(sig.key_id, 'key_id');
  if (key_id !== undefined && sig.key_id !== key_id) fail('invalid_proof_signature', 403);
  if (envelope.issuer?.key_id !== sig.key_id) fail('invalid_proof_signature', 403);
  if (typeof sig.value !== 'string' || !sig.value.trim()) fail('invalid_proof_signature', 403);
  const expectedDigest = computeProofPayloadDigest(envelope);
  if (checksum(envelope.payload_digest) !== expectedDigest) fail('invalid_proof_signature', 403);
  let verified = false;
  try {
    verified = crypto.verify(
      null,
      Buffer.from(expectedDigest, 'utf8'),
      publicKeyPem,
      Buffer.from(sig.value, 'base64'),
    );
  } catch {
    verified = false;
  }
  if (!verified) fail('invalid_proof_signature', 403);
  return { ok: true };
}

function validateHostAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object' || Array.isArray(adapter)) {
    fail('invalid_host_adapter', 400);
  }
  const kind = identifier(adapter.kind, 'adapter_kind');
  if (FORBIDDEN_ADAPTER_KINDS.has(kind.toLowerCase())) fail('invalid_host_adapter', 403);
  for (const method of ['verifyAttestation', 'readHighWater', 'claimRecovery', 'confirmPublish']) {
    if (typeof adapter[method] !== 'function') fail('invalid_host_adapter', 400);
  }
  if (adapter.trustPaths !== undefined) {
    if (!Array.isArray(adapter.trustPaths) || adapter.trustPaths.some(p => typeof p !== 'string' || !p.trim())) {
      fail('invalid_host_adapter', 400);
    }
  }
  return adapter;
}

function validateLocalState(localState) {
  fields(localState, ['writers_stopped', 'outbox_drained', 'pending_outbox_count', 'active_writers']);
  if (localState.writers_stopped !== true || number(localState.active_writers, 0) !== 0) {
    fail('writers_not_stopped', 409);
  }
  if (localState.outbox_drained !== true || number(localState.pending_outbox_count, 0) !== 0) {
    fail('outbox_not_drained', 409);
  }
}

function validateTransferDecision(decision) {
  fields(decision, ['owner', 'source_revision', 'target_revision', 'manifest_digest', 'restriction_digest']);
  if (!['native', 'host'].includes(decision.owner)) fail('ambiguous_transfer', 409);
  identifier(decision.source_revision, 'source_revision');
  identifier(decision.target_revision, 'target_revision');
  checksum(decision.manifest_digest);
  if (decision.restriction_digest !== null) checksum(decision.restriction_digest);
}

function validateBindingEnvelope(pb) {
  fields(pb, [
    'binding_id',
    'library_id',
    'generation',
    'source_id',
    'profile_id',
    'workspace_id',
    'controller_id',
    'scope_revision',
    'epoch',
    'owner',
    'base_owner',
    'paused',
    'restrictions',
    'document',
    'transfer',
    'local_stop',
  ]);
  for (const key of [
    'binding_id',
    'library_id',
    'generation',
    'source_id',
    'profile_id',
    'workspace_id',
    'controller_id',
    'scope_revision',
    'epoch',
  ]) {
    identifier(pb[key], key);
  }
  if (pb.source_id !== PROJECT_SOURCE) fail('binding_proof_mismatch', 409);
  if (!['native', 'host'].includes(pb.base_owner)) fail('binding_proof_mismatch', 409);
  if (!['native', 'host', 'off'].includes(pb.owner)) fail('binding_proof_mismatch', 409);
  if (typeof pb.paused !== 'boolean') fail('binding_proof_mismatch', 409);
  if (pb.paused && pb.owner !== 'off') fail('binding_proof_mismatch', 409);
  if (!pb.paused && pb.owner !== pb.base_owner) fail('binding_proof_mismatch', 409);

  fields(pb.restrictions, [
    'pending_count',
    'restriction_digest',
    'restriction_revision',
    'unresolved',
    'withdrawal_count',
    'withdrawal_digest',
    'withdrawals',
  ]);
  if (number(pb.restrictions.pending_count, 0) > 0) fail('pending_restrictions', 409);
  if (pb.restrictions.restriction_digest !== null) checksum(pb.restrictions.restriction_digest);
  if (pb.restrictions.restriction_revision !== null) {
    identifier(pb.restrictions.restriction_revision, 'restriction_revision');
  }
  if (typeof pb.restrictions.unresolved !== 'boolean') fail('invalid_fields', 400);
  if (pb.restrictions.unresolved !== false) fail('unresolved_restriction', 409);
  const wCount = number(pb.restrictions.withdrawal_count, 0);
  checksum(pb.restrictions.withdrawal_digest);
  if (!Array.isArray(pb.restrictions.withdrawals) || pb.restrictions.withdrawals.length !== wCount) {
    fail('withdrawal_history_mismatch', 409);
  }
  let prevRef = null;
  for (const w of pb.restrictions.withdrawals) {
    fields(w, ['ref', 'topic', 'revision', 'visibility', 'withdrawn_at', 'evidence_ref']);
    identifier(w.ref, 'ref');
    identifier(w.topic, 'topic');
    identifier(w.revision, 'revision');
    identifier(w.evidence_ref, 'evidence_ref');
    if (!['default', 'search_only'].includes(w.visibility)) fail('withdrawal_history_mismatch', 409);
    number(w.withdrawn_at, 0);
    if (prevRef !== null && !(prevRef < w.ref)) fail('withdrawal_history_mismatch', 409);
    prevRef = w.ref;
  }
  if (fingerprint(pb.restrictions.withdrawals) !== pb.restrictions.withdrawal_digest) {
    fail('withdrawal_history_mismatch', 409);
  }

  fields(pb.document, ['present', 'version', 'digest']);
  if (typeof pb.document.present !== 'boolean') fail('invalid_fields', 400);
  if (pb.base_owner === 'host') {
    if (pb.document.present !== true || pb.document.version === null || pb.document.digest === null) {
      fail('missing_host_document_proof', 409);
    }
    identifier(pb.document.version, 'document_version');
    checksum(pb.document.digest);
  } else if (pb.document.present === false) {
    if (pb.document.version !== null || pb.document.digest !== null) fail('invalid_document_proof', 400);
  } else {
    identifier(pb.document.version, 'document_version');
    checksum(pb.document.digest);
  }

  fields(pb.transfer, ['active_transfer_id', 'last_transfer_id', 'last_transfer_step', 'last_transfer_decision']);
  if (pb.transfer.active_transfer_id !== null) fail('in_flight_transfer', 409);
  if (pb.transfer.last_transfer_id === null) {
    if (pb.transfer.last_transfer_step !== null || pb.transfer.last_transfer_decision !== null) {
      fail('ambiguous_transfer', 409);
    }
  } else {
    identifier(pb.transfer.last_transfer_id, 'transfer_id');
    if (!['active', 'aborted'].includes(pb.transfer.last_transfer_step)) fail('in_flight_transfer', 409);
    if (pb.transfer.last_transfer_step === 'active') {
      if (!pb.transfer.last_transfer_decision || typeof pb.transfer.last_transfer_decision !== 'object') {
        fail('ambiguous_transfer', 409);
      }
      validateTransferDecision(pb.transfer.last_transfer_decision);
    } else if (pb.transfer.last_transfer_decision !== null) {
      fail('ambiguous_transfer', 409);
    }
  }

  fields(pb.local_stop, ['writers_stopped', 'outbox_drained', 'pending_outbox_count']);
  if (pb.local_stop.writers_stopped !== true) fail('writers_not_stopped', 409);
  if (pb.local_stop.outbox_drained !== true || number(pb.local_stop.pending_outbox_count, 0) !== 0) {
    fail('outbox_not_drained', 409);
  }
}

function validateHostProofStructure(proof, adapterKind, nowMs) {
  fields(proof, [
    'schema',
    'proof_id',
    'recovery_id',
    'freeze_id',
    'issued_at',
    'expires_at',
    'issuer',
    'library',
    'local_state',
    'bindings',
    'payload_digest',
    'signature',
  ]);
  if (proof.schema !== HOST_PROOF_SCHEMA) fail('invalid_schema', 400);
  identifier(proof.proof_id, 'proof_id');
  identifier(proof.recovery_id, 'recovery_id');
  identifier(proof.freeze_id, 'freeze_id');
  const issuedAt = number(proof.issued_at, 0);
  const expiresAt = number(proof.expires_at, 0);
  if (expiresAt <= issuedAt || nowMs > expiresAt || issuedAt > nowMs + MAX_CLOCK_SKEW_MS) {
    fail('expired_host_proof', 403);
  }
  fields(proof.issuer, ['adapter_kind', 'host_id', 'key_id']);
  identifier(proof.issuer.adapter_kind, 'adapter_kind');
  identifier(proof.issuer.host_id, 'host_id');
  identifier(proof.issuer.key_id, 'key_id');
  if (proof.issuer.adapter_kind !== adapterKind || FORBIDDEN_ADAPTER_KINDS.has(proof.issuer.adapter_kind.toLowerCase())) {
    fail('invalid_host_adapter', 403);
  }
  fields(proof.library, ['library_id', 'generation', 'freeze_checkpoint_digest', 'event_seq', 'event_chain']);
  identifier(proof.library.library_id, 'library_id');
  identifier(proof.library.generation, 'generation');
  checksum(proof.library.freeze_checkpoint_digest);
  number(proof.library.event_seq, 0);
  if (proof.library.event_chain !== null) checksum(proof.library.event_chain);

  validateLocalState(proof.local_state);
  if (!Array.isArray(proof.bindings) || !proof.bindings.length) fail('incomplete_host_proof', 409);

  const byId = new Map();
  for (const pb of proof.bindings) {
    validateBindingEnvelope(pb);
    if (byId.has(pb.binding_id)) fail('duplicate_binding_in_proof', 400);
    if (pb.library_id !== proof.library.library_id || pb.generation !== proof.library.generation) {
      fail('binding_proof_mismatch', 409);
    }
    byId.set(pb.binding_id, pb);
  }
  checksum(proof.payload_digest);
  if (computeProofPayloadDigest(proof) !== proof.payload_digest) fail('invalid_proof_signature', 403);
  fields(proof.signature, ['algorithm', 'key_id', 'value']);
  return byId;
}

function validateRotatedEpochs(epochs) {
  if (!epochs || typeof epochs !== 'object' || Array.isArray(epochs)) {
    fail('invalid_rotated_epochs', 400);
  }
  const keys = Object.keys(epochs);
  if (!keys.length) fail('invalid_rotated_epochs', 400);
  for (const k of keys) {
    identifier(k, 'binding_id');
    identifier(epochs[k], 'epoch');
  }
  return epochs;
}

function sameRotatedEpochs(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) || Array.isArray(b)) {
    return false;
  }
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (!keysA.length || keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    if (keysA[i] !== keysB[i] || a[keysA[i]] !== b[keysB[i]]) return false;
  }
  return true;
}

function validateHighWaterStructure(
  hw,
  adapterKind,
  expectedNonce,
  nowMs,
  expectedOperation = null,
  { requireCheckpoint = false } = {},
) {
  if (!hw || typeof hw !== 'object' || Array.isArray(hw)) fail('stale_high_water', 403);
  fields(hw, [
    'schema',
    'high_water_version',
    'updated_at',
    'expires_at',
    'checked_at',
    'challenge_nonce',
    'operation',
    'issuer',
    'library',
    'local_state',
    'bindings',
    'payload_digest',
    'signature',
  ]);
  if (hw.schema !== HOST_HIGH_WATER_SCHEMA) fail('invalid_schema', 400);
  identifier(hw.challenge_nonce, 'challenge_nonce');
  if (hw.challenge_nonce !== expectedNonce) fail('invalid_high_water_nonce', 403);
  fields(hw.operation, ['phase', 'recovery_id', 'freeze_id']);
  if (!['verify', 'stage', 'commit'].includes(hw.operation.phase)) {
    fail('high_water_operation_mismatch', 409);
  }
  identifier(hw.operation.recovery_id, 'recovery_id');
  identifier(hw.operation.freeze_id, 'freeze_id');
  if (expectedOperation) {
    if (
      hw.operation.phase !== expectedOperation.phase ||
      hw.operation.recovery_id !== expectedOperation.recovery_id ||
      hw.operation.freeze_id !== expectedOperation.freeze_id
    ) {
      fail('high_water_operation_mismatch', 409);
    }
  }
  const checkedAt = number(hw.checked_at, 0);
  if (Math.abs(nowMs - checkedAt) > MAX_CLOCK_SKEW_MS) fail('stale_high_water', 403);
  number(hw.high_water_version, 1);
  const updatedAt = number(hw.updated_at, 0);
  if (updatedAt > nowMs + MAX_CLOCK_SKEW_MS) fail('stale_high_water', 403);
  if (hw.expires_at === null) fail('stale_high_water', 403);
  const exp = number(hw.expires_at, 0);
  if (exp <= updatedAt || nowMs > exp) fail('stale_high_water', 403);
  fields(hw.issuer, ['adapter_kind', 'host_id', 'key_id']);
  identifier(hw.issuer.adapter_kind, 'adapter_kind');
  identifier(hw.issuer.host_id, 'host_id');
  identifier(hw.issuer.key_id, 'key_id');
  if (hw.issuer.adapter_kind !== adapterKind || FORBIDDEN_ADAPTER_KINDS.has(hw.issuer.adapter_kind.toLowerCase())) {
    fail('invalid_host_adapter', 403);
  }
  fields(hw.library, ['library_id', 'generation', 'checkpoint_digest']);
  identifier(hw.library.library_id, 'library_id');
  identifier(hw.library.generation, 'generation');
  if (hw.library.checkpoint_digest === null) {
    if (requireCheckpoint) fail('missing_checkpoint_digest', 409);
  } else {
    checksum(hw.library.checkpoint_digest);
  }
  validateLocalState(hw.local_state);
  if (!Array.isArray(hw.bindings) || !hw.bindings.length) fail('incomplete_host_proof', 409);
  const byId = new Map();
  for (const b of hw.bindings) {
    validateBindingEnvelope(b);
    if (byId.has(b.binding_id)) fail('duplicate_binding_in_proof', 400);
    if (b.library_id !== hw.library.library_id || b.generation !== hw.library.generation) {
      fail('high_water_mismatch', 409);
    }
    byId.set(b.binding_id, b);
  }
  checksum(hw.payload_digest);
  if (computeProofPayloadDigest(hw) !== hw.payload_digest) fail('invalid_proof_signature', 403);
  fields(hw.signature, ['algorithm', 'key_id', 'value']);
  return byId;
}

function validatePublishReceiptStructure(
  receipt,
  adapterKind,
  expectedNonce,
  nowMs,
  expectedOperation,
  expectedPublish,
) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    fail('invalid_publish_receipt', 403);
  }
  fields(receipt, [
    'schema',
    'receipt_id',
    'challenge_nonce',
    'confirmed_at',
    'expires_at',
    'operation',
    'issuer',
    'publish',
    'payload_digest',
    'signature',
  ]);
  if (receipt.schema !== HOST_PUBLISH_RECEIPT_SCHEMA) fail('invalid_schema', 400);
  identifier(receipt.receipt_id, 'receipt_id');
  identifier(receipt.challenge_nonce, 'challenge_nonce');
  if (receipt.challenge_nonce !== expectedNonce) fail('invalid_publish_nonce', 403);
  const confirmedAt = number(receipt.confirmed_at, 0);
  if (Math.abs(nowMs - confirmedAt) > MAX_CLOCK_SKEW_MS) fail('stale_publish_receipt', 403);
  const expiresAt = number(receipt.expires_at, 0);
  if (expiresAt <= confirmedAt || nowMs > expiresAt) fail('stale_publish_receipt', 403);

  fields(receipt.operation, ['phase', 'recovery_id', 'freeze_id', 'claim_id']);
  if (
    receipt.operation.phase !== 'ack' ||
    receipt.operation.recovery_id !== expectedOperation.recovery_id ||
    receipt.operation.freeze_id !== expectedOperation.freeze_id ||
    receipt.operation.claim_id !== expectedOperation.claim_id
  ) {
    fail('publish_receipt_mismatch', 409);
  }

  fields(receipt.issuer, ['adapter_kind', 'host_id', 'key_id']);
  identifier(receipt.issuer.adapter_kind, 'adapter_kind');
  identifier(receipt.issuer.host_id, 'host_id');
  identifier(receipt.issuer.key_id, 'key_id');
  if (
    receipt.issuer.adapter_kind !== adapterKind ||
    FORBIDDEN_ADAPTER_KINDS.has(receipt.issuer.adapter_kind.toLowerCase())
  ) {
    fail('invalid_host_adapter', 403);
  }

  fields(receipt.publish, [
    'library_id',
    'old_generation',
    'new_generation',
    'destination_dir',
    'destination_identity',
    'target_checkpoint_digest',
    'rotated_epochs',
  ]);
  identifier(receipt.publish.library_id, 'library_id');
  identifier(receipt.publish.old_generation, 'old_generation');
  identifier(receipt.publish.new_generation, 'new_generation');
  if (typeof receipt.publish.destination_dir !== 'string' || !receipt.publish.destination_dir.trim()) {
    fail('publish_receipt_mismatch', 409);
  }
  identifier(receipt.publish.destination_identity, 'destination_identity');
  checksum(receipt.publish.target_checkpoint_digest);
  validateRotatedEpochs(receipt.publish.rotated_epochs);

  if (
    receipt.publish.library_id !== expectedPublish.library_id ||
    receipt.publish.old_generation !== expectedPublish.old_generation ||
    receipt.publish.new_generation !== expectedPublish.new_generation ||
    receipt.publish.destination_dir !== expectedPublish.destination_dir ||
    receipt.publish.destination_identity !== expectedPublish.destination_identity ||
    receipt.publish.target_checkpoint_digest !== expectedPublish.target_checkpoint_digest ||
    !sameRotatedEpochs(receipt.publish.rotated_epochs, expectedPublish.rotated_epochs)
  ) {
    fail('publish_receipt_mismatch', 409);
  }

  checksum(receipt.payload_digest);
  if (computeProofPayloadDigest(receipt) !== receipt.payload_digest) {
    fail('invalid_proof_signature', 403);
  }
  fields(receipt.signature, ['algorithm', 'key_id', 'value']);
}

function readFrozenScopes(db, excludedWorkspaces = []) {
  const rows = db.all('SELECT id, location, state, grant_id, rights FROM j1_scopes ORDER BY id');
  if (!rows.length) fail('not_a_project_library', 409);
  const scopes = new Map();
  for (const row of rows) {
    const location = JSON.parse(row.location);
    const state = JSON.parse(row.state);
    if (!admissible(location, excludedWorkspaces)) fail('workspace_not_admissible', 409);
    if (state.transfer !== null) fail('in_flight_transfer', 409);
    if (Array.isArray(state.pending) && state.pending.length > 0) fail('pending_restrictions', 409);
    if (state.unresolved) fail('unresolved_restriction', 409);
    if (!['native', 'host'].includes(state.owner)) fail('ambiguous_owner', 409);

    const entryRows = db.all('SELECT ref, topic_key, item FROM j1_entries WHERE scope=? ORDER BY ref', row.id);
    const entries = entryRows.map(er => {
      const item = JSON.parse(er.item);
      if (item.state === 'retired') {
        if ('value' in item || 'value_digest' in item) fail('retired_body', 409);
        number(item.withdrawn_at, 0);
      } else if (item.state === 'active') {
        if (item.withdrawn_at !== null) fail('ambiguous_entry', 409);
        if (state.owner === 'native' && typeof item.value !== 'string') fail('ambiguous_entry', 409);
        if (state.owner === 'host' && 'value' in item) fail('ambiguous_entry', 409);
      } else {
        fail('ambiguous_entry', 409);
      }
      return { ref: er.ref, topic_key: er.topic_key, item };
    });

    const transferRows = db.all('SELECT id, state FROM j1_transfers WHERE scope=? ORDER BY rowid ASC', row.id);
    const transfers = transferRows.map(tr => {
      const t = JSON.parse(tr.state);
      if (!['active', 'aborted'].includes(t.step)) fail('in_flight_transfer', 409);
      if (t.step === 'active') {
        if (!t.decision || typeof t.decision !== 'object') fail('ambiguous_transfer', 409);
        validateTransferDecision(t.decision);
      } else if (t.decision != null) {
        fail('ambiguous_transfer', 409);
      }
      return { id: tr.id, state: t };
    });

    scopes.set(row.id, {
      id: row.id,
      location,
      state,
      entries,
      withdrawals: computeWithdrawalDigest(entries.map(e => e.item)),
      transfers,
      lastTransfer: transfers.length ? transfers.at(-1).state : null,
    });
  }
  return scopes;
}

function compareBindingsWithProof(frozenIdentity, scopes, proofBindings, hwBindings, freezeRecord, hw) {
  if (hw.library.library_id !== frozenIdentity.library_id) fail('high_water_mismatch', 409);
  if (hw.library.generation !== frozenIdentity.generation) fail('stale_library_replay', 409);
  if (hw.library.checkpoint_digest !== null &&
      hw.library.checkpoint_digest !== freezeRecord.pre_freeze_checkpoint_digest &&
      hw.library.checkpoint_digest !== freezeRecord.freeze_checkpoint_digest) {
    fail('stale_library_replay', 409);
  }
  if (proofBindings.size !== scopes.size || hwBindings.size !== scopes.size) {
    for (const id of scopes.keys()) {
      if (!proofBindings.has(id) || !hwBindings.has(id)) fail('incomplete_host_proof', 409);
    }
    fail('unknown_binding_in_proof', 409);
  }

  const summaries = [];
  for (const [id, sc] of scopes) {
    const pb = proofBindings.get(id);
    const hb = hwBindings.get(id);
    if (!pb || !hb) fail('incomplete_host_proof', 409);
    if (fingerprint(pb) !== fingerprint(hb)) fail('high_water_mismatch', 409);

    const s = sc.state;
    const expectedOwner = s.paused ? 'off' : s.owner;
    if (
      pb.library_id !== frozenIdentity.library_id ||
      pb.generation !== frozenIdentity.generation ||
      pb.source_id !== s.binding.source_id ||
      pb.profile_id !== s.binding.profile_id ||
      pb.workspace_id !== s.binding.workspace_id ||
      pb.controller_id !== s.controller ||
      pb.scope_revision !== s.revision ||
      pb.epoch !== s.binding.epoch ||
      pb.base_owner !== s.owner ||
      pb.paused !== Boolean(s.paused) ||
      pb.owner !== expectedOwner
    ) {
      fail('binding_proof_mismatch', 409);
    }
    if (
      (s.restriction_digest ?? null) !== pb.restrictions.restriction_digest ||
      (s.restriction_revision ?? null) !== pb.restrictions.restriction_revision
    ) {
      fail('binding_proof_mismatch', 409);
    }
    if (
      pb.restrictions.withdrawal_count !== sc.withdrawals.withdrawal_count ||
      pb.restrictions.withdrawal_digest !== sc.withdrawals.withdrawal_digest
    ) {
      fail('withdrawal_history_mismatch', 409);
    }

    const last = sc.lastTransfer;
    const expectedLastId = last?.transfer_id ?? null;
    const expectedLastStep = last?.step ?? null;
    const expectedLastDecision = last?.decision ?? null;
    if (
      pb.transfer.last_transfer_id !== expectedLastId ||
      pb.transfer.last_transfer_step !== expectedLastStep ||
      fingerprint(pb.transfer.last_transfer_decision) !== fingerprint(expectedLastDecision)
    ) {
      fail('transfer_history_mismatch', 409);
    }

    summaries.push({
      binding_id: id,
      profile_id: s.binding.profile_id,
      workspace_id: s.binding.workspace_id,
      controller_id: s.controller,
      owner: expectedOwner,
      base_owner: s.owner,
      paused: Boolean(s.paused),
      scope_revision: s.revision,
      epoch: s.binding.epoch,
      withdrawal_count: sc.withdrawals.withdrawal_count,
      withdrawal_digest: sc.withdrawals.withdrawal_digest,
    });
  }
  return summaries;
}

function inspectSnapshotAgainstFrozen(snapshotDir, sourceDb, freezeRecord) {
  if (!snapshotDir || !fs.existsSync(snapshotDir) || !fs.lstatSync(snapshotDir).isDirectory()) {
    fail('invalid_snapshot', 400);
  }
  for (const name of fs.readdirSync(snapshotDir)) {
    if (SUSPICIOUS_SNAPSHOT_RE.test(name)) fail('untrusted_proof_location', 403);
  }
  const manifestPath = snapshotManifestFile(snapshotDir);
  const snapDbPath = dbFile(snapshotDir);
  const snapCpPath = checkpointFile(snapshotDir);
  if (!fs.existsSync(manifestPath) || !fs.existsSync(snapDbPath) || !fs.existsSync(snapCpPath)) {
    fail('invalid_snapshot', 400);
  }
  let info;
  try {
    info = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    fail('invalid_snapshot', 400);
  }
  if (!info || typeof info !== 'object') fail('invalid_snapshot', 400);
  const actualSha = digest(fs.readFileSync(snapDbPath));
  if (actualSha !== info.sha256) fail('invalid_snapshot', 409);

  const snapDb = openReadOnlySqlite(snapDbPath, { requireOfflineClean: true });
  try {
    if (snapDb.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') {
      fail('invalid_snapshot', 409);
    }
    const version = snapDb.prepare('PRAGMA user_version').get().user_version;
    if (version !== 2 || sqlMeta(snapDb, 'format') !== 'prime-independent') {
      fail('invalid_snapshot', 409);
    }
    if (sqlMeta(snapDb, 'state') !== 'snapshot') fail('invalid_snapshot', 409);

    const snapCp = fs.readFileSync(snapCpPath, 'utf8');
    if (!snapCp || snapCp !== sqlMeta(snapDb, 'project_checkpoint')) {
      fail('project_checkpoint_mismatch', 409);
    }

    const snapLib = sqlMeta(snapDb, 'library_id');
    const snapGen = sqlMeta(snapDb, 'generation');
    if (snapLib !== freezeRecord.library_id || snapGen !== freezeRecord.generation ||
        info.library_id !== snapLib || info.generation !== snapGen) {
      fail('snapshot_identity_mismatch', 409);
    }

    const snapHead = rawHeadPosition(snapDb);
    if (info.seq !== snapHead.seq || (info.chain ?? null) !== (snapHead.chain ?? null)) {
      fail('invalid_snapshot', 409);
    }
    if (snapHead.seq > freezeRecord.event_seq) fail('snapshot_ahead_of_source', 409);

    // Verify full snapshot event chain (1..snapHead.seq) and exact prefix equality against frozen source.
    const snapEvents = snapDb.prepare('SELECT seq, effect, chain FROM events ORDER BY seq ASC').all();
    const sourcePrefixEvents = sourceDb.all(
      'SELECT seq, effect, chain FROM events WHERE seq<=? ORDER BY seq ASC',
      snapHead.seq,
    );
    if (snapEvents.length !== sourcePrefixEvents.length) fail('event_chain_mismatch', 409);
    let prefixSeq = 0;
    let prefixChain = null;
    for (let i = 0; i < snapEvents.length; i++) {
      const se = snapEvents[i];
      const fe = sourcePrefixEvents[i];
      if (se.seq !== ++prefixSeq || fe.seq !== se.seq || fe.effect !== se.effect || fe.chain !== se.chain) {
        fail('event_chain_mismatch', 409);
      }
      const expectedChain = digest(JSON.stringify([prefixChain ?? undefined, prefixSeq, se.effect]));
      if (se.chain !== expectedChain) fail('event_chain_mismatch', 409);
      prefixChain = se.chain;
    }
    if (prefixSeq !== snapHead.seq || (prefixChain ?? null) !== (snapHead.chain ?? null)) {
      fail('event_chain_mismatch', 409);
    }

    if (snapHead.seq === freezeRecord.event_seq) {
      if ((snapHead.chain ?? null) !== (freezeRecord.event_chain ?? null)) {
        fail('event_chain_mismatch', 409);
      }
      if (snapCp !== freezeRecord.pre_freeze_checkpoint) {
        fail('project_checkpoint_mismatch', 409);
      }
      if (computeLogicalStateDigest(snapDb) !== computeLogicalStateDigest(sourceDb)) {
        fail('snapshot_prefix_mismatch', 409);
      }
    }

    const tail = sourceDb.all('SELECT seq, effect, chain FROM events WHERE seq>? ORDER BY seq ASC', snapHead.seq);
    let seq = snapHead.seq;
    let chain = snapHead.chain ?? null;
    const parsedTail = [];
    for (const ev of tail) {
      if (ev.seq !== ++seq) fail('event_chain_mismatch', 409);
      const expectedChain = digest(JSON.stringify([chain ?? undefined, seq, ev.effect]));
      if (ev.chain !== expectedChain) fail('event_chain_mismatch', 409);
      let effect;
      try {
        effect = JSON.parse(ev.effect);
      } catch {
        fail('unbounded_tail_event', 409);
      }
      if (!effect || !ALLOWED_TAIL_EVENTS.has(effect.kind)) fail('unbounded_tail_event', 409);
      parsedTail.push({ row: ev, effect });
      chain = ev.chain;
    }
    if (seq !== freezeRecord.event_seq || (chain ?? null) !== (freezeRecord.event_chain ?? null)) {
      fail('event_chain_mismatch', 409);
    }

    // Track exact mutations authorized by the verified tail.
    const touchedRecordKeys = new Set();
    const touchedGuardKeys = new Set();
    const tailOperations = new Set();
    const touchedProjectScopes = new Set();
    const grantedProjectScopes = new Set();
    const tailProjectOps = new Map();
    for (const { effect } of parsedTail) {
      if (effect.kind === 'record') {
        const key = `${effect.owner}\0${effect.key}`;
        touchedRecordKeys.add(key);
        touchedGuardKeys.add(key);
      } else if (effect.kind === 'guard') {
        touchedGuardKeys.add(`${effect.owner}\0${effect.key}`);
      } else if (effect.kind === 'operation') {
        tailOperations.add(`${effect.source}\0${effect.operation}`);
      } else if (effect.kind === 'project_operation') {
        touchedProjectScopes.add(effect.scope);
        tailProjectOps.set(`${effect.scope}\0${effect.op}`, effect.hash);
      } else if (effect.kind === 'project_grant') {
        touchedProjectScopes.add(effect.scope);
        grantedProjectScopes.add(effect.scope);
      } else if (effect.kind === 'project_revoke') {
        touchedProjectScopes.add(effect.scope);
      }
    }

    // Verify immutable meta keys match between snapshot and frozen source.
    const snapMetaRows = queryAll(snapDb, 'SELECT name, value FROM meta ORDER BY name')
      .filter(r => !IGNORED_LOGICAL_META_KEYS.has(r.name));
    const sourceMetaRows = queryAll(sourceDb, 'SELECT name, value FROM meta ORDER BY name')
      .filter(r => !IGNORED_LOGICAL_META_KEYS.has(r.name));
    if (JSON.stringify(snapMetaRows) !== JSON.stringify(sourceMetaRows)) {
      fail('snapshot_prefix_mismatch', 409);
    }

    // Verify exact equivalence for non-replayed immutable tables.
    const hasLocalRecordTail = parsedTail.some(({ effect }) => effect.kind === 'record' && effect.owner === '@local');
    const immutableTableSpecs = [
      ['sessions', 'SELECT sid, source, session, workspace, title FROM sessions ORDER BY sid', 'history_tampered'],
      ['turns', 'SELECT id, sid, n, role, content, stamp, fingerprint, parent, interaction, permission, epoch FROM turns ORDER BY id', 'history_tampered'],
      ['quarantine', 'SELECT kind, ref, reason FROM quarantine ORDER BY kind, ref', 'snapshot_prefix_mismatch'],
      ['legacy_keys', 'SELECT owner, hash, local_key, revision FROM legacy_keys ORDER BY owner, hash', 'snapshot_prefix_mismatch'],
      ['legacy_rows', 'SELECT record, baseline, checksum, restricted FROM legacy_rows ORDER BY record', 'snapshot_prefix_mismatch'],
      ['legacy_orphans', 'SELECT ref, payload, checksum FROM legacy_orphans ORDER BY ref', 'snapshot_prefix_mismatch'],
      ['legacy_sessions', 'SELECT sid, original_path FROM legacy_sessions ORDER BY sid', 'history_tampered'],
      ['legacy_history_quarantine', 'SELECT ref, source, session, workspace, original_workspace, turn_index, role, timestamp, content_sha256, reason, payload, checksum FROM legacy_history_quarantine ORDER BY ref', 'history_tampered'],
      ['history_provenance', 'SELECT turn_id, origin_kind FROM history_provenance ORDER BY turn_id', 'history_tampered'],
    ];
    const snapTables = tableSet(snapDb);
    const sourceTables = tableSet(sourceDb);
    for (const [table, sql, errCode] of immutableTableSpecs) {
      const snapRows = snapTables.has(table) ? queryAll(snapDb, sql) : [];
      const sourceRows = sourceTables.has(table) ? queryAll(sourceDb, sql) : [];
      if (JSON.stringify(snapRows) !== JSON.stringify(sourceRows)) fail(errCode, 409);
    }
    const snapScopeRows = queryAll(snapDb, 'SELECT workspace, revision, paused FROM scopes ORDER BY workspace');
    const sourceScopeRows = queryAll(sourceDb, 'SELECT workspace, revision, paused FROM scopes ORDER BY workspace');
    if (!hasLocalRecordTail) {
      if (JSON.stringify(snapScopeRows) !== JSON.stringify(sourceScopeRows)) fail('snapshot_prefix_mismatch', 409);
    } else {
      const sourcePaused = new Map(sourceScopeRows.map(r => [r.workspace, r.paused]));
      for (const r of snapScopeRows) {
        if (!sourcePaused.has(r.workspace) || sourcePaused.get(r.workspace) !== r.paused) {
          fail('snapshot_prefix_mismatch', 409);
        }
      }
      for (const r of sourceScopeRows) {
        if (!snapScopeRows.some(s => s.workspace === r.workspace) && r.paused !== 0) {
          fail('snapshot_prefix_mismatch', 409);
        }
      }
    }

    // Verify non-project records: untouched rows identical, retired never revived, new rows proven by tail.
    const snapRecords = new Map(
      queryAll(snapDb, 'SELECT id, owner, key, revision, state, content, type, workspace, policy, attributes, starts, expires, created, updated FROM records')
        .map(r => [`${r.owner}\0${r.key}`, r]),
    );
    const frozenRecords = new Map(
      queryAll(sourceDb, 'SELECT id, owner, key, revision, state, content, type, workspace, policy, attributes, starts, expires, created, updated FROM records')
        .map(r => [`${r.owner}\0${r.key}`, r]),
    );
    const touchedRecordIds = new Set();
    for (const [k, oldRec] of snapRecords) {
      const nextRec = frozenRecords.get(k);
      if (!nextRec) fail('snapshot_prefix_mismatch', 409);
      if (oldRec.state === 'retired' && nextRec.state !== 'retired' && nextRec.state !== 'quarantined') {
        fail('tombstone_regression', 409);
      }
      if (!touchedRecordKeys.has(k)) {
        if (JSON.stringify(oldRec) !== JSON.stringify(nextRec)) fail('snapshot_prefix_mismatch', 409);
      } else {
        touchedRecordIds.add(oldRec.id);
        touchedRecordIds.add(nextRec.id);
      }
    }
    for (const [k, nextRec] of frozenRecords) {
      if (!snapRecords.has(k)) {
        if (!touchedRecordKeys.has(k)) fail('unproven_source_mutation', 409);
        touchedRecordIds.add(nextRec.id);
      }
    }

    // Verify evidence prefix equivalence (only 0->1 blocking on tail-touched records is valid).
    const snapEvidence = new Map(
      queryAll(snapDb, 'SELECT record, turn, blocked FROM evidence').map(r => [`${r.record}\0${r.turn}`, r]),
    );
    const frozenEvidence = new Map(
      queryAll(sourceDb, 'SELECT record, turn, blocked FROM evidence').map(r => [`${r.record}\0${r.turn}`, r]),
    );
    if (snapEvidence.size !== frozenEvidence.size) fail('snapshot_prefix_mismatch', 409);
    for (const [k, se] of snapEvidence) {
      const fe = frozenEvidence.get(k);
      if (!fe) fail('snapshot_prefix_mismatch', 409);
      if (fe.blocked !== se.blocked) {
        if (!(se.blocked === 0 && fe.blocked === 1 && touchedRecordIds.has(se.record))) {
          fail('snapshot_prefix_mismatch', 409);
        }
      }
    }

    // Verify guards prefix equivalence & tail provenance.
    const snapGuards = new Map(
      queryAll(snapDb, 'SELECT owner, key, revision FROM guards').map(r => [`${r.owner}\0${r.key}`, r.revision]),
    );
    const frozenGuards = new Map(
      queryAll(sourceDb, 'SELECT owner, key, revision FROM guards').map(r => [`${r.owner}\0${r.key}`, r.revision]),
    );
    for (const [k, rev] of snapGuards) {
      const nextRev = frozenGuards.get(k);
      if (nextRev !== rev && !touchedGuardKeys.has(k)) fail('snapshot_prefix_mismatch', 409);
    }
    for (const [k] of frozenGuards) {
      if (!snapGuards.has(k) && !touchedGuardKeys.has(k)) fail('unproven_source_mutation', 409);
    }

    // Verify monotonic preservation of bindings, entries/tombstones, immutable receipts, history & terminal transfers.
    const snapScopesMap = new Map(
      snapDb.prepare('SELECT id, location, state FROM j1_scopes').all().map(r => [r.id, r]),
    );
    const frozenScopesMap = new Map(
      sourceDb.all('SELECT id, location, state FROM j1_scopes').map(r => [r.id, r]),
    );
    for (const [id, oldSc] of snapScopesMap) {
      const nextSc = frozenScopesMap.get(id);
      if (!nextSc) fail('snapshot_binding_missing_in_source', 409);
      if (oldSc.location !== nextSc.location) fail('snapshot_prefix_mismatch', 409);
      if (!touchedProjectScopes.has(id) && oldSc.state !== nextSc.state) {
        fail('snapshot_prefix_mismatch', 409);
      }
    }
    for (const id of frozenScopesMap.keys()) {
      if (!snapScopesMap.has(id) && !grantedProjectScopes.has(id)) {
        fail('unproven_source_mutation', 409);
      }
    }

    const snapEntries = new Map(
      snapDb.prepare('SELECT scope, ref, topic_key, item FROM j1_entries').all().map(r => [`${r.scope}\0${r.ref}`, r]),
    );
    const frozenEntries = new Map(
      sourceDb.all('SELECT scope, ref, topic_key, item FROM j1_entries').map(r => [`${r.scope}\0${r.ref}`, r]),
    );
    for (const [k, oldRow] of snapEntries) {
      const nextRow = frozenEntries.get(k);
      if (!nextRow) fail('tombstone_regression', 409);
      const oldItem = JSON.parse(oldRow.item);
      const nextItem = JSON.parse(nextRow.item);
      if (nextItem.topic !== oldItem.topic || nextRow.topic_key !== oldRow.topic_key) fail('tombstone_regression', 409);
      if (oldItem.state === 'retired') {
        if (nextItem.state !== 'retired' || 'value' in nextItem || 'value_digest' in nextItem ||
            nextItem.withdrawn_at < oldItem.withdrawn_at) {
          fail('tombstone_regression', 409);
        }
      }
      if (oldItem.visibility === 'search_only' && nextItem.visibility !== 'search_only') {
        fail('tombstone_regression', 409);
      }
      if (!touchedProjectScopes.has(oldRow.scope) && oldRow.item !== nextRow.item) {
        fail('snapshot_prefix_mismatch', 409);
      }
    }
    for (const [k, nextRow] of frozenEntries) {
      if (!snapEntries.has(k) && !touchedProjectScopes.has(nextRow.scope)) {
        fail('unproven_source_mutation', 409);
      }
    }

    const snapOps = new Map(
      snapDb.prepare('SELECT scope, op, kind, hash, grant_id, result FROM j1_operations').all()
        .map(r => [`${r.scope}\0${r.op}`, r]),
    );
    const frozenOps = new Map(
      sourceDb.all('SELECT scope, op, kind, hash, grant_id, result FROM j1_operations')
        .map(r => [`${r.scope}\0${r.op}`, r]),
    );
    for (const [k, r] of snapOps) {
      const f = frozenOps.get(k);
      if (!f || f.kind !== r.kind || f.hash !== r.hash || f.grant_id !== r.grant_id || f.result !== r.result) {
        fail('receipt_tampered', 409);
      }
    }
    for (const [k, f] of frozenOps) {
      if (!snapOps.has(k)) {
        if (!tailProjectOps.has(k) || tailProjectOps.get(k) !== f.hash) {
          fail('unproven_source_mutation', 409);
        }
      }
    }

    const snapReceipts = new Map(
      snapDb.prepare('SELECT generation, source, operation, key, fingerprint, result FROM receipts').all()
        .map(r => [`${r.generation}\0${r.source}\0${r.operation}`, r]),
    );
    const frozenReceipts = new Map(
      sourceDb.all('SELECT generation, source, operation, key, fingerprint, result FROM receipts')
        .map(r => [`${r.generation}\0${r.source}\0${r.operation}`, r]),
    );
    for (const [k, r] of snapReceipts) {
      const f = frozenReceipts.get(k);
      if (!f || f.key !== r.key || f.fingerprint !== r.fingerprint || f.result !== r.result) {
        fail('receipt_tampered', 409);
      }
    }
    for (const [k, f] of frozenReceipts) {
      if (!snapReceipts.has(k) && !tailOperations.has(`${f.source}\0${f.operation}`)) {
        fail('unproven_source_mutation', 409);
      }
    }

    const snapHistory = new Map(
      snapDb.prepare('SELECT scope, session, n, interaction, role, ref, content FROM j1_history').all()
        .map(r => [`${r.scope}\0${r.session}\0${r.n}`, r]),
    );
    const frozenHistory = new Map(
      sourceDb.all('SELECT scope, session, n, interaction, role, ref, content FROM j1_history')
        .map(r => [`${r.scope}\0${r.session}\0${r.n}`, r]),
    );
    for (const [k, r] of snapHistory) {
      const f = frozenHistory.get(k);
      if (!f || f.interaction !== r.interaction || f.role !== r.role || f.ref !== r.ref || f.content !== r.content) {
        fail('history_tampered', 409);
      }
    }
    for (const [k, f] of frozenHistory) {
      if (!snapHistory.has(k) && !touchedProjectScopes.has(f.scope)) {
        fail('unproven_source_mutation', 409);
      }
    }

    const snapTransfers = new Map(
      snapDb.prepare('SELECT scope, id, state FROM j1_transfers').all().map(r => [`${r.scope}\0${r.id}`, JSON.parse(r.state)]),
    );
    const frozenTransfers = new Map(
      sourceDb.all('SELECT scope, id, state FROM j1_transfers').map(r => [`${r.scope}\0${r.id}`, JSON.parse(r.state)]),
    );
    for (const [k, oldT] of snapTransfers) {
      const nextT = frozenTransfers.get(k);
      if (!nextT) fail('transfer_history_mismatch', 409);
      if (['active', 'aborted'].includes(oldT.step) && fingerprint(oldT) !== fingerprint(nextT)) {
        fail('transfer_history_mismatch', 409);
      }
      const scopeId = k.slice(0, k.indexOf('\0'));
      if (!touchedProjectScopes.has(scopeId) && fingerprint(oldT) !== fingerprint(nextT)) {
        fail('snapshot_prefix_mismatch', 409);
      }
    }
    for (const k of frozenTransfers.keys()) {
      const scopeId = k.slice(0, k.indexOf('\0'));
      if (!snapTransfers.has(k) && !touchedProjectScopes.has(scopeId)) {
        fail('unproven_source_mutation', 409);
      }
    }

    return {
      snapshot_sha256: actualSha,
      snapshot_seq: snapHead.seq,
      snapshot_chain: snapHead.chain ?? null,
      tail: parsedTail,
    };
  } finally {
    snapDb.close();
  }
}

function loadAndCheckFrozenSource(sourceDb, sourceDir, expectedStatuses) {
  if (sourceDb.one('PRAGMA user_version').user_version !== 2 || !sourceDb.meta('project_checkpoint')) {
    fail('not_a_project_library', 409);
  }
  if (sourceDb.meta('directory') !== sourceDb.dir) fail('library_requires_rebind', 409);
  const raw = sourceDb.meta('joint_recovery');
  if (!raw) fail('library_not_frozen_for_recovery', 409);
  const rec = JSON.parse(raw);
  if (!expectedStatuses.includes(rec.status)) fail('recovery_state_conflict', 409);
  if (dirIdentity(sourceDir) !== rec.source_identity) fail('source_identity_mismatch', 409);
  const identity = sourceDb.identity();
  if (identity.library_id !== rec.library_id || identity.generation !== rec.generation) {
    fail('source_identity_mismatch', 409);
  }
  if (sourceDb.meta('project_checkpoint') !== rec.freeze_checkpoint) {
    fail('project_checkpoint_mismatch', 409);
  }
  const head = headPosition(sourceDb);
  if (head.seq !== rec.event_seq || (head.chain ?? null) !== (rec.event_chain ?? null)) {
    fail('source_mutated_after_freeze', 409);
  }
  if (sourceDb.one('SELECT count(*) n FROM jobs').n > 0) fail('pending_pm_jobs', 409);
  if (!rec.source_logical_digest || computeLogicalStateDigest(sourceDb) !== rec.source_logical_digest) {
    fail('source_state_drifted', 409);
  }
  return rec;
}

async function verifyPinnedAdapterAndProof(hostAdapter, rec, {
  phase,
  hostProof,
  allowAlreadyPublished = false,
  nowMs,
}) {
  validateHostAdapter(hostAdapter);
  const pinned = rec.pinned_issuer;
  if (!pinned || typeof pinned !== 'object') fail('recovery_state_conflict', 409);
  if (hostAdapter.kind !== pinned.adapter_kind) fail('host_issuer_mismatch', 403);
  if (Array.isArray(rec.pinned_trust_paths)) {
    const actualPaths = canonicalTrustPaths(hostAdapter);
    if (fingerprint(actualPaths) !== fingerprint(rec.pinned_trust_paths)) {
      fail('host_issuer_mismatch', 403);
    }
  }
  if (!rec.pinned_proof || computeProofPayloadDigest(rec.pinned_proof) !== rec.proof_digest) {
    fail('recovery_proof_mismatch', 409);
  }
  if (hostProof !== undefined) {
    if (!hostProof || hostProof.proof_id !== rec.proof_id ||
        hostProof.payload_digest !== rec.proof_digest ||
        fingerprint(hostProof) !== fingerprint(rec.pinned_proof)) {
      fail('recovery_proof_mismatch', 409);
    }
  }
  const publishedResumeCodes = new Set(['proof_already_claimed', 'stale_library_replay']);
  try {
    const verifyRes = await hostAdapter.verifyAttestation(rec.pinned_proof, {
      phase,
      library_id: rec.library_id,
      generation: rec.generation,
      recovery_id: rec.recovery_id,
      freeze_id: rec.freeze_id,
      now: nowMs,
    });
    if (!verifyRes || verifyRes.ok !== true) {
      if (allowAlreadyPublished && publishedResumeCodes.has(verifyRes?.code)) return;
      fail(verifyRes?.code || 'invalid_proof_signature', 403);
    }
  } catch (err) {
    if (allowAlreadyPublished && (publishedResumeCodes.has(err?.code) || publishedResumeCodes.has(err?.message))) {
      return;
    }
    throw err;
  }
}

function verifyDestinationDurableState(dbOrRaw, rec, expectedPhase) {
  if (queryOne(dbOrRaw, 'PRAGMA integrity_check')?.integrity_check !== 'ok') {
    fail('invalid_staged_destination', 409);
  }
  if (queryOne(dbOrRaw, 'PRAGMA user_version')?.user_version !== 2) {
    fail('invalid_staged_destination', 409);
  }
  const getMeta = name => queryOne(dbOrRaw, 'SELECT value FROM meta WHERE name=?', name)?.value ?? null;
  if (getMeta('format') !== 'prime-independent' ||
      getMeta('directory') !== rec.destination_dir ||
      getMeta('library_id') !== rec.library_id ||
      getMeta('generation') !== rec.new_generation) {
    fail('destination_state_drifted', 409);
  }
  const tRec = JSON.parse(getMeta('joint_recovery_target') || 'null');
  if (!tRec || tRec.status !== expectedPhase ||
      tRec.recovery_id !== rec.recovery_id ||
      tRec.freeze_id !== rec.freeze_id ||
      tRec.library_id !== rec.library_id ||
      tRec.old_generation !== rec.generation ||
      tRec.new_generation !== rec.new_generation ||
      tRec.destination_dir !== rec.destination_dir ||
      tRec.destination_identity !== rec.destination_identity ||
      tRec.proof_id !== rec.proof_id ||
      tRec.proof_digest !== rec.proof_digest ||
      tRec.target_checkpoint_digest !== rec.target_checkpoint_digest ||
      tRec.destination_logical_digest !== rec.destination_logical_digest ||
      tRec.dest_staged_event_seq !== rec.dest_staged_event_seq ||
      fingerprint(tRec.pinned_issuer ?? null) !== fingerprint(rec.pinned_issuer ?? null)) {
    fail('invalid_staged_destination', 409);
  }
  if (expectedPhase === 'aborted') {
    if (!Number.isSafeInteger(tRec.aborted_at) || tRec.aborted_at < 0) {
      fail('invalid_staged_destination', 409);
    }
  }
  if (queryOne(dbOrRaw, 'SELECT count(*) n FROM grants').n !== 0 ||
      queryOne(dbOrRaw, 'SELECT count(*) n FROM jobs').n !== 0) {
    fail('destination_state_drifted', 409);
  }
  for (const row of queryAll(dbOrRaw, 'SELECT token_hash, rights FROM j1_scopes')) {
    if (row.token_hash !== null || row.rights !== '[]') fail('destination_state_drifted', 409);
  }
  if (!rec.destination_logical_digest || !Number.isSafeInteger(rec.dest_staged_event_seq)) {
    fail('invalid_staged_destination', 409);
  }
  if (computeLogicalStateDigest(dbOrRaw, { maxEventSeq: rec.dest_staged_event_seq }) !== rec.destination_logical_digest) {
    fail('destination_state_drifted', 409);
  }

  // Verify post-stage lifecycle event chain strictly matches expectedPhase.
  const anchor = queryOne(dbOrRaw, 'SELECT seq, chain FROM events WHERE seq=?', rec.dest_staged_event_seq);
  if (!anchor) fail('destination_state_drifted', 409);
  const postEvents = queryAll(
    dbOrRaw,
    'SELECT seq, effect, chain FROM events WHERE seq>? ORDER BY seq ASC',
    rec.dest_staged_event_seq,
  );
  let seq = anchor.seq;
  let chain = anchor.chain;
  const parsed = [];
  for (const ev of postEvents) {
    if (ev.seq !== ++seq) fail('destination_state_drifted', 409);
    const expectedChain = digest(JSON.stringify([chain ?? undefined, seq, ev.effect]));
    if (ev.chain !== expectedChain) fail('destination_state_drifted', 409);
    let effect;
    try { effect = JSON.parse(ev.effect); } catch { fail('destination_state_drifted', 409); }
    parsed.push(effect);
    chain = ev.chain;
  }
  if (expectedPhase === 'staged') {
    if (parsed.length !== 0) fail('destination_state_drifted', 409);
  } else if (expectedPhase === 'aborted') {
    if (parsed.length !== 1 ||
        parsed[0].kind !== 'joint_recovery_aborted' ||
        parsed[0].recovery_id !== rec.recovery_id ||
        Object.keys(parsed[0]).length !== 2) {
      fail('destination_state_drifted', 409);
    }
  } else if (expectedPhase === 'committed') {
    if (parsed.length !== 1 ||
        parsed[0].kind !== 'joint_recovery_committed' ||
        parsed[0].recovery_id !== rec.recovery_id ||
        parsed[0].claim_id !== rec.claim_id ||
        parsed[0].new_generation !== rec.new_generation) {
      fail('destination_state_drifted', 409);
    }
  } else if (expectedPhase === 'acked') {
    if (parsed.length !== 2 ||
        parsed[0].kind !== 'joint_recovery_committed' ||
        parsed[0].recovery_id !== rec.recovery_id ||
        parsed[0].claim_id !== rec.claim_id ||
        parsed[0].new_generation !== rec.new_generation ||
        parsed[1].kind !== 'joint_recovery_acked' ||
        parsed[1].recovery_id !== rec.recovery_id ||
        parsed[1].claim_id !== rec.claim_id ||
        parsed[1].new_generation !== rec.new_generation) {
      fail('destination_state_drifted', 409);
    }
  } else {
    fail('invalid_staged_destination', 409);
  }
  return tRec;
}

async function runHostProofAndHighWaterCheck({
  phase,
  sourceDb,
  freezeRecord,
  hostProof,
  hostAdapter,
  excludedWorkspaces,
  nowMs,
}) {
  validateHostAdapter(hostAdapter);
  const proofBindings = validateHostProofStructure(hostProof, hostAdapter.kind, nowMs);
  if (freezeRecord.pinned_issuer && fingerprint(hostProof.issuer) !== fingerprint(freezeRecord.pinned_issuer)) {
    fail('host_issuer_mismatch', 403);
  }
  if (hostProof.recovery_id !== freezeRecord.recovery_id || hostProof.freeze_id !== freezeRecord.freeze_id) {
    fail('recovery_proof_mismatch', 409);
  }
  if (
    hostProof.library.library_id !== freezeRecord.library_id ||
    hostProof.library.generation !== freezeRecord.generation ||
    hostProof.library.freeze_checkpoint_digest !== freezeRecord.freeze_checkpoint_digest ||
    hostProof.library.event_seq !== freezeRecord.event_seq ||
    (hostProof.library.event_chain ?? null) !== (freezeRecord.event_chain ?? null)
  ) {
    fail('recovery_proof_mismatch', 409);
  }

  const verifyRes = await hostAdapter.verifyAttestation(hostProof, {
    phase,
    library_id: freezeRecord.library_id,
    generation: freezeRecord.generation,
    recovery_id: freezeRecord.recovery_id,
    freeze_id: freezeRecord.freeze_id,
    now: nowMs,
  });
  if (!verifyRes || verifyRes.ok !== true) {
    fail(verifyRes?.code || 'invalid_proof_signature', 403);
  }

  const hwContext = {
    phase,
    library_id: freezeRecord.library_id,
    generation: freezeRecord.generation,
    recovery_id: freezeRecord.recovery_id,
    freeze_id: freezeRecord.freeze_id,
    freeze_checkpoint_digest: freezeRecord.freeze_checkpoint_digest,
    now: nowMs,
  };
  const challenge_nonce = typeof hostAdapter.prepareHighWaterChallenge === 'function'
    ? await hostAdapter.prepareHighWaterChallenge(hwContext)
    : uid();
  const hw = await hostAdapter.readHighWater({
    ...hwContext,
    challenge_nonce,
  });
  const hwBindings = validateHighWaterStructure(hw, hostAdapter.kind, challenge_nonce, nowMs, {
    phase,
    recovery_id: freezeRecord.recovery_id,
    freeze_id: freezeRecord.freeze_id,
  });
  if (fingerprint(hw.issuer) !== fingerprint(hostProof.issuer)) {
    fail('host_issuer_mismatch', 403);
  }
  const scopes = readFrozenScopes(sourceDb, excludedWorkspaces);
  const summaries = compareBindingsWithProof(
    sourceDb.identity(),
    scopes,
    proofBindings,
    hwBindings,
    freezeRecord,
    hw,
  );
  return { scopes, summaries, hw };
}

function assertDestinationOwned(rec, destinationDir) {
  if (!destinationDir || !fs.existsSync(destinationDir) || !fs.lstatSync(destinationDir).isDirectory()) {
    fail('destination_mismatch', 409);
  }
  if (real(destinationDir) !== rec.destination_dir) fail('destination_mismatch', 409);
  if (dirIdentity(destinationDir) !== rec.destination_identity) fail('destination_identity_mismatch', 409);
}

function writeMarker(destinationDir, body) {
  atomicWriteTextSync(recoveryMarkerFile(destinationDir), JSON.stringify(body, null, 2) + '\n', { mode: 0o600 });
}

function syncFrozenToDestination(sourceDb, destDb, tail, { new_generation, new_library_epoch, rotated_epochs }) {
  let quarantinedNonProject = 0;

  // 1. Replay bounded non-project tail events in order.
  for (const { row, effect } of tail) {
    if (effect.kind === 'record') {
      const frozenRec = sourceDb.one('SELECT * FROM records WHERE owner=? AND key=?', effect.owner, effect.key);
      const existing = destDb.one('SELECT * FROM records WHERE owner=? AND key=?', effect.owner, effect.key);
      const targetState = frozenRec?.state === 'retired' || effect.state === 'retired' ? 'retired' : 'quarantined';
      if (targetState === 'quarantined') quarantinedNonProject++;
      const rowData = frozenRec || existing || {
        id: effect.id || uid(),
        owner: effect.owner,
        key: effect.key,
        revision: effect.revision || uid(),
        content: '',
        type: 'work_fact',
        workspace: '',
        policy: 'search_only',
        attributes: '{}',
        starts: null,
        expires: null,
        created: Date.now(),
        updated: Date.now(),
      };
      const content = targetState === 'quarantined' && rowData.owner === 'jarvis2-personal' ? '' : rowData.content;
      if (existing) {
        destDb.run(
          `UPDATE records SET revision=?,state=?,content=?,type=?,workspace=?,policy=?,
           attributes=?,starts=?,expires=?,updated=? WHERE id=?`,
          rowData.revision,
          targetState,
          content,
          rowData.type,
          rowData.workspace,
          rowData.policy,
          rowData.attributes,
          rowData.starts ?? null,
          rowData.expires ?? null,
          rowData.updated,
          existing.id,
        );
      } else {
        destDb.run(
          'INSERT INTO records VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          rowData.id,
          rowData.owner,
          rowData.key,
          rowData.revision,
          targetState,
          content,
          rowData.type,
          rowData.workspace,
          rowData.policy,
          rowData.attributes,
          rowData.starts ?? null,
          rowData.expires ?? null,
          rowData.created,
          rowData.updated,
        );
      }
      destDb.run('UPDATE evidence SET blocked=1 WHERE record=?', existing?.id ?? rowData.id);
      destDb.run('DELETE FROM guards WHERE owner=? AND key=?', effect.owner, effect.key);
    } else if (effect.kind === 'guard') {
      destDb.run('INSERT OR REPLACE INTO guards VALUES(?,?,?)', effect.owner, effect.key, effect.revision);
    }
    destDb.run('INSERT INTO events VALUES(?,?,?)', row.seq, row.effect, row.chain);
  }

  // 2. Preserve immutable external receipts & guards from frozen source.
  for (const r of sourceDb.all('SELECT generation, source, operation, key, fingerprint, result FROM receipts')) {
    destDb.run(
      'INSERT OR IGNORE INTO receipts VALUES(?,?,?,?,?,?)',
      r.generation,
      r.source,
      r.operation,
      r.key,
      r.fingerprint,
      r.result,
    );
  }
  for (const g of sourceDb.all('SELECT owner, key, revision FROM guards')) {
    destDb.run('INSERT OR REPLACE INTO guards VALUES(?,?,?)', g.owner, g.key, g.revision);
  }

  // 3. Synchronize PM-J1 scopes FIRST (parent table for FK constraints), rotating generation & epoch,
  //    revoking all project tokens/rights, and preserving owner/paused/revision/restriction history.
  for (const row of sourceDb.all('SELECT id, location, state FROM j1_scopes ORDER BY id')) {
    const state = JSON.parse(row.state);
    const nextState = {
      ...state,
      binding: {
        ...state.binding,
        generation: new_generation,
        epoch: rotated_epochs[row.id],
      },
      transfer: null,
      pending: [],
    };
    // Assign a fresh non-null rotated placeholder grant_id with NULL token_hash and empty rights
    // so old tokens & grant_ids are invalidated while j1_operations NOT NULL FK remains safe.
    destDb.run(
      `INSERT INTO j1_scopes (id, location, state, grant_id, token_hash, rights) VALUES (?,?,?,?,NULL,'[]')
       ON CONFLICT(id) DO UPDATE SET location=excluded.location, state=excluded.state,
       grant_id=excluded.grant_id, token_hash=NULL, rights='[]'`,
      row.id,
      row.location,
      JSON.stringify(nextState),
      `revoked-${uid()}`,
    );
  }

  // 4. Synchronize verified j1_entries (preserving all retired tombstones without reviving).
  for (const r of sourceDb.all('SELECT scope, ref, topic_key, item FROM j1_entries ORDER BY scope, ref')) {
    destDb.run(
      `INSERT INTO j1_entries (scope, ref, topic_key, item) VALUES (?,?,?,?)
       ON CONFLICT(scope,ref) DO UPDATE SET topic_key=excluded.topic_key, item=excluded.item`,
      r.scope,
      r.ref,
      r.topic_key,
      r.item,
    );
  }

  // 5. Preserve immutable j1_operations receipts, j1_history, and terminal j1_transfers in chronological order.
  for (const r of sourceDb.all('SELECT scope, op, kind, hash, grant_id, result FROM j1_operations')) {
    destDb.run(
      'INSERT OR IGNORE INTO j1_operations VALUES(?,?,?,?,?,?)',
      r.scope,
      r.op,
      r.kind,
      r.hash,
      r.grant_id,
      r.result,
    );
  }
  for (const r of sourceDb.all('SELECT scope, session, interaction, n, role, ref, content FROM j1_history')) {
    destDb.run(
      'INSERT OR IGNORE INTO j1_history VALUES(?,?,?,?,?,?,?)',
      r.scope,
      r.session,
      r.interaction,
      r.n,
      r.role,
      r.ref,
      r.content,
    );
  }
  for (const r of sourceDb.all('SELECT scope, id, state FROM j1_transfers ORDER BY rowid ASC')) {
    destDb.run(
      `INSERT INTO j1_transfers (scope, id, state) VALUES (?,?,?)
       ON CONFLICT(scope,id) DO UPDATE SET state=excluded.state`,
      r.scope,
      r.id,
      r.state,
    );
  }

  // 6. Fence library identity & wipe all external grants, vectors, jobs, cached summaries, and legacy turn perms.
  destDb.set('generation', new_generation);
  destDb.set('epoch', new_library_epoch);
  destDb.run('DELETE FROM grants');
  destDb.run('DELETE FROM pm_vectors');
  destDb.run('DELETE FROM jobs');
  destDb.run("UPDATE turns SET permission='deny'");
  destDb.run('UPDATE scopes SET body=NULL, manifest=NULL, pending=1');

  return quarantinedNonProject;
}

export function freezeJointRecovery(sourceDir, options = {}) {
  const { excludedWorkspaces = [], now } = options;
  assertExistingLibraryDir(sourceDir);
  assertNoLiveDaemon(sourceDir);
  const nowMs = nowTimestamp(now);
  const db = openExistingStore(sourceDir);
  try {
    if (db.one('PRAGMA user_version').user_version !== 2 || !db.meta('project_checkpoint')) {
      fail('not_a_project_library', 409);
    }
    return db.tx(() => {
      db.assertOpen();
      assertProjectLab(db);
      if (db.meta('joint_recovery')) fail('recovery_already_active', 409);
      if (db.one('SELECT count(*) n FROM jobs').n > 0) fail('pending_pm_jobs', 409);
      const scopes = readFrozenScopes(db, excludedWorkspaces);
      const identity = db.identity();
      const head = headPosition(db);
      const preFreezeCheckpoint = db.meta('project_checkpoint');
      const recovery_id = uid();
      const freeze_id = uid();
      const source_identity = dirIdentity(db.dir);
      const source_logical_digest = computeLogicalStateDigest(db);

      db.set('state', 'frozen');
      db.sealProjects();
      const freezeCheckpoint = db.meta('project_checkpoint');
      const record = {
        version: JOINT_RECOVERY_VERSION,
        recovery_id,
        freeze_id,
        status: 'frozen',
        library_id: identity.library_id,
        generation: identity.generation,
        source_dir: db.dir,
        source_identity,
        source_logical_digest,
        pre_freeze_checkpoint: preFreezeCheckpoint,
        pre_freeze_checkpoint_digest: digest(preFreezeCheckpoint),
        freeze_checkpoint: freezeCheckpoint,
        freeze_checkpoint_digest: digest(freezeCheckpoint),
        event_seq: head.seq,
        event_chain: head.chain ?? null,
        binding_ids: [...scopes.keys()].sort(),
        frozen_at: nowMs,
      };
      db.set('joint_recovery', JSON.stringify(record));
      return {
        ok: true,
        status: 'frozen',
        recovery_id,
        freeze_id,
        library_id: identity.library_id,
        generation: identity.generation,
        source_dir: db.dir,
        source_identity,
        pre_freeze_checkpoint_digest: record.pre_freeze_checkpoint_digest,
        freeze_checkpoint_digest: record.freeze_checkpoint_digest,
        event_seq: record.event_seq,
        event_chain: record.event_chain,
        binding_ids: record.binding_ids,
        frozen_at: nowMs,
      };
    });
  } finally {
    db.close();
  }
}

function openReadOnlyFrozenSource(sourceDir) {
  assertExistingLibraryDir(sourceDir);
  const canonicalDir = real(sourceDir);
  if (!canonicalDir) fail('missing_library', 404);
  if (fs.existsSync(path.join(sourceDir, 'memory.db')) || fs.existsSync(path.join(sourceDir, 'records'))) {
    fail('legacy_directory_requires_migration', 409);
  }
  const file = dbFile(sourceDir);
  const checkpoint = checkpointFile(canonicalDir);
  let rawDb = openReadOnlySqlite(file, { requireOfflineClean: true });
  const handle = {
    dir: canonicalDir,
    file,
    checkpoint,
    db: rawDb,
    one(sql, ...args) { return rawDb.prepare(sql).get(...args); },
    all(sql, ...args) { return rawDb.prepare(sql).all(...args); },
    meta(name) { return sqlMeta(rawDb, name); },
    identity() {
      return {
        library_id: sqlMeta(rawDb, 'library_id'),
        generation: sqlMeta(rawDb, 'generation'),
      };
    },
    close() {
      if (!rawDb) return;
      try { rawDb.exec('ROLLBACK'); } catch { /* ignore */ }
      try { rawDb.close(); } finally { rawDb = null; handle.db = null; }
    },
  };
  try {
    rawDb.exec('BEGIN');
    if (handle.one('PRAGMA integrity_check')?.integrity_check !== 'ok') {
      fail('invalid_library', 409);
    }
    const version = handle.one('PRAGMA user_version')?.user_version;
    const tables = tableSet(rawDb);
    if (![1, 2].includes(version) || !tables.has('meta') || handle.meta('format') !== 'prime-independent') {
      fail('unknown_library_format', 409);
    }
    if (version !== 2) {
      if (handle.meta('project_checkpoint') || fs.existsSync(checkpoint) || tables.has('j1_scopes')) {
        fail('project_downgrade', 409);
      }
      fail('not_a_project_library', 409);
    }
    for (const requiredTable of [
      'grants',
      'records',
      'guards',
      'receipts',
      'events',
      'sessions',
      'turns',
      'jobs',
      'evidence',
      'scopes',
      'quarantine',
      'j1_scopes',
      'j1_entries',
      'j1_operations',
      'j1_history',
      'j1_transfers',
    ]) {
      if (!tables.has(requiredTable)) fail('unknown_library_format', 409);
    }
    const cpMeta = handle.meta('project_checkpoint');
    if (
      !cpMeta ||
      !fs.existsSync(checkpoint) ||
      !fs.lstatSync(checkpoint).isFile() ||
      fs.readFileSync(checkpoint, 'utf8') !== cpMeta ||
      !handle.one('SELECT id FROM j1_scopes LIMIT 1')
    ) {
      fail('project_checkpoint_mismatch', 409);
    }
    if (handle.meta('directory') !== canonicalDir) fail('library_requires_rebind', 409);
    const id = handle.identity();
    if (!id.library_id || !id.generation) fail('source_identity_mismatch', 409);
    return handle;
  } catch (err) {
    handle.close();
    throw err;
  }
}

export async function verifyJointRecovery({
  sourceDir,
  snapshotDir,
  hostProof,
  hostAdapter,
  proofPath,
  excludedWorkspaces = [],
  now,
} = {}) {
  validateHostAdapter(hostAdapter);
  if (!sourceDir || !snapshotDir) fail('invalid_arguments', 400);
  assertExistingLibraryDir(sourceDir);
  assertNonOverlapping([['source', sourceDir], ['snapshot', snapshotDir]]);
  assertTrustIsolation([sourceDir, snapshotDir], [proofPath, ...(hostAdapter.trustPaths || [])]);
  assertNoLiveDaemon(sourceDir);
  const nowMs = nowTimestamp(now);
  const sourceDb = openReadOnlyFrozenSource(sourceDir);
  try {
    if (sourceDb.meta('state') !== 'frozen') fail('library_not_frozen_for_recovery', 409);
    const freezeRecord = loadAndCheckFrozenSource(sourceDb, sourceDir, ['frozen', 'staged']);
    const snap = inspectSnapshotAgainstFrozen(snapshotDir, sourceDb, freezeRecord);
    const { summaries, hw } = await runHostProofAndHighWaterCheck({
      phase: 'verify',
      sourceDb,
      freezeRecord,
      hostProof,
      hostAdapter,
      excludedWorkspaces,
      nowMs,
    });
    return {
      ok: true,
      recovery_id: freezeRecord.recovery_id,
      freeze_id: freezeRecord.freeze_id,
      library_id: freezeRecord.library_id,
      generation: freezeRecord.generation,
      snapshot_seq: snap.snapshot_seq,
      frozen_seq: freezeRecord.event_seq,
      tail_events: snap.tail.length,
      proof_id: hostProof.proof_id,
      proof_digest: hostProof.payload_digest,
      high_water_version: hw.high_water_version,
      bindings: summaries,
    };
  } finally {
    sourceDb.close();
  }
}

export async function stageJointRecovery({
  sourceDir,
  snapshotDir,
  destinationDir,
  hostProof,
  hostAdapter,
  proofPath,
  excludedWorkspaces = [],
  now,
  _testHooks = {},
} = {}) {
  validateHostAdapter(hostAdapter);
  if (!sourceDir || !snapshotDir || !destinationDir) fail('invalid_arguments', 400);
  assertExistingLibraryDir(sourceDir);
  assertNonOverlapping([
    ['source', sourceDir],
    ['snapshot', snapshotDir],
    ['destination', destinationDir],
  ]);
  assertTrustIsolation(
    [sourceDir, snapshotDir, destinationDir],
    [proofPath, ...(hostAdapter.trustPaths || [])],
  );
  if (fs.existsSync(destinationDir)) fail('target_exists', 409);
  assertNoLiveDaemon(sourceDir);
  const nowMs = nowTimestamp(now);

  const sourceDb = openExistingStore(sourceDir, { maintenance: true, projectBackup: true });
  try {
    if (sourceDb.meta('state') !== 'frozen') fail('library_not_frozen_for_recovery', 409);
    const rawRec = JSON.parse(sourceDb.meta('joint_recovery') || 'null');
    if (rawRec?.status === 'staged') fail('recovery_already_staged', 409);
    const freezeRecord = loadAndCheckFrozenSource(sourceDb, sourceDir, ['frozen']);
    const snap = inspectSnapshotAgainstFrozen(snapshotDir, sourceDb, freezeRecord);
    const { scopes, summaries } = await runHostProofAndHighWaterCheck({
      phase: 'stage',
      sourceDb,
      freezeRecord,
      hostProof,
      hostAdapter,
      excludedWorkspaces,
      nowMs,
    });

    for (const sc of scopes.values()) {
      if (coversProject(sc.location, destinationDir) || pathsOverlap(sc.location.root, destinationDir) ||
          isExcludedWorkspacePath(destinationDir, excludedWorkspaces)) {
        fail('destination_inside_managed_workspace', 403);
      }
    }

    const pinned_issuer = {
      adapter_kind: hostProof.issuer.adapter_kind,
      host_id: hostProof.issuer.host_id,
      key_id: hostProof.issuer.key_id,
    };
    const pinned_trust_paths = canonicalTrustPaths(hostAdapter);
    const pinned_proof = JSON.parse(JSON.stringify(hostProof));

    assertProjectLab(sourceDb);
    assertLabLocation(destinationDir);
    // Create fresh isolated destination atomically (fails if already created concurrently).
    fs.mkdirSync(destinationDir, { mode: 0o700 });
    const canonicalDest = real(destinationDir);
    const destination_identity = dirIdentity(destinationDir);

    fs.copyFileSync(dbFile(snapshotDir), dbFile(destinationDir), fs.constants.COPYFILE_EXCL);
    fs.copyFileSync(checkpointFile(snapshotDir), checkpointFile(destinationDir), fs.constants.COPYFILE_EXCL);
    const soulsSrc = fs.existsSync(path.join(sourceDir, 'souls'))
      ? path.join(sourceDir, 'souls')
      : fs.existsSync(path.join(snapshotDir, 'souls'))
        ? path.join(snapshotDir, 'souls')
        : null;
    if (soulsSrc) fs.cpSync(soulsSrc, path.join(destinationDir, 'souls'), { recursive: true });
    _testHooks.afterCreateDestination?.();

    const new_generation = uid();
    const new_library_epoch = uid();
    const rotated_epochs = Object.fromEntries([...scopes.keys()].sort().map(id => [id, uid()]));
    const staging_checkpoint = JSON.stringify({
      library_id: freezeRecord.library_id,
      generation: new_generation,
      checkpoint: uid(),
    });
    const target_checkpoint = JSON.stringify({
      library_id: freezeRecord.library_id,
      generation: new_generation,
      checkpoint: uid(),
    });
    const target_checkpoint_digest = digest(target_checkpoint);

    let quarantined = 0;
    let destination_logical_digest = null;
    let dest_staged_event_seq = 0;
    const destDb = openExistingStore(destinationDir, { maintenance: true, projectBackup: true });
    try {
      if (destDb.one('PRAGMA integrity_check').integrity_check !== 'ok') fail('invalid_snapshot', 409);
      quarantined = destDb.tx(() => {
        const q = syncFrozenToDestination(sourceDb, destDb, snap.tail, {
          new_generation,
          new_library_epoch,
          rotated_epochs,
        });
        destDb.set('directory', canonicalDest);
        assertProjectLab(sourceDb);
        assertLabLocation(canonicalDest);
        destDb.set('project_lab', labIdentity(destDb));
        destDb.set('state', 'staged');
        destDb.event({
          kind: 'joint_recovery_staged',
          recovery_id: freezeRecord.recovery_id,
          old_generation: freezeRecord.generation,
          new_generation,
        });
        dest_staged_event_seq = headPosition(destDb).seq;
        destination_logical_digest = computeLogicalStateDigest(destDb, { maxEventSeq: dest_staged_event_seq });
        destDb.set(
          'joint_recovery_target',
          JSON.stringify({
            version: JOINT_RECOVERY_VERSION,
            recovery_id: freezeRecord.recovery_id,
            freeze_id: freezeRecord.freeze_id,
            status: 'staged',
            library_id: freezeRecord.library_id,
            old_generation: freezeRecord.generation,
            new_generation,
            source_dir: freezeRecord.source_dir,
            source_identity: freezeRecord.source_identity,
            destination_dir: canonicalDest,
            destination_identity,
            snapshot_sha256: snap.snapshot_sha256,
            proof_id: hostProof.proof_id,
            proof_digest: hostProof.payload_digest,
            pinned_issuer,
            rotated_epochs,
            staging_checkpoint,
            target_checkpoint,
            target_checkpoint_digest,
            destination_logical_digest,
            dest_staged_event_seq,
            staged_at: nowMs,
          }),
        );
        destDb.set('project_checkpoint', staging_checkpoint);
        atomicWriteTextSync(destDb.checkpoint, staging_checkpoint, { mode: 0o600 });
        return q;
      });
    } finally {
      destDb.close();
    }

    writeMarker(destinationDir, {
      phase: 'staged',
      recovery_id: freezeRecord.recovery_id,
      freeze_id: freezeRecord.freeze_id,
      library_id: freezeRecord.library_id,
      old_generation: freezeRecord.generation,
      new_generation,
      destination_dir: canonicalDest,
      destination_identity,
      target_checkpoint_digest,
      proof_id: hostProof.proof_id,
      proof_digest: hostProof.payload_digest,
      staged_at: nowMs,
    });
    _testHooks.afterStageDestination?.();

    sourceDb.tx(() => {
      sourceDb.set(
        'joint_recovery',
        JSON.stringify({
          ...freezeRecord,
          status: 'staged',
          snapshot_dir: real(snapshotDir),
          snapshot_sha256: snap.snapshot_sha256,
          destination_dir: canonicalDest,
          destination_identity,
          proof_id: hostProof.proof_id,
          proof_digest: hostProof.payload_digest,
          pinned_issuer,
          pinned_trust_paths,
          pinned_proof,
          new_generation,
          rotated_epochs,
          staging_checkpoint,
          target_checkpoint,
          target_checkpoint_digest,
          destination_logical_digest,
          dest_staged_event_seq,
          staged_at: nowMs,
        }),
      );
    });

    return {
      ok: true,
      status: 'staged',
      recovery_id: freezeRecord.recovery_id,
      freeze_id: freezeRecord.freeze_id,
      library_id: freezeRecord.library_id,
      old_generation: freezeRecord.generation,
      new_generation,
      source_dir: freezeRecord.source_dir,
      destination_dir: canonicalDest,
      destination_identity,
      proof_id: hostProof.proof_id,
      proof_digest: hostProof.payload_digest,
      target_checkpoint_digest,
      rotated_epochs,
      bindings: summaries,
      quarantined_non_project_records: quarantined,
    };
  } finally {
    sourceDb.close();
  }
}

export function abortJointRecovery({ sourceDir, recoveryId, destinationDir, now, _testHooks = {} } = {}) {
  assertExistingLibraryDir(sourceDir);
  assertNoLiveDaemon(sourceDir);
  const nowMs = nowTimestamp(now);
  const sourceDb = openExistingStore(sourceDir, { maintenance: true, projectBackup: true });
  try {
    const raw = sourceDb.meta('joint_recovery');
    if (!raw) fail('library_not_frozen_for_recovery', 409);
    const rec = JSON.parse(raw);
    if (recoveryId !== undefined && rec.recovery_id !== recoveryId) fail('recovery_id_mismatch', 409);
    if (['claiming', 'committing', 'committed', 'acking', 'acked'].includes(rec.status)) {
      fail('decision_final', 409);
    }
    if (sourceDb.meta('state') !== 'frozen') fail('decision_final', 409);
    const freezeRecord = loadAndCheckFrozenSource(sourceDb, sourceDir, ['frozen', 'staged']);

    let destinationAborted = false;
    if (freezeRecord.status === 'frozen') {
      if (destinationDir !== undefined) fail('destination_mismatch', 409);
    } else if (freezeRecord.status === 'staged') {
      const targetDir = destinationDir ?? freezeRecord.destination_dir;
      assertDestinationOwned(freezeRecord, targetDir);
      assertExistingLibraryDir(targetDir, 'missing_staged_destination');
      assertNoLiveDaemon(targetDir);
      const destDb = openExistingStore(
        targetDir,
        { maintenance: true, projectBackup: true },
        'missing_staged_destination',
      );
      try {
        const tRec = JSON.parse(destDb.meta('joint_recovery_target') || 'null');
        if (tRec && ['committed', 'acked'].includes(tRec.status)) fail('decision_final', 409);
        if (destDb.meta('project_checkpoint') !== freezeRecord.staging_checkpoint) {
          fail('invalid_staged_destination', 409);
        }
        const destState = destDb.meta('state');
        let abortedAt;
        if (destState === 'staged' && tRec?.status === 'staged') {
          verifyDestinationDurableState(destDb, freezeRecord, 'staged');
          abortedAt = nowMs;
          destDb.tx(() => {
            destDb.set('state', 'aborted');
            destDb.set(
              'joint_recovery_target',
              JSON.stringify({ ...tRec, status: 'aborted', aborted_at: abortedAt }),
            );
            destDb.event({ kind: 'joint_recovery_aborted', recovery_id: freezeRecord.recovery_id });
          });
          _testHooks.afterAbortDestination?.();
        } else if (destState === 'aborted' && tRec?.status === 'aborted') {
          const verifiedTarget = verifyDestinationDurableState(destDb, freezeRecord, 'aborted');
          abortedAt = verifiedTarget.aborted_at;
        } else {
          fail('invalid_staged_destination', 409);
        }
        writeMarker(targetDir, {
          phase: 'aborted',
          recovery_id: freezeRecord.recovery_id,
          aborted_at: abortedAt,
        });
        destinationAborted = true;
      } finally {
        destDb.close();
      }
    }

    return sourceDb.tx(() => {
      sourceDb.set('state', 'open');
      sourceDb.run("DELETE FROM meta WHERE name='joint_recovery'");
      sourceDb.event({ kind: 'joint_recovery_aborted', recovery_id: freezeRecord.recovery_id });
      sourceDb.sealProjects();
      return {
        ok: true,
        status: 'aborted',
        recovery_id: freezeRecord.recovery_id,
        ...sourceDb.identity(),
        state: 'open',
        destination_aborted: destinationAborted,
      };
    });
  } finally {
    sourceDb.close();
  }
}

export async function commitJointRecovery({
  sourceDir,
  destinationDir,
  recoveryId,
  hostProof,
  hostAdapter,
  proofPath,
  excludedWorkspaces = [],
  now,
  _testHooks = {},
} = {}) {
  validateHostAdapter(hostAdapter);
  if (!sourceDir || !destinationDir) fail('invalid_arguments', 400);
  assertExistingLibraryDir(sourceDir);
  assertNonOverlapping([['source', sourceDir], ['destination', destinationDir]]);
  assertTrustIsolation([sourceDir, destinationDir], [proofPath, ...(hostAdapter.trustPaths || [])]);
  assertNoLiveDaemon(sourceDir);
  assertNoLiveDaemon(destinationDir);
  const nowMs = nowTimestamp(now);

  const sourceDb = openExistingStore(sourceDir, { maintenance: true, projectBackup: true });
  try {
    const rec = loadAndCheckFrozenSource(sourceDb, sourceDir, [
      'staged',
      'claiming',
      'committing',
      'committed',
      'acking',
      'acked',
    ]);
    if (recoveryId !== undefined && rec.recovery_id !== recoveryId) fail('recovery_id_mismatch', 409);
    assertDestinationOwned(rec, destinationDir);
    assertExistingLibraryDir(destinationDir, 'destination_mismatch');

    const buildClaim = () => ({
      recovery_id: rec.recovery_id,
      freeze_id: rec.freeze_id,
      library_id: rec.library_id,
      old_generation: rec.generation,
      new_generation: rec.new_generation,
      proof_id: rec.proof_id,
      proof_digest: rec.proof_digest,
      source_checkpoint_digest: rec.freeze_checkpoint_digest,
      destination_dir: rec.destination_dir,
      destination_identity: rec.destination_identity,
      target_checkpoint_digest: rec.target_checkpoint_digest,
      rotated_epochs: rec.rotated_epochs,
    });

    const commitReply = (idempotent, claim_id) => ({
      ok: true,
      status: 'committed',
      idempotent,
      recovery_id: rec.recovery_id,
      freeze_id: rec.freeze_id,
      claim_id,
      library_id: rec.library_id,
      old_generation: rec.generation,
      new_generation: rec.new_generation,
      source_state: 'retired',
      destination_dir: rec.destination_dir,
      destination_identity: rec.destination_identity,
      target_checkpoint_digest: rec.target_checkpoint_digest,
      rotated_epochs: rec.rotated_epochs,
    });

    // Pin adapter issuer & signed proof across commit and crash-resumes.
    await verifyPinnedAdapterAndProof(hostAdapter, rec, {
      phase: 'commit',
      hostProof,
      allowAlreadyPublished: rec.status === 'acking' || rec.status === 'acked',
      nowMs,
    });

    // Idempotent return if already committed or acked on exact same destination.
    if (rec.status === 'committed' || rec.status === 'acking' || rec.status === 'acked') {
      if (sourceDb.meta('state') !== 'retired') fail('recovery_state_conflict', 409);
      const rawDest = openReadOnlySqlite(dbFile(destinationDir));
      try {
        const tRec = JSON.parse(sqlMeta(rawDest, 'joint_recovery_target') || 'null');
        const expectedDestPhase = tRec?.status === 'acked' ? 'acked' : 'committed';
        verifyDestinationDurableState(rawDest, rec, expectedDestPhase);
      } finally {
        rawDest.close();
      }
      return commitReply(true, rec.claim_id);
    }

    let claim_id = rec.claim_id || null;

    if (rec.status === 'staged') {
      if (sourceDb.meta('state') !== 'frozen') fail('library_not_frozen_for_recovery', 409);
      if (!hostProof || hostProof.payload_digest !== rec.proof_digest || hostProof.proof_id !== rec.proof_id) {
        fail('recovery_proof_mismatch', 409);
      }

      // Re-verify staged destination durable state (not just integrity_check + checkpoint) before fresh host checks.
      const preDestDb = openExistingStore(destinationDir, { maintenance: true, projectBackup: true });
      try {
        if (preDestDb.meta('state') !== 'staged') fail('invalid_staged_destination', 409);
        if (preDestDb.meta('project_checkpoint') !== rec.staging_checkpoint) fail('project_checkpoint_mismatch', 409);
        verifyDestinationDurableState(preDestDb, rec, 'staged');
      } finally {
        preDestDb.close();
      }

      // Fresh external high-water + frozen original validation RIGHT AT PUBLISH.
      await runHostProofAndHighWaterCheck({
        phase: 'commit',
        sourceDb,
        freezeRecord: rec,
        hostProof,
        hostAdapter,
        excludedWorkspaces,
        nowMs,
      });

      // Point of no return: persist irreversible 'claiming' state & retire source BEFORE external claim
      // so any crash or lost acknowledgment during/after external claim can never abort and re-open source.
      sourceDb.tx(() => {
        if (sourceDb.meta('state') !== 'frozen') fail('recovery_state_conflict', 409);
        sourceDb.set('state', 'retired');
        sourceDb.set(
          'joint_recovery',
          JSON.stringify({
            ...rec,
            status: 'claiming',
            claim_started_at: nowMs,
          }),
        );
      });
      _testHooks.beforeClaim?.();

      // Single-use claim in external host authority.
      const claimRes = await hostAdapter.claimRecovery(buildClaim());
      if (!claimRes || claimRes.ok !== true || !claimRes.claim_id) {
        fail(claimRes?.code || 'claim_conflict', 409);
      }
      claim_id = identifier(claimRes.claim_id, 'claim_id');
      _testHooks.afterClaim?.();

      sourceDb.tx(() => {
        sourceDb.set(
          'joint_recovery',
          JSON.stringify({
            ...rec,
            status: 'committing',
            claim_id,
            commit_started_at: nowMs,
          }),
        );
      });
      _testHooks.afterSourceCommitStart?.();
    } else if (rec.status === 'claiming') {
      // Crash/lost-ack resume from 'claiming': re-verify staged destination durable state & idempotently acquire claim.
      if (sourceDb.meta('state') !== 'retired') fail('recovery_state_conflict', 409);
      const preDestDb = openExistingStore(destinationDir, { maintenance: true, projectBackup: true });
      try {
        if (preDestDb.meta('state') !== 'staged') fail('invalid_staged_destination', 409);
        if (preDestDb.meta('project_checkpoint') !== rec.staging_checkpoint) fail('project_checkpoint_mismatch', 409);
        verifyDestinationDurableState(preDestDb, rec, 'staged');
      } finally {
        preDestDb.close();
      }
      const claimRes = await hostAdapter.claimRecovery(buildClaim());
      if (!claimRes || claimRes.ok !== true || !claimRes.claim_id) {
        fail(claimRes?.code || 'claim_conflict', 409);
      }
      claim_id = identifier(claimRes.claim_id, 'claim_id');
      _testHooks.afterClaim?.();

      sourceDb.tx(() => {
        sourceDb.set(
          'joint_recovery',
          JSON.stringify({
            ...rec,
            status: 'committing',
            claim_id,
            commit_started_at: nowMs,
          }),
        );
      });
      _testHooks.afterSourceCommitStart?.();
    } else {
      // Crash-resuming from status === 'committing': verify idempotent claim ownership.
      if (sourceDb.meta('state') !== 'retired') fail('recovery_state_conflict', 409);
      const claimRes = await hostAdapter.claimRecovery(buildClaim());
      if (!claimRes || claimRes.ok !== true || !claimRes.claim_id) {
        fail(claimRes?.code || 'claim_conflict', 409);
      }
      claim_id = identifier(claimRes.claim_id, 'claim_id');
      if (rec.claim_id && rec.claim_id !== claim_id) fail('claim_conflict', 409);
    }

    // Mark destination committed (still closed to writers until ack), after re-verifying durable state.
    const destDb = openExistingStore(destinationDir, { maintenance: true, projectBackup: true });
    try {
      const tRec = JSON.parse(destDb.meta('joint_recovery_target') || 'null');
      if (!tRec || tRec.recovery_id !== rec.recovery_id || tRec.new_generation !== rec.new_generation) {
        fail('invalid_staged_destination', 409);
      }
      if (tRec.status === 'staged') {
        if (destDb.meta('state') !== 'staged' || destDb.meta('project_checkpoint') !== rec.staging_checkpoint) {
          fail('invalid_staged_destination', 409);
        }
        verifyDestinationDurableState(destDb, rec, 'staged');
        destDb.tx(() => {
          destDb.set('state', 'committed');
          destDb.set(
            'joint_recovery_target',
            JSON.stringify({ ...tRec, status: 'committed', claim_id, committed_at: nowMs }),
          );
          destDb.event({
            kind: 'joint_recovery_committed',
            recovery_id: rec.recovery_id,
            claim_id,
            new_generation: rec.new_generation,
          });
        });
        writeMarker(destinationDir, {
          phase: 'committed',
          recovery_id: rec.recovery_id,
          freeze_id: rec.freeze_id,
          claim_id,
          library_id: rec.library_id,
          old_generation: rec.generation,
          new_generation: rec.new_generation,
          destination_dir: rec.destination_dir,
          destination_identity: rec.destination_identity,
          target_checkpoint_digest: rec.target_checkpoint_digest,
          committed_at: nowMs,
        });
      } else if (tRec.status === 'committed') {
        if (destDb.meta('state') !== 'committed' || destDb.meta('project_checkpoint') !== rec.staging_checkpoint) {
          fail('invalid_staged_destination', 409);
        }
        verifyDestinationDurableState(destDb, { ...rec, claim_id }, 'committed');
      } else {
        fail('recovery_state_conflict', 409);
      }
    } finally {
      destDb.close();
    }
    _testHooks.afterDestinationCommitted?.();

    sourceDb.tx(() => {
      sourceDb.set(
        'joint_recovery',
        JSON.stringify({
          ...rec,
          status: 'committed',
          claim_id,
          committed_at: nowMs,
        }),
      );
    });

    return commitReply(false, claim_id);
  } finally {
    sourceDb.close();
  }
}

function inspectDestinationForAckResume(destinationDir, rec) {
  const rawDb = openReadOnlySqlite(dbFile(destinationDir));
  try {
    const state = sqlMeta(rawDb, 'state');
    const cpMeta = sqlMeta(rawDb, 'project_checkpoint');
    const tRec = JSON.parse(sqlMeta(rawDb, 'joint_recovery_target') || 'null');
    if (!tRec || tRec.recovery_id !== rec.recovery_id || tRec.new_generation !== rec.new_generation ||
        tRec.destination_dir !== rec.destination_dir || tRec.destination_identity !== rec.destination_identity) {
      fail('destination_mismatch', 409);
    }
    const expectedPhase = tRec.status === 'acked' ? 'acked' : 'committed';
    verifyDestinationDurableState(rawDb, rec, expectedPhase);
    const cpFile = fs.existsSync(checkpointFile(destinationDir))
      ? fs.readFileSync(checkpointFile(destinationDir), 'utf8')
      : null;
    return { state, cpMeta, cpFile, tRec };
  } finally {
    rawDb.close();
  }
}

export async function ackJointRecovery({
  sourceDir,
  destinationDir,
  recoveryId,
  hostAdapter,
  now,
  _testHooks = {},
} = {}) {
  validateHostAdapter(hostAdapter);
  if (!sourceDir || !destinationDir) fail('invalid_arguments', 400);
  assertExistingLibraryDir(sourceDir);
  assertNonOverlapping([['source', sourceDir], ['destination', destinationDir]]);
  assertTrustIsolation([sourceDir, destinationDir], [...(hostAdapter.trustPaths || [])]);
  assertNoLiveDaemon(sourceDir);
  const nowMs = nowTimestamp(now);

  const sourceDb = openExistingStore(sourceDir, { maintenance: true, projectBackup: true });
  try {
    const raw = sourceDb.meta('joint_recovery');
    if (!raw) fail('library_not_frozen_for_recovery', 409);
    const parsed = JSON.parse(raw);
    if (['claiming', 'committing'].includes(parsed.status)) fail('commit_incomplete', 409);
    if (['frozen', 'staged'].includes(parsed.status)) fail('not_committed', 409);
    const rec = loadAndCheckFrozenSource(sourceDb, sourceDir, ['committed', 'acking', 'acked']);
    if (sourceDb.meta('state') !== 'retired') fail('recovery_state_conflict', 409);
    if (recoveryId !== undefined && rec.recovery_id !== recoveryId) fail('recovery_id_mismatch', 409);
    assertDestinationOwned(rec, destinationDir);
    assertExistingLibraryDir(destinationDir, 'destination_mismatch');

    // Pin adapter issuer & signed proof before confirming publish or activating destination.
    await verifyPinnedAdapterAndProof(hostAdapter, rec, {
      phase: 'ack',
      allowAlreadyPublished: rec.status !== 'committed',
      nowMs,
    });

    const ackReply = idempotent => ({
      ok: true,
      status: 'acked',
      idempotent,
      recovery_id: rec.recovery_id,
      claim_id: rec.claim_id,
      library_id: rec.library_id,
      old_generation: rec.generation,
      new_generation: rec.new_generation,
      source_state: 'retired',
      destination_dir: rec.destination_dir,
      destination_state: 'open',
      project_checkpoint_digest: rec.target_checkpoint_digest,
      rotated_epochs: rec.rotated_epochs,
      grants_cleared: true,
    });

    // Verify destination durable logical state BEFORE publish confirmation or activation.
    const preCheck = inspectDestinationForAckResume(destinationDir, rec);

    if (rec.status === 'acked') {
      if (preCheck.state !== 'open' || preCheck.tRec.status !== 'acked') fail('recovery_state_conflict', 409);
      return ackReply(true);
    }

    if (rec.status === 'committed') {
      if (preCheck.state !== 'committed' || preCheck.tRec.status !== 'committed' ||
          preCheck.cpMeta !== rec.staging_checkpoint || preCheck.cpFile !== rec.staging_checkpoint) {
        fail('project_checkpoint_mismatch', 409);
      }
      sourceDb.tx(() => {
        sourceDb.set('joint_recovery', JSON.stringify({ ...rec, status: 'acking', ack_started_at: nowMs }));
      });
    }

    // Step 1: Confirm publish in external host authority BEFORE opening destination.
    const pubRes = await hostAdapter.confirmPublish({
      recovery_id: rec.recovery_id,
      freeze_id: rec.freeze_id,
      claim_id: rec.claim_id,
      library_id: rec.library_id,
      old_generation: rec.generation,
      new_generation: rec.new_generation,
      destination_dir: rec.destination_dir,
      destination_identity: rec.destination_identity,
      target_checkpoint_digest: rec.target_checkpoint_digest,
      rotated_epochs: rec.rotated_epochs,
      published_at: nowMs,
    });
    if (!pubRes || pubRes.ok !== true) {
      fail(pubRes?.code || 'publish_confirmation_failed', 409);
    }
    _testHooks.afterConfirmPublish?.();

    // Step 2: Re-inspect destination durable state and handle crash windows cleanly.
    const destState = inspectDestinationForAckResume(destinationDir, rec);
    if (destState.tRec.status === 'committed' && destState.state === 'committed') {
      if (destState.cpMeta !== rec.staging_checkpoint || destState.cpFile !== rec.staging_checkpoint) {
        fail('project_checkpoint_mismatch', 409);
      }
      const destDb = openExistingStore(destinationDir, { maintenance: true, projectBackup: true });
      try {
        destDb.tx(() => {
          destDb.set('project_checkpoint', rec.target_checkpoint);
          destDb.set('state', 'open');
          destDb.set(
            'joint_recovery_target',
            JSON.stringify({ ...destState.tRec, status: 'acked', acked_at: nowMs }),
          );
          destDb.event({
            kind: 'joint_recovery_acked',
            recovery_id: rec.recovery_id,
            claim_id: rec.claim_id,
            new_generation: rec.new_generation,
          });
        });
      } finally {
        destDb.close();
      }
      // Crash window right here leaves project-checkpoint.json at staging_checkpoint while SQLite has
      // target_checkpoint, so new CoreStore(destinationDir) FAILS CLOSED until resumed below.
      _testHooks.beforeWriteTargetCheckpoint?.();
      atomicWriteTextSync(checkpointFile(destinationDir), rec.target_checkpoint, { mode: 0o600 });
    } else if (
      destState.tRec.status === 'acked' &&
      destState.state === 'open' &&
      destState.cpMeta === rec.target_checkpoint
    ) {
      // Resuming after crash between SQLite COMMIT and project-checkpoint.json publish.
      if (destState.cpFile === rec.staging_checkpoint) {
        atomicWriteTextSync(checkpointFile(destinationDir), rec.target_checkpoint, { mode: 0o600 });
      } else if (destState.cpFile !== rec.target_checkpoint) {
        fail('project_checkpoint_mismatch', 409);
      }
    } else {
      fail('recovery_state_conflict', 409);
    }

    // Verify destination opens cleanly under normal CoreStore rules (not maintenance).
    const verifyOpen = openExistingStore(destinationDir);
    try {
      verifyOpen.assertOpen();
      if (verifyOpen.identity().generation !== rec.new_generation) fail('recovery_state_conflict', 409);
    } finally {
      verifyOpen.close();
    }

    writeMarker(destinationDir, {
      phase: 'acked',
      recovery_id: rec.recovery_id,
      freeze_id: rec.freeze_id,
      claim_id: rec.claim_id,
      library_id: rec.library_id,
      old_generation: rec.generation,
      new_generation: rec.new_generation,
      destination_dir: rec.destination_dir,
      destination_identity: rec.destination_identity,
      target_checkpoint_digest: rec.target_checkpoint_digest,
      acked_at: nowMs,
    });
    _testHooks.afterOpenDestination?.();

    sourceDb.tx(() => {
      sourceDb.set(
        'joint_recovery',
        JSON.stringify({
          ...rec,
          status: 'acked',
          acked_at: nowMs,
        }),
      );
    });

    return ackReply(false);
  } finally {
    sourceDb.close();
  }
}

function inspectLibraryReadOnly(dir) {
  const canonical = real(dir);
  const rawDb = openReadOnlySqlite(dbFile(dir));
  try {
    const version = rawDb.prepare('PRAGMA user_version').get().user_version;
    const state = sqlMeta(rawDb, 'state');
    const library_id = sqlMeta(rawDb, 'library_id');
    const generation = sqlMeta(rawDb, 'generation');
    const cpMeta = sqlMeta(rawDb, 'project_checkpoint');
    const cpFile = fs.existsSync(checkpointFile(dir)) ? fs.readFileSync(checkpointFile(dir), 'utf8') : null;
    const recovery = JSON.parse(sqlMeta(rawDb, 'joint_recovery') || 'null');
    const recovery_target = JSON.parse(sqlMeta(rawDb, 'joint_recovery_target') || 'null');
    const hasScopes = !!rawDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='j1_scopes'").get();
    const bindings = hasScopes
      ? rawDb.prepare('SELECT id, state FROM j1_scopes ORDER BY id').all().map(r => {
        const s = JSON.parse(r.state);
        return {
          binding_id: r.id,
          profile_id: s.binding.profile_id,
          workspace_id: s.binding.workspace_id,
          controller_id: s.controller,
          owner: s.paused ? 'off' : s.owner,
          base_owner: s.owner,
          paused: Boolean(s.paused),
          scope_revision: s.revision,
          epoch: s.binding.epoch,
          transfer_id: s.transfer,
          pending_restrictions: s.pending.length,
        };
      })
      : [];
    const marker = fs.existsSync(recoveryMarkerFile(dir))
      ? JSON.parse(fs.readFileSync(recoveryMarkerFile(dir), 'utf8'))
      : null;
    return {
      dir: canonical,
      version,
      state,
      library_id,
      generation,
      checkpoint_valid: Boolean(cpMeta && cpFile && cpMeta === cpFile),
      recovery: recovery && {
        recovery_id: recovery.recovery_id,
        freeze_id: recovery.freeze_id,
        status: recovery.status,
        destination_dir: recovery.destination_dir ?? null,
        claim_id: recovery.claim_id ?? null,
        new_generation: recovery.new_generation ?? null,
      },
      recovery_target: recovery_target && {
        recovery_id: recovery_target.recovery_id,
        freeze_id: recovery_target.freeze_id,
        status: recovery_target.status,
        old_generation: recovery_target.old_generation,
        new_generation: recovery_target.new_generation,
        claim_id: recovery_target.claim_id ?? null,
      },
      marker,
      bindings,
    };
  } finally {
    rawDb.close();
  }
}

export function inspectJointRecovery({ sourceDir, destinationDir } = {}) {
  if (!sourceDir) fail('invalid_arguments', 400);
  const source = inspectLibraryReadOnly(sourceDir);
  const destination = destinationDir && fs.existsSync(dbFile(destinationDir))
    ? inspectLibraryReadOnly(destinationDir)
    : null;
  return { ok: true, source, destination };
}

// ── File-Backed External Trust Ledger Adapter ──────────────────────────────

function lstatOrNull(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  try {
    return fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

function unlinkIfExists(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

function assertTrustDir(trustDir) {
  if (!trustDir || typeof trustDir !== 'string' || !trustDir.trim()) fail('invalid_host_adapter', 400);
  const st = lstatOrNull(trustDir);
  if (!st || !st.isDirectory()) fail('invalid_host_adapter', 400);
  if (st.isSymbolicLink()) fail('untrusted_proof_location', 403);
  const resolved = real(trustDir);
  if (!resolved) fail('invalid_host_adapter', 400);
  return resolved;
}

function readPinnedFileBytes(filePath, trustRootReal, missingCode, missingStatus = 400) {
  const st = lstatOrNull(filePath);
  if (!st) fail(missingCode, missingStatus);
  if (st.isSymbolicLink() || !st.isFile()) fail('untrusted_proof_location', 403);
  const fileReal = real(filePath);
  if (!fileReal || !beneathOrEqual(fileReal, trustRootReal)) fail('untrusted_proof_location', 403);
  return fs.readFileSync(filePath);
}

function trustConfigFile(trustDir) {
  return path.join(trustDir, 'host-trust.json');
}

function trustPublicKeyFile(trustDir) {
  return path.join(trustDir, 'host-public-key.pem');
}

function highWaterChallengeFile(trustDir) {
  return path.join(trustDir, 'high-water-challenge.json');
}

function highWaterResponseFile(trustDir) {
  return path.join(trustDir, 'high-water-response.json');
}

function publishChallengeFile(trustDir) {
  return path.join(trustDir, 'publish-challenge.json');
}

function publishReceiptFile(trustDir) {
  return path.join(trustDir, 'publish-receipt.json');
}

function loadPinnedTrust(trustDir, expected = {}) {
  const trustRootReal = assertTrustDir(trustDir);
  const pubPem = readPinnedFileBytes(
    trustPublicKeyFile(trustDir),
    trustRootReal,
    'invalid_public_key',
    403,
  ).toString('utf8');
  const actualKeyDigest = computePublicKeyDigest(pubPem);

  const trustRaw = readPinnedFileBytes(
    trustConfigFile(trustDir),
    trustRootReal,
    'missing_host_trust',
    403,
  );
  const trust = parseProject(trustRaw);
  fields(trust, ['schema', 'adapter_kind', 'host_id', 'key_id', 'public_key_sha256']);
  if (trust.schema !== HOST_TRUST_SCHEMA) fail('invalid_host_trust', 403);
  const adapter_kind = identifier(trust.adapter_kind, 'adapter_kind');
  if (FORBIDDEN_ADAPTER_KINDS.has(adapter_kind.toLowerCase())) fail('invalid_host_adapter', 403);
  const host_id = identifier(trust.host_id, 'host_id');
  const key_id = identifier(trust.key_id, 'key_id');
  if (checksum(trust.public_key_sha256) !== actualKeyDigest) fail('invalid_public_key', 403);

  if (expected.kind !== undefined && expected.kind !== adapter_kind) fail('invalid_host_adapter', 403);
  if (expected.host_id !== undefined && expected.host_id !== host_id) fail('invalid_host_adapter', 403);
  if (expected.key_id !== undefined && expected.key_id !== key_id) fail('invalid_public_key', 403);
  if (expected.publicKeyPem !== undefined) {
    if (computePublicKeyDigest(expected.publicKeyPem) !== actualKeyDigest) {
      fail('invalid_public_key', 403);
    }
  }

  return {
    trustRootReal,
    publicKeyPem: pubPem,
    public_key_sha256: actualKeyDigest,
    adapter_kind,
    host_id,
    key_id,
  };
}

function claimLockFile(trustDir) {
  return path.join(trustDir, 'claims-lock.sqlite');
}

function assertSafeLockPath(filePath, trustRootReal) {
  if (!filePath || path.dirname(filePath) !== trustRootReal || !beneathOrEqual(filePath, trustRootReal)) {
    fail('untrusted_proof_location', 403);
  }
  const st = lstatOrNull(filePath);
  if (!st) return;
  if (st.isSymbolicLink() || !st.isFile() || (typeof st.nlink === 'number' && st.nlink > 1)) {
    fail('untrusted_proof_location', 403);
  }
  const fileReal = real(filePath);
  if (!fileReal || !beneathOrEqual(fileReal, trustRootReal)) {
    fail('untrusted_proof_location', 403);
  }
}

function isSqliteBusyError(err) {
  if (!err) return false;
  if (err.errcode === 5 || err.errcode === 6 || err.errcode === 261 || err.errcode === 517) return true;
  const msg = String(err.errstr || err.message || '').toLowerCase();
  return msg.includes('database is locked') || msg.includes('database table is locked') || msg.includes('busy');
}

function withClaimLock(trustDir, fn) {
  const trustRootReal = assertTrustDir(trustDir);
  const lockPath = claimLockFile(trustRootReal);
  assertSafeLockPath(lockPath, trustRootReal);
  for (const suffix of ['-journal', '-wal', '-shm']) {
    assertSafeLockPath(lockPath + suffix, trustRootReal);
  }

  let db;
  try {
    db = new DatabaseSync(lockPath);
  } catch (err) {
    if (isSqliteBusyError(err)) fail('concurrent_recovery_conflict', 409);
    fail('untrusted_proof_location', 403);
  }

  let txStarted = false;
  try {
    assertSafeLockPath(lockPath, trustRootReal);
    db.exec(`PRAGMA busy_timeout=${CLAIM_LOCK_TIMEOUT_MS}`);
    db.exec('BEGIN IMMEDIATE');
    txStarted = true;
    return fn();
  } catch (err) {
    if (!txStarted && isSqliteBusyError(err)) {
      fail('concurrent_recovery_conflict', 409);
    }
    throw err;
  } finally {
    if (txStarted) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback errors during cleanup
      }
    }
    try {
      db.close();
    } catch {
      // ignore close errors during cleanup
    }
  }
}

function claimsFile(trustDir) {
  return path.join(trustDir, 'claims.json');
}

function loadClaims(trustDir) {
  const file = claimsFile(trustDir);
  const st = lstatOrNull(file);
  if (!st) {
    return {
      version: JOINT_RECOVERY_VERSION,
      consumed_proofs: {},
      generation_claims: {},
      destination_claims: {},
      completed_cutovers: {},
      consumed_challenges: {},
      consumed_receipts: {},
    };
  }
  const trustRootReal = assertTrustDir(trustDir);
  const parsed = JSON.parse(readPinnedFileBytes(file, trustRootReal, 'missing_claims', 400).toString('utf8'));
  return {
    version: parsed.version ?? JOINT_RECOVERY_VERSION,
    consumed_proofs: parsed.consumed_proofs || {},
    generation_claims: parsed.generation_claims || {},
    destination_claims: parsed.destination_claims || {},
    completed_cutovers: parsed.completed_cutovers || {},
    consumed_challenges: parsed.consumed_challenges || {},
    consumed_receipts: parsed.consumed_receipts || {},
  };
}

function saveClaims(trustDir, ledger) {
  atomicWriteTextSync(claimsFile(trustDir), JSON.stringify(ledger, null, 2) + '\n', { mode: 0o600 });
}

function sameClaimTuple(a, b) {
  return Boolean(
    a && b &&
    a.recovery_id === b.recovery_id &&
    a.freeze_id === b.freeze_id &&
    a.library_id === b.library_id &&
    a.old_generation === b.old_generation &&
    a.new_generation === b.new_generation &&
    a.proof_id === b.proof_id &&
    a.proof_digest === b.proof_digest &&
    a.source_checkpoint_digest === b.source_checkpoint_digest &&
    a.destination_dir === b.destination_dir &&
    a.destination_identity === b.destination_identity &&
    a.target_checkpoint_digest === b.target_checkpoint_digest &&
    sameRotatedEpochs(a.rotated_epochs, b.rotated_epochs),
  );
}

function validatePendingHighWaterChallenge(ch) {
  fields(ch, [
    'schema',
    'challenge_id',
    'challenge_nonce',
    'issued_at',
    'expires_at',
    'operation',
    'expected_issuer',
    'library',
  ]);
  if (ch.schema !== HOST_HIGH_WATER_CHALLENGE_SCHEMA) fail('invalid_host_challenge', 400);
  identifier(ch.challenge_id, 'challenge_id');
  identifier(ch.challenge_nonce, 'challenge_nonce');
  const issuedAt = number(ch.issued_at, 0);
  const expiresAt = number(ch.expires_at, 0);
  if (expiresAt <= issuedAt) fail('invalid_host_challenge', 400);
  fields(ch.operation, ['phase', 'recovery_id', 'freeze_id']);
  if (!['verify', 'stage', 'commit'].includes(ch.operation.phase)) fail('invalid_host_challenge', 400);
  identifier(ch.operation.recovery_id, 'recovery_id');
  identifier(ch.operation.freeze_id, 'freeze_id');
  fields(ch.expected_issuer, ['adapter_kind', 'host_id', 'key_id']);
  identifier(ch.expected_issuer.adapter_kind, 'adapter_kind');
  identifier(ch.expected_issuer.host_id, 'host_id');
  identifier(ch.expected_issuer.key_id, 'key_id');
  fields(ch.library, ['library_id', 'generation', 'freeze_checkpoint_digest']);
  identifier(ch.library.library_id, 'library_id');
  identifier(ch.library.generation, 'generation');
  if (ch.library.freeze_checkpoint_digest !== null) checksum(ch.library.freeze_checkpoint_digest);
  return ch;
}

function sameHighWaterChallengeTarget(ch, target) {
  return Boolean(
    ch &&
    ch.operation.phase === target.phase &&
    ch.operation.recovery_id === target.recovery_id &&
    ch.operation.freeze_id === target.freeze_id &&
    ch.library.library_id === target.library_id &&
    ch.library.generation === target.generation &&
    (ch.library.freeze_checkpoint_digest ?? null) === (target.freeze_checkpoint_digest ?? null) &&
    ch.expected_issuer.adapter_kind === target.adapter_kind &&
    ch.expected_issuer.host_id === target.host_id &&
    ch.expected_issuer.key_id === target.key_id,
  );
}

function validatePendingPublishChallenge(ch) {
  fields(ch, [
    'schema',
    'challenge_id',
    'challenge_nonce',
    'issued_at',
    'expires_at',
    'operation',
    'expected_issuer',
    'publish',
  ]);
  if (ch.schema !== HOST_PUBLISH_CHALLENGE_SCHEMA) fail('invalid_host_challenge', 400);
  identifier(ch.challenge_id, 'challenge_id');
  identifier(ch.challenge_nonce, 'challenge_nonce');
  const issuedAt = number(ch.issued_at, 0);
  const expiresAt = number(ch.expires_at, 0);
  if (expiresAt <= issuedAt) fail('invalid_host_challenge', 400);
  fields(ch.operation, ['phase', 'recovery_id', 'freeze_id', 'claim_id']);
  if (ch.operation.phase !== 'ack') fail('invalid_host_challenge', 400);
  identifier(ch.operation.recovery_id, 'recovery_id');
  identifier(ch.operation.freeze_id, 'freeze_id');
  identifier(ch.operation.claim_id, 'claim_id');
  fields(ch.expected_issuer, ['adapter_kind', 'host_id', 'key_id']);
  identifier(ch.expected_issuer.adapter_kind, 'adapter_kind');
  identifier(ch.expected_issuer.host_id, 'host_id');
  identifier(ch.expected_issuer.key_id, 'key_id');
  fields(ch.publish, [
    'library_id',
    'old_generation',
    'new_generation',
    'destination_dir',
    'destination_identity',
    'target_checkpoint_digest',
    'rotated_epochs',
  ]);
  identifier(ch.publish.library_id, 'library_id');
  identifier(ch.publish.old_generation, 'old_generation');
  identifier(ch.publish.new_generation, 'new_generation');
  if (typeof ch.publish.destination_dir !== 'string' || !ch.publish.destination_dir.trim()) {
    fail('invalid_host_challenge', 400);
  }
  identifier(ch.publish.destination_identity, 'destination_identity');
  checksum(ch.publish.target_checkpoint_digest);
  validateRotatedEpochs(ch.publish.rotated_epochs);
  return ch;
}

function samePublishChallengeTarget(ch, target) {
  return Boolean(
    ch &&
    ch.operation.phase === 'ack' &&
    ch.operation.recovery_id === target.recovery_id &&
    ch.operation.freeze_id === target.freeze_id &&
    ch.operation.claim_id === target.claim_id &&
    ch.publish.library_id === target.library_id &&
    ch.publish.old_generation === target.old_generation &&
    ch.publish.new_generation === target.new_generation &&
    ch.publish.destination_dir === target.destination_dir &&
    ch.publish.destination_identity === target.destination_identity &&
    ch.publish.target_checkpoint_digest === target.target_checkpoint_digest &&
    sameRotatedEpochs(ch.publish.rotated_epochs, target.rotated_epochs) &&
    ch.expected_issuer.adapter_kind === target.adapter_kind &&
    ch.expected_issuer.host_id === target.host_id &&
    ch.expected_issuer.key_id === target.key_id,
  );
}

// Internal pinned-trust adapter factory. Only createSyntheticHostAdapter may supply
// explicit in-process JS signer callbacks; CLI / JSON / createFileHostAdapter cannot.
function createPinnedTrustAdapter({
  trustDir,
  publicKeyPem,
  key_id,
  host_id,
  kind,
  now,
  challengeTtlMs = DEFAULT_CHALLENGE_TTL_MS,
  inProcessHandlers = null,
} = {}) {
  const ttlMs = Math.min(number(challengeTtlMs, 1000, DEFAULT_PROOF_TTL_MS), MAX_CLOCK_SKEW_MS);
  const expectedTrust = { publicKeyPem, key_id, host_id, kind };
  const initialPinned = loadPinnedTrust(trustDir, expectedTrust);

  const hasInProcessHighWater = typeof inProcessHandlers?.respondHighWater === 'function';
  const hasInProcessPublish = typeof inProcessHandlers?.confirmPublish === 'function';

  const assertNotRetired = (ledger, library_id, generation) => {
    const cutover = ledger.completed_cutovers[library_id];
    if (cutover && cutover.retired_generations.includes(generation)) {
      fail('stale_library_replay', 409);
    }
  };

  const issuePendingHighWaterChallenge = (pinned, context, nowMs) => {
    const challengePath = highWaterChallengeFile(trustDir);
    const responsePath = highWaterResponseFile(trustDir);
    unlinkIfExists(responsePath);
    const challenge = {
      schema: HOST_HIGH_WATER_CHALLENGE_SCHEMA,
      challenge_id: `hwc-${uid()}`,
      challenge_nonce: context.challenge_nonce ? identifier(context.challenge_nonce, 'challenge_nonce') : uid(),
      issued_at: nowMs,
      expires_at: nowMs + ttlMs,
      operation: {
        phase: context.phase,
        recovery_id: identifier(context.recovery_id, 'recovery_id'),
        freeze_id: identifier(context.freeze_id, 'freeze_id'),
      },
      expected_issuer: {
        adapter_kind: pinned.adapter_kind,
        host_id: pinned.host_id,
        key_id: pinned.key_id,
      },
      library: {
        library_id: identifier(context.library_id, 'library_id'),
        generation: identifier(context.generation, 'generation'),
        freeze_checkpoint_digest: context.freeze_checkpoint_digest !== undefined && context.freeze_checkpoint_digest !== null
          ? checksum(context.freeze_checkpoint_digest)
          : null,
      },
    };
    atomicWriteTextSync(challengePath, JSON.stringify(challenge, null, 2) + '\n', { mode: 0o600 });
    return { challenge, challengePath, responsePath };
  };

  const writeNewHighWaterChallenge = (pinned, context, nowMs, extraDetails = {}) => {
    const { challenge, challengePath, responsePath } = issuePendingHighWaterChallenge(pinned, context, nowMs);
    failWithDetails('host_response_required', 409, {
      challenge_kind: 'high_water',
      challenge_path: challengePath,
      response_path: responsePath,
      challenge_id: challenge.challenge_id,
      challenge_nonce: challenge.challenge_nonce,
      phase: challenge.operation.phase,
      recovery_id: challenge.operation.recovery_id,
      expires_at: challenge.expires_at,
      ...extraDetails,
    });
  };

  const issuePendingPublishChallenge = (pinned, request, nowMs) => {
    const challengePath = publishChallengeFile(trustDir);
    const responsePath = publishReceiptFile(trustDir);
    unlinkIfExists(responsePath);
    const challenge = {
      schema: HOST_PUBLISH_CHALLENGE_SCHEMA,
      challenge_id: `pubc-${uid()}`,
      challenge_nonce: uid(),
      issued_at: nowMs,
      expires_at: nowMs + ttlMs,
      operation: {
        phase: 'ack',
        recovery_id: request.recovery_id,
        freeze_id: request.freeze_id,
        claim_id: request.claim_id,
      },
      expected_issuer: {
        adapter_kind: pinned.adapter_kind,
        host_id: pinned.host_id,
        key_id: pinned.key_id,
      },
      publish: {
        library_id: request.library_id,
        old_generation: request.old_generation,
        new_generation: request.new_generation,
        destination_dir: request.destination_dir,
        destination_identity: request.destination_identity,
        target_checkpoint_digest: request.target_checkpoint_digest,
        rotated_epochs: request.rotated_epochs,
      },
    };
    atomicWriteTextSync(challengePath, JSON.stringify(challenge, null, 2) + '\n', { mode: 0o600 });
    return { challenge, challengePath, responsePath };
  };

  const writeNewPublishChallenge = (pinned, request, nowMs, extraDetails = {}) => {
    const { challenge, challengePath, responsePath } = issuePendingPublishChallenge(pinned, request, nowMs);
    failWithDetails('host_response_required', 409, {
      challenge_kind: 'publish',
      challenge_path: challengePath,
      response_path: responsePath,
      challenge_id: challenge.challenge_id,
      challenge_nonce: challenge.challenge_nonce,
      phase: 'ack',
      recovery_id: request.recovery_id,
      claim_id: request.claim_id,
      expires_at: challenge.expires_at,
      ...extraDetails,
    });
  };

  const adapter = {
    kind: initialPinned.adapter_kind,
    trustPaths: [initialPinned.trustRootReal],

    verifyAttestation(proof) {
      const pinned = loadPinnedTrust(trustDir, expectedTrust);
      verifySignedEnvelope(proof, {
        publicKeyPem: pinned.publicKeyPem,
        key_id: pinned.key_id,
        expectedSchema: HOST_PROOF_SCHEMA,
      });
      if (proof.issuer.adapter_kind !== pinned.adapter_kind || proof.issuer.host_id !== pinned.host_id) {
        fail('invalid_proof_signature', 403);
      }
      const ledger = loadClaims(trustDir);
      assertNotRetired(ledger, proof.library.library_id, proof.library.generation);
      const existingById = ledger.consumed_proofs[proof.proof_id];
      if (existingById && (existingById.recovery_id !== proof.recovery_id || existingById.status === 'published')) {
        fail('proof_already_claimed', 409);
      }
      const existingByDigest = ledger.consumed_proofs[`digest:${proof.payload_digest}`];
      if (existingByDigest && (existingByDigest.recovery_id !== proof.recovery_id || existingByDigest.status === 'published')) {
        fail('proof_already_claimed', 409);
      }
      return { ok: true };
    },

    readHighWater(context) {
      const pinned = loadPinnedTrust(trustDir, expectedTrust);
      const nowMs = context.now ?? nowTimestamp(now);
      const expectedOperation = {
        phase: context.phase,
        recovery_id: identifier(context.recovery_id, 'recovery_id'),
        freeze_id: identifier(context.freeze_id, 'freeze_id'),
      };

      if (hasInProcessHighWater) {
        const ledger = loadClaims(trustDir);
        assertNotRetired(ledger, context.library_id, context.generation);
        const hw = inProcessHandlers.respondHighWater({ ...context, now: nowMs, pinned });
        validateHighWaterStructure(hw, pinned.adapter_kind, context.challenge_nonce, nowMs, expectedOperation);
        verifySignedEnvelope(hw, {
          publicKeyPem: pinned.publicKeyPem,
          key_id: pinned.key_id,
          expectedSchema: HOST_HIGH_WATER_SCHEMA,
        });
        if (hw.issuer.host_id !== pinned.host_id) fail('invalid_proof_signature', 403);
        assertNotRetired(ledger, hw.library.library_id, hw.library.generation);
        return hw;
      }

      return withClaimLock(trustDir, () => {
        const ledger = loadClaims(trustDir);
        assertNotRetired(ledger, context.library_id, context.generation);

        const challengePath = highWaterChallengeFile(trustDir);
        const responsePath = highWaterResponseFile(trustDir);
        const target = {
          phase: expectedOperation.phase,
          recovery_id: expectedOperation.recovery_id,
          freeze_id: expectedOperation.freeze_id,
          library_id: identifier(context.library_id, 'library_id'),
          generation: identifier(context.generation, 'generation'),
          freeze_checkpoint_digest: context.freeze_checkpoint_digest !== undefined && context.freeze_checkpoint_digest !== null
            ? checksum(context.freeze_checkpoint_digest)
            : null,
          adapter_kind: pinned.adapter_kind,
          host_id: pinned.host_id,
          key_id: pinned.key_id,
        };

        const chStat = lstatOrNull(challengePath);
        if (!chStat) {
          writeNewHighWaterChallenge(pinned, context, nowMs);
        }
        const pending = validatePendingHighWaterChallenge(
          parseProject(readPinnedFileBytes(challengePath, pinned.trustRootReal, 'host_response_required', 409)),
        );
        if (ledger.consumed_challenges[pending.challenge_nonce]) {
          unlinkIfExists(challengePath);
          unlinkIfExists(responsePath);
          fail('invalid_high_water_nonce', 403);
        }
        if (!sameHighWaterChallengeTarget(pending, target)) {
          writeNewHighWaterChallenge(pinned, { ...context, challenge_nonce: undefined }, nowMs);
        }
        const effectiveExpiresAt = Math.min(pending.expires_at, pending.issued_at + MAX_CLOCK_SKEW_MS);
        if (nowMs > effectiveExpiresAt || pending.issued_at > nowMs + MAX_CLOCK_SKEW_MS) {
          const hasResp = Boolean(lstatOrNull(responsePath));
          unlinkIfExists(challengePath);
          unlinkIfExists(responsePath);
          if (hasResp) fail('stale_high_water', 403);
          writeNewHighWaterChallenge(pinned, { ...context, challenge_nonce: undefined }, nowMs, {
            expired_previous_challenge: true,
          });
        }
        if (context.challenge_nonce !== undefined && pending.challenge_nonce !== context.challenge_nonce) {
          fail('invalid_high_water_nonce', 403);
        }

        const respStat = lstatOrNull(responsePath);
        if (!respStat) {
          failWithDetails('host_response_required', 409, {
            challenge_kind: 'high_water',
            challenge_path: challengePath,
            response_path: responsePath,
            challenge_id: pending.challenge_id,
            challenge_nonce: pending.challenge_nonce,
            phase: pending.operation.phase,
            recovery_id: pending.operation.recovery_id,
            expires_at: pending.expires_at,
          });
        }

        const hw = parseProject(
          readPinnedFileBytes(responsePath, pinned.trustRootReal, 'host_response_required', 409),
        );
        try {
          validateHighWaterStructure(
            hw,
            pinned.adapter_kind,
            pending.challenge_nonce,
            nowMs,
            expectedOperation,
            { requireCheckpoint: true },
          );
        } catch (err) {
          if (err?.code === 'stale_high_water' || err?.message === 'stale_high_water') {
            const next = issuePendingHighWaterChallenge(pinned, { ...context, challenge_nonce: undefined }, nowMs);
            failWithDetails('stale_high_water', 403, {
              challenge_kind: 'high_water',
              challenge_path: next.challengePath,
              response_path: next.responsePath,
              challenge_id: next.challenge.challenge_id,
              challenge_nonce: next.challenge.challenge_nonce,
              phase: next.challenge.operation.phase,
              recovery_id: next.challenge.operation.recovery_id,
              expires_at: next.challenge.expires_at,
              rotated_challenge: true,
            });
          }
          throw err;
        }
        verifySignedEnvelope(hw, {
          publicKeyPem: pinned.publicKeyPem,
          key_id: pinned.key_id,
          expectedSchema: HOST_HIGH_WATER_SCHEMA,
        });
        if (hw.issuer.adapter_kind !== pinned.adapter_kind || hw.issuer.host_id !== pinned.host_id) {
          fail('invalid_proof_signature', 403);
        }
        assertNotRetired(ledger, hw.library.library_id, hw.library.generation);
        if (
          pending.library.freeze_checkpoint_digest !== null &&
          hw.library.checkpoint_digest !== pending.library.freeze_checkpoint_digest
        ) {
          fail('stale_library_replay', 409);
        }

        ledger.consumed_challenges[pending.challenge_nonce] = {
          kind: 'high_water',
          challenge_id: pending.challenge_id,
          phase: pending.operation.phase,
          recovery_id: pending.operation.recovery_id,
          consumed_at: nowMs,
        };
        saveClaims(trustDir, ledger);
        unlinkIfExists(challengePath);
        unlinkIfExists(responsePath);
        return hw;
      });
    },

    claimRecovery(claim) {
      fields(claim, [
        'recovery_id',
        'freeze_id',
        'library_id',
        'old_generation',
        'new_generation',
        'proof_id',
        'proof_digest',
        'source_checkpoint_digest',
        'destination_dir',
        'destination_identity',
        'target_checkpoint_digest',
        'rotated_epochs',
      ]);
      validateRotatedEpochs(claim.rotated_epochs);
      return withClaimLock(trustDir, () => {
        loadPinnedTrust(trustDir, expectedTrust);
        const ledger = loadClaims(trustDir);
        assertNotRetired(ledger, claim.library_id, claim.old_generation);

        const genKey = `${claim.library_id}:${claim.old_generation}`;
        const digestKey = `digest:${claim.proof_digest}`;
        const destKey = `${claim.destination_dir}|${claim.destination_identity}`;

        for (const [existing, code] of [
          [ledger.consumed_proofs[claim.proof_id], 'proof_already_claimed'],
          [ledger.consumed_proofs[digestKey], 'proof_already_claimed'],
          [ledger.generation_claims[genKey], 'generation_already_claimed'],
          [ledger.destination_claims[destKey], 'destination_already_claimed'],
        ]) {
          if (existing) {
            if (sameClaimTuple(existing, claim)) {
              return { ok: true, claim_id: existing.claim_id, idempotent: true };
            }
            fail(code, 409);
          }
        }

        const claim_id = `claim-${uid()}`;
        const entry = { ...claim, claim_id, status: 'claimed', claimed_at: nowTimestamp(now) };
        ledger.consumed_proofs[claim.proof_id] = entry;
        ledger.consumed_proofs[digestKey] = entry;
        ledger.generation_claims[genKey] = entry;
        ledger.destination_claims[destKey] = entry;
        saveClaims(trustDir, ledger);
        return { ok: true, claim_id, idempotent: false };
      });
    },

    confirmPublish(request) {
      fields(request, [
        'recovery_id',
        'freeze_id',
        'claim_id',
        'library_id',
        'old_generation',
        'new_generation',
        'destination_dir',
        'destination_identity',
        'target_checkpoint_digest',
        'rotated_epochs',
        'published_at',
      ]);
      validateRotatedEpochs(request.rotated_epochs);
      return withClaimLock(trustDir, () => {
        const pinned = loadPinnedTrust(trustDir, expectedTrust);
        const nowMs = request.published_at ?? nowTimestamp(now);
        const ledger = loadClaims(trustDir);
        const genKey = `${request.library_id}:${request.old_generation}`;
        const entry = ledger.generation_claims[genKey];
        if (
          !entry ||
          entry.claim_id !== request.claim_id ||
          entry.recovery_id !== request.recovery_id ||
          entry.freeze_id !== request.freeze_id ||
          entry.library_id !== request.library_id ||
          entry.old_generation !== request.old_generation ||
          entry.new_generation !== request.new_generation ||
          entry.destination_dir !== request.destination_dir ||
          entry.destination_identity !== request.destination_identity ||
          entry.target_checkpoint_digest !== request.target_checkpoint_digest ||
          !sameRotatedEpochs(entry.rotated_epochs, request.rotated_epochs)
        ) {
          fail('claim_conflict', 409);
        }
        if (entry.status === 'published') {
          if (!entry.publish_receipt_digest) fail('missing_publish_receipt', 409);
          return {
            ok: true,
            idempotent: true,
            publish_receipt_id: entry.publish_receipt_id,
            publish_receipt_digest: entry.publish_receipt_digest,
          };
        }

        const expectedOperation = {
          phase: 'ack',
          recovery_id: request.recovery_id,
          freeze_id: request.freeze_id,
          claim_id: request.claim_id,
        };
        const expectedPublish = {
          library_id: request.library_id,
          old_generation: request.old_generation,
          new_generation: request.new_generation,
          destination_dir: request.destination_dir,
          destination_identity: request.destination_identity,
          target_checkpoint_digest: request.target_checkpoint_digest,
          rotated_epochs: request.rotated_epochs,
        };

        let signedReceipt;
        let challengeNonce;
        let challengeId = null;

        if (hasInProcessPublish) {
          challengeNonce = uid();
          challengeId = `pubc-${uid()}`;
          signedReceipt = inProcessHandlers.confirmPublish({
            challenge_id: challengeId,
            challenge_nonce: challengeNonce,
            now: nowMs,
            operation: expectedOperation,
            publish: expectedPublish,
            pinned,
          });
        } else {
          const challengePath = publishChallengeFile(trustDir);
          const responsePath = publishReceiptFile(trustDir);
          const target = {
            ...expectedOperation,
            ...expectedPublish,
            adapter_kind: pinned.adapter_kind,
            host_id: pinned.host_id,
            key_id: pinned.key_id,
          };
          const chStat = lstatOrNull(challengePath);
          if (!chStat) {
            writeNewPublishChallenge(pinned, request, nowMs);
          }
          const pending = validatePendingPublishChallenge(
            parseProject(readPinnedFileBytes(challengePath, pinned.trustRootReal, 'host_response_required', 409)),
          );
          if (ledger.consumed_challenges[pending.challenge_nonce]) {
            unlinkIfExists(challengePath);
            unlinkIfExists(responsePath);
            fail('invalid_publish_nonce', 403);
          }
          if (!samePublishChallengeTarget(pending, target)) {
            writeNewPublishChallenge(pinned, request, nowMs);
          }
          const effectiveExpiresAt = Math.min(pending.expires_at, pending.issued_at + MAX_CLOCK_SKEW_MS);
          if (nowMs > effectiveExpiresAt || pending.issued_at > nowMs + MAX_CLOCK_SKEW_MS) {
            const hasResp = Boolean(lstatOrNull(responsePath));
            unlinkIfExists(challengePath);
            unlinkIfExists(responsePath);
            if (hasResp) fail('stale_publish_receipt', 403);
            writeNewPublishChallenge(pinned, request, nowMs, { expired_previous_challenge: true });
          }

          const respStat = lstatOrNull(responsePath);
          if (!respStat) {
            failWithDetails('host_response_required', 409, {
              challenge_kind: 'publish',
              challenge_path: challengePath,
              response_path: responsePath,
              challenge_id: pending.challenge_id,
              challenge_nonce: pending.challenge_nonce,
              phase: 'ack',
              recovery_id: request.recovery_id,
              claim_id: request.claim_id,
              expires_at: pending.expires_at,
            });
          }

          challengeNonce = pending.challenge_nonce;
          challengeId = pending.challenge_id;
          signedReceipt = parseProject(
            readPinnedFileBytes(responsePath, pinned.trustRootReal, 'host_response_required', 409),
          );
        }

        try {
          validatePublishReceiptStructure(
            signedReceipt,
            pinned.adapter_kind,
            challengeNonce,
            nowMs,
            expectedOperation,
            expectedPublish,
          );
        } catch (err) {
          if (!hasInProcessPublish && (err?.code === 'stale_publish_receipt' || err?.message === 'stale_publish_receipt')) {
            const next = issuePendingPublishChallenge(pinned, request, nowMs);
            failWithDetails('stale_publish_receipt', 403, {
              challenge_kind: 'publish',
              challenge_path: next.challengePath,
              response_path: next.responsePath,
              challenge_id: next.challenge.challenge_id,
              challenge_nonce: next.challenge.challenge_nonce,
              phase: 'ack',
              recovery_id: request.recovery_id,
              claim_id: request.claim_id,
              expires_at: next.challenge.expires_at,
              rotated_challenge: true,
            });
          }
          throw err;
        }
        verifySignedEnvelope(signedReceipt, {
          publicKeyPem: pinned.publicKeyPem,
          key_id: pinned.key_id,
          expectedSchema: HOST_PUBLISH_RECEIPT_SCHEMA,
        });
        if (signedReceipt.issuer.host_id !== pinned.host_id) fail('invalid_proof_signature', 403);
        if (ledger.consumed_challenges[challengeNonce]) fail('invalid_publish_nonce', 403);
        if (
          ledger.consumed_receipts[signedReceipt.receipt_id] ||
          ledger.consumed_receipts[`digest:${signedReceipt.payload_digest}`]
        ) {
          fail('publish_receipt_replayed', 409);
        }

        ledger.consumed_challenges[challengeNonce] = {
          kind: 'publish',
          challenge_id: challengeId,
          phase: 'ack',
          recovery_id: request.recovery_id,
          claim_id: request.claim_id,
          consumed_at: nowMs,
        };
        const receiptRecord = {
          receipt_id: signedReceipt.receipt_id,
          payload_digest: signedReceipt.payload_digest,
          recovery_id: request.recovery_id,
          claim_id: request.claim_id,
          confirmed_at: signedReceipt.confirmed_at,
        };
        ledger.consumed_receipts[signedReceipt.receipt_id] = receiptRecord;
        ledger.consumed_receipts[`digest:${signedReceipt.payload_digest}`] = receiptRecord;

        entry.status = 'published';
        entry.published_at = signedReceipt.confirmed_at;
        entry.publish_receipt_id = signedReceipt.receipt_id;
        entry.publish_receipt_digest = signedReceipt.payload_digest;
        ledger.consumed_proofs[entry.proof_id] = entry;
        ledger.consumed_proofs[`digest:${entry.proof_digest}`] = entry;
        ledger.destination_claims[`${entry.destination_dir}|${entry.destination_identity}`] = entry;

        const prev = ledger.completed_cutovers[request.library_id] || { retired_generations: [] };
        const retired = new Set(prev.retired_generations);
        retired.add(request.old_generation);
        ledger.completed_cutovers[request.library_id] = {
          active_generation: request.new_generation,
          active_checkpoint_digest: request.target_checkpoint_digest,
          rotated_epochs: request.rotated_epochs,
          last_recovery_id: request.recovery_id,
          publish_receipt_id: signedReceipt.receipt_id,
          publish_receipt_digest: signedReceipt.payload_digest,
          retired_generations: [...retired],
          updated_at: signedReceipt.confirmed_at,
        };
        saveClaims(trustDir, ledger);

        if (!hasInProcessPublish) {
          unlinkIfExists(publishChallengeFile(trustDir));
          unlinkIfExists(publishReceiptFile(trustDir));
        } else {
          inProcessHandlers.afterPublishVerified?.(request, signedReceipt);
        }

        return {
          ok: true,
          idempotent: false,
          publish_receipt_id: signedReceipt.receipt_id,
          publish_receipt_digest: signedReceipt.payload_digest,
        };
      });
    },
  };

  if (!hasInProcessHighWater) {
    adapter.prepareHighWaterChallenge = function prepareHighWaterChallenge(context) {
      return withClaimLock(trustDir, () => {
        const pinned = loadPinnedTrust(trustDir, expectedTrust);
        const nowMs = context.now ?? nowTimestamp(now);
        const ledger = loadClaims(trustDir);
        assertNotRetired(ledger, context.library_id, context.generation);

        const challengePath = highWaterChallengeFile(trustDir);
        const responsePath = highWaterResponseFile(trustDir);
        const target = {
          phase: context.phase,
          recovery_id: identifier(context.recovery_id, 'recovery_id'),
          freeze_id: identifier(context.freeze_id, 'freeze_id'),
          library_id: identifier(context.library_id, 'library_id'),
          generation: identifier(context.generation, 'generation'),
          freeze_checkpoint_digest: context.freeze_checkpoint_digest !== undefined && context.freeze_checkpoint_digest !== null
            ? checksum(context.freeze_checkpoint_digest)
            : null,
          adapter_kind: pinned.adapter_kind,
          host_id: pinned.host_id,
          key_id: pinned.key_id,
        };

        const chStat = lstatOrNull(challengePath);
        if (!chStat) {
          writeNewHighWaterChallenge(pinned, context, nowMs);
        }
        const pending = validatePendingHighWaterChallenge(
          parseProject(readPinnedFileBytes(challengePath, pinned.trustRootReal, 'host_response_required', 409)),
        );
        if (ledger.consumed_challenges[pending.challenge_nonce]) {
          unlinkIfExists(challengePath);
          unlinkIfExists(responsePath);
          fail('invalid_high_water_nonce', 403);
        }
        if (!sameHighWaterChallengeTarget(pending, target)) {
          writeNewHighWaterChallenge(pinned, context, nowMs);
        }
        const effectiveExpiresAt = Math.min(pending.expires_at, pending.issued_at + MAX_CLOCK_SKEW_MS);
        if (nowMs > effectiveExpiresAt || pending.issued_at > nowMs + MAX_CLOCK_SKEW_MS) {
          const hasResp = Boolean(lstatOrNull(responsePath));
          unlinkIfExists(challengePath);
          unlinkIfExists(responsePath);
          if (hasResp) fail('stale_high_water', 403);
          writeNewHighWaterChallenge(pinned, { ...context, challenge_nonce: undefined }, nowMs, {
            expired_previous_challenge: true,
          });
        }
        if (!lstatOrNull(responsePath)) {
          failWithDetails('host_response_required', 409, {
            challenge_kind: 'high_water',
            challenge_path: challengePath,
            response_path: responsePath,
            challenge_id: pending.challenge_id,
            challenge_nonce: pending.challenge_nonce,
            phase: pending.operation.phase,
            recovery_id: pending.operation.recovery_id,
            expires_at: pending.expires_at,
          });
        }
        return pending.challenge_nonce;
      });
    };
  }

  return adapter;
}

export function createFileHostAdapter({
  trustDir,
  publicKeyPem,
  key_id,
  host_id,
  kind,
  now,
  challengeTtlMs = DEFAULT_CHALLENGE_TTL_MS,
} = {}) {
  return createPinnedTrustAdapter({
    trustDir,
    publicKeyPem,
    key_id,
    host_id,
    kind,
    now,
    challengeTtlMs,
  });
}

// ── Synthetic Test Host Authority (testing only, never touches real host) ──

export function createSyntheticHostAdapter({
  trustDir,
  host_id = 'synthetic-host-1',
  keyPair = generateSyntheticHostKeyPair(),
  kind = 'synthetic-test-host',
  highWater = null,
  now,
} = {}) {
  if (!trustDir || typeof trustDir !== 'string' || !trustDir.trim()) fail('invalid_host_adapter', 400);
  const adapterKind = identifier(kind, 'adapter_kind');
  if (FORBIDDEN_ADAPTER_KINDS.has(adapterKind.toLowerCase())) fail('invalid_host_adapter', 403);
  const hostId = identifier(host_id, 'host_id');
  const keyId = identifier(keyPair.key_id, 'key_id');
  const keySha256 = computePublicKeyDigest(keyPair.publicKeyPem);

  fs.mkdirSync(trustDir, { recursive: true, mode: 0o700 });
  atomicWriteTextSync(trustPublicKeyFile(trustDir), keyPair.publicKeyPem, { mode: 0o600 });
  atomicWriteTextSync(
    trustConfigFile(trustDir),
    JSON.stringify(
      {
        schema: HOST_TRUST_SCHEMA,
        adapter_kind: adapterKind,
        host_id: hostId,
        key_id: keyId,
        public_key_sha256: keySha256,
      },
      null,
      2,
    ) + '\n',
    { mode: 0o600 },
  );

  let version = 0;
  let currentSnapshot = null;

  const setHighWater = input => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('invalid_high_water', 400);
    const nowMs = nowTimestamp(now);
    version = number(input.high_water_version ?? version + 1, 1);
    currentSnapshot = {
      schema: HOST_HIGH_WATER_SCHEMA,
      high_water_version: version,
      updated_at: input.updated_at ?? nowMs,
      expires_at: input.expires_at === undefined ? nowMs + DEFAULT_PROOF_TTL_MS : input.expires_at,
      issuer: { adapter_kind: adapterKind, host_id: hostId, key_id: keyId },
      library: {
        library_id: input.library.library_id,
        generation: input.library.generation,
        checkpoint_digest: input.library.checkpoint_digest ?? null,
      },
      local_state: input.local_state ?? {
        writers_stopped: true,
        outbox_drained: true,
        pending_outbox_count: 0,
        active_writers: 0,
      },
      bindings: input.bindings,
    };
    return currentSnapshot;
  };

  if (highWater) setHighWater(highWater);

  const adapter = createPinnedTrustAdapter({
    trustDir,
    publicKeyPem: keyPair.publicKeyPem,
    key_id: keyId,
    host_id: hostId,
    kind: adapterKind,
    now,
    inProcessHandlers: {
      respondHighWater(context) {
        if (!currentSnapshot) fail('missing_high_water', 400);
        const nowMs = context.now ?? nowTimestamp(now);
        const payload = {
          schema: HOST_HIGH_WATER_SCHEMA,
          high_water_version: currentSnapshot.high_water_version,
          updated_at: currentSnapshot.updated_at,
          expires_at: currentSnapshot.expires_at,
          checked_at: nowMs,
          challenge_nonce: context.challenge_nonce,
          operation: {
            phase: context.phase,
            recovery_id: context.recovery_id,
            freeze_id: context.freeze_id,
          },
          issuer: { adapter_kind: adapterKind, host_id: hostId, key_id: keyId },
          library: {
            library_id: currentSnapshot.library.library_id,
            generation: currentSnapshot.library.generation,
            checkpoint_digest:
              currentSnapshot.library.checkpoint_digest ?? context.freeze_checkpoint_digest ?? null,
          },
          local_state: currentSnapshot.local_state,
          bindings: currentSnapshot.bindings,
        };
        return signSyntheticHighWater(payload, {
          privateKeyPem: keyPair.privateKeyPem,
          key_id: keyId,
        });
      },
      confirmPublish(challenge) {
        const nowMs = challenge.now ?? nowTimestamp(now);
        const payload = {
          schema: HOST_PUBLISH_RECEIPT_SCHEMA,
          receipt_id: `pub-${uid()}`,
          challenge_nonce: challenge.challenge_nonce,
          confirmed_at: nowMs,
          expires_at: nowMs + DEFAULT_PROOF_TTL_MS,
          operation: challenge.operation,
          issuer: { adapter_kind: adapterKind, host_id: hostId, key_id: keyId },
          publish: challenge.publish,
        };
        return signSyntheticPublishReceipt(payload, {
          privateKeyPem: keyPair.privateKeyPem,
          key_id: keyId,
        });
      },
      afterPublishVerified(receipt) {
        if (!currentSnapshot) return;
        const updatedBindings = currentSnapshot.bindings.map(b => ({
          ...b,
          generation: receipt.new_generation,
          epoch: receipt.rotated_epochs[b.binding_id] ?? b.epoch,
        }));
        setHighWater({
          library: {
            library_id: receipt.library_id,
            generation: receipt.new_generation,
            checkpoint_digest: receipt.target_checkpoint_digest,
          },
          local_state: currentSnapshot.local_state,
          bindings: updatedBindings,
        });
      },
    },
  });

  function issueProof(challenge, overrides = {}) {
    if (!currentSnapshot) fail('missing_high_water', 400);
    const nowMs = nowTimestamp(now);
    const payload = {
      schema: HOST_PROOF_SCHEMA,
      proof_id: overrides.proof_id ?? `proof-${uid()}`,
      recovery_id: overrides.recovery_id ?? challenge.recovery_id,
      freeze_id: overrides.freeze_id ?? challenge.freeze_id,
      issued_at: overrides.issued_at ?? nowMs,
      expires_at: overrides.expires_at ?? nowMs + DEFAULT_PROOF_TTL_MS,
      issuer: overrides.issuer ?? { adapter_kind: adapterKind, host_id: hostId, key_id: keyId },
      library: overrides.library ?? {
        library_id: challenge.library_id,
        generation: challenge.generation,
        freeze_checkpoint_digest: challenge.freeze_checkpoint_digest,
        event_seq: challenge.event_seq,
        event_chain: challenge.event_chain,
      },
      local_state: overrides.local_state ?? currentSnapshot.local_state,
      bindings: overrides.bindings ?? currentSnapshot.bindings,
    };
    return signSyntheticHostProof(payload, {
      privateKeyPem: keyPair.privateKeyPem,
      key_id: keyId,
    });
  }

  return {
    adapter,
    keyPair,
    trustDir: real(trustDir),
    setHighWater,
    getHighWater: () => currentSnapshot,
    issueProof,
    readClaims: () => loadClaims(trustDir),
    signHighWater: payload => signSyntheticHighWater(payload, {
      privateKeyPem: keyPair.privateKeyPem,
      key_id: keyId,
    }),
    signPublishReceipt: payload => signSyntheticPublishReceipt(payload, {
      privateKeyPem: keyPair.privateKeyPem,
      key_id: keyId,
    }),
  };
}
