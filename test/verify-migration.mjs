import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { resolveDefaultPkgDir, loadPluginConfig, resolveRealPathForMatch } from '../src/config.mjs';
import { shortId } from '../src/memory-policy.mjs';
import { CoreStore, digest } from '../src/core-store.mjs';
import { hostRequest } from '../src/core-api.mjs';
import { startDaemonEngineServer } from '../src/server.mjs';
import { computeExternalExtKey } from '../src/external-memory.mjs';

const pkg=resolveDefaultPkgDir();
const jarvis='jarvis2-personal';
const hash=(...parts)=>digest(JSON.stringify(parts));
async function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pm-legacy-'));
  const source=path.join(root,'old');
  const dest=path.join(root,'independent');
  const sessions=path.join(root,'sessions.db');
  const receipts=path.join(root,'receipts.db');
  const workspace=path.join(root,'project');
  fs.mkdirSync(workspace);
  const config=path.join(root,'test.json');
  Object.assign(process.env,{HOME:root,USERPROFILE:root,DSH_HOME:path.join(root,'empty'),
    AGY_PRIME_MEMORY_CONFIG:config,PLUGIN_DATA:root,HF_HUB_OFFLINE:'1'});
  fs.writeFileSync(config,JSON.stringify({kernel:'legacy',dshMemoryDir:source,dshPrimeMemoryPkg:pkg,
    distill:{enabled:false},embedding:{allowLocalModels:false},sessions:{enabled:true,dbPath:sessions,includeDsh:false},
    soul:{enabled:false},daemon:{port:0}}));
  const server=await startDaemonEngineServer({cfg:loadPluginConfig(),httpOnly:true});
  t.after(async()=>{await server.shutdown({exitProcess:false});fs.rmSync(root,{recursive:true,force:true,maxRetries:5});});
  const e=server.engine;
  const scope='profile-1';
  const external_key=hash(scope,'known');
  const old=await e.upsertExternalMemory({source_id:jarvis,external_key,content:'verified note',
    type:'episodic',scene_name:jarvis,recall_policy:'search_only'});
  const prefText='Jarvis assistant preferences v1\n'+JSON.stringify({
    focusMinutes:15,meetingMinutes:10,deadlineMinutes:30,priority:'starred',briefTime:'08:30'});
  await e.upsertExternalMemory({source_id:jarvis,external_key:'prefs',content:prefText,
    type:'episodic',scene_name:jarvis,recall_policy:'search_only'});
  const legacy=new DatabaseSync(receipts);
  legacy.exec('CREATE TABLE receipts(scope,id,nativeId,fingerprint,keyHash,citation,saved);CREATE TABLE assistant_preferences(space,revision,externalKey,fingerprint,previous,paused)');
  legacy.prepare('INSERT INTO receipts VALUES(?,?,?,?,?,?,?)').run(scope,'known',old.id,hash('verified note'),
    computeExternalExtKey(jarvis,external_key),'local citation',Date.now());
  legacy.prepare('INSERT INTO assistant_preferences VALUES(?,?,?,?,?,?)').run('space','old','prefs',hash(prefText),null,0);
  legacy.close();
  const remoteKey={source_id:'secondbrain',external_key:'archived'};
  const archived=await e.upsertExternalMemory({...remoteKey,content:'closed sample',type:'user_info'});
  await e.retireExternalMemory(remoteKey);
  const local=await e.addMemory({content:'local fact',workspacePath:workspace});
  await e.ingestExternalTurns({source:'demo',sessionId:'s',workspacePath:workspace,turns:[
    {turnIndex:1,role:'user',content:'retained history'}]});
  e.sessionIndex.db.prepare('INSERT INTO pm_dispatch VALUES(?,?,?,0)').run(
    e.sessionIndex.db.prepare("SELECT id FROM turns WHERE session_id='s'").get().id,e.dispatch.library,'auto');
  await server.shutdown({exitProcess:false});
  fs.writeFileSync(path.join(source,'pending.json'),JSON.stringify({version:1,buckets:{auto:[{id:'not-safe'}]}}));
  fs.writeFileSync(path.join(source,'agy-transcript-cursors.json'),JSON.stringify({s:5}));
  const plan={sessions,jarvis:{receipts,scope,space:'space',owner:digest('null')},origin:source};
  return {root,source,dest,old,local,archived,external_key,plan};
}

test('real legacy import, Jarvis receipt, denied backlog and hash-only withdrawal',async t=>{
  const f=await fixture(t);
  const {migrate,activate}=await import('../src/core-migrate.mjs');
  const before=digest(fs.readFileSync(path.join(f.source,'memory.db')));
  const report=migrate(f.source,f.dest,f.plan);
  assert.equal(report.phase,'verified');
  assert.equal(report.counts.active,3);
  assert.equal(report.counts.retired,1);
  assert.equal(report.tasks,2);
  assert.throws(()=>new CoreStore(f.dest),/restricted/);
  const bundle=JSON.parse(fs.readFileSync(path.join(f.dest,'jarvis-rebind.json'),'utf8'));
  assert.equal(bundle.entries[0].externalKey,f.external_key);
  assert.equal(bundle.preferences.local.briefTime,'08:30');
  activate(f.dest,report.id);
  const db=new CoreStore(f.dest);
  try {
    assert.equal(db.one('SELECT count(*) n FROM jobs').n,0);
    assert.equal(db.one("SELECT count(*) n FROM turns WHERE permission='deny'").n,1);
    assert.equal(db.one('SELECT count(*) n FROM receipts').n,0);
    assert.equal(db.record(jarvis,f.external_key).id,f.old.id);
    assert.doesNotMatch(db.record(jarvis,'prefs').content,/08:30/);
    const auth=db.authorize(db.grant('secondbrain').token);
    const id={...db.identity(),source_id:'secondbrain',external_key:'archived'};
    const resolved=hostRequest(db,auth,'/api/v1/memory/resolve',id)[1];
    assert.equal(resolved.state,'retired');
    assert.equal(resolved.legacy_import,true);
    assert.equal(hostRequest(db,auth,'/api/v2/memory/upsert',{...id,operation_id:'other',if_absent:true,content:'new'})[0],409);
  }finally{db.close();}
  assert.equal(digest(fs.readFileSync(path.join(f.source,'memory.db'))),before);
});

test('journal conflict is quarantined, active external keys remain reserved, unknown input is refused',async t=>{
  const f=await fixture(t);
  const {migrate,activate}=await import('../src/core-migrate.mjs');
  fs.appendFileSync(path.join(f.source,'retire-journal.jsonl'),JSON.stringify({ev:'retire',id:f.old.id,ts:Date.now()})+'\n');
  const report=migrate(f.source,f.dest,f.plan);
  assert.equal(report.counts.quarantined,1);
  assert.throws(()=>activate(f.dest,'stale-manifest'),/manifest/);
  assert.throws(()=>migrate(f.source,f.dest,f.plan),/exist/i);
  fs.appendFileSync(path.join(f.source,'retire-journal.jsonl'),'{bad');
  assert.throws(()=>migrate(f.source,path.join(f.root,'broken'),f.plan),/journal|JSON/);
});

test('rollback builds a fresh legacy database and preserves native receipts after post-cutover writes',async t=>{
  const f=await fixture(t);
  const {migrate,activate,rollback}=await import('../src/core-migrate.mjs');
  activate(f.dest,migrate(f.source,f.dest,f.plan).id);
  const db=new CoreStore(f.dest);
  const grant=db.grant('secondbrain');
  const op={...db.identity(),source_id:'secondbrain',operation_id:'create',external_key:'after',
    content:'after cutover',type:'user_info',if_absent:true};
  const cr=hostRequest(db,db.authorize(grant.token),'/api/v2/memory/upsert',op)[1];
  db.tx(()=>db.save({...db.record(jarvis,f.external_key),state:'retired'}));
  db.close();
  const back=path.join(f.root,'back');
  const out=await rollback(f.dest,back,pkg);
  assert.equal(out.phase,'rollback_verified');
  const actual=new DatabaseSync(path.join(back,'memory.db'),{readOnly:true});
  try {
    assert.equal(actual.prepare('SELECT content FROM l1_records WHERE record_id=?').get(cr.id).content,'after cutover');
    assert.match(actual.prepare('SELECT metadata_json FROM l1_records WHERE record_id=?').get(f.old.id).metadata_json,/dsh_superseded/);
  }finally{actual.close();}
  const native=new CoreStore(f.dest,{maintenance:true});
  try {
    assert.equal(native.meta('state'),'frozen');
    assert.equal(native.one('SELECT count(*) n FROM receipts').n,1);
  }finally{native.close();}
});

