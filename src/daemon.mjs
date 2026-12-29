import './esm-shim-register.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { loadPluginConfig } from './config.mjs';
import { ensureRuntimeInstalledForBoot } from './runtime-setup.mjs';

const LOCK_WAIT_TIMEOUT_MS = 15_000;
const STALE_EMPTY_LOCK_MS = 3_000;

function readLockPid(lockFile) {
  try {
    const raw = fs.readFileSync(lockFile, 'utf8').trim();
    if (!raw) return null;
    if (/^\d+$/.test(raw)) return Number.parseInt(raw, 10);
    const parsed = JSON.parse(raw);
    return Number.isInteger(parsed?.pid) ? parsed.pid : null;
  } catch {
    return null;
  }
}

function tryAcquireLockOnce(lockFile) {
  try {
    const fd = fs.openSync(lockFile, 'wx');
    try {
      fs.writeFileSync(
        fd,
        `${JSON.stringify({ pid: process.pid, startedAt: Date.now() })}\n`,
        'utf8',
      );
    } catch (writeErr) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
      try {
        fs.unlinkSync(lockFile);
      } catch {
        // ignore
      }
      throw writeErr;
    }
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err?.code === 'EEXIST') return false;
    throw err;
  }
}

function releaseOwnedLock(lockFile) {
  try {
    if (fs.existsSync(lockFile) && readLockPid(lockFile) === process.pid) {
      fs.unlinkSync(lockFile);
    }
  } catch {
    // ignore
  }
}

async function runDaemon() {
  if (process.env.PRIME_MEMORY_BYPASS === '1') {
    process.exit(0);
  }

  await ensureRuntimeInstalledForBoot();
  const {
    startDaemonEngineServer,
    probeHealthyDaemon,
    waitForHealthyDaemon,
    isPidAlive,
    getCodeVersion,
    handleFatalStartupError,
  } = await import('./server.mjs');

  try {
    const cfg = loadPluginConfig();
    fs.mkdirSync(cfg.dshMemoryDir, { recursive: true });
    const lockFile = cfg._lockFile || path.join(cfg.dshMemoryDir, 'agy-prime-memory-daemon.lock');

    // Fast path: an active healthy daemon is already serving (probeHealthyDaemon auto-restarts on codeVersion mismatch).
    const existing = await probeHealthyDaemon(cfg._daemonFile, 1200);
    if (existing) {
      process.stderr.write(
        `[agy-prime-memory] Singleton daemon already alive (pid=${existing.pid}, port=${existing.port}, codeVersion=${existing.codeVersion || getCodeVersion()}); exiting cleanly.\n`,
      );
      process.exit(0);
    }

    let acquired = tryAcquireLockOnce(lockFile);
    if (!acquired) {
      // Allow a brief window in case the lock winner just opened the file and is writing its PID.
      let lockPid = readLockPid(lockFile);
      if (lockPid === null) {
        await new Promise((r) => setTimeout(r, 60));
        lockPid = readLockPid(lockFile);
      }

      let isStale = false;
      if (lockPid !== null) {
        isStale = !isPidAlive(lockPid);
      } else {
        try {
          const stat = fs.statSync(lockFile);
          isStale = Date.now() - stat.mtimeMs > STALE_EMPTY_LOCK_MS;
        } catch (statErr) {
          isStale = statErr?.code === 'ENOENT';
        }
      }

      if (isStale) {
        // Atomic rename eliminates stale-lock unlink TOCTOU race: only ONE contender wins the rename.
        const staleTmp = `${lockFile}.stale.${process.pid}.${Date.now()}`;
        let wonRename = false;
        let alreadyGone = false;
        try {
          fs.renameSync(lockFile, staleTmp);
          wonRename = true;
        } catch (renameErr) {
          if (renameErr?.code === 'ENOENT') {
            alreadyGone = true;
          }
        }

        if (wonRename) {
          const renamedPid = readLockPid(staleTmp);
          if (renamedPid !== null && renamedPid !== process.pid && isPidAlive(renamedPid)) {
            try {
              fs.renameSync(staleTmp, lockFile);
            } catch {
              try {
                fs.unlinkSync(staleTmp);
              } catch {
                // ignore
              }
            }
          } else {
            try {
              fs.unlinkSync(staleTmp);
            } catch {
              // ignore
            }
            const healthyAfterClean = await probeHealthyDaemon(cfg._daemonFile, 1200);
            if (healthyAfterClean) {
              process.stderr.write(
                `[agy-prime-memory] Singleton daemon already alive after stale lock cleanup (pid=${healthyAfterClean.pid}, port=${healthyAfterClean.port}); exiting cleanly.\n`,
              );
              process.exit(0);
            }
            acquired = tryAcquireLockOnce(lockFile);
          }
        } else if (alreadyGone) {
          const healthyAfterGone = await probeHealthyDaemon(cfg._daemonFile, 1200);
          if (healthyAfterGone) {
            process.stderr.write(
              `[agy-prime-memory] Singleton daemon already alive during lock recovery (pid=${healthyAfterGone.pid}, port=${healthyAfterGone.port}); exiting cleanly.\n`,
            );
            process.exit(0);
          }
          acquired = tryAcquireLockOnce(lockFile);
        }
      }
    }

    if (!acquired) {
      // Lock loser: wait up to 15s for the active winner to reach ready: true, then exit 0 cleanly.
      const readyDaemon = await waitForHealthyDaemon(cfg._daemonFile, LOCK_WAIT_TIMEOUT_MS);
      if (readyDaemon) {
        process.stderr.write(
          `[agy-prime-memory] Existing singleton daemon is ready (pid=${readyDaemon.pid}, port=${readyDaemon.port}); lock loser exiting cleanly.\n`,
        );
        process.exit(0);
      }
      process.stderr.write(
        `[agy-prime-memory] Timed out waiting for existing daemon lock holder (${lockFile}).\n`,
      );
      process.exit(1);
    }

    // Lock winner: boot engine + HTTP server and clean up lock + daemon descriptor only if owned.
    try {
      await startDaemonEngineServer({
        cfg,
        httpOnly: true,
        onCleanup: () => releaseOwnedLock(lockFile),
      });
    } catch (bootErr) {
      releaseOwnedLock(lockFile);
      throw bootErr;
    }
  } catch (err) {
    handleFatalStartupError(err);
  }
}

runDaemon();
