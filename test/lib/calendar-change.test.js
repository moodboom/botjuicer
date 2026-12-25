// lib/calendar.js changeWhen / dayWord / itemOf / changeItem: a change touches ONLY the fields named (docs/design/calendar.md review finding 6).
import { addUser, freshDb } from '../helpers.js';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const P = await import('../../server/lib/posts.js');
const C = await import('../../server/lib/calendar.js');
let u, v;
before(async () => { u = await addUser(); v = await addUser(); });
const mk = (uid = u.id, title = 't') => P.createPost(uid, 'todo', { title, status: 'publish' }).id;
const row = (id) => db.get('SELECT * FROM todo_when WHERE todo = :id', { id });
const fail = (fn, code, status = 422) => assert.throws(fn, (e) => e.statusCode === status && (!code || e.code === code), code);
const ev = (f) => { const id = mk(); C.setEvent(u.id, id, f); return id; };
const pick = (w, ...k) => k.map((x) => w[x]);

test('a task with no date: nothing named, no kind, a bad kind are refused; kind task / event make it', () => {
  const id = mk();
  fail(() => C.changeWhen(u.id, id, {}), 'bp_nothing');
  fail(() => C.changeWhen(u.id, id, { date: '2026-12-18' }), 'bp_no_when');
  fail(() => C.changeWhen(u.id, id, { kind: 'job', date: '2026-12-18' }), 'bp_bad_kind');
  fail(() => C.changeWhen(u.id, id, { kind: 'task' }), 'bp_bad_date');
  fail(() => C.changeWhen(u.id, id, { kind: 'event', start: '10:00' }), 'bp_bad_date');
  assert.equal(row(id), undefined, 'refusals store nothing');
  assert.deepEqual(pick(C.changeWhen(u.id, id, { kind: 'task', date: '2026-12-18' }), 'kind', 'date'), ['task', '2026-12-18']);
  const id2 = mk();
  assert.deepEqual(pick(C.changeWhen(u.id, id2, { kind: 'event', date: '2026-12-18', start: '15:00' }), 'kind', 'start', 'end'), ['event', '15:00', '16:00']);
});

test('a task has only a day: another field is refused; kind event keeps its day; kind task moves it', () => {
  const id = mk(); C.setTask(u.id, id, '2026-12-18');
  fail(() => C.changeWhen(u.id, id, { start: '10:00' }), 'bp_is_task');
  fail(() => C.changeWhen(u.id, id, { every: 'week' }), 'bp_is_task');
  assert.equal(C.changeWhen(u.id, id, { date: '2026-12-19' }).date, '2026-12-19');
  assert.equal(C.changeWhen(u.id, id, { kind: 'task', date: '2026-12-20' }).date, '2026-12-20');
  const w = C.changeWhen(u.id, id, { kind: 'event', start: '14:00' });
  assert.deepEqual(pick(w, 'kind', 'date', 'start', 'end'), ['event', '2026-12-20', '14:00', '15:00']);
});

test('an event never becomes a task (the page\'s message), and nothing changes', () => {
  const id = ev({ date: '2026-12-18', start: '15:00', every: 'week' });
  const before = JSON.stringify(row(id));
  fail(() => C.changeWhen(u.id, id, { kind: 'task', date: '2026-12-19' }), 'bp_is_event');
  assert.equal(JSON.stringify(row(id)), before);
  assert.throws(() => C.setTask(u.id, id, '2026-12-19'), (e) => e.message === 'This is an event. Remove it as an event first.');
  assert.equal(C.changeWhen(u.id, id, { kind: 'event' }).start, '15:00', 'kind event on an event is a plain overlay of nothing but the kind');
});