test('Jarvis rebinds actual migrated IDs once, keeps a later local stop and local timing',async t=>{
  const f=await fixture(t);
  const {migrate,activate}=await import('../src/core-migrate.mjs');
  const report=migrate(f.source,f.dest,f.plan);
  activate(f.dest,report.id);
  const db=new CoreStore(f.dest);
  fs.writeFileSync(path.join(f.dest,jarvis+'.grant.json'),JSON.stringify(db.grant(jarvis)),{mode:0o600});
  db.close();
  fs.writeFileSync(process.env.AGY_PRIME_MEMORY_CONFIG,JSON.stringify({kernel:'independent',memoryDir:f.dest,daemon:{port:0}}));
  const server=await startDaemonEngineServer({cfg:loadPluginConfig(),httpOnly:true});
  try{
    const profile=path.join(f.root,'test-profile');
    fs.mkdirSync(profile);
    fs.writeFileSync(path.join(profile,'jarvis-desktop.json'),JSON.stringify({assistant:true,workspaces:[],
      personal:{memory:{descriptorFile:path.join(f.dest,'prime-host.json'),libraryId:'pm2:'+report.library_id}}}));
    const cli=spawn(process.execPath,['--import','tsx',path.resolve('scripts/rebind-jarvis.mjs'),profile,
      path.join(f.dest,'jarvis-rebind.json'),path.join(f.dest,'migration.json')],{
        cwd:path.resolve(process.env.PM_TEST_JARVIS||'../Jarvis 2.0'),timeout:25000,windowsHide:true,
        env:{...process.env,ORCA_BACKGROUND_LAUNCH:'1'}});
    let log='';
    cli.stderr.on('data',b=>{log+=b;});
    cli.stdout.resume();
    assert.equal((await once(cli,'close'))[0],0,log.slice(-420));
    assert.equal(fs.existsSync(path.join(profile,'jarvis-personal-memory.sqlite')),true);
    const script=`
      import assert from 'node:assert/strict'
      import {join} from 'node:path'
      import fs from 'node:fs'
      import {importV2Receipts,independentPreferences,changeIndependentPreferences} from './src/jarvis/personal/pm-v2-preferences.ts'
      import {personalMemory} from './src/jarvis/personal/memory.ts'
      const dir=process.env.PM_FIXTURE
      const data=join(dir,'independent')
      const bundle=JSON.parse(fs.readFileSync(join(data,'jarvis-rebind.json')))
      const memory={descriptorFile:join(data,'prime-host.json'),libraryId:'pm2:'+bundle.library_id}
      const s={dir,memory,owner:bundle.owner,allowed:async()=>true}
      await assert.rejects(importV2Receipts(s,{...bundle,owner:'other'}))
      await assert.rejects(importV2Receipts(s,{...bundle,entries:[{...bundle.entries[0],revision:'stale'}]}))
      await assert.rejects(importV2Receipts(s,{...bundle,entries:[{...bundle.entries[0],recordId:'unverified'}]}))
      assert.equal(await importV2Receipts(s,bundle),true)
      const p=await independentPreferences(s)
      assert.equal(p.values.priority,'starred')
      assert.equal(p.values.briefTime,'08:30')
      const query={action:'search',query:'verified'}
      assert.equal((await personalMemory(memory,query,dir)).items[0].id,'known')
      assert.equal((await personalMemory(memory,{action:'forget',id:'known'},dir)).state,'ready')
      assert.equal(await changeIndependentPreferences(s,{action:'pausePreferences',expected:p.revision,paused:true}),undefined)
      assert.equal(await importV2Receipts(s,bundle),false)
      assert.equal((await independentPreferences(s)).state,'paused')
      assert.equal((await personalMemory(memory,query,dir)).items.length,0)
    `;
    const child=spawn(process.execPath,['--import','tsx','--input-type=module','-e',script],
      {cwd:path.resolve(process.env.PM_TEST_JARVIS||'../Jarvis 2.0'),timeout:25000,windowsHide:true,
       env:{...process.env,ORCA_BACKGROUND_LAUNCH:'1',PM_FIXTURE:f.root}});
    let errors='';
    child.stderr.on('data',b=>{errors+=b;});
    child.stdout.resume();
    const [code]=await once(child,'close');
    assert.equal(code,0,errors.slice(-870));
  }finally{await server.shutdown({exitProcess:false});}
});

test('CE-2: rollback refuses unsupported cancellation BEFORE freezing, leaving source open and destination untouched',async t=>{
  const f=await fixture(t);
  const {migrate,activate,rollback,rollbackCheck}=await import('../src/core-migrate.mjs');
  assert.throws(()=>migrate(f.source,path.join(f.source,'nested'),f.plan),/separate_destination/);
  activate(f.dest,migrate(f.source,f.dest,f.plan).id);
  const db=new CoreStore(f.dest);
  const auth=db.authorize(db.grant('secondbrain').token);
  hostRequest(db,auth,'/api/v2/operations/cancel-create',{...db.identity(),source_id:'secondbrain',
    external_key:'absent',operation_id:'cancel',target_operation_id:'lost'});
  db.close();
  const pre=await rollbackCheck(f.dest,pkg);
  assert.equal(pre.ok,false);
  assert.equal(pre.blockers.guards,1);
  const dest=path.join(f.root,'safe');
  await assert.rejects(rollback(f.dest,dest,pkg),/cannot_represent/);
  assert.equal(fs.existsSync(dest),false);
  const reopened=new CoreStore(f.dest);
  try{
    assert.equal(reopened.meta('state'),'open');
    reopened.tx(()=>reopened.save({owner:'@local',key:'still-usable',content:'source stays writable'}));
  }finally{reopened.close();}
});

test('one dispatch cannot authorize an entire shared session, tampered evidence blocks publication', async t=>{
  const f=await fixture(t);
  const {migrate,activate}=await import('../src/core-migrate.mjs');
  const index=new DatabaseSync(f.plan.sessions);
  index.exec("INSERT INTO turns VALUES(NULL,'s',2,'user','other library secret',123)");
  index.exec("INSERT INTO pm_dispatch VALUES(last_insert_rowid(),'foreign','auto',0)");
  index.exec("INSERT INTO turns VALUES(NULL,'s',3,'user','unbound secret',456)");
  index.close();
  const diary=path.join(f.source,'retire-journal.jsonl');
  const event=JSON.parse(fs.readFileSync(diary,'utf8'));
  fs.writeFileSync(diary,JSON.stringify({...event,hash:digest('different')})+'\n');
  const report=migrate(f.source,f.dest,f.plan);
  assert.equal(report.counts.quarantined,1);
  assert.equal(report.turns,1);
  const bundle=path.join(f.dest,'jarvis-rebind.json');
  const original=fs.readFileSync(bundle);
  fs.writeFileSync(bundle,'{}');
  assert.throws(()=>activate(f.dest,report.id),/manifest/);
  fs.writeFileSync(bundle,original);
  assert.equal(report.history.foreign,1);
  assert.equal(report.history.unbound,1);
  assert.throws(()=>activate(f.dest,report.id),/history_coverage/);
  const db=new CoreStore(f.dest,{maintenance:true});
  try{
    assert.equal(db.one("SELECT count(*) n FROM turns WHERE content LIKE '%secret%'").n,0);
    assert.equal(db.one("SELECT count(*) n FROM history WHERE content LIKE '%secret%'").n,0);
  }finally{db.close();}
});

test('CE-1: offline history without dispatch rejects content-only proof and requires independent library-bound attestation',async t=>{
  const f=await fixture(t);
  const {migrate,activate}=await import('../src/core-migrate.mjs');
  const idx=new DatabaseSync(f.plan.sessions);
  idx.exec('DROP TABLE pm_dispatch');
  idx.close();
  const ws=path.join(f.root,'project');
  const canonicalOrigin=resolveRealPathForMatch(f.source);
  const bareSpec={source:'demo',session:'s',workspace:ws,turnIndex:1,role:'user',sha256:digest('retained history')};
  // Bare content-only history proof MUST be rejected!
  assert.throws(()=>migrate(f.source,path.join(f.root,'bare-history'),{...f.plan,history:[bareSpec]}),
    /missing_history_attestation/);
  const attestation={
    origin:f.source,
    libraryShortId:shortId(canonicalOrigin),
    memoryDirSha256:digest(canonicalOrigin),
    memoryDbSha256:digest(fs.readFileSync(path.join(f.source,'memory.db'))),
    allowedSources:['demo'],
    allowEmptyWorkspace:false,
    evidenceSource:'host_commit_log',
  };
  // Missing per-entry library binding MUST be rejected even with attestation header
  assert.throws(()=>migrate(f.source,path.join(f.root,'no-lib-bind'),{...f.plan,historyAttestation:attestation,history:[bareSpec]}),
    /missing_library_binding/);
  const validSpec={
    ...bareSpec,
    libraryShortId:shortId(canonicalOrigin),
    memoryDirSha256:digest(canonicalOrigin),
    attestation:{kind:'host_commit_receipt',producer:'demo-host',recordedAt:Date.now(),evidenceId:'ev-1'},
  };
  const plan={...f.plan,historyAttestation:attestation,history:[validSpec]};
  const report=migrate(f.source,f.dest,plan);
  assert.equal(report.phase,'verified');
  assert.equal(report.history.source,'attested');
  assert.equal(report.turns,1);
  assert.equal(report.tasks,1);
  const broken=new CoreStore(f.dest,{maintenance:true});
  broken.run("UPDATE records SET content='other' WHERE id=?",f.old.id);
  broken.close();
  assert.throws(()=>activate(f.dest,report.id),/manifest/);
  assert.throws(()=>new CoreStore(f.dest),/restricted/);
  assert.throws(()=>migrate(f.source,path.join(f.root,'bad'),{...plan,history:[{...validSpec,sha256:'0'.repeat(64)}]}),
    /history_proof/);
  assert.throws(()=>migrate(f.source,path.join(f.root,'foreign-lib'),{...plan,history:[{...validSpec,libraryShortId:'0'.repeat(16)}]}),
    /foreign_history_proof/);
});

