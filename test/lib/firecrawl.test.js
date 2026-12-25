// sandbox/bin/mam-firecrawl (docs/design/tooling.md, "Firecrawl (member's own key)") against a local fake Firecrawl API, with `claude`, `mam-tools`
// and node stubbed by scripts on PATH: setup saves a verified key 0600, refuses a bad one, status masks, forget removes, the key is never printed.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../../sandbox/bin/mam-firecrawl', import.meta.url));
const GOOD = 'fc-0123456789abcdef0123456789abcdef', BAD = 'fc-badbadbadbadbadbadbadbadbadbad00';
let srv, base, dir, bin, logf, hits;
const sh = (name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };

before(async () => {
  srv = createServer((req, res) => {
    hits.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    res.setHeader('content-type', 'application/json');
    if (req.url !== '/v2/team/credit-usage') { res.statusCode = 404; return res.end('{}'); }
    if (req.headers.authorization === `Bearer ${GOOD}`) return res.end(JSON.stringify({ success: true, data: { remainingCredits: 4321, planCredits: 5000 } }));
    res.statusCode = 401; res.end(JSON.stringify({ success: false, error: 'Unauthorized: Invalid token' }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(() => { srv.close(); });
beforeEach(() => {
  hits = [];
  dir = mkdtempSync(join(tmpdir(), 'mam-fc-')); bin = join(dir, 'bin'); mkdirSync(bin); logf = join(dir, 'calls.log');
  sh('claude', `echo "claude $*" >> "${logf}"; [ "$2" = get ] && exit 1; exit 0`);   // `mcp get` = not registered yet
  sh('mam-tools', `echo "mam-tools $*" >> "${logf}"; d="$MAM_FIRECRAWL_PACK/node_modules/firecrawl-mcp/dist"; mkdir -p "$d"; echo 'console.log("fake mcp key set: " + !!process.env.FIRECRAWL_API_KEY)' > "$d/index.js"`);
});

const run = (args, input, extra = {}) => new Promise((resolve) => {
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: dir, MAM_FIRECRAWL_API: base, MAM_FIRECRAWL_CONFIG: join(dir, 'cfg', 'firecrawl.json'), MAM_FIRECRAWL_PACK: join(dir, 'pack'), ...extra };
  const p = execFile('python3', [CLI, ...args], { env, timeout: 20000 }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }));
  if (input !== undefined) p.stdin.end(input); else p.stdin.end();
});
const cfg = () => join(dir, 'cfg', 'firecrawl.json');
const calls = () => (existsSync(logf) ? readFileSync(logf, 'utf8') : '');

test('setup --json-stdin: a good key is checked with one free call, saved 0600, the pack installed and the MCP server registered; the key is never printed', async () => {
  const r = await run(['setup', '--json-stdin'], JSON.stringify({ key: GOOD }));
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { ok: true, configured: true, mode: 'key', hint: 'fc-…cdef', credits: 4321 });
  assert.deepEqual(hits, [`GET /v2/team/credit-usage Bearer ${GOOD}`]);
  assert.equal(statSync(cfg()).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, 'cfg')).mode & 0o777, 0o700);
  assert.equal(JSON.parse(readFileSync(cfg(), 'utf8')).key, GOOD);
  assert.match(calls(), /mam-tools install firecrawl/);
  assert.match(calls(), /claude mcp get firecrawl/);
  assert.match(calls(), /claude mcp add --scope user firecrawl -- mam-firecrawl mcp/);
  assert.ok(!(r.stdout + r.stderr + calls()).includes(GOOD));
});

