import { assertProjectLab } from './project-lab.mjs';
import { randomBytes } from 'node:crypto';
import { isExcludedWorkspacePath } from './config.mjs';
import { digest, fail, identifier, uid } from './core-store.mjs';
import { decisionText, projectDecision, topicKey } from './decisions.mjs';
import { admissible, coversProject, locationFor, verifiedChild } from './project-scope.mjs';
import { fields, fingerprint, remember } from './project-wire.mjs';

export const source='jarvis2-project';
export const capabilities=['project.policy.v1','project.turn.v1','project.read.v1','project.transfer.v1'];
const rights=['read','learn','archive','restrict','transfer'];
const permissions=['archive','learn','search','recall','history_read'];
const schema=`
  CREATE TABLE j1_scopes(id TEXT PRIMARY KEY, location TEXT NOT NULL, state TEXT NOT NULL,
    grant_id TEXT UNIQUE, token_hash TEXT UNIQUE, rights TEXT NOT NULL);
  CREATE TABLE j1_operations(scope TEXT REFERENCES j1_scopes, op TEXT, kind TEXT NOT NULL,
    hash TEXT NOT NULL, grant_id TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(scope,op));
  CREATE TABLE j1_history(scope TEXT REFERENCES j1_scopes, session TEXT, interaction TEXT,
    n INTEGER, role TEXT, ref TEXT, content TEXT NOT NULL, PRIMARY KEY(scope,session,n),
    UNIQUE(scope,session,interaction,role));
  CREATE TABLE j1_entries(scope TEXT REFERENCES j1_scopes, ref TEXT, topic_key TEXT, item TEXT NOT NULL,
    PRIMARY KEY(scope,ref), UNIQUE(scope,topic_key));
  CREATE TABLE j1_transfers(scope TEXT REFERENCES j1_scopes, id TEXT, state TEXT NOT NULL,
    PRIMARY KEY(scope,id));
  PRAGMA user_version=2;`;

export function scope(db,id) {
  if (!db.meta('project_checkpoint')) fail('unknown_binding',403);
  const row=db.one('SELECT * FROM j1_scopes WHERE id=?',identifier(id));
  if (!row) fail('unknown_binding',403);
  return {...row,location:JSON.parse(row.location),state:JSON.parse(row.state),rights:JSON.parse(row.rights)};
}
export function save(db,c) {
  db.run('UPDATE j1_scopes SET state=? WHERE id=?',JSON.stringify(c.state),c.id);
}
export function advance(c,epoch=true) {
  c.state.revision=uid();
  if (epoch) c.state.binding.epoch=uid();
}
export function entries(db,c) {
  return db.all('SELECT item FROM j1_entries WHERE scope=? ORDER BY ref',c.id).map(r=>JSON.parse(r.item));
}
export function put(db,c,item) {
  db.run(`INSERT INTO j1_entries VALUES(?,?,?,?) ON CONFLICT(scope,ref) DO UPDATE SET
    item=excluded.item,topic_key=excluded.topic_key`,c.id,item.ref,topicKey(item.topic),JSON.stringify(item));
}
export function validateDecision(topic,value) {
  identifier(topic);
  identifier(value);
  const d=projectDecision(topic+'默认使用 '+value);
  if (!d || d.topic!==topic || d.value!==value || /^(?:我|个人|用户|偏好|记住)/.test(topic))
    fail('unsupported_project_rule',400);
}

