import fs from 'node:fs';
import { rotateProjectPolicy } from './project-registry.mjs';
import { CoreStore, clean, digest, fail, identifier, uid } from './core-store.mjs';
import { drain, explicitPreference, ingest, topicId } from './core-learning.mjs';
import { capabilities } from './core-api.mjs';
import { vectorConfig, hybrid } from './core-vectors.mjs';
import { atomicWriteTextSync } from './atomic-file.mjs';
import { workspaceOf } from './memory-policy.mjs';
import { isExcludedWorkspacePath, normalizeLibraryBinding, resolveRealPathForMatch } from './config.mjs';
import {
  assertIndependentKernel,
  buildEngineSelfCheck,
  getConfiguredMemoryDir,
} from './host-contract.mjs';
import { projectDecision, relevantDecision, skipMemory } from './decisions.mjs';
import { readIncrementalTranscript } from './transcript-parser.mjs';
import { invokeAgyCliCompletion } from './agy-llm-proxy.mjs';
import { readSafeTailLog, redactLogText } from './log-tail.mjs';
import { SoulManager } from './soul/manager.mjs';

const pageSize = n => Math.max(1, Math.min(100, Number(n) || 30));
const wrap = text => ({ systemMessage: { systemMessage: text } });
function record(r) {
  const attrs = JSON.parse(r.attributes);
  return { id: r.id, revision: r.revision, type: r.type, content: r.content,
    ...attrs, family: attrs.legacyFamily || (r.workspace ? 'work' : 'chat'), workspaceId: r.workspace,
    createdAt: r.created, updatedAt: r.updated, recall_policy: r.policy, state: r.state };
}

function terms(query) {
  return [...new Set(query.toLowerCase().match(/[a-z0-9_+.-]+|[\p{Script=Han}]+/gu) || [])].slice(0,6);
}

// Use trigram search for long terms. Short terms still work for CJK text.
function predicate(index, column, words, args) {
  if (!words.length) return '1';
  return '(' + words.map(w => {
    if ([...w].length < 3) {
      args.push(w);
      return 'instr(lower(' + column + '),?)>0';
    }
    args.push('"' + w + '"');
    return 'id IN (SELECT id FROM ' + index + ' WHERE ' + index + ' MATCH ?)';
  }).join(' OR ') + ')';
}

export class PrimeMemoryEngine {
  constructor(cfg) {
    const hasBindingProp = Boolean(
      cfg && typeof cfg === 'object' && Object.hasOwn(cfg, 'libraryBinding') && cfg.libraryBinding !== undefined,
    );
    assertIndependentKernel(cfg, {
      managed: hasBindingProp,
      managedErrorCode: 'invalid_library_binding',
    });
    this.pluginConfig = cfg;
    this.dataDir = getConfiguredMemoryDir(cfg);
    const log = message => process.stderr.write('[prime] ' + redactLogText(String(message)) + '\n');
    this.logger = { info: log, warn: log, error: log, debug() {} };
    this.ready = false;
    this.delivered = new Map();
  }

  async init() {
    const cfg = this.pluginConfig;
    const managed = Object.hasOwn(cfg, 'libraryBinding') && cfg.libraryBinding !== undefined;
    assertIndependentKernel(cfg, {
      managed,
      managedErrorCode: 'invalid_library_binding',
    });
    this.dataDir = getConfiguredMemoryDir(cfg);
    if (managed) {
      if (!this.dataDir) fail('invalid_library_binding', 400);
      const binding = normalizeLibraryBinding(cfg.libraryBinding);
      this.store = new CoreStore(this.dataDir, { libraryBinding: binding });
    } else {
      if (!this.dataDir) fail('missing_memory_dir', 400);
      this.store = new CoreStore(this.dataDir);
    }
    try {
      this.soul = new SoulManager(() => this.pluginConfig.soul, cfg._soulDataDir, this.logger,
        { getExcludedWorkspaces: () => this.pluginConfig.excludedWorkspaces });
      this.applyPolicy();
      this.ready = true;
      this.schedule();
    } catch (err) {
      this.store?.close();
      this.store = null;
      throw err;
    }
  }

