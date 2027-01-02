#!/usr/bin/env node
// Export only the independent distribution. Never walk a library or local config.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

export const DISTRIBUTION_ROOT_FILES = Object.freeze([
  'README.md',
  'LICENSE',
  'plugin.json',
  'config.example.json',
  'mcp_config.json',
  'hooks.json',
  'agy-market.json',
  'assets/logo.svg',
  'dist/app.html',
  'rules/AGENTS.md',
]);

export const DISTRIBUTION_DOCS = Object.freeze([
  'docs/native.md',
  'docs/managed-libraries.md',
  'docs/project-wire.md',
  'docs/joint-recovery.md',
]);

export const DISTRIBUTION_SCRIPTS = Object.freeze([
  'scripts/setup.mjs',
  'scripts/core.mjs',
  'scripts/supervise.mjs',
  'scripts/Start-PrimeMemory.ps1',
  'scripts/project.mjs',
  'scripts/project-recovery.mjs',
]);

export const DISTRIBUTION_SRC_MODULES = Object.freeze([
  'boot',
  'daemon',
  'server',
  'config',
  'host-contract',
  'esm-shim-register',
  'log-tail',
  'memory-policy',
  'external-memory',
  'transcript-parser',
  'atomic-file',
  'decisions',
  'hook-client',
  'agy-llm-proxy',
  'core-api',
  'core-engine',
  'core-learning',
  'core-store',
  'core-recovery',
  'core-vectors',
  'project-lab',
  'project-wire',
  'project-scope',
  'project-registry',
  'project-api',
  'project-transfer',
  'project-recovery',
]);

export const DISTRIBUTION_SOUL_MODULES = Object.freeze([
  'compiler',
  'manager',
  'market',
  'store',
  'yaml-md',
]);

export const FORBIDDEN_DISTRIBUTION_ENTRIES = Object.freeze([
  'src/engine.mjs',
  'src/runtime-setup.mjs',
  'src/esm-shim.mjs',
  'scripts/setup-legacy.mjs',
  'scripts/migrate.mjs',
  'scripts/pack-core.mjs',
  'scripts/build-ui.mjs',
  'archive',
  'test',
  'node_modules',
  'config.json',
  '.env',
  'souls',
]);

function isForbiddenEntry(relPath) {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  for (const forbidden of FORBIDDEN_DISTRIBUTION_ENTRIES) {
    if (norm === forbidden || norm.startsWith(`${forbidden}/`)) return true;
  }
  return /\.(?:sqlite|sqlite-wal|sqlite-shm|db|db-wal|db-shm|log|jsonl|pem)$/i.test(norm);
}

export function getDistributionFiles(rootDir = REPO_ROOT) {
  const files = [
    ...DISTRIBUTION_ROOT_FILES,
    ...DISTRIBUTION_DOCS,
    ...DISTRIBUTION_SCRIPTS,
    ...DISTRIBUTION_SRC_MODULES.map((name) => `src/${name}.mjs`),
    ...DISTRIBUTION_SOUL_MODULES.map((name) => `src/soul/${name}.mjs`),
  ];

  const seen = new Set();
  for (const file of files) {
    if (seen.has(file)) throw new Error(`Duplicate distribution entry: ${file}`);
    seen.add(file);
    if (isForbiddenEntry(file)) throw new Error(`Forbidden distribution entry: ${file}`);
    const full = path.join(rootDir, file);
    const stat = fs.lstatSync(full);
    if (!stat.isFile()) throw new Error(`Distribution entry is not a regular file: ${file}`);
  }
  return files;
}

export function packCore(target, rootDir = REPO_ROOT) {
  if (!target) throw new Error('Provide a new destination directory');
  const files = getDistributionFiles(rootDir);
  fs.mkdirSync(target, { mode: 0o700 });

  for (const file of files) {
    const dest = path.join(target, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(rootDir, file), dest, fs.constants.COPYFILE_EXCL);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const { name, version, type, license, engines, description } = pkg;
  fs.writeFileSync(
    path.join(target, 'package.json'),
    `${JSON.stringify(
      {
        name,
        version,
        type,
        license,
        engines,
        description,
        primeIndependent: true,
        scripts: {
          setup: pkg.scripts.setup,
          core: pkg.scripts.core,
          supervise: pkg.scripts.supervise,
          project: pkg.scripts.project,
          'project:recovery': pkg.scripts['project:recovery'],
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  return files;
}

const isMain =
  typeof process.argv[1] === 'string' &&
  process.argv[1].length > 0 &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  packCore(process.argv[2]);
  console.log('Independent distribution ready.');
}
