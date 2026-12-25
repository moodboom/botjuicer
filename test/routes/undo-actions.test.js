// The inverses the page's Undo uses for one-click actions (app.js undoable): un-finish, archive again with the done flag as it was,
// a step back from the trash with its children, a move back. Member-scoped.
import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
const P = await import('../../server/lib/posts.js');
let app, ca, cb, a, b;
before(async () => { app = await makeApp(); a = await addUser(); b = await addUser(); ca = client(app, await sessionFor(a)); cb = client(app, await sessionFor(b)); });
after(async () => { await app.close(); });
const B = '/api/bp/v1/';

test('unarchive answers what it cleared; todo/<id>/archive puts it back (done and its date); 404 for another member and the trash', async () => {
  const t = P.createPost(a.id, 'todo', { status: 'publish', title: 'closing' });
  P.setMeta(t.id, '_todo_done', 1); P.setMeta(t.id, '_todo_done_date', '2026-12-01 10:00:00'); P.updatePost(a.id, P.requirePost(a.id, t.id), { status: 'bp_archived' });
  const u = (await ca('POST', `${B}todo/${t.id}/unarchive`)).body;
  assert.deepEqual(u.was, { status: 'bp_archived', done: 1, done_date: '2026-12-01 10:00:00' });
  assert.equal((await cb('POST', `${B}todo/${t.id}/archive`, u.was)).status, 404);
  const r = (await ca('POST', `${B}todo/${t.id}/archive`, u.was)).body;
  assert.deepEqual([r.status, r.done, r.done_date], ['bp_archived', 1, '2026-12-01 10:00:00']);
  assert.equal(P.getMeta(t.id, '_todo_done_date'), '2026-12-01 10:00:00');
  const plain = (await ca('POST', `${B}todo/${t.id}/archive`, { done: 0 })).body;
  assert.deepEqual([plain.done, plain.done_date], [0, '']);
  P.updatePost(a.id, P.requirePost(a.id, t.id), { status: 'trash' });
  assert.equal((await ca('POST', `${B}todo/${t.id}/archive`, {})).status, 404);
});

test('a deleted step goes to the trash with its children hidden; restoring its status brings both back', async () => {
  const t = P.createPost(a.id, 'todo', { status: 'publish', title: 'parent' });
  const url = `${B}todo/${t.id}/steps`;
  const s = (await ca('POST', url, { title: 'step' })).body.step;
  const kid = (await ca('POST', url, { title: 'inner', under: s.id })).body.step;
  assert.equal((await cb('DELETE', `${B}todo/${s.id}`)).status, 404);
  assert.equal((await ca('DELETE', `${B}todo/${s.id}`)).body.status, 'trash');
  assert.deepEqual((await ca('GET', url)).body.steps, []);
  assert.equal((await cb('POST', `${B}todo/${s.id}`, { status: 'publish' })).status, 404);
  await ca('POST', `${B}todo/${s.id}`, { status: 'publish' });
  const back = (await ca('GET', url)).body.steps;
  assert.deepEqual(back.map((x) => [x.id, x.children.map((c) => c.id)]), [[s.id, [kid.id]]]);
});

test('a move is undone by moving back to the old parent and the old next sibling', async () => {
  const t = P.createPost(a.id, 'todo', { status: 'publish', title: 'list' });
  const url = `${B}todo/${t.id}/steps`;
  const s1 = (await ca('POST', url, { title: 's1' })).body.step, s2 = (await ca('POST', url, { title: 's2' })).body.step, s3 = (await ca('POST', url, { title: 's3' })).body.step;
  const order = async () => (await ca('GET', url)).body.steps.map((s) => s.title + (s.children.length ? '[' + s.children.map((c) => c.title).join(',') + ']' : '')).join(',');
  await ca('POST', `${url}/${s1.id}/move`, { parent: s3.id, before: null });
  assert.equal(await order(), 's2,s3[s1]');
  await ca('POST', `${url}/${s1.id}/move`, { parent: 0, before: s2.id }); // the inverse the page sends
  assert.equal(await order(), 's1,s2,s3');
});

