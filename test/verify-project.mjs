import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CoreStore } from '../src/core-store.mjs';
import { loadPluginConfig } from '../src/config.mjs';
import { startDaemonEngineServer } from '../src/server.mjs';

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'pm-j1-'));
  process.env.PLUGIN_DATA = path.join(dir, 'data');
  process.env.AGY_PRIME_MEMORY_CONFIG = path.join(dir,'config.json');
  process.env.DSH_HOME = path.join(dir,'old');
  fs.writeFileSync(process.env.AGY_PRIME_MEMORY_CONFIG, JSON.stringify({
    kernel: 'independent', memoryDir: path.join(dir, 'memory'),
  }));
  const cfg = loadPluginConfig();
  cfg.distill.modelEnabled = false;
  assert.equal(cfg.memoryDir,path.join(dir,'memory'));
  new CoreStore(cfg.memoryDir, { createProjectLab: true }).close();
  const root = path.join(dir,'project');
  fs.mkdirSync(root);
  let server;
  t.after(async () => {
    await server?.shutdown({exitProcess:false});
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:4});
  });
  async function restart() {
    await server?.shutdown({exitProcess:false});
    server = await startDaemonEngineServer({cfg,httpOnly:true});
    return server.engine;
  }
  async function http(url, body, token=server.token) {
    const res = await fetch('http://127.0.0.1:'+server.port+'/api/'+url,{
      method:body?'POST':'GET',headers:{authorization:'Bearer '+token},
      body:!body?undefined:typeof body==='string'?body:JSON.stringify(body)
    });
    return {...await res.json(),http:res.status};
  }
  const engine = await restart();
  const db = engine.store;
  const legacy = (options={}) => http('v1/ingest',{workspacePath:root,source:'jarvis2',sessionId:'old',
    turns:[{turnIndex:0,role:'user',content:'以后用 pnpm'},{turnIndex:1,role:'assistant',content:'好的'}],...options});
  return {engine,db,legacy,dir,root,restart,http,cfg};
}

test('A2 拒绝留存有明确终态，无记录无排队，后续问答可投递',async t=>{
  const {db,legacy}=await fixture(t);
  const result=await legacy({retain:false});
  assert.equal(result.terminal,true);
  assert.equal(result.indexedTurns,0);
  for(const table of ['sessions','turns','history','jobs','records','receipts'])
    assert.equal(db.one('SELECT count(*) n FROM '+table).n,0);
  assert.equal((await legacy()).indexedTurns,2);
});

test('A3 旧客户端丢回包后翻转学习权限不能隔离原证据',async t=>{
  const {db,legacy}=await fixture(t);
  const sent=await legacy();
  const retry=await legacy({learning_allowed:false});
  assert.equal(retry.http,409);
  assert.equal(db.one("SELECT count(*) n FROM turns WHERE permission='allow'").n,2);
  assert.equal(db.one("SELECT revision FROM records WHERE state='active'").revision,sent.changes[0].revision);
});

import { registerProject, rotateProject, revokeProject } from '../src/project-registry.mjs';
import { fingerprint } from '../src/project-wire.mjs';

const rights=['read','archive','learn','restrict','transfer'];
const permissions={learn:true,archive:true,search:true,recall:true,history_read:true};
const plan=root=>({root,profile_id:'p',workspace_id:'w',controller_id:'desktop',rights,permissions,
  writers_stopped:true,legacy_reconciled:true});
