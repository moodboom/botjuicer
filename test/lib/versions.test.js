// Saved versions (posts.js snapshot + thinKeep, lib/versions.js): thinning over time, the title with the body, who made it, and that
// versions go with their post and with the account.
import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const P = await import('../../server/lib/posts.js');
const V = await import('../../server/lib/versions.js');
let a;
beforeEach(async () => { await freshDb(); a = await addUser(); P.VERSIONS.merge = 0; }); // every write its own version, unless a test turns the merge window on
const todo = (f = {}) => P.createPost(a.id, 'todo', { status: 'publish', ...f });
const H = 3600, D = 86400;

// The tiers past the floor: [age under, bucket seconds (0 = every one), quota] as posts.js TIERS (day = UTC here unless dayOf is given).
const M = 60;
const tierOf = (age) => (age < 10 * M ? 0 : age < H ? 1 : age < D ? 2 : age < 7 * D ? 3 : age < 90 * D ? 4 : -1);
const unique = (rows, w) => new Set(rows.map((r) => Math.floor(r.created_at / w))).size === rows.length;

test('thinKeep: every version of the last 10 min, one per minute / 10 min / hour / day, nothing past 90 days, the newest 20 always, at most 300', () => {
  const t = 200 * D;
  // one version every 5 minutes for 100 days, newest first ids: under the cap, so each tier keeps one per bucket
  const rows = []; let id = 0;
  for (let age = 0; age <= 100 * D; age += 300) rows.push({ id: ++id, created_at: t - age });
  const keep = P.thinKeep(rows, t), kept = rows.filter((r) => keep.has(r.id));
  assert.ok(kept.length <= P.VERSIONS.cap, String(kept.length));
  assert.deepEqual(kept.slice(0, 20).map((r) => r.id), rows.slice(0, 20).map((r) => r.id), 'the newest 20 whatever their bucket');
  const ages = kept.map((r) => t - r.created_at);
  assert.ok(ages.every((x) => x < 90 * D), 'nothing older than 90 days');
  const past = kept.slice(20);
  const day1 = past.filter((r) => tierOf(t - r.created_at) === 2), hours = past.filter((r) => tierOf(t - r.created_at) === 3), days = past.filter((r) => tierOf(t - r.created_at) === 4);
  assert.ok(unique(day1, 600) && unique(hours, 3600) && unique(days, D), 'at most one per bucket');
  assert.ok(days.length >= 82, 'a version for every day from a week to 90 days back: ' + days.length);
  assert.ok(hours.length >= 60, 'the week tier keeps at least its quota: ' + hours.length);
  assert.ok(day1.length >= 60, 'the day tier keeps at least its quota: ' + day1.length);
  // the newest of each bucket is the one kept (under the cap: one per hour in the week tier)
  const sparse = []; id = 0;
  for (let age = 0; age <= 20 * D; age += 1800) sparse.push({ id: ++id, created_at: t - age });
  const ks = P.thinKeep(sparse, t), b = sparse.filter((r) => ks.has(r.id)).find((r) => t - r.created_at >= 2 * D && t - r.created_at < 6 * D);
  assert.ok(!sparse.some((r) => r.created_at > b.created_at && Math.floor(r.created_at / 3600) === Math.floor(b.created_at / 3600)));
  // under the cap: every version of the last 10 minutes and one per minute up to an hour
  const recent = Array.from({ length: 120 }, (_, i) => ({ id: i + 1, created_at: t - i * 30 })); // one per 30 s, an hour
  const kr = P.thinKeep(recent, t);
  assert.equal(recent.filter((r) => kr.has(r.id) && t - r.created_at < 10 * M).length, 20, 'all of the last 10 minutes');
  const perMin = recent.filter((r) => kr.has(r.id) && t - r.created_at >= 10 * M);
  assert.ok(unique(perMin, 60) && perMin.length >= 50 && perMin.length <= 51, 'one per minute after (clock minutes): ' + perMin.length);
});

