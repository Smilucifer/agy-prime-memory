// Executable design examples for PM-J1. No daemon, host, repository or credential access.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const spec = readFileSync(new URL('../project-memory.md', import.meta.url), 'utf8');
const [sample, ack] = [...spec.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/g)].map(m => JSON.parse(m[1]));
// Only the JSON subset used by the examples (strings, booleans, safe integers).
const ordered = x => Array.isArray(x) ? x.map(ordered)
  : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map(k => [k, ordered(x[k])])) : x;
const hash = x => createHash('sha256').update(JSON.stringify(ordered(x))).digest('hex');
const binding = sample.binding;
const same = (a, b) => hash(a) === hash(b);
const base = { ...binding, verified: true, owner: 'host', phase: 'active', archive: true,
  learn: true, search: true, recall: true, history_read: true };
const intent = { retain: true, archive: true, learn: true, kind: 'project',
  evidence: true, personalConfirmed: false, share: false, writeFile: false };

function route(p, i) {
  const plan = { pm: null, document: null, personal: false };
  if (i.retain !== true || p.verified !== true || p.phase !== 'active' || !['native','host'].includes(p.owner)) return plan;
  if (i.kind === 'personal') return { ...plan, personal: i.personalConfirmed };
  if (i.kind !== 'project') return plan;
  const learn = p.learn && i.learn && i.evidence;
  if (p.archive && i.archive) plan.pm = 'archive_only';
  if (learn && p.owner === 'native' && plan.pm) plan.pm = 'native_learn';
  if (learn && p.owner === 'host') {
    if (p.location !== 'repository') plan.document = 'private';
    else if (i.share && i.writeFile && !p.readOnly) plan.document = 'repository';
  }
  return plan;
}

function visible(p, purpose, actor, now = p) {
  if (p.verified !== true || !same(p, now) || p.phase !== 'active' || !['native','host'].includes(p.owner)) return false;
  if (purpose === 'history') return actor === 'pm' && p.history_read === true;
  return ['recall','search'].includes(purpose) && p[purpose] === true &&
    actor === (p.owner === 'native' ? 'pm' : 'jarvis');
}

class Ledger {
  operations = new Map();
  effects = 0;
  key({epoch, ...id}, op) { return hash([id,op]); }
  attempt(action, request, policy) {
    const {epoch,...id} = request.binding;
    if (!['commit','resolve','cancel'].includes(action)) return 'unsupported';
    if (Object.entries(id).length !== Object.keys(binding).length - 1 ||
        !Object.entries(id).every(([k,v]) => policy[k] === v) || !policy.authorized) return 'denied';
    const key = this.key(request.binding, request.operation_id);
    const digest = hash(request);
    const old = this.operations.get(key);
    if (old && old.digest !== digest) return 'conflict';
    if (action === 'commit' && (epoch !== policy.epoch || policy.phase !== 'active' ||
        !['host','native'].includes(policy.owner))) return 'stale';
    if (old) return old.status;
    if (action === 'resolve') return 'unknown';
    if (action === 'commit' && (request.archive !== true || !policy.archive ||
        !(request.mode === 'archive_only' ||
          (request.mode === 'native_learn' && policy.learn && policy.owner === 'native')))) return 'denied';
    const status = action === 'cancel' ? 'cancelled' : 'committed';
    this.operations.set(key,{digest,status});
    if (action === 'commit') this.effects++;
    return status;
  }
}

function confirmsCurrent(req, r, live) {
  return r.operation_id === req.operation_id && r.request_digest === hash(req) &&
    r.binding_id === req.binding.binding_id && r.operation_epoch === req.binding.epoch &&
    same(live, req.binding) && req.mode === 'native_learn' && r.status === 'committed' &&
    r.learning === 'applied' && r.current === 'active' && Boolean(r.record_id && r.revision);
}