async function historical(t,extra=false) {
  const f=await fixture(t);
  const file=path.join(f.source,'memory.db'),id=f.local.id;
  const db=new DatabaseSync(file);
  const meta={dsh_source_anchors:[{sessionId:'unlinked',turn:7,step:1}]};
  const starts='2021-04-03T01:02:03.000Z',ends='2080-04-03T01:02:03.000Z';
  db.prepare("UPDATE l1_records SET family='work',scope='global',workspace_id='',repo_key_name='repo-a',repo_key_owner='org',applicability='this-repo',metadata_json=?,valid_from=?,valid_to=? WHERE record_id=?")
    .run(JSON.stringify(meta),starts,ends,id);
  const daily=path.join(f.source,'records');
  for(const name of fs.readdirSync(daily)) {
    const p=path.join(daily,name);
    const lines=fs.readFileSync(p,'utf8').trim().split('\n').map(line=>{
      const r=JSON.parse(line);
      if(r.id!==id)return line;
      Object.assign(r,{scope:'global',workspaceId:'',metadata:meta,repoKeyName:'repo-a',repoKeyOwner:'org',
        applicability:'this-repo',validFrom:Date.parse(starts),validTo:Date.parse(ends)});
      return (extra?'\0'.repeat(79051):'')+JSON.stringify(r);
    });
    fs.writeFileSync(p,lines.join('\n')+'\n');
  }
  if(extra){
    const ref=db.prepare("SELECT * FROM l1_records WHERE record_id=?").get(id);
    const retired={...meta,dsh_superseded:{at:starts,reason:'manual'}};
    const keys=Object.keys(ref);
    for(const record_id of ['retiredA','retiredB']){
      const r={...ref,record_id,content:'old statement',metadata_json:JSON.stringify(retired)};
      db.prepare('INSERT INTO l1_records('+keys.join(',')+') VALUES('+keys.map(()=>'?').join(',')+')')
        .run(...keys.map(k=>r[k]));
      fs.appendFileSync(path.join(f.source,'retire-journal.jsonl'),
        JSON.stringify({id:record_id,ev:'retire',ts:starts,hash:digest(r.content)})+'\n');
    }
    fs.writeFileSync(path.join(daily,'orphan.jsonl'),JSON.stringify({id:'orphan1',content:'not verified'})+'\n');
  }
  db.close();
  const idx=new DatabaseSync(f.plan.sessions);
  idx.exec("UPDATE sessions SET title='Old conversation'");
  idx.close();
  return {...f,file,id,starts,ends};
}

test('CE-1: bare indexBinding cannot activate unproven archive, rehearsal stays non-activatable, swapped pair still fails',async t=>{
  const f=await historical(t);
  const {migrate,activate}=await import('../src/core-migrate.mjs');
  const idx=new DatabaseSync(f.plan.sessions);
  idx.exec('DELETE FROM pm_dispatch');
  idx.close();
  const first=migrate(f.source,f.dest,f.plan);
  assert.equal(first.phase,'incomplete');
  assert.equal(first.history.unbound,1);
  assert.equal(first.history.emptyDispatchTable,true);
  assert.throws(()=>activate(f.dest,first.id),/history_coverage/);
  const bound={origin:f.source,memory:digest(fs.readFileSync(f.file)),sessions:digest(fs.readFileSync(f.plan.sessions))};
  // Bare indexBinding MUST NOT certify unattested history!
  const boundDest=path.join(f.root,'bound-unattested');
  const boundReport=migrate(f.source,boundDest,{...f.plan,indexBinding:bound});
  assert.equal(boundReport.phase,'incomplete');
  assert.equal(boundReport.history.indexBindingVerified,true);
  assert.equal(boundReport.history.imported,0);
  assert.equal(boundReport.history.unbound,1);
  assert.throws(()=>activate(boundDest,boundReport.id),/history_coverage/);
  // Explicit compatibility rehearsal validates format without ever permitting activation
  const rehearsalDest=path.join(f.root,'rehearsal');
  const rehearsalReport=migrate(f.source,rehearsalDest,{...f.plan,indexBinding:bound,rehearsal:true});
  assert.equal(rehearsalReport.phase,'rehearsal');
  assert.equal(rehearsalReport.activatable,false);
  assert.equal(rehearsalReport.history.source,'rehearsal_index_binding');
  assert.equal(rehearsalReport.history.rehearsed,1);
  assert.equal(rehearsalReport.turns,0);
  assert.throws(()=>activate(rehearsalDest,rehearsalReport.id),/cannot_activate_rehearsal/);
  assert.throws(()=>new CoreStore(rehearsalDest),/restricted/);
  // Tampered indexBinding still rejected
  assert.throws(()=>migrate(f.source,path.join(f.root,'swapped'),
    {...f.plan,indexBinding:{...bound,sessions:'changed'}}),/index_binding/);
});

test('repository-only rows stay out of recall, projections, vectors and context, anchors remain private',async t=>{
  const f=await historical(t);
  const {migrate,activate}=await import('../src/core-migrate.mjs');
  const {PrimeMemoryEngine}=await import('../src/core-engine.mjs');
  activate(f.dest,migrate(f.source,f.dest,f.plan).id);
  const cfg=loadPluginConfig();
  cfg.memoryDir=f.dest;cfg.kernel='independent';cfg.embedding.localFeatures=true;
  const engine=new PrimeMemoryEngine(cfg);
  await engine.init();
  const db=engine.store;
  try{
    const args={query:'local fact',workspacePath:path.join(f.root,'other')};
    assert.equal((await engine.searchL1(args,true)).results.length,0);
    assert.equal(db.one('SELECT count(*) n FROM pm_vectors').n,0);
    assert.equal(db.snapshot('').items.length,0);
    assert.deepEqual(engine.getGraphOverview().nodes,[]);
    assert.deepEqual(engine.expandGraphNode({nodeId:f.id}).nodes,[]);
    const auth=db.authorize(db.grant('secondbrain',['read','context']).token);
    assert.deepEqual(hostRequest(db,auth,'/api/v2/context',{...db.identity(),source_id:'secondbrain',query:'local'})[1].items,[]);
    const item=engine.listRecords({family:'work'}).items.find(r=>r.id===f.id);
    assert.equal(item.family,'work');
    assert.doesNotMatch(JSON.stringify(item),/unlinked/);
    assert.equal(db.one("SELECT count(*) n FROM evidence WHERE record=? AND blocked=1",f.id).n,1);
    assert.equal(db.one('SELECT count(*) n FROM jobs').n,0);
  }finally{await engine.dispose();}
});

test('only corroborated zero prefixes are repaired, duplicates and isolated daily records survive',async t=>{
  const f=await historical(t,true);
  const {migrate,activate,rollback}=await import('../src/core-migrate.mjs');
  const report=migrate(f.source,f.dest,f.plan);
  assert.equal(report.repairs.length,1);
  assert.equal(report.duplicateRetired,1);
  assert.equal(report.orphans,1);
  assert.equal(report.counts.retired,3);
  activate(f.dest,report.id);
  const back=path.join(f.root,'back');
  assert.equal((await rollback(f.dest,back,pkg)).phase,'rollback_verified');
  const second=migrate(back,path.join(f.root,'second'));
  assert.equal(second.orphans,1);
  assert.equal(second.counts.retired,3);
  assert.equal(second.history.imported,1);
  const raw=new DatabaseSync(f.file);
  raw.prepare("UPDATE l1_records SET content='changed' WHERE record_id=?").run(f.id);
  raw.close();
  assert.throws(()=>migrate(f.source,path.join(f.root,'broken'),f.plan),/unverified_repair/);
});

test('legacy replay preserves family, attribution, expiry, ownership and rejects a modified export',async t=>{
  const f=await historical(t);
  const {migrate,activate,rollback,verifyRollback}=await import('../src/core-migrate.mjs');
  activate(f.dest,migrate(f.source,f.dest,f.plan).id);
  const back=path.join(f.root,'back');
  assert.equal((await rollback(f.dest,back,pkg)).phase,'rollback_verified');
  const raw=new DatabaseSync(path.join(back,'memory.db'));
  try{
    const r=raw.prepare('SELECT * FROM l1_records WHERE record_id=?').get(f.id);
    assert.equal(r.valid_from,f.starts);assert.equal(r.valid_to,f.ends);
    assert.equal(r.family,'work');assert.equal(r.applicability,'this-repo');
    assert.equal(r.repo_key_name,'repo-a');assert.equal(r.repo_key_owner,'org');
    assert.equal(JSON.parse(r.metadata_json).dsh_source_anchors[0].turn,7);
    raw.prepare("UPDATE l1_records SET family='chat' WHERE record_id=?").run(f.id);
  }finally{raw.close();}
  assert.throws(()=>verifyRollback(back),/rollback_/);
});

test('roundtrip keeps original workspace spelling, retention markers and disabled receipts',async t=>{
  const f=await historical(t,true);
  const {migrate,activate,rollback}=await import('../src/core-migrate.mjs');
  const index=new DatabaseSync(f.plan.sessions);
  const rawPath=path.join(f.root,'project')+path.sep+'.';
  index.prepare('UPDATE sessions SET workspace_path=?').run(rawPath);
  index.close();
  activate(f.dest,migrate(f.source,f.dest,f.plan).id);
  const dest=path.join(f.root,'out');
  await rollback(f.dest,dest,pkg);
  const copy=new DatabaseSync(path.join(dest,'sessions-index.db'),{readOnly:true});
  try{assert.equal(copy.prepare('SELECT workspace_path FROM sessions').get().workspace_path,rawPath);}
  finally{copy.close();}
  const reopened=path.join(f.root,'reopened');
  const report=migrate(dest,reopened);
  activate(reopened,report.id);
  const db=new CoreStore(reopened);
  try{
    assert.equal(db.one("SELECT count(*) n FROM records WHERE state='retired'").n,3);
    assert.equal(db.one('SELECT count(*) n FROM legacy_orphans').n,1);
    assert.equal(db.one('SELECT count(*) n FROM grants').n,0);
    assert.equal(db.one('SELECT count(*) n FROM eligible_records WHERE id=?',f.id).n,0);
  }finally{db.close();}
});

