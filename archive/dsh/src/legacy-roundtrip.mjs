// Offline DSH adapter. No legacy service, user profile or model is started here.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {SessionIndexManager} from './session-index.mjs';
import {computeExternalExtKey} from './external-memory.mjs';
import {digest,fail} from './core-store.mjs';
import {resolveRealPathForMatch as real} from './config.mjs';

const iso=t=>new Date(t).toISOString();
const time=x=>x?Date.parse(x):null;
const keyOf=r=>r.owner==='@local'?'':r.oldKey || computeExternalExtKey(r.owner,r.key);
export const tombstone=text=>digest(text.replace(/\s+/g,' ').trim().toLowerCase());
const json=value=>JSON.parse(JSON.stringify(value));
const check=(condition,field)=>{if(!condition)fail('rollback_mismatch_'+field);};

function rows(db){
  const records=db.prepare(`SELECT r.*,l.baseline,l.checksum,k.hash oldKey FROM records r
    LEFT JOIN legacy_rows l ON l.record=r.id
    LEFT JOIN legacy_keys k ON k.owner=r.owner AND k.local_key=r.key ORDER BY r.id`).all();
  for(const r of records){
    r.attrs=JSON.parse(r.attributes);
    check(!r.baseline || digest(r.baseline)===r.checksum,'baseline');
    check(r.baseline || !r.attrs.legacyFamily,'missing_baseline');
    r.old=r.baseline?JSON.parse(r.baseline):null;
    if(r.old){
      check(r.old.record_id===r.id && r.old.family===r.attrs.legacyFamily,'original_identity');
      if(r.old.metadata.dsh_source_anchors?.length && digest(r.content)!==r.old.contentHash)
        fail('cannot_represent_changed_evidence');
    }
  }
  return records;
}

function project(r){
  const a=r.attrs, old=r.old;
  const external=r.owner!=='@local';
  const m=structuredClone(old?.metadata??{origin:external?'external-http':'antigravity-mcp'});
  const changed=!old || digest(r.content)!==old.contentHash || r.updated!==time(old.updated_time);
  if(external)m.externalSource=r.owner;
  if(changed || m.recallPolicy || r.policy!=='default')m.recallPolicy=r.policy;
  if(changed){
    m.hall=a.hall||'general';
    m.tags=a.tags||[];
    if(a.topic)m.pmDecision={topic:a.topic,withdrawn:r.state==='retired'};
    m.temporal={st:'t',vf:r.starts==null?null:iso(r.starts),vt:r.expires==null?null:iso(r.expires)};
  }
  if(r.state==='retired'){
    if(!m.dsh_superseded || changed)m.dsh_superseded={at:iso(r.updated),reason:'manual'};
  }else delete m.dsh_superseded;
  return {id:r.id,content:r.content,type:r.type,priority:a.priority??60,scene_name:a.scene_name??'Prime',
    sessionId:old?.session_id??'default',name:old?.name||'',version:a.legacyVersion??0,
    timestamps:old?.timestamp_str?old.timestamp_str.split(',').map(Date.parse):[r.updated],
    createdAt:r.created,updatedAt:r.updated,validFrom:r.starts??undefined,validTo:r.expires??undefined,
    persistence:old?.persistence||'',family:old?.family??(r.workspace?'work':'chat'),
    scope:r.workspace?'workspace':'global',workspaceId:old && real(old.workspace_id)===r.workspace?old.workspace_id:r.workspace,
    repoKeyName:old?.repo_key_name||'',
    repoKeyOwner:old?.repo_key_owner||'',applicability:old?.applicability||'',
    extKey:keyOf(r)||undefined,metadata:m};
}

function retirement(r,v){
  if(r.state!=='retired')return null;
  if(r.old?.journal?.ev==='retire' && r.old.contentHash===digest(r.content) &&
     r.updated===time(r.old.updated_time))return r.old.journal;
  const marker=v.metadata.dsh_superseded;
  const event={ev:'retire',id:r.id,ts:marker.at??iso(r.updated)};
  if(marker.reason==='manual')Object.assign(event,{reason:'manual',hash:tombstone(r.content),extKey:v.extKey});
  return event;
}

