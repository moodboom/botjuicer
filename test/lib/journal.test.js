import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const J = await import('../../server/lib/journal.js');
const P = await import('../../server/lib/posts.js');
let a, b;
beforeEach(async () => { await freshDb(); a = await addUser(); b = await addUser(); });

test('localDate formats a Date as local YYYY-MM-DD with zero padding', () => {
  assert.equal(J.localDate(new Date(2026, 0, 5, 23, 59)), '2026-01-05');
  assert.equal(J.localDate(new Date(2026, 11, 31, 0, 0)), '2026-12-31');
  assert.match(J.localDate(), /^\d{4}-\d{2}-\d{2}$/);
});

test('validDate accepts real calendar days, incl. leap day, and rejects the rest', () => {
  for (const ok of ['2026-02-28', '2028-02-29', '2026-12-31']) assert.equal(J.validDate(ok), true, ok);
  for (const bad of ['2026-02-29', '2026-13-01', '2026-00-10', '2026-04-31', '26-01-01', '2026-1-1', '2026-01-01x', '', 'abc']) assert.equal(J.validDate(bad), false, bad);
});

test('daySlug embeds the user id (slugs were site-unique in WP)', () => {
  assert.equal(J.daySlug('2026-01-02', 7), 'journal-2026-01-02-u7');
});

test('virtual day: findDay is undefined until the day is materialized', () => {
  assert.equal(J.findDay(a.id, '2026-05-01'), undefined);
  assert.equal(db.all("SELECT * FROM posts WHERE type = 'journal'").length, 0);
});

test('todayRow materializes a private journal day titled with the date', () => {
  const d = J.todayRow(a.id, '2026-05-01');
  assert.deepEqual([d.type, d.title, d.status, d.user_id, d.content], ['journal', '2026-05-01', 'private', a.id, '']);
  assert.equal(J.findDay(a.id, '2026-05-01').id, d.id);
});

test('todayRow without a date uses today and is idempotent: one day per user per date', () => {
  const d1 = J.todayRow(a.id), d2 = J.todayRow(a.id);
  assert.equal(d1.id, d2.id);
  assert.equal(d1.title, J.localDate());
  assert.equal(db.all("SELECT * FROM posts WHERE type = 'journal'").length, 1);
});

test('two users get separate days for the same date', () => {
  const x = J.todayRow(a.id, '2026-05-02'), y = J.todayRow(b.id, '2026-05-02');
  assert.notEqual(x.id, y.id);
  assert.equal(J.findDay(a.id, '2026-05-02').user_id, a.id);
});

test('a trashed day is revived (same row, back to private) instead of colliding with the unique index', () => {
  const d = J.todayRow(a.id, '2026-05-03');
  P.updatePost(a.id, d, { status: 'trash', content: 'old text' });
  assert.equal(J.findDay(a.id, '2026-05-03'), undefined);
  const back = J.todayRow(a.id, '2026-05-03');
  assert.equal(back.id, d.id);
  assert.equal(back.status, 'private');
  assert.equal(back.content, 'old text');
});

test('appendLine adds a newline-terminated line, inserting a separator when the body lacks one', () => {
  const d = J.todayRow(a.id, '2026-05-04');
  assert.equal(J.appendLine(a.id, d.id, 'one').content, 'one\n');
  assert.equal(J.appendLine(a.id, d.id, 'two').content, 'one\ntwo\n');
  P.updatePost(a.id, P.requirePost(a.id, d.id), { content: 'no newline' });
  assert.equal(J.appendLine(a.id, d.id, 'three').content, 'no newline\nthree\n');
});

test('appendLine on a missing day, a stranger\'s day or a todo is 400 bp_not_journal', () => {
  const mine = J.todayRow(a.id, '2026-05-05');
  const t = P.createPost(a.id, 'todo', { title: 't' });
  for (const [uid, id] of [[b.id, mine.id], [a.id, 99999], [a.id, t.id]]) {
    assert.throws(() => J.appendLine(uid, id, 'x'), (e) => e.statusCode === 400 && e.code === 'bp_not_journal');
  }
});

test('memberDate is the date in the member\'s own time zone, the server\'s when none or unknown', async () => {
  const { setUserKv } = await import('../../server/lib/db.js');
  const at = new Date('2026-12-09T00:30:00Z'); // 19:30 on the 8th in New York
  assert.equal(J.memberDate(a.id, at), J.localDate(at));
  setUserKv(a.id, 'tz', 'America/New_York');
  assert.equal(J.memberDate(a.id, at), '2026-12-08');
  setUserKv(a.id, 'tz', 'Asia/Tokyo');
  assert.equal(J.memberDate(a.id, at), '2026-12-09');
  setUserKv(a.id, 'tz', 'Not/AZone');
  assert.equal(J.memberDate(a.id, at), J.localDate(at));
});
