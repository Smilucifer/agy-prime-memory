#!/usr/bin/env node
// Offline SHA-256, closed-tree inventory, symlink, and import-closure verifier for archive/dsh/.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXPECTED_SCHEMA = 'pm-dsh-archive-manifest.v1';
const EXPECTED_SOURCE_COMMIT = '263f57bc9e4b6b1d0b6b748472a29dfa9c92967a';
const EXPECTED_FILE_COUNT = 55;
const MANIFEST_FILENAME = 'MANIFEST.sha256.json';
const REQUIRED_PATHS = [
  'README.md',
  'package.json',
  'scripts/verify-archive.mjs',
  'scripts/migrate.mjs',
  'scripts/rebind-jarvis.mjs',
  'scripts/core.mjs',
  'scripts/setup-legacy.mjs',
  'src/core-migrate.mjs',
  'src/legacy-roundtrip.mjs',
  'src/core-store.mjs',
  'src/core-api.mjs',
  'src/core-engine.mjs',
  'src/config.mjs',
  'src/engine.mjs',
  'src/server.mjs',
  'src/daemon.mjs',
  'src/session-index.mjs',
  'src/esm-shim.mjs',
  'src/esm-shim-register.mjs',
  'src/runtime-setup.mjs',
  'test/verify-migration.mjs',
  'test/verify.mjs',
  'test/verify-lifecycle.mjs',
  'test/verify-sessions.mjs',
  'test/verify-app.mjs',
  'test/verify-jarvis-singleton.mjs',
  'test/verify-external-api.mjs',
];

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ARCHIVE_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');
const MANIFEST_PATH = path.join(ARCHIVE_ROOT, MANIFEST_FILENAME);

