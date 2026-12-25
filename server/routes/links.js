// links.js (routes): links/targets, links/proj, links/<id>, graph. Replaces bp_route_links* and bp_route_graph.
import { ApiError, ownedPost } from '../lib/posts.js';
import { graph, linkTargets, linksFor, linksForProject } from '../lib/wikilinks.js';

// links/<id>[?lists=0]: a todo/journal of the user's (a chat or a stranger's id is the same 404); lists=0 = counts + hierarchy only.
function linksOne(req) {
  const p = ownedPost(req.user.id, req.params.id);
  if (!p || p.type === 'chat') throw new ApiError(404, 'bp_not_linkable', 'No such task/journal entry.');
  return linksFor(req.user.id, p, { lists: req.query.lists !== '0' });
}

export async function linkRoutes(app) {
  app.get('/links/targets', (req) => linkTargets(req.user.id));
  app.get('/links/proj', (req) => linksForProject(req.user.id, parseInt(req.query.id, 10) || 0));
  app.get('/links/:id(^\\d+$)', linksOne);
  // graph?mentions=1&steps=1&focus=<id>&finished=1 (lib/wikilinks.js graph: the reduced node set is made here, not on the page)
  const on = (v) => !!v && v !== '0';
  app.get('/graph', (req) => graph(req.user.id, { mentions: on(req.query.mentions), steps: on(req.query.steps), finished: on(req.query.finished),
    focus: parseInt(req.query.focus, 10) || 0 }));
}
