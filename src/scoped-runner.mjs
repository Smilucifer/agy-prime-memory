import { AsyncLocalStorage } from 'node:async_hooks';
import { isExcludedWorkspacePath, resolveRealPathForMatch } from './config.mjs';
import { sessionKey, visibleRecord } from './memory-policy.mjs';
import { recordChoice } from './decisions.mjs';

// L2 scenes and L3 personas are shared files. Keep the scoped L1 rows in
// SQLite, but never feed them to shared synthesis (including manual refresh).
export function scopedPipeline(engine, MemoryRunner) {
  const { stores, mods } = engine;
  const context = new AsyncLocalStorage();
  const shared = r => visibleRecord(r, '', mods.validity);
  const excluded = m => m.pmWorkspace && isExcludedWorkspacePath(m.pmWorkspace, engine.pluginConfig.excludedWorkspaces);

  // The runtime normally allows global records as match candidates inside
  // a project. A model merge must not rewrite global or explicit user choices.
  const l1 = new Proxy(stores.l1, {
    get(store, key) {
      if (key === 'searchCandidates') return async (query, limit, family, workspace, opts) => {
        const rows = await store.searchCandidates(query, limit, family, workspace, opts);
        return rows.filter(r => !recordChoice(r) && visibleRecord(r, workspace, mods.validity) &&
          (family !== 'work' || !workspace || r.scope === 'workspace'));
      };
      if (key === 'appendNew') return async (records, opts) => {
        const slice = context.getStore();
        if (!slice) return store.appendNew(records, opts);
        const ordinary = [];
        const vectors = [];
        for (const [i, record] of records.entries()) {
          if (await engine.lifecycle.fromModel(record, slice)) {
            slice.managed.add(record.id);
          } else {
            ordinary.push(record);
            vectors.push(opts?.vectors?.[i]);
          }
        }
        if (ordinary.length) await store.appendNew(ordinary, { ...opts, vectors });
      };
      if (key === 'retire') return (ids, options) => {
        // A model-generated ID that was absorbed by the lifecycle is not
        // a stored replacement and must not retire unrelated L1 facts.
        if (context.getStore()?.managed.has(options?.by)) return 0;
        return store.retire(ids, options);
      };
      const value = store[key];
      return typeof value === 'function' ? value.bind(store) : value;
    },
  });

  class ScopedRunner extends MemoryRunner {
    durable = new WeakSet();

    async init() {
      await super.init();
      // Older pending.json files used a concatenated key. Split those
      // collisions before the startup retry groups rows into prompts.
      for (const bucket of Object.values(this.pending)) {
        const owners = new Map();
        for (const row of bucket) {
          if (row.pmWorkspace) row.pmWorkspace = resolveRealPathForMatch(row.pmWorkspace);
          if (!owners.has(row.sessionId)) owners.set(row.sessionId, new Set());
          owners.get(row.sessionId).add(row.pmWorkspace || '');
        }
        for (const row of bucket) {
          if (owners.get(row.sessionId).size > 1) {
            row.sessionId = sessionKey('legacy', row.sessionId, row.pmWorkspace || '');
          }
        }
      }
      if (!this.pendingDegraded) {
        for (const bucket of Object.values(this.pending)) {
          for (const row of bucket) this.durable.add(row);
        }
      }
    }

    async persistPending(noBufferCap) {
      await super.persistPending(noBufferCap);
      // MemoryRunner logs I/O failures and returns normally. Only accept a
      // buffered handoff after verifying the actual pending file.
      if (this.pendingDegraded) return;
      const waiting = Object.values(this.pending).flat().filter(m => m.sessionId.startsWith('ext:') && !this.durable.has(m));
      if (!waiting.length) return;
      const saved = await mods.pendingMod.loadPending(this.pendingFile, this.logger);
      if (saved.degraded) return;
      for (const [mode, bucket] of Object.entries(this.pending)) {
        const disk = new Map(saved.buckets[mode].map(m => [m.id, m]));
        for (const m of bucket) {
          const row = disk.get(m.id);
          if (row && row.sessionId === m.sessionId && row.pmWorkspace === m.pmWorkspace &&
              row.content === m.content && row.timestamp === m.timestamp) this.durable.add(m);
        }
      }
    }

    workspaceFor(session) {
      const slice = context.getStore();
      return slice?.session === session ? slice.workspace : undefined;
    }

    async runTurn(session, messages, mode, options) {
      try {
        // A workspace can be excluded after admission, even across a restart.
        const bucket = this.pending[mode];
        if (bucket.some(m => m.sessionId === session && excluded(m))) {
          this.pending[mode] = bucket.filter(m => m.sessionId !== session || !excluded(m));
          await this.persistPending();
        }
        if (messages.some(excluded)) return 0;
        const counts = { local: 0 };
        const written = await super.runTurn(session, messages, mode, { ...options, counts });
        return written + counts.local;
      } catch (err) {
        options?.onDispatchFailure?.();
        throw err;
      }
    }

    async extractSessionSlice(session, mode, cfg, threshold, options) {
      const messages = this.pending[mode].filter(m => m.sessionId === session);
      const workspace = messages[0]?.pmWorkspace || '';
      if (messages.some(m => (m.pmWorkspace || '') !== workspace)) {
        throw new Error('Refusing mixed-workspace extraction');
      }
      const slice = { session, workspace, messages, managed: new Set() };
      const records = await context.run(slice,
        () => super.extractSessionSlice(session, mode, cfg, threshold, options));
      // An idle retry can consume a previously volatile batch without
      // going through the original enqueue callback again.
      const remaining = new Set(this.pending[mode].map(m => m.id));
      engine.dispatch.consumed(messages.filter(m => !remaining.has(m.id)));
      const projected = records.filter(r => !slice.managed.has(r.id) && shared(r));
      if (options?.counts) options.counts.local += records.length - projected.length;
      return projected;
    }

    collectActiveFamilyRecords(family) {
      return super.collectActiveFamilyRecords(family).filter(shared);
    }
  }

  const projectionL1 = {
    list(opts) {
      const page = stores.l1.list(opts);
      return { ...page, items: page.items.filter(shared) };
    },
    all: () => stores.l1.all().filter(shared),
    invalidateRooms: () => stores.l1.invalidateRooms(),
  };
  return {
    ScopedRunner,
    extraction: { ...stores, l1 },
    projection: { ...stores, l1: projectionL1 },
  };
}
