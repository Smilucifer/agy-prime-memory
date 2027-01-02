import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SUPERVISE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'supervise.mjs');
const TMP_BASE = fs.realpathSync.native(os.tmpdir());

// Isolate test process sandbox BEFORE importing any PM module (never mutate PRIME_MEMORY_BYPASS globally).
const TEST_SANDBOX = fs.mkdtempSync(path.join(TMP_BASE, 'pm-sup-sandbox-'));
const ORIG_ENV = {
  PLUGIN_DATA: process.env.PLUGIN_DATA,
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  AGY_PRIME_MEMORY_CONFIG: process.env.AGY_PRIME_MEMORY_CONFIG,
  DSH_HOME: process.env.DSH_HOME,
};
process.env.PLUGIN_DATA = path.join(TEST_SANDBOX, 'plugin-data');
process.env.HOME = path.join(TEST_SANDBOX, 'home');
process.env.USERPROFILE = path.join(TEST_SANDBOX, 'home');
process.env.AGY_PRIME_MEMORY_CONFIG = path.join(TEST_SANDBOX, 'unused-config.json');
process.env.DSH_HOME = path.join(TEST_SANDBOX, 'dsh-home');

const { CoreStore } = await import('../src/core-store.mjs');
const { __internal: supInternal } = await import('../scripts/supervise.mjs');

after(() => {
  for (const [k, v] of Object.entries(ORIG_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(TEST_SANDBOX, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function makeSupervisorEnv(sandboxDir, overrides = {}) {
  const env = { ...process.env };
  const stripPattern =
    /^(PLUGIN_DATA|HOME|USERPROFILE|AGY_PRIME_MEMORY_CONFIG|DSH_HOME|HF_HUB_OFFLINE|PRIME_MEMORY_BYPASS)$/i;
  for (const key of Object.keys(env)) {
    if (stripPattern.test(key)) delete env[key];
  }
  return {
    ...env,
    // Keep PRIME_MEMORY_BYPASS=1 in inherited env to verify supervise.mjs strips it for child daemons.
    PRIME_MEMORY_BYPASS: '1',
    PLUGIN_DATA: path.join(sandboxDir, 'plugin-data'),
    HOME: path.join(sandboxDir, 'home'),
    USERPROFILE: path.join(sandboxDir, 'home'),
    AGY_PRIME_MEMORY_CONFIG: path.join(sandboxDir, 'unused-default-config.json'),
    DSH_HOME: path.join(sandboxDir, 'dsh-home'),
    HF_HUB_OFFLINE: '1',
    PM_SUPERVISOR_POLL_MS: '200',
    PM_SUPERVISOR_BASE_BACKOFF_MS: '200',
    PM_SUPERVISOR_MAX_BACKOFF_MS: '1000',
    PM_SUPERVISOR_STABLE_RESET_MS: '6000',
    PM_SUPERVISOR_STATUS_TTL_MS: '4000',
    ...overrides,
  };
}

function runCli(args, env, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', SUPERVISE_SCRIPT, ...args], {
      cwd: REPO_ROOT,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(`CLI timed out (${args.join(' ')}):\n${stderr}`));
    }, timeoutMs);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      let json = null;
      try {
        json = JSON.parse(stdout);
      } catch {
        // non-json stdout
      }
      resolve({ code, signal, stdout, stderr, json });
    });
  });
}

function spawnSupervisor(root, env, repo = REPO_ROOT) {
  const child = spawn(process.execPath, ['--no-warnings', path.join(repo, 'scripts', 'supervise.mjs'), root], {
    cwd: repo,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c) => {
    stderr += c.toString('utf8');
  });
  child.stdout.resume();
  return { child, getStderr: () => stderr };
}

