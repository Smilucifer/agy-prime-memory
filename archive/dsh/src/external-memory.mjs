import crypto from 'node:crypto';

export const EXTERNAL_SOURCE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
export const EXTERNAL_RECALL_POLICIES = new Set(['default', 'search_only']);
export const DEFAULT_VALID_HALLS = new Set([
  'work',
  'relationships',
  'learning',
  'creative',
  'home',
  'health',
  'finance',
  'journey',
  'general',
]);

export const CONTEXT_ENVELOPE_TAG_RE =
  /<(\s*(?:(?:\/\s*)?(?:relevant-memories|user-persona|scene-navigation|memory-tools-guide|agy_soul|agy_soul_clear|agy_soul_anchor|soul_protocol|character_persona|relationship_notes|context_time|system_message|system-message|user_request|user_rules|user_information|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)(?=[\s/>])[^<>]*|\/\s*domain\s*|domain(?=\s)[^<>]*(?<=\s)family\s*=[^<>]*))>/gi;

export class ExternalMemoryError extends Error {
  constructor(statusCode, code, message) {
    super(message || code);
    this.name = 'ExternalMemoryError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function computeExternalExtKey(sourceId, externalKey) {
  return crypto.createHash('sha1').update(`${sourceId}\0${externalKey}`, 'utf8').digest('hex');
}

export function sanitizeContextTags(text) {
  return String(text || '').replace(CONTEXT_ENVELOPE_TAG_RE, '&lt;$1&gt;');
}

export function fallbackRedactSecrets(text) {
  if (!text) return '';
  return String(text)
    .replace(
      /-----BEGIN ((?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED) )?PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----[\s\S]*?(?:-----END \1-----|$)/gi,
      '[REDACTED:PRIVATE_KEY]',
    )
    .replace(
      /(^|[^A-Za-z0-9_-])(Bearer|Basic)\s+["']?[A-Za-z0-9._~+/=-]{16,}(?![A-Za-z0-9._~+/=-])/gi,
      '$1$2 [REDACTED:AUTH_TOKEN]',
    )
    .replace(/\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{16,}\b/g, '[REDACTED:AUTH_TOKEN]')
    .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}[A-Za-z0-9]\b/g, '[REDACTED:API_KEY]')
    .replace(/\bsk_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED:API_KEY]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED:API_KEY]')
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[REDACTED:API_KEY]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{16,}[A-Za-z0-9]\b/g, '[REDACTED:API_KEY]')
    .replace(/\b(?:(?:sk|rk)_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{16,})\b/g, '[REDACTED:API_KEY]')
    .replace(/\bglpat-[A-Za-z0-9_-]{16,}[A-Za-z0-9]\b/g, '[REDACTED:API_KEY]')
    .replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED:API_KEY]')
    .replace(/\bnpm_[A-Za-z0-9]{36}\b/g, '[REDACTED:API_KEY]')
    .replace(
      /(?<![A-Z0-9._%+-])[A-Z0-9._%+-]{1,64}@[A-Z0-9](?:[A-Z0-9.-]{0,251}[A-Z0-9])?\.[A-Z]{2,63}(?![A-Z0-9-]|\.[A-Z0-9])/gi,
      '[REDACTED:EMAIL]',
    );
}

export class ExternalMemoryService {
  constructor(engine) {
    this.engine = engine;
    this._extKeyLocks = new Map();
  }