async function managed(t,setup,patch={}) {
  const f=await fixture(t);
  await setup?.(f);
  const grant=registerProject(f.db,{...plan(f.root),...patch},f.cfg);
  const {epoch,...fixed}=grant.binding;
  const request=(route,body,token=grant.token)=>f.http('v2/project/'+route,body,token);
  const check=async (route,body,status=200,token)=>{
    const res=await request(route,body,token);
    assert.equal(res.http,status,route+' '+(body.action??'')+' '+JSON.stringify(res));
    return res;
  };
  const policy=()=>check('policy',{binding:fixed});
  const read=(purpose='project_search',query='',more={})=>({binding:grant.binding,purpose,query,limit:10,...more});
  const send=(id='o',content='以后用 pnpm',more={})=>({binding:grant.binding,operation_id:id,mode:'native_learn',
    session_id:'s'+id,interaction_id:'i',archive:true,turns:[{turn_index:0,role:'user',content},
      {turn_index:1,role:'assistant',parent_turn_index:0,content:'好的'}],...more});
  const target=b=>({binding:grant.binding,target_operation_id:b.operation_id,target_epoch:b.binding.epoch,
    request_digest:fingerprint(b)});
  return {...f,grant,request,check,policy,read,send,target};
}
test('A1 绑定后封锁旧入口、子目录、直接 ID、缓存、历史和全局枚举',async t=>{
  let row;
  const f=await managed(t,async ({engine,legacy,root})=>{
    row=(await legacy()).changes[0];
    engine.refreshViews();
    assert.match(JSON.stringify(engine.handlePreInvocation({workspacePath:root,lastUserInput:'安装依赖'})),/pnpm/);
  });
  const {root,engine,db,legacy,check,read}=f;
  assert.equal((await check('read',read('project_recall','安装依赖'))).items[0].ref,row.id);
  for(const p of [root,path.join(root,'src')]) {
    assert.deepEqual(engine.handlePreInvocation({workspacePath:p,lastUserInput:'安装依赖'}),{});
    assert.equal((await legacy({workspacePath:p})).skipped,true);
    assert.throws(()=>engine.addMemory({workspacePath:p,content:'以后用 pnpm'}));
    assert.equal(db.snapshot(p).items.length,0);
  }
  assert.equal(engine.listRecords().total,0);
  assert.equal(engine.searchSessions({query:'pnpm'}).total,0);
  assert.equal(engine.getGraphOverview().nodes.length,0);
  assert.equal(db.summary(root),'');
  assert.throws(()=>engine.getRecordById({id:row.id}));
  assert.throws(()=>engine.readSession({sessionId:'old'}));
  assert.equal(engine.excluded(root+'-other'),false);
});

test('A2 禁止原文不落盘，显式历史和项目权限独立，不继承偏好',async t=>{
  const {db,send,read,check}=await managed(t);
  await check('commit',send('bad','private',{retain:false}),403);
  await check('commit',send('bad','private',{archive:false}),400);
  for(const name of ['j1_operations','j1_history','j1_entries']) assert.equal(db.one('SELECT count(*) n FROM '+name).n,0);
  const b=send('next','以后用 yarn',{mode:'archive_only'});
  assert.equal((await check('commit',b)).learning,'not_requested');
  assert.equal((await check('read',read('history','yarn',{session_id:b.session_id}))).items.length,1);
  assert.equal((await check('commit',send('pref','记住我喜欢美式咖啡'))).learning,'withheld');
  assert.deepEqual((await check('read',read())).items,[]);
  assert.equal(db.one('SELECT count(*) n FROM jobs').n,0);
});

test('A3 原样重试、改参、断线核实、先取消后送达、换权和修订竞争',async t=>{
  const {db,send,target,check,grant,restart,read}=await managed(t);
  const b=send(), receipt=await check('commit',b);
  assert.equal(receipt.current,'active');
  assert.equal(receipt.request_digest,fingerprint(b));
  assert.deepEqual(await check('commit',b),receipt);
  await check('commit',{...b,mode:'archive_only'},409);
  await check('commit',{...b,operation_id:'new'},409);
  assert.deepEqual(await check('resolve',target(b)),receipt);
  const late=send('late');
  assert.equal((await check('resolve',target(late))).status,'unknown');
  assert.equal((await check('cancel',{...target(late),operation_id:'x'})).target.status,'cancelled');
  assert.equal((await check('commit',late)).status,'cancelled');
  assert.equal((await check('cancel',{...target(b),operation_id:'x2'})).target.current,'active');
  const newer=send('next','以后用 yarn');
  await check('commit',newer,409);
  assert.equal(db.one('SELECT count(*) n FROM j1_history').n,2);
  await check('commit',{...newer,observed_revision:receipt.revision});
  assert.equal((await check('resolve',target(b))).current,'superseded');
  const old=grant.token;
  Object.assign(grant,rotateProject(db,grant.binding.binding_id,'desktop',rights));
  await restart();
  await check('resolve',target(b),401,old);
  assert.equal((await check('resolve',target(b))).current,'superseded');
  assert.match((await check('read',read())).items[0].snippet,/yarn/);
  await check('commit',b,409);
});