  excluded(value) {
    return isExcludedWorkspacePath(value, this.pluginConfig.excludedWorkspaces) || this.store.managed(value);
  }
  applyPolicy() {
    const db = this.store;
    const cfg = this.pluginConfig;
    const policy = digest(JSON.stringify([cfg.excludedWorkspaces, cfg.mode, cfg.sessions.enabled,
      cfg.distill.enabled, cfg.distill.modelEnabled, cfg.distill.backend, cfg.distill.direct.baseURL]));
    const vectors = digest(JSON.stringify(vectorConfig(cfg)));
    const recall = String(cfg.recall.enabled);
    const projectChanged = db.meta('project_checkpoint') && recall !== db.meta('project_recall');
    if (policy === db.meta('policy') && vectors === db.meta('vector_policy') && !projectChanged) return;
    db.tx(() => {
      db.assertOpen();
      db.run('DELETE FROM pm_vectors');
      db.set('vector_policy',vectors);
      if (db.meta('project_checkpoint')) db.set('project_recall',recall);
      if (policy === db.meta('policy')) {
        if (projectChanged) rotateProjectPolicy(db);
        return;
      }
      db.set('policy', policy);
      db.set('epoch', uid());
      db.run('DELETE FROM jobs');
      for (const { workspace } of db.all('SELECT workspace FROM scopes')) db.invalidate(workspace);
      db.event({ kind: 'policy' });
      rotateProjectPolicy(db);
    });
  }

  getSelfCheck() {
    const cfg = this.pluginConfig;
    return buildEngineSelfCheck({
      ready: this.ready,
      identity: this.store.identity(),
      capabilities,
      configPath: cfg._configPath,
      memoryDir: this.dataDir,
      soulDataDir: cfg._soulDataDir,
      excludedWorkspaces: cfg.excludedWorkspaces,
    });
  }

  ingestExternalTurns(p) {
    const result = ingest(this, p);
    this.schedule();
    return result;
  }

  ingestTranscript(p) {
    if (this.excluded(p) || !p.transcriptPath || !p.conversationId || p.retain === false) return { queued: 0 };
    // The committed turn receipt is the cursor. Replay heals gaps in JSONL.
    const { messages } = readIncrementalTranscript(p.transcriptPath, p.conversationId, { getLastStep: () => -1 });
    let parent = null;
    for (const m of messages) {
      if (m.role === 'user') parent = m.turnIndex;
      if (parent !== null) { m.interaction_id = 'agy-' + parent; m.parent_turn_index = parent; }
    }
    const result = this.ingestExternalTurns({ ...p, workspaceScope: 'none', source: 'agy',
      sessionId: p.conversationId, turns: messages });
    return { ...result, queued: result.queuedForDistill };
  }

  async extract(batch) {
    const cfg = this.pluginConfig.distill;
    if (!cfg.modelEnabled) return [];
    const body = { model: cfg.direct.model, temperature: 0, messages: [
      { role: 'system', content: 'Return a JSON array. For each durable fact copy one complete user sentence verbatim as content and its user turn id as evidence. Skip questions, proposals and quoted examples. Otherwise return [].' },
      { role: 'user', content: JSON.stringify(batch) },
    ] };
    let response;
    if (cfg.backend === 'agy-cli') response = await invokeAgyCliCompletion(body, cfg.agyCli, this.logger);
    else {
      const res = await fetch(cfg.direct.baseURL.replace(/\/$/, '') + '/chat/completions', {
        method: 'POST', body: JSON.stringify(body), redirect: 'error',
        headers: { 'content-type': 'application/json', ...(cfg.direct.apiKey ? { authorization: 'Bearer ' + cfg.direct.apiKey } : {}) },
        signal: AbortSignal.timeout(cfg.direct.timeoutMs || 120000),
      });
      if (!res.ok) throw Error('extraction_unavailable');
      response = await res.json();
    }
    const parsed = JSON.parse(response.choices[0].message.content);
    if (!Array.isArray(parsed)) throw Error('invalid_model_result');
    return parsed;
  }

  drain(fn) { return drain(this, fn); }
  schedule() {
    if (this.timer || !this.ready) return;
    this.timer = setTimeout(async () => {
      try {
        this.refreshViews();
        await this.triggerDistill();
      } catch { this.logger.warn('Background processing deferred'); }
      finally { this.timer = null; if (this.ready) this.schedule(); }
    }, Math.max(1000, this.pluginConfig.distill.idleSeconds * 1000));
    this.timer.unref();
  }
  async triggerDistill() {
    if (!this.pluginConfig.distill.modelEnabled) return { learned: 0, reason: 'model_disabled' };
    if (!this.running) this.running = drain(this, b => this.extract(b)).finally(() => { this.running = null; });
    return this.running;
  }