function assertNoSymlinkPath(rootDir, relPosix) {
  if (typeof relPosix !== 'string' || !relPosix || relPosix.startsWith('/') || relPosix.includes('\\')) {
    throw new Error(`Invalid relative manifest path: ${String(relPosix)}`);
  }
  const parts = relPosix.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new Error(`Unsafe relative manifest path: ${relPosix}`);
  }
  let cur = rootDir;
  for (const part of parts) {
    cur = path.join(cur, part);
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink refused along path: ${relPosix}`);
    }
  }
  return cur;
}

const rootStat = fs.lstatSync(ARCHIVE_ROOT);
if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
  throw new Error(`Archive root must be a non-symlink directory: ${ARCHIVE_ROOT}`);
}
const manifestStat = fs.lstatSync(MANIFEST_PATH);
if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
  throw new Error(`Manifest must be a non-symlink regular file: ${MANIFEST_PATH}`);
}

const REAL_ARCHIVE_ROOT = fs.realpathSync.native(ARCHIVE_ROOT);
const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));

if (manifest.schema !== EXPECTED_SCHEMA) {
  throw new Error(`Unexpected manifest schema: ${manifest.schema}`);
}
if (manifest.sourceCommit !== EXPECTED_SOURCE_COMMIT) {
  throw new Error(`Unexpected sourceCommit: ${manifest.sourceCommit}`);
}
if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
  throw new Error('Manifest files list is missing or empty');
}
if (manifest.files.length !== EXPECTED_FILE_COUNT) {
  throw new Error(`Unexpected manifest file count: expected ${EXPECTED_FILE_COUNT}, got ${manifest.files.length}`);
}

const IMPORT_RE = /(?:\bfrom\s*['"](\.\.?\/[^'"]+)['"]|\bimport\s*['"](\.\.?\/[^'"]+)['"]|\bimport\s*\(\s*['"](\.\.?\/[^'"]+)['"]\s*\))/g;
const VIRTUAL_INLINE_IMPORTS = {
  'test/verify-migration.mjs': new Set([
    './src/jarvis/personal/pm-v2-preferences.ts',
    './src/jarvis/personal/memory.ts',
  ]),
};

function stripJsCommentsAndTemplates(src) {
  let out = '';
  for (let i = 0; i < src.length; ) {
    const ch = src[i];
    const nxt = src[i + 1] || '';
    if (ch === '/' && nxt === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && nxt === '*') {
      i += 2;
      while (i + 1 < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < src.length) {
        const c = src[i];
        out += c;
        i += 1;
        if (c === '\\' && i < src.length) {
          out += src[i];
          i += 1;
        } else if (c === quote || c === '\n') {
          break;
        }
      }
      continue;
    }
    if (ch === '`') {
      out += '`';
      i += 1;
      while (i < src.length) {
        const c = src[i];
        if (c === '\\' && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (c === '`') {
          out += '`';
          i += 1;
          break;
        }
        if (c === '\n') out += '\n';
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const seen = new Set();
const allowedDirs = new Set();
const jsModules = [];
let checked = 0;

for (const entry of manifest.files) {
  if (!entry || typeof entry !== 'object') {
    throw new Error('Malformed manifest entry');
  }
  if (entry.path === MANIFEST_FILENAME) {
    throw new Error(`Manifest must not list itself: ${MANIFEST_FILENAME}`);
  }
  if (seen.has(entry.path)) {
    throw new Error(`Duplicate manifest entry: ${entry.path}`);
  }
  seen.add(entry.path);

  const parts = entry.path.split('/');
  for (let i = 1; i < parts.length; i += 1) {
    allowedDirs.add(parts.slice(0, i).join('/'));
  }

  const fullPath = assertNoSymlinkPath(ARCHIVE_ROOT, entry.path);
  const realTarget = fs.realpathSync.native(fullPath);
  if (!realTarget.startsWith(REAL_ARCHIVE_ROOT + path.sep)) {
    throw new Error(`Resolved path escapes archive root: ${entry.path}`);
  }
  const st = fs.lstatSync(fullPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Expected regular non-symlink file: ${entry.path}`);
  }
  const buf = fs.readFileSync(fullPath);
  if (typeof entry.bytes !== 'number' || buf.length !== entry.bytes) {
    throw new Error(`Byte length mismatch for ${entry.path}: expected ${entry.bytes}, got ${buf.length}`);
  }
  const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
  if (actualSha !== entry.sha256) {
    throw new Error(`SHA-256 mismatch for ${entry.path}: expected ${entry.sha256}, got ${actualSha}`);
  }
  if (entry.path.endsWith('.mjs') || entry.path.endsWith('.js')) {
    jsModules.push({ relPath: entry.path, realPath: realTarget, source: buf.toString('utf8') });
  }
  checked += 1;
}

for (const reqPath of REQUIRED_PATHS) {
  if (!seen.has(reqPath)) {
    throw new Error(`Missing required manifest entry: ${reqPath}`);
  }
}

// Reject any extra file, directory (e.g. node_modules, .claude-plugin, extra DBs), or symlink inside ARCHIVE_ROOT.
const allowedFiles = new Set([...seen, MANIFEST_FILENAME]);
function scanTree(dirAbs, relPrefix) {
  for (const name of fs.readdirSync(dirAbs)) {
    const abs = path.join(dirAbs, name);
    const rel = relPrefix ? `${relPrefix}/${name}` : name;
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) {
      throw new Error(`Unexpected symlink inside archive: ${rel}`);
    }
    if (st.isDirectory()) {
      if (!allowedDirs.has(rel)) {
        throw new Error(`Unexpected directory outside manifest: ${rel}`);
      }
      scanTree(abs, rel);
    } else if (st.isFile()) {
      if (!allowedFiles.has(rel)) {
        throw new Error(`Unexpected file outside manifest: ${rel}`);
      }
    } else {
      throw new Error(`Unexpected non-regular entry inside archive: ${rel}`);
    }
  }
}
scanTree(ARCHIVE_ROOT, '');

// Verify every relative import resolves to an existing regular file belonging to the manifest.
for (const mod of jsModules) {
  const text = stripJsCommentsAndTemplates(mod.source);
  const dir = path.dirname(mod.realPath);
  const ignored = VIRTUAL_INLINE_IMPORTS[mod.relPath];
  for (const m of text.matchAll(IMPORT_RE)) {
    const spec = m[1] || m[2] || m[3];
    if (!spec || ignored?.has(spec)) continue;
    const target = path.resolve(dir, spec);
    if (!target.startsWith(REAL_ARCHIVE_ROOT + path.sep)) {
      throw new Error(`Relative import escapes archive/dsh in ${mod.relPath}: ${spec}`);
    }
    const relTarget = path.relative(REAL_ARCHIVE_ROOT, target).split(path.sep).join('/');
    if (!seen.has(relTarget)) {
      throw new Error(`Relative import target not in manifest in ${mod.relPath}: ${spec} -> ${relTarget}`);
    }
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Relative import target is not a regular file in ${mod.relPath}: ${spec} -> ${relTarget}`);
    }
  }
}

console.log(JSON.stringify({
  ok: true,
  schema: manifest.schema,
  sourceCommit: manifest.sourceCommit,
  verifiedFiles: checked,
}, null, 2));
