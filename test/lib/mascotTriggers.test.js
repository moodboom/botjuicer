import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// mascot-triggers.js is a classic browser script (inlined into the SPA shell); run it in a bare context.
const ctx = {};
vm.runInNewContext(readFileSync(new URL('../../journal-app/dashboard/mascot-triggers.js', import.meta.url), 'utf8'), ctx);
const rig = (states) => {
  const calls = [], timers = new Map(); let n = 0;
  const t = ctx.BPMascotTriggers.create({
    set: (s) => calls.push(s), states, beats: { aha: 1400, oops: 1200 },
    setTimeout: (fn, ms) => { timers.set(++n, { fn, ms }); return n; }, clearTimeout: (id) => timers.delete(id),
  });
  const fire = () => { const [[id, { fn }]] = timers; timers.delete(id); fn(); };
  return { t, calls, timers, fire };
};

test('a streamed turn: thinking -> aha (beat) -> writing -> idle', () => {
  const { t, calls, timers, fire } = rig();
  t.start(1); t.delta(1);
  assert.deepEqual(calls, ['thinking', 'aha']);
  assert.equal([...timers.values()][0].ms, 1400);
  t.delta(1); fire();
  assert.deepEqual(calls, ['thinking', 'aha', 'writing']);
  t.done(1);
  assert.deepEqual(calls, ['thinking', 'aha', 'writing', 'idle']);
});

test('done during the aha beat waits for the beat, then idle', () => {
  const { t, calls, fire } = rig();
  t.start(1); t.delta(1); t.done(1);
  assert.deepEqual(calls, ['thinking', 'aha']);
  fire();
  assert.deepEqual(calls, ['thinking', 'aha', 'idle']);
});

test('a reply that arrives whole (no delta) still gets its aha', () => {
  const { t, calls, fire } = rig();
  t.start(1); t.done(1); fire();
  assert.deepEqual(calls, ['thinking', 'aha', 'idle']);
});

test('fail plays oops for its beat length, then the base state', () => {
  const { t, calls, timers, fire } = rig();
  t.start(1); t.fail(1);
  assert.equal([...timers.values()][0].ms, 1200);
  fire();
  assert.deepEqual(calls, ['thinking', 'oops', 'idle']);
});

test('a new question cuts a running beat short (the latest event wins)', () => {
  const { t, calls, timers } = rig();
  t.start(1); t.delta(1); t.start(2);
  assert.equal(timers.size, 0);
  assert.deepEqual(calls, ['thinking', 'aha', 'writing']); // turn 1 still streaming outranks turn 2 thinking
  t.done(1);
  assert.deepEqual(calls.at(-1), 'thinking');
});

test('several turns in flight: busy until the last one settles; set() only fires on a change', () => {
  const { t, calls, fire } = rig();
  t.start(1); t.start(2);
  assert.deepEqual(calls, ['thinking']);
  t.delta(1); fire(); t.done(1);
  assert.deepEqual(calls, ['thinking', 'aha', 'writing', 'thinking']);
  t.delta(2); fire(); t.done(2);
  assert.deepEqual(calls.slice(4), ['aha', 'writing', 'idle']);
  assert.equal(t.state(), 'idle');
});

test('events for unknown turns are harmless; destroy clears the beat timer', () => {
  const { t, calls, timers } = rig();
  t.delta(9); t.done(9);
  assert.deepEqual(calls, []);
  t.fail(9);
  assert.deepEqual(calls, ['oops']);
  t.destroy();
  assert.equal(timers.size, 0);
});

test('a rig that still lists talk (not writing) gets talk while the answer streams', () => {
  const { t, calls, fire } = rig(['idle', 'thinking', 'aha', 'talk', 'oops']);
  t.start(1); t.delta(1); fire();
  assert.deepEqual(calls, ['thinking', 'aha', 'talk']);
});

// Idle loops: a rig that lists gum + asleep, with an injected random.
const loopRig = (states, r = 0) => {
  const calls = [], timers = new Map(); let n = 0;
  const t = ctx.BPMascotTriggers.create({
    set: (s) => calls.push(s), states, beats: { aha: 1400, oops: 1200, gum: 6000 }, random: () => r,
    setTimeout: (fn, ms) => { timers.set(++n, { fn, ms }); return n; }, clearTimeout: (id) => timers.delete(id),
  });
  const fire = () => { const [[id, { fn }]] = timers; timers.delete(id); fn(); };
  return { t, calls, timers, fire };
};
const ALL = ['idle', 'thinking', 'aha', 'writing', 'oops', 'gum', 'asleep'];

test('idle loops: none armed when the rig lacks gum/solitaire/asleep', () => {
  const { timers } = loopRig(['idle', 'thinking', 'aha', 'writing', 'oops']);
  assert.equal(timers.size, 0);
});

// timers by delay (the loop and sleep clocks run side by side)
const byMs = (timers, ms) => [...timers].find(([, v]) => v.ms === ms);
const fireMs = (timers, ms) => { const [id, v] = byMs(timers, ms); timers.delete(id); v.fn(); };

