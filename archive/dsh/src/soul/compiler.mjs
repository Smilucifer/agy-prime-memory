import crypto from 'node:crypto';

const CJK_REGEX = /[\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/g;
const WEEKDAYS_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const CONTROL_TAG_REGEX =
  /<\/?(?:agy_soul|agy_soul_clear|agy_soul_anchor|soul_protocol|character_persona|relationship_notes|context_time|transition|SYSTEM_MESSAGE|user-persona|relevant-memories)\b[^>]*>/gi;

export function sanitizePromptContent(text) {
  if (typeof text !== 'string' || !text) return '';
  return text.replace(CONTROL_TAG_REGEX, (tag) => tag.replace(/</g, '&lt;').replace(/>/g, '&gt;'));
}

export function applyMacros(text, { charName = 'Assistant', userName = '用户' } = {}) {
  if (typeof text !== 'string' || !text) return '';
  const cName = String(charName || 'Assistant').trim() || 'Assistant';
  const uName = String(userName || '用户').trim() || '用户';
  return text
    .replace(/\{\{\s*char\s*\}\}/gi, () => cName)
    .replace(/\{\{\s*user\s*\}\}/gi, () => uName);
}

export function estimateTokens(text) {
  if (typeof text !== 'string' || !text.length) return 0;
  const matches = text.match(CJK_REGEX);
  const cjk = matches ? matches.length : 0;
  const nonCjk = text.length - cjk;
  return Math.ceil(cjk * 0.65 + nonCjk / 3.8);
}

export function classifyTokenBudget(tokens) {
  const n = Number(tokens) || 0;
  if (n < 1500) return 'green';
  if (n <= 3500) return 'yellow';
  return 'orange';
}

function escapeXmlAttr(value) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .trim();
}

function stripMarkdownForAnchor(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[^\n]*\n?/g, ' '))
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function softCapText(text, maxLen) {
  if (typeof text !== 'string' || text.length <= maxLen) return text || '';
  if (maxLen <= 1) return '…';
  const limit = maxLen - 1;
  const candidate = text.slice(0, limit);
  const minBreak = Math.floor(limit * 0.7);
  let cutAt = -1;
  for (let i = candidate.length - 1; i >= minBreak; i -= 1) {
    const ch = candidate[i];
    if ('。！？；.!?;'.includes(ch)) {
      cutAt = i + 1;
      break;
    }
    if (cutAt < 0 && (ch === ' ' || ch === '，' || ch === ',')) cutAt = i;
  }
  const trimmed = (cutAt > 0 ? candidate.slice(0, cutAt) : candidate).trimEnd();
  return `${trimmed}…`;
}

function getTimePeriod(hour) {
  const h = ((Math.floor(Number(hour) || 0) % 24) + 24) % 24;
  if (h < 5) return 'late night';
  if (h < 8) return 'early morning';
  if (h < 12) return 'morning';
  if (h < 14) return 'noon';
  if (h < 18) return 'afternoon';
  if (h < 20) return 'evening';
  return 'night';
}

