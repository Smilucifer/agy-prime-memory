import fs from 'node:fs';
import path from 'node:path';
import { normalizeCategory, normalizeTags, parseYamlMd } from './yaml-md.mjs';
import {
  assertInside,
  atomicWriteText,
  CARD_ID_REGEX,
  extractAuthorName,
  slugifyCardId,
} from './store.mjs';

const CATALOG_BASES = [
  'https://sparkbubble.github.io/agy-soul-cards',
  'https://cdn.jsdelivr.net/gh/SparkBubble/agy-soul-cards@main',
  'https://raw.githubusercontent.com/SparkBubble/agy-soul-cards/main',
];

const ALLOWED_IMPORT_HOSTS = new Set([
  'github.com',
  'raw.githubusercontent.com',
  'cdn.jsdelivr.net',
  'gist.githubusercontent.com',
  'sparkbubble.github.io',
]);

const CATALOG_CACHE_TTL_MS = 30 * 60 * 1000;
const FETCH_TIMEOUT_MS = 7000;
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_CARD_BYTES = 64 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;

function coerceTokenCount(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
}

async function fetchTextBounded(url, maxBytes) {
  let currentUrl = url;
  for (let hops = 0; hops <= MAX_REDIRECTS; hops += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`请求超时 (${FETCH_TIMEOUT_MS}ms)`)), FETCH_TIMEOUT_MS);
    let resp;
    try {
      resp = await fetch(currentUrl, {
        headers: { 'User-Agent': 'agy-prime-memory-soul/1.0' },
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      throw err;
    }

    if (REDIRECT_STATUSES.has(resp.status)) {
      clearTimeout(timer);
      try {
        await resp.body?.cancel?.();
      } catch {
        // ignore
      }
      if (hops === MAX_REDIRECTS) {
        throw new Error(`重定向次数超过限制 (${MAX_REDIRECTS})`);
      }
      const location = resp.headers.get('location');
      if (!location) {
        throw new Error(`HTTP ${resp.status} 缺少 Location 响应头`);
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        throw new Error(`重定向目标链接无效: ${location}`);
      }
      currentUrl = normalizeImportUrl(nextUrl);
      continue;
    }

    if (!resp.ok) {
      clearTimeout(timer);
      try {
        await resp.body?.cancel?.();
      } catch {
        // ignore
      }
      throw new Error(`HTTP ${resp.status} for ${currentUrl}`);
    }

    const clHeader = resp.headers.get('content-length');
    if (clHeader !== null && clHeader !== '') {
      const contentLength = Number(clHeader);
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        clearTimeout(timer);
        controller.abort();
        try {
          await resp.body?.cancel?.();
        } catch {
          // ignore
        }
        throw new Error(`文件体积超过限制 (${contentLength} > ${maxBytes})`);
      }
    }

    if (!resp.body || typeof resp.body.getReader !== 'function') {
      try {
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length > maxBytes) {
          throw new Error(`文件体积超过限制 (${buf.length} > ${maxBytes})`);
        }
        return buf.toString('utf8');
      } finally {
        clearTimeout(timer);
      }
    }

    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const chunk = Buffer.isBuffer(value)
          ? value
          : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        total += chunk.length;
        if (total > maxBytes) {
          controller.abort();
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
          throw new Error(`文件体积超过限制 (${total} > ${maxBytes})`);
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, total).toString('utf8');
    } finally {
      clearTimeout(timer);
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  }
  throw new Error(`重定向次数超过限制 (${MAX_REDIRECTS})`);
}