test('A1 one project source across read, recall, archive and subsequent policy changes', () => {
  for (const owner of ['native','host','off','invalid']) {
    for (let bits = 0; bits < 32; bits++) {
      const p = { ...base, owner, archive: !!(bits&1), learn: !!(bits&2),
        search: !!(bits&4), recall: !!(bits&8), history_read: !!(bits&16) };
      const plan = route(p,intent);
      if (owner !== 'native' || !p.learn) assert.notEqual(plan.pm,'native_learn');
      if (owner !== 'host' || !p.learn) assert.equal(plan.document,null);
      if (!p.archive) assert.equal(plan.pm,null);
      for (const purpose of ['search','recall']) {
        const who = ['pm','jarvis'].filter(a => visible(p,purpose,a));
        const expected = p[purpose] && (owner === 'native' || owner === 'host') ?
          [owner === 'host' ? 'jarvis' : 'pm'] : [];
        assert.deepEqual(who,expected);
        for (const a of who) assert.equal(visible(p,purpose,a,{...p,epoch:'new'}),false);
      }
    }
  }
  assert.equal(visible(base,'history','pm'),true);
  assert.equal(visible(base,'recall','pm'),false);
  assert.equal(visible(base,'recall','jarvis'),true);
});

test('A2 no retention before enqueue, no blocked following turn', () => {
  const outbox = [];
  for (const [op, i] of [['drop',{...intent,retain:false}],['keep',intent]]) {
    const target = route(base,i);
    if (!i.retain) assert.deepEqual(target,{pm:null,document:null,personal:false});
    if (target.pm) outbox.push([op,target.pm]);
  }
  assert.deepEqual(outbox,[['keep','archive_only']]);
  assert.deepEqual(route(base,{...intent,learn:false}),{pm:'archive_only',document:null,personal:false});
  assert.equal(route(base,{...intent,archive:false}).pm,null);
});

test('A3 example digest, dropped reply, changed policy, cancellation in either order', () => {
  assert.equal(hash(sample),ack.request_digest);
  assert.equal(ack.operation_id,sample.operation_id);
  assert.equal(ack.operation_epoch,binding.epoch);
  assert.equal(ack.binding_id,binding.binding_id);
  const p = {...base,authorized:true};
  for (const first of ['commit','cancel']) {
    const db = new Ledger();
    assert.equal(db.attempt('resolve',sample,p),'unknown');
    const expected = first === 'cancel' ? 'cancelled' : 'committed';
    assert.equal(db.attempt(first,sample,p),expected);
    for (const action of ['resolve','cancel','commit','commit']) assert.equal(db.attempt(action,sample,p),expected);
    assert.equal(db.attempt('commit',{...sample,mode:'native_learn'},p),'conflict');
    const next = {...p,epoch:'new'};
    assert.equal(db.attempt('commit',sample,next),'stale');
    assert.equal(db.attempt('resolve',sample,next),expected);
    for (const k of ['generation','source_id','library_id','profile_id','workspace_id','binding_id'])
      assert.equal(db.attempt('resolve',sample,{...p,[k]:'other'}),'denied');
    assert.equal(db.attempt('resolve',sample,{...p,authorized:false}),'denied');
    assert.equal(db.effects,first === 'commit' ? 1 : 0);
  }
  const db = new Ledger();
  const changed = {...sample,mode:'native_learn'};
  assert.equal(db.attempt('commit',changed,p),'denied');
  assert.equal(db.attempt('commit',changed,{...p,owner:'native'}),'committed');
  assert.equal(confirmsCurrent(sample,ack,binding),false);
  const live = {...ack,request_digest:hash(changed),learning:'applied',current:'active',record_id:'r',revision:'v1'};
  assert.equal(confirmsCurrent(changed,live,binding),true);
  for (const current of ['quarantined','retired','superseded','none'])
    assert.equal(confirmsCurrent(changed,{...live,current},binding),false);
  assert.equal(confirmsCurrent(changed,live,{...binding,epoch:'e-43'}),false);
});

test('A4 personal, task and external facts never become project rules', () => {
  for (const kind of ['personal','task','external','unknown','mixed']) {
    const p = route(base,{...intent,kind,share:true,writeFile:true});
    assert.deepEqual(p,{pm:null,document:null,personal:false});
  }
  assert.equal(route(base,{...intent,kind:'personal',personalConfirmed:true}).personal,true);
  assert.equal(route(base,{...intent,evidence:false}).document,null);
});

