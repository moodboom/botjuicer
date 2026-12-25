import { test } from 'node:test';
import { spaSource } from '../spa-src.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The SPA is one closure; lift the checkpoint grace-card functions (ckApply .. ckClicked) out of it and run them in a bare context.
const src = spaSource();
const a = src.indexOf('\tfunction ckApply(r) {'), b = src.indexOf('\tfunction ckClicked(');
assert.ok(a > 0 && b > a, 'ckApply .. ckClicked block found in app.js');

const rig = () => {
  const timers = []; const painted = [];
  const ctx = {
    now: 1000, timers, painted, ckClick: {}, sessPanel: { last: null },
    setTimeout: (f, ms) => { timers.push({ f, at: ctx.now + ms }); },
    renderSessionsPanel: (r) => { painted.push(r.sessions.map((s) => s.key + ':' + s.state)); },
    refreshHeat: () => {},
  };
  ctx.Date = { now: () => ctx.now };
  vm.runInNewContext(src.slice(a, b) + '\nthis.ckApply = ckApply; this.ckEnded = ckEnded; this.CK = CK_REGROW_MS;', ctx);
  // a minds poll answering: what watchMinds does with it
  ctx.poll = (sessions) => { ctx.sessPanel.last = ctx.ckApply({ sessions }); return ctx.sessPanel.last.sessions; };
  ctx.advance = (ms) => { ctx.now += ms; timers.filter((t) => t.at <= ctx.now && !t.ran).forEach((t) => { t.ran = true; t.f(); }); };
  return ctx;
};

test('a session absent after its checkpoint loses the working card with no further poll', () => {
  const c = rig();
  c.poll([{ key: 's1', state: 'working', doing: 'checkpoint' }]);
  const s = c.poll([]); // /clear ran: the session is absent from minds
  assert.deepEqual(s.map((x) => x.key + ':' + x.state), ['s1:working']); // the grace card
  c.advance(c.CK - 100);
  assert.equal(c.sessPanel.last.sessions.length, 1); // still inside the grace time
  c.advance(200); // no poll ever answers again
  assert.deepEqual(c.sessPanel.last.sessions, []);
  assert.deepEqual(c.painted.at(-1), []);
  assert.deepEqual(Object.keys(c.ckEnded), []);
});

test('an idle session held as working goes back to idle on the timer and keeps its card data', () => {
  const c = rig();
  c.poll([{ key: 's1', state: 'working', doing: 'checkpoint' }]);
  c.poll([{ key: 's1', state: 'idle', doing: '' }]);
  assert.equal(c.sessPanel.last.sessions[0].state, 'working');
  c.advance(c.CK + 100);
  assert.deepEqual(c.painted.at(-1), ['s1:idle']);
  assert.equal(c.sessPanel.last.sessions[0].ckGrace, undefined);
});

test('a pickup that starts inside the grace time is not touched by the timer', () => {
  const c = rig();
  c.poll([{ key: 's1', state: 'working', doing: 'checkpoint' }]);
  c.poll([]);
  c.advance(2000);
  c.poll([{ key: 's1', state: 'working', doing: '' }]); // the pickup's prompt
  const n = c.painted.length;
  c.advance(c.CK);
  assert.equal(c.painted.length, n); // nothing to expire, no repaint
  assert.deepEqual(c.sessPanel.last.sessions.map((x) => x.key + ':' + x.state), ['s1:working']);
});

test('api() with a time limit rejects when the fetch never settles (a poller is never left busy)', async () => {
  const s = src.indexOf('\tvar POLL_MS = '), e = src.indexOf('\t// Refresh BOOT.nonce', s);
  assert.ok(s > 0 && e > s, 'api() block found in app.js');
  const ctx = { BOOT: { nonce: 'n' }, AbortController, setTimeout, JSON };
  ctx.window = ctx;
  // a fetch that only ever ends when its signal aborts
  ctx.fetch = (u, o) => new Promise((_, rej) => { if (o.signal) o.signal.addEventListener('abort', () => rej(new Error('aborted'))); });
  vm.runInNewContext(src.slice(s, e) + '\nthis.api = api; this.POLL_MS = POLL_MS;', ctx);
  assert.ok(ctx.POLL_MS >= 1000);
  await assert.rejects(ctx.api('GET', '/x', undefined, false, 20), /aborted/);
});
