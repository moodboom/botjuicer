// wikilinks.js: the link index (links table), backlinks, targets and the graph. Replaces includes/links.php
// (bp_links_reindex, bp_links_all_posts, bp_links_backlinks_for, bp_route_links*, bp_route_graph, rename label sync).
// Anchors are machine-inserted by the SPA's editor and stored IN the content, so "rendering" is a pass-through.
// Since every step is a task a member has thousands of rows: the readers below work from the rows WITHOUT
// their bodies (metaRows) and load a body only for the few rows that need one (a backlink's snippet, a LIKE-prefiltered mention).
import { all, get, run, tx } from './db.js';

const LIVE = "('publish','private','draft','bp_archived')";
const DIR_KEY = '_dir_name'; // a directory task (lib/treePaths.js): it only groups folders
const STEP_BY_KEY = '_step_by', IMPORT_KEY = '_steps_import'; // lib/convert.js: a step a session wrote, the steps-file import's mark
export const MENTIONS_CAP = 50, GRAPH_CAP = 600;
let projectProvider = () => []; // B3 plugs the connected-provider project list in here: (uid) => [{id, path, title}]

// B3 hook: the source of project nodes for links/targets and the graph (bp_links_projects()).
export function setProjectProvider(fn) { projectProvider = fn; }
export const projectsOf = (uid) => projectProvider(uid); // [{id, path, title}]: a link's `target` is such an id (GitHub id, or minus the registry row id)

// esc_html(): the five characters WordPress escapes.
export const escHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');

// The bp-wikilink anchor markup the close route and the SPA both emit (class/data attributes are the contract).
export function wikilinkAnchor(id, type, label, href) {
  return `<a class="bp-wikilink" data-bp-link="${Number(id)}" data-bp-type="${escHtml(type)}" href="${escHtml(href)}">${escHtml(label)}</a>`;
}

// content.rendered: the stored HTML already carries its anchors, so it is served as is (WP only added wpautop).
export const renderContent = (html) => String(html ?? '');

// bp_links_reindex(): rebuild a post's outbound rows (post targets, project targets) from its content.
export function reindexLinks(postId, content) {
  const c = String(content ?? '');
  const ids = (re, neg = false) => [...new Set([...c.matchAll(re)].map((m) => parseInt(m[1], 10)))].filter((n) => (neg ? n !== 0 : n > 0));
  tx(() => {
    run('DELETE FROM links WHERE src_post_id = :id', { id: postId });
    for (const t of ids(/data-bp-link="(\d+)"/g)) if (t !== postId) run("INSERT INTO links (src_post_id, kind, target) VALUES (:id, 'post', :t)", { id: postId, t: String(t) });
    for (const p of ids(/data-bp-proj="(-?\d+)"/g, true)) run("INSERT INTO links (src_post_id, kind, target) VALUES (:id, 'proj', :t)", { id: postId, t: String(p) });
  });
}

const doneOf = (v) => { try { return Number(JSON.parse(v ?? '0')) ? 1 : 0; } catch { return 0; } };

// bp_links_all_posts(): every linkable post of the user (todos incl. archived + journal days), ordered by id. Loads every body: the
// chat tools use it; the links panel, the targets and the graph use metaRows.
export function allPosts(uid) {
  const rows = all(`SELECT p.id, p.type, p.title, p.parent_id, p.status, p.content, d.value AS done, dd.value AS done_date
    FROM posts p LEFT JOIN post_kv d ON d.post_id = p.id AND d.key = '_todo_done'
    LEFT JOIN post_kv dd ON dd.post_id = p.id AND dd.key = '_todo_done_date'
    WHERE p.user_id = :uid AND p.type IN ('todo','journal') AND p.status IN ${LIVE} ORDER BY p.id`, { uid });
  const out = new Map();
  for (const p of rows) {
    out.set(p.id, {
      id: p.id, type: p.type, title: p.title, content: p.content, parent: p.parent_id || 0,
      done: p.type === 'todo' && doneOf(p.done) ? 1 : 0,
      done_date: p.done_date ? JSON.parse(p.done_date) : '',
      archived: p.status === 'bp_archived' ? 1 : 0,
    });
  }
  return out;
}

