import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function expandHome(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

export function formatHostForUrl(host) {
  const h = String(host || '127.0.0.1').trim() || '127.0.0.1';
  return h.includes(':') && !(h.startsWith('[') && h.endsWith(']')) ? `[${h}]` : h;
}

export function resolveRealPathForMatch(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, '');
    try {
      s = decodeURIComponent(s);
    } catch {
      // keep raw string if percent-encoding is malformed
    }
    if (process.platform === 'win32' && /^\/+[a-zA-Z]:/.test(s)) {
      s = s.replace(/^\/+/, '');
    }
  }
  s = expandHome(s);
  if (!s) return '';

  const resolved = path.resolve(s);
  let real = resolved;
  try {
    real = fs.realpathSync.native(resolved);
  } catch {
    // Walk up to the deepest existing ancestor so symlinks/junctions still resolve
    // even when the leaf path does not exist yet.
    const tail = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      tail.push(path.basename(cur));
      cur = parent;
      try {
        const ancestorReal = fs.realpathSync.native(cur);
        real = path.join(ancestorReal, ...tail.reverse());
        break;
      } catch {
        // continue walking up
      }
    }
  }

  if (process.platform === 'win32') {
    if (real.startsWith('\\\\?\\UNC\\')) {
      real = `\\\\${real.slice(8)}`;
    } else if (real.startsWith('\\\\?\\')) {
      real = real.slice(4);
    }
  }

  const root = path.parse(real).root;
  if (real !== root) {
    while (real.length > root.length && (real.endsWith(path.sep) || real.endsWith('/'))) {
      real = real.slice(0, -1);
    }
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function extractWorkspaceCandidates(input, out = []) {
  if (!input) return out;
  if (typeof input === 'string') {
    if (input.trim()) out.push(input);
    return out;
  }
  if (Array.isArray(input)) {
    for (const item of input) {
      extractWorkspaceCandidates(item, out);
    }
    return out;
  }
  if (typeof input === 'object') {
    const keys = [
      'workspacePath',
      'cwd',
      'projectPath',
      'workspaceRoots',
      'workspacePaths',
      'transcriptPath',
    ];
    for (const key of keys) {
      if (input[key] !== undefined && input[key] !== null) {
        extractWorkspaceCandidates(input[key], out);
      }
    }
  }
  return out;
}

export function isExcludedWorkspacePath(candidatePath, excludedWorkspaces) {
  if (!Array.isArray(excludedWorkspaces) || excludedWorkspaces.length === 0) return false;
  const candidates = extractWorkspaceCandidates(candidatePath);
  if (candidates.length === 0) return false;

  const normalizedExcluded = [];
  for (const rawExcl of excludedWorkspaces) {
    const normExcl = resolveRealPathForMatch(rawExcl);
    if (normExcl) normalizedExcluded.push(normExcl);
  }
  if (normalizedExcluded.length === 0) return false;

  for (const rawCand of candidates) {
    const normCand = resolveRealPathForMatch(rawCand);
    if (!normCand) continue;
    for (const excl of normalizedExcluded) {
      if (normCand === excl) return true;
      const prefix = excl.endsWith(path.sep) ? excl : `${excl}${path.sep}`;
      if (normCand.startsWith(prefix)) return true;
    }
  }
  return false;
}

function isSamePath(a, b) {
  const normA = path.resolve(a);
  const normB = path.resolve(b);
  return process.platform === 'win32'
    ? normA.toLowerCase() === normB.toLowerCase()
    : normA === normB;
}

function resolveDshHome() {
  const envHome = process.env.DSH_HOME?.trim();
  if (envHome) return path.resolve(expandHome(envHome));
  return path.join(os.homedir(), '.dsh');
}

export function inferDefaultPluginSlug() {
  const pluginsDir = path.join(os.homedir(), '.gemini', 'config', 'plugins');
  const envRoot = process.env.PLUGIN_ROOT?.trim();
  const rootDir = envRoot ? path.resolve(expandHome(envRoot)) : REPO_ROOT;
  if (isSamePath(path.dirname(rootDir), pluginsDir)) {
    const slug = path.basename(rootDir);
    if (slug && slug !== '.' && slug !== '..') {
      return slug;
    }
  }
  return 'prime-memory';
}

export function resolvePluginDataDir() {
  const envData = process.env.PLUGIN_DATA?.trim();
  if (envData) return path.resolve(expandHome(envData));
  return path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'plugin_data',
    inferDefaultPluginSlug(),
  );
}

