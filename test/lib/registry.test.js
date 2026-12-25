// W4: the project registry - CRUD, tenancy, the list union, remote validation (strict) and the clone URL precedence.
import { addUser, freshDb, mockFetch } from '../helpers.js';
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
Object.assign(process.env, { MAM_GITHUB_CLIENT_ID: 'cid', MAM_GITHUB_CLIENT_SECRET: 'csecret', MAM_GITHUB_API: 'http://gh.test', MAM_GITHUB_OAUTH: 'http://oauth.test' });
const db = await freshDb();
const R = await import('../../server/lib/registry.js');
const Pj = await import('../../server/lib/projects.js');
const G = await import('../../server/lib/github.js');
const { seal } = await import('../../server/lib/seal.js');
let a, b;
beforeEach(async () => { await freshDb(); a = await addUser(); b = await addUser(); G.dropRepoCache(a.id); });
afterEach(() => mock.restoreAll());

test('the name of a project is its task\'s title: a new folder is titled humanName(leaf), no parent folders in it, name_depth is ignored; projectLabel is only the legacy label', () => {
  assert.deepEqual(['a/b/c', 'a/b/c', 'a/b/c', 'a/b/c', 'solo', '', 'x/y'].map((p, i) => R.projectLabel(p, [0, 1, 2, 9, 3, 1, undefined][i])), ['c', 'b/c', 'a/b/c', 'a/b/c', 'solo', '', 'y']);
  assert.equal(R.labelFor(a.id, 'grp/proj'), 'proj'); // not a project at all: the path's last folder, as given
  R.upsertEntry(a.id, 'grp/proj', { name_depth: 1 });
  assert.deepEqual([R.labelFor(a.id, 'grp/proj'), R.getEntry(a.id, 'grp/proj').name_depth, R.registryProject(R.getEntry(a.id, 'grp/proj')).name], ['Grp/Proj', 1, 'Grp/Proj']); // a display setting (owner 2026-12-23): the title stays 'Proj'
  assert.equal(db.get('SELECT name_depth AS d FROM task_dir').d, 1);
  R.upsertEntry(a.id, 'grp/proj', { name_depth: 0 });
  R.upsertEntry(a.id, 'grp/proj', { display_name: 'PROJ!' }); // a name that gives the same folder
  assert.equal(R.labelFor(a.id, 'grp/proj'), 'PROJ!');
});

test('validRemote accepts GitHub, scp-style absolute ssh remotes and ssh:// URLs', () => {
  for (const r of ['alpha:/srv/git/x/y.git', 'git@alpha:/srv/git/the-workshop/website.git', 'm@10.0.0.5:/srv/git/a/b', 'ssh://git@alpha/srv/git/a/b.git', 'ssh://alpha:2222/srv/git/a.git',
    'git@github.com:o/r.git', 'https://github.com/o/r', 'https://github.com/o/r.git']) assert.equal(R.validRemote(r), true, r);
});

test('validRemote refuses option injection, transports, spaces, local paths and traversal', () => {
  const bad = ['', '-oProxyCommand=touch /tmp/x', '-oProxyCommand=x:/y', 'ext::sh -c touch% /tmp/x', 'ext::ssh://x/y', 'file:///etc/passwd', 'file:/srv/git/x.git', '/srv/git/x.git', './x.git', '../x.git', 'x.git',
    'alpha:/srv/git/x y.git', 'alpha:/srv/git/x;id', 'alpha:/srv/git/$(id)', 'alpha:/srv/git/../../etc', 'host:-oX/path.git', 'ssh://-oProxyCommand=x/y', 'ssh://host', 'ssh://host/a b',
    'http://alpha/x.git', 'https://user:pw@evil.com/x/y.git', 'git://alpha/x.git', 'ssh:/srv/x', 'alpha:/srv/x\nboom', '@host:/x', 'user@:/x', 'a'.repeat(301), null, undefined, 5];
  for (const r of bad) assert.equal(R.validRemote(r), false, JSON.stringify(r));
  // any git host is accepted (owner 2026-11-11): scp-style with a relative path, https without userinfo
  for (const r of ['git@gitlab.com:group/sub/repo.git', 'host:relative/path.git', 'https://gitlab.example.com/group/repo.git', 'https://git.corp.example:8443/team/repo']) assert.equal(R.validRemote(r), true, r);
});

