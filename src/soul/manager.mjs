import fs from 'node:fs';
import {
  compileAnchorPrompt,
  compileBadgeMarkdown,
  compileClearSoulPrompt,
  compileFullSoulPrompt,
  compileReunionWhisper,
  computeSoulHash,
  evaluateReunion,
} from './compiler.mjs';
import { SoulMarket } from './market.mjs';
import { INHERIT_SENTINEL, SoulStore, normalizeWorkspacePath } from './store.mjs';

const COMPACT_TAIL_BYTES = 512 * 1024;

function extractAllWorkspacesFromPayload(payload, fallback = '') {
  const out = [];
  if (Array.isArray(payload?.workspacePaths)) {
    for (const wp of payload.workspacePaths) {
      if (typeof wp === 'string' && wp.trim()) out.push(wp.trim());
    }
  }
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) {
    out.push(payload.cwd.trim());
  }
  if (typeof fallback === 'string' && fallback.trim()) {
    out.push(fallback.trim());
  }
  return out;
}

function scanTranscriptForCompactMarker(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return '';
  try {
    if (!fs.existsSync(transcriptPath)) return '';
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile() || stat.size === 0) return '';
    const readSize = Math.min(stat.size, COMPACT_TAIL_BYTES);
    const fd = fs.openSync(transcriptPath, 'r');
    let text = '';
    try {
      const buf = Buffer.allocUnsafe(readSize);
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line) continue;
      if (!line.includes('COMPACT') && !line.includes('CHECKPOINT')) continue;
      try {
        const entry = JSON.parse(line);
        const typeStr = String(entry?.type || '');
        if (/COMPACT|CHECKPOINT/i.test(typeStr)) {
          return `${typeStr}:${entry.step_index ?? ''}:${entry.created_at ?? ''}`;
        }
      } catch {
        // ignore partial first line
      }
    }
  } catch {
    // fail-open
  }
  return '';
}

function buildInjectStep(systemMessage, badgeMarkdown, chatBadgeStyle) {
  if (!systemMessage || !systemMessage.trim()) return null;
  const msgObj = { systemMessage };
  if (chatBadgeStyle === 'inline_badge' && badgeMarkdown && badgeMarkdown.trim()) {
    msgObj.metadata = { user_markdown: badgeMarkdown };
  }
  return { systemMessage: msgObj };
}

export class SoulManager {
  constructor(getSoulConfig, dataDir, logger, { getExcludedWorkspaces } = {}) {
    this.getSoulConfig = getSoulConfig;
    this.getExcludedWorkspaces = typeof getExcludedWorkspaces === 'function' ? getExcludedWorkspaces : () => [];
    this.store = new SoulStore(dataDir);
    this.market = new SoulMarket(this.store);
    this.logger = logger;
    this.store.ensureDirs();
  }

  get cfg() {
    return this.getSoulConfig() || {};
  }

  isWorkspaceExcluded(paths) {
    const rawExcluded = this.getExcludedWorkspaces?.() || [];
    if (!Array.isArray(rawExcluded) || rawExcluded.length === 0) return false;
    const excludedNorms = rawExcluded.map((p) => normalizeWorkspacePath(p)).filter(Boolean);
    if (excludedNorms.length === 0) return false;

    const candidates = Array.isArray(paths) ? paths : [paths];
    for (const raw of candidates) {
      const norm = normalizeWorkspacePath(raw);
      if (!norm) continue;
      for (const ex of excludedNorms) {
        const prefix = ex.endsWith('/') ? ex : `${ex}/`;
        if (norm === ex || norm.startsWith(prefix)) return true;
      }
    }
    return false;
  }

