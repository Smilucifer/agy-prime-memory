import { clean, digest, fail, identifier, uid } from './core-store.mjs';
import { decisionText, distillPlan, projectDecision, refusesArchive, skipMemory, topicKey } from './decisions.mjs';
import { workspaceOf } from './memory-policy.mjs';
import { extractCleanUserText, stripInjectedBlocks } from './transcript-parser.mjs';

export const topicId = (ws, topic) => digest(JSON.stringify([ws,topicKey(topic)]));
const personal = /^(?:请)?(记住|忘记|请记住)\s*(我(?:喜欢|偏好|习惯)[^。？！?\n]{1,100})[。！]?$/u;
const pauseText = /^(暂停|恢复)使用我的偏好[。！]?$/u;

export function explicitPreference(text) {
  return personal.exec(text.startsWith('记住') ? text : '记住' + text)?.[2];
}

function directives(turn, workspace, mode) {
  const text = turn.content;
  const preference = text.match(personal);
  if (preference) return [{ topic: preference[2], value: preference[2], preference: true, withdrawn: preference[1] === '忘记' }];
  if (workspace && mode !== 'chat' && /^(?:取消|撤销)默认包管理器[。！]?$/.test(text)) {
    return [{ topic: '包管理器', withdrawn: true }];
  }
  return distillPlan([{ ...turn, turnIndex: turn.n }], workspace, mode).decisions;
}

function applyDecision(db, workspace, turn, decision, observed) {
  const key = topicId(workspace, decision.topic);
  const old = db.record('@local', key);
  const previous = JSON.parse(old?.attributes || '{}');
  if (old && ((previous.sid === turn.sid && previous.n >= turn.n) ||
      (previous.sid !== turn.sid && old.revision !== observed) || old.state === 'quarantined')) return false;
  if (decision.changeOnly && old?.state !== 'active') return false;
  const attributes = { topic: decision.topic, sid: turn.sid, n: turn.n };
  const type = decision.preference ? 'preference' : 'project_rule';
  const content = decision.withdrawn ? (old?.content || '') :
    (decision.preference ? decision.value : decisionText(decision.topic, decision.value));
  const result = db.save({ owner: '@local', key, type, content: clean(content), workspace,
    state: decision.withdrawn ? 'retired' : 'active', attributes }, [turn.id]);
  return result;
}

function restrict(db, sid, parent) {
  if (parent === null) return;
  const members = db.all('SELECT id FROM turns WHERE sid=? AND parent=?', sid, parent);
  db.run("UPDATE turns SET permission='conflict' WHERE sid=? AND parent=?", sid, parent);
  for (const { id } of members) {
    db.run('DELETE FROM jobs WHERE turn=?', id);
    for (const r of db.all(`SELECT r.* FROM records r JOIN evidence e ON r.id=e.record
        WHERE e.turn=? AND e.blocked=0 AND r.state='active'`, id)) {
      db.save({ ...r, state: 'quarantined' });
    }
  }
  db.event({ kind: 'conflict', sid, parent });
}

function plan(db, turn, ws, mode, observed, modelEnabled, changes) {
  if (turn.permission !== 'allow' || turn.role !== 'user') return 0;
  const pause = turn.content.match(pauseText);
  if (pause) {
    const last = JSON.parse(db.meta('pause:' + ws) || 'null');
    if (last && (last.sid !== turn.sid ? last.revision !== observed : last.n >= turn.n)) return 0;
    db.invalidate(ws);
    db.run('UPDATE scopes SET paused=? WHERE workspace=?', Number(pause[1] === '暂停'), ws);
    const revision = uid();
    db.set('pause:' + ws, JSON.stringify({ sid: turn.sid, n: turn.n, revision }));
    changes.push({ turnIndex: turn.n, revision, state: pause[1] === '暂停' ? 'paused' : 'resumed' });
    db.event({ kind: 'pause', workspace: ws });
    return 0;
  }
  const decisions = directives(turn, ws, mode);
  for (const d of decisions) {
    const result = applyDecision(db, ws, turn, d, observed);
    if (!result) {
      db.run("INSERT OR IGNORE INTO quarantine VALUES('turn',?,'order_unknown')", turn.id);
      changes.push({ turnIndex: turn.n, state: 'order_unknown' });
    } else {
      changes.push({ ...result, turnIndex: turn.n, state: d.withdrawn ? 'retired' : 'active' });
    }
  }
  if (!modelEnabled || decisions.length || !distillPlan([turn], ws, mode).evidence.length) return 0;
  db.run('INSERT INTO jobs VALUES(?,?,?,?)', turn.id, turn.epoch, db.meta('generation'), mode);
  return 1;
}

