import { dir } from '../helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
const db = await import('../../server/lib/db.js');

const file = join(dir, 'nested', 'deeper', 'db.sqlite');
db.openDb(file);
const mkUser = (login) => db.run("INSERT INTO users (login, email, pass_hash, created_at) VALUES (:l, :e, 'x', 1)", { l: login, e: login + '@x.test' }).id;

test('openDb creates missing directories and applies the migration', () => {
  assert.ok(existsSync(file));
  assert.equal(db.all('SELECT name FROM schema_migrations').length, 37);
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE name = 'posts'"));
});

test('migrate is idempotent: a second run applies nothing', () => {
  const before = db.all('SELECT * FROM schema_migrations');
  db.migrate();
  db.migrate();
  assert.deepEqual(db.all('SELECT * FROM schema_migrations'), before);
});

test('reopening an existing database does not re-run migrations', () => {
  db.closeDb();
  db.openDb(file);
  assert.equal(db.all('SELECT name FROM schema_migrations').length, 37);
});

test('a failing migration rolls back, names the file in the error, and leaves the bookkeeping untouched', () => {
  db.run("DELETE FROM schema_migrations WHERE name = '001_init.sql'"); // makes 001 pending again; it fails (tables exist)
  assert.throws(() => db.migrate(), /migration 001_init\.sql failed: .*already exists/);
  assert.equal(db.all("SELECT * FROM schema_migrations WHERE name = '001_init.sql'").length, 0);
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE name = 'users'"), 'existing data survives the failed attempt');
  db.run("INSERT INTO schema_migrations (name, applied_at) VALUES ('001_init.sql', 1)");
  db.migrate(); // healthy again
});

test('openDb(":memory:") skips the mkdir and still migrates', () => {
  db.closeDb();
  db.openDb(':memory:');
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE name = 'users'"));
  db.closeDb();
  db.openDb(file);
});

test('get/all/run use named parameters; run returns changes and id as Numbers', () => {
  const r = db.run("INSERT INTO users (login, email, pass_hash, created_at) VALUES (:l, :e, 'x', 1)", { l: 'a', e: 'a@x.test' });
  assert.equal(r.changes, 1);
  assert.equal(typeof r.id, 'number');
  assert.equal(db.get('SELECT login FROM users WHERE id = :id', { id: r.id }).login, 'a');
  assert.equal(db.get('SELECT * FROM users WHERE id = :id', { id: 99999 }), undefined);
  assert.equal(db.all('SELECT * FROM users WHERE login = :l', { l: 'a' }).length, 1);
  assert.equal(db.run('DELETE FROM users WHERE id = :id', { id: r.id }).changes, 1);
});

test('run surfaces SQL errors to the caller', () => {
  assert.throws(() => db.run('INSERT INTO nope VALUES (1)'), /no such table/);
});

test('kv: get default, set/get JSON round trip, overwrite, delete', () => {
  const uid = mkUser('kv');
  assert.equal(db.getUserKv(uid, 'k'), null);
  assert.equal(db.getUserKv(uid, 'k', 'dflt'), 'dflt');
  for (const v of [42, 'str', true, null, [1, 2], { a: { b: [1] } }]) {
    db.setUserKv(uid, 'k', v);
    assert.deepEqual(db.getUserKv(uid, 'k', 'dflt'), v);
  }
  db.setUserKv(uid, 'k', 1);
  db.setUserKv(uid, 'k', 2);
  assert.equal(db.all('SELECT * FROM user_kv WHERE user_id = :u', { u: uid }).length, 1);
  db.delUserKv(uid, 'k');
  assert.equal(db.getUserKv(uid, 'k', 'gone'), 'gone');
});

test('kv: corrupt stored JSON yields the default', () => {
  const uid = mkUser('kvbad');
  db.run("INSERT INTO user_kv (user_id, key, value) VALUES (:u, 'k', '{not json')", { u: uid });
  assert.equal(db.getUserKv(uid, 'k', 'dflt'), 'dflt');
});

test('kv is scoped per user', () => {
  const a = mkUser('kva'), b = mkUser('kvb');
  db.setUserKv(a, 'k', 'A');
  assert.equal(db.getUserKv(b, 'k'), null);
});

test('tx commits on success and returns the value', () => {
  const r = db.tx(() => { mkUser('txok'); return 'v'; });
  assert.equal(r, 'v');
  assert.ok(db.get("SELECT 1 AS x FROM users WHERE login = 'txok'"));
});

test('tx rolls back everything on throw and rethrows', () => {
  assert.throws(() => db.tx(() => { mkUser('txbad'); throw new Error('boom'); }), /boom/);
  assert.equal(db.get("SELECT 1 AS x FROM users WHERE login = 'txbad'"), undefined);
});

test('tx nesting joins the outer transaction: inner throw caught inside does not roll back, outer throw rolls all back', () => {
  assert.throws(() => db.tx(() => {
    mkUser('outer');
    db.tx(() => mkUser('inner'));
    throw new Error('late');
  }), /late/);
  assert.equal(db.get("SELECT 1 AS x FROM users WHERE login IN ('outer','inner')"), undefined);
});

test('tx works again after a failed one (depth reset)', () => {
  assert.throws(() => db.tx(() => { throw new Error('x'); }));
  assert.equal(db.tx(() => 5), 5);
});

test('foreign keys are on: deleting a user cascades its kv', () => {
  const uid = mkUser('cascade');
  db.setUserKv(uid, 'k', 1);
  db.run('DELETE FROM users WHERE id = :id', { id: uid });
  assert.equal(db.all('SELECT * FROM user_kv WHERE user_id = :u', { u: uid }).length, 0);
});

test('closeDb is safe to call twice', () => {
  db.closeDb();
  db.closeDb();
  db.openDb(file);
});
