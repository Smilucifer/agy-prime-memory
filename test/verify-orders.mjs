import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CoreStore } from '../src/core-store.mjs';
import { hostRequest } from '../src/core-api.mjs';
import { ingest, drain } from '../src/core-learning.mjs';

function* permutations(list) {
  if (!list.length) yield [];
  for (const item of list) {
    for (const rest of permutations(list.filter(i => i !== item))) yield [item,...rest];
  }
}

function library(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'pm-order-'));
  const engine = { ready:true, store:new CoreStore(dir), excluded:() => false,
    pluginConfig:{ mode:'auto',sessions:{enabled:true},distill:{enabled:true,modelEnabled:true} } };
  t.after(() => {
    engine.store.close();
    fs.rmSync(dir,{ recursive:true,force:true,maxRetries:3 });
  });
  return { engine, restart() { engine.store.close(); engine.store = new CoreStore(dir); } };
}

test('01 all 120 orderings of allowed / refused parents and replies with SQLite reopen', async t => {
  const { engine, restart } = library(t);
  for (const schedule of permutations([2,3,4,5,0])) {
    for (const n of schedule) {
      if (!n) { restart(); continue; }
      const parent = n % 2 ? n-1 : n;
      ingest(engine,{source:'host',sessionId:schedule.join(''),workspaceScope:'none',turns:[
        {role:n%2 ? 'assistant':'user',turnIndex:n,parent_turn_index:parent,interaction_id:'i'+parent,
          content:n===4 ? '不要记住' : 'regular message'}]});
    }
    const seen = [];
    await drain(engine, async messages => { seen.push(...messages.map(m=>m.turnIndex)); return []; });
    assert.deepEqual(seen,[2,3],String(schedule));
  }
});

test('03 all 120 orderings of C C X X and SQLite reopen preserve cancellation and original results', t => {
  const { engine, restart } = library(t);
  const grant = engine.store.grant('host');
  const { token,...binding } = grant;
  for (const schedule of permutations(['C1','C2','X1','X2','R'])) {
    const external_key = schedule.join('');
    const call = (path, data) => hostRequest(engine.store,engine.store.authorize(token),'/api/'+path,
      {...binding,external_key,...data})[1];
    const original = {};
    for (const key of schedule) {
      if (key === 'R') { restart(); continue; }
      const op = key[0];
      const result = op === 'C'
        ? call('v2/memory/upsert',{operation_id:external_key+'C',if_absent:true,content:'x'})
        : call('v2/operations/cancel-create',{operation_id:external_key+'X',target_operation_id:external_key+'C'});
      original[op] ||= result;
      assert.deepEqual(result,original[op],String(schedule));
    }
    const final = call('v1/memory/resolve',{});
    assert.equal(original.X.status,'committed');
    assert.equal(final.state || final.error, original.C.status === 'committed' ? 'retired' : 'creation_cancelled');
    assert.equal(call('v2/memory/upsert',{operation_id:external_key+'late',if_absent:true,content:'x'}).status,'rejected');
  }
});
