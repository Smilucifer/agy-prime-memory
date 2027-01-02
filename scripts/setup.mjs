#!/usr/bin/env node
const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 16;

function isSupportedNodeVersion(raw = process.versions.node) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(raw || '').trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
}

if (!isSupportedNodeVersion(process.versions.node)) {
  process.stderr.write(
    `Prime Memory independent kernel requires Node.js >=${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0 (detected v${process.versions.node || 'unknown'}).\n`,
  );
  process.exit(1);
}

const { DatabaseSync } = await import('node:sqlite');
const probe = new DatabaseSync(':memory:');
try {
  probe.exec("CREATE VIRTUAL TABLE probe USING fts5(text, tokenize='trigram')");
} finally {
  probe.close();
}
console.log('Independent kernel ready. SQLite and FTS5 available. No downloads required.');
