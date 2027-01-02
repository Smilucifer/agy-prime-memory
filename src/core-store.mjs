import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { normalizeLibraryBinding, resolveRealPathForMatch } from './config.mjs';
import { atomicWriteTextSync } from './atomic-file.mjs';
import { assertLabLocation, assertProjectLab, labIdentity } from './project-lab.mjs';
import { coversProject } from './project-scope.mjs';
import { EXTERNAL_SOURCE_ID_RE, ExternalMemoryError, fallbackRedactSecrets, sanitizeContextTags } from './external-memory.mjs';

export const digest = value => createHash('sha256').update(value).digest('hex');
export const fail = (code, status = 409) => { throw new ExternalMemoryError(status, code); };
export const clean = value => sanitizeContextTags(fallbackRedactSecrets(value)).trim();
export const uid = randomUUID;
export const schemaVersion = 1;
export function identifier(value, name = 'id') {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > 256 ||
      /[\x00-\x1f]/.test(value)) fail('invalid_' + name, 400);
  return value;
}

const schema = `
  CREATE TABLE meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE grants (source TEXT PRIMARY KEY, grant_id TEXT NOT NULL, token_hash TEXT UNIQUE,
    rights TEXT NOT NULL);
  CREATE TABLE records (id TEXT PRIMARY KEY, owner TEXT NOT NULL, key TEXT NOT NULL,
    revision TEXT NOT NULL, state TEXT NOT NULL, content TEXT NOT NULL, type TEXT NOT NULL,
    workspace TEXT NOT NULL, policy TEXT NOT NULL, attributes TEXT NOT NULL,
    starts INTEGER, expires INTEGER, created INTEGER NOT NULL, updated INTEGER NOT NULL,
    UNIQUE(owner,key));
  CREATE INDEX visible ON records(owner,workspace,state,policy);
  CREATE VIRTUAL TABLE facts USING fts5(id UNINDEXED, content, tokenize='trigram');
  CREATE TRIGGER reindex_change AFTER UPDATE ON records BEGIN
    DELETE FROM facts WHERE id=old.id;
    INSERT INTO facts SELECT new.id,new.content WHERE new.state='active';
  END;
  CREATE TRIGGER reindex_new AFTER INSERT ON records WHEN new.state='active' BEGIN
    INSERT INTO facts VALUES(new.id,new.content);
  END;
  CREATE TABLE guards(owner TEXT, key TEXT, revision TEXT NOT NULL, PRIMARY KEY(owner,key));
  CREATE TABLE receipts (generation TEXT, source TEXT, operation TEXT, key TEXT NOT NULL,
    fingerprint TEXT, result TEXT NOT NULL, PRIMARY KEY(generation,source,operation));
  CREATE TABLE events(seq INTEGER PRIMARY KEY, effect TEXT NOT NULL, chain TEXT NOT NULL);
  CREATE TABLE sessions(sid TEXT PRIMARY KEY, source TEXT, session TEXT, workspace TEXT, title TEXT,
    UNIQUE(source,session));
  CREATE TABLE turns(id TEXT PRIMARY KEY, sid TEXT REFERENCES sessions, n INTEGER, role TEXT, content TEXT,
    stamp INTEGER, fingerprint TEXT, parent INTEGER, interaction TEXT, permission TEXT, epoch TEXT,
    UNIQUE(sid,n,role));
  CREATE INDEX parents ON turns(sid,parent,interaction);
  CREATE VIRTUAL TABLE history USING fts5(id UNINDEXED, content, tokenize='trigram');
  CREATE TABLE jobs(turn TEXT PRIMARY KEY REFERENCES turns, epoch TEXT, generation TEXT, mode TEXT);
  CREATE TABLE evidence(record TEXT, turn TEXT, blocked INTEGER DEFAULT 0, PRIMARY KEY(record,turn));
  CREATE INDEX origins ON evidence(turn,blocked);
  CREATE TABLE scopes(workspace TEXT PRIMARY KEY, revision TEXT NOT NULL, paused INTEGER DEFAULT 0,
    pending INTEGER DEFAULT 1, body TEXT, manifest TEXT);
  CREATE TABLE quarantine(kind TEXT, ref TEXT, reason TEXT, PRIMARY KEY(kind,ref));
  PRAGMA user_version=1;
`;