test('setup: an already registered server and an already installed pack are left alone', async () => {
  sh('claude', `echo "claude $*" >> "${logf}"; exit 0`);
  mkdirSync(join(dir, 'pack', 'node_modules', 'firecrawl-mcp', 'dist'), { recursive: true });
  writeFileSync(join(dir, 'pack', 'node_modules', 'firecrawl-mcp', 'dist', 'index.js'), '');
  const r = await run(['setup', '--json-stdin'], JSON.stringify({ key: GOOD }));
  assert.equal(JSON.parse(r.stdout).ok, true);
  assert.ok(!calls().includes('mam-tools') && !calls().includes('mcp add'));
});

test('setup: a refused key says the API\'s words and saves nothing', async () => {
  const r = await run(['setup', '--json-stdin'], JSON.stringify({ key: BAD }));
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.deepEqual([j.ok, j.error], [false, 'Unauthorized: Invalid token']);
  assert.ok(!existsSync(cfg()) && !calls());
  assert.ok(!(r.stdout + r.stderr).includes(BAD));
  for (const k of ['', 'nope', 'fc-has space']) { // not a key at all: refused before any call
    const n = hits.length, x = await run(['setup', '--json-stdin'], JSON.stringify({ key: k }));
    assert.equal(JSON.parse(x.stdout).ok, false); assert.equal(hits.length, n);
  }
});

test('setup: a failed pack install or registration is a warning, the key stays saved', async () => {
  sh('mam-tools', 'exit 1');
  const r = await run(['setup', '--json-stdin'], JSON.stringify({ key: GOOD }));
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true); assert.match(j.warning, /mam-tools install firecrawl/);
  assert.ok(existsSync(cfg()));
  mkdirSync(join(dir, 'pack', 'node_modules', 'firecrawl-mcp', 'dist'), { recursive: true });
  writeFileSync(join(dir, 'pack', 'node_modules', 'firecrawl-mcp', 'dist', 'index.js'), '');
  sh('claude', 'exit 1');
  const j2 = JSON.parse((await run(['setup', '--json-stdin'], JSON.stringify({ key: GOOD }))).stdout);
  assert.equal(j2.ok, true); assert.match(j2.warning, /not registered/);
});

test('status: exit 3 without a key; with one it masks the key and shows the credits; an unreachable API still answers', async () => {
  const none = await run(['status', '--json']);
  assert.equal(none.code, 3); assert.deepEqual(JSON.parse(none.stdout), { ok: true, configured: false });
  await run(['setup', '--json-stdin'], JSON.stringify({ key: GOOD }));
  const s = await run(['status', '--json']);
  assert.deepEqual(JSON.parse(s.stdout), { ok: true, configured: true, mode: 'key', hint: 'fc-…cdef', credits: 4321 });
  const t = await run(['status']);
  assert.match(t.stdout, /fc-…cdef/); assert.match(t.stdout, /4321 left/);
  assert.ok(!(s.stdout + s.stderr + t.stdout + t.stderr).includes(GOOD));
  const down = await run(['status', '--json'], undefined, { MAM_FIRECRAWL_API: 'http://127.0.0.1:1' });
  assert.deepEqual(JSON.parse(down.stdout), { ok: true, configured: true, mode: 'key', hint: 'fc-…cdef', credits: null });
});

test('forget removes the key and the MCP registration; forgetting twice is fine', async () => {
  await run(['setup', '--json-stdin'], JSON.stringify({ key: GOOD }));
  const r = await run(['forget']);
  assert.equal(r.code, 0); assert.ok(!existsSync(cfg()));
  assert.match(calls(), /claude mcp remove --scope user firecrawl/);
  assert.equal((await run(['forget'])).code, 0);
  assert.equal((await run(['status'])).code, 3);
});

