// Steps text into child tasks (lib/stepsParse.js + what is left of lib/convert.js: importSteps, fixStepPrefixes) and the registry as the task
// with a folder. The conversion of the `projects` table went with the clean-up: test/lib/migration-031.test.js.
import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { parseSteps, countSteps, stripPrefix, TITLE_MAX } from '../../server/lib/stepsParse.js';
await freshDb();
const P = await import('../../server/lib/posts.js');
const R = await import('../../server/lib/registry.js');
const D = await import('../../server/lib/db.js');
const C = await import('../../server/lib/convert.js');
let a, b;
beforeEach(async () => { await freshDb(); a = await addUser(); b = await addUser(); });

const MD = [
  '- [ ] an unmarked old idea',
  '',
  '- [x] shipped the first thing',
  '  with a second line',
  '',
  'an old brainstorm the done step owns',
  '',
  '---',
  '## ^ DONE',
  'prose between the anchors',
  '## v TO DO',
  '---',
  '',
  '- [>] resume — status so far. NEXT: do it.',
  '',
  '- [>] resume — [seat 2] the other seat.',
  '',
  '- [ ] build the thing',
  '  ⚑ seat 2 2026-12-21 14:05',
  '  - [x] part one',
  '  - [ ] part two',
  '    detail of part two',
  '',
  '  a late note of the parent',
  '',
  '- [>] ask Claude to tidy up',
  '',
  '- [-] dropped idea',
  '  - [ ] its child',
].join('\n');

test('parseSteps, markdown: states, nesting, notes, resume notes per seat, text no step owns', () => {
  const r = parseSteps(MD, 'ToDo.md');
  const old = r.tasks.shift();
  assert.deepEqual([old.state, old.title, old.history], ['open', 'an unmarked old idea', true]);
  assert.ok(r.tasks.every((t) => t.state === 'done' ? t.history : !t.history));
  assert.deepEqual(r.tasks.map((t) => [t.state, t.title]), [['done', 'shipped the first thing with a second line'], ['open', 'build the thing'],
    ['prompt', 'ask Claude to tidy up'], ['wontdo', 'dropped idea']]);
  assert.equal(r.tasks[0].notes, 'an old brainstorm the done step owns');
  const build = r.tasks[1];
  assert.deepEqual(build.children.map((c) => [c.state, c.title, c.notes]), [['done', 'part one', ''], ['open', 'part two detail of part two', '']]);
  assert.equal(build.notes, 'a late note of the parent');
  assert.deepEqual(r.resume, [{ seat: 1, text: 'status so far. NEXT: do it.' }, { seat: 2, text: 'the other seat.' }]);
  assert.equal(r.leftover, 'prose between the anchors');
  assert.equal(countSteps(r.tasks), 7);
});

test('parseSteps, legacy ToDo.txt: the dialect comes from the file name', () => {
  const txt = ['* done one', '', '====', '//  ^ DONE ^  //', 'v TO DO', '====', '- open one', '  - nested', '> resume — go on', '❯ a prompt', 'x not doing', '- [ ] not markdown here'].join('\n');
  const r = parseSteps(txt, 'ToDo.txt');
  assert.deepEqual(r.tasks.map((t) => [t.state, t.title]), [['done', 'done one'], ['open', 'open one'], ['prompt', 'a prompt'], ['wontdo', 'not doing'], ['open', '[ ] not markdown here']]);
  assert.equal(r.tasks[1].children[0].title, 'nested');
  assert.deepEqual(r.resume, [{ seat: 1, text: 'go on' }]);
  assert.equal(parseSteps('- a legacy line\n- [ ] a step', 'ToDo.md').tasks.length, 1); // md: only checkbox lines are steps
});

test('parseSteps: a long step keeps its whole text in the notes and gets a cut title; an empty file is empty', () => {
  const long = `word ${'lorem ipsum '.repeat(30)}`.trim();
  const [t] = parseSteps(`- [ ] ${long}\n\n  more`, 'ToDo.md').tasks;
  assert.ok(t.title.length <= TITLE_MAX && t.title.endsWith('…'));
  assert.equal(t.notes, `${long}\n\nmore`);
  assert.deepEqual(parseSteps('', 'ToDo.md'), { tasks: [], resume: [], leftover: '' });
  assert.equal(parseSteps('just notes\nno steps', 'ToDo.md').leftover, 'just notes\nno steps');
});

// a row of the `projects` table as a site holds it before the conversion (the registry itself writes task_dir now)
const kids = (id) => D.all('SELECT * FROM posts WHERE parent_id = :id ORDER BY menu_order', { id });