test('registry CRUD: upsert creates, updates only the given fields, delete reports presence', () => {
  const e = R.upsertEntry(a.id, 'grp/proj', { remote: 'alpha:/srv/git/grp/proj.git' });
  assert.deepEqual([e.full_path, e.remote, e.display_name], ['grp/proj', 'alpha:/srv/git/grp/proj.git', 'Proj']);
  const c = R.upsertEntry(a.id, 'grp/proj', { show_hidden: true });
  assert.deepEqual([c.remote, c.show_hidden, c.id], ['alpha:/srv/git/grp/proj.git', true, e.id]);
  const r = R.upsertEntry(a.id, 'grp/proj', { remote: '' });
  assert.deepEqual([r.remote, r.show_hidden], ['', true]);
  assert.equal('context' in r, false); // the member-edited context column is gone (migration 007)
  assert.equal(R.listRegistry(a.id).length, 1);
  assert.equal(R.deleteEntry(a.id, 'grp/proj'), true);
  assert.equal(R.deleteEntry(a.id, 'grp/proj'), false);
  assert.equal(R.getEntry(a.id, 'grp/proj'), null);
});

test('tenancy: one member never reads, lists, updates or deletes another member\'s entry', () => {
  R.upsertEntry(a.id, 'grp/proj', { show_hidden: true, remote: 'alpha:/srv/git/grp/proj.git' });
  assert.equal(R.getEntry(b.id, 'grp/proj'), null);
  assert.deepEqual(R.listRegistry(b.id), []);
  assert.equal(R.registryRemote(b.id, 'grp/proj'), '');
  assert.equal(R.deleteEntry(b.id, 'grp/proj'), false);
  R.upsertEntry(b.id, 'grp/proj', { display_name: 'B\'s' }); // the same full_path is a separate row for B
  assert.equal(R.getEntry(a.id, 'grp/proj').display_name, 'Proj');
  assert.equal(R.getEntry(b.id, 'grp/proj').display_name, 'B\'s');
  assert.equal(db.all('SELECT * FROM task_dir').length, 2);
});

test('deleting a user cascades to their registry rows', () => {
  R.upsertEntry(a.id, 'grp/proj', {});
  db.run('DELETE FROM users WHERE id = :id', { id: a.id });
  assert.equal(db.all('SELECT * FROM task_dir').length, 0);
});

test('unionProjects: registry UNION GitHub, deduped by full path, GitHub entry kept and the registry remote wins', () => {
  const gh = [{ id: 11, name: 'notes', path: 'notes', full_name: 'octoalice/notes', ssh_url: 'git@github.com:octoalice/notes.git', archived: false }, { id: 12, name: 'tools', path: 'acme/tools', full_name: 'acme/tools', ssh_url: 'x', archived: false }];
  R.upsertEntry(a.id, 'notes', { remote: 'alpha:/srv/git/octoalice/notes.git' }); // same project as GitHub's
  R.upsertEntry(a.id, 'the-workshop/website', {});                                // registry only
  R.upsertEntry(b.id, 'b-only/thing', {});                                            // another member's: never listed for a
  const out = R.unionProjects(a.id, gh);
  assert.deepEqual(out.map((p) => p.path), ['notes', 'acme/tools', 'the-workshop/website']);
  assert.equal(out[0].id, 11); assert.equal(out[0].remote, 'alpha:/srv/git/octoalice/notes.git'); assert.equal(out[0].registry, true);
  assert.equal(out[1].registry, undefined);
  assert.ok(out[2].id < 0 && out[2].registry && out[2].name === 'Website'); // negative id: cannot collide with a GitHub repo id
  assert.deepEqual(R.unionProjects(a.id, []).map((p) => p.path), ['notes', 'the-workshop/website']);
});

test('seedRegistry upserts valid entries into one member, skips bad ones with a reason, dry-run writes nothing', () => {
  const list = [
    { full_path: 'x/website', remote: 'alpha:/srv/git/x/website.git', context: '- LIVE: somewhere' },
    { full_path: '../escape', remote: '' },
    { full_path: 'y/app', remote: '-oProxyCommand=evil:/x' },
  ];
  assert.deepEqual(R.seedRegistry(a.id, list, { dryRun: true }), { ok: 1, total: 3, skipped: ['../escape: bad full_path', 'y/app: bad remote'] });
  assert.equal(R.listRegistry(a.id).length, 0);
  assert.equal(R.seedRegistry(a.id, list).ok, 1);
  assert.equal(R.seedRegistry(a.id, list).ok, 1); // idempotent
  assert.deepEqual(R.listRegistry(a.id).map((e) => [e.full_path, e.remote]), [['x/website', 'alpha:/srv/git/x/website.git']]); // the JSON's `context` is ignored
  assert.equal(R.listRegistry(b.id).length, 0);
  assert.throws(() => R.seedRegistry(a.id, { nope: 1 }), /array/);
});

