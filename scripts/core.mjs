#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { CoreStore, fail } from '../src/core-store.mjs';
import { freeze, restore, snapshot, transfer } from '../src/core-recovery.mjs';
import { resolveRealPathForMatch } from '../src/config.mjs';

const [command, dir, target, arg, tail] = process.argv.slice(2);
const read = file => file && file !== '-' ? JSON.parse(fs.readFileSync(file,'utf8')) : null;
const write = (file, obj) => fs.writeFileSync(file, JSON.stringify(obj,null,2), { flag:'wx', mode:0o600 });
const show = data => process.stdout.write(JSON.stringify(data,null,2)+'\n');

function run() {
  if (!dir || !['status','grant','revoke','snapshot','freeze','restore','move','clone'].includes(command)) {
    throw Error('Usage: core <status|grant|revoke|snapshot|freeze|restore|move|clone> <directory> [arguments]');
  }
  if (command === 'restore') return restore(dir, target, read(arg), read(tail));
  if (!fs.existsSync(path.join(dir,'prime.sqlite'))) fail('library_not_found');
  const db = new CoreStore(dir, { maintenance: true, projectBackup:['status','snapshot','grant','revoke'].includes(command) });
  try {
    if (db.meta('directory') !== resolveRealPathForMatch(dir)) fail('library_requires_rebind');
    if (command === 'status') {
      const legacyTurns = db.one(`SELECT count(*) n FROM turns t
        LEFT JOIN history_provenance p ON p.turn_id=t.id
        WHERE t.content<>'' AND coalesce(p.origin_kind,'legacy_dispatch')<>'native'`).n;
      const nativeTurns = db.one(`SELECT count(*) n FROM turns t
        JOIN history_provenance p ON p.turn_id=t.id
        WHERE t.content<>'' AND p.origin_kind='native'`).n;
      const quarantinedHistory = db.one('SELECT count(*) AS n FROM legacy_history_quarantine').n;
      const rbFreeze = JSON.parse(db.meta('rollback_freeze') || 'null');
      return {
        ...db.identity(),
        state: db.meta('state'),
        records: db.all('SELECT state,count(*) AS n FROM records GROUP BY state'),
        pending: db.one('SELECT count(*) AS n FROM jobs').n,
        quarantined: db.one('SELECT count(*) AS n FROM quarantine').n,
        quarantinedHistory,
        historyProvenance: {
          legacyHistoryMode: db.meta('legacy_history_mode') || null,
          legacyTurns,
          nativeTurns,
          quarantinedTurns: quarantinedHistory,
        },
        rollbackBlockers: {
          guards: db.one('SELECT count(*) AS n FROM guards').n,
          pausedScopes: db.one('SELECT count(*) AS n FROM scopes WHERE paused<>0').n,
          nonExpressibleRecords: db.one("SELECT count(*) AS n FROM records WHERE state NOT IN ('active','retired')").n,
          legacyQuarantine: db.one("SELECT count(*) AS n FROM quarantine WHERE kind='legacy'").n,
          jobs: db.one('SELECT count(*) AS n FROM jobs').n,
        },
        ...(rbFreeze ? {
          rollbackFreeze: { rollback_id: rbFreeze.rollback_id, status: rbFreeze.status, seq: rbFreeze.proof?.seq ?? null },
        } : {}),
        grants: db.all('SELECT source AS source_id, grant_id, rights FROM grants ORDER BY source').map(g => ({
          source_id: g.source_id, grant_id: g.grant_id, rights: JSON.parse(g.rights),
        })),
      };
    }
    if (command === 'grant') {
      if (!arg || fs.existsSync(arg)) fail('new_credential_file_required');
      const grant = db.grant(target, tail === '--context' ? ['read','write','context'] : undefined);
      write(arg,grant);
      return { source_id: target, grant_id: grant.grant_id };
    }
    if (command === 'revoke') {
      if (!target) fail('source_required');
      db.revoke(target);
      return { revoked: target };
    }
    if (command === 'snapshot') return snapshot(db,target);
    if (command === 'freeze') {
      if (!target || !arg || path.resolve(target) === path.resolve(arg) || fs.existsSync(target) || fs.existsSync(arg)) {
        fail('two_new_output_files_required');
      }
      const result = freeze(db);
      write(target,result.proof);
      write(arg,result.events);
      return { state: 'frozen', seq: result.proof.seq };
    }
    return transfer(db,target,command);
  } finally { db.close(); }
}

try { show(run()); }
catch (err) { console.error(err.code || err.message); process.exitCode = 1; }