function publish(now, before, after) {
  if (!now.verified || now.blocked || now.checkpointMissing || !same(now.context,before.context)) return 'hold';
  if (now.digest === after) return 'finish-intent';
  if (now.digest !== before.digest || now.revision !== before.revision) return 'conflict';
  return now.canCompareAndSwap ? 'publish' : 'private-diff';
}

test('A5 stale generation, manual edit, crash before/after replacement and withdrawal', () => {
  const before = {verified:true,context:{...binding,checkout:'tree-A'},digest:'v1',revision:1,canCompareAndSwap:true};
  const run = changes => publish({...before,...changes},before,'v2');
  assert.equal(run({}),'publish');
  assert.equal(run({digest:'v2'}),'finish-intent');
  assert.equal(run({digest:'manual'}),'conflict');
  assert.equal(run({revision:2}),'conflict');
  assert.equal(run({canCompareAndSwap:false}),'private-diff');
  for (const digest of ['v1','v2','manual']) {
    assert.equal(run({blocked:true,digest}),'hold');
    assert.equal(run({checkpointMissing:true,digest}),'hold');
    for (const k of ['checkout','epoch','profile_id','binding_id'])
      assert.equal(run({digest,context:{...before.context,[k]:'other'}}),'hold');
  }
});

test('A6 selecting repository storage never grants write or sharing', () => {
  assert.equal(route({...base,readOnly:true},intent).document,'private');
  for (const readOnly of [true,false]) for (const share of [true,false]) for (const writeFile of [true,false]) {
    const result = route({...base,readOnly,location:'repository'},{...intent,share,writeFile});
    assert.equal(result.document,!readOnly && share && writeFile ? 'repository' : null);
  }
});

test('no verified controller means no document write, use or delivery of an earlier reply', () => {
  const offline = {...base,verified:false};
  assert.deepEqual(route(offline,intent),{pm:null,document:null,personal:false});
  assert.equal(visible(offline,'recall','jarvis'),false);
  assert.equal(visible(base,'recall','jarvis',offline),false);
  assert.equal(visible(base,'recall','jarvis',{...base,profile_id:'other'}),false);
  assert.equal(visible(base,'recall','jarvis',{...base,phase:'frozen'}),false);
});

test('A7 changing the view does not change identity or reset a pending operation', () => {
  const ledger = new Ledger();
  assert.equal(ledger.attempt('commit',sample,{...base,authorized:true,view:'simple'}),'committed');
  assert.equal(ledger.attempt('resolve',sample,{...base,authorized:true,view:'engineering'}),'committed');
  assert.equal(ledger.attempt('commit',sample,{...base,authorized:true,view:'engineering'}),'committed');
  assert.equal(ledger.effects,1);
  assert.equal(ledger.attempt('resolve',sample,{...base,authorized:true,profile_id:'B'}),'denied');
});

test('A8 proposal is optional, stale and unsupported suggestions have no effect', () => {
  const document = Object.freeze({revision:'r4',entries:Object.freeze(['old'])});
  const candidate = (suggestion, authorized) =>
    authorized && suggestion?.base_revision === document.revision &&
    suggestion?.evidence_refs?.length && suggestion.evidence_refs.every(ref => ref === 'permitted')
      ? 'review' : 'ignore';
  const good = {base_revision:'r4',evidence_refs:['permitted']};
  assert.equal(candidate(undefined,true),'ignore');
  assert.equal(candidate(good,false),'ignore');
  assert.equal(candidate({...good,base_revision:'r3'},true),'ignore');
  assert.equal(candidate({...good,evidence_refs:['other']},true),'ignore');
  assert.equal(candidate(good,true),'review');
  assert.deepEqual(document.entries,['old']);
});