// The user's todo/journal rows without their bodies: the tree (parent, kids), the state (done, archived, fin = either) and the kind
// (folder = a task with a folder, dir = a directory task, event). One query; a few hundred KB for 4,000 tasks.
export function metaRows(uid) {
  const rows = all(`SELECT p.id, p.type, p.title, p.parent_id, p.status, p.created_at, p.updated_at, d.value AS done, dd.value AS done_date,
      w.kind AS wkind, EXISTS (SELECT 1 FROM task_dir t WHERE t.todo = p.id) AS folder,
      EXISTS (SELECT 1 FROM post_kv k WHERE k.post_id = p.id AND k.key = '${DIR_KEY}') AS dir
    FROM posts p LEFT JOIN post_kv d ON d.post_id = p.id AND d.key = '_todo_done'
    LEFT JOIN post_kv dd ON dd.post_id = p.id AND dd.key = '_todo_done_date'
    LEFT JOIN todo_when w ON w.todo = p.id
    WHERE p.user_id = :uid AND p.type IN ('todo','journal') AND p.status IN ${LIVE} ORDER BY p.id`, { uid });
  const m = new Map();
  for (const r of rows) {
    const done = r.type === 'todo' && doneOf(r.done) ? 1 : 0, archived = r.status === 'bp_archived' ? 1 : 0;
    let dd = ''; try { dd = r.done_date ? JSON.parse(r.done_date) : ''; } catch { dd = ''; }
    m.set(r.id, { id: r.id, type: r.type, title: r.title, parent: r.parent_id || 0, done, archived, fin: done || archived, done_date: dd,
      folder: !!r.folder, dir: !!r.dir, event: r.wkind === 'event', created: r.created_at, updated: r.updated_at, kids: [] });
  }
  for (const r of m.values()) if (r.type === 'todo' && r.parent && m.has(r.parent)) m.get(r.parent).kids.push(r.id);
  return m;
}

// A step: a child task without a folder whose parent is a live task that is not a directory task (a task a member keeps under a
// directory task is a task of its own, not a step).
const isStep = (m, r) => !!r && r.type === 'todo' && !r.folder && !r.dir && !!r.parent && m.has(r.parent) && !m.get(r.parent).dir;

function ancestorsOf(m, id) {
  const out = [], seen = new Set([id]);
  for (let p = m.get(id)?.parent; p && m.has(p) && !seen.has(p); p = m.get(p).parent) { out.push(p); seen.add(p); }
  return out;
}
function descendantsOf(m, id) {
  const out = new Set(), queue = [...(m.get(id)?.kids || [])];
  while (queue.length) {
    const c = queue.shift();
    if (out.has(c) || c === id) continue;
    out.add(c);
    queue.push(...(m.get(c)?.kids || []));
  }
  return out;
}

// bp_links_text(): plain text of an HTML body, whitespace-collapsed.
export function plainText(html) {
  const t = String(html ?? '').replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0*39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&amp;/g, '&');
  return t.replace(/\s+/g, ' ').trim();
}

// bp_links_snippet(): ~180 chars of plain text around an HTML offset.
function snippet(html, pos) {
  const start = Math.max(0, pos - 220);
  let txt = plainText(String(html).substr(start, 480));
  if ([...txt].length > 180) txt = (start > 0 ? '… ' : '') + [...txt].slice(start > 0 ? 8 : 0, (start > 0 ? 8 : 0) + 180).join('') + ' …';
  else if (start > 0) txt = '… ' + txt;
  return txt;
}

// Source post ids whose index has (kind, target).
function sourcesOf(kind, target) {
  return new Set(all('SELECT src_post_id FROM links WHERE kind = :kind AND target = :t', { kind, t: String(target) }).map((r) => r.src_post_id));
}

// The user's live posts among `ids`, by id, each with a snippet around the first of `needles` its body holds. Loads those bodies only.
function backlinkRows(uid, ids, needles) {
  const list = [...ids].map(Number).filter(Number.isInteger);
  if (!list.length) return [];
  return all(`SELECT id, type, title, content FROM posts WHERE user_id = :uid AND type IN ('todo','journal') AND status IN ${LIVE}
    AND id IN (${list.join(',')}) ORDER BY id`, { uid }).map((r) => {
    const pos = needles.map((n) => r.content.indexOf(n)).filter((p) => p >= 0)[0] ?? 0;
    return { id: r.id, type: r.type, title: r.title, snippet: snippet(r.content, pos) };
  });
}

