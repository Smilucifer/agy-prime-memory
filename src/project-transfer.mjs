import { fail, identifier, uid } from './core-store.mjs';
import { topicKey } from './decisions.mjs';
import { advance, entries, put, restrictScope, save, validateDecision } from './project-registry.mjs';
import { checksum, fields, fingerprint, number, operation, remember } from './project-wire.mjs';

const size=12, maxChunks=128;
const mutating=['binding','action','operation_id','expected_revision'];
const base=[...mutating,'transfer_id'];
const proof=['manifest_digest','source_revision','target_revision','restriction_digest'];
const load=(db,c,id)=>{
  const row=db.one('SELECT state FROM j1_transfers WHERE scope=? AND id=?',c.id,identifier(id));
  return row && JSON.parse(row.state);
};
function store(db,c,t) {
  db.run('INSERT OR REPLACE INTO j1_transfers VALUES(?,?,?)',c.id,t.transfer_id,JSON.stringify(t));
}
function same(a,b) { if (a!==b) fail('transfer_conflict'); }
function requireProof(flag) { if (flag!==true) fail('missing_proof'); }

function view(c,t,op=null) {
  const s=c.state;
  return {operation_id:op,binding:s.binding,scope_revision:s.revision,
    transfer_id:t?.transfer_id??null,source_owner:t?.source_owner??s.owner,target_owner:t?.target_owner??s.owner,
    frozen_revision:t?.frozen_revision??null,isolated_count:s.isolated,
    source_revision:t?.source_revision??null,target_revision:t?.target_revision??null,
    step:t?.step??(s.paused?'off':'active'),manifest_digest:t?.manifest_digest??null,
    decision:t?.decision??null,restriction_digest:s.restriction_digest,restrictions_pending:!!s.pending.length,
    blockers:[...(s.pending.length?['restrictions_pending']:[]),...(s.unresolved?['target_unknown']:[])],
    next_index:t?.chunks?.length??0};
}

function validateItem(item) {
  fields(item,['ref','revision','state','visibility','topic','expires','evidence_ref','withdrawn_at'],['value']);
  for (const k of ['ref','revision','topic','evidence_ref']) identifier(item[k]);
  validateDecision(item.topic,'none');
  if (item.ref==='scope' || !['default','search_only'].includes(item.visibility) || !['active','retired'].includes(item.state))
    fail('unsupported_entry');
  if (item.expires!==null) number(item.expires);
  if (item.state==='retired') {
    number(item.withdrawn_at);
    if ('value' in item) fail('retired_body');
  } else {
    if (item.withdrawn_at!==null || (item.expires!==null && item.expires<=Date.now())) fail('unavailable_entry');
    validateDecision(item.topic,item.value);
  }
}

// Identity, counts and order are independently reconstructed on the receiving
// side. A checksum never grants permission to change visibility or revive a ref.
export function buildPackage(binding,t,items,isolated_count=0) {
  if (items.length>size*maxChunks) fail('package_too_large');
  const chunks=[];
  const count=Math.max(1,Math.ceil(items.length/size));
  for (let index=0;index<count;index++) {
    const chunk={index,count,items:items.slice(index*size,(index+1)*size)};
    chunks.push({...chunk,chunk_digest:fingerprint(chunk)});
  }
  const manifest={version:1,binding,transfer_id:t.transfer_id,source_owner:t.source_owner,
    target_owner:t.target_owner,source_revision:t.source_revision,scope_revision:t.frozen_revision,
    restriction_digest:t.restriction_digest,entry_count:items.length,
    withdrawn_count:items.filter(i=>i.state==='retired').length,isolated_count,
    reasons:isolated_count?['sealed_legacy']:[],chunk_count:count,chunk_digests:chunks.map(k=>k.chunk_digest)};
  return {manifest,chunks,manifest_digest:fingerprint(manifest)};
}

