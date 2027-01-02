import { clean, digest, fail, identifier, uid } from './core-store.mjs';
import { DEFAULT_VALID_HALLS, computeExternalExtKey } from './external-memory.mjs';

export const capabilities = ['memory.resolve.v1', 'memory.read_revision.v1', 'memory.write.v2',
  'operations.resolve.v2', 'operations.cancel_create.v2', 'context.read.v2'];

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  }
  return value;
}

function validateContent(p, current) {
  if (typeof p.content !== 'string' || !p.content.trim() || p.content.length > 4000) fail('invalid_content', 400);
  const type = p.type ?? current?.type ?? 'episodic';
  const policy = p.recall_policy ?? current?.policy ?? 'search_only';
  if (!['user_info','preference','work_fact','work_method','project_rule','episodic','fact','user_preference'].includes(type) ||
      !['search_only','default'].includes(policy) || (p.hall !== undefined && !DEFAULT_VALID_HALLS.has(p.hall))) {
    fail('invalid_policy_or_type', 400);
  }
  if (p.source_id === 'jarvis2-personal' && (policy !== 'search_only' || p.user_confirmed !== true)) {
    fail('confirmed_personal_memory_required', 403);
  }
  const { valid_from: starts = current?.starts ?? null, expires_at: expires = current?.expires ?? null } = p;
  if (![starts, expires].every(v => v === null || (Number.isSafeInteger(v) && v > 0)) ||
      (starts && expires && starts >= expires)) fail('invalid_time', 400);
  const attrs = JSON.parse(current?.attributes || '{}');
  if (p.tags !== undefined && (!Array.isArray(p.tags) || p.tags.some(v => typeof v !== 'string'))) fail('invalid_tags', 400);
  if (p.priority !== undefined && (!Number.isInteger(p.priority) || p.priority < 0 || p.priority > 100)) fail('invalid_priority', 400);
  return { type, policy, content: clean(p.content), starts, expires, attributes: {
    hall: p.hall ?? attrs.hall ?? 'general', scene_name: clean(identifier(p.scene_name ?? attrs.scene_name ?? p.source_id)),
    priority: p.priority ?? attrs.priority ?? 60, tags: p.tags?.map(clean) ?? attrs.tags ?? [],
  } };
}

const status = result => result.status === 'committed' ? 200 : 409;
const actions = new Map([
  ['/api/v2/memory/upsert','upsert'], ['/api/v2/memory/retire','retire'], ['/api/v2/memory/restore','restore'],
  ['/api/v2/memory/redeclare','redeclare'], ['/api/v2/operations/cancel-create','cancel-create'],
]);

const visible = `owner='@local' AND workspace='' AND state='active' AND policy='default'
  AND (starts IS NULL OR starts<=?) AND (expires IS NULL OR expires>?)
  AND NOT EXISTS(SELECT 1 FROM scopes WHERE workspace='' AND paused=1)`;
export function contextCount(db, now=Date.now()) {
  return db.one('SELECT count(*) n FROM eligible_records WHERE '+visible,now,now).n;
}

