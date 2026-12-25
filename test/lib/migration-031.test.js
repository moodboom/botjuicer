// Migration 031 drops the `projects` table. Each test starts from a database file at the schema BEFORE
// it (every migration up to 030 applied by hand, 031 held back) with rows in `projects`, as both live sites were on the day of the clean-up.
import { addUser, client, dir, makeApp, sessionFor } from '../helpers.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
process.env.MAM_RUNTIME = 'docker';
const db = await import('../../server/lib/db.js');
const R = await import('../../server/lib/registry.js');
const P = await import('../../server/lib/posts.js');
const MIG = resolve(import.meta.dirname, '../../server/db/migrations');
const M031 = '031_drop_projects.sql';
const BP = '/api/bp/v1';

// A database file as the release before left it: every core migration but 031, recorded. hold = 031 is recorded as applied too, so
// openDb() leaves the old schema alone until release() takes the record away.
function before031(name, { hold = false } = {}) {
  const file = join(dir, name), raw = new DatabaseSync(file);
  raw.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  for (const f of readdirSync(MIG).filter((x) => /^\d+_.*\.sql$/.test(x)).sort()) {
    if (f >= M031) continue;
    raw.exec(readFileSync(join(MIG, f), 'utf8'));
    raw.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, 1)').run(f);
  }
  if (hold) raw.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, 1)').run(M031);
  raw.close();
  return file;
}
const release = (file) => { const raw = new DatabaseSync(file); raw.prepare('DELETE FROM schema_migrations WHERE name = ?').run(M031); raw.close(); };
const hasProjects = () => db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'projects'").length === 1;
const oldRow = (uid, fp, f = {}) => db.run(`INSERT INTO projects (user_id, full_path, remote, name_depth, display_name, show_hidden, machines, seat2, email, created_at, updated_at)
  VALUES (:uid, :fp, :remote, :depth, :dn, :hidden, '', :seat2, :email, 1, 1)`, { uid, fp, remote: f.remote || '', depth: f.depth || 0, dn: f.dn || '', hidden: f.hidden ? 1 : 0, seat2: f.seat2 ? 1 : 0, email: f.email ? 1 : 0 });
let app;
after(async () => { if (app) await app.close(); db.closeDb(); });

