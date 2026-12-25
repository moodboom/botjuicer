import { addUser, freshDb } from './helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const db = await freshDb('mam.sqlite'); // = the file config.dbFile (MAM_DB) points at
const CLI = fileURLToPath(new URL('../server/cli.js', import.meta.url));
let u;
beforeEach(async () => { await freshDb('mam.sqlite'); u = await addUser({ email: 'Ann@Example.test', verified: false }); });
// The CLI is a process-level script, so run it for real against the temp DB (it opens and closes its own handle).
const cli = (...args) => {
  db.closeDb();
  const r = spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, MAM_SECRETS: '/dev/null' }, encoding: 'utf8', timeout: 15000 });
  db.openDb(process.env.MAM_DB);
  return r;
};
const row = () => db.get('SELECT role, verified_at FROM users WHERE id = :id', { id: u.id });

test('promote makes the user an admin and says so', () => {
  const r = cli('promote', 'ann@example.test');
  assert.deepEqual([r.status, r.stdout.trim()], [0, 'ann@example.test is now an admin']);
  assert.equal(row().role, 'admin');
});

test('demote makes an admin a member again', () => {
  db.run("UPDATE users SET role = 'admin' WHERE id = :id", { id: u.id });
  const r = cli('demote', 'Ann@Example.test');
  assert.deepEqual([r.status, r.stdout.trim()], [0, 'Ann@Example.test is now a member']);
  assert.equal(row().role, 'member');
});

test('verify stamps verified_at once and never overwrites an earlier one', () => {
  assert.equal(row().verified_at, null);
  assert.equal(cli('verify', 'ann@example.test').status, 0);
  const first = row().verified_at;
  assert.ok(first > 0);
  db.run('UPDATE users SET verified_at = 123 WHERE id = :id', { id: u.id });
  cli('verify', 'ann@example.test');
  assert.equal(row().verified_at, 123);
});

test('an unknown email exits 1 with a message on stderr and changes nothing', () => {
  const r = cli('promote', 'nobody@example.test');
  assert.deepEqual([r.status, r.stderr.trim(), r.stdout], [1, 'no user with email nobody@example.test', '']);
  assert.equal(row().role, 'member');
});

test('bad usage exits 2 with the usage line', () => {
  for (const args of [[], ['promote'], ['explode', 'ann@example.test'], ['', 'x']]) {
    const r = cli(...args);
    assert.equal(r.status, 2, JSON.stringify(args));
    assert.match(r.stderr, /usage: node server\/cli\.js promote\|demote\|verify <email>/);
  }
});

const tierKv = () => db.getUserKv(u.id, '_mam_tier', null);

test('tier: shows the default, sets a tier, shows it, and - clears back to the default', () => {
  let r = cli('tier', 'ann@example.test');
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), 'ann@example.test tier ' + JSON.stringify({ name: 'low', memory: 1073741824, cpus: 1, pids: 512, storage: 2147483648, maxSessions: 2, idle: 30, attach: 6291456, media: 26214400, maxTodos: 50, maxProjects: 3, machines: 5, seats: 1, jobs: 2, jobMinInterval: 60, jobTimeout: 10, mailPerDay: null, mailRecipients: 5, mailAttach: 10485760, netMonth: 161061273600 }));
  r = cli('tier', 'ann@example.test', 'med');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /"name":"med".*"maxSessions":4/);
  assert.equal(tierKv(), 'med');
  assert.match(cli('tier', 'ann@example.test').stdout, /"name":"med"/);
  r = cli('tier', 'ann@example.test', '-');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /"name":"low"/);
  assert.equal(tierKv(), null);
});

test('tier: an unknown tier exits 1 naming the known ones and changes nothing; an unknown email exits 1', () => {
  const r = cli('tier', 'ann@example.test', 'huge');
  assert.deepEqual([r.status, r.stdout], [1, '']);
  assert.match(r.stderr, /unknown tier huge \(known: low, med, high, unlimited\)/);
  assert.equal(tierKv(), null);
  assert.equal(cli('tier', 'nobody@example.test', 'low').status, 1);
});