  /**
   * Fail-open PreInvocation state machine for AI character personas.
   * Returns an injectStep object `{ systemMessage: { ... } }` or `null`.
   */
  handlePreInvocation(payload = {}) {
    try {
      const cfg = this.cfg;
      const convId = String(payload.conversationId || '').trim();
      if (!convId) return null;

      const invRaw = payload.invocationNum;
      const isNewUserTurn = typeof invRaw === 'number' ? invRaw === 0 : true;

      const runtime = this.store.readRuntime(convId);
      const chatBadgeStyle = cfg.chatBadgeStyle === 'inline_badge' ? 'inline_badge' : 'none';

      if (cfg.enabled === false) {
        if (runtime.active === true) {
          const nowIso = new Date().toISOString();
          const prompt = compileClearSoulPrompt({ reason: 'default' });
          const badge =
            chatBadgeStyle === 'inline_badge'
              ? compileBadgeMarkdown({ type: 'clear', resolved: null, reason: 'default' })
              : '';
          this.store.writeRuntime(convId, {
            ...runtime,
            conversationId: convId,
            hash: '',
            active: false,
            characterId: null,
            turnsSinceAnchor: 0,
            updatedAt: nowIso,
          });
          this.logger?.info?.(
            `[agy-prime-memory][soul] Cleared persona (disabled, conv=${convId.slice(0, 8)})`,
          );
          return buildInjectStep(prompt, badge, chatBadgeStyle);
        }
        return null;
      }

      const allWs = extractAllWorkspacesFromPayload(payload, runtime.workspacePath);
      const rawWs = allWs[0] || '';
      const normWs = normalizeWorkspacePath(rawWs);

      if (this.isWorkspaceExcluded(allWs)) return null;

      const bindings = this.store.readBindings();
      const resolved = this.store.resolveEffective({
        conversationId: convId,
        workspacePath: rawWs,
        workspacePaths: allWs,
        bindings,
      });

      // Subagent guard BEFORE recordActivity: skip unless explicitly bound at conversation scope or applyToSubagents === true
      if (payload.isSubagent === true && cfg.applyToSubagents !== true && !resolved.hasExplicitConvBinding) {
        return null;
      }

      if (resolved.transientError) {
        this.logger?.warn?.(
          `[agy-prime-memory][soul] Transient card read error (conv=${convId.slice(0, 8)}): ${resolved.warnings.join('; ')}`,
        );
        return null;
      }

      if (isNewUserTurn) {
        this.store.recordActivity({ conversationId: convId, workspacePath: rawWs });
      }

      const userName = cfg.userName?.trim() || '用户';
      const soulHash = computeSoulHash({
        active: resolved.active,
        charId: resolved.characterId,
        charName: resolved.character?.name || '',
        charTagline: resolved.character?.tagline || '',
        charBody: resolved.character?.body || '',
        pairNote: resolved.pairNote || '',
        userName,
      });

      const nowDate = new Date();
      const nowIso = nowDate.toISOString();
      const initialNumSteps =
        payload.initialNumSteps !== null &&
        payload.initialNumSteps !== undefined &&
        payload.initialNumSteps !== '' &&
        Number.isFinite(Number(payload.initialNumSteps))
          ? Number(payload.initialNumSteps)
          : Number.NaN;
      const nextStepCount = Number.isFinite(initialNumSteps) ? initialNumSteps : runtime.lastStepCount;
      const nextUserTurnCount = isNewUserTurn ? (runtime.userTurnCount || 0) + 1 : runtime.userTurnCount || 0;

      // Detect /compact via transcript marker or falling step count
      const compactMarker = isNewUserTurn ? scanTranscriptForCompactMarker(payload.transcriptPath) : '';
      const effectiveCompactMarker = compactMarker || runtime.lastCompactMarker || '';
      const compacted =
        Boolean(compactMarker && runtime.lastCompactMarker !== compactMarker && runtime.hash) ||
        (Number.isFinite(initialNumSteps) && runtime.lastStepCount > 0 && initialNumSteps < runtime.lastStepCount);

      const temporalAwareness = cfg.temporalAwareness !== false;
      const reunionGapMinutes = Number(cfg.reunionGapMinutes) || 240;

      const emitFull = (reason) => {
        const compiled = compileFullSoulPrompt(resolved, {
          userName,
          now: nowDate,
          lastInteractionAt: runtime.lastInteractionAt,
          temporalAwareness,
          reunionGapMinutes,
          reason,
        });
        const badge =
          chatBadgeStyle === 'inline_badge'
            ? compileBadgeMarkdown({ type: 'full', resolved, reason })
            : '';
        this.store.writeRuntime(convId, {
          ...runtime,
          conversationId: convId,
          workspacePath: normWs,
          hash: soulHash,
          active: true,
          characterId: resolved.characterId,
          userTurnCount: nextUserTurnCount,
          turnsSinceAnchor: 0,
          lastStepCount: nextStepCount,
          lastReanchorToken: resolved.reanchorToken,
          lastCompactMarker: effectiveCompactMarker,
          lastInteractionAt: nowIso,
          updatedAt: nowIso,
        });
        this.logger?.info?.(
          `[agy-prime-memory][soul] Injected full persona "${resolved.character?.name}" (${reason}, ~${compiled.estimatedTokens} tok, conv=${convId.slice(0, 8)})`,
        );
        return buildInjectStep(compiled.prompt, badge, chatBadgeStyle);
      };

      const emitClear = () => {
        const clearReason = resolved.paused ? 'paused' : 'default';
        const prompt = compileClearSoulPrompt({ reason: clearReason });
        const badge =
          chatBadgeStyle === 'inline_badge'
            ? compileBadgeMarkdown({ type: 'clear', resolved, reason: clearReason })
            : '';
        this.store.writeRuntime(convId, {
          ...runtime,
          conversationId: convId,
          workspacePath: normWs,
          hash: '',
          active: false,
          characterId: null,
          userTurnCount: nextUserTurnCount,
          turnsSinceAnchor: 0,
          lastStepCount: nextStepCount,
          lastReanchorToken: resolved.reanchorToken,
          lastCompactMarker: effectiveCompactMarker,
          lastInteractionAt: nowIso,
          updatedAt: nowIso,
        });
        this.logger?.info?.(
          `[agy-prime-memory][soul] Cleared persona (${clearReason}, conv=${convId.slice(0, 8)})`,
        );
        return buildInjectStep(prompt, badge, chatBadgeStyle);
      };

      // P1: Manual re-anchor or /compact recovery
      const forceReanchor = resolved.reanchorToken > (runtime.lastReanchorToken || 0);
      const compactRecover = compacted && cfg.reinjectOnCompact !== false;
      if (forceReanchor || compactRecover) {
        if (resolved.active) {
          const switched = runtime.active && resolved.characterId !== runtime.characterId;
          const reason = forceReanchor ? (switched ? 'switch' : 'reanchor') : 'compact';
          return emitFull(reason);
        }
        if (runtime.active) return emitClear();
        if (
          resolved.reanchorToken !== runtime.lastReanchorToken ||
          effectiveCompactMarker !== runtime.lastCompactMarker
        ) {
          this.store.writeRuntime(convId, {
            ...runtime,
            conversationId: convId,
            workspacePath: normWs,
            lastStepCount: nextStepCount,
            lastReanchorToken: resolved.reanchorToken,
            lastCompactMarker: effectiveCompactMarker,
            updatedAt: nowIso,
          });
        }
        return null;
      }

      // P2: Configuration fingerprint changed (activation, switch, edit, pause, or removal)
      if (soulHash !== runtime.hash) {
        if (resolved.active) return emitFull(runtime.active ? 'switch' : 'init');
        if (runtime.active) return emitClear();
        return null;
      }

      // P3: Steady state — same-turn tool loop MUST return null with ZERO disk write
      if (!isNewUserTurn) {
        return null;
      }
      if (!resolved.active) {
        if (resolved.paused && !runtime.active) {
          this.store.writeRuntime(convId, {
            ...runtime,
            conversationId: convId,
            workspacePath: normWs,
            userTurnCount: nextUserTurnCount,
            lastStepCount: nextStepCount,
            lastReanchorToken: resolved.reanchorToken,
            lastCompactMarker: effectiveCompactMarker,
            lastInteractionAt: nowIso,
            updatedAt: nowIso,
          });
        }
        return null;
      }

      const nextTurnsSinceAnchor = (runtime.turnsSinceAnchor || 0) + 1;
      const anchorInterval = Number(cfg.periodicAnchorTurns) || 0;
      const anchorTriggered = anchorInterval > 0 && nextTurnsSinceAnchor >= anchorInterval;

      const reunionInfo = temporalAwareness
        ? evaluateReunion({
            now: nowDate,
            lastInteractionAt: runtime.lastInteractionAt,
            reunionGapMinutes,
          })
        : { isReunion: false };

      const reunionWhisper = reunionInfo.isReunion
        ? compileReunionWhisper({
            now: nowDate,
            lastInteractionAt: runtime.lastInteractionAt,
            reunionGapMinutes,
          })
        : '';

      let prompt = '';
      let badge = '';
      let finalTurnsSinceAnchor = nextTurnsSinceAnchor;

      if (anchorTriggered) {
        prompt = compileAnchorPrompt(resolved, { reunionWhisper, userName });
        if (chatBadgeStyle === 'inline_badge') {
          badge = compileBadgeMarkdown({ type: 'anchor', resolved });
        }
        finalTurnsSinceAnchor = 0;
      } else if (reunionWhisper) {
        prompt = reunionWhisper;
        if (chatBadgeStyle === 'inline_badge') {
          badge = compileBadgeMarkdown({ type: 'reunion', resolved });
        }
      }

      this.store.writeRuntime(convId, {
        ...runtime,
        conversationId: convId,
        workspacePath: normWs,
        hash: soulHash,
        active: true,
        characterId: resolved.characterId,
        userTurnCount: nextUserTurnCount,
        turnsSinceAnchor: finalTurnsSinceAnchor,
        lastStepCount: nextStepCount,
        lastReanchorToken: resolved.reanchorToken,
        lastCompactMarker: effectiveCompactMarker,
        lastInteractionAt: nowIso,
        updatedAt: nowIso,
      });

      return prompt ? buildInjectStep(prompt, badge, chatBadgeStyle) : null;
    } catch (err) {
      this.logger?.warn?.(`[agy-prime-memory][soul] PreInvocation fail-open: ${err.message}`);
      return null;
    }
  }