function freeze(db,c,t) {
  t.step='frozen';
  t.frozen_revision=c.state.revision;
  t.restriction_digest=c.state.restriction_digest;
  t.target_revision=null;
  t.manifest_digest=null;
  delete t.manifest;
  t.chunks=[];
  if (t.source_owner==='native' && !c.state.paused) {
    const items=entries(db,c);
    for (const item of items) validateItem(item);
    Object.assign(t,buildPackage(c.state.binding,t,items,c.state.isolated));
  }
}
function control(item) {
  const {value,...metadata}=item;
  if (value!==undefined) metadata.value_digest=fingerprint(value);
  return metadata;
}
function verifyIncoming(db,c,t) {
  const incoming=t.chunks.flatMap(k=>k.items);
  const refs=new Map(), topics=new Set();
  for (const item of incoming) {
    validateItem(item);
    const key=topicKey(item.topic);
    if (refs.has(item.ref) || topics.has(key)) fail('duplicate_entry');
    refs.set(item.ref,item);
    topics.add(key);
  }
  const expected=buildPackage(c.state.binding,t,incoming,c.state.isolated);
  same(expected.manifest_digest,t.manifest_digest);
  for (const old of entries(db,c)) {
    const next=refs.get(old.ref);
    if (!next || next.topic!==old.topic || (old.state==='retired' && next.state!=='retired') ||
        (old.visibility==='search_only' && next.visibility!=='search_only') ||
        (old.expires!==null && (next.expires===null || next.expires>old.expires)) ||
        (old.withdrawn_at!==null && next.withdrawn_at<old.withdrawn_at)) fail('weaker_manifest');
    if (old.revision===next.revision && fingerprint(control(old))!==fingerprint(control(next)))
      fail('revision_conflict');
  }
  return incoming;
}

function stage(db,c,t,b) {
  if (t.step!=='frozen') fail('step_conflict');
  const outgoing=t.source_owner==='native';
  fields(b,[...base,...proof,...(outgoing?['received']:['manifest','chunk'])]);
  same(b.source_revision,t.source_revision);
  same(b.restriction_digest,c.state.restriction_digest);
  checksum(b.manifest_digest);
  if (t.target_revision) same(t.target_revision,b.target_revision);
  t.target_revision=identifier(b.target_revision);
  if (outgoing) {
    same(b.manifest_digest,t.manifest_digest);
    requireProof(b.received);
    t.step='staged';
    return;
  }
  const {chunk,manifest}=b;
  fields(chunk,['index','count','items','chunk_digest']);
  const {index,count,items}=chunk;
  number(count,1,maxChunks);
  number(index,0,count-1);
  if (!manifest || manifest.chunk_count!==count || !Array.isArray(manifest.chunk_digests) ||
      !Array.isArray(items) || items.length>size || (index<count-1 && items.length!==size))
    fail('invalid_chunk',400);
  same(checksum(chunk.chunk_digest),fingerprint({index,count,items}));
  same(manifest.chunk_digests[index],chunk.chunk_digest);
  same(fingerprint(manifest),b.manifest_digest);
  if (t.manifest_digest) same(t.manifest_digest,b.manifest_digest);
  else {
    const n=number(manifest.entry_count,0,size*maxChunks);
    const withdrawn=number(manifest.withdrawn_count,0,n);
    const expected={version:1,binding:c.state.binding,transfer_id:t.transfer_id,source_owner:t.source_owner,
      target_owner:t.target_owner,source_revision:t.source_revision,scope_revision:t.frozen_revision,
      restriction_digest:t.restriction_digest,entry_count:n,withdrawn_count:withdrawn,isolated_count:c.state.isolated,
      reasons:c.state.isolated?['sealed_legacy']:[],chunk_count:count,chunk_digests:manifest.chunk_digests};
    same(fingerprint(expected),b.manifest_digest);
    if (manifest.chunk_digests.length!==count) fail('invalid_manifest',400);
    manifest.chunk_digests.forEach(checksum);
    t.manifest_digest=b.manifest_digest;
  }
  items.forEach(validateItem);
  if (index<t.chunks.length) same(chunk.chunk_digest,t.chunks[index].chunk_digest);
  else {
    same(index,t.chunks.length);
    t.chunks.push(chunk);
  }
  if (t.chunks.length===count) {
    verifyIncoming(db,c,t);
    t.step='staged';
  }
}

