#!/usr/bin/env node
// Offline synthetic-host PM-J1 joint recovery acceptance harness.
// Copies only registered prime.sqlite + project-checkpoint.json into a new scratch child;
// never writes source/input, never uses network/daemons, emits only aggregate counts/codes.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CoreStore, digest, uid } from '../src/core-store.mjs';
import { snapshot } from '../src/core-recovery.mjs';
import { rotateProject } from '../src/project-registry.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_RECOVERY = path.join(REPO, 'scripts', 'project-recovery.mjs');
const CLI_TIMEOUT_MS = 90_000;
const SAFE_CODE = /^[a-z][a-z0-9_]{1,48}$/;
const KIND = 'synthetic-test-host';
const HOST_ID = 'synth-joint-host';
const VALID_RIGHTS = new Set(['read', 'learn', 'archive', 'restrict', 'transfer']);
const ENV_KEYS = ['PLUGIN_DATA', 'HOME', 'USERPROFILE', 'AGY_PRIME_MEMORY_CONFIG', 'DSH_HOME'];
const DAEMON_FILES = [
  'agy-prime-memory-daemon.json',
  'agy-prime-memory-daemon.lock',
  'prime-host.json',
];
const NON_J1_SQL = [
  ['records', 'SELECT id,owner,key,revision,state,content,type,workspace,policy,attributes,starts,expires,created,updated FROM records ORDER BY id'],
  ['sessions', 'SELECT sid,source,session,workspace,title FROM sessions ORDER BY sid'],
  ['turns', 'SELECT id,sid,n,role,content,stamp,fingerprint,parent,interaction,epoch FROM turns ORDER BY id'],
  ['evidence', 'SELECT record,turn,blocked FROM evidence ORDER BY record,turn'],
  ['guards', 'SELECT owner,key,revision FROM guards ORDER BY owner,key'],
  ['receipts', 'SELECT generation,source,operation,key,fingerprint,result FROM receipts ORDER BY generation,source,operation'],
  ['quarantine', 'SELECT kind,ref,reason FROM quarantine ORDER BY kind,ref'],
  ['legacy_keys', 'SELECT owner,hash,local_key,revision FROM legacy_keys ORDER BY owner,hash'],
  ['legacy_rows', 'SELECT record,baseline,checksum,restricted FROM legacy_rows ORDER BY record'],
  ['legacy_orphans', 'SELECT ref,payload,checksum FROM legacy_orphans ORDER BY ref'],
  ['legacy_sessions', 'SELECT sid,original_path FROM legacy_sessions ORDER BY sid'],
  ['legacy_history_quarantine', 'SELECT ref,source,session,workspace,original_workspace,turn_index,role,timestamp,content_sha256,reason,payload,checksum FROM legacy_history_quarantine ORDER BY ref'],
  ['history_provenance', 'SELECT turn_id,origin_kind FROM history_provenance ORDER BY turn_id'],
];
const J1_IMMUT_SQL = [
  ['j1_operations', 'SELECT scope,op,kind,hash,grant_id,result FROM j1_operations ORDER BY scope,op'],
  ['j1_history', 'SELECT scope,session,interaction,n,role,ref,content FROM j1_history ORDER BY scope,session,n'],
  ['j1_transfers', 'SELECT scope,id,state FROM j1_transfers ORDER BY scope,id'],
];

function fail(code) {
  const safe = SAFE_CODE.test(code) ? code : 'joint_rehearsal_failed';
  const err = new Error(safe);
  err.safeCode = safe;
  throw err;
}

function errCode(err) {
  return [err?.safeCode, err?.code, err?.message].find(v => typeof v === 'string' && SAFE_CODE.test(v))
    || 'joint_rehearsal_failed';
}

const real = p => { try { return fs.realpathSync.native(path.resolve(p)); } catch { return null; } };
const lstat = p => { try { return fs.lstatSync(path.resolve(p)); } catch { return null; } };

