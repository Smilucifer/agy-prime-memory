// Integration gate. Only generated fixtures are used. Never discover an existing host or library.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadPluginConfig } from '../src/config.mjs';
import { startDaemonEngineServer } from '../src/server.mjs';
import { CoreStore } from '../src/core-store.mjs';

const jarvis = path.resolve(process.env.PM_TEST_JARVIS || '../Jarvis 2.0');
const hub = path.resolve(process.env.PM_TEST_HUB || '../SecondBrain/hub');
const python = process.env.PM_TEST_PYTHON || path.join(hub,'.venv',process.platform==='win32'?'Scripts/python.exe':'bin/python');

function run(bin,args,cwd,env) {
  return new Promise((resolve,reject) => {
    const proc = spawn(bin,args,{cwd,env,windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:25000});
    let errors = '';
    proc.stderr.on('data',c => { errors += c; });
    proc.stdout.resume();
    proc.on('error',reject);
    proc.on('close',n => n===0 ? resolve() : reject(Error('Host integration failed '+n+' '+errors.slice(-1200))));
  });
}

async function setup(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pm-stage2-'));
  const data=path.join(root,'test-store');
  const config=path.join(root,'isolated.json');
  fs.writeFileSync(config,JSON.stringify({kernel:'independent',memoryDir:data,daemon:{port:0}}));
  const env={...process.env,ORCA_BACKGROUND_LAUNCH:'1',HOME:root,USERPROFILE:root,PLUGIN_DATA:root,
    AGY_PRIME_MEMORY_CONFIG:config,DSH_HOME:path.join(root,'no-legacy'),PYTHONPATH:path.join(hub,'src'),
    PM_FIXTURE:root,SECONDBRAIN_PRIME_MEMORY_DIR:data,PRIME_MEMORY_DIR:data,NO_PROXY:'*'};
  const cfg=loadFixture(env);
  const db=new CoreStore(data);
  env.PM_LIBRARY=db.identity().library_id;
  for (const source of ['jarvis2-personal','secondbrain']) {
    const rights = source==='secondbrain'?['read','write','context']:['read','write','restore'];
    fs.writeFileSync(path.join(data,source+'.grant.json'),JSON.stringify(db.grant(source,rights)),{mode:0o600});
  }
  db.close();
  const server=await startDaemonEngineServer({cfg,httpOnly:true});
  t.after(async()=>{await server.shutdown({exitProcess:false});fs.rmSync(root,{recursive:true,force:true,maxRetries:5});});
  server.engine.addMemory({content:'green shared marker'});
  server.engine.addMemory({content:'green private project',workspacePath:root});
  server.engine.addMemory({content:'green private manual',recall_policy:'search_only'});
  return { env, db:server.engine.store };
}

function loadFixture(env) {
  const old=process.env;
  try {process.env=env;return loadPluginConfig();}
  finally {process.env=old;}
}

