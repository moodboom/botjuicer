// lib/calendar.js: occurrences of a todo_when row over a range (every rule kind, interval, until, month-day 31, Feb 29, a start years
// before the range, spans across the range edge), validation, and the labels.
import '../helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const C = await import('../../server/lib/calendar.js');
const row = (o) => ({ kind: 'event', date: '2026-01-01', end_date: null, every: null, every_n: 1, until: null, start_min: null, end_min: null, ...o });
const occ = (o, from, to) => C.occurrences(row(o), from, to);

test('isDate: real days only', () => {
  for (const s of ['2026-12-18', '2024-02-29']) assert.equal(C.isDate(s), true, s);
  for (const s of ['2026-02-30', '2025-02-29', '2026-13-01', '2026-1-1', '', null, 'x']) assert.equal(C.isDate(s), false, String(s));
});

test('parseHM: HH:MM to minutes, empty is null, junk is 422', () => {
  assert.equal(C.parseHM('00:00'), 0); assert.equal(C.parseHM('23:59'), 1439); assert.equal(C.parseHM('9:05'), 545);
  assert.equal(C.parseHM(''), null); assert.equal(C.parseHM(undefined), null);
  for (const s of ['24:00', '12:60', '1200', 'noon']) assert.throws(() => C.parseHM(s), (e) => e.statusCode === 422 && e.code === 'bp_bad_time', s);
  assert.equal(C.fmtHM(545), '09:05'); assert.equal(C.fmtHM(null), null);
});

test('a task or single event is its own day, only when inside the range', () => {
  assert.deepEqual(occ({ date: '2026-03-05' }, '2026-03-01', '2026-03-31'), ['2026-03-05']);
  assert.deepEqual(occ({ date: '2026-03-05' }, '2026-03-06', '2026-03-31'), []);
  assert.deepEqual(occ({ date: '2026-03-05' }, '2026-03-05', '2026-03-05'), ['2026-03-05']);
});

test('an all-day span lists every day, clipped at both range edges (also when it started before the range)', () => {
  const r = { date: '2026-03-30', end_date: '2026-04-02' };
  assert.deepEqual(occ(r, '2026-03-01', '2026-04-30'), ['2026-03-30', '2026-03-31', '2026-04-01', '2026-04-02']);
  assert.deepEqual(occ(r, '2026-03-31', '2026-04-01'), ['2026-03-31', '2026-04-01']);
  assert.deepEqual(occ(r, '2026-04-02', '2026-04-10'), ['2026-04-02']);
  assert.deepEqual(occ(r, '2026-04-03', '2026-04-10'), []);
});

test('every day, with an interval, from the first day only, until included', () => {
  assert.deepEqual(occ({ every: 'day', date: '2026-03-10' }, '2026-03-08', '2026-03-13'), ['2026-03-10', '2026-03-11', '2026-03-12', '2026-03-13']);
  assert.deepEqual(occ({ every: 'day', every_n: 3, date: '2026-03-01' }, '2026-03-05', '2026-03-14'), ['2026-03-07', '2026-03-10', '2026-03-13']);
  assert.deepEqual(occ({ every: 'day', date: '2026-03-01', until: '2026-03-03' }, '2026-03-01', '2026-03-10'), ['2026-03-01', '2026-03-02', '2026-03-03']);
});