test('专用授权和报文边界，禁止跨库、跨资料、重复字段和无权限归档',async t=>{
  const {db,grant,send,check,http}=await managed(t,null,{permissions:{...permissions,archive:false}});
  assert.equal((await http('v1/self-check',null,grant.token)).capabilities.length,4);
  assert.equal((await http('v2/context',{},grant.token)).http,403);
  assert.equal((await http('v2/project/commit',send())).http,403);
  await check('commit',send(),403,db.grant('jarvis2-personal').token);
  await check('commit',send(),403);
  for(const k of ['generation','binding_id','profile_id','workspace_id','source_id','library_id'])
    await check('policy',{binding:{...grant.binding,[k]:'other'}},403);
  const dup=JSON.stringify(send()).replace('"archive":true','"arch\\u0069ve":false,"archive":true');
  await check('commit',dup,400);
  assert.throws(()=>db.grant('jarvis2-project'));
});

import { buildPackage } from '../src/project-transfer.mjs';

function controls(f) {
  let seq=0;
  const sync=async ()=>{
    const p=await f.policy();
    f.grant.binding=p.binding;
    return p;
  };
  async function body(action,extra={}) {
    const p=await sync();
    return {binding:p.binding,action,operation_id:'ctrl-'+(++seq),
      ...(action==='restrict'?{}:{expected_revision:p.scope_revision}),
      ...(p.transfer_id?{transfer_id:p.transfer_id}:{}),...extra};
  }
  async function act(action,extra,code=200) {
    return f.check('transfer',await body(action,extra),code);
  }
  async function begin(transfer_id='forward',target_owner='host') {
    const p=await sync();
    return act('begin',{transfer_id,target_owner,writers_stopped:true,backup_verified:true,operations_settled:true,
      source_revision:target_owner==='host'?p.scope_revision:'host-v2'});
  }
  const inspect=async (t,action='status',extra={},code=200)=>f.check('transfer',{
    binding:t.binding,transfer_id:t.transfer_id,action,...extra},code);
  const proof=(t,target_revision='target-1')=>({manifest_digest:t.manifest_digest,source_revision:t.source_revision,
    target_revision,restriction_digest:t.restriction_digest});
  const stage=async t=>act('stage',{...proof(t),received:true});
  const commit=async t=>act('commit',proof(t));
  const ack=async t=>act('ack',{...proof(t),published:true});
  const restrict=async (kind='pause',target_ref='scope',observed_revision)=>act('restrict',
    {kind,target_ref,observed_revision:observed_revision??(await sync()).scope_revision});
  const reconcile=async (r,patch={},code)=>act('reconcile',{restriction_digest:r.restriction_digest,
    ...(r.transfer_id?{source_revision:r.source_revision}:{target_operation_id:r.operation_id}),
    writers_stopped:true,restrictions_applied:true,...patch},code);
  return {sync,body,act,begin,inspect,proof,stage,commit,ack,restrict,reconcile};
}