test('Jarvis 2.0 host: receipt, lost reply, offline forget, profile preferences', async t=>{
  const {env,db}=await setup(t);
  const script=`
    import assert from 'node:assert/strict'
    import fs from 'node:fs'
    import {join} from 'node:path'
    import {hostDb,openV2} from './src/jarvis/personal/pm-v2.ts'
    import {personalMemory,checkPersonalSave} from './src/jarvis/personal/memory.ts'
    import {changePreferences,readPreferences} from './src/jarvis/personal/preferences.ts'
    const dir=process.env.PM_FIXTURE
    const descriptorFile=join(dir,'test-store','prime-host.json')
    const config={descriptorFile,libraryId:'pm2:'+process.env.PM_LIBRARY}
    const call=op=>personalMemory(config,op,dir)
    const save={action:'save',id:'a1',text:'orchid marker'}
    const query={action:'search',query:'orchid'}
    const forget={action:'forget',id:'a1'}
    assert.equal((await call(save)).state,'ready')
    assert.equal((await call(save)).items[0].id,'a1')
    assert.equal((await call({...save,text:'changed'})).state,'excluded')
    assert.equal((await call(query)).items.length,1)
    assert.equal((await personalMemory(config,query,dir,async()=>false)).items.length,0)
    fs.renameSync(descriptorFile,descriptorFile+'.offline')
    assert.notEqual((await call(forget)).state,'ready')
    fs.renameSync(descriptorFile+'.offline',descriptorFile)
    assert.equal((await call(query)).items.length,0)
    assert.equal((await call(forget)).state,'ready')
    assert.equal((await call(save)).state,'excluded')
    const ledger=hostDb(dir)
    const previous=ledger.prepare("SELECT * FROM pm2_entries WHERE localId='a1'").get()
    ledger.close()
    const client=await openV2(config)
    const key={external_key:previous.externalKey,id:previous.recordId}
    const restored=await client.post('v2/memory/restore',{...key,operation_id:'restore',
      expected_revision:previous.revision,user_confirmed:true})
    assert.equal(restored.status,'committed')
    assert.notEqual((await call(forget)).state,'ready')
    assert.equal((await call(query)).items.length,0)
    await client.post('v2/memory/retire',{...key,operation_id:'cleanup',expected_revision:restored.revision})
    const native=globalThis.fetch
    let delayed
    globalThis.fetch=async (url,opts)=>{
      if(String(url).endsWith('/upsert')){
        delayed=()=>native(url,{...opts,signal:AbortSignal.timeout(2000)})
        throw Error('create has not arrived')
      }
      return native(url,opts)
    }
    const notSent={...save,id:'a3'}
    assert.equal((await call(notSent)).state,'unknown')
    globalThis.fetch=native
    assert.equal((await call({...forget,id:'a3'})).state,'ready')
    const replay=await delayed()
    assert.equal(replay.status,409)
    assert.equal((await replay.json()).status,'cancelled')
    assert.equal((await call({...forget,id:'a3'})).state,'ready')
    assert.equal((await call(query)).items.length,0)
    const lost={...save,id:'a2'}
    globalThis.fetch=async (url,opts)=>{
      const result=await native(url,opts)
      if(String(url).endsWith('/upsert')) throw Error('reply dropped')
      return result
    }
    assert.equal((await call(lost)).state,'unknown')
    globalThis.fetch=native
    assert.equal(await checkPersonalSave(config,dir,lost),'saved')
    assert.equal((await call({action:'forget',id:'a2'})).state,'ready')
    const space={dir,owner:'local',memory:config,allowed:async()=>true}
    const values={focusMinutes:25,meetingMinutes:10,deadlineMinutes:30,briefTime:'07:00',priority:'starred'}
    assert.equal(await changePreferences(space,{action:'setPreferences',expected:null,values}),undefined)
    const active=await readPreferences(space)
    assert.deepEqual(active.values,values)
    fs.renameSync(descriptorFile,descriptorFile+'.offline')
    assert.equal((await readPreferences(space)).values.briefTime,'07:00')
    assert.ok(await changePreferences(space,{action:'forgetPreferences',expected:active.revision}))
    fs.renameSync(descriptorFile+'.offline',descriptorFile)
    const paused=await readPreferences(space)
    assert.equal(paused.state,'paused')
    assert.equal(paused.values.briefTime,'07:00')
    assert.equal((await readPreferences({...space,memory:{...config,libraryId:'pm2:another'}})).values.briefTime,'07:00')
    assert.equal((await readPreferences({...space,owner:'unrelated'})).values,undefined)
    assert.equal(await changePreferences(space,{action:'forgetPreferences',expected:paused.revision}),undefined)
    assert.equal((await readPreferences(space)).state,'unset')
  `;
  await run(process.execPath,['--import','tsx','--input-type=module','-e',script],jarvis,env);
  assert.equal(db.one("SELECT count(*) n FROM records WHERE owner='jarvis2-personal' AND state='active'").n,0);
  assert.equal(db.one("SELECT count(*) n FROM records WHERE owner='jarvis2-personal' AND content LIKE '%07:00%'").n,0);
});

