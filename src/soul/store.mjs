import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeCategory, normalizeTags, parseYamlMd, serializeYamlMd } from './yaml-md.mjs';

export const CARD_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const INHERIT_SENTINEL = '__inherit__';
export const MAX_CARD_BACKUPS = 10;
export const MAX_RUNTIME_FILES = 200;
export const MAX_RECENT_ITEMS = 24;

const CARD_FIELD_ORDER = [
  'schemaVersion',
  'id',
  'kind',
  'name',
  'tagline',
  'anchor',
  'category',
  'tags',
  'author',
  'version',
  'sourceUrl',
  'createdAt',
  'updatedAt',
];

export function extractAuthorName(author) {
  if (typeof author === 'string') return author.trim();
  if (author && typeof author === 'object' && typeof author.name === 'string') {
    return author.name.trim();
  }
  return '';
}

export function normalizeWorkspacePath(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    let stripped = s.replace(/^file:\/\/(?:localhost)?/i, '');
    try {
      stripped = decodeURIComponent(stripped);
    } catch {
      // keep raw stripped path on malformed percent encoding
    }
    if (/^\/[a-zA-Z]:/.test(stripped)) stripped = stripped.slice(1);
    s = stripped;
  }
  let resolved = path.resolve(s).replace(/\\/g, '/');
  if (!/^(?:[a-z]:)?\/$/i.test(resolved)) {
    resolved = resolved.replace(/\/+$/, '');
    if (/^[a-z]:$/i.test(resolved)) resolved += '/';
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function slugifyCardId(name) {
  const base = String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (base && CARD_ID_REGEX.test(base)) return base;
  return `char-${crypto.randomBytes(4).toString('hex')}`;
}

export function assertValidCardId(id) {
  if (typeof id !== 'string' || !CARD_ID_REGEX.test(id)) {
    throw new Error(`非法角色卡 ID "${id}"（仅允许小写字母、数字、_、-，且以字母或数字开头，长度 1-64）`);
  }
}

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const BINDINGS_LOCK_STALE_MS = 5000;
const BINDINGS_LOCK_MAX_RETRIES = 10;

function sleepSync(ms) {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // spin fallback
    }
  }
}