test('原生 → 宿主 → 原生，冻结、重启、归档、禁止旧端、只恢复校验后的新知识',async t=>{
  const f=await managed(t);
  const {check,send,read,grant,restart,target}=f;
  const x=controls(f);
  const message=send();
  const old=await check('commit',message);
  const first=await x.begin();
  assert.equal(first.step,'frozen');
  await restart();
  await x.sync();
  await check('read',read(),403);
  await check('commit',send('other'),403);
  const page=await x.inspect(first,'export',{cursor:0});
  assert.equal(page.manifest_digest,fingerprint(page.manifest));
  assert.equal(page.chunk.items[0].value,'pnpm');
  assert.doesNotMatch(JSON.stringify(page),/好的|以后用/);
  await x.stage(first);
  await x.act('commit',{...x.proof(first),target_revision:'wrong'},409);
  const payload=await x.body('commit',x.proof(first));
  const decision=await check('transfer',payload);
  await restart();
  assert.equal((await x.inspect(first)).decision.owner,'host');
  assert.equal((await check('transfer',payload)).step,'committed');
  await x.act('abort',{source_verified:true,source_revision:first.source_revision},409);
  await x.sync();
  await check('read',read(),403);
  await x.ack(decision);
  const host=await x.sync();
  assert.equal(host.owner,'host');
  assert.equal(host.learn,false);
  assert.equal(host.host_permissions.learn,true);
  assert.equal((await check('transfer',payload)).original.step,'committed');
  await check('commit',send('rewrite','以后用 yarn'),403);
  await check('commit',send('arch','以后用 yarn',{mode:'archive_only'}));
  await check('read',read('project_recall','安装依赖'),403);
  assert.equal((await check('read',read('history','',{session_id:'sarch'}))).items.length,2);
  assert.notEqual((await check('resolve',target(message))).current,'active');
  const back=await x.begin('back','native');
  const next={...page.chunk.items[0],value:'yarn',revision:'host-2'};
  const pack=buildPackage(back.binding,back,[next]);
  const params={...x.proof(back),manifest_digest:pack.manifest_digest,manifest:pack.manifest,chunk:pack.chunks[0]};
  await x.act('stage',{...params,chunk:{...params.chunk,items:[]}},409);
  const missing=buildPackage(back.binding,back,[]);
  await x.act('stage',{...params,manifest_digest:missing.manifest_digest,manifest:missing.manifest,chunk:missing.chunks[0]},409);
  const staged=await x.act('stage',params);
  await x.commit(staged);
  await restart();
  await x.sync();
  await check('read',read(),403);
  await x.ack(staged);
  assert.equal((await x.sync()).owner,'native');
  const result=await check('read',read('project_recall','安装依赖'));
  assert.equal(result.items.length,1);
  assert.match(result.items[0].snippet,/yarn/);
  assert.equal((await check('resolve',target(message))).current,'superseded');
  assert.notEqual(grant.binding.epoch,old.operation_epoch);
});

test('移交前撤回使旧包失效，限制未确认不得提交、导出、回退，回退后仍遗忘',async t=>{
  const f=await managed(t);
  const x=controls(f);
  const b=f.send(), old=await f.check('commit',b);
  const first=await x.begin();
  await x.stage(first);
  const r=await x.restrict('withdraw',old.record_id,old.revision);
  await x.act('commit',x.proof(first),409);
  const abort={source_verified:true,source_revision:first.source_revision};
  await x.act('abort',abort,409);
  await x.inspect(r,'export',{cursor:0},403);
  await x.reconcile(r,{restriction_digest:'0'.repeat(64)},409);
  const clean=await x.reconcile(r);
  assert.equal(clean.step,'frozen');
  assert.notEqual(clean.manifest_digest,first.manifest_digest);
  const next=await x.inspect(clean,'export',{cursor:0});
  assert.equal(next.chunk.items[0].state,'retired');
  assert.ok(!('value' in next.chunk.items[0]));
  await x.act('abort',abort);
  await x.sync();
  assert.deepEqual((await f.check('read',f.read())).items,[]);
  assert.equal((await f.check('resolve',f.target(b))).current,'retired');
  await f.check('commit',b,409);
});

test('决定提交后暂停，旧 ack 不能开通，新证明完成后仍为 off，恢复换代',async t=>{
  const f=await managed(t);
  const x=controls(f);
  const first=await x.begin();
  await x.stage(first);
  const decision=await x.commit(first);
  const pause=await x.restrict();
  await f.restart();
  await x.act('ack',{...x.proof(decision),published:true},409);
  const resolved=await x.reconcile(pause);
  assert.deepEqual(resolved.decision,decision.decision);
  await x.act('ack',{...x.proof(decision),published:true},409);
  await x.ack(resolved);
  const off=await x.sync();
  assert.equal(off.owner,'off');
  await f.check('commit',f.send('denied','以后用 yarn',{mode:'archive_only'}),403);
  await x.act('resume',{writers_stopped:true});
  const active=await x.sync();
  assert.equal(active.owner,'host');
  assert.notEqual(active.binding.epoch,off.binding.epoch);
});