const EXTRA_SCHEMA = `CREATE TABLE IF NOT EXISTS pm_vectors(id TEXT PRIMARY KEY,revision TEXT,model TEXT,body TEXT);
  CREATE TABLE IF NOT EXISTS legacy_keys(owner TEXT,hash TEXT,local_key TEXT,revision TEXT,
    PRIMARY KEY(owner,hash),UNIQUE(owner,local_key));
  CREATE TABLE IF NOT EXISTS legacy_rows(record TEXT PRIMARY KEY REFERENCES records(id),
    baseline TEXT NOT NULL, checksum TEXT NOT NULL, restricted INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS legacy_orphans(ref TEXT PRIMARY KEY,payload TEXT NOT NULL,checksum TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS legacy_sessions(sid TEXT PRIMARY KEY REFERENCES sessions(sid),original_path TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS legacy_history_quarantine(ref TEXT PRIMARY KEY,source TEXT NOT NULL,
    session TEXT NOT NULL,workspace TEXT NOT NULL,original_workspace TEXT NOT NULL,
    turn_index INTEGER NOT NULL,role TEXT NOT NULL,timestamp INTEGER NOT NULL,
    content_sha256 TEXT NOT NULL,reason TEXT NOT NULL,payload TEXT NOT NULL,checksum TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS history_provenance(turn_id TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
    origin_kind TEXT NOT NULL);
  CREATE VIEW IF NOT EXISTS eligible_records AS
    SELECT r.* FROM records r LEFT JOIN legacy_rows l ON l.record=r.id
    WHERE l.restricted=0 OR (l.record IS NULL AND json_type(r.attributes,'$.legacyFamily') IS NULL);
  CREATE TRIGGER IF NOT EXISTS invalidate_vector AFTER UPDATE ON records BEGIN
    DELETE FROM pm_vectors WHERE id=old.id;
  END;`;

const SQLITE_READONLY_RECOVERY = 264;
const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');

function stripWinExtendedPrefix(p) {
  if (process.platform !== 'win32') return p;
  if (p.startsWith('\\\\?\\UNC\\')) return `\\\\${p.slice(8)}`;
  if (p.startsWith('\\\\?\\')) return p.slice(4);
  return p;
}

export function toSqliteRwUri(filePath) {
  const resolved = stripWinExtendedPrefix(path.resolve(filePath));
  return `${pathToFileURL(resolved).href}?mode=rw`;
}

function isCorruptOrUnknownSqliteError(err) {
  const msg = String(err?.message || '');
  return /file is not a database|not a database|database disk image is malformed|malformed|unsupported file format|file is encrypted/i.test(msg);
}

function isSqliteReadonlyRecoveryError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.errcode === SQLITE_READONLY_RECOVERY) return true;
  const errstr = String(err.errstr || '');
  const msg = String(err.message || '');
  return /SQLITE_READONLY_RECOVERY/i.test(errstr) || /SQLITE_READONLY_RECOVERY/i.test(msg);
}

