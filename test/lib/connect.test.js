// connect.test.js: the pairing logic of "Connect a computer" (server/lib/connect.js): one-time codes, machines, name rules, limits.
import { addUser, freshDb } from '../helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const D = await freshDb();
// positional `?` over db.js's named-parameter helpers
const q = (sql, a) => { let i = 0; return [sql.replace(/\?/g, () => `:p${i++}`), Object.fromEntries(a.map((v, k) => [`p${k}`, v]))]; };
const db = { prepare: (sql) => ({ run: (...a) => D.run(...q(sql, a)), get: (...a) => D.get(...q(sql, a)), all: (...a) => D.all(...q(sql, a)) }) };
const C = await import('../../server/lib/connect.js');
const PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest mam-connect';
const HK = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIhost';
const reg = { name: 'My PC', ssh_user: 'me', ssh_port: 22, host_key: HK };
const paired = (uid, over = {}) => { const r = C.redeemCode(C.createCode(uid, 'windows', PUB).code); return { ...r, ...(over.reg ? { reg: over.reg } : {}) }; };

test('createCode: validates os and key, 20 chars of the code alphabet, 15 minutes; only the hash is stored', async () => {
  const u = await addUser();
  assert.throws(() => C.createCode(u.id, 'beos', PUB), { statusCode: 400 });
  for (const k of ['', 'ssh-rsa AAAA', 'ssh-ed25519 AAAA\nx', 'ssh-ed25519 AAAA x y']) assert.throws(() => C.createCode(u.id, 'windows', k), { statusCode: 400 }, k);
  const { code, expires } = C.createCode(u.id, 'mac', PUB);
  assert.match(code, /^[abcdefghjkmnpqrstuvwxyz23456789]{20}$/);
  assert.ok(Math.abs(expires - Math.floor(Date.now() / 1000) - 900) <= 2);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM connect_codes').all()).includes(code));
});

