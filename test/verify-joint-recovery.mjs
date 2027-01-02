import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

// Isolate all environment variables BEFORE importing config / PM modules.
const SANDBOX_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-j1-joint-'));
process.env.PLUGIN_DATA = path.join(SANDBOX_ROOT, 'data');
process.env.HOME = SANDBOX_ROOT;
process.env.USERPROFILE = SANDBOX_ROOT;
process.env.AGY_PRIME_MEMORY_CONFIG = path.join(SANDBOX_ROOT, 'config.json');
process.env.DSH_HOME = path.join(SANDBOX_ROOT, 'dsh');
process.env.PRIME_MEMORY_BYPASS = '1';

const { loadPluginConfig } = await import('../src/config.mjs');
const { assertProjectLab } = await import('../src/project-lab.mjs');
const { CoreStore, digest } = await import('../src/core-store.mjs');
const { hostRequest } = await import('../src/core-api.mjs');
const coreRecovery = await import('../src/core-recovery.mjs');
const {
  authorizeProject,
  registerProject,
  revokeProject,
  rotateProject,
} = await import('../src/project-registry.mjs');
const { projectRequest } = await import('../src/project-api.mjs');
const { fingerprint } = await import('../src/project-wire.mjs');
const {
  ackJointRecovery,
  abortJointRecovery,
  commitJointRecovery,
  computeWithdrawalDigest,
  createFileHostAdapter,
  createSyntheticHostAdapter,
  freezeJointRecovery,
  generateSyntheticHostKeyPair,
  inspectJointRecovery,
  signSyntheticHostProof,
  stageJointRecovery,
  verifyJointRecovery,
} = await import('../src/project-recovery.mjs');

after(() => {
  fs.rmSync(SANDBOX_ROOT, { recursive: true, force: true, maxRetries: 5 });
});

const ALL_RIGHTS = ['read', 'archive', 'learn', 'restrict', 'transfer'];
const ALL_PERMS = { archive: true, learn: true, search: true, recall: true, history_read: true };

function createFixture(t, label) {
  const base = fs.mkdtempSync(path.join(SANDBOX_ROOT, `${label}-`));
  const sourceDir = path.join(base, 'library');
  const trustDir = path.join(base, 'host-trust');
  const cfgPath = path.join(base, 'config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      kernel: 'independent',
      memoryDir: sourceDir,
      daemon: { host: '127.0.0.1', port: 0 },
      distill: { enabled: true, modelEnabled: false },
      recall: { enabled: true },
      sessions: { enabled: true, includeDsh: false },
    }),
  );
  const env = {
    ...process.env,
    PLUGIN_DATA: path.join(base, 'plugin-data'),
    HOME: base,
    USERPROFILE: base,
    AGY_PRIME_MEMORY_CONFIG: cfgPath,
    DSH_HOME: path.join(base, 'dsh'),
    PRIME_MEMORY_BYPASS: '1',
  };
  const prevCfg = process.env.AGY_PRIME_MEMORY_CONFIG;
  const prevData = process.env.PLUGIN_DATA;
  process.env.AGY_PRIME_MEMORY_CONFIG = cfgPath;
  process.env.PLUGIN_DATA = env.PLUGIN_DATA;
  const cfg = loadPluginConfig();
  process.env.AGY_PRIME_MEMORY_CONFIG = prevCfg;
  process.env.PLUGIN_DATA = prevData;

  const openStores = new Set();
  const openStore = (dir = sourceDir, opts) => {
    const db = new CoreStore(dir, dir === sourceDir && !fs.existsSync(dir)
      ? { ...opts, createProjectLab: true } : opts);
    openStores.add(db);
    return db;
  };
  const closeStore = db => {
    if (!db) return;
    openStores.delete(db);
    db.close();
  };
  t.after(() => {
    for (const db of openStores) {
      try { db.close(); } catch { /* ignore */ }
    }
    openStores.clear();
  });

  const makeWorkspace = name => {
    const ws = path.join(base, 'ws-' + name);
    fs.mkdirSync(ws, { recursive: true });
    return ws;
  };

  let transferOpSeq = 0;
  const api = (db, grant) => {
    const engine = { store: db, pluginConfig: cfg };
    const call = (route, body, token = grant.token) => projectRequest(engine, token, `/api/v2/project/${route}`, body);
    const syncPolicy = () => {
      const { epoch, ...fixed } = grant.binding;
      const pol = call('policy', { binding: fixed });
      grant.binding = pol.binding;
      return pol;
    };
    const commitTurn = (opId, content, extra = {}) => {
      const pol = syncPolicy();
      const body = {
        binding: pol.binding,
        operation_id: opId,
        mode: 'native_learn',
        archive: true,
        session_id: 'sess-' + opId,
        interaction_id: 'inter-' + opId,
        turns: [
          { turn_index: 0, role: 'user', content },
          { turn_index: 1, role: 'assistant', parent_turn_index: 0, content: 'ok' },
        ],
        ...extra,
      };
      return { body, receipt: call('commit', body) };
    };
    const transferAction = (action, extra = {}) => {
      const pol = syncPolicy();
      return call('transfer', {
        binding: pol.binding,
        action,
        operation_id: `tr-${++transferOpSeq}`,
        ...(action === 'restrict' ? {} : { expected_revision: pol.scope_revision }),
        ...(pol.transfer_id && action !== 'begin' ? { transfer_id: pol.transfer_id } : {}),
        ...extra,
      });
    };
    return { call, syncPolicy, commitTurn, transferAction };
  };

  return { base, sourceDir, trustDir, cfg, env, openStore, closeStore, makeWorkspace, api };
}

function buildHostBindingsFromStore(db, docsByBinding = {}) {
  const identity = db.identity();
  return db.all('SELECT id, state FROM j1_scopes ORDER BY id').map(row => {
    const s = JSON.parse(row.state);
    const items = db.all('SELECT item FROM j1_entries WHERE scope=? ORDER BY ref', row.id)
      .map(r => JSON.parse(r.item));
    const wd = computeWithdrawalDigest(items);
    const transfers = db.all('SELECT state FROM j1_transfers WHERE scope=? ORDER BY rowid ASC', row.id)
      .map(r => JSON.parse(r.state));
    const last = transfers.at(-1) || null;
    const doc = docsByBinding[row.id] ?? (
      s.owner === 'host'
        ? { present: true, version: 'doc-v1', digest: digest('synthetic-doc:' + row.id) }
        : { present: false, version: null, digest: null }
    );
    return {
      binding_id: row.id,
      library_id: identity.library_id,
      generation: identity.generation,
      source_id: s.binding.source_id,
      profile_id: s.binding.profile_id,
      workspace_id: s.binding.workspace_id,
      controller_id: s.controller,
      scope_revision: s.revision,
      epoch: s.binding.epoch,
      owner: s.paused ? 'off' : s.owner,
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
      document: doc,
      transfer: {
        active_transfer_id: s.transfer ?? null,
        last_transfer_id: last?.transfer_id ?? null,
        last_transfer_step: last?.step ?? null,
        last_transfer_decision: last?.decision ?? null,
      },
      local_stop: {
        writers_stopped: true,
        outbox_drained: true,
        pending_outbox_count: 0,
      },
    };
  });
}

function registerBinding(db, cfg, root, overrides = {}) {
  return registerProject(
    db,
    {
      root,
      profile_id: overrides.profile_id ?? 'prof-a',
      workspace_id: overrides.workspace_id ?? 'ws-a',
      controller_id: overrides.controller_id ?? 'ctrl-a',
      rights: overrides.rights ?? ALL_RIGHTS,
      permissions: overrides.permissions ?? ALL_PERMS,
      writers_stopped: true,
      legacy_reconciled: true,
    },
    cfg,
  );
}