// Grant tokens are separate from the local daemon token. They can only access
// these routes, including the single revision-checked app_get_record tool.
export function hostRequest(db, grant, route, raw) {
  const tool = route === '/api/v1/tool' && raw?.name === 'app_get_record';
  const p = tool ? raw.args : raw;
  const action = actions.get(route);
  const readOp = route === '/api/v2/operations/resolve';
  const context = route === '/api/v2/context';
  if (!action && !readOp && !context && route !== '/api/v1/memory/resolve' && !tool) fail('forbidden_route', 403);
  const source = grant.source;
  return db.tx(() => {
    db.assertOpen();
    const identity = db.identity();
    if (!p || p.source_id !== source || !grant.rights.includes(action ? 'write' : 'read') ||
        (action === 'restore' && !grant.rights.includes('restore')) ||
        db.one('SELECT grant_id FROM grants WHERE source=?', source)?.grant_id !== grant.grant_id ||
        (p.grant_id != null && p.grant_id !== grant.grant_id)) fail('forbidden', 403);
    if (p.library_id !== identity.library_id || p.generation !== identity.generation) fail('binding_changed');
    for (const field of ['ext_key','library_path','workspace','workspacePath','workspace_path','metadata','owner','scope']) {
      if (Object.hasOwn(p, field)) fail('invalid_scope', 400);
    }
    const base = { ...identity, source_id: source };
    const ok = body => [200, { ok: true, ...base, ...body }];
    if (context) {
      if (!grant.rights.includes('context')) fail('context_not_authorized',403);
      const words = [...new Set(String(p.query || '').toLowerCase().match(/[\p{L}\p{N}_-]+/gu) || [])]
        .slice(0,8).map(w => w.slice(0,128));
      if (!words.length) return ok({ items: [] });
      const now = Date.now();
      const limit = Number.isSafeInteger(p.limit) ? Math.min(32, Math.max(1,p.limit)) : 8;
      const items = db.all(`SELECT id AS ref,content AS snippet FROM eligible_records
        WHERE ${visible}
        AND (${words.map(()=>'instr(lower(content),?)>0').join(' OR ')})
        ORDER BY updated DESC LIMIT ?`, now,now,...words,limit);
      return ok({items});
    }
    const receipt = id => db.one('SELECT * FROM receipts WHERE generation=? AND source=? AND operation=?',
      identity.generation, source, id);
    if (readOp) {
      const r = receipt(identifier(p.operation_id));
      if (p.external_key != null) {
        const rawKey = identifier(p.external_key, 'external_key');
        if (rawKey.startsWith('@legacy:')) fail('invalid_external_key', 400);
        if (r) {
          const mapping = db.one('SELECT local_key FROM legacy_keys WHERE owner=? AND hash=?',
            source, computeExternalExtKey(source, rawKey));
          const resolvedKey = mapping?.local_key ?? rawKey;
          if (r.key !== resolvedKey) fail('operation_mismatch');
        }
      }
      return ok(r ? { ...JSON.parse(r.result), ok: true } : { status: 'unknown', operation_id: p.operation_id });
    }
    if (tool) {
      const row = db.one("SELECT * FROM records WHERE owner=? AND id=? AND state='active'", source, identifier(p.id));
      if (!row || row.revision !== (p.expected_revision ?? p.revision) ||
          (row.starts != null && row.starts > Date.now()) ||
          (row.expires != null && row.expires <= Date.now())) fail('revision_conflict');
      return ok({ result: { ...base, ...JSON.parse(row.attributes), id: row.id, revision: row.revision,
        type: row.type, content: row.content, updatedAt: row.updated, recall_policy: row.policy } });
    }
    const rawKey = identifier(p.external_key, 'external_key');
    if (rawKey.startsWith('@legacy:')) fail('invalid_external_key',400);
    const hash = computeExternalExtKey(source,rawKey);
    if(db.one("SELECT 1 FROM quarantine WHERE kind='legacy_key' AND ref=?",hash))fail('requires_verification');
    const mapping = db.one('SELECT local_key,revision FROM legacy_keys WHERE owner=? AND hash=?',
      source,hash);
    const key = mapping?.local_key ?? rawKey;
    const row = db.record(source, key);
    const guard = db.one('SELECT revision FROM guards WHERE owner=? AND key=?', source, key)?.revision;
    if (!action) {
      if (guard) return [409, { ...base, ok: false, error: 'creation_cancelled', guard_revision: guard }];
      if (row?.state === 'quarantined') fail('requires_verification');
      return ok(row ? { state: row.state, id: row.id, revision: row.revision, recall_policy: row.policy,
        ...(mapping?.revision===row.revision?{legacy_import:true}:{}) } : { state: 'absent' });
    }
    const id = identifier(p.operation_id, 'operation_id');
    const kind = action === 'upsert' ? (p.if_absent === true ? 'create' : 'update') : action;
    const fingerprint = digest(JSON.stringify(canonical({ ...p, grant_id: undefined, action: kind })));
    const existing = receipt(id);
    if (existing) {
      const prev = JSON.parse(existing.result);
      if (existing.key !== key || prev.action !== kind || (existing.fingerprint !== null
        ? existing.fingerprint !== fingerprint
        : (prev.expected_guard_revision ?? null) !== (p.expected_guard_revision ?? null))) fail('operation_mismatch');
      return [status(prev), prev];
    }
    const insert = (result, hash) => db.run('INSERT INTO receipts VALUES(?,?,?,?,?,?)',
      identity.generation, source, result.operation_id, key, hash, JSON.stringify(result));
    const finish = (fields, error) => {
      const result = { ...base, operation_id: id, action: kind, ok: !error,
        status: error ? 'rejected' : 'committed', ...fields, ...(error ? { error } : {}) };
      insert(result, fingerprint);
      db.event({ kind: 'operation', source, operation: id, grant_id: grant.grant_id });
      return [status(result), result];
    };
    const reject = (error = 'revision_conflict') => finish({}, error);
    if (kind === 'cancel-create') {
      const target_operation_id = identifier(p.target_operation_id);
      if (id === target_operation_id) return reject('invalid_target');
      const prior = receipt(target_operation_id);
      const original = prior && JSON.parse(prior.result);
      const expected = p.expected_guard_revision ?? null;
      const targetKind = expected === null ? 'create' : 'redeclare';
      if (prior && (prior.key !== key || original.action !== targetKind ||
          (original.expected_guard_revision ?? null) !== expected)) return reject('invalid_target');
      if (row) {
        if (original?.status !== 'committed' || original.id !== row.id || row.state === 'quarantined') return reject();
        if (row.state === 'retired') return finish({ target_operation_id, id: row.id, revision: row.revision });
        if (original.revision !== row.revision) return reject();
        return finish({ target_operation_id, ...db.save({ ...row, state: 'retired' }) });
      }
      if (expected !== null && expected !== guard && !prior) return reject();
      if (!prior) insert({ ...base, ok: false, operation_id: target_operation_id, action: targetKind,
        status: 'cancelled', expected_guard_revision: expected }, null);
      const guard_revision = uid();
      db.run('INSERT OR REPLACE INTO guards VALUES(?,?,?)', source, key, guard_revision);
      db.event({ kind: 'guard', owner: source, key, revision: guard_revision });
      return finish({ target_operation_id, guard_revision });
    }

    const fresh = kind === 'create' || (kind === 'redeclare' && !row);
    if (fresh) {
      if (row || p.id != null || p.expected_revision != null) return reject();
      if (kind === 'create' && (guard || p.expected_guard_revision != null)) return reject('creation_cancelled');
      if (kind === 'redeclare' && (!guard || p.expected_guard_revision !== guard)) return reject();
    } else {
      if (!row || row.id !== p.id || row.revision !== p.expected_revision || row.state === 'quarantined' ||
          p.expected_guard_revision != null) return reject();
      if (kind === 'update' && row.state !== 'active') return reject();
      if (['restore','redeclare'].includes(kind) && row.state !== 'retired') return reject();
    }
    if (['restore','redeclare'].includes(kind) && p.user_confirmed !== true) return reject('explicit_intent_required');
    if (kind === 'retire' || kind === 'restore') {
      return finish(db.save({ ...row, state: kind === 'retire' ? 'retired' : 'active' }));
    }
    const values = validateContent(p, kind === 'update' ? row : null);
    if (guard) db.run('DELETE FROM guards WHERE owner=? AND key=?', source, key);
    return finish({ ...db.save({ owner: source, key, ...values }),
      ...(guard ? { expected_guard_revision: guard } : {}) });
  });
}