  async _withExtKeyLock(extKey, fn) {
    const prev = this._extKeyLocks.get(extKey) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    this._extKeyLocks.set(extKey, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this._extKeyLocks.get(extKey) === tail) {
        this._extKeyLocks.delete(extKey);
      }
    }
  }

  _validHallSet() {
    const catalog = this.engine.mods?.typesMod?.WING_CATALOG;
    const fallback = this.engine.mods?.typesMod?.WING_FALLBACK || 'general';
    if (Array.isArray(catalog) && catalog.length > 0) {
      const set = new Set(catalog.map((x) => x.id));
      set.add(fallback);
      return set;
    }
    return DEFAULT_VALID_HALLS;
  }

  _redactExternalText(text) {
    const redactFn = this.engine.mods?.redactMod?.redactSecrets;
    if (typeof redactFn === 'function') {
      try {
        const res = redactFn(text);
        if (typeof res?.text === 'string') return res.text;
      } catch (err) {
        this.engine.logger?.warn?.(`[agy-prime-memory] redactSecrets failed, using fallback: ${err.message}`);
      }
    }
    return fallbackRedactSecrets(text);
  }

  _validateSourceAndKey(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new ExternalMemoryError(400, 'invalid_payload', 'Request body must be a JSON object');
    }
    if (typeof payload.source_id !== 'string' || !EXTERNAL_SOURCE_ID_RE.test(payload.source_id)) {
      throw new ExternalMemoryError(
        400,
        'invalid_source_id',
        'source_id is required and must match ^[a-z0-9][a-z0-9._-]{0,31}$',
      );
    }
    if (typeof payload.external_key !== 'string') {
      throw new ExternalMemoryError(400, 'invalid_external_key', 'external_key must be a string');
    }
    const externalKey = payload.external_key.trim();
    if (externalKey.length < 1 || externalKey.length > 256) {
      throw new ExternalMemoryError(
        400,
        'invalid_external_key',
        'external_key must be 1..256 characters after trimming',
      );
    }
    return {
      sourceId: payload.source_id,
      externalKey,
      extKey: computeExternalExtKey(payload.source_id, externalKey),
    };
  }

  _validateExternalUpsert(payload) {
    const { sourceId, externalKey, extKey } = this._validateSourceAndKey(payload);

    if (typeof payload.content !== 'string') {
      throw new ExternalMemoryError(400, 'invalid_content', 'content must be a string');
    }
    const rawContent = payload.content.trim();
    if (rawContent.length < 1 || rawContent.length > 4000) {
      throw new ExternalMemoryError(
        400,
        'invalid_content',
        'content must be 1..4000 characters after trimming',
      );
    }

    const { isKnownType } = this.engine.mods.memTypesMod;
    let resolvedType = 'episodic';
    if (payload.type !== undefined) {
      if (typeof payload.type !== 'string' || !payload.type.trim()) {
        throw new ExternalMemoryError(400, 'invalid_type', 'type must be a non-empty string');
      }
      resolvedType = payload.type.trim();
    }
    if (resolvedType.toLowerCase() === 'instruction') {
      throw new ExternalMemoryError(
        400,
        'forbidden_type',
        'type "instruction" is not allowed via external memory API',
      );
    }
    if (!isKnownType(resolvedType)) {
      throw new ExternalMemoryError(400, 'invalid_type', `Unsupported memory type: ${resolvedType}`);
    }

    const validHalls = this._validHallSet();
    let resolvedHall = 'general';
    if (payload.hall !== undefined) {
      if (typeof payload.hall !== 'string' || !validHalls.has(payload.hall.trim())) {
        throw new ExternalMemoryError(400, 'invalid_hall', `Unsupported hall: ${String(payload.hall)}`);
      }
      resolvedHall = payload.hall.trim();
    }

    let resolvedSceneName = sourceId;
    if (payload.scene_name !== undefined) {
      if (typeof payload.scene_name !== 'string') {
        throw new ExternalMemoryError(400, 'invalid_scene_name', 'scene_name must be a string');
      }
      const redactedScene = this._redactExternalText(payload.scene_name);
      const cleanScene = sanitizeContextTags(
        redactedScene
          .replace(/[\r\n\t]/g, ' ')
          .replace(/[\x00-\x1f\x7f]/g, '')
          .replace(/[\[\]]/g, ''),
      ).trim();
      if (cleanScene.length > 128) {
        throw new ExternalMemoryError(
          400,
          'invalid_scene_name',
          'scene_name must be at most 128 characters',
        );
      }
      if (cleanScene.length > 0) {
        resolvedSceneName = cleanScene;
      }
    }

    let resolvedPriority = 60;
    if (payload.priority !== undefined) {
      if (
        typeof payload.priority !== 'number' ||
        !Number.isInteger(payload.priority) ||
        payload.priority < 1 ||
        payload.priority > 100
      ) {
        throw new ExternalMemoryError(400, 'invalid_priority', 'priority must be an integer in 1..100');
      }
      resolvedPriority = payload.priority;
    }

    let resolvedRecallPolicy = 'default';
    if (payload.recall_policy !== undefined) {
      if (typeof payload.recall_policy !== 'string' || !EXTERNAL_RECALL_POLICIES.has(payload.recall_policy)) {
        throw new ExternalMemoryError(
          400,
          'invalid_recall_policy',
          'recall_policy must be "default" or "search_only"',
        );
      }
      resolvedRecallPolicy = payload.recall_policy;
    }

    const resolvedTags = [];
    if (payload.tags !== undefined) {
      if (!Array.isArray(payload.tags) || payload.tags.length > 10) {
        throw new ExternalMemoryError(400, 'invalid_tags', 'tags must be an array of at most 10 strings');
      }
      const seenTags = new Set();
      for (const rawTag of payload.tags) {
        if (typeof rawTag !== 'string') {
          throw new ExternalMemoryError(400, 'invalid_tags', 'each tag must be a string');
        }
        const redactedTag = this._redactExternalText(rawTag);
        const tag = sanitizeContextTags(
          redactedTag
            .replace(/[\r\n\t]/g, ' ')
            .replace(/[\x00-\x1f\x7f]/g, ''),
        ).trim();
        if (tag.length < 1 || tag.length > 32) {
          throw new ExternalMemoryError(400, 'invalid_tags', 'each tag must be 1..32 characters');
        }
        if (!seenTags.has(tag)) {
          seenTags.add(tag);
          resolvedTags.push(tag);
        }
      }
    }

    const redacted = this._redactExternalText(rawContent);
    const cleanContent = sanitizeContextTags(redacted).trim();
    if (!cleanContent) {
      throw new ExternalMemoryError(400, 'invalid_content', 'content is empty after sanitization');
    }

    return {
      sourceId,
      externalKey,
      extKey,
      cleanContent,
      resolvedType,
      resolvedHall,
      resolvedSceneName,
      resolvedPriority,
      resolvedRecallPolicy,
      resolvedTags,
    };
  }

  async upsert(payload = {}) {
    if (!this.engine.ready || !this.engine.stores?.l1) {
      throw new ExternalMemoryError(503, 'engine_not_ready', 'Memory engine is not ready');
    }
    const validated = this._validateExternalUpsert(payload);
    const {
      sourceId,
      extKey,
      cleanContent,
      resolvedType,
      resolvedHall,
      resolvedSceneName,
      resolvedPriority,
      resolvedRecallPolicy,
      resolvedTags,
    } = validated;
    const { familyOf } = this.engine.mods.memTypesMod;
    const { isRetired, stripSupersedeMarker, SUPERSEDE_METADATA_KEY } = this.engine.mods.supersedeMod;
    const family = familyOf(resolvedType);

    return this._withExtKeyLock(extKey, async () => {
      const l1 = this.engine.stores.l1;
      const existingId = l1.findIdByExtKey(extKey);

      if (existingId) {
        const existing = l1.getByIds([existingId])[0];
        if (existing) {
          if (
            existing.metadata?.origin !== 'external-http' ||
            existing.metadata?.externalSource !== sourceId
          ) {
            throw new ExternalMemoryError(
              409,
              'external_origin_mismatch',
              `Record ${existing.id} does not belong to external-http source "${sourceId}"`,
            );
          }
          const wasRetired = isRetired(existing);
          const baseMeta = stripSupersedeMarker(existing.metadata);
          const nextMetadata = {
            ...baseMeta,
            temporal: baseMeta.temporal || { st: 't', vf: null, vt: null },
            hall: resolvedHall,
            origin: 'external-http',
            externalSource: sourceId,
            recallPolicy: resolvedRecallPolicy,
          };
          if (resolvedTags.length > 0) {
            nextMetadata.tags = resolvedTags;
          } else {
            delete nextMetadata.tags;
          }
          if (SUPERSEDE_METADATA_KEY) {
            delete nextMetadata[SUPERSEDE_METADATA_KEY];
          }

          const now = Date.now();
          const updatedRecord = {
            ...existing,
            id: existing.id,
            name: existing.name,
            extKey,
            content: cleanContent,
            type: resolvedType,
            family,
            priority: resolvedPriority,
            scene_name: resolvedSceneName,
            createdAt: existing.createdAt || now,
            updatedAt: now,
            timestamps:
              Array.isArray(existing.timestamps) && existing.timestamps.length > 0
                ? [...existing.timestamps, now].slice(-20)
                : [now],
            version: (existing.version ?? 0) + 1,
            metadata: nextMetadata,
          };

          await l1.reviseInPlace(updatedRecord);

          const persisted = l1.getByIds([existing.id])[0];
          if (!persisted || persisted.version !== updatedRecord.version || isRetired(persisted)) {
            throw new ExternalMemoryError(
              500,
              'storage_write_failed',
              `Failed to verify persisted update for record ${existing.id}`,
            );
          }

          l1.invalidateRooms?.();

          if (wasRetired) {
            this.engine.mods.retireJournalMod?.appendRestoreJournal?.(
              this.engine.dataDir,
              [existing.id],
              this.engine.logger,
            );
            this.engine.db?.graphStore?.markSourcesRetired?.([existing.id]);
          }

          const action = wasRetired ? 'restored' : 'updated';
          this.engine.logger?.info?.(
            `[agy-prime-memory] external upsert action=${action} source=${sourceId} id=${existing.id}`,
          );
          return {
            ok: true,
            action,
            id: existing.id,
            ext_key: extKey,
          };
        }
      }

      const now = Date.now();
      const record = {
        id: `mem_${now}_${crypto.randomBytes(3).toString('hex')}`,
        content: cleanContent,
        type: resolvedType,
        priority: resolvedPriority,
        scene_name: resolvedSceneName,
        timestamps: [now],
        createdAt: now,
        updatedAt: now,
        version: 0,
        family,
        extKey,
        metadata: {
          temporal: { st: 't', vf: null, vt: null },
          hall: resolvedHall,
          origin: 'external-http',
          externalSource: sourceId,
          recallPolicy: resolvedRecallPolicy,
          ...(resolvedTags.length > 0 ? { tags: resolvedTags } : {}),
        },
      };
      await l1.appendNew([record]);

      const persisted = l1.getByIds([record.id])[0];
      if (!persisted) {
        const conflictingId = l1.findIdByExtKey(extKey);
        if (conflictingId) {
          throw new ExternalMemoryError(
            409,
            'conflict',
            `External key already persisted under record ${conflictingId}`,
          );
        }
        throw new ExternalMemoryError(
          500,
          'storage_write_failed',
          `Failed to verify newly persisted record ${record.id}`,
        );
      }

      l1.invalidateRooms?.();

      this.engine.logger?.info?.(
        `[agy-prime-memory] external upsert action=created source=${sourceId} id=${record.id}`,
      );
      return { ok: true, action: 'created', id: record.id, ext_key: extKey };
    });
  }

  async retire(payload = {}) {
    if (!this.engine.ready || !this.engine.stores?.l1) {
      throw new ExternalMemoryError(503, 'engine_not_ready', 'Memory engine is not ready');
    }
    if (
      payload &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      Object.prototype.hasOwnProperty.call(payload, 'id')
    ) {
      throw new ExternalMemoryError(
        400,
        'raw_id_not_supported',
        'retire requires source_id and external_key; raw id is not accepted',
      );
    }
    const { sourceId, extKey } = this._validateSourceAndKey(payload);
    const { isRetired } = this.engine.mods.supersedeMod;

    return this._withExtKeyLock(extKey, async () => {
      const l1 = this.engine.stores.l1;
      const existingId = l1.findIdByExtKey(extKey);
      if (!existingId) {
        return { ok: true, action: 'noop', id: null, ext_key: extKey };
      }
      const existing = l1.getByIds([existingId])[0];
      if (!existing) {
        return { ok: true, action: 'noop', id: null, ext_key: extKey };
      }
      if (
        existing.metadata?.origin !== 'external-http' ||
        existing.metadata?.externalSource !== sourceId
      ) {
        throw new ExternalMemoryError(
          409,
          'external_origin_mismatch',
          `Record ${existing.id} does not belong to external-http source "${sourceId}"`,
        );
      }
      if (isRetired(existing)) {
        return { ok: true, action: 'noop', id: existing.id, ext_key: extKey };
      }
      const retired = l1.retire([existing.id], {
        at: new Date().toISOString(),
        reason: 'manual',
      });
      const action = retired > 0 ? 'retired' : 'noop';
      if (retired > 0) {
        l1.invalidateRooms?.();
      }
      this.engine.logger?.info?.(
        `[agy-prime-memory] external retire action=${action} source=${sourceId} id=${existing.id}`,
      );
      return { ok: true, action, id: existing.id, ext_key: extKey };
    });
  }
}
