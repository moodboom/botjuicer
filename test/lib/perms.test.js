import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const P = await import('../../server/lib/perms.js');
const T = await import('../../server/lib/tiers.js');
const D = await import('../../server/lib/runtime/docker.js');
const role = (u) => db.get('SELECT role FROM users WHERE id = :id', { id: u.id }).role;
let u;
beforeEach(async () => { await freshDb(); u = await addUser(); delete process.env.MAM_TIERS; process.env.MAM_TIER_DEFAULT = 'low'; delete process.env.MAM_SANDBOX_HOMES; });

test('grant/revoke are idempotent, record who granted, and reject unknown perms', () => {
  const g = P.grantPerm(u.id, 'unlimited_cpu', 7);
  assert.deepEqual([g, P.grantPerm(u.id, 'unlimited_cpu'), P.hasPerm(u.id, 'unlimited_cpu')], [true, false, true]);
  assert.equal(db.get('SELECT granted_by FROM user_permissions WHERE uid = :id', { id: u.id }).granted_by, 7);
  assert.deepEqual([P.revokePerm(u.id, 'unlimited_cpu'), P.revokePerm(u.id, 'unlimited_cpu'), P.permsOf(u.id)], [true, false, []]);
  assert.throws(() => P.grantPerm(u.id, 'root'), /unknown permission root \(known: admin, /);
  assert.throws(() => P.revokePerm(u.id, 'nope'), /unknown permission/);
});

test('admin: the permission and users.role cannot disagree, whichever is written', async () => {
  P.grantPerm(u.id, 'admin');
  assert.deepEqual([role(u), P.isAdmin(u)], ['admin', true]);
  P.revokePerm(u.id, 'admin');
  assert.deepEqual([role(u), P.isAdmin(u)], ['member', false]);
  db.run("UPDATE users SET role = 'admin' WHERE id = :id", { id: u.id }); // legacy writer
  assert.deepEqual([P.permsOf(u.id), P.isAdmin(u)], [['admin'], true]);
  db.run("UPDATE users SET role = 'member' WHERE id = :id", { id: u.id });
  assert.deepEqual(P.permsOf(u.id), []);
  const a = await addUser({ role: 'admin' }); // inserted as admin
  assert.deepEqual(P.permsOf(a.id), ['admin']);
  db.run('DELETE FROM users WHERE id = :id', { id: a.id }); // cascades
  assert.equal(db.get('SELECT COUNT(*) AS n FROM user_permissions WHERE uid = :id', { id: a.id }).n, 0);
});

test('migration 003 grants admin to every existing admin', async () => {
  for (const t of ["perm_admin_out", "role_admin_new"]) db.run(`DROP TRIGGER ${t}`);
  const a = await addUser({ role: 'admin' });
  db.run('DELETE FROM user_permissions');
  const { readFileSync } = await import('node:fs');
  const sql = readFileSync(new URL('../../server/db/migrations/003_user_permissions.sql', import.meta.url), 'utf8');
  const ins = /INSERT INTO user_permissions[^;]*;/.exec(sql)[0];
  db.run(ins);
  assert.deepEqual(P.permsOf(a.id), ['admin']);
  assert.deepEqual(P.permsOf(u.id), []);
});

test('limitsOf: tier with unlimited_* applied (0 = none); other perms leave it', () => {
  assert.deepEqual(T.limitsOf(u.id), { ...T.tierOf(u.id), unlimited: [] });
  P.grantPerm(u.id, 'admin');
  assert.deepEqual(T.limitsOf(u.id).unlimited, []);
  for (const p of ['unlimited_cpu', 'unlimited_disk', 'unlimited_memory', 'unlimited_sessions']) P.grantPerm(u.id, p);
  const l = T.limitsOf(u.id);
  assert.deepEqual([l.cpus, l.storage, l.memory, l.maxSessions, l.pids, l.unlimited.length], [0, 0, 0, 0, 512, 4]);
});

test('lan_access: a listed permission, off by default, not an unlimited_* limit', () => {
  assert.ok(P.knownPerms().includes('lan_access'));
  assert.deepEqual(P.permsOf(u.id), []);
  P.grantPerm(u.id, 'lan_access');
  assert.deepEqual(T.limitsOf(u.id), { ...T.tierOf(u.id), unlimited: [] });
  P.revokePerm(u.id, 'lan_access');
});

test('docker createBody omits the lifted fields only', () => {
  P.grantPerm(u.id, 'unlimited_cpu');
  let hc = D.createBody(u.id).HostConfig;
  assert.deepEqual([hc.NanoCpus, 'Memory' in hc, hc.MemorySwap, hc.PidsLimit], [undefined, true, 1073741824, 512]);
  P.revokePerm(u.id, 'unlimited_cpu'); P.grantPerm(u.id, 'unlimited_memory');
  hc = D.createBody(u.id).HostConfig;
  assert.deepEqual([hc.NanoCpus, 'Memory' in hc, 'MemorySwap' in hc], [1e9, false, false]);
  P.grantPerm(u.id, 'unlimited_cpu');
  hc = D.createBody(u.id).HostConfig;
  assert.deepEqual(Object.keys(hc).filter((k) => /Memory|Cpus/.test(k)), []);
  assert.equal(hc.PidsLimit, 512);
});

test('docker createBody always sends PidsLimit: the unlimited tier gets the ceiling, never no cap', () => {
  T.setTier(u.id, 'unlimited');
  const hc = D.createBody(u.id).HostConfig;
  assert.deepEqual(Object.keys(hc).filter((k) => /Memory|Cpus/.test(k)), []);
  assert.equal(hc.PidsLimit, D.PIDS_CEILING);
  assert.ok(hc.PidsLimit > 0);
  T.setTier(u.id, '');
});