test('tier: usage (no email) exits 2 and lists the tiers', () => {
  const r = cli('tier');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /tier <email> \[low\|med\|high\|unlimited\|-\]/);
});

test('the CLI only touches the matching user', async () => {
  const other = await addUser({ email: 'bob@example.test' });
  cli('promote', 'ann@example.test');
  assert.equal(db.get('SELECT role FROM users WHERE id = :id', { id: other.id }).role, 'member');
});

test('perms/grant/revoke: list, grant (idempotent), revoke; admin stays mirrored in users.role; promote/demote are aliases', () => {
  assert.match(cli('perms', 'ann@example.test').stdout, /permissions: \(none\)/);
  let r = cli('grant', 'ann@example.test', 'unlimited_cpu');
  assert.deepEqual([r.status, r.stdout.split('\n')[0]], [0, 'ann@example.test: unlimited_cpu granted']);
  assert.match(r.stdout, /apply at the next start/);
  assert.match(cli('grant', 'ann@example.test', 'unlimited_cpu').stdout, /already granted/);
  assert.match(cli('perms', 'ann@example.test').stdout, /permissions: unlimited_cpu\n.*"cpus":0/);
  assert.equal(cli('grant', 'ann@example.test', 'admin').status, 0);
  assert.equal(row().role, 'admin');
  assert.match(cli('perms', 'ann@example.test').stdout, /permissions: admin, unlimited_cpu/);
  assert.match(cli('revoke', 'ann@example.test', 'unlimited_cpu').stdout, /unlimited_cpu revoked/);
  assert.match(cli('revoke', 'ann@example.test', 'unlimited_cpu').stdout, /not held/);
  assert.equal(cli('demote', 'ann@example.test').stdout.trim(), 'ann@example.test is now a member');
  assert.deepEqual([row().role, db.all('SELECT perm FROM user_permissions WHERE uid = :id', { id: u.id })], ['member', []]);
});

test('grant: an unknown perm exits 1 listing the known ones; a missing perm or email is an error', () => {
  const r = cli('grant', 'ann@example.test', 'root');
  assert.deepEqual([r.status, r.stdout], [1, '']);
  assert.match(r.stderr, /unknown permission root \(known: admin, operator, unlimited_cpu, unlimited_disk, unlimited_memory, unlimited_sessions, unlimited_tools, lan_access, shares, billing_exempt, tool_browser, tool_mail, tool_schedule, tool_amazon, tool_devtools\)/);
  assert.equal(cli('grant', 'ann@example.test').status, 1);
  assert.equal(cli('grant').status, 2);
  assert.equal(cli('revoke', 'nobody@example.test', 'admin').status, 1);
});

test('tools prints the registry with per-tier defaults; tools <email> shows the effective set + variant; tool_ perms ride grant/revoke', () => {
  let r = cli('tools');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^browser +image\/browser +perm tool_browser +default on: med, high, unlimited$/m);
  assert.match(r.stdout, /^devtools +pack +perm tool_devtools +default on: low, med, high, unlimited$/m);
  assert.match(cli('tools', 'ann@example.test').stdout, /tools: schedule, amazon, devtools {3}image variant: base/);
  assert.match(cli('grant', 'ann@example.test', 'tool_browser').stdout, /tool_browser granted/);
  assert.match(cli('tools', 'ann@example.test').stdout, /tools: browser, schedule, amazon, devtools {3}image variant: browser/);
  assert.match(cli('perms', 'ann@example.test').stdout, /permissions: tool_browser/);
  assert.match(cli('revoke', 'ann@example.test', 'tool_browser').stdout, /tool_browser revoked/);
});