test('thinKeep: the newest 20 stay however old they are; the cap holds and cuts the dense recent tier, not the old ones', () => {
  const t = 1000 * D;
  const old = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, created_at: t - 200 * D - i * D })); // all older than 90 days
  const keep = P.thinKeep(old, t);
  assert.deepEqual([...keep].sort((x, y) => x - y), Array.from({ length: 20 }, (_, i) => i + 1));
  const many = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, created_at: t - i })); // 500 in the last 10 minutes, nothing else
  const k2 = P.thinKeep(many, t);
  assert.ok(k2.size <= 300 && k2.size >= 250, String(k2.size));
  assert.ok(k2.has(1) && k2.has(20), 'the newest stay');
  assert.ok(k2.has(500) || k2.has(499) || k2.has(498), 'and the recent tier still reaches back to its start');
});

test('thinKeep: a save every 5 s for 3 hours on top of 60 days of history keeps the old days (the cut falls on the recent tiers)', () => {
  const t0 = 500 * D;
  let rows = [], id = 0;
  for (let age = 60 * D; age > 0; age -= 600) rows.push({ id: ++id, created_at: t0 - age }); // 60 days, one every 10 minutes
  const thin = (t) => { const k = P.thinKeep(rows, t); rows = rows.filter((r) => k.has(r.id)); };
  thin(t0);
  const oldDays = (t) => new Set(rows.filter((r) => t - r.created_at >= 7 * D).map((r) => Math.floor(r.created_at / D))).size;
  const before = oldDays(t0);
  assert.ok(before >= 52, 'the history holds a version per day past the week: ' + before);
  let t = t0;
  for (let i = 0; i < 3 * 3600 / 5; i++) { t += 5; rows.push({ id: ++id, created_at: t }); thin(t); } // as snapshot does: thin at each write
  assert.ok(rows.length <= P.VERSIONS.cap, String(rows.length));
  assert.equal(oldDays(t), before, 'every old day survives the writing session');
  const week = rows.filter((r) => t - r.created_at >= D && t - r.created_at < 7 * D).length, day = rows.filter((r) => t - r.created_at >= H && t - r.created_at < D).length;
  assert.ok(week >= 60 && day >= 60, 'the week and day tiers keep their quotas: ' + week + ' / ' + day);
  const hour = rows.filter((r) => t - r.created_at < H).length;
  assert.ok(hour >= 50 && hour <= 100, 'the last hour is bounded: ' + hour);
  assert.ok(rows.some((r) => t - r.created_at >= 2 * H && t - r.created_at < 3 * H), 'the start of the session is still there');
});

test('thinKeep: the daily tier buckets by the member\'s day, not the UTC day', () => {
  const t = 300 * D;
  // two versions 10 days back: 05:00 and 07:00 UTC; for a member at UTC-6 (dayOf shifts by 6 h) they fall on two different days
  const rows = Array.from({ length: 20 }, (_, i) => ({ id: 100 + i, created_at: t - i })); // the floor
  const d10 = t - 10 * D - (t % D);
  rows.push({ id: 1, created_at: d10 + 7 * 3600 }, { id: 2, created_at: d10 + 5 * 3600 });
  assert.ok(!P.thinKeep(rows, t).has(2), 'UTC: one day, the newer one kept');
  const west = (s) => Math.floor((s - 6 * 3600) / D);
  const k = P.thinKeep(rows, t, west);
  assert.ok(k.has(1) && k.has(2), 'member day: two days, both kept');
});