test('redeemCode: single use, expiry, unknown codes and wrong OS', async () => {
  const u = await addUser();
  const { code } = C.createCode(u.id, 'windows', PUB);
  assert.equal(C.redeemCode(code, 'mac'), null); // wrong OS: refused without burning the link
  const r = C.redeemCode(code, 'windows');
  assert.deepEqual([r.uid, r.os, r.pubkey, /^[0-9a-f]{64}$/.test(r.token)], [u.id, 'windows', PUB, true]);
  assert.equal(C.redeemCode(code), null);
  assert.equal(C.redeemCode('x'.repeat(20)), null);
  assert.equal(C.redeemCode('../etc/passwd'), null);
  const old = C.createCode(u.id, 'linux', PUB).code;
  db.prepare('UPDATE connect_codes SET expires = 1 WHERE uid = ?').run(u.id);
  assert.equal(C.redeemCode(old), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM connect_codes WHERE uid = ?').get(u.id).n, 0);
  assert.equal(db.prepare('SELECT token_hash FROM machines WHERE id = ?').get(r.machineId).token_hash.length, 64); // stored hashed
});

test('createCode keeps at most 5 live codes per member (the oldest go) and purges expired rows and stale unregistered machines', async () => {
  const u = await addUser(); const v = await addUser();
  C.createCode(v.id, 'windows', PUB);
  const codes = [];
  for (let i = 0; i < 7; i++) { codes.push(C.createCode(u.id, 'windows', PUB).code) }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM connect_codes WHERE uid = ?').get(u.id).n, 5);
  assert.equal(C.redeemCode(codes[0]), null);
  assert.ok(C.redeemCode(codes[6]));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM connect_codes WHERE uid = ?').get(v.id).n, 1);
  const stale = C.redeemCode(C.createCode(v.id, 'windows', PUB).code); // never registered
  db.prepare('UPDATE machines SET created = 1 WHERE id = ?').run(stale.machineId);
  C.createCode(v.id, 'windows', PUB);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM machines WHERE id = ?').get(stale.machineId).n, 0);
});

const HW1 = 'a'.repeat(64), HW2 = 'b'.repeat(64);
const sys = (uid, os, over = {}) => { const m = C.redeemCode(C.createCode(uid, os, PUB).code, os); return { id: m.machineId, ...C.registerMachine(m.machineId, m.token, { ...reg, name: 'gamma', ...over }) }; };
const rowsOf = (uid) => C.listMachines(uid).map((m) => [m.name, m.os, m.flavor]);

test('one computer, several systems: the same hardware id puts them under ONE host name, one row each, the flavor stored', async () => {
  const u = await addUser();
  assert.equal(sys(u.id, 'windows', { hw: HW1 }).name, 'gamma');
  const lin = sys(u.id, 'linux', { hw: HW1, flavor: 'arch' });
  assert.deepEqual([lin.name, lin.sibling, lin.replaced], ['gamma', true, null]);
  assert.deepEqual(rowsOf(u.id), [['gamma', 'windows', ''], ['gamma', 'linux', 'arch']]);
  const u2 = await addUser(); // Linux arch then Linux ubuntu on the same hardware, then Windows: three systems, one name
  sys(u2.id, 'linux', { hw: HW1, flavor: 'arch' });
  assert.equal(sys(u2.id, 'linux', { hw: HW1, flavor: 'ubuntu' }).name, 'gamma');
  assert.equal(sys(u2.id, 'windows', { hw: HW1 }).name, 'gamma');
  assert.equal(C.listMachines(u2.id).length, 3);
});

test('the same system set up again (same hardware, os, shell and flavor) REPLACES its row; another flavor is a sibling', async () => {
  const u = await addUser();
  const a = sys(u.id, 'windows', { hw: HW1 });
  const w2 = sys(u.id, 'windows', { hw: HW1 });
  assert.deepEqual([w2.name, w2.replaced?.id, w2.sibling], ['gamma', a.id, false]);
  const l1 = sys(u.id, 'linux', { hw: HW1, flavor: 'arch' });
  const l2 = sys(u.id, 'linux', { hw: HW1, flavor: 'arch' });
  assert.equal(l2.replaced?.id, l1.id);
  assert.equal(sys(u.id, 'linux', { hw: HW1, flavor: 'ubuntu' }).replaced, null);
  assert.equal(C.listMachines(u.id).length, 3); // windows, arch, ubuntu
});

test('different hardware or unknown hardware: the numbers, unless the systems visibly differ', async () => {
  const u = await addUser();
  assert.equal(sys(u.id, 'windows', { hw: HW1 }).name, 'gamma');
  assert.equal(sys(u.id, 'windows', { hw: HW2 }).name, 'gamma-2'); // both know their hardware and it differs: another computer
  const v = await addUser();
  sys(v.id, 'windows', { hw: HW1 });
  assert.equal(sys(v.id, 'linux').name, 'gamma'); // one side has no hardware id and the os differs: a sibling
  const v2 = await addUser();
  sys(v2.id, 'windows');
  assert.equal(sys(v2.id, 'windows').name, 'gamma-2'); // no hardware id on either side, same os (not linux): another computer
  const w = await addUser();
  sys(w.id, 'linux');
  assert.equal(sys(w.id, 'linux').name, 'gamma-2'); // linux without flavors: another computer
  assert.equal(sys(w.id, 'linux', { flavor: 'arch' }).name, 'gamma-3'); // only one side names its distribution
  sys(w.id, 'linux', { flavor: 'ubuntu', name: 'box' });
  assert.equal(sys(w.id, 'linux', { flavor: 'arch', name: 'box' }).name, 'box'); // two distributions, no hardware id: siblings
});

test('renameMachine renames every system of the computer; removeMachine takes one row only', async () => {
  const u = await addUser();
  const w = sys(u.id, 'windows', { hw: HW1 }); const l = sys(u.id, 'linux', { hw: HW1, flavor: 'arch' });
  sys(u.id, 'mac', { hw: HW2, name: 'other' });
  assert.deepEqual(C.renameMachine(u.id, l.id, 'Panther'), { id: l.id, old: 'gamma', name: 'panther' });
  assert.deepEqual(rowsOf(u.id).map((r) => r[0]), ['panther', 'panther', 'other']);
  assert.equal(C.renameMachine(u.id, w.id, 'other').name, 'other-2'); // a name another computer holds
  assert.deepEqual(C.systemIds(u.id, w.id), [w.id, l.id]);
  assert.equal(C.renameMachine(u.id, w.id, 'other-2').name, 'other-2'); // its own name is never a clash
  C.removeMachine(u.id, w.id);
  assert.deepEqual(C.systemIds(u.id, l.id), [l.id]);
  assert.equal(C.listMachines(u.id).length, 2);
});

test('registerMachine: token check, name sanitising and uniqueness per member, re-registering keeps the name', async () => {
  const u = await addUser(); const v = await addUser();
  const a = paired(u.id);
  assert.throws(() => C.registerMachine(a.machineId, 'bad'.repeat(20), reg), { statusCode: 401 });
  assert.throws(() => C.registerMachine(99999, a.token, reg), { statusCode: 401 });
  assert.equal(C.machineForToken(a.machineId, a.token), null); // not registered yet: invisible
  assert.equal(C.registerMachine(a.machineId, a.token, reg).name, 'my-pc');
  assert.equal(C.machineForToken(a.machineId, a.token).uid, u.id);
  assert.equal(C.machineForToken(a.machineId, 'x'.repeat(64)), null);
  const b = paired(u.id);
  assert.equal(C.registerMachine(b.machineId, b.token, reg).name, 'my-pc-2');
  const c = paired(u.id);
  assert.equal(C.registerMachine(c.machineId, c.token, { ...reg, name: 'MY  PC!!' }).name, 'my-pc-3');
  assert.equal(C.registerMachine(c.machineId, c.token, { ...reg, name: 'other', ssh_port: 2222 }).name, 'my-pc-3'); // keeps its name, updates the rest
  assert.equal(C.listMachines(u.id).find((m) => m.id === c.machineId).ssh_port, 2222);
  const w = paired(v.id);
  assert.equal(C.registerMachine(w.machineId, w.token, reg).name, 'my-pc'); // another member: no clash
  const long = paired(u.id);
  const ln = C.registerMachine(long.machineId, long.token, { ...reg, name: 'Ä'.repeat(5) + 'x'.repeat(60) }).name;
  assert.match(ln, /^[a-z0-9][a-z0-9-]{0,30}$/);
  const empty = paired(u.id);
  assert.equal(C.registerMachine(empty.machineId, empty.token, { ...reg, name: '***' }).name, 'computer');
  assert.equal(C.listMachines(u.id).length, 5);
  assert.equal(C.listMachines(v.id).length, 1);
});

test('registerMachine rejects a bad user, port or host key (nothing is written)', async () => {
  const u = await addUser();
  const a = paired(u.id);
  for (const bad of [{ ssh_user: '' }, { ssh_user: 'a\nb' }, { ssh_user: 'a;b' }, { ssh_user: 'x'.repeat(65) }, { ssh_port: 0 }, { ssh_port: 70000 }, { ssh_port: 'x' }, { ssh_port: 22.5 },
    { host_key: '' }, { host_key: 'ssh-dss AAAA' }, { host_key: `${HK}\nssh-rsa AAAA` }, { host_key: `${HK} comment` }, { host_key: 'ecdsa-sha2-nistp999 AAAA' }]) {
    assert.throws(() => C.registerMachine(a.machineId, a.token, { ...reg, ...bad }), { statusCode: 400 }, JSON.stringify(bad));
  }
  assert.equal(C.listMachines(u.id).length, 0);
  assert.equal(C.registerMachine(a.machineId, a.token, { ...reg, ssh_user: 'Jane Doe', host_key: 'ecdsa-sha2-nistp256 AAAAE2Vj' }).name, 'my-pc');
});

test('the machine limit counts REGISTERED machines; the refusing code is still consumed; remove frees a slot', async () => {
  const u = await addUser();
  const max = (await import('../../server/lib/tiers.js')).limitsOf(u.id).machines;
  assert.equal(max, 5);
  const ms = [];
  for (let i = 0; i < max; i++) { const m = paired(u.id); C.registerMachine(m.machineId, m.token, { ...reg, name: `pc${i}` }); ms.push(m); }
  const { code } = C.createCode(u.id, 'windows', PUB);
  assert.equal(C.redeemCode(code), null);
  assert.equal(C.redeem(code).reason, 'invalid'); // consumed
  assert.equal(C.redeem(C.createCode(u.id, 'windows', PUB).code).reason, 'limit');
  assert.equal(C.removeMachine(u.id + 1, ms[0].machineId), null); // not theirs
  assert.equal(C.removeMachine(u.id, ms[0].machineId).name, 'pc0');
  assert.ok(C.redeemCode(C.createCode(u.id, 'windows', PUB).code));
  C.touchMachine(ms[1].machineId);
  assert.ok(C.listMachines(u.id).find((m) => m.id === ms[1].machineId).last_seen > 0);
});

test('redeem / peekCode accept a list of systems (the .sh door takes mac and linux, never windows)', async () => {
  const u = await addUser();
  const w = C.createCode(u.id, 'windows', PUB).code;
  assert.equal(C.peekCode(w, ['mac', 'linux']), false);
  assert.equal(C.redeemCode(w, ['mac', 'linux']), null);
  assert.ok(C.peekCode(w, 'windows')); // not burned by the wrong door
  for (const os of ['mac', 'linux']) {
    const code = C.createCode(u.id, os, PUB).code;
    assert.equal(C.peekCode(code, ['mac', 'linux']), true);
    assert.equal(C.redeemCode(code, ['mac', 'linux']).os, os);
  }
});

test('renameMachine: slug + uniqueness per member like registerMachine, null for a machine that is not theirs or not registered, 422 for an empty name', async () => {
  const u = await addUser(); const v = await addUser();
  const a = paired(u.id); C.registerMachine(a.machineId, a.token, reg);
  const b = paired(u.id); C.registerMachine(b.machineId, b.token, { ...reg, name: 'Other' });
  const w = paired(v.id); C.registerMachine(w.machineId, w.token, reg);
  assert.deepEqual(C.renameMachine(u.id, a.machineId, 'Work Mac!'), { id: a.machineId, old: 'my-pc', name: 'work-mac' });
  assert.equal(C.renameMachine(u.id, b.machineId, 'work mac').name, 'work-mac-2');
  assert.equal(C.renameMachine(u.id, b.machineId, 'Work-Mac-2').name, 'work-mac-2'); // itself is not a clash
  assert.equal(C.renameMachine(u.id, w.machineId, 'x'), null); // v's machine
  assert.equal(C.renameMachine(u.id, 99999, 'x'), null);
  const raw = paired(u.id); // never registered: invisible
  assert.equal(C.renameMachine(u.id, raw.machineId, 'x'), null);
  for (const bad of ['', '  ', '--', 'Ä!', null, undefined, 7, {}]) assert.throws(() => C.renameMachine(u.id, a.machineId, bad), { statusCode: 422 }, String(bad));
  assert.equal(C.renameMachine(u.id, a.machineId, 'x'.repeat(80)).name.length, 31);
  assert.equal(C.listMachines(u.id).find((m) => m.id === a.machineId).name.length, 31);
});