function isRelativeOutside(rel) {
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

export function assertInside(rootDir, targetPath, { checkSymlink = true } = {}) {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(targetPath);
  const rel = path.relative(root, resolved);
  if (isRelativeOutside(rel)) {
    throw new Error(`Path escapes soul data dir: ${targetPath}`);
  }

  if (checkSymlink) {
    let rootExists = false;
    let deepestExisting = '';
    try {
      const rootStat = fs.lstatSync(root);
      if (rootStat.isSymbolicLink()) {
        throw new Error(`Symlink not allowed for soul root dir: ${root}`);
      }
      rootExists = true;
      deepestExisting = root;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }

    if (rel) {
      const segments = rel.split(path.sep).filter(Boolean);
      let cur = root;
      for (const seg of segments) {
        cur = path.join(cur, seg);
        try {
          const st = fs.lstatSync(cur);
          if (st.isSymbolicLink()) {
            throw new Error(`Symlink not allowed inside soul data dir: ${cur}`);
          }
          deepestExisting = cur;
        } catch (err) {
          if (err?.code === 'ENOENT') break;
          throw err;
        }
      }
    }

    if (rootExists && deepestExisting) {
      const realRoot = fs.realpathSync(root);
      const realTarget = fs.realpathSync(deepestExisting);
      const realRel = path.relative(realRoot, realTarget);
      if (isRelativeOutside(realRel)) {
        throw new Error(`Resolved path escapes soul data dir: ${targetPath}`);
      }
    }
  }

  return resolved;
}

export function atomicWriteText(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.renameSync(tmp, filePath);
        return;
      } catch (err) {
        if (!TRANSIENT_FS_CODES.has(err?.code) || attempt === 4) {
          throw err;
        }
        sleepSync(15 * (attempt + 1));
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function atomicWriteJson(filePath, data) {
  atomicWriteText(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function safeReadJson(filePath, { strict = false, fallback = null } = {}) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const text = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') return parsed;
      if (strict) throw new Error(`Invalid JSON root in ${filePath}`);
      return fallback;
    } catch (err) {
      if (err?.code === 'ENOENT') return fallback;
      if (TRANSIENT_FS_CODES.has(err?.code) && attempt < 3) {
        sleepSync(15 * (attempt + 1));
        continue;
      }
      if (strict) throw err;
      return fallback;
    }
  }
  return fallback;
}

export function defaultBindings() {
  return {
    schemaVersion: 1,
    global: { characterId: null },
    workspaces: {},
    conversations: {},
    recentWorkspaces: [],
    recentConversations: [],
  };
}

export function defaultRuntime(conversationId = '', workspacePath = '') {
  return {
    conversationId,
    workspacePath,
    hash: '',
    active: false,
    characterId: null,
    userTurnCount: 0,
    turnsSinceAnchor: 0,
    lastStepCount: -1,
    lastReanchorToken: 0,
    lastCompactMarker: '',
    lastInteractionAt: null,
    updatedAt: null,
  };
}

export class SoulStore {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.charsDir = path.join(this.dataDir, 'characters');
    this.pairsDir = path.join(this.dataDir, 'pairs');
    this.runtimeDir = path.join(this.dataDir, 'runtime');
    this.backupsDir = path.join(this.dataDir, 'backups');
    this.marketCacheDir = path.join(this.dataDir, 'market-cache');
    this.bindingsPath = path.join(this.dataDir, 'bindings.json');
    this.bindingsLockPath = path.join(this.dataDir, 'bindings.lock');
    this._runtimeWriteCount = 0;
  }

  ensureDirs() {
    for (const dir of [this.dataDir, this.charsDir, this.pairsDir, this.runtimeDir, this.backupsDir, this.marketCacheDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  withBindingsLock(fn) {
    this.ensureDirs();
    for (let attempt = 0; attempt <= BINDINGS_LOCK_MAX_RETRIES; attempt += 1) {
      let fd = null;
      try {
        fd = fs.openSync(this.bindingsLockPath, 'wx');
      } catch (err) {
        if (err?.code === 'EEXIST') {
          try {
            const stat = fs.statSync(this.bindingsLockPath);
            if (Date.now() - stat.mtimeMs > BINDINGS_LOCK_STALE_MS) {
              try {
                fs.unlinkSync(this.bindingsLockPath);
              } catch {
                // ignore race on stale lock removal
              }
              continue;
            }
          } catch (statErr) {
            if (statErr?.code === 'ENOENT') continue;
          }
          if (attempt < BINDINGS_LOCK_MAX_RETRIES) {
            sleepSync(20 + attempt * 10);
            continue;
          }
          throw new Error('无法获取 bindings.json 写锁，请稍后重试');
        }
        if (TRANSIENT_FS_CODES.has(err?.code) && attempt < BINDINGS_LOCK_MAX_RETRIES) {
          sleepSync(20 + attempt * 10);
          continue;
        }
        throw err;
      }

      try {
        try {
          fs.writeFileSync(fd, `${process.pid}:${Date.now()}\n`, 'utf8');
        } finally {
          fs.closeSync(fd);
        }
        return fn();
      } finally {
        try {
          fs.unlinkSync(this.bindingsLockPath);
        } catch {
          // ignore lock cleanup failure
        }
      }
    }
    throw new Error('无法获取 bindings.json 写锁，请稍后重试');
  }

  cardFilePath(id) {
    assertValidCardId(id);
    return assertInside(this.charsDir, path.join(this.charsDir, `${id}.md`));
  }

  pairFilePath(id) {
    assertValidCardId(id);
    return assertInside(this.pairsDir, path.join(this.pairsDir, `${id}.md`));
  }

  legacyRuntimeFilePath(convId) {
    const safe = String(convId || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96);
    if (!safe) throw new Error('Invalid conversationId');
    return assertInside(this.runtimeDir, path.join(this.runtimeDir, `${safe}.json`));
  }

  runtimeFilePath(convId) {
    const raw = String(convId || '').trim();
    const safe = raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
    if (!safe) throw new Error('Invalid conversationId');
    const hash8 = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 8);
    return assertInside(this.runtimeDir, path.join(this.runtimeDir, `${safe}_${hash8}.json`));
  }

  parseCardFile(filePath, fallbackId) {
    const raw = fs.readFileSync(filePath, 'utf8');
    const { meta, body } = parseYamlMd(raw);
    const id = typeof meta.id === 'string' && CARD_ID_REGEX.test(meta.id) ? meta.id : fallbackId;
    const stat = fs.statSync(filePath);
    return {
      id,
      kind: 'character',
      name: typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : id,
      tagline: typeof meta.tagline === 'string' ? meta.tagline.trim() : '',
      anchor: typeof meta.anchor === 'string' ? meta.anchor.trim() : '',
      category: normalizeCategory(meta.category),
      tags: normalizeTags(meta.tags),
      author: extractAuthorName(meta.author),
      version: typeof meta.version === 'string' ? meta.version.trim() : '',
      sourceUrl: typeof meta.sourceUrl === 'string' ? meta.sourceUrl.trim() : '',
      createdAt: typeof meta.createdAt === 'string' ? meta.createdAt : stat.birthtime.toISOString(),
      updatedAt: typeof meta.updatedAt === 'string' ? meta.updatedAt : stat.mtime.toISOString(),
      body: body || '',
      raw,
    };
  }

  listCards() {
    if (!fs.existsSync(this.charsDir)) return [];
    const entries = fs.readdirSync(this.charsDir, { withFileTypes: true });
    const cards = [];
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
      const id = ent.name.slice(0, -3);
      if (!CARD_ID_REGEX.test(id)) continue;
      try {
        cards.push(this.parseCardFile(path.join(this.charsDir, ent.name), id));
      } catch {
        // skip corrupted card file gracefully
      }
    }
    cards.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    return cards;
  }

  getCard(id, { strict = false } = {}) {
    if (!id || !CARD_ID_REGEX.test(id)) return null;
    const fp = this.cardFilePath(id);
    if (!fs.existsSync(fp)) return null;
    try {
      return this.parseCardFile(fp, id);
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      if (strict) throw err;
      return null;
    }
  }

  backupCard(id) {
    const fp = this.cardFilePath(id);
    if (!fs.existsSync(fp)) return null;
    const dir = assertInside(this.backupsDir, path.join(this.backupsDir, id));
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const name = `${stamp}-${crypto.randomBytes(2).toString('hex')}.md`;
    const dst = assertInside(dir, path.join(dir, name));
    fs.copyFileSync(fp, dst);
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.md'))
      .sort()
      .reverse();
    for (const old of files.slice(MAX_CARD_BACKUPS)) {
      try {
        fs.unlinkSync(path.join(dir, old));
      } catch {
        // ignore
      }
    }
    return name;
  }

  saveCard(input = {}, { backup = true, allowOverwrite = true } = {}) {
    this.ensureDirs();
    const nowIso = new Date().toISOString();
    const rawId = typeof input.id === 'string' && input.id.trim() ? input.id.trim().toLowerCase() : '';
    const id = rawId || slugifyCardId(input.name || 'character');
    assertValidCardId(id);

    const fp = this.cardFilePath(id);
    const exists = fs.existsSync(fp);
    const existing = exists ? this.getCard(id) : null;
    if ((existing || exists) && !allowOverwrite) {
      throw new Error(`角色卡 ID "${id}" 已存在`);
    }

    let backupFile = null;
    if (existing && backup) {
      backupFile = this.backupCard(id);
    }

    const name = String(input.name ?? existing?.name ?? id).trim() || id;
    const authorValue =
      input.author !== undefined ? extractAuthorName(input.author) : existing?.author || '';
    const meta = {
      schemaVersion: 1,
      id,
      kind: 'character',
      name,
      tagline: typeof input.tagline === 'string' ? input.tagline.trim() : existing?.tagline || '',
      anchor: typeof input.anchor === 'string' ? input.anchor.trim() : existing?.anchor || '',
      category: normalizeCategory(input.category ?? existing?.category),
      tags: input.tags !== undefined ? normalizeTags(input.tags) : existing?.tags || [],
      ...(authorValue ? { author: authorValue } : {}),
      ...(input.version || existing?.version ? { version: String(input.version ?? existing?.version).trim() } : {}),
      ...(input.sourceUrl || existing?.sourceUrl
        ? { sourceUrl: String(input.sourceUrl ?? existing?.sourceUrl).trim() }
        : {}),
      createdAt: existing?.createdAt || nowIso,
      updatedAt: nowIso,
    };
    const body = typeof input.body === 'string' ? input.body : existing?.body || '';
    const markdown = serializeYamlMd(meta, body, CARD_FIELD_ORDER);
    atomicWriteText(fp, markdown);

    if (typeof input.pairNote === 'string') {
      this.savePairNote(id, input.pairNote);
    }

    return {
      created: !existing,
      backupFile,
      card: this.getCard(id),
      pairNote: this.getPairNote(id),
    };
  }

  deleteCard(id) {
    assertValidCardId(id);
    const fp = this.cardFilePath(id);
    if (!fs.existsSync(fp)) return { deleted: false };
    this.backupCard(id);
    fs.unlinkSync(fp);

    const pairFp = this.pairFilePath(id);
    if (fs.existsSync(pairFp)) {
      const dir = assertInside(this.backupsDir, path.join(this.backupsDir, id));
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const pairBackupDst = assertInside(dir, path.join(dir, `${stamp}-pair.md`));
      fs.copyFileSync(pairFp, pairBackupDst);
      fs.unlinkSync(pairFp);
    }

    // Clean dangling bindings pointing to this deleted card
    this.withBindingsLock(() => {
      const bindings = this.readBindings({ strict: true });
      let changed = false;
      if (bindings.global?.characterId === id) {
        bindings.global.characterId = null;
        changed = true;
      }
      for (const [k, v] of Object.entries(bindings.workspaces || {})) {
        if (v?.characterId === id) {
          delete bindings.workspaces[k];
          changed = true;
        }
      }
      for (const [k, v] of Object.entries(bindings.conversations || {})) {
        if (v?.characterId === id) {
          delete v.characterId;
          const hasSemantic =
            Object.hasOwn(v, 'characterId') ||
            v.paused === true ||
            (Number(v.reanchorToken) || 0) > 0;
          if (!hasSemantic) {
            delete bindings.conversations[k];
          }
          changed = true;
        }
      }
      if (changed) this.writeBindings(bindings);
    });
    return { deleted: true };
  }

  getPairNote(cardId) {
    if (!cardId || !CARD_ID_REGEX.test(cardId)) return '';
    const fp = this.pairFilePath(cardId);
    if (!fs.existsSync(fp)) return '';
    try {
      const { body } = parseYamlMd(fs.readFileSync(fp, 'utf8'));
      return body || '';
    } catch {
      return '';
    }
  }

  savePairNote(cardId, body) {
    this.ensureDirs();
    assertValidCardId(cardId);
    const fp = this.pairFilePath(cardId);
    const trimmed = String(body ?? '').trim();
    if (!trimmed) {
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
      return '';
    }
    const md = serializeYamlMd(
      {
        schemaVersion: 1,
        characterId: cardId,
        updatedAt: new Date().toISOString(),
      },
      trimmed,
      ['schemaVersion', 'characterId', 'updatedAt'],
    );
    atomicWriteText(fp, md);
    return trimmed;
  }

  readBindings({ strict = false } = {}) {
    const raw = safeReadJson(this.bindingsPath, { strict, fallback: null });
    const base = defaultBindings();
    if (!raw) return base;
    return {
      schemaVersion: 1,
      global: {
        characterId: typeof raw.global?.characterId === 'string' ? raw.global.characterId : null,
        ...(raw.global?.paused === true ? { paused: true } : {}),
      },
      workspaces: raw.workspaces && typeof raw.workspaces === 'object' ? { ...raw.workspaces } : {},
      conversations: raw.conversations && typeof raw.conversations === 'object' ? { ...raw.conversations } : {},
      recentWorkspaces: Array.isArray(raw.recentWorkspaces) ? raw.recentWorkspaces.slice(0, MAX_RECENT_ITEMS) : [],
      recentConversations: Array.isArray(raw.recentConversations)
        ? raw.recentConversations.slice(0, MAX_RECENT_ITEMS)
        : [],
    };
  }

  writeBindings(bindings) {
    this.ensureDirs();
    atomicWriteJson(this.bindingsPath, bindings);
    return bindings;
  }

  recordActivity({ conversationId = '', workspacePath = '' } = {}) {
    const normWs = normalizeWorkspacePath(workspacePath);
    const convId = String(conversationId || '').trim();
    if (!convId && !normWs) return;
    try {
      this.withBindingsLock(() => {
        const bindings = this.readBindings({ strict: true });
        let changed = false;
        const nowIso = new Date().toISOString();

        if (normWs) {
          const prevIdx = bindings.recentWorkspaces.findIndex((w) => w.path === normWs);
          const entry = { path: normWs, display: workspacePath.trim(), lastSeenAt: nowIso };
          if (prevIdx !== 0 || bindings.recentWorkspaces[0]?.display !== entry.display) {
            if (prevIdx >= 0) bindings.recentWorkspaces.splice(prevIdx, 1);
            bindings.recentWorkspaces.unshift(entry);
            bindings.recentWorkspaces = bindings.recentWorkspaces.slice(0, MAX_RECENT_ITEMS);
            changed = true;
          }
        }

        if (convId) {
          const prevIdx = bindings.recentConversations.findIndex((c) => c.id === convId);
          const prev = prevIdx >= 0 ? bindings.recentConversations[prevIdx] : null;
          const entry = { id: convId, workspacePath: normWs || prev?.workspacePath || '', lastSeenAt: nowIso };
          if (prevIdx !== 0 || (normWs && prev?.workspacePath !== normWs)) {
            if (prevIdx >= 0) bindings.recentConversations.splice(prevIdx, 1);
            bindings.recentConversations.unshift(entry);
            bindings.recentConversations = bindings.recentConversations.slice(0, MAX_RECENT_ITEMS);
            changed = true;
          }
        }

        if (changed) {
          this.writeBindings(bindings);
        }
      });
    } catch {
      // non-fatal: never overwrite bindings.json on transient read/lock failure
    }
  }

  setBinding({ scope = 'global', workspacePath = '', conversationId = '', characterId, paused, reanchor = false } = {}) {
    return this.withBindingsLock(() => {
      const bindings = this.readBindings({ strict: true });
      const resolveVal = (val) => {
        if (val === INHERIT_SENTINEL) return INHERIT_SENTINEL;
        if (val === null || val === '' || val === '__none__') return null;
        assertValidCardId(val);
        if (!this.getCard(val)) throw new Error(`角色卡不存在: ${val}`);
        return val;
      };

      if (scope === 'global') {
        if (characterId === undefined && typeof paused !== 'boolean') {
          throw new Error('全局绑定需要提供 characterId');
        }
        const nextGlobal = {
          characterId: bindings.global?.characterId ?? null,
          ...(bindings.global?.paused === true ? { paused: true } : {}),
        };
        if (characterId !== undefined) {
          const v = resolveVal(characterId);
          nextGlobal.characterId = v === INHERIT_SENTINEL ? null : v;
        }
        if (typeof paused === 'boolean') {
          if (paused) nextGlobal.paused = true;
          else delete nextGlobal.paused;
        }
        bindings.global = nextGlobal;
      } else if (scope === 'workspace') {
        if (characterId === undefined) throw new Error('工作区绑定需要提供 characterId');
        const normWs = normalizeWorkspacePath(workspacePath);
        if (!normWs) throw new Error('workspacePath 不能为空');
        const v = resolveVal(characterId);
        if (v === INHERIT_SENTINEL) {
          delete bindings.workspaces[normWs];
        } else {
          bindings.workspaces[normWs] = {
            characterId: v,
            display: workspacePath.trim(),
            updatedAt: new Date().toISOString(),
          };
        }
      } else if (scope === 'conversation') {
        const convId = String(conversationId || '').trim();
        if (!convId) throw new Error('conversationId 不能为空');
        const existingConv = Object.hasOwn(bindings.conversations, convId) ? bindings.conversations[convId] : null;
        const cur = existingConv && typeof existingConv === 'object' ? { ...existingConv } : {};
        if (characterId !== undefined) {
          const v = resolveVal(characterId);
          if (v === INHERIT_SENTINEL) delete cur.characterId;
          else cur.characterId = v;
        }
        if (typeof paused === 'boolean') {
          if (paused) cur.paused = true;
          else delete cur.paused;
        }
        if (reanchor) {
          cur.reanchorToken = (Number(cur.reanchorToken) || 0) + 1;
        }
        const hasSemantic =
          Object.hasOwn(cur, 'characterId') ||
          cur.paused === true ||
          (Number(cur.reanchorToken) || 0) > 0;
        if (!hasSemantic) {
          delete bindings.conversations[convId];
        } else {
          cur.updatedAt = new Date().toISOString();
          bindings.conversations[convId] = cur;
        }
      } else {
        throw new Error(`未知装配作用域: ${scope}`);
      }

      return this.writeBindings(bindings);
    });
  }

  readRuntime(conversationId) {
    if (!conversationId) return defaultRuntime();
    try {
      const fp = this.runtimeFilePath(conversationId);
      let raw = safeReadJson(fp, { fallback: null });
      if (!raw) {
        const legacyFp = this.legacyRuntimeFilePath(conversationId);
        raw = safeReadJson(legacyFp, { fallback: null });
      }
      if (!raw) return defaultRuntime(conversationId);
      return { ...defaultRuntime(conversationId), ...raw };
    } catch {
      return defaultRuntime(conversationId);
    }
  }

  writeRuntime(conversationId, state) {
    if (!conversationId) return;
    this.ensureDirs();
    const fp = this.runtimeFilePath(conversationId);
    atomicWriteJson(fp, state);
    this._runtimeWriteCount += 1;
    if (this._runtimeWriteCount % 20 === 0) {
      this.pruneRuntimeFiles();
    }
  }

  pruneRuntimeFiles() {
    try {
      const entries = fs.readdirSync(this.runtimeDir).filter((f) => f.endsWith('.json'));
      if (entries.length <= MAX_RUNTIME_FILES) return;
      const files = [];
      for (const f of entries) {
        const full = path.join(this.runtimeDir, f);
        try {
          files.push({ full, mtime: fs.statSync(full).mtimeMs });
        } catch {
          // ignore ENOENT or transient stat errors per file
        }
      }
      if (files.length <= MAX_RUNTIME_FILES) return;
      files.sort((a, b) => b.mtime - a.mtime);
      for (const item of files.slice(MAX_RUNTIME_FILES)) {
        try {
          fs.unlinkSync(item.full);
        } catch {
          // ignore
        }
      }
    } catch {
      // non-fatal
    }
  }

  resolveEffective({ conversationId = '', workspacePath = '', workspacePaths = [], bindings = null } = {}) {
    const b = bindings ?? this.readBindings();
    const convId = String(conversationId || '').trim();

    const rawCandidates = [];
    if (typeof workspacePath === 'string' && workspacePath.trim()) rawCandidates.push(workspacePath);
    if (Array.isArray(workspacePaths)) {
      for (const wp of workspacePaths) {
        if (typeof wp === 'string' && wp.trim()) rawCandidates.push(wp);
      }
    }
    const normCandidates = [];
    const seenWs = new Set();
    for (const raw of rawCandidates) {
      const n = normalizeWorkspacePath(raw);
      if (n && !seenWs.has(n)) {
        seenWs.add(n);
        normCandidates.push(n);
      }
    }
    const primaryNormWs = normCandidates[0] || '';

    const convScope =
      convId && b.conversations && Object.hasOwn(b.conversations, convId)
        ? b.conversations[convId] ?? null
        : null;

    let wsScope = null;
    let matchedWsKey = '';
    let matchedExact = false;
    const wsMap = b.workspaces && typeof b.workspaces === 'object' ? b.workspaces : {};
    for (const norm of normCandidates) {
      for (const [key, entry] of Object.entries(wsMap)) {
        if (!key || !entry || typeof entry !== 'object') continue;
        const isExact = norm === key;
        const prefix = key.endsWith('/') ? key : `${key}/`;
        const isAncestor = !isExact && norm.startsWith(prefix);
        if (!isExact && !isAncestor) continue;
        const better =
          !wsScope ||
          (isExact && !matchedExact) ||
          (isExact === matchedExact && key.length > matchedWsKey.length);
        if (better) {
          wsScope = entry;
          matchedWsKey = key;
          matchedExact = isExact;
        }
      }
    }

    const globalScope = b.global ?? { characterId: null };

    let rawCharId = null;
    let source = 'none';
    if (convScope && Object.hasOwn(convScope, 'characterId') && convScope.characterId !== undefined) {
      rawCharId = convScope.characterId;
      source = 'conversation';
    } else if (wsScope && Object.hasOwn(wsScope, 'characterId') && wsScope.characterId !== undefined) {
      rawCharId = wsScope.characterId;
      source = 'workspace';
    } else if (globalScope && globalScope.characterId !== undefined) {
      rawCharId = globalScope.characterId;
      source = rawCharId === null ? 'none' : 'global';
    }

    const warnings = [];
    let character = null;
    let transientError = false;
    if (typeof rawCharId === 'string' && rawCharId) {
      try {
        character = this.getCard(rawCharId, { strict: true });
        if (!character) {
          warnings.push(`角色卡 "${rawCharId}" 不存在或已被删除`);
        }
      } catch (err) {
        if (err?.code === 'ENOENT') {
          warnings.push(`角色卡 "${rawCharId}" 不存在或已被删除`);
        } else {
          transientError = true;
          warnings.push(`角色卡 "${rawCharId}" 读取失败: ${err.message}`);
        }
      }
    }

    const globalPaused = Boolean(globalScope?.paused === true);
    const paused = typeof convScope?.paused === 'boolean' ? convScope.paused : globalPaused;
    const active = !transientError && !paused && Boolean(character);
    const pairNote = character ? this.getPairNote(character.id) : '';
    const reanchorToken = Number.isInteger(convScope?.reanchorToken) ? convScope.reanchorToken : 0;

    return {
      active,
      paused,
      transientError,
      source,
      conversationId: convId,
      workspacePath: primaryNormWs,
      characterId: character?.id ?? null,
      character,
      pairNote,
      reanchorToken,
      hasExplicitConvBinding: Boolean(
        convScope && (Object.hasOwn(convScope, 'characterId') || convScope.paused === true),
      ),
      warnings,
    };
  }
}