  // ── Workbench & MCP APIs ───────────────────────────────────────────────

  previewPrompt({ conversationId = '', workspacePath = '' } = {}) {
    const cfg = this.cfg;
    if (this.isWorkspaceExcluded([workspacePath])) {
      return {
        enabled: cfg.enabled !== false,
        excluded: true,
        active: false,
        paused: false,
        source: 'excluded',
        characterId: null,
        characterName: '',
        warnings: ['当前工作区在 excludedWorkspaces 排除列表中，Hook 将自动跳过'],
        prompt: '',
        charCount: 0,
        estimatedTokens: 0,
        tokenLevel: 'green',
      };
    }
    const resolved = this.store.resolveEffective({ conversationId, workspacePath });
    const userName = cfg.userName?.trim() || '用户';
    const compiled = compileFullSoulPrompt(resolved, {
      userName,
      temporalAwareness: cfg.temporalAwareness !== false,
      reunionGapMinutes: Number(cfg.reunionGapMinutes) || 240,
      reason: 'init',
    });
    return {
      enabled: cfg.enabled !== false,
      excluded: false,
      active: resolved.active,
      paused: resolved.paused,
      source: resolved.source,
      characterId: resolved.characterId,
      characterName: resolved.character?.name || '',
      warnings: resolved.warnings,
      prompt: compiled.prompt,
      charCount: compiled.charCount,
      estimatedTokens: compiled.estimatedTokens,
      tokenLevel: compiled.tokenLevel,
    };
  }

