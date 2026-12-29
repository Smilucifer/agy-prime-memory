import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  resolveConfigPath,
  resolveDefaultPkgDir,
  resolvePluginDataDir,
} from './config.mjs';

export const MIN_NODE = [22, 16, 0];
export const RUNTIME_DEPS_MAP = {
  'dsh-prime-memory': '^0.37.1',
  '@deepseek-ai/cordis': '^4.3.0',
};
export const NPM_INSTALL_ARGS = ['install', '--omit=dev', '--no-audit', '--no-fund'];

const DEFAULT_NPM_TIMEOUT_MS = 180_000;
const DEFAULT_NPM_MAX_BUFFER = 16 * 1024 * 1024;
const DEFAULT_LOCK_STALE_MS = 240_000;
const DEFAULT_LOCK_POLL_INTERVAL_MS = 500;
const DEFAULT_LOCK_WAIT_MAX_MS = 190_000;
const READY_MARKER_FILE = '.runtime-ready.json';
const TRANSIENT_LOCK_ERR_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

function parseNodeVersion(ver) {
  const parts = String(ver || '')
    .replace(/^v/, '')
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

export function isNodeVersionSupported(ver) {
  const [maj, min, pat] = parseNodeVersion(ver);
  if (maj !== MIN_NODE[0]) return maj > MIN_NODE[0];
  if (min !== MIN_NODE[1]) return min > MIN_NODE[1];
  return pat >= MIN_NODE[2];
}

function isExistingFile(filePath) {
  try {
    return Boolean(filePath) && fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function normalizePathCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isRuntimeDirComplete(runtimeDir) {
  const markerPath = path.join(runtimeDir, READY_MARKER_FILE);
  if (
    !isExistingFile(markerPath) ||
    !isExistingFile(path.join(runtimeDir, 'node_modules', 'dsh-prime-memory', 'dist', 'index.js')) ||
    !isExistingFile(path.join(runtimeDir, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'))
  ) {
    return false;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object') return false;
    if (parsed.platform !== process.platform || parsed.arch !== process.arch) return false;
    const deps = parsed.deps;
    if (!deps || typeof deps !== 'object') return false;
    for (const [k, v] of Object.entries(RUNTIME_DEPS_MAP)) {
      if (deps[k] !== v) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function clearRuntimeReadyMarker(runtimeDir) {
  const markerPath = path.join(runtimeDir, READY_MARKER_FILE);
  try {
    fs.unlinkSync(markerPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }
}

export function writeRuntimeReadyMarker(runtimeDir) {
  const markerPath = path.join(runtimeDir, READY_MARKER_FILE);
  const tmpPath = `${markerPath}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const payload = `${JSON.stringify(
    {
      deps: RUNTIME_DEPS_MAP,
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      installedAt: new Date().toISOString(),
    },
    null,
    2,
  )}\n`;
  fs.writeFileSync(tmpPath, payload, 'utf8');
  try {
    fs.renameSync(tmpPath, markerPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

export function findNpmCliJs() {
  const envExecPath = process.env.npm_execpath?.trim();
  if (
    envExecPath &&
    /^npm(?:-cli)?\.(?:c?js|mjs)$/i.test(path.basename(envExecPath)) &&
    isExistingFile(envExecPath)
  ) {
    return envExecPath;
  }

  const execCandidates = [process.execPath];
  try {
    const realExec = fs.realpathSync(process.execPath);
    if (realExec && !execCandidates.includes(realExec)) {
      execCandidates.push(realExec);
    }
  } catch {}

  for (const execBin of execCandidates) {
    const dir = path.dirname(execBin);
    const bundledWin = path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (isExistingFile(bundledWin)) return bundledWin;
    const bundledPosix = path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (isExistingFile(bundledPosix)) return bundledPosix;
  }
  return null;
}

export function findNpmCmdInPath() {
  const pathEnv = process.env.PATH || process.env.Path || '';
  if (!pathEnv) return null;
  const dirs = pathEnv
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  for (const dir of dirs) {
    for (const binName of ['npm.exe', 'npm.cmd']) {
      const candidate = path.join(dir, binName);
      if (isExistingFile(candidate)) {
        return path.resolve(candidate);
      }
    }
  }
  return null;
}

function findUnixNpmBin() {
  const sibling = path.join(path.dirname(process.execPath), 'npm');
  if (isExistingFile(sibling)) {
    return sibling;
  }
  return 'npm';
}

export function quoteCmdArg(arg) {
  const escaped = String(arg)
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

export function ensureRuntimePackageJson(installDir) {
  fs.mkdirSync(installDir, { recursive: true });
  const runtimePkgJson = path.join(installDir, 'package.json');
  let existing = {};
  if (fs.existsSync(runtimePkgJson)) {
    const raw = fs.readFileSync(runtimePkgJson, 'utf8').replace(/^\uFEFF/, '');
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
      }
    } catch (err) {
      const backupPath = `${runtimePkgJson}.bak-${Date.now()}`;
      try {
        fs.copyFileSync(runtimePkgJson, backupPath);
        process.stderr.write(
          `[agy-prime-memory] Failed to parse ${runtimePkgJson} (${err.message}); backed up to ${backupPath} and recreating.\n`,
        );
      } catch (bakErr) {
        process.stderr.write(
          `[agy-prime-memory] Failed to parse ${runtimePkgJson} (${err.message}); backup failed (${bakErr.message}), recreating.\n`,
        );
      }
      existing = {};
    }
  }
  const existingDeps =
    existing.dependencies &&
    typeof existing.dependencies === 'object' &&
    !Array.isArray(existing.dependencies)
      ? existing.dependencies
      : {};
  const nextPkg = {
    ...existing,
    name: existing.name || 'agy-prime-memory-runtime',
    private: true,
    dependencies: {
      ...existingDeps,
      ...RUNTIME_DEPS_MAP,
    },
  };
  fs.writeFileSync(runtimePkgJson, `${JSON.stringify(nextPkg, null, 2)}\n`, 'utf8');
}

export function runNpmInstall(
  installDir,
  npmArgs = NPM_INSTALL_ARGS,
  { stdioMode = 'inherit', timeoutMs = DEFAULT_NPM_TIMEOUT_MS } = {},
) {
  const isWin = process.platform === 'win32';
  const useStderrPipe = stdioMode === 'stderr';
  const spawnOpts = {
    cwd: installDir,
    stdio: useStderrPipe ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    ...(useStderrPipe ? { windowsHide: true, maxBuffer: DEFAULT_NPM_MAX_BUFFER } : {}),
  };
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    spawnOpts.timeout = timeoutMs;
  }

  let res;
  const npmCliJs = findNpmCliJs();
  if (npmCliJs) {
    res = spawnSync(process.execPath, [npmCliJs, ...npmArgs], spawnOpts);
  } else if (isWin) {
    const npmWinPath = findNpmCmdInPath();
    if (npmWinPath && /\.exe$/i.test(npmWinPath)) {
      res = spawnSync(npmWinPath, npmArgs, spawnOpts);
    } else {
      const comspec = process.env.ComSpec || 'cmd.exe';
      const npmToken = npmWinPath ? quoteCmdArg(npmWinPath) : 'npm';
      const cmdLine = `"${[npmToken, ...npmArgs.map(quoteCmdArg)].join(' ')}"`;
      res = spawnSync(comspec, ['/d', '/v:off', '/s', '/c', cmdLine], {
        ...spawnOpts,
        windowsVerbatimArguments: true,
      });
    }
  } else {
    res = spawnSync(findUnixNpmBin(), npmArgs, spawnOpts);
  }

  if (useStderrPipe) {
    if (res.stdout && res.stdout.length > 0) {
      process.stderr.write(res.stdout);
    }
    if (res.stderr && res.stderr.length > 0) {
      process.stderr.write(res.stderr);
    }
  }

  if (res.error) {
    if (res.error.code === 'ETIMEDOUT') {
      throw new Error(`npm install timed out after ${timeoutMs}ms`);
    }
    throw new Error(`Failed to invoke npm: ${res.error.message}`);
  }
  if (typeof res.status === 'number' && res.status !== 0) {
    throw new Error(`npm install exited with status ${res.status}`);
  }
  if (res.status === null && res.signal) {
    throw new Error(`npm install terminated by signal ${res.signal}`);
  }
}

export async function withRuntimeSetupLock(
  runtimeDir,
  fn,
  {
    shortCircuitWhenReady = true,
    lockStaleMs = DEFAULT_LOCK_STALE_MS,
    lockPollIntervalMs = DEFAULT_LOCK_POLL_INTERVAL_MS,
    lockWaitMaxMs = DEFAULT_LOCK_WAIT_MAX_MS,
  } = {},
) {
  fs.mkdirSync(runtimeDir, { recursive: true });
  const lockPath = path.join(runtimeDir, '.setup.lock');
  const nonce = Math.random().toString(36).slice(2);
  const lockContent = `${JSON.stringify({
    pid: process.pid,
    timestamp: new Date().toISOString(),
    nonce,
  })}\n`;

  let hasLock = false;
  const waitDeadline = Date.now() + lockWaitMaxMs;
  let staleClearAttempts = 0;

  try {
    while (!hasLock) {
      if (shortCircuitWhenReady && !fs.existsSync(lockPath) && isRuntimeDirComplete(runtimeDir)) {
        return { skippedReady: true };
      }

      try {
        const fd = fs.openSync(lockPath, 'wx');
        try {
          fs.writeFileSync(fd, lockContent, 'utf8');
        } catch (writeErr) {
          try {
            fs.closeSync(fd);
          } catch {}
          try {
            fs.unlinkSync(lockPath);
          } catch {}
          throw writeErr;
        }
        fs.closeSync(fd);
        hasLock = true;
        break;
      } catch (err) {
        if (TRANSIENT_LOCK_ERR_CODES.has(err?.code)) {
          if (Date.now() >= waitDeadline) {
            if (shortCircuitWhenReady && isRuntimeDirComplete(runtimeDir)) {
              return { skippedReady: true };
            }
            throw new Error(`Timed out acquiring runtime setup lock (${lockPath}: ${err.code})`);
          }
          await new Promise((resolve) => setTimeout(resolve, lockPollIntervalMs));
          continue;
        }

        if (err?.code !== 'EEXIST') {
          throw err;
        }

        let stat;
        try {
          stat = fs.statSync(lockPath);
        } catch (statErr) {
          if (statErr?.code === 'ENOENT' || TRANSIENT_LOCK_ERR_CODES.has(statErr?.code)) {
            if (Date.now() >= waitDeadline) {
              if (shortCircuitWhenReady && isRuntimeDirComplete(runtimeDir)) {
                return { skippedReady: true };
              }
              throw new Error(`Timed out waiting for runtime setup lock (${lockPath})`);
            }
            await new Promise((resolve) => setTimeout(resolve, Math.min(100, lockPollIntervalMs)));
            continue;
          }
          throw statErr;
        }

        if (Date.now() - stat.mtimeMs > lockStaleMs) {
          staleClearAttempts += 1;
          if (staleClearAttempts > 5) {
            throw new Error(`Failed to clear stale runtime setup lock (${lockPath})`);
          }
          // Rename stale lock before unlinking to narrow concurrent unlink races and handle Windows locks cleanly.
          const staleTrashPath = `${lockPath}.stale-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
          try {
            fs.renameSync(lockPath, staleTrashPath);
            for (let uAttempt = 0; uAttempt < 2; uAttempt += 1) {
              try {
                fs.unlinkSync(staleTrashPath);
                break;
              } catch (uErr) {
                if (uErr?.code === 'ENOENT') break;
                if (uAttempt === 0 && TRANSIENT_LOCK_ERR_CODES.has(uErr?.code)) {
                  await new Promise((resolve) => setTimeout(resolve, 50));
                } else {
                  process.stderr.write(
                    `[agy-prime-memory] Warning: could not remove stale lock artifact ${staleTrashPath}: ${uErr?.message || uErr}\n`,
                  );
                  break;
                }
              }
            }
          } catch (renameErr) {
            if (renameErr?.code !== 'ENOENT' && !TRANSIENT_LOCK_ERR_CODES.has(renameErr?.code)) {
              throw renameErr;
            }
            if (Date.now() >= waitDeadline) {
              throw new Error(`Timed out clearing stale runtime setup lock (${lockPath})`);
            }
            await new Promise((resolve) => setTimeout(resolve, lockPollIntervalMs));
          }
          continue;
        }

        if (Date.now() >= waitDeadline) {
          if (shortCircuitWhenReady && isRuntimeDirComplete(runtimeDir)) {
            return { skippedReady: true };
          }
          throw new Error(`Timed out waiting for runtime setup lock (${lockPath})`);
        }

        await new Promise((resolve) => setTimeout(resolve, lockPollIntervalMs));
      }
    }

    if (shortCircuitWhenReady && isRuntimeDirComplete(runtimeDir)) {
      return { skippedReady: true };
    }

    return { skippedReady: false, value: await fn() };
  } finally {
    if (hasLock) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          if (fs.readFileSync(lockPath, 'utf8') === lockContent) {
            fs.unlinkSync(lockPath);
          }
          break;
        } catch (cleanupErr) {
          if (cleanupErr?.code === 'ENOENT') break;
          if (!TRANSIENT_LOCK_ERR_CODES.has(cleanupErr?.code)) break;
          if (attempt < 2) {
            await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
          }
        }
      }
    }
  }
}

export async function ensureRuntimeInstalledForBoot({
  isAlreadyInstalled,
  installer,
  lockStaleMs = DEFAULT_LOCK_STALE_MS,
  lockPollIntervalMs = DEFAULT_LOCK_POLL_INTERVAL_MS,
  lockWaitMaxMs = DEFAULT_LOCK_WAIT_MAX_MS,
} = {}) {
  if (process.env.PRIME_MEMORY_BYPASS === '1') {
    return { action: 'bypass' };
  }

  if (process.env.AGY_PRIME_MEMORY_AUTO_SETUP === '0') {
    return { action: 'disabled' };
  }

  const cfgPath = resolveConfigPath();
  if (cfgPath && fs.existsSync(cfgPath)) {
    try {
      const raw = fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof parsed.dshPrimeMemoryPkg === 'string' &&
        parsed.dshPrimeMemoryPkg.trim().length > 0
      ) {
        return { action: 'explicit-config' };
      }
    } catch (err) {
      process.stderr.write(
        `[agy-prime-memory] Auto-setup skipped: failed to parse ${cfgPath} (${err.message}). Fix config.json before retrying.\n`,
      );
      return { action: 'invalid-config', error: err.message };
    }
  }

  const runtimeDir = path.join(resolvePluginDataDir(), 'runtime');
  const pkgDir = path.join(runtimeDir, 'node_modules', 'dsh-prime-memory');
  const expectedEntry = path.join(pkgDir, 'dist', 'index.js');
  const expectedCordis = path.join(runtimeDir, 'node_modules', '@deepseek-ai', 'cordis', 'package.json');

  const runtimeLockPath = path.join(runtimeDir, '.setup.lock');
  const alreadyInstalled =
    typeof isAlreadyInstalled === 'function'
      ? isAlreadyInstalled()
      : (() => {
          const detected = resolveDefaultPkgDir();
          if (normalizePathCompare(detected) === normalizePathCompare(pkgDir)) {
            return !fs.existsSync(runtimeLockPath) && isRuntimeDirComplete(runtimeDir);
          }
          return isExistingFile(path.join(detected, 'dist', 'index.js'));
        })();
  if (alreadyInstalled) {
    return { action: 'already-installed' };
  }

  if (!isNodeVersionSupported(process.versions.node)) {
    process.stderr.write(
      `[agy-prime-memory] Auto-setup skipped: Node.js >= ${MIN_NODE.join('.')} is required (current: v${process.versions.node}).\n`,
    );
    return { action: 'unsupported-node' };
  }

  try {
    const lockRes = await withRuntimeSetupLock(
      runtimeDir,
      async () => {
        clearRuntimeReadyMarker(runtimeDir);
        process.stderr.write(
          `[agy-prime-memory] First launch: installing runtime dependencies into ${runtimeDir}...\n`,
        );

        if (typeof installer === 'function') {
          await installer(runtimeDir);
        } else {
          ensureRuntimePackageJson(runtimeDir);
          runNpmInstall(runtimeDir, NPM_INSTALL_ARGS, {
            stdioMode: 'stderr',
            timeoutMs: DEFAULT_NPM_TIMEOUT_MS,
          });
        }

        if (!isExistingFile(expectedEntry) || !isExistingFile(expectedCordis)) {
          throw new Error(
            `Runtime setup finished but required packages are incomplete in ${runtimeDir}`,
          );
        }

        writeRuntimeReadyMarker(runtimeDir);

        process.stderr.write(
          `[agy-prime-memory] Runtime dependencies installed successfully (${pkgDir}).\n`,
        );
        return { action: 'installed', pkgDir };
      },
      {
        shortCircuitWhenReady: true,
        lockStaleMs,
        lockPollIntervalMs,
        lockWaitMaxMs,
      },
    );

    if (lockRes.skippedReady) {
      return { action: 'already-installed' };
    }
    return lockRes.value;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[agy-prime-memory] Auto-setup failed: ${message}\n` +
        `[agy-prime-memory] You can install runtime dependencies manually by running:\n` +
        `  node ./scripts/setup.mjs --target=data\n` +
        `  (or set AGY_PRIME_MEMORY_AUTO_SETUP=0 to disable auto-setup)\n`,
    );
    return { action: 'failed', error: message };
  }
}
