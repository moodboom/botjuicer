import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const db = await freshDb();
let app, a, b, ca, cb;
before(async () => { app = await makeApp(); a = await addUser(); b = await addUser(); ca = client(app, await sessionFor(a)); cb = client(app, await sessionFor(b)); });
after(() => app.close());
const md5 = (s) => createHash('md5').update(s).digest('hex');
const base = '/api/bp/v1';
const mk = async (c, body = {}) => (await c('POST', `${base}/todo`, { status: 'publish', ...body })).body;

test('well: todo fields, content_rev (md5), done axis, empty chats/attachments', async () => {
  const t = await mk(ca, { title: 'W', content: '<p>notes</p>', menu_order: 3 });
  const r = await ca('GET', `${base}/todo/${t.id}/well`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.todo, { id: t.id, title: 'W', content: '<p>notes</p>', content_rev: md5('<p>notes</p>'), status: 'publish', menu_order: 3, done: 0, done_date: '', state: 'new', folder: '', folders_below: false, had_folder: false, when: null, project: false, had_session: false, paused: false });
  assert.deepEqual([r.body.chats, r.body.attachments], [[], []]);
});

test('well lists the todo\'s chat children with transcript and session from meta', async () => {
  const t = await mk(ca, { title: 'W2' });
  const chat = await ca('POST', `${base}/todo`, { title: 'x' }); // a todo; turn one into a chat row directly
  db.run("UPDATE posts SET type = 'chat', parent_id = :p, title = 'Chat 1' WHERE id = :id", { p: t.id, id: chat.body.id });
  db.run("INSERT INTO post_kv (post_id, key, value) VALUES (:id, '_bp_chat_session', '\"sess-1\"'), (:id, '_bp_chat_transcript', '[{\"role\":\"user\"}]')", { id: chat.body.id });
  const r = await ca('GET', `${base}/todo/${t.id}/well`);
  const used = r.body.chats[0] && r.body.chats[0].used;
  assert.equal(typeof used, 'number'); // when the chat was last used (its row's updated_at): the first terminal resumes the latest
  assert.deepEqual(r.body.chats, [{ id: chat.body.id, title: 'Chat 1', used, session: 'sess-1', transcript: [{ role: 'user' }] }]);
});

test('well/note/close/unarchive: another user\'s todo and unknown ids are 404 with the route\'s code', async () => {
  const t = await mk(ca, { title: 'private' });
  assert.deepEqual((({ status, body }) => [status, body.code])(await cb('GET', `${base}/todo/${t.id}/well`)), [404, 'bp_not_todo']);
  assert.deepEqual((({ status, body }) => [status, body.code])(await cb('POST', `${base}/todo/${t.id}/note`, { content: 'x' })), [404, 'bp_no_todo']);
  assert.equal((await cb('POST', `${base}/todo/${t.id}/close`, {})).body.code, 'bp_not_todo');
  assert.equal((await cb('POST', `${base}/todo/${t.id}/unarchive`, {})).status, 404);
  assert.equal((await ca('GET', `${base}/todo/99999/well`)).status, 404);
  assert.equal((await ca('GET', `${base}/todo/${t.id}/well`)).status, 200);
});

test('note: saves content and title, returns the new content_rev', async () => {
  const t = await mk(ca, { title: 'N', content: 'old' });
  const r = await ca('POST', `${base}/todo/${t.id}/note`, { content: 'new', title: 'N2', base: md5('old') });
  assert.deepEqual(r.body, { ok: true, content_rev: md5('new'), title: 'N2' });
  assert.equal((await ca('GET', `${base}/todo/${t.id}`)).body.content.raw, 'new');
});

test('note: a stale base is 409 with the current state; an empty/missing base overwrites', async () => {
  const t = await mk(ca, { title: 'N', content: 'server text' });
  const r = await ca('POST', `${base}/todo/${t.id}/note`, { content: 'mine', base: md5('something else') });
  assert.equal(r.status, 409);
  assert.deepEqual(r.body, { conflict: true, message: "This task's notes changed elsewhere since you loaded them.", content: 'server text', content_rev: md5('server text'), title: 'N' });
  assert.equal((await ca('GET', `${base}/todo/${t.id}`)).body.content.raw, 'server text');
  assert.equal((await ca('POST', `${base}/todo/${t.id}/note`, { content: 'forced', base: '' })).status, 200);
  assert.equal((await ca('POST', `${base}/todo/${t.id}/note`, { content: 'forced2' })).status, 200);
});

test('note: a missing content saves an empty body; title is optional', async () => {
  const t = await mk(ca, { title: 'keep', content: 'x' });
  const r = await ca('POST', `${base}/todo/${t.id}/note`, {});
  assert.deepEqual([r.body.title, r.body.content_rev], ['keep', md5('')]);
});

test('close: archives, stamps done, appends a "✓ HH:MM" line to today\'s journal and reports it', async () => {
  const t = await mk(ca, { title: 'Ship it' });
  const r = await ca('POST', `${base}/todo/${t.id}/close`, {});
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.todo_id, t.id);
  assert.match(r.body.done_date, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert.deepEqual(r.body.chat_ids, []);
  const hhmm = r.body.done_date.slice(11, 16);
  // nothing but a title: the title is the summary, then the word "link" (the wikilink to the archived todo) after the last period
  assert.ok(r.body.appended.startsWith(`<p>✓ ${hhmm} Ship it. <a class="bp-wikilink" data-bp-link="${t.id}" data-bp-type="todo" href="`));
  assert.ok(r.body.appended.endsWith('>link</a></p>'));
  assert.equal(r.body.summarized, false);
  assert.equal(r.body.journal_content, r.body.appended + '\n');
  const after = (await ca('GET', `${base}/todo/${t.id}?context=edit`)).body;
  assert.deepEqual([after.status, after.meta._todo_done, after.meta._todo_done_date], ['bp_archived', 1, r.body.done_date]);
  const day = (await ca('GET', `${base}/today`)).body;
  assert.equal(day.id, r.body.journal_id);
  assert.equal(day.content, r.body.journal_content);
});

