import fs from 'node:fs';
import path from 'node:path';
import { predatesBoot, resolveRealPathForMatch } from './config.mjs';

export const INDEPENDENT_KERNEL = 'independent';
export const DAEMON_DESCRIPTOR_FILE = 'agy-prime-memory-daemon.json';
export const HOST_DESCRIPTOR_FILE = 'prime-host.json';
export const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

export function createContractError(statusCode, code, message, { managed = false } = {}) {
  const err = new Error(message || code);
  err.statusCode = statusCode;
  err.code = code;
  if (managed) err.managed = true;
  return err;
}

export function isManagedConfig(cfg) {
  return Boolean(cfg && typeof cfg === 'object' && cfg.libraryBinding !== undefined && cfg.libraryBinding !== null);
}

export function getConfiguredMemoryDir(cfg) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return '';
  return typeof cfg.memoryDir === 'string' ? cfg.memoryDir.trim() : '';
}

export function assertIndependentKernel(
  cfg,
  { managed = isManagedConfig(cfg), managedErrorCode = 'library_binding_requires_independent_kernel' } = {},
) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw createContractError(400, 'invalid_config', 'Invalid Prime Memory configuration', { managed });
  }
  if (cfg.kernel !== undefined && cfg.kernel !== INDEPENDENT_KERNEL) {
    if (managed) {
      throw createContractError(
        400,
        managedErrorCode,
        'Managed libraryBinding requires independent kernel',
        { managed: true },
      );
    }
    throw createContractError(
      400,
      'unsupported_kernel',
      'Only the independent kernel is supported',
    );
  }
  if (managed && cfg.kernel !== INDEPENDENT_KERNEL) {
    throw createContractError(
      400,
      managedErrorCode,
      'Managed libraryBinding requires independent kernel',
      { managed: true },
    );
  }
  return INDEPENDENT_KERNEL;
}

export function normalizeExpectedBinding(bindingOrCfg) {
  if (!bindingOrCfg || typeof bindingOrCfg !== 'object') return null;
  const raw = 'libraryBinding' in bindingOrCfg ? bindingOrCfg.libraryBinding : bindingOrCfg;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw createContractError(
      400,
      'invalid_library_binding',
      'Invalid libraryBinding configuration',
      { managed: true },
    );
  }
  const library_id = typeof raw.library_id === 'string' ? raw.library_id.trim() : '';
  const generation = typeof raw.generation === 'string' ? raw.generation.trim() : '';
  if (!library_id || !generation) {
    throw createContractError(
      400,
      'invalid_library_binding',
      'Managed libraryBinding requires non-empty library_id and generation',
      { managed: true },
    );
  }
  return { library_id, generation };
}