test('importSteps: steps become child tasks with their states, once', () => {
  const todo = R.upsertEntry(a.id, 'solo', {}).id;
  const n = C.importSteps(a.id, todo, parseSteps(MD, 'ToDo.md'), { file: 'ToDo.md' });
  assert.deepEqual([n.tasks, n.open, n.done, n.prompt, n.wontdo, n.resume, n.leftover], [8, 4, 2, 1, 1, 2, 1]);
  const top = kids(todo);
  const old = top.shift(); // open above the DONE anchor: history, archived and not done
  assert.deepEqual([old.title, old.status, P.getMeta(old.id, '_todo_done', 0), n.history], ['an unmarked old idea', 'bp_archived', 0, 1]);
  assert.deepEqual(top.map((t) => [t.title, t.status]), [['shipped the first thing with a second line', 'bp_archived'], ['build the thing', 'publish'],
    ['ask Claude to tidy up', 'publish'], ['dropped idea', 'bp_archived'], [C.LEFTOVER_TITLE, 'bp_archived']]);
  assert.equal(P.getMeta(top[0].id, '_todo_done'), 1);
  assert.ok(P.getMeta(top[0].id, '_todo_done_date'));
  assert.equal(top[0].content, '<p>an old brainstorm the done step owns</p>');
  assert.equal(P.getMeta(top[1].id, '_todo_done', 0), 0);
  assert.equal(P.getMeta(top[2].id, C.PROMPT_KEY), 1);
  assert.equal(P.getMeta(top[3].id, C.WONTDO_KEY), 1);
  assert.deepEqual(kids(top[1].id).map((t) => [t.title, t.status]), [['part one', 'bp_archived'], ['part two detail of part two', 'publish']]);
  assert.deepEqual(kids(top[3].id).map((t) => t.status), ['bp_archived']); // under a wontdo step: archived with it
  assert.deepEqual(P.getMeta(todo, C.RESUME_KEY), { 1: 'status so far. NEXT: do it.', 2: 'the other seat.' });
  assert.equal(P.getMeta(todo, C.IMPORT_KEY).file, 'ToDo.md');
  assert.deepEqual(C.importSteps(a.id, todo, parseSteps(MD, 'ToDo.md')), { skipped: true });
  assert.equal(kids(todo).length, 6);
  assert.equal(C.notesHtml('a <b>\nc\n\nd & e'), '<p>a &lt;b&gt;<br>c</p><p>d &amp; e</p>');
});

test('the registry is the task with a folder: name = title, remove keeps a task that holds something and a second add gives the folder back', () => {
  const e = R.upsertEntry(a.id, 'grp/app/web', {});
  const task = () => P.ownedPost(a.id, e.id, 'todo');
  assert.deepEqual([task().title, e.display_name, task().status], ['Web', 'Web', 'publish']); // titled as a person writes it; the title IS the name
  R.upsertEntry(a.id, 'grp/app/web', { name_depth: 1 });
  assert.equal(task().title, 'Web'); // name_depth is a display setting: the title is untouched
  // a typed name is the title; one that would rename the folder is refused here (it cannot ask: the settings route renames it, tree-drift.test.js)
  assert.throws(() => R.upsertEntry(a.id, 'grp/app/web', { display_name: 'Site' }), (x) => x.code === 'bp_move_files');
  assert.deepEqual([R.upsertEntry(a.id, 'grp/app/web', { display_name: 'Web!' }).display_name, task().title], ['App/Web!', 'Web!']); // (shown behind its parent "App" at depth 1)
  R.upsertEntry(a.id, 'grp/app/web', { name_depth: 0 });
  assert.equal(task().title, 'Web!'); // a typed name stays
  assert.equal(R.upsertEntry(a.id, 'grp/app/web', { display_name: '' }).display_name, 'Web!'); // an empty name leaves the title as it is (owner 2026-12-22)
  assert.equal(task().title, 'Web!');
  const sub = R.upsertEntry(a.id, 'grp/app/web/docs', {}); // a project inside a project: a child task
  assert.equal(P.ownedPost(a.id, sub.id, 'todo').parent_id, e.id);
  assert.throws(() => P.deletePost(a.id, task(), true), (x) => x.code === 'bp_task_has_folder');
  // the plan limits: a task with a folder is a project, not an open task; child tasks are free
  const Cp = { open: () => D.get("SELECT COUNT(*) AS n FROM posts WHERE user_id = :u AND type = 'todo'", { u: a.id }).n };
  assert.equal(Cp.open(), 4); // grp/ and app/ are directory tasks above it (the tree gives every folder its path)
  assert.equal(R.deleteEntry(a.id, 'grp/app/web/docs'), true); // holds nothing: the task goes with the folder
  assert.equal(Cp.open(), 3);
  const step = P.createPost(a.id, 'todo', { status: 'publish', title: 'a step', parent: e.id });
  assert.equal(R.deleteEntry(a.id, 'grp/app/web'), true);
  assert.equal(R.getEntry(a.id, 'grp/app/web'), null);
  assert.equal(task().status, 'bp_archived');
  assert.equal(P.ownedPost(a.id, step.id).parent_id, e.id);
  assert.equal(R.deleteEntry(a.id, 'grp/app/web'), false);
  const back = R.upsertEntry(a.id, 'grp/app/web', {});
  assert.deepEqual([back.id, task().status, P.getMeta(e.id, R.WAS_KEY)], [e.id, 'publish', null]);
});

