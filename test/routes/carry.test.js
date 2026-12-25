// Carry forward and the six states on the "when" routes: POST todo/<id>/carry, the `carried` list of
// GET calendar, `state` on items, carry dropped with the day, the 422 cases, and another member's task.
import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
let app, ca, cb;
before(async () => { app = await makeApp(); const a = await addUser(), b = await addUser(); ca = client(app, await sessionFor(a)); cb = client(app, await sessionFor(b)); });
after(() => app.close());
const base = '/api/bp/v1';
const mk = async (c, body = {}) => (await c('POST', `${base}/todo`, { status: 'publish', title: 't', ...body })).body;
const shift = (s, n) => { const d = new Date(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10) + n)); return d.toISOString().slice(0, 10); };
const { memberToday } = await import('../../server/lib/calendar.js');
const todayOf = () => memberToday(db.get('SELECT id FROM users ORDER BY id LIMIT 1').id);
const dated = async (c, date, title = 't') => { const t = await mk(c, { title }); await c('POST', `${base}/todo/${t.id}/task`, { date }); return t; };
const well = async (c, id) => (await c('GET', `${base}/todo/${id}/well`)).body.todo;
const carry = (c, id, v) => c('POST', `${base}/todo/${id}/carry`, { carry: v });
const cal = (c, from, to) => c('GET', `${base}/calendar?from=${from}&to=${to}`);

test('carry on and off, one click; the stored day is never rewritten', async () => {
  const today = todayOf(), y = shift(today, -1);
  const t = await dated(ca, y);
  assert.equal((await well(ca, t.id)).when.carry, false);
  assert.equal((await well(ca, t.id)).state, 'backlog');
  let r = await carry(ca, t.id, true);
  assert.equal(r.status, 200); assert.equal(r.body.when.carry, true); assert.equal(r.body.state, 'in_progress'); assert.equal(r.body.when.date, y);
  assert.equal((await well(ca, t.id)).when.date, y);
  r = await carry(ca, t.id, false);
  assert.equal(r.body.when.carry, false); assert.equal(r.body.state, 'backlog'); assert.equal(r.body.when.date, y);
  assert.equal((await carry(ca, t.id, 'yes')).status, 422);
});

test('carry is refused (422) for a task with no day, an event, a timed or repeating one; false is harmless', async () => {
  const plain = await mk(ca);
  let r = await carry(ca, plain.id, true);
  assert.equal(r.status, 422); assert.equal(r.body.code, 'bp_no_carry'); assert.ok(r.body.message);
  assert.equal((await carry(ca, plain.id, false)).status, 200);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM todo_when WHERE todo = :id', { id: plain.id }).n, 0);
  for (const f of [{ date: todayOf() }, { date: todayOf(), start: '15:00' }, { date: todayOf(), every: 'week' }, { date: todayOf(), end_date: shift(todayOf(), 2) }]) {
    const t = await mk(ca);
    await ca('POST', `${base}/todo/${t.id}/event`, f);
    r = await carry(ca, t.id, true);
    assert.equal(r.status, 422, JSON.stringify(f)); assert.equal(r.body.code, 'bp_no_carry');
    assert.equal((await carry(ca, t.id, false)).status, 200);
  }
});

test('carry is dropped with the day and when the task becomes an event; kept when the day moves', async () => {
  const today = todayOf();
  const t = await dated(ca, shift(today, -3));
  await carry(ca, t.id, true);
  await ca('POST', `${base}/todo/${t.id}/task`, { date: shift(today, -2) });
  assert.equal((await well(ca, t.id)).when.carry, true);
  await ca('POST', `${base}/todo/${t.id}/event`, { date: today });
  assert.equal(db.get('SELECT carry FROM todo_when WHERE todo = :id', { id: t.id }).carry, 0);
  const u = await dated(ca, shift(today, -3));
  await carry(ca, u.id, true);
  await ca('DELETE', `${base}/todo/${u.id}/when`);
  await ca('POST', `${base}/todo/${u.id}/task`, { date: shift(today, -1) });
  assert.equal((await well(ca, u.id)).when.carry, false); // the row was removed with the day: a new day starts without carry
});

