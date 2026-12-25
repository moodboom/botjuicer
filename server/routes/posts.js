// posts.js (routes): the bp/v1 posts facade — {todo|journal}[/<id>] list/create/get/update/delete with the WP post
// JSON subset app.js reads. Replaces bp_posts_facade_register + bp_rest_owner_gate + WP_REST_Posts_Controller.
import { TYPES, createPost, deletePost, isStale, listPosts, requirePost, staleBody, toWpPost, updatePost } from '../lib/posts.js';
import { recentsAdd } from '../lib/recents.js';

const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

// GET /<type>: a JSON array plus X-WP-Total / X-WP-TotalPages.
function list(type) {
  return (req, reply) => {
    const { rows, total, pages } = listPosts(req.user.id, type, req.query);
    reply.header('X-WP-Total', total).header('X-WP-TotalPages', pages);
    return rows.map((r) => toWpPost(r));
  };
}
// POST /<type>: create (201 like core).
function create(type) {
  return (req, reply) => {
    const p = createPost(req.user.id, type, body(req));
    if (type === 'todo' && p.status === 'publish') recentsAdd(req.user.id, 'todo', Number(p.id), String(p.title || '')); // a new todo is at the top of the recents at once
    return reply.code(201).send(toWpPost(p));
  };
}
// GET /<type>/<id>.
function one(type) { return (req) => toWpPost(requirePost(req.user.id, req.params.id, type)); }
// POST /<type>/<id>: partial update.
// With `base` (the content_rev the client loaded) a content write is guarded: 409 + the current state when the body moved on.
function update(type) {
  return (req, reply) => {
    const row = requirePost(req.user.id, req.params.id, type), b = body(req);
    if (isStale(row, b.base)) return reply.code(409).send(staleBody(row, 'This entry changed elsewhere since you loaded it.'));
    return toWpPost(updatePost(req.user.id, row, b));
  };
}
// DELETE /<type>/<id>[?force=true]: trash -> the post; force -> {deleted, previous}.
function remove(type) {
  return (req) => {
    const row = requirePost(req.user.id, req.params.id, type);
    const force = ['true', '1'].includes(String(req.query.force));
    if (!force) return toWpPost(deletePost(req.user.id, row, false));
    const previous = toWpPost(row);
    deletePost(req.user.id, row, true);
    return { deleted: true, previous };
  };
}

export async function postRoutes(app) {
  for (const type of TYPES) {
    const id = `/${type}/:id(^\\d+$)`;
    app.get(`/${type}`, list(type));
    app.post(`/${type}`, create(type));
    app.get(id, one(type));
    app.post(id, update(type));
    app.put(id, update(type));
    app.patch(id, update(type));
    app.delete(id, remove(type));
  }
}
