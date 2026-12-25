import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// term-input.js is a classic browser script (inlined into the SPA shell); run it in a bare context.
const ctx = {};
vm.runInNewContext(readFileSync(new URL('../../journal-app/dashboard/term-input.js', import.meta.url), 'utf8'), ctx);
const T = ctx.BPTermInput;

// A fake frame window + textarea, and a model of the shell line the terminal would show.
const rig = () => {
  const handlers = {};
  const win = {
    addEventListener: (t, f) => { (handlers[t] ||= []).push(f); },
    removeEventListener: (t, f) => { handlers[t] = (handlers[t] || []).filter((x) => x !== f); },
  };
  const ta = { value: '' };
  let line = ''; const sent = [];
  const send = (d) => {
    sent.push(d);
    for (const ch of Array.from(d)) {
      if (ch === '\x7f') line = Array.from(line).slice(0, -1).join('');
      else if (ch === '\r') line += '⏎';
      else line += ch;
    }
  };
  const detach = T.attach(win, ta, send);
  // returns true when the event was hidden from xterm
  const fire = (type, props = {}) => {
    let hidden = false;
    const e = { type, target: ta, stopImmediatePropagation: () => { hidden = true; }, ...props };
    for (const f of handlers[type] || []) f(e);
    return hidden;
  };
  // the browser changing the textarea: beforeinput, the change, input
  const edit = (value, opts = {}) => {
    if (!opts.noBefore) fire('beforeinput');
    ta.value = value;
    return fire('input');
  };
  return { ta, sent, fire, edit, detach, handlers, line: () => line };
};

test('diff: backspaces over what differs, then the new tail', () => {
  assert.deepEqual({ ...T.diff('', 'abc') }, { del: 0, ins: 'abc' });
  assert.deepEqual({ ...T.diff('abc', 'ab') }, { del: 1, ins: '' });
  assert.deepEqual({ ...T.diff('the peompt', 'the prompt') }, { del: 5, ins: 'rompt' });
  assert.deepEqual({ ...T.diff('same', 'same') }, { del: 0, ins: '' });
  assert.deepEqual({ ...T.diff('a😀', 'a😁') }, { del: 1, ins: '😁' }); // one backspace per character, pair kept whole
});

test('typing letter by letter sends each letter once', () => {
  const r = rig();
  r.edit('h'); r.edit('he'); r.edit('hey');
  assert.equal(r.line(), 'hey');
  assert.deepEqual(r.sent, ['h', 'e', 'y']);
});

test('autocorrect replacing the word just typed rewrites only that word', () => {
  const r = rig();
  for (const v of ['t', 'te', 'teh', 'the ', 'the p', 'the pe', 'the peo', 'the peom', 'the peomp', 'the peompt']) r.edit(v);
  r.edit('the prompt ');
  assert.equal(r.line(), 'the prompt ');
});

test('a same-length replacement does not resend the whole text', () => {
  const r = rig();
  r.edit('all my sessions became unavailible');
  r.sent.length = 0;
  r.edit('all my sessions became unavailable');
  assert.equal(r.line(), 'all my sessions became unavailable');
  assert.equal(r.sent.join('').length, 8); // 4 backspaces + "able"
});

test('tapping a suggestion over a partly typed word (keys typed through the textarea)', () => {
  const r = rig();
  assert.equal(r.fire('keydown', { key: 'p', keyCode: 80 }), true, 'a text key is hidden from xterm');
  r.edit('p'); r.edit('pr');
  r.edit('prompt ');
  assert.equal(r.line(), 'prompt ');
});

test('a correction to an earlier word retypes the tail', () => {
  const r = rig();
  r.edit('last brav crashed');
  r.edit('last brave crashed');
  assert.equal(r.line(), 'last brave crashed');
});

test('backspace with text in the textarea is ours; on an empty textarea it goes to xterm', () => {
  const r = rig();
  r.edit('ab');
  assert.equal(r.fire('keydown', { key: 'Backspace', keyCode: 8 }), true);
  r.edit('a');
  assert.equal(r.line(), 'a');
  r.edit('');
  assert.equal(r.fire('keydown', { key: 'Backspace', keyCode: 8 }), false);
});

test('Enter, arrows and Ctrl chords go to xterm and start the textarea over', () => {
  const r = rig();
  r.edit('ls');
  assert.equal(r.fire('keydown', { key: 'Enter', keyCode: 13 }), false);
  assert.equal(r.ta.value, '');
  r.edit('p');
  assert.equal(r.line(), 'lsp'); // the model: Enter itself was sent by xterm, not by us; nothing was deleted
  assert.equal(r.fire('keydown', { key: 'u', keyCode: 85, ctrlKey: true }), false);
  assert.equal(r.fire('keydown', { key: 'ArrowUp', keyCode: 38 }), false);
});

test('a keyboard that sends Enter as text: the line is sent with one carriage return', () => {
  const r = rig();
  r.edit('ls');
  r.edit('ls\n');
  assert.equal(r.line(), 'ls⏎');
  assert.equal(r.ta.value, '');
});

test('the textarea emptied behind our back (xterm clears it) costs no backspaces', () => {
  const r = rig();
  r.edit('hello ');
  r.ta.value = '';
  r.edit('w');
  assert.equal(r.line(), 'hello w');
});

test('without beforeinput the last handled text is the baseline', () => {
  const r = rig();
  r.edit('ab', { noBefore: true }); r.edit('abc', { noBefore: true });
  assert.equal(r.line(), 'abc');
});

test('composition and IME keydowns never reach xterm', () => {
  const r = rig();
  assert.equal(r.fire('keydown', { key: 'Unidentified', keyCode: 229 }), true);
  assert.equal(r.fire('compositionstart'), true);
  r.edit('n'); r.edit('ni');
  assert.equal(r.fire('compositionend'), true);
  assert.equal(r.line(), 'ni');
});

test('events for other elements are left alone, and detach removes every listener', () => {
  const r = rig();
  let hidden = false;
  for (const f of r.handlers.input) f({ type: 'input', target: {}, stopImmediatePropagation: () => { hidden = true; } });
  assert.equal(hidden, false);
  r.detach();
  assert.equal(Object.values(r.handlers).flat().length, 0);
});