test('idle loops: armed at create after 4-10 min; gum plays three cycles, then re-arms', () => {
  const { calls, timers } = loopRig(ALL, 0);
  assert.ok(byMs(timers, 4 * 60000));
  assert.ok(byMs(timers, 5 * 60000)); // the doze clock
  fireMs(timers, 4 * 60000);
  assert.deepEqual(calls, ['gum']);
  fireMs(timers, 3 * 6000);
  assert.deepEqual(calls, ['gum', 'idle']);
  assert.ok(byMs(timers, 4 * 60000)); // the next loop waits again
});

test('idle loops: asleep is never a random pick (gum/solitaire only)', () => {
  const { calls, timers } = loopRig([...ALL, 'solitaire'], 0.99);
  assert.ok(byMs(timers, (4 + 0.99 * 6) * 60000));
  fireMs(timers, (4 + 0.99 * 6) * 60000);
  assert.deepEqual(calls, ['solitaire']);
  assert.ok(byMs(timers, 30000));
});

test('dozing: after 5 min of quiet, asleep 5 s / idle 15 s round and round, no loops; activity() or a chat turn ends it', () => {
  const { t, calls, timers } = loopRig(ALL, 0);
  fireMs(timers, 5 * 60000);
  assert.deepEqual(calls, ['asleep']);
  fireMs(timers, 5000);
  assert.deepEqual(calls, ['asleep', 'idle']);
  assert.ok(!byMs(timers, 4 * 60000)); // no gum/solitaire while dozing
  fireMs(timers, 15000);
  fireMs(timers, 5000);
  assert.deepEqual(calls, ['asleep', 'idle', 'asleep', 'idle']);
  fireMs(timers, 15000); // asleep again
  t.activity();
  assert.deepEqual(calls.slice(-2), ['asleep', 'idle']);
  assert.ok(byMs(timers, 5 * 60000)); // the clock restarts
  assert.ok(!byMs(timers, 15000) && !byMs(timers, 5000)); // the doze timer is gone
  fireMs(timers, 5 * 60000);
  t.start(1);
  assert.deepEqual(calls.slice(-2), ['asleep', 'thinking']);
  assert.ok(!byMs(timers, 5 * 60000) && !byMs(timers, 5000)); // no dozing mid-turn
  t.done(1); fireMs(timers, 1400); // aha beat ends
  assert.deepEqual(calls.slice(-2), ['aha', 'idle']);
  assert.ok(byMs(timers, 5 * 60000));
});

test('dozing: an idle stretch sometimes ends in gum/solitaire instead of the nap, then the round resumes', () => {
  const { calls, timers } = loopRig([...ALL, 'solitaire'], 0.99); // 0.99 >= 1 - 1/4: mix; pick floor(0.99*2) = solitaire
  fireMs(timers, 5 * 60000);
  fireMs(timers, 5000); // asleep -> idle
  assert.deepEqual(calls, ['asleep', 'idle']);
  fireMs(timers, 15000); // idle stretch ends in a loop
  assert.deepEqual(calls, ['asleep', 'idle', 'solitaire']);
  const loopTimers = [...timers.values()].filter((v) => v.ms === 30000);
  assert.equal(loopTimers.length, 2); // the beat and the round's resume
  fireMs(timers, 30000); fireMs(timers, 30000);
  assert.deepEqual(calls, ['asleep', 'idle', 'solitaire', 'idle']);
  assert.ok(byMs(timers, 15000)); // idle 15 s, then the round goes on
});

test('dozing: activity() restarts the clock without changing an awake state', () => {
  const { t, calls, timers } = loopRig(ALL, 0);
  const before = byMs(timers, 5 * 60000)[0];
  t.activity();
  assert.deepEqual(calls, []);
  assert.notEqual(byMs(timers, 5 * 60000)[0], before);
});

test('dozing: only asleep listed -> no loops, just the doze clock', () => {
  const { calls, timers } = loopRig(['idle', 'thinking', 'aha', 'writing', 'oops', 'asleep'], 0);
  assert.equal(timers.size, 1);
  fireMs(timers, 5 * 60000);
  assert.deepEqual(calls, ['asleep']);
});

test('idleLoop (lab): plays a named loop now, ignores a missing one and an in-flight turn', () => {
  const { t, calls } = loopRig(ALL, 0);
  t.idleLoop('asleep');
  assert.deepEqual(calls, ['asleep']);
  t.start(1); t.idleLoop('gum');
  assert.deepEqual(calls, ['asleep', 'thinking']);
  const r = loopRig(['idle', 'gum'], 0);
  r.t.idleLoop('asleep');
  assert.deepEqual(r.calls, []);
  assert.deepEqual([...r.t.loops()], ['gum']); // copy: the vm realm's Array differs
});

test('idleWait shortens the idle wait (lab fast mode)', () => {
  const calls = [], timers = [];
  ctx.BPMascotTriggers.create({ set: (s) => calls.push(s), states: ALL, beats: {}, random: () => 0.5, idleWait: [5000, 15000],
    setTimeout: (fn, ms) => { timers.push(ms); return timers.length; }, clearTimeout: () => {} });
  assert.deepEqual(timers, [10000, 300000]); // the loop wait, then the (default) doze clock
});