test('snapshot thins by the member\'s time zone (user_kv tz)', () => {
  db.run("INSERT INTO user_kv (user_id, key, value) VALUES (:u, 'tz', :v)", { u: a.id, v: JSON.stringify('America/Chicago') });
  const p = todo({ content: 'start' });
  const now = Math.floor(Date.now() / 1000), d10 = now - 10 * D - (now % D);
  // 02:00 and 04:00 UTC: 20:00 and 22:00 (21:00, 23:00 in summer time) the day before in Chicago, one member day; 08:00 UTC is the next one
  for (const [c, at] of [['a', d10 + 2 * 3600], ['b', d10 + 4 * 3600], ['c', d10 + 8 * 3600]]) db.run('INSERT INTO revisions (post_id, content, created_at) VALUES (:id, :c, :t)', { id: p.id, c, t: at });
  for (let i = 0; i < 25; i++) db.run('INSERT INTO revisions (post_id, content, created_at) VALUES (:id, :c, :t)', { id: p.id, c: 'r' + i, t: now - 3600 - i });
  P.updatePost(a.id, P.requirePost(a.id, p.id), { content: 'new' });
  const left = db.all("SELECT content FROM revisions WHERE post_id = :id AND content IN ('a', 'b', 'c')", { id: p.id }).map((r) => r.content).sort();
  assert.deepEqual(left, ['b', 'c'], 'one per Chicago day: b (the newer of a and b) and c');
});

test('a version whose title is not known (NULL, from before titles were kept): a rename after it is saved as a version', () => {
  const p = todo({ title: 'Old', content: 'body' });
  db.run('UPDATE revisions SET title = NULL WHERE post_id = :id', { id: p.id });
  P.updatePost(a.id, P.requirePost(a.id, p.id), { title: 'New' });
  const rows = db.all('SELECT title, content FROM revisions WHERE post_id = :id ORDER BY id', { id: p.id }).map((r) => [r.title, r.content]);
  assert.deepEqual(rows, [[null, 'body'], ['New', 'body']]);
});

test('restore answers the version that holds the replaced state (before) and the newest (after); restoring `before` undoes it', () => {
  const p = todo({ content: 'one' });
  let u = P.updatePost(a.id, p, { content: 'two' });
  u = P.updatePost(a.id, u, { content: 'three' });
  const vOne = V.listVersions(a.id, p.id).find((v) => v.excerpt === 'one');
  const r = V.restoreVersion(a.id, p.id, vOne.id);
  assert.equal(r.content, 'one');
  assert.equal(V.getVersion(a.id, p.id, r.before).content, 'three');
  assert.equal(r.after, V.listVersions(a.id, p.id)[0].id);
  assert.equal(V.getVersion(a.id, p.id, r.after).content, 'one');
  assert.equal(V.restoreVersion(a.id, p.id, r.before).content, 'three');
});

test('snapshot thins at write time: old versions of a post are thinned when a new one is written', () => {
  const p = todo({ content: 'start' });
  const now = Math.floor(Date.now() / 1000);
  for (let i = 1; i <= 120; i++) db.run('INSERT INTO revisions (post_id, content, created_at) VALUES (:id, :c, :t)', { id: p.id, c: 'old' + i, t: now - 2 * D - i * 600 }); // every 10 min, 2 days back
  P.updatePost(a.id, P.requirePost(a.id, p.id), { content: 'new' });
  const n = db.all('SELECT id FROM revisions WHERE post_id = :id', { id: p.id }).length;
  assert.ok(n < 60, 'one per hour for the old ones: ' + n);
  assert.ok(n >= 20 + 1);
});

test('the title is saved with the body; a title change alone is a version; who made it is recorded', () => {
  const p = todo({ title: 'One', content: 'body' });
  let u = P.updatePost(a.id, p, { title: 'Two' });
  P.asWriter('session', () => { u = P.updatePost(a.id, u, { content: 'by the session' }); });
  const rows = db.all('SELECT title, content, made_by FROM revisions WHERE post_id = :id ORDER BY id', { id: p.id }).map((r) => [r.title, r.content, r.made_by]);
  assert.deepEqual(rows, [['One', 'body', 'you'], ['Two', 'body', 'you'], ['Two', 'by the session', 'session']]);
  const list = V.listVersions(a.id, p.id);
  assert.deepEqual(list.map((v) => [v.title, v.by, v.excerpt]), [['Two', 'session', 'by the session'], ['Two', 'you', 'body'], ['One', 'you', 'body']]);
  // a status change is not a version
  P.updatePost(a.id, P.requirePost(a.id, p.id), { status: 'bp_archived' });
  assert.equal(V.listVersions(a.id, p.id).length, 3);
});