function adopt(db,c) {
  // Old history remains sealed. Only provable, unambiguous native project
  // decisions enter the new authority. No free text or preference is copied.
  const all=db.all(`SELECT workspace FROM scopes UNION SELECT workspace FROM sessions
    UNION SELECT workspace FROM records WHERE owner='@local'`);
  const occupied=new Set();
  for (const {workspace:ws} of all) {
    if (!ws || !coversProject(c.location,ws)) continue;
    if (!verifiedChild(c.location,ws) || db.one('SELECT 1 FROM scopes WHERE workspace=? AND paused=1',ws) ||
        db.one('SELECT 1 FROM jobs j JOIN turns t ON j.turn=t.id JOIN sessions s ON t.sid=s.sid WHERE workspace=?',ws))
      fail('unresolved_legacy_scope');
    for (const r of db.all("SELECT * FROM records WHERE owner='@local' AND workspace=?",ws)) {
      if (r.type!=='project_rule') {
        c.state.isolated++;
        continue;
      }
      const {topic}=JSON.parse(r.attributes);
      if (typeof topic!=='string' || !topic || !db.one('SELECT 1 FROM eligible_records WHERE id=?',r.id) ||
          !['active','retired'].includes(r.state) || !['default','search_only'].includes(r.policy) ||
          r.starts!==null || r.expires!==null) fail('unverified_legacy_rule');
      if (occupied.has(topicKey(topic))) fail('ambiguous_legacy_topic');
      occupied.add(topicKey(topic));
      if (r.state==='retired') {
        validateDecision(topic,'none');
        put(db,c,{ref:r.id,revision:r.revision,topic,state:'retired',visibility:r.policy,
          expires:null,evidence_ref:r.id,withdrawn_at:r.updated});
        continue;
      }
      const d=projectDecision(r.content.split('。')[0]);
      const e=db.one(`SELECT t.id FROM evidence e JOIN turns t ON t.id=e.turn JOIN sessions s ON s.sid=t.sid
        WHERE e.record=? AND e.blocked=0 AND t.permission='allow' AND t.role='user' AND s.workspace=?`,r.id,ws);
      if (!topic || !d?.value || d.topic!==topic || !e || decisionText(topic,d.value)!==r.content)
        fail('unverified_legacy_rule');
      validateDecision(topic,d.value);
      put(db,c,{ref:r.id,revision:r.revision,topic,value:d.value,state:'active',visibility:r.policy,
        expires:null,evidence_ref:e.id,withdrawn_at:null});
    }
    db.invalidate(ws);
    db.run('DELETE FROM pm_vectors WHERE id IN (SELECT id FROM records WHERE workspace=?)',ws);
  }
}

function issue(db,c,allowed) {
  if (!Array.isArray(allowed) || !allowed.length || allowed.some(k=>!rights.includes(k)) ||
      new Set(allowed).size!==allowed.length) fail('invalid_rights',400);
  const token=randomBytes(32).toString('hex');
  const grant_id=uid();
  db.run('UPDATE j1_scopes SET grant_id=?,token_hash=?,rights=? WHERE id=?',grant_id,digest(token),JSON.stringify(allowed),c.id);
  save(db,c);
  db.event({kind:'project_grant',scope:c.id,grant_id});
  db.sealProjects();
  return {binding:{...c.state.binding},grant_id,rights:allowed,token};
}

export function registerProject(db,plan,cfg) {
  assertProjectLab(db, cfg);
  fields(plan,['root','controller_id','profile_id','workspace_id','rights','permissions','writers_stopped','legacy_reconciled']);
  fields(plan.permissions,permissions);
  if (permissions.some(k=>typeof plan.permissions[k]!=='boolean')) fail('invalid_permissions',400);
  if (plan.writers_stopped!==true || plan.legacy_reconciled!==true) fail('unverified_writers');
  let location;
  try { location=locationFor(plan.root); } catch { fail('ambiguous_workspace',400); }
  if (!admissible(location,cfg.excludedWorkspaces) || coversProject(location,db.dir) ||
      isExcludedWorkspacePath(location.root,[db.dir])) fail('excluded_workspace',403);
  return db.tx(()=>{
    db.assertOpen();
    if (db.one('SELECT 1 FROM grants WHERE source=?',source)) fail('reserved_source');
    assertProjectLab(db, cfg);
    if (!db.meta('project_checkpoint')) db.db.exec(schema);
    for (const {id} of db.all('SELECT id FROM j1_scopes')) {
      const other=scope(db,id);
      if (coversProject(other.location,location.root) || coversProject(location,other.location.root) ||
          (other.state.binding.profile_id===plan.profile_id && other.state.binding.workspace_id===plan.workspace_id))
        fail('workspace_already_managed');
    }
    const id=uid();
    const binding={...db.identity(),source_id:source,profile_id:identifier(plan.profile_id),
      workspace_id:identifier(plan.workspace_id),binding_id:id,epoch:uid()};
    const state={binding,controller:identifier(plan.controller_id),owner:'native',revision:uid(),transfer:null,
      permissions:plan.permissions,paused:false,pending:[],restriction_digest:null,isolated:0};
    db.run("INSERT INTO j1_scopes VALUES(?,?,?,NULL,NULL,'[]')",id,JSON.stringify(location),JSON.stringify(state));
    db.set('project_recall',String(cfg.recall.enabled));
    const c={id,location,state};
    adopt(db,c);
    return issue(db,c,plan.rights);
  });
}

