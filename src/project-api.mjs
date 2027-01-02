import { fail, identifier, uid } from './core-store.mjs';
import { decisionText, projectDecision, refusesArchive, relevantDecision, skipMemory, topicKey } from './decisions.mjs';
import { extractCleanUserText, stripInjectedBlocks } from './transcript-parser.mjs';
import { advance, authorizeProject, capabilities, policy, put, save, source, validateDecision } from './project-registry.mjs';
import { checksum, fields, fingerprint, number, operation, remember } from './project-wire.mjs';
import { transfer } from './project-transfer.mjs';

const api='/api/v2/project/';
export function projectSelfCheck(db,c) {
  return {ok:true,ready:true,...db.identity(),source_id:source,grant_id:c.grant_id,rights:c.rights,
    binding_id:c.id,controller_id:c.state.controller,capabilities};
}

function getItem(db,c,id) {
  const row=db.one('SELECT item FROM j1_entries WHERE scope=? AND ref=?',c.id,id);
  return row && JSON.parse(row.item);
}

function current(db,c,result,pol) {
  if (!result.record_id) return result;
  const item=getItem(db,c,result.record_id);
  const status=!item || item.state==='retired' ? 'retired' :
    item.revision!==result.revision ? 'superseded' :
    pol.owner!=='native' || pol.phase!=='active' || item.state!=='active' ||
    (item.expires!==null && item.expires<=Date.now()) ? 'quarantined' : 'active';
  return {...result,current:status};
}
function apply(db,c,b,turn,evidence_ref) {
  if (b.mode!=='native_learn' || skipMemory(turn)) return null;
  const decision=/^(?:取消|撤销)默认包管理器[。！]?$/.test(turn) ?
    {topic:'包管理器',withdrawn:true} : projectDecision(turn);
  if (!decision || /^(?:我|个人|用户|偏好|记住)/.test(decision.topic)) return null;
  const {topic,value,withdrawn}=decision;
  const prior=db.one('SELECT item FROM j1_entries WHERE scope=? AND topic_key=?',c.id,topicKey(topic));
  const old=prior && JSON.parse(prior.item);
  if (old?.revision!==b.observed_revision || (old && (old.state!=='active' || old.visibility!=='default' ||
      old.expires!==null))) fail('revision_conflict');
  if (!old && (withdrawn || decision.changeOnly)) return null;
  if (!withdrawn) validateDecision(topic,value);
  const item={ref:old?.ref??uid(),revision:uid(),topic,state:withdrawn?'retired':'active',
    visibility:'default',expires:null,evidence_ref,withdrawn_at:withdrawn?Date.now():null,
    ...(withdrawn?{}:{value})};
  put(db,c,item);
  return {record_id:item.ref,revision:item.revision};
}

function commit(db,c,b,pol) {
  if (b.retain===false || b.archive_allowed===false ||
      (Array.isArray(b.turns) && b.turns.some(t=>t?.retain===false || t?.archive_allowed===false ||
        (t?.role==='user' && refusesArchive(t.content)))))
    fail('not_retained',403);
  if (b.archive===false) fail('unsupported',400);
  fields(b,['binding','operation_id','mode','archive','session_id','interaction_id'],
    ['turns','observed_revision','decision']);
  if (b.archive!==true || 'decision' in b || !['native_learn','archive_only'].includes(b.mode) ||
      !Array.isArray(b.turns) || b.turns.length!==2) fail('invalid_turn_envelope',400);
  if (!pol.archive || (b.mode==='native_learn' && !pol.learn)) fail('permission_denied',403);
  if ('observed_revision' in b) identifier(b.observed_revision);
  const operation_id=identifier(b.operation_id);
  const session=identifier(b.session_id), interaction=identifier(b.interaction_id);
  const [user,reply]=b.turns;
  fields(user,['turn_index','role','content']);
  fields(reply,['turn_index','role','content','parent_turn_index']);
  const n=number(user.turn_index);
  if (user.role!=='user' || reply.role!=='assistant' || reply.parent_turn_index!==n ||
      number(reply.turn_index)<=n || b.turns.some(t=>typeof t.content!=='string' || !t.content.trim() ||
        t.content.length>24000)) fail('invalid_pair',400);
  const request_digest=fingerprint(b);
  const prior=operation(db,c.id,operation_id);
  if (prior) {
    if (prior.hash!==request_digest || !['commit','cancelled'].includes(prior.kind)) fail('operation_conflict');
    if (prior.grant_id!==c.grant_id) fail('resolve_required');
    return current(db,c,prior.result,pol);
  }
  if (db.one(`SELECT 1 FROM j1_history WHERE scope=? AND session=? AND
      (interaction=? OR n IN (?,?))`,c.id,session,interaction,n,reply.turn_index)) fail('turn_conflict');
  const content=extractCleanUserText(user.content);
  const answer=stripInjectedBlocks(reply.content);
  if (!content.trim() || !answer.trim()) fail('empty_turn',400);
  const evidence=uid();
  for (const t of b.turns) db.run('INSERT INTO j1_history VALUES(?,?,?,?,?,?,?)',
    c.id,session,interaction,t.turn_index,t.role,t===user?evidence:uid(),t===user?content:answer);
  const effect=apply(db,c,b,content,evidence);
  const result={binding_id:c.id,operation_id,operation_epoch:b.binding.epoch,request_digest,
    status:'committed',archive:'stored',learning:b.mode==='archive_only'?'not_requested':effect?'applied':'withheld',
    current:'none',...effect};
  advance(c,false);
  save(db,c);
  remember(db,c,operation_id,'commit',request_digest,result);
  db.sealProjects();
  return current(db,c,result,pol);
}