  getDashboardState({ conversationId = '', workspacePath = '' } = {}) {
    const cards = this.store.listCards().map((c) => ({
      id: c.id,
      name: c.name,
      tagline: c.tagline,
      anchor: c.anchor,
      category: c.category,
      tags: c.tags,
      author: c.author,
      version: c.version,
      sourceUrl: c.sourceUrl,
      updatedAt: c.updatedAt,
      hasPairNote: Boolean(this.store.getPairNote(c.id)),
      bodyLength: c.body.length,
    }));
    const bindings = this.store.readBindings();
    const preview = this.previewPrompt({ conversationId, workspacePath });
    return {
      dataDir: this.store.dataDir,
      config: { ...this.cfg },
      cards,
      bindings,
      preview,
    };
  }

  getCardDetail(id) {
    const card = this.store.getCard(id);
    if (!card) throw new Error(`角色卡不存在: ${id}`);
    return {
      card,
      pairNote: this.store.getPairNote(id),
    };
  }

  saveCard(input, opts = {}) {
    return this.store.saveCard(input, { backup: true, ...opts });
  }

  deleteCard(id) {
    return this.store.deleteCard(id);
  }

  setBinding(args) {
    const bindings = this.store.setBinding(args);
    const preview = this.previewPrompt({
      conversationId: args?.conversationId || '',
      workspacePath: args?.workspacePath || '',
    });
    return { bindings, preview };
  }