const dbm = await import('../../server/lib/db.js');
// scheduled jobs of a task follow it to the trash and back, and to the archive and back; a job the member turned off stays off
const job = (todo, name, enabled = 1) => Number(dbm.run("INSERT INTO jobs (uid, todo, kind, name, cron, tz, prompt, enabled, created_at, updated_at) VALUES (:u, :t, 'prompt', :n, '0 9 * * *', 'UTC', 'p', :e, 1, 1)", { u: a.id, t: todo, n: name, e: enabled }).lastInsertRowid);
const jobsOf = (todo) => dbm.all('SELECT name, enabled, closed_by, next_at FROM jobs WHERE todo = :t ORDER BY name', { t: todo }).map((j) => j.name + ':' + j.enabled + (j.closed_by ? ':' + j.closed_by : ''));

test('trash turns the task\'s jobs off (marked), the way back turns on exactly those; archive the same; a forced delete deletes them', async () => {
  const t = P.createPost(a.id, 'todo', { status: 'publish', title: 'with jobs' });
  job(t.id, 'on'); job(t.id, 'mine-off', 0);
  assert.equal((await ca('DELETE', `${B}todo/${t.id}`)).body.status, 'trash');
  assert.deepEqual(jobsOf(t.id), ['mine-off:0', 'on:0:trash'], 'kept, off, marked');
  await ca('POST', `${B}todo/${t.id}`, { status: 'publish' }); // the Undo of "Task deleted"
  assert.deepEqual(jobsOf(t.id), ['mine-off:0', 'on:1']);
  assert.ok(dbm.get("SELECT next_at FROM jobs WHERE todo = :t AND name = 'on'", { t: t.id }).next_at > Date.now() / 1000, 'its next run from now');
  await ca('POST', `${B}todo/${t.id}`, { status: 'bp_archived' });
  assert.deepEqual(jobsOf(t.id), ['mine-off:0', 'on:0:archive']);
  await ca('POST', `${B}todo/${t.id}/unarchive`);
  assert.deepEqual(jobsOf(t.id), ['mine-off:0', 'on:1']);
  // archived, then trashed, then back from the trash to archived: still off until it is opened again
  await ca('POST', `${B}todo/${t.id}`, { status: 'bp_archived' });
  await ca('DELETE', `${B}todo/${t.id}`);
  await ca('POST', `${B}todo/${t.id}`, { status: 'bp_archived' });
  assert.deepEqual(jobsOf(t.id), ['mine-off:0', 'on:0:archive']);
  await ca('POST', `${B}todo/${t.id}/unarchive`);
  assert.deepEqual(jobsOf(t.id), ['mine-off:0', 'on:1']);
  // the member turns one off while the task is closed: it stays off when the task opens
  const S = await import('../../server/lib/schedule.js');
  await ca('POST', `${B}todo/${t.id}`, { status: 'bp_archived' });
  const on = dbm.get("SELECT id FROM jobs WHERE todo = :t AND name = 'on'", { t: t.id }).id;
  S.updateJob(a.id, on, { enabled: false });
  await ca('POST', `${B}todo/${t.id}/unarchive`);
  assert.deepEqual(jobsOf(t.id), ['mine-off:0', 'on:0']);
  // deleted for good: the jobs go with it
  await ca('DELETE', `${B}todo/${t.id}`);
  assert.equal((await ca('DELETE', `${B}todo/${t.id}?force=true`)).status, 200);
  assert.equal(dbm.get('SELECT COUNT(*) AS n FROM jobs WHERE todo = :t', { t: t.id }).n, 0);
});

