import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// A numeric PID can be reassigned at boot. Keep a margin for clock rounding;
// unversioned locks still require the normal live-process and health checks.
export function predatesBoot(startedAt) {
  return Number.isFinite(startedAt) && startedAt > 0 &&
    startedAt < Date.now() - os.uptime() * 1000 - 30_000;
}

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

export function extractWorkspaceCandidates(input, out = []) {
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
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const trimmedA = a.trim();
  const trimmedB = b.trim();
  if (!trimmedA || !trimmedB) return false;
  const normA = path.resolve(trimmedA);
  const normB = path.resolve(trimmedB);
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
  return path.join(resolvePluginDataDir(), 'memory');
}

function resolveLegacyMemoryDir() {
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
    modelEnabled: false,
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

  return dataCfg;
}

function configError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

export function normalizeLibraryBinding(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw configError('invalid_library_binding', 'libraryBinding must be an object with library_id and generation');
  }
  const keys = Object.keys(raw);
  if (keys.length !== 2 || !Object.hasOwn(raw, 'library_id') || !Object.hasOwn(raw, 'generation')) {
    throw configError('invalid_library_binding', 'libraryBinding must contain only library_id and generation');
  }
  const check = (value, field) => {
    if (
      typeof value !== 'string' ||
      !value.length ||
      value.length > 256 ||
      value !== value.trim() ||
      /[\x00-\x1f\x7f]/.test(value)
    ) {
      throw configError('invalid_library_binding', `Invalid libraryBinding.${field}`);
    }
    return value;
  };
  return Object.freeze({
    library_id: check(raw.library_id, 'library_id'),
    generation: check(raw.generation, 'generation'),
  });
}

