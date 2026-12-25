// versions.js (routes): the saved versions of a todo or a journal day (lib/versions.js), for the page's History panel and its undo.
//   GET  posts/<id>/versions                 -> [{ id, at, by, title, size, excerpt }] newest first
//   GET  posts/<id>/versions/<vid>           -> { id, at, title, content }
//   POST posts/<id>/versions/<vid>/restore   -> { ok, id, content, content_rev, title, before, after }   (the replaced state is version `before`)
// 404 for a post that is not the member's, is in the trash, or is not a todo / journal day, and for a version of another post.
import { getVersion, listVersions, restoreVersion } from '../lib/versions.js';

const ID = '/posts/:id(^\\d+$)/versions';
export async function versionRoutes(app) {
  app.get(ID, (req) => listVersions(req.user.id, req.params.id));
  app.get(`${ID}/:vid(^\\d+$)`, (req) => getVersion(req.user.id, req.params.id, req.params.vid));
  app.post(`${ID}/:vid(^\\d+$)/restore`, (req) => restoreVersion(req.user.id, req.params.id, req.params.vid));
}