test('finishing a step answers what it cleared (claim, done date); sending that back puts the claim and the date back', async () => {
  const t = P.createPost(a.id, 'todo', { status: 'publish', title: 'claims' });
  const url = `${B}todo/${t.id}/steps`;
  const s = (await ca('POST', url, { title: 'claimed' })).body.step;
  P.setMeta(s.id, '_claim', { seat: 2, at: 1700000000 });
  const fin = (await ca('POST', `${url}/${s.id}`, { state: 'done' })).body.step;
  assert.deepEqual(fin.was, { state: 'open', done_date: '', claim: { seat: 2, at: 1700000000 } });
  assert.equal(P.getMeta(s.id, '_claim', null), null);
  const doneDate = P.getMeta(s.id, '_todo_done_date');
  const back = (await ca('POST', `${url}/${s.id}`, { state: 'open', claim: fin.was.claim })).body.step;
  assert.deepEqual(P.getMeta(s.id, '_claim', null), { seat: 2, at: 1700000000 });
  assert.deepEqual(back.was, { state: 'done', done_date: doneDate, claim: null });
  // "open again" undone: the original done date, not now
  P.setMeta(s.id, '_todo_done', 1); P.setMeta(s.id, '_todo_done_date', '2026-01-02 03:04:05');
  const re = (await ca('POST', `${url}/${s.id}`, { state: 'open' })).body.step;
  await ca('POST', `${url}/${s.id}`, { state: re.was.state, done_date: re.was.done_date });
  assert.equal(P.getMeta(s.id, '_todo_done_date'), '2026-01-02 03:04:05');
  // a step without a state change answers no `was`
  assert.equal((await ca('POST', `${url}/${s.id}`, { title: 'renamed' })).body.step.was, undefined);
});

test('the Undo of "Done, logged to the journal" takes the line back while it is unchanged, and leaves it once the member changed it', async () => {
  const t = P.createPost(a.id, 'todo', { status: 'publish', title: 'log me' });
  const c = (await ca('POST', `${B}todo/${t.id}/close`, {})).body;
  assert.ok(c.journal_content.includes(c.appended));
  assert.equal((await cb('POST', `${B}todo/${t.id}/unarchive`, { unlog: { journal_id: c.journal_id, line: c.appended } })).status, 404);
  const u = (await ca('POST', `${B}todo/${t.id}/unarchive`, { unlog: { journal_id: c.journal_id, line: c.appended } })).body;
  assert.equal(u.unlogged, true);
  assert.ok(!P.requirePost(a.id, c.journal_id).content.includes(c.appended), 'the line is gone');
  assert.equal(u.journal_content, P.requirePost(a.id, c.journal_id).content);
  // closed again; the member edits the line in the journal: it stays
  const c2 = (await ca('POST', `${B}todo/${t.id}/close`, {})).body;
  const day = P.requirePost(a.id, c2.journal_id);
  P.updatePost(a.id, day, { content: day.content.replace(c2.appended, c2.appended.replace('✓', '✓ (edited)')) });
  const u2 = (await ca('POST', `${B}todo/${t.id}/unarchive`, { unlog: { journal_id: c2.journal_id, line: c2.appended } })).body;
  assert.equal(u2.unlogged, false);
  assert.ok(P.requirePost(a.id, c2.journal_id).content.includes('(edited)'));
  // a line that is not this task's close line is never taken out
  const other = P.requirePost(a.id, c2.journal_id);
  P.updatePost(a.id, other, { content: other.content + '<p>mine</p>\n' });
  await ca('POST', `${B}todo/${t.id}`, { status: 'bp_archived' });
  assert.equal((await ca('POST', `${B}todo/${t.id}/unarchive`, { unlog: { journal_id: c2.journal_id, line: '<p>mine</p>' } })).body.unlogged, false);
  assert.ok(P.requirePost(a.id, c2.journal_id).content.includes('<p>mine</p>'));
});