function settle(db,c,b,pol,cancel) {
  fields(b,['binding','target_operation_id','target_epoch','request_digest',...(cancel?['operation_id']:[])]);
  const operation_id=identifier(b.target_operation_id);
  const operation_epoch=identifier(b.target_epoch);
  const request_digest=checksum(b.request_digest);
  const target=operation(db,c.id,operation_id);
  if (target && (!['commit','cancelled'].includes(target.kind) || target.hash!==request_digest ||
      target.result.operation_epoch!==operation_epoch)) fail('operation_conflict');
  const result=target ? current(db,c,target.result,pol) : {binding_id:c.id,operation_id,operation_epoch,
    request_digest,status:cancel?'cancelled':'unknown',archive:'not_requested',learning:'not_requested',current:'none'};
  if (!cancel) return result;
  if (!c.rights.includes('restrict')) fail('restriction_required',403);
  if (operation_id===identifier(b.operation_id)) fail('operation_conflict');
  const prior=operation(db,c.id,b.operation_id);
  if (prior && (prior.kind!=='cancel' || prior.hash!==fingerprint(b))) fail('operation_conflict');
  if (!prior) {
    if (!target) remember(db,c,operation_id,'cancelled',request_digest,result);
    remember(db,c,b.operation_id,'cancel',fingerprint(b),{operation_id});
    db.sealProjects();
  }
  return {operation_id:b.operation_id,target:result};
}

function read(db,c,b,pol,cfg) {
  const history=b.purpose==='history', passive=b.purpose==='project_recall';
  fields(b,['binding','purpose','query','limit',...(history?['session_id']:[])]);
  if (typeof b.query!=='string' || b.query.length>2000 ||
      !['project_recall','project_search','history'].includes(b.purpose)) fail('invalid_query',400);
  const limit=number(b.limit,1,30);
  if (!(history?pol.history_read:passive?pol.recall:pol.search)) fail('permission_denied',403);
  const items=[];
  const q=b.query.trim().toLowerCase();
  if (history) {
    const rows=db.db.prepare('SELECT ref,content FROM j1_history WHERE scope=? AND session=? ORDER BY n');
    for (const r of rows.iterate(c.id,identifier(b.session_id))) {
      if (r.content.toLowerCase().includes(q)) items.push({ref:r.ref,revision:r.ref,snippet:r.content.slice(0,1000)});
      if (items.length>=limit) break;
    }
  } else {
    const rows=db.db.prepare('SELECT item FROM j1_entries WHERE scope=? ORDER BY rowid DESC');
    for (const row of rows.iterate(c.id)) {
      const r=JSON.parse(row.item);
      if (r.state!=='active' || (r.expires!==null && r.expires<=Date.now()) ||
          (passive && (r.visibility!=='default' || !q))) continue;
      const snippet=decisionText(r.topic,r.value);
      if (passive ? relevantDecision({family:'work',type:'project_rule',content:snippet},q) :
          snippet.toLowerCase().includes(q)) items.push({ref:r.ref,revision:r.revision,snippet});
      if (items.length>=limit) break;
    }
  }
  const latest=policy(c,cfg);
  if (latest.phase!=='active' || latest.owner!==pol.owner) fail('policy_changed');
  return {binding:pol.binding,scope_revision:pol.scope_revision,items};
}

// Called only after receiving the complete bounded request. Grant, binding,
// effects and terminal receipt are evaluated on the same SQLite transaction.
export function projectRequest(engine,token,url,b) {
  const db=engine.store;
  return db.tx(()=>{
    const c=authorizeProject(db,token);
    if (!c) fail('unauthorized',401);
    if (!url.startsWith(api)) fail('forbidden_route',403);
    const route=url.slice(api.length);
    const pol=policy(c,engine.pluginConfig);
    const {epoch,...fixed}=pol.binding;
    fields(b.binding,Object.keys(fixed),['epoch']);
    if (Object.keys(fixed).some(k=>b.binding[k]!==fixed[k])) fail('binding_mismatch',403);
    if (route==='policy') {
      fields(b,['binding']);
      if ('epoch' in b.binding && b.binding.epoch!==epoch) fail('stale_epoch');
      return pol;
    }
    identifier(b.binding.epoch);
    if (route==='transfer') {
      const result=transfer(db,c,b,pol);
      const now=policy(c,engine.pluginConfig);
      return {...result,owner:now.owner,phase:now.phase,active_transfer_id:now.transfer_id};
    }
    if (b.binding.epoch!==epoch) fail('stale_epoch');
    if (route==='commit') return commit(db,c,b,pol);
    if (route==='resolve' || route==='cancel') {
      if (!c.rights.some(r=>['read','archive','restrict'].includes(r))) fail('permission_denied',403);
      return settle(db,c,b,pol,route==='cancel');
    }
    if (route==='read') return read(db,c,b,pol,engine.pluginConfig);
    fail('forbidden_route',403);
  });
}
