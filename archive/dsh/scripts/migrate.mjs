#!/usr/bin/env node
// Full checkout only. No default library, host discovery or automatic activation.
import fs from 'node:fs';
import path from 'node:path';
import {
  migrate,
  activate,
  verifyQuarantinedHistory,
  rollbackCheck,
  rollback,
  resumeRollback,
  abortRollback,
  verifyRollback,
} from '../src/core-migrate.mjs';

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

async function run([command, dir, target, arg, ...rest]) {
  if (command === 'verify' && dir && !target) return verifyRollback(dir);
  if (command === 'rollback-abort' && dir && !target) return abortRollback(dir);
  if (command === 'rollback-check' && dir && target && !arg) return rollbackCheck(dir, path.resolve(target));
  if (command === 'verify-history' && dir && target && !rest.length && (!arg || arg === '--promote')) {
    return verifyQuarantinedHistory(dir, readJson(target), { promote: arg === '--promote' });
  }
  if (dir && target && !rest.length) {
    if (command === 'import') {
      const plan = arg ? readJson(arg) : {};
      return migrate(dir, target, plan);
    }
    if (command === 'activate' && !arg) return activate(dir, target);
    if (command === 'rollback' && arg) return rollback(dir, target, path.resolve(arg));
    if (command === 'rollback-retry' && arg) return resumeRollback(dir, target, path.resolve(arg));
  }
  throw Error(
    'Usage: migrate import <offline-copy> <new-directory> [plan.json] | activate <directory> <manifest-id> | ' +
    'verify-history <directory> <proof-plan.json> [--promote] | rollback-check <independent-directory> <legacy-package> | ' +
    'rollback <independent-directory> <new-directory> <legacy-package> | rollback-retry <independent-directory> <new-directory> <legacy-package> | ' +
    'rollback-abort <independent-directory> | verify <legacy-export>',
  );
}
try { console.log(JSON.stringify(await run(process.argv.slice(2)), null, 2)); }
catch (e) { console.error(e.code || (e instanceof SyntaxError ? 'invalid_json' : e.message)); process.exitCode = 1; }