test('a finished task is one line in today\'s journal (the member\'s own day): close once, bulk finish with the title, both undone; a plain archive writes none', async () => {
  const J = await import('../../server/lib/journal.js');
  const count = (id) => (J.todayRow(a.id).content.match(new RegExp(`data-bp-link="${id}"`, 'g')) || []).length;
  const t = P.createPost(a.id, 'todo', { status: 'publish', title: 'How many bytes in 24GB' });
  // the archive of the old plain finish (and the key a): archived, not done, nothing written
  await ca('POST', `${B}todo/${t.id}`, { status: 'bp_archived' });
  assert.equal(count(t.id), 0);
  await ca('POST', `${B}todo/${t.id}/unarchive`);
  // "✓ Finish task" = close: one line on the member's today, and a second close adds none
  const c = (await ca('POST', `${B}todo/${t.id}/close`, {})).body;
  assert.equal(c.journal_id, J.todayRow(a.id).id);
  assert.match(c.appended, /^<p>✓ \d\d:\d\d How many bytes in 24GB\. /);
  const D = await import('../../server/lib/db.js');
  D.setUserKv(a.id, 'tz', 'Asia/Kolkata'); // the line's time is the member's own clock, as its day is
  assert.equal(J.memberTime(a.id, new Date('2026-12-23T20:15:00Z')), '01:45');
  assert.equal(J.memberDate(a.id, new Date('2026-12-23T20:15:00Z')), '2026-12-24');
  D.setUserKv(a.id, 'tz', '');
  const again = (await ca('POST', `${B}todo/${t.id}/close`, {})).body;
  assert.deepEqual([again.already, again.appended, count(t.id)], [true, '', 1]);
  assert.equal(again.journal_content, J.todayRow(a.id).content);
  // the tree's Finish (todo/bulk): a line per task that was not finished already, the day in the answer; restore takes them back
  const x = P.createPost(a.id, 'todo', { status: 'publish', title: 'bulk one' }), y = P.createPost(a.id, 'todo', { status: 'publish', title: 'bulk <two>' });
  const f = (await ca('POST', `${B}todo/bulk`, { ids: [x.id, y.id, t.id], action: 'finish' })).body;
  assert.deepEqual([count(x.id), count(y.id), count(t.id)], [1, 1, 1]);
  assert.equal(f.journal_content, J.todayRow(a.id).content);
  assert.ok(f.journal_content.includes('bulk one.') && f.journal_content.includes('bulk &lt;two&gt;.'));
  assert.deepEqual(f.undo.log.lines.map((l) => l.id), [x.id, y.id]);
  assert.equal((await ca('POST', `${B}todo/bulk`, { ids: [x.id], action: 'archive' })).body.journal_id, undefined);
  assert.equal((await ca('POST', `${B}todo/bulk`, { action: 'restore', undo: f.undo })).status, 409); // x changed since: nothing undone, no line taken
  assert.equal(count(y.id), 1);
  const g = (await ca('POST', `${B}todo/bulk`, { ids: [x.id], action: 'finish' })).body; // x again (it was archived, not finished: a line)
  assert.equal(count(x.id), 2);
  // undo of g: its line goes, the earlier one (same text, the member's history) stays; a line naming a task outside the record is left
  const forged = { ...g.undo, log: { journal_id: g.undo.log.journal_id, lines: [...g.undo.log.lines, { id: y.id, line: f.undo.log.lines[1].line }] } };
  const r = (await ca('POST', `${B}todo/bulk`, { action: 'restore', undo: forged })).body;
  assert.deepEqual([count(x.id), count(y.id)], [1, 1]);
  assert.equal(r.journal_content, J.todayRow(a.id).content);
  // another member cannot use the record
  const z = P.createPost(a.id, 'todo', { status: 'publish', title: 'mine' });
  const fz = (await ca('POST', `${B}todo/bulk`, { ids: [z.id], action: 'finish' })).body;
  assert.equal((await cb('POST', `${B}todo/bulk`, { action: 'restore', undo: fz.undo })).status, 404);
  assert.equal(count(z.id), 1);
  assert.equal((await ca('POST', `${B}todo/bulk`, { action: 'restore', undo: fz.undo })).body.of, 'finish');
  assert.equal(count(z.id), 0);
});