function messages(payload) {
  if (!Array.isArray(payload.turns)) fail('turns_array_required', 400);
  const users = payload.turns.filter(t => t?.role === 'user');
  // Only the old two-message, single-interaction envelope has an implicit
  // binding. A standalone reply has to identify its parent explicitly.
  const pair = users.length === 1 && payload.turns.length === 2 && users[0].interaction_id == null;
  return payload.turns.filter(t => ['user','assistant'].includes(t?.role)).map(t => {
    const user = t.role === 'user';
    const n = t.turnIndex;
    if (!Number.isSafeInteger(n) || n < 0) fail('stable_turn_index_required', 400);
    const parent = user ? n : (t.parent_turn_index ?? t.parentTurnIndex ??
      (pair && t.interaction_id == null && [n,n-1].includes(users[0].turnIndex) ? users[0].turnIndex : null));
    if (parent !== null && (!Number.isSafeInteger(parent) || parent < 0)) fail('invalid_parent', 400);
    const interaction = identifier(t.interaction_id ?? ('turn-' + parent), 'interaction_id');
    const raw = typeof t.content === 'string' ? t.content : '';
    const content = user ? extractCleanUserText(raw) : stripInjectedBlocks(raw);
    const denied = skipMemory(content) || t.learning_allowed === false || t.learning === 'deny' ||
      payload.learning_allowed === false || (t.learning != null && t.learning !== 'allow');
    const stamp = Number.isSafeInteger(t.timestamp) ? t.timestamp : Date.now();
    return { n, role: t.role, parent, interaction, content, denied, stamp, observed: t.observed_revision };
  }).filter(t => t.content.trim());
}