test('only the named fields change: a move keeps the times and the repeat; a time change keeps the day, the length and the repeat', () => {
  const id = ev({ date: '2026-12-14', start: '09:00', end: '09:45', every: 'week', every_n: 2, until: '2027-06-30' });
  let w = C.changeWhen(u.id, id, { date: '2026-12-16' });
  assert.deepEqual(pick(w, 'date', 'start', 'end', 'every', 'every_n', 'until'), ['2026-12-16', '09:00', '09:45', 'week', 2, '2027-06-30']);
  w = C.changeWhen(u.id, id, { start: '10:00' });
  assert.deepEqual(pick(w, 'date', 'start', 'end', 'every', 'every_n', 'until'), ['2026-12-16', '10:00', '10:45', 'week', 2, '2027-06-30']);
  w = C.changeWhen(u.id, id, { end: '12:00' });
  assert.deepEqual(pick(w, 'start', 'end'), ['10:00', '12:00']);
  w = C.changeWhen(u.id, id, { start: '10:30', end: '11:00' });
  assert.deepEqual(pick(w, 'start', 'end', 'every'), ['10:30', '11:00', 'week']);
  w = C.changeWhen(u.id, id, { until: '2027-01-31' });
  assert.deepEqual(pick(w, 'date', 'start', 'every', 'every_n', 'until'), ['2026-12-16', '10:30', 'week', 2, '2027-01-31']);
  w = C.changeWhen(u.id, id, { until: null });
  assert.equal(w.until, null); assert.equal(w.every, 'week');
  w = C.changeWhen(u.id, id, { every_n: 3 });
  assert.deepEqual(pick(w, 'every', 'every_n'), ['week', 3]);
  assert.equal(row(id).kind, 'event');
});

test('every: a new unit starts at 1, the same unit keeps the interval; no_repeat drops the whole rule; an interval or an end needs a repeat', () => {
  const id = ev({ date: '2026-12-14', start: '09:00', every: 'week', every_n: 2, until: '2027-06-30' });
  assert.deepEqual(pick(C.changeWhen(u.id, id, { every: 'week' }), 'every', 'every_n'), ['week', 2]);
  assert.deepEqual(pick(C.changeWhen(u.id, id, { every: 'month' }), 'every', 'every_n', 'until'), ['month', 1, '2027-06-30']);
  assert.deepEqual(pick(C.changeWhen(u.id, id, { every: 'month', every_n: 4 }), 'every_n'), [4]);
  const w = C.changeWhen(u.id, id, { no_repeat: true });
  assert.deepEqual(pick(w, 'every', 'every_n', 'until', 'start'), [null, 1, null, '09:00']);
  fail(() => C.changeWhen(u.id, id, { until: '2027-01-01' }), 'bp_bad_repeat');
  fail(() => C.changeWhen(u.id, id, { every_n: 2 }), 'bp_bad_repeat');
  fail(() => C.changeWhen(u.id, id, { no_repeat: true, every: 'day' }), 'bp_bad_repeat');
  fail(() => C.changeWhen(u.id, id, { every: 'fortnight' }), 'bp_bad_repeat');
  assert.equal(row(id).every, null, 'every refusal left the row as it was');
});

test('all day and several days: the span moves as a whole; all_day drops the times; a start alone on a span is refused', () => {
  const id = ev({ date: '2026-12-18', end_date: '2026-12-20' });
  let w = C.changeWhen(u.id, id, { date: '2026-12-21' });
  assert.deepEqual(pick(w, 'date', 'end_date'), ['2026-12-21', '2026-12-23']);
  w = C.changeWhen(u.id, id, { date: '2026-12-22', end_date: '2026-12-22' });
  assert.deepEqual(pick(w, 'date', 'end_date'), ['2026-12-22', null]);
  w = C.changeWhen(u.id, id, { start: '09:00' });
  assert.deepEqual(pick(w, 'start', 'end'), ['09:00', '10:00']);
  w = C.changeWhen(u.id, id, { all_day: true });
  assert.deepEqual(pick(w, 'start', 'end', 'date'), [null, null, '2026-12-22']);
  C.changeWhen(u.id, id, { end_date: '2026-12-24' });
  fail(() => C.changeWhen(u.id, id, { start: '09:00' }), 'bp_bad_date');
  fail(() => C.changeWhen(u.id, id, { end: '09:00' }), 'bp_bad_time');
  fail(() => C.changeWhen(u.id, id, { start: '09:00', all_day: true }), 'bp_bad_time');
  assert.deepEqual(pick(whenNow(id), 'date', 'end_date', 'start'), ['2026-12-22', '2026-12-24', null]);
});
const whenNow = (id) => C.whenOf(u.id, id);

