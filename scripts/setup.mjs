#!/usr/bin/env node
import { loadPluginConfig } from '../src/config.mjs';

if (loadPluginConfig().kernel === 'legacy') {
  await import('./setup-legacy.mjs');
} else {
  const { DatabaseSync } = await import('node:sqlite');
  const probe = new DatabaseSync(':memory:');
  try { probe.exec("CREATE VIRTUAL TABLE probe USING fts5(text,tokenize='trigram')"); }
  finally { probe.close(); }
  console.log('Independent kernel ready. SQLite and FTS5 available. No downloads required.');
}