test('every weekday: Monday to Friday only, a weekend start begins on Monday, an interval counts weekdays', () => {
  assert.deepEqual(occ({ every: 'weekday', date: '2026-12-14' }, '2026-12-14', '2026-12-22'), ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-21', '2026-12-22']);
  assert.deepEqual(occ({ every: 'weekday', date: '2026-12-19' }, '2026-12-18', '2026-12-22'), ['2026-12-21', '2026-12-22']); // 12-19 is a Saturday
  assert.deepEqual(occ({ every: 'weekday', every_n: 2, date: '2026-12-14' }, '2026-12-14', '2026-12-25'), ['2026-12-14', '2026-12-16', '2026-12-18', '2026-12-22', '2026-12-24']);
});

test('every week keeps the weekday; every 2 weeks skips; a start years before the range jumps there', () => {
  assert.deepEqual(occ({ every: 'week', date: '2026-12-04' }, '2026-12-01', '2026-12-31'), ['2026-12-04', '2026-12-11', '2026-12-18', '2026-12-25']);
  assert.deepEqual(occ({ every: 'week', every_n: 2, date: '2026-12-04' }, '2026-12-01', '2026-12-31'), ['2026-12-04', '2026-12-18']);
  // 2010-01-01 was a Friday: every Friday, a range in 2026
  const d = occ({ every: 'week', date: '2010-01-01' }, '2026-12-01', '2026-12-31');
  assert.deepEqual(d, ['2026-12-04', '2026-12-11', '2026-12-18', '2026-12-25']);
  assert.deepEqual(occ({ every: 'day', every_n: 7, date: '1990-01-01' }, '2026-12-01', '2026-12-10'), ['2026-12-07']); // a Monday
});

test('a rule with no end and a first day years ago answers a range fast, by arithmetic', () => {
  const t = Date.now();
  assert.equal(occ({ every: 'day', date: '1971-01-01' }, '2026-12-01', '2027-01-04').length, 35);
  assert.equal(occ({ every: 'month', date: '1971-01-01' }, '2026-12-01', '2027-01-04').length, 2); // Dec 1 and Jan 1
  assert.ok(Date.now() - t < 200);
});

test('every month: the same day number; a month without that day is skipped; an interval', () => {
  assert.deepEqual(occ({ every: 'month', date: '2026-01-31' }, '2026-01-01', '2026-06-30'), ['2026-01-31', '2026-03-31', '2026-05-31']);
  assert.deepEqual(occ({ every: 'month', date: '2026-01-15' }, '2026-02-01', '2026-04-30'), ['2026-02-15', '2026-03-15', '2026-04-15']);
  assert.deepEqual(occ({ every: 'month', every_n: 3, date: '2026-01-15' }, '2026-01-01', '2026-12-31'), ['2026-01-15', '2026-04-15', '2026-07-15', '2026-10-15']);
  assert.deepEqual(occ({ every: 'month', date: '2026-01-15', until: '2026-03-14' }, '2026-01-01', '2026-12-31'), ['2026-01-15', '2026-02-15']);
  assert.deepEqual(occ({ every: 'month', date: '2026-01-31' }, '2025-01-01', '2025-12-31'), []); // before the first day
});

test('every year: the same month and day; Feb 29 only in leap years; an interval', () => {
  assert.deepEqual(occ({ every: 'year', date: '2020-02-29' }, '2021-01-01', '2029-12-31'), ['2024-02-29', '2028-02-29']);
  assert.deepEqual(occ({ every: 'year', date: '2020-03-01' }, '2022-01-01', '2023-12-31'), ['2022-03-01', '2023-03-01']);
  assert.deepEqual(occ({ every: 'year', every_n: 2, date: '2020-03-01' }, '2020-01-01', '2025-12-31'), ['2020-03-01', '2022-03-01', '2024-03-01']);
});

test('a repeating multi-day event repeats its length; an occurrence that started before the range shows its tail', () => {
  const r = { every: 'week', date: '2026-12-04', end_date: '2026-12-06' }; // Fri-Sun
  assert.deepEqual(occ(r, '2026-12-12', '2026-12-13'), ['2026-12-12', '2026-12-13']);
  assert.deepEqual(occ(r, '2026-12-14', '2026-12-17'), []);
});

test('checkTask / checkEvent: columns, defaults and refusals', () => {
  assert.deepEqual(C.checkTask('2026-12-18'), { kind: 'task', date: '2026-12-18', end_date: null, start_min: null, end_min: null, every: null, every_n: 1, until: null });
  assert.throws(() => C.checkTask('2026-02-30'), (e) => e.statusCode === 422 && e.code === 'bp_bad_date');
  const ev = (f, cur) => C.checkEvent(f, cur);
  assert.deepEqual(ev({ date: '2026-12-18' }), { kind: 'event', date: '2026-12-18', end_date: null, start_min: null, end_min: null, every: null, every_n: 1, until: null });
  assert.equal(ev({ date: '2026-12-18', start: '15:00' }).end_min, 960); // one hour
  assert.equal(ev({ date: '2026-12-18', start: '23:30' }).end_min, 1439); // capped
  assert.equal(ev({ date: '2026-12-18', end_date: '2026-12-18' }).end_date, null);
  assert.equal(ev({ date: '2026-12-18', end_date: '2026-12-20' }).end_date, '2026-12-20');
  for (const f of [{}, { date: 'x' }, { date: '2026-12-18', start: '15:00', end: '14:00' }, { date: '2026-12-18', start: '15:00', end: '15:00' },
    { date: '2026-12-18', end: '15:00' }, { date: '2026-12-18', start: '23:59' }, { date: '2026-12-18', end_date: '2026-12-17' },
    { date: '2026-12-18', start: '10:00', end_date: '2026-12-19' }, { date: '2026-12-18', every: 'fortnight' }, { date: '2026-12-18', every: 'day', every_n: 0 },
    { date: '2026-12-18', every: 'day', until: '2026-12-01' }]) {
    assert.throws(() => ev(f), (e) => e.statusCode === 422, JSON.stringify(f));
  }
});

test('checkEvent keeps the rule of an existing event unless told, and an explicit empty every clears it', () => {
  const cur = { kind: 'event', every: 'week', every_n: 2, until: '2027-06-30' };
  const keep = C.checkEvent({ date: '2026-12-18', start: '09:00' }, cur);
  assert.deepEqual([keep.every, keep.every_n, keep.until], ['week', 2, '2027-06-30']);
  assert.equal(C.checkEvent({ date: '2026-12-18', every: '' }, cur).every, null);
  assert.deepEqual([C.checkEvent({ date: '2026-12-18', every: 'month' }, cur).every_n, C.checkEvent({ date: '2026-12-18', every: 'month' }, cur).until], [1, '2027-06-30']);
  assert.equal(C.checkEvent({ date: '2026-12-18' }, { kind: 'task', every: null }).every, null); // a task has no rule to keep
});

test('whenView: labels and the next day of a repeating event', () => {
  const v = (o, today = '2026-12-15') => C.whenView(row(o), today);
  assert.equal(v({ kind: 'task', date: '2026-12-18' }).text, 'Fri 18 Dec');
  assert.equal(v({ date: '2026-12-18', start_min: 900, end_min: 960 }).text, 'Fri 18 Dec 15:00 - 16:00');
  assert.equal(v({ date: '2026-12-18', end_date: '2026-12-20' }).text, 'Fri 18 Dec - Sun 20 Dec');
  const r = v({ date: '2026-12-04', every: 'week', until: '2027-06-30', start_min: 900, end_min: 960 });
  assert.equal(r.text, 'every week 15:00 - 16:00 until 30 Jun');
  assert.equal(r.rule, 'every week until 30 Jun');
  assert.equal(r.next, '2026-12-18');
  assert.equal(v({ date: '2026-12-04', every: 'week', until: '2026-12-10' }).next, null);
  assert.equal(v({ date: '2026-12-04', every: 'day', every_n: 2 }).text, 'every 2 days');
  assert.equal(v({ date: '2020-02-29', every: 'year' }, '2026-12-15').next, '2028-02-29');
  assert.equal(C.whenView(undefined, '2026-12-15'), null);
});