test('excerpt: text without tags, entities decoded, cut at 120 characters', () => {
  assert.equal(V.excerptOf('<p>a &amp; b</p><ul><li>c</li></ul>'), 'a & b c');
  const long = V.excerptOf('<p>' + 'x'.repeat(300) + '</p>');
  assert.equal(long.length, 120); assert.ok(long.endsWith('…'));
  assert.equal(V.excerptOf('<script>alert(1)</script>'), 'alert(1)'); // text only: the page shows it as text
});

test('a forced delete of the post and the removal of the account delete its versions', async () => {
  const p = todo({ content: 'v1' }); P.updatePost(a.id, p, { content: 'v2' });
  const q = todo({ content: 'w1' });
  assert.equal(db.all('SELECT id FROM revisions WHERE post_id IN (:p, :q)', { p: p.id, q: q.id }).length, 3);
  P.deletePost(a.id, P.requirePost(a.id, p.id), true);
  assert.equal(db.all('SELECT id FROM revisions WHERE post_id = :p', { p: p.id }).length, 0);
  const RM = await import('../../server/lib/removeAccount.js');
  await RM.removeAccount(a.id);
  assert.equal(db.all('SELECT id FROM revisions WHERE post_id = :q', { q: q.id }).length, 0);
  assert.equal(db.all('SELECT id FROM revisions').length, 0);
});

test('a save within 10 s of the newest version by the same writer replaces it; another writer, a later save or a restore\'s versions do not merge', () => {
  P.VERSIONS.merge = 10;
  const p = todo({ title: 'T', content: 'a' });
  let u = P.updatePost(a.id, p, { content: 'ab' });
  u = P.updatePost(a.id, u, { content: 'abc', title: 'T2' });
  const rows = () => db.all('SELECT content, title, made_by, mark FROM revisions WHERE post_id = :id ORDER BY id', { id: p.id }).map((r) => r.content + '/' + r.title + '/' + r.made_by + (r.mark ? '/' + r.mark : ''));
  assert.deepEqual(rows(), ['abc/T2/you'], 'one version for the burst, with the latest text and title');
  P.asWriter('session', () => { u = P.updatePost(a.id, u, { content: 'abcd' }); });
  assert.deepEqual(rows(), ['abc/T2/you', 'abcd/T2/session'], 'another writer: a version of its own');
  db.run('UPDATE revisions SET created_at = created_at - 11 WHERE post_id = :id', { id: p.id });
  u = P.updatePost(a.id, P.requirePost(a.id, p.id), { content: 'x' });
  u = P.updatePost(a.id, u, { content: 'xy' });
  assert.deepEqual(rows().slice(2), ['xy/T2/you'], 'past the window of the newest: a new one, which then takes the burst');
  const first = V.listVersions(a.id, p.id).find((v) => v.excerpt === 'abc');
  const r = V.restoreVersion(a.id, p.id, first.id); // marks the state it replaced and the restored text
  P.updatePost(a.id, P.requirePost(a.id, p.id), { content: 'typed after the restore' });
  assert.deepEqual(rows().slice(-3), ['xy/T2/you/restore', 'abc/T2/you/restore', 'typed after the restore/T2/you']);
  assert.equal(V.getVersion(a.id, p.id, r.before).content, 'xy');
  assert.notEqual(V.listVersions(a.id, p.id)[0].id, r.after, 'the restore\'s Undo sees the change');
});