function retire(db,c,item) {
  const {value,value_digest,...metadata}=item;
  if (item.state!=='retired') put(db,c,{...metadata,revision:uid(),state:'retired',withdrawn_at:Date.now()});
}
function tighten(db,c,b,t) {
  fields(b,['binding','action','operation_id','kind','target_ref','observed_revision'],['transfer_id']);
  if (!c.rights.includes('restrict')) fail('restriction_required',403);
  const {kind,target_ref,observed_revision,operation_id}=b;
  identifier(target_ref);
  identifier(observed_revision);
  if ('transfer_id' in b) identifier(b.transfer_id);
  if (!['pause','withdraw','revoke'].includes(kind) || (kind!=='withdraw' && target_ref!=='scope'))
    fail('invalid_restriction',400);
  const s=c.state;
  if (kind!=='withdraw') s.paused=true;
  else {
    const all=entries(db,c);
    if (target_ref==='scope' && observed_revision===s.revision) {
      for (const item of all) retire(db,c,item);
      s.unresolved=false;
    } else {
      const item=all.find(r=>r.ref===target_ref);
      if (item && item.revision===observed_revision) {
        retire(db,c,item);
        if (s.unresolved===target_ref) s.unresolved=false;
      } else {
        s.paused=true;
        s.unresolved=s.unresolved && s.unresolved!==target_ref?'scope':target_ref;
      }
    }
  }
  const restricted=kind==='withdraw' && target_ref!=='scope' && entries(db,c).find(r=>r.ref===target_ref);
  restrictScope(c,{operation_id,kind,target_ref,observed_revision,
    ...(restricted?{current_revision:restricted.revision,withdrawn_at:restricted.withdrawn_at}:{})});
  // Uncommitted candidates are never a replay source after a restriction.
  if (t && t.step!=='committed') {
    t.chunks=[];
    delete t.manifest;
    t.manifest_digest=null;
  }
}

function reconcile(db,c,b,t) {
  fields(b,[...mutating,'restriction_digest','writers_stopped','restrictions_applied',
    ...(t?['transfer_id','source_revision']:['target_operation_id'])],['host_tombstone']);
  if (!c.state.pending.length) fail('unresolved_restriction');
  if ('host_tombstone' in b) {
    // A host-only entry may have been added while PM did not own the project.
    // Require a verified body-free tombstone, never a best guess or blanket reset.
    const item=b.host_tombstone;
    validateItem(item);
    if (c.state.owner!=='host' || item.state!=='retired' || item.ref!==c.state.unresolved ||
        !c.state.pending.some(r=>r.kind==='withdraw' && r.target_ref===item.ref) ||
        entries(db,c).some(r=>r.ref===item.ref || topicKey(item.topic)===topicKey(r.topic))) fail('unresolved_restriction');
    put(db,c,item);
    c.state.unresolved=false;
  }
  if (c.state.unresolved) fail('unresolved_restriction');
  if (t) same(t.transfer_id,b.transfer_id);
  else if (!c.state.pending.some(r=>r.operation_id===b.target_operation_id)) fail('unknown_restriction');
  same(checksum(b.restriction_digest),c.state.restriction_digest);
  requireProof(b.writers_stopped);
  requireProof(b.restrictions_applied);
  c.state.pending=[];
  advance(c);
  if (t) {
    if (t.step==='committed') same(t.source_revision,b.source_revision);
    else {
      t.source_revision=identifier(b.source_revision);
      freeze(db,c,t);
    }
  }
}

function verifyProof(c,t,b) {
  same(checksum(b.manifest_digest),t.manifest_digest);
  same(b.source_revision,t.source_revision);
  same(b.target_revision,t.target_revision);
  same(b.restriction_digest,c.state.restriction_digest);
}
function transition(db,c,t,b) {
  const s=c.state;
  if (b.action==='stage') {
    if (s.paused) fail('paused');
    stage(db,c,t,b);
    advance(c,false);
    return;
  }
  if (b.action==='abort') {
    fields(b,[...base,'source_revision','source_verified']);
    if (!['staged','frozen'].includes(t.step)) fail('decision_final');
    same(t.source_revision,b.source_revision);
    requireProof(b.source_verified);
    t.step='aborted';
    s.transfer=null;
  } else if (b.action==='commit') {
    fields(b,[...base,...proof]);
    if (t.step!=='staged' || s.paused) fail('step_conflict');
    verifyProof(c,t,b);
    if (t.target_owner==='native') {
      for (const item of verifyIncoming(db,c,t)) put(db,c,item);
    } else {
      for (const item of entries(db,c)) {
        validateItem(item);
        put(db,c,control(item));
      }
    }
    s.owner=t.target_owner;
    t.step='committed';
    t.decision={owner:s.owner,source_revision:t.source_revision,target_revision:t.target_revision,
      manifest_digest:t.manifest_digest,restriction_digest:s.restriction_digest};
  } else if (b.action==='ack') {
    fields(b,[...base,...proof,'published']);
    same(t.step,'committed');
    verifyProof(c,t,b);
    requireProof(b.published);
    t.step='active';
    s.transfer=null;
  } else fail('invalid_action',400);
  delete t.manifest;
  delete t.chunks;
  advance(c);
}