test('incomplete index and missing sidecar cannot be silently certified',async t=>{
  const f=await fixture(t);
  const {migrate,activate}=await import('../src/core-migrate.mjs');
  const index=new DatabaseSync(f.plan.sessions);
  index.exec("DELETE FROM pm_dispatch; DELETE FROM turns; UPDATE sessions SET turn_count=1");
  index.close();
  const report=migrate(f.source,f.dest,f.plan);
  assert.equal(report.phase,'incomplete');
  assert.throws(()=>activate(f.dest,report.id),/coverage/);
  const absent=path.join(f.root,'missing');
  assert.equal(migrate(f.source,absent,{jarvis:f.plan.jarvis}).phase,'incomplete');
});

test('rollback verification checks session totals and rejects injected dispatch rows',async t=>{
  const f=await historical(t);
  const {migrate,activate,rollback,verifyRollback}=await import('../src/core-migrate.mjs');
  activate(f.dest,migrate(f.source,f.dest,f.plan).id);
  const back=path.join(f.root,'roundtrip');
  await rollback(f.dest,back,pkg);
  const change=sql=>{
    const idx=new DatabaseSync(path.join(back,'sessions-index.db'));
    try{idx.exec(sql);}finally{idx.close();}
    assert.throws(()=>verifyRollback(back),/rollback_mismatch_history/);
    assert.throws(()=>migrate(back,path.join(f.root,'rejected')),/rollback_mismatch_history/);
  };
  change('UPDATE sessions SET turn_count=turn_count+1');
  change("UPDATE sessions SET turn_count=turn_count-1; INSERT INTO pm_dispatch SELECT id,'foreign','auto',0 FROM turns");
});

test('the return trip respects tighter workspace exclusions on detached material',async t=>{
  const f=await historical(t,true);
  const {migrate,activate,rollback}=await import('../src/core-migrate.mjs');
  const workspaceId=path.join(f.root,'withdrawn');
  fs.mkdirSync(workspaceId);
  fs.writeFileSync(path.join(f.source,'records','orphan.jsonl'),
    JSON.stringify({id:'orphan1',workspaceId,content:'do not import'})+'\n');
  const first=migrate(f.source,f.dest,f.plan);
  assert.equal(first.orphans,1);
  activate(f.dest,first.id);
  const back=path.join(f.root,'roundtrip');
  await rollback(f.dest,back,pkg);
  const again=migrate(back,path.join(f.root,'again'),{excludedWorkspaces:[workspaceId]});
  assert.equal(again.orphans,0);
});

test('a wholly foreign session index cannot establish coverage for the requested library',async t=>{
  const f=await fixture(t);
  const {migrate,activate}=await import('../src/core-migrate.mjs');
  const idx=new DatabaseSync(f.plan.sessions);
  try{idx.exec("UPDATE pm_dispatch SET library='foreign'");}finally{idx.close();}
  const report=migrate(f.source,f.dest,f.plan);
  assert.equal(report.history.foreign,1);
  assert.equal(report.phase,'incomplete');
  assert.throws(()=>activate(f.dest,report.id),/history_coverage/);
  const explicit=migrate(f.source,path.join(f.root,'just-records'),{recordsOnly:true,jarvis:f.plan.jarvis});
  assert.equal(explicit.phase,'verified');
  assert.equal(explicit.history.source,'records_only');
});

test('a legacy end exactly at the Unix epoch is a real cutoff, including for projections and host reads',async t=>{
  const f=await fixture(t);
  const {migrate,activate}=await import('../src/core-migrate.mjs');
  const raw=new DatabaseSync(path.join(f.source,'memory.db'));
  try{raw.exec("UPDATE l1_records SET valid_to='1970-01-01T00:00:00.000Z'");}
  finally{raw.close();}
  const report=migrate(f.source,f.dest,f.plan);
  activate(f.dest,report.id);
  const db=new CoreStore(f.dest);
  try{
    const ws=db.one('SELECT workspace FROM records WHERE id=?',f.local.id).workspace;
    assert.equal(db.snapshot(ws).items.length,0);
    const auth=db.authorize(db.grant(jarvis).token);
    const row=db.record(jarvis,f.external_key);
    assert.throws(()=>hostRequest(db,auth,'/api/v1/tool',{name:'app_get_record',
      args:{...db.identity(),source_id:jarvis,id:row.id,expected_revision:row.revision}}),/revision_conflict/);
  }finally{db.close();}
});

