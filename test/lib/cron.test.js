// cron.js: the scheduled-jobs cron dialect (parse, next in a zone across DST, the OR rule, the minimum gap, the words).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describe, minGapMinutes, next, parse, validCron, validTz } from '../../server/lib/cron.js';

const U = (s) => Date.parse(s);
const iso = (ms) => new Date(ms).toISOString();
const NY = 'America/New_York';

test('parse: lists, ranges, steps, names, macros, Sunday as 0 and 7', () => {
  const c = parse('0,30 9-17/4 1-5 jan,mar-may sun-tue');
  assert.deepEqual([...c.min], [0, 30]);
  assert.deepEqual([...c.hour], [9, 13, 17]);
  assert.deepEqual([...c.dom], [1, 2, 3, 4, 5]);
  assert.deepEqual([...c.mon].sort((a, b) => a - b), [1, 3, 4, 5]);
  assert.deepEqual([...c.dow].sort(), [0, 1, 2]);
  assert.deepEqual([...parse('* * * * 7').dow], [0]);
  assert.deepEqual([...parse('* * * * *').dow].length, 7);
  assert.deepEqual([...parse('5/20 * * * *').min], [5, 25, 45]);
  assert.deepEqual([...parse('*/15 * * * *').min], [0, 15, 30, 45]);
  assert.equal(parse('@hourly').hour.size, 24);
  assert.deepEqual([...parse('@weekly').dow], [0]);
  assert.deepEqual([...parse('@monthly').dom], [1]);
  assert.equal(parse('  0   9  *  *  MON  ').dow.has(1), true);
});

test('parse: invalid input is refused with a readable message', () => {
  for (const x of ['', '* * * *', '* * * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * 32 * *', '* * * 13 *', '* * * * 8', '*/0 * * * *', '*/x * * * *',
    '5-1 * * * *', '1-2-3 * * * *', '1,,2 * * * *', 'a * * * *', '* * * foo *', '@yearly', '1/2/3 * * * *', null, undefined]) {
    assert.throws(() => parse(x), (e) => e.code === 'bad_cron' && e.message.length > 5, String(x));
    assert.equal(validCron(x), false);
  }
  assert.equal(validCron('0 9 * * 1-5'), true);
});

test('validTz', () => {
  assert.equal(validTz('UTC'), true);
  assert.equal(validTz(NY), true);
  for (const x of ['Mars/Base', '', null, 'x'.repeat(80)]) assert.equal(validTz(x), false);
  assert.throws(() => next('* * * * *', 'Mars/Base', 0), /time zone/);
});

test('next: strictly after, minute granularity, UTC', () => {
  assert.equal(iso(next('*/5 * * * *', 'UTC', U('2026-03-01T10:00:00Z'))), '2026-03-01T10:05:00.000Z');
  assert.equal(iso(next('*/5 * * * *', 'UTC', U('2026-03-01T10:03:30Z'))), '2026-03-01T10:05:00.000Z');
  assert.equal(iso(next('0 9 * * *', 'UTC', U('2026-03-01T09:00:00Z'))), '2026-03-02T09:00:00.000Z');
  assert.equal(iso(next('59 23 31 12 *', 'UTC', U('2026-12-31T23:59:00Z'))), '2027-12-31T23:59:00.000Z');
  assert.equal(iso(next('0 0 29 2 *', 'UTC', U('2026-01-01T00:00:00Z'))), '2028-02-29T00:00:00.000Z');
  assert.equal(next('0 0 31 2 *', 'UTC', U('2026-01-01T00:00:00Z')), null);
});

test('next: dom and dow are OR-ed when both restricted, AND-ed with a star', () => {
  // the 13th OR any Friday: 2026-03-01 is a Sunday
  const c = '0 12 13 * 5';
  const seq = []; let t = U('2026-03-01T00:00:00Z');
  for (let i = 0; i < 5; i++) { t = next(c, 'UTC', t); seq.push(iso(t).slice(0, 10)); }
  assert.deepEqual(seq, ['2026-03-06', '2026-03-13', '2026-03-20', '2026-03-27', '2026-04-03']);
  // star dom + restricted dow = only that weekday; restricted dom + star dow = only that day
  assert.equal(iso(next('0 12 * * 5', 'UTC', U('2026-03-01T00:00:00Z'))).slice(0, 10), '2026-03-06');
  assert.equal(iso(next('0 12 13 * *', 'UTC', U('2026-03-01T00:00:00Z'))).slice(0, 10), '2026-03-13');
  assert.equal(iso(next('0 12 */2 * 1', 'UTC', U('2026-03-01T00:00:00Z'))).slice(0, 10), '2026-03-09'); // a `*/2` side is unrestricted: odd days AND Mondays
});