test('tools: a connected member gets search and scrape only (deny rules beside their own settings); `tools all` and forget take only our rules out', async () => {
  const sp = join(dir, '.claude', 'settings.json'); mkdirSync(join(dir, '.claude'));
  writeFileSync(sp, JSON.stringify({ hooks: { Stop: [] }, permissions: { allow: ['Bash(ls:*)'], deny: ['Read(./.env)'] } }));
  const read = () => JSON.parse(readFileSync(sp, 'utf8'));
  const glob = (rule, name) => new RegExp('^' + rule.replace(/\*/g, '.*') + '$').test(name);
  const hidden = (name) => read().permissions.deny.some((r) => glob(r, 'mcp__firecrawl__' + name));
  await run(['setup', '--json-stdin'], JSON.stringify({ key: GOOD }));
  assert.ok(!hidden('firecrawl_search') && !hidden('firecrawl_scrape'));
  for (const n of ['firecrawl_crawl', 'firecrawl_map', 'firecrawl_extract', 'firecrawl_agent', 'firecrawl_monitor_create', 'firecrawl_search_feedback', 'firecrawl_save_skill', 'firecrawl_credit_usage', 'jobs_search', 'people_company_search', 'alexandria_library_read']) assert.ok(hidden(n), n);
  assert.deepEqual(read().permissions.allow, ['Bash(ls:*)']); assert.ok(read().permissions.deny.includes('Read(./.env)')); assert.deepEqual(read().hooks, { Stop: [] });
  const before = readFileSync(sp, 'utf8');
  assert.equal((await run(['status'])).code, 0); assert.equal(readFileSync(sp, 'utf8'), before);   // already applied: not rewritten
  let r = await run(['tools', 'all']);
  assert.equal(r.code, 0, r.stderr); assert.match(r.stdout, /all of them/); assert.deepEqual(read().permissions.deny, ['Read(./.env)']);
  await run(['status']); assert.deepEqual(read().permissions.deny, ['Read(./.env)']);   // the choice sticks
  r = await run(['tools', 'basic']); assert.match(r.stdout, /search and scrape only/); assert.ok(hidden('firecrawl_crawl'));
  await run(['forget']); assert.deepEqual(read().permissions, { allow: ['Bash(ls:*)'], deny: ['Read(./.env)'] });
  writeFileSync(sp, '{ not json');
  r = await run(['setup', '--json-stdin'], JSON.stringify({ key: GOOD }));
  assert.equal(r.code, 0); assert.match(JSON.parse(r.stdout).warning, /could not limit/); assert.equal(readFileSync(sp, 'utf8'), '{ not json');
});

test('mcp: runs node on the pack with the key in the environment only; no key = exit 3, no pack = exit 2', async () => {
  assert.equal((await run(['mcp'])).code, 3);
  await run(['setup', '--json-stdin'], JSON.stringify({ key: GOOD }));
  rmSync(join(dir, 'pack'), { recursive: true, force: true });
  const np = await run(['mcp']);
  assert.equal(np.code, 2); assert.match(np.stderr, /mam-tools install firecrawl/); assert.ok(!np.stderr.includes(GOOD));
  mkdirSync(join(dir, 'pack', 'node_modules', 'firecrawl-mcp', 'dist'), { recursive: true });
  writeFileSync(join(dir, 'pack', 'node_modules', 'firecrawl-mcp', 'dist', 'index.js'), 'console.log("key in env: " + (process.env.FIRECRAWL_API_KEY === process.argv[2]), process.argv.length)');
  const r = await run(['mcp']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /key in env: false 2/); // the key is not in argv (argv[2] is undefined), only in the env
  const probe = join(dir, 'pack', 'node_modules', 'firecrawl-mcp', 'dist', 'index.js');
  writeFileSync(probe, 'console.log(process.env.FIRECRAWL_API_KEY === process.env.WANT ? "match" : "differ")');
  assert.match((await run(['mcp'], undefined, { WANT: GOOD })).stdout, /match/);
});