export function ingest(engine, payload) {
  const cfg = engine.pluginConfig;
  const db = engine.store;
  const ws = workspaceOf(payload);
  if (!ws && payload.workspaceScope !== 'none') fail('workspace_required', 400);
  const excluded = engine.excluded(payload);
  if (excluded || payload.retain === false || payload.archive_allowed === false ||
      payload.turns?.some?.(t => t?.retain === false || t?.archive_allowed === false ||
        (t?.role === 'user' && refusesArchive(t.content)))) {
    return { ok: true, skipped: true, terminal: true, discard_payload: true,
      reason: excluded ? 'excluded_workspace' : 'not_retained', indexedTurns: 0, queuedForDistill: 0 };
  }
  const source = identifier(payload.source || 'jarvis').toLowerCase();
  if (!ws && source==='jarvis2' && db.meta('project_checkpoint')) fail('workspace_required',400);
  if (source === 'jarvis2-project') fail('project_grant_required',403);
  const session = identifier(payload.sessionId, 'session');
  const sid = digest(JSON.stringify([source, session]));
  const turns = messages(payload);
  const archive = cfg.sessions.enabled !== false;
  const learn = cfg.mode !== 'off' && cfg.distill.enabled !== false;
  return db.tx(() => {
    db.assertOpen();
    const epoch = db.meta('epoch');
    const binding = db.one('SELECT workspace FROM sessions WHERE sid=?', sid);
    if (binding && binding.workspace !== ws) fail('workspace_mismatch');
    db.run('INSERT OR IGNORE INTO sessions VALUES(?,?,?,?,?)', sid, source, session, ws,
      archive ? clean(String(payload.title || session)).slice(0,200) : '');
    let count = 0, queued = 0;
    const changes = [];
    for (const input of turns) {
      const { n, role, interaction, parent, stamp, denied, content } = input;
      const id = digest(JSON.stringify([sid,n,role]));
      const fingerprint = digest(JSON.stringify([content,parent,interaction,denied]));
      const duplicate = db.one('SELECT * FROM turns WHERE id=?', id);
      if (duplicate) {
        if (duplicate.fingerprint !== fingerprint) {
          // A changed delivery flag cannot revoke evidence. Withdrawal is a separate command.
          if (duplicate.fingerprint === digest(JSON.stringify([content,parent,interaction,!denied])))
            fail('immutable_turn_permission');
          restrict(db, sid, duplicate.parent);
          restrict(db, sid, parent);
        }
        continue;
      }
      const user = role === 'user';
      const origin = !user && db.one("SELECT * FROM turns WHERE sid=? AND n=? AND role='user'", sid, parent);
      const reused = user && db.one("SELECT parent FROM turns WHERE sid=? AND interaction=? AND role='user'", sid, interaction);
      const permission = !learn || denied || reused ? 'deny' : user ? 'allow' :
        !origin ? 'unknown' : origin.interaction === interaction && origin.epoch === epoch ? origin.permission : 'deny';
      if (reused) restrict(db, sid, reused.parent);
      const body = archive ? content.slice(0,24000) : '';
      db.run('INSERT INTO turns VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        id, sid, n, role, body, stamp, fingerprint, parent, interaction, permission, epoch);
      db.run("INSERT OR REPLACE INTO history_provenance VALUES(?,'native')", id);
      if (archive) db.run('INSERT INTO history VALUES(?,?)', id, body);
      count++;
      if (user) {
        db.run(`UPDATE turns SET permission=CASE WHEN interaction=? AND epoch=? THEN ? ELSE 'deny' END
          WHERE sid=? AND parent=? AND role='assistant' AND permission='unknown'`, interaction, epoch, permission, sid, n);
        queued += plan(db, { id, sid, n, role, content, permission, epoch }, ws, cfg.mode, input.observed,
          archive && cfg.distill.modelEnabled === true, changes);
      }
    }
    if (count) db.event({ kind: 'intake', sid });
    const stats = db.one('SELECT count(*) AS count,max(n) AS last FROM turns WHERE sid=?', sid);
    return { ok: true, source, changes, sessionId: session, ingestedTurns: count, skippedTurns: turns.length-count,
      indexedTurns: archive ? count : 0, totalIndexedTurns: archive ? stats.count : 0,
      queuedForDistill: archive ? queued : 0, lastIngestedTurnIndex: stats.last };
  });
}

function group(engine, id) {
  const db = engine.store;
  db.assertOpen();
  const user = db.one(`SELECT t.*,s.workspace,j.mode FROM jobs j JOIN turns t ON j.turn=t.id
    JOIN sessions s ON s.sid=t.sid WHERE j.turn=? AND j.epoch=? AND j.generation=?
    AND t.permission='allow' AND t.role='user' AND NOT EXISTS
      (SELECT 1 FROM evidence WHERE turn=t.id AND blocked=1)`, id, db.meta('epoch'), db.meta('generation'));
  if (!user || engine.excluded(user.workspace) || !engine.pluginConfig.distill.enabled ||
      engine.pluginConfig.distill.modelEnabled !== true ||
      !engine.pluginConfig.sessions.enabled || engine.pluginConfig.mode === 'off') return null;
  const replies = db.all(`SELECT * FROM turns WHERE sid=? AND parent=? AND role='assistant'
    AND interaction=? AND permission='allow' AND epoch=? ORDER BY n`, user.sid, user.n, user.interaction, user.epoch);
  const batch = [user, ...replies].map(r => ({ id: r.id, turnIndex: r.n, role: r.role, content: r.content.slice(0,12000) }));
  return { user, batch: distillPlan(batch, user.workspace, user.mode).evidence };
}

// Model output is extractive. It cannot manufacture a new ID, permission or
// project rule. A task can use only its own approved original user evidence.
export async function drain(engine, extract) {
  const db = engine.store;
  let learned = 0;
  for (const { turn } of db.all('SELECT turn FROM jobs ORDER BY rowid LIMIT 32')) {
    const before = group(engine, turn);
    if (!before || !before.batch.length) continue;
    const candidates = await extract(structuredClone(before.batch));
    if (!engine.ready || !Array.isArray(candidates)) break;
    db.tx(() => {
      const current = group(engine, turn);
      if (!current || JSON.stringify(before.batch) !== JSON.stringify(current.batch)) return;
      // Only the intersection is evidence. Model input can be truncated or
      // filtered, so its last fragment alone is never a sentence boundary.
      const original=current.user.content.trim();
      const statements=text=>new Set([text,...text.split(/(?<=[。！？!?])\s*|(?<=\.)\s+|\n+/u).map(s=>s.trim())]);
      const sentences=statements(original);
      const sent=statements(current.batch[0].content.trim());
      for (const candidate of candidates.slice(0,8)) {
        const quote = candidate?.content;
        if (candidate?.evidence !== turn || typeof quote !== 'string' || quote.length < 4 || quote.length > 500 ||
            !sentences.has(quote) || !sent.has(quote) || projectDecision(quote) || skipMemory(quote) ||
            /示例|例如|如果|转述|引用|[`“”"]|^>|\b(?:example|quote|hypothetical)\b/im.test(original) ||
            /默认|建议|忘记|取消|偏好|喜欢|以后|记住|[?？]|\b(?:default|prefer|remember|forget)\b/i.test(quote)) continue;
        const key = 'extract:' + turn + ':' + digest(quote);
        if (db.record('@local', key)) continue;
        db.save({ owner: '@local', key, workspace: current.user.workspace,
          content: clean(quote), type: 'episodic', policy: 'search_only' }, [turn]);
        learned++;
      }
      db.run('DELETE FROM jobs WHERE turn=?', turn);
      db.event({ kind: 'distilled', turn });
    });
  }
  return { learned };
}