test('CE-1 reversible quarantine path: isolates unknown/early/empty-workspace turns, survives rollback, promotes only attested commit-evidence turns', async t => {
  const f=await fixture(t);
  const {migrate,activate,rollback,verifyQuarantinedHistory}=await import('../src/core-migrate.mjs');
  const {PrimeMemoryEngine}=await import('../src/core-engine.mjs');
  const ws=path.join(f.root,'project');
  const canonicalOrigin=resolveRealPathForMatch(f.source);
  const canonicalWs=resolveRealPathForMatch(ws);
  const now=Date.now();
  const cutoff=now-60_000;

  // Populate sessions-index.db with empty pm_dispatch and 4 unknown-provenance turns:
  // 1) demo turn (within window, later verified via jarvis-pm-commit-evidence.v1)
  // 2) early DSH turn predating library creation (before cutoff)
  // 3) empty-workspace AGY Stop Hook turn
  // 4) second unproven jarvis-codex turn in same session as verified turn (tests partial promotion & mixed title clearing)
  const idx=new DatabaseSync(f.plan.sessions);
  idx.exec('DELETE FROM pm_dispatch');
  idx.prepare("UPDATE sessions SET title='Demo Title' WHERE session_id='s'").run();
  idx.prepare("UPDATE turns SET timestamp=? WHERE session_id='s' AND turn_index=1").run(now);
  idx.prepare("INSERT INTO turns(session_id,turn_index,role,content,timestamp) VALUES('s',2,'assistant','unverified reply',?)").run(now+1);
  idx.prepare("UPDATE sessions SET turn_count=2 WHERE session_id='s'").run();
  idx.prepare(`INSERT INTO sessions(session_id,source,title,workspace_path,workspace_name,file_path,file_size,file_mtime_ms,created_at,updated_at,turn_count,is_excluded)
    VALUES('dsh-old','dsh','Early DSH',?,'project','',0,0,?,?,1,0)`).run(ws,cutoff-10_000,cutoff-10_000);
  idx.prepare("INSERT INTO turns(session_id,turn_index,role,content,timestamp) VALUES('dsh-old',0,'user','early dsh secret',?)").run(cutoff-10_000);
  idx.prepare(`INSERT INTO sessions(session_id,source,title,workspace_path,workspace_name,file_path,file_size,file_mtime_ms,created_at,updated_at,turn_count,is_excluded)
    VALUES('agy-empty','agy','Dev Desktop','','Global','',0,0,?,?,1,0)`).run(now,now);
  idx.prepare("INSERT INTO turns(session_id,turn_index,role,content,timestamp) VALUES('agy-empty',0,'user','empty ws secret',?)").run(now);
  idx.close();

  // Default strict mode MUST block activation
  const strictDest=path.join(f.root,'strict');
  const strictReport=migrate(f.source,strictDest,{...f.plan,libraryCreatedAt:cutoff});
  assert.equal(strictReport.phase,'incomplete');
  assert.equal(strictReport.history.unbound,4);
  assert.equal(strictReport.history.early,1);
  assert.throws(()=>activate(strictDest,strictReport.id),/history_coverage/);

  // Explicit quarantineUnboundHistory isolates all 4 without manual per-turn review
  const qReport=migrate(f.source,f.dest,{...f.plan,quarantineUnboundHistory:true,libraryCreatedAt:cutoff});
  assert.equal(qReport.phase,'verified');
  assert.equal(qReport.history.source,'quarantined_only');
  assert.equal(qReport.history.legacyProvenance,'quarantined_only');
  assert.equal(qReport.history.imported,0);
  assert.equal(qReport.history.quarantined,4);
  assert.equal(qReport.quarantinedHistory,4);
  assert.equal(qReport.turns,0);
  assert.equal(qReport.history.quarantinedByReason.early_history_before_library,1);
  assert.equal(qReport.history.quarantinedByReason.empty_workspace_unproven,1);
  assert.equal(qReport.history.quarantinedByReason.empty_dispatch_table,2);
  activate(f.dest,qReport.id);

  // Quarantined turns MUST NOT leak into search, readSession, jobs, facts, recall, or grants
  const cfg=loadPluginConfig();
  cfg.memoryDir=f.dest; cfg.kernel='independent';
  const engine=new PrimeMemoryEngine(cfg);
  await engine.init();
  try{
    assert.equal(engine.searchSessions({query:'retained'}).items.length,0);
    assert.equal(engine.searchSessions({query:'secret'}).items.length,0);
    assert.throws(()=>engine.readSession({sessionId:'s'}),/session_unavailable/);
    assert.equal(engine.store.one('SELECT count(*) n FROM turns').n,0);
    assert.equal(engine.store.one('SELECT count(*) n FROM history').n,0);
    assert.equal(engine.store.one('SELECT count(*) n FROM jobs').n,0);
    assert.equal(engine.store.one('SELECT count(*) n FROM legacy_history_quarantine').n,4);
  }finally{await engine.dispose();}

  // Reversible across rollback -> verifyRollback -> re-import (quarantined turns stay quarantined, never drift to paired!)
  const back=path.join(f.root,'back-q');
  const rb=await rollback(f.dest,back,pkg);
  assert.equal(rb.phase,'rollback_verified');
  assert.equal(rb.turns,0);
  assert.equal(rb.provenance.legacyHistoryMode,'quarantined_only');
  assert.equal(rb.provenance.quarantinedTurns,4);
  const statusFile=path.join(back,'migration.json');
  fs.writeFileSync(statusFile,JSON.stringify({...rb,provenance:{...rb.provenance,legacyHistoryMode:'paired'}}));
  assert.throws(()=>migrate(back,path.join(f.root,'forged-provenance')),/rollback_provenance_mismatch/);
  fs.writeFileSync(statusFile,JSON.stringify(rb));
  const returned=path.join(f.root,'ret-q');
  const retRep=migrate(back,returned);
  assert.equal(retRep.phase,'verified');
  assert.equal(retRep.history.source,'quarantined_only');
  assert.equal(retRep.history.quarantined,4);
  assert.equal(retRep.turns,0);
  activate(returned,retRep.id);

  // Later automated verification using jarvis-pm-commit-evidence.v1 JSONL (with an unrelated foreign-library line ignored!)
  const evFile=path.join(f.root,'commit-evidence.jsonl');
  const lines=[
    // Foreign library line - safely skipped
    JSON.stringify({
      schema:'jarvis-pm-commit-evidence.v1',recordedAt:now+10,producer:'jarvis-old',source:'demo',kernel:'legacy',
      library:{library_short_id:'0'.repeat(16),memory_dir_sha256:'0'.repeat(64)},
      session:'foreign-s',workspace:canonicalWs,workspace_sha256:digest(canonicalWs),
      turns:[{turnIndex:0,role:'user',sha256:digest('not ours')}],
      ack:{ingestedTurns:1,indexedTurns:1},
    }),
    // Valid evidence for turn 1 of session 's'
    JSON.stringify({
      schema:'jarvis-pm-commit-evidence.v1',recordedAt:now+10,producer:'jarvis-old',source:'demo',kernel:'legacy',
      library:{library_short_id:shortId(canonicalOrigin),memory_dir_sha256:digest(canonicalOrigin)},
      session:'s',workspace:canonicalWs,workspace_sha256:digest(canonicalWs),
      turns:[{turnIndex:1,role:'user',sha256:digest('retained history')}],
      ack:{ingestedTurns:1,indexedTurns:1},
    }),
  ];
  fs.writeFileSync(evFile,lines.join('\n')+'\n','utf8');
  const proofPlan={
    historyAttestation:{
      origin:f.source,
      libraryShortId:shortId(canonicalOrigin),
      memoryDirSha256:digest(canonicalOrigin),
      memoryDbSha256:digest(fs.readFileSync(path.join(f.source,'memory.db'))),
      sessionsDbSha256:digest(fs.readFileSync(f.plan.sessions)),
      allowedSources:['demo'],
      allowEmptyWorkspace:false,
      notBefore:cutoff,
      evidenceSource:'jarvis-pm-commit-evidence.v1',
    },
    historyEvidenceFiles:[evFile],
  };

  for (const field of ['memoryDbSha256','sessionsDbSha256']) {
    const changed={...proofPlan,historyAttestation:{...proofPlan.historyAttestation,[field]:'0'.repeat(64)}};
    assert.throws(()=>verifyQuarantinedHistory(returned,changed,{promote:true}),/invalid_history_attestation/);
  }
  const sid=digest(JSON.stringify(['demo','s']));
  const mutate=fn=>{
    const db=new CoreStore(returned);
    try { fn(db); } finally { db.close(); }
  };
  mutate(db=>db.run('INSERT INTO sessions VALUES(?,?,?,?,?)',sid,'demo','s','another-workspace','local'));
  assert.throws(()=>verifyQuarantinedHistory(returned,proofPlan,{promote:true}),/history_session_conflict/);
  mutate(db=>{
    db.run('UPDATE sessions SET workspace=? WHERE sid=?',canonicalWs,sid);
    db.run("INSERT INTO turns VALUES(?,?,?,?,?,?,?,NULL,NULL,'deny',?)",'existing',sid,1,'user','native',now,digest('native'),db.meta('epoch'));
  });
  assert.throws(()=>verifyQuarantinedHistory(returned,proofPlan,{promote:true}),/history_turn_conflict/);
  mutate(db=>{
    assert.equal(db.one('SELECT count(*) n FROM legacy_history_quarantine').n,4);
    db.run("DELETE FROM turns WHERE id='existing'");
    db.run('DELETE FROM sessions WHERE sid=?',sid);
  });
  // Dry-run matches 1 without mutating DB
  const dry=verifyQuarantinedHistory(returned,proofPlan,{promote:false});
  assert.equal(dry.matched,1);
  assert.equal(dry.promoted,0);
  assert.equal(dry.remainingQuarantined,4);
  assert.equal(dry.foreignEvidenceLines,1);

  // Promote moves ONLY the verified turn with permission='deny', title cleared (mixed with remaining turn 2)
  const prom=verifyQuarantinedHistory(returned,proofPlan,{promote:true});
  assert.equal(prom.matched,1);
  assert.equal(prom.promoted,1);
  assert.equal(prom.remainingQuarantined,3);
  const db=new CoreStore(returned);
  try{
    assert.equal(db.one('SELECT count(*) n FROM turns').n,1);
    assert.equal(db.one('SELECT permission FROM turns').permission,'deny');
    assert.equal(db.one('SELECT origin_kind FROM history_provenance').origin_kind,'legacy_promoted');
    assert.equal(db.one('SELECT title FROM sessions').title,'');
    assert.equal(db.one('SELECT count(*) n FROM legacy_history_quarantine').n,3);
    assert.equal(db.one('SELECT count(*) n FROM jobs').n,0);
    // Tampering with quarantine checksum is caught immediately
    db.run("UPDATE legacy_history_quarantine SET checksum='bad' WHERE rowid=(SELECT min(rowid) FROM legacy_history_quarantine)");
  }finally{db.close();}
  assert.throws(()=>verifyQuarantinedHistory(returned,proofPlan,{promote:false}),/quarantine_integrity_failed/);
});

