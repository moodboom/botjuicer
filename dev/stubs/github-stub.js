// github-stub.js: a tiny fake GitHub (OAuth pages + REST) for dev/node-projects.sh. Usage: node github-stub.js <port>
// MAM_GITHUB_API and MAM_GITHUB_OAUTH both point here. /__stub/revoked lists grants revoked via DELETE.
import { createServer } from 'node:http';

const PORT = Number(process.argv[2]) || 0;
const TOKEN = 'gho_stubtoken';
const revoked = [];
const me = { login: 'octoalice', id: 1001, html_url: 'https://github.com/octoalice', avatar_url: 'https://avatars.example/octoalice.png' };
const repo = (id, owner, oid, name, extra = {}) => ({
  id, name, full_name: `${owner}/${name}`, owner: { login: owner, id: oid }, html_url: `https://github.com/${owner}/${name}`,
  ssh_url: `git@github.com:${owner}/${name}.git`, clone_url: `https://github.com/${owner}/${name}.git`,
  description: `${name} repo`, archived: false, pushed_at: '2026-10-01T00:00:00Z', ...extra,
});
const REPOS = [repo(11, 'octoalice', 1001, 'notes'), repo(12, 'acme-org', 2002, 'tools'), repo(13, 'octoalice', 1001, 'oldstuff', { archived: true })];
const ISSUES = [
  { number: 7, title: 'First bug', state: 'open', html_url: 'https://github.com/octoalice/notes/issues/7', labels: [{ name: 'bug' }, 'plain'], updated_at: '2026-10-02T00:00:00Z' },
  { number: 8, title: 'A pull request', state: 'open', html_url: 'https://github.com/octoalice/notes/pull/8', labels: [], pull_request: {}, updated_at: '2026-10-03T00:00:00Z' },
];

const body = (req) => new Promise((ok) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => ok(b)); });
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
const page = (list, q) => (Number(q.get('page') || 1) === 1 ? list : []);

async function handle(req, res) {
  const u = new URL(req.url, 'http://stub');
  const p = u.pathname, q = u.searchParams;
  if (p === '/login/oauth/authorize') { // the fake authorize page: instantly "approve"
    res.writeHead(302, { Location: `${q.get('redirect_uri')}?code=stubcode&state=${encodeURIComponent(q.get('state'))}` });
    return res.end();
  }
  if (p === '/login/oauth/access_token') {
    const form = new URLSearchParams(await body(req));
    return form.get('code') === 'stubcode' ? send(res, 200, { access_token: TOKEN, scope: 'repo,read:user', token_type: 'bearer' }) : send(res, 200, { error: 'bad_verification_code' });
  }
  if (p === '/__stub/revoked') return send(res, 200, revoked);
  if (req.method === 'DELETE' && p.startsWith('/applications/')) { revoked.push(JSON.parse(await body(req)).access_token); return send(res, 204); }
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, { message: 'Bad credentials' });
  if (p === '/user') return send(res, 200, me);
  if (p === '/user/orgs') return send(res, 200, page([{ id: 2002, login: 'acme-org' }], q));
  if (p === '/user/repos' && req.method === 'GET') return send(res, 200, page(REPOS, q));
  if (p === '/user/repos' && req.method === 'POST') { const b = JSON.parse(await body(req)); return send(res, 201, repo(99, 'octoalice', 1001, b.name)); }
  const m = /^\/repositories\/(\d+)$/.exec(p);
  if (m) { const r = REPOS.find((x) => x.id === Number(m[1])); return r ? send(res, 200, r) : send(res, 404, { message: 'Not Found' }); }
  if (/^\/repos\/[^/]+\/[^/]+\/issues$/.test(p)) return send(res, 200, ISSUES);
  if (/^\/repos\/[^/]+\/[^/]+\/contents\//.test(p) && req.method === 'PUT') return send(res, 201, { content: {} });
  if (req.method === 'PATCH' && /^\/repos\/[^/]+\/[^/]+$/.test(p)) return send(res, 200, JSON.parse(await body(req)));
  if (req.method === 'POST' && /^\/repos\/[^/]+\/[^/]+\/transfer$/.test(p)) return send(res, 202, {});
  return send(res, 404, { message: 'Not Found' });
}

createServer((req, res) => handle(req, res).catch((e) => send(res, 500, { message: String(e) }))).listen(PORT, '127.0.0.1');