test('close twice on the same day appends two lines to the same journal day', async () => {
  const u = await addUser(); const c = client(app, await sessionFor(u));
  const t1 = (await c('POST', `${base}/todo`, { title: 'one', status: 'publish' })).body, t2 = (await c('POST', `${base}/todo`, { title: 'two', status: 'publish' })).body;
  const r1 = await c('POST', `${base}/todo/${t1.id}/close`, {}), r2 = await c('POST', `${base}/todo/${t2.id}/close`, {});
  assert.equal(r1.body.journal_id, r2.body.journal_id);
  assert.equal(r2.body.journal_content, `${r1.body.appended}\n${r2.body.appended}\n`);
});

test('close of an untitled todo labels it "(untitled task)"; a todo with chats reports chat_ids', async () => {
  const t = await mk(ca, {});
  const chat = await mk(ca, { title: 'c' });
  db.run("UPDATE posts SET type = 'chat', parent_id = :p WHERE id = :id", { p: t.id, id: chat.id });
  const r = await ca('POST', `${base}/todo/${t.id}/close`, {});
  assert.match(r.body.appended, /^<p>✓ \d\d:\d\d \(untitled task\)\. <a [^>]*>link<\/a><\/p>$/);
  assert.deepEqual(r.body.chat_ids, [chat.id]);
});

test('close escapes an HTML title in the journal line', async () => {
  const t = await mk(ca, { title: '<img src=x onerror=1>' });
  const r = await ca('POST', `${base}/todo/${t.id}/close`, {});
  assert.ok(r.body.appended.includes('&lt;img src=x onerror=1&gt;'));
  assert.ok(!r.body.appended.includes('<img'));
});

test('unarchive: back to publish with the done axis cleared', async () => {
  const t = await mk(ca, { title: 'U' });
  await ca('POST', `${base}/todo/${t.id}/close`, {});
  const r = await ca('POST', `${base}/todo/${t.id}/unarchive`, {});
  const { was, ...rest } = r.body;
  assert.deepEqual(rest, { ok: true, id: t.id, status: 'publish' });
  assert.deepEqual([was.status, was.done, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(was.done_date)], ['bp_archived', 1, true]); // what it cleared (the page's Undo)
  const p = (await ca('GET', `${base}/todo/${t.id}`)).body;
  assert.deepEqual([p.status, p.meta._todo_done, p.meta._todo_done_date], ['publish', 0, '']);
});

test('well: folder is the path of the project folder the task holds, "" before it has one; the steps lists say how many are finished', async () => {
  const t = await mk(ca, { title: 'Has a folder' });
  assert.equal((await ca('GET', `${base}/todo/${t.id}/well`)).body.todo.folder, '');
  const a = (await ca('POST', `${base}/todo/${t.id}/steps`, { title: 'one' })).body.step.id, b = (await ca('POST', `${base}/todo/${t.id}/steps`, { title: 'two' })).body.step.id;
  assert.equal((await ca('GET', `${base}/todo/${t.id}/steps`)).body.finished, 0);
  await ca('POST', `${base}/todo/${t.id}/steps/${a}`, { state: 'done' }); await ca('POST', `${base}/todo/${t.id}/steps/${b}`, { state: 'wontdo' });
  const r = (await ca('GET', `${base}/todo/${t.id}/steps`)).body;
  assert.deepEqual([r.steps.length, r.finished], [0, 2]);
  assert.equal((await ca('GET', `${base}/todo/${t.id}/steps?all=1`)).body.finished, 2);
});

test('well: `home` is a step\'s nearest ancestor that holds a folder (null at the top and when none above has one); had_folder', async () => {
  const R = await import('../../server/lib/registry.js');
  const top = await mk(ca, { title: 'Home top' });
  R.upsertEntry(a.id, 'home-top', { todo: top.id });
  const mid = await mk(ca, { title: 'Mid', parent: top.id });
  const leaf = await mk(ca, { title: 'Leaf', parent: mid.id });
  const w = (id) => ca('GET', `${base}/todo/${id}/well`).then((r) => r.body);
  assert.deepEqual((await w(leaf.id)).home, { id: top.id, title: 'Home top', path: 'home-top' });
  assert.deepEqual((await w(mid.id)).home, { id: top.id, title: 'Home top', path: 'home-top' });
  assert.equal((await w(top.id)).home, null);
  const bare = await mk(ca, { title: 'No folder' });
  const kid = await mk(ca, { title: 'Kid', parent: bare.id });
  const k = await w(kid.id);
  assert.equal(k.home, null); assert.equal(k.parent.id, bare.id); assert.equal(k.todo.had_folder, false);
  db.run("INSERT INTO post_kv (post_id, key, value) VALUES (:id, '_task_dir_was', '\"x/kid\"')", { id: kid.id });
  assert.equal((await w(kid.id)).todo.had_folder, true);
});