// A host may refer to the external primary config. Keep path and identity
// pinned even when the host launches before the login supervisor.
function linkedPrimary(file, host) {
  const binding = normalizeLibraryBinding(host.libraryBinding);
  const rawDir = host.memoryDir;
  if (
    host.kernel !== 'independent' ||
    typeof rawDir !== 'string' ||
    !rawDir.trim() ||
    !path.isAbsolute(rawDir.trim()) ||
    typeof host.managedConfig !== 'string' ||
    !host.managedConfig.trim()
  ) {
    throw configError('invalid_managed_config');
  }
  const dir = path.resolve(rawDir.trim());
  const baseDir = path.basename(dir);
  const isPrimaryBase = process.platform === 'win32'
    ? baseDir.toLowerCase() === 'primary'
    : baseDir === 'primary';
  if (!isPrimaryBase) {
    throw configError('invalid_managed_config');
  }
  const expected = path.join(path.dirname(dir), 'primary.json');
  if (!isSamePath(host.managedConfig, expected) || isSamePath(file, expected)) {
    throw configError('invalid_managed_config');
  }
  let expectedStat;
  try {
    expectedStat = fs.lstatSync(expected);
  } catch {
    throw configError('invalid_managed_config');
  }
  if (!expectedStat.isFile()) {
    throw configError('invalid_managed_config');
  }
  let config;
  try {
    config = JSON.parse(fs.readFileSync(expected, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw configError('invalid_managed_config');
  }
  if (
    !config ||
    typeof config !== 'object' ||
    Array.isArray(config) ||
    config.kernel !== 'independent' ||
    typeof config.memoryDir !== 'string' ||
    !config.memoryDir.trim() ||
    !path.isAbsolute(config.memoryDir.trim()) ||
    !isSamePath(config.memoryDir, dir) ||
    config.libraryBinding?.library_id !== binding.library_id ||
    config.libraryBinding?.generation !== binding.generation ||
    Object.hasOwn(config, 'managedConfig')
  ) {
    throw configError('managed_config_mismatch');
  }
  return { config, expected };
}

export function loadPluginConfig({ requireProjectLabConfig = false } = {}) {
  const explicitCfg = process.env.AGY_PRIME_MEMORY_CONFIG?.trim();
  let cfgPath = resolveConfigPath();
  const dataDir = resolvePluginDataDir();
  const defaultDataCfg = path.join(dataDir, 'config.json');
  const cfgExists = fs.existsSync(cfgPath);
  if (explicitCfg && !cfgExists && !isSamePath(cfgPath, defaultDataCfg)) {
    throw configError('missing_explicit_config', 'Explicit AGY_PRIME_MEMORY_CONFIG file does not exist');
  }
  let userCfg = {};
  try {
    if (cfgExists) {
      userCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
    }
  } catch (err) {
    throw new Error('Cannot read library binding. Check config.json', { cause: err });
  }
  if (!userCfg || typeof userCfg !== 'object' || Array.isArray(userCfg)) throw Error('Invalid library config');

  // Never infer an experimental store from plugin defaults or legacy settings.
  if (requireProjectLabConfig && (!explicitCfg || !path.isAbsolute(explicitCfg) ||
      userCfg.kernel !== 'independent' || typeof userCfg.memoryDir !== 'string' ||
      !path.isAbsolute(userCfg.memoryDir) || Object.hasOwn(userCfg, 'managedConfig') ||
      Object.hasOwn(userCfg, 'libraryBinding'))) {
    throw configError('project_lab_required');
  }

  // AGY may replace/remove its default config during an uninstall or upgrade.
  // A previously installed Windows pair must not revert to fresh provisioning.
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const host = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'prime-memory', 'config.json');
    const fallback = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'prime-memory', 'config.json');
    if (isSamePath(cfgPath, host) || isSamePath(cfgPath, fallback)) {
      const installed = path.join(process.env.LOCALAPPDATA, 'PrimeMemory');
      const primary = path.join(installed, 'primary.json');
      if ((fs.existsSync(primary) || fs.existsSync(path.join(installed, 'identities.json'))) &&
          !isSamePath(userCfg.managedConfig, primary)) throw configError('managed_config_mismatch');
    }
  }
  const linkedHost = Object.hasOwn(userCfg, 'managedConfig');
  if (linkedHost) {
    const linked = linkedPrimary(cfgPath, userCfg);
    userCfg = linked.config;
    cfgPath = linked.expected;
  }
  // An installed pair keeps pins separate from its editable role configs.
  const parent = path.dirname(cfgPath);
  const baseName = path.basename(cfgPath);
  const roleMatch = process.platform === 'win32'
    ? /^(primary|personal)\.json$/i.exec(baseName)
    : /^(primary|personal)\.json$/.exec(baseName);
  const role = roleMatch ? roleMatch[1].toLowerCase() : '';
  const pins = path.join(parent, 'identities.json');
  const managedRole = role && (linkedHost || Object.hasOwn(userCfg, 'libraryBinding') ||
    fs.existsSync(pins) || fs.existsSync(path.join(parent, 'paused')));
  if (managedRole) {
    let parsedPins;
    try {
      if (!fs.lstatSync(pins).isFile()) throw configError('invalid_managed_config');
      parsedPins = JSON.parse(fs.readFileSync(pins, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      throw configError('invalid_managed_config');
    }
    if (!parsedPins || typeof parsedPins !== 'object' || Array.isArray(parsedPins)) {
      throw configError('invalid_managed_config');
    }
    const expected = normalizeLibraryBinding(parsedPins[role]);
    const actual = normalizeLibraryBinding(userCfg.libraryBinding);
    if (
      actual.library_id !== expected.library_id ||
      actual.generation !== expected.generation ||
      typeof userCfg.memoryDir !== 'string' ||
      !userCfg.memoryDir.trim() ||
      !path.isAbsolute(userCfg.memoryDir.trim()) ||
      !isSamePath(userCfg.memoryDir, path.join(parent, role))
    ) {
      throw configError('managed_config_mismatch');
    }
    if (fs.existsSync(path.join(parent, 'paused'))) throw configError('managed_library_paused');
  }
  const hasBinding = Object.hasOwn(userCfg, 'libraryBinding');
  let libraryBinding;
  if (hasBinding) {
    libraryBinding = normalizeLibraryBinding(userCfg.libraryBinding);
    if (userCfg.kernel !== undefined && userCfg.kernel !== 'independent') {
      throw configError('invalid_library_binding', 'libraryBinding requires independent kernel');
    }
    if (
      typeof userCfg.memoryDir !== 'string' ||
      !userCfg.memoryDir.trim() ||
      /[\x00-\x1f\x7f]/.test(userCfg.memoryDir)
    ) {
      throw configError('invalid_library_binding', 'libraryBinding requires explicit memoryDir');
    }
  }

  const merged = deepMerge(structuredClone(DEFAULT_CONFIG), userCfg);

  // Existing hosts explicitly bound to a legacy directory stay on their
  // adapter. A clean install never probes other products' home directories.
  const legacyBinding = !userCfg.memoryDir && (userCfg.dshMemoryDir || userCfg.dshPrimeMemoryPkg ||
    fs.existsSync(path.join(resolveDefaultMemoryDir(), 'memory.db')));
  merged.kernel = userCfg.kernel ?? (legacyBinding ? 'legacy' : 'independent');
  if (!['independent','legacy'].includes(merged.kernel)) throw Error('Unsupported kernel');
  const native = merged.kernel === 'independent';
  if (hasBinding && !native) {
    throw configError('invalid_library_binding', 'libraryBinding requires independent kernel');
  }
  if (!native && !fs.existsSync(path.join(REPO_ROOT, 'src', 'engine.mjs'))) {
    throw Error('Legacy library requires the compatibility distribution. Use a separate directory for the independent kernel.');
  }
  const rawMemDir = native ? merged.memoryDir ?? merged.dshMemoryDir : merged.dshMemoryDir;
  merged.dshMemoryDir = rawMemDir?.trim() ? path.resolve(expandHome(rawMemDir))
    : native ? resolveDefaultMemoryDir() : resolveLegacyMemoryDir();

  const rawPkgDir =
    typeof merged.dshPrimeMemoryPkg === 'string' ? merged.dshPrimeMemoryPkg.trim() : '';
  merged.dshPrimeMemoryPkg = native ? '' : rawPkgDir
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

  if (native) {
    merged.memoryDir = merged.dshMemoryDir;
    merged._sessionIndexDb = path.join(merged.memoryDir, 'prime.sqlite');
    merged._soulDataDir = path.join(merged.memoryDir, 'souls');
    merged.sessions.includeDsh = false;
  }
  if (hasBinding) {
    merged.libraryBinding = libraryBinding;
  }
  return merged;
}