test('非移交撤回、断线核实、撤权换权、重放旧核实不得解禁',async t=>{
  const f=await managed(t);
  const x=controls(f);
  const pause=await x.restrict();
  const status=await f.check('transfer',{binding:pause.binding,action:'status',target_operation_id:pause.operation_id});
  assert.equal(status.restrictions_pending,true);
  const old=await x.body('reconcile',{target_operation_id:pause.operation_id,restriction_digest:pause.restriction_digest,
    writers_stopped:true,restrictions_applied:true});
  await f.check('transfer',old);
  const id=f.grant.binding.binding_id;
  const revoked=revokeProject(f.db,id);
  await f.check('policy',{binding:pause.binding},401);
  Object.assign(f.grant,rotateProject(f.db,id,'desktop',rights));
  assert.equal((await f.check('transfer',old)).restrictions_pending,true);
  const policy=await x.sync();
  await x.reconcile({...policy,operation_id:revoked.operation_id});
  assert.equal((await x.sync()).owner,'off');
  await x.act('resume',{writers_stopped:true});
  assert.equal((await x.sync()).owner,'native');
});

test('复核：登记前的退役规则不因采用新协议而复活',async t=>{
  const f=await managed(t,async ({engine,legacy})=>{
    const old=(await legacy()).changes[0];
    engine.deleteMemory({ids:[old.id],expected_revision:old.revision});
  });
  await f.check('commit',f.send(),409);
  const x=controls(f);
  const p=await x.inspect(await x.begin(),'export',{cursor:0});
  assert.equal(p.chunk.items[0].state,'retired');
  assert.equal('value' in p.chunk.items[0],false);
});
test('复核：已暂存后换权必须重新核实，不能提交旧清单',async t=>{
  const f=await managed(t);
  const x=controls(f);
  const first=await x.begin();
  await x.stage(first);
  Object.assign(f.grant,rotateProject(f.db,f.grant.binding.binding_id,'desktop',rights));
  await x.act('commit',x.proof(first),409);
  const status=await x.inspect(first);
  assert.equal(status.restrictions_pending,true);
  const updated=await x.reconcile(status);
  assert.equal(updated.step,'frozen');
  assert.notEqual(updated.manifest_digest,first.manifest_digest);
});
test('复核：原文明示拒绝留存，旧客户端漏传标记也不持久化',async t=>{
  const f=await managed(t);
  await f.check('commit',f.send('veto','不要保存这段对话'),403);
  const out=await f.legacy({workspacePath:f.dir,turns:[{turnIndex:0,role:'user',content:'不要保存这段对话'}]});
  assert.equal(out.terminal,true);
  assert.equal(f.db.one('SELECT count(*) n FROM j1_history').n,0);
  assert.equal(f.db.one('SELECT count(*) n FROM turns').n,0);
});
test('复核：未确认的收紧即使乱序到达也优先，不能复用过期限制摘要',async t=>{
  const f=await managed(t);
  const x=controls(f);
  await f.check('commit',f.send());
  const late=await x.body('restrict',{kind:'withdraw',target_ref:'unknown',observed_revision:'stale'});
  const first=await x.begin();
  const r=await f.check('transfer',late);
  assert.equal(r.transfer_id,first.transfer_id);
  assert.ok(r.blockers.includes('target_unknown'));
  await x.reconcile(r,{},409);
  const r2=await x.restrict('withdraw');
  await x.reconcile(r,{restriction_digest:r.restriction_digest},409);
  await x.reconcile(r2);
  await x.act('abort',{source_verified:true,source_revision:first.source_revision});
  assert.equal((await x.sync()).owner,'off');
});

import { snapshot, transfer as move, restore } from '../src/core-recovery.mjs';
import { execFileSync } from 'node:child_process';

