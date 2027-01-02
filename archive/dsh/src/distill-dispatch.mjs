import { isExcludedWorkspacePath, resolveRealPathForMatch } from './config.mjs';
import { sessionKey, shortId } from './memory-policy.mjs';

export function asMessage(key, { turnIndex, role, content, timestamp, skipDistill }) {
  return {
    skipDistill,
    id: 'pm_' + shortId(key) + '_t' + turnIndex + '_' + role[0], role, timestamp, turnIndex,
    content: content.length > 12000 ? content.slice(0, 12000) + '\n[...truncated]' : content,
  };
}

// A durable handoff to MemoryRunner. The session index owns text; this queue owns
// only references. Runner acknowledgements mean accepted, not a successful LLM call.
export class DistillDispatch {
  constructor(engine) {
    this.engine = engine;
    this.library = shortId(resolveRealPathForMatch(engine.dataDir));
    this.active = new Set();
    this.volatile = new WeakMap();
    this.scanAfter = 0;
    this.retry = null;
  }

  get db() { return this.engine.sessionIndex.db; }

  get handoffCount() {
    return this.db?.prepare('SELECT COUNT(*) AS n FROM pm_dispatch WHERE library=?').get(this.library).n ?? 0;
  }

  get enabled() {
    const cfg = this.engine.pluginConfig;
    return this.engine.ready && !this.engine.disposed && cfg.sessions?.enabled !== false &&
      cfg.distill.enabled && cfg.mode !== 'off';
  }

  acknowledge(ids) {
    if (!ids.length || !this.db || this.engine.disposed) return;
    const marks = ids.map(() => '?').join(',');
    this.db.prepare('DELETE FROM pm_dispatch WHERE library=? AND turn_id IN (' + marks + ')')
      .run(this.library, ...ids);
  }

  consumed(messages) {
    const ids = messages.map(m => this.volatile.get(m)).filter(id => id !== undefined);
    if (!ids.length) return;
    this.acknowledge(ids);
    this.schedule(0);
  }

  reset() {
    clearTimeout(this.retry);
    this.retry = null;
    this.scanAfter = 0;
    // Pausing is reversible. New disabled turns never get a receipt, and
    // workspace exclusions are purged separately by the index transaction.
    if (this.db && this.enabled) this.schedule(0);
  }

  schedule(delay = 5000) {
    if (!this.enabled || (this.retry && delay)) return;
    clearTimeout(this.retry);
    this.retry = setTimeout(async () => {
      this.retry = null;
      if (!this.enabled || !this.db) return;
      try {
        const queue = this.db.prepare(`
          SELECT t.session_id AS id, MIN(t.id) AS first_id
          FROM pm_dispatch d JOIN turns t ON t.id=d.turn_id
          WHERE library=? AND (t.role='user' OR EXISTS(SELECT 1 FROM pm_approved_reply a WHERE a.turn_id=t.id))
          GROUP BY t.session_id HAVING MIN(t.id)>? ORDER BY first_id LIMIT 32
        `).all(this.library, this.scanAfter);
        const continuing = this.scanAfter !== 0;
        this.scanAfter = queue.length === 32 ? queue.at(-1).first_id : 0;
        for (const { id } of queue) await this.flush(id);
        if (this.scanAfter) this.schedule(0);
        else if (queue.length || continuing) this.schedule();
      } catch (err) {
        this.engine.logger.warn('[dispatch] pending handoff deferred: ' + err.message);
        this.schedule();
      }
    }, delay);
    this.retry.unref?.();
  }

  async admit(id, source, workspace, accepted) {
    // Slow extraction must not keep an explicit correction waiting behind it.
    // Only use rows actually committed by this transaction. Normal replay is
    // idempotent and still owns the acknowledgement for the entire batch.
    if (this.enabled && this.active.has(id) && accepted?.length) {
      const key = sessionKey(source, id, workspace);
      await this.engine.lifecycle.plan(accepted.map(t => asMessage(key, t)), workspace, key, this.engine.pluginConfig.mode);
    }
    return this.flush(id);
  }

  async flush(id) {
    if (!this.enabled || !this.db || this.active.has(id)) return 0;
    const { runner, pluginConfig, logger } = this.engine;
    const rows = this.db.prepare(`
      SELECT d.turn_id, d.mode, d.force, t.turn_index AS turnIndex, t.role, t.timestamp, t.content,
             s.workspace_path, s.source, s.is_excluded
        FROM pm_dispatch d JOIN turns t ON t.id=d.turn_id JOIN sessions s ON s.session_id=t.session_id
       WHERE d.library=? AND t.session_id=?
         AND (t.role='user' OR EXISTS(SELECT 1 FROM pm_approved_reply a WHERE a.turn_id=t.id))
       ORDER BY t.turn_index, t.id LIMIT 64
    `).all(this.library, id);
    if (!rows.length) return 0;
    const first = rows[0];
    const nextMode = rows.findIndex(r => r.mode !== first.mode || r.force !== first.force);
    if (nextMode > 0) rows.length = nextMode;
    const workspace = resolveRealPathForMatch(first.workspace_path);
    const key = sessionKey(first.source, id, workspace);
    const batch = rows.map(r => asMessage(key, r));
    const complete = () => {
      this.active.delete(id);
      if (!this.db || !this.enabled) return;
      const waiting = new Map(runner.pending[first.mode]
        .filter(m => m.sessionId === key && !runner.durable.has(m))
        .map(m => [m.id, m]));
      const confirmed = [];
      for (const [i, row] of rows.entries()) {
        const message = waiting.get(batch[i].id);
        if (message) this.volatile.set(message, row.turn_id);
        else confirmed.push(row.turn_id);
      }
      this.acknowledge(confirmed);
      this.schedule(confirmed.length ? 0 : 5000);
    };
    if (first.is_excluded || isExcludedWorkspacePath(first.workspace_path, pluginConfig.excludedWorkspaces)) {
      this.acknowledge(rows.map(r => r.turn_id));
      return 0;
    }
    // After a crash the downstream runner can already have persisted this batch.
    const pending = new Set((runner.pending?.[first.mode] || [])
      .filter(m => m.sessionId === key).map(m => m.id));
    this.active.add(id);
    try {
      const evidence = await this.engine.lifecycle.plan(batch, workspace, key, first.mode);
      const messages = evidence.filter(m => !pending.has(m.id));
      if (!messages.length || !this.enabled ||
          isExcludedWorkspacePath(workspace, this.engine.pluginConfig.excludedWorkspaces)) {
        complete();
        return 0;
      }
      runner.enqueue(key, messages, first.mode, {
        force: Boolean(first.force), onTurnDone: complete,
        onDispatchFailure: () => {
          this.active.delete(id);
          this.schedule();
        },
      });
      return messages.length;
    } catch (err) {
      this.active.delete(id);
      logger.warn('[dispatch] queue unavailable, retaining session references: ' + err.message);
      this.schedule();
      return 0;
    }
  }

  dispose() {
    clearTimeout(this.retry);
    this.active.clear();
  }
}