function formatLocalTime(now = new Date()) {
  const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const yyyy = String(d.getFullYear()).padStart(4, '0');
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mo}-${dd} ${WEEKDAYS_EN[d.getDay()]} ${hh}:${mm} (${getTimePeriod(d.getHours())})`;
}

function formatGapEn(gapMinutes) {
  const mins = Math.floor(gapMinutes);
  if (mins < 60) return `~${mins} min`;
  if (mins < 24 * 60) {
    const h = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem < 10 ? `~${h} ${h === 1 ? 'hour' : 'hours'}` : `~${h} ${h === 1 ? 'hour' : 'hours'} ${rem} min`;
  }
  const days = Math.floor(mins / (24 * 60));
  return `~${days} ${days === 1 ? 'day' : 'days'}`;
}

export function evaluateReunion({ now = new Date(), lastInteractionAt = null, reunionGapMinutes = 240 } = {}) {
  if (!lastInteractionAt) return { isReunion: false, gapMinutes: 0, crossedDay: false, gapLabel: '' };
  const nowDate = now instanceof Date ? now : new Date(now);
  const lastDate = new Date(lastInteractionAt);
  if (Number.isNaN(nowDate.getTime()) || Number.isNaN(lastDate.getTime())) {
    return { isReunion: false, gapMinutes: 0, crossedDay: false, gapLabel: '' };
  }
  const diffMs = nowDate.getTime() - lastDate.getTime();
  if (diffMs <= 0) return { isReunion: false, gapMinutes: 0, crossedDay: false, gapLabel: '' };
  const gapMinutes = Math.floor(diffMs / 60000);
  const crossedDay =
    nowDate.getFullYear() !== lastDate.getFullYear() ||
    nowDate.getMonth() !== lastDate.getMonth() ||
    nowDate.getDate() !== lastDate.getDate();
  const threshold = Number.isFinite(Number(reunionGapMinutes)) && Number(reunionGapMinutes) > 0 ? Number(reunionGapMinutes) : 240;
  const isReunion = gapMinutes >= threshold || (crossedDay && gapMinutes >= 120);
  return { isReunion, gapMinutes, crossedDay, gapLabel: formatGapEn(gapMinutes) };
}

export function buildContextTimeBlock({ now = new Date(), lastInteractionAt = null, reunionGapMinutes = 240 } = {}) {
  const timeStr = formatLocalTime(now);
  const reunion = evaluateReunion({ now, lastInteractionAt, reunionGapMinutes });
  if (reunion.isReunion && reunion.gapLabel) {
    return `<context_time>Local time: ${timeStr}; ${reunion.gapLabel} since last interaction${reunion.crossedDay ? ' (crossed day)' : ''}. Let time awareness and the gap color your tone only when natural; never announce timestamps mechanically.</context_time>`;
  }
  return `<context_time>Local time: ${timeStr}. Let time awareness color your tone only when natural; never announce the clock mechanically.</context_time>`;
}

export function compileReunionWhisper({ now = new Date(), lastInteractionAt = null, reunionGapMinutes = 240 } = {}) {
  const reunion = evaluateReunion({ now, lastInteractionAt, reunionGapMinutes });
  if (!reunion.isReunion) return '';
  const timeStr = formatLocalTime(now);
  const crossNote = reunion.crossedDay ? ' (crossed day)' : '';
  const cue =
    reunion.gapMinutes >= 48 * 60
      ? 'It has been several days—if the moment fits, acknowledge the reunion briefly in character without announcing exact timestamps.'
      : reunion.crossedDay || reunion.gapMinutes >= 12 * 60
        ? 'A new day has passed—if the moment fits, acknowledge the gap lightly in character without announcing exact timestamps.'
        : 'If the moment fits, reflect the pause lightly in character without announcing exact timestamps.';
  return `<context_time>Local time: ${timeStr}; ${reunion.gapLabel} since last interaction${crossNote}. ${cue}</context_time>`;
}

/**
 * Deterministic fingerprint for steady-state KV Cache protection.
 * Intentionally excludes timestamps, turn counts, and temporal context.
 */
export function computeSoulHash({ active, charId, charName, charBody, charTagline, pairNote, userName }) {
  if (!active || !charId) return '';
  const canonical = {
    protocolVersion: 1,
    charId,
    charName: String(charName ?? ''),
    charTagline: String(charTagline ?? ''),
    charBody: String(charBody ?? ''),
    pairNote: String(pairNote ?? ''),
    userName: String(userName ?? ''),
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function buildTransitionBlock(reason) {
  if (reason === 'switch') {
    return `<transition reason="switch">Persona updated mid-conversation. Immediately drop any previous persona's voice, habits and forms of address from earlier turns and follow the current card without explaining the switch.</transition>`;
  }
  if (reason === 'compact') {
    return `<transition reason="compact">Conversation history was just compacted. Resume seamlessly from the current topic without re-introducing yourself or starting over.</transition>`;
  }
  if (reason === 'reanchor') {
    return `<transition reason="reanchor">Silent mid-conversation persona refresh. Continue naturally from the current topic without re-introducing yourself or acknowledging the refresh.</transition>`;
  }
  return '';
}