test('folder=0: the old task lists leave out the tasks with a folder and everything under them', () => {
  const plain = P.createPost(a.id, 'todo', { status: 'publish', title: 'plain' });
  const kid = P.createPost(a.id, 'todo', { status: 'publish', title: 'kid', parent: plain.id });
  const e = R.upsertEntry(a.id, 'solo', {});
  const step = P.createPost(a.id, 'todo', { status: 'publish', title: 'step', parent: e.id });
  P.createPost(a.id, 'todo', { status: 'publish', title: 'deep', parent: step.id });
  assert.deepEqual(P.listPosts(a.id, 'todo', { folder: '0', orderby: 'id', order: 'asc' }).rows.map((r) => r.id), [plain.id, kid.id]);
  assert.equal(P.listPosts(a.id, 'todo', {}).rows.length, 5);
});

// The marker a session wrote in front of a step: stripped from the title, its day and origin kept.
test('parseSteps: "NEW STEP / NEW TASK date:" leaves the title (clock and space optional) and comes back as added + by; the clip works on the clean text', () => {
  const t = (s) => parseSteps(s, 'ToDo.md').tasks[0];
  assert.deepEqual([t('- [ ] ⏰ NEW STEP 2026-12-18: Hosting safety').title, t('- [ ] ⏰ NEW STEP 2026-12-18: Hosting safety').added, t('- [ ] ⏰ NEW STEP 2026-12-18: Hosting safety').by], ['Hosting safety', '2026-12-18', 'session']);
  assert.equal(t('- [ ] ⏰NEW TASK 2026-12-13: Launch readiness').title, 'Launch readiness');
  assert.equal(t('- [ ] NEW TASK 2026-12-13:no space').added, '2026-12-13');
  assert.equal(t('- [ ] ⏰ NEW STEP 2026-12-18:').title, '⏰ NEW STEP 2026-12-18:'); // nothing after it: left alone
  assert.equal(t('- [ ] plain step').added, undefined);
  const long = `${'word '.repeat(60)}end`;
  const c = t(`- [ ] ⏰ NEW STEP 2026-12-18: ${long}`);
  assert.ok(c.title.endsWith('…') && !c.title.includes('NEW STEP') && c.title.length <= TITLE_MAX);
  assert.equal(c.notes, long); // the notes copy lost the marker too
});

