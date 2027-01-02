// Phase 1: the project schema is experimental and must never upgrade an
// existing user library. A missing host config is not evidence of a lab.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolvePluginDataDir, resolveRealPathForMatch as real } from './config.mjs';
import { ExternalMemoryError } from './external-memory.mjs';

const reject = () => { throw new ExternalMemoryError(409, 'project_lab_required'); };
const present = file => Boolean(fs.lstatSync(file, { throwIfNoEntry: false }));

export function assertLabLocation(dir, cfg) {
  if (!dir || !path.isAbsolute(dir) || /^[/\\]{2}/.test(dir) ||
      (process.platform === 'win32' && dir.slice(2).includes(':'))) reject();
  const target = real(dir);
  if (!target || /^[/\\]{2}/.test(target) || target === path.parse(target).root ||
      /^(primary|personal)$/i.test(path.basename(target))) reject();
  if (cfg && (cfg.kernel !== 'independent' || cfg.libraryBinding !== undefined ||
      cfg.managedConfig !== undefined || real(cfg.memoryDir) !== target)) reject();
  const leaf = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (leaf && (!leaf.isDirectory() || leaf.isSymbolicLink())) reject();

  const data = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data');
  const protectedRoots = [data, resolvePluginDataDir()];
  if (process.env.LOCALAPPDATA) protectedRoots.push(path.join(process.env.LOCALAPPDATA, 'PrimeMemory'));
  for (const top of protectedRoots) {
    const root = real(top);
    if (target === root || target.startsWith(root + path.sep)) reject();
  }
  // Check the resolved ancestry too, including a parent junction or a
  // missing/deleted pair config. Never replace a managed or migrated role.
  for (let p = target; ; p = path.dirname(p)) {
    if (['identities.json', 'primary.json', 'personal.json', 'paused', 'migration.json']
      .some(name => present(path.join(p, name)))) reject();
    if (p !== target && present(path.join(p, 'prime.sqlite'))) reject();
    if (p === path.dirname(p)) break;
  }
}

export function labIdentity(db) {
  return JSON.stringify(['pm-j1-lab.v1', db.meta('library_id'), db.meta('generation'), db.meta('directory')]);
}

export function assertProjectLab(db, cfg) {
  assertLabLocation(db.dir, cfg);
  if (db.meta('directory') !== db.dir || db.meta('project_lab') !== labIdentity(db)) reject();
}