test('CE-2: pre-flight rejects all unexpressible states & target_exists without freezing; crash recovery prevents double-write', async t => {
  const {migrate,activate,rollback,rollbackCheck,resumeRollback,abortRollback,verifyRollback}=await import('../src/core-migrate.mjs');
  const {freeze}=await import('../src/core-recovery.mjs');

  async function cleanActive(name) {
    const f=await fixture(t);
    const dest=path.join(f.root,name);
    activate(dest,migrate(f.source,dest,f.plan).id);
    return {f,dest};
  }

  // 1. Paused scope -> fails pre-flight, source stays open & writable
  {
    const {f,dest}=await cleanActive('paused');
    const db=new CoreStore(dest);
    db.tx(()=>{db.invalidate(''); db.run("UPDATE scopes SET paused=1 WHERE workspace=''");});
    db.close();
    const out=path.join(f.root,'out-paused');
    assert.equal((await rollbackCheck(dest,pkg)).blockers.pausedScopes,1);
    await assert.rejects(rollback(dest,out,pkg),/cannot_represent_in_legacy/);
    assert.equal(fs.existsSync(out),false);
    const check=new CoreStore(dest); check.close();
  }

  // 2. Pending job -> fails pre-flight, source stays open & writable
  {
    const {f,dest}=await cleanActive('jobs');
    const db=new CoreStore(dest);
    const turnId=db.one('SELECT id FROM turns LIMIT 1').id;
    db.tx(()=>db.run('INSERT INTO jobs VALUES(?,?,?,?)',turnId,db.meta('epoch'),db.meta('generation'),'work'));
    db.close();
    const out=path.join(f.root,'out-jobs');
    assert.equal((await rollbackCheck(dest,pkg)).blockers.jobs,1);
    await assert.rejects(rollback(dest,out,pkg),/cannot_represent_in_legacy/);
    assert.equal(fs.existsSync(out),false);
    const check=new CoreStore(dest); check.close();
  }

  // 3. Quarantined record / legacy quarantine -> fails pre-flight, source stays open
  {
    const {f,dest}=await cleanActive('quar');
    const db=new CoreStore(dest);
    db.tx(()=>db.save({owner:'@local',key:'q1',content:'bad',state:'quarantined'}));
    db.close();
    const out=path.join(f.root,'out-quar');
    assert.equal((await rollbackCheck(dest,pkg)).blockers.nonExpressibleRecords,1);
    await assert.rejects(rollback(dest,out,pkg),/cannot_represent_in_legacy/);
    assert.equal(fs.existsSync(out),false);
    const check=new CoreStore(dest); check.close();
  }

  // 4. Target already exists & invalid legacy package -> fails pre-flight, source stays open, existing target untouched
  {
    const {f,dest}=await cleanActive('exists');
    const out=path.join(f.root,'existing-dir');
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out,'sentinel.txt'),'keep');
    await assert.rejects(rollback(dest,out,pkg),/target_exists/);
    assert.equal(fs.readFileSync(path.join(out,'sentinel.txt'),'utf8'),'keep');
    await assert.rejects(rollback(dest,path.join(f.root,'bad-pkg'),path.join(f.root,'nonexistent-pkg')),/invalid_legacy_package/);
    const check=new CoreStore(dest); check.close();
  }

  {
    const {f,dest}=await cleanActive('raced-destination');
    const out=path.join(f.root,'raced-dir');
    const manifest=path.join(out,'migration.json');
    await assert.rejects(rollback(dest,out,pkg,{_testHooks:{afterFreeze(){
      fs.mkdirSync(out);
      fs.writeFileSync(manifest,'{"other":true}');
    }}}),/EEXIST/);
    assert.equal(fs.readFileSync(manifest,'utf8'),'{"other":true}');
    assert.equal(abortRollback(dest).state,'open');
    assert.equal(fs.readFileSync(manifest,'utf8'),'{"other":true}');
  }

  // 5. Injected write failure afterCheckpoint -> preserves checkpoint + failure site; abortRollback cleanly reopens & tombstones failed site
  {
    const {f,dest}=await cleanActive('fail-abort');
    const out=path.join(f.root,'fail-site-1');
    await assert.rejects(rollback(dest,out,pkg,{_testHooks:{afterCheckpoint(){throw new Error('injected_disk_full');}}}),/injected_disk_full/);
    assert.equal(fs.existsSync(path.join(out,'native-checkpoint','prime.sqlite')),true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(out,'migration.json'),'utf8')).phase,'rollback_failed');
    assert.throws(()=>verifyRollback(out),/rollback_unverified/);
    assert.throws(()=>new CoreStore(dest),/restricted/);
    const reopened=abortRollback(dest);
    assert.equal(reopened.state,'open');
    assert.equal(JSON.parse(fs.readFileSync(path.join(out,'migration.json'),'utf8')).phase,'rollback_aborted');
    assert.throws(()=>verifyRollback(out),/rollback_unverified/);
    // Source is usable again and can later run a clean rollback!
    const db=new CoreStore(dest);
    db.tx(()=>db.save({owner:'@local',key:'after-abort',content:'usable after abort'}));
    db.close();
    const out2=path.join(f.root,'clean-after-abort');
    const ok2=await rollback(dest,out2,pkg);
    assert.equal(ok2.phase,'rollback_verified');
    // Published freeze CANNOT be reopened!
    assert.throws(()=>abortRollback(dest),/rollback_already_published/);
    await assert.rejects(resumeRollback(dest,path.join(f.root,'again'),pkg),/rollback_already_published/);
  }

  // 6. Injected write failure afterExport -> resumeRollback retries to new destination cleanly
  {
    const {f,dest}=await cleanActive('fail-retry');
    const out1=path.join(f.root,'fail-site-2');
    await assert.rejects(rollback(dest,out1,pkg,{_testHooks:{afterExport(){throw new Error('injected_verify_crash');}}}),/injected_verify_crash/);
    const out2=path.join(f.root,'retry-ok');
    const res=await resumeRollback(dest,out2,pkg);
    assert.equal(res.phase,'rollback_verified');
    assert.equal(JSON.parse(fs.readFileSync(path.join(out1,'migration.json'),'utf8')).phase,'rollback_superseded');
    assert.equal(verifyRollback(out2).phase,'rollback_verified');
    assert.throws(()=>abortRollback(dest),/rollback_already_published/);
  }

  // 7. Injected crash AFTER point-of-no-return ('publishing'), BEFORE writing rollback_verified manifest -> abort FORBIDDEN, resume completes idempotently!
  {
    const {f,dest}=await cleanActive('fail-publish');
    const out=path.join(f.root,'publish-crash');
    await assert.rejects(rollback(dest,out,pkg,{_testHooks:{beforePublishManifest(){throw new Error('crash_before_manifest');}}}),/crash_before_manifest/);
    assert.throws(()=>abortRollback(dest),/rollback_already_published/);
    const completed=await resumeRollback(dest,out,pkg);
    assert.equal(completed.phase,'rollback_verified');
    assert.equal(verifyRollback(out).phase,'rollback_verified');
    assert.throws(()=>abortRollback(dest),/rollback_already_published/);
  }

  // 8. Manual recovery freeze (non-rollback) CANNOT be unfrozen via abortRollback
  {
    const {f,dest}=await cleanActive('manual-freeze');
    const db=new CoreStore(dest,{maintenance:true});
    freeze(db);
    db.close();
    assert.throws(()=>abortRollback(dest),/cannot_unfreeze_non_rollback/);
  }
});

test('CE-7b: Jarvis 2.0 v1 save_bindings tombstones, receipts.retired and retired_preferences survive migration, rollback and re-import without resurrection', async t => {
  const f=await fixture(t);
  const {migrate,activate,rollback,verifyRollback}=await import('../src/core-migrate.mjs');
  const scope='profile-1';
  const legacyKeyOld=hash(scope,'forgotten-old');
  const legacyKeyNew=hash(scope,'forgotten-new');
  const retiredPrefKey='prefs-old';
  const activeConflictKey=hash(scope,'conflict-active');

  // Reopen legacy server temporarily to add forgotten records cleanly through legacy API
  const cfg=loadPluginConfig();
  const server=await startDaemonEngineServer({cfg,httpOnly:true});
  let rOld,rNew,rPrefOld,rConflict;
  try{
    const e=server.engine;
    rOld=await e.upsertExternalMemory({source_id:jarvis,external_key:legacyKeyOld,content:'old forgotten note',type:'episodic',scene_name:jarvis,recall_policy:'search_only'});
    await e.retireExternalMemory({source_id:jarvis,external_key:legacyKeyOld});
    rNew=await e.upsertExternalMemory({source_id:jarvis,external_key:legacyKeyNew,content:'new forgotten note',type:'episodic',scene_name:jarvis,recall_policy:'search_only'});
    await e.retireExternalMemory({source_id:jarvis,external_key:legacyKeyNew});
    const oldPrefText='Jarvis assistant preferences v1\n'+JSON.stringify({focusMinutes:20,meetingMinutes:5,deadlineMinutes:15,priority:'balanced',briefTime:'09:00'});
    rPrefOld=await e.upsertExternalMemory({source_id:jarvis,external_key:retiredPrefKey,content:oldPrefText,type:'episodic',scene_name:jarvis,recall_policy:'search_only'});
    await e.retireExternalMemory({source_id:jarvis,external_key:retiredPrefKey});
    rConflict=await e.upsertExternalMemory({source_id:jarvis,external_key:activeConflictKey,content:'still active conflict',type:'episodic',scene_name:jarvis,recall_policy:'search_only'});
  }finally{await server.shutdown({exitProcess:false});}

  // First test counter-example: active record with save_bindings tombstone MUST quarantine
  const receiptsFile=f.plan.jarvis.receipts;
  const rdb=new DatabaseSync(receiptsFile);
  rdb.exec(`
    ALTER TABLE receipts ADD COLUMN retired INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE receipts ADD COLUMN retiredAt INTEGER;
    CREATE TABLE IF NOT EXISTS save_bindings(keyHash TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS retired_preferences(space TEXT NOT NULL, externalKey TEXT NOT NULL, keyHash TEXT NOT NULL,
      fingerprint TEXT NOT NULL, previous TEXT, retiredAt INTEGER NOT NULL, PRIMARY KEY(space, keyHash));
  `);
  const oldHash=computeExternalExtKey(jarvis,legacyKeyOld);
  const newHash=computeExternalExtKey(jarvis,legacyKeyNew);
  const oldPrefHash=computeExternalExtKey(jarvis,retiredPrefKey);
  const conflictHash=computeExternalExtKey(jarvis,activeConflictKey);
  // Old v1 forget: no receipts row, only save_bindings(keyHash, '')
  rdb.prepare("INSERT INTO save_bindings VALUES(?,'')").run(oldHash);
  // Unrelated other-scope save_bindings row MUST NOT cause unconfirmed_host_receipt
  rdb.prepare("INSERT INTO save_bindings VALUES(?,'')").run(computeExternalExtKey(jarvis,'other-scope-key'));
  // New v1 forget: receipts.retired=1 + retiredAt + save_bindings(keyHash, '')
  rdb.prepare('INSERT INTO receipts VALUES(?,?,?,?,?,?,?,?,?)').run(
    scope,'forgotten-new',rNew.id,hash('new forgotten note'),newHash,null,Date.now(),1,Date.now());
  rdb.prepare("INSERT INTO save_bindings VALUES(?,'')").run(newHash);
  // New v1 retired_preferences + save_bindings(keyHash, '')
  const oldPrefText='Jarvis assistant preferences v1\n'+JSON.stringify({focusMinutes:20,meetingMinutes:5,deadlineMinutes:15,priority:'balanced',briefTime:'09:00'});
  rdb.prepare('INSERT INTO retired_preferences VALUES(?,?,?,?,?,?)').run(
    'space',retiredPrefKey,oldPrefHash,hash(oldPrefText),null,Date.now());
  rdb.prepare("INSERT INTO save_bindings VALUES(?,'')").run(oldPrefHash);
  // Counter-example: tombstone on an ACTIVE PM record -> MUST quarantine
  rdb.prepare("INSERT INTO save_bindings VALUES(?,'')").run(conflictHash);
  rdb.close();

  const conflictDest=path.join(f.root,'ce7b-conflict');
  const conflictReport=migrate(f.source,conflictDest,f.plan);
  assert.equal(conflictReport.counts.quarantined,1);

  // Now properly retire rConflict in legacy DB (or remove it) and test clean CE-7b full lifecycle!
  const srv2=await startDaemonEngineServer({cfg,httpOnly:true});
  try{await srv2.engine.retireExternalMemory({source_id:jarvis,external_key:activeConflictKey});}
  finally{await srv2.shutdown({exitProcess:false});}

  const cleanDest=path.join(f.root,'ce7b-clean');
  const report=migrate(f.source,cleanDest,f.plan);
  assert.equal(report.phase,'verified');
  assert.equal(report.counts.quarantined,0);
  assert.equal(report.tombstonesMigrated,4);
  const bundle=JSON.parse(fs.readFileSync(path.join(cleanDest,'jarvis-rebind.json'),'utf8'));
  // Active preferences NOT overwritten by retired_preferences
  assert.equal(bundle.preferences.externalKey,'prefs');
  // New retired receipt appears in bundle.entries as state:'retired'; old hash-only tombstone excluded from entries
  assert.equal(bundle.entries.some(e=>e.id==='forgotten-new' && e.state==='retired'),true);
  assert.equal(bundle.entries.some(e=>e.id==='forgotten-old'),false);
  activate(cleanDest,report.id);

  // Verify tombstones block resurrection in v2 AND post-cutover v2 record is persisted
  const db=new CoreStore(cleanDest);
  let v2Created;
  try{
    const auth=db.authorize(db.grant(jarvis).token);
    const id=db.identity();
    for(const ek of [legacyKeyOld,legacyKeyNew,retiredPrefKey]){
      const res=hostRequest(db,auth,'/api/v1/memory/resolve',{...id,source_id:jarvis,external_key:ek})[1];
      assert.equal(res.state,'retired');
      assert.equal(res.legacy_import,true);
      const tryCreate=hostRequest(db,auth,'/api/v2/memory/upsert',{
        ...id,source_id:jarvis,external_key:ek,operation_id:'resurrect-'+ek.slice(0,8),
        if_absent:true,content:'old forgotten note',user_confirmed:true,type:'episodic',scene_name:jarvis,recall_policy:'search_only',
      });
      assert.equal(tryCreate[0],409);
    }
    v2Created=hostRequest(db,auth,'/api/v2/memory/upsert',{
      ...id,source_id:jarvis,external_key:'v2-added-key',operation_id:'v2-add-1',
      if_absent:true,content:'post-cutover v2 personal note',user_confirmed:true,type:'episodic',scene_name:jarvis,recall_policy:'search_only',
    })[1];
    assert.equal(v2Created.status,'committed');
  }finally{db.close();}

  // Rollback MUST succeed (no CE-2 block!), legacy DB readback preserves retired tombstones & new v2 row
  const back=path.join(f.root,'ce7b-back');
  const rb=await rollback(cleanDest,back,pkg);
  assert.equal(rb.phase,'rollback_verified');
  assert.equal(verifyRollback(back).phase,'rollback_verified');
  const legacyDb=new DatabaseSync(path.join(back,'memory.db'),{readOnly:true});
  try{
    const oldRow=legacyDb.prepare('SELECT metadata_json FROM l1_records WHERE record_id=?').get(rOld.id);
    assert.match(oldRow.metadata_json,/dsh_superseded/);
    const v2Row=legacyDb.prepare('SELECT content,type,scene_name,metadata_json FROM l1_records WHERE record_id=?').get(v2Created.id);
    assert.equal(v2Row.content,'post-cutover v2 personal note');
    assert.equal(v2Row.type,'episodic');
    assert.equal(v2Row.scene_name,jarvis);
    assert.equal(JSON.parse(v2Row.metadata_json).recallPolicy,'search_only');
  }finally{legacyDb.close();}

  // Re-import from rollback preserves all tombstones (@legacy:<hash> & real keys) with 0 quarantined and still blocks resurrection!
  const returned=path.join(f.root,'ce7b-return');
  const retReport=migrate(back,returned);
  assert.equal(retReport.phase,'verified');
  assert.equal(retReport.counts.quarantined,0);
  activate(returned,retReport.id);
  const db2=new CoreStore(returned);
  try{
    const auth=db2.authorize(db2.grant(jarvis).token);
    const id=db2.identity();
    assert.equal(hostRequest(db2,auth,'/api/v1/memory/resolve',{...id,source_id:jarvis,external_key:legacyKeyOld})[1].state,'retired');
    assert.equal(hostRequest(db2,auth,'/api/v1/memory/resolve',{...id,source_id:jarvis,external_key:'v2-added-key'})[1].state,'active');
    assert.equal(hostRequest(db2,auth,'/api/v2/memory/upsert',{
      ...id,source_id:jarvis,external_key:legacyKeyOld,operation_id:'resurrect-after-return',
      if_absent:true,content:'old forgotten note',user_confirmed:true,type:'episodic',scene_name:jarvis,recall_policy:'search_only',
    })[0],409);
  }finally{db2.close();}
});

