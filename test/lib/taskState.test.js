// The six states, and the SPA twin of the function that computes them.
import test from 'node:test';
import { taskState as spa, projectState as spaProject } from '../../journal-app/dashboard/app/task-state.js'; // the SPA's twin: a pure module, imported as it is
import assert from 'node:assert/strict';
import { taskState, parentState, projectState, TASK_STATES, TASK_STATE_LABELS } from '../../server/lib/taskState.js';

const T = '2026-12-21';
const task = (o = {}) => ({ archived: 0, done: 0, date: null, end_date: null, start_min: null, end_min: null, kind: 'task', every: null, until: null, carry: 0, ...o });

test('the six states of the plan', () => {
  assert.equal(taskState(task(), T, 600), 'new');
  assert.equal(taskState(task({ date: '2026-12-22' }), T, 600), 'planned');
  assert.equal(taskState(task({ date: T }), T, 600), 'in_progress');
  assert.equal(taskState(task({ date: '2026-12-01', carry: 1 }), T, 600), 'in_progress');
  assert.equal(taskState(task({ date: '2026-12-20' }), T, 600), 'backlog');
  assert.equal(taskState(task({ date: T, done: 1 }), T, 600), 'done');
  assert.equal(taskState(task({ date: T, done: 1, archived: 1 }), T, 600), 'archived');
  assert.deepEqual(Object.keys(TASK_STATE_LABELS), TASK_STATES);
});

test('a timed entry is done once its end has passed, with no write; a repeating one is not', () => {
  const ev = (o) => task({ kind: 'event', ...o });
  assert.equal(taskState(ev({ date: T, start_min: 540, end_min: 600 }), T, 599), 'in_progress');
  assert.equal(taskState(ev({ date: T, start_min: 540, end_min: 600 }), T, 600), 'done');
  assert.equal(taskState(ev({ date: T }), T, 1439), 'in_progress'); // all day: until the day ends
  assert.equal(taskState(ev({ date: '2026-12-20' }), T, 0), 'done');
  assert.equal(taskState(ev({ date: '2026-12-19', end_date: '2026-12-22' }), T, 0), 'in_progress');
  assert.equal(taskState(ev({ date: '2026-12-01', every: 'week' }), T, 0), 'in_progress');
  assert.equal(taskState(ev({ date: '2026-12-01', every: 'week', until: '2026-12-15' }), T, 0), 'done');
  assert.equal(taskState(ev({ date: '2026-12-20', carry: 1 }), T, 0), 'done'); // no carry forward for an entry with a time or all day
});

test('a parent is in progress when a child is', () => {
  assert.equal(parentState('new', ['new', 'in_progress']), 'in_progress');
  assert.equal(parentState('backlog', ['done']), 'backlog');
  assert.equal(parentState('done', ['in_progress']), 'done');
  assert.equal(parentState('archived', ['in_progress']), 'archived');
});

test('the SPA twin gives the same state for every combination', () => {
  let n = 0;
  for (const archived of [0, 1]) for (const done of [0, 1]) for (const carry of [0, 1]) for (const kind of ['task', 'event'])
    for (const date of [null, '2026-12-19', T, '2026-12-23']) for (const end_date of [null, T, '2026-12-25']) for (const end_min of [null, 600])
      for (const every of [null, 'day']) for (const until of [null, '2026-12-20', '2026-12-30']) for (const now of [0, 600, 1439]) {
        const t = task({ archived, done, carry, kind, date, end_date, end_min, start_min: end_min === null ? null : 540, every, until });
        assert.equal(spa(t, T, now), taskState(t, T, now), JSON.stringify(t)); n++;
      }
  assert.ok(n > 3000);
});

test('rule D: a project is in progress whatever its steps and its day; planned with a future day; backlog when paused; done / archived as stored', () => {
  const p = (o = {}) => ({ archived: 0, done: 0, date: null, paused: 0, ...o });
  assert.equal(projectState(p(), T), 'in_progress');
  assert.equal(projectState(p({ date: '2026-12-01' }), T), 'in_progress'); // a passed day: no backlog by the day
  assert.equal(projectState(p({ date: T }), T), 'in_progress');
  assert.equal(projectState(p({ date: '2026-12-22' }), T), 'planned');
  assert.equal(projectState(p({ paused: 1 }), T), 'backlog');
  assert.equal(projectState(p({ paused: 1, date: '2027-01-01' }), T), 'planned');
  assert.equal(projectState(p({ done: 1, paused: 1 }), T), 'done');
  assert.equal(projectState(p({ archived: 1 }), T), 'archived');
});

test('the SPA twin of projectState agrees', () => {
  for (const archived of [0, 1]) for (const done of [0, 1]) for (const paused of [0, 1]) for (const date of [null, '2026-12-19', T, '2026-12-23']) {
    const o = { archived, done, paused, date };
    assert.equal(spaProject(o, T), projectState(o, T), JSON.stringify(o));
  }
});