// bp_links_backlinks_for(): the user's posts linking to a target, each with a snippet.
function backlinksFor(uid, kind, target, needle) {
  return backlinkRows(uid, sourcesOf(kind, target), [needle]);
}

const slim = (r) => ({ id: r.id, title: r.title, done: r.done, archived: r.archived });
const lc = (s) => String(s).toLowerCase();

// bp_route_links_targets(): everything [[ autocomplete can link to. A step carries `step: 1` and a directory task `dir: 1`, so the
// palettes can rank them below the tasks (and hide a finished step until its title is typed in full).
export function linkTargets(uid) {
  const m = metaRows(uid);
  const todos = [], journals = [];
  for (const r of m.values()) {
    if (r.type === 'todo') todos.push({ ...slim(r), ...(isStep(m, r) ? { step: 1 } : {}), ...(r.dir ? { dir: 1 } : {}) });
    else journals.push({ id: r.id, date: r.title });
  }
  journals.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return { todos, journals, projects: projectProvider(uid) };
}

// The hierarchy block of bp_route_links(): parent, children, all descendant ids (todos only).
function hierarchy(m, post) {
  const pp = m.get(post.parent_id || 0);
  const children = (m.get(post.id)?.kids || []).map((c) => slim(m.get(c)));
  children.sort((a, b) => ((a.done || a.archived ? 1 : 0) - (b.done || b.archived ? 1 : 0)) || (lc(a.title) < lc(b.title) ? -1 : lc(a.title) > lc(b.title) ? 1 : 0));
  return { parent: pp && pp.type === 'todo' ? slim(pp) : null, children, descendants: [...descendantsOf(m, post.id)] };
}

// Steps a session wrote: `_step_by` = session (the workspace command, the chat tools), or made by the steps-file import (a step under a
// task holding the import mark, created no later than the mark). Their notes are the session's text, not the member's.
function sessionWritten(uid, m, ids) {
  if (!ids.length) return new Set();
  const out = new Set(all(`SELECT post_id FROM post_kv WHERE key = '${STEP_BY_KEY}' AND value = :v AND post_id IN (${ids.map(Number).join(',')})`,
    { v: JSON.stringify('session') }).map((r) => r.post_id));
  const marks = new Map();
  for (const r of all(`SELECT k.post_id, k.value FROM post_kv k JOIN posts p ON p.id = k.post_id WHERE p.user_id = :uid AND k.key = '${IMPORT_KEY}'`, { uid })) {
    let at = 0; try { at = Number(JSON.parse(r.value)?.at) || 0; } catch { at = 0; }
    marks.set(r.post_id, at);
  }
  if (!marks.size) return out;
  for (const id of ids) {
    if (out.has(id)) continue;
    const up = ancestorsOf(m, id).find((a) => marks.has(a));
    if (up && (m.get(id).created || 0) <= marks.get(up)) out.add(id);
  }
  return out;
}