test('next: wall clock in a zone, 09:00 stays 09:00 across DST (America/New_York)', () => {
  // 2026 spring forward: Sunday March 8, 02:00 -> 03:00
  assert.equal(iso(next('0 9 * * *', NY, U('2026-03-07T15:00:00Z'))), '2026-03-08T13:00:00.000Z'); // 09:00 EDT = 13:00Z; the day before 09:00 EST = 14:00Z
  assert.equal(iso(next('0 9 * * *', NY, U('2026-03-06T15:00:00Z'))), '2026-03-07T14:00:00.000Z');
  // fall back: Sunday Nov 1, 02:00 -> 01:00
  assert.equal(iso(next('0 9 * * *', NY, U('2026-10-31T14:00:00Z'))), '2026-11-01T14:00:00.000Z'); // 09:00 EST
  assert.equal(iso(next('0 9 * * *', NY, U('2026-10-30T14:00:00Z'))), '2026-10-31T13:00:00.000Z'); // 09:00 EDT
});

test('next: a time skipped by spring-forward does not fire that day; a repeated one fires once', () => {
  // 02:30 does not exist on 2026-03-08 in New York: the next fire is the 9th
  const afterSkip = next('30 2 * * *', NY, U('2026-03-07T12:00:00Z'));
  assert.equal(iso(afterSkip), '2026-03-09T06:30:00.000Z'); // 02:30 EDT on the 9th
  // 01:30 happens twice on 2026-11-01 (05:30Z EDT, 06:30Z EST): fires once, at the first pass
  const first = next('30 1 * * *', NY, U('2026-10-31T12:00:00Z'));
  assert.equal(iso(first), '2026-11-01T05:30:00.000Z');
  assert.equal(iso(next('30 1 * * *', NY, first)), '2026-11-02T06:30:00.000Z'); // not the second pass at 06:30Z on the 1st
  assert.equal(iso(next('30 1 * * *', NY, U('2026-11-01T05:45:00Z'))), '2026-11-02T06:30:00.000Z');
  // hourly across the repeated hour keeps firing every real hour of the wall clock minutes that exist
  assert.equal(iso(next('0 * * * *', NY, U('2026-03-08T06:30:00Z'))), '2026-03-08T07:00:00.000Z'); // 01:00 EST -> 03:00 EDT is 07:00Z
});

test('next: a non-hour zone offset (Asia/Kolkata) and the southern DST (Australia/Sydney)', () => {
  assert.equal(iso(next('0 9 * * *', 'Asia/Kolkata', U('2026-05-01T00:00:00Z'))), '2026-05-01T03:30:00.000Z');
  assert.equal(iso(next('0 9 * * *', 'Australia/Sydney', U('2026-01-10T00:00:00Z'))), '2026-01-10T22:00:00.000Z'); // 09:00 AEDT (+11)
});

test('next: month and weekday names', () => {
  assert.equal(iso(next('0 8 * jul mon', 'UTC', U('2026-06-30T00:00:00Z'))), '2026-07-06T08:00:00.000Z');
});

test('minGapMinutes', () => {
  const from = U('2026-03-01T00:00:00Z');
  assert.equal(minGapMinutes('* * * * *', 'UTC', from), 1);
  assert.equal(minGapMinutes('*/5 * * * *', 'UTC', from), 5);
  assert.equal(minGapMinutes('0,10 * * * *', 'UTC', from), 10);
  assert.equal(minGapMinutes('@hourly', 'UTC', from), 60);
  assert.equal(minGapMinutes('0 9 * * *', 'UTC', from), 1440);
  assert.equal(minGapMinutes('0 9 * * 1', 'UTC', from), 10080);
  // a monthly pair 5 minutes apart is found even though the 7-day window holds neither
  assert.equal(minGapMinutes('0,5 9 1 * *', 'UTC', U('2026-03-10T00:00:00Z')), 5);
  // never fires twice
  assert.equal(minGapMinutes('0 0 31 2 *', 'UTC', from), Infinity);
  // across the DST change the real gap between two wall-clock 09:00s is 23 h
  assert.equal(minGapMinutes('0 9 * * *', NY, U('2026-03-05T00:00:00Z')), 1380);
});

test('describe: common shapes in words, the raw expression otherwise', () => {
  assert.equal(describe('* * * * *'), 'every minute');
  assert.equal(describe('*/15 * * * *'), 'every 15 minutes');
  assert.equal(describe('0 * * * *'), 'every hour');
  assert.equal(describe('@hourly'), 'every hour');
  assert.equal(describe('30 * * * *'), 'hourly at :30');
  assert.equal(describe('0 9 * * *'), 'daily at 09:00');
  assert.equal(describe('@daily'), 'daily at 00:00');
  assert.equal(describe('5 8 * * 1-5'), 'weekdays at 08:05');
  assert.equal(describe('0 7 * * 1'), 'Mondays at 07:00');
  assert.equal(describe('0 6 15 * *'), 'monthly on day 15 at 06:00');
  assert.equal(describe('0 6 15 3 *'), '0 6 15 3 *');
  assert.equal(describe('nonsense'), 'nonsense');
});