test('resolveProject: a sub-folder path belongs to the longest registered ancestor; unregistered paths stay as they are', () => {
  R.upsertEntry(a.id, 'grp/proj', {}); R.upsertEntry(a.id, 'grp/proj/sub', {});
  assert.equal(R.resolveProject(a.id, 'grp/proj/sub/deep/er'), 'grp/proj/sub');
  assert.equal(R.resolveProject(a.id, 'grp/proj/other'), 'grp/proj');
  assert.equal(R.resolveProject(a.id, 'grp/proj'), 'grp/proj');
  assert.equal(R.resolveProject(a.id, 'grp/projx'), 'grp/projx'); // a sibling with the same prefix is NOT inside grp/proj
  assert.equal(R.resolveProject(a.id, 'elsewhere/x'), 'elsewhere/x');
  assert.equal(R.resolveProject(b.id, 'grp/proj/sub'), 'grp/proj/sub'); // another member's registry does not apply
  assert.equal(R.resolveProject(a.id, ''), '');
});

test('contextMarkdown: the generated .mam/context.md - display name, path + clone dir, remote, the authoritative-repo rule; no member text', () => {
  R.upsertEntry(a.id, 'grp/proj', { remote: 'alpha:/srv/git/grp/proj.git' });
  const md = R.contextMarkdown(a.id, 'grp/proj'), lines = md.split('\n');
  assert.equal(lines[0], '# Proj');
  assert.match(lines[1], /^- Project: `grp\/proj` - this clone: `\/.*\/grp\/proj` \(your my AI mind sandbox\)$/);
  assert.equal(lines[2], '- Clone remote: `alpha:/srv/git/grp/proj.git`');
  assert.equal(lines[3], "- Build / deploy / access: the repo's CLAUDE.md and .claude/skills are authoritative.");
  assert.match(md, /Generated by my AI mind/);
  const bare = R.contextMarkdown(a.id, 'solo/thing'); // unregistered: still a complete file
  assert.deepEqual([bare.split('\n')[0], /Clone remote/.test(bare)], ['# thing', false]);
});

test('contextMarkdown: code sources get one line each after the machine lines; none = byte-identical to before', () => {
  R.upsertEntry(a.id, 'cs/proj', { name_depth: 0 });
  const plain = R.contextMarkdown(a.id, 'cs/proj');
  assert.equal(R.contextMarkdown(a.id, 'cs/proj', 1, null, []), plain);
  const md = R.contextMarkdown(a.id, 'cs/proj', 1, null, [{ name: 'lib', url: 'git@github.com:o/lib.git', branch: 'main' }, { name: 'api', url: 'https://example.com/a.git', branch: 'dev' }]).split('\n');
  const i = md.indexOf("- Build / deploy / access: the repo's CLAUDE.md and .claude/skills are authoritative.");
  assert.equal(md[i - 2], "- Code source `sources/lib`: a separate git repository (`git@github.com:o/lib.git`, branch `main`), not part of this project's own repo (it is ignored by it); commit and push inside that folder.");
  assert.match(md[i - 1], /^- Code source `sources\/api`: .*`https:\/\/example\.com\/a\.git`, branch `dev`/);
  R.deleteEntry(a.id, 'cs/proj');
});

test('second seat: seat2 flag defaults off, upsert sets/clears it only when given, labelFor adds " · 2" for seat 2 only', () => {
  const e = R.upsertEntry(a.id, 'seat/proj', { name_depth: 1 });
  assert.equal(e.seat2, false);
  assert.equal(R.upsertEntry(a.id, 'seat/proj', { seat2: true }).seat2, true);
  assert.equal(R.upsertEntry(a.id, 'seat/proj', { name_depth: 0 }).seat2, true); // untouched when absent
  assert.deepEqual([R.labelFor(a.id, 'seat/proj'), R.labelFor(a.id, 'seat/proj', 1), R.labelFor(a.id, 'seat/proj', 2)], ['Proj', 'Proj', 'Proj · 2']);
  assert.equal(R.upsertEntry(a.id, 'seat/proj', { seat2: false }).seat2, false);
  assert.equal(R.unionProjects(a.id, []).find((p) => p.path === 'seat/proj').seat2, false);
  R.deleteEntry(a.id, 'seat/proj');
});

