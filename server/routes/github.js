// github.js (routes): github/status|connect|disconnect|repos|repo/<id>/issues plus the non-API OAuth callback page.
// Replaces mam_github_register_routes() and mam_github_callback() (member-gated, only ever the caller's data).
import { config } from '../lib/config.js';
import { loginRedirectUrl } from '../lib/spa.js';
import { unionProjects } from '../lib/registry.js';
import { archivingProjects, hasArchiving, reconcileArchives } from './archives.js';
import { githubBoot, githubConnectUrl, githubDisconnect, githubFinish, githubIssues, githubRepos } from '../lib/github.js';

// mam_route_github_repos(): the SPA's project list, archived repos left out; ?fresh=1 bypasses the cache.
// W4: registry UNION GitHub (lib/registry.js); GitHub being unconnected/unreachable only fails the call when the registry is empty too.
async function repos(req) {
  const fresh = !!req.query.fresh && req.query.fresh !== '0';
  let gh = [], err = null;
  try { gh = (await githubRepos(req.user.id, fresh)).filter((r) => !r.archived); } catch (e) { err = e; }
  // Registered projects ONLY (2026-11-11): a GitHub repo becomes a project when the member adds it (projects/create with
  // clone_url); the union still runs so a registered project that is a GitHub repo keeps its GitHub id and fields. A GitHub
  // failure surfaces only when there is nothing to show (an expired token must still disconnect the member).
  // a project that is being packed into an archive is not listed; a pack that finished while no page was open is settled here
  if (hasArchiving(req.user.id)) await reconcileArchives(req.user.id).catch(() => {});
  const packing = archivingProjects(req.user.id);
  const list = unionProjects(req.user.id, gh).filter((p) => p.registry && !packing.has(p.path));
  if (err && !list.length) throw err;
  return list;
}

export async function githubRoutes(app) {
  app.get('/github/status', (req) => githubBoot(req.user.id));
  app.get('/github/connect', (req) => ({ url: githubConnectUrl(req.user.id) }));
  app.post('/github/disconnect', async (req) => { await githubDisconnect(req.user.id); return { ok: true }; });
  app.get('/github/repos', repos);
  app.get('/github/repo/:id(^\\d+$)/issues', (req) => githubIssues(req.user.id, req.params.id));
}

// mam_github_callback(): GET /app/github/callback — always ends in a 302 to /app/?github=<result>.
export async function githubCallbackPage(app) {
  app.get('/app/github/callback', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!req.user) { // session gone mid-dance: sign in, then come straight back (the code lasts 10 min)
      const back = `${config.baseUrl}/app/github/callback?${new URLSearchParams(req.query)}`;
      return reply.redirect(loginRedirectUrl(back), 302);
    }
    const result = await githubFinish(req.user.id, req.query).catch(() => 'error:exchange');
    return reply.redirect(`${config.baseUrl}/app/?github=${encodeURIComponent(result)}`, 302);
  });
}