test('close answers at once with the title line; the summary lands later in that same line, never over a line the member changed; undo works before and after', async () => {
  const T = await import('../../server/routes/todo.js');
  const J = await import('../../server/lib/journal.js');
  const dayOf = () => J.todayRow(a.id).content, count = (id) => (dayOf().match(new RegExp(`data-bp-link="${id}"`, 'g')) || []).length;
  let give, calls = 0;
  const hold = () => { T.setSummarizer(() => { calls++; return new Promise((ok) => { give = ok; }); }); };
  const mk = (title) => P.createPost(a.id, 'todo', { status: 'publish', title, content: '<p>notes to summarize</p>' });
  try {
    // 1. the answer does not wait for the summary; it lands afterwards on the same line; the undo (which names the title line) takes it back
    hold();
    const t = mk('Slow one');
    const c = (await ca('POST', `${B}todo/${t.id}/close`, {})).body; // the summarizer has not answered: this returned anyway
    assert.deepEqual([c.summarizing, c.summarized, calls], [true, false, 1]);
    assert.match(c.appended, /^<p>✓ \d\d:\d\d Slow one\. /);
    assert.ok(dayOf().includes(c.appended));
    const revBefore = (await ca('GET', `${B}recents`)).body.rev;
    give('Worked out the answer & wrote it down.'); await T.summariesSettled();
    assert.ok(!dayOf().includes('Slow one.') && dayOf().includes('Worked out the answer &amp; wrote it down. <a '), dayOf());
    assert.equal(count(t.id), 1);
    assert.equal(dayOf().match(/<p>✓ (\d\d:\d\d) Worked out/)[1], c.appended.match(/✓ (\d\d:\d\d)/)[1]); // the same time
    assert.notEqual((await ca('GET', `${B}recents`)).body.rev, revBefore); // the page's poll sees it
    const u = (await ca('POST', `${B}todo/${t.id}/unarchive`, { unlog: { journal_id: c.journal_id, line: c.appended } })).body;
    assert.deepEqual([u.unlogged, count(t.id)], [true, 0]);
    // 2. undo before the summary landed: the line goes, and the late summary writes nothing
    hold();
    const c2 = (await ca('POST', `${B}todo/${t.id}/close`, {})).body;
    const u2 = (await ca('POST', `${B}todo/${t.id}/unarchive`, { unlog: { journal_id: c2.journal_id, line: c2.appended } })).body;
    assert.equal(u2.unlogged, true);
    give('Too late.'); await T.summariesSettled();
    assert.deepEqual([count(t.id), dayOf().includes('Too late')], [0, false]);
    // 3. the member changed the line meanwhile: it stays theirs
    hold();
    const e = mk('Edited one');
    const c3 = (await ca('POST', `${B}todo/${e.id}/close`, {})).body;
    const day = P.requirePost(a.id, c3.journal_id);
    P.updatePost(a.id, day, { content: day.content.replace('Edited one.', 'Edited one, my words.') });
    give('A summary.'); await T.summariesSettled();
    assert.ok(dayOf().includes('Edited one, my words.') && !dayOf().includes('A summary.'));
    assert.equal(count(e.id), 1);
    // 4. no summary (Claude not reachable, timed out): the title line stays, undo as before
    T.setSummarizer(async () => '');
    const f = mk('Failed one');
    const c4 = (await ca('POST', `${B}todo/${f.id}/close`, {})).body; await T.summariesSettled();
    assert.ok(dayOf().includes(c4.appended));
    assert.equal((await ca('POST', `${B}todo/${f.id}/unarchive`, { unlog: { journal_id: c4.journal_id, line: c4.appended } })).body.unlogged, true);
    // 5. a task with nothing but a title asks for no summary
    calls = 0; hold();
    const g = P.createPost(a.id, 'todo', { status: 'publish', title: 'Only a title' });
    assert.equal((await ca('POST', `${B}todo/${g.id}/close`, {})).body.summarizing, false);
    assert.equal(calls, 0);
  } finally { T.setSummarizer(null); }
});