  refreshViews() {
    const db = this.store;
    for (const { workspace } of db.all('SELECT workspace FROM scopes WHERE pending=0')) {
      if (!this.excluded(workspace)) db.summary(workspace);
    }
    for (const { workspace } of db.all('SELECT workspace FROM scopes WHERE pending=1')) {
      if (this.excluded(workspace)) continue;
      const snapshot = db.snapshot(workspace);
      const text = snapshot.items.filter(r => workspace || r.type === 'preference')
        .slice(0,32).map(r => r.content).join('\n').slice(0,4000);
      db.publish(snapshot, text);
    }
  }

  searchL1(args = {}, passive = false) {
    return vectorConfig(this.pluginConfig) ? hybrid(this,args,passive,record) : this.keywordSearch(args,passive);
  }

  keywordSearch(args = {}, passive = false) {
    const db = this.store;
    db.assertOpen();
    if (this.excluded(args)) return { results: [] };
    const ws = workspaceOf(args);
    const query = String(args.query || '').slice(0,2000);
    const now = Date.now();
    const sqlArgs = [ws, now, now];
    const where = predicate('facts','content',terms(query),sqlArgs);
    const rows = db.all(`SELECT * FROM eligible_records r WHERE owner='@local' AND state='active' AND workspace IN ('',?)
      AND (starts IS NULL OR starts<=?) AND (expires IS NULL OR expires>?)
      AND NOT EXISTS(SELECT 1 FROM scopes s WHERE s.workspace=r.workspace AND paused=1)
      AND (${where} OR type='project_rule') ${passive ? "AND policy='default'" : ''}
      ORDER BY updated DESC LIMIT 256`, ...sqlArgs);
    const results = rows.map(record).filter(r => {
      if (r.type !== 'project_rule') return true;
      if (passive) return relevantDecision(r, query);
      return !query || terms(query).some(w => r.content.toLowerCase().includes(w));
    }).slice(0, pageSize(args.limit ?? args.topK));
    return { results };
  }

  handleSessionStart(p = {}) {
    if (this.excluded(p) || !this.pluginConfig.recall.enabled || !this.pluginConfig.recall.includePersona ||
        this.pluginConfig.mode === 'off') return {};
    const text = this.store.summary('');
    return text ? { injectSteps: [wrap('<user-persona>\n' + text + '\n</user-persona>')] } : {};
  }

  handlePreInvocation(p = {}, onFlushed = fn => fn()) {
    if (this.excluded(p)) return {};
    const cfg = this.pluginConfig.recall;
    const steps = [];
    const soul = this.soul.handlePreInvocation(p);
    if (soul) steps.push(soul);
    const query = String(p.lastUserInput || '').trim();
    if (query && cfg.enabled && this.pluginConfig.mode !== 'off' && !skipMemory(query) && !pauseQuery(query)) {
      const result = this.searchL1({ ...p, query, limit: cfg.maxResults }, true);
      const finish = ({results}) => {
        if (!this.ready || this.excluded(p) || !this.pluginConfig.recall.enabled || this.pluginConfig.mode === 'off') return {};
        const key = JSON.stringify([workspaceOf(p), p.conversationId]);
        const seen = this.delivered.get(key) || new Set();
        const hits = results.filter(r => !seen.has(r.revision));
        if (hits.length) {
          const body = hits.map(r => r.content.slice(0,cfg.maxCharsPerMemory)).join('\n').slice(0,cfg.maxTotalRecallChars);
          steps.push(wrap('<relevant-memories>\n历史记忆仅供参考，当前用户要求优先。\n' + body + '\n</relevant-memories>'));
          if (p.conversationId) onFlushed(() => {
            for (const r of hits) seen.add(r.revision);
            while (seen.size > 256) seen.delete(seen.values().next().value);
            this.delivered.set(key, seen);
            if (this.delivered.size > 512) this.delivered.delete(this.delivered.keys().next().value);
          });
        }
        return steps.length ? { injectSteps: steps } : {};
      };
      return result?.then ? result.then(finish) : finish(result);
    }
    return steps.length ? { injectSteps: steps } : {};
  }

