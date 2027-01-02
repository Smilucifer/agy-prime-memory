import fs from 'node:fs';
import path from 'node:path';
import { assertLabLocation } from './project-lab.mjs';
import { CoreStore, digest, fail, uid } from './core-store.mjs';

const file = dir => path.join(dir, 'prime.sqlite');
const manifest = dir => path.join(dir, 'snapshot.json');
const position = db => db.one('SELECT seq,chain FROM events ORDER BY seq DESC LIMIT 1') || { seq: 0, chain: null };

function empty(dir) {
  // Require a new directory. No recovery path overwrites a live database.
  fs.mkdirSync(dir, { mode: 0o700 });
}

function copy(db, dir) {
  empty(dir);
  db.run('VACUUM INTO ?', file(dir));
  const souls = path.join(db.dir,'souls');
  if (fs.existsSync(souls)) fs.cpSync(souls, path.join(dir,'souls'), { recursive: true });
}

export function snapshot(db, dir) {
  db.assertOpen();
  if (db.meta('project_lab') || db.meta('project_checkpoint')) assertLabLocation(dir);
  copy(db,dir);
  if (db.meta('project_checkpoint')) fs.copyFileSync(db.checkpoint,path.join(dir,'project-checkpoint.json'));
  const saved = new CoreStore(dir, { maintenance: true, projectBackup:true });
  try { saved.tx(() => saved.set('state','snapshot')); }
  finally { saved.close(); }
  const info = { ...db.identity(), ...position(db), sha256: digest(fs.readFileSync(file(dir))) };
  fs.writeFileSync(manifest(dir), JSON.stringify(info), { flag: 'wx', mode: 0o600 });
  return info;
}

// Keep the proof on separate trusted media. Only the frozen original can
// establish the final position. An asynchronous export alone is insufficient.
export function freeze(db) {
  if (db.meta('project_checkpoint')) fail('project_recovery_requires_host');
  if (db.meta('state') === 'open') db.tx(() => db.set('state','frozen'));
  if (db.meta('state') !== 'frozen') fail('library_restricted');
  return { proof: { ...db.identity(), ...position(db), frozen: true },
    events: db.all('SELECT * FROM events ORDER BY seq') };
}

function verified(db, info, proof, events) {
  const { library_id, generation } = db.identity();
  const head = position(db);
  if (db.one('PRAGMA integrity_check').integrity_check !== 'ok' ||
      !proof?.frozen || !Array.isArray(events) || proof.library_id !== library_id ||
      proof.generation !== generation || info.library_id !== library_id || info.generation !== generation ||
      info.seq !== head.seq || info.chain !== head.chain || proof.seq < info.seq) return false;
  const tail = events.filter(e => e.seq > info.seq);
  let { seq, chain } = head;
  for (const e of tail) {
    if (e.seq !== ++seq || digest(JSON.stringify([chain ?? undefined, seq, e.effect])) !== e.chain) return false;
    chain = e.chain;
  }
  return seq === proof.seq && chain === proof.chain;
}

function reset(db, state) {
  db.set('state',state);
  db.set('directory',db.dir);
  db.set('epoch',uid());
  db.set('generation',uid());
  db.run('DELETE FROM grants');
  db.run('DELETE FROM pm_vectors');
  db.run('DELETE FROM jobs');
  db.run("UPDATE turns SET permission='deny'");
  db.run('UPDATE scopes SET body=NULL,manifest=NULL,pending=1');
}

export function restore(source, destination, proof, events) {
  // Reject a J1 backup before creating a destination or copying the database.
  if (fs.lstatSync(path.join(source, 'project-checkpoint.json'), { throwIfNoEntry: false }))
    fail('project_recovery_requires_host');
  const info = JSON.parse(fs.readFileSync(manifest(source),'utf8'));
  empty(destination);
  fs.copyFileSync(file(source),file(destination),fs.constants.COPYFILE_EXCL);
  const intact = digest(fs.readFileSync(file(destination))) === info.sha256;
  const db = new CoreStore(destination, { maintenance: true });
  try {
    const valid = intact && db.meta('state') === 'snapshot' && verified(db,info,proof,events);
    const effects = valid ? events.filter(e => e.seq > info.seq).map(e => JSON.parse(e.effect)) : [];
    // Changes whose impact cannot be localized never result in a partial reopen.
    const bounded = valid && effects.every(e => ['record','guard','intake','distilled','operation'].includes(e.kind));
    return db.tx(() => {
      reset(db,'restricted');
      if (bounded) {
        for (const e of effects) {
          if (e.kind === 'record') {
            const old = db.record(e.owner,e.key);
            db.save({ ...(old || { owner: e.owner, key: e.key, id: e.id }), state: 'quarantined' });
            db.run('DELETE FROM guards WHERE owner=? AND key=?',e.owner,e.key);
          }
          if (e.kind === 'guard') {
            db.run('INSERT OR REPLACE INTO guards VALUES(?,?,?)',e.owner,e.key,e.revision);
            db.event(e);
          }
        }
        db.set('state','open');
      }
      db.event({ kind: 'restored', verified: bounded });
      return { ...db.identity(), state: db.meta('state'),
        quarantined: db.one("SELECT count(*) AS n FROM records WHERE state='quarantined'").n };
    });
  } finally { db.close(); }
}

export function transfer(db, destination, mode) {
  if (db.meta('project_checkpoint')) fail('project_recovery_requires_host');
  if (!['move','clone'].includes(mode)) fail('invalid_transfer');
  db.assertOpen();
  if (fs.existsSync(destination)) fail('target_exists');
  if (mode === 'move') freeze(db);
  copy(db, destination);
  const target = new CoreStore(destination, { maintenance: true });
  try {
    if (target.one('PRAGMA integrity_check').integrity_check !== 'ok' ||
        target.identity().library_id !== db.identity().library_id ||
        position(target).chain !== position(db).chain) fail('transfer_incomplete');
    return target.tx(() => {
      if (mode === 'clone') {
        reset(target,'open');
        target.set('library_id',uid());
        target.run('DELETE FROM receipts');
      } else {
        target.set('directory',target.dir);
        target.set('state','open');
        target.run('DELETE FROM grants');
      }
      target.event({ kind: mode });
      return target.identity();
    });
  } finally { target.close(); }
}