test('tools usage <email> summarises tool_events; tools disable|enable <tool> writes the site kill switch', async () => {
  const ev = await import('../server/lib/toolevents.js');
  assert.match(cli('tools', 'usage', 'ann@example.test').stdout, /\(none\)/);
  ev.recordEvent(u.id, 'mail', { to: 1 });
  ev.recordEvent(u.id, 'mail', { to: 1 }, 1000); // long ago: in total only
  assert.match(cli('tools', 'usage', 'ann@example.test').stdout, /^ {2}mail +today +1 +7d +1 +total +2$/m);
  assert.equal(cli('tools', 'usage', 'nobody@example.test').status, 1);
  assert.match(cli('tools', 'disable', 'mail').stdout, /mail: disabled site-wide \(switched off now: mail/);
  assert.deepEqual(db.getSiteKv('tools_disabled'), ['mail']);
  assert.match(cli('tools', 'enable', 'mail').stdout, /switched off now: none/);
  assert.deepEqual(db.getSiteKv('tools_disabled'), []);
  assert.equal(cli('tools', 'disable', 'nosuch').status, 1);
});

test('claude: status without a store is off; auto on|off persists; upgrade without a store exits 1; bad args exit 1', () => {
  let r = cli('claude', 'status');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /claude store: off .*auto-upgrade on/);
  assert.match(cli('claude', 'auto', 'off').stdout, /auto-upgrade off/);
  assert.match(cli('claude', 'status').stdout, /auto-upgrade off/);
  assert.equal(cli('claude', 'upgrade').status, 1);
  assert.equal(cli('claude', 'auto', 'maybe').status, 1);
  assert.equal(cli('claude').status, 1);
});

test('2fa off: clears the member\'s two-step secret, confirmation, last step, recovery codes and pending challenges, and says so in one line', async () => {
  const S = await import('../server/lib/twostep.js');
  const T = await import('../server/lib/totp.js');
  const { unseal } = await import('../server/lib/seal.js');
  S.begin(u);
  const sec = T.unbase32(unseal(db.get('SELECT totp_secret FROM users WHERE id = :id', { id: u.id }).totp_secret));
  assert.ok(S.confirm(u.id, T.hotp(sec, T.stepOf(Date.now() / 1000))).recovery);
  S.createChallenge(u.id);
  const other = await addUser({ email: 'bob@example.test' });
  S.begin(other); db.run('UPDATE users SET totp_confirmed_at = 1 WHERE id = :id', { id: other.id });
  const r = cli('2fa', 'off', 'ann@example.test');
  assert.deepEqual([r.status, r.stdout.trim()], [0, 'ann@example.test: two-step sign-in is off (secret and recovery codes cleared)']);
  assert.deepEqual({ ...db.get('SELECT totp_secret, totp_confirmed_at, totp_last_step FROM users WHERE id = :id', { id: u.id }) }, { totp_secret: null, totp_confirmed_at: null, totp_last_step: 0 });
  assert.equal(db.get('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = :id', { id: u.id }).n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM twofa_pending WHERE user_id = :id', { id: u.id }).n, 0);
  assert.ok(db.get('SELECT totp_secret FROM users WHERE id = :id', { id: other.id }).totp_secret, 'another member is untouched');
  assert.equal(cli('2fa', 'off', 'ann@example.test').status, 0); // already off: still fine
});

test('2fa off: an unknown address exits 1; a missing address or subcommand exits with the usage', () => {
  let r = cli('2fa', 'off', 'nobody@example.test');
  assert.deepEqual([r.status, r.stderr.trim()], [1, 'no user with email nobody@example.test']);
  r = cli('2fa', 'off');
  assert.equal(r.status, 1); assert.match(r.stderr, /usage: 2fa off <email>/);
  r = cli('2fa', 'on', 'ann@example.test');
  assert.equal(r.status, 1); assert.match(r.stderr, /usage: 2fa off <email>/);
  assert.equal(cli('2fa').status, 2);
  assert.match(cli('promote').stderr, /2fa off <email>/); // the usage text lists it
});

test('delete-user: reports without --yes, deletes the account and what it owns with --yes, refuses an admin', () => {
  db.run("INSERT INTO user_kv (user_id, key, value) VALUES (:id, 'x', '1')", { id: u.id });
  const dry = cli('delete-user', 'ann@example.test');
  assert.equal(dry.status, 0);
  assert.match(dry.stdout, /nothing deleted: add --yes/);
  assert.ok(row(), 'still there after the report');
  cli('promote', 'ann@example.test');
  const adm = cli('delete-user', 'ann@example.test', '--yes');
  assert.notEqual(adm.status, 0);
  assert.match(adm.stderr + adm.stdout, /refusing to delete an admin/);
  cli('demote', 'ann@example.test');
  const r = cli('delete-user', 'ann@example.test', '--yes');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /account deleted/);
  assert.equal(row(), undefined);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM user_kv WHERE user_id = :id', { id: u.id }).n, 0); // ON DELETE CASCADE
});

