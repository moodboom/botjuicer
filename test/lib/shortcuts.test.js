// The SPA registry (journal-app/dashboard/app.js SHORTCUTS) and the server's (lib/shortcuts.js) must list the same ids, labels, groups, defaults.
import test from 'node:test';
import { spaSource } from '../spa-src.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SHORTCUTS, SHORTCUT_FIXED, effectiveKeys, validShortcutKey } from '../../server/lib/shortcuts.js';

const app = spaSource();

test('the SPA SHORTCUTS registry equals the server constant', () => {
  const lit = /var SHORTCUTS = \[([\s\S]*?)\n\t\];/.exec(app)[1];
  const spa = [...lit.matchAll(/\{ id: '(\w+)', label: '([^']*)', group: '(\w+)', def: '([^']*)'/g)].map((m) => ({ id: m[1], label: m[2], group: m[3], def: m[4] }));
  assert.ok(spa.length > 10);
  assert.deepEqual(spa, SHORTCUTS);
});

test('the SPA fixed list equals the server one', () => {
  const lit = /var SHORTCUT_FIXED = \[([\s\S]*?)\];/.exec(app)[1];
  assert.deepEqual([...lit.matchAll(/'([^']+)'/g)].map((m) => m[1]), SHORTCUT_FIXED);
});

test('defaults are valid keys, never fixed, and clash-free; a stored conflicting override falls back to the default', () => {
  for (const a of SHORTCUTS) { assert.ok(validShortcutKey(a.def), a.id); assert.ok(!SHORTCUT_FIXED.includes(a.def), a.id); }
  const eff = effectiveKeys({});
  assert.equal(eff.task_top, 't');
  assert.equal(effectiveKeys({ task_archive: 't' }).task_archive, 'a'); // t is Move to top's
  assert.equal(effectiveKeys({ cal_find: 't' }).cal_find, '/'); // t is Today's (same group)
  assert.equal(effectiveKeys({ task_archive: 'Escape' }).task_archive, 'a');
  assert.equal(effectiveKeys({ cal_find: 'x' }).cal_find, 'x');
});