async function fetchFromMirrors(relPath, maxBytes) {
  const rawRel = String(relPath || '');
  if (
    !rawRel ||
    rawRel.startsWith('/') ||
    rawRel.includes('\\') ||
    rawRel.includes('://') ||
    rawRel.includes('..')
  ) {
    throw new Error(`非法集市资源路径: ${rawRel}`);
  }
  let lastErr = null;
  for (const base of CATALOG_BASES) {
    const url = `${base}/${rawRel}`;
    try {
      const text = await fetchTextBounded(url, maxBytes);
      return { text, sourceUrl: url };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`无法拉取 ${rawRel}`);
}

export function normalizeImportUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) throw new Error('请输入 GitHub Markdown 链接');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('链接格式无效');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('仅支持 HTTPS 链接');
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new Error(`不支持自定义端口: ${parsed.port}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_IMPORT_HOSTS.has(host)) {
    throw new Error(`出于安全考虑，仅支持从 GitHub / jsDelivr 导入（当前域名：${host}）`);
  }

  // Check raw path before URL normalization collapses .. segments
  const schemeEnd = trimmed.indexOf('://');
  const pathStart = schemeEnd >= 0 ? trimmed.indexOf('/', schemeEnd + 3) : -1;
  if (pathStart >= 0) {
    const rawPathPart = trimmed.slice(pathStart).split(/[?#]/)[0];
    let rawDecoded;
    try {
      rawDecoded = decodeURIComponent(rawPathPart);
    } catch {
      throw new Error('链接路径编码无效');
    }
    if (rawDecoded.includes('\\') || rawDecoded.split('/').some((seg) => seg === '..')) {
      throw new Error('链接路径包含非法跳转片段');
    }
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    throw new Error('链接路径编码无效');
  }
  const rawLower = parsed.pathname.toLowerCase();
  if (
    decodedPath.includes('\\') ||
    rawLower.includes('%5c') ||
    decodedPath.split('/').some((seg) => seg === '..') ||
    rawLower.includes('%2e%2e')
  ) {
    throw new Error('链接路径包含非法跳转片段');
  }

  // Convert github.com/<owner>/<repo>/blob/<ref>/<path> -> raw.githubusercontent.com/<owner>/<repo>/<ref>/<path>
  if (host === 'github.com') {
    const m = /^\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(parsed.pathname);
    if (!m) {
      throw new Error('请粘贴指向具体 .md 文件的 GitHub 链接（如 https://github.com/user/repo/blob/main/card.md）');
    }
    return `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}`;
  }
  return parsed.toString();
}

function pickVariant(card, preferLang = 'zh-CN') {
  const variants = card?.variants || {};
  const order = [preferLang, 'zh-CN', 'en', 'ja', ...Object.keys(variants)].filter(Boolean);
  for (const lang of order) {
    if (variants[lang]) return { lang, variant: variants[lang] };
  }
  return null;
}

export class SoulMarket {
  constructor(store) {
    this.store = store;
  }

  cachePath(name) {
    this.store.ensureDirs();
    return assertInside(this.store.marketCacheDir, path.join(this.store.marketCacheDir, name));
  }

  async fetchCatalog({ lang = 'zh-CN', forceRefresh = false } = {}) {
    const indexCache = this.cachePath('index.json');
    let indexObj = null;
    let fromCache = false;
    let warning = '';

    if (!forceRefresh && fs.existsSync(indexCache)) {
      try {
        const stat = fs.statSync(indexCache);
        if (Date.now() - stat.mtimeMs < CATALOG_CACHE_TTL_MS) {
          indexObj = JSON.parse(fs.readFileSync(indexCache, 'utf8'));
          fromCache = true;
        }
      } catch {
        // ignore bad cache
      }
    }

    if (!indexObj) {
      try {
        const { text } = await fetchFromMirrors('index.json', MAX_INDEX_BYTES);
        indexObj = JSON.parse(text);
        atomicWriteText(indexCache, text);
      } catch (err) {
        if (fs.existsSync(indexCache)) {
          try {
            indexObj = JSON.parse(fs.readFileSync(indexCache, 'utf8'));
            fromCache = true;
            warning = `在线拉取失败，已展示本地缓存（${err.message}）`;
          } catch {
            throw new Error(`无法连接角色集市且本地缓存已损坏：${err.message}`);
          }
        } else {
          throw new Error(`无法连接角色集市：${err.message}`);
        }
      }
    }

    const rawCards = Array.isArray(indexObj?.cards) ? indexObj.cards : [];
    const localIds = new Set(this.store.listCards().map((c) => c.id));

    const items = rawCards
      .filter((c) => c && c.kind === 'character' && typeof c.id === 'string' && CARD_ID_REGEX.test(c.id))
      .map((c) => {
        const picked = pickVariant(c, lang);
        const v = picked?.variant || {};
        return {
          id: c.id,
          key: c.key || `characters/${c.id}`,
          tier: c.tier || 'community',
          featured: Boolean(c.featured),
          version: c.version || '1.0.0',
          category: normalizeCategory(c.category),
          languages: Array.isArray(c.languages) ? c.languages : Object.keys(c.variants || {}),
          selectedLang: picked?.lang || 'zh-CN',
          name: v.name || c.id,
          tagline: v.tagline || '',
          summary: v.summary || v.tagline || '',
          estimatedTokens: coerceTokenCount(v.estimatedTokens),
          budgetLevel: v.budgetLevel || 'green',
          tags: normalizeTags(c.tags),
          author: extractAuthorName(c.author),
          license: c.license || '',
          likes: c.stats?.likes || 0,
          path: v.path || '',
          installed: localIds.has(c.id),
          variants: Object.fromEntries(
            Object.entries(c.variants || {}).map(([k, val]) => [
              k,
              {
                name: val.name,
                tagline: val.tagline,
                path: val.path,
                estimatedTokens: coerceTokenCount(val.estimatedTokens),
              },
            ]),
          ),
        };
      });

    items.sort((a, b) => {
      if (a.tier === 'official' && b.tier !== 'official') return -1;
      if (b.tier === 'official' && a.tier !== 'official') return 1;
      return (b.likes || 0) - (a.likes || 0);
    });

    return {
      repo: 'SparkBubble/agy-soul-cards',
      fromCache,
      warning,
      count: items.length,
      items,
    };
  }

  async fetchCardDetail({ cardId, lang = 'zh-CN' } = {}) {
    if (typeof cardId !== 'string' || !CARD_ID_REGEX.test(cardId)) {
      throw new Error(`非法角色卡 ID: ${cardId}`);
    }
    const catalog = await this.fetchCatalog({ lang, forceRefresh: false });
    const entry = catalog.items.find((c) => c.id === cardId);
    if (!entry) throw new Error(`集市中未找到角色卡: ${cardId}`);

    const variantMeta = entry.variants[lang] || entry.variants[entry.selectedLang];
    const effectiveLang = entry.variants[lang] ? lang : entry.selectedLang;
    if (!variantMeta?.path) throw new Error(`角色卡 ${cardId} 缺少 Markdown 路径`);

    const cacheName = `card-${cardId}-${effectiveLang.replace(/[^a-zA-Z0-9_-]/g, '_')}.md`;
    const cachedFp = this.cachePath(cacheName);
    let rawMd = '';
    let sourceUrl = `${CATALOG_BASES[0]}/${variantMeta.path}`;

    try {
      const res = await fetchFromMirrors(variantMeta.path, MAX_CARD_BYTES);
      rawMd = res.text;
      sourceUrl = res.sourceUrl;
      atomicWriteText(cachedFp, rawMd);
    } catch (err) {
      if (fs.existsSync(cachedFp)) {
        rawMd = fs.readFileSync(cachedFp, 'utf8');
      } else {
        throw new Error(`拉取角色卡正文失败：${err.message}`);
      }
    }

    const { meta, body } = parseYamlMd(rawMd);
    return {
      entry,
      lang: effectiveLang,
      sourceUrl,
      meta,
      body,
      rawMd,
    };
  }

  async adoptCard({ cardId = '', lang = 'zh-CN', customUrl = '', overrideId = '' } = {}) {
    let normalizedOverrideId = '';
    if (overrideId && String(overrideId).trim()) {
      normalizedOverrideId = String(overrideId).trim().toLowerCase();
      if (!CARD_ID_REGEX.test(normalizedOverrideId)) {
        throw new Error(
          `非法自定义角色卡 ID "${overrideId}"（仅允许小写字母、数字、_、-，且以字母或数字开头，长度 1-64）`,
        );
      }
    }

    let rawMd = '';
    let sourceUrl = '';
    let fallbackName = '';
    let fallbackTagline = '';
    let fallbackCategory = 'assistant';
    let fallbackTags = [];
    let fallbackAuthor = '';
    let fallbackVersion = '';

    if (customUrl && customUrl.trim()) {
      sourceUrl = normalizeImportUrl(customUrl);
      rawMd = await fetchTextBounded(sourceUrl, MAX_CARD_BYTES);
      const urlBase = path.basename(new URL(sourceUrl).pathname, '.md');
      fallbackName = urlBase || 'Imported Character';
    } else if (cardId) {
      const detail = await this.fetchCardDetail({ cardId, lang });
      rawMd = detail.rawMd;
      sourceUrl = detail.sourceUrl;
      fallbackName = detail.entry.name || cardId;
      fallbackTagline = detail.entry.tagline || '';
      fallbackCategory = detail.entry.category || 'assistant';
      fallbackTags = detail.entry.tags || [];
      fallbackAuthor = detail.entry.author || '';
      fallbackVersion = detail.entry.version || '';
    } else {
      throw new Error('需要提供 cardId 或 customUrl');
    }

    const { meta, body } = parseYamlMd(rawMd);
    const chosenId =
      normalizedOverrideId ||
      (cardId && CARD_ID_REGEX.test(cardId) && cardId) ||
      (typeof meta.id === 'string' && CARD_ID_REGEX.test(meta.id) && meta.id) ||
      slugifyCardId(meta.name || fallbackName);

    const saved = this.store.saveCard(
      {
        id: chosenId,
        name: (typeof meta.name === 'string' && meta.name.trim()) || fallbackName || chosenId,
        tagline: (typeof meta.tagline === 'string' && meta.tagline.trim()) || fallbackTagline,
        anchor: typeof meta.anchor === 'string' ? meta.anchor.trim() : '',
        category: normalizeCategory(meta.category || fallbackCategory),
        tags: Array.isArray(meta.tags) && meta.tags.length > 0 ? meta.tags : fallbackTags,
        author: extractAuthorName(meta.author) || fallbackAuthor,
        version: (typeof meta.version === 'string' && meta.version.trim()) || fallbackVersion,
        sourceUrl,
        body: body || '',
      },
      { backup: true },
    );

    return saved;
  }
}