test('1. legacy v1 unchanged, single-store J1 closed, full multi-binding joint recovery preserves owners/pauses/withdrawals/receipts and rotates/fences all grants', async t => {
  const f = createFixture(t, 'e2e');

  // Verify legacy v1 recovery still works completely unchanged.
  const v1Dir = path.join(f.base, 'v1-source');
  const v1Snap = path.join(f.base, 'v1-snap');
  const v1Dest = path.join(f.base, 'v1-dest');
  const v1Db = f.openStore(v1Dir);
  const v1Grant = v1Db.grant('jarvis2-personal');
  const v1Auth = v1Db.authorize(v1Grant.token);
  hostRequest(v1Db, v1Auth, '/api/v2/memory/upsert', {
    ...v1Db.identity(),
    source_id: 'jarvis2-personal',
    operation_id: 'v1-op-1',
    external_key: 'k1',
    content: 'synthetic personal note',
    recall_policy: 'search_only',
    user_confirmed: true,
    if_absent: true,
  });
  coreRecovery.snapshot(v1Db, v1Snap);
  const v1Frozen = coreRecovery.freeze(v1Db);
  f.closeStore(v1Db);
  assert.equal(coreRecovery.restore(v1Snap, v1Dest, v1Frozen.proof, v1Frozen.events).state, 'open');

  // Build format-2 PM-J1 library with 3 registered bindings + external grants.
  const db = f.openStore();
  const ws1 = f.makeWorkspace('native');
  const ws2 = f.makeWorkspace('host');
  const ws3 = f.makeWorkspace('paused');

  const g1 = registerBinding(db, f.cfg, ws1, { profile_id: 'p1', workspace_id: 'w1', controller_id: 'ctrl-1' });
  const g2 = registerBinding(db, f.cfg, ws2, { profile_id: 'p2', workspace_id: 'w2', controller_id: 'ctrl-2' });
  const g3 = registerBinding(db, f.cfg, ws3, { profile_id: 'p3', workspace_id: 'w3', controller_id: 'ctrl-3' });

  const c1 = f.api(db, g1);
  const c2 = f.api(db, g2);
  const c3 = f.api(db, g3);

  // B1 (native): 1 active entry + 1 completed withdrawal.
  const { body: b1ActiveBody, receipt: b1Active } = c1.commitTurn('op-b1-1', '以后用 pnpm');
  const { body: b1RetiredBody, receipt: b1Retired } = c1.commitTurn('op-b1-2', '测试框架默认使用 vitest');
  assert.equal(b1Active.learning, 'applied');
  assert.equal(b1Retired.learning, 'applied');
  const rWithdraw = c1.transferAction('restrict', {
    kind: 'withdraw',
    target_ref: b1Retired.record_id,
    observed_revision: b1Retired.revision,
  });
  c1.transferAction('reconcile', {
    target_operation_id: rWithdraw.operation_id,
    restriction_digest: rWithdraw.restriction_digest,
    writers_stopped: true,
    restrictions_applied: true,
  });

  // B2 (host): complete native -> host transfer.
  c2.commitTurn('op-b2-1', '以后用 pnpm');
  const b2Pol = c2.syncPolicy();
  const b2Begin = c2.transferAction('begin', {
    transfer_id: 'tx-b2-1',
    target_owner: 'host',
    source_revision: b2Pol.scope_revision,
    writers_stopped: true,
    backup_verified: true,
    operations_settled: true,
  });
  const b2Proof = {
    manifest_digest: b2Begin.manifest_digest,
    source_revision: b2Begin.source_revision,
    target_revision: 'doc-v4',
    restriction_digest: b2Begin.restriction_digest,
  };
  c2.transferAction('stage', { ...b2Proof, received: true });
  c2.transferAction('commit', b2Proof);
  c2.transferAction('ack', { ...b2Proof, published: true });
  assert.equal(c2.syncPolicy().owner, 'host');

  // B3 (ordinary pause -> off): commit then pause + reconcile.
  c3.commitTurn('op-b3-1', '以后用 yarn');
  const b3Pol = c3.syncPolicy();
  const b3Pause = c3.transferAction('restrict', {
    kind: 'pause',
    target_ref: 'scope',
    observed_revision: b3Pol.scope_revision,
  });
  c3.transferAction('reconcile', {
    target_operation_id: b3Pause.operation_id,
    restriction_digest: b3Pause.restriction_digest,
    writers_stopped: true,
    restrictions_applied: true,
  });
  assert.equal(c3.syncPolicy().owner, 'off');

  // External non-project grants (must NOT re-open after recovery) + tombstones/guards.
  const extPersonal = db.grant('jarvis2-personal');
  const extSb = db.grant('secondbrain', ['read', 'write', 'context']);
  const pAuth = db.authorize(extPersonal.token);
  const extBase = { ...db.identity(), source_id: 'jarvis2-personal' };
  const [, p1] = hostRequest(db, pAuth, '/api/v2/memory/upsert', {
    ...extBase,
    operation_id: 'ext-1',
    external_key: 'p-retired',
    content: 'synthetic personal memory',
    recall_policy: 'search_only',
    user_confirmed: true,
    if_absent: true,
  });
  hostRequest(db, pAuth, '/api/v2/memory/retire', {
    ...extBase,
    operation_id: 'ext-2',
    external_key: 'p-retired',
    id: p1.id,
    expected_revision: p1.revision,
  });
  hostRequest(db, pAuth, '/api/v2/operations/cancel-create', {
    ...extBase,
    operation_id: 'ext-3',
    external_key: 'p-guarded',
    target_operation_id: 'ext-late',
  });

  const oldIdentity = db.identity();
  const oldB1Epoch = c1.syncPolicy().binding.epoch;
  const oldB1Token = g1.token;
  const oldB2Token = g2.token;
  const oldB3Token = g3.token;

  const docs = {
    [g2.binding.binding_id]: {
      present: true,
      version: 'doc-v4',
      digest: digest('host-memory-doc-v4'),
    },
  };
  const hostBindings = buildHostBindingsFromStore(db, docs);

  // Snapshot before freeze.
  const snapshotDir = path.join(f.base, 'snapshot');
  coreRecovery.snapshot(db, snapshotDir);

  // Single-store J1 recovery MUST remain closed.
  assert.throws(() => coreRecovery.freeze(db), /project_recovery_requires_host/);
  assert.throws(() => coreRecovery.transfer(db, path.join(f.base, 'bad-move'), 'move'), /project_recovery_requires_host/);
  assert.throws(() => coreRecovery.transfer(db, path.join(f.base, 'bad-clone'), 'clone'), /project_recovery_requires_host/);
  assert.throws(() => coreRecovery.restore(snapshotDir, path.join(f.base, 'bad-restore')), /project_recovery_requires_host/);
  assert.throws(() => new CoreStore(snapshotDir, { maintenance: true }), /project_recovery_requires_host/);
  f.closeStore(db);

  // Joint recovery: freeze -> verify -> stage -> commit -> ack.
  const challenge = freezeJointRecovery(f.sourceDir);
  assert.equal(challenge.status, 'frozen');
  assert.equal(challenge.binding_ids.length, 3);
  assert.throws(() => new CoreStore(f.sourceDir), /library_restricted/);

  const host = createSyntheticHostAdapter({
    trustDir: f.trustDir,
    host_id: 'jarvis-synth-1',
    highWater: {
      library: { library_id: oldIdentity.library_id, generation: oldIdentity.generation },
      bindings: hostBindings,
    },
  });
  const hostProof = host.issueProof(challenge);

  const verified = await verifyJointRecovery({
    sourceDir: f.sourceDir,
    snapshotDir,
    hostProof,
    hostAdapter: host.adapter,
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.bindings.length, 3);

  const protectedDest = path.join(f.base, 'primary');
  await assert.rejects(stageJointRecovery({
    sourceDir: f.sourceDir, snapshotDir, destinationDir: protectedDest,
    hostProof, hostAdapter: host.adapter,
  }), /project_lab_required/);
  assert.equal(fs.existsSync(protectedDest), false);

  const destDir = path.join(f.base, 'recovered');
  const staged = await stageJointRecovery({
    sourceDir: f.sourceDir,
    snapshotDir,
    destinationDir: destDir,
    hostProof,
    hostAdapter: host.adapter,
  });
  assert.equal(staged.status, 'staged');
  assert.notEqual(staged.new_generation, oldIdentity.generation);
  assert.throws(() => new CoreStore(destDir), /library_restricted/);

  const committed = await commitJointRecovery({
    sourceDir: f.sourceDir,
    destinationDir: destDir,
    recoveryId: challenge.recovery_id,
    hostProof,
    hostAdapter: host.adapter,
  });
  assert.equal(committed.status, 'committed');
  assert.equal(committed.source_state, 'retired');
  assert.throws(() => new CoreStore(f.sourceDir), /library_restricted/);
  assert.throws(() => new CoreStore(destDir), /library_restricted/);

  const acked = await ackJointRecovery({
    sourceDir: f.sourceDir,
    destinationDir: destDir,
    recoveryId: challenge.recovery_id,
    hostAdapter: host.adapter,
  });
  assert.equal(acked.status, 'acked');
  assert.equal(acked.destination_state, 'open');
  assert.equal(acked.grants_cleared, true);
  assert.throws(() => new CoreStore(f.sourceDir), /library_restricted/);

  // Inspect recovered destination via normal CoreStore open.
  const destDb = f.openStore(destDir);
  assert.equal(destDb.identity().library_id, oldIdentity.library_id);
  assert.equal(destDb.identity().generation, acked.new_generation);
  assertProjectLab(destDb);
  assert.notEqual(destDb.identity().generation, oldIdentity.generation);

  // External & project grants are ALL cleared (must not re-open inadvertently).
  assert.equal(destDb.one('SELECT count(*) n FROM grants').n, 0);
  assert.throws(() => destDb.authorize(extPersonal.token), /unauthorized/);
  assert.throws(() => destDb.authorize(extSb.token), /unauthorized/);
  assert.equal(authorizeProject(destDb, oldB1Token), null);
  assert.equal(authorizeProject(destDb, oldB2Token), null);
  assert.equal(authorizeProject(destDb, oldB3Token), null);

  // Re-issue project credentials explicitly via rotateProject and verify all 3 bindings.
  const ng1 = rotateProject(destDb, g1.binding.binding_id, 'ctrl-1', ALL_RIGHTS);
  const ng2 = rotateProject(destDb, g2.binding.binding_id, 'ctrl-2', ALL_RIGHTS);
  const ng3 = rotateProject(destDb, g3.binding.binding_id, 'ctrl-3', ALL_RIGHTS);
  assert.notEqual(ng1.binding.epoch, oldB1Epoch);

  const nc1 = f.api(destDb, ng1);
  const nc2 = f.api(destDb, ng2);
  const nc3 = f.api(destDb, ng3);

  // Stale in-flight requests carrying old generation or old epoch are fenced.
  assert.throws(
    () => nc1.call('commit', b1ActiveBody),
    /binding_mismatch/,
  );
  assert.throws(
    () => nc1.call('read', {
      binding: { ...ng1.binding, epoch: oldB1Epoch },
      purpose: 'project_search',
      query: 'pnpm',
      limit: 5,
    }),
    /stale_epoch/,
  );

  // B1 (native): active entry preserved, withdrawn entry stays retired, immutable receipts preserved.
  const b1Search = nc1.call('read', { binding: ng1.binding, purpose: 'project_search', query: '', limit: 10 });
  assert.equal(b1Search.items.length, 1);
  assert.match(b1Search.items[0].snippet, /pnpm/);
  const resolvedRetired = nc1.call('resolve', {
    binding: ng1.binding,
    target_operation_id: b1RetiredBody.operation_id,
    target_epoch: b1RetiredBody.binding.epoch,
    request_digest: fingerprint(b1RetiredBody),
  });
  assert.equal(resolvedRetired.status, 'committed');
  assert.equal(resolvedRetired.current, 'retired');

  // B2 (host): stays host-owned, PM project reads blocked, transfer decision preserved.
  const b2NewPol = nc2.syncPolicy();
  assert.equal(b2NewPol.owner, 'host');
  assert.equal(b2NewPol.learn, false);
  assert.equal(b2NewPol.search, false);
  assert.equal(b2NewPol.host_permissions.learn, true);
  const b2Status = nc2.call('transfer', { binding: ng2.binding, action: 'status', transfer_id: 'tx-b2-1' });
  assert.equal(b2Status.step, 'active');
  assert.equal(b2Status.decision.owner, 'host');

  // B3 (paused): stays off without reviving.
  const b3NewPol = nc3.syncPolicy();
  assert.equal(b3NewPol.owner, 'off');
  assert.equal(b3NewPol.phase, 'active');
  assert.throws(
    () => nc3.call('read', { binding: ng3.binding, purpose: 'project_search', query: '', limit: 5 }),
    /permission_denied/,
  );

  // Re-issued external personal grant fences old generation & preserves tombstones/guards.
  const newPersonal = destDb.grant('jarvis2-personal');
  const newPersonalAuth = destDb.authorize(newPersonal.token);
  assert.throws(
    () => hostRequest(destDb, newPersonalAuth, '/api/v1/memory/resolve', {
      ...extBase,
      external_key: 'p-retired',
    }),
    /binding_changed/,
  );
  const [, resolvedGuard] = hostRequest(destDb, newPersonalAuth, '/api/v1/memory/resolve', {
    ...destDb.identity(),
    source_id: 'jarvis2-personal',
    external_key: 'p-guarded',
  });
  assert.equal(resolvedGuard.error, 'creation_cancelled');
  assert.equal(destDb.record('jarvis2-personal', 'p-retired').state, 'retired');
});

test('2. post-snapshot ordinary pause and completed withdrawal reconcile from frozen original without revival', async t => {
  const f = createFixture(t, 'tail');
  const db = f.openStore();
  const ws1 = f.makeWorkspace('a');
  const ws2 = f.makeWorkspace('b');
  const g1 = registerBinding(db, f.cfg, ws1, { profile_id: 'p1', workspace_id: 'w1', controller_id: 'ctrl-1' });
  const g2 = registerBinding(db, f.cfg, ws2, { profile_id: 'p2', workspace_id: 'w2', controller_id: 'ctrl-2' });
  const c1 = f.api(db, g1);
  const c2 = f.api(db, g2);

  const { receipt: e1 } = c1.commitTurn('op-1', '以后用 pnpm');
  c1.commitTurn('op-2', '测试框架默认使用 vitest');
  c2.commitTurn('op-3', '以后用 yarn');

  const ext = db.grant('jarvis2-personal');
  const extAuth = db.authorize(ext.token);
  const extBase = { ...db.identity(), source_id: 'jarvis2-personal' };
  const [, p1] = hostRequest(db, extAuth, '/api/v2/memory/upsert', {
    ...extBase,
    operation_id: 'p-op-1',
    external_key: 'k-retire',
    content: 'retire me after snapshot',
    recall_policy: 'search_only',
    user_confirmed: true,
    if_absent: true,
  });
  const [, p2] = hostRequest(db, extAuth, '/api/v2/memory/upsert', {
    ...extBase,
    operation_id: 'p-op-2',
    external_key: 'k-update',
    content: 'update me after snapshot',
    recall_policy: 'search_only',
    user_confirmed: true,
    if_absent: true,
  });

  // Take snapshot BEFORE post-snapshot withdrawals & pauses.
  const snapshotDir = path.join(f.base, 'snap-before-mutations');
  coreRecovery.snapshot(db, snapshotDir);

  // Post-snapshot: withdraw e1, pause B2, retire p1, update p2.
  const rw = c1.transferAction('restrict', { kind: 'withdraw', target_ref: e1.record_id, observed_revision: e1.revision });
  c1.transferAction('reconcile', {
    target_operation_id: rw.operation_id,
    restriction_digest: rw.restriction_digest,
    writers_stopped: true,
    restrictions_applied: true,
  });
  const rp = c2.transferAction('restrict', { kind: 'pause', target_ref: 'scope', observed_revision: c2.syncPolicy().scope_revision });
  c2.transferAction('reconcile', {
    target_operation_id: rp.operation_id,
    restriction_digest: rp.restriction_digest,
    writers_stopped: true,
    restrictions_applied: true,
  });
  hostRequest(db, extAuth, '/api/v2/memory/retire', {
    ...extBase,
    operation_id: 'p-op-3',
    external_key: 'k-retire',
    id: p1.id,
    expected_revision: p1.revision,
  });
  hostRequest(db, extAuth, '/api/v2/memory/upsert', {
    ...extBase,
    operation_id: 'p-op-4',
    external_key: 'k-update',
    id: p2.id,
    expected_revision: p2.revision,
    content: 'updated after snapshot',
    recall_policy: 'search_only',
    user_confirmed: true,
  });

  const identity = db.identity();
  const hostBindings = buildHostBindingsFromStore(db);
  f.closeStore(db);

  const challenge = freezeJointRecovery(f.sourceDir);
  const host = createSyntheticHostAdapter({
    trustDir: f.trustDir,
    highWater: { library: identity, bindings: hostBindings },
  });
  const hostProof = host.issueProof(challenge);
  const destDir = path.join(f.base, 'dest-tail');

  const staged = await stageJointRecovery({
    sourceDir: f.sourceDir,
    snapshotDir,
    destinationDir: destDir,
    hostProof,
    hostAdapter: host.adapter,
  });
  assert.equal(staged.quarantined_non_project_records, 1);

  await commitJointRecovery({
    sourceDir: f.sourceDir,
    destinationDir: destDir,
    recoveryId: challenge.recovery_id,
    hostProof,
    hostAdapter: host.adapter,
  });
  await ackJointRecovery({
    sourceDir: f.sourceDir,
    destinationDir: destDir,
    recoveryId: challenge.recovery_id,
    hostAdapter: host.adapter,
  });

  const destDb = f.openStore(destDir);
  const ng1 = rotateProject(destDb, g1.binding.binding_id, 'ctrl-1', ALL_RIGHTS);
  const ng2 = rotateProject(destDb, g2.binding.binding_id, 'ctrl-2', ALL_RIGHTS);
  const nc1 = f.api(destDb, ng1);
  const nc2 = f.api(destDb, ng2);

  // Withdrawn pnpm is NOT revived; vitest stays active.
  const b1Items = nc1.call('read', { binding: ng1.binding, purpose: 'project_search', query: '', limit: 10 }).items;
  assert.equal(b1Items.length, 1);
  assert.match(b1Items[0].snippet, /vitest/);
  const retiredRow = JSON.parse(
    destDb.one('SELECT item FROM j1_entries WHERE scope=? AND ref=?', g1.binding.binding_id, e1.record_id).item,
  );
  assert.equal(retiredRow.state, 'retired');
  assert.equal('value' in retiredRow, false);

  // Paused B2 is NOT revived.
  assert.equal(nc2.syncPolicy().owner, 'off');

  // Non-project tombstone preserved, unattested post-snapshot update quarantined.
  assert.equal(destDb.record('jarvis2-personal', 'k-retire').state, 'retired');
  assert.equal(destDb.record('jarvis2-personal', 'k-update').state, 'quarantined');

  // 2b. Unreplayable tail event (e.g. intake) fails closed rather than silently dropping tail data.
  {
    const f2 = createFixture(t, 'unreplayable-tail');
    const db2 = f2.openStore();
    const ws = f2.makeWorkspace('u');
    const g = registerBinding(db2, f2.cfg, ws);
    f2.api(db2, g).commitTurn('op-u1', '以后用 pnpm');
    const snap2 = path.join(f2.base, 'snap-u');
    coreRecovery.snapshot(db2, snap2);
    db2.tx(() => db2.event({ kind: 'intake', sid: 's-unreplayable', count: 1 }));
    const id2 = db2.identity();
    const bindings2 = buildHostBindingsFromStore(db2);
    f2.closeStore(db2);

    const ch2 = freezeJointRecovery(f2.sourceDir);
    const host2 = createSyntheticHostAdapter({
      trustDir: f2.trustDir,
      highWater: { library: id2, bindings: bindings2 },
    });
    const proof2 = host2.issueProof(ch2);
    await assert.rejects(
      () => verifyJointRecovery({
        sourceDir: f2.sourceDir,
        snapshotDir: snap2,
        hostProof: proof2,
        hostAdapter: host2.adapter,
      }),
      /unbounded_tail_event/,
    );
  }

  // 2c. Immutable snapshot prefix tampering (history/retired mismatch even with recomputed snapshot sha256) fails closed.
  {
    const f3 = createFixture(t, 'prefix-tamper');
    const db3 = f3.openStore();
    const ws = f3.makeWorkspace('p');
    const g = registerBinding(db3, f3.cfg, ws);
    f3.api(db3, g).commitTurn('op-p1', '以后用 pnpm');
    const snap3 = path.join(f3.base, 'snap-p');
    coreRecovery.snapshot(db3, snap3);
    const id3 = db3.identity();
    const bindings3 = buildHostBindingsFromStore(db3);
    f3.closeStore(db3);

    const ch3 = freezeJointRecovery(f3.sourceDir);
    const host3 = createSyntheticHostAdapter({
      trustDir: f3.trustDir,
      highWater: { library: id3, bindings: bindings3 },
    });
    const proof3 = host3.issueProof(ch3);

    // Silently alter j1_history inside snapshot and recompute snapshot.json sha256.
    const snapSqlite = path.join(snap3, 'prime.sqlite');
    const rawSnap = new DatabaseSync(snapSqlite);
    try {
      rawSnap.prepare("UPDATE j1_history SET content='tampered-history' WHERE role='user'").run();
    } finally {
      rawSnap.close();
    }
    const snapManifestPath = path.join(snap3, 'snapshot.json');
    const snapManifest = JSON.parse(fs.readFileSync(snapManifestPath, 'utf8'));
    snapManifest.sha256 = digest(fs.readFileSync(snapSqlite));
    fs.writeFileSync(snapManifestPath, JSON.stringify(snapManifest));

    await assert.rejects(
      () => verifyJointRecovery({
        sourceDir: f3.sourceDir,
        snapshotDir: snap3,
        hostProof: proof3,
        hostAdapter: host3.adapter,
      }),
      /snapshot_prefix_mismatch|history_tampered/,
    );
  }
});

test('3. trust boundary, snapshot-bundled proof rejection, missing bindings, document proof, stop/outbox & nonce checks fail closed', async t => {
  const f = createFixture(t, 'trust');
  const db = f.openStore();
  const ws1 = f.makeWorkspace('one');
  const ws2 = f.makeWorkspace('two');
  const g1 = registerBinding(db, f.cfg, ws1, { profile_id: 'p1', workspace_id: 'w1', controller_id: 'ctrl-1' });
  const g2 = registerBinding(db, f.cfg, ws2, { profile_id: 'p2', workspace_id: 'w2', controller_id: 'ctrl-2' });
  const c2 = f.api(db, g2);
  const pol2 = c2.syncPolicy();
  const b2Begin = c2.transferAction('begin', {
    transfer_id: 'tx-host',
    target_owner: 'host',
    source_revision: pol2.scope_revision,
    writers_stopped: true,
    backup_verified: true,
    operations_settled: true,
  });
  const pf = {
    manifest_digest: b2Begin.manifest_digest,
    source_revision: b2Begin.source_revision,
    target_revision: 'doc-v2',
    restriction_digest: b2Begin.restriction_digest,
  };
  c2.transferAction('stage', { ...pf, received: true });
  c2.transferAction('commit', pf);
  c2.transferAction('ack', { ...pf, published: true });

  const identity = db.identity();
  const docs = {
    [g2.binding.binding_id]: { present: true, version: 'doc-v2', digest: digest('doc-v2-body') },
  };
  const hostBindings = buildHostBindingsFromStore(db, docs);
  const snapshotDir = path.join(f.base, 'snap');
  coreRecovery.snapshot(db, snapshotDir);
  f.closeStore(db);

  const challenge = freezeJointRecovery(f.sourceDir);
  const host = createSyntheticHostAdapter({
    trustDir: f.trustDir,
    highWater: { library: identity, bindings: hostBindings },
  });
  const validProof = host.issueProof(challenge);

  // Forbidden / missing adapter.
  await assert.rejects(
    () => verifyJointRecovery({ sourceDir: f.sourceDir, snapshotDir, hostProof: validProof, hostAdapter: null }),
    /invalid_host_adapter/,
  );
  await assert.rejects(
    () => verifyJointRecovery({
      sourceDir: f.sourceDir,
      snapshotDir,
      hostProof: validProof,
      hostAdapter: { ...host.adapter, kind: 'snapshot_bundled' },
    }),
    /invalid_host_adapter/,
  );

  // Proof path located inside snapshotDir or sourceDir -> rejected.
  await assert.rejects(
    () => verifyJointRecovery({
      sourceDir: f.sourceDir,
      snapshotDir,
      hostProof: validProof,
      hostAdapter: host.adapter,
      proofPath: path.join(snapshotDir, 'proof.json'),
    }),
    /untrusted_proof_location/,
  );
  await assert.rejects(
    () => verifyJointRecovery({
      sourceDir: f.sourceDir,
      snapshotDir,
      hostProof: validProof,
      hostAdapter: { ...host.adapter, trustPaths: [path.join(snapshotDir, 'nested')] },
    }),
    /untrusted_proof_location/,
  );

  // Bundled proof file physically placed inside snapshotDir -> rejected even without proofPath.
  const bundledFile = path.join(snapshotDir, 'host-proof.json');
  fs.writeFileSync(bundledFile, JSON.stringify(validProof));
  await assert.rejects(
    () => verifyJointRecovery({ sourceDir: f.sourceDir, snapshotDir, hostProof: validProof, hostAdapter: host.adapter }),
    /untrusted_proof_location/,
  );
  fs.unlinkSync(bundledFile);

  // Tampered signature / wrong signing key.
  const rogueKey = generateSyntheticHostKeyPair('rogue');
  const forgedProof = signSyntheticHostProof(
    { ...validProof, issuer: { ...validProof.issuer, key_id: rogueKey.key_id } },
    rogueKey,
  );
  await assert.rejects(
    () => verifyJointRecovery({ sourceDir: f.sourceDir, snapshotDir, hostProof: forgedProof, hostAdapter: host.adapter }),
    /invalid_proof_signature/,
  );

  // Expired proof.
  const expiredProof = host.issueProof(challenge, { issued_at: 1000, expires_at: 2000 });
  await assert.rejects(
    () => verifyJointRecovery({ sourceDir: f.sourceDir, snapshotDir, hostProof: expiredProof, hostAdapter: host.adapter }),
    /expired_host_proof/,
  );

  // Missing one of the 2 registered bindings -> incomplete_host_proof.
  const partialProof = host.issueProof(challenge, { bindings: [hostBindings[0]] });
  await assert.rejects(
    () => verifyJointRecovery({ sourceDir: f.sourceDir, snapshotDir, hostProof: partialProof, hostAdapter: host.adapter }),
    /incomplete_host_proof/,
  );

  // Host-owned binding missing document proof -> missing_host_document_proof.
  const noDocBindings = hostBindings.map(b =>
    b.binding_id === g2.binding.binding_id ? { ...b, document: { present: false, version: null, digest: null } } : b,
  );
  const noDocProof = host.issueProof(challenge, { bindings: noDocBindings });
  await assert.rejects(
    () => verifyJointRecovery({ sourceDir: f.sourceDir, snapshotDir, hostProof: noDocProof, hostAdapter: host.adapter }),
    /missing_host_document_proof/,
  );

  // Writers not stopped / outbox not drained.
  const activeWritersProof = host.issueProof(challenge, {
    local_state: { writers_stopped: false, outbox_drained: true, pending_outbox_count: 0, active_writers: 1 },
  });
  await assert.rejects(
    () => verifyJointRecovery({ sourceDir: f.sourceDir, snapshotDir, hostProof: activeWritersProof, hostAdapter: host.adapter }),
    /writers_not_stopped/,
  );
  const undrainedProof = host.issueProof(challenge, {
    local_state: { writers_stopped: true, outbox_drained: false, pending_outbox_count: 2, active_writers: 0 },
  });
  await assert.rejects(
    () => verifyJointRecovery({ sourceDir: f.sourceDir, snapshotDir, hostProof: undrainedProof, hostAdapter: host.adapter }),
    /outbox_not_drained/,
  );

  // Wrong controller_id in proof vs high-water -> high_water_mismatch.
  const wrongCtrlBindings = hostBindings.map((b, i) => (i === 0 ? { ...b, controller_id: 'other-ctrl' } : b));
  const wrongCtrlProof = host.issueProof(challenge, { bindings: wrongCtrlBindings });
  await assert.rejects(
    () => verifyJointRecovery({ sourceDir: f.sourceDir, snapshotDir, hostProof: wrongCtrlProof, hostAdapter: host.adapter }),
    /high_water_mismatch/,
  );

  // Wrong controller_id agreed by BOTH high-water and proof vs frozen PM -> binding_proof_mismatch.
  host.setHighWater({ library: identity, bindings: wrongCtrlBindings });
  await assert.rejects(
    () => verifyJointRecovery({ sourceDir: f.sourceDir, snapshotDir, hostProof: wrongCtrlProof, hostAdapter: host.adapter }),
    /binding_proof_mismatch/,
  );

  // Tampered withdrawal history agreed by BOTH high-water and proof vs frozen PM -> withdrawal_history_mismatch.
  const fakeWithdrawal = {
    ref: 'fake-ref',
    topic: '包管理器',
    revision: 'r-fake',
    visibility: 'default',
    withdrawn_at: 123456,
    evidence_ref: 'ev-fake',
  };
  const wrongWdBindings = hostBindings.map((b, i) => (
    i === 0
      ? {
          ...b,
          restrictions: {
            ...b.restrictions,
            withdrawal_count: 1,
            withdrawal_digest: fingerprint([fakeWithdrawal]),
            withdrawals: [fakeWithdrawal],
          },
        }
      : b
  ));
  host.setHighWater({ library: identity, bindings: wrongWdBindings });
  const wrongWdProof = host.issueProof(challenge, { bindings: wrongWdBindings });
  await assert.rejects(
    () => verifyJointRecovery({ sourceDir: f.sourceDir, snapshotDir, hostProof: wrongWdProof, hostAdapter: host.adapter }),
    /withdrawal_history_mismatch/,
  );
  host.setHighWater({ library: identity, bindings: hostBindings });

  // Stale high-water nonce (replayed high-water response ignoring challenge_nonce).
  const staleNonceAdapter = {
    ...host.adapter,
    readHighWater(ctx) {
      return { ...host.adapter.readHighWater(ctx), challenge_nonce: 'replayed-nonce' };
    },
  };
  await assert.rejects(
    () => verifyJointRecovery({ sourceDir: f.sourceDir, snapshotDir, hostProof: validProof, hostAdapter: staleNonceAdapter }),
    /invalid_high_water_nonce/,
  );

  // Read-only verification must not mutate source/snapshot or create SQLite WAL/SHM/journal sidecars.
  const dirState = dir => Object.fromEntries(
    fs.readdirSync(dir).sort().map(name => [name, digest(fs.readFileSync(path.join(dir, name)))]),
  );
  const beforeSource = dirState(f.sourceDir);
  const beforeSnap = dirState(snapshotDir);
  assert.equal(Object.keys(beforeSource).some(n => /-(?:wal|shm|journal)$/i.test(n)), false);
  assert.equal(Object.keys(beforeSnap).some(n => /-(?:wal|shm|journal)$/i.test(n)), false);

  const verifiedClean = await verifyJointRecovery({
    sourceDir: f.sourceDir,
    snapshotDir,
    hostProof: validProof,
    hostAdapter: host.adapter,
  });
  assert.equal(verifiedClean.ok, true);
  assert.deepEqual(dirState(f.sourceDir), beforeSource);
  assert.deepEqual(dirState(snapshotDir), beforeSnap);

  // Nonempty WAL/journal sidecar on source is rejected for immutable offline-clean verification.
  const sourceWal = path.join(f.sourceDir, 'prime.sqlite-wal');
  fs.writeFileSync(sourceWal, 'nonempty-wal');
  try {
    await assert.rejects(
      () => verifyJointRecovery({ sourceDir: f.sourceDir, snapshotDir, hostProof: validProof, hostAdapter: host.adapter }),
      /consistent_offline_copy_required/,
    );
  } finally {
    fs.unlinkSync(sourceWal);
  }
  assert.deepEqual(dirState(f.sourceDir), beforeSource);

  // New or wrong paths must fail closed without creating files or directories.
  const missingSource = path.join(f.base, 'verify-nonexistent-source');
  const emptySource = path.join(f.base, 'verify-empty-source');
  const missingSnap = path.join(f.base, 'verify-nonexistent-snap');
  fs.mkdirSync(emptySource);
  await assert.rejects(
    () => verifyJointRecovery({ sourceDir: missingSource, snapshotDir, hostProof: validProof, hostAdapter: host.adapter }),
    /missing_library/,
  );
  await assert.rejects(
    () => verifyJointRecovery({ sourceDir: emptySource, snapshotDir, hostProof: validProof, hostAdapter: host.adapter }),
    /missing_library/,
  );
  await assert.rejects(
    () => verifyJointRecovery({ sourceDir: f.sourceDir, snapshotDir: missingSnap, hostProof: validProof, hostAdapter: host.adapter }),
    /invalid_snapshot/,
  );
  assert.equal(fs.existsSync(missingSource), false);
  assert.deepEqual(fs.readdirSync(emptySource), []);
  assert.equal(fs.existsSync(missingSnap), false);
  assert.deepEqual(dirState(f.sourceDir), beforeSource);
});

test('4. blocks in-flight transfers, pending/unresolved restrictions, pending PM jobs, and replaced workspaces', async t => {
  // 4a. In-flight transfer (frozen, staged, committed without ack).
  {
    const f = createFixture(t, 'inflight');
    const db = f.openStore();
    const ws = f.makeWorkspace('w');
    const g = registerBinding(db, f.cfg, ws);
    const c = f.api(db, g);
    const pol = c.syncPolicy();
    const started = c.transferAction('begin', {
      transfer_id: 'tx-open',
      target_owner: 'host',
      source_revision: pol.scope_revision,
      writers_stopped: true,
      backup_verified: true,
      operations_settled: true,
    });
    f.closeStore(db);
    assert.throws(() => freezeJointRecovery(f.sourceDir), /in_flight_transfer/);

    // Advance to committed (still not acked) -> still blocked.
    const db2 = f.openStore();
    const c2 = f.api(db2, g);
    const pf = {
      manifest_digest: started.manifest_digest,
      source_revision: started.source_revision,
      target_revision: 'doc-1',
      restriction_digest: started.restriction_digest,
    };
    c2.transferAction('stage', { ...pf, received: true });
    c2.transferAction('commit', pf);
    f.closeStore(db2);
    assert.throws(() => freezeJointRecovery(f.sourceDir), /in_flight_transfer/);
  }

  // 4b. Unreconciled pending restriction (revoke / pause / unresolved withdrawal).
  {
    const f = createFixture(t, 'pending');
    const db = f.openStore();
    const ws = f.makeWorkspace('w');
    const g = registerBinding(db, f.cfg, ws);
    revokeProject(db, g.binding.binding_id);
    f.closeStore(db);
    assert.throws(() => freezeJointRecovery(f.sourceDir), /pending_restrictions/);
  }

  // 4c. Pending PM background job blocks freeze.
  {
    const f = createFixture(t, 'jobs');
    const db = f.openStore();
    const ws = f.makeWorkspace('w');
    registerBinding(db, f.cfg, ws);
    db.tx(() => {
      db.run("INSERT INTO sessions VALUES('s1','jarvis2','s1',?,'t')", ws);
      db.run("INSERT INTO turns VALUES('t1','s1',0,'user','hello',1,'fp',0,'i1','allow',?)", db.meta('epoch'));
      db.run("INSERT INTO jobs VALUES('t1',?,?,'work')", db.meta('epoch'), db.meta('generation'));
    });
    f.closeStore(db);
    assert.throws(() => freezeJointRecovery(f.sourceDir), /pending_pm_jobs/);
  }

  // 4d. Replaced workspace root (inadmissible directory identity) blocks freeze.
  {
    const f = createFixture(t, 'replaced-ws');
    const db = f.openStore();
    const ws = f.makeWorkspace('w');
    registerBinding(db, f.cfg, ws);
    f.closeStore(db);
    fs.renameSync(ws, ws + '-moved');
    fs.mkdirSync(ws);
    assert.throws(() => freezeJointRecovery(f.sourceDir), /workspace_not_admissible/);
  }
});

test('5. fresh external high-water at commit, whole-backup replay prevention, single-use claim, cross-directory & concurrent reuse', async t => {
  const f = createFixture(t, 'replay');
  const db = f.openStore();
  const ws = f.makeWorkspace('w');
  const g = registerBinding(db, f.cfg, ws);
  const c = f.api(db, g);
  c.commitTurn('op-1', '以后用 pnpm');
  const identity = db.identity();
  const hostBindings = buildHostBindingsFromStore(db);
  const snapshotDir = path.join(f.base, 'snap');
  coreRecovery.snapshot(db, snapshotDir);
  f.closeStore(db);

  // Take a whole-directory backup copy BEFORE freeze/recovery to test replay attack later.
  const wholeOldBackup = path.join(f.base, 'whole-old-backup');
  fs.cpSync(f.sourceDir, wholeOldBackup, { recursive: true });

  const challenge = freezeJointRecovery(f.sourceDir);
  const host = createSyntheticHostAdapter({
    trustDir: f.trustDir,
    highWater: { library: identity, bindings: hostBindings },
  });
  const hostProof = host.issueProof(challenge);

  // Wrong / nonexistent input paths MUST NOT create directories or empty SQLite DBs on any method.
  const missingFreeze = path.join(f.base, 'nonexistent-freeze');
  const missingVerify = path.join(f.base, 'nonexistent-verify');
  const missingStage = path.join(f.base, 'nonexistent-stage');
  const missingAbort = path.join(f.base, 'nonexistent-abort');
  const missingCommit = path.join(f.base, 'nonexistent-commit');
  const missingAck = path.join(f.base, 'nonexistent-ack');
  const missingInspect = path.join(f.base, 'nonexistent-inspect');
  assert.throws(() => freezeJointRecovery(missingFreeze), /missing_library/);
  await assert.rejects(
    () => verifyJointRecovery({ sourceDir: missingVerify, snapshotDir, hostProof, hostAdapter: host.adapter }),
    /missing_library/,
  );
  await assert.rejects(
    () => stageJointRecovery({
      sourceDir: missingStage,
      snapshotDir,
      destinationDir: path.join(f.base, 'never-created-dest'),
      hostProof,
      hostAdapter: host.adapter,
    }),
    /missing_library/,
  );
  assert.throws(() => abortJointRecovery({ sourceDir: missingAbort }), /missing_library/);
  await assert.rejects(
    () => commitJointRecovery({
      sourceDir: missingCommit,
      destinationDir: path.join(f.base, 'never-dest-c'),
      hostProof,
      hostAdapter: host.adapter,
    }),
    /missing_library/,
  );
  await assert.rejects(
    () => ackJointRecovery({
      sourceDir: missingAck,
      destinationDir: path.join(f.base, 'never-dest-a'),
      hostAdapter: host.adapter,
    }),
    /missing_library/,
  );
  assert.throws(() => inspectJointRecovery({ sourceDir: missingInspect }), /missing_library/);
  for (const p of [
    missingFreeze,
    missingVerify,
    missingStage,
    missingAbort,
    missingCommit,
    missingAck,
    missingInspect,
    path.join(f.base, 'never-created-dest'),
  ]) {
    assert.equal(fs.existsSync(p), false, 'wrong input path must not be created: ' + p);
  }

  // Destination inside managed workspace or existing dir rejected.
  await assert.rejects(
    () => stageJointRecovery({
      sourceDir: f.sourceDir,
      snapshotDir,
      destinationDir: path.join(ws, 'nested-dest'),
      hostProof,
      hostAdapter: host.adapter,
    }),
    /destination_inside_managed_workspace/,
  );
  const existingDest = path.join(f.base, 'already-exists');
  fs.mkdirSync(existingDest);
  await assert.rejects(
    () => stageJointRecovery({
      sourceDir: f.sourceDir,
      snapshotDir,
      destinationDir: existingDest,
      hostProof,
      hostAdapter: host.adapter,
    }),
    /target_exists/,
  );

  // Stage to fresh destination destA.
  const destA = path.join(f.base, 'dest-a');
  const stagedA = await stageJointRecovery({
    sourceDir: f.sourceDir,
    snapshotDir,
    destinationDir: destA,
    hostProof,
    hostAdapter: host.adapter,
  });

  // Cannot stage a second destination while already staged.
  await assert.rejects(
    () => stageJointRecovery({
      sourceDir: f.sourceDir,
      snapshotDir,
      destinationDir: path.join(f.base, 'dest-b'),
      hostProof,
      hostAdapter: host.adapter,
    }),
    /recovery_already_staged/,
  );

  // Cross-directory reuse: copying staged destA to destCopy and committing destCopy fails.
  const destCopy = path.join(f.base, 'dest-copy');
  fs.cpSync(destA, destCopy, { recursive: true });
  await assert.rejects(
    () => commitJointRecovery({
      sourceDir: f.sourceDir,
      destinationDir: destCopy,
      recoveryId: challenge.recovery_id,
      hostProof,
      hostAdapter: host.adapter,
    }),
    /destination_mismatch/,
  );

  // Fresh high-water drift between stage and commit blocks commit BEFORE retiring source.
  host.setHighWater({
    library: identity,
    local_state: { writers_stopped: false, outbox_drained: true, pending_outbox_count: 0, active_writers: 1 },
    bindings: hostBindings,
  });
  await assert.rejects(
    () => commitJointRecovery({
      sourceDir: f.sourceDir,
      destinationDir: destA,
      recoveryId: challenge.recovery_id,
      hostProof,
      hostAdapter: host.adapter,
    }),
    /writers_not_stopped/,
  );
  assert.equal(inspectJointRecovery({ sourceDir: f.sourceDir }).source.state, 'frozen');

  // Restore clean high-water; cannot swap to a different host key/issuer after stage.
  host.setHighWater({ library: identity, bindings: hostBindings });
  const rogueHost = createSyntheticHostAdapter({
    trustDir: path.join(f.base, 'rogue-trust'),
    host_id: 'rogue-host-2',
    highWater: { library: identity, bindings: hostBindings },
  });
  await assert.rejects(
    () => commitJointRecovery({
      sourceDir: f.sourceDir,
      destinationDir: destA,
      recoveryId: challenge.recovery_id,
      hostProof,
      hostAdapter: rogueHost.adapter,
    }),
    /host_issuer_mismatch|invalid_proof_signature/,
  );
  const swappedKeySameTrust = {
    ...host.adapter,
    verifyAttestation: rogueHost.adapter.verifyAttestation,
  };
  await assert.rejects(
    () => commitJointRecovery({
      sourceDir: f.sourceDir,
      destinationDir: destA,
      recoveryId: challenge.recovery_id,
      hostProof,
      hostAdapter: swappedKeySameTrust,
    }),
    /invalid_proof_signature/,
  );

  // Simulate concurrent claim lock held -> enters irreversible 'claiming', rejects concurrent lock, forbids abort, then resumes cleanly.
  const heldLock = new DatabaseSync(path.join(f.trustDir, 'claims-lock.sqlite'));
  heldLock.exec('BEGIN IMMEDIATE');
  try {
    await assert.rejects(
      () => commitJointRecovery({
        sourceDir: f.sourceDir,
        destinationDir: destA,
        recoveryId: challenge.recovery_id,
        hostProof,
        hostAdapter: host.adapter,
      }),
      /concurrent_recovery_conflict/,
    );
    assert.throws(() => abortJointRecovery({ sourceDir: f.sourceDir }), /decision_final/);
  } finally {
    heldLock.exec('ROLLBACK');
    heldLock.close();
  }

  // Now commit succeeds; swapping host key/issuer before ack is also rejected.
  await commitJointRecovery({
    sourceDir: f.sourceDir,
    destinationDir: destA,
    recoveryId: challenge.recovery_id,
    hostProof,
    hostAdapter: host.adapter,
  });
  await assert.rejects(
    () => ackJointRecovery({
      sourceDir: f.sourceDir,
      destinationDir: destA,
      recoveryId: challenge.recovery_id,
      hostAdapter: rogueHost.adapter,
    }),
    /host_issuer_mismatch|invalid_proof_signature/,
  );
  await assert.rejects(
    () => ackJointRecovery({
      sourceDir: f.sourceDir,
      destinationDir: destA,
      recoveryId: challenge.recovery_id,
      hostAdapter: swappedKeySameTrust,
    }),
    /invalid_proof_signature/,
  );
  await ackJointRecovery({
    sourceDir: f.sourceDir,
    destinationDir: destA,
    recoveryId: challenge.recovery_id,
    hostAdapter: host.adapter,
  });

  // Single-use claim: reusing proof_id or old_generation on another destination fails.
  assert.throws(
    () => host.adapter.claimRecovery({
      recovery_id: 'other-rec',
      freeze_id: 'other-freeze',
      library_id: identity.library_id,
      old_generation: identity.generation,
      new_generation: 'other-gen',
      proof_id: hostProof.proof_id,
      proof_digest: hostProof.payload_digest,
      source_checkpoint_digest: challenge.freeze_checkpoint_digest,
      destination_dir: destCopy,
      destination_identity: '0/0',
      target_checkpoint_digest: stagedA.target_checkpoint_digest,
      rotated_epochs: stagedA.rotated_epochs,
    }),
    /stale_library_replay|proof_already_claimed/,
  );

  // Whole-backup replay attack: restore old whole directory back into original path and try to freeze + recover.
  fs.rmSync(f.sourceDir, { recursive: true, force: true, maxRetries: 5 });
  fs.cpSync(wholeOldBackup, f.sourceDir, { recursive: true });
  const replayedChallenge = freezeJointRecovery(f.sourceDir);
  const replayedProof = host.issueProof(replayedChallenge, {
    library: {
      library_id: replayedChallenge.library_id,
      generation: replayedChallenge.generation,
      freeze_checkpoint_digest: replayedChallenge.freeze_checkpoint_digest,
      event_seq: replayedChallenge.event_seq,
      event_chain: replayedChallenge.event_chain,
    },
    bindings: hostBindings,
  });
  await assert.rejects(
    () => verifyJointRecovery({
      sourceDir: f.sourceDir,
      snapshotDir,
      hostProof: replayedProof,
      hostAdapter: host.adapter,
    }),
    /stale_library_replay/,
  );
});

test('6. explicit pre-decision abort, forbidden post-commit abort, and crash-resumable commit/ack across all crash windows', async t => {
  // 6a. Pre-decision abort re-opens source, marks staged dest aborted, invalidates old freeze challenge.
  {
    const f = createFixture(t, 'abort');
    const db = f.openStore();
    const ws = f.makeWorkspace('w');
    const g = registerBinding(db, f.cfg, ws);
    f.api(db, g).commitTurn('op-1', '以后用 pnpm');
    const identity = db.identity();
    const hostBindings = buildHostBindingsFromStore(db);
    const snapshotDir = path.join(f.base, 'snap');
    coreRecovery.snapshot(db, snapshotDir);
    f.closeStore(db);

    const challenge = freezeJointRecovery(f.sourceDir);
    const host = createSyntheticHostAdapter({
      trustDir: f.trustDir,
      highWater: { library: identity, bindings: hostBindings },
    });
    const hostProof = host.issueProof(challenge);
    const destDir = path.join(f.base, 'aborted-dest');
    await stageJointRecovery({
      sourceDir: f.sourceDir,
      snapshotDir,
      destinationDir: destDir,
      hostProof,
      hostAdapter: host.adapter,
    });

    // Wrong destinationDir passed to abort -> rejected, source stays frozen.
    const wrongDest = path.join(f.base, 'wrong-dest');
    fs.mkdirSync(wrongDest);
    assert.throws(
      () => abortJointRecovery({ sourceDir: f.sourceDir, recoveryId: challenge.recovery_id, destinationDir: wrongDest }),
      /destination_mismatch/,
    );
    assert.throws(() => new CoreStore(f.sourceDir), /library_restricted/);

    // Pre-claim commit failure (fresh high-water drift) keeps source abortable.
    host.setHighWater({
      library: identity,
      local_state: { writers_stopped: false, outbox_drained: true, pending_outbox_count: 0, active_writers: 1 },
      bindings: hostBindings,
    });
    await assert.rejects(
      () => commitJointRecovery({
        sourceDir: f.sourceDir,
        destinationDir: destDir,
        recoveryId: challenge.recovery_id,
        hostProof,
        hostAdapter: host.adapter,
      }),
      /writers_not_stopped/,
    );
    host.setHighWater({ library: identity, bindings: hostBindings });

    const aborted = abortJointRecovery({ sourceDir: f.sourceDir, recoveryId: challenge.recovery_id });
    assert.equal(aborted.status, 'aborted');
    assert.equal(aborted.state, 'open');
    assert.equal(aborted.destination_aborted, true);
    assert.throws(() => new CoreStore(destDir), /library_restricted/);

    // Source re-opened cleanly with rotated checkpoint, and aborted proof/destination cannot commit.
    const reopened = f.openStore(f.sourceDir);
    reopened.assertOpen();
    f.closeStore(reopened);
    await assert.rejects(
      () => commitJointRecovery({
        sourceDir: f.sourceDir,
        destinationDir: destDir,
        recoveryId: challenge.recovery_id,
        hostProof,
        hostAdapter: host.adapter,
      }),
      /library_not_frozen_for_recovery/,
    );
  }

  // 6a-2. Missing or replaced staged directory on abort MUST fail closed without opening source.
  {
    const f = createFixture(t, 'abort-missing-dest');
    const db = f.openStore();
    const ws = f.makeWorkspace('w');
    const g = registerBinding(db, f.cfg, ws);
    f.api(db, g).commitTurn('op-m1', '以后用 pnpm');
    const identity = db.identity();
    const hostBindings = buildHostBindingsFromStore(db);
    const snapshotDir = path.join(f.base, 'snap');
    coreRecovery.snapshot(db, snapshotDir);
    f.closeStore(db);

    const challenge = freezeJointRecovery(f.sourceDir);
    const host = createSyntheticHostAdapter({
      trustDir: f.trustDir,
      highWater: { library: identity, bindings: hostBindings },
    });
    const hostProof = host.issueProof(challenge);
    const destDir = path.join(f.base, 'staged-removed');
    await stageJointRecovery({
      sourceDir: f.sourceDir,
      snapshotDir,
      destinationDir: destDir,
      hostProof,
      hostAdapter: host.adapter,
    });

    // Delete staged directory -> abort MUST fail and leave source frozen.
    const movedAway = path.join(f.base, 'moved-away');
    fs.renameSync(destDir, movedAway);
    assert.throws(() => abortJointRecovery({ sourceDir: f.sourceDir }), /destination_mismatch/);
    assert.throws(() => new CoreStore(f.sourceDir), /library_restricted/);

    // Replace staged directory with a fresh directory at the same path (different dev/ino) -> abort MUST fail.
    fs.mkdirSync(destDir);
    assert.throws(() => abortJointRecovery({ sourceDir: f.sourceDir }), /destination_identity_mismatch/);
    assert.throws(() => new CoreStore(f.sourceDir), /library_restricted/);
  }

  // 6b. Crash-resume across every commit & ack crash window (including beforeClaim/afterClaim abort denial & lost claim ack).
  const crashCases = [
    ['beforeClaim', 'commit'],
    ['afterClaim', 'commit'],
    ['afterSourceCommitStart', 'commit'],
    ['afterDestinationCommitted', 'commit'],
    ['afterConfirmPublish', 'ack'],
    ['beforeWriteTargetCheckpoint', 'ack'],
    ['afterOpenDestination', 'ack'],
  ];

  for (const [hookName, phase] of crashCases) {
    const f = createFixture(t, 'crash-' + hookName);
    const db = f.openStore();
    const ws = f.makeWorkspace('w');
    const g = registerBinding(db, f.cfg, ws);
    f.api(db, g).commitTurn('op-c-' + hookName, '以后用 pnpm');
    const identity = db.identity();
    const hostBindings = buildHostBindingsFromStore(db);
    const snapshotDir = path.join(f.base, 'snap');
    coreRecovery.snapshot(db, snapshotDir);
    f.closeStore(db);

    const challenge = freezeJointRecovery(f.sourceDir);
    const host = createSyntheticHostAdapter({
      trustDir: f.trustDir,
      highWater: { library: identity, bindings: hostBindings },
    });
    const hostProof = host.issueProof(challenge);
    const destDir = path.join(f.base, 'dest');
    await stageJointRecovery({
      sourceDir: f.sourceDir,
      snapshotDir,
      destinationDir: destDir,
      hostProof,
      hostAdapter: host.adapter,
    });

    if (phase === 'commit') {
      await assert.rejects(
        () => commitJointRecovery({
          sourceDir: f.sourceDir,
          destinationDir: destDir,
          recoveryId: challenge.recovery_id,
          hostProof,
          hostAdapter: host.adapter,
          _testHooks: { [hookName]: () => { throw new Error('simulated_crash_' + hookName); } },
        }),
        new RegExp('simulated_crash_' + hookName),
      );

      // Verify zero open writers at crash point, and EVERY post-claiming window permanently forbids abort.
      assert.throws(() => new CoreStore(f.sourceDir), /library_restricted/);
      assert.throws(() => new CoreStore(destDir), /library_restricted/);
      assert.throws(() => abortJointRecovery({ sourceDir: f.sourceDir }), /decision_final/);

      // Resume commit and finish ack.
      const resumed = await commitJointRecovery({
        sourceDir: f.sourceDir,
        destinationDir: destDir,
        recoveryId: challenge.recovery_id,
        hostProof,
        hostAdapter: host.adapter,
      });
      assert.equal(resumed.status, 'committed');
      const acked = await ackJointRecovery({
        sourceDir: f.sourceDir,
        destinationDir: destDir,
        recoveryId: challenge.recovery_id,
        hostAdapter: host.adapter,
      });
      assert.equal(acked.status, 'acked');
    } else {
      await commitJointRecovery({
        sourceDir: f.sourceDir,
        destinationDir: destDir,
        recoveryId: challenge.recovery_id,
        hostProof,
        hostAdapter: host.adapter,
      });
      assert.throws(() => abortJointRecovery({ sourceDir: f.sourceDir }), /decision_final/);

      await assert.rejects(
        () => ackJointRecovery({
          sourceDir: f.sourceDir,
          destinationDir: destDir,
          recoveryId: challenge.recovery_id,
          hostAdapter: host.adapter,
          _testHooks: { [hookName]: () => { throw new Error('simulated_crash_' + hookName); } },
        }),
        new RegExp('simulated_crash_' + hookName),
      );

      // Source MUST stay closed; beforeWriteTargetCheckpoint MUST fail closed on destination too.
      assert.throws(() => new CoreStore(f.sourceDir), /library_restricted/);
      if (hookName === 'beforeWriteTargetCheckpoint') {
        assert.throws(() => new CoreStore(destDir), /project_checkpoint_mismatch/);
      } else if (hookName === 'afterConfirmPublish') {
        assert.throws(() => new CoreStore(destDir), /library_restricted/);
      }

      // Resume ack cleanly.
      const resumedAck = await ackJointRecovery({
        sourceDir: f.sourceDir,
        destinationDir: destDir,
        recoveryId: challenge.recovery_id,
        hostAdapter: host.adapter,
      });
      assert.equal(resumedAck.status, 'acked');
    }

    // Destination opens cleanly; source stays permanently retired.
    assert.throws(() => new CoreStore(f.sourceDir), /library_restricted/);
    const opened = f.openStore(destDir);
    opened.assertOpen();
    f.closeStore(opened);
  }

  // 6c. Lost claim acknowledgment (host consumes claim then response drops): abort denied, idempotent resume succeeds.
  {
    const f = createFixture(t, 'lost-claim-ack');
    const db = f.openStore();
    const ws = f.makeWorkspace('w');
    const g = registerBinding(db, f.cfg, ws);
    f.api(db, g).commitTurn('op-lca', '以后用 pnpm');
    const identity = db.identity();
    const hostBindings = buildHostBindingsFromStore(db);
    const snapshotDir = path.join(f.base, 'snap');
    coreRecovery.snapshot(db, snapshotDir);
    f.closeStore(db);

    const challenge = freezeJointRecovery(f.sourceDir);
    const host = createSyntheticHostAdapter({
      trustDir: f.trustDir,
      highWater: { library: identity, bindings: hostBindings },
    });
    const hostProof = host.issueProof(challenge);
    const destDir = path.join(f.base, 'dest-lca');
    await stageJointRecovery({
      sourceDir: f.sourceDir,
      snapshotDir,
      destinationDir: destDir,
      hostProof,
      hostAdapter: host.adapter,
    });

    const lostAckAdapter = {
      ...host.adapter,
      claimRecovery(claim) {
        host.adapter.claimRecovery(claim);
        throw new Error('simulated_lost_claim_ack');
      },
    };
    await assert.rejects(
      () => commitJointRecovery({
        sourceDir: f.sourceDir,
        destinationDir: destDir,
        recoveryId: challenge.recovery_id,
        hostProof,
        hostAdapter: lostAckAdapter,
      }),
      /simulated_lost_claim_ack/,
    );
    assert.equal(inspectJointRecovery({ sourceDir: f.sourceDir }).source.recovery.status, 'claiming');
    assert.throws(() => abortJointRecovery({ sourceDir: f.sourceDir }), /decision_final/);

    const resumed = await commitJointRecovery({
      sourceDir: f.sourceDir,
      destinationDir: destDir,
      recoveryId: challenge.recovery_id,
      hostProof,
      hostAdapter: host.adapter,
    });
    assert.equal(resumed.status, 'committed');
    const acked = await ackJointRecovery({
      sourceDir: f.sourceDir,
      destinationDir: destDir,
      recoveryId: challenge.recovery_id,
      hostAdapter: host.adapter,
    });
    assert.equal(acked.status, 'acked');
  }

  // 6d. Tampering with staged destination or frozen source bodies while keeping checkpoint & marker unchanged fails closed (before & after crash).
  {
    const f = createFixture(t, 'tamper-staged');
    const db = f.openStore();
    const ws = f.makeWorkspace('w');
    const g = registerBinding(db, f.cfg, ws);
    f.api(db, g).commitTurn('op-t1', '以后用 pnpm');
    const identity = db.identity();
    const hostBindings = buildHostBindingsFromStore(db);
    const snapshotDir = path.join(f.base, 'snap');
    coreRecovery.snapshot(db, snapshotDir);
    f.closeStore(db);

    const challenge = freezeJointRecovery(f.sourceDir);
    const host = createSyntheticHostAdapter({
      trustDir: f.trustDir,
      highWater: { library: identity, bindings: hostBindings },
    });
    const hostProof = host.issueProof(challenge);
    const destDir = path.join(f.base, 'dest-tampered');
    await stageJointRecovery({
      sourceDir: f.sourceDir,
      snapshotDir,
      destinationDir: destDir,
      hostProof,
      hostAdapter: host.adapter,
    });

    // Silently inject a rogue external grant into staged destination with checkpoint & marker unchanged.
    const rawDest = new DatabaseSync(path.join(destDir, 'prime.sqlite'));
    try {
      rawDest.prepare("INSERT INTO grants VALUES('rogue','g-rogue','deadbeef','[\"read\"]')").run();
    } finally {
      rawDest.close();
    }
    await assert.rejects(
      () => commitJointRecovery({
        sourceDir: f.sourceDir,
        destinationDir: destDir,
        recoveryId: challenge.recovery_id,
        hostProof,
        hostAdapter: host.adapter,
      }),
      /destination_state_drifted/,
    );
    assert.throws(() => abortJointRecovery({ sourceDir: f.sourceDir }), /destination_state_drifted/);
    assert.throws(() => new CoreStore(f.sourceDir), /library_restricted/);
  }

  {
    const f = createFixture(t, 'tamper-after-crash');
    const db = f.openStore();
    const ws = f.makeWorkspace('w');
    const g = registerBinding(db, f.cfg, ws);
    f.api(db, g).commitTurn('op-tc1', '以后用 pnpm');
    const identity = db.identity();
    const hostBindings = buildHostBindingsFromStore(db);
    const snapshotDir = path.join(f.base, 'snap');
    coreRecovery.snapshot(db, snapshotDir);
    f.closeStore(db);

    const challenge = freezeJointRecovery(f.sourceDir);
    const host = createSyntheticHostAdapter({
      trustDir: f.trustDir,
      highWater: { library: identity, bindings: hostBindings },
    });
    const hostProof = host.issueProof(challenge);
    const destDir = path.join(f.base, 'dest-crash-tamper');
    await stageJointRecovery({
      sourceDir: f.sourceDir,
      snapshotDir,
      destinationDir: destDir,
      hostProof,
      hostAdapter: host.adapter,
    });
    await commitJointRecovery({
      sourceDir: f.sourceDir,
      destinationDir: destDir,
      recoveryId: challenge.recovery_id,
      hostProof,
      hostAdapter: host.adapter,
    });
    await assert.rejects(
      () => ackJointRecovery({
        sourceDir: f.sourceDir,
        destinationDir: destDir,
        recoveryId: challenge.recovery_id,
        hostAdapter: host.adapter,
        _testHooks: { beforeWriteTargetCheckpoint: () => { throw new Error('simulated_crash_before_cp'); } },
      }),
      /simulated_crash_before_cp/,
    );

    // Tamper with j1_entries body after crash while leaving checkpoint & marker unchanged -> ack resume MUST reject.
    const rawDest = new DatabaseSync(path.join(destDir, 'prime.sqlite'));
    try {
      const row = rawDest.prepare('SELECT scope, ref, item FROM j1_entries LIMIT 1').get();
      const tampered = { ...JSON.parse(row.item), value: 'npm' };
      rawDest.prepare('UPDATE j1_entries SET item=? WHERE scope=? AND ref=?').run(
        JSON.stringify(tampered),
        row.scope,
        row.ref,
      );
    } finally {
      rawDest.close();
    }
    await assert.rejects(
      () => ackJointRecovery({
        sourceDir: f.sourceDir,
        destinationDir: destDir,
        recoveryId: challenge.recovery_id,
        hostAdapter: host.adapter,
      }),
      /destination_state_drifted/,
    );
    assert.throws(() => new CoreStore(destDir), /project_checkpoint_mismatch/);
  }

  {
    const f = createFixture(t, 'tamper-frozen-source');
    const db = f.openStore();
    const ws = f.makeWorkspace('w');
    const g = registerBinding(db, f.cfg, ws);
    f.api(db, g).commitTurn('op-ts1', '以后用 pnpm');
    const identity = db.identity();
    const hostBindings = buildHostBindingsFromStore(db);
    const snapshotDir = path.join(f.base, 'snap');
    coreRecovery.snapshot(db, snapshotDir);
    f.closeStore(db);

    const challenge = freezeJointRecovery(f.sourceDir);
    const host = createSyntheticHostAdapter({
      trustDir: f.trustDir,
      highWater: { library: identity, bindings: hostBindings },
    });
    const hostProof = host.issueProof(challenge);
    const destDir = path.join(f.base, 'dest-src-tamper');
    await stageJointRecovery({
      sourceDir: f.sourceDir,
      snapshotDir,
      destinationDir: destDir,
      hostProof,
      hostAdapter: host.adapter,
    });

    // Silently alter frozen source j1_history while keeping checkpoint & events unchanged -> commit MUST reject.
    const rawSrc = new DatabaseSync(path.join(f.sourceDir, 'prime.sqlite'));
    try {
      rawSrc.prepare("UPDATE j1_history SET content='tampered-source' WHERE role='user'").run();
    } finally {
      rawSrc.close();
    }
    await assert.rejects(
      () => commitJointRecovery({
        sourceDir: f.sourceDir,
        destinationDir: destDir,
        recoveryId: challenge.recovery_id,
        hostProof,
        hostAdapter: host.adapter,
      }),
      /source_state_drifted/,
    );
  }
});

test('7. packed distribution includes joint recovery CLI/docs and offline CLI executes two-step signed host handshake without host private key', async t => {
  const {
    HOST_HIGH_WATER_SCHEMA,
    HOST_PROOF_SCHEMA,
    HOST_PUBLISH_RECEIPT_SCHEMA,
    HOST_TRUST_SCHEMA,
    computePublicKeyDigest,
    signSyntheticHighWater,
    signSyntheticPublishReceipt,
  } = await import('../src/project-recovery.mjs');

  const f = createFixture(t, 'cli');
  const packed = path.join(f.base, 'packed');
  const packScript = fileURLToPath(new URL('../scripts/pack-core.mjs', import.meta.url));
  execFileSync(process.execPath, [packScript, packed], {
    env: f.env,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 10000,
  });

  for (const rel of ['src/project-recovery.mjs', 'scripts/project-recovery.mjs', 'docs/joint-recovery.md']) {
    assert.equal(fs.existsSync(path.join(packed, rel)), true, 'missing packed file: ' + rel);
  }
  const packedPkg = JSON.parse(fs.readFileSync(path.join(packed, 'package.json'), 'utf8'));
  assert.equal(packedPkg.scripts['project:recovery'], 'node ./scripts/project-recovery.mjs');

  const db = f.openStore();
  const ws = f.makeWorkspace('w');
  const g = registerBinding(db, f.cfg, ws);
  f.api(db, g).commitTurn('op-cli', '以后用 pnpm');
  const identity = db.identity();
  const hostBindings = buildHostBindingsFromStore(db);
  const snapshotDir = path.join(f.base, 'snap');
  coreRecovery.snapshot(db, snapshotDir);
  f.closeStore(db);

  const cli = (...args) => JSON.parse(
    execFileSync(process.execPath, [path.join(packed, 'scripts/project-recovery.mjs'), ...args], {
      cwd: packed,
      env: f.env,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 10000,
    }),
  );
  const cliFail = (...args) => {
    let caught = null;
    try {
      execFileSync(process.execPath, [path.join(packed, 'scripts/project-recovery.mjs'), ...args], {
        cwd: packed,
        env: f.env,
        windowsHide: true,
        encoding: 'utf8',
        timeout: 10000,
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, `expected CLI failure for: ${args.join(' ')}`);
    assert.notEqual(caught.status, 0);
    return JSON.parse(String(caught.stderr || '').trim());
  };

  // CLI freeze writes challenge file.
  const challengeFile = path.join(f.base, 'challenge.json');
  const challenge = cli('freeze', f.sourceDir, challengeFile);
  assert.equal(challenge.status, 'frozen');
  assert.equal(JSON.parse(fs.readFileSync(challengeFile, 'utf8')).recovery_id, challenge.recovery_id);

  // Test-only external host signer (private key stays strictly in test process, never in trustDir or CLI).
  const extKey = generateSyntheticHostKeyPair('ext-signer-k1');
  const extKind = 'jarvis2-host';
  const extHostId = 'ext-jarvis-host-1';
  const extIssuer = { adapter_kind: extKind, host_id: extHostId, key_id: extKey.key_id };
  const localState = { writers_stopped: true, outbox_drained: true, pending_outbox_count: 0, active_writers: 0 };

  fs.mkdirSync(f.trustDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(f.trustDir, 'host-public-key.pem'), extKey.publicKeyPem, 'utf8');
  fs.writeFileSync(
    path.join(f.trustDir, 'host-trust.json'),
    JSON.stringify(
      {
        schema: HOST_TRUST_SCHEMA,
        adapter_kind: extKind,
        host_id: extHostId,
        key_id: extKey.key_id,
        public_key_sha256: computePublicKeyDigest(extKey.publicKeyPem),
      },
      null,
      2,
    ),
  );

  const nowProof = Date.now();
  const hostProof = signSyntheticHostProof(
    {
      schema: HOST_PROOF_SCHEMA,
      proof_id: 'ext-proof-1',
      recovery_id: challenge.recovery_id,
      freeze_id: challenge.freeze_id,
      issued_at: nowProof,
      expires_at: nowProof + 3_600_000,
      issuer: extIssuer,
      library: {
        library_id: challenge.library_id,
        generation: challenge.generation,
        freeze_checkpoint_digest: challenge.freeze_checkpoint_digest,
        event_seq: challenge.event_seq,
        event_chain: challenge.event_chain,
      },
      local_state: localState,
      bindings: hostBindings,
    },
    extKey,
  );
  const proofFile = path.join(f.base, 'host-proof.json');
  fs.writeFileSync(proofFile, JSON.stringify(hostProof, null, 2));

  let hwVersion = 0;
  const signHighWaterFromChallenge = (challengeInfo, overrides = {}, keyPair = extKey) => {
    const ch = JSON.parse(fs.readFileSync(challengeInfo.challenge_path, 'utf8'));
    const nowMs = Date.now();
    const signed = signSyntheticHighWater(
      {
        schema: HOST_HIGH_WATER_SCHEMA,
        high_water_version: ++hwVersion,
        updated_at: nowMs,
        expires_at: nowMs + 300_000,
        checked_at: nowMs,
        challenge_nonce: ch.challenge_nonce,
        operation: ch.operation,
        issuer: extIssuer,
        library: {
          library_id: ch.library.library_id,
          generation: ch.library.generation,
          checkpoint_digest: ch.library.freeze_checkpoint_digest,
        },
        local_state: localState,
        bindings: hostBindings,
        ...overrides,
      },
      keyPair,
    );
    fs.writeFileSync(challengeInfo.response_path, JSON.stringify(signed, null, 2));
    return signed;
  };

  let pubSeq = 0;
  const signPublishFromChallenge = (challengeInfo, overrides = {}, keyPair = extKey) => {
    const ch = JSON.parse(fs.readFileSync(challengeInfo.challenge_path, 'utf8'));
    const nowMs = Date.now();
    const signed = signSyntheticPublishReceipt(
      {
        schema: HOST_PUBLISH_RECEIPT_SCHEMA,
        receipt_id: `ext-pub-${++pubSeq}`,
        challenge_nonce: ch.challenge_nonce,
        confirmed_at: nowMs,
        expires_at: nowMs + 300_000,
        operation: ch.operation,
        issuer: extIssuer,
        publish: ch.publish,
        ...overrides,
      },
      keyPair,
    );
    fs.writeFileSync(challengeInfo.response_path, JSON.stringify(signed, null, 2));
    return signed;
  };

  // CLI flags cannot select or override adapter kind / synthetic mode.
  assert.equal(
    cliFail('--adapter-kind', 'synthetic-test-host', 'verify', f.sourceDir, snapshotDir, proofFile, f.trustDir).error,
    'invalid_arguments',
  );

  // Legacy static high-water.json in trustDir NEVER satisfies fresh challenge handshake.
  const oldStaticHw = signSyntheticHighWater(
    {
      schema: HOST_HIGH_WATER_SCHEMA,
      high_water_version: 1,
      updated_at: nowProof,
      expires_at: nowProof + 3_600_000,
      issuer: extIssuer,
      library: { library_id: identity.library_id, generation: identity.generation, checkpoint_digest: null },
      local_state: localState,
      bindings: hostBindings,
    },
    extKey,
  );
  fs.writeFileSync(path.join(f.trustDir, 'high-water.json'), JSON.stringify(oldStaticHw, null, 2));

  // Verify step 1: writes pending challenge and fails specifically with host_response_required.
  const verifyChallenge = cliFail('verify', f.sourceDir, snapshotDir, proofFile, f.trustDir);
  assert.equal(verifyChallenge.error, 'host_response_required');
  assert.equal(verifyChallenge.challenge_kind, 'high_water');
  assert.equal(verifyChallenge.phase, 'verify');
  assert.equal(fs.existsSync(verifyChallenge.challenge_path), true);
  // Retrying with only legacy static high-water.json still fails with host_response_required.
  assert.equal(cliFail('verify', f.sourceDir, snapshotDir, proofFile, f.trustDir).error, 'host_response_required');

  // Negative cases on verify response:
  // 1) Old static response copied directly (missing signed challenge_nonce/checked_at/operation).
  fs.writeFileSync(verifyChallenge.response_path, JSON.stringify(oldStaticHw, null, 2));
  assert.equal(cliFail('verify', f.sourceDir, snapshotDir, proofFile, f.trustDir).error, 'invalid_fields');

  // 2) Old static signed payload with unsigned challenge_nonce/checked_at/operation injected.
  const vCh = JSON.parse(fs.readFileSync(verifyChallenge.challenge_path, 'utf8'));
  fs.writeFileSync(
    verifyChallenge.response_path,
    JSON.stringify(
      {
        ...oldStaticHw,
        checked_at: Date.now(),
        challenge_nonce: vCh.challenge_nonce,
        operation: vCh.operation,
        library: { ...oldStaticHw.library, checkpoint_digest: vCh.library.freeze_checkpoint_digest },
      },
      null,
      2,
    ),
  );
  assert.equal(cliFail('verify', f.sourceDir, snapshotDir, proofFile, f.trustDir).error, 'invalid_proof_signature');

  // 3) Signed response with null checkpoint_digest rejected for real file trust.
  signHighWaterFromChallenge(verifyChallenge, {
    library: { library_id: identity.library_id, generation: identity.generation, checkpoint_digest: null },
  });
  assert.equal(cliFail('verify', f.sourceDir, snapshotDir, proofFile, f.trustDir).error, 'missing_checkpoint_digest');

  // 4) Signed response bound to wrong operation phase rejected.
  signHighWaterFromChallenge(verifyChallenge, { operation: { ...vCh.operation, phase: 'stage' } });
  assert.equal(cliFail('verify', f.sourceDir, snapshotDir, proofFile, f.trustDir).error, 'high_water_operation_mismatch');

  // 5) Signed response with stale checked_at rejected.
  signHighWaterFromChallenge(verifyChallenge, { checked_at: Date.now() - 120_000 });
  assert.equal(cliFail('verify', f.sourceDir, snapshotDir, proofFile, f.trustDir).error, 'stale_high_water');

  // Legitimate external host reply for verify succeeds and consumes challenge once.
  const savedVerifyResponse = signHighWaterFromChallenge(verifyChallenge);
  const verified = cli('verify', f.sourceDir, snapshotDir, proofFile, f.trustDir);
  assert.equal(verified.ok, true);
  assert.equal(fs.existsSync(verifyChallenge.challenge_path), false);
  assert.equal(fs.existsSync(verifyChallenge.response_path), false);

  // Stage step 1: issues a new challenge; destination is NOT created yet.
  const destDir = path.join(f.base, 'cli-dest');
  const stageChallenge1 = cliFail('stage', f.sourceDir, snapshotDir, destDir, proofFile, f.trustDir);
  assert.equal(stageChallenge1.error, 'host_response_required');
  assert.equal(stageChallenge1.phase, 'stage');
  assert.notEqual(stageChallenge1.challenge_nonce, verifyChallenge.challenge_nonce);
  assert.equal(fs.existsSync(destDir), false);

  // Replaying the previous verify response for stage fails.
  fs.writeFileSync(stageChallenge1.response_path, JSON.stringify(savedVerifyResponse, null, 2));
  assert.equal(
    cliFail('stage', f.sourceDir, snapshotDir, destDir, proofFile, f.trustDir).error,
    'invalid_high_water_nonce',
  );

  // Expiring a pending challenge rejects stale response and clears the expired challenge.
  const expiredStageCh = JSON.parse(fs.readFileSync(stageChallenge1.challenge_path, 'utf8'));
  expiredStageCh.issued_at = Date.now() - 600_000;
  expiredStageCh.expires_at = Date.now() - 10_000;
  fs.writeFileSync(stageChallenge1.challenge_path, JSON.stringify(expiredStageCh, null, 2));
  assert.equal(cliFail('stage', f.sourceDir, snapshotDir, destDir, proofFile, f.trustDir).error, 'stale_high_water');
  assert.equal(fs.existsSync(stageChallenge1.challenge_path), false);

  // Fresh stage challenge + legitimate reply succeeds.
  const stageChallenge2 = cliFail('stage', f.sourceDir, snapshotDir, destDir, proofFile, f.trustDir);
  assert.equal(stageChallenge2.error, 'host_response_required');
  assert.notEqual(stageChallenge2.challenge_nonce, stageChallenge1.challenge_nonce);
  signHighWaterFromChallenge(stageChallenge2);
  const staged = cli('stage', f.sourceDir, snapshotDir, destDir, proofFile, f.trustDir);
  assert.equal(staged.status, 'staged');

  const statusBeforeCommit = cli('status', f.sourceDir, destDir);
  assert.equal(statusBeforeCommit.source.recovery.status, 'staged');
  assert.equal(statusBeforeCommit.destination.recovery_target.status, 'staged');

  // Commit step 1: issues a new commit-phase challenge before retiring source.
  const commitChallenge = cliFail('commit', f.sourceDir, destDir, challenge.recovery_id, proofFile, f.trustDir);
  assert.equal(commitChallenge.error, 'host_response_required');
  assert.equal(commitChallenge.phase, 'commit');
  assert.notEqual(commitChallenge.challenge_nonce, stageChallenge2.challenge_nonce);
  signHighWaterFromChallenge(commitChallenge);
  const committed = cli('commit', f.sourceDir, destDir, challenge.recovery_id, proofFile, f.trustDir);
  assert.equal(committed.status, 'committed');

  // CLI abort after commit fails with decision_final; destination stays closed before publish receipt.
  assert.equal(cliFail('abort', f.sourceDir, challenge.recovery_id).error, 'decision_final');
  assert.throws(() => new CoreStore(destDir), /library_restricted/);

  // Ack step 1: requires genuine separate signed host publish receipt (no PM auto-confirm).
  const ackChallenge = cliFail('ack', f.sourceDir, destDir, challenge.recovery_id, f.trustDir);
  assert.equal(ackChallenge.error, 'host_response_required');
  assert.equal(ackChallenge.challenge_kind, 'publish');
  assert.equal(ackChallenge.phase, 'ack');
  assert.equal(ackChallenge.claim_id, committed.claim_id);

  // Missing publish acknowledgment keeps destination closed.
  assert.equal(cliFail('ack', f.sourceDir, destDir, challenge.recovery_id, f.trustDir).error, 'host_response_required');
  assert.throws(() => new CoreStore(destDir), /library_restricted/);

  // Mismatched rotated_epochs, checkpoint, nonce, or rogue signer fail before activation.
  const pCh = JSON.parse(fs.readFileSync(ackChallenge.challenge_path, 'utf8'));
  signPublishFromChallenge(ackChallenge, {
    publish: { ...pCh.publish, rotated_epochs: { [g.binding.binding_id]: 'wrong-epoch' } },
  });
  assert.equal(cliFail('ack', f.sourceDir, destDir, challenge.recovery_id, f.trustDir).error, 'publish_receipt_mismatch');
  assert.throws(() => new CoreStore(destDir), /library_restricted/);

  signPublishFromChallenge(ackChallenge, {
    publish: { ...pCh.publish, target_checkpoint_digest: '0'.repeat(64) },
  });
  assert.equal(cliFail('ack', f.sourceDir, destDir, challenge.recovery_id, f.trustDir).error, 'publish_receipt_mismatch');
  assert.throws(() => new CoreStore(destDir), /library_restricted/);

  signPublishFromChallenge(ackChallenge, { challenge_nonce: 'wrong-pub-nonce' });
  assert.equal(cliFail('ack', f.sourceDir, destDir, challenge.recovery_id, f.trustDir).error, 'invalid_publish_nonce');
  assert.throws(() => new CoreStore(destDir), /library_restricted/);

  const rogueKey = generateSyntheticHostKeyPair('rogue-pub-k');
  signPublishFromChallenge(ackChallenge, { issuer: { ...extIssuer, key_id: rogueKey.key_id } }, rogueKey);
  assert.equal(cliFail('ack', f.sourceDir, destDir, challenge.recovery_id, f.trustDir).error, 'invalid_proof_signature');
  assert.throws(() => new CoreStore(destDir), /library_restricted/);

  // Legitimate external host publish receipt matching claim, checkpoint, generation & all epochs activates destination.
  signPublishFromChallenge(ackChallenge);
  const acked = cli('ack', f.sourceDir, destDir, challenge.recovery_id, f.trustDir);
  assert.equal(acked.status, 'acked');
  assert.equal(acked.destination_state, 'open');
  assert.equal(fs.existsSync(ackChallenge.challenge_path), false);
  assert.equal(fs.existsSync(ackChallenge.response_path), false);

  // Verify file-only host adapter (no private key) permanently blocks old generation replay.
  const fileOnlyAdapter = createFileHostAdapter({ trustDir: f.trustDir });
  assert.throws(
    () => fileOnlyAdapter.readHighWater({
      phase: 'verify',
      challenge_nonce: 'n1',
      library_id: identity.library_id,
      generation: identity.generation,
      recovery_id: 'replay-rec',
      freeze_id: 'replay-freeze',
      now: Date.now(),
    }),
    /stale_library_replay/,
  );

  assert.throws(() => new CoreStore(f.sourceDir), /library_restricted/);
  const destDb = f.openStore(destDir);
  destDb.assertOpen();
  assert.equal(destDb.identity().generation, acked.new_generation);
  assert.equal(destDb.one('SELECT count(*) n FROM grants').n, 0);
  f.closeStore(destDb);
});

test('8. SQLite claim lock refuses concurrent holders, rejects invalid lock paths, and releases automatically after holder process exit', async t => {
  const { spawn } = await import('node:child_process');
  const {
    HOST_TRUST_SCHEMA,
    computePublicKeyDigest,
  } = await import('../src/project-recovery.mjs');

  const f = createFixture(t, 'claim-lock');
  const key = generateSyntheticHostKeyPair('lock-k1');
  fs.mkdirSync(f.trustDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(f.trustDir, 'host-public-key.pem'), key.publicKeyPem, 'utf8');
  fs.writeFileSync(
    path.join(f.trustDir, 'host-trust.json'),
    JSON.stringify(
      {
        schema: HOST_TRUST_SCHEMA,
        adapter_kind: 'jarvis2-host',
        host_id: 'lock-host-1',
        key_id: key.key_id,
        public_key_sha256: computePublicKeyDigest(key.publicKeyPem),
      },
      null,
      2,
    ),
  );

  const adapter = createFileHostAdapter({ trustDir: f.trustDir });
  const hwCtx = {
    phase: 'verify',
    library_id: 'lib-lock',
    generation: 'gen-lock',
    recovery_id: 'rec-lock',
    freeze_id: 'frz-lock',
    freeze_checkpoint_digest: 'a'.repeat(64),
    now: Date.now(),
  };

  // Spawn a separate process that acquires BEGIN IMMEDIATE on claims-lock.sqlite and exits abruptly without cleanup.
  const lockPath = path.join(f.trustDir, 'claims-lock.sqlite');
  const holderScript = [
    "import { DatabaseSync } from 'node:sqlite';",
    'const db = new DatabaseSync(process.argv[1]);',
    "db.exec('PRAGMA busy_timeout=150; BEGIN IMMEDIATE');",
    "process.stdout.write('LOCKED\\n');",
    'process.stdin.resume();',
    "process.stdin.on('end', () => process.exit(1));",
    'setTimeout(() => process.exit(1), 5000).unref();',
  ].join(' ');
  const child = spawn(process.execPath, ['--input-type=module', '-e', holderScript, lockPath], {
    env: f.env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try { child.kill(); } catch { /* ignore */ }
  });

  let stderrBuf = '';
  child.stderr.on('data', chunk => { stderrBuf += String(chunk); });
  await new Promise((resolve, reject) => {
    let stdoutBuf = '';
    const timer = setTimeout(() => reject(new Error(`lock holder timed out: ${stderrBuf}`)), 4000);
    child.stdout.on('data', chunk => {
      stdoutBuf += String(chunk);
      if (stdoutBuf.includes('LOCKED')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`lock holder exited early (${code}): ${stderrBuf}`));
    });
  });

  // While held by another live process, concurrent callers MUST be refused.
  assert.throws(
    () => adapter.prepareHighWaterChallenge(hwCtx),
    /concurrent_recovery_conflict/,
  );
  assert.equal(fs.existsSync(path.join(f.trustDir, '.claims.lock')), false);

  // Terminate holder abruptly without ROLLBACK/close; OS releases lock immediately and next caller succeeds.
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.stdin.end();
  await exited;

  assert.equal(fs.existsSync(lockPath), true);
  assert.throws(
    () => adapter.prepareHighWaterChallenge(hwCtx),
    err => err?.message === 'host_response_required' && err?.details?.challenge_kind === 'high_water',
  );

  // Invalid lock path (directory at claims-lock.sqlite) is rejected.
  const badTrustDir = path.join(f.base, 'bad-lock-trust');
  fs.mkdirSync(badTrustDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(badTrustDir, 'host-public-key.pem'), key.publicKeyPem, 'utf8');
  fs.writeFileSync(
    path.join(badTrustDir, 'host-trust.json'),
    JSON.stringify(
      {
        schema: HOST_TRUST_SCHEMA,
        adapter_kind: 'jarvis2-host',
        host_id: 'lock-host-1',
        key_id: key.key_id,
        public_key_sha256: computePublicKeyDigest(key.publicKeyPem),
      },
      null,
      2,
    ),
  );
  fs.mkdirSync(path.join(badTrustDir, 'claims-lock.sqlite'));
  const badAdapter = createFileHostAdapter({ trustDir: badTrustDir });
  assert.throws(
    () => badAdapter.prepareHighWaterChallenge(hwCtx),
    /untrusted_proof_location/,
  );
});

test('9. challenge TTL is capped to 60s freshness window and stale signed responses rotate to fresh pending challenges without jamming retries', async t => {
  const {
    HOST_HIGH_WATER_SCHEMA,
    HOST_PUBLISH_RECEIPT_SCHEMA,
    HOST_TRUST_SCHEMA,
    computePublicKeyDigest,
    signSyntheticHighWater,
    signSyntheticPublishReceipt,
  } = await import('../src/project-recovery.mjs');

  const f = createFixture(t, 'challenge-freshness');
  const key = generateSyntheticHostKeyPair('fresh-k1');
  const issuer = { adapter_kind: 'jarvis2-host', host_id: 'fresh-host-1', key_id: key.key_id };
  const localState = { writers_stopped: true, outbox_drained: true, pending_outbox_count: 0, active_writers: 0 };
  const freezeDigest = 'b'.repeat(64);
  const targetDigest = 'c'.repeat(64);
  const binding = {
    binding_id: 'bind-fresh-1',
    library_id: 'lib-fresh',
    generation: 'gen-fresh-1',
    source_id: 'jarvis2-project',
    profile_id: 'prof-1',
    workspace_id: 'ws-1',
    controller_id: 'ctrl-1',
    scope_revision: 'rev-1',
    epoch: 'ep-1',
    owner: 'native',
    base_owner: 'native',
    paused: false,
    restrictions: {
      pending_count: 0,
      restriction_digest: null,
      restriction_revision: null,
      unresolved: false,
      withdrawal_count: 0,
      withdrawal_digest: fingerprint([]),
      withdrawals: [],
    },
    document: { present: false, version: null, digest: null },
    transfer: {
      active_transfer_id: null,
      last_transfer_id: null,
      last_transfer_step: null,
      last_transfer_decision: null,
    },
    local_stop: { writers_stopped: true, outbox_drained: true, pending_outbox_count: 0 },
  };

  fs.mkdirSync(f.trustDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(f.trustDir, 'host-public-key.pem'), key.publicKeyPem, 'utf8');
  fs.writeFileSync(
    path.join(f.trustDir, 'host-trust.json'),
    JSON.stringify(
      {
        schema: HOST_TRUST_SCHEMA,
        adapter_kind: issuer.adapter_kind,
        host_id: issuer.host_id,
        key_id: key.key_id,
        public_key_sha256: computePublicKeyDigest(key.publicKeyPem),
      },
      null,
      2,
    ),
  );

  let clock = 1_767_340_000_000;
  // Even if caller passes 300s challengeTtlMs, TTL is capped to the 60s freshness window.
  const adapter = createFileHostAdapter({
    trustDir: f.trustDir,
    now: () => clock,
    challengeTtlMs: 300_000,
  });

  const catchErr = fn => {
    try {
      fn();
    } catch (err) {
      return err;
    }
    assert.fail('expected error');
  };

  const hwCtx = () => ({
    phase: 'verify',
    library_id: 'lib-fresh',
    generation: 'gen-fresh-1',
    recovery_id: 'rec-fresh-1',
    freeze_id: 'frz-fresh-1',
    freeze_checkpoint_digest: freezeDigest,
    now: clock,
  });

  const ch1Err = catchErr(() => adapter.prepareHighWaterChallenge(hwCtx()));
  assert.equal(ch1Err.message, 'host_response_required');
  assert.equal(ch1Err.details.expires_at - clock, 60_000);

  // Write a signed high-water response with stale checked_at while challenge is still within 60s.
  clock += 10_000;
  const staleHw = signSyntheticHighWater(
    {
      schema: HOST_HIGH_WATER_SCHEMA,
      high_water_version: 1,
      updated_at: clock - 70_000,
      expires_at: clock + 50_000,
      checked_at: clock - 70_000,
      challenge_nonce: ch1Err.details.challenge_nonce,
      operation: { phase: 'verify', recovery_id: 'rec-fresh-1', freeze_id: 'frz-fresh-1' },
      issuer,
      library: { library_id: 'lib-fresh', generation: 'gen-fresh-1', checkpoint_digest: freezeDigest },
      local_state: localState,
      bindings: [binding],
    },
    key,
  );
  fs.writeFileSync(ch1Err.details.response_path, JSON.stringify(staleHw, null, 2));

  const staleErr = catchErr(() => adapter.readHighWater({
    ...hwCtx(),
    challenge_nonce: ch1Err.details.challenge_nonce,
  }));
  assert.equal(staleErr.message, 'stale_high_water');
  assert.equal(staleErr.details.rotated_challenge, true);
  assert.notEqual(staleErr.details.challenge_nonce, ch1Err.details.challenge_nonce);
  assert.equal(staleErr.details.expires_at - clock, 60_000);
  assert.equal(fs.existsSync(ch1Err.details.response_path), false);

  // Retrying without writing a response is NOT jammed: it surfaces the fresh pending challenge.
  const retryErr = catchErr(() => adapter.prepareHighWaterChallenge(hwCtx()));
  assert.equal(retryErr.message, 'host_response_required');
  assert.equal(retryErr.details.challenge_nonce, staleErr.details.challenge_nonce);

  // Signing a fresh response for the rotated challenge succeeds.
  const freshHw = signSyntheticHighWater(
    {
      schema: HOST_HIGH_WATER_SCHEMA,
      high_water_version: 2,
      updated_at: clock,
      expires_at: clock + 60_000,
      checked_at: clock,
      challenge_nonce: retryErr.details.challenge_nonce,
      operation: { phase: 'verify', recovery_id: 'rec-fresh-1', freeze_id: 'frz-fresh-1' },
      issuer,
      library: { library_id: 'lib-fresh', generation: 'gen-fresh-1', checkpoint_digest: freezeDigest },
      local_state: localState,
      bindings: [binding],
    },
    key,
  );
  fs.writeFileSync(retryErr.details.response_path, JSON.stringify(freshHw, null, 2));
  const acceptedHw = adapter.readHighWater({
    ...hwCtx(),
    challenge_nonce: retryErr.details.challenge_nonce,
  });
  assert.equal(acceptedHw.challenge_nonce, retryErr.details.challenge_nonce);

  // Expired pending challenge (>60s) with signed response present rejects stale_high_water, clears files, and next retry issues fresh challenge.
  const ch2Err = catchErr(() => adapter.prepareHighWaterChallenge(hwCtx()));
  assert.equal(ch2Err.message, 'host_response_required');
  const hwBeforeExpiry = signSyntheticHighWater(
    {
      schema: HOST_HIGH_WATER_SCHEMA,
      high_water_version: 3,
      updated_at: clock,
      expires_at: clock + 60_000,
      checked_at: clock,
      challenge_nonce: ch2Err.details.challenge_nonce,
      operation: { phase: 'verify', recovery_id: 'rec-fresh-1', freeze_id: 'frz-fresh-1' },
      issuer,
      library: { library_id: 'lib-fresh', generation: 'gen-fresh-1', checkpoint_digest: freezeDigest },
      local_state: localState,
      bindings: [binding],
    },
    key,
  );
  fs.writeFileSync(ch2Err.details.response_path, JSON.stringify(hwBeforeExpiry, null, 2));
  clock += 61_000;
  assert.throws(() => adapter.prepareHighWaterChallenge(hwCtx()), /stale_high_water/);
  assert.equal(fs.existsSync(ch2Err.details.challenge_path), false);
  assert.equal(fs.existsSync(ch2Err.details.response_path), false);
  const ch3Err = catchErr(() => adapter.prepareHighWaterChallenge(hwCtx()));
  assert.equal(ch3Err.message, 'host_response_required');
  assert.notEqual(ch3Err.details.challenge_nonce, ch2Err.details.challenge_nonce);
  assert.equal(ch3Err.details.expires_at - clock, 60_000);

  // Same non-jamming stale rotation for publish receipts in confirmPublish.
  const claim = {
    recovery_id: 'rec-fresh-1',
    freeze_id: 'frz-fresh-1',
    library_id: 'lib-fresh',
    old_generation: 'gen-fresh-1',
    new_generation: 'gen-fresh-2',
    proof_id: 'proof-fresh-1',
    proof_digest: 'd'.repeat(64),
    source_checkpoint_digest: freezeDigest,
    destination_dir: path.join(f.base, 'dest-fresh'),
    destination_identity: '1/999',
    target_checkpoint_digest: targetDigest,
    rotated_epochs: { 'bind-fresh-1': 'ep-2' },
  };
  const claimed = adapter.claimRecovery(claim);
  const pubReq = () => ({
    recovery_id: claim.recovery_id,
    freeze_id: claim.freeze_id,
    claim_id: claimed.claim_id,
    library_id: claim.library_id,
    old_generation: claim.old_generation,
    new_generation: claim.new_generation,
    destination_dir: claim.destination_dir,
    destination_identity: claim.destination_identity,
    target_checkpoint_digest: claim.target_checkpoint_digest,
    rotated_epochs: claim.rotated_epochs,
    published_at: clock,
  });

  const pubCh1 = catchErr(() => adapter.confirmPublish(pubReq()));
  assert.equal(pubCh1.message, 'host_response_required');
  assert.equal(pubCh1.details.expires_at - clock, 60_000);

  const stalePub = signSyntheticPublishReceipt(
    {
      schema: HOST_PUBLISH_RECEIPT_SCHEMA,
      receipt_id: 'pub-stale-1',
      challenge_nonce: pubCh1.details.challenge_nonce,
      confirmed_at: clock - 70_000,
      expires_at: clock + 50_000,
      operation: { phase: 'ack', recovery_id: claim.recovery_id, freeze_id: claim.freeze_id, claim_id: claimed.claim_id },
      issuer,
      publish: {
        library_id: claim.library_id,
        old_generation: claim.old_generation,
        new_generation: claim.new_generation,
        destination_dir: claim.destination_dir,
        destination_identity: claim.destination_identity,
        target_checkpoint_digest: claim.target_checkpoint_digest,
        rotated_epochs: claim.rotated_epochs,
      },
    },
    key,
  );
  fs.writeFileSync(pubCh1.details.response_path, JSON.stringify(stalePub, null, 2));

  const stalePubErr = catchErr(() => adapter.confirmPublish(pubReq()));
  assert.equal(stalePubErr.message, 'stale_publish_receipt');
  assert.equal(stalePubErr.details.rotated_challenge, true);
  assert.notEqual(stalePubErr.details.challenge_nonce, pubCh1.details.challenge_nonce);
  assert.equal(fs.existsSync(pubCh1.details.response_path), false);

  const pubRetry = catchErr(() => adapter.confirmPublish(pubReq()));
  assert.equal(pubRetry.message, 'host_response_required');
  assert.equal(pubRetry.details.challenge_nonce, stalePubErr.details.challenge_nonce);

  const freshPub = signSyntheticPublishReceipt(
    {
      schema: HOST_PUBLISH_RECEIPT_SCHEMA,
      receipt_id: 'pub-fresh-2',
      challenge_nonce: pubRetry.details.challenge_nonce,
      confirmed_at: clock,
      expires_at: clock + 60_000,
      operation: { phase: 'ack', recovery_id: claim.recovery_id, freeze_id: claim.freeze_id, claim_id: claimed.claim_id },
      issuer,
      publish: {
        library_id: claim.library_id,
        old_generation: claim.old_generation,
        new_generation: claim.new_generation,
        destination_dir: claim.destination_dir,
        destination_identity: claim.destination_identity,
        target_checkpoint_digest: claim.target_checkpoint_digest,
        rotated_epochs: claim.rotated_epochs,
      },
    },
    key,
  );
  fs.writeFileSync(pubRetry.details.response_path, JSON.stringify(freshPub, null, 2));
  const pubRes = adapter.confirmPublish(pubReq());
  assert.equal(pubRes.ok, true);
  assert.equal(pubRes.publish_receipt_id, 'pub-fresh-2');
});

test('10. abortJointRecovery crash-resumes after destination abort without duplicating events or allowing commit', async t => {
  const f = createFixture(t, 'abort-crash-resume');
  const db = f.openStore();
  const ws = f.makeWorkspace('w');
  const g = registerBinding(db, f.cfg, ws);
  f.api(db, g).commitTurn('op-abort-crash', '以后用 pnpm');
  const identity = db.identity();
  const hostBindings = buildHostBindingsFromStore(db);
  const snapshotDir = path.join(f.base, 'snap');
  coreRecovery.snapshot(db, snapshotDir);
  f.closeStore(db);

  const challenge = freezeJointRecovery(f.sourceDir);
  const host = createSyntheticHostAdapter({
    trustDir: f.trustDir,
    highWater: { library: identity, bindings: hostBindings },
  });
  const hostProof = host.issueProof(challenge);
  const destDir = path.join(f.base, 'dest-abort-crash');
  await stageJointRecovery({
    sourceDir: f.sourceDir,
    snapshotDir,
    destinationDir: destDir,
    hostProof,
    hostAdapter: host.adapter,
  });

  const initialAbortedAt = 1_767_340_123_000;
  assert.throws(
    () => abortJointRecovery({
      sourceDir: f.sourceDir,
      recoveryId: challenge.recovery_id,
      destinationDir: destDir,
      now: () => initialAbortedAt,
      _testHooks: {
        afterAbortDestination: () => { throw new Error('simulated_crash_after_abort_dest'); },
      },
    }),
    /simulated_crash_after_abort_dest/,
  );

  // At crash point: source stays frozen, destination is closed/aborted.
  assert.throws(() => new CoreStore(f.sourceDir), /library_restricted/);
  assert.throws(() => new CoreStore(destDir), /library_restricted/);
  const midStatus = inspectJointRecovery({ sourceDir: f.sourceDir, destinationDir: destDir });
  assert.equal(midStatus.source.state, 'frozen');
  assert.equal(midStatus.source.recovery.status, 'staged');
  assert.equal(midStatus.destination.state, 'aborted');
  assert.equal(midStatus.destination.recovery_target.status, 'aborted');

  // Wrong target is refused and leaves source frozen.
  const wrongDest = path.join(f.base, 'wrong-abort-dest');
  fs.mkdirSync(wrongDest);
  assert.throws(
    () => abortJointRecovery({
      sourceDir: f.sourceDir,
      recoveryId: challenge.recovery_id,
      destinationDir: wrongDest,
    }),
    /destination_mismatch/,
  );
  assert.throws(() => new CoreStore(f.sourceDir), /library_restricted/);

  // Commit on the already-aborted target is refused and leaves source frozen.
  await assert.rejects(
    () => commitJointRecovery({
      sourceDir: f.sourceDir,
      destinationDir: destDir,
      recoveryId: challenge.recovery_id,
      hostProof,
      hostAdapter: host.adapter,
    }),
    /invalid_staged_destination/,
  );
  assert.throws(() => new CoreStore(f.sourceDir), /library_restricted/);

  // Retry abort on the exact same source and target completes cleanly with one event, original aborted_at, and one open source.
  const resumed = abortJointRecovery({
    sourceDir: f.sourceDir,
    recoveryId: challenge.recovery_id,
    destinationDir: destDir,
    now: () => initialAbortedAt + 50_000,
  });
  assert.equal(resumed.status, 'aborted');
  assert.equal(resumed.state, 'open');
  assert.equal(resumed.destination_aborted, true);

  const rawDest = new DatabaseSync(path.join(destDir, 'prime.sqlite'), { readOnly: true });
  try {
    const abortEvents = rawDest
      .prepare('SELECT effect FROM events ORDER BY seq ASC')
      .all()
      .map(r => JSON.parse(r.effect))
      .filter(e => e.kind === 'joint_recovery_aborted');
    assert.equal(abortEvents.length, 1);
    assert.equal(abortEvents[0].recovery_id, challenge.recovery_id);
  } finally {
    rawDest.close();
  }
  const marker = JSON.parse(fs.readFileSync(path.join(destDir, 'joint-recovery.json'), 'utf8'));
  assert.equal(marker.phase, 'aborted');
  assert.equal(marker.recovery_id, challenge.recovery_id);
  assert.equal(marker.aborted_at, initialAbortedAt);

  assert.throws(() => new CoreStore(destDir), /library_restricted/);
  const reopened = f.openStore(f.sourceDir);
  reopened.assertOpen();
  f.closeStore(reopened);
});