test('SecondBrain host: scoped context, queue, update, retire and no implicit restore', async t=>{
  const {env,db}=await setup(t);
  const script=`
import os
from pathlib import Path
from secondbrain.db import SecondBrainDB
from secondbrain.config import AppConfig
from secondbrain.connectors.prime_memory import PrimeMemoryReader
from secondbrain.connectors.prime_memory_bridge import PrimeMemoryBridge
root=Path(os.environ["PM_FIXTURE"])
data=root/"test-store"
cfg=AppConfig(data_dir=root/"hub",prime_memory_dir=data,prime_memory_grant=data/"secondbrain.grant.json")
reader=PrimeMemoryReader(cfg)
assert reader.health()["status"]=="ok"
items=reader.query_context("green")
assert len(items)==1 and "shared" in items[0]["snippet"]
bridge=PrimeMemoryBridge(cfg)
db=SecondBrainDB(db_path=root/"hub/test.db",blobs_dir=root/"hub/blobs",blob_quota_bytes=1048576)
db.init_schema()
with db:
    db.enqueue_pm_upsert("demo",{"content":"green sample"})
    assert bridge.drain_queue(db)["synced"]==1
    assert len(reader.query_context("green"))==1
    db.enqueue_pm_upsert("demo",{"content":"updated"})
    assert bridge.drain_queue(db)["synced"]==1
    db.enqueue_pm_retire("demo")
    assert bridge.drain_queue(db)["synced"]==1
    from secondbrain.connectors import prime_memory_v2 as v2
    native=v2.Session.request
    def drop_reply(session,route,body=None):
        result=native(session,route,body)
        if route=="v2/memory/upsert":
            db.enqueue_pm_retire("race")
            raise v2.Offline()
        return result
    v2.Session.request=drop_reply
    db.enqueue_pm_upsert("race",{"content":"lost response"})
    assert bridge.drain_queue(db)["synced"]==0
    v2.Session.request=native
    assert bridge.drain_queue(db)["synced"]==1
    delayed={}
    def delay_request(session,route,body=None):
        if route=="v2/memory/upsert":
            delayed.update(body)
            db.enqueue_pm_retire("before")
            raise v2.Offline()
        return native(session,route,body)
    v2.Session.request=delay_request
    db.enqueue_pm_upsert("before",{"content":"late message"})
    assert bridge.drain_queue(db)["synced"]==0
    v2.Session.request=native
    assert bridge.drain_queue(db)["synced"]==1
    with bridge._make_client() as transport:
        current=v2.Session(cfg,transport)
        current.connect()
        replay=transport.post(current.base+"v2/memory/upsert",headers=current.headers,json={**delayed,**current.binding})
        assert replay.status_code==409 and replay.json()["status"]=="cancelled"
        assert current.request("v1/memory/resolve",{"external_key":"before"})["error"]=="creation_cancelled"
    db.enqueue_pm_upsert("demo",{"content":"delayed"})
    assert bridge.drain_queue(db)["synced"]==0
    db.enqueue_pm_retire("race")
    cfg.prime_memory_grant=None
    reader._query_l1_records=lambda *args, **kw: (_ for _ in ()).throw(AssertionError("unexpected private SQL"))
    assert reader.query_context("green")==[]
    bridge.retire_memory=lambda **kw: (_ for _ in ()).throw(AssertionError("dangerous v1 fallback"))
    assert bridge.drain_queue(db)["synced"]==0
`;
  await run(python,['-c',script],hub,env);
  assert.equal(db.record('secondbrain','race').state,'retired');
  assert.equal(db.record('secondbrain','before'),undefined);
  const row=db.record('secondbrain','demo');
  assert.equal(row.state,'retired');
  assert.equal(row.content,'updated');
});
