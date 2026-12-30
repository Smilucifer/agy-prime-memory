import { shortId, visibleRecord } from './memory-policy.mjs';
import { isExcludedWorkspacePath } from './config.mjs';
import { decisionText, distillPlan, recordChoice, relevantDecision, supportsChoice, topicKey } from './decisions.mjs';

// Serialize writes to a given preference so that delayed retries cannot win.
// Persist only the normalized decision and provenance, not the message body.
export class MemoryLifecycle {
  constructor(engine) {
    this.engine = engine;
    this.writes = new Map();
  }

  id(workspace, topic) {
    return 'mem_decision_' + shortId(workspace + '\0' + topicKey(topic));
  }

  // Both automatic and manual searches resolve against the same owner.
  // A withdrawal also shadows older rows that predate topic ownership.
  visible(hits, workspace, { passive = true, history = false, query = '' } = {}) {
    const { stores, mods } = this.engine;
    const records = new Map(stores.l1.getByIds(hits.map(h => h.id)).map(r => [r.id, r]));
    const owners = new Map();
    if (workspace && !history) {
      for (const record of records.values()) {
        const choice = recordChoice(record);
        if (choice) owners.set(record.id, this.id(workspace, choice.topic));
      }
    }
    const missing = [...new Set(owners.values())].filter(id => !records.has(id));
    const active = new Set(missing.length ? stores.l1.getByIds(missing).map(r => r.id) : []);
    const eligible = hits.filter(hit => {
      const r = records.get(hit.id);
      if (!visibleRecord(r, workspace, mods.validity, { passive, history }) ||
          r.content !== hit.content || this.writes.has(hit.id)) return false;
      const owner = owners.get(hit.id);
      if (owner && owner !== r.id && (records.has(owner) || active.has(owner) || this.writes.has(owner))) return false;
      return !passive || relevantDecision(r, query);
    });
    return { records, eligible };
  }

  async plan(messages, workspace, session, mode) {
    const { evidence, decisions } = distillPlan(messages, workspace, mode);
    for (const choice of decisions) await this.apply(workspace, session, choice);
    return evidence;
  }

  async add(record) {
    const choice = record.workspaceId && record.type === 'project_rule' && recordChoice(record);
    if (!choice) {
      await this.engine.stores.l1.appendNew([record]);
      return record.id;
    }
    return this.apply(record.workspaceId, 'manual', {
      ...choice, origin: 'manual', manual: record, messageId: record.id, timestamp: record.updatedAt,
    });
  }

  // Link a model's normalized default to user evidence, never to another
  // project's slice or an assistant suggestion. The model's completion time
  // must not let an old batch override a later user correction.
  async fromModel(record, slice) {
    const choice = recordChoice(record);
    if (!choice || !slice?.workspace || record.scope !== 'workspace') return false;
    if (record.workspaceId !== slice.workspace || choice.withdrawn ||
        !visibleRecord(record, slice.workspace, this.engine.mods.validity)) return true;
    const ids = new Set(record.source_message_ids || []);
    const source = slice.messages.findLast(m => (!ids.size || ids.has(m.id)) && supportsChoice(m, choice));
    if (!source) return true;
    await this.apply(slice.workspace, slice.session, {
      ...choice, messageId: source.id, turn: source.turnIndex, timestamp: source.timestamp,
      origin: 'model', validity: { validFrom: record.validFrom, validTo: record.validTo, persistence: record.persistence },
    });
    return true;
  }

  async apply(workspace, session, decision) {
    const id = this.id(workspace, decision.topic);
    const previous = this.writes.get(id) || Promise.resolve();
    const task = previous.catch(() => {}).then(() => this.write(id, workspace, session, decision));
    this.writes.set(id, task);
    try { await task; return id; }
    finally { if (this.writes.get(id) === task) this.writes.delete(id); }
  }

  async write(id, workspace, session, {
    topic, value, timestamp, messageId, turn, changeOnly, withdrawn = false, origin = 'user-decision', validity, manual,
  }) {
    const { pluginConfig: cfg, stores, mods, disposed } = this.engine;
    if (disposed || !workspace || (origin !== 'manual' && (!cfg.distill.enabled || cfg.mode === 'off')) ||
        isExcludedWorkspacePath(workspace, cfg.excludedWorkspaces)) return;
    const l1 = stores.l1;
    const old = l1.getByIds([id])[0];
    const at = Number.isFinite(timestamp) ? timestamp : Date.now();
    const prior = old?.metadata?.pmDecision;
    if (changeOnly && !prior && !manual) return;
    const owner = shortId(session);
    if (old) {
      if (!prior || mods.supersedeMod.readSupersedeMarker(old.metadata)) {
        if (manual) throw new Error('Cannot overwrite a retired project decision');
        return;
      }
      if (prior.session === owner && prior.messageId === messageId) return;
      // A missing turn may arrive much later, stamped with its arrival time.
      const ordered = prior.session === owner && Number.isInteger(turn) && Number.isInteger(prior.turn);
      if (ordered ? turn <= prior.turn : prior.at > at) return;
    }
    // An early cancellation must carry an ordering watermark even when
    // the original declaration has not been delivered yet.
    const record = {
      ...old, id, type: 'project_rule', family: 'work', priority: manual?.priority ?? 90,
      scope: 'workspace', workspaceId: workspace, scene_name: manual?.scene_name || '项目约定',
      content: withdrawn ? (old?.content || topic + '的默认设置已取消。') :
        (manual?.content || decisionText(topic, value)),
      validFrom: validity?.validFrom, validTo: validity?.validTo, persistence: validity?.persistence,
      version: old ? old.version + Number(prior.value !== value || Boolean(prior.withdrawn) !== withdrawn) : 0,
      timestamps: [at], createdAt: old?.createdAt || at, updatedAt: at,
      metadata: {
        ...manual?.metadata, origin,
        pmDecision: { topic, value: withdrawn ? prior?.value : value, at, messageId, session: owner, turn, withdrawn },
        ...(withdrawn ? { recallPolicy: 'search_only' } : {}),
      },
    };
    if (old) await l1.reviseInPlace(record);
    else await l1.appendNew([record]);
    if (l1.getByIds([id])[0]?.metadata?.pmDecision?.messageId !== messageId) {
      throw new Error('Unable to persist project decision');
    }
  }
}
