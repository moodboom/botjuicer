// Times the links panel and the graph on a seeded member with about 4,000 tasks (a long-used account:
// some 50 projects with folders, thousands of steps of which many archived, directory tasks, 300 journal days with links and mentions).
//   node dev/links-bench.mjs        (a throwaway database under .mam/tmp/links-bench/; prints median ms per call)
import { mkdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, '.mam', 'tmp', 'links-bench');
rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
process.env.MAM_SECRETS = '/dev/null';
const db = await import(join(root, 'server/lib/db.js'));
db.openDb(join(dir, 'bench.sqlite'));
const W = await import(join(root, 'server/lib/wikilinks.js'));
const now = Math.floor(Date.now() / 1000);
const uid = Number(db.run(`INSERT INTO users (login, email, pass_hash, display_name, role, verified_at, created_at) VALUES ('b', 'b@example.test', 'x', 'B', 'member', 1, 1)`).id);
const other = Number(db.run(`INSERT INTO users (login, email, pass_hash, display_name, role, verified_at, created_at) VALUES ('o', 'o@example.test', 'x', 'O', 'member', 1, 1)`).id);
const lorem = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. ';
const ins = (f) => Number(db.run(`INSERT INTO posts (user_id, type, parent_id, title, content, status, menu_order, created_at, updated_at)
  VALUES (:u, :type, :parent, :title, :content, :status, 0, :t, :t)`, { u: f.u ?? uid, type: f.type ?? 'todo', parent: f.parent ?? null, title: f.title, content: f.content ?? '', status: f.status ?? 'publish', t: f.t ?? now }).id);
const link = (id) => `<a class="bp-wikilink" data-bp-link="${id}" data-bp-type="todo" href="#">x</a>`;
let steps = 0, archived = 0;
const projects = [];
db.tx(() => {
  const dirs = [1, 2, 3, 4, 5].map((i) => { const d = ins({ title: 'dir' + i }); db.run("INSERT INTO post_kv (post_id, key, value) VALUES (:id, '_dir_name', :v)", { id: d, v: JSON.stringify('dir' + i) }); return d; });
  for (let i = 0; i < 56; i++) {
    const title = i === 0 ? 'botjuicer' : 'project-' + String(i).padStart(2, '0');
    const p = ins({ title, parent: dirs[i % 5], content: `<p>${lorem}</p>` });
    db.run('INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (:p, :u, :fp, 0, 0)', { p, u: uid, fp: 'dir' + (i % 5 + 1) + '/' + title });
    db.run("INSERT INTO post_kv (post_id, key, value) VALUES (:id, '_steps_import', :v)", { id: p, v: JSON.stringify({ file: 'ToDo.md', at: now }) });
    projects.push({ id: p, title });
  }
  const want = 3950;
  for (let i = 0; i < want; i++) {
    const pr = i < 2000 ? projects[1] : projects[i % 56]; // one big legacy file, the rest spread
    const arch = i % 5 < 2 ? 1 : 0;
    const content = i % 7 === 0 ? `<p>resume — ${projects[0].title} ${lorem}</p>` : `<p>${lorem}</p>`;
    const id = ins({ title: 'step ' + i + ' of ' + pr.title, parent: pr.id, content, status: arch ? 'bp_archived' : 'publish', t: now - 10 });
    if (arch && i % 2) db.run("INSERT INTO post_kv (post_id, key, value) VALUES (:id, '_todo_done', '1')", { id });
    steps++; archived += arch;
  }
  for (let i = 0; i < 40; i++) ins({ title: 'task ' + i, content: `<p>${lorem} see botjuicer</p>` });
  for (let d = 0; d < 300; d++) {
    const date = new Date(Date.UTC(2026, 0, 1) + d * 864e5).toISOString().slice(0, 10);
    const id = ins({ type: 'journal', title: date, status: 'private', content: `<p>${lorem.repeat(6)} worked on botjuicer ${d % 3 ? link(projects[d % 56].id) : ''}</p>` });
    W.reindexLinks(id, d % 3 ? link(projects[d % 56].id) : '');
  }
  for (let i = 0; i < 200; i++) ins({ u: other, title: 'theirs ' + i, content: 'botjuicer' });
});
const total = db.get("SELECT COUNT(*) AS n FROM posts WHERE user_id = :uid AND type = 'todo'", { uid }).n;
const post = db.get('SELECT * FROM posts WHERE id = :id', { id: projects[0].id });
const time = (name, fn) => {
  const t = [];
  let out;
  for (let i = 0; i < 7; i++) { const s = process.hrtime.bigint(); out = fn(); t.push(Number(process.hrtime.bigint() - s) / 1e6); }
  t.sort((x, y) => x - y);
  console.log(`${name.padEnd(46)} median ${t[3].toFixed(1)} ms  (min ${t[0].toFixed(1)}, max ${t[6].toFixed(1)})`);
  return out;
};
console.log(`seeded: ${total} tasks (${steps} steps, ${archived} archived), 300 journal days, 56 projects, 5 directory tasks`);
const c = time('links/<id>?lists=0 (counts) botjuicer', () => W.linksFor(uid, post, { lists: false }));
const l = time('links/<id> (lists) botjuicer', () => W.linksFor(uid, post));
console.log(`  -> linked ${c.counts.linked}, mentions ${c.counts.mentions} (list ${l.mentions.length}, more ${l.mentions_more})`);
const g = time('graph (default)', () => W.graph(uid, {}));
console.log(`  -> ${g.nodes.length} nodes, ${g.edges.length} edges (total ${g.total})`);
const gm = time('graph?mentions=1', () => W.graph(uid, { mentions: true }));
console.log(`  -> ${gm.nodes.length} nodes, ${gm.edges.length} edges`);
const gs = time('graph?steps=1&focus=<2,000-step project>', () => W.graph(uid, { steps: true, focus: projects[1].id }));
console.log(`  -> ${gs.nodes.length} nodes (total ${gs.total})`);
const gf = time('graph?finished=1&mentions=1', () => W.graph(uid, { finished: true, mentions: true }));
console.log(`  -> ${gf.nodes.length} nodes`);
time('links/targets', () => W.linkTargets(uid));
time('old way: allPosts (every body)', () => W.allPosts(uid));