test('tree-check: all folders where the tree puts them (exit 0); a folder that is not is named with why (exit 1)', () => {
  const mk = (title, parent = null) => db.run("INSERT INTO posts (user_id, type, parent_id, title, content, status, menu_order, created_at, updated_at) VALUES (:u, 'todo', :p, :t, '', 'publish', 0, 0, 0)", { u: u.id, p: parent, t: title }).id;
  const outer = mk('Outer'); const inner = mk('Inner', outer);
  db.run('INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (:id, :u, :p, 0, 0)', { id: outer, u: u.id, p: 'outer' });
  db.run('INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (:id, :u, :p, 0, 0)', { id: inner, u: u.id, p: 'outer/inner' });
  let r = cli('tree-check', 'ann@example.test');
  assert.match(r.stdout, /\n {2}disk: not checked \(the workspace did not answer/); // the disk check is its own finding, and only while the workspace answers (none here)
  const noDisk = (o) => o.stdout.replace(/\n {2}disk: .*/g, '').trim();
  assert.deepEqual([r.status, noDisk(r)], [0, 'Ann@Example.test: all 2 folders where the tree puts them']);
  db.run('UPDATE posts SET parent_id = NULL WHERE id = :id', { id: inner });
  r = cli('tree-check', '--all');
  assert.equal(r.status, 1);
  assert.equal(noDisk(r), `Ann@Example.test: 1 of 2 folders NOT where the tree puts them\n  #${inner} "Inner": folder outer/inner, the tree puts it at inner (at the top level, which takes the folder directly under the projects)`);
});

test('item 4 moves <email>: lists the pending folder moves with their state; --drop shows one and refuses while the workspace cannot say no move runs (--force drops it)', () => {
  const pend = [{ id: 'mx-1', moves: [{ from: 'a', to: 'b' }], ids: [7], at: 1700000000 }, { id: 'mx-2', moves: [{ from: 'c', to: 'd' }], ids: [8], at: 1700000001 }];
  db.setUserKv(u.id, 'bp_relocate_pending', pend);
  const email = db.get('SELECT email FROM users WHERE id = :id', { id: u.id }).email;
  let r = cli('moves', email);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /mx-1[\s\S]*a -> b[\s\S]*tasks 7[\s\S]*workspace did not answer/); assert.match(r.stdout, /mx-2/);
  r = cli('moves', email, '--drop', 'mx-1');
  assert.equal(r.status, 1); assert.match(r.stderr, /not known whether a move runs: not dropped/);
  assert.equal(db.getUserKv(u.id, 'bp_relocate_pending', []).length, 2);
  r = cli('moves', email, '--drop', 'mx-1', '--force');
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /mx-1: dropped/);
  assert.deepEqual(db.getUserKv(u.id, 'bp_relocate_pending', []).map((e) => e.id), ['mx-2']);
  assert.equal(cli('moves', email, '--drop', 'nope').status, 1);
});