test('CE-8: recordsOnly roundtrip preserves records_only provenance (never drifts to paired) and separates post-cutover native turns', async t => {
  const f=await fixture(t);
  const {migrate,activate,rollback}=await import('../src/core-migrate.mjs');
  const {PrimeMemoryEngine}=await import('../src/core-engine.mjs');
  // 1. recordsOnly (0 turns) -> activate -> rollback -> re-import: MUST remain records_only, NOT paired!
  const first=migrate(f.source,f.dest,{recordsOnly:true,jarvis:f.plan.jarvis,origin:f.source});
  assert.equal(first.phase,'verified');
  assert.equal(first.history.source,'records_only');
  assert.equal(first.history.legacyProvenance,'records_only');
  assert.equal(first.turns,0);
  activate(f.dest,first.id);

  const back1=path.join(f.root,'ce8-back1');
  const rb1=await rollback(f.dest,back1,pkg);
  assert.equal(rb1.phase,'rollback_verified');
  assert.equal(rb1.turns,0);
  assert.equal(rb1.provenance.legacyHistoryMode,'records_only');

  const ret1=path.join(f.root,'ce8-ret1');
  const retRep1=migrate(back1,ret1);
  assert.equal(retRep1.phase,'verified');
  assert.equal(retRep1.history.source,'records_only');
  assert.equal(retRep1.history.legacyProvenance,'records_only');
  assert.equal(retRep1.history.imported,0);
  assert.equal(retRep1.history.legacyImported,0);
  assert.equal(retRep1.history.nativeImported,0);
  activate(ret1,retRep1.id);

  // 2. Add new native turns AFTER cutover -> rollback -> re-import: MUST distinguish native turns from unserved legacy history!
  const cfg=loadPluginConfig();
  cfg.memoryDir=ret1; cfg.kernel='independent';
  const engine=new PrimeMemoryEngine(cfg);
  await engine.init();
  try{
    engine.ingestExternalTurns({
      source:'agy',sessionId:'native-session-1',workspacePath:path.join(f.root,'project'),
      turns:[
        {turnIndex:0,role:'user',interaction_id:'i0',content:'new native conversation after cutover'},
        {turnIndex:1,role:'assistant',interaction_id:'i0',parent_turn_index:0,content:'acknowledged'},
      ],
    });
  }finally{await engine.dispose();}

  const back2=path.join(f.root,'ce8-back2');
  const rb2=await rollback(ret1,back2,pkg);
  assert.equal(rb2.phase,'rollback_verified');
  assert.equal(rb2.turns,2);
  assert.equal(rb2.provenance.legacyHistoryMode,'records_only');
  assert.equal(rb2.provenance.legacyTurns,0);
  assert.equal(rb2.provenance.nativeTurns,2);

  const ret2=path.join(f.root,'ce8-ret2');
  const retRep2=migrate(back2,ret2);
  assert.equal(retRep2.phase,'verified');
  assert.equal(retRep2.history.source,'records_only_with_native');
  assert.equal(retRep2.history.legacyProvenance,'records_only');
  assert.equal(retRep2.history.legacyImported,0);
  assert.equal(retRep2.history.nativeImported,2);
  assert.equal(retRep2.history.imported,2);
});

test('CLI entrypoints: migrate rollback-check/rollback/verify and core status work cleanly in isolated directories', async t => {
  const f=await fixture(t);
  const runCli=(script,args)=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[path.resolve(script),...args],{
      cwd:path.resolve('.'),windowsHide:true,timeout:20000,stdio:['ignore','pipe','pipe'],
      env:{...process.env,PRIME_MEMORY_BYPASS:'1'},
    });
    let out='',err='';
    child.stdout.on('data',b=>{out+=b;});
    child.stderr.on('data',b=>{err+=b;});
    child.on('error',reject);
    child.on('close',code=>resolve({code,out,err}));
  });
  const planFile=path.join(f.root,'plan.json');
  fs.writeFileSync(planFile,JSON.stringify(f.plan));
  const imp=await runCli('scripts/migrate.mjs',['import',f.source,f.dest,planFile]);
  assert.equal(imp.code,0,imp.err);
  const impJson=JSON.parse(imp.out);
  const act=await runCli('scripts/migrate.mjs',['activate',f.dest,impJson.id]);
  assert.equal(act.code,0,act.err);
  const st=await runCli('scripts/core.mjs',['status',f.dest]);
  assert.equal(st.code,0,st.err);
  const stJson=JSON.parse(st.out);
  assert.equal(stJson.state,'open');
  assert.equal(stJson.rollbackBlockers.guards,0);
  assert.equal(stJson.historyProvenance.legacyTurns,1);
  const chk=await runCli('scripts/migrate.mjs',['rollback-check',f.dest,pkg]);
  assert.equal(chk.code,0,chk.err);
  assert.equal(JSON.parse(chk.out).ok,true);
  const back=path.join(f.root,'cli-back');
  const rb=await runCli('scripts/migrate.mjs',['rollback',f.dest,back,pkg]);
  assert.equal(rb.code,0,rb.err);
  assert.equal(JSON.parse(rb.out).phase,'rollback_verified');
  const ver=await runCli('scripts/migrate.mjs',['verify',back]);
  assert.equal(ver.code,0,ver.err);
  // Published rollback cannot be aborted via CLI
  const badAbort=await runCli('scripts/migrate.mjs',['rollback-abort',f.dest]);
  assert.notEqual(badAbort.code,0);
  assert.match(badAbort.err,/rollback_already_published/);
});