export function assertManagedDaemonConfig(cfg) {
  const binding = normalizeExpectedBinding(cfg);
  if (!binding) return null;
  assertIndependentKernel(cfg, {
    managed: true,
    managedErrorCode: 'library_binding_requires_independent_kernel',
  });
  const memDir = getConfiguredMemoryDir(cfg);
  if (!memDir) {
    throw createContractError(
      400,
      'managed_memory_dir_missing',
      'Managed daemon requires an existing memory directory',
      { managed: true },
    );
  }
  let stat;
  try {
    stat = fs.lstatSync(memDir);
    if (stat.isDirectory()) {
      for (const name of ['prime.sqlite', 'migration.json']) {
        const part = fs.lstatSync(path.join(memDir, name));
        if (!part.isFile() || part.size === 0) {
          stat = null;
          break;
        }
      }
    }
  } catch {
    stat = null;
  }
  if (!stat || !stat.isDirectory()) {
    throw createContractError(
      400,
      'managed_memory_dir_missing',
      'Managed daemon memory directory does not exist',
      { managed: true },
    );
  }
  return { binding, memoryDir: memDir };
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function formatHostForUrl(host) {
  const h = String(host || '127.0.0.1').trim() || '127.0.0.1';
  if (h.includes(':') && !(h.startsWith('[') && h.endsWith(']'))) {
    return `[${h}]`;
  }
  return h;
}

export function isLoopbackHost(rawHost) {
  if (rawHost === undefined || rawHost === null || rawHost === '') return true;
  const candidate = String(rawHost).trim();
  if (!candidate) return true;
  const unwrapped =
    candidate.startsWith('[') && candidate.endsWith(']')
      ? candidate.slice(1, -1).trim()
      : candidate;
  return ALLOWED_LOOPBACK_HOSTS.has(unwrapped.toLowerCase());
}

export function normalizeListenHost(rawHost, logger) {
  const candidate = rawHost != null ? String(rawHost).trim() : '';
  if (!candidate) return '127.0.0.1';
  const unwrapped =
    candidate.startsWith('[') && candidate.endsWith(']')
      ? candidate.slice(1, -1).trim()
      : candidate;
  const lower = unwrapped.toLowerCase();
  if (ALLOWED_LOOPBACK_HOSTS.has(lower)) {
    return lower;
  }
  const msg = `[agy-prime-memory] daemon.host "${candidate}" is not a loopback address; falling back to 127.0.0.1`;
  logger?.warn?.(msg);
  process.stderr.write(`${msg}\n`);
  return '127.0.0.1';
}

export function isAllowedLocalHost(hostHeader, boundPort, listenHost = '127.0.0.1') {
  if (typeof hostHeader !== 'string') return false;
  const normalized = hostHeader.trim().toLowerCase();
  if (!normalized) return false;
  if (!Number.isInteger(boundPort) || boundPort <= 0) return false;

  const allowedHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
  if (typeof listenHost === 'string' && listenHost.trim()) {
    const raw = listenHost.trim().toLowerCase();
    allowedHosts.add(formatHostForUrl(raw).toLowerCase());
  }

  for (const h of allowedHosts) {
    if (normalized === `${h}:${boundPort}`) return true;
    if (boundPort === 80 && normalized === h) return true;
  }
  return false;
}

export function resolveDescriptorMemoryDir(desc) {
  if (!desc || typeof desc !== 'object') return { ok: true, dir: '' };
  const hasMemoryDir =
    Object.hasOwn(desc, 'memoryDir') && desc.memoryDir !== undefined && desc.memoryDir !== null;
  const hasAliasDir =
    Object.hasOwn(desc, 'dshMemoryDir') && desc.dshMemoryDir !== undefined && desc.dshMemoryDir !== null;
  if (hasMemoryDir && typeof desc.memoryDir !== 'string') return { ok: false, dir: '' };
  if (hasAliasDir && typeof desc.dshMemoryDir !== 'string') return { ok: false, dir: '' };
  const memDir = hasMemoryDir ? desc.memoryDir.trim() : '';
  const aliasDir = hasAliasDir ? desc.dshMemoryDir.trim() : '';
  if (hasMemoryDir && hasAliasDir) {
    if (memDir && aliasDir) {
      if (resolveRealPathForMatch(memDir) !== resolveRealPathForMatch(aliasDir)) {
        return { ok: false, dir: '' };
      }
      return { ok: true, dir: memDir };
    }
    if (memDir || aliasDir) {
      return { ok: false, dir: '' };
    }
    return { ok: true, dir: '' };
  }
  return { ok: true, dir: memDir || aliasDir };
}

export function getDescriptorMemoryDir(desc) {
  const resolved = resolveDescriptorMemoryDir(desc);
  return resolved.ok ? resolved.dir : '';
}

function readJsonDescriptorFile(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function readDaemonDescriptor(daemonFile) {
  return readJsonDescriptorFile(daemonFile);
}

export function readHostDescriptor(memoryDirOrFile) {
  if (typeof memoryDirOrFile !== 'string' || !memoryDirOrFile.trim()) return null;
  const target = memoryDirOrFile.trim().toLowerCase().endsWith('.json')
    ? memoryDirOrFile.trim()
    : path.join(memoryDirOrFile.trim(), HOST_DESCRIPTOR_FILE);
  return readJsonDescriptorFile(target);
}

export function buildHostDescriptor({ identity, ready, port, host, pid = process.pid }) {
  return {
    library_id: identity.library_id,
    generation: identity.generation,
    ready: Boolean(ready),
    port,
    host,
    pid,
  };
}

export function buildDaemonDescriptor({
  port,
  host,
  token,
  pid = process.pid,
  ready,
  codeVersion,
  identity,
  configPath,
  memoryDir,
  soulDataDir,
  excludedWorkspaces,
  startedAt,
}) {
  return {
    port,
    host,
    token,
    pid,
    ready: Boolean(ready),
    codeVersion,
    library_id: identity.library_id,
    generation: identity.generation,
    configPath,
    dshMemoryDir: memoryDir,
    soulDataDir,
    excludedWorkspaces,
    startedAt,
  };
}

export function buildEngineSelfCheck({
  ready,
  identity,
  capabilities,
  configPath,
  memoryDir,
  soulDataDir,
  excludedWorkspaces,
  pid = process.pid,
}) {
  const dir = typeof memoryDir === 'string' ? memoryDir : '';
  return {
    ok: true,
    pid,
    ready: Boolean(ready),
    kernel: INDEPENDENT_KERNEL,
    capabilities,
    ...identity,
    configPath,
    dshMemoryDir: dir,
    memoryDir: dir,
    soulDataDir,
    excludedWorkspaces,
  };
}

export function buildDaemonHealthResponse({
  ready,
  selfCheck = null,
  memoryDir = '',
  codeVersion,
  managed = false,
  pid = process.pid,
}) {
  const fallbackDir = typeof memoryDir === 'string' ? memoryDir : '';
  if (!ready || !selfCheck) {
    return {
      ok: true,
      ready: false,
      pid,
      kernel: INDEPENDENT_KERNEL,
      dshMemoryDir: fallbackDir,
      memoryDir: fallbackDir,
      codeVersion,
      ...(managed ? { managed: true } : {}),
    };
  }
  const resolvedDir = selfCheck.memoryDir || fallbackDir;
  return {
    ...selfCheck,
    pid,
    ready: Boolean(selfCheck.ready),
    kernel: INDEPENDENT_KERNEL,
    memoryDir: resolvedDir,
    dshMemoryDir: selfCheck.dshMemoryDir || resolvedDir,
    codeVersion,
    ...(managed ? { managed: true } : {}),
  };
}

export function buildSourceSelfCheckResponse({
  ready,
  identity,
  grant,
  capabilities,
  contextAuthorized,
  visibleCount,
  pid = process.pid,
}) {
  return {
    ok: true,
    ready: Boolean(ready),
    pid,
    ...identity,
    source_id: grant.source,
    grant_id: grant.grant_id,
    capabilities,
    ...(contextAuthorized ? { visible_count: visibleCount } : {}),
    rights: contextAuthorized ? grant.rights : grant.rights.filter((r) => r !== 'context'),
  };
}

export function isValidIdentityValue(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    value === value.trim() &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}

export function hasValidIndependentDescriptor(
  info,
  { expectedBinding = null, expectedMemoryDir = '' } = {},
) {
  if (!info || typeof info !== 'object' || Array.isArray(info)) return false;
  if (!Number.isInteger(info.port) || info.port <= 0 || info.port > 65535) return false;
  if (typeof info.token !== 'string' || !info.token) return false;
  if (typeof info.host !== 'string' || !info.host.trim() || !isLoopbackHost(info.host)) return false;
  if (info.ready !== true || predatesBoot(info.startedAt)) return false;
  if (info.kernel !== undefined && info.kernel !== INDEPENDENT_KERNEL) return false;
  if (!isValidIdentityValue(info.library_id) || !isValidIdentityValue(info.generation)) return false;
  if (!Number.isSafeInteger(info.pid) || info.pid <= 0 || !isPidAlive(info.pid)) return false;

  if (expectedBinding) {
    if (info.library_id !== expectedBinding.library_id) return false;
    if (info.generation !== expectedBinding.generation) return false;
  }

  const infoMem = resolveDescriptorMemoryDir(info);
  if (!infoMem.ok || !infoMem.dir) return false;
  if (
    expectedMemoryDir &&
    resolveRealPathForMatch(infoMem.dir) !== resolveRealPathForMatch(expectedMemoryDir)
  ) {
    return false;
  }
  return true;
}

export function matchesExpectedDaemon(
  info,
  health,
  { expectedBinding = null, expectedMemoryDir = '' } = {},
) {
  if (!hasValidIndependentDescriptor(info, { expectedBinding, expectedMemoryDir })) return false;
  if (!health || typeof health !== 'object' || Array.isArray(health)) return false;
  if (health.ok !== true || health.ready !== true) return false;
  if (health.kernel !== INDEPENDENT_KERNEL) return false;
  if (!Number.isSafeInteger(health.pid) || health.pid <= 0) return false;
  if (health.pid !== info.pid || !isPidAlive(health.pid)) return false;
  if (!isValidIdentityValue(health.library_id) || !isValidIdentityValue(health.generation)) return false;
  if (health.library_id !== info.library_id || health.generation !== info.generation) return false;

  const infoMem = resolveDescriptorMemoryDir(info);
  const healthMem = resolveDescriptorMemoryDir(health);
  if (!infoMem.ok || !infoMem.dir || !healthMem.ok || !healthMem.dir) return false;
  const normInfoDir = resolveRealPathForMatch(infoMem.dir);
  const normHealthDir = resolveRealPathForMatch(healthMem.dir);
  if (normInfoDir !== normHealthDir) return false;
  if (expectedMemoryDir && normHealthDir !== resolveRealPathForMatch(expectedMemoryDir)) {
    return false;
  }
  return true;
}

export function isValidHookDaemonDescriptor(
  daemon,
  { binding = null, expectedMemoryDir = '' } = {},
) {
  if (
    !hasValidIndependentDescriptor(daemon, {
      expectedBinding: binding,
      expectedMemoryDir,
    })
  ) {
    return false;
  }
  if (binding && daemon.host !== '127.0.0.1') {
    return false;
  }
  return true;
}