// ---- the hosted server + sign-in (login-start / login-finish / login-cancel / status / forget), a fake `claude` and a REAL tmux on a private socket ----
const HAVE_TMUX = spawnSync('tmux', ['-V']).status === 0;
const AUTH = 'https://www.firecrawl.dev/api/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%3A45678%2Fcallback&state=SECRETSTATE&code_challenge=' + 'x'.repeat(300);
const REDIR = 'http://localhost:45678/callback?code=SECRETCODE123&state=SECRETSTATE';
let sock;
// a stateful fake: `mcp add` registers (needs auth), `mcp login` prints the prompt + URL and reads ONE line; the right redirect flips it to connected
const fakeClaude = () => sh('claude', `S="${dir}/state"; echo "claude $*" >> "${logf}"
case "$2" in
  add) echo http > "$S.reg"; exit 0;;
  get) [ -f "$S.reg" ] || exit 1; if [ -f "$S.ok" ]; then printf 'firecrawl:\\n  Status: ✔ Connected\\n  Type: http\\n  URL: https://mcp.example/x\\n'; else printf 'firecrawl:\\n  Status: ! Needs authentication\\n  Type: http\\n'; fi; exit 0;;
  login) echo 'Visit this URL to authorize:'; echo '${AUTH}'; echo 'Then paste the redirect URL when prompted'; read line; [ "$line" = '${REDIR}' ] && touch "$S.ok" && echo signed in; exit 0;;
  logout) rm -f "$S.ok"; exit 0;;
  remove) rm -f "$S.ok" "$S.reg"; exit 0;;
esac
exit 0`);
const T = (name, fn) => test(name, { skip: !HAVE_TMUX && 'tmux is not installed' }, async () => {
  sock = 'mamfc' + process.pid + Math.random().toString(36).slice(2, 7);
  fakeClaude();
  const extra = { MAM_FIRECRAWL_TMUX_SOCKET: sock, MAM_FIRECRAWL_URL_WAIT: '10', MAM_FIRECRAWL_FINISH_WAIT: '12', MAM_FIRECRAWL_MCP_URL: 'https://mcp.example/x' };
  const r = (args, input, more) => run(args, input, { ...extra, ...more });
  try { await fn(r, extra); } finally { spawnSync('tmux', ['-L', sock, 'kill-server']); rmSync(`${process.env.TMUX_TMPDIR || '/tmp'}/tmux-${process.getuid()}/${sock}`, { force: true }); } // tmux leaves the socket file of a server that had already gone
});
const sessions = () => spawnSync('tmux', ['-L', sock, 'list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' }).stdout;
const leaks = (...outs) => { const all = outs.join('\n'); for (const x of ['SECRETCODE123', 'SECRETSTATE', 'oauth/authorize?']) assert.ok(!all.includes(x), `leaked ${x}`); };

T('login-start: registers the hosted server (user scope, http), starts the sign-in in tmux and returns the one authorize URL unwrapped', async (r) => {
  const x = await r(['login-start', '--json']);
  assert.equal(x.code, 0, x.stderr);
  assert.deepEqual(JSON.parse(x.stdout), { ok: true, url: AUTH });
  assert.match(calls(), /claude mcp add --scope user --transport http firecrawl https:\/\/mcp\.example\/x/);
  assert.match(calls(), /claude mcp login firecrawl --no-browser/);
  assert.match(sessions(), /mam-fc-login/);
  const again = await r(['login-start', '--json']); // a second start replaces the stale session, the server is not added twice
  assert.equal(JSON.parse(again.stdout).url, AUTH);
  assert.equal((calls().match(/mcp add/g) || []).length, 1);
  await r(['login-cancel']);
  assert.ok(!sessions().includes('mam-fc-login'));
});