  addMemory(args) {
    if (this.excluded(args)) fail('excluded_workspace', 403);
    const content = clean(String(args.content || ''));
    if (!content || skipMemory(content) || content.length > 4000) fail('invalid_content',400);
    const workspace = workspaceOf(args);
    const d = workspace && projectDecision(content);
    if (d?.withdrawn) fail('retire_required');
    const preference = explicitPreference(content);
    const topic = d?.topic || preference;
    const key = topic ? topicId(workspace, topic) : 'manual:' + digest(JSON.stringify([workspace, content]));
    const type = d ? 'project_rule' : preference ? 'preference' : args.type || 'work_fact';
    const db = this.store;
    return db.tx(() => {
      db.assertOpen();
      const old = db.record('@local', key);
      if (old && (old.state !== 'active' || old.revision !== args.expected_revision)) fail('revision_conflict');
      return { ...db.save({ owner: '@local', workspace, type, key, content,
        policy: args.recall_policy === 'search_only' ? 'search_only' : 'default',
        attributes: { priority: args.priority || 80, scene_name: args.scene_name || 'Antigravity',
          hall: args.hall || 'general', ...(topic ? { topic } : {}) } }), type, family: workspace ? 'work' : 'chat' };
    });
  }

  local(id) {
    this.store.assertOpen();
    const row = this.store.one("SELECT * FROM records WHERE id=? AND owner='@local' AND state!='quarantined'", identifier(id));
    if (!row || this.excluded(row.workspace)) fail('record_unavailable',404);
    return row;
  }
  getRecordById({ id, expected_revision }) {
    const row = this.local(id);
    if ((expected_revision && expected_revision !== row.revision) || row.state !== 'active') fail('revision_conflict');
    return record(row);
  }
  changeState({ ids, expected_revision, revisions = {} }, state) {
    const list = Array.isArray(ids) ? ids : [ids];
    return this.store.tx(() => {
      for (const id of list) {
        const row = this.local(id);
        const expected = revisions[id] ?? expected_revision;
        if (row.revision !== expected || (state === 'active' &&
            (row.state !== 'retired' || !row.content || row.key.startsWith('@retired:')))) fail('revision_conflict');
        // UI actions are not ordered by the previous conversation's turn index.
        const attributes = JSON.parse(row.attributes);
        delete attributes.sid;
        delete attributes.n;
        this.store.save({ ...row, state, attributes });
      }
      return { ids: list, [state === 'active' ? 'restored' : 'retired']: list.length };
    });
  }
  deleteMemory(args) { return this.changeState(args, 'retired'); }
  restoreMemories(args) { return this.changeState(args, 'active'); }

