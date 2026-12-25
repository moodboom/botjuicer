// Migration 034 + lib/runtime/hosts.js: the hosts table, every existing member on host 1, and the database staying usable by the image
// of before it (additive only: that image neither reads nor writes the two tables).
import { addUser, dir, freshDb } from '../helpers.js';
import { startFakeDocker } from '../docker-fake.js';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
const db = await import('../../server/lib/db.js');
const H = await import('../../server/lib/runtime/hosts.js');
const MIG = resolve(import.meta.dirname, '../../server/db/migrations');
const M034 = '034_hosts.sql';
let fd;
after(async () => { if (fd) await fd.close(); });
beforeEach(() => { delete process.env.MAM_SANDBOX_HOST_INSTANCE; });

// A database file as the release before left it: every core migration below 034, with members in it.
function before034(name, members) {
  const file = join(dir, name), raw = new DatabaseSync(file);
  raw.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  for (const f of readdirSync(MIG).filter((x) => /^\d+_.*\.sql$/.test(x)).sort()) {
    if (f >= M034) continue;
    raw.exec(readFileSync(join(MIG, f), 'utf8'));
    raw.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, 1)').run(f);
  }
  for (const id of members) raw.prepare("INSERT INTO users (id, login, email, pass_hash, display_name, role, verified_at, created_at) VALUES (?, ?, ?, 'x', 'M', 'member', 1, 1)").run(id, `m${id}`, `m${id}@example.test`);
  raw.close();
  return file;
}

test('034: host 1 exists as local, every existing member is on it, nothing else changed', () => {
  db.closeDb(); db.openDb(before034('mig034.sqlite', [11, 12, 13]));
  const hosts = db.all('SELECT * FROM hosts');
  assert.equal(hosts.length, 1);
  assert.deepEqual([hosts[0].id, hosts[0].instance, hosts[0].state, hosts[0].mem_budget, hosts[0].docker_host, hosts[0].net], [1, 'local', 'active', 0, '', '']);
  assert.ok(hosts[0].created_at > 0);
  assert.deepEqual(db.all('SELECT user_id, host_id FROM member_hosts ORDER BY user_id').map((r) => [r.user_id, r.host_id]), [[11, 1], [12, 1], [13, 1]]);
  assert.equal(H.of(12).id, 1); assert.equal(H.placed(12), true);
  assert.deepEqual(H.memberCounts(), { 1: 3 });
  assert.equal(H.many(), false);
});

test('034 is additive: what the image of before it does on the migrated database still works, and its new member is on host 1', () => {
  db.closeDb(); db.openDb(before034('mig034b.sqlite', [21]));
  // the older image knows neither table: it adds a member, writes their workspace record and deletes a member
  db.run("INSERT INTO users (id, login, email, pass_hash, display_name, role, verified_at, created_at) VALUES (22, 'n', 'n@example.test', 'x', 'N', 'member', 1, 1)");
  db.setUserKv(22, '_mam_sandbox_provisioned', { runtime: 'docker', host: 'local', volume: 'mam-home-u22', at: 1 });
  assert.equal(H.placed(22), false);
  assert.equal(H.of(22).id, 1, 'no row = host 1');
  db.run('DELETE FROM users WHERE id = 21');
  assert.deepEqual(db.all('SELECT user_id FROM member_hosts'), [], 'the deleted member\'s row went with them');
  assert.deepEqual(db.getUserKv(22, '_mam_sandbox_provisioned'), { runtime: 'docker', host: 'local', volume: 'mam-home-u22', at: 1 });
});

test('host 1 names the machine the settings name: local, or the configured instance; its decisions never read the row', () => {
  db.closeDb(); db.openDb(before034('mig034c.sqlite', []));
  H.syncFirst({});
  assert.equal(H.byId(1).instance, 'local');
  H.syncFirst({ MAM_SANDBOX_HOST_INSTANCE: 'i-0123456789abcdef0' });
  assert.equal(H.byId(1).instance, 'i-0123456789abcdef0');
  H.syncFirst({});
  assert.equal(H.byId(1).instance, 'local');
  assert.equal(H.label(H.byId(1)), 'local');
});

test('a member whose home is made is recorded on host 1; a recorded member is never moved by that', async () => {
  await freshDb(); db.run('DELETE FROM member_hosts'); db.run('DELETE FROM hosts WHERE id != 1');
  fd = await startFakeDocker();
  const R = await import('../../server/lib/runtime/index.js');
  const a = await addUser(), b = await addUser();
  assert.equal(H.placed(a.id), false);
  await R.provision(a.id);
  assert.deepEqual(db.all('SELECT user_id, host_id FROM member_hosts').map((r) => [r.user_id, r.host_id]), [[a.id, 1]]);
  const two = H.add({ instance: 'i-two', docker_host: 'https://10.0.0.9:2376', net: '10.200', slot: 's1' });
  try {
    H.assign(b.id, two.id);
    H.record(b.id);
    assert.equal(H.of(b.id).id, two.id);
    assert.equal(H.label(H.of(b.id)), `h${two.id}`);
    assert.equal(H.many(), true);
    assert.deepEqual(H.memberMap(), { [a.id]: 1, [b.id]: two.id });
  } finally { db.run('DELETE FROM member_hosts'); db.run('DELETE FROM hosts WHERE id != 1'); }
});

test('the up-time book: stretches a host was up add up within a month, survive a restart of the app, and start at 0 in a new month', async () => {
  await freshDb(); db.run('DELETE FROM hosts WHERE id != 1'); db.run("UPDATE hosts SET up_month = '', up_s = 0, up_mark = 0, power = '' WHERE id = 1");
  const t0 = Date.UTC(2026, 11, 10, 12, 0, 0) / 1000;
  H.power(1, true, t0);
  assert.equal(H.upSeconds(H.byId(1), t0 + 600), 600, 'the running stretch counts before it is booked');
  H.power(1, true, t0 + 300); // a tick
  H.power(1, false, t0 + 900); // stopped
  assert.deepEqual([H.byId(1).up_s, H.byId(1).up_mark, H.byId(1).power, H.byId(1).started_at, H.byId(1).stopped_at], [900, 0, 'down', t0, t0 + 900]);
  H.power(1, false, t0 + 5000); // down stays down: nothing counted
  H.power(1, true, t0 + 6000);
  assert.equal(H.upSeconds(H.byId(1), t0 + 6100), 1000);
  const jan = Date.UTC(2027, 0, 1, 0, 5, 0) / 1000;
  assert.equal(H.upSeconds(H.byId(1), jan), 0, 'a new month reads 0 until the first call books it');
  H.power(1, true, jan);
  H.power(1, true, jan + 60);
  assert.deepEqual([H.byId(1).up_month, H.byId(1).up_s], ['2027-01', 60]);
  db.run("UPDATE hosts SET up_month = '', up_s = 0, up_mark = 0, power = '', started_at = 0, stopped_at = 0 WHERE id = 1");
});