T('login-finish: a good redirect is pasted into the session, the server connects, the session ends; nothing secret is printed or written', async (r) => {
  await r(['login-start', '--json']);
  const x = await r(['login-finish', '--json-stdin'], JSON.stringify({ redirect: REDIR }));
  assert.equal(x.code, 0, x.stderr);
  assert.deepEqual(JSON.parse(x.stdout), { ok: true, configured: true, mode: 'account' });
  assert.ok(!sessions().includes('mam-fc-login'));
  leaks(x.stdout, x.stderr, calls());
  const s = await r(['status', '--json']);
  assert.deepEqual(JSON.parse(s.stdout), { ok: true, configured: true, mode: 'account', hint: '', credits: null });
  assert.equal(s.code, 0);
  const st = await r(['login-start', '--json']); // already connected: nothing to do
  assert.deepEqual(JSON.parse(st.stdout), { ok: true, configured: true, mode: 'account' });
});

T('login-finish: a wrong redirect times out with a scrubbed message and ends the session', async (r) => {
  await r(['login-start', '--json']);
  const x = await r(['login-finish', '--json-stdin'], JSON.stringify({ redirect: 'http://localhost:45678/callback?code=OTHERCODE&state=OTHERSTATE' }), { MAM_FIRECRAWL_FINISH_WAIT: '3' });
  assert.equal(x.code, 1);
  const j = JSON.parse(x.stdout);
  assert.equal(j.ok, false); assert.match(j.error, /Start again/);
  leaks(x.stdout, x.stderr); assert.ok(!(x.stdout + x.stderr).includes('OTHERCODE'));
  assert.ok(!sessions().includes('mam-fc-login'));
});

T('login-finish: a non-localhost, code-less or odd redirect is refused without touching tmux; no session says start again', async (r) => {
  const bad = ['https://localhost:1/callback?code=a', 'http://evil.example/callback?code=a', 'http://localhost:45678/callback?state=s', 'http://localhost/callback?code=a',
    'http://localhost:1/other?code=a', 'http://localhost:1/callback?code=a b', 'javascript:alert(1)', 'http://localhost:1/callback?code=' + 'a'.repeat(4000), '', 5];
  for (const redirect of bad) {
    const x = await r(['login-finish', '--json-stdin'], JSON.stringify({ redirect }));
    assert.equal(x.code, 1); assert.equal(JSON.parse(x.stdout).ok, false);
    assert.ok(!x.stdout.includes('evil.example') && !x.stderr.includes('evil.example'));
  }
  assert.ok(!existsSync(join(dir, 'calls.tmux')) && sessions() === '', 'no tmux server was started');
  const none = await r(['login-finish', '--json-stdin'], JSON.stringify({ redirect: REDIR }));
  assert.match(JSON.parse(none.stdout).error, /Start again/);
  leaks(none.stdout, none.stderr);
});

T('status: key mode wins, a registered server that needs the sign-in is pending, none is not configured', async (r) => {
  assert.deepEqual(JSON.parse((await r(['status', '--json'])).stdout), { ok: true, configured: false });
  await r(['login-start', '--json']);
  const p = await r(['status', '--json']);
  assert.equal(p.code, 3); assert.deepEqual(JSON.parse(p.stdout), { ok: true, configured: false, pending: true });
  await r(['login-cancel']);
  mkdirSync(join(dir, 'cfg'), { recursive: true }); writeFileSync(cfg(), JSON.stringify({ key: GOOD }));
  assert.equal(JSON.parse((await r(['status', '--json'])).stdout).mode, 'key');
  const ls = await r(['login-start', '--json']); // a key is set: leave it
  assert.deepEqual(JSON.parse(ls.stdout), { ok: true, configured: true, mode: 'key' });
});

T('forget on the hosted server: logout then remove, and a sign-in in progress is ended', async (r) => {
  await r(['login-start', '--json']);
  const x = await r(['forget']);
  assert.equal(x.code, 0);
  const c = calls();
  assert.ok(c.indexOf('claude mcp logout firecrawl') > 0 && c.indexOf('claude mcp remove --scope user firecrawl') > c.indexOf('claude mcp logout firecrawl'));
  assert.ok(!sessions().includes('mam-fc-login'));
  assert.deepEqual(JSON.parse((await r(['status', '--json'])).stdout), { ok: true, configured: false });
});
