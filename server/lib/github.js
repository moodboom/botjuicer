// github.js: bring-your-own GitHub — OAuth, the sealed token, the API client, repos and issues. Replaces
// includes/github.php. The token lives sealed in user_kv `github_token`; login/avatar/id in user_kv `github`.
import { randomBytes } from 'node:crypto';
import { config, brandSlug } from './config.js';
import { delUserKv, getUserKv, setUserKv } from './db.js';
import { ApiError } from './posts.js';
import { seal, unseal } from './seal.js';

const REPO_TTL = 5 * 60 * 1000;
const UA = brandSlug(); // GitHub wants a user agent that names the caller: the site's name (MAM_BRAND) as one word
const repoCache = new Map(); // uid -> { at, list }   (the bp_gh_repos transient)

// mam_github_configured(): both halves of the OAuth app are set.
export const githubConfigured = () => !!(config.githubClientId && config.githubClientSecret);
// mam_github_callback_url(): must equal the OAuth app's registered callback.
export const callbackUrl = () => `${config.baseUrl}/app/github/callback`; // must equal the Authorization callback URL registered in the GitHub OAuth app

// mam_github_token(): the unsealed token, '' when not connected.
export const githubToken = (uid) => unseal(getUserKv(uid, 'github_token', ''));
// mam_github_meta(): { login, id, avatar_url, scopes, connected_at } or {}.
export const githubMeta = (uid) => getUserKv(uid, 'github', {}) || {};

// mam_github_forget(): drop token, meta, pending state and the repo cache.
export function githubForget(uid) {
  for (const k of ['github_token', 'github', 'github_state']) delUserKv(uid, k);
  repoCache.delete(uid);
}

// mam_github_boot(): BOOT.github / github/status.
export function githubBoot(uid) {
  return { configured: githubConfigured(), connected: githubToken(uid) !== '', login: githubMeta(uid).login || '' };
}