test('autoscale + hosts: the status, the three settings (- = back to the default), a host made by hand is registered once', () => {
  const env = process.env.MAM_RUNTIME; delete process.env.MAM_RUNTIME;
  try {
    let r = cli('autoscale');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /auto-scale: off \(the default\) {3}most hosts: 1 \(the default\) {3}most spend a month: no ceiling set - the pool adds nothing/);
    assert.match(r.stdout, /host 1 {2}local/);
    assert.equal(cli('autoscale', 'on').status, 0);
    assert.equal(cli('autoscale', 'hosts-max', '3').status, 0);
    r = cli('autoscale', 'spend-max', '1000');
    assert.match(r.stdout, /auto-scale: on \(set by an admin\) {3}most hosts: 3 \(set by an admin\) {3}most spend a month: \$1000 \(set by an admin\)/);
    assert.deepEqual([db.getSiteKv('sandbox_autoscale'), db.getSiteKv('sandbox_hosts_max'), db.getSiteKv('sandbox_spend_max')], [true, 3, 1000]);
    assert.match(cli('autoscale', 'spend-max', '-').stdout, /no ceiling set/);
    for (const bad of [['autoscale', 'hosts-max', '0'], ['autoscale', 'hosts-max'], ['autoscale', 'nope'], ['hosts', 'add', 'instance=i-0a'], ['hosts', 'add', 'instance=i-0a', 'docker=https://10.0.0.9:2376', 'colour=red'], ['hosts', 'nope']]) assert.equal(cli(...bad).status, 1, bad.join(' '));
    r = cli('hosts', 'add', 'instance=i-0a', 'docker=https://10.0.0.9:2376', 'net=10.200', 'slot=b', 'size=small', 'budget=6g');
    assert.equal(r.status, 0, r.stderr);
    const h = db.get("SELECT * FROM hosts WHERE instance = 'i-0a'");
    assert.deepEqual([h.docker_host, h.net, h.slot, h.size, h.mem_budget], ['https://10.0.0.9:2376', '10.200', 'b', 'small', 6 * 1024 ** 3]);
    assert.equal(cli('hosts', 'add', 'instance=i-0b', 'docker=https://10.0.0.9:2376').status, 1, 'the same endpoint twice');
    assert.match(cli('hosts').stdout, new RegExp(`host ${h.id} {2}i-0a .*slot b {2}net 10.200 {2}small`));
    // place: one member with no home yet goes to a named host; a member who has a row (or a home) is refused, so is an unknown host
    db.run("INSERT INTO users (login, email, pass_hash, display_name, role, created_at) VALUES ('place', 'place@example.test', 'x', 'Place', 'member', 1)");
    const pu = db.get("SELECT id FROM users WHERE email = 'place@example.test'");
    try {
      assert.equal(cli('hosts', 'place', 'place@example.test', '99').status, 1, 'no such host');
      assert.equal(cli('hosts', 'place', 'nobody@example.test', String(h.id)).status, 1, 'no such member');
      r = cli('hosts', 'place', 'place@example.test', String(h.id));
      assert.equal(r.status, 0, r.stderr);
      assert.equal(db.get('SELECT host_id FROM member_hosts WHERE user_id = :u', { u: pu.id }).host_id, h.id);
      r = cli('hosts', 'place', 'place@example.test', '1');
      assert.equal(r.status, 1); assert.match(r.stderr, /has a home already/);
    } finally { db.run('DELETE FROM member_hosts WHERE user_id = :u', { u: pu.id }); db.run('DELETE FROM users WHERE id = :u', { u: pu.id }); }
  } finally {
    if (env !== undefined) process.env.MAM_RUNTIME = env;
    db.run("DELETE FROM site_kv WHERE key LIKE 'sandbox_%'"); db.run('DELETE FROM hosts WHERE id != 1');
  }
});