test('CE-1/CE-2/CE-7b adversarial counter-examples and legacy readback boundary', async t => {
  const {migrate,activate,rollback,verifyQuarantinedHistory}=await import('../src/core-migrate.mjs');

  // A. CE-1 counter-examples: early proof, unauthorized source, empty workspace, bad evidenceSource, conflicting modes, tampered evidence JSONL
  {
    const f=await fixture(t);
    const ws=path.join(f.root,'project');
    const canonicalOrigin=resolveRealPathForMatch(f.source);
    const canonicalWs=resolveRealPathForMatch(ws);
    const now=Date.now();
    const idx=new DatabaseSync(f.plan.sessions);
    idx.exec('DELETE FROM pm_dispatch');
    idx.prepare('UPDATE turns SET timestamp=? WHERE session_id=?').run(now,'s');
    idx.close();
    const memHash=digest(fs.readFileSync(path.join(f.source,'memory.db')));
    const baseAtt={
      origin:f.source,
      libraryShortId:shortId(canonicalOrigin),
      memoryDirSha256:digest(canonicalOrigin),
      memoryDbSha256:memHash,
      allowedSources:['demo'],
      allowEmptyWorkspace:false,
      notBefore:now-1000,
      evidenceSource:'host_commit_log',
    };
    const baseProof={
      source:'demo',session:'s',workspace:ws,turnIndex:1,role:'user',
      sha256:digest('retained history'),
      libraryShortId:shortId(canonicalOrigin),
      memoryDirSha256:digest(canonicalOrigin),
      attestation:{kind:'host_commit_receipt',producer:'host',recordedAt:now,evidenceId:'e1'},
    };
    assert.throws(()=>migrate(f.source,path.join(f.root,'c1'),{...f.plan,recordsOnly:true}),/conflicting_history_mode/);
    assert.throws(()=>migrate(f.source,path.join(f.root,'c2'),{...f.plan,rehearsal:true,quarantineUnboundHistory:true}),/conflicting_history_mode/);
    assert.throws(()=>migrate(f.source,path.join(f.root,'c3'),{...f.plan,historyAttestation:{...baseAtt,evidenceSource:'index_derived'},history:[baseProof]}),/invalid_history_attestation/);
    assert.throws(()=>migrate(f.source,path.join(f.root,'c4'),{...f.plan,historyAttestation:{...baseAtt,memoryDbSha256:'0'.repeat(64)},history:[baseProof]}),/invalid_history_attestation/);
    assert.throws(()=>migrate(f.source,path.join(f.root,'c5'),{...f.plan,historyAttestation:{...baseAtt,allowedSources:['other']},history:[baseProof]}),/history_source_not_allowed/);
    assert.throws(()=>migrate(f.source,path.join(f.root,'c6'),{...f.plan,historyAttestation:{...baseAtt,notBefore:now+10_000},history:[baseProof]}),/early_history_proof/);
    assert.throws(()=>migrate(f.source,path.join(f.root,'c7'),{...f.plan,historyAttestation:baseAtt,history:[{...baseProof,workspace:''}]}),/empty_workspace_not_authorized/);
    assert.throws(()=>migrate(f.source,path.join(f.root,'c8'),{...f.plan,historyAttestation:baseAtt,history:[{...baseProof,attestation:{kind:'index_derived',producer:'x',recordedAt:now,evidenceId:'e'}}]}),/unverified_history_provenance/);
    // Tampered jarvis-pm-commit-evidence.v1 (mismatched library_short_id vs memory_dir_sha256)
    const badEv=path.join(f.root,'bad-ev.jsonl');
    fs.writeFileSync(badEv,JSON.stringify({
      schema:'jarvis-pm-commit-evidence.v1',recordedAt:now,producer:'jarvis-old',source:'demo',kernel:'legacy',
      library:{library_short_id:shortId(canonicalOrigin),memory_dir_sha256:'0'.repeat(64)},
      session:'s',workspace:canonicalWs,workspace_sha256:digest(canonicalWs),
      turns:[{turnIndex:1,role:'user',sha256:digest('retained history')}],
      ack:{ingestedTurns:1,indexedTurns:1},
    })+'\n');
    assert.throws(()=>migrate(f.source,path.join(f.root,'c9'),{...f.plan,historyAttestation:baseAtt,historyEvidenceFiles:[badEv]}),/invalid_history_proof/);
  }

  // B. CE-2 counter-examples: changed legacy evidence, legacy quarantine, live daemon check all fail BEFORE freeze
  {
    const f=await historical(t);
    activate(f.dest,migrate(f.source,f.dest,f.plan).id);
    // Simulate changed evidence on a legacy row with anchors
    const db=new CoreStore(f.dest);
    db.tx(()=>db.run("UPDATE records SET content='modified anchored text' WHERE id=?",f.id));
    db.close();
    const out1=path.join(f.root,'changed-ev');
    await assert.rejects(rollback(f.dest,out1,pkg),/cannot_represent_changed_evidence/);
    assert.equal(fs.existsSync(out1),false);
    // Still open! Restore content and test live daemon check + legacy quarantine
    const db2=new CoreStore(f.dest);
    db2.tx(()=>{
      db2.run("UPDATE records SET content='local fact' WHERE id=?",f.id);
      db2.run("INSERT INTO quarantine VALUES('legacy','q-ref','conflict')");
    });
    db2.close();
    const out2=path.join(f.root,'legacy-q');
    await assert.rejects(rollback(f.dest,out2,pkg),/cannot_represent_in_legacy/);
    assert.equal(fs.existsSync(out2),false);
    const db3=new CoreStore(f.dest);
    assert.equal(db3.meta('state'),'open');
    db3.close();
  }

  // C. CE-7b counter-examples: non-empty save_bindings, receipts.retired=1 on active PM row, active receipt + empty tombstone, retired_preferences on active PM row
  {
    const f=await fixture(t);
    const scope='profile-1';
    const kNonEmpty=hash(scope,'non-empty-sb');
    const kRetActive=hash(scope,'retired-receipt-active-pm');
    const kPrefActive='pref-retired-active-pm';
    const cfg=loadPluginConfig();
    const srv=await startDaemonEngineServer({cfg,httpOnly:true});
    let rNonEmpty,rRetActive,rPrefActive;
    try{
      const e=srv.engine;
      rNonEmpty=await e.upsertExternalMemory({source_id:jarvis,external_key:kNonEmpty,content:'retired without empty tombstone',type:'episodic',scene_name:jarvis,recall_policy:'search_only'});
      await e.retireExternalMemory({source_id:jarvis,external_key:kNonEmpty});
      rRetActive=await e.upsertExternalMemory({source_id:jarvis,external_key:kRetActive,content:'active in pm',type:'episodic',scene_name:jarvis,recall_policy:'search_only'});
      const prefTxt='Jarvis assistant preferences v1\n'+JSON.stringify({focusMinutes:10,meetingMinutes:5,deadlineMinutes:15,priority:'balanced',briefTime:'08:00'});
      rPrefActive=await e.upsertExternalMemory({source_id:jarvis,external_key:kPrefActive,content:prefTxt,type:'episodic',scene_name:jarvis,recall_policy:'search_only'});
    }finally{await srv.shutdown({exitProcess:false});}
    const rdb=new DatabaseSync(f.plan.jarvis.receipts);
    rdb.exec(`
      ALTER TABLE receipts ADD COLUMN retired INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE receipts ADD COLUMN retiredAt INTEGER;
      CREATE TABLE IF NOT EXISTS save_bindings(keyHash TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS retired_preferences(space TEXT NOT NULL, externalKey TEXT NOT NULL, keyHash TEXT NOT NULL,
        fingerprint TEXT NOT NULL, previous TEXT, retiredAt INTEGER NOT NULL, PRIMARY KEY(space, keyHash));
    `);
    // 1. Non-empty save_bindings (64-hex in-flight save, NOT a forget tombstone) on retired PM row -> MUST quarantine
    rdb.prepare('INSERT INTO save_bindings VALUES(?,?)').run(computeExternalExtKey(jarvis,kNonEmpty),digest('in-flight'));
    // 2. receipts.retired=1 on STILL ACTIVE PM row -> MUST quarantine
    const hRetActive=computeExternalExtKey(jarvis,kRetActive);
    rdb.prepare('INSERT INTO receipts VALUES(?,?,?,?,?,?,?,?,?)').run(scope,'retired-receipt-active-pm',rRetActive.id,hash('active in pm'),hRetActive,null,Date.now(),1,Date.now());
    rdb.prepare("INSERT INTO save_bindings VALUES(?,'')").run(hRetActive);
    // 3. retired_preferences on STILL ACTIVE PM row -> MUST quarantine
    const hPrefActive=computeExternalExtKey(jarvis,kPrefActive);
    const prefTxt='Jarvis assistant preferences v1\n'+JSON.stringify({focusMinutes:10,meetingMinutes:5,deadlineMinutes:15,priority:'balanced',briefTime:'08:00'});
    rdb.prepare('INSERT INTO retired_preferences VALUES(?,?,?,?,?,?)').run('space',kPrefActive,hPrefActive,hash(prefTxt),null,Date.now());
    rdb.prepare("INSERT INTO save_bindings VALUES(?,'')").run(hPrefActive);
    // 4. Existing active receipt 'known' ALSO has empty save_bindings tombstone -> conflict -> MUST quarantine!
    rdb.prepare("INSERT INTO save_bindings VALUES(?,'')").run(computeExternalExtKey(jarvis,f.external_key));
    rdb.close();
    const rep=migrate(f.source,f.dest,f.plan);
    assert.equal(rep.counts.quarantined,4);
  }
});