function assertValidSqliteHeader(dbFile) {
  let fd = null;
  try {
    fd = fs.openSync(dbFile, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile()) fail('nonregular_library_database');
    if (st.size === 0) fail('empty_library_database');
    if (st.size < 100) fail('unknown_library_format');
    const header = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, header, 0, 16, 0);
    if (bytesRead !== 16 || !header.equals(SQLITE_HEADER_MAGIC)) {
      fail('unknown_library_format');
    }
  } catch (err) {
    if (err instanceof ExternalMemoryError) throw err;
    if (err?.code === 'ENOENT') fail('missing_library');
    throw err;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function assertRegularManagedDirectory(resolvedDir) {
  let dirStat;
  try {
    dirStat = fs.lstatSync(resolvedDir);
  } catch (err) {
    if (err?.code === 'ENOENT') fail('missing_library_directory');
    throw err;
  }
  if (dirStat.isSymbolicLink()) fail('symlink_library_directory');
  if (!dirStat.isDirectory()) fail('invalid_library_directory');
  if (fs.existsSync(path.join(resolvedDir, 'memory.db')) || fs.existsSync(path.join(resolvedDir, 'records'))) {
    fail('legacy_directory_requires_migration');
  }
}

function assertRegularManagedDatabaseFile(resolvedDir) {
  const dbFile = path.join(resolvedDir, 'prime.sqlite');
  let dbStat;
  try {
    dbStat = fs.lstatSync(dbFile);
  } catch (err) {
    if (err?.code === 'ENOENT') fail('missing_library');
    throw err;
  }
  if (dbStat.isSymbolicLink()) fail('symlink_library_database');
  if (!dbStat.isFile()) fail('nonregular_library_database');
  if (dbStat.size === 0) fail('empty_library_database');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    let sideStat;
    try {
      sideStat = fs.lstatSync(dbFile + suffix);
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      throw err;
    }
    if (sideStat.isSymbolicLink()) fail('symlink_library_database');
    if (!sideStat.isFile()) fail('nonregular_library_database');
  }
  return dbFile;
}