  async getMarketCatalog(args) {
    return this.market.fetchCatalog(args);
  }

  async getMarketDetail(args) {
    return this.market.fetchCardDetail(args);
  }

  async adoptMarketCard({ cardId, lang, customUrl, overrideId, bindScope, workspacePath, conversationId } = {}) {
    const saved = await this.market.adoptCard({ cardId, lang, customUrl, overrideId });
    let bindings = this.store.readBindings();
    if (bindScope && ['global', 'workspace', 'conversation'].includes(bindScope)) {
      bindings = this.store.setBinding({
        scope: bindScope,
        workspacePath,
        conversationId,
        characterId: saved.card.id,
      });
    }
    return { ...saved, bindings };
  }

  controlFromAgent({ action = 'status', scope = 'global', cardId, workspacePath = '', conversationId = '' } = {}) {
    if (action === 'list') {
      return {
        cards: this.store.listCards().map((c) => ({
          id: c.id,
          name: c.name,
          tagline: c.tagline,
          category: c.category,
        })),
        bindings: this.store.readBindings(),
      };
    }
    if (action === 'status') {
      const preview = this.previewPrompt({ conversationId, workspacePath });
      return {
        enabled: preview.enabled,
        excluded: preview.excluded,
        active: preview.active,
        paused: preview.paused,
        source: preview.source,
        characterId: preview.characterId,
        characterName: preview.characterName,
        charCount: preview.charCount,
        estimatedTokens: preview.estimatedTokens,
        tokenLevel: preview.tokenLevel,
        warnings: preview.warnings,
      };
    }
    if (action === 'switch') {
      if (cardId === undefined) {
        throw new Error('switch 操作必须提供 cardId（传 "none" 表示无卡原版）');
      }
      const target = cardId === 'none' || cardId === null || cardId === '' ? null : cardId;
      return this.setBinding({ scope, workspacePath, conversationId, characterId: target });
    }
    if (action === 'inherit') {
      return this.setBinding({ scope, workspacePath, conversationId, characterId: INHERIT_SENTINEL });
    }
    const trimmedConvId = String(conversationId || '').trim();
    if (action === 'pause') {
      if (!trimmedConvId) {
        return this.setBinding({ scope: 'global', workspacePath, paused: true });
      }
      return this.setBinding({ scope: 'conversation', conversationId: trimmedConvId, workspacePath, paused: true });
    }
    if (action === 'resume') {
      if (!trimmedConvId) {
        return this.setBinding({ scope: 'global', workspacePath, paused: false });
      }
      return this.setBinding({ scope: 'conversation', conversationId: trimmedConvId, workspacePath, paused: false });
    }
    if (action === 'reanchor') {
      if (!trimmedConvId) throw new Error('重锚人设需要提供 conversationId');
      return this.setBinding({ scope: 'conversation', conversationId: trimmedConvId, workspacePath, reanchor: true });
    }
    throw new Error(`未知 action: ${action}`);
  }
}
