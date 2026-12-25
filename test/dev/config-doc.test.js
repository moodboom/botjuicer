// dev/app.env.example is the one reference of the settings: it must mention every MAM_* name the code reads, set nothing (the
// compose files load it as an env file), and docs/configuration.md (generated from it, committed) must be up to date.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const { parse, render, missing, names, namesRead, TEMPLATE, DOC } = await import('../../dev/make-config-doc.mjs');
const read = (f) => readFileSync(new URL('../../' + f, import.meta.url), 'utf8');

test('the settings template mentions every MAM_* name that server/ and sandbox/bin read', () => {
  assert.ok(namesRead().size > 150, 'the walk found the code');
  assert.deepEqual(missing().map(([n, f]) => `${n} (${f})`), [], `add them to ${TEMPLATE} (a setting line in the section they belong to), then run node dev/make-config-doc.mjs`);
});

test('the settings template sets nothing and every setting has one line, a section and a text', () => {
  const text = read(TEMPLATE), t = parse(text);
  assert.deepEqual(text.split('\n').filter((l) => l.trim() && !l.startsWith('#')), [], 'every line is a comment');
  const all = t.sections.flatMap((s) => s.settings.map((v) => v.name));
  assert.deepEqual(all.filter((n, i) => all.indexOf(n) !== i), [], 'no setting twice');
  assert.deepEqual(t.sections.flatMap((s) => s.settings).filter((v) => !v.text).map((v) => v.name), [], 'every setting says what it does');
  assert.deepEqual(t.sections.filter((s) => !s.settings.length).map((s) => s.title), [], 'no empty section');
  // a MAM_* name the template mentions without a setting line of its own is a compose .env name or a family: each is explained in a text
  assert.ok(all.length >= 190 && names(text).size >= all.length - 1);
});

test('docs/configuration.md is up to date with the template', () => {
  assert.equal(read(DOC), render(), 'stale: run node dev/make-config-doc.mjs');
});