function norm(p) {
  let s = String(p || '');
  if (process.platform === 'win32') {
    s = s.startsWith('\\\\?\\UNC\\') ? '\\\\' + s.slice(8) : s.replace(/^\\\\\?\\/, '');
  }
  const r = path.parse(s).root;
  while (s.length > r.length && (s.endsWith(path.sep) || s.endsWith('/'))) s = s.slice(0, -1);
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function inside(child, parent, strict = false) {
  const a = norm(child);
  const b = norm(parent);
  if (a === b) return !strict;
  return a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

function canOpen(dir) {
  try {
    const db = new CoreStore(dir);
    db.close();
    return true;
  } catch {
    return false;
  }
}

function hasOpenSidecars(dir) {
  return fs.readdirSync(dir).some(
    n => /(?:-wal|-shm|-journal|\.lock)$/i.test(n) || DAEMON_FILES.includes(n.toLowerCase()),
  );
}

function hashRows(db, sql) {
  const h = createHash('sha256');
  let count = 0;
  for (const row of db.db.prepare(sql).iterate()) {
    h.update(JSON.stringify(row) + '\n');
    count++;
  }
  return { count, sha256: h.digest('hex') };
}

function shaFile(filePath) {
  const h = createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(65536);
  try {
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) {
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

function assertNoSymlinkChild(target, stopReal, code) {
  let cur = path.resolve(target);
  for (let i = 0; i < 64; i++) {
    const st = lstat(cur);
    const r = st ? real(cur) : null;
    if (!st || !r) fail(code);
    if (st.isSymbolicLink()) fail('symlink_forbidden');
    if (norm(r) === norm(stopReal)) return;
    if (!inside(r, stopReal, true) || path.dirname(cur) === cur) fail(code);
    cur = path.dirname(cur);
  }
  fail(code);
}

function validateAndCopy(scratchArg, regArg) {
  if (!scratchArg?.trim() || !regArg?.trim()) fail('usage_invalid');
  const repoReal = real(REPO);
  const sSt = lstat(scratchArg);
  const scratchReal = sSt?.isDirectory() && !sSt.isSymbolicLink() ? real(scratchArg) : null;
  if (!repoReal || !scratchReal || inside(scratchReal, repoReal) || inside(repoReal, scratchReal)) {
    fail('invalid_scratch_root');
  }

  const markerPath = path.join(scratchReal, 'pm-j1-lab.json');
  const inputDir = path.join(scratchReal, 'input');
  const inputDb = path.join(inputDir, 'prime.sqlite');
  for (const [p, isDir, c] of [
    [markerPath, false, 'invalid_lab_marker'],
    [inputDir, true, 'invalid_input_dir'],
    [inputDb, false, 'invalid_input_sqlite'],
  ]) {
    const st = lstat(p);
    if (!st || st.isSymbolicLink() || (isDir ? !st.isDirectory() : !st.isFile())) fail(c);
  }

  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    fail('invalid_lab_marker');
  }
  if (!marker || marker.isolated !== true || typeof marker.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(marker.sha256)) {
    fail('invalid_lab_marker');
  }
  const inputSha = shaFile(inputDb);
  if (inputSha !== marker.sha256) fail('marker_sha256_mismatch');

  assertNoSymlinkChild(regArg, scratchReal, 'registered_dir_outside_scratch');
  const regReal = real(regArg);
  if (!lstat(regArg)?.isDirectory() || !regReal || !inside(regReal, scratchReal, true) || inside(regReal, inputDir)) {
    fail('invalid_registered_dir');
  }

  let regDbDir = regReal;
  if (!lstat(path.join(regReal, 'prime.sqlite')) && lstat(path.join(regReal, 'db'))?.isDirectory()) {
    assertNoSymlinkChild(path.join(regReal, 'db'), scratchReal, 'invalid_registered_dir');
    regDbDir = real(path.join(regReal, 'db'));
  }

  const srcDb = path.join(regDbDir, 'prime.sqlite');
  const srcCp = path.join(regDbDir, 'project-checkpoint.json');
  for (const [p, c] of [[srcDb, 'missing_registered_db'], [srcCp, 'missing_checkpoint']]) {
    const st = lstat(p);
    if (!st || st.isSymbolicLink() || !st.isFile() || !inside(real(p), regReal, true)) fail(c);
  }
  if (hasOpenSidecars(regDbDir)) fail('registered_db_not_closed');

  const srcDbSha = shaFile(srcDb);
  const srcCpSha = shaFile(srcCp);
  const workDir = path.join(scratchReal, 'joint-' + uid());
  fs.mkdirSync(workDir, { mode: 0o700 });
  const dirs = Object.fromEntries(['plugin-data', 'home', 'dsh', 'source', 'trust'].map(k => {
    const d = path.join(workDir, k);
    fs.mkdirSync(d, { mode: 0o700 });
    return [k, d];
  }));

  fs.copyFileSync(srcDb, path.join(dirs.source, 'prime.sqlite'), fs.constants.COPYFILE_EXCL);
  fs.copyFileSync(srcCp, path.join(dirs.source, 'project-checkpoint.json'), fs.constants.COPYFILE_EXCL);

  const cfgPath = path.join(workDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    kernel: 'independent',
    memoryDir: dirs.source,
    daemon: { host: '127.0.0.1', port: 0 },
    distill: { enabled: true, modelEnabled: false },
    embedding: { allowLocalModels: false, remote: { enabled: false } },
    soul: { enabled: false },
  }), { flag: 'wx', mode: 0o600 });

  const env = {
    PLUGIN_DATA: dirs['plugin-data'],
    HOME: dirs.home,
    USERPROFILE: dirs.home,
    AGY_PRIME_MEMORY_CONFIG: cfgPath,
    DSH_HOME: dirs.dsh,
  };
  const verifySources = () => shaFile(inputDb) === inputSha
    && shaFile(srcDb) === srcDbSha
    && shaFile(srcCp) === srcCpSha
    && !hasOpenSidecars(regDbDir);

  return {
    workDir,
    sourceDir: dirs.source,
    trustDir: dirs.trust,
    pluginData: dirs['plugin-data'],
    env,
    verifySources,
  };
}

function captureState(db, computeWithdrawalDigest) {
  const identity = db.identity();
  const nonJ1 = Object.fromEntries(NON_J1_SQL.map(([t, sql]) => [t, hashRows(db, sql)]));
  const j1Immut = Object.fromEntries(J1_IMMUT_SQL.map(([t, sql]) => [t, hashRows(db, sql)]));
  const bindings = [];
  const proofBindings = [];

  for (const row of db.all('SELECT id,state,grant_id,token_hash,rights FROM j1_scopes ORDER BY id')) {
    const s = JSON.parse(row.state);
    const b = s.binding;
    const items = db.all('SELECT item FROM j1_entries WHERE scope=? ORDER BY ref', row.id)
      .map(r => JSON.parse(r.item));
    const wd = computeWithdrawalDigest(items);
    const transfers = db.all('SELECT state FROM j1_transfers WHERE scope=? ORDER BY rowid ASC', row.id)
      .map(r => JSON.parse(r.state));
    const tx = transfers.at(-1) || null;
    const effOwner = s.paused ? 'off' : s.owner;

    bindings.push({
      id: row.id,
      libraryId: b.library_id,
      epoch: b.epoch,
      generation: b.generation,
      grantId: row.grant_id,
      tokenHash: row.token_hash,
      rightsCount: JSON.parse(row.rights).length,
      entriesCount: items.length,
      entriesSha: digest(JSON.stringify(items)),
      retiredClean: items.every(it => it.state !== 'retired' || (!('value' in it) && !('value_digest' in it))),
      withdrawalCount: wd.withdrawal_count,
      withdrawalDigest: wd.withdrawal_digest,
      withdrawalsSha: digest(JSON.stringify(wd.withdrawals)),
      status: JSON.stringify({
        owner: effOwner,
        base_owner: s.owner,
        paused: Boolean(s.paused),
        rev: s.revision,
        isolated: s.isolated,
        pending: s.pending.length,
        unresolved: Boolean(s.unresolved),
        rd: s.restriction_digest ?? null,
        rr: s.restriction_revision ?? null,
        tx: s.transfer ?? null,
        controller: s.controller,
        permissions: s.permissions,
      }),
    });

    proofBindings.push({
      binding_id: row.id,
      library_id: identity.library_id,
      generation: identity.generation,
      source_id: b.source_id,
      profile_id: b.profile_id,
      workspace_id: b.workspace_id,
      controller_id: s.controller,
      scope_revision: s.revision,
      epoch: b.epoch,
      owner: effOwner,
      base_owner: s.owner,
      paused: Boolean(s.paused),
      restrictions: {
        pending_count: s.pending.length,
        restriction_digest: s.restriction_digest ?? null,
        restriction_revision: s.restriction_revision ?? null,
        unresolved: Boolean(s.unresolved),
        withdrawal_count: wd.withdrawal_count,
        withdrawal_digest: wd.withdrawal_digest,
        withdrawals: wd.withdrawals,
      },
      document: s.owner === 'host'
        ? {
          present: true,
          version: tx?.decision?.target_revision || tx?.target_revision || ('doc-' + s.revision),
          digest: digest(JSON.stringify(items)),
        }
        : { present: false, version: null, digest: null },
      transfer: {
        active_transfer_id: s.transfer ?? null,
        last_transfer_id: tx?.transfer_id ?? null,
        last_transfer_step: tx?.step ?? null,
        last_transfer_decision: tx?.decision ?? null,
      },
      local_stop: {
        writers_stopped: true,
        outbox_drained: true,
        pending_outbox_count: 0,
      },
    });
  }

  return {
    ...identity,
    epoch: db.meta('epoch'),
    checkpointDigest: digest(db.meta('project_checkpoint')),
    grants: db.one('SELECT count(*) AS n FROM grants').n,
    nonJ1,
    j1Immut,
    bindings,
    proofBindings,
  };
}

function eqMap(a, b) {
  return Object.keys(a).every(t => a[t].count === b[t].count && a[t].sha256 === b[t].sha256);
}

function findRotatableScope(db) {
  for (const row of db.all('SELECT id, state, rights FROM j1_scopes ORDER BY id')) {
    const s = JSON.parse(row.state);
    const rights = JSON.parse(row.rights);
    if (
      !s.paused &&
      s.transfer === null &&
      (!Array.isArray(s.pending) || s.pending.length === 0) &&
      !s.unresolved &&
      typeof s.controller === 'string' &&
      s.controller.length > 0 &&
      Array.isArray(rights) &&
      rights.length > 0 &&
      new Set(rights).size === rights.length &&
      rights.every(k => VALID_RIGHTS.has(k))
    ) {
      return { id: row.id, controller: s.controller, rights };
    }
  }
  return null;
}

function statusWithoutRev(statusJson) {
  const parsed = JSON.parse(statusJson);
  delete parsed.rev;
  return JSON.stringify(parsed);
}

function runCliSignedVerify({ jr, lay, snapDir, proof, proofPath, freeze, kp, localState, proofBindings }) {
  const cliArgs = ['--no-warnings', CLI_RECOVERY, 'verify', lay.sourceDir, snapDir, proofPath, lay.trustDir];
  const execOpts = {
    cwd: REPO,
    env: { ...process.env, ...lay.env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    encoding: 'utf8',
    timeout: CLI_TIMEOUT_MS,
  };

  let challengeInfo = null;
  try {
    execFileSync(process.execPath, cliArgs, execOpts);
  } catch (err) {
    if (!err || typeof err.status !== 'number' || err.status === 0) {
      fail('cli_verify_exec_failed');
    }
    try {
      challengeInfo = JSON.parse(String(err.stderr || '').trim());
    } catch {
      fail('cli_verify_challenge_invalid');
    }
  }
  if (
    !challengeInfo ||
    challengeInfo.error !== 'host_response_required' ||
    challengeInfo.challenge_kind !== 'high_water' ||
    challengeInfo.phase !== 'verify' ||
    challengeInfo.recovery_id !== freeze.recovery_id ||
    typeof challengeInfo.challenge_path !== 'string' ||
    typeof challengeInfo.response_path !== 'string'
  ) {
    fail('cli_verify_challenge_required');
  }
  if (
    !inside(challengeInfo.challenge_path, lay.trustDir, true) ||
    !inside(challengeInfo.response_path, lay.trustDir, true)
  ) {
    fail('cli_verify_untrusted_path');
  }
  const chStat = lstat(challengeInfo.challenge_path);
  if (!chStat || chStat.isSymbolicLink() || !chStat.isFile()) {
    fail('cli_verify_challenge_missing');
  }

  let ch;
  try {
    ch = JSON.parse(fs.readFileSync(challengeInfo.challenge_path, 'utf8'));
  } catch {
    fail('cli_verify_challenge_invalid');
  }
  const nowMs = Date.now();
  const signedHw = jr.signSyntheticHighWater(
    {
      schema: jr.HOST_HIGH_WATER_SCHEMA,
      high_water_version: 1,
      updated_at: nowMs,
      expires_at: nowMs + 300_000,
      checked_at: nowMs,
      challenge_nonce: ch.challenge_nonce,
      operation: ch.operation,
      issuer: { adapter_kind: KIND, host_id: HOST_ID, key_id: kp.key_id },
      library: {
        library_id: ch.library.library_id,
        generation: ch.library.generation,
        checkpoint_digest: ch.library.freeze_checkpoint_digest,
      },
      local_state: localState,
      bindings: proofBindings,
    },
    kp,
  );
  fs.writeFileSync(challengeInfo.response_path, JSON.stringify(signedHw), { mode: 0o600 });

  let verified;
  try {
    const out = execFileSync(process.execPath, cliArgs, execOpts);
    verified = JSON.parse(String(out || '').trim());
  } catch {
    fail('cli_verify_failed');
  }
  if (
    !verified?.ok ||
    verified.recovery_id !== freeze.recovery_id ||
    verified.freeze_id !== freeze.freeze_id ||
    verified.tail_events !== 0 ||
    verified.proof_digest !== proof.payload_digest ||
    fs.existsSync(challengeInfo.challenge_path) ||
    fs.existsSync(challengeInfo.response_path)
  ) {
    fail('cli_verify_mismatch');
  }
  return true;
}

async function run(scratchArg, regArg) {
  const lay = validateAndCopy(scratchArg, regArg);
  const savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  for (const k of ENV_KEYS) process.env[k] = lay.env[k];
  try {
    let jr;
    try {
      jr = await import('../src/project-recovery.mjs');
    } catch {
      fail('project_recovery_module_missing');
    }

    const initDb = new CoreStore(lay.sourceDir, { maintenance: true, projectBackup: true });
    try {
      if (
        initDb.one('PRAGMA user_version').user_version !== 2 ||
        initDb.one('PRAGMA integrity_check').integrity_check !== 'ok' ||
        initDb.meta('state') !== 'open' ||
        initDb.one('SELECT count(*) AS n FROM j1_scopes').n < 1 ||
        initDb.one('SELECT count(*) AS n FROM jobs').n !== 0
      ) {
        fail('invalid_registered_v2_db');
      }
      initDb.tx(() => initDb.set('directory', initDb.dir));
    } finally {
      initDb.close();
    }

    const snap1 = path.join(lay.workDir, 'snap-1');
    const snap2 = path.join(lay.workDir, 'snap-2');
    const abortedDest = path.join(lay.workDir, 'dest-aborted');
    const destDir = path.join(lay.workDir, 'dest-final');

    let pre1;
    const db1 = new CoreStore(lay.sourceDir);
    try {
      pre1 = captureState(db1, jr.computeWithdrawalDigest);
      snapshot(db1, snap1);
    } finally {
      db1.close();
    }

    const kp = jr.generateSyntheticHostKeyPair('synth-k1');
    const localState = {
      writers_stopped: true,
      outbox_drained: true,
      pending_outbox_count: 0,
      active_writers: 0,
    };
    const host = jr.createSyntheticHostAdapter({
      trustDir: lay.trustDir,
      host_id: HOST_ID,
      keyPair: kp,
      kind: KIND,
    });

    const syncHighWaterAndProof = (freeze, state, proofId) => {
      host.setHighWater({
        library: {
          library_id: freeze.library_id,
          generation: freeze.generation,
          checkpoint_digest: freeze.pre_freeze_checkpoint_digest,
        },
        local_state: localState,
        bindings: state.proofBindings,
      });
      const proof = host.issueProof(freeze, { proof_id: proofId });
      const proofPath = path.join(lay.trustDir, proofId + '.json');
      fs.writeFileSync(proofPath, JSON.stringify(proof), { flag: 'wx', mode: 0o600 });
      return { proof, proofPath };
    };

    // Phase 1: Freeze -> CLI signed Verify -> Verify -> Stage -> Pre-decision Abort.
    const f1 = jr.freezeJointRecovery(lay.sourceDir);
    const p1 = syncHighWaterAndProof(f1, pre1, 'proof-abort');
    const cliVerifyOk = runCliSignedVerify({
      jr,
      lay,
      snapDir: snap1,
      proof: p1.proof,
      proofPath: p1.proofPath,
      freeze: f1,
      kp,
      localState,
      proofBindings: pre1.proofBindings,
    });
    const v1 = await jr.verifyJointRecovery({
      sourceDir: lay.sourceDir,
      snapshotDir: snap1,
      hostProof: p1.proof,
      hostAdapter: host.adapter,
      proofPath: p1.proofPath,
    });
    const s1 = await jr.stageJointRecovery({
      sourceDir: lay.sourceDir,
      snapshotDir: snap1,
      destinationDir: abortedDest,
      hostProof: p1.proof,
      hostAdapter: host.adapter,
      proofPath: p1.proofPath,
    });
    const closedWhileStaged1 = !canOpen(lay.sourceDir) && !canOpen(abortedDest);
    const a1 = jr.abortJointRecovery({
      sourceDir: lay.sourceDir,
      recoveryId: f1.recovery_id,
      destinationDir: abortedDest,
    });
    const inspAbort = jr.inspectJointRecovery({ sourceDir: lay.sourceDir, destinationDir: abortedDest });
    const abortOk = Boolean(
      f1?.ok && f1.status === 'frozen' &&
      f1.pre_freeze_checkpoint_digest === pre1.checkpointDigest &&
      v1?.ok && v1.tail_events === 0 && v1.proof_digest === p1.proof.payload_digest &&
      s1?.ok && s1.status === 'staged' && s1.quarantined_non_project_records === 0 &&
      closedWhileStaged1 &&
      a1?.ok && a1.status === 'aborted' && a1.state === 'open' && a1.destination_aborted === true &&
      inspAbort?.ok &&
      inspAbort.source?.state === 'open' &&
      inspAbort.source?.recovery === null &&
      inspAbort.source?.checkpoint_valid === true &&
      inspAbort.destination?.state === 'aborted' &&
      inspAbort.destination?.recovery_target?.status === 'aborted' &&
      inspAbort.destination?.marker?.phase === 'aborted' &&
      !canOpen(abortedDest),
    );

    // Phase 2: Capture fresh post-abort snapshot -> real post-snapshot project_grant -> Freeze -> Stage -> Commit/Ack with exact crash-resume.
    let postAbort;
    let pre2;
    let rotatedScopeId = null;
    const db2 = new CoreStore(lay.sourceDir);
    try {
      postAbort = captureState(db2, jr.computeWithdrawalDigest);
      snapshot(db2, snap2);
      const rotatable = findRotatableScope(db2);
      if (rotatable) {
        // Real post-snapshot project_grant: retain same policy & owner; discard returned token without using or logging it.
        rotateProject(db2, rotatable.id, rotatable.controller, rotatable.rights);
        rotatedScopeId = rotatable.id;
        pre2 = captureState(db2, jr.computeWithdrawalDigest);
      } else {
        pre2 = postAbort;
      }
    } finally {
      db2.close();
    }
    const postAbortStateFresh = postAbort.checkpointDigest !== pre1.checkpointDigest
      && eqMap(pre1.nonJ1, postAbort.nonJ1)
      && eqMap(pre1.j1Immut, postAbort.j1Immut)
      && pre1.bindings.length === postAbort.bindings.length
      && pre1.bindings.every((b, i) => b.id === postAbort.bindings[i].id
        && b.entriesSha === postAbort.bindings[i].entriesSha
        && b.status === postAbort.bindings[i].status
        && b.withdrawalDigest === postAbort.bindings[i].withdrawalDigest);
    const expectedTailEvents = rotatedScopeId ? 1 : 0;
    const postGrantStateValid = !rotatedScopeId || (
      pre2.checkpointDigest !== postAbort.checkpointDigest
      && eqMap(postAbort.nonJ1, pre2.nonJ1)
      && eqMap(postAbort.j1Immut, pre2.j1Immut)
      && postAbort.bindings.length === pre2.bindings.length
      && postAbort.bindings.every((b, i) => {
        const next = pre2.bindings[i];
        if (b.id !== next.id || b.entriesSha !== next.entriesSha || b.withdrawalDigest !== next.withdrawalDigest) {
          return false;
        }
        if (b.id === rotatedScopeId) {
          return next.epoch !== b.epoch
            && next.grantId !== b.grantId
            && next.tokenHash !== b.tokenHash
            && next.rightsCount === b.rightsCount
            && next.status !== b.status
            && statusWithoutRev(next.status) === statusWithoutRev(b.status);
        }
        return next.epoch === b.epoch
          && next.grantId === b.grantId
          && next.tokenHash === b.tokenHash
          && next.status === b.status;
      })
    );

    const f2 = jr.freezeJointRecovery(lay.sourceDir);
    const p2 = syncHighWaterAndProof(f2, pre2, 'proof-commit');
    const v2 = await jr.verifyJointRecovery({
      sourceDir: lay.sourceDir,
      snapshotDir: snap2,
      hostProof: p2.proof,
      hostAdapter: host.adapter,
      proofPath: p2.proofPath,
    });
    const s2 = await jr.stageJointRecovery({
      sourceDir: lay.sourceDir,
      snapshotDir: snap2,
      destinationDir: destDir,
      hostProof: p2.proof,
      hostAdapter: host.adapter,
      proofPath: p2.proofPath,
    });
    const closedWhileStaged2 = !canOpen(lay.sourceDir) && !canOpen(destDir);

    const commitArgs = {
      sourceDir: lay.sourceDir,
      destinationDir: destDir,
      recoveryId: f2.recovery_id,
      hostProof: p2.proof,
      hostAdapter: host.adapter,
      proofPath: p2.proofPath,
    };
    const COMMIT_CRASH = new Error('sim_commit_crash_afterSourceCommitStart');
    let commitCrashedExact = false;
    try {
      await jr.commitJointRecovery({
        ...commitArgs,
        _testHooks: { afterSourceCommitStart() { throw COMMIT_CRASH; } },
      });
    } catch (err) {
      if (err !== COMMIT_CRASH) throw err;
      commitCrashedExact = true;
    }
    const closedAtCommitCrash = !canOpen(lay.sourceDir) && !canOpen(destDir);

    let postCommitAbortDenied = false;
    try {
      jr.abortJointRecovery({ sourceDir: lay.sourceDir, recoveryId: f2.recovery_id, destinationDir: destDir });
    } catch (err) {
      if (errCode(err) !== 'decision_final') throw err;
      postCommitAbortDenied = true;
    }

    const c2 = await jr.commitJointRecovery(commitArgs);
    const closedAfterCommit = !canOpen(lay.sourceDir) && !canOpen(destDir);
    const c2Retry = await jr.commitJointRecovery(commitArgs);

    const ackArgs = {
      sourceDir: lay.sourceDir,
      destinationDir: destDir,
      recoveryId: f2.recovery_id,
      hostAdapter: host.adapter,
    };
    const ACK_PUB_CRASH = new Error('sim_ack_crash_afterConfirmPublish');
    let ackPubCrashedExact = false;
    try {
      await jr.ackJointRecovery({
        ...ackArgs,
        _testHooks: { afterConfirmPublish() { throw ACK_PUB_CRASH; } },
      });
    } catch (err) {
      if (err !== ACK_PUB_CRASH) throw err;
      ackPubCrashedExact = true;
    }
    const closedAtAckPubCrash = !canOpen(lay.sourceDir) && !canOpen(destDir);

    const ACK_CP_CRASH = new Error('sim_ack_crash_beforeWriteTargetCheckpoint');
    let ackCpCrashedExact = false;
    try {
      await jr.ackJointRecovery({
        ...ackArgs,
        _testHooks: { beforeWriteTargetCheckpoint() { throw ACK_CP_CRASH; } },
      });
    } catch (err) {
      if (err !== ACK_CP_CRASH) throw err;
      ackCpCrashedExact = true;
    }
    const closedAtAckCpCrash = !canOpen(lay.sourceDir) && !canOpen(destDir);

    const k2 = await jr.ackJointRecovery(ackArgs);
    const k2Retry = await jr.ackJointRecovery(ackArgs);

    // Phase 3: Replay resistance, single open destination, data/J1/credential checks.
    let stageReplayDenied = false;
    try {
      await jr.stageJointRecovery({
        sourceDir: lay.sourceDir,
        snapshotDir: snap2,
        destinationDir: path.join(lay.workDir, 'dest-replay'),
        hostProof: p2.proof,
        hostAdapter: host.adapter,
        proofPath: p2.proofPath,
      });
    } catch (err) {
      if (errCode(err) !== 'library_not_frozen_for_recovery') throw err;
      stageReplayDenied = true;
    }

    let claimReplayDenied = false;
    try {
      host.adapter.claimRecovery({
        recovery_id: uid(),
        freeze_id: uid(),
        library_id: pre2.library_id,
        old_generation: pre2.generation,
        new_generation: uid(),
        proof_id: p2.proof.proof_id,
        proof_digest: p2.proof.payload_digest,
        source_checkpoint_digest: f2.freeze_checkpoint_digest,
        destination_dir: path.join(lay.workDir, 'dest-replay'),
        destination_identity: '0/0',
        target_checkpoint_digest: s2.target_checkpoint_digest,
        rotated_epochs: s2.rotated_epochs,
      });
    } catch (err) {
      if (!['stale_library_replay', 'proof_already_claimed'].includes(errCode(err))) throw err;
      claimReplayDenied = true;
    }

    let fileHwReplayDenied = false;
    try {
      const fileAdapter = jr.createFileHostAdapter({ trustDir: lay.trustDir, kind: KIND });
      fileAdapter.readHighWater({
        phase: 'verify',
        challenge_nonce: uid(),
        library_id: pre2.library_id,
        generation: pre2.generation,
        recovery_id: uid(),
        freeze_id: uid(),
        now: Date.now(),
      });
    } catch (err) {
      if (errCode(err) !== 'stale_library_replay') throw err;
      fileHwReplayDenied = true;
    }

    const insp = jr.inspectJointRecovery({ sourceDir: lay.sourceDir, destinationDir: destDir });
    const openStates = [lay.sourceDir, abortedDest, snap1, snap2, destDir].map(canOpen);
    const openCount = openStates.filter(Boolean).length;

    let post;
    const destDb = new CoreStore(destDir);
    try {
      post = captureState(destDb, jr.computeWithdrawalDigest);
    } finally {
      destDb.close();
    }

    const sameN = pre2.bindings.length === post.bindings.length;
    const epochsRotated = post.bindings.filter(
      (b, i) => pre2.bindings[i]
        && postAbort.bindings[i]
        && b.libraryId === post.library_id
        && b.generation === post.generation
        && b.epoch === k2.rotated_epochs[b.id]
        && b.epoch !== pre2.bindings[i].epoch
        && b.epoch !== postAbort.bindings[i].epoch,
    ).length;
    const grantsRotatedRevoked = post.bindings.filter(
      (b, i) => pre2.bindings[i]
        && postAbort.bindings[i]
        && typeof b.grantId === 'string'
        && b.grantId.startsWith('revoked-')
        && b.grantId !== pre2.bindings[i].grantId
        && b.grantId !== postAbort.bindings[i].grantId,
    ).length;
    const tokensRemaining = post.bindings.filter(b => b.tokenHash !== null || b.rightsCount > 0).length;

    const checks = {
      sandbox_valid: [lay.sourceDir, destDir, lay.pluginData].every(
        d => !DAEMON_FILES.some(f => fs.existsSync(path.join(d, f))),
      ),
      cli_verify: cliVerifyOk,
      abort_before_decision: abortOk && postAbortStateFresh,
      post_commit_abort_denied: postCommitAbortDenied,
      commit_resume_retry: Boolean(
        postGrantStateValid &&
        f2?.ok && f2.recovery_id !== f1.recovery_id &&
        f2.pre_freeze_checkpoint_digest === pre2.checkpointDigest &&
        v2?.ok && v2.tail_events === expectedTailEvents &&
        v2.frozen_seq - v2.snapshot_seq === expectedTailEvents &&
        s2?.ok && s2.status === 'staged' && s2.quarantined_non_project_records === 0 &&
        closedWhileStaged2 &&
        commitCrashedExact && closedAtCommitCrash &&
        c2?.ok && c2.status === 'committed' && c2.idempotent === false && c2.source_state === 'retired' &&
        closedAfterCommit &&
        c2Retry?.ok && c2Retry.status === 'committed' && c2Retry.idempotent === true && c2Retry.claim_id === c2.claim_id,
      ),
      ack_resume_retry: Boolean(
        ackPubCrashedExact && closedAtAckPubCrash &&
        ackCpCrashedExact && closedAtAckCpCrash &&
        k2?.ok && k2.status === 'acked' && k2.idempotent === false &&
        k2.destination_state === 'open' && k2.source_state === 'retired' &&
        k2.grants_cleared === true && k2.claim_id === c2.claim_id &&
        k2Retry?.ok && k2Retry.status === 'acked' && k2Retry.idempotent === true && k2Retry.claim_id === k2.claim_id,
      ),
      single_open_destination: Boolean(
        openCount === 1 && openStates[4] === true &&
        insp?.ok &&
        insp.source?.version === 2 &&
        insp.source?.state === 'retired' &&
        insp.source?.recovery?.status === 'acked' &&
        insp.source?.recovery?.recovery_id === f2.recovery_id &&
        insp.source?.recovery?.claim_id === k2.claim_id &&
        insp.source?.recovery?.new_generation === k2.new_generation &&
        insp.destination?.version === 2 &&
        insp.destination?.state === 'open' &&
        insp.destination?.checkpoint_valid === true &&
        insp.destination?.generation === k2.new_generation &&
        insp.destination?.recovery_target?.status === 'acked' &&
        insp.destination?.recovery_target?.recovery_id === f2.recovery_id &&
        insp.destination?.recovery_target?.old_generation === pre2.generation &&
        insp.destination?.recovery_target?.new_generation === k2.new_generation &&
        insp.destination?.recovery_target?.claim_id === k2.claim_id &&
        insp.destination?.marker?.phase === 'acked' &&
        post.checkpointDigest === k2.project_checkpoint_digest,
      ),
      non_j1_intact: eqMap(pre2.nonJ1, post.nonJ1),
      j1_semantic_match: sameN
        && eqMap(pre2.j1Immut, post.j1Immut)
        && pre2.bindings.every((b, i) => b.id === post.bindings[i].id && b.entriesSha === post.bindings[i].entriesSha),
      j1_status_match: sameN && pre2.bindings.every((b, i) => b.status === post.bindings[i].status),
      j1_withdrawals_match: sameN && pre2.bindings.every(
        (b, i) => b.withdrawalCount === post.bindings[i].withdrawalCount
          && b.withdrawalDigest === post.bindings[i].withdrawalDigest
          && b.withdrawalsSha === post.bindings[i].withdrawalsSha
          && post.bindings[i].retiredClean,
      ),
      no_credential_reuse: Boolean(
        post.library_id === pre2.library_id &&
        post.generation === k2.new_generation &&
        post.generation !== pre2.generation &&
        post.epoch !== pre2.epoch &&
        post.grants === 0 &&
        tokensRemaining === 0 &&
        epochsRotated === pre2.bindings.length &&
        grantsRotatedRevoked === pre2.bindings.length &&
        stageReplayDenied &&
        claimReplayDenied &&
        fileHwReplayDenied,
      ),
      sources_untouched: lay.verifySources(),
    };

    return {
      ok: Object.values(checks).every(Boolean),
      checks,
      counts: {
        open_stores: openCount,
        closed_non_dest_stores: openStates.length - openCount,
        bindings: post.bindings.length,
        j1_entries: post.bindings.reduce((n, b) => n + b.entriesCount, 0),
        j1_withdrawals: post.bindings.reduce((n, b) => n + b.withdrawalCount, 0),
        non_j1_tables_verified: NON_J1_SQL.length,
        non_j1_rows_verified: NON_J1_SQL.reduce((n, [t]) => n + post.nonJ1[t].count, 0),
        grants_remaining: post.grants,
        j1_tokens_remaining: tokensRemaining,
        j1_grants_revoked: grantsRotatedRevoked,
        epochs_rotated: epochsRotated,
        tail_events: v2?.tail_events ?? 0,
      },
    };
  } finally {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
}

(process.argv.length !== 4
  ? Promise.reject(Object.assign(new Error('usage_invalid'), { safeCode: 'usage_invalid' }))
  : run(process.argv[2], process.argv[3])
).then(
  r => {
    process.stdout.write(JSON.stringify(r) + '\n');
    process.exitCode = r.ok ? 0 : 1;
  },
  e => {
    process.stderr.write(JSON.stringify({ ok: false, error: errCode(e) }) + '\n');
    process.exitCode = 1;
  },
);