export function resolveDefaultMemoryDir() {
  const dshMemDir = path.join(resolveDshHome(), 'memory');
  if (
    fs.existsSync(path.join(dshMemDir, 'memory.db')) ||
    fs.existsSync(path.join(dshMemDir, 'records'))
  ) {
    return dshMemDir;
  }
  return path.join(resolvePluginDataDir(), 'memory');
}

export function resolveDefaultPkgDir() {
  const repoCandidate = path.join(REPO_ROOT, 'node_modules', 'dsh-prime-memory');
  const candidates = [repoCandidate];

  const envRoot = process.env.PLUGIN_ROOT?.trim();
  if (envRoot) {
    const rootCandidate = path.join(
      path.resolve(expandHome(envRoot)),
      'node_modules',
      'dsh-prime-memory',
    );
    if (!isSamePath(rootCandidate, repoCandidate)) {
      candidates.push(rootCandidate);
    }
  }

  const runtimeDir = path.join(resolvePluginDataDir(), 'runtime');
  const runtimeCandidate = path.join(runtimeDir, 'node_modules', 'dsh-prime-memory');
  candidates.push(
    runtimeCandidate,
    path.join(resolveDshHome(), 'profiles', 'desktop', 'node_modules', 'dsh-prime-memory'),
  );

  for (const candidate of candidates) {
    if (!fs.existsSync(path.join(candidate, 'dist', 'index.js'))) continue;
    if (isSamePath(candidate, runtimeCandidate)) {
      const cordisPkg = path.join(runtimeDir, 'node_modules', '@deepseek-ai', 'cordis', 'package.json');
      if (!fs.existsSync(cordisPkg)) continue;
    }
    return candidate;
  }
  return repoCandidate;
}

export const DEFAULT_CONFIG = {
  dshMemoryDir: '',
  dshPrimeMemoryPkg: '',
  mode: 'auto', // 'auto' | 'work' | 'chat' | 'off'
  excludedWorkspaces: [],
  recall: {
    enabled: true,
    includePersona: true,
    includeSceneNav: true,
    maxResults: 6,
    scoreThreshold: 0.25,
    maxCharsPerMemory: 600,
    maxTotalRecallChars: 4000,
    timeoutMs: 1400,
    decayHalfLifeDays: 30,
  },
  distill: {
    enabled: true,
    backend: 'agy-cli', // 'agy-cli' | 'direct'
    minMessages: 4,
    idleSeconds: 180,
    maxInputChars: 48000,
    agyCli: {
      bin: '',
      model: 'gemini-4-hydrogen-low',
      effort: 'low',
      timeoutMs: 120000,
      autoCleanConversations: true,
    },
    direct: {
      baseURL: 'https://api.deepseek.com/v1',
      apiKey: '',
      model: 'deepseek-chat',
      temperature: 0,
      timeoutMs: 120000,
    },
  },
  embedding: {
    mirror: 'https://hf-mirror.com',
    proxy: '',
    allowLocalModels: true,
    remote: {
      enabled: false,
      baseURL: '',
      apiKey: '',
      model: '',
      dimensions: 0,
      inputType: '',
    },
  },
  daemon: {
    host: '127.0.0.1',
    port: 0,
    logFile: '',
  },
  soul: {
    enabled: true,
    dataDir: '',
    userName: '',
    applyToSubagents: false,
    periodicAnchorTurns: 12,
    reinjectOnCompact: true,
    temporalAwareness: true,
    reunionGapMinutes: 240,
    chatBadgeStyle: 'none', // 'none' | 'inline_badge'
  },
  sessions: {
    enabled: true,
    includeDsh: true,
    dbPath: '',
    syncIntervalMs: 20000,
  },
};