test('second seat: contextMarkdown is byte-identical without a seat 2; with one each seat gets its own clone dir and a Two seats section', () => {
  R.upsertEntry(a.id, 'two/proj', { remote: 'alpha:/srv/git/two/proj.git' });
  const plain = R.contextMarkdown(a.id, 'two/proj');
  assert.equal(R.contextMarkdown(a.id, 'two/proj', 1), plain);
  assert.equal(R.contextMarkdown(a.id, 'two/proj', 2), plain); // no seat 2: nothing about seats, whatever the argument
  assert.doesNotMatch(plain, /seat/i);
  assert.doesNotMatch(plain, /ToDo|steps file|divider/i);
  R.upsertEntry(a.id, 'two/proj', { seat2: true });
  const s1 = R.contextMarkdown(a.id, 'two/proj', 1), s2 = R.contextMarkdown(a.id, 'two/proj', 2);
  assert.match(s1, /this clone: `\/home\/mam\/projects\/two\/proj`/);
  assert.match(s2, /this clone: `\/home\/mam\/\.local\/share\/mam\/seats\/2\/two\/proj`/);
  for (const [md, n] of [[s1, 1], [s2, 2]]) {
    assert.match(md, /\n## Two seats\n/);
    assert.match(md, new RegExp('seat 1 at `/home/mam/projects/two/proj`, seat 2 at `/home/mam/\\.local/share/mam/seats/2/two/proj`\\. You are seat ' + n + '\\. The other seat is another top-level Claude Code session, not your subagent\\.'));
    assert.doesNotMatch(md, /todo-claim/); // claims went with the shared task file (owner 2026-12-08: seat 2 keeps its work local)
    if (n === 1) { assert.match(md, /commit small, `git pull --rebase` \(or `mam-sync`\) before every push/); assert.match(md, /Seat 2 keeps its work as local commits/); }
    else { assert.match(md, /Never push, pull, fetch-and-merge or rebase by yourself/); assert.match(md, /The member decides when this seat's work is merged/); assert.doesNotMatch(md, /before every push/); }
    assert.match(md, /Never force-push/);
    assert.doesNotMatch(md, /ToDo|steps file|divider/i);
    assert.ok(md.indexOf('## Two seats') < md.indexOf('_Generated by my AI mind'));
  }
  assert.equal(s1.replace(/\n\n## Two seats[\s\S]*?(?=\n\n_Generated)/, '').replace('this clone: `/home/mam/projects/two/proj`', 'this clone: `X`'), plain.replace('this clone: `/home/mam/projects/two/proj`', 'this clone: `X`')); // only the section was added
  R.deleteEntry(a.id, 'two/proj');
});

test('B6 an archive restore (upsertEntry with the archive\'s title) keeps a rename made meanwhile; an unchanged title still takes the archive\'s', async () => {
  const P = await import('../../server/lib/posts.js');
  const idOf = () => db.get('SELECT todo FROM task_dir WHERE uid = :u AND full_path = :p', { u: a.id, p: 'b6/proj' }).todo;
  R.upsertEntry(a.id, 'b6/proj', { display_name: 'Proj Old' });
  const id = idOf(); db.run('UPDATE posts SET content = :c WHERE id = :id', { c: 'notes', id }); // (a task with notes survives the removal, archived)
  R.deleteEntry(a.id, 'b6/proj');
  assert.equal(P.getMeta(id, R.WAS_TITLE_KEY, null), 'Proj Old', 'the title at archive time is remembered');
  db.run("UPDATE posts SET title = 'Renamed meanwhile' WHERE id = :id", { id });
  R.upsertEntry(a.id, 'b6/proj', { display_name: 'Proj Old' }); // the restore
  assert.deepEqual([idOf(), db.get('SELECT title FROM posts WHERE id = :id', { id }).title, P.getMeta(id, R.WAS_TITLE_KEY, null)], [id, 'Renamed meanwhile', null]);
  // a title nobody changed takes the archive's
  R.deleteEntry(a.id, 'b6/proj');
  R.upsertEntry(a.id, 'b6/proj', { display_name: 'From the archive' });
  assert.equal(db.get('SELECT title FROM posts WHERE id = :id', { id }).title, 'From the archive');
});
