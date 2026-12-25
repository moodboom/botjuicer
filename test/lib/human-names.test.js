// lib/humanNames.js: the one-time pass that turns folder-style names into human names (owner 2026-12-22).
import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
const R = await import('../../server/lib/registry.js');
const D = await import('../../server/lib/db.js');
const T = await import('../../server/lib/treePaths.js');
const H = await import('../../server/lib/humanNames.js');
const { growSlug } = await import('../../server/lib/projects.js');
let a;
beforeEach(async () => { await freshDb(); a = await addUser(); });
const title = (id) => D.get('SELECT title FROM posts WHERE id = :id', { id }).title;

test('humanName: words from dashes and underscores, dots kept, and the folder name comes back from it', () => {
  assert.equal(H.humanName('support-desk-chatbot'), 'Support Desk Chatbot');
  assert.equal(H.humanName('example.test'), 'Example.test');
  assert.equal(H.humanName('444-maple'), '444 Maple');
  for (const leaf of ['support-desk-chatbot', 'example.test', '444-maple', 'my-ai-mind', '2025', 'acme-65u8qg-tv']) assert.equal(growSlug(H.humanName(leaf)), leaf);
});

// the data of before: a folder-style title (what a project was titled when its name was derived from the folder), name_depth as it was
const legacy = (e, t, depth = 0) => { D.run('UPDATE posts SET title = :t WHERE id = :id', { t, id: e.id }); D.run('UPDATE task_dir SET name_depth = :d WHERE todo = :id', { d: depth, id: e.id }); return e; };

test('humanizeNames: folder-style names become human, typed names and names with parent folders stay, no folder changes, once per database', () => {
  const plain = legacy(R.upsertEntry(a.id, 'work/support-desk-chatbot', {}), 'support-desk-chatbot');
  const typed = R.upsertEntry(a.id, 'work/ada-example', { display_name: 'Ada Example: The Book of Love' });
  const deep = legacy(R.upsertEntry(a.id, 'finances/taxes/2025', {}), 'taxes/2025', 1);
  T.treeFromPaths(a.id);
  const dir = D.get(`SELECT p.id FROM post_kv k JOIN posts p ON p.id = k.post_id WHERE k.key = '_dir_name' AND p.title = 'Work'`).id;
  const paths = () => JSON.stringify(D.all('SELECT todo, full_path FROM task_dir ORDER BY todo'));
  const before = paths();
  const dry = H.humanizeNames({ dry: true });
  assert.equal(title(plain.id), 'support-desk-chatbot', 'a dry run changes nothing');
  assert.ok(dry.list.some(([was, now]) => was === 'support-desk-chatbot' && now === 'Support Desk Chatbot'));
  const r = H.humanizeNames();
  assert.equal(title(plain.id), 'Support Desk Chatbot');
  assert.equal(title(typed.id), 'Ada Example: The Book of Love');
  assert.equal(title(deep.id), 'taxes/2025');
  assert.deepEqual(r.kept, ['taxes/2025']);
  assert.equal(title(dir), 'Work');
  assert.equal(paths(), before, 'no folder path changed');
  assert.deepEqual(T.treeCheck(a.id).filter((x) => x.problem || x.why).length, 0);
  assert.equal(R.getEntry(a.id, 'work/support-desk-chatbot').display_name, 'Support Desk Chatbot', 'it now counts as a typed name');
  D.run('UPDATE posts SET title = :t WHERE id = :id', { t: 'support-desk-chatbot', id: plain.id });
  assert.equal(H.humanizeNames().renamed, 0, 'the flag: no second pass');
  assert.equal(title(plain.id), 'support-desk-chatbot');
});

test('humanizeParentNames (owner 2026-12-22): a title with parent folders becomes the folder\'s own human name, a typed one stays, nothing moves, once per database even after the first pass ran', () => {
  const taxes = legacy(R.upsertEntry(a.id, 'finances/taxes/2025', {}), 'taxes/2025', 1);
  const app = legacy(R.upsertEntry(a.id, 'field-notes/app', {}), 'field-notes/app', 1);
  const typed = legacy(R.upsertEntry(a.id, 'work/ada-example', {}), 'work/Ada', 1); // typed with a slash before the rule: it is not the folder-derived label (ada-example)
  const dotted = legacy(R.upsertEntry(a.id, 'x/My.Dir', {}), 'x/My.Dir', 1); // "My.Dir" would give another folder (growSlug: my.dir): it is left, and counted
  H.humanizeNames(); // the first pass has run on this database (its flag is set), as on the live one
  T.treeFromPaths(a.id);
  const paths = () => JSON.stringify(D.all('SELECT todo, full_path FROM task_dir ORDER BY todo'));
  const before = paths();
  const dry = H.humanizeParentNames({ dry: true });
  assert.equal(title(taxes.id), 'taxes/2025', 'a dry run changes nothing');
  assert.deepEqual(dry.list.map((x) => x[1]).sort(), ['2025', 'App']);
  const r = H.humanizeParentNames();
  assert.equal(r.renamed, 2);
  assert.deepEqual([title(taxes.id), title(app.id), title(typed.id)], ['2025', 'App', 'work/Ada']);
  assert.deepEqual(r.skipped, ['x/My.Dir']);
  assert.equal(title(dotted.id), 'x/My.Dir');
  assert.equal(paths(), before, 'no folder path changed');
  assert.equal(D.get('SELECT name_depth AS d FROM task_dir WHERE todo = :id', { id: taxes.id }).d, 1, 'the column is left alone');
  D.run('UPDATE posts SET title = :t WHERE id = :id', { t: 'taxes/2025', id: taxes.id });
  assert.equal(H.humanizeParentNames().renamed, 0, 'the flag: no second run');
  assert.equal(title(taxes.id), 'taxes/2025');
  assert.equal(H.humanizeParentNames({ force: true }).renamed, 1, 'force runs it again');
});