test('importSteps stores _step_added and _step_by; fixStepPrefixes repairs rows imported before, twice over changes nothing', () => {
  const todo = R.upsertEntry(a.id, 'solo', {}).id;
  const mk = (title, content = '') => D.run(`INSERT INTO posts (user_id, type, parent_id, title, content, status, menu_order, created_at, updated_at) VALUES (:u, 'todo', :p, :title, :content, 'publish', 1, 1, 1)`, { u: a.id, p: todo, title, content }).id;
  C.importSteps(a.id, todo, parseSteps('- [ ] ⏰ NEW STEP 2026-12-18: fresh\n\n- [ ] by hand', 'ToDo.md'));
  const [fresh, hand] = kids(todo);
  assert.deepEqual([fresh.title, P.getMeta(fresh.id, '_step_added'), P.getMeta(fresh.id, '_step_by')], ['fresh', '2026-12-18', 'session']);
  assert.deepEqual([P.getMeta(hand.id, '_step_added'), P.getMeta(hand.id, '_step_by')], [null, null]);
  const short = mk('⏰ NEW STEP 2026-12-18: short one', '<p>notes stay</p>');
  const task = mk('NEW TASK 2026-12-13: another');
  const para = `⏰ NEW STEP 2026-12-17: ${'fits '.repeat(31)}ok`; // clean text 157 characters: now it is the whole title
  const clipped = mk('⏰ NEW STEP 2026-12-17: fits fits fits…', `<p>${para}</p><p>second paragraph</p>`);
  const long = `${'long '.repeat(60)}x`;
  const clipped2 = mk('⏰ NEW STEP 2026-12-16: long long long…', `<p>⏰ NEW STEP 2026-12-16: ${long}</p>`);
  const untouched = mk('NEW STEP in the middle 2026-12-01: no');
  assert.equal(C.fixStepPrefixes(), 4);
  const row = (id) => ({ ...D.get('SELECT title, content FROM posts WHERE id = :id', { id }) });
  assert.deepEqual(row(short), { title: 'short one', content: '<p>notes stay</p>' });
  assert.equal(row(task).title, 'another');
  assert.deepEqual(row(clipped), { title: `${'fits '.repeat(31)}ok`, content: '<p>second paragraph</p>' });
  assert.ok(row(clipped2).title.endsWith('…') && !row(clipped2).title.includes('NEW'));
  assert.equal(row(clipped2).content, `<p>${long}</p>`);
  assert.equal(row(untouched).title, 'NEW STEP in the middle 2026-12-01: no');
  assert.deepEqual([P.getMeta(short, '_step_added'), P.getMeta(short, '_step_by'), P.getMeta(clipped, '_step_added'), P.getMeta(untouched, '_step_by')], ['2026-12-18', 'session', '2026-12-17', null]);
  const snap = JSON.stringify(D.all('SELECT * FROM posts ORDER BY id'));
  assert.equal(C.fixStepPrefixes(), 0);
  assert.equal(JSON.stringify(D.all('SELECT * FROM posts ORDER BY id')), snap);
});

test('fixStepPrefixes touches only imported steps, runs once per database; the marker is upper case only', () => {
  assert.equal(stripPrefix('new step 2027-01-04: call Bob').added, '');
  assert.equal(stripPrefix('NEW STEP 2027-01-04: call Bob').added, '2027-01-04');
  assert.deepEqual(stripPrefix('\u23f0 NEW TASK 2026-07-24 morning queue (handoff): closed'), { text: 'morning queue (handoff): closed', added: '2026-07-24' });
  assert.equal(stripPrefix('NEW TASK 2026-07-24').added, ''); // nothing after it: stays
  const ids = Object.fromEntries(['imp', 'imp/inner', 'typed'].map((fp) => [fp, R.upsertEntry(a.id, fp, {}).id]));
  C.importSteps(a.id, ids.imp, parseSteps('- [ ] first', 'ToDo.md'));
  const mk = (p, title) => D.run(`INSERT INTO posts (user_id, type, parent_id, title, content, status, menu_order, created_at, updated_at) VALUES (:u, 'todo', :p, :title, '', 'publish', 9, 1, 1)`, { u: a.id, p, title }).id;
  const lower = mk(ids.typed, 'new step 2027-01-04: call Bob'), upper = mk(ids.typed, 'NEW STEP 2027-01-04: call Bob');
  const inner = mk(ids['imp/inner'], 'NEW STEP 2027-01-05: in a nested project that was not imported');
  const old = mk(ids.imp, '⏰ NEW STEP 2026-12-01: old'), deep = mk(old, 'NEW TASK 2026-12-02: deep');
  assert.equal(C.fixStepPrefixes(), 2);
  const title = (id) => D.get('SELECT title FROM posts WHERE id = :id', { id }).title;
  assert.deepEqual([title(lower), title(upper), title(inner), title(old), title(deep)],
    ['new step 2027-01-04: call Bob', 'NEW STEP 2027-01-04: call Bob', 'NEW STEP 2027-01-05: in a nested project that was not imported', 'old', 'deep']);
  assert.deepEqual([lower, upper, inner].map((id) => P.getMeta(id, '_step_by')), [null, null, null]);
  assert.deepEqual([P.getMeta(old, '_step_by'), P.getMeta(deep, '_step_added')], ['session', '2026-12-02']);
  assert.equal(D.getSiteKv(C.FIX_PREFIX_FLAG), true);
  const later = mk(ids.imp, 'NEW STEP 2027-02-01: typed after the pass');
  assert.equal(C.fixStepPrefixes(), 0); // the flag: no second pass
  assert.equal(title(later), 'NEW STEP 2027-02-01: typed after the pass');
});