// The GitHub error mapping of mam_github_api(): unreachable 502, 4xx/5xx -> 404|502, an expired token is forgotten.
// A revoked token answers 422 (PHP's 401 would make the SPA's api() bounce the member to the login page).
async function call(uid, method, url, { body, query, headers } = {}) {
  const u = new URL(url);
  for (const [k, v] of Object.entries(query || {})) u.searchParams.set(k, String(v));
  let res;
  try {
    res = await fetch(u, {
      method, signal: AbortSignal.timeout(20000),
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': UA, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) { throw new ApiError(502, 'bp_gh_unreachable', `Could not reach GitHub: ${e.message}`); }
  const data = await res.json().catch(() => null);
  if (res.status === 401 && uid) {
    githubForget(uid);
    throw new ApiError(422, 'bp_gh_auth', 'Your GitHub connection expired or was revoked — reconnect in ⚙ Settings.');
  }
  if (res.status >= 400) throw new ApiError(res.status === 404 ? 404 : 502, 'bp_gh_status', 'GitHub: ' + (data?.message || `HTTP ${res.status}`));
  return data && typeof data === 'object' ? data : [];
}

// mam_github_api(): a REST call as the member (Bearer token); throws ApiError.
export function ghApi(uid, method, path, body = null, query = {}) {
  if (!githubConfigured()) throw new ApiError(503, 'bp_gh_unconfigured', 'GitHub sign-in is not configured on this server.');
  const token = githubToken(uid);
  if (!token) throw new ApiError(403, 'bp_gh_not_connected', 'Connect your GitHub account in ⚙ Settings first.');
  return call(uid, method, `${config.githubApi}/${path.replace(/^\/+/, '')}`, { body, query, headers: { Authorization: `Bearer ${token}` } });
}

// mam_github_paged(): every page of a list endpoint (per_page 100, at most 5 pages).
export async function ghPaged(uid, path, query = {}) {
  let out = [];
  for (let page = 1; page <= 5; page++) {
    const part = await ghApi(uid, 'GET', path, null, { ...query, per_page: 100, page });
    const rows = Array.isArray(part) ? part : [];
    out = out.concat(rows);
    if (rows.length < 100) break;
  }
  return out;
}

// mam_github_canonical(): the member's own repos are top level (`scripts`), others keep owner/repo.
const canonical = (uid, r) => {
  const owner = r.owner?.login || '';
  return owner && owner.toLowerCase() === (githubMeta(uid).login || '').toLowerCase() ? String(r.name) : String(r.full_name);
};

// The shared repo shape of github/repos (full) and mam_github_repo() (short).
const shapeRepo = (uid, r) => ({
  id: Number(r.id), name: String(r.name), path: canonical(uid, r), full_name: String(r.full_name),
  owner: r.owner?.login || '', owner_id: Number(r.owner?.id) || 0, web_url: String(r.html_url),
  ssh_url: r.ssh_url || '', clone_url: r.clone_url || '', board_url: `${r.html_url}/issues`,
  description: r.description || '', archived: !!r.archived, pushed_at: r.pushed_at || '',
});

// mam_github_repos(): the member's repos (every affiliation), 5-minute cache.
export async function githubRepos(uid, fresh = false) {
  const hit = repoCache.get(uid);
  if (!fresh && hit && Date.now() - hit.at < REPO_TTL) return hit.list;
  const data = await ghPaged(uid, '/user/repos', { affiliation: 'owner,collaborator,organization_member', sort: 'full_name' });
  const list = data.map((r) => shapeRepo(uid, r));
  repoCache.set(uid, { at: Date.now(), list });
  return list;
}
export const dropRepoCache = (uid) => repoCache.delete(uid);
// Sync peek for the wikilinks provider (null when never loaded).
export const cachedRepos = (uid) => repoCache.get(uid)?.list || null;

// mam_github_repo(): one repo by numeric id (cached list, else GET /repositories/{id}).
export async function githubRepo(uid, id) {
  try {
    const hit = (await githubRepos(uid)).find((r) => r.id === Number(id));
    if (hit) return hit;
  } catch { /* fall through to the direct lookup, which reports the real error */ }
  return shapeRepo(uid, await ghApi(uid, 'GET', `/repositories/${Number(id)}`));
}

// mam_route_github_issues(): open issues, lightly shaped, pull requests excluded.
export async function githubIssues(uid, id) {
  const repo = await githubRepo(uid, id);
  const data = await ghApi(uid, 'GET', `/repos/${repo.full_name}/issues`, null, { state: 'open', per_page: 50, sort: 'updated' });
  return (Array.isArray(data) ? data : []).filter((i) => !i.pull_request).map((i) => ({
    iid: Number(i.number), title: String(i.title), state: String(i.state), web_url: String(i.html_url),
    labels: (i.labels || []).map((l) => (typeof l === 'object' ? String(l.name) : String(l))), updated_at: i.updated_at || '',
  }));
}

// mam_route_github_connect(): the authorize URL, with a 10-minute single-use state kept per member.
export function githubConnectUrl(uid) {
  if (!githubConfigured()) throw new ApiError(503, 'bp_gh_unconfigured', 'GitHub sign-in is not configured on this server.');
  const state = randomBytes(16).toString('hex');
  setUserKv(uid, 'github_state', { state, exp: Date.now() + 10 * 60 * 1000 });
  const q = new URLSearchParams({ client_id: config.githubClientId, redirect_uri: callbackUrl(), scope: 'repo read:user', state });
  return `${config.githubOauth}/login/oauth/authorize?${q}`;
}

// The state check of mam_github_callback(): consumed on every attempt, constant shape.
function takeState(uid, given) {
  const want = getUserKv(uid, 'github_state', null);
  delUserKv(uid, 'github_state');
  return !!(given && want && want.exp > Date.now() && want.state === given);
}

// mam_github_callback(): finish the OAuth dance; returns the `?github=` result ('connected' or 'error:<code>').
export async function githubFinish(uid, q) {
  if (!githubConfigured()) return 'error:unconfigured';
  if (q.error) return 'error:denied';
  if (!takeState(uid, String(q.state || ''))) return 'error:state';
  if (!q.code) return 'error:code';
  const tok = await exchange(String(q.code));
  if (!tok?.access_token) return 'error:exchange';
  setUserKv(uid, 'github_token', seal(tok.access_token)); // store first so ghApi can use it
  setUserKv(uid, 'github', { login: '', id: 0, avatar_url: '', scopes: tok.scope || '', connected_at: Math.floor(Date.now() / 1000) });
  try {
    const me = await ghApi(uid, 'GET', '/user');
    if (!me.login) throw new Error('no login');
    setUserKv(uid, 'github', { ...githubMeta(uid), login: String(me.login), id: Number(me.id) || 0, avatar_url: me.avatar_url || '' });
  } catch { githubForget(uid); return 'error:whoami'; }
  repoCache.delete(uid);
  return 'connected';
}

// The code -> token exchange (POST access_token); null on any failure.
async function exchange(code) {
  try {
    const res = await fetch(`${config.githubOauth}/login/oauth/access_token`, {
      method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { Accept: 'application/json', 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: config.githubClientId, client_secret: config.githubClientSecret, code, redirect_uri: callbackUrl() }),
    });
    return await res.json();
  } catch { return null; }
}

// mam_route_github_disconnect(): revoke the grant at GitHub (best-effort), then forget the token.
export async function githubDisconnect(uid) {
  const token = githubToken(uid);
  if (token && githubConfigured()) {
    const basic = Buffer.from(`${config.githubClientId}:${config.githubClientSecret}`).toString('base64');
    await call(0, 'DELETE', `${config.githubApi}/applications/${encodeURIComponent(config.githubClientId)}/grant`,
      { body: { access_token: token }, headers: { Authorization: `Basic ${basic}` } }).catch(() => {});
  }
  githubForget(uid);
}