test('state: the six states on the well and on calendar items', async () => {
  const today = todayOf();
  const states = async (id) => (await well(ca, id)).state;
  assert.equal(await states((await mk(ca)).id), 'new');
  assert.equal(await states((await dated(ca, shift(today, 3))).id), 'planned');
  assert.equal(await states((await dated(ca, today)).id), 'in_progress');
  const back = await dated(ca, shift(today, -2));
  assert.equal(await states(back.id), 'backlog');
  await carry(ca, back.id, true);
  assert.equal(await states(back.id), 'in_progress');
  const fin = await dated(ca, shift(today, -2));
  await ca('POST', `${base}/todo/${fin.id}/close`, {});
  assert.equal(await states(fin.id), 'done');
  const arc = await dated(ca, today);
  db.run("UPDATE posts SET status = 'bp_archived' WHERE id = :id", { id: arc.id });
  assert.equal(await states(arc.id), 'archived');
  const ev = await mk(ca);
  await ca('POST', `${base}/todo/${ev.id}/event`, { date: shift(today, -1), start: '10:00' });
  assert.equal(await states(ev.id), 'done'); // a timed entry whose end has passed
  const r = await cal(ca, shift(today, -2), shift(today, 3));
  const item = (d, id) => r.body.days[d].items.find((i) => i.id === id);
  assert.equal(item(shift(today, -2), back.id).state, 'in_progress'); assert.equal(item(shift(today, -2), back.id).carry, true);
  assert.equal(item(shift(today, -2), fin.id).state, 'done');
});

test('carried: only on a range that holds today, only open carried tasks of an earlier day, with their own day', async () => {
  const today = todayOf();
  const c1 = await dated(ca, shift(today, -2), 'carried one'); await carry(ca, c1.id, true);
  const c2 = await dated(ca, shift(today, -5), 'carried two'); await carry(ca, c2.id, true);
  const off = await dated(ca, shift(today, -2), 'not carried');
  const fin = await dated(ca, shift(today, -2), 'finished'); await carry(ca, fin.id, true); await ca('POST', `${base}/todo/${fin.id}/close`, {});
  const fut = await dated(ca, shift(today, 2), 'future'); // carry on a future task is allowed to be set, but it is not carried yet
  await carry(ca, fut.id, true);
  const own = await dated(ca, today, 'today'); await carry(ca, own.id, true);
  const r = await cal(ca, shift(today, -1), shift(today, 1));
  const mine = new Set([c1.id, c2.id, off.id, fin.id, fut.id, own.id]), mineOf = (res) => res.body.carried.filter((i) => mine.has(i.id));
  assert.deepEqual(mineOf(r).map((i) => i.id), [c2.id, c1.id]); // oldest day first
  assert.deepEqual(mineOf(r).map((i) => i.date), [shift(today, -5), shift(today, -2)]);
  assert.equal(r.body.carried.find((i) => i.id === c2.id).state, 'in_progress'); assert.equal(r.body.carried.find((i) => i.id === c2.id).carry, true);
  
  assert.deepEqual(mineOf(await cal(ca, shift(today, 1), shift(today, 4))), []);
  assert.deepEqual(mineOf(await cal(ca, shift(today, -9), shift(today, -3))), []);
  await carry(ca, c1.id, false); // stop carrying: it leaves the list at once
  assert.deepEqual(mineOf(await cal(ca, today, today)).map((i) => i.id), [c2.id]);
  assert.deepEqual((await cb('GET', `${base}/calendar?from=${today}&to=${today}`)).body.carried, []);
});

test('another member cannot set it; an unknown task is 404', async () => {
  const t = await dated(ca, shift(todayOf(), -1)); 
  assert.equal((await carry(cb, t.id, true)).status, 404);
  assert.equal((await carry(ca, 999999, true)).status, 404);
  assert.equal((await well(ca, t.id)).when.carry, false);
});
