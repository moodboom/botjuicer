// import.js (routes): bring a member's own outline into their todos, inside the api gate (session user, CSRF on writes). Touches only the
// database (no sandbox), so every signed-in member has it.
//   POST import/opml { name, data (base64), completed?, dry? } (JSON, or multipart with the file) ->
//     { ok, dry, parent_id, parent_title, created, done, skipped_completed, dropped }
// One new parent todo, one child per top-level bullet (lib/opml.js has the mapping). All or nothing in ONE transaction, and refused
// up front (nothing written) when the open-todo cap or the 5,000-todo limit says no.
import fastifyMultipart from '@fastify/multipart';
import { ApiError, createPost, mysqlNow, setMeta } from '../lib/posts.js';
import { tx, get } from '../lib/db.js';
import { capsOf } from '../lib/caps.js';
import { limitsOf } from '../lib/tiers.js';
import { recentsAdd } from '../lib/recents.js';
import { MAX_BYTES, OpmlError, parseOpml, planImport } from '../lib/opml.js';
import { blobBody } from './claw.js';

const MAX_TODOS = 5000;
const B64 = /^[A-Za-z0-9+/=\s]*$/;
const BODY_LIMIT = 16 * 1024 * 1024; // the file as base64 (+4/3) in JSON outgrows Fastify's 1 MiB default
const truthy = (v) => v === true || v === 1 || v === '1' || String(v).toLowerCase() === 'true';
const num = (n) => n.toLocaleString('en-US');

async function opml(req) {
  const uid = req.user.id, b = await blobBody(req, 'data');
  const data = typeof b.data === 'string' ? b.data : '';
  // The size is checked on the base64 text and again on the bytes, both BEFORE anything is parsed.
  if (!data) throw new ApiError(400, 'bp_import_file', 'Choose an outline file to import.');
  if (data.length > Math.ceil(MAX_BYTES / 3) * 4 + 16 || !B64.test(data)) throw new ApiError(413, 'bp_import_size', 'The file is larger than 10 MB, or is not a file.');
  const buf = Buffer.from(data, 'base64');
  if (buf.length > MAX_BYTES) throw new ApiError(413, 'bp_import_size', 'The file is larger than 10 MB.');
  let plan;
  try {
    plan = planImport(parseOpml(buf.toString('utf8')), { completed: truthy(b.completed), fileName: String(b.name ?? b._filename ?? '').slice(0, 255), today: mysqlNow().slice(0, 10) });
  } catch (e) {
    if (e instanceof OpmlError) throw new ApiError(400, 'bp_import_file', e.message);
    throw e;
  }
  const { todos } = plan;
  if (!todos.length) throw new ApiError(400, 'bp_import_empty', 'The file has no outline items to import.');
  if (todos.length > MAX_TODOS) throw new ApiError(413, 'bp_import_too_many', `The file has ${num(todos.length)} top-level items; one import takes at most ${num(MAX_TODOS)}.`);
  // The parent and every child that is not done count as open (done ones are archived, as when a member closes a todo).
  const need = 1 + todos.filter((t) => !t.done).length, { used, max } = capsOf(uid).todos;
  if (max > 0 && used + need > max) {
    throw new ApiError(409, 'mam_tier_todos', `The file holds ${num(need)} open tasks (with the one that holds them), and your plan (${limitsOf(uid).name}) has room for ${num(Math.max(0, max - used))} more - finish or archive some, or upgrade your plan.`);
  }
  const out = { ok: true, dry: truthy(b.dry), parent_id: 0, parent_title: plan.parentTitle, created: todos.length, done: todos.filter((t) => t.done).length, skipped_completed: plan.skippedCompleted, dropped: plan.dropped };
  if (out.dry) return out;
  // Through createPost, so links, the revision and the change rev behave as for a typed todo. Its own cap check (a count per call) stays: the
  // up-front check above makes it pass, and it is still cheap (3,000 children take well under a second).
  const base = (get("SELECT MAX(menu_order) AS m FROM posts WHERE user_id = :uid AND type = 'todo'", { uid }).m || 0) + 10; // the end of the list, like a new todo
  const now = mysqlNow();
  out.parent_id = tx(() => {
    const parent = createPost(uid, 'todo', { title: plan.parentTitle, status: 'publish', menu_order: base });
    todos.forEach((t, i) => {
      const row = createPost(uid, 'todo', { title: t.title, content: t.content, status: t.done ? 'bp_archived' : 'publish', parent: parent.id, menu_order: base + 1 + i });
      if (t.done) { setMeta(row.id, '_todo_done', 1); setMeta(row.id, '_todo_done_date', now); }
    });
    return parent.id;
  });
  recentsAdd(uid, 'todo', out.parent_id, plan.parentTitle); // the parent only, not 5,000 children
  return out;
}

export async function importRoutes(app) {
  await app.register(fastifyMultipart, { limits: { fileSize: MAX_BYTES, files: 1, fields: 10 } });
  app.post('/import/opml', { bodyLimit: BODY_LIMIT }, opml);
}