test('031: the project list, a project\'s settings and a task with a folder read the same before and after; the table is gone, task_dir is untouched', async () => {
  const file = before031('mig031.sqlite', { hold: true });
  db.openDb(file);
  assert.ok(hasProjects());
  const a = await addUser(), b = await addUser();
  const { setTier } = await import('../../server/lib/tiers.js');
  setTier(a.id, 'unlimited'); setTier(b.id, 'unlimited');
  // the converted state: each project is a task with a task_dir row, and its old `projects` row is still there
  const one = R.upsertEntry(a.id, 'grp/app', { remote: 'git@github.com:grp/app.git', show_hidden: true, email: true, name_depth: 1 });
  R.upsertEntry(a.id, 'grp/app', { display_name: 'App!' });
  const sub = R.upsertEntry(a.id, 'grp/app/docs', {});
  const solo = R.upsertEntry(a.id, 'solo', {});
  const other = R.upsertEntry(b.id, 'solo', { remote: 'git@github.com:b/solo.git' });
  const step = P.createPost(a.id, 'todo', { status: 'publish', title: 'a step of the app', parent: one.id });
  oldRow(a.id, 'grp/app', { remote: 'git@github.com:grp/app.git', hidden: true, email: true, depth: 1, dn: 'The App' });
  oldRow(a.id, 'grp/app/docs'); oldRow(a.id, 'solo'); oldRow(b.id, 'solo', { remote: 'git@github.com:b/solo.git' });
  oldRow(a.id, 'grp/renamed-since', { dn: 'Old name' }); // a project renamed after the conversion: its old row has no task_dir of that path
  oldRow(b.id, 'removed-since'); // and one the member removed
  db.setSiteKv('tree_from_paths_done', true); // the converting release set it at its first start
  app = await makeApp();
  const ca = client(app, await sessionFor(a)), cb = client(app, await sessionFor(b));
  const read = async () => {
    const out = {};
    for (const [k, c, url] of [
      ['tree a', ca, `${BP}/projects/tree`], ['tree b', cb, `${BP}/projects/tree`],
      ['settings grp/app', ca, `${BP}/projects/settings?project=grp/app`], ['settings docs', ca, `${BP}/projects/settings?project=grp/app/docs`],
      ['settings solo of b', cb, `${BP}/projects/settings?project=solo`],
      ['task with a folder', ca, `${BP}/todo/${one.id}/well`], ['its steps', ca, `${BP}/todo/${one.id}/steps`], ['the step', ca, `${BP}/todo/${step.id}/well`],
      ['nested task', ca, `${BP}/todo/${sub.id}/well`], ['all tasks', ca, `${BP}/todo/tree?filter=files`],
    ]) {
      const r = await c('GET', url);
      assert.equal(r.status, 200, `${k}: ${r.text.slice(0, 200)}`);
      out[k] = r.body;
    }
    out.task_dir = db.all('SELECT * FROM task_dir ORDER BY todo');
    out.entries = [R.getEntry(a.id, 'grp/app'), R.getEntry(a.id, 'grp/app/docs'), R.getEntry(a.id, 'solo'), R.getEntry(b.id, 'solo')];
    return out;
  };
  const was = await read();
  // the readings hold what the test set up (so "the same" below is not "equally empty")
  assert.equal(was.task_dir.length, 4);
  assert.deepEqual([was['settings grp/app'].registered, was['settings grp/app'].remote, was['settings grp/app'].title, was['settings grp/app'].name_depth, was['settings grp/app'].show_hidden, was['settings grp/app'].email],
    [true, 'git@github.com:grp/app.git', 'App!', 1, true, true]);
  assert.equal(was['task with a folder'].todo.folder, 'grp/app');
  assert.ok(JSON.stringify(was['tree a']).includes('grp/app/docs') && JSON.stringify(was['tree a']).includes('"solo"'));
  assert.ok(JSON.stringify(was['its steps']).includes('a step of the app'));
  assert.deepEqual(was.entries.map((e) => e.id), [one.id, sub.id, solo.id, other.id]);

  db.closeDb(); release(file); db.openDb(file); // the roll: the new release opens the same file and migrates it
  assert.equal(hasProjects(), false);
  assert.equal(db.all('SELECT name FROM schema_migrations WHERE name = :n', { n: M031 }).length, 1);
  assert.equal(db.all("SELECT name FROM sqlite_master WHERE name = '_drop_projects_guard'").length, 0);
  assert.deepEqual(await read(), was);
  // and the registry still writes: a change of a setting, a new project, a removal
  assert.equal(R.upsertEntry(a.id, 'solo', { show_hidden: true }).show_hidden, true);
  assert.ok(R.upsertEntry(a.id, 'fresh', {}).id > 0);
  assert.equal(R.deleteEntry(a.id, 'fresh'), true);
});

test('031 refuses a database whose projects were never converted: nothing is dropped, the server does not start on it', () => {
  db.closeDb();
  const file = before031('mig031-unconverted.sqlite', { hold: true });
  db.openDb(file);
  const u = db.run("INSERT INTO users (login, email, pass_hash, created_at) VALUES ('old', 'old@x.test', 'x', 1)").id;
  oldRow(u, 'grp/never-converted', { remote: 'git@github.com:grp/n.git' });
  db.closeDb(); release(file);
  assert.throws(() => db.openDb(file), /migration 031_drop_projects\.sql failed: .*never converted to tasks/);
  assert.ok(hasProjects());
  assert.equal(db.all('SELECT full_path, remote FROM projects')[0].remote, 'git@github.com:grp/n.git');
  assert.equal(db.all('SELECT name FROM schema_migrations WHERE name = :n', { n: M031 }).length, 0);
  assert.equal(db.all("SELECT name FROM sqlite_master WHERE name = '_drop_projects_guard'").length, 0); // rolled back whole
  db.closeDb();
});

test('031 on a database without the flag whose rows all have their task_dir (converted by an early build), and on an empty table', () => {
  let file = before031('mig031-early.sqlite', { hold: true });
  db.openDb(file);
  const u = db.run("INSERT INTO users (login, email, pass_hash, created_at) VALUES ('early', 'early@x.test', 'x', 1)").id;
  R.upsertEntry(u, 'solo', {});
  oldRow(u, 'solo');
  db.closeDb(); release(file); db.openDb(file);
  assert.equal(hasProjects(), false);
  assert.equal(db.all('SELECT full_path FROM task_dir')[0].full_path, 'solo');
  db.closeDb();
  file = before031('mig031-empty.sqlite');
  db.openDb(file); // a fresh install: 004 creates the table, 031 drops it
  assert.equal(hasProjects(), false);
  db.closeDb();
});