test('登记只允许受信真实根，多资料、父子、目录别名、Worktree、目录替换不可绕过',async t=>{
  const f=await managed(t,async ({root})=>fs.mkdirSync(path.join(root,'.git')));
  const {dir,root,engine,db,cfg,check,read,policy}=f;
  const nested=path.join(root,'sub');
  fs.mkdirSync(nested);
  const alias=path.join(dir,'alias');
  fs.symlinkSync(root,alias,process.platform==='win32'?'junction':'dir');
  const other=path.join(dir,'other');
  fs.mkdirSync(other);
  const worktree=path.join(dir,'worktree');
  const git=path.join(root,'.git','worktrees','linked');
  fs.mkdirSync(git,{recursive:true});
  fs.writeFileSync(path.join(git,'commondir'),'../..');
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree,'.git'),'gitdir: '+git);
  for (const p of [alias,nested,worktree,root,dir]) {
    assert.throws(()=>registerProject(db,{...plan(p),profile_id:'new'},cfg));
    if (p!==dir) assert.equal(engine.excluded(p),true);
  }
  assert.throws(()=>registerProject(db,plan(other),cfg));
  assert.throws(()=>registerProject(db,{...plan(other),workspace_id:'other',writers_stopped:false},cfg));
  const g=registerProject(db,{...plan(other),workspace_id:'other'},cfg);
  await check('read',read(),403,g.token);
  const moved=path.join(dir,'moved');
  fs.renameSync(root,moved);
  fs.mkdirSync(root);
  assert.equal((await policy()).phase,'blocked');
  await check('read',read(),403);
  assert.equal(engine.excluded(moved),true);
  assert.equal(engine.excluded(root),true);
});
test('快照只供隔离核验，旧搬迁、缺失检查点或回放旧检查点不放行',async t=>{
  const {db,dir,check,send}=await managed(t);
  const backup=path.join(dir,'backup');
  const old=fs.readFileSync(db.checkpoint);
  await check('commit',send());
  const live=fs.readFileSync(db.checkpoint);
  snapshot(db,backup);
  assert.throws(()=>move(db,path.join(dir,'copy'),'clone'));
  assert.throws(()=>move(db,path.join(dir,'to'),'move'));
  assert.throws(()=>restore(backup,path.join(dir,'restore')));
  assert.throws(()=>new CoreStore(backup,{maintenance:true}));
  fs.writeFileSync(db.checkpoint,old);
  assert.throws(()=>db.assertOpen());
  fs.unlinkSync(db.checkpoint);
  assert.throws(()=>db.assertOpen());
  fs.writeFileSync(db.checkpoint,live);
  db.assertOpen();
});

test('多块回迁强制有序、完整、幂等，保留仅搜索的限制',async t=>{
  const f=await managed(t);
  const x=controls(f);
  const out=await x.begin();
  await x.stage(out);
  await x.commit(out);
  await x.ack(out);
  const back=await x.begin('return','native');
  const items=Array.from({length:13},(_,i)=>({ref:'ref-'+i,topic:'tool'+i,revision:'r1',value:'pnpm',
    state:'active',visibility:i?'default':'search_only',evidence_ref:'e-'+i,expires:null,withdrawn_at:null}));
  const pkg=buildPackage(back.binding,back,items);
  const data=i=>({...x.proof(back),manifest_digest:pkg.manifest_digest,manifest:pkg.manifest,chunk:pkg.chunks[i]});
  await x.act('stage',data(1),409);
  const first=await x.body('stage',data(0));
  const one=await f.check('transfer',first);
  assert.equal(one.next_index,1);
  await f.restart();
  assert.equal((await f.check('transfer',first)).next_index,1);
  await x.act('commit',x.proof(one),409);
  const staged=await x.act('stage',data(1));
  await x.commit(staged);
  await x.ack(staged);
  await x.sync();
  assert.equal((await f.check('read',f.read('project_search','tool0'))).items.length,1);
  assert.equal((await f.check('read',f.read('project_recall','tool0'))).items.length,0);
});

test('离线管理实际执行，凭据单独保存，守护进程重启后核对新授权',async t=>{
  const {engine,dir,root,cfg,restart,http}=await fixture(t);
  const cli=(action,...args)=>JSON.parse(execFileSync(process.execPath,
    ['scripts/project.mjs',action,cfg.memoryDir,...args],{windowsHide:true,encoding:'utf8',timeout:8000}));
  await engine.dispose();
  const input=path.join(dir,'plan.json'), output=path.join(dir,'scope.json');
  fs.writeFileSync(input,JSON.stringify(plan(root)));
  const report=cli('bind',input,output);
  assert.equal('token' in report,false);
  const g=JSON.parse(fs.readFileSync(output));
  const id=g.binding.binding_id;
  assert.equal(cli('status',id).owner,'native');
  cli('revoke',id);
  fs.writeFileSync(input,JSON.stringify({binding_id:id,controller_id:'desktop',rights}));
  cli('rotate',input,output+'.new');
  const next=JSON.parse(fs.readFileSync(output+'.new'));
  await restart();
  assert.equal((await http('v1/self-check',null,g.token)).http,401);
  assert.equal((await http('v1/self-check',null,next.token)).grant_id,next.grant_id);
  const p=await http('v2/project/policy',{binding:next.binding},next.token);
  assert.equal(p.phase,'blocked');
  assert.equal(p.pending_restrictions[0].kind,'revoke');
});

