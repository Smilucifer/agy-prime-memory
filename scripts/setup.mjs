#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveConfigPath,
  resolveDefaultMemoryDir,
  resolveDefaultPkgDir,
  resolvePluginDataDir,
} from '../src/config.mjs';
import {
  MIN_NODE,
  NPM_INSTALL_ARGS,
  RUNTIME_DEPS_MAP,
  clearRuntimeReadyMarker,
  ensureRuntimePackageJson,
  isNodeVersionSupported,
  isRuntimeDirComplete,
  runNpmInstall,
  withRuntimeSetupLock,
  writeRuntimeReadyMarker,
} from '../src/runtime-setup.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
      '  --target=data     Install runtime dependencies into PLUGIN_DATA/runtime (default, survives plugin upgrades)',
      '  --target=plugin   Install runtime dependencies in plugin root if writable',
      '  --force           Reinstall even if dsh-prime-memory is already available',
      '  --dry-run         Show planned installation steps without modifying files',
      '  -h, --help        Show this help message',
      '',
    ].join('\n'),
  );
}

function parseArgs(argv) {
  const opts = {
    target: 'data',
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

async function main() {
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

  const runtimeDir = path.join(dataDir, 'runtime');
  const runtimePkgDir = path.join(runtimeDir, 'node_modules', 'dsh-prime-memory');
  const isRuntimeCandidate =
    (process.platform === 'win32'
      ? path.resolve(detectedPkgDir).toLowerCase() === path.resolve(runtimePkgDir).toLowerCase()
      : path.resolve(detectedPkgDir) === path.resolve(runtimePkgDir));
  const detectedReady = isRuntimeCandidate
    ? isRuntimeDirComplete(runtimeDir)
    : fs.existsSync(detectedEntry);

  if (!opts.force && detectedReady) {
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

  const pluginInstallSpecs = Object.entries(RUNTIME_DEPS_MAP).map(([name, range]) => `${name}@${range}`);
  const npmArgs =
    effectiveTarget === 'data'
      ? NPM_INSTALL_ARGS
      : [...NPM_INSTALL_ARGS, '--no-save', ...pluginInstallSpecs];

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

  const expectedCordis = path.join(installDir, 'node_modules', '@deepseek-ai', 'cordis', 'package.json');

  const doInstall = () => {
    if (effectiveTarget === 'data') {
      clearRuntimeReadyMarker(installDir);
      ensureRuntimePackageJson(installDir);
    }

    process.stdout.write(`[agy-prime-memory] Installing runtime into ${installDir}...\n`);
    runNpmInstall(installDir, npmArgs);

    if (!fs.existsSync(expectedEntry) || !fs.existsSync(expectedCordis)) {
      throw new Error(`Setup completed but required runtime files were not found in ${installDir}`);
    }

    if (effectiveTarget === 'data') {
      writeRuntimeReadyMarker(installDir);
    }
  };

  try {
    if (effectiveTarget === 'data') {
      await withRuntimeSetupLock(installDir, doInstall, { shortCircuitWhenReady: false });
    } else {
      doInstall();
    }
  } catch (err) {
    process.stderr.write(`[agy-prime-memory] Setup failed: ${err.message}\n`);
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

void main();