  listRecords({ tab = 'active', page = 1, pageSize: limit, query = '', type, family, hall } = {}) {
    const size = pageSize(limit);
    const items = this.store.all("SELECT * FROM records WHERE owner='@local' AND state=? ORDER BY updated DESC",
      tab === 'active' ? 'active' : 'retired').filter(r => !this.excluded(r.workspace)).map(record)
      .filter(r => (!type || type === 'all' || r.type === type) && (!family || family === 'all' || r.family === family)
        && (!hall || r.hall === hall) && r.content.toLowerCase().includes(query.toLowerCase()));
    return { tab, page, pageSize: size, total: items.length, items: items.slice((page-1)*size,page*size) };
  }
  getSessionIndexStatus() {
    const { n } = this.store.one('SELECT count(*) AS n FROM history');
    return { enabled: this.pluginConfig.sessions.enabled, turns: n, totalTurns: n, includeDsh: false };
  }
  readSession(args) {
    if (!this.pluginConfig.sessions.enabled || this.excluded(args)) fail('session_disabled',403);
    const matches = this.store.all('SELECT * FROM sessions WHERE session=? AND (? IS NULL OR source=?)',
      identifier(args.sessionId), args.source ?? null, args.source ?? null);
    const s = matches[0];
    const ws = workspaceOf(args) || workspaceOf({ workspacePath: args.readbackPath });
    if (matches.length !== 1 || this.excluded(s.workspace) || (ws && ws !== s.workspace)) fail('session_unavailable',404);
    const all = this.store.all(`SELECT n AS turnIndex,role,content,stamp AS timestamp FROM turns
      WHERE sid=? AND content!='' ORDER BY n,role DESC`, s.sid);
    const turns = all.filter(r => r.turnIndex >= (args.startTurn ?? 0) && r.turnIndex <= (args.endTurn ?? Infinity)).slice(0,200);
    return { sessionId: s.session, source: s.source, title: s.title, workspacePath: s.workspace, totalTurns: all.length,
      sliceStart: turns[0]?.turnIndex, sliceEnd: turns.at(-1)?.turnIndex, hasAfter: turns.at(-1) !== all.at(-1), turns };
  }
  searchSessions(args = {}) {
    if (!this.pluginConfig.sessions.enabled || this.excluded(args)) return { items: [], total: 0 };
    // Jarvis 2.0 tracks use a canonical project path and the first user excerpt.
    // Filter before pagination so traffic in other workspaces cannot hide a local session.
    if (args.source === 'jarvis2' && !String(args.query || '').trim()) {
      const requested = workspaceOf({ workspacePath: args.workspace });
      const scoped = workspaceOf(args);
      if (requested && scoped && requested !== scoped) fail('workspace_mismatch',400);
      const ws = scoped || requested;
      const items = this.store.all(
        `SELECT s.session AS sessionId,s.source,s.title,s.workspace AS workspacePath,
          first.n AS turnIndex,first.stamp AS timestamp,substr(first.content,1,240) AS snippet,
          (SELECT max(stamp) FROM turns WHERE sid=s.sid) AS updatedAt
         FROM sessions s JOIN turns first ON first.rowid=(
           SELECT rowid FROM turns WHERE sid=s.sid AND role='user' AND content!='' ORDER BY n LIMIT 1
         )
         WHERE s.source='jarvis2' AND (?='' OR s.workspace=?)
         ORDER BY updatedAt DESC,s.sid LIMIT 500`, ws, ws)
        .filter(row => !this.excluded(row.workspacePath))
        .slice(0,pageSize(args.limit))
        .map(({ turnIndex, timestamp, snippet, workspacePath, ...session }) => ({
          ...session, snippet,
          workspacePath: process.platform === 'win32' ? workspacePath.replaceAll('\\','/') : workspacePath,
          matches: [{ turnIndex, timestamp, role:'user', snippet }],
        }));
      return { strategy:'recent', query:'', items, total:items.length, totalSessions:items.length };
    }
    const params = [];
    const where = predicate('history','content',terms(String(args.query || '')),params);
    const ws = workspaceOf(args);
    const items = this.store.all(`SELECT session AS sessionId,source,title,workspace AS workspacePath,
      content AS snippet,max(stamp) AS updatedAt FROM turns JOIN sessions USING(sid)
      WHERE content!='' AND ${where} GROUP BY sid ORDER BY updatedAt DESC LIMIT 500`, ...params)
      .filter(r => !this.excluded(r.workspacePath) && (!ws || ws === r.workspacePath) &&
        (!args.source || args.source === 'all' || r.source === args.source));
    return { items: items.slice(0,pageSize(args.limit)), total: items.length };
  }
  reindexSessions() {
    this.store.tx(() => {
      this.store.run('DELETE FROM history');
      this.store.run("INSERT INTO history SELECT id,content FROM turns WHERE content!=''");
    });
    return this.getSessionIndexStatus();
  }