async function waitForExit(child, timeoutMs = 10_000) {
  if (!child) return null;
  if (child.exitCode !== null) return child.exitCode;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for child pid=${child.pid} to exit`));
    }, timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function waitForPidDead(pid, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await delay(80);
  }
  return !isPidAlive(pid);
}

async function shutdownRoleDaemon(roleDir) {
  const daemonFile = path.join(roleDir, 'agy-prime-memory-daemon.json');
  if (!fs.existsSync(daemonFile)) return;
  let desc;
  try {
    desc = JSON.parse(fs.readFileSync(daemonFile, 'utf8'));
  } catch {
    return;
  }
  const pid = Number.isInteger(desc?.pid) ? desc.pid : null;
  if (!pid || pid === process.pid || !isPidAlive(pid)) return;
  if (typeof desc?.host === 'string' && Number.isInteger(desc?.port) && typeof desc?.token === 'string') {
    await new Promise((resolve) => {
      const req = http.request(
        {
          hostname: desc.host,
          port: desc.port,
          family: 4,
          method: 'POST',
          path: '/api/v1/shutdown',
          headers: {
            Host: `${desc.host}:${desc.port}`,
            Authorization: `Bearer ${desc.token}`,
            Connection: 'close',
          },
        },
        (res) => {
          res.resume();
          res.on('end', resolve);
        },
      );
      req.setTimeout(1500, () => {
        req.destroy();
        resolve();
      });
      req.on('error', () => resolve());
      req.end();
    });
    if (await waitForPidDead(pid, 3500)) return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // ignore
  }
  await waitForPidDead(pid, 2500);
}

async function waitForStatus(root, predicate, timeoutMs = 20_000) {
  const statusPath = path.join(root, 'status.json');
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    if (fs.existsSync(statusPath)) {
      try {
        last = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
        if (predicate(last)) return last;
      } catch {
        // mid-read or not ready
      }
    }
    await delay(120);
  }
  throw new Error(
    `Timed out waiting for status condition. Last status: ${JSON.stringify(last, null, 2)}`,
  );
}

function createRoleFixture(root, role, { createDb = true, migrationPhase = 'active', bindingOverride = null, Store = CoreStore } = {}) {
  const roleDir = path.join(root, role);
  fs.mkdirSync(roleDir, { recursive: true });
  let identity = {
    library_id: `synthetic-lib-${role}-00000000-0000-4000-8000-000000000001`,
    generation: `synthetic-gen-${role}-00000000-0000-4000-8000-000000000002`,
  };
  if (createDb) {
    const store = new Store(roleDir);
    identity = store.identity();
    store.close();
  }
  if (migrationPhase !== null) {
    fs.writeFileSync(
      path.join(roleDir, 'migration.json'),
      JSON.stringify({ phase: migrationPhase, ...identity }, null, 2),
      'utf8',
    );
  }
  const binding = bindingOverride ? { ...identity, ...bindingOverride } : identity;
  const config = {
    kernel: 'independent',
    memoryDir: roleDir,
    mode: 'auto',
    libraryBinding: binding,
    distill: { enabled: false, modelEnabled: false },
    embedding: { allowLocalModels: false, remote: { enabled: false } },
    soul: { enabled: false },
    daemon: { host: '127.0.0.1', port: 0 },
  };
  fs.writeFileSync(path.join(root, `${role}.json`), JSON.stringify(config, null, 2), 'utf8');
  return { roleDir, identity, binding };
}

function writeIdentitiesFile(root, identities, { bom = false } = {}) {
  const raw = `${bom ? '\uFEFF' : ''}${JSON.stringify(identities, null, 2)}`;
  fs.writeFileSync(path.join(root, 'identities.json'), raw, 'utf8');
}

function createDualFixture(t, opts = {}) {
  const root = fs.mkdtempSync(path.join(TMP_BASE, 'pm-sup-fixture-'));
  const sandbox = fs.mkdtempSync(path.join(TMP_BASE, 'pm-sup-env-'));
  const primary = createRoleFixture(root, 'primary', opts.primary);
  const personal = createRoleFixture(root, 'personal', opts.personal);
  if (opts.identities !== false) {
    const pinsPayload =
      opts.identities && typeof opts.identities === 'object'
        ? opts.identities
        : { primary: primary.binding, personal: personal.binding };
    writeIdentitiesFile(root, pinsPayload, { bom: Boolean(opts.identitiesBom) });
  }
  const trackedSupervisors = [];
  const trackedPids = new Set();

  t.after(async () => {
    for (const sup of trackedSupervisors) {
      if (sup && sup.exitCode === null) {
        try {
          sup.kill('SIGKILL');
        } catch {
          // ignore
        }
        await waitForExit(sup, 4000).catch(() => {});
      }
    }
    await shutdownRoleDaemon(primary.roleDir);
    await shutdownRoleDaemon(personal.roleDir);
    for (const pid of trackedPids) {
      if (!pid || pid === process.pid) continue;
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore
        }
        await waitForPidDead(pid, 2000);
      }
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  return {
    root,
    sandbox,
    env: makeSupervisorEnv(sandbox, opts.env),
    primary,
    personal,
    trackSupervisor(child) {
      trackedSupervisors.push(child);
    },
    trackPid(pid) {
      if (Number.isInteger(pid) && pid > 0) trackedPids.add(pid);
    },
  };
}

test('missing library cannot create empty DB and invalid migration/binding refuses launch', async (t) => {
  const f = createDualFixture(t, {
    primary: { createDb: true, migrationPhase: 'active' },
    personal: { createDb: false, migrationPhase: 'active' },
  });
  const personalDb = path.join(f.personal.roleDir, 'prime.sqlite');
  assert.equal(fs.existsSync(personalDb), false);

  // Read-only --once must report missing_library and NOT create prime.sqlite or status.json.
  const onceRes = await runCli([f.root, '--once'], f.env);
  assert.equal(onceRes.code, 1);
  assert.equal(onceRes.json?.ok, false);
  assert.equal(onceRes.json?.roles?.personal?.state, 'offline');
  assert.equal(onceRes.json?.roles?.personal?.reason, 'missing_library');
  assert.equal(fs.existsSync(personalDb), false, '--once must never create prime.sqlite');
  assert.equal(fs.existsSync(path.join(f.root, 'status.json')), false, '--once must be read-only');

  // Start supervisor: primary boots cleanly, personal stays offline without creating empty prime.sqlite.
  const sup = spawnSupervisor(f.root, f.env);
  f.trackSupervisor(sup.child);

  const st = await waitForStatus(
    f.root,
    (s) => s.roles?.primary?.state === 'ok' && s.roles?.personal?.reason === 'missing_library',
    20_000,
  );
  f.trackPid(st.roles.primary.pid);

  assert.equal(st.ready, false);
  assert.equal(st.ok, false);
  assert.equal(st.roles.primary.state, 'ok');
  assert.equal(st.roles.personal.state, 'offline');
  assert.equal(st.roles.personal.reason, 'missing_library');
  assert.equal(fs.existsSync(personalDb), false, 'Supervisor must NEVER initialize an empty prime.sqlite');

  // Verify no daemon token leaked into status.json or supervisor.log.
  const primaryDesc = JSON.parse(
    fs.readFileSync(path.join(f.primary.roleDir, 'agy-prime-memory-daemon.json'), 'utf8'),
  );
  const rawStatus = fs.readFileSync(path.join(f.root, 'status.json'), 'utf8');
  assert.equal(rawStatus.includes(primaryDesc.token), false, 'status.json must never contain daemon token');
  const rawLog = fs.readFileSync(path.join(f.root, 'logs', 'supervisor.log'), 'utf8');
  assert.equal(rawLog.includes(primaryDesc.token), false, 'supervisor.log must never contain daemon token');

  // --status reflects not ready.
  const statusCli = await runCli([f.root, '--status'], f.env);
  assert.equal(statusCli.code, 1);
  assert.equal(statusCli.json?.ready, false);
  assert.equal(statusCli.json?.stale, false);
  assert.equal(statusCli.json?.supervisorAlive, true);

  // Also verify non-active migration phase and mismatched libraryBinding are refused.
  const badRoot = fs.mkdtempSync(path.join(TMP_BASE, 'pm-sup-bad-'));
  t.after(() => fs.rmSync(badRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  const badPrimary = createRoleFixture(badRoot, 'primary', { createDb: true, migrationPhase: 'verified' });
  const badPersonal = createRoleFixture(badRoot, 'personal', {
    createDb: true,
    migrationPhase: 'active',
    bindingOverride: { library_id: 'wrong-library-id-00000000-0000-4000-8000-000000000099' },
  });
  writeIdentitiesFile(badRoot, { primary: badPrimary.binding, personal: badPersonal.binding });
  const badOnce = await runCli([badRoot, '--once'], f.env);
  assert.equal(badOnce.code, 1);
  assert.equal(badOnce.json?.roles?.primary?.reason, 'migration_not_active');
  assert.equal(badOnce.json?.roles?.personal?.reason, 'migration_library_id_mismatch');
});

test('dual daemon supervision, singleton, --once read-only, independent crash restart, and stale status TTL', async (t) => {
  const f = createDualFixture(t);
  const sup = spawnSupervisor(f.root, f.env);
  f.trackSupervisor(sup.child);

  // Wait for both roles to reach healthy ready state (proves PRIME_MEMORY_BYPASS was stripped).
  const initial = await waitForStatus(
    f.root,
    (s) => s.ok === true && s.ready === true && s.roles?.primary?.state === 'ok' && s.roles?.personal?.state === 'ok',
    20_000,
  );
  const primaryPid1 = initial.roles.primary.pid;
  const personalPid1 = initial.roles.personal.pid;
  f.trackPid(primaryPid1);
  f.trackPid(personalPid1);

  assert.notEqual(primaryPid1, personalPid1);
  assert.equal(initial.supervisorPid, sup.child.pid);
  assert.equal(initial.roles.primary.library_id, f.primary.identity.library_id);
  assert.equal(initial.roles.personal.library_id, f.personal.identity.library_id);
  assert.equal(initial.roles.primary.host, '127.0.0.1');
  assert.equal(initial.roles.personal.host, '127.0.0.1');

  // Singleton: second supervisor must immediately fail without taking over status.json.
  const dup = await runCli([f.root], f.env, 5000);
  assert.equal(dup.code, 1, 'Duplicate supervisor must exit non-zero on singleton lock');
  assert.match(dup.stderr, /singleton_locked/i);
  const afterDupStatus = JSON.parse(fs.readFileSync(path.join(f.root, 'status.json'), 'utf8'));
  assert.equal(afterDupStatus.supervisorPid, sup.child.pid);

  // --once read-only live check succeeds for both roles.
  const onceOk = await runCli([f.root, '--once'], f.env);
  assert.equal(onceOk.code, 0, onceOk.stderr);
  assert.equal(onceOk.json?.ok, true);
  assert.equal(onceOk.json?.roles?.primary?.pid, primaryPid1);
  assert.equal(onceOk.json?.roles?.personal?.pid, personalPid1);

  // --status reports fresh & ready.
  const freshStatus = await runCli([f.root, '--status'], f.env);
  assert.equal(freshStatus.code, 0, freshStatus.stderr);
  assert.equal(freshStatus.json?.ready, true);
  assert.equal(freshStatus.json?.stale, false);
  assert.equal(freshStatus.json?.supervisorAlive, true);

  // Supervised crash restart: kill primary ONLY; personal must remain untouched.
  process.kill(primaryPid1, 'SIGKILL');
  assert.equal(await waitForPidDead(primaryPid1, 4000), true);

  const recovered = await waitForStatus(
    f.root,
    (s) =>
      s.roles?.primary?.state === 'ok' &&
      Number.isInteger(s.roles.primary.pid) &&
      s.roles.primary.pid !== primaryPid1 &&
      s.roles?.personal?.state === 'ok',
    20_000,
  );
  const primaryPid2 = recovered.roles.primary.pid;
  f.trackPid(primaryPid2);

  assert.notEqual(primaryPid2, primaryPid1, 'Crashed primary must restart with a new PID');
  assert.equal(recovered.roles.personal.pid, personalPid1, 'Unaffected personal daemon must keep its PID');
  assert.ok(recovered.roles.primary.restartCount >= 1, 'Restart count must increment for crashed role');
  assert.equal(recovered.roles.personal.restartCount, 0, 'Personal restart count must stay 0');

  // Verify live --once confirms restarted primary + untouched personal, and crash was logged.
  const onceAfterCrash = await runCli([f.root, '--once'], f.env);
  assert.equal(onceAfterCrash.code, 0);
  assert.equal(onceAfterCrash.json?.roles?.primary?.pid, primaryPid2);
  assert.equal(onceAfterCrash.json?.roles?.personal?.pid, personalPid1);

  const crashLog = fs.readFileSync(path.join(f.root, 'logs', 'supervisor.log'), 'utf8');
  assert.match(crashLog, /"event":"role_child_exited"/);
  assert.match(crashLog, /"role":"primary"/);

  // Crash supervisor abruptly (SIGKILL) -> singleton lock MUST auto-release so a new supervisor can take over.
  sup.child.kill('SIGKILL');
  await waitForExit(sup.child, 5000);

  // Verify stale status consumer: stale != ready even when supervisorPid is alive.
  const staleRoot = fs.mkdtempSync(path.join(TMP_BASE, 'pm-sup-stale-'));
  t.after(() => fs.rmSync(staleRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  const oldTs = Date.now() - 60_000;
  fs.writeFileSync(
    path.join(staleRoot, 'status.json'),
    JSON.stringify({
      schema: 'pm-supervisor-status.v1',
      root: staleRoot,
      supervisorPid: process.pid,
      updatedAt: new Date(oldTs).toISOString(),
      updatedAtMs: oldTs,
      heartbeatAt: new Date(oldTs).toISOString(),
      heartbeatAtMs: oldTs,
      heartbeatSeq: 5,
      ttlMs: 5000,
      paused: false,
      ok: true,
      ready: true,
      roles: {
        primary: { role: 'primary', state: 'ok', ok: true, ready: true, pid: primaryPid2, port: 12345, reason: 'healthy' },
        personal: { role: 'personal', state: 'ok', ok: true, ready: true, pid: personalPid1, port: 12346, reason: 'healthy' },
      },
    }),
    'utf8',
  );
  const staleCli = await runCli([staleRoot, '--status'], f.env);
  assert.equal(staleCli.code, 1, 'Stale status must never exit 0');
  assert.equal(staleCli.json?.stale, true);
  assert.equal(staleCli.json?.ready, false, 'stale != ready');
  assert.equal(staleCli.json?.reason, 'stale_status');

  // New supervisor starts cleanly after abrupt SIGKILL crash and adopts both live daemons without respawning.
  const sup2 = spawnSupervisor(f.root, f.env);
  f.trackSupervisor(sup2.child);
  const adopted = await waitForStatus(
    f.root,
    (s) => s.supervisorPid === sup2.child.pid && s.ready === true,
    10_000,
  );
  assert.equal(adopted.roles.primary.pid, primaryPid2, 'Re-launched supervisor must adopt live primary');
  assert.equal(adopted.roles.personal.pid, personalPid1, 'Re-launched supervisor must adopt live personal');
});

test('pause marker exits supervisor without killing children and blocks new launches', async (t) => {
  const f = createDualFixture(t);
  const sup = spawnSupervisor(f.root, f.env);
  f.trackSupervisor(sup.child);

  const running = await waitForStatus(
    f.root,
    (s) => s.ok === true && s.ready === true && s.roles?.primary?.state === 'ok' && s.roles?.personal?.state === 'ok',
    20_000,
  );
  const primaryPid = running.roles.primary.pid;
  const personalPid = running.roles.personal.pid;
  f.trackPid(primaryPid);
  f.trackPid(personalPid);

  // Create root/paused -> supervisor must exit 0 cleanly and NOT kill running children.
  fs.writeFileSync(path.join(f.root, 'paused'), 'maintenance\n', 'utf8');
  const exitCode = await waitForExit(sup.child, 8000);
  assert.equal(exitCode, 0, `Supervisor should exit 0 on root/paused:\n${sup.getStderr()}`);

  assert.equal(isPidAlive(primaryPid), true, 'Pause must NOT kill primary daemon');
  assert.equal(isPidAlive(personalPid), true, 'Pause must NOT kill personal daemon');

  // Read-only --once must fail closed on pause while still reporting live role PIDs.
  const oncePaused = await runCli([f.root, '--once'], f.env);
  assert.equal(oncePaused.code, 1);
  assert.equal(oncePaused.json?.paused, true);
  assert.equal(oncePaused.json?.ok, false);
  assert.equal(oncePaused.json?.ready, false);
  assert.equal(oncePaused.json?.reason, 'paused');
  assert.equal(oncePaused.json?.roles?.primary?.pid, primaryPid);
  assert.equal(oncePaused.json?.roles?.personal?.pid, personalPid);

  // --status reports paused and ready: false.
  const statusPaused = await runCli([f.root, '--status'], f.env);
  assert.equal(statusPaused.code, 1);
  assert.equal(statusPaused.json?.paused, true);
  assert.equal(statusPaused.json?.ready, false);

  // Shut down primary while paused, then invoke supervisor -> must exit 0 and NOT relaunch primary.
  await shutdownRoleDaemon(f.primary.roleDir);
  assert.equal(isPidAlive(primaryPid), false);

  const relaunch = await runCli([f.root], f.env, 8000);
  assert.equal(relaunch.code, 0, 'Supervisor started under root/paused must exit 0 cleanly');

  const onceAfter = await runCli([f.root, '--once'], f.env);
  assert.equal(onceAfter.code, 1);
  assert.equal(onceAfter.json?.roles?.primary?.state, 'offline', 'Paused supervisor must not launch primary');
  assert.equal(onceAfter.json?.roles?.personal?.state, 'ok', 'Personal daemon must stay untouched');
  assert.equal(onceAfter.json?.roles?.personal?.pid, personalPid);
});

test('never kills unknown PID, rejects /health redirects, and redacts secrets from logs', async (t) => {
  const f = createDualFixture(t);

  // Start a dummy local HTTP server child process returning 302 redirect on /health.
  const dummyScript = `
    import http from 'node:http';
    const srv = http.createServer((req, res) => {
      res.writeHead(302, { Location: 'http://127.0.0.1:9/evil' });
      res.end();
    });
    srv.listen(0, '127.0.0.1', () => {
      process.stdout.write(String(srv.address().port) + '\\n');
    });
  `;
  const dummy = spawn(process.execPath, ['--input-type=module', '-e', dummyScript], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  f.trackPid(dummy.pid);
  t.after(() => {
    try {
      if (dummy.exitCode === null) dummy.kill('SIGKILL');
    } catch {
      // ignore
    }
  });
  const dummyPort = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('dummy server timeout')), 5000);
    dummy.stdout.on('data', (c) => {
      out += c.toString('utf8');
      if (out.includes('\n')) {
        clearTimeout(timer);
        resolve(Number.parseInt(out.trim(), 10));
      }
    });
  });

  // Write a synthetic descriptor pointing to the dummy unknown PID with a secret token.
  const syntheticSecret = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6';
  fs.writeFileSync(
    path.join(f.personal.roleDir, 'agy-prime-memory-daemon.json'),
    JSON.stringify({
      port: dummyPort,
      host: '127.0.0.1',
      token: syntheticSecret,
      pid: dummy.pid,
      ready: true,
      library_id: f.personal.identity.library_id,
      generation: f.personal.identity.generation,
      configPath: path.join(f.root, 'personal.json'),
      dshMemoryDir: f.personal.roleDir,
    }),
    'utf8',
  );

  // --once must reject redirect without touching dummy PID or leaking secret.
  const onceRes = await runCli([f.root, '--once'], f.env);
  assert.equal(onceRes.code, 1);
  assert.equal(onceRes.json?.roles?.personal?.state, 'offline');
  assert.equal(onceRes.json?.roles?.personal?.reason, 'health_redirect_rejected');
  assert.equal(onceRes.stdout.includes(syntheticSecret), false);
  assert.equal(isPidAlive(dummy.pid), true, 'Unknown PID must never be killed');

  // Supervisor must launch primary, block on personal's live unknown PID without killing it, and never log secret.
  const sup = spawnSupervisor(f.root, f.env);
  f.trackSupervisor(sup.child);

  const st = await waitForStatus(
    f.root,
    (s) => s.roles?.primary?.state === 'ok' && s.roles?.personal?.reason === 'health_redirect_rejected',
    20_000,
  );
  f.trackPid(st.roles.primary.pid);
  assert.equal(isPidAlive(dummy.pid), true, 'Supervisor must NEVER kill unknown PID');
  assert.equal(st.roles.personal.state, 'offline');

  const rawStatus = fs.readFileSync(path.join(f.root, 'status.json'), 'utf8');
  const rawLog = fs.readFileSync(path.join(f.root, 'logs', 'supervisor.log'), 'utf8');
  assert.equal(rawStatus.includes(syntheticSecret), false, 'status.json must not contain token');
  assert.equal(rawLog.includes(syntheticSecret), false, 'supervisor.log must not contain token');
});

test('identities.json is required (BOM tolerant) in all modes, fails closed even when daemons run, and never spawns on mismatch', async (t) => {
  const f = createDualFixture(t, { identities: false });

  // Missing identities.json fails closed in --once without spawning or writing status.json.
  const onceMissing = await runCli([f.root, '--once'], f.env);
  assert.equal(onceMissing.code, 1);
  assert.equal(onceMissing.json?.ok, false);
  assert.equal(onceMissing.json?.ready, false);
  assert.equal(onceMissing.json?.reason, 'missing_identity_pins');
  assert.equal(onceMissing.json?.roles?.primary?.reason, 'missing_identity_pins');
  assert.equal(onceMissing.json?.roles?.personal?.reason, 'missing_identity_pins');

  // Supervisor with missing identities.json must not spawn either role and must report not ready.
  const supMissing = spawnSupervisor(f.root, f.env);
  f.trackSupervisor(supMissing.child);
  const stMissing = await waitForStatus(
    f.root,
    (s) =>
      s.roles?.primary?.reason === 'missing_identity_pins' &&
      s.roles?.personal?.reason === 'missing_identity_pins',
    10_000,
  );
  assert.equal(stMissing.ok, false);
  assert.equal(stMissing.ready, false);
  assert.equal(stMissing.reason, 'missing_identity_pins');
  assert.equal(fs.existsSync(path.join(f.primary.roleDir, 'agy-prime-memory-daemon.json')), false);
  assert.equal(fs.existsSync(path.join(f.personal.roleDir, 'agy-prime-memory-daemon.json')), false);
  const missingLog = fs.readFileSync(path.join(f.root, 'logs', 'supervisor.log'), 'utf8');
  assert.equal(missingLog.includes('"event":"role_spawned"'), false);

  const statusMissing = await runCli([f.root, '--status'], f.env);
  assert.equal(statusMissing.code, 1);
  assert.equal(statusMissing.json?.ok, false);
  assert.equal(statusMissing.json?.ready, false);
  assert.equal(statusMissing.json?.reason, 'missing_identity_pins');

  supMissing.child.kill('SIGKILL');
  await waitForExit(supMissing.child, 5000);

  // Mismatch on personal only: primary launches independently; personal never spawns.
  writeIdentitiesFile(f.root, {
    primary: f.primary.binding,
    personal: { ...f.personal.binding, generation: 'wrong-pin-generation' },
  });
  const sup = spawnSupervisor(f.root, f.env);
  f.trackSupervisor(sup.child);

  const stMismatch = await waitForStatus(
    f.root,
    (s) =>
      s.roles?.primary?.state === 'ok' &&
      s.roles?.personal?.reason === 'identity_pin_generation_mismatch',
    20_000,
  );
  f.trackPid(stMismatch.roles.primary.pid);
  assert.equal(stMismatch.ok, false);
  assert.equal(stMismatch.ready, false);
  assert.equal(
    fs.existsSync(path.join(f.personal.roleDir, 'agy-prime-memory-daemon.json')),
    false,
    'Supervisor must never spawn a role with mismatched identities.json',
  );

  const onceMismatch = await runCli([f.root, '--once'], f.env);
  assert.equal(onceMismatch.code, 1);
  assert.equal(onceMismatch.json?.roles?.primary?.ok, true);
  assert.equal(onceMismatch.json?.roles?.personal?.ok, false);
  assert.equal(onceMismatch.json?.roles?.personal?.reason, 'identity_pin_generation_mismatch');

  const statusMismatch = await runCli([f.root, '--status'], f.env);
  assert.equal(statusMismatch.code, 1);
  assert.equal(statusMismatch.json?.ok, false);
  assert.equal(statusMismatch.json?.ready, false);
  assert.equal(statusMismatch.json?.roles?.primary?.ok, true);
  assert.equal(statusMismatch.json?.roles?.personal?.ok, false);
  assert.equal(statusMismatch.json?.roles?.personal?.reason, 'identity_pin_generation_mismatch');

  // Write matching identities.json so both daemons reach healthy ready state.
  writeIdentitiesFile(f.root, {
    primary: f.primary.binding,
    personal: f.personal.binding,
  });
  const stReady = await waitForStatus(
    f.root,
    (s) =>
      s.ok === true &&
      s.ready === true &&
      s.roles?.primary?.state === 'ok' &&
      s.roles?.personal?.state === 'ok',
    20_000,
  );
  const primaryPid = stReady.roles.primary.pid;
  const personalPid = stReady.roles.personal.pid;
  f.trackPid(primaryPid);
  f.trackPid(personalPid);

  // UTF-8 BOM in identities.json must be tolerated in supervise, --once, and --status.
  writeIdentitiesFile(
    f.root,
    { primary: f.primary.binding, personal: f.personal.binding },
    { bom: true },
  );
  const seqAtBomWrite = JSON.parse(
    fs.readFileSync(path.join(f.root, 'status.json'), 'utf8'),
  ).heartbeatSeq;
  await waitForStatus(
    f.root,
    (s) => s.heartbeatSeq >= seqAtBomWrite + 2 && s.ok === true && s.ready === true,
    10_000,
  );

  const onceBom = await runCli([f.root, '--once'], f.env);
  assert.equal(onceBom.code, 0, onceBom.stderr);
  assert.equal(onceBom.json?.ok, true);
  assert.equal(onceBom.json?.ready, true);
  assert.equal(onceBom.json?.roles?.primary?.pid, primaryPid);
  assert.equal(onceBom.json?.roles?.personal?.pid, personalPid);

  const statusBom = await runCli([f.root, '--status'], f.env);
  assert.equal(statusBom.code, 0, statusBom.stderr);
  assert.equal(statusBom.json?.ok, true);
  assert.equal(statusBom.json?.ready, true);
  assert.equal(statusBom.json?.roles?.primary?.healthOk, true);
  assert.equal(statusBom.json?.roles?.personal?.healthOk, true);

  // Even while both daemons are already running, mismatching identities.json fails closed in all modes.
  writeIdentitiesFile(
    f.root,
    {
      primary: f.primary.binding,
      personal: { ...f.personal.binding, library_id: 'mismatched-running-library-id' },
    },
    { bom: true },
  );
  const onceLiveMismatch = await runCli([f.root, '--once'], f.env);
  assert.equal(onceLiveMismatch.code, 1);
  assert.equal(onceLiveMismatch.json?.ok, false);
  assert.equal(onceLiveMismatch.json?.ready, false);
  assert.equal(onceLiveMismatch.json?.roles?.primary?.ok, true);
  assert.equal(onceLiveMismatch.json?.roles?.personal?.ok, false);
  assert.equal(onceLiveMismatch.json?.roles?.personal?.reason, 'identity_pin_library_id_mismatch');

  const statusLiveMismatch = await runCli([f.root, '--status'], f.env);
  assert.equal(statusLiveMismatch.code, 1);
  assert.equal(statusLiveMismatch.json?.ok, false);
  assert.equal(statusLiveMismatch.json?.ready, false);
  assert.equal(statusLiveMismatch.json?.roles?.primary?.ok, true);
  assert.equal(statusLiveMismatch.json?.roles?.personal?.ok, false);
  assert.equal(statusLiveMismatch.json?.roles?.personal?.reason, 'identity_pin_library_id_mismatch');

  const stLiveMismatch = await waitForStatus(
    f.root,
    (s) =>
      s.ok === false &&
      s.ready === false &&
      s.roles?.personal?.reason === 'identity_pin_library_id_mismatch',
    10_000,
  );
  assert.equal(stLiveMismatch.roles.primary.state, 'ok');
  assert.equal(isPidAlive(primaryPid), true);
  assert.equal(isPidAlive(personalPid), true);

  // Deleting identities.json while daemons are running also fails closed across all modes.
  fs.unlinkSync(path.join(f.root, 'identities.json'));

  const onceLiveMissing = await runCli([f.root, '--once'], f.env);
  assert.equal(onceLiveMissing.code, 1);
  assert.equal(onceLiveMissing.json?.ok, false);
  assert.equal(onceLiveMissing.json?.ready, false);
  assert.equal(onceLiveMissing.json?.reason, 'missing_identity_pins');

  const statusLiveMissing = await runCli([f.root, '--status'], f.env);
  assert.equal(statusLiveMissing.code, 1);
  assert.equal(statusLiveMissing.json?.ok, false);
  assert.equal(statusLiveMissing.json?.ready, false);
  assert.equal(statusLiveMissing.json?.reason, 'missing_identity_pins');

  await waitForStatus(
    f.root,
    (s) =>
      s.ok === false &&
      s.ready === false &&
      s.roles?.primary?.reason === 'missing_identity_pins' &&
      s.roles?.personal?.reason === 'missing_identity_pins',
    10_000,
  );
  assert.equal(isPidAlive(primaryPid), true);
  assert.equal(isPidAlive(personalPid), true);
});

test('--status checks live role PIDs and authenticated health non-mutatingly, and supervisor_stopped is always ok:false ready:false', async (t) => {
  const f = createDualFixture(t);

  // Verify buildSupervisorStatusPayload always sets ok:false ready:false for supervisor_stopped.
  const stoppedPayload = supInternal.buildSupervisorStatusPayload({
    root: f.root,
    supervisorPid: process.pid,
    startedAt: new Date().toISOString(),
    startedAtMs: Date.now(),
    heartbeatSeq: 3,
    ttlMs: 10_000,
    paused: false,
    reasonOverride: 'supervisor_stopped',
    roles: {
      primary: { role: 'primary', state: 'ok', ok: true, ready: true, pid: 1001, reason: 'healthy' },
      personal: { role: 'personal', state: 'ok', ok: true, ready: true, pid: 1002, reason: 'healthy' },
    },
  });
  assert.equal(stoppedPayload.reason, 'supervisor_stopped');
  assert.equal(stoppedPayload.ok, false);
  assert.equal(stoppedPayload.ready, false);

  const sup = spawnSupervisor(f.root, f.env);
  f.trackSupervisor(sup.child);

  const running = await waitForStatus(
    f.root,
    (s) =>
      s.ok === true &&
      s.ready === true &&
      s.roles?.primary?.state === 'ok' &&
      s.roles?.personal?.state === 'ok',
    20_000,
  );
  const primaryPid = running.roles.primary.pid;
  const personalPid = running.roles.personal.pid;
  f.trackPid(primaryPid);
  f.trackPid(personalPid);

  const healthyStatus = await runCli([f.root, '--status'], f.env);
  assert.equal(healthyStatus.code, 0, healthyStatus.stderr);
  assert.equal(healthyStatus.json?.ok, true);
  assert.equal(healthyStatus.json?.ready, true);
  assert.equal(healthyStatus.json?.roles?.primary?.pidAlive, true);
  assert.equal(healthyStatus.json?.roles?.primary?.healthOk, true);
  assert.equal(healthyStatus.json?.roles?.personal?.pidAlive, true);
  assert.equal(healthyStatus.json?.roles?.personal?.healthOk, true);

  // Stop supervisor so we can deterministically inspect fresh status.json edge cases against live/dead daemons.
  sup.child.kill('SIGKILL');
  await waitForExit(sup.child, 5000);

  const writeFreshStatus = (overrides = {}) => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    fs.writeFileSync(
      path.join(f.root, 'status.json'),
      JSON.stringify(
        {
          schema: 'pm-supervisor-status.v1',
          root: f.root,
          supervisorPid: process.pid,
          updatedAt: nowIso,
          updatedAtMs: nowMs,
          heartbeatAt: nowIso,
          heartbeatAtMs: nowMs,
          heartbeatSeq: 10,
          ttlMs: 30_000,
          paused: false,
          ok: true,
          ready: true,
          reason: 'ready',
          roles: {
            primary: {
              ...running.roles.primary,
              state: 'ok',
              ok: true,
              ready: true,
              pid: primaryPid,
            },
            personal: {
              ...running.roles.personal,
              state: 'ok',
              ok: true,
              ready: true,
              pid: personalPid,
            },
          },
          ...overrides,
        },
        null,
        2,
      ),
      'utf8',
    );
  };

  // Even if a fresh status.json with supervisor_stopped mistakenly had ok:true/ready:true and live PIDs, --status must fail.
  writeFreshStatus({ reason: 'supervisor_stopped', ok: true, ready: true });
  const stoppedStatus = await runCli([f.root, '--status'], f.env);
  assert.equal(stoppedStatus.code, 1);
  assert.equal(stoppedStatus.json?.ok, false);
  assert.equal(stoppedStatus.json?.ready, false);
  assert.equal(stoppedStatus.json?.reason, 'supervisor_stopped');

  // Alive role PID whose authenticated /health check fails must fail --status without killing the daemon.
  writeFreshStatus({ reason: 'ready', ok: true, ready: true });
  const personalDescPath = path.join(f.personal.roleDir, 'agy-prime-memory-daemon.json');
  const origPersonalDescRaw = fs.readFileSync(personalDescPath, 'utf8');
  const tamperedDesc = { ...JSON.parse(origPersonalDescRaw), token: '0'.repeat(48) };
  fs.writeFileSync(personalDescPath, JSON.stringify(tamperedDesc, null, 2), 'utf8');
  try {
    const authFailStatus = await runCli([f.root, '--status'], f.env);
    assert.equal(authFailStatus.code, 1);
    assert.equal(authFailStatus.json?.ok, false);
    assert.equal(authFailStatus.json?.ready, false);
    assert.equal(authFailStatus.json?.reason, 'role_offline');
    assert.equal(authFailStatus.json?.roles?.primary?.ok, true);
    assert.equal(authFailStatus.json?.roles?.primary?.healthOk, true);
    assert.equal(authFailStatus.json?.roles?.personal?.ok, false);
    assert.equal(authFailStatus.json?.roles?.personal?.pidAlive, true);
    assert.equal(authFailStatus.json?.roles?.personal?.healthOk, false);
    assert.equal(authFailStatus.json?.roles?.personal?.reason, 'health_unauthorized');
    assert.equal(isPidAlive(personalPid), true, '--status must be non-mutating');
  } finally {
    fs.writeFileSync(personalDescPath, origPersonalDescRaw, 'utf8');
  }

  // Dead role PID while status.json is still fresh must fail --status immediately.
  await shutdownRoleDaemon(f.personal.roleDir);
  assert.equal(isPidAlive(personalPid), false);
  writeFreshStatus({ reason: 'ready', ok: true, ready: true });

  const deadRoleStatus = await runCli([f.root, '--status'], f.env);
  assert.equal(deadRoleStatus.code, 1);
  assert.equal(deadRoleStatus.json?.ok, false);
  assert.equal(deadRoleStatus.json?.ready, false);
  assert.equal(deadRoleStatus.json?.stale, false);
  assert.equal(deadRoleStatus.json?.supervisorAlive, true);
  assert.equal(deadRoleStatus.json?.reason, 'role_offline');
  assert.equal(deadRoleStatus.json?.roles?.primary?.ok, true);
  assert.equal(deadRoleStatus.json?.roles?.primary?.pidAlive, true);
  assert.equal(deadRoleStatus.json?.roles?.primary?.healthOk, true);
  assert.equal(deadRoleStatus.json?.roles?.personal?.ok, false);
  assert.equal(deadRoleStatus.json?.roles?.personal?.pidAlive, false);
  assert.equal(deadRoleStatus.json?.roles?.personal?.healthOk, false);
  assert.equal(deadRoleStatus.json?.roles?.personal?.reason, 'role_pid_dead');
});

test('verifyOfflineDbIdentity WAL recovery uses lstat, mode=rw URI without creation, query_only, and preserves locked and missing/invalid ID semantics', async (t) => {
  const f = createDualFixture(t);
  const { specs } = supInternal.validateBothRolesDetailed(f.root);
  const spec = specs.primary;
  assert.equal(spec.ok, true);

  // mode=rw file URI must never create a missing database file.
  const missingDb = path.join(f.root, 'never-create', 'prime.sqlite');
  fs.mkdirSync(path.dirname(missingDb), { recursive: true });
  const rwUri = supInternal.toSqliteRwUri(missingDb);
  assert.match(rwUri, /^file:\/\/\/.*\?mode=rw$/);
  assert.throws(() => new DatabaseSync(rwUri));
  assert.equal(fs.existsSync(missingDb), false, 'SQLite mode=rw URI must not create missing DB');

  const missingCheck = supInternal.verifyOfflineDbIdentity(
    { ...spec, dbPath: missingDb },
    { allowWalRecovery: true },
  );
  assert.equal(missingCheck.ok, false);
  assert.equal(missingCheck.reason, 'missing_library');
  assert.equal(fs.existsSync(missingDb), false);

  // Simulate an abrupt crash leaving uncheckpointed WAL frames and no -shm file.
  const walChildScript = `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.env.WAL_TEST_DB_PATH);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
    db.exec("INSERT OR REPLACE INTO meta(name, value) VALUES('wal_test_probe', '1');");
    process.kill(process.pid, 'SIGKILL');
  `;
  const walChild = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', walChildScript], {
    cwd: REPO_ROOT,
    env: { ...f.env, WAL_TEST_DB_PATH: spec.dbPath },
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  await waitForExit(walChild, 5000);
  fs.rmSync(`${spec.dbPath}-shm`, { force: true, maxRetries: 6, retryDelay: 50 });
  assert.equal(fs.existsSync(`${spec.dbPath}-wal`), true);
  assert.ok(fs.statSync(`${spec.dbPath}-wal`).size > 0);

  // Read-only --once path (allowWalRecovery:false) reports wal_recovery_needed without writing.
  const roWal = supInternal.verifyOfflineDbIdentity(spec, { allowWalRecovery: false });
  assert.equal(roWal.ok, false);
  assert.equal(roWal.reason, 'wal_recovery_needed');
  assert.equal(fs.existsSync(spec.dbPath + '-shm'), false, 'offline check must not regenerate shared memory');

  // Supervisor path (allowWalRecovery:true) recovers via lstat + mode=rw URI + query_only and verifies identity.
  const rwWal = supInternal.verifyOfflineDbIdentity(spec, { allowWalRecovery: true });
  assert.equal(rwWal.ok, true);
  assert.equal(rwWal.reason, 'db_verified');
  assert.equal(rwWal.library_id, f.primary.identity.library_id);
  assert.equal(rwWal.generation, f.primary.identity.generation);

  // Cleanly checkpoint WAL via CoreStore, and while holding EXCLUSIVE lock verify locked semantics.
  const holder = new CoreStore(f.primary.roleDir);
  try {
    holder.tx(() => holder.set('lock_test_probe', '1'));
    assert.equal(holder.meta('wal_test_probe'), '1');
    const lockedRes = supInternal.verifyOfflineDbIdentity(spec, { allowWalRecovery: true });
    assert.equal(lockedRes.ok, false);
    assert.equal(lockedRes.reason, 'competing_live_writer');
    assert.equal(lockedRes.locked, true);
  } finally {
    holder.close();
  }

  // lstat must reject non-regular sidecar files and symlinked library directories.
  fs.rmSync(`${spec.dbPath}-wal`, { force: true });
  fs.mkdirSync(`${spec.dbPath}-wal`);
  try {
    const badSidecar = supInternal.verifyOfflineDbIdentity(spec, { allowWalRecovery: true });
    assert.equal(badSidecar.ok, false);
    assert.equal(badSidecar.reason, 'nonregular_library_database');
  } finally {
    fs.rmSync(`${spec.dbPath}-wal`, { recursive: true, force: true });
  }

  const linkDir = path.join(f.root, 'symlink-primary-dir');
  let createdLink = false;
  try {
    fs.symlinkSync(f.primary.roleDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    createdLink = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
  if (createdLink) {
    try {
      const symRes = supInternal.verifyOfflineDbIdentity(
        { ...spec, memoryDir: linkDir, dbPath: path.join(linkDir, 'prime.sqlite') },
        { allowWalRecovery: true },
      );
      assert.equal(symRes.ok, false);
      assert.equal(symRes.reason, 'symlink_library_directory');
    } finally {
      try {
        fs.unlinkSync(linkDir);
      } catch {
        fs.rmSync(linkDir, { recursive: true, force: true });
      }
    }
  }

  // Preserve missing / invalid / mismatched ID semantics.
  const invalidSpecRes = supInternal.verifyOfflineDbIdentity(
    { ...spec, libraryBinding: { library_id: '', generation: '' } },
    { allowWalRecovery: true },
  );
  assert.equal(invalidSpecRes.ok, false);
  assert.equal(invalidSpecRes.reason, 'invalid_library_binding');

  const wrongIdRes = supInternal.verifyOfflineDbIdentity(
    { ...spec, libraryBinding: { ...spec.libraryBinding, library_id: 'other-lib-id' } },
    { allowWalRecovery: true },
  );
  assert.equal(wrongIdRes.ok, false);
  assert.equal(wrongIdRes.reason, 'library_id_mismatch');

  const wrongGenRes = supInternal.verifyOfflineDbIdentity(
    { ...spec, libraryBinding: { ...spec.libraryBinding, generation: 'other-gen' } },
    { allowWalRecovery: true },
  );
  assert.equal(wrongGenRes.ok, false);
  assert.equal(wrongGenRes.reason, 'library_generation_mismatch');

  const editDb = new DatabaseSync(spec.dbPath);
  try {
    editDb.exec("DELETE FROM meta WHERE name = 'library_id';");
  } finally {
    editDb.close();
  }
  const missingIdRes = supInternal.verifyOfflineDbIdentity(spec, { allowWalRecovery: true });
  assert.equal(missingIdRes.ok, false);
  assert.equal(missingIdRes.reason, 'library_id_mismatch');
});

test('old boot PID reuse cannot lock out either role or authenticate a stale supervisor', async (t) => {
  const f = createDualFixture(t);
  for (const r of [f.primary, f.personal]) {
    const owner = { pid: process.pid, startedAt: 1 };
    fs.writeFileSync(path.join(r.roleDir, 'agy-prime-memory-daemon.lock'), JSON.stringify(owner));
    fs.writeFileSync(path.join(r.roleDir, 'agy-prime-memory-daemon.json'), JSON.stringify({
      ...owner, ...r.binding, host: '127.0.0.1', port: 1, ready: true, token: 'expired-test',
      dshMemoryDir: r.roleDir,
    }));
  }
  const sup = spawnSupervisor(f.root, f.env);
  f.trackSupervisor(sup.child);
  const fresh = await waitForStatus(f.root, s => s.ready === true, 15_000);
  for (const r of ['primary', 'personal']) {
    const current = fresh.roles[r].pid;
    assert.notEqual(current, process.pid);
    f.trackPid(current);
    assert.equal(fresh.roles[r].library_id, f[r].binding.library_id);
  }
  assert.equal((await runCli([f.root, '--status'], f.env, 5000)).code, 0);
});

test('a partial or misplaced activation manifest never spends a restart attempt', t => {
  const f = createDualFixture(t);
  const file = path.join(f.primary.roleDir, 'migration.json');
  for (const meta of [{}, { library_id:f.primary.binding.library_id },
                      { ...f.primary.binding, directory:f.personal.roleDir }]) {
    fs.writeFileSync(file, JSON.stringify({ phase: 'active', ...meta }));
    const { specs } = supInternal.validateBothRolesDetailed(f.root);
    assert.equal(specs.primary.ok, false);
    assert.equal(specs.personal.ok, true);
  }
});

test('format 1 pair survives J1 CLI registration attempts before and after a full stop', async t => {
  // Set PM_TEST_PREVIOUS to an extracted, trusted previous release to
  // exercise old -> new -> old with real daemons, not just a fixture format.
  const old = process.env.PM_TEST_PREVIOUS ? path.resolve(process.env.PM_TEST_PREVIOUS) : REPO_ROOT;
  const { CoreStore: Store } = await import(pathToFileURL(path.join(old,'src','core-store.mjs')).href);
  const f = createDualFixture(t, { primary: { Store }, personal: { Store } });
  const credentials = {};
  for (const role of ['primary','personal']) {
    const db = new Store(f[role].roleDir, { libraryBinding: f[role].identity });
    try { credentials[role] = db.grant(role === 'primary' ? 'secondbrain' : 'jarvis2-personal'); }
    finally { db.close(); }
  }
  const plan = path.join(f.sandbox, 'plan.json');
  const alias = path.join(f.sandbox, 'standalone.json');
  const grant = path.join(f.sandbox, 'grant.json');
  const work = path.join(f.sandbox, 'project');
  fs.mkdirSync(work);
  fs.writeFileSync(plan, JSON.stringify({
    root: work, profile_id: 'test', workspace_id: 'sample', controller_id: 'desktop',
    writers_stopped: true, legacy_reconciled: true, rights: ['read','archive','learn','restrict','transfer'],
    permissions: { archive: true, learn: true, search: true, recall: true, history_read: true },
  }));
  const start = async (version = REPO_ROOT) => {
    const sup = spawnSupervisor(f.root, f.env, version);
    f.trackSupervisor(sup.child);
    const s = await waitForStatus(f.root, s => s.ready && s.supervisorPid === sup.child.pid, 12_000);
    for (const role of ['primary','personal']) {
      assert.equal(s.roles[role].library_id, f[role].identity.library_id);
      assert.equal(s.roles[role].generation, f[role].identity.generation);
      f.trackPid(s.roles[role].pid);
    }
    return sup.child;
  };
  const refuse = (role, configPath) => {
    const r = spawnSync(process.execPath, ['--no-warnings', 'scripts/project.mjs', 'bind',
      f[role].roleDir, plan, grant], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true,
      env: { ...f.env, AGY_PRIME_MEMORY_CONFIG: configPath }, timeout: 6000 });
    assert.ifError(r.error);
    assert.equal(r.status, 1);
    assert.match(JSON.parse(r.stderr).error, /^(project_lab_required|managed_library_paused)$/);
    assert.equal(fs.existsSync(grant), false);
  };
  const first = await start(old);
  const paused = path.join(f.root, 'paused');
  fs.writeFileSync(paused, '');
  assert.equal(await waitForExit(first), 0);
  for (const role of ['primary','personal']) {
    await shutdownRoleDaemon(f[role].roleDir);
    refuse(role, path.join(f.root, role + '.json'));
  }
  fs.unlinkSync(paused);
  for (const role of ['primary','personal']) {
    const dir = f[role].roleDir;
    const file = path.join(dir,'prime.sqlite');
    const before = fs.readFileSync(file);
    refuse(role, path.join(f.root, role + '.json'));
    fs.writeFileSync(alias, JSON.stringify({ kernel: 'independent', memoryDir: dir }));
    refuse(role, alias);
    assert.deepEqual(fs.readFileSync(file), before);
    assert.equal(fs.existsSync(path.join(dir,'project-checkpoint.json')), false);
    const db = new CoreStore(dir, { libraryBinding: f[role].identity });
    try {
      assert.equal(db.one('PRAGMA user_version').user_version, 1);
      assert.equal(db.one("SELECT COUNT(*) n FROM sqlite_master WHERE name LIKE 'j1_%'").n, 0);
    } finally { db.close(); }
  }
  const current = await start();
  for (const mode of ['--once','--status']) {
    const r = await runCli([f.root,mode], f.env);
    assert.equal(r.code,0);
    assert.equal(r.json.ready,true);
  }
  fs.writeFileSync(paused, '');
  assert.equal(await waitForExit(current), 0);
  for (const role of ['primary','personal']) {
    await shutdownRoleDaemon(f[role].roleDir);
    const db = new Store(f[role].roleDir, { libraryBinding: f[role].identity });
    try {
      assert.equal(db.authorize(credentials[role].token).grant_id, credentials[role].grant_id);
      for (const key of ['project_lab','project_checkpoint','project_recall']) assert.equal(db.meta(key), undefined);
      assert.equal(db.one('PRAGMA integrity_check').integrity_check, 'ok');
    } finally { db.close(); }
  }
  fs.unlinkSync(paused);
  await start(old);
});

test('probeRoleDaemon rejects conflicting memoryDir/dshMemoryDir or bad descriptor kernel, and accepts valid dshMemoryDir alias', async (t) => {
  const f = createDualFixture(t);
  const spec = supInternal.validateBothRoles(f.root).primary;
  assert.equal(spec.ok, true);

  const token = 'test-supervisor-contract-token-123456';
  let healthPayload = {};
  const server = http.createServer((req, res) => {
    if (req.url === '/health' && req.headers.authorization === `Bearer ${token}`) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(healthPayload));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  const { port } = server.address();

  const baseDesc = {
    pid: process.pid,
    startedAt: Date.now(),
    host: '127.0.0.1',
    port,
    token,
    ready: true,
    configPath: spec.configPath,
    library_id: spec.libraryBinding.library_id,
    generation: spec.libraryBinding.generation,
  };
  const baseHealth = {
    ok: true,
    ready: true,
    kernel: 'independent',
    pid: process.pid,
    configPath: spec.configPath,
    library_id: spec.libraryBinding.library_id,
    generation: spec.libraryBinding.generation,
  };

  const writeDesc = (obj) => {
    fs.writeFileSync(spec.daemonFile, JSON.stringify(obj), 'utf8');
  };

  try {
    // 1. Descriptor memoryDir vs dshMemoryDir conflict -> rejected
    healthPayload = { ...baseHealth, memoryDir: spec.memoryDir };
    writeDesc({ ...baseDesc, memoryDir: spec.memoryDir, dshMemoryDir: f.personal.roleDir });
    let res = await supInternal.probeRoleDaemon(spec, 2000);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'mismatch');
    assert.equal(res.reason, 'descriptor_memory_dir_mismatch');

    // 2. Descriptor empty dshMemoryDir alongside valid memoryDir -> rejected
    writeDesc({ ...baseDesc, memoryDir: spec.memoryDir, dshMemoryDir: '' });
    res = await supInternal.probeRoleDaemon(spec, 2000);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'mismatch');
    assert.equal(res.reason, 'descriptor_memory_dir_mismatch');

    // 3. Descriptor explicit non-independent kernel -> rejected
    writeDesc({ ...baseDesc, kernel: 'legacy', memoryDir: spec.memoryDir });
    res = await supInternal.probeRoleDaemon(spec, 2000);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'mismatch');
    assert.equal(res.reason, 'descriptor_kernel_mismatch');

    // 4. Health memoryDir vs dshMemoryDir conflict -> rejected
    writeDesc({ ...baseDesc, memoryDir: spec.memoryDir });
    healthPayload = { ...baseHealth, memoryDir: spec.memoryDir, dshMemoryDir: f.personal.roleDir };
    res = await supInternal.probeRoleDaemon(spec, 2000);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'mismatch');
    assert.equal(res.reason, 'health_memory_dir_mismatch');

    // 5. Legitimate dshMemoryDir alias only (no kernel in descriptor, independent kernel in health) -> accepted
    writeDesc({ ...baseDesc, dshMemoryDir: spec.memoryDir });
    healthPayload = { ...baseHealth, dshMemoryDir: spec.memoryDir };
    res = await supInternal.probeRoleDaemon(spec, 2000);
    assert.equal(res.ok, true);
    assert.equal(res.reason, 'healthy');

    // 6. Both memoryDir and dshMemoryDir present and matching -> accepted
    writeDesc({ ...baseDesc, memoryDir: spec.memoryDir, dshMemoryDir: spec.memoryDir });
    healthPayload = { ...baseHealth, memoryDir: spec.memoryDir, dshMemoryDir: spec.memoryDir };
    res = await supInternal.probeRoleDaemon(spec, 2000);
    assert.equal(res.ok, true);
    assert.equal(res.reason, 'healthy');
  } finally {
    fs.rmSync(spec.daemonFile, { force: true });
  }
});

test('validateRoleSpec rejects legacy config fields without spending restart attempts and allows sessions.includeDsh=false', async (t) => {
  const f = createDualFixture(t);
  const primaryCfgPath = path.join(f.root, 'primary.json');
  const baseCfg = JSON.parse(fs.readFileSync(primaryCfgPath, 'utf8'));

  const legacyCases = [
    { dshMemoryDir: path.join(f.sandbox, 'legacy-dsh') },
    { dshPrimeMemoryPkg: path.join(f.sandbox, 'legacy-pkg') },
    { sessions: { includeDsh: true } },
    { sessions: { includeDsh: 'yes' } },
  ];

  for (const extra of legacyCases) {
    fs.writeFileSync(primaryCfgPath, JSON.stringify({ ...baseCfg, ...extra }, null, 2), 'utf8');
    const { specs } = supInternal.validateBothRolesDetailed(f.root);
    assert.equal(specs.primary.ok, false);
    assert.equal(specs.primary.reason, 'legacy_config_unsupported');
    assert.equal(specs.personal.ok, true);
  }

  // Explicit sessions.includeDsh: false remains valid.
  fs.writeFileSync(
    primaryCfgPath,
    JSON.stringify({ ...baseCfg, sessions: { includeDsh: false } }, null, 2),
    'utf8',
  );
  const { specs: allowedSpecs } = supInternal.validateBothRolesDetailed(f.root);
  assert.equal(allowedSpecs.primary.ok, true);
  assert.equal(allowedSpecs.primary.reason, 'valid');

  // Legacy field in primary.json must fail preflight and never spawn or spend a restart attempt.
  fs.writeFileSync(
    primaryCfgPath,
    JSON.stringify({ ...baseCfg, dshMemoryDir: path.join(f.sandbox, 'legacy-dsh') }, null, 2),
    'utf8',
  );
  const sup = spawnSupervisor(f.root, f.env);
  f.trackSupervisor(sup.child);
  const st = await waitForStatus(
    f.root,
    (s) => s.roles?.primary?.reason === 'legacy_config_unsupported' && s.roles?.personal?.state === 'ok',
    15_000,
  );
  f.trackPid(st.roles.personal.pid);
  assert.equal(st.ready, false);
  assert.equal(st.roles.primary.ok, false);
  assert.equal(st.roles.primary.pid, null);
  assert.equal(st.roles.primary.restartCount, 0);
  assert.equal(fs.existsSync(path.join(f.primary.roleDir, 'agy-prime-memory-daemon.json')), false);
});