// Asking: a reply that ends with a question to the member.
const askRig = (states = [...ALL, 'asking']) => loopRig(states.filter((s) => s !== 'gum' && s !== 'asleep'), 0);

test('asksForInput: the last line ends in a question mark (markdown, quotes, emoji stripped)', () => {
  const f = ctx.BPMascotTriggers.asksForInput;
  assert.equal(f('Done. Which project should it go under?'), true);
  assert.equal(f('Here is the list.\n\n**Want me to file it?**  \n'), true);
  assert.equal(f('Shall I? 🙂'), true);
  assert.equal(f('Should I add it to "Groceries"?"'), true);
  assert.equal(f('Why? Because it is due.\nAll set.'), false);
  assert.equal(f(''), false);
  assert.equal(f(undefined), false);
});

test('asking: a question reply holds asking after its aha, until the member types', () => {
  const { t, calls, timers, fire } = askRig();
  t.start(1); t.delta(1); fire(); // aha -> writing
  t.done(1, 'Which one should I pick?');
  assert.deepEqual(calls, ['thinking', 'aha', 'writing', 'asking']);
  t.answered();
  assert.deepEqual(calls.at(-1), 'idle');
  assert.equal(timers.size, 0);
});

test('asking: a whole reply plays aha first; a new send ends it; it times out after askHold', () => {
  const { t, calls, timers } = askRig();
  const fireMs = (ms) => { const [id, { fn }] = [...timers].find(([, v]) => v.ms === ms); timers.delete(id); fn(); };
  t.start(1); t.done(1, 'Ok?');
  assert.deepEqual(calls, ['thinking', 'aha']);
  fireMs(1400); // the aha beat ends
  assert.deepEqual(calls.at(-1), 'asking');
  t.start(2);
  assert.deepEqual(calls.at(-1), 'thinking');
  t.done(2, 'Next?'); fireMs(1400);
  assert.deepEqual(calls.at(-1), 'asking');
  fireMs(180000); // nobody answered
  assert.deepEqual(calls.at(-1), 'idle');
});

test('asking: ignored when the rig lacks the state, or the reply is not a question', () => {
  const a = askRig(['idle', 'thinking', 'aha', 'writing', 'oops']);
  a.t.start(1); a.t.done(1, 'Ok?'); a.fire();
  assert.deepEqual(a.calls, ['thinking', 'aha', 'idle']);
  const b = askRig();
  b.t.start(1); b.t.done(1, 'Done.'); b.fire();
  assert.deepEqual(b.calls, ['thinking', 'aha', 'idle']);
});

test('terminal asking: a second source of asking, no timeout, answered() leaves it, chat states outrank it, idle loops stay quiet', () => {
  const { t, calls, timers } = askRig();
  t.terminal(true);
  assert.deepEqual(calls, ['asking']);
  assert.equal(timers.size, 0); // no asking timeout, no idle loop armed
  t.answered();
  assert.equal(t.state(), 'asking');
  t.idleLoop('gum');
  assert.equal(t.state(), 'asking');
  t.start(1);
  assert.equal(t.state(), 'thinking'); // chat start cuts the chat ask, not the terminal's
  t.done(1, 'Done.');
  const [[id, v]] = [...timers].filter(([, x]) => x.ms === 1400); timers.delete(id); v.fn();
  assert.equal(t.state(), 'asking');
  t.terminal(false);
  assert.equal(t.state(), 'idle');
  t.terminal(false);
  assert.equal(calls.at(-1), 'idle');
});

test('terminal asking: ignored when the rig lacks asking', () => {
  const a = askRig(['idle', 'thinking', 'aha', 'writing', 'oops']);
  a.t.terminal(true);
  assert.deepEqual(a.calls, []);
});

test('idle loops: solitaire and gum at even odds; solitaire is held 30 s', () => {
  const { calls, timers } = loopRig([...ALL, 'solitaire'], 0.5); // 0.5*2 = 1 -> gum[0,1) solitaire[1,2)
  fireMs(timers, 7 * 60000);
  assert.deepEqual(calls, ['solitaire']);
  assert.ok(byMs(timers, 30000));
});

test('greet (page load): the wave beat when the rig has it; nothing otherwise or mid-turn', () => {
  const calls = [], timers = new Map(); let n = 0;
  const t = ctx.BPMascotTriggers.create({ set: (s) => calls.push(s), states: ['idle', 'thinking', 'wave'], beats: { wave: 2200 },
    setTimeout: (fn, ms) => { timers.set(++n, { fn, ms }); return n; }, clearTimeout: (id) => timers.delete(id) });
  t.greet();
  assert.deepEqual(calls, ['wave']);
  assert.equal([...timers.values()][0].ms, 2200);
  const r = rig(); r.t.greet();
  assert.deepEqual(r.calls, []);
  const m = rig(['idle', 'thinking', 'wave']); m.t.start(1); m.t.greet();
  assert.deepEqual(m.calls, ['thinking']);
});
