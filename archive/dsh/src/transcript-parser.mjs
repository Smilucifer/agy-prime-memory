import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback spin
    }
  }
}

function stripSoulTags(text) {
  return text
    .replace(/<agy_soul>[\s\S]*?<\/agy_soul>/g, '')
    .replace(/<agy_soul_clear\b[^>]*>[\s\S]*?<\/agy_soul_clear>/g, '')
    .replace(/<agy_soul_clear\b[^>]*\/>/g, '')
    .replace(/<agy_soul_anchor>[\s\S]*?<\/agy_soul_anchor>/g, '')
    .replace(/<context_time>[\s\S]*?<\/context_time>/g, '');
}

export function stripInjectedBlocks(text) {
  if (typeof text !== 'string') return '';
  return stripSoulTags(
    text
      .replace(
        /The following is a <SYSTEM_MESSAGE> not actually sent by the user[\s\S]*?(?=<SYSTEM_MESSAGE>)/g,
        '',
      )
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
      .replace(/<relevant-memories>[\s\S]*?<\/relevant-memories>/g, '')
      .replace(/<user-persona>[\s\S]*?<\/user-persona>/g, '')
      .replace(/<scene-navigation>[\s\S]*?<\/scene-navigation>/g, '')
      .replace(/<memory-tools-guide>[\s\S]*?<\/memory-tools-guide>/g, '')
      .replace(/<ai-hub-rules\b[^>]*>[\s\S]*?<\/ai-hub-rules>/gi, '')
      .replace(/<ai-hub-workspace-rules\b[^>]*>[\s\S]*?<\/ai-hub-workspace-rules>/gi, ''),
  );
}

export function scrubAssistantSoulFraming(raw, opts) {
  if (typeof raw !== 'string') return '';
  let out = stripSoulTags(raw).trim();
  if (!out || !opts?.soulActive) return out;

  const charName = typeof opts.characterName === 'string' ? opts.characterName.trim() : '';
  if (charName) {
    const badgeRe = new RegExp(`^(?:\\[|【)${escapeRegExp(charName)}(?:\\]|】)\\s*`);
    const stripped = out.replace(badgeRe, '').trim();
    if (stripped) out = stripped;
  }

  const rawTerms = [
    ...(Array.isArray(opts.soulTerms) ? opts.soulTerms : []),
    typeof opts.userName === 'string' ? opts.userName : '',
  ]
    .map((t) => String(t || '').trim())
    .filter(Boolean);
  const terms = [...new Set(rawTerms)];

  if (terms.length > 0) {
    const termsPat = terms.map(escapeRegExp).join('|');
    const salutationRe = new RegExp(
      `^(?:[\\u4e00-\\u9fff]{1,5}[，,、]\\s*)?(?:${termsPat})[，,。：:！!\\s]+`,
    );
    const m = out.match(salutationRe);
    if (m) {
      const rest = out.slice(m[0].length).trim();
      if (rest) out = rest;
    }
  }

  return out;
}

/**
 * Extracts clean user request text from Antigravity's USER_INPUT step content,
 * stripping wrapper tags (<USER_REQUEST>, <ADDITIONAL_METADATA>, <USER_SETTINGS_CHANGE>, etc.)
 * and skipping injected memory/soul blocks.
 */
export function extractCleanUserText(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';

  // Extract all <USER_REQUEST>...</USER_REQUEST> segments first if present,
  // stripping any leaked system/soul/memory tags inside as defense-in-depth.
  const matches = [...trimmed.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g)];
  if (matches.length > 0) {
    return matches
      .map((m) => stripInjectedBlocks(m[1]).trim())
      .filter(Boolean)
      .join('\n\n');
  }

  // Fallback: strip hook wrapper preambles and all system/memory/soul tags anywhere in text
  return stripInjectedBlocks(trimmed).trim();
}

export class TranscriptCursorStore {
  constructor(cursorPath) {
    this.cursorPath = cursorPath;
    this.cursors = {};
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.cursorPath)) {
        const raw = JSON.parse(fs.readFileSync(this.cursorPath, 'utf8'));
        if (raw && typeof raw === 'object') this.cursors = raw;
      }
    } catch {
      this.cursors = {};
    }
  }

  save() {
    let tmp = '';
    try {
      fs.mkdirSync(path.dirname(this.cursorPath), { recursive: true });
      tmp = `${this.cursorPath}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
      fs.writeFileSync(tmp, JSON.stringify(this.cursors, null, 2), 'utf8');
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          fs.renameSync(tmp, this.cursorPath);
          return;
        } catch (err) {
          const code = err?.code;
          if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 4) {
            sleepSync(25 * (attempt + 1));
            continue;
          }
          throw err;
        }
      }
    } catch {
      if (tmp) {
        try {
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        } catch {
          // ignore cleanup failure
        }
      }
      // non-fatal
    }
  }

  getLastStep(conversationId) {
    const v = this.cursors[conversationId];
    return typeof v === 'number' ? v : -1;
  }

  setLastStep(conversationId, stepIndex) {
    this.cursors[conversationId] = stepIndex;
    // Keep cursor map bounded (max 500 conversations)
    const keys = Object.keys(this.cursors);
    if (keys.length > 500) {
      for (const k of keys.slice(0, keys.length - 400)) {
        delete this.cursors[k];
      }
    }
    this.save();
  }
}

/**
 * Incrementally parses new user/assistant turns from Antigravity's transcript.jsonl
 * into dsh-prime-memory ConversationMessage[] format.
 */
export function readIncrementalTranscript(transcriptPath, conversationId, cursorStore, opts = {}) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { messages: [], maxStep: cursorStore.getLastStep(conversationId) };
  }

  const lastStep = cursorStore.getLastStep(conversationId);
  const raw = fs.readFileSync(transcriptPath, 'utf8');
  const lines = raw.split(/\r?\n/);

  const convPrefix = String(conversationId || 'agy').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'agy';
  const messages = [];
  let maxStep = lastStep;

  for (const line of lines) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    const step = typeof entry.step_index === 'number' ? entry.step_index : -1;
    if (step <= lastStep) continue;
    if (step > maxStep) maxStep = step;

    const ts = entry.created_at ? Date.parse(entry.created_at) || Date.now() : Date.now();

    if (entry.type === 'USER_INPUT' && entry.source === 'USER_EXPLICIT') {
      const text = extractCleanUserText(entry.content);
      if (text) {
        messages.push({
          id: `agy_${convPrefix}_s${step}`,
          turnIndex: step,
          role: 'user',
          content: text,
          timestamp: ts,
        });
      }
    } else if (entry.type === 'PLANNER_RESPONSE' && entry.source === 'MODEL') {
      // Only capture visible assistant replies (skip pure tool-call steps with empty content)
      const text = scrubAssistantSoulFraming(entry.content, opts);
      if (text) {
        messages.push({
          id: `agy_${convPrefix}_s${step}`,
          turnIndex: step,
          role: 'assistant',
          content: text.length > 12000 ? text.slice(0, 12000) + '\n[...truncated]' : text,
          timestamp: ts,
        });
      }
    }
  }

  return { messages, maxStep };
}