export function rotateProject(db,id,controller,allowed,permissionsPatch) {
  return db.tx(()=>{
    db.assertOpen();
    const c=scope(db,id);
    if (c.state.controller!==controller) fail('wrong_controller',403);
    if (permissionsPatch!==undefined) {
      fields(permissionsPatch,permissions);
      if (permissions.some(k=>typeof permissionsPatch[k]!=='boolean')) fail('invalid_permissions',400);
      c.state.permissions=permissionsPatch;
    }
    policyChange(c);
    return issue(db,c,allowed);
  });
}
function policyChange(c) {
  // An approved staging package belongs to the grant and policy that saw it.
  // A new controller credential must prove it has applied current restrictions.
  if (c.state.transfer) {
    restrictScope(c,{operation_id:uid(),kind:'policy_change',target_ref:'scope',observed_revision:c.state.revision});
  } else advance(c);
}

export function restrictScope(c,request) {
  c.state.pending.push(request);
  advance(c);
  c.state.restriction_revision=c.state.revision;
  c.state.restriction_digest=fingerprint({pending:c.state.pending,revision:c.state.restriction_revision});
}

export function revokeProject(db,id) {
  return db.tx(()=>{
    db.assertOpen();
    const c=scope(db,id);
    c.state.paused=true;
    const operation_id=uid();
    restrictScope(c,{operation_id,kind:'revoke',target_ref:'scope',observed_revision:c.state.revision});
    db.run("UPDATE j1_scopes SET token_hash=NULL,rights='[]' WHERE id=?",id);
    save(db,c);
    const restriction=c.state.pending.at(-1);
    remember(db,c,operation_id,'restrict',fingerprint(restriction),{operation_id,transfer_id:c.state.transfer,
      binding:c.state.binding,scope_revision:c.state.revision,restriction_digest:c.state.restriction_digest});
    db.event({kind:'project_revoke',scope:id,operation_id});
    db.sealProjects();
    return {operation_id,binding:c.state.binding};
  });
}
export function rotateProjectPolicy(db) {
  if (!db.meta('project_checkpoint')) return;
  for (const {id} of db.all('SELECT id FROM j1_scopes')) {
    const c=scope(db,id);
    policyChange(c);
    save(db,c);
  }
  db.sealProjects();
}
export function authorizeProject(db,token) {
  db.assertOpen();
  if (!db.meta('project_checkpoint')) return null;
  const row=db.one('SELECT id FROM j1_scopes WHERE token_hash=?',digest(token));
  return row ? scope(db,row.id) : null;
}
export function policy(c,cfg) {
  const s=c.state;
  const phase=s.pending.length || !admissible(c.location,cfg.excludedWorkspaces) ? 'blocked' :
    s.transfer ? 'frozen' : 'active';
  const owner=s.paused || cfg.mode==='off' ? 'off' : s.owner;
  const enabled=phase==='active' && owner!=='off';
  const can=(right,name=right)=>enabled && c.rights.includes(right) && s.permissions[name];
  return {binding:s.binding,owner,phase,scope_revision:s.revision,
    archive:can('archive') && cfg.sessions.enabled===true,
    learn:can('learn') && owner==='native' && cfg.distill.enabled===true && cfg.mode!=='chat',
    search:can('read','search') && owner==='native',
    recall:can('read','recall') && owner==='native' && cfg.recall.enabled===true,
    history_read:can('read','history_read') && cfg.sessions.enabled===true,
    transfer_id:s.transfer,restrictions_pending:!!s.pending.length,restriction_digest:s.restriction_digest,
    ...(c.rights.includes('transfer') && s.pending.length ? {pending_restrictions:s.pending,restriction_revision:s.restriction_revision}:{}),
    host_permissions:{learn:owner==='host' && can('learn'),search:owner==='host' && can('read','search'),
      recall:owner==='host' && can('read','recall') && cfg.recall.enabled===true},
    isolated_count:s.isolated};
}
