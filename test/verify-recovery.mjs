import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { CoreStore } from '../src/core-store.mjs';
import { hostRequest } from '../src/core-api.mjs';
import * as recovery from '../src/core-recovery.mjs';

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'pm-recover-'));
  const dir = path.join(root, 'source');
  const db = new CoreStore(dir);
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  const grant = db.grant('host');
  const auth = db.authorize(grant.token);
  const base = { ...db.identity(), source_id: 'host' };
  const write = (operation_id, external_key, body = {}, action = 'memory/upsert') => hostRequest(db, auth,
    '/api/v2/' + action, { ...base, operation_id, external_key, ...body })[1];
  return { root, dir, db, write, grant };
}

test('04 unproven tail, gaps, changed event, wrong identity and copied path never open, verified restore keeps exclusions', t => {
  const { db, root, write, grant } = setup(t);
  const old = write('C', 'one', { content: 'old', if_absent: true });
  write('safe','two',{ content: 'still current', if_absent: true });
  const backup = path.join(root,'backup');
  recovery.snapshot(db, backup);
  assert.throws(() => new CoreStore(backup), /rebind/);
  write('retire','one',{ id: old.id, expected_revision: old.revision },'memory/retire');
  write('X','three',{ target_operation_id: 'late' },'operations/cancel-create');
  const { proof, events } = recovery.freeze(db);
  assert.throws(() => write('again','four',{ content: 'x', if_absent: true }), /restricted/);
  let i = 0;
  for (const [seal, tail] of [[null,events], [{...proof, library_id: 'other'},events],
    [proof,[...events.slice(0,-1),{...events.at(-1),effect:'{}'}]],
    ...events.slice(-4).map(r => [proof,events.filter(e => e.seq !== r.seq)])]) {
    const target = path.join(root, 'bad-' + i++);
    assert.equal(recovery.restore(backup,target,seal,tail).state, 'restricted');
    assert.throws(() => new CoreStore(target), /restricted/);
  }
  const destination = path.join(root,'restored');
  const report = recovery.restore(backup,destination,proof,events);
  assert.equal(report.state,'open');
  const fresh = new CoreStore(destination);
  try {
    assert.equal(fresh.identity().library_id,grant.library_id);
    assert.notEqual(fresh.identity().generation,grant.generation);
    assert.throws(() => fresh.authorize(grant.token),/unauthorized/);
    assert.notEqual(fresh.record('host','one').state,'active');
    assert.equal(fresh.record('host','two').state,'active');
    const auth = fresh.authorize(fresh.grant('host').token);
    const body = { ...fresh.identity(), source_id: 'host', external_key: 'three' };
    assert.equal(hostRequest(fresh,auth,'/api/v1/memory/resolve',body)[1].error,'creation_cancelled');
    assert.throws(() => hostRequest(fresh,auth,'/api/v1/memory/resolve',{...body,generation:grant.generation}),/binding/);
  } finally { fresh.close(); }
});

test('move preserves receipts, clone cannot reuse credentials, concurrent library use refused', t => {
  const { db, dir, root, write, grant } = setup(t);
  const c = write('C','one',{ if_absent: true, content: 'ok' });
  assert.throws(() => new CoreStore(dir), /locked|busy/);
  const cloneDir = path.join(root,'clone');
  recovery.transfer(db, cloneDir, 'clone');
  const clone = new CoreStore(cloneDir);
  try {
    assert.notEqual(clone.identity().library_id, grant.library_id);
    assert.throws(() => clone.authorize(grant.token), /unauthorized/);
    assert.equal(clone.one('SELECT count(*) AS n FROM receipts').n, 0);
  } finally { clone.close(); }
  const movedDir = path.join(root,'moved');
  recovery.transfer(db, movedDir, 'move');
  db.close();
  assert.throws(() => new CoreStore(dir),/restricted/);
  const moved = new CoreStore(movedDir);
  try {
    assert.equal(moved.identity().library_id,grant.library_id);
    const auth = moved.authorize(moved.grant('host').token);
    const [,op] = hostRequest(moved,auth,'/api/v2/operations/resolve',
      { ...moved.identity(), source_id: 'host', operation_id: 'C' });
    assert.equal(op.revision,c.revision);
  } finally { moved.close(); }
});