// Unlinked mentions of a post: other posts whose text holds its title (min 4 chars) as plain text, newest first. A mention is something
// a person would want to see, so these are left out: `skip` (the post, its subtree, its ancestors, the posts that link it), finished,
// archived and trashed tasks, directory tasks, and steps a session wrote (their only text is the session's notes). Journal days stay.
// One indexed pass: a LIKE on the title's longest word cuts the rows before any body is read.
function mentionScan(uid, m, post, skip) {
  const title = String(post.title || '').trim();
  if ([...title].length < 4) return [];
  const word = title.split(/[\s&<>"'\u00a0]+/).sort((a, b) => b.length - a.length)[0] || title;
  const rows = all(`SELECT id, content FROM posts WHERE user_id = :uid AND type IN ('todo','journal') AND status IN ('publish','private','draft')
    AND content LIKE :like ESCAPE '\\'`, { uid, like: '%' + word.replace(/[\\%_]/g, '\\$&') + '%' });
  const cand = rows.filter((r) => { const x = m.get(r.id); return x && !skip.has(r.id) && !x.fin && !x.dir; });
  const sess = sessionWritten(uid, m, cand.filter((r) => isStep(m, m.get(r.id))).map((r) => r.id));
  const out = [];
  for (const r of cand) {
    if (sess.has(r.id)) continue;
    const text = plainText(r.content);
    const pos = lc(text).indexOf(lc(title));
    if (pos >= 0) out.push({ id: r.id, text, pos });
  }
  out.sort((a, b) => (m.get(b.id).updated - m.get(a.id).updated) || (b.id - a.id));
  return out;
}

// bp_route_links(): backlinks + mentions + hierarchy for an owned todo/journal row. `counts` always; the lists unless lists === false
// (the page's Links control shows its numbers from that cheaper call and asks for the lists when it opens).
//   linked from = posts with an explicit link to it (a task with a folder: to its project id too), minus its subtree and ancestors
//   (those relations are the tree);  mentions = mentionScan, capped at MENTIONS_CAP with `mentions_more`.
export function linksFor(uid, post, { lists = true } = {}) {
  const m = metaRows(uid);
  const me = m.get(post.id);
  const rel = new Set([post.id, ...ancestorsOf(m, post.id), ...descendantsOf(m, post.id)]);
  const src = sourcesOf('post', post.id);
  if (me && me.folder) for (const s of sourcesOf('proj', -post.id)) src.add(s);
  const bl = [...src].filter((id) => m.has(id) && !rel.has(id));
  const mn = mentionScan(uid, m, post, new Set([...rel, ...bl]));
  const out = {
    target: { id: post.id, type: post.type, title: post.title },
    counts: { linked: bl.length, mentions: mn.length },
    hierarchy: post.type === 'todo' ? hierarchy(m, post) : null,
  };
  if (lists === false) return out;
  out.backlinks = backlinkRows(uid, bl, [`data-bp-link="${post.id}"`, `data-bp-proj="${-post.id}"`]);
  out.mentions = mn.slice(0, MENTIONS_CAP).map((x) => {
    const r = m.get(x.id), s = Math.max(0, x.pos - 70);
    return { id: x.id, type: r.type, title: r.title, snippet: (s > 0 ? '… ' : '') + x.text.substr(s, 180) + ' …' };
  });
  out.mentions_more = Math.max(0, mn.length - MENTIONS_CAP);
  return out;
}

// bp_route_links_proj(): backlinks for a project node.
export function linksForProject(uid, pid) {
  const backlinks = backlinksFor(uid, 'proj', pid, `data-bp-proj="${pid}"`);
  return { target: { id: pid, type: 'project' }, backlinks, mentions: [] };
}

// The graph a person thinks in (bp_route_graph). Nodes: top-level tasks, tasks with a folder (type 'project'), events, journal days
// that have a link, directory tasks with more than one child shown; finished and archived tasks only with `finished`. A step is no
// node: its tree and link edges are drawn from its nearest shown ancestor (deduplicated, self-links dropped) and a task node carries
// `steps` = its open steps that are not nodes. `steps` + `focus` = the focus node's own steps become nodes too. Over `cap` nodes: the
// focus, then the other nodes, then the focus's steps; within each the most linked, then the most recently changed, are kept (`total`
// says how many there were). Edge kinds: link, tree, struct, mention
// (`mentions`, computed on the shown nodes only). Every edge's two ends are nodes (d3 forceLink throws on an unknown id).
export function graph(uid, o = {}) {
  if (typeof o !== 'object' || o === null) o = { mentions: !!o };
  const cap = Number(o.cap) > 0 ? Number(o.cap) : GRAPH_CAP;
  const m = metaRows(uid);
  const ok = (r) => !!o.finished || !r.fin;
  const gh = new Set(projectProvider(uid).filter((p) => Number(p.id) > 0).map((p) => 'proj:' + p.id));
  // raw link pairs [src id, target id | 'proj:<id>'], projects of this branch (negative ids) resolved to their task
  const pairs = [], hasLink = new Set();
  for (const l of all('SELECT l.src_post_id AS s, l.kind, l.target AS t FROM links l JOIN posts p ON p.id = l.src_post_id WHERE p.user_id = :uid ORDER BY l.rowid', { uid })) {
    if (!m.has(l.s)) continue;
    const n = Number(l.t);
    let t = null;
    if (l.kind === 'post' && m.has(n)) t = n;
    else if (l.kind === 'proj' && n < 0 && m.get(-n)?.folder) t = -n;
    else if (l.kind === 'proj' && gh.has('proj:' + n)) t = 'proj:' + n;
    if (t === null) continue;
    pairs.push([l.s, t]); hasLink.add(l.s); if (typeof t === 'number') hasLink.add(t);
  }
  const shown = new Set();
  for (const r of m.values()) {
    if (r.type === 'journal') { if (hasLink.has(r.id)) shown.add(r.id); continue; }
    if (r.dir || !ok(r)) continue;
    if (r.folder || r.event || !isStep(m, r)) shown.add(r.id);
  }
  const focus = o.steps && m.get(Number(o.focus))?.type === 'todo' ? Number(o.focus) : 0;
  if (focus) {
    shown.add(focus);
    for (const k of m.get(focus).kids) if (isStep(m, m.get(k)) && ok(m.get(k))) shown.add(k);
  }
  // directory tasks, deepest first: shown with more than one child shown (a skipped one hands its one child up)
  const depth = (id) => ancestorsOf(m, id).length;
  const lifted = new Map();
  for (const d of [...m.values()].filter((r) => r.dir && ok(r)).sort((a, b) => depth(b.id) - depth(a.id))) {
    const n = d.kids.reduce((s, k) => s + (shown.has(k) ? 1 : (lifted.get(k) || 0)), 0);
    if (n > 1) shown.add(d.id); else lifted.set(d.id, n);
  }
  const repMemo = new Map();
  const rep = (id) => {
    if (repMemo.has(id)) return repMemo.get(id);
    let x = id; const seen = new Set();
    while (x && !shown.has(x) && !seen.has(x)) { seen.add(x); x = m.get(x)?.parent || 0; if (x && !m.has(x)) x = 0; }
    const r = x && shown.has(x) ? x : 0;
    repMemo.set(id, r);
    return r;
  };
  const key = (x) => (typeof x === 'number' ? 'p' + x : x);
  const edges = new Map();
  const add = (s, t, kind) => { if (!s || !t || s === t) return; const k = s + '>' + t + ':' + kind; if (!edges.has(k)) edges.set(k, { s, t, kind }); };
  const dayKey = new Map([...m.values()].filter((r) => r.type === 'journal' && shown.has(r.id)).map((r) => [r.title, 'p' + r.id]));
  const stepsN = new Map();
  for (const r of m.values()) {
    if (r.type !== 'todo') continue;
    if (shown.has(r.id)) {
      if (r.parent) { const up = rep(r.parent); if (up) add('p' + r.id, 'p' + up, 'tree'); }
      if (r.done) { const k = dayKey.get(String(r.done_date).substr(0, 10)); if (k) add('p' + r.id, k, 'struct'); }
    } else if (isStep(m, r) && !r.fin) {
      const up = rep(r.id);
      if (up) stepsN.set(up, (stepsN.get(up) || 0) + 1);
    }
  }
  for (const [s, t] of pairs) {
    const a = rep(s), b = typeof t === 'number' ? rep(t) : t;
    if (a && b) add(key(a), key(b), 'link');
  }
  const chatn = new Map(all(`SELECT parent_id, COUNT(*) AS n FROM posts WHERE user_id = :uid AND type = 'chat'
    AND status IN ('publish','private','draft') AND parent_id IS NOT NULL GROUP BY parent_id`, { uid }).map((r) => [r.parent_id, r.n]));
  let nodes = [];
  for (const id of shown) {
    const r = m.get(id);
    const n = { key: 'p' + id, id, type: r.folder ? 'project' : r.type, title: r.title, done: r.done, archived: r.archived, chats: chatn.get(id) || 0 };
    if (r.type === 'todo') n.steps = stepsN.get(id) || 0;
    if (r.folder) n.folder = 1;
    if (r.dir) n.dir = 1;
    if (r.event) n.event = 1;
    if (isStep(m, r)) n.step = 1;
    n.updated = r.updated;
    nodes.push(n);
  }
  nodes.sort((a, b) => a.id - b.id);
  for (const p of projectProvider(uid)) if (Number(p.id) > 0) nodes.push({ key: 'proj:' + p.id, id: p.id, type: 'project', title: p.title || p.path });
  const total = nodes.length;
  if (nodes.length > cap) {
    const deg = new Map();
    for (const e of edges.values()) if (e.kind === 'link') { deg.set(e.s, (deg.get(e.s) || 0) + 1); deg.set(e.t, (deg.get(e.t) || 0) + 1); }
    // the focus first, then the graph itself, then the focus's steps in the room left: Steps never pushes the graph out
    const must = (n) => (focus && n.id === focus ? 2 : focus && n.step && m.get(n.id)?.parent === focus ? 0 : 1);
    nodes = nodes.slice().sort((a, b) => (must(b) - must(a)) || ((deg.get(b.key) || 0) - (deg.get(a.key) || 0)) || ((b.updated || 0) - (a.updated || 0)) || (a.id - b.id))
      .slice(0, cap);
  }
  const have = new Set(nodes.map((n) => n.key));
  const kept = [...edges.values()].filter((e) => have.has(e.s) && have.has(e.t));
  if (o.mentions) { // a pair already joined by a link or the tree gets no mention edge
    const joined = new Set(kept.filter((e) => e.kind === 'link' || e.kind === 'tree').flatMap((e) => [e.s + '>' + e.t, e.t + '>' + e.s]));
    kept.push(...mentionEdges(uid, nodes, pairs, joined));
  }
  for (const n of nodes) delete n.updated;
  return { nodes, edges: kept, total, cap };
}

// Title-mention edges among the shown post nodes (bp_route_graph ?mentions=1), minus pairs already linked or in the tree. Loads the shown bodies only.
function mentionEdges(uid, nodes, pairs, joined) {
  const posts = nodes.filter((n) => n.key[0] === 'p');
  if (!posts.length) return [];
  const linked = new Set(pairs.map(([s, t]) => s + '>' + t));
  const texts = new Map();
  for (let i = 0; i < posts.length; i += 500) {
    const ids = posts.slice(i, i + 500).map((n) => Number(n.id)).join(',');
    for (const r of all(`SELECT id, content FROM posts WHERE user_id = :uid AND id IN (${ids})`, { uid })) texts.set(r.id, lc(plainText(r.content)));
  }
  const edges = [];
  for (const target of posts) {
    const title = lc(String(target.title || '').trim());
    if ([...title].length < 4) continue;
    for (const src of posts) {
      if (src.id === target.id || linked.has(src.id + '>' + target.id) || joined.has(src.key + '>' + target.key)) continue;
      if ((texts.get(src.id) || '').includes(title)) edges.push({ s: src.key, t: target.key, kind: 'mention' });
    }
  }
  return edges;
}

// The fixed label of the close line's link to the archived todo (routes/todo.js): a rename of the todo must not turn it into the title.
export const CLOSE_LINK_LABEL = 'link';
// bp_links_rename_labels(): for a renamed target, the linking posts' new content with the anchor label rewritten.
// Returns [{id, content}] for the caller to save (so revisions + reindex ride the normal save path). Reads the linking bodies only.
export function rewriteLabels(uid, targetId, newTitle, oldTitle = '') {
  const re = new RegExp(`(<a\\b[^>]*data-bp-link="${Number(targetId)}"[^>]*>)(?!${CLOSE_LINK_LABEL}</a>).*?(</a>)`, 'gsu');
  const label = escHtml(newTitle);
  const out = [];
  const src = [...sourcesOf('post', targetId)].filter((id) => id !== Number(targetId)).map(Number);
  const rows = new Map();
  const load = (ids) => { if (ids.length) for (const r of all(`SELECT id, content FROM posts WHERE user_id = :uid AND type IN ('todo','journal') AND status IN ${LIVE} AND id IN (${ids.join(',')}) ORDER BY id`, { uid })) rows.set(r.id, r.content); };
  // A project link (data-bp-proj="-<task id>") of a task with a folder: its text follows the rename only while it is still the old title or the
  // old folder path (the page inserts the title; older links hold the path); a text the member edited by hand stays (2026-12-22).
  const dir = get('SELECT full_path FROM task_dir WHERE todo = :id AND uid = :uid', { id: Number(targetId), uid });
  const projSrc = dir ? [...sourcesOf('proj', -Number(targetId))].map(Number) : [];
  const was = new Set([String(oldTitle || ''), dir?.full_path || ''].filter(Boolean).map((t) => escHtml(t)));
  const projRe = new RegExp(`(<a\\b[^>]*data-bp-proj="${-Number(targetId)}"[^>]*>)([^<]*)(</a>)`, 'gu');
  load([...new Set([...src, ...projSrc])]);
  for (const [id, text] of rows) {
    let content = src.includes(id) ? text.replace(re, (_, a, b) => a + label + b) : text;
    if (projSrc.includes(id)) content = content.replace(projRe, (m, a, t, b) => (was.has(t) ? a + label + b : m));
    if (content !== text) out.push({ id, content });
  }
  out.sort((x, y) => x.id - y.id);
  return out;
}
