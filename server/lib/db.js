// db.js: the SQLite handle, a numbered migration runner and tiny query helpers. Replaces $wpdb, WP user meta
// (user_kv) and the WordPress schema/activation machinery.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIGRATIONS = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
let db = null; // the one process-wide handle

// Open (creating the directory) the database, WAL + foreign keys, and apply pending migrations.
export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate();
  return db;
}

// A module's own migrations (lib/modules.js sets this when it is loaded; db.js must not import it): () -> [{ name, dir }].
let moduleMigrations = () => [];
export const setModuleMigrations = (fn) => { moduleMigrations = fn; };

// Apply server/db/migrations/NNN_*.sql not yet in schema_migrations, each in its own transaction; then each module's
// <module>/migrations/NNN_*.sql the same way, recorded as `<module>:<file>` (a module's NEW tables; the core list is never rewritten).
export function migrate() {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const done = new Set(all('SELECT name FROM schema_migrations').map((r) => r.name));
  const apply = (dir, prefix) => {
    for (const file of readdirSync(dir).filter((f) => /^\d+_.*\.sql$/.test(f)).sort()) {
      const name = prefix + file;
      if (done.has(name)) continue;
      db.exec('BEGIN');
      try {
        db.exec(readFileSync(resolve(dir, file), 'utf8'));
        run('INSERT INTO schema_migrations (name, applied_at) VALUES (:name, :now)', { name, now: Math.floor(Date.now() / 1000) });
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw new Error(`migration ${name} failed: ${e.message}`);
      }
    }
  };
  apply(MIGRATIONS, '');
  for (const m of moduleMigrations()) apply(m.dir, `${m.name}:`);
}

// Run fn inside a transaction (re-entrant: a nested call just joins the outer one). Sync, so no interleaving.
let txDepth = 0;
export const tx = (fn) => begin('BEGIN', fn);
// The same, with the database's write lock taken AT THE START (BEGIN IMMEDIATE): for a look-then-write that another PROCESS on this
// database must not get between (a plain BEGIN takes the lock at its first write, and a writer in between fails that write). It waits
// for another writer up to busy_timeout. Nested in an open transaction it joins that one, whatever kind it is.
export const txNow = (fn) => begin('BEGIN IMMEDIATE', fn);
function begin(how, fn) {
  if (txDepth > 0) return fn();
  db.exec(how);
  txDepth = 1;
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    txDepth = 0;
  }
}

export function closeDb() {
  if (db) db.close();
  db = null;
}

// One row (or undefined); params are named (:name).
export function get(sql, params = {}) { return db.prepare(sql).get(params); }
// All rows.
export function all(sql, params = {}) { return db.prepare(sql).all(params); }
// Execute a write; returns { changes, id } (id = last insert rowid as a Number).
export function run(sql, params = {}) {
  const r = db.prepare(sql).run(params);
  return { changes: Number(r.changes), id: Number(r.lastInsertRowid) };
}

// get_user_meta(): a JSON value from user_kv, or `dflt` when absent.
export function getUserKv(uid, key, dflt = null) {
  const r = get('SELECT value FROM user_kv WHERE user_id = :uid AND key = :key', { uid, key });
  if (!r) return dflt;
  try { return JSON.parse(r.value); } catch { return dflt; }
}
// update_user_meta(): upsert a JSON value.
export function setUserKv(uid, key, value) {
  run(`INSERT INTO user_kv (user_id, key, value) VALUES (:uid, :key, :value)
       ON CONFLICT (user_id, key) DO UPDATE SET value = excluded.value`, { uid, key, value: JSON.stringify(value) });
}
// Global (not per member) JSON values: get_option() style. Today only the tools kill switch (lib/tools.js).
export function getSiteKv(key, dflt = null) {
  const r = get('SELECT value FROM site_kv WHERE key = :key', { key });
  if (!r) return dflt;
  try { return JSON.parse(r.value); } catch { return dflt; }
}
export function setSiteKv(key, value) {
  run(`INSERT INTO site_kv (key, value) VALUES (:key, :value) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, { key, value: JSON.stringify(value) });
}
// delete_user_meta().
export function delUserKv(uid, key) {
  run('DELETE FROM user_kv WHERE user_id = :uid AND key = :key', { uid, key });
}