function deepMerge(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export function resolveConfigPath() {
  const envCfg = process.env.AGY_PRIME_MEMORY_CONFIG?.trim();
  if (envCfg) return path.resolve(expandHome(envCfg));

  const dataDir = resolvePluginDataDir();
  const dataCfg = path.join(dataDir, 'config.json');
  if (fs.existsSync(dataCfg)) return dataCfg;

  const envRoot = process.env.PLUGIN_ROOT?.trim();
  const resolvedEnvRoot = envRoot ? path.resolve(expandHome(envRoot)) : '';
  if (resolvedEnvRoot) {
    const rootCfg = path.join(resolvedEnvRoot, 'config.json');
    if (fs.existsSync(rootCfg)) return rootCfg;
  }

  if (!resolvedEnvRoot || isSamePath(resolvedEnvRoot, REPO_ROOT)) {
    const repoCfg = path.join(REPO_ROOT, 'config.json');
    if (fs.existsSync(repoCfg)) return repoCfg;
  }

  // Isolated instance/sandbox: when PLUGIN_DATA is explicitly overridden to a
  // non-default directory, never fall back to host plugin or legacy configs.
  const defaultDataDir = path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'plugin_data',
    'prime-memory',
  );
  if (process.env.PLUGIN_DATA?.trim() && !isSamePath(dataDir, defaultDataDir)) {
    return dataCfg;
  }

  const pluginCfg = path.join(
    os.homedir(),
    '.gemini',
    'config',
    'plugins',
    'prime-memory',
    'config.json',
  );
  if (fs.existsSync(pluginCfg)) return pluginCfg;

  const legacyCfg = path.join(resolveDshHome(), 'agy-prime-memory.json');
  if (fs.existsSync(legacyCfg)) return legacyCfg;

  return dataCfg;
}

export function loadPluginConfig() {
  const cfgPath = resolveConfigPath();
  let userCfg = {};
  try {
    if (fs.existsSync(cfgPath)) {
      userCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
    }
  } catch (err) {
    process.stderr.write(`[agy-prime-memory] Failed to parse config ${cfgPath}: ${err.message}\n`);
  }

  const merged = deepMerge(DEFAULT_CONFIG, userCfg);
  const dataDir = resolvePluginDataDir();

  const rawMemDir = typeof merged.dshMemoryDir === 'string' ? merged.dshMemoryDir.trim() : '';
  merged.dshMemoryDir = rawMemDir ? path.resolve(expandHome(rawMemDir)) : resolveDefaultMemoryDir();

  const rawPkgDir =
    typeof merged.dshPrimeMemoryPkg === 'string' ? merged.dshPrimeMemoryPkg.trim() : '';
  merged.dshPrimeMemoryPkg = rawPkgDir
    ? path.resolve(expandHome(rawPkgDir))
    : resolveDefaultPkgDir();

  merged._dataDir = dataDir;
  merged._configPath = cfgPath;
  merged._daemonFile = path.join(merged.dshMemoryDir, 'agy-prime-memory-daemon.json');
  merged._lockFile = path.join(merged.dshMemoryDir, 'agy-prime-memory-daemon.lock');
  merged._cursorFile = path.join(merged.dshMemoryDir, 'agy-transcript-cursors.json');

  const rawLogFile = typeof merged.daemon?.logFile === 'string' ? merged.daemon.logFile.trim() : '';
  merged._logFile = rawLogFile
    ? path.resolve(expandHome(rawLogFile))
    : path.join(merged.dshMemoryDir, 'agy-prime-memory.log');

  const rawSoulDir = typeof merged.soul?.dataDir === 'string' ? merged.soul.dataDir.trim() : '';
  const cfgSiblingSouls = path.join(path.dirname(cfgPath), 'souls');
  merged._soulDataDir = rawSoulDir
    ? path.resolve(expandHome(rawSoulDir))
    : fs.existsSync(cfgSiblingSouls)
      ? cfgSiblingSouls
      : path.join(dataDir, 'souls');

  const rawSessionDb =
    typeof merged.sessions?.dbPath === 'string' ? merged.sessions.dbPath.trim() : '';
  merged._sessionIndexDb = rawSessionDb
    ? path.resolve(expandHome(rawSessionDb))
    : path.join(dataDir, 'sessions-index.db');

  return merged;
}