function history(db){
  return db.prepare(`SELECT s.source,s.session,s.title,coalesce(l.original_path,s.workspace) workspace,
    t.n,t.role,t.content,t.stamp FROM turns t JOIN sessions s USING(sid)
    LEFT JOIN legacy_sessions l USING(sid) WHERE t.content<>'' ORDER BY s.session,t.n,t.role`).all();
}

function exportHistory(db,file){
  const archive=new SessionIndexManager({dbPath:file,includeDsh:false});
  archive.init();
  try{
    const idx=archive.db;
    idx.exec('BEGIN IMMEDIATE');
    const session=idx.prepare(`INSERT INTO sessions(session_id,source,title,workspace_path,workspace_name,
      file_path,file_size,file_mtime_ms,created_at,updated_at,turn_count,is_excluded)
      VALUES(?,?,?,?,?,'',0,0,?,?,?,0)`);
    const turn=idx.prepare('INSERT INTO turns(session_id,turn_index,role,content,timestamp) VALUES(?,?,?,?,?)');
    for(const s of db.prepare(`SELECT session,source,title,workspace,original_path,min(stamp) lo,max(stamp) hi,count(*) n
      FROM turns JOIN sessions USING(sid) LEFT JOIN legacy_sessions USING(sid)
      WHERE content<>'' GROUP BY sid`).iterate()){
      const original=s.original_path??s.workspace;
      check(real(original)===s.workspace,'session_workspace');
      session.run(s.session,s.source,s.title,original,path.basename(s.workspace),s.lo,s.hi,s.n);
    }
    for(const t of history(db))turn.run(t.session,t.n,t.role,t.content,t.stamp);
    idx.exec('COMMIT');
  }finally{archive.close();}
}

export function validateLegacyExportable(db){
  const all=rows(db);
  for(const s of db.prepare(`SELECT session,workspace,original_path
    FROM turns JOIN sessions USING(sid) LEFT JOIN legacy_sessions USING(sid)
    WHERE content<>'' GROUP BY sid`).iterate()){
    const original=s.original_path??s.workspace;
    check(real(original)===s.workspace,'session_workspace');
  }
  return {records:all.length};
}

export function exportLegacy(db,dir,MemoryDb){
  const all=rows(db);
  const records=all.map(project);
  const daily=new Map(),journal=[];
  for(const [i,v] of records.entries()){
    const day=iso(v.createdAt).slice(0,10);
    if(!daily.has(day))daily.set(day,[]);
    daily.get(day).push(JSON.stringify(v));
    const event=retirement(all[i],v);
    if(event)journal.push(JSON.stringify(event));
  }
  const save=(file,entries)=>fs.writeFileSync(path.join(dir,file),entries.join('\n')+'\n',{flag:'wx',mode:0o600});
  fs.mkdirSync(path.join(dir,'records'),{mode:0o700});
  for(const [day,list] of daily)save('records/'+day+'.jsonl',list);
  save('retire-journal.jsonl',journal);
  // L1Store.appendNew stamps a new validity snapshot and assigns new names.
  // Replay full records through the legacy database's own retired-aware writer.
  const store=new MemoryDb(path.join(dir,'memory.db'),0,{info(){},warn(){},error(){}});
  try{
    store.init();
    if(store.isDegraded() || (records.length&&!store.upsertL1Batch(records)))fail('rollback_write_failed');
  }finally{store.close();}
  exportHistory(db,path.join(dir,'sessions-index.db'));
}