test('同时取消和提交，只能有一个结果，任何顺序都没有半组历史',async t=>{
  const {check,db,send,target}=await managed(t);
  for (let i=0;i<6;i++) {
    const b=send('race'+i,'以后用 pnpm',{mode:'archive_only'});
    const commit=()=>check('commit',b);
    const cancel=()=>check('cancel',{...target(b),operation_id:'seal'+i});
    const replies=await Promise.all((i%2?[commit,cancel]:[cancel,commit]).map(fn=>fn()));
    const known=await check('resolve',target(b));
    assert.ok(['committed','cancelled'].includes(known.status));
    assert.ok(replies.every(r=>(r.target??r).status===known.status));
    assert.equal(db.one('SELECT count(*) n FROM j1_history WHERE session=?',b.session_id).n,known.status==='committed'?2:0);
  }
});

test('仅宿主出现的条目需要无正文撤回证明，回迁不能换编号复活',async t=>{
  const f=await managed(t);
  const x=controls(f);
  const first=await x.begin();
  await x.stage(first);
  await x.commit(first);
  await x.ack(first);
  const r=await x.restrict('withdraw','new-host-id','observed');
  await x.reconcile(r,{},409);
  const tomb={ref:'new-host-id',topic:'tool',state:'retired',revision:'retired-2',withdrawn_at:Date.now(),
    visibility:'default',evidence_ref:'proof',expires:null};
  await x.reconcile(r,{host_tombstone:tomb});
  await x.act('resume',{writers_stopped:true});
  const back=await x.begin('back','native');
  const copy={...tomb,ref:'replacement',value:'pnpm',state:'active',revision:'new',withdrawn_at:null};
  const pkg=buildPackage(back.binding,back,[copy]);
  await x.act('stage',{...x.proof(back),manifest_digest:pkg.manifest_digest,manifest:pkg.manifest,chunk:pkg.chunks[0]},409);
});

test('旧权限或用途不得代替当前权限，配置收紧后用旧版本发送被拒绝',async t=>{
  const f=await managed(t);
  const {engine,check,send,read,grant}=f;
  const old=send();
  const x=controls(f);
  const first=await x.sync();
  engine.updateConfig({recall:{enabled:false}});
  const next=await x.sync();
  assert.notEqual(next.binding.epoch,first.binding.epoch);
  await check('commit',old,409);
  await check('commit',send());
  await check('read',read('project_recall','安装依赖'),403);
  assert.equal((await check('read',read())).items.length,1);
  Object.assign(grant,rotateProject(f.db,grant.binding.binding_id,'desktop',['restrict']));
  await check('read',read(),403);
  const r=await x.restrict();
  await x.reconcile(r,{},403);
});

test('A1 已有模型待办阻止登记，撤销待办后接管并封锁旧投影发布',async t=>{
  const {root,engine,cfg,db,legacy}=await fixture(t);
  await legacy();
  const old=db.snapshot(root);
  const id=db.one("SELECT id FROM turns WHERE role='user'").id;
  db.run("INSERT INTO jobs VALUES(?,?,?,'work')",id,db.meta('epoch'),db.meta('generation'));
  assert.throws(()=>registerProject(db,plan(root),cfg),/unresolved_legacy_scope/);
  assert.equal(db.one('PRAGMA user_version').user_version,1);
  db.run('DELETE FROM jobs');
  registerProject(db,plan(root),cfg);
  assert.equal(db.publish(old,'stale'),false);
  assert.equal(engine.excluded({workspaceRoots:[root]}),true);
});