function status(db,c,b) {
  fields(b,['binding','action'],['transfer_id','target_operation_id','request_digest']);
  if ('target_operation_id' in b) {
    const op=operation(db,c.id,b.target_operation_id);
    if (!op || op.kind!=='restrict') fail('unknown_restriction');
    if ('request_digest' in b) same(op.hash,checksum(b.request_digest));
    if ('transfer_id' in b) same(op.result.transfer_id,b.transfer_id);
    const t=op.result.transfer_id && load(db,c,op.result.transfer_id);
    return {...view(c,t,b.target_operation_id),original:op.result};
  }
  if (!c.rights.includes('transfer') || 'request_digest' in b) fail('transfer_required',403);
  const t=load(db,c,b.transfer_id);
  if (!t) fail('unknown_transfer');
  return view(c,t);
}

export function transfer(db,c,b,pol) {
  const s=c.state;
  if (!c.rights.includes('transfer') && !c.rights.includes('restrict')) fail('control_required',403);
  if (b.action==='status') return status(db,c,b);
  if (b.action!=='restrict' && !c.rights.includes('transfer')) fail('transfer_required',403);
  let t=s.transfer ? load(db,c,s.transfer) : null;
  if (s.transfer && !t) fail('unknown_transfer');
  if (b.action==='export') {
    fields(b,['binding','action','transfer_id','cursor']);
    if (!t || t.transfer_id!==b.transfer_id || t.step!=='frozen' || t.source_owner!=='native' ||
        pol.phase!=='frozen' || pol.owner==='off' || !c.rights.includes('read')) fail('export_unavailable',403);
    same(b.binding.epoch,s.binding.epoch);
    const index=number(b.cursor,0,t.chunks.length-1);
    const chunk=t.chunks[index];
    chunk.items.forEach(validateItem);
    return {...view(c,t),manifest:t.manifest,chunk,next_cursor:index+1<chunk.count?index+1:null};
  }
  const prior=operation(db,c.id,b.operation_id);
  const hash=fingerprint(b);
  if (prior) {
    if (prior.kind!==b.action || prior.hash!==hash) fail('operation_conflict');
    const original=prior.result;
    return {...view(c,original.transfer_id && load(db,c,original.transfer_id),b.operation_id),original};
  }
  if (b.action==='restrict') {
    // A delayed withdrawal always tightens the actual active transfer.
    tighten(db,c,b,t);
  } else {
    same(b.binding.epoch,s.binding.epoch);
    same(b.expected_revision,s.revision);
    if (!c.rights.includes('read') || !c.rights.includes('restrict')) fail('transfer_rights_required',403);
    if (b.action==='reconcile') reconcile(db,c,b,t);
    else {
      if (pol.phase==='blocked') fail('blocked');
      if (b.action==='resume') {
        fields(b,[...mutating,'writers_stopped']);
        if (!s.paused || t) fail('not_resumable');
        requireProof(b.writers_stopped);
        s.paused=false;
        advance(c);
      } else if (b.action==='begin') {
        fields(b,[...base,'target_owner','source_revision','writers_stopped','backup_verified','operations_settled']);
        if (pol.owner==='off' || t || load(db,c,b.transfer_id) ||
            b.target_owner!==(s.owner==='native'?'host':'native')) fail('invalid_transfer');
        requireProof(b.writers_stopped);
        requireProof(b.backup_verified);
        requireProof(b.operations_settled);
        if (s.owner==='native') same(b.source_revision,s.revision);
        t={transfer_id:b.transfer_id,source_owner:s.owner,target_owner:b.target_owner,
          source_revision:identifier(b.source_revision)};
        s.transfer=t.transfer_id;
        advance(c);
        freeze(db,c,t);
      } else {
        if (!t || b.transfer_id!==t.transfer_id) fail('unknown_transfer');
        transition(db,c,t,b);
      }
    }
  }
  if (t) store(db,c,t);
  save(db,c);
  const result=view(c,t,b.operation_id);
  remember(db,c,b.operation_id,b.action,hash,result);
  if (b.action==='restrict' && b.kind==='revoke')
    db.run("UPDATE j1_scopes SET token_hash=NULL,rights='[]' WHERE id=?",c.id);
  db.sealProjects();
  return result;
}
