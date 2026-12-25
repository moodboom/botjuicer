// sandbox/bin/mam-calendar end to end against a listening app (the bearer routes of routes/calendar.js): argument parsing, date words,
// the lines it prints, exit codes (0 ok, 1 refused, 2 unavailable or bad usage).
import { addUser, freshDb, makeApp } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const db = await freshDb();
const { calendarCredential } = await import('../../server/lib/chatd.js');
const { memberToday, addDays } = await import('../../server/lib/calendar.js');
const CLI = fileURLToPath(new URL('../../sandbox/bin/mam-calendar', import.meta.url));
let app, base, u, v, home;
before(async () => { app = await makeApp(); await app.listen({ port: 0, host: '127.0.0.1' }); base = `http://127.0.0.1:${app.server.address().port}/api/bp/v1/calendar`; u = await addUser(); v = await addUser(); home = mkdtempSync(join(tmpdir(), 'cal-')); });
after(async () => { await app.close(); rmSync(home, { recursive: true, force: true }); });
const mam = (args, o = {}) => new Promise((res) => execFile(process.execPath, [CLI, ...args], {
  cwd: home, timeout: 15000,
  env: { PATH: process.env.PATH, HOME: home, ...(o.env === null ? {} : { MAM_CALENDAR_URL: base, MAM_CALENDAR_CREDENTIAL: calendarCredential(u.id), MAM_CALENDAR_UID: String(u.id), ...(o.env || {}) }) },
}, (e, stdout, stderr) => res({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, stdout, stderr })));
const idOf = (r) => Number(/#(\d+)/.exec(r.stdout)[1]);
const today = () => memberToday(u.id);

test('mam-calendar: exit 2 without the env, usage errors exit 2 and name the usage, --help prints it', async () => {
  let r = await mam(['list'], { env: null });
  assert.equal(r.code, 2); assert.match(r.stderr, /not available in this sandbox/);
  r = await mam(['--status'], { env: null });
  assert.equal(r.code, 2); assert.match(r.stdout, /not available/);
  for (const args of [[], ['frob'], ['task'], ['event', 'x'], ['change'], ['change', 'abc', '--title', 'x'], ['change', '5'], ['rm'], ['rm', 'x'], ['list', 'extra'], ['task', 'x', '--bogus'], ['task', 'x', '--date'],
    ['change', '5', '--task', '--event'], ['event', 'x', '--date', 'today', '--interval', 'two']]) {
    r = await mam(args);
    assert.equal(r.code, 2, args.join(' '));
  }
  assert.match((await mam([])).stderr, /usage: mam-calendar list/);
  r = await mam(['--help']);
  assert.equal(r.code, 0); assert.match(r.stdout, /mam-calendar rm ID/);
});

test('mam-calendar: --status, task (default today), event, list prints today first, one line per entry', async () => {
  let r = await mam(['--status']);
  assert.equal(r.code, 0); assert.match(r.stdout, new RegExp(`available; today is ${today()}`));
  r = await mam(['task', 'Call the bank']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^added #\d+ Call the bank\n  task: /);
  assert.match(r.stdout, new RegExp(`\\(${today()}\\)`));
  const t = idOf(r);
  r = await mam(['task', 'Tomorrow thing', '--date', 'tomorrow']);
  assert.match(r.stdout, new RegExp(`\\(${addDays(today(), 1)}\\)`));
  r = await mam(['event', 'Dentist', '--date', '+3', '--start', '15:00']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, new RegExp(`event: .*\\(${addDays(today(), 3)} 15:00-16:00\\)`));
  const d = idOf(r);
  r = await mam(['event', 'Conference', '--date', '2031-05-05', '--until-day', '2031-05-07']);
  assert.match(r.stdout, /\(2031-05-05 \.\. 2031-05-07 all day\)/);
  r = await mam(['event', 'Standup', '--date', today(), '--start', '09:00', '--end', '09:30', '--every', 'weekday', '--until', '2031-06-30']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /repeats: every weekday until 30 Jun, next /);
  const s = idOf(r);
  r = await mam(['list', '--to', '+10']);
  assert.equal(r.code, 0);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines[0], `today ${today()}`);
  assert.ok(lines.some((l) => new RegExp(`^${today()}  task\\s+\\s{4}#${t}  Call the bank$`).test(l)), r.stdout);
  assert.ok(lines.some((l) => new RegExp(`^${addDays(today(), 3)}  15:00-16:00\\s+ {5}#${d}  Dentist$`).test(l)), r.stdout);
  assert.ok(lines.some((l) => l.includes('↻') && l.includes(`#${s}  Standup`) && l.includes('09:00-09:30')), r.stdout);
  r = await mam(['list', '--from', '2031-05-05', '--to', '2031-05-07']);
  assert.equal(r.stdout.match(/Conference/g).length, 3, 'an all-day span is listed on each of its days');
  assert.match(r.stdout, /all day/);
  r = await mam(['list', '--from', '2031-08-01', '--to', '2031-08-02']);
  assert.match(r.stdout, /nothing on the calendar in this range/);
  r = await mam(['list', '--from', '2031-05-05', '--to', '2031-05-05', '--json']);
  assert.equal(JSON.parse(r.stdout).today, today());
});

test('mam-calendar: change names only what it changes; --task / --event conversions; rm says it is a task with no date again; the todo stays', async () => {
  let r = await mam(['event', 'Weekly', '--date', '2031-03-03', '--start', '09:00', '--end', '09:45', '--every', 'week', '--interval', '2']);
  const id = idOf(r);
  r = await mam(['change', String(id), '--date', '2031-03-05']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^changed #\d+ Weekly\n/);
  assert.match(r.stdout, /\(2031-03-05 09:00-09:45\)/);
  assert.match(r.stdout, /repeats: every 2 weeks/);
  r = await mam(['change', String(id), '--start', '10:00']);
  assert.match(r.stdout, /\(2031-03-05 10:00-10:45\)/); assert.match(r.stdout, /every 2 weeks/);
  r = await mam(['change', String(id), '--until', '2031-04-30', '--title', 'Weekly sync']);
  assert.match(r.stdout, /^changed #\d+ Weekly sync\n/); assert.match(r.stdout, /until 30 Apr/);
  r = await mam(['change', String(id), '--until', 'none']);
  assert.doesNotMatch(r.stdout, /until/);
  r = await mam(['change', String(id), '--all-day', '--no-repeat']);
  assert.match(r.stdout, /\(2031-03-05 all day\)/); assert.doesNotMatch(r.stdout, /repeats/);
  r = await mam(['change', String(id), '--task']);
  assert.equal(r.code, 1); assert.match(r.stderr, /mam-calendar: This is an event\. Remove it as an event first\./);
  const t = idOf(await mam(['task', 'Plain me', '--date', '2031-04-01']));
  r = await mam(['change', String(t), '--start', '10:00']);
  assert.equal(r.code, 1); assert.match(r.stderr, /This is a task: it has only a day/);
  r = await mam(['change', String(t), '--event', '--start', '10:00']);
  assert.equal(r.code, 0); assert.match(r.stdout, /event: .*\(2031-04-01 10:00-11:00\)/);
  r = await mam(['rm', String(t)]);
  assert.equal(r.code, 0); assert.match(r.stdout, new RegExp(`removed #${t} Plain me from the calendar: it is a task with no date again`));
  assert.equal(db.get('SELECT status FROM posts WHERE id = :id', { id: t }).status, 'publish');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM todo_when WHERE todo = :id', { id: t }).n, 0);
  r = await mam(['change', String(t), '--title', 'Renamed plain']);
  assert.match(r.stdout, /no date: a task with no date/);
  r = await mam(['change', String(id), '--start', '10:00', '--json']);
  assert.equal(JSON.parse(r.stdout).item.when.start, '10:00');
});

test('mam-calendar: a refusal exits 1 with the app\'s message on one line; another member\'s todo, a wrong credential, an unreachable app', async () => {
  let r = await mam(['task', 'x', '--date', '2026-02-30']);
  assert.equal(r.code, 1); assert.equal(r.stderr.trim(), 'mam-calendar: The day must be a real day like 2026-12-18.');
  r = await mam(['event', 'x', '--date', 'today', '--start', '25:00']);
  assert.equal(r.code, 1); assert.match(r.stderr, /The start must be a time like 15:00/);
  r = await mam(['event', 'x', '--date', 'today', '--every', 'fortnight']);
  assert.equal(r.code, 1); assert.match(r.stderr, /repeat must be one of/);
  r = await mam(['list', '--from', '2026-01-01', '--to', '2027-12-31']);
  assert.equal(r.code, 1); assert.match(r.stderr, /at most 400 days/);
  const mine = idOf(await mam(['task', 'Alice only', '--date', 'today']));
  const other = { MAM_CALENDAR_CREDENTIAL: calendarCredential(v.id), MAM_CALENDAR_UID: String(v.id) };
  r = await mam(['change', String(mine), '--title', 'hijack'], { env: other });
  assert.equal(r.code, 1); assert.match(r.stderr, /No such task/);
  r = await mam(['rm', String(mine)], { env: other });
  assert.equal(r.code, 1);
  assert.equal(db.get('SELECT title FROM posts WHERE id = :id', { id: mine }).title, 'Alice only');
  r = await mam(['list'], { env: { MAM_CALENDAR_CREDENTIAL: calendarCredential(v.id) } }); // v's credential for u's id
  assert.equal(r.code, 1); assert.match(r.stderr, /bad credential/);
  r = await mam(['list'], { env: { MAM_CALENDAR_URL: 'http://127.0.0.1:1/api/bp/v1/calendar' } });
  assert.equal(r.code, 1); assert.match(r.stderr, /cannot reach the app/);
});

test('mam-calendar: change --carry / --no-carry, list marks the carried tasks under today, refusals exit 1', async () => {
  let r = await mam(['task', 'Carry me', '--date', '-2']);
  const id = idOf(r);
  assert.match(r.stdout, /state: backlog/);
  r = await mam(['change', String(id), '--carry']);
  assert.equal(r.code, 0); assert.match(r.stdout, /state: in progress/); assert.match(r.stdout, /carries forward/);
  r = await mam(['list']);
  assert.match(r.stdout, new RegExp(`${today()}  task +\\u2192 +#${id}  Carry me  \\(carried from ${addDays(today(), -2)}\\)`));
  r = await mam(['list', '--json']);
  assert.deepEqual(JSON.parse(r.stdout).carried.map((i) => i.id), [id]);
  r = await mam(['change', String(id), '--no-carry']);
  assert.equal(r.code, 0); assert.match(r.stdout, /state: backlog/); assert.doesNotMatch(r.stdout, /carries forward/);
  assert.doesNotMatch((await mam(['list'])).stdout, /carried from/);
  assert.equal((await mam(['change', String(id), '--carry', '--no-carry'])).code, 2);
  const ev = idOf(await mam(['event', 'Dentist 2', '--date', 'today', '--start', '15:00']));
  r = await mam(['change', String(ev), '--carry']);
  assert.equal(r.code, 1); assert.match(r.stderr, /Only a task with a day can be carried forward/);
  const plain = idOf(await mam(['task', 'x']));
  await mam(['rm', String(plain)]);
  r = await mam(['change', String(plain), '--carry']);
  assert.equal(r.code, 1);
  const other = { MAM_CALENDAR_CREDENTIAL: calendarCredential(v.id), MAM_CALENDAR_UID: String(v.id) };
  r = await mam(['change', String(id), '--carry'], { env: other });
  assert.equal(r.code, 1); assert.match(r.stderr, /No such task/);
});