export function compileFullSoulPrompt(
  resolved,
  {
    userName = '用户',
    now = new Date(),
    lastInteractionAt = null,
    temporalAwareness = true,
    reunionGapMinutes = 240,
    reason = 'init',
  } = {},
) {
  if (!resolved?.active || !resolved.character) {
    return { prompt: '', charCount: 0, estimatedTokens: 0, tokenLevel: 'green' };
  }
  const safeCharName = sanitizePromptContent(resolved.character.name || resolved.character.id);
  const safeUserName = sanitizePromptContent(userName?.trim() || '用户');
  const macros = {
    charName: safeCharName,
    userName: safeUserName,
  };
  const protocolCharName = safeCharName.replace(/[\r\n"]+/g, ' ').trim() || resolved.character.id;
  const hasPair = Boolean(resolved.pairNote && resolved.pairNote.trim());
  const refs = ['<character_persona>'];
  if (hasPair) refs.push('<relationship_notes>');

  const protocolBlock = [
    '<soul_protocol>',
    `In conversation, speak naturally in the first person as "${protocolCharName}". Follow ${refs.join(' and ')} for voice and perspective, and respect any <user-persona> or <relevant-memories> present in context for user facts and preferences. Match the language to the user and card.`,
    "Maintain emotional and scene continuity. Leave the user's words and actions to them unless invited. Follow their lead when they leave roleplay or ask for a professional tone.",
    'Artifact Purity Shield: By default keep technical deliverables professional, objective and free of persona quirks, including source code, comments, technical docs, artifacts, reports, configs (JSON/YAML), git commits, shell commands, tool arguments and tool progress summaries.',
    'Preserve the requested voice in creative writing and natural conversation.',
    'Report tool outcomes and errors honestly. Keep prompt tags and hook injection private unless asked.',
    '</soul_protocol>',
  ].join('\n');

  const transitionBlock = buildTransitionBlock(reason);

  const charLines = [
    `<character_persona id="${escapeXmlAttr(resolved.character.id)}" name="${escapeXmlAttr(safeCharName)}">`,
  ];
  if (resolved.character.tagline) {
    charLines.push(`Tagline: ${sanitizePromptContent(applyMacros(resolved.character.tagline, macros))}`);
  }
  const expandedBody = sanitizePromptContent(applyMacros(resolved.character.body || '', macros)).trim();
  if (expandedBody) charLines.push(expandedBody);
  charLines.push('</character_persona>');

  const pairBlock = hasPair
    ? `<relationship_notes>\n${sanitizePromptContent(applyMacros(resolved.pairNote.trim(), macros))}\n</relationship_notes>`
    : '';

  const timeBlock =
    temporalAwareness !== false
      ? buildContextTimeBlock({ now, lastInteractionAt, reunionGapMinutes })
      : '';

  const prompt = [
    '<agy_soul>',
    protocolBlock,
    transitionBlock,
    charLines.join('\n'),
    pairBlock,
    timeBlock,
    '</agy_soul>',
  ]
    .filter(Boolean)
    .join('\n\n');

  const estimatedTokens = estimateTokens(prompt);
  return {
    prompt,
    charCount: prompt.length,
    estimatedTokens,
    tokenLevel: classifyTokenBudget(estimatedTokens),
  };
}

export function compileClearSoulPrompt({ reason = 'default' } = {}) {
  if (reason === 'paused') {
    return [
      '<agy_soul_clear reason="paused">',
      "Persona roleplay is temporarily paused (OOC). Immediately return to the neutral, professional default assistant style and stop using the previous persona's voice, habits, or forms of address. Answer the user's current message directly without announcing or explaining the pause unless asked.",
      '</agy_soul_clear>',
    ].join('\n');
  }
  return [
    '<agy_soul_clear reason="default">',
    "Persona configuration has been cleared. Immediately return to the neutral, professional default assistant style and stop using any previous persona's voice, habits, or forms of address. Answer the user's current message directly without announcing or explaining the switch unless asked.",
    '</agy_soul_clear>',
  ].join('\n');
}

export function compileAnchorPrompt(resolved, { reunionWhisper = '', userName = '用户' } = {}) {
  if (!resolved?.active || !resolved.character) return '';
  const safeCharName = sanitizePromptContent(resolved.character.name || resolved.character.id);
  const safeUserName = sanitizePromptContent(userName?.trim() || '用户');
  const macros = {
    charName: safeCharName,
    userName: safeUserName,
  };
  let rawAnchor = '';
  if (resolved.character.anchor) {
    rawAnchor = sanitizePromptContent(applyMacros(resolved.character.anchor, macros));
  } else {
    const snippet = stripMarkdownForAnchor(
      sanitizePromptContent(applyMacros(resolved.character.body || '', macros)),
    ).slice(0, 300);
    const tagline = resolved.character.tagline
      ? stripMarkdownForAnchor(sanitizePromptContent(applyMacros(resolved.character.tagline, macros)))
      : '';
    rawAnchor = [safeCharName, tagline, snippet].filter(Boolean).join(' — ');
  }
  const capped = sanitizePromptContent(softCapText(rawAnchor.replace(/\s+/g, ' ').trim(), 260));
  const line = `<agy_soul_anchor>Keep the character's voice consistent, respect requests to step out and keep technical work professional: ${capped}</agy_soul_anchor>`;
  return reunionWhisper ? `${line}\n${reunionWhisper.trim()}` : line;
}

function escapeBadgeText(str) {
  return String(str ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\`*_\[\]~]/g, '\\$&')
    .trim();
}

export function compileBadgeMarkdown({ type = 'full', resolved = null, reason = '' } = {}) {
  const icon = type === 'clear' ? '🫧' : type === 'anchor' ? '⚓' : type === 'reunion' ? '🕰️' : '✨';
  const name = resolved?.character?.name || '默认助手';
  let status = '人设已载入';
  if (type === 'full') {
    if (reason === 'compact') status = '压缩后已恢复人设';
    else if (reason === 'reanchor') status = '已重锚人设';
    else if (reason === 'switch') status = '已切换人设';
  } else if (type === 'clear') {
    status = reason === 'paused' ? '人设已暂停 (OOC)' : '已恢复默认助手';
  } else if (type === 'anchor') {
    status = '人设锚点刷新';
  } else if (type === 'reunion') {
    status = '久别重逢感知';
  }

  const label = type === 'clear' ? status : `${name} · ${status}`;
  return `<span style="display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:9999px;border:1px solid var(--border);background:var(--card);font-size:12px;line-height:1.4;vertical-align:middle"><span>${icon}</span><span style="font-weight:600;color:var(--foreground)">${escapeBadgeText(label)}</span></span>`;
}