export function compareExport(native,legacy,index,collect,dir){
  const all=rows(native);
  const {daily,journal,repairs}=collect(dir);
  check(!repairs.size && daily.size===all.length,'daily_count');
  check(legacy.prepare('SELECT count(*) n FROM l1_records').get().n===all.length,'count');
  const one=legacy.prepare('SELECT * FROM l1_records WHERE record_id=?');
  const anchors=new Map();
  for(const e of native.prepare("SELECT record,turn,blocked FROM evidence WHERE turn LIKE 'legacy:%'").iterate()){
    check(e.blocked===1,'unblocked_evidence');
    if(!anchors.has(e.record))anchors.set(e.record,new Set());
    anchors.get(e.record).add(e.turn);
  }
  for(const r of all){
    const actual=one.get(r.id), o=r.old;
    check(!!actual,'id');
    const expected=project(r);
    const fields={content:r.content,type:r.type,priority:r.attrs.priority??60,scene_name:r.attrs.scene_name??'Prime',
      family:o?.family??(r.workspace?'work':'chat'),scope:r.workspace?'workspace':'global',
      session_id:o?.session_id??'default',version:o?.version??0,ext_key:keyOf(r),
      repo_key_name:o?.repo_key_name??'',repo_key_owner:o?.repo_key_owner??'',applicability:o?.applicability??'',
      persistence:o?.persistence??'',name:o?.name??''};
    for(const [field,value] of Object.entries(fields))check(actual[field]===value,field);
    check(real(actual.workspace_id)===r.workspace,'workspace');
    if(o && real(o.workspace_id)===r.workspace)check(actual.workspace_id===o.workspace_id,'original_workspace');
    for(const [field,value] of Object.entries({valid_from:r.starts,valid_to:r.expires,created_time:r.created,updated_time:r.updated}))
      check(time(actual[field])===value,field);
    if(o?.timestamp_str)check(actual.timestamp_str===o.timestamp_str,'timestamp');
    const m=JSON.parse(actual.metadata_json);
    check(isDeepStrictEqual(m,json(expected.metadata)),'metadata');
    check(!!m.dsh_superseded===(r.state==='retired'),'retired');
    check((m.recallPolicy||'default')===r.policy,'policy');
    if(r.owner!=='@local')check(m.externalSource===r.owner,'source');
    const refs=o?.metadata.dsh_source_anchors??[];
    check(isDeepStrictEqual(m.dsh_source_anchors||[],refs),'anchors');
    const ids=new Set(refs.map(v=>'legacy:'+digest(JSON.stringify([v]))));
    check(isDeepStrictEqual(ids,anchors.get(r.id)??new Set()),'evidence');
    const found=daily.get(r.id);
    check(found?.length===1 && isDeepStrictEqual(found[0],json(expected)),'daily');
    const ev=retirement(r,expected);
    if(ev){
      const actualEvent=journal.get(r.id);
      check(!!actualEvent && isDeepStrictEqual(actualEvent,json({...ev,ts:typeof ev.ts==='string'?Date.parse(ev.ts):ev.ts})),'journal');
      journal.delete(r.id);
    }
  }
  check(!journal.size,'journal_count');
  const before=history(native);
  // An inner join alone masks detached turns, empty sessions and an invalid
  // declared length. A return package must not schedule any learning.
  check(index.prepare('SELECT count(*) n FROM turns').get().n===before.length &&
    index.prepare('SELECT count(*) n FROM sessions').get().n===new Set(before.map(t=>t.session)).size &&
    !index.prepare('SELECT 1 FROM pm_dispatch LIMIT 1').get() &&
    !index.prepare(`SELECT 1 FROM sessions s WHERE s.is_excluded<>0 OR
      s.turn_count<>(SELECT count(*) FROM turns t WHERE t.session_id=s.session_id) LIMIT 1`).get(),'history_index');
  const after=index.prepare(`SELECT s.source,s.session_id session,s.title,s.workspace_path workspace,
    t.turn_index n,t.role,t.content,t.timestamp stamp FROM turns t JOIN sessions s USING(session_id)
    WHERE s.is_excluded=0 ORDER BY s.session_id,t.turn_index,t.role`).all();
  check(isDeepStrictEqual(before,after),'history');
  return {records:all.length,turns:before.length};
}