test('a second restriction invalidates the first proof, even while moving or paused', () => {
  const changes = new Map();
  const restrict = (id, op) => {
    if (changes.has(id)) assert.deepEqual(changes.get(id),op);
    else changes.set(id,op);
    return {scope_revision: changes.size, restriction_digest: hash([...changes])};
  };
  const reconcile = proof => {
    if (proof.scope_revision !== changes.size || proof.restriction_digest !== hash([...changes])) return 'hold';
    return [...changes.values()].some(x => x.kind === 'pause') ? 'off' : 'verified';
  };
  const a = {kind:'withdraw',target_ref:'entry-A'};
  const b = {kind:'pause',target_ref:'scope'};
  const old = restrict('1',a);
  assert.deepEqual(restrict('1',a),old);
  const current = restrict('2',b);
  assert.equal(reconcile(old),'hold');
  assert.equal(reconcile({...old,scope_revision:2}),'hold');
  assert.equal(reconcile(current),'off');
  assert.deepEqual(changes.get('1'),a);
});

// Durable fields only. Every transition can be retried after process loss.
function step(s, a) {
  if (a === 'begin' && s.phase === 'active' && !s.pending)
    return {...s,phase:'frozen',epoch:s.epoch+1};
  if (a === 'stage' && s.phase === 'frozen' && !s.dirty)
    return {...s,phase:'staged'};
  if (a === 'commit' && s.phase === 'staged' && !s.dirty)
    return {...s,owner:s.target,phase:'committed',epoch:s.epoch+1};
  if (a === 'ack' && s.phase === 'committed' && !s.dirty)
    return {...s,phase:'done'};
  if (a === 'abort' && !s.dirty && ['frozen','staged'].includes(s.phase))
    return {...s,phase:'aborted',epoch:s.epoch+1};
  if (a === 'withdraw' && ['frozen','staged','committed'].includes(s.phase))
    return {...s,dirty:true,epoch:s.epoch+1};
  if (a === 'reconcile' && s.dirty && s.proven)
    return {...s,phase:s.phase === 'committed' ? 'committed' : 'frozen',dirty:false};
  return s;
}

test('handoff in both directions, retries, lost reply, invalid order, withdrawal during freeze', () => {
  for (const owner of ['native','host']) {
    const target = owner === 'native' ? 'host' : 'native';
    const start = {owner,target,phase:'active',epoch:1,dirty:false};
    assert.equal(step({...start,pending:true},'begin').phase,'active');
    const queue = [start];
    const seen = new Set();
    while (queue.length) {
      const s = queue.pop();
      // Consecutive withdrawals are equivalent in this finite phase graph.
      // A separate test below checks version skew between distinct withdrawals.
      if (seen.has(hash(s))) continue;
      seen.add(hash(s));
      const active = !s.dirty && ['active','done','aborted'].includes(s.phase);
      const p = {...base,owner:s.owner,phase:active?'active':'frozen'};
      const writers = ['pm','jarvis'].filter(a => {
        const plan = route(p,intent);
        return a === 'pm' ? plan.pm === 'native_learn' : Boolean(plan.document);
      });
      assert.equal(writers.length,active?1:0);
      if (s.phase === 'done') assert.equal(s.owner,target);
      if (s.phase === 'aborted') assert.equal(s.owner,owner);
      for (const action of ['begin','stage','commit','ack','abort','withdraw']) {
        if (s.dirty && action === 'withdraw') continue;
        const next = step(structuredClone(s),action);
        if (s.dirty) {
          assert.ok(!['done','aborted'].includes(next.phase));
          assert.deepEqual(step(s,'reconcile'),s);
          const corrected = step({...s,proven:true},'reconcile');
          assert.equal(corrected.dirty,false);
          assert.equal(corrected.phase,s.phase === 'committed' ? 'committed' : 'frozen');
          assert.equal(corrected.owner,s.owner);
        }
        if (['committed','done'].includes(s.phase)) assert.equal(next.owner,target);
        if (s.phase !== 'active') assert.ok(next.epoch > start.epoch);
        if (s.owner !== next.owner) assert.ok(s.phase === 'staged' && action === 'commit');
        queue.push(next);
      }
    }
    assert.equal(['begin','stage','commit','ack'].reduce(step,start).phase,'done');
    assert.equal(['begin','stage','abort'].reduce(step,start).phase,'aborted');
  }
});