test('start null or empty makes it all day again; bad values change nothing', () => {
  const id = ev({ date: '2026-12-18', start: '15:00', every: 'day' });
  assert.deepEqual(pick(C.changeWhen(u.id, id, { start: '' }), 'start', 'end', 'every'), [null, null, 'day']);
  C.changeWhen(u.id, id, { start: '15:00', end: '16:00' });
  const before = JSON.stringify(row(id));
  for (const f of [{ date: '2026-02-30' }, { start: '25:00' }, { end: '14:00' }, { start: 'noon' }, { every_n: 0 }, { every_n: 1.5 }, { until: '2026-12-01' }, { end_date: '2026-12-01' }]) {
    fail(() => C.changeWhen(u.id, id, f));
    assert.equal(JSON.stringify(row(id)), before, JSON.stringify(f));
  }
});

test('dayWord: today, tomorrow, yesterday, +N, -N in the member\'s day; anything else passes; dayWords applies to the named keys', () => {
  const t = C.memberToday(u.id);
  assert.equal(C.dayWord(u.id, 'today'), t);
  assert.equal(C.dayWord(u.id, ' Tomorrow '), C.addDays(t, 1));
  assert.equal(C.dayWord(u.id, 'yesterday'), C.addDays(t, -1));
  assert.equal(C.dayWord(u.id, '+10'), C.addDays(t, 10));
  assert.equal(C.dayWord(u.id, '-2'), C.addDays(t, -2));
  assert.equal(C.dayWord(u.id, '2026-12-18'), '2026-12-18');
  assert.equal(C.dayWord(u.id, 'next tuesday'), 'next tuesday');
  assert.equal(C.dayWord(u.id, undefined), undefined);
  assert.deepEqual(C.dayWords(u.id, { date: 'today', title: 'today', until: '+1' }), { date: t, title: 'today', until: C.addDays(t, 1) });
  db.run("INSERT OR REPLACE INTO user_kv (user_id, key, value) VALUES (:u, 'tz', 'Pacific/Kiritimati')", { u: v.id });
  assert.equal(C.dayWord(v.id, 'today'), C.memberToday(v.id), 'the member\'s zone, not the machine\'s');
});

test('itemOf reads back what is stored; another member\'s todo is null; changeItem: title and when together, 404 for a foreign todo, atomic', () => {
  const id = mk(u.id, 'Old title');
  assert.deepEqual(C.itemOf(u.id, id), { id, title: 'Old title', when: null, state: 'new' });
  assert.equal(C.itemOf(v.id, id), null);
  const item = C.changeItem(u.id, id, { title: ' New title ', kind: 'event', date: '2026-12-18', start: '08:00' });
  assert.deepEqual([item.id, item.title, item.when.kind, item.when.start], [id, 'New title', 'event', '08:00']);
  assert.deepEqual(C.changeItem(u.id, id, { title: 'Only title' }).when.date, '2026-12-18');
  assert.throws(() => C.changeItem(v.id, id, { title: 'x' }), (e) => e.statusCode === 404);
  assert.throws(() => C.changeItem(u.id, 999999, { title: 'x' }), (e) => e.statusCode === 404);
  fail(() => C.changeItem(u.id, id, {}), 'bp_nothing');
  fail(() => C.changeItem(u.id, id, { title: '  ' }), 'bp_no_title');
  fail(() => C.changeItem(u.id, id, { title: 'Renamed', start: '99:00' }), 'bp_bad_time');
  assert.equal(C.itemOf(u.id, id).title, 'Only title', 'a refused change renames nothing');
});

test('addWithWhen: the same code path as the page (todo made at the bottom, when set, nothing left on refusal)', () => {
  const n = () => db.get("SELECT COUNT(*) AS n FROM posts WHERE user_id = :u AND type = 'todo'", { u: u.id }).n;
  const k = n();
  const p = C.addWithWhen(u.id, { title: 'Dentist', date: '2026-12-18', start: '15:00' }, 'event');
  assert.equal(n(), k + 1);
  assert.equal(C.whenOf(u.id, p.id).start, '15:00');
  fail(() => C.addWithWhen(u.id, { title: 'x', date: '2026-12-18', start: 'bad' }, 'event'));
  fail(() => C.addWithWhen(u.id, { title: '', date: '2026-12-18' }, 'task'), 'bp_no_title');
  assert.equal(n(), k + 1);
});