function verifyManagedMigrationManifest(resolvedDir, canonicalDir, binding) {
  const migFile = path.join(resolvedDir, 'migration.json');
  let migStat;
  try {
    migStat = fs.lstatSync(migFile);
  } catch (err) {
    if (err?.code === 'ENOENT') fail('missing_migration_manifest');
    throw err;
  }
  if (migStat.isSymbolicLink()) fail('symlink_migration_manifest');
  if (!migStat.isFile() || migStat.size === 0) fail('invalid_migration_manifest');
  let mig;
  try {
    mig = JSON.parse(fs.readFileSync(migFile, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    fail('invalid_migration_manifest');
  }
  if (!mig || typeof mig !== 'object' || Array.isArray(mig)) fail('invalid_migration_manifest');
  if (mig.phase !== 'active') fail('migration_not_active');
  if (mig.library_id !== binding.library_id || mig.generation !== binding.generation) {
    fail('migration_identity_mismatch');
  }
  for (const key of ['directory', 'memoryDir', 'targetDir']) {
    if (Object.hasOwn(mig, key)) {
      if (
        typeof mig[key] !== 'string' ||
        !mig[key].trim() ||
        resolveRealPathForMatch(mig[key]) !== canonicalDir
      ) {
        fail('migration_directory_mismatch');
      }
    }
  }
  return mig;
}

function verifyManagedDbIdentity(db, canonicalDir, binding, mig) {
  let format, directory, libraryId, generation, state, manifestRaw;
  try {
    const userVersion = db.prepare('PRAGMA user_version').get()?.user_version;
    if (userVersion !== schemaVersion) fail('unknown_library_format');
    const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").get();
    if (!hasMeta) fail('unknown_library_format');
    const getMeta = db.prepare('SELECT value FROM meta WHERE name=?');
    format = getMeta.get('format')?.value;
    directory = getMeta.get('directory')?.value;
    libraryId = getMeta.get('library_id')?.value;
    generation = getMeta.get('generation')?.value;
    state = getMeta.get('state')?.value;
    manifestRaw = getMeta.get('manifest')?.value;
    if (getMeta.get('project_lab') || getMeta.get('project_checkpoint') ||
        db.prepare("SELECT 1 FROM sqlite_master WHERE name='j1_scopes'").get()) fail('unknown_library_format');
  } catch (err) {
    if (err instanceof ExternalMemoryError) throw err;
    if (isCorruptOrUnknownSqliteError(err) || /no such (?:table|column)/i.test(String(err?.message || ''))) {
      fail('unknown_library_format');
    }
    throw err;
  }
  if (format !== 'prime-independent') fail('unknown_library_format');
  if (typeof libraryId !== 'string' || !libraryId || typeof generation !== 'string' || !generation) {
    fail('unknown_library_format');
  }
  if (libraryId !== binding.library_id || generation !== binding.generation) {
    fail('library_binding_mismatch');
  }
  if (directory !== canonicalDir) fail('library_requires_rebind');
  if (state !== 'open') fail('library_restricted', 503);
  if (manifestRaw !== undefined && mig && mig.id !== undefined) {
    let dbManifest;
    try {
      dbManifest = JSON.parse(manifestRaw);
    } catch {
      fail('invalid_migration_manifest');
    }
    if (dbManifest && typeof dbManifest === 'object' && dbManifest.id !== undefined && mig.id !== dbManifest.id) {
      fail('migration_identity_mismatch');
    }
  }
}

export function preflightManagedLibrary(dir, rawBinding) {
  const binding = normalizeLibraryBinding(rawBinding);
  if (typeof dir !== 'string' || !dir.trim() || /[\x00-\x1f\x7f]/.test(dir)) {
    fail('invalid_library_directory', 400);
  }
  const resolvedDir = path.resolve(dir);
  assertRegularManagedDirectory(resolvedDir);
  const canonicalDir = resolveRealPathForMatch(resolvedDir);
  const mig = verifyManagedMigrationManifest(resolvedDir, canonicalDir, binding);
  const dbFile = assertRegularManagedDatabaseFile(resolvedDir);
  assertValidSqliteHeader(dbFile);
  let ro = null;
  let needsRecovery = false;
  try {
    ro = new DatabaseSync(dbFile, { readOnly: true });
    ro.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1500');
    verifyManagedDbIdentity(ro, canonicalDir, binding, mig);
  } catch (err) {
    // Windows may return READONLY_CANTINIT or CANTOPEN for a missing
    // shared-memory index. Retry only when WAL data is actually present.
    const hotWal = [8, 1288, 14].includes(err?.errcode) &&
      fs.statSync(dbFile + '-wal', { throwIfNoEntry: false })?.size > 0;
    if (isSqliteReadonlyRecoveryError(err) || hotWal) {
      needsRecovery = true;
    } else if (isCorruptOrUnknownSqliteError(err)) {
      fail('unknown_library_format');
    } else {
      throw err;
    }
  } finally {
    ro?.close();
    ro = null;
  }
  if (needsRecovery) {
    assertRegularManagedDirectory(resolvedDir);
    const verifiedDbFile = assertRegularManagedDatabaseFile(resolvedDir);
    assertValidSqliteHeader(verifiedDbFile);
    let rw = null;
    try {
      rw = new DatabaseSync(toSqliteRwUri(verifiedDbFile));
      rw.exec('PRAGMA busy_timeout=1500; PRAGMA query_only=ON');
      verifyManagedDbIdentity(rw, canonicalDir, binding, mig);
    } catch (err) {
      if (err instanceof ExternalMemoryError) throw err;
      if (!fs.existsSync(verifiedDbFile)) fail('missing_library');
      if (isCorruptOrUnknownSqliteError(err)) fail('unknown_library_format');
      throw err;
    } finally {
      rw?.close();
    }
  }
  return { dir: canonicalDir, file: dbFile, binding };
}

// All writers use the same synchronous transaction. A callback must never await a model.
export class CoreStore {
  constructor(dir, { maintenance = false, importing = false, projectBackup = false, libraryBinding,
    createProjectLab = false, projectAdmin = false, _onAfterPreflight } = {}) {
    if (typeof createProjectLab !== 'boolean' || typeof projectAdmin !== 'boolean') fail('project_lab_required');
    if (createProjectLab || projectAdmin) {
      if (libraryBinding !== undefined || maintenance || importing || (projectAdmin && createProjectLab))
        fail('project_lab_required');
      assertLabLocation(dir);
      if (createProjectLab) {
        // Exclusive mkdir is the only public provisioning route. An existing
        // directory, even an empty one, cannot be converted in place.
        fs.mkdirSync(dir, { mode: 0o700 });
        assertLabLocation(dir);
      } else {
        assertRegularManagedDatabaseFile(dir);
      }
    }
    if (libraryBinding !== undefined) {
      if (importing) fail('invalid_library_binding', 400);
      const binding = normalizeLibraryBinding(libraryBinding);
      const pre = preflightManagedLibrary(dir, binding);
      if (typeof _onAfterPreflight === 'function') _onAfterPreflight();
      const resolvedDir = path.resolve(dir);
      assertRegularManagedDirectory(resolvedDir);
      const canonicalDir = resolveRealPathForMatch(resolvedDir);
      if (canonicalDir !== pre.dir) fail('library_requires_rebind');
      const preOpenMig = verifyManagedMigrationManifest(resolvedDir, canonicalDir, binding);
      this.dir = canonicalDir;
      this.checkpoint = path.join(this.dir, 'project-checkpoint.json');
      this.file = assertRegularManagedDatabaseFile(resolvedDir);
      assertValidSqliteHeader(this.file);
      try {
        this.db = new DatabaseSync(toSqliteRwUri(this.file));
      } catch (err) {
        if (!fs.existsSync(this.file)) fail('missing_library');
        if (isCorruptOrUnknownSqliteError(err)) fail('unknown_library_format');
        throw err;
      }
      try {
        this.db.exec('PRAGMA busy_timeout=1500; PRAGMA locking_mode=EXCLUSIVE; PRAGMA foreign_keys=ON; PRAGMA query_only=ON');
        verifyManagedDbIdentity(this.db, this.dir, binding, preOpenMig);
        this.db.exec('PRAGMA query_only=OFF; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
        this.tx(() => {
          assertRegularManagedDirectory(resolvedDir);
          assertRegularManagedDatabaseFile(resolvedDir);
          const lockedMig = verifyManagedMigrationManifest(resolvedDir, this.dir, binding);
          verifyManagedDbIdentity(this.db, this.dir, binding, lockedMig);
          this.db.exec(EXTRA_SCHEMA);
        });
      } catch (err) {
        this.close();
        if (isCorruptOrUnknownSqliteError(err)) fail('unknown_library_format');
        throw err;
      }
      return;
    }

    if (!createProjectLab && !projectAdmin) fs.mkdirSync(dir, { recursive: true });
    this.dir = resolveRealPathForMatch(dir);
    if (fs.existsSync(path.join(dir, 'memory.db')) || fs.existsSync(path.join(dir, 'records'))) {
      fail('legacy_directory_requires_migration');
    }
    this.file = path.join(dir, 'prime.sqlite');
    const fresh = !fs.existsSync(this.file);
    if ((importing || createProjectLab) && !fresh) fail('target_exists');
    if (projectAdmin && fresh) fail('missing_library');
    this.checkpoint = path.join(this.dir, 'project-checkpoint.json');
    if (fresh && fs.existsSync(this.checkpoint)) fail('missing_project_library');
    this.db = new DatabaseSync(projectAdmin ? toSqliteRwUri(this.file) : this.file);
    try {
      this.db.exec('PRAGMA busy_timeout=1500; PRAGMA locking_mode=EXCLUSIVE; PRAGMA foreign_keys=ON');
      const version = this.one('PRAGMA user_version').user_version;
      if (!fresh && (![schemaVersion,2].includes(version) ||
          this.meta('format') !== 'prime-independent')) fail('unknown_library_format');
      if (projectAdmin) assertProjectLab(this);
      if (version === 2) {
        if (maintenance && !projectBackup) fail('project_recovery_requires_host');
        if (!this.meta('project_checkpoint') || !fs.existsSync(this.checkpoint) ||
            fs.readFileSync(this.checkpoint,'utf8') !== this.meta('project_checkpoint') ||
            !this.one('SELECT id FROM j1_scopes LIMIT 1')) fail('project_checkpoint_mismatch');
      } else if (!fresh && (this.meta('project_checkpoint') || fs.existsSync(this.checkpoint) ||
          this.one("SELECT 1 FROM sqlite_master WHERE name='j1_scopes'"))) fail('project_downgrade');
      if (!fresh && !maintenance && this.meta('directory') !== this.dir) fail('library_requires_rebind');
      if (!fresh && !maintenance) this.assertOpen();
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
      this.tx(() => {
        if (fresh) {
          this.db.exec(schema);
          for (const [name, value] of Object.entries({ format: 'prime-independent', library_id: uid(),
            generation: uid(), directory: this.dir, epoch: uid(), state: importing?'importing':'open' })) this.set(name, value);
        }
        if (createProjectLab) this.set('project_lab', labIdentity(this));
        if (!maintenance && this.dir !== this.meta('directory')) fail('library_requires_rebind');
        if (!maintenance && !importing) this.assertOpen();
        this.db.exec(EXTRA_SCHEMA);
      });
    } catch (err) { this.close(); throw err; }
  }

  one(sql, ...args) { return this.db.prepare(sql).get(...args); }
  all(sql, ...args) { return this.db.prepare(sql).all(...args); }
  run(sql, ...args) { return this.db.prepare(sql).run(...args); }
  meta(name) { return this.one('SELECT value FROM meta WHERE name=?', name)?.value; }
  set(name, value) { this.run('INSERT OR REPLACE INTO meta VALUES(?,?)', name, value); }
  identity() { return { library_id: this.meta('library_id'), generation: this.meta('generation') }; }
  assertOpen() {
    if (this.meta('state') !== 'open') fail('library_restricted',503);
    const expected=this.meta('project_checkpoint');
    if (expected) {
      try {
        if (fs.readFileSync(this.checkpoint,'utf8')===expected) return;
      } catch { /* a missing checkpoint is never permission to regenerate it */ }
      fail('project_checkpoint_mismatch',503);
    }
  }
  close() { this.db?.close(); this.db = null; }
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      if (result?.then) throw Error('async_transaction');
      this.db.exec('COMMIT');
      return result;
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }

  // Publish the independent high-water mark before COMMIT. A crash in between
  // leaves the library closed for reconciliation, never open on an older epoch.
  sealProjects() {
    const value = JSON.stringify({ ...this.identity(), checkpoint: uid() });
    this.set('project_checkpoint',value);
    atomicWriteTextSync(this.checkpoint,value,{mode:0o600});
  }
  managed(value) {
    if (!value || !this.meta('project_checkpoint')) return false;
    return this.all('SELECT location FROM j1_scopes').some(row => coversProject(JSON.parse(row.location),value));
  }
  event(effect) {
    const previous = this.one('SELECT seq,chain FROM events ORDER BY seq DESC LIMIT 1');
    const seq = (previous?.seq || 0) + 1;
    const json = JSON.stringify(effect);
    this.run('INSERT INTO events VALUES(?,?,?)', seq, json, digest(JSON.stringify([previous?.chain, seq, json])));
  }

  grant(source, rights = ['read', 'write', 'restore']) {
    if (source === 'jarvis2-project') fail('project_grant_required',403);
    if (!EXTERNAL_SOURCE_ID_RE.test(identifier(source))) fail('invalid_source', 400);
    return this.tx(() => {
      this.assertOpen();
      const token = randomBytes(32).toString('hex');
      const grant_id = uid();
      this.run('INSERT OR REPLACE INTO grants VALUES(?,?,?,?)', source, grant_id, digest(token), JSON.stringify(rights));
      this.event({ kind: 'grant', source });
      return { ...this.identity(), grant_id, source_id: source, token };
    });
  }

  revoke(source) {
    this.tx(() => {
      this.assertOpen();
      this.run('DELETE FROM grants WHERE source=?', source);
      this.event({ kind: 'revoke', source });
    });
  }

  authorize(token) {
    this.assertOpen();
    const row = this.one('SELECT source,grant_id,rights FROM grants WHERE token_hash=?', digest(token));
    if (!row) fail('unauthorized', 401);
    return { ...row, rights: JSON.parse(row.rights) };
  }

  record(owner, key) { return this.one('SELECT * FROM records WHERE owner=? AND key=?', owner, key); }
  invalidate(workspace) {
    this.run(`INSERT INTO scopes(workspace,revision) VALUES(?,?) ON CONFLICT(workspace) DO UPDATE SET
      revision=excluded.revision,pending=1,body=NULL,manifest=NULL`, workspace, uid());
  }

  // Called inside the transaction of a command, intake or model result.
  save(row, origins = [], importedTimes = null) {
    const old = this.record(row.owner, row.key);
    const now = Date.now();
    const id = old?.id || row.id || uid();
    const revision = uid();
    const { workspace = '', state = 'active', policy = 'default', type = 'work_fact', content = '' } = row;
    let attrs = typeof row.attributes === 'string' ? row.attributes : JSON.stringify(row.attributes || {});
    if (old && old.attributes !== attrs) {
      const {legacyFamily,legacyVersion}=JSON.parse(old.attributes);
      if (legacyFamily) attrs=JSON.stringify({...JSON.parse(attrs),legacyFamily,legacyVersion});
    }
    if (old && old.workspace !== workspace && row.owner === '@local') this.invalidate(old.workspace);
    this.run(`INSERT INTO records VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(owner,key) DO UPDATE SET revision=excluded.revision,state=excluded.state,
      content=excluded.content,type=excluded.type,workspace=excluded.workspace,policy=excluded.policy,
      attributes=excluded.attributes,starts=excluded.starts,expires=excluded.expires,updated=excluded.updated`,
    id, row.owner, row.key, revision, state, content, type, workspace, policy, attrs,
    row.starts ?? null, row.expires ?? null, old?.created ?? importedTimes?.created ?? now,
    importedTimes?.updated ?? now);
    if (old && (state !== 'active' || origins.length)) {
      this.run('UPDATE evidence SET blocked=1 WHERE record=?', id);
    }
    for (const turn of origins) {
      if (this.one('SELECT 1 FROM evidence WHERE turn=? AND blocked=1', turn)) fail('restricted_evidence');
      this.run('INSERT OR IGNORE INTO evidence(record,turn) VALUES(?,?)', id, turn);
    }
    if (row.owner === '@local') this.invalidate(workspace);
    this.event({ kind: 'record', owner: row.owner, key: row.key, id, revision, state });
    return { id, revision };
  }

  // A projection only sees one exact workspace. An empty workspace is global.
  snapshot(workspace, at = Date.now()) {
    this.assertOpen();
    workspace = resolveRealPathForMatch(workspace);
    const scope = this.one('SELECT revision,paused FROM scopes WHERE workspace=?', workspace);
    const rows = this.all(`SELECT id,revision,content,type,starts,expires FROM eligible_records
      WHERE workspace=? AND owner='@local' AND state='active' AND policy='default' ORDER BY id`, workspace);
    const items = scope?.paused || this.managed(workspace) ? [] : rows.filter(r => (r.starts == null || r.starts <= at) &&
      (r.expires == null || r.expires > at));
    const next = rows.reduce((end, r) => Math.min(end, ...[r.starts,r.expires].filter(t => t > at)), Infinity);
    const manifest = JSON.stringify([this.identity(), this.meta('epoch'), workspace, scope?.revision,
      scope?.paused, next, items.map(r => [r.id,r.revision])]);
    return { workspace, manifest, items };
  }

  publish(snapshot, body) {
    return this.tx(() => {
      const { workspace, manifest } = snapshot;
      if (this.managed(workspace) || manifest !== this.snapshot(workspace).manifest) return false;
      return !!this.run('UPDATE scopes SET pending=0,body=?,manifest=? WHERE workspace=?',
        clean(body), manifest, workspace).changes;
    });
  }

  summary(workspace) {
    workspace = resolveRealPathForMatch(workspace);
    if (this.managed(workspace)) return '';
    const row = this.one('SELECT body,manifest FROM scopes WHERE workspace=?', workspace);
    if (!row?.manifest) return '';
    if (row.manifest === this.snapshot(workspace).manifest) return row.body;
    this.run('UPDATE scopes SET pending=1,body=NULL,manifest=NULL WHERE workspace=? AND manifest=?', workspace, row.manifest);
    return '';
  }
}
