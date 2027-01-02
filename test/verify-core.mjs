import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { loadPluginConfig } from '../src/config.mjs';
import { workspaceOf } from '../src/memory-policy.mjs';
import { startDaemonEngineServer } from '../src/server.mjs';

const fixture = async (t, modelEnabled = false) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-native-'));
  process.env.PLUGIN_DATA = root;
  process.env.DSH_HOME = path.join(root, 'old');
  fs.mkdirSync(path.join(root, 'old', 'memory', 'records'), { recursive: true });
  process.env.AGY_PRIME_MEMORY_CONFIG = path.join(root, 'config.json');
  const cfg = loadPluginConfig();
  cfg.distill.modelEnabled = modelEnabled;
  let server;
  t.after(async () => {
    await server?.shutdown({ exitProcess: false });
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  assert.equal(cfg.kernel, 'independent');
  assert.equal(cfg.memoryDir, path.join(root, 'memory'));
  assert.equal(Object.hasOwn(cfg, 'dshMemoryDir'), false);
  assert.equal(Object.hasOwn(cfg, 'dshPrimeMemoryPkg'), false);
  const restart = async () => {
    await server?.shutdown({ exitProcess: false });
    server = await startDaemonEngineServer({ cfg, httpOnly: true });
    return server.engine;
  };
  const engine = await restart();
  const grant = engine.store.grant('demo');
  const base = { ...engine.store.identity(), source_id: 'demo', external_key: 'x' };
  const request = async (url, data, token = grant.token) => {
    const r = await fetch('http://127.0.0.1:' + server.port + '/api/' + url, {
      headers: { Authorization: 'Bearer ' + token }, method: data ? 'POST' : 'GET',
      body: data ? JSON.stringify(data) : undefined,
    });
    return { ...await r.json(), http: r.status };
  };
  const op = (route, operation_id, body = {}) => request('v2/' + route, { ...base, operation_id, ...body });
  const resolve = () => request('v1/memory/resolve', base);
  const create = (id = 'C') => op('memory/upsert', id, { if_absent: true, content: 'alpha' });
  const cancel = (id = 'X') => op('operations/cancel-create', id, { target_operation_id: 'C' });
  return { root, cfg, engine, restart, grant, base, request, op, resolve, create, cancel, local: server.token };
};

test('03,05 cancellation before create, restart, other create, redeclaration and replay', async t => {
  const { op, create, cancel, resolve, restart } = await fixture(t);
  assert.equal((await resolve()).state, 'absent');
  const x = await cancel();
  assert.equal(x.status, 'committed');
  await restart();
  assert.equal((await create()).status, 'cancelled');
  assert.equal((await create('C0')).http, 409);
  assert.equal((await resolve()).guard_revision, x.guard_revision);
  const next = await op('memory/redeclare', 'N', {
    expected_guard_revision: x.guard_revision, user_confirmed: true, content: 'beta',
  });
  assert.equal(next.status, 'committed');
  assert.deepEqual(await cancel(), x);
  assert.equal((await resolve()).revision, next.revision);
  assert.equal((await op('operations/resolve', 'C')).status, 'cancelled');
  assert.equal((await op('operations/resolve', 'never')).status, 'unknown');
});

test('03,05,08 committed history is immutable and repeat forget fences a restore', async t => {
  const { op, create, cancel, resolve, engine, request, base, local } = await fixture(t);
  const c = await create();
  assert.ok(c.id && c.revision);
  assert.equal((await op('memory/upsert', 'C', { if_absent: true, content: 'edit' })).http, 409);
  assert.equal((await request('v1/memory/resolve', base, local)).http, 403);
  assert.equal((await request('v1/memory/resolve', { ...base, source_id: 'other' })).http, 403);
  assert.equal((await request('v1/memory/resolve', { ...base, generation: 'old' })).http, 409);
  const x = await cancel();
  assert.equal((await resolve()).state, 'retired');
  assert.deepEqual(await create(), c);
  const args = { id: c.id, expected_revision: x.revision, user_confirmed: true };
  const again = await op('memory/retire', 'again', args);
  assert.notEqual(again.revision, x.revision);
  assert.equal((await op('memory/restore', 'late', args)).http, 409);
  assert.equal((await op('memory/restore', 'new', { ...args, expected_revision: again.revision })).status, 'committed');
  assert.equal((await op('memory/retire', 'again', args)).revision, again.revision);
  assert.equal((await resolve()).state, 'active');
  engine.store.grant('demo');
  assert.equal((await resolve()).http, 401);
});

test('05 receipt, state, event, FTS and invalidation roll back as one', async t => {
  const { engine, create, resolve, op } = await fixture(t);
  engine.store.db.exec("CREATE TEMP TRIGGER fail BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT, 'stop'); END");
  assert.equal((await create()).http, 503);
  assert.equal((await resolve()).state, 'absent');
  assert.equal((await op('operations/resolve', 'C')).status, 'unknown');
  engine.store.db.exec('DROP TRIGGER fail');
  assert.equal((await create()).status, 'committed');
});

test('05 identical edits, stale conditional reads, delayed cancellation after update', async t => {
  const { create, op, request, cancel, resolve, base } = await fixture(t);
  const c = await create();
  const edit = { id: c.id, expected_revision: c.revision, content: 'alpha' };
  const o = await op('memory/upsert','O2',edit);
  assert.equal(o.status, 'committed');
  assert.notEqual(o.revision, c.revision);
  assert.equal((await op('operations/resolve','O1')).status,'unknown');
  assert.equal((await cancel()).http,409);
  assert.equal((await resolve()).revision,o.revision);
  const read = rev => request('v1/tool',{name:'app_get_record',args:{...base,id:c.id,expected_revision:rev}});
  assert.equal((await read(c.revision)).http,409);
  assert.equal((await read(o.revision)).result.content,'alpha');
  assert.equal((await op('memory/upsert','stale',edit)).http,409);
  assert.equal((await op('operations/resolve','stale')).status,'rejected');
});

test('01 conflicting replay retracts a decision and a late model cannot commit after opt-out', async t => {
  const { engine, root } = await fixture(t,true);
  const payload = { source: 'host', sessionId: 's', workspacePath: root };
  const say = (turnIndex, content) => engine.ingestExternalTurns({ ...payload, turns: [{ turnIndex, role:'user', content }] });
  say(1, '以后用 pnpm');
  say(1, '这段不要记住');
  assert.equal(engine.searchL1({ ...payload, query:'pnpm' }).results.length,0);
  say(2, 'some durable fact');
  await engine.drain(async ([m]) => {
    say(2, 'some durable fact 不要记住');
    return [{ content:m.content, evidence:m.id }];
  });
  assert.equal(engine.searchL1({ ...payload, query:'durable' }).results.length,0);
  assert.equal(engine.ingestExternalTurns({ ...payload, retain:false, turns:[{turnIndex:3,role:'user',content:'omit'}] }).indexedTurns,0);
  assert.equal(engine.readSession(payload).totalTurns,2);
});

test('06 future item not selected, expiration, projection policy and migration of scope', async t => {
  const { engine, root } = await fixture(t);
  const db = engine.store;
  const ws = workspaceOf({workspacePath:root});
  const save = p => db.tx(() => db.save({owner:'@local',workspace:ws,...p}));
  save({key:'a',content:'A'});
  save({key:'b',content:'B',starts:Date.now()+60000});
  save({key:'c',content:'C',policy:'search_only'});
  const initial = db.snapshot(ws);
  assert.deepEqual(initial.items.map(r=>r.content),['A']);
  db.publish(initial,'A');
  t.mock.method(Date,'now',() => Number(new Date())+120000);
  assert.equal(db.summary(ws),'');
  assert.equal(db.publish(initial,'A'),false);
  const before = db.snapshot(ws);
  const other = db.snapshot('');
  save({key:'a',content:'A',workspace:''});
  assert.equal(db.publish(before,'stale'),false);
  assert.equal(db.publish(other,'stale'),false);
  assert.deepEqual(db.snapshot(ws).items.map(r=>r.content),['B']);
});

test('07 a new extraction cannot use forgotten evidence or a model-provided new key', async t => {
  const { engine, root, restart } = await fixture(t,true);
  const msg = {source:'h',sessionId:'s',workspacePath:root,turns:[{turnIndex:1,role:'user',content:'a durable statement'}]};
  engine.ingestExternalTurns(msg);
  let evidence;
  await engine.drain(async ([m]) => { evidence=m.id; return [{evidence,content:m.content}]; });
  const [hit] = engine.searchL1({workspacePath:root,query:'statement'}).results;
  assert.equal(hit.recall_policy,'search_only');
  engine.deleteMemory({ids:[hit.id],expected_revision:hit.revision});
  const next = await restart();
  const db = next.store;
  db.run('INSERT INTO jobs VALUES(?,?,?,?)', evidence, db.meta('epoch'),db.meta('generation'),'work');
  next.ingestExternalTurns(msg);
  await next.drain(() => assert.fail('sent restricted evidence'));
  assert.equal(next.searchL1({workspacePath:root,query:'statement'}).results.length,0);
});

test('08 manual retirement blocks stale queued edits even after re-enabling', async t => {
  const { engine, root } = await fixture(t);
  const r = engine.addMemory({workspacePath:root,content:'以后用 pnpm'});
  const first = engine.getRecordById(r);
  engine.deleteMemory({ ids:[r.id],expected_revision:r.revision });
  const retired = engine.listRecords({tab:'retired'}).items[0];
  assert.throws(() => engine.restoreMemories({ids:[r.id],expected_revision:first.revision}),/conflict/);
  engine.restoreMemories({ids:[r.id],expected_revision:retired.revision});
  assert.throws(() => engine.deleteMemory({ids:[r.id],expected_revision:first.revision}),/conflict/);
  assert.equal(engine.getRecordById(r).content,first.content);
});

test('01 disabled model must not bank original text for a future opt-in', async t => {
  const { engine, root } = await fixture(t);
  engine.ingestExternalTurns({ source:'h', sessionId:'s', workspacePath:root,
    turns:[{turnIndex:9,role:'user',content:'do not send this content'}] });
  assert.equal(engine.getStatus().pendingCount,0);
});

test('01 native HTTP extractor receives only authorized messages and publishes exact user evidence', async t => {
  const { engine, cfg, root } = await fixture(t,true);
  const groups = [];
  const mock = http.createServer(async (req,res) => {
    let input = '';
    for await (const chunk of req) input += chunk;
    const batch = JSON.parse(JSON.parse(input).messages[1].content);
    groups.push(batch.map(m=>m.turnIndex));
    const content = JSON.stringify([{ evidence:batch[0].id,content:batch[0].content },
      { evidence:batch[0].id,content:'invented fact' }]);
    res.end(JSON.stringify({ choices:[{message:{content}}] }));
  });
  mock.listen(0,'127.0.0.1');
  await once(mock,'listening');
  t.after(() => mock.close());
  cfg.distill.backend='direct';
  cfg.distill.direct.baseURL='http://127.0.0.1:' + mock.address().port + '/v1';
  engine.applyPolicy();
  for (const [turnIndex,role,content] of [[2,'user','project orchid'],[3,'assistant','noted'],
    [5,'assistant','restricted reply'],[4,'user','不要记住']]) {
    const parent = turnIndex - turnIndex%2;
    engine.ingestExternalTurns({sessionId:'s',workspacePath:root,turns:[
      {turnIndex,role,content,parent_turn_index:parent,interaction_id:'i'+parent}]});
  }
  assert.equal((await engine.triggerDistill()).learned,1);
  assert.deepEqual(groups,[[2,3]]);
  assert.equal(engine.searchL1({workspacePath:root,query:'orchid'}).results.length,1);
  assert.equal(engine.searchL1({workspacePath:root,query:'invented'}).results.length,0);
});

test('06 a projection with no active inputs schedules a refresh when a future fact becomes valid', async t => {
  const { engine } = await fixture(t);
  const db = engine.store;
  db.tx(() => db.save({owner:'@local',key:'future',content:'green',type:'preference',starts:Date.now()+60000}));
  engine.refreshViews();
  assert.equal(db.summary(''),'');
  t.mock.method(Date,'now',()=>Number(new Date())+120000);
  db.summary('');
  engine.refreshViews();
  assert.equal(db.summary(''),'green');
});

test('08 a manual forget has no conversation order, a late message must not reinstate it', async t => {
  const { engine, root } = await fixture(t);
  const say = (n,content) => engine.ingestExternalTurns({sessionId:'s',workspacePath:root,
    turns:[{turnIndex:n,role:'user',content}]});
  say(1,'以后用 npm');
  const [r] = engine.searchL1({workspacePath:root,query:'npm'}).results;
  engine.deleteMemory({ids:[r.id],expected_revision:r.revision});
  say(2,'以后用 pnpm');
  assert.equal(engine.searchL1({workspacePath:root,query:'pnpm'}).results.length,0);
});

test('02 two libraries, same source and session, grant rollover and late results after exclusion', async t => {
  const left = await fixture(t,true);
  const right = await fixture(t,true);
  assert.notEqual(left.base.library_id,right.base.library_id);
  const p = {sessionId:'s',workspacePath:left.root,turns:[{role:'user',turnIndex:1,content:'sample fact'}]};
  assert.equal(left.engine.ingestExternalTurns(p).indexedTurns,1);
  assert.equal(right.engine.ingestExternalTurns({...p,workspacePath:right.root}).indexedTurns,1);
  assert.equal((await left.create()).status,'committed');
  assert.equal((await right.resolve()).state,'absent');
  assert.equal((await right.request('v1/memory/resolve',left.base)).http,409);
  await left.engine.drain(async ([m]) => {
    left.engine.updateConfig({excludedWorkspaces:[left.root]});
    left.engine.updateConfig({excludedWorkspaces:[]});
    return [{content:m.content,evidence:m.id}];
  });
  assert.equal(left.engine.searchL1({workspacePath:left.root,query:'sample'}).results.length,0);
});

test('07 a personal fact forgotten in conversation cannot return through a manual ordinary add', async t => {
  const { engine } = await fixture(t);
  const say = (turnIndex,content) => engine.ingestExternalTurns({sessionId:'s',workspaceScope:'none',
    turns:[{turnIndex,role:'user',content}]});
  say(1,'记住我喜欢美式咖啡');
  assert.equal(engine.searchL1({query:'咖啡'}).results.length,1);
  say(2,'忘记我喜欢美式咖啡');
  assert.equal(engine.searchL1({query:'咖啡'}).results.length,0);
  assert.throws(() => engine.addMemory({content:'我喜欢美式咖啡'}),/revision_conflict/);
  say(3,'记住我喜欢美式咖啡');
  assert.equal(engine.searchL1({query:'咖啡'}).results.length,1);
});

test('01 learning binds to user evidence before truncation, even out of order after restart', async t => {
  const { engine, restart, root } = await fixture(t,true);
  const payload = { source: 'jarvis', sessionId: 'session', workspacePath: root };
  const send = (e, turnIndex, role, content, parent) => e.ingestExternalTurns({ ...payload,
    turns: [{ turnIndex, role, content, interaction_id: 'i' + parent, parent_turn_index: parent }] });
  await send(engine, 5, 'assistant', 'blocked', 4);
  await send(engine, 3, 'assistant', 'approved', 2);
  const current = await restart();
  await send(current, 4, 'user', 'x'.repeat(25000) + '不要记住', 4);
  await send(current, 2, 'user', 'allowed', 2);
  const sent = [];
  await current.drain(async messages => { sent.push(...messages.map(m => m.turnIndex)); return []; });
  assert.deepEqual(sent, [2, 3]);
  assert.equal(current.readSession(payload).totalTurns, 4);
  assert.throws(() => current.ingestExternalTurns({ ...payload, workspacePath: path.join(root, 'other'),
    turns: [{ role: 'user', turnIndex: 6, content: 'a' }] }), /workspace/);
});

test('06,07,08 offline decisions, temporal invalidation, stale publication, withdrawal and independent scope', async t => {
  const { engine, root, restart } = await fixture(t);
  const ws = path.join(root, 'a');
  const send = (n, content) => engine.ingestExternalTurns({ source: 'test', sessionId: 's', workspacePath: ws,
    turns: [{ role: 'user', content, turnIndex: n }] });
  const recall = (workspacePath = ws) => JSON.stringify(engine.handlePreInvocation({ workspacePath, lastUserInput: '安装依赖' }));
  send(2, '以后用 pnpm');
  send(3, '这次用 npm');
  assert.match(recall(), /pnpm/);
  assert.doesNotMatch(recall(root), /pnpm/);
  const a = engine.store.snapshot(ws);
  send(5, '取消默认包管理器');
  assert.doesNotMatch(recall(), /pnpm/);
  send(4, '以后用 yarn');
  assert.doesNotMatch(recall(), /yarn/);
  send(6, '以后用 Bun');
  assert.match(recall(), /Bun/);
  const b = engine.store.snapshot(ws);
  assert.equal(engine.store.publish(b, 'new'), true);
  assert.equal(engine.store.publish(a, 'old'), false);
  assert.equal(engine.store.summary(ws), 'new');
  send(7, '暂停使用我的偏好');
  assert.doesNotMatch(recall(), /Bun/);
  send(8, '恢复使用我的偏好');
  assert.match(recall(), /Bun/);
  const next = await restart();
  assert.match(JSON.stringify(next.handlePreInvocation({ workspacePath: ws, lastUserInput: '安装依赖' })), /Bun/);
  assert.equal((await next.searchL1({ query: 'Bun', workspacePath: ws })).results.length, 1);
});

test('hybrid retrieval: synonyms, scoped vectors, rollback on late embedding, FTS on outage', async t=>{
  const {engine,cfg,root}=await fixture(t);
  const input=[];
  let late=false,offline=false,reroute;
  const mock=http.createServer(async(req,res)=>{
    let raw='';
    for await(const part of req)raw+=part;
    const body=JSON.parse(raw);
    input.push(...body.input);
    if(offline){res.writeHead(503);res.end();return;}
    if(late){late=false;reroute();}
    res.end(JSON.stringify({data:body.input.map((s,index)=>({index,
      embedding:/orchid|flower/.test(s)?[1,0,0]:[0,1,0]}))}));
  });
  mock.listen(0,'127.0.0.1');
  await once(mock,'listening');
  t.after(()=>mock.close());
  const args={workspacePath:root,query:'flower'};
  const fact=engine.addMemory({...args,content:'orchid cultivar'});
  engine.addMemory({workspacePath:root,content:'other fact'});
  engine.addMemory({workspacePath:path.join(root,'other'),content:'orchid private'});
  engine.addMemory({workspacePath:root,content:'orchid manual',recall_policy:'search_only'});
  cfg.embedding.remote={enabled:true,model:'test',baseURL:'http://127.0.0.1:'+mock.address().port+'/v1',dimensions:3};
  engine.applyPolicy();
  const search=async ()=> (await engine.searchL1(args)).results;
  assert.deepEqual((await search()).map(r=>r.id),[fact.id]);
  assert.match(JSON.stringify(await engine.handlePreInvocation({...args,lastUserInput:'flower'})),/orchid/);
  assert.equal(input.some(s=>/manual|private/.test(s)),false);
  const previous=input.length;
  await engine.handlePreInvocation({...args,lastUserInput:'flower 不要记住'});
  assert.equal(input.length,previous);
  assert.equal(input.filter(s=>s==='orchid cultivar').length,1);
  late=true;reroute=()=>engine.deleteMemory({ids:[fact.id],expected_revision:fact.revision});
  assert.equal((await search()).length,0);
  assert.equal(engine.store.one('SELECT count(*) n FROM pm_vectors WHERE id=?',fact.id).n,0);
  offline=true;
  assert.equal((await engine.searchL1({...args,query:'other'})).results.length,1);
});

test('model extracts supported complete statements only, forgotten source cannot return',async t=>{
  const {engine,root}=await fixture(t,true);
  const content='Mercury project uses blue tape. Lunch starts at noon.';
  engine.ingestExternalTurns({source:'host',sessionId:'first',workspacePath:root,
    turns:[{turnIndex:1,role:'user',content}]});
  const selected='Mercury project uses blue tape.';
  const result=await engine.drain(async ([m])=>[
    {evidence:m.id,content:selected},{evidence:m.id,content:'uses blue tape.'},
    {evidence:m.id,content:'Mercury project uses red tape.'}]);
  assert.equal(result.learned,1);
  assert.deepEqual(engine.searchL1({workspacePath:root,query:'Mercury'}).results.map(r=>r.content),[selected]);
});

test('changing vector provider leaves approved intake intact, context needs its own grant and stops on opt-out',async t=>{
  const {engine,root,cfg,request,base}=await fixture(t,true);
  engine.ingestExternalTurns({source:'host',sessionId:'test',workspacePath:root,
    turns:[{turnIndex:1,role:'user',content:'The deadline for this project is Monday.'}]});
  const jobs=()=>engine.store.one('SELECT count(*) n FROM jobs').n;
  assert.equal(jobs(),1);
  cfg.embedding.localFeatures=true;
  engine.applyPolicy();
  assert.equal(jobs(),1);
  engine.addMemory({content:'share marker'});
  engine.addMemory({content:'share secret',recall_policy:'search_only'});
  assert.equal((await request('v2/context',{...base,query:'share'})).http,403);
  const {token}=engine.store.grant('demo',['read','context']);
  assert.equal((await request('v1/self-check',null,token)).visible_count,1);
  assert.equal((await request('v2/context',{...base,query:'share'},token)).items.length,1);
  assert.equal((await request('v2/context',{...base,source_id:'wrong',query:'share'},token)).http,403);
  cfg.mode='off';
  engine.applyPolicy();
  assert.equal((await request('v2/context',{...base,query:'share'},token)).http,403);
});

test('a decimal point and a model input limit cannot turn fragments into approved statements',async t=>{
  const {engine,root}=await fixture(t,true);
  const first='The sample weighs 3.75 grams.';
  const padded='A'.repeat(11983)+'. '+ 'A later price is only valid on Thursday.';
  engine.ingestExternalTurns({source:'host',sessionId:'fractions',workspacePath:root,turns:[
    {turnIndex:1,role:'user',content:first},{turnIndex:2,role:'user',content:padded}]});
  const result=await engine.drain(async ([m])=>[
    {evidence:m.id,content:'The sample weighs 3.'},{evidence:m.id,content:'A later price i'}]);
  assert.equal(result.learned,0);
});

test('grant rotation within same library/generation/source preserves receipt verification, retire, update and cancel-create while revoking old token', async t => {
  const { engine, request, base, grant: g1 } = await fixture(t);
  const send = (token, grantId, url, data) => request(url, data ? { ...base, grant_id: grantId, ...data } : null, token);

  // Create r1 and r2 under G1; cancel unconfirmed c_lost under G1
  const r1 = await send(g1.token, g1.grant_id, 'v2/memory/upsert', { operation_id: 'op-c1', external_key: 'k1', if_absent: true, content: 'alpha' });
  assert.equal(r1.status, 'committed');
  const r2 = await send(g1.token, g1.grant_id, 'v2/memory/upsert', { operation_id: 'op-c2', external_key: 'k2', if_absent: true, content: 'beta' });
  assert.equal(r2.status, 'committed');
  const staleFail = await send(g1.token, g1.grant_id, 'v2/memory/upsert', { operation_id: 'op-stale', external_key: 'k1', id: r1.id, expected_revision: 'wrong-rev', content: 'nope' });
  assert.equal(staleFail.http, 409);
  assert.equal(staleFail.status, 'rejected');

  // Rotate grant_id for same (library_id, generation, source_id='demo') without restore right
  const g2 = engine.store.grant('demo', ['read', 'write']);
  assert.notEqual(g2.grant_id, g1.grant_id);
  assert.equal(g2.library_id, g1.library_id);
  assert.equal(g2.generation, g1.generation);

  // Old token is strictly rejected (401), new token + old grant_id is strictly rejected (403)
  assert.equal((await send(g1.token, g1.grant_id, 'v1/memory/resolve', { external_key: 'k1' })).http, 401);
  assert.equal((await send(g1.token, g1.grant_id, 'v2/operations/resolve', { operation_id: 'op-c1' })).http, 401);
  assert.equal((await send(g2.token, g1.grant_id, 'v1/memory/resolve', { external_key: 'k1' })).http, 403);
  assert.equal((await send(g2.token, g2.grant_id, 'v1/memory/resolve', { external_key: 'k1', library_id: 'wrong-lib' })).http, 409);
  assert.equal((await send(g2.token, g2.grant_id, 'v1/memory/resolve', { external_key: 'k1', generation: 'wrong-gen' })).http, 409);

  // Other source cannot read demo receipts
  const other = engine.store.grant('secondbrain', ['read', 'write']);
  const crossSource = await request('v2/operations/resolve', { ...base, source_id: 'secondbrain', grant_id: other.grant_id, operation_id: 'op-c1', external_key: 'k1' }, other.token);
  assert.equal(crossSource.http, 200);
  assert.equal(crossSource.status, 'unknown');

  // New valid grant G2 can resolve committed & rejected receipts from G1 (with ok:true!) and detects external_key mismatch
  const resC1 = await send(g2.token, g2.grant_id, 'v2/operations/resolve', { operation_id: 'op-c1', external_key: 'k1' });
  assert.equal(resC1.http, 200);
  assert.equal(resC1.ok, true);
  assert.equal(resC1.status, 'committed');
  assert.equal(resC1.id, r1.id);
  assert.equal(resC1.revision, r1.revision);

  const resStale = await send(g2.token, g2.grant_id, 'v2/operations/resolve', { operation_id: 'op-stale', external_key: 'k1' });
  assert.equal(resStale.http, 200);
  assert.equal(resStale.ok, true);
  assert.equal(resStale.status, 'rejected');
  assert.equal(resStale.error, 'revision_conflict');

  const keyMismatch = await send(g2.token, g2.grant_id, 'v2/operations/resolve', { operation_id: 'op-c1', external_key: 'k2' });
  assert.equal(keyMismatch.http, 409);
  assert.equal(keyMismatch.error, 'operation_mismatch');

  // Idempotent replay of op-c1 under G2 returns exact original receipt without double write
  const replayC1 = await send(g2.token, g2.grant_id, 'v2/memory/upsert', { operation_id: 'op-c1', external_key: 'k1', if_absent: true, content: 'alpha' });
  assert.equal(replayC1.http, 200);
  assert.equal(replayC1.revision, r1.revision);

  // Confirmed record r1 can be retired under G2 using exact (id, expected_revision)
  const ret1 = await send(g2.token, g2.grant_id, 'v2/memory/retire', { operation_id: 'op-ret1', external_key: 'k1', id: r1.id, expected_revision: r1.revision });
  assert.equal(ret1.http, 200);
  assert.equal(ret1.status, 'committed');
  assert.equal((await send(g2.token, g2.grant_id, 'v1/memory/resolve', { external_key: 'k1' })).state, 'retired');

  // G2 lacks 'restore' right -> restore refused (403)
  assert.equal((await send(g2.token, g2.grant_id, 'v2/memory/restore', { operation_id: 'op-rest1', external_key: 'k1', id: r1.id, expected_revision: ret1.revision, user_confirmed: true })).http, 403);

  // Confirmed record r2 can be updated under G2 using exact (id, expected_revision); stale revision conflicts
  const upd2 = await send(g2.token, g2.grant_id, 'v2/memory/upsert', { operation_id: 'op-upd2', external_key: 'k2', id: r2.id, expected_revision: r2.revision, content: 'beta-v2' });
  assert.equal(upd2.http, 200);
  assert.equal(upd2.status, 'committed');
  const staleRet2 = await send(g2.token, g2.grant_id, 'v2/memory/retire', { operation_id: 'op-stale-ret2', external_key: 'k2', id: r2.id, expected_revision: r2.revision });
  assert.equal(staleRet2.http, 409);

  // Unconfirmed create from G1 (never arrived) cancelled under G2 -> operations/resolve on cancelled op returns ok:true + status:cancelled
  const cancelLost = await send(g2.token, g2.grant_id, 'v2/operations/cancel-create', { operation_id: 'op-cancel-lost', external_key: 'k3', target_operation_id: 'op-lost-g1' });
  assert.equal(cancelLost.http, 200);
  assert.equal(cancelLost.status, 'committed');
  assert.ok(cancelLost.guard_revision);
  const resCancelled = await send(g2.token, g2.grant_id, 'v2/operations/resolve', { operation_id: 'op-lost-g1', external_key: 'k3' });
  assert.equal(resCancelled.http, 200);
  assert.equal(resCancelled.ok, true);
  assert.equal(resCancelled.status, 'cancelled');

  // Redeclare under G2 on cancelled guard succeeds with exact expected_guard_revision + user_confirmed
  const redecl = await send(g2.token, g2.grant_id, 'v2/memory/redeclare', { operation_id: 'op-redecl3', external_key: 'k3', expected_guard_revision: cancelLost.guard_revision, user_confirmed: true, content: 'gamma' });
  assert.equal(redecl.http, 200);
  assert.equal(redecl.status, 'committed');

  // Revoke G2 -> immediately 401
  engine.store.revoke('demo');
  assert.equal((await send(g2.token, g2.grant_id, 'v1/memory/resolve', { external_key: 'k2' })).http, 401);
});

test('Jarvis 2.0 recent tracks are scoped to the selected project and contain only user excerpts', async t => {
  const { engine, root, request, local } = await fixture(t);
  const peer = path.join(root, 'neighbor');
  const normalized = workspaceOf({ workspacePath:root });
  const workspace = process.platform === 'win32' ? normalized.replaceAll('\\', '/') : normalized;
  const ingest = (sessionId, workspacePath, source = 'jarvis2') =>
    engine.ingestExternalTurns({ source, sessionId, workspacePath, turns:[
      { role:'user', turnIndex:0, content:'first message '+sessionId },
      { role:'assistant', turnIndex:1, content:'private reply' },
    ] });
  ingest('jarvis2-here',root);
  ingest('jarvis2-other',peer);
  ingest('other-source',root,'agy');
  const args = { source:'jarvis2', workspace, query:'', refreshAgy:false, limit:30 };
  const tool = body => request('v1/tool', body, local);
  const { result } = await tool({ name:'session_search', workspacePath:root, args });
  assert.equal(result.strategy,'recent');
  assert.deepEqual(result.items.map(i => [i.sessionId,i.workspacePath]), [['jarvis2-here',workspace]]);
  assert.equal(result.items[0].matches[0].role,'user');
  assert.equal(result.items[0].matches[0].snippet,'first message jarvis2-here');
  assert.ok(!JSON.stringify(result).includes('private reply'));
  assert.equal(engine.searchSessions(args).total,1);
  assert.equal((await tool({ name:'session_search', workspacePath:root, args:{ ...args, workspace:peer } })).http,400);
  for (const name of ['session_read','app_session_read']) {
    const body = { name, workspacePath:peer, args:{ sessionId:'jarvis2-here' } };
    assert.equal((await tool(body)).ok,false);
    assert.equal((await tool({ ...body, workspacePath:root })).result.turns.length,2);
  }
});