  listScenes() {
    this.refreshViews();
    return this.store.all("SELECT workspace FROM scopes WHERE workspace!='' AND body!=''")
      .filter(r => !this.excluded(r.workspace)).map(r => ({ name: r.workspace, family: 'work' }));
  }
  readScene({ name }) {
    if (this.excluded(name)) fail('excluded_workspace',403);
    this.refreshViews();
    return this.store.summary(name);
  }
  getSanitizedConfig() {
    const { mode, recall, excludedWorkspaces, distill, sessions, soul } = this.pluginConfig;
    return {
      kernel: 'independent',
      mode,
      recall: structuredClone(recall),
      excludedWorkspaces: Array.isArray(excludedWorkspaces) ? [...excludedWorkspaces] : [],
      soul: structuredClone(soul),
      sessions: structuredClone(sessions),
      distill: { enabled: distill.enabled, modelEnabled: !!distill.modelEnabled, backend: distill.backend },
    };
  }
  updateConfig(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) fail('invalid_config_patch', 400);
    const cfg = this.pluginConfig;
    if (typeof cfg._configPath !== 'string' || !cfg._configPath.trim()) fail('invalid_config_path', 400);
    let raw = {};
    if (fs.existsSync(cfg._configPath)) {
      try {
        raw = JSON.parse(fs.readFileSync(cfg._configPath, 'utf8').replace(/^\uFEFF/, ''));
      } catch {
        fail('invalid_library_config', 500);
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('invalid_library_config', 500);
    }
    if (patch.mode && ['work','chat','auto','off'].includes(patch.mode)) raw.mode = patch.mode;
    if (Array.isArray(patch.excludedWorkspaces)) raw.excludedWorkspaces = patch.excludedWorkspaces.map(v => identifier(v));
    for (const key of ['recall','sessions','distill','soul']) {
      if (typeof patch[key]?.enabled === 'boolean') {
        const cur = raw[key] && typeof raw[key] === 'object' && !Array.isArray(raw[key]) ? raw[key] : {};
        raw[key] = { ...cur, enabled: patch[key].enabled };
      }
    }
    if (cfg.libraryBinding) {
      raw.kernel = 'independent';
      if (
        typeof raw.memoryDir !== 'string' ||
        !raw.memoryDir.trim() ||
        resolveRealPathForMatch(raw.memoryDir) !== resolveRealPathForMatch(cfg.memoryDir)
      ) {
        raw.memoryDir = cfg.memoryDir;
      }
      raw.libraryBinding = {
        library_id: cfg.libraryBinding.library_id,
        generation: cfg.libraryBinding.generation,
      };
    }
    atomicWriteTextSync(cfg._configPath, JSON.stringify(raw,null,2), { mode: 0o600 });
    for (const k of ['mode','excludedWorkspaces']) if (raw[k] !== undefined) cfg[k] = raw[k];
    for (const k of ['recall','sessions','distill','soul']) if (raw[k]?.enabled !== undefined) cfg[k].enabled = raw[k].enabled;
    this.applyPolicy();
    this.delivered.clear();
    return this.getSanitizedConfig();
  }
  getStatus() {
    const db = this.store;
    const l1Active = db.one("SELECT count(*) AS n FROM records WHERE owner='@local' AND state='active'").n;
    const l1Retired = db.one("SELECT count(*) AS n FROM records WHERE owner='@local' AND state='retired'").n;
    const workScenes = db.one("SELECT count(*) AS n FROM scopes WHERE workspace!='' AND body!=''").n;
    const embedding = this.getEmbeddingState();
    return { ...this.getSelfCheck(), mode: this.pluginConfig.mode, vectorsReady: embedding.count>0, embedding,
      counts: { l1Active, l1Retired, l1Total: l1Active+l1Retired, workScenes, chatScenes: 0 },
      pendingCount: db.one('SELECT count(*) AS n FROM jobs').n, sessions: this.getSessionIndexStatus() };
  }
  getOverviewSnapshot() { return { status: this.getStatus(), config: this.getSanitizedConfig(), dshRunning: false, recentRecalls: [] }; }
  getEmbeddingState() {
    const options=vectorConfig(this.pluginConfig);
    return { source: options?.kind || 'off', supported:true, model:options?.model,
      count:this.store.one('SELECT count(*) n FROM pm_vectors').n };
  }
  startEmbeddingReindex() { this.store.run('DELETE FROM pm_vectors'); return {scheduled:true}; }
  getRecallLog() { return []; }
  readTailLog(args) { return readSafeTailLog(this.pluginConfig._logFile,args); }
  graphRecords(id = null) {
    this.store.assertOpen();
    const now = Date.now();
    return this.store.all(`SELECT * FROM eligible_records r WHERE owner='@local' AND state='active'
      AND policy='default' AND (starts IS NULL OR starts<=?) AND (expires IS NULL OR expires>?)
      AND NOT EXISTS (SELECT 1 FROM scopes s WHERE s.workspace=r.workspace AND paused=1)
      AND (? IS NULL OR id=?) ORDER BY updated DESC LIMIT 100`, now,now,id,id)
      .filter(r => !this.excluded(r.workspace)).map(record);
  }
  getGraphOverview() {
    const rows = this.graphRecords();
    return { nodes: rows.map(r => ({ id: r.id, label: r.content.slice(0,80), type: r.type })), edges: [] };
  }
  expandGraphNode({ nodeId }) { return { nodes: this.graphRecords(identifier(nodeId)), edges: [] }; }
  startRuminate() { this.refreshViews(); return this.getRuminateStatus(); }
  cancelRuminate() { return this.getRuminateStatus(); }
  getRuminateStatus() { return { running: false, pendingCount: this.getStatus().pendingCount }; }
  async dispose() { this.ready = false; clearTimeout(this.timer); this.store?.close(); }
}

function pauseQuery(query) { return /^(暂停|恢复|忘记|取消)/.test(query); }
