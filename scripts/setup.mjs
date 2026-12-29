#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveConfigPath,
  resolveDefaultMemoryDir,
  resolveDefaultPkgDir,
  resolvePluginDataDir,
} from '../src/config.mjs';

const MIN_NODE = [22, 16, 0];
const RUNTIME_DEPENDENCIES = {
  'dsh-prime-memory': '^0.37.1',
  '@deepseek-ai/cordis': '^4.3.0',
};
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseNodeVersion(ver) {
  const parts = String(ver || '')
    .replace(/^v/, '')
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

function isNodeVersionSupported(ver) {
  const [maj, min, pat] = parseNodeVersion(ver);
  if (maj !== MIN_NODE[0]) return maj > MIN_NODE[0];
  if (min !== MIN_NODE[1]) return min > MIN_NODE[1];
  return pat >= MIN_NODE[2];
}

function isDirWritable(dirPath) {
  try {
    fs.accessSync(dirPath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function printUsage() {
  process.stdout.write(
    [
      'Usage: node ./scripts/setup.mjs [options]',
      '',
      'Options:',
      '  --target=plugin   Install runtime dependencies in plugin root if writable (default)',
      '  --target=data     Install runtime dependencies into PLUGIN_DATA/runtime (survives plugin upgrades)',
      '  --force           Reinstall even if dsh-prime-memory is already available',
      '  --dry-run         Show planned installation steps without modifying files',
      '  -h, --help        Show this help message',
      '',
    ].join('\n'),
  );
}

function parseArgs(argv) {
  const opts = {
    target: 'plugin',
    force: false,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg.startsWith('--target=')) {
      opts.target = arg.slice('--target='.length).trim();
    } else if (arg === '--target' && i + 1 < argv.length) {
      opts.target = argv[i + 1].trim();
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (opts.target !== 'plugin' && opts.target !== 'data') {
    throw new Error(`Invalid --target value "${opts.target}". Expected "plugin" or "data".`);
  }
  return opts;
}

function printSummary({ dataDir, memoryDir, configPath, pkgDir, alreadyInstalled }) {
  const status = alreadyInstalled
    ? 'Prime Memory runtime is already installed.'
    : 'Prime Memory runtime setup completed successfully.';
  process.stdout.write(
    [
      '',
      `[agy-prime-memory] ${status}`,
      `  Data directory : ${dataDir}`,
      `  Memory dir     : ${memoryDir}`,
      `  Config path    : ${configPath}`,
      `  Engine package : ${pkgDir}`,
      '',
      'Next steps:',
      '  1. Restart Antigravity or reload the prime-memory plugin.',
      '  2. Open the Prime Memory workbench (tool: memory_open_dashboard) to download',
      '     the local embedding model (embeddinggemma-300m) or configure a remote embedding API.',
      '',
    ].join('\n'),
  );
}

function isExistingFile(filePath) {
  try {
    return Boolean(filePath) && fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findNpmCliJs() {
  const envExecPath = process.env.npm_execpath?.trim();
  if (
    envExecPath &&
    /^npm(?:-cli)?\.(?:c?js|mjs)$/i.test(path.basename(envExecPath)) &&
    isExistingFile(envExecPath)
  ) {
    return envExecPath;
  }
  const bundled = path.join(
    path.dirname(process.execPath),
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js',
  );
  if (isExistingFile(bundled)) {
    return bundled;
  }
  return null;
}

function findNpmCmdInPath() {
  const pathEnv = process.env.PATH || process.env.Path || '';
  if (!pathEnv) return null;
  const dirs = pathEnv
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, 'npm.cmd');
    if (isExistingFile(candidate)) {
      return path.resolve(candidate);
    }
  }
  return null;
}

function quoteCmdArg(arg) {
  const escaped = String(arg)
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

function ensureRuntimePackageJson(installDir) {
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
      ...RUNTIME_DEPENDENCIES,
    },
  };
  fs.writeFileSync(runtimePkgJson, `${JSON.stringify(nextPkg, null, 2)}\n`, 'utf8');
}

function runNpmInstall(installDir, npmArgs) {
  const isWin = process.platform === 'win32';
  let res;
  if (isWin) {
    const npmCliJs = findNpmCliJs();
    if (npmCliJs) {
      res = spawnSync(process.execPath, [npmCliJs, ...npmArgs], {
        cwd: installDir,
        stdio: 'inherit',
      });
    } else {
      const comspec = process.env.ComSpec || 'cmd.exe';
      const npmCmdPath = findNpmCmdInPath();
      const npmToken = npmCmdPath ? quoteCmdArg(npmCmdPath) : 'npm.cmd';
      const cmdLine = `"${[npmToken, ...npmArgs.map(quoteCmdArg)].join(' ')}"`;
      res = spawnSync(comspec, ['/d', '/v:off', '/s', '/c', cmdLine], {
        cwd: installDir,
        stdio: 'inherit',
        windowsVerbatimArguments: true,
      });
    }
  } else {
    res = spawnSync('npm', npmArgs, {
      cwd: installDir,
      stdio: 'inherit',
    });
  }

  if (res.error) {
    throw new Error(`Failed to invoke npm: ${res.error.message}`);
  }
  if (typeof res.status === 'number' && res.status !== 0) {
    throw new Error(`npm install exited with status ${res.status}`);
  }
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[agy-prime-memory] ${err.message}\n`);
    printUsage();
    process.exit(1);
  }

  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  if (!isNodeVersionSupported(process.versions.node)) {
    process.stderr.write(
      `[agy-prime-memory] Node.js >= ${MIN_NODE.join('.')} is required (current: v${process.versions.node}).\n`,
    );
    process.exit(1);
  }

  const dataDir = resolvePluginDataDir();
  const memoryDir = resolveDefaultMemoryDir();
  const configPath = resolveConfigPath();
  const detectedPkgDir = resolveDefaultPkgDir();
  const detectedEntry = path.join(detectedPkgDir, 'dist', 'index.js');

  if (!opts.force && fs.existsSync(detectedEntry)) {
    printSummary({
      dataDir,
      memoryDir,
      configPath,
      pkgDir: detectedPkgDir,
      alreadyInstalled: true,
    });
    if (opts.dryRun) {
      process.stdout.write('[agy-prime-memory] Dry run: no changes needed (pass --force to reinstall).\n');
    }
    process.exit(0);
  }

  let effectiveTarget = opts.target;
  let installDir = PLUGIN_ROOT;

  if (effectiveTarget === 'plugin') {
    if (!isDirWritable(PLUGIN_ROOT) || !fs.existsSync(path.join(PLUGIN_ROOT, 'package.json'))) {
      process.stdout.write(
        `[agy-prime-memory] Plugin root is not writable or missing package.json (${PLUGIN_ROOT}); falling back to --target=data.\n`,
      );
      effectiveTarget = 'data';
    }
  }

  if (effectiveTarget === 'data') {
    installDir = path.join(dataDir, 'runtime');
  }

  const npmArgs = ['install', '--omit=dev', '--no-audit', '--no-fund'];

  const expectedPkgDir = path.join(installDir, 'node_modules', 'dsh-prime-memory');
  const expectedEntry = path.join(expectedPkgDir, 'dist', 'index.js');

  if (opts.dryRun) {
    process.stdout.write(
      [
        '[agy-prime-memory] Dry run plan:',
        `  Node.js        : v${process.versions.node} (OK >= ${MIN_NODE.join('.')})`,
        `  Target         : ${effectiveTarget}`,
        `  Install dir    : ${installDir}`,
        `  Command        : npm ${npmArgs.join(' ')}`,
        `  Data directory : ${dataDir}`,
        `  Memory dir     : ${memoryDir}`,
        `  Config path    : ${configPath}`,
        `  Expected entry : ${expectedEntry}`,
        '',
      ].join('\n'),
    );
    process.exit(0);
  }

  if (effectiveTarget === 'data') {
    ensureRuntimePackageJson(installDir);
  }

  process.stdout.write(`[agy-prime-memory] Installing runtime into ${installDir}...\n`);
  try {
    runNpmInstall(installDir, npmArgs);
  } catch (err) {
    process.stderr.write(`[agy-prime-memory] Setup failed: ${err.message}\n`);
    process.exit(1);
  }

  if (!fs.existsSync(expectedEntry)) {
    process.stderr.write(
      `[agy-prime-memory] Setup completed but expected engine entry was not found: ${expectedEntry}\n`,
    );
    process.exit(1);
  }

  printSummary({
    dataDir,
    memoryDir,
    configPath,
    pkgDir: expectedPkgDir,
    alreadyInstalled: false,
  });
}

main();
