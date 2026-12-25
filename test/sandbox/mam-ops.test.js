// sandbox/bin/mam-ops run directly (docs/design/bridge-port.md): JSON on stdin, one JSON object out, against a temp HOME and - for the
// claw ops - a real tmux server on an ISOLATED socket (TMUX_TMPDIR in the temp dir: never the host's own `-L claw` server).
import { test as nodeTest, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { OPS, RUN } from './ops-run.js';

// This file is ~110 tests that each start mam-ops (python) several times, one after the other: about 100 s, the longest file of the
// suite by far and so the floor of `npm test`. It runs as FOUR processes side by side instead: `npm test` sets MAM_OPS_SHARDS=1, then
// this file registers only its first slice and mam-ops.p2/p3/p4.test.js import it and register the others (each process has its own
// temp HOME and tmux server, below). The slices are cut at the three `part++` lines; every helper between the tests still runs in
// every process. Without the variable (`node --test test/sandbox/mam-ops.test.js`) this file runs everything and the p-files nothing.
// A new test needs nothing: it lands in the slice it is written in. Tests may lean on earlier ones only within a slice.
const ONLY = globalThis.__mamOpsPart ?? (process.env.MAM_OPS_SHARDS ? 1 : 0);
let part = 1;
const test = (...a) => (!ONLY || ONLY === part ? nodeTest(...a) : undefined);
const HOME = mkdtempSync(join(tmpdir(), 'mo-')); // short: the tmux socket path must fit sun_path
const env = { ...process.env, HOME, TMUX_TMPDIR: HOME, GIT_AUTHOR_NAME: 'sbx', GIT_AUTHOR_EMAIL: 'sbx@t', GIT_COMMITTER_NAME: 'sbx', GIT_COMMITTER_EMAIL: 'sbx@t' };
delete env.TMUX; delete env.MAM_CLAUDE_USAGE; // the usage meter is off unless a test switches it on
env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes -o ConnectTimeout=3'; // a clone from an unreachable host fails fast, never prompts
// Every call of an op goes through RUN (./ops-run.js: the same file from cached bytecode); the first test also starts mam-ops itself.
const raw = (stdin) => { const r = spawnSync(RUN, [], { input: stdin, env, cwd: HOME, encoding: 'utf8', maxBuffer: 64 << 20 }); assert.equal(r.status, 0); return JSON.parse(r.stdout); };
const ops = (op, args = {}) => raw(JSON.stringify({ op, args }));
// async twin with extra env for the child: an in-process fake HTTP server would deadlock a synchronous spawn
const opsAsync = (op, args, extraEnv = {}) => new Promise((ok) => {
  const c = spawn(RUN, [], { env: { ...env, ...extraEnv }, cwd: HOME }); let out = '';
  c.stdout.on('data', (d) => { out += d; }); c.on('close', () => ok(JSON.parse(out))); c.stdin.end(JSON.stringify({ op, args }));
});
const tmux = (...a) => execFileSync('tmux', ['-L', 'claw', ...a], { env, encoding: 'utf8' });
const hasTmux = spawnSync('tmux', ['-V']).status === 0;
const S = 'claude-t-1', CWD = '/home/mam/projects/octo/notes';

before(() => { if (hasTmux) tmux('new-session', '-d', '-s', S, '-x', '80', '-y', '24', 'echo hello-pane; exec sleep 300'); });
after(() => { if (hasTmux) { try { tmux('kill-server'); } catch { /* already gone */ } } rmSync(HOME, { recursive: true, force: true }); });

test('protocol: bad JSON, a missing op and an unknown op answer JSON with exit 0; unknown is flagged unsupported', () => {
  assert.deepEqual(raw('not json'), { ok: false, error: 'bad request: not JSON' });
  const direct = spawnSync(OPS, [], { input: '{"op":"no_such_op"}', env, cwd: HOME, encoding: 'utf8' }); // the file itself, as the agent starts it
  assert.deepEqual([direct.status, JSON.parse(direct.stdout)], [0, { ok: false, unsupported: true, error: 'unknown op' }]);
  assert.deepEqual(raw('{"args":{}}'), { ok: false, error: 'bad request: op required' });
  assert.deepEqual(ops('no_such_op'), { ok: false, unsupported: true, error: 'unknown op' });
});

test('validation is repeated in the sandbox: shell-ish session names and cwds are refused', () => {
  for (const op of ['claw_stop', 'claw_health', 'claw_selection']) assert.deepEqual(ops(op, { session: 'a;b' }), { ok: false, error: 'invalid session' }, op);
  assert.deepEqual(ops('claw_stop'), { ok: false, error: 'missing session' });
  assert.deepEqual(ops('claw_health'), { ok: false, error: 'missing session' });
  assert.deepEqual(ops('claw_stop', { session: 'bash' }), { ok: false, error: 'refusing to arm non-claw session' });
  assert.deepEqual(ops('claw_model'), { ok: false, error: 'missing cwd' });
  assert.deepEqual(ops('claw_model', { cwd: '/x/$(id)' }), { ok: false, error: 'invalid cwd' });
  assert.deepEqual(ops('claw_model', { cwd: CWD, session: 'a b' }), { ok: false, error: 'invalid session' });
});

test('no such session: buffer/selection are empty, health says EXISTS=0, stop refuses and arms nothing', () => {
  assert.deepEqual(ops('claw_buffer', { session: 'claude-none' }), { ok: true, text: '' });
  assert.deepEqual(ops('claw_selection', { session: 'claude-none' }), { ok: true, text: '' });
  assert.deepEqual(ops('claw_health', { session: 'claude-none' }), { ok: true, raw: 'EXISTS=0' });
  assert.deepEqual(ops('claw_stop', { session: 'claude-none' }), { ok: false, error: 'no such session on sandbox' });
  assert.equal(existsSync(join(HOME, '.cache/claw-stop/claude-none')), false);
});

test('a live session: buffer captures the pane, health sees it, stop arms the flag file (exact-name match only)', { skip: !hasTmux }, () => {
  assert.match(ops('claw_buffer', { session: S }).text, /hello-pane/);
  assert.deepEqual(ops('claw_health', { session: S }), { ok: true, raw: 'EXISTS=1' }); // no client attached: no C/D lines
  assert.deepEqual(ops('claw_stop', { session: S }), { ok: true });
  assert.equal(existsSync(join(HOME, '.cache/claw-stop', S)), true);
  assert.deepEqual(ops('claw_stop', { session: 'claude-t' }), { ok: false, error: 'no such session on sandbox' }); // a prefix is not a match
});

test('selection: only a FRESH paste buffer (90 s) comes back; without a session the buffer op returns the paste buffer', { skip: !hasTmux }, () => {
  assert.deepEqual(ops('claw_selection', { session: S }), { ok: true, text: '' });
  tmux('set-buffer', 'picked text');
  assert.deepEqual(ops('claw_selection', { session: S }), { ok: true, text: 'picked text' });
  assert.deepEqual(ops('claw_selection'), { ok: true, text: 'picked text' });
  assert.deepEqual(ops('claw_buffer'), { ok: true, text: 'picked text' });
});

test('model: the last non-sidechain assistant message of the newest transcript, else the settings default (local over shared)', { skip: !hasTmux }, () => {
  assert.deepEqual(ops('claw_model', { cwd: CWD, session: S }), { ok: true, model: '' });
  const d = join(HOME, '.claude/projects/-home-mam-projects-octo-notes'); mkdirSync(d, { recursive: true });
  // a conversation with only answers Claude Code made itself (never signed in: "Not logged in") names no model: nothing, then the default
  const synth = '{"type":"assistant","entrypoint":"cli","isSidechain":false,"timestamp":"2026-11-01T00:00:02.000Z","isApiErrorMessage":true,"message":{"model":"<synthetic>","content":[{"type":"text","text":"Not logged in"}]}}';
  writeFileSync(join(d, 's.jsonl'), synth + '\n');
  assert.deepEqual(ops('claw_model', { cwd: CWD, session: S }), { ok: true, model: '' });
  writeFileSync(join(HOME, '.claude/settings.json'), '{ "model": "shared-default" }');
  assert.equal(ops('claw_model', { cwd: CWD, session: S }).model, 'shared-default');
  writeFileSync(join(HOME, '.claude/settings.local.json'), '{ "model": "local-default" }');
  assert.equal(ops('claw_model', { cwd: CWD }).model, 'local-default');
  writeFileSync(join(d, 'a.jsonl'), [
    '{"type":"assistant","entrypoint":"cli","isSidechain":false,"timestamp":"2026-11-01T00:00:00.000Z","message":{"model":"main-model"}}',
    '{"type":"assistant","isSidechain":true,"timestamp":"2026-11-01T00:00:01.000Z","message":{"model":"helper-model"}}', ''].join('\n'));
  assert.equal(ops('claw_model', { cwd: CWD, session: S }).model, 'main-model');
  // such an answer after a real reply (the login lapsed): the last real reply stands
  appendFileSync(join(d, 'a.jsonl'), synth + '\n');
  assert.equal(ops('claw_model', { cwd: CWD, session: S }).model, 'main-model');
  // a scheduled job's `claude -p` transcript ("sdk-cli") written after it is not the terminal's conversation: its model is not shown
  writeFileSync(join(d, 'job.jsonl'), '{"type":"assistant","entrypoint":"sdk-cli","isSidechain":false,"message":{"model":"job-model"}}\n');
  assert.equal(ops('claw_model', { cwd: CWD, session: S }).model, 'main-model');
});

// ---- step 2: claw_sync, upload, claude_usage, claw_heal ----
const sh = (cmd, cwd) => execFileSync('bash', ['-c', cmd], { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });

test('claw_sync: mam-sync in the clone commits only what is staged (no ToDo.md special case), pushes, and reports its output; failures keep the output', () => {
  const BARE = join(HOME, 'remote.git'), CLONE = join(HOME, 'projects', 'octo', 'notes');
  mkdirSync(join(HOME, '.local/bin'), { recursive: true });
  symlinkSync(resolve(import.meta.dirname, '../../sandbox/bin/mam-sync'), join(HOME, '.local/bin/mam-sync'));
  sh(`mkdir -p '${HOME}/projects/octo'; git init -q --bare -b main '${BARE}'; git clone -q '${BARE}' '${CLONE}' 2>/dev/null; cd '${CLONE}'; git checkout -q -b main; printf -- '---\\n## ^ DONE\\n## v TO DO\\n---\\n- [ ] one\\n' > ToDo.md; git add ToDo.md; git commit -qm init; git push -q origin main; git branch -u origin/main >/dev/null`);
  writeFileSync(join(CLONE, 'ToDo.md'), readFileSync(join(CLONE, 'ToDo.md'), 'utf8') + '- [ ] via sync\n');
  writeFileSync(join(CLONE, 'other.txt'), 'untracked');
  const r = ops('claw_sync', { fullPath: 'octo/notes', projectDir: CLONE });
  assert.equal(r.ok, true); assert.equal(typeof r.output, 'string');
  // a bare sync commits only what is staged: a modified ToDo.md is a file like any other (nothing staged = nothing committed)
  assert.doesNotMatch(sh(`git --git-dir='${BARE}' log --format=%s main`), /sync from journal/);
  assert.ok(!sh(`git --git-dir='${BARE}' ls-tree -r --name-only main`).includes('other.txt'));
  sh(`git add other.txt`, CLONE);
  assert.equal(ops('claw_sync', { fullPath: 'octo/notes', projectDir: CLONE }).ok, true);
  assert.match(sh(`git --git-dir='${BARE}' log --format=%s main`), /sync from journal/);
  assert.ok(sh(`git --git-dir='${BARE}' ls-tree -r --name-only main`).includes('other.txt'));
  assert.ok(!sh(`git --git-dir='${BARE}' show main:ToDo.md`).includes('via sync'), 'the modified, unstaged ToDo.md was not swept in');
  assert.deepEqual(ops('claw_sync', { fullPath: 'octo/ghost', projectDir: join(HOME, 'projects/octo/ghost') }), { ok: false, output: 'repo not found in the sandbox' });
  // validation
  assert.deepEqual(ops('claw_sync', { projectDir: CLONE }), { ok: false, error: 'missing fullPath' });
  assert.deepEqual(ops('claw_sync', { fullPath: '../x', projectDir: CLONE }), { ok: false, error: 'invalid fullPath' });
  assert.deepEqual(ops('claw_sync', { fullPath: 'a/../x', projectDir: CLONE }), { ok: false, error: 'invalid fullPath' });
  assert.deepEqual(ops('claw_sync', { fullPath: 'a;b', projectDir: CLONE }), { ok: false, error: 'invalid fullPath' });
  for (const projectDir of [undefined, 'relative', '/x/$(id)', '/a/../etc']) assert.deepEqual(ops('claw_sync', { fullPath: 'a/b', projectDir }), { ok: false, error: 'missing or invalid projectDir' }, String(projectDir));
});

test('upload: a multi-megabyte payload lands in ~/.claw-uploads/<name>; old files are pruned; bad input is refused', () => {
  const bytes = Buffer.from(Array.from({ length: 3 * 1024 * 1024 }, (_, i) => i % 251));
  const old = join(HOME, '.claw-uploads', 'old.bin'); mkdirSync(join(HOME, '.claw-uploads'), { recursive: true });
  writeFileSync(old, 'x'); const t = new Date(Date.now() - 9 * 86400e3); utimesSync(old, t, t);
  writeFileSync(join(HOME, '.claw-uploads', 'fresh.bin'), 'y');
  const r = ops('upload', { name: 'shot.bin', data: bytes.toString('base64') });
  assert.deepEqual(r, { ok: true, path: join(HOME, '.claw-uploads', 'shot.bin'), size: bytes.length });
  assert.ok(readFileSync(r.path).equals(bytes));
  // chunks: appended only at the file's exact length; offset 0 starts the file over
  const tail = Buffer.from('tail');
  assert.deepEqual(ops('upload', { name: 'shot.bin', data: tail.toString('base64'), offset: bytes.length }), { ok: true, path: r.path, size: bytes.length + 4 });
  assert.ok(readFileSync(r.path).equals(Buffer.concat([bytes, tail])));
  assert.match(ops('upload', { name: 'shot.bin', data: 'aGk=', offset: 7 }).error, /out of order \(have \d+ bytes, chunk starts at 7\)/);
  assert.match(ops('upload', { name: 'nope.bin', data: 'aGk=', offset: 2 }).error, /out of order/);
  assert.equal(existsSync(join(HOME, '.claw-uploads', 'nope.bin')), false);
  assert.deepEqual(ops('upload', { name: 'shot.bin', data: 'aGk=', offset: -1 }), { ok: false, error: 'invalid offset' });
  assert.deepEqual(ops('upload', { name: 'shot.bin', data: 'aGk=', offset: 'x' }), { ok: false, error: 'invalid offset' });
  assert.deepEqual(ops('upload', { name: 'shot.bin', data: 'aGk=', offset: 0 }), { ok: true, path: r.path, size: 2 });
  assert.equal(readFileSync(r.path, 'utf8'), 'hi');
  assert.equal(existsSync(old), false); assert.equal(existsSync(join(HOME, '.claw-uploads', 'fresh.bin')), true);
  assert.deepEqual(ops('upload', { name: 'a.png' }), { ok: false, error: 'missing name/data' });
  assert.deepEqual(ops('upload', { name: '../a', data: 'aGk=' }), { ok: false, error: 'invalid name' });
  assert.deepEqual(ops('upload', { name: '..', data: 'aGk=' }), { ok: false, error: 'invalid name' });
  assert.deepEqual(ops('upload', { name: 'a.png', data: 'not base64!' }), { ok: false, error: 'invalid data' });
  assert.deepEqual(ops('upload', { name: 'a.png', data: 'aGk' }), { ok: false, error: 'upload failed: bad base64 data' });
  assert.equal(existsSync(join(HOME, '.claw-uploads', 'a.png')), false);
});

// The usage meter is a site's choice (MAM_CLAUDE_USAGE, off by default). ON is the constant every other usage test passes.
const USAGE_ON = { MAM_CLAUDE_USAGE: '1' };
const opsOn = (op, args = {}) => { const r = spawnSync(RUN, [], { input: JSON.stringify({ op, args }), env: { ...env, ...USAGE_ON }, cwd: HOME, encoding: 'utf8' }); assert.equal(r.status, 0); return JSON.parse(r.stdout); };

test('claude_usage: no login file, or a login without a token, is the clear message (no network touched)', () => {
  const NO = { ok: false, error: 'no Claude login in your sandbox yet - run /login in a terminal' };
  assert.deepEqual(opsOn('claude_usage'), NO);
  mkdirSync(join(HOME, '.claude'), { recursive: true });
  const cf = join(HOME, '.claude', '.credentials.json');
  writeFileSync(cf, '{}'); assert.deepEqual(opsOn('claude_usage'), NO);
  writeFileSync(cf, JSON.stringify({ claudeAiOauth: { scopes: ['user:profile'] } })); assert.deepEqual(opsOn('claude_usage'), NO);
  writeFileSync(cf, 'not json'); assert.deepEqual(opsOn('claude_usage'), { ok: false, error: 'unreadable Claude credentials in your sandbox' });
});

// A fake api.anthropic.com (MAM_ANTHROPIC_API is the override seam): the account usage endpoint as an account without a 5-hour window
// answers it (five_hour null, the Fable weekly cap only in limits[] as the active weekly_scoped entry). Every other path is a 404, and
// every request is recorded with its headers, so a test can say exactly what was asked and as whom.
async function withFakeApi(opts, fn) {
  const seen = [];
  const api = createServer((req, res) => {
    const parts = []; req.on('data', (d) => parts.push(d));
    req.on('end', () => {
      const body = Buffer.concat(parts).toString();
      seen.push({ url: req.url, method: req.method, auth: req.headers.authorization, headers: req.headers, body });
      if (req.url === '/api/oauth/usage') {
        if (opts.usageCode) { res.writeHead(opts.usageCode, { 'content-type': 'application/json' }); return res.end('{}'); }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          five_hour: null, seven_day: { utilization: 31.0, resets_at: '2026-11-06T16:00:00.008337+00:00', limit_dollars: null, locked_reason: null },
          limits: [
            { kind: 'weekly_all', group: 'weekly', percent: 31, severity: 'normal', resets_at: '2026-11-06T16:00:00.008337+00:00', scope: null, is_active: false },
            { kind: 'weekly_scoped', group: 'weekly', percent: 53, severity: 'normal', resets_at: '2026-11-06T16:00:00.008503+00:00', scope: { model: { id: null, display_name: 'Fable' }, surface: null }, is_active: true },
          ],
        }));
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  mkdirSync(join(HOME, '.claude'), { recursive: true });
  const cf = join(HOME, '.claude', '.credentials.json');
  if (opts.credsDir) { rmSync(cf, { recursive: true, force: true }); mkdirSync(cf); } // a DIRECTORY in the file's place: opening it as a file fails
  else writeFileSync(cf, JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-test-token', scopes: opts.scopes } }));
  try { return await fn(seen, { MAM_ANTHROPIC_API: `http://127.0.0.1:${api.address().port}` }); } finally { rmSync(cf, { recursive: true, force: true }); writeFileSync(cf, '{}'); api.close(); }
}

test('claude_usage, the meter switched OFF (the default): no request to any API and the login file is never opened', async () => {
  // a valid login is there and the API would answer: still nothing is asked
  await withFakeApi({ scopes: ['user:inference', 'user:profile'] }, async (seen, e) => {
    assert.deepEqual(await opsAsync('claude_usage', {}, e), { ok: true, available: false, why: 'site' }, 'not set');
    for (const v of ['', '0', 'off', 'no', 'false']) assert.deepEqual(await opsAsync('claude_usage', {}, { ...e, MAM_CLAUDE_USAGE: v }), { ok: true, available: false, why: 'site' }, `MAM_CLAUDE_USAGE=${v}`);
    assert.equal(seen.length, 0, 'zero calls');
  });
  // the login file's place holds a directory: any attempt to read it is the loud "unreadable" error (proved with the meter on), off never tries
  await withFakeApi({ credsDir: true }, async (seen, e) => {
    assert.deepEqual(await opsAsync('claude_usage', {}, e), { ok: true, available: false, why: 'site' });
    assert.deepEqual(await opsAsync('claude_usage', {}, { ...e, ...USAGE_ON }), { ok: false, error: 'unreadable Claude credentials in your sandbox' }, 'switched on, the same file IS opened');
    assert.equal(seen.length, 0);
  });
});

test('claude_usage, switched ON: exactly ONE request, a GET of the usage endpoint, that names no client; limits[] gives the Fable weekly cap, binding_tier, an absent 5h window', async () => {
  await withFakeApi({ scopes: ['user:inference', 'user:profile'] }, async (seen, e) => {
    const r = await opsAsync('claude_usage', {}, { ...e, ...USAGE_ON });
    assert.equal(r.ok, true); assert.equal(r.source, 'usage'); assert.equal(r.binding_tier, 'fable');
    assert.equal(r.five_hour.absent, true); assert.equal(r.seven_day.utilization, 0.31);
    assert.equal(r.tiers.fable.windows['7d_oi'].utilization, 0.53);
    assert.deepEqual(seen.map((x) => [x.method, x.url, x.body]), [['GET', '/api/oauth/usage', '']], 'one request, without a body, none to /v1/messages');
    assert.equal(seen[0].auth, 'Bearer sk-ant-test-token');
    const h = seen[0].headers;
    assert.deepEqual(Object.keys(h).sort(), ['accept-encoding', 'anthropic-beta', 'anthropic-version', 'authorization', 'connection', 'host', 'user-agent'], 'the three headers the op sets + what urllib adds by itself');
    assert.deepEqual([h['anthropic-beta'], h['anthropic-version']], ['oauth-2025-04-20', '2023-06-01']);
    assert.match(h['user-agent'], /^Python-urllib\//, 'the library\'s own name');
    assert.ok(!/claude|cli/i.test(Object.entries(h).filter(([k]) => k !== 'authorization').map(([k, v]) => `${k}: ${v}`).join('\n')), 'no header presents the request as Claude Code or any other client');
    assert.ok(!JSON.stringify(r).includes('sk-ant-test-token'), 'the token never appears in the output');
  });
});

test('claude_usage, switched ON, a login the usage endpoint does not answer (no user:profile, e.g. a setup-token): no request at all, { available: false }', async () => {
  await withFakeApi({ scopes: ['user:inference'] }, async (seen, e) => {
    assert.deepEqual(await opsAsync('claude_usage', {}, { ...e, ...USAGE_ON }), { ok: true, available: false, why: 'login' });
    assert.equal(seen.length, 0, 'no usage request, and no message to any model in its place');
  });
});

test('claude_usage: 401 is the stale-login message, 429 the rate-limit one, another code is named; each is ONE request; an unreachable API names no secret', async () => {
  for (const [usageCode, error] of [[401, 'Claude login needs a refresh - use a terminal session once'], [429, 'Claude usage is rate limited right now'], [403, 'the usage endpoint answered 403'], [500, 'the usage endpoint answered 500']]) {
    await withFakeApi({ scopes: ['user:profile'], usageCode }, async (seen, e) => {
      assert.deepEqual(await opsAsync('claude_usage', {}, { ...e, ...USAGE_ON }), { ok: false, error });
      assert.deepEqual(seen.map((x) => x.url), ['/api/oauth/usage']);
    });
  }
  await withFakeApi({ scopes: ['user:profile'] }, async (_s, _e) => {
    const r = await opsAsync('claude_usage', {}, { MAM_ANTHROPIC_API: 'http://127.0.0.1:1', ...USAGE_ON });
    assert.equal(r.ok, false); assert.match(r.error, /could not reach api\.anthropic\.com from your sandbox/); assert.ok(!r.error.includes('sk-ant'));
  });
});

test('the usage op has ONE request in it: the program names no message endpoint, no rate-limit header and no words of Claude Code\'s own system prompt', () => {
  const src = readFileSync(OPS, 'utf8');
  const a = src.indexOf('# claude_usage:'), b = src.indexOf('# ---- clone addresses');
  assert.ok(a > 0 && b > a);
  const part = src.slice(a, b);
  assert.deepEqual(part.match(/u_http\(/g).length, 2, 'its definition and one call');
  for (const re of [/v1\/messages/, /max_tokens/, /ratelimit/, /"system"/, /urlopen\(.*\n.*urlopen\(/]) assert.ok(!re.test(part), String(re));
  for (const re of [new RegExp('official CLI for Claud' + 'e'), new RegExp('You are Claud' + 'e Code'), new RegExp('CC_SY' + 'S')]) assert.ok(!re.test(src), String(re)); // the whole tree: dev/public-check.sh, class claude-code-identity
});

test('claude_usage reads MAM_CLAUDE_USAGE from the product\'s settings.env beside bin/ when the environment does not say (how the app\'s setting reaches a workspace)', async () => {
  const P = mkdtempSync(join(HOME, 'prod-')); mkdirSync(join(P, 'bin'));
  writeFileSync(join(P, 'bin', 'mam-ops'), readFileSync(OPS)); chmodSync(join(P, 'bin', 'mam-ops'), 0o755);
  const run = (extra) => new Promise((ok) => {
    const c = spawn('python3', [join(P, 'bin', 'mam-ops')], { env: { ...env, ...extra }, cwd: HOME }); let out = '';
    c.stdout.on('data', (d) => { out += d; }); c.on('close', () => ok(JSON.parse(out))); c.stdin.end(JSON.stringify({ op: 'claude_usage', args: {} }));
  });
  await withFakeApi({ scopes: ['user:profile'] }, async (seen, e) => {
    assert.deepEqual(await run(e), { ok: true, available: false, why: 'site' }, 'no settings.env');
    writeFileSync(join(P, 'settings.env'), 'MAM_PARALLEL_URL=off\nMAM_CLAUDE_USAGE=1\n');
    assert.equal((await run(e)).source, 'usage', 'the file switches it on');
    assert.deepEqual(await run({ ...e, MAM_CLAUDE_USAGE: '0' }), { ok: true, available: false, why: 'site' }, 'the environment wins');
    assert.deepEqual(seen.map((x) => x.url), ['/api/oauth/usage']);
  });
});

test('claw_heal: validation, then a REAL respawn in the isolated tmux server (--continue kept or stripped by the transcript)', { skip: !hasTmux }, () => {
  assert.deepEqual(ops('claw_heal', { cwd: CWD }), { ok: false, error: 'missing session/cwd' });
  assert.deepEqual(ops('claw_heal', { session: 'bash', cwd: CWD }), { ok: false, error: 'refusing to heal a non-claw session' });
  assert.deepEqual(ops('claw_heal', { session: S, cwd: '/x/$(id)' }), { ok: false, error: 'invalid cwd' });
  assert.deepEqual(ops('claw_heal', { session: S, cwd: CWD, model: 'a b;c' }), { ok: false, error: 'invalid model' });
  assert.deepEqual(ops('claw_heal', { session: 'claude-none', cwd: CWD }).ok, false); // no such session: the respawn fails
  assert.match(ops('claw_heal', { session: 'claude-none', cwd: CWD }).error, /^heal on sandbox failed: /);
  // a stale credentials file is parked, the pane is respawned onto the launch file (remain-on-exit keeps the dead pane to inspect)
  tmux('new-session', '-d', '-s', 'claude-heal-1', '-x', '80', '-y', '24', 'exec sleep 300');
  tmux('set-option', '-t', '=claude-heal-1:', 'remain-on-exit', 'on');
  const pid0 = tmux('display', '-p', '-t', '=claude-heal-1:', '#{pane_pid}').trim();
  mkdirSync(join(HOME, '.claude'), { recursive: true });
  const cf = join(HOME, '.claude', '.credentials.json');
  writeFileSync(cf, JSON.stringify({ claudeAiOauth: { accessToken: 'tok', expiresAt: 1000 } }));
  const r = ops('claw_heal', { session: 'claude-heal-1', cwd: CWD, model: 'opus[1m]' });
  assert.equal(r.ok, true); assert.equal(r.host, 'sandbox'); assert.equal(r.session, 'claude-heal-1');
  assert.match(r.note, /parked-stale-creds/); assert.doesNotMatch(r.note, /fresh-start/, 'the model test left a transcript for this cwd');
  assert.equal(existsSync(cf), false); assert.equal(existsSync(cf + '.bak'), true);
  assert.notEqual(tmux('display', '-p', '-t', '=claude-heal-1:', '#{pane_pid}').trim(), pid0, 'the pane process was replaced');
  const launch = tmux('display', '-p', '-t', '=claude-heal-1:', '#{pane_start_command}'); // bash -l <launch file>
  const lf = launch.trim().replace(/^"?bash -l /, '').replace(/"$/, '');
  const text = readFileSync(lf, 'utf8');
  assert.match(text, /^cd "\/home\/mam\/projects\/octo\/notes"\n/); assert.match(text, /exec env IS_SANDBOX=1 CLAUDE_CODE_AUTO_COMPACT_WINDOW=1000000 claude --permission-mode bypassPermissions --settings '\{"idleCompaction":false\}' --continue --model 'opus\[1m\]'$/);
  // an open-model pin relaunches OpenCode instead
  tmux('kill-session', '-t', '=claude-heal-1');
  tmux('new-session', '-d', '-s', 'claude-heal-2', '-x', '80', '-y', '24', 'exec sleep 300'); tmux('set-option', '-t', '=claude-heal-2:', 'remain-on-exit', 'on');
  for (const bad of ['open:x/y', 'open:m12', 'open:m12/', "open:m12/a'b", 'open:m12/a b', 'open:m12/$(id)', 'open:m1x/a', 'ollama:qwen3-coder:30b']) {
    assert.deepEqual(ops('claw_heal', { session: 'claude-heal-2', cwd: CWD, model: bad }), { ok: false, error: 'invalid model' }, bad);
  }
  const r2 = ops('claw_heal', { session: 'claude-heal-2', cwd: '/home/mam/projects/octo/fresh', model: 'open:m12/qwen3-coder:30b' });
  assert.equal(r2.ok, true);
  const lf2 = tmux('display', '-p', '-t', '=claude-heal-2:', '#{pane_start_command}').trim().replace(/^"?bash -l /, '').replace(/"$/, '');
  const t2 = readFileSync(lf2, 'utf8');
  assert.match(t2, /^cd "\/home\/mam\/projects\/octo\/fresh"\n/);
  assert.match(t2, /mam-model' up 12 \|\| \{ printf "\\nPress a key to close\.\\n"; /); // the forward first; on failure the reason stays in the pane
  assert.match(t2, /\nexec env OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1 opencode --continue --model 'm12\/qwen3-coder:30b'$/);
  assert.doesNotMatch(t2.replaceAll(resolve(OPS, '..'), '<bin>'), /claude/); // not the checkout's own path (a worktree under .claude/)
  assert.equal(spawnSync('bash', ['-n', lf2]).status, 0);
});

test('claw_model: an OpenCode process on a connected model reports open:m<conn>/<id>', { skip: !hasTmux }, () => {
  const d = join(HOME, 'fake-oc'); mkdirSync(d, { recursive: true });
  const oc = join(d, 'opencode'); // a process whose name is opencode (a symlink to bash) carrying the real command line
  if (!existsSync(oc)) symlinkSync('/bin/bash', oc);
  const cwd = join(HOME, 'projects', 'octo', 'ocwd'); mkdirSync(cwd, { recursive: true });
  tmux('new-session', '-d', '-s', 'claude-oc-1', '-x', '80', '-y', '24', '-c', cwd, `${oc} -c 'sleep 30; true' x --model m12/qwen3-coder:30b`);
  spawnSync('sleep', ['0.4']);
  const r = ops('claw_model', { cwd: realpathSync(cwd), session: 'claude-oc-1' });
  tmux('kill-session', '-t', '=claude-oc-1');
  assert.deepEqual(r, { ok: true, model: 'open:m12/qwen3-coder:30b' });
});

// ---- project fixtures: a temp clone + bare remote under the temp HOME (the steps-file ops todo_* that first used them are gone) ----
const DIV = '---\n## ^ DONE\n## v TO DO\n---\n';
let seq = 0;
// A fresh project <grp>/<name>: bare remote + clone (seeded with ToDo.md pushed to main). {full, CLONE, BARE, a(extra) = op args}.
function project(grp = 'octo', name = 'p' + ++seq, seedTodo = DIV + '- [ ] one\n- [ ] a\n- [ ] b\n- [ ] c\n') {
  const full = grp + '/' + name, BARE = join(HOME, 'remotes', grp, name + '.git'), CLONE = join(HOME, 'projects', grp, name);
  sh(`mkdir -p '${HOME}/projects/${grp}' '${HOME}/remotes/${grp}'; git init -q --bare -b main '${BARE}'; git clone -q '${BARE}' '${CLONE}' 2>/dev/null; cd '${CLONE}'; git checkout -q -b main; printf %s '${seedTodo}' > ToDo.md; git add ToDo.md; git commit -qm init; git push -q origin main; git branch -u origin/main >/dev/null`);
  return { full, CLONE, BARE, a: (extra = {}) => ({ fullPath: full, projectDir: CLONE, cloneUrl: '', ...extra }), log: () => sh(`git --git-dir='${BARE}' log --format=%s main`).trim().split('\n') };
}

test('the six steps-file ops are gone: each answers ok:false with the plain message (NOT unsupported, so the app never reads it as version skew)', () => {
  const msg = 'the steps file is no longer used: the steps of a project are tasks in the app (mam-task)';
  const P = project();
  for (const op of ['todo_read', 'todo_write', 'todo_addtask', 'todo_donetask', 'todo_archive', 'todo_migrate']) {
    const r = ops(op, P.a({ content: 'c', task: 't', explanation: 'e' }));
    assert.deepEqual(r, { ok: false, error: msg }, op);
    assert.ok(!('unsupported' in r), op);
  }
  assert.equal(readFileSync(join(P.CLONE, 'ToDo.md'), 'utf8').includes('- [ ] one'), true, 'nothing was touched');
  assert.equal(ops('no_such_op').unsupported, true, 'a really unknown op is still unsupported');
});

test('large payloads (> 2 MiB) cross the pipe both ways: stdin in (upload), stdout out (project_file), no argv / env cap', () => {
  const bytes = Buffer.from(Array.from({ length: 2.4 * 1024 * 1024 }, (_, i) => i % 251));
  assert.ok(bytes.length > 2 * 1024 * 1024);
  const w = ops('upload', { name: 'big-pipe.bin', data: bytes.toString('base64') });
  assert.equal(w.ok, true);
  assert.ok(readFileSync(join(HOME, '.claw-uploads', 'big-pipe.bin')).equals(bytes));
  const p = project();
  writeFileSync(join(p.CLONE, 'big.bin'), bytes);
  const r = ops('project_file', p.a({ path: 'big.bin' }));
  assert.deepEqual([r.ok, r.size], [true, bytes.length]);
  assert.ok(Buffer.from(r.data, 'base64').equals(bytes));
});

test('two projects with the same basename live in distinct nested dirs', () => {
  const x = project('x', 'website'), y = project('y', 'website');
  writeFileSync(join(x.CLONE, 'site.txt'), 'site of x'); writeFileSync(join(y.CLONE, 'site.txt'), 'site of y');
  assert.equal(Buffer.from(ops('project_file', x.a({ path: 'site.txt' })).data, 'base64').toString(), 'site of x');
  assert.equal(Buffer.from(ops('project_file', y.a({ path: 'site.txt' })).data, 'base64').toString(), 'site of y');
});

test('project_clone applies the same strict clone-URL rules as the registry (injection, ext::, file://, spaces, local paths refused)', () => {
  const bad = ['-oProxyCommand=touch /tmp/pwned', 'ext::sh -c id', 'file:///etc/passwd', '/srv/git/x.git', 'alpha:/srv/git/x y.git', 'alpha:/srv/../etc', 'https://user:pw@evil.com/x/y.git',
    'ssh://-oProxyCommand=x/y', 'alpha:/srv/git/x.git\n-oProxyCommand=y', 'a'.repeat(301) + ':/x', 'HTTP://github.com/a/b', 'git://host:/x'];
  const dir = join(HOME, 'projects/octo/fresh');
  for (const cloneUrl of bad) assert.deepEqual(ops('project_clone', { fullPath: 'octo/fresh', projectDir: dir, cloneUrl }), { ok: false, error: 'invalid cloneUrl' }, cloneUrl);
  assert.equal(existsSync('/tmp/pwned'), false);
  // accepted shapes get past validation (the clone itself then fails - nothing listens there - which is a different message)
  for (const cloneUrl of ['alpha:/srv/git/x/y.git', 'git@alpha:/srv/git/x/y.git', 'ssh://git@alpha/srv/git/x/y.git']) { // (no test reaches out to github.com; the GitHub shapes are in the registry-parity test of bridge-sandbox.test.js)
    const r = ops('project_clone', { fullPath: 'octo/fresh', projectDir: dir, cloneUrl });
    assert.match(r.error, /^could not clone octo\/fresh on sandbox/, cloneUrl);
  }
  assert.equal(existsSync(dir), false, 'a failed clone leaves no directory behind');
});

part++; // the next slice of this file (see the top)
test('project ops refuse traversal / invalid fullPath and projectDir before anything runs', () => {
  const P = project();
  for (const fullPath of ['../x', 'a/../b', '/abs', 'a//b', '.hidden/x', 'a/./b', 'a b', 'a;b']) {
    for (const op of ['project_files', 'project_clone']) assert.deepEqual(ops(op, { fullPath, projectDir: P.CLONE, cloneUrl: '' }), { ok: false, error: 'invalid fullPath' }, op + ' ' + fullPath);
  }
  assert.deepEqual(ops('project_files', { projectDir: P.CLONE }), { ok: false, error: 'missing fullPath' });
  for (const projectDir of [undefined, '', 'relative', '/x/$(id)', '/a/../etc', '/a//b', '/tmp/a b']) {
    for (const op of ['project_files', 'project_file', 'project_clone', 'project_trust']) {
      assert.deepEqual(ops(op, { fullPath: 'a/b', projectDir, path: 'x', cloneUrl: 'alpha:/x/y.git' }), { ok: false, error: 'missing or invalid projectDir' }, op + String(projectDir));
    }
  }
});

test('claw_buffer: a Claude session gets its conversation history from the transcript (tmux keeps no scrollback on the alternate screen), then the screen', { skip: !hasTmux }, () => {
  const cwd = tmux('display', '-p', '-t', `=${S}:`, '#{session_path}').trim();
  const d = join(HOME, '.claude/projects', cwd.replace(/[/.]/g, '-')); mkdirSync(d, { recursive: true });
  const line = (o) => JSON.stringify(o);
  writeFileSync(join(d, 'old.jsonl'), line({ type: 'user', message: { content: 'from an older conversation' } }) + '\n');
  execFileSync('touch', ['-d', '2020-01-01', join(d, 'old.jsonl')]);
  writeFileSync(join(d, 'new.jsonl'), [
    line({ type: 'user', isSidechain: false, message: { content: 'first prompt' } }),
    line({ type: 'assistant', isSidechain: false, message: { content: [{ type: 'thinking', thinking: 'secret thoughts' }, { type: 'text', text: 'first answer' }] } }),
    line({ type: 'assistant', isSidechain: false, message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls -la\nsecond line', description: 'List files' } }] } }),
    line({ type: 'user', isSidechain: false, message: { content: [{ type: 'tool_result', content: 'tool output' }] } }),
    line({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'helper agent chatter' }] } }),
    line({ type: 'user', isMeta: true, message: { content: 'meta entry' } }),
    line({ type: 'user', isSidechain: false, message: { content: '<system-reminder>\nnoise\n</system-reminder>second prompt' } }),
    'not json', ''].join('\n'));
  const t = ops('claw_buffer', { session: S }).text;
  const [hist, screen] = t.split(/\n\n─+ current screen ─+\n/);
  assert.equal(hist, '── you ──\nfirst prompt\n\n── claude ──\nfirst answer\n  [Bash] List files\n\n── you ──\nsecond prompt');
  assert.match(screen, /hello-pane/);
  assert.doesNotMatch(t, /older conversation|secret thoughts|tool output|helper agent|meta entry|noise/);
});

test('project_create: git init (main) + files + one commit, no remote; a second call and bad file paths fail', () => {
  const dir = join(HOME, 'projects/pc/grp/new');
  const a = (files, extra = {}) => ({ fullPath: 'pc/grp/new', projectDir: dir, files, ...extra });
  assert.deepEqual(ops('project_create', a({ 'README.md': 'hi\n', 'sub/x.txt': 'x' })), { ok: true, created: true });
  assert.equal(readFileSync(join(dir, 'sub/x.txt'), 'utf8'), 'x');
  assert.equal(execFileSync('git', ['-C', dir, 'log', '--format=%s'], { encoding: 'utf8' }).trim(), 'Initial commit: project scaffold');
  assert.equal(execFileSync('git', ['-C', dir, 'branch', '--show-current'], { encoding: 'utf8' }).trim(), 'main');
  assert.equal(execFileSync('git', ['-C', dir, 'remote'], { encoding: 'utf8' }).trim(), '');
  assert.deepEqual(ops('project_create', a({ 'a': 'b' })), { ok: true, created: false, adopted: true }); // an existing git repo is adopted, nothing written
  assert.equal(existsSync(join(dir, 'a')), false);
  const loose = { fullPath: 'pc/grp/loose', projectDir: join(HOME, 'projects/pc/grp/loose') };
  mkdirSync(loose.projectDir, { recursive: true }); writeFileSync(join(loose.projectDir, 'x.txt'), 'x');
  assert.deepEqual(ops('project_create', { ...loose, files: { a: 'b' } }), { ok: false, error: 'that folder already has files but is not a git repository' });
  const d2 = { fullPath: 'pc/grp/two', projectDir: join(HOME, 'projects/pc/grp/two') };
  for (const bad of ['/etc/x', '../x', 'a/../x']) assert.deepEqual(ops('project_create', { ...d2, files: { [bad]: 'x' } }), { ok: false, error: 'invalid file path' }, bad);
  assert.deepEqual(ops('project_create', { ...d2, files: { 'a': 'x'.repeat(300 * 1024 + 1) } }), { ok: false, error: 'scaffold too large' });
  assert.equal(existsSync(d2.projectDir), false);
});

test('project_file: one file as base64; inside the project only, never .git, regular files, size-capped', () => {
  const dir = join(HOME, 'projects/pd/repo'), a = { fullPath: 'pd/repo', projectDir: dir };
  assert.equal(ops('project_file', { ...a, path: 'README.md' }).error, 'the project folder is not in your workspace yet');
  mkdirSync(join(dir, 'docs'), { recursive: true }); mkdirSync(join(dir, '.git'), { recursive: true });
  writeFileSync(join(dir, 'docs/my file.bin'), Buffer.from([0, 255, 10, 13])); writeFileSync(join(dir, '.git/config'), 'x');
  writeFileSync(join(HOME, 'projects/pd/secret'), 's'); symlinkSync(join(HOME, 'projects/pd/secret'), join(dir, 'link'));
  assert.deepEqual(ops('project_file', { ...a, path: 'docs/my file.bin' }), { ok: true, name: 'my file.bin', size: 4, data: Buffer.from([0, 255, 10, 13]).toString('base64') });
  for (const path of ['', '/etc/passwd', '../secret', 'docs/../../secret', 'docs//x']) assert.equal(ops('project_file', { ...a, path }).error, 'invalid file path', path);
  assert.equal(ops('project_file', { ...a, path: '.git/config' }).error, 'that file is not downloadable');
  assert.equal(ops('project_file', { ...a, path: 'link' }).error, 'that file is outside the project');
  assert.equal(ops('project_file', { ...a, path: 'docs' }).error, 'no such file in the project');
  assert.equal(ops('project_file', { ...a, path: 'nope.txt' }).error, 'no such file in the project');
  writeFileSync(join(dir, 'big'), Buffer.alloc(10 * 1024 * 1024 + 1));
  assert.match(ops('project_file', { ...a, path: 'big' }).error, /too large/);
  // max (preview): only the first bytes, the total says how much was cut; over the download limit is fine when cut; bad values are ignored
  assert.deepEqual(ops('project_file', { ...a, path: 'big', max: 4 }), { ok: true, name: 'big', size: 4, data: Buffer.alloc(4).toString('base64'), truncated: true, total: 10 * 1024 * 1024 + 1 });
  assert.deepEqual(ops('project_file', { ...a, path: 'docs/my file.bin', max: 100 }), { ok: true, name: 'my file.bin', size: 4, data: Buffer.from([0, 255, 10, 13]).toString('base64') });
  assert.match(ops('project_file', { ...a, path: 'big', max: -1 }).error, /too large/);
  assert.equal(ops('project_file', { ...a, path: '.git/config', max: 4 }).error, 'that file is not downloadable');
  assert.equal(ops('project_file', { ...a, path: 'link', max: 4 }).error, 'that file is outside the project');
});

test('project_files: tracked + untracked-not-ignored paths, sorted; a missing dir fails clearly; the cap truncates', () => {
  const dir = join(HOME, 'projects/pf/repo'), a = { fullPath: 'pf/repo', projectDir: dir };
  assert.deepEqual(ops('project_files', a), { ok: false, error: 'the project folder is not in your workspace yet' });
  mkdirSync(join(dir, 'docs'), { recursive: true });
  execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main']);
  writeFileSync(join(dir, 'README.md'), 'r'); writeFileSync(join(dir, 'docs/b.md'), 'b'); writeFileSync(join(dir, '.gitignore'), 'skip.log\n'); writeFileSync(join(dir, 'skip.log'), 'x');
  execFileSync('git', ['-C', dir, 'add', 'README.md']);
  const pf = ops('project_files', a);
  const mt = pf.mtimes; delete pf.mtimes;
  assert.deepEqual(pf, { ok: true, files: ['.gitignore', 'README.md', 'docs/b.md'], sizes: [9, 1, 1], truncated: false, links: {} }); // sizes: bytes, parallel to files
  assert.ok(Array.isArray(mt) && mt.length === 3 && mt.every((t) => Number.isInteger(t) && t > 1e9)); // mtimes: whole seconds, parallel to files
  for (let i = 0; i < 5001; i++) writeFileSync(join(dir, `f${i}`), '');
  const big = ops('project_files', a);
  assert.deepEqual([big.files.length, big.truncated], [5000, true]);
  assert.equal(ops('project_files', { fullPath: 'pf/../x', projectDir: dir }).ok, false);
});

test('project_files: links = {path: url} for the parseable .url files', () => {
  const dir = join(HOME, 'projects/pl/repo'), a = { fullPath: 'pl/repo', projectDir: dir };
  mkdirSync(join(dir, 'links'), { recursive: true }); execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main']);
  writeFileSync(join(dir, 'links/A.URL'), '[InternetShortcut]\nURL=https://a.example/x?y=1\n'); writeFileSync(join(dir, 'links/bad.url'), '[InternetShortcut]\nURL=javascript:alert(1)\n'); writeFileSync(join(dir, 'links/empty.url'), '');
  assert.deepEqual(ops('project_files', a).links, { 'links/A.URL': 'https://a.example/x?y=1' });
});

// ---- project_links: capture from the Claude Code session records (~/.claude/projects/<slug>/*.jsonl) ----
const jl = (type, content, extra = {}) => JSON.stringify({ type, message: { role: type, content }, ...extra }) + '\n';
const txt = (type, text, extra) => jl(type, [{ type: 'text', text }], extra);
const gitq = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { env, encoding: 'utf8' });

test('project_links: a link file that appears in links/ by another route (a session wrote it, a pull) is reported once, so the page shows it', () => {
  const dir = join(HOME, 'projects/lk/own'), a = { fullPath: 'lk/own', projectDir: dir };
  mkdirSync(join(dir, 'links'), { recursive: true }); gitq(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'links/old.url'), '[InternetShortcut]\nURL=https://old.example/\n');
  assert.deepEqual(ops('project_links', a), { ok: true, added: 0, paths: [] }, 'first run: what is there is only recorded');
  mkdirSync(join(dir, 'links/best'));
  writeFileSync(join(dir, 'links/best/Maker A.url'), '[InternetShortcut]\nURL=https://a.example/\n');
  writeFileSync(join(dir, 'links/notes.txt'), 'not a link');
  assert.deepEqual(ops('project_links', a), { ok: true, added: 1, paths: ['links/best/Maker A.url'] });
  assert.deepEqual(ops('project_links', a), { ok: true, added: 0, paths: [] }, 'once');
  rmSync(join(dir, 'links/old.url'));
  assert.deepEqual(ops('project_links', a), { ok: true, added: 0, paths: [] }, 'a removed file is not news');
});

test('project_links: first run captures nothing; later text links become links/<name>.url (git-added); tool output, secrets, sidechains ignored', () => {
  const dir = join(HOME, 'projects/lk/repo'), a = { fullPath: 'lk/repo', projectDir: dir };
  mkdirSync(dir, { recursive: true }); gitq(dir, 'init', '-q', '-b', 'main');
  const slug = resolve(dir).replace(/[^A-Za-z0-9]/g, '-'), sdir = join(HOME, '.claude/projects', slug);
  assert.deepEqual(ops('project_links', a), { ok: true, added: 0, paths: [] }, 'no session folder yet');
  mkdirSync(sdir, { recursive: true });
  const f = join(sdir, 's1.jsonl');
  writeFileSync(f, txt('assistant', 'old https://old.example/before'));
  assert.deepEqual(ops('project_links', a), { ok: true, added: 0, paths: [] });
  assert.ok(existsSync(join(HOME, '.local/state/mam-links', slug + '.json')), 'state outside the repo');
  assert.ok(!existsSync(join(dir, 'links')), 'no backfill');
  const add = (s) => writeFileSync(f, readFileSync(f, 'utf8') + s);
  add(txt('assistant', 'See [the Node docs](https://nodejs.org/api/fs.html) and https://example.com/blog/my-first_post. Also (https://www.github.com/foo/bar).'));
  add(jl('assistant', [{ type: 'tool_use', name: 'Bash', input: { command: 'curl https://tool.example/use' } }, { type: 'thinking', thinking: 'https://think.example/a' }]));
  add(jl('user', [{ type: 'tool_result', content: 'https://result.example/out' }]));
  add(txt('assistant', 'https://api.example.com/x?token=abc and https://ok.example.com/p?a=1&access_key=zz and http://localhost:3000/x and https://x.example.com/{id}', { isSidechain: true }));
  add(txt('assistant', 'https://secret.example.com/x?token=abc https://sig.example.com/?X-Amz-Signature=1 https://nodot/x https://ell.example.com/a...b'));
  add(jl('user', 'plain string prompt https://typed.example.org/a/b%20c'));
  add('{"half a line');
  let r = ops('project_links', a);
  assert.equal(r.ok, true);
  assert.deepEqual(r.paths.sort(), ['links/example.com my first post.url', 'links/github.com bar.url', 'links/the Node docs.url', 'links/typed.example.org b c.url']);
  assert.equal(r.added, 4);
  assert.equal(readFileSync(join(dir, 'links/the Node docs.url'), 'utf8'), '[InternetShortcut]\nURL=https://nodejs.org/api/fs.html\n');
  assert.match(gitq(dir, 'ls-files', '--stage', 'links'), /the Node docs\.url/, 'git-added');
  assert.deepEqual(ops('project_links', a), { ok: true, added: 0, paths: [] }, 'nothing new = nothing');
  // the half line completes later: it is read then (only whole lines are consumed)
  add('"}\n' + txt('assistant', 'later https://later.example.net/'));
  assert.equal(ops('project_links', a).added, 1);
  // a deleted link is not captured again; a moved one is not either (it is held by a .url file elsewhere)
  rmSync(join(dir, 'links/later.example.net.url'));
  gitq(dir, 'mv', 'links/the Node docs.url', 'docs-ref.url');
  add(txt('assistant', 'again https://later.example.net/ https://nodejs.org/api/fs.html https://nodejs.org/api/path.html'));
  r = ops('project_links', a);
  assert.deepEqual(r.paths, ['links/nodejs.org path.html.url']);
  // a new session file is read from its start; names collide as " 2"
  writeFileSync(join(sdir, 's2.jsonl'), txt('assistant', '[the Node docs](https://nodejs.org/other)'));
  assert.deepEqual(ops('project_links', a).paths, ['links/the Node docs.url']);
  assert.equal(ops('project_links', a).added, 0);
  writeFileSync(join(sdir, 's3.jsonl'), txt('assistant', '[the Node docs](https://nodejs.org/third)'));
  assert.deepEqual(ops('project_links', a).paths, ['links/the Node docs 2.url']);
  // Amazon naming: a cart link's title + item count, a product link's slug
  add(txt('assistant', 'https://www.amazon.com/gp/aws/cart/add.html?ASIN.1=B07FH8XH4S&Quantity.1=2&ASIN.2=B0997L97MK&Quantity.2=1&AssociateTag=me-20#Pantry-spices https://www.amazon.com/McCormick-Garlic/dp/B07FH8XH4S?th=1'));
  assert.deepEqual(ops('project_links', a).paths.sort(), ['links/Amazon McCormick Garlic.url', 'links/Amazon Pantry spices (2 items).url']);
});

test('project_links: at most 50 new links per run, the rest on the next', () => {
  const dir = join(HOME, 'projects/lk/many'), a = { fullPath: 'lk/many', projectDir: dir };
  mkdirSync(dir, { recursive: true }); gitq(dir, 'init', '-q', '-b', 'main');
  const sdir = join(HOME, '.claude/projects', resolve(dir).replace(/[^A-Za-z0-9]/g, '-')); mkdirSync(sdir, { recursive: true });
  const f = join(sdir, 's.jsonl'); writeFileSync(f, '');
  ops('project_links', a);
  writeFileSync(f, Array.from({ length: 60 }, (_, i) => txt('assistant', `https://many.example.com/p${i}`)).join(''));
  assert.equal(ops('project_links', a).added, 50);
  assert.equal(ops('project_links', a).added, 10);
  assert.equal(ops('project_links', a).added, 0);
});

test('project_move: file (tracked, untracked), folder, .url gets git-added; destination exists / outside / .git / into itself refused; empty parents pruned', () => {
  const dir = join(HOME, 'projects/mv/repo'), a = { fullPath: 'mv/repo', projectDir: dir };
  mkdirSync(join(dir, 'docs/sub'), { recursive: true }); gitq(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'docs/sub/t.md'), 't'); writeFileSync(join(dir, 'u.txt'), 'u'); writeFileSync(join(dir, 'docs/keep.md'), 'k');
  gitq(dir, 'add', 'docs'); gitq(dir, 'commit', '-q', '-m', 'x');
  assert.deepEqual(ops('project_move', { ...a, from: 'docs/sub/t.md', to: 'new/dir/t2.md' }), { ok: true, moved: true, to: 'new/dir/t2.md' });
  assert.ok(existsSync(join(dir, 'new/dir/t2.md')) && !existsSync(join(dir, 'docs/sub')), 'moved, empty parent pruned');
  assert.match(gitq(dir, 'status', '--porcelain'), /R.*docs\/sub\/t\.md -> new\/dir\/t2\.md/, 'a tracked move is a git mv');
  assert.equal(ops('project_move', { ...a, from: 'u.txt', to: 'moved/u.txt' }).moved, true);
  assert.equal(gitq(dir, 'ls-files', 'moved'), '', 'an untracked file stays untracked');
  writeFileSync(join(dir, 'x.url'), '[InternetShortcut]\nURL=https://x.example/\n');
  ops('project_move', { ...a, from: 'x.url', to: 'links/x.url' });
  assert.match(gitq(dir, 'ls-files', 'links'), /links\/x\.url/, 'links are always added');
  assert.equal(ops('project_move', { ...a, from: 'new', to: 'renamed' }).moved, true);
  assert.ok(existsSync(join(dir, 'renamed/dir/t2.md')) && !existsSync(join(dir, 'new')));
  assert.equal(gitq(dir, 'ls-files', 'renamed/dir'), 'renamed/dir/t2.md\n');
  const err = (from, to) => ops('project_move', { ...a, from, to }).error;
  assert.equal(err('docs/keep.md', 'renamed'), 'something with that name already exists');
  assert.equal(err('docs/keep.md', '../x'), 'invalid destination path');
  assert.equal(err('../x', 'y'), 'invalid source path');
  assert.equal(err('/etc/passwd', 'y'), 'invalid source path');
  assert.equal(err('docs/keep.md', '.git/x'), 'that path is not available');
  assert.equal(err('.git', 'g'), 'that path is not available');
  assert.equal(err('renamed', 'renamed/dir/in'), 'a folder cannot be moved into itself');
  assert.equal(err('nope', 'y'), 'no such file or folder in the project');
  symlinkSync(HOME, join(dir, 'out')); assert.equal(err('docs/keep.md', 'out/x'), 'that path is outside the project');
});

test('project_delete: tracked file, untracked file, folder (tracked + untracked + ignored); root, .git, escapes refused; empty parents pruned', () => {
  const dir = join(HOME, 'projects/rm/repo'), a = { fullPath: 'rm/repo', projectDir: dir };
  mkdirSync(join(dir, 'd/e'), { recursive: true }); gitq(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, '.gitignore'), '*.log\n'); writeFileSync(join(dir, 'a.md'), 'a'); writeFileSync(join(dir, 'd/e/t.md'), 't'); writeFileSync(join(dir, 'b.md'), 'b');
  gitq(dir, 'add', '.'); gitq(dir, 'commit', '-q', '-m', 'x');
  writeFileSync(join(dir, 'd/e/new.md'), 'n'); writeFileSync(join(dir, 'd/e/x.log'), 'l');
  assert.deepEqual(ops('project_delete', { ...a, path: 'a.md' }), { ok: true, deleted: true, files: 1 });
  assert.ok(!existsSync(join(dir, 'a.md'))); assert.equal(gitq(dir, 'ls-files', 'a.md'), '');
  writeFileSync(join(dir, 'free.md'), 'f');
  assert.equal(ops('project_delete', { ...a, path: 'free.md' }).deleted, true); assert.ok(!existsSync(join(dir, 'free.md')));
  assert.deepEqual(ops('project_delete', { ...a, path: 'd' }), { ok: true, deleted: true, files: 3 });
  assert.ok(!existsSync(join(dir, 'd')) && existsSync(join(dir, 'b.md')));
  assert.equal(gitq(dir, 'ls-files'), '.gitignore\nb.md\n');
  for (const [path, error] of [['', 'invalid file path'], ['.', 'invalid file path'], ['../x', 'invalid file path'], ['/etc', 'invalid file path'], ['.git', 'that path is not available'], ['.git/config', 'that path is not available'], ['nope', 'no such file or folder in the project']]) assert.equal(ops('project_delete', { ...a, path }).error, error, path);
  symlinkSync(HOME, join(dir, 'out')); writeFileSync(join(HOME, 'keepme'), 'k');
  assert.equal(ops('project_delete', { ...a, path: 'out/keepme' }).error, 'that path is outside the project');
  assert.equal(ops('project_delete', { ...a, path: 'out' }).deleted, true, 'a symlink is removed itself, never its target'); assert.ok(existsSync(join(HOME, 'keepme')));
});

test('repo_check: an unreachable remote answers the git error; a bad url is refused', () => {
  const r = ops('repo_check', { url: 'git@127.0.0.1:/nope/repo.git' });
  assert.equal(r.ok, true); assert.equal(r.reachable, false); assert.ok(r.error && r.error.length < 301);
  assert.deepEqual(ops('repo_check', { url: 'file:///tmp/x' }).ok, false);
  assert.deepEqual(ops('repo_check', { url: '-oProxyCommand=x' }).ok, false);
});

test('repo_link: empty upstream -> origin set and pushed; upstream with history -> linked, never pushed; bad url refused; origin re-pointed', () => {
  const g = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { env, encoding: 'utf8' });
  const mk = (name) => { const dir = join(HOME, 'projects', name); mkdirSync(dir, { recursive: true }); g(dir, 'init', '-q', '-b', 'main'); writeFileSync(join(dir, 'a.txt'), name); g(dir, 'add', '-A'); g(dir, 'commit', '-q', '-m', 'scaffold'); return dir; };
  const bare = (name) => { const b = join(HOME, 'bare', name + '.git'); mkdirSync(b, { recursive: true }); execFileSync('git', ['init', '-q', '--bare', '-b', 'main', b]); return b; };
  const a = (name, url) => ({ fullPath: name, projectDir: join(HOME, 'projects', name), url });
  // the validator wants an scp-style host:/abs/path; the temp HOME's gitconfig rewrites "localhost:/<path>" to the local bare repo
  writeFileSync(join(HOME, '.gitconfig'), '[url "/"]\n\tinsteadOf = localhost:/\n');
  const emptyBare = bare('empty'), p1 = mk('rl1');
  const url1 = 'localhost:' + emptyBare;
  const run2 = (args) => ops('repo_link', args);
  assert.deepEqual(run2(a('rl1', url1)), { ok: true, linked: true, pushed: true });
  assert.equal(g(p1, 'config', 'remote.origin.url').trim(), url1);
  assert.equal(g(emptyBare, 'rev-parse', 'main').trim(), g(p1, 'rev-parse', 'HEAD').trim());
  assert.equal(g(p1, 'rev-parse', '--abbrev-ref', '@{u}').trim(), 'origin/main');
  assert.deepEqual(run2(a('rl1', url1)), { ok: true, linked: true, pushed: false, reason: 'already in sync' });
  // an upstream with its own history: nothing is pushed, nothing is forced, origin is re-pointed (set-url)
  const hist = bare('hist'), other = mk('rl-other'); g(other, 'remote', 'add', 'origin', hist); g(other, 'push', '-q', 'origin', 'main');
  const p2 = mk('rl2'); g(p2, 'remote', 'add', 'origin', 'localhost:/old/place.git');
  assert.deepEqual(run2(a('rl2', 'localhost:' + hist)), { ok: true, linked: true, pushed: false, reason: 'the remote already has history' });
  assert.equal(g(p2, 'config', 'remote.origin.url').trim(), 'localhost:' + hist);
  assert.equal(g(hist, 'rev-parse', 'main').trim(), g(other, 'rev-parse', 'HEAD').trim());
  // unreachable: still linked, with the reason; refused addresses and a missing repo fail before anything changes
  assert.equal(ops('repo_link', a('rl2', 'git@127.0.0.1:/nope/x.git')).linked, true);
  assert.equal(ops('repo_link', a('rl2', 'git@127.0.0.1:/nope/x.git')).pushed, false);
  for (const url of ['', 'file:///tmp/x', '-oProxyCommand=x', 'a b']) assert.equal(ops('repo_link', a('rl2', url)).ok, false, url);
  assert.equal(ops('repo_link', a('nogit', 'git@h:/a/b.git')).ok, false);
});

test('repo_key + repo_link own_key: the project\'s own key is made once, linking with it sets core.sshCommand (both seats), linking without it unsets', () => {
  const g = (dir, ...a) => { try { return execFileSync('git', ['-C', dir, ...a], { env, encoding: 'utf8' }).trim(); } catch { return null; } };
  const full = 'octo/rk', pdir = join(HOME, 'projects', full), sdir = join(HOME, '.local/share/mam/seats/2', full), a = { fullPath: full, projectDir: pdir };
  mkdirSync(pdir, { recursive: true }); g(pdir, 'init', '-q', '-b', 'main'); writeFileSync(join(pdir, 'a'), 'a'); g(pdir, 'add', '-A'); g(pdir, 'commit', '-qm', 'a');
  writeFileSync(join(HOME, '.gitconfig'), '[url "/"]\n\tinsteadOf = localhost:/\n');
  const b = join(HOME, 'bare', 'rk.git'); mkdirSync(b, { recursive: true }); execFileSync('git', ['init', '-q', '--bare', '-b', 'main', b]);
  const url = 'localhost:' + b;
  assert.deepEqual(ops('repo_key', a), { ok: true, key: '', created: false, in_use: false });
  assert.match(ops('repo_link', { ...a, url, own_key: true }).error, /no access key yet/);
  assert.equal(g(pdir, 'remote', 'get-url', 'origin'), null); // refused before anything changed
  const k = ops('repo_key', { ...a, create: true });
  assert.match(k.key, /^ssh-ed25519 \S+ my-ai-mind octo\/rk$/); assert.equal(k.created, true);
  assert.deepEqual(ops('repo_key', { ...a, create: true }), { ok: true, key: k.key, created: false, in_use: false });
  assert.equal(ops('repo_key', { fullPath: 'octo/other', projectDir: join(HOME, 'projects/octo/other') }).key, ''); // one key per project
  assert.equal(ops('repo_check', { ...a, url, own_key: true }).reachable, true);
  assert.deepEqual(ops('repo_link', { ...a, url, own_key: true }), { ok: true, linked: true, pushed: true });
  assert.match(g(pdir, 'config', '--get', 'core.sshCommand'), /-i \S*mam_repo_\w+ -o IdentitiesOnly=yes/);
  assert.equal(ops('repo_key', a).in_use, true);
  // the second seat takes the setting when it is made, and follows a later change through seat_origin
  assert.equal(ops('seat_create', a).created, true);
  assert.match(g(sdir, 'config', '--get', 'core.sshCommand'), /mam_repo_/);
  assert.deepEqual(ops('repo_link', { ...a, url }), { ok: true, linked: true, pushed: false, reason: 'already in sync' });
  assert.equal(g(pdir, 'config', '--get', 'core.sshCommand'), null); // linked without the key: the workspace's own identity again
  assert.equal(ops('repo_key', a).in_use, false);
  assert.equal(ops('seat_origin', { ...a, url }).updated, true);
  assert.equal(g(sdir, 'config', '--get', 'core.sshCommand'), null);
  // a setting that is not ours (no mam_repo_ in it) is never touched
  g(pdir, 'config', 'core.sshCommand', 'ssh -i /somewhere/else'); ops('repo_link', { ...a, url });
  assert.equal(g(pdir, 'config', '--get', 'core.sshCommand'), 'ssh -i /somewhere/else');
});

test('ssh_pubkey / ssh_keygen: empty until created; keygen never overwrites an existing key', () => {
  assert.deepEqual(ops('ssh_pubkey'), { ok: true, key: '' });
  const k = ops('ssh_keygen');
  assert.equal(k.ok, true); assert.equal(k.created, true); assert.match(k.key, /^ssh-ed25519 \S+ my-ai-mind$/);
  assert.equal(statSync(join(HOME, '.ssh')).mode & 0o777, 0o700);
  const priv = readFileSync(join(HOME, '.ssh/id_ed25519'), 'utf8');
  assert.deepEqual(ops('ssh_keygen'), { ok: true, key: k.key, created: false });
  assert.equal(readFileSync(join(HOME, '.ssh/id_ed25519'), 'utf8'), priv);
  assert.deepEqual(ops('ssh_pubkey'), { ok: true, key: k.key });
});

test('connect_key: creates ~/.ssh/id_mam_connect once; the same public key every time', () => {
  const k = ops('connect_key');
  assert.equal(k.ok, true); assert.match(k.pubkey, /^ssh-ed25519 \S+ mam-connect$/);
  assert.equal(statSync(join(HOME, '.ssh')).mode & 0o777, 0o700);
  const priv = readFileSync(join(HOME, '.ssh/id_mam_connect'), 'utf8');
  assert.deepEqual(ops('connect_key'), k);
  assert.equal(readFileSync(join(HOME, '.ssh/id_mam_connect'), 'utf8'), priv);
});

test('connect_sync: config.d/mam + known_hosts_mam (0600), Include once and first, quoted user, empty list, bad fields refused', () => {
  const HK = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIhost';
  const cfgPath = join(HOME, '.ssh/config');
  writeFileSync(cfgPath, 'Host other\n  User x\n');
  const m = [{ name: 'beta', ssh_user: 'sam', ssh_port: 2222, host_key: HK }, { name: 'office-pc', ssh_user: 'Jane Doe', ssh_port: 22, host_key: 'ecdsa-sha2-nistp256 AAAAE2Vj' }];
  assert.deepEqual(ops('connect_sync', { machines: m }), { ok: true, count: 2 });
  assert.deepEqual(ops('connect_sync', { machines: m }), { ok: true, count: 2 });
  const conf = readFileSync(join(HOME, '.ssh/config.d/mam'), 'utf8');
  assert.match(conf, /^Host beta\n {2}User sam\n {2}HostKeyAlias mam-beta\n {2}UserKnownHostsFile ~\/\.ssh\/known_hosts_mam\n {2}StrictHostKeyChecking yes\n {2}IdentityFile ~\/\.ssh\/id_mam_connect\n {2}IdentitiesOnly yes\n {2}ServerAliveInterval 30\n {2}ServerAliveCountMax 3\n {2}ProxyCommand mam-connect beta\n/);
  assert.ok(conf.includes('Host office-pc\n  User "Jane Doe"\n'));
  assert.equal(readFileSync(join(HOME, '.ssh/known_hosts_mam'), 'utf8'), `mam-beta ${HK}\nmam-office-pc ecdsa-sha2-nistp256 AAAAE2Vj\n`);
  for (const f of ['config', 'config.d/mam', 'known_hosts_mam']) assert.equal(statSync(join(HOME, '.ssh', f)).mode & 0o777, 0o600, f);
  const cfg = readFileSync(cfgPath, 'utf8');
  assert.equal(cfg, 'Include config.d/*\nHost other\n  User x\n');
  assert.deepEqual(ops('connect_sync', { machines: [] }), { ok: true, count: 0 });
  assert.equal(readFileSync(join(HOME, '.ssh/config.d/mam'), 'utf8'), '');
  assert.equal(readFileSync(join(HOME, '.ssh/known_hosts_mam'), 'utf8'), '');
  assert.equal(readFileSync(cfgPath, 'utf8').split('Include config.d/*').length, 2);
  for (const bad of [{ name: 'a\nb' }, { name: 'Bad' }, { name: 'a b' }, { name: '-x' }, { ssh_user: 'a\nProxyCommand x' }, { ssh_user: 'a\n' }, { ssh_user: 'a;b' }, { ssh_port: 0 }, { ssh_port: '22' },
    { host_key: `${HK}\nssh-rsa AAAA` }, { host_key: `${HK}\n` }, { host_key: 'ssh-dss AAAA' }]) {
    assert.equal(ops('connect_sync', { machines: [{ ...m[0], ...bad }] }).ok, false, JSON.stringify(bad));
  }
  assert.equal(ops('connect_sync', { machines: [m[0], m[0]] }).ok, false); // duplicate name
  assert.equal(ops('connect_sync', {}).ok, false);
  assert.equal(readFileSync(join(HOME, '.ssh/config.d/mam'), 'utf8'), ''); // a refused call wrote nothing
});

test('connect_sync: one computer with several systems is one Host block and one known_hosts line per system; a bad extra key is refused', () => {
  const HK = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIhost'; const HK2 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIsecond';
  const m = [{ name: 'gamma', ssh_user: 'me', ssh_port: 22, host_key: HK, host_keys: [HK, HK2] }];
  assert.deepEqual(ops('connect_sync', { machines: m }), { ok: true, count: 1 });
  const conf = readFileSync(join(HOME, '.ssh/config.d/mam'), 'utf8');
  assert.equal(conf.split('Host gamma\n').length, 2);
  assert.equal(readFileSync(join(HOME, '.ssh/known_hosts_mam'), 'utf8'), `mam-gamma ${HK}\nmam-gamma ${HK2}\n`);
  assert.equal(ops('connect_sync', { machines: [{ ...m[0], host_keys: ['ssh-dss AAAA'] }] }).ok, false);
  ops('connect_sync', { machines: [] });
});

test('connect_sync with models: ~/.config/mam/models.json (0600) + the OpenCode config from mam-model sync; bad fields refused; empty list cleans up', () => {
  const HK = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIhost';
  mkdirSync(join(HOME, '.opencode/bin'), { recursive: true }); writeFileSync(join(HOME, '.opencode/bin/opencode'), '#!/bin/sh\n'); // present: no install is started
  const m = [{ name: 'beta', ssh_user: 'sam', ssh_port: 22, host_key: HK }];
  const c = { id: 12, name: 'beta', machine: 'beta', host: 'localhost', port: 11434, runtime: 'ollama', models: [{ id: 'qwen3-coder:30b', ctx: 65536 }] };
  assert.deepEqual(ops('connect_sync', { machines: m, models: [c] }), { ok: true, count: 1, models: 1 });
  assert.equal(statSync(join(HOME, '.config/mam/models.json')).mode & 0o777, 0o600);
  const cfg = JSON.parse(readFileSync(join(HOME, '.config/opencode/opencode.json'), 'utf8'));
  assert.equal(cfg.provider.m12.models['qwen3-coder:30b'].limit.context, 65536);
  assert.equal(cfg.provider.m12.options.baseURL, 'http://127.0.0.1:21012/v1');
  for (const bad of [{ id: 0 }, { id: '1' }, { name: 'A b' }, { machine: 'nope' }, { host: 'a;b' }, { host: '$(id)' }, { port: 0 }, { port: 70000 }, { runtime: 'x' }, { models: [{ id: "a'b", ctx: 4096 }] }, { models: [{ id: 'a', ctx: 5 }] }, { models: 'x' }]) {
    assert.equal(ops('connect_sync', { machines: m, models: [{ ...c, ...bad }] }).ok, false, JSON.stringify(bad));
  }
  assert.equal(ops('connect_sync', { machines: m, models: [c, c] }).ok, false); // duplicate id
  assert.equal(ops('connect_sync', { machines: m, models: 'x' }).ok, false);
  assert.deepEqual(ops('connect_sync', { machines: m, models: [] }), { ok: true, count: 1, models: 0 });
  assert.equal(existsSync(join(HOME, '.config/opencode/opencode.json')), false);
  assert.deepEqual(ops('connect_sync', { machines: m }), { ok: true, count: 1 }); // an older server sends no models: nothing model-related runs
});

test('connect_sync creates ~/.ssh/config when there is none', () => {
  rmSync(join(HOME, '.ssh/config'), { force: true });
  assert.equal(ops('connect_sync', { machines: [] }).ok, true);
  assert.equal(readFileSync(join(HOME, '.ssh/config'), 'utf8'), 'Include config.d/*\n');
});

/* ---- scheduled jobs (docs/design/schedule.md): job_start launches detached, job_state reports ---- */
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 8000) => { for (const t = Date.now() + ms; Date.now() < t;) { const v = f(); if (v) return v; await sleepMs(50); } throw new Error('timed out'); };
const jobDir = (id) => join(HOME, '.mam/jobs', String(id));
const jstate = (id) => ops('job_state', { ids: [id] }).states[String(id)];
const jargs = (o = {}) => ({ id: 41, name: 'nightly', project: 'jobs/p', command: 'echo hi $MAM_JOB; pwd', timeout_min: 1, ...o });

test('job_start validates everything and needs the project folder', () => {
  mkdirSync(join(HOME, 'projects/jobs/p'), { recursive: true });
  for (const [o, err] of [[{ id: 0 }, 'invalid job id'], [{ id: '7' }, 'invalid job id'], [{ name: 'a b' }, 'invalid job name'], [{ project: '../x' }, 'invalid project'], [{ project: 'a/../b' }, 'invalid project'],
    [{ command: '' }, 'invalid command'], [{ command: 'x'.repeat(2001) }, 'invalid command'], [{ timeout_min: 0 }, 'invalid timeout'], [{ timeout_min: 1441 }, 'invalid timeout'], [{ timeout_min: '5' }, 'invalid timeout'],
    [{ project: 'nope/none' }, 'the project folder is not in this sandbox yet (open the project once to clone it)']]) {
    assert.deepEqual(ops('job_start', jargs(o)), { ok: false, error: err }, JSON.stringify(o));
  }
  assert.deepEqual(ops('job_state', { ids: 'x' }), { ok: false, error: 'invalid ids' });
  assert.deepEqual(ops('job_state', { ids: [1.5] }), { ok: false, error: 'invalid ids' });
  assert.deepEqual(ops('job_state', { ids: [999] }), { ok: true, states: {} });
});

test('job_start: returns at once, runs in the project with MAM_JOB, logs the output, state.json records the exit; a second start while running is refused as running', async () => {
  mkdirSync(join(HOME, 'projects/jobs/p'), { recursive: true });
  const r = ops('job_start', jargs({ id: 42, command: 'echo hi $MAM_JOB; pwd; sleep 1; exit 3' }));
  assert.equal(r.ok, true);
  assert.match(r.log, /^\d{8}T\d{6}Z\.log$/);
  assert.equal(jstate(42).running, true);
  const again = ops('job_start', jargs({ id: 42, command: 'echo second' }));
  assert.deepEqual([again.ok, again.running], [true, true]);
  const s = await until(() => { const x = jstate(42); return x.running ? null : x; });
  assert.deepEqual([s.exit, s.running, s.lost], [3, false, undefined]);
  assert.ok(s.ended >= s.started);
  assert.equal(readFileSync(join(jobDir(42), r.log), 'utf8'), `hi nightly\n${join(HOME, 'projects/jobs/p')}\n`);
  assert.ok(!readFileSync(join(jobDir(42), r.log), 'utf8').includes('second'));
  assert.equal(statSync(jobDir(42)).mode & 0o777, 0o700);
});

test('job_start: an exit code (124 = timeout(1)\'s own) is passed through; a killed runner is reported lost; only the newest 20 logs stay', async () => {
  mkdirSync(join(HOME, 'projects/jobs/p'), { recursive: true });
  // the budget is whole minutes, too slow to wait out here: the 124 that timeout(1) would exit with is the command's own exit instead
  ops('job_start', jargs({ id: 43, command: 'exit 124' }));
  const s = await until(() => { const x = jstate(43); return x.running ? null : x; });
  assert.equal(s.exit, 124);
  // lost: the runner dies without writing an end
  ops('job_start', jargs({ id: 44, command: 'sleep 30' }));
  const pid = await until(() => JSON.parse(readFileSync(join(jobDir(44), 'state.json'), 'utf8')).pid);
  process.kill(pid, 'SIGKILL');
  const l = await until(() => { const x = jstate(44); return x.running ? null : x; });
  assert.deepEqual([l.running, l.lost], [false, true]);
  // retention
  mkdirSync(jobDir(45), { recursive: true });
  for (let i = 0; i < 25; i++) writeFileSync(join(jobDir(45), `2020010${i % 10}T0000${String(i).padStart(2, '0')}Z.log`), 'old');
  ops('job_start', jargs({ id: 45, command: 'true' }));
  await until(() => { const x = jstate(45); return x.running ? null : x; });
  const logs = readdirSync(jobDir(45)).filter((f) => f.endsWith('.log'));
  assert.equal(logs.length, 20);
});

test('job_start: output past 1 MiB is dropped (the log is capped, the job still finishes and its exit is kept)', async () => {
  mkdirSync(join(HOME, 'projects/jobs/p'), { recursive: true });
  const r = ops('job_start', jargs({ id: 46, command: 'head -c 3000000 /dev/zero | tr "\\0" x; exit 5' }));
  const s = await until(() => { const x = jstate(46); return x.running ? null : x; });
  assert.equal(s.exit, 5);
  const size = statSync(join(jobDir(46), r.log)).size;
  assert.ok(size >= 1048576 && size < 1048576 + 100, `log ${size}`);
});

/* ---- prompt jobs: `claude -p` through the same runner. A FAKE claude in the temp HOME echoes what it was given; the real one is never run. ---- */
test('job_start (prompt): validates the kind and the prompt', () => {
  mkdirSync(join(HOME, 'projects/jobs/p'), { recursive: true });
  const p = (o) => jargs({ kind: 'prompt', command: undefined, prompt: 'hello', ...o });
  for (const [o, err] of [[{ kind: 'shell' }, 'invalid kind'], [{ prompt: '' }, 'invalid prompt'], [{ prompt: '  \n' }, 'invalid prompt'], [{ prompt: 'x'.repeat(4001) }, 'invalid prompt'],
    [{ prompt: 'a\0b' }, 'invalid prompt'], [{ prompt: 5 }, 'invalid prompt'], [{ prompt: undefined }, 'invalid prompt']]) {
    assert.deepEqual(ops('job_start', p(o)), { ok: false, error: err }, JSON.stringify(o));
  }
  assert.deepEqual(ops('job_start', jargs({ command: undefined })), { ok: false, error: 'invalid command' }); // no kind = a command job: it needs its command
});

test('job_start (prompt): runs `claude -p --permission-mode bypassPermissions` in the project with IS_SANDBOX and the prompt on STDIN only (a dash or shell text is just text)', async () => {
  mkdirSync(join(HOME, 'projects/jobs/p'), { recursive: true });
  mkdirSync(join(HOME, '.local/bin'), { recursive: true });
  writeFileSync(join(HOME, '.local/bin/claude'), '#!/bin/bash\nprintf "ARGV:"; printf " [%s]" "$@"; echo\necho "IS_SANDBOX=$IS_SANDBOX MAM_JOB=$MAM_JOB"\npwd\necho STDIN:\ncat\n', { mode: 0o755 });
  const prompt = '--dangerously-skip-permissions; $(touch /tmp/never-created-by-test) `id`\nsecond "line" \'q\'';
  const r = ops('job_start', jargs({ id: 51, kind: 'prompt', command: undefined, prompt }));
  assert.equal(r.ok, true);
  const s = await until(() => { const x = jstate(51); return x.running ? null : x; });
  assert.equal(s.exit, 0);
  const log = readFileSync(join(jobDir(51), r.log), 'utf8');
  assert.equal(log, `ARGV: [-p] [--permission-mode] [bypassPermissions]\nIS_SANDBOX=1 MAM_JOB=nightly\n${join(HOME, 'projects/jobs/p')}\nSTDIN:\n${prompt}`);
  assert.ok(!existsSync('/tmp/never-created-by-test'));
});

test('job_start (prompt): a claude that exits non-zero ends as that exit, with its message in the log', async () => {
  mkdirSync(join(HOME, 'projects/jobs/p'), { recursive: true });
  writeFileSync(join(HOME, '.local/bin/claude'), '#!/bin/bash\ncat >/dev/null\necho "Not logged in" >&2\nexit 1\n', { mode: 0o755 });
  const r = ops('job_start', jargs({ id: 52, kind: 'prompt', command: undefined, prompt: 'hi' }));
  const s = await until(() => { const x = jstate(52); return x.running ? null : x; });
  assert.equal(s.exit, 1);
  assert.match(readFileSync(join(jobDir(52), r.log), 'utf8'), /Not logged in/);
});

test('upload with a project: lands in <project>/upload/ (chunks too), git-added, not pruned; no project or no clone = ~/.claw-uploads', () => {
  const p = project('up');
  const r = ops('upload', p.a({ name: 'doc.txt', data: Buffer.from('he').toString('base64') }));
  assert.deepEqual([r.ok, r.path, r.size], [true, join(p.CLONE, 'upload/doc.txt'), 2]);
  assert.equal(ops('upload', p.a({ name: 'doc.txt', data: Buffer.from('llo').toString('base64'), offset: 2 })).size, 5);
  assert.equal(readFileSync(join(p.CLONE, 'upload/doc.txt'), 'utf8'), 'hello');
  assert.equal(sh(`git -C '${p.CLONE}' status --short upload`).trim(), 'A  upload/doc.txt'); // git-added on arrival, like a link
  assert.equal(ops('upload', { name: 'x.txt', data: 'aGk=' }).path, join(HOME, '.claw-uploads/x.txt'));
  assert.equal(ops('upload', { fullPath: 'up/nope', projectDir: join(HOME, 'projects/up/nope'), name: 'y.txt', data: 'aGk=' }).path, join(HOME, '.claw-uploads/y.txt'));
});

test('code sources: names and urls are checked, a background clone goes cloning -> ready (or failed with git\'s error), own key made once, remove refuses unpushed work', async () => {
  const pdir = join(HOME, 'projects/octo/srcproj'), full = 'octo/srcproj', a = { fullPath: full, projectDir: pdir };
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8' });
  assert.equal(ops('source_list', a).ok, false); // no clone of the project yet
  mkdirSync(pdir, { recursive: true }); git(pdir, 'init', '-q'); writeFileSync(join(pdir, 'README'), 'x\n'); git(pdir, 'add', '.'); git(pdir, 'commit', '-qm', 'one');
  assert.deepEqual(ops('source_list', a), { ok: true, sources: [] });
  for (const name of ['', '../x', 'a/b', '.hid', 'x.git', '-rf']) assert.equal(ops('source_add', { ...a, name, url: 'git@127.0.0.1:/nope/repo.git' }).ok, false, name);
  assert.equal(ops('source_add', { ...a, name: 'lib', url: 'file:///tmp/x' }).ok, false);
  assert.match(ops('source_add', { ...a, name: 'lib', url: 'git@127.0.0.1:/nope/repo.git', own_key: true }).error, /no access key yet/);
  // its own key: created once, the same line afterwards; nothing without `create`
  assert.deepEqual(ops('source_key', { ...a, name: 'lib' }), { ok: true, key: '', created: false });
  const k = ops('source_key', { ...a, name: 'lib', create: true });
  assert.match(k.key, /^ssh-ed25519 \S+ my-ai-mind lib$/); assert.equal(k.created, true);
  assert.deepEqual(ops('source_key', { ...a, name: 'lib', create: true }), { ok: true, key: k.key, created: false });
  assert.equal(ops('source_key', { ...a, name: 'other' }).key, ''); // a key per source
  // a clone that fails leaves nothing but a note: the add answers at once, the list then says failed + git's last line, the project ignores sources/
  writeFileSync(join(HOME, '.gitconfig'), '[url "/"]\n\tinsteadOf = localhost:/\n'); // the validator wants host:/path; this makes "localhost:/x" the local /x
  const f = ops('source_add', { ...a, name: 'lib', url: 'localhost:/nonexistent/none.git', own_key: true });
  assert.deepEqual([f.ok, f.added, f.cloning], [true, true, true]);
  const bad = await until(() => ops('source_list', a).sources.find((x) => x.state === 'failed'));
  assert.deepEqual([bad.name, bad.state], ['lib', 'failed']); assert.ok(bad.error && bad.error.length < 301); // git's last line
  assert.equal(existsSync(join(pdir, 'sources/lib')), false); assert.equal(existsSync(join(pdir, 'sources/.lib.cloning')), false);
  assert.match(readFileSync(join(pdir, '.gitignore'), 'utf8'), /^\/sources\/$/m);
  assert.equal(git(pdir, 'status', '--porcelain'), ''); // the .gitignore line was committed, the tree is clean
  // a clone over a real (local) repository: cloning or already ready, then ready with the key set on the clone; a failed note is cleared by the retry
  const src = join(pdir, 'sources/lib'), up = join(HOME, 'up.git'), seed = join(HOME, 'upseed');
  execFileSync('git', ['init', '-q', '--bare', up], { env }); execFileSync('git', ['clone', '-q', up, seed], { env, stdio: 'ignore' });
  writeFileSync(join(seed, 'r'), '0\n'); git(seed, 'add', '.'); git(seed, 'commit', '-qm', 'r0'); git(seed, 'push', '-q', 'origin', 'HEAD');
  assert.equal(ops('source_add', { ...a, name: 'lib', url: 'localhost:' + up, own_key: true }).cloning, true);
  const ok = await until(() => ops('source_list', a).sources.find((x) => x.state === 'ready'));
  assert.deepEqual([ok.name, ok.url, ok.own_key], ['lib', 'localhost:' + up, true]);
  assert.equal(existsSync(join(pdir, 'sources/.lib.failed')) || existsSync(join(pdir, 'sources/.lib.pid')), false);
  git(src, 'config', 'core.sshCommand', 'ssh -i /x/.ssh/mam_src_abc -o IdentitiesOnly=yes');
  writeFileSync(join(src, 'f'), '1\n'); git(src, 'add', '.'); git(src, 'commit', '-qm', 'c1');
  const l = ops('source_list', a).sources;
  assert.deepEqual([l.length, l[0].name, l[0].url, l[0].own_key, l[0].state], [1, 'lib', 'localhost:' + up, true, 'ready']);
  assert.equal(git(pdir, 'status', '--porcelain'), ''); // ignored by the project's repo
  assert.match(ops('source_add', { ...a, name: 'lib', url: 'git@127.0.0.1:/nope/repo.git' }).error, /already there/);
  const r = ops('source_remove', { ...a, name: 'lib' });
  assert.equal(r.removed, false); assert.match(r.blocked, /1 commit not on its remote/);
  git(src, 'push', '-q', 'origin', 'HEAD');
  assert.deepEqual(ops('source_remove', { ...a, name: 'lib' }), { ok: true, removed: true });
  assert.equal(existsSync(join(pdir, 'sources')), false);
  assert.equal(ops('source_key', { ...a, name: 'lib' }).key, ''); // its key went with it
  assert.deepEqual(ops('source_remove', { ...a, name: 'lib' }), { ok: true, removed: true, absent: true });
});

test('code sources: a running clone is listed as cloning (and refused a second time), Cancel stops it, a dead runner or a failure note is failed, Remove clears it', async () => {
  const pdir = join(HOME, 'projects/octo/srcrun'), a = { fullPath: 'octo/srcrun', projectDir: pdir };
  mkdirSync(pdir, { recursive: true }); execFileSync('git', ['-C', pdir, 'init', '-q'], { env });
  const root = join(pdir, 'sources'); mkdirSync(join(root, '.big.cloning'), { recursive: true }); writeFileSync(join(root, '.big.cloning', 'partial'), 'x');
  // a stand-in runner: a process in its own session whose command line says --clone-runner
  const c = spawn('sh', ['-c', 'sleep 30; true', '--clone-runner'], { detached: true, stdio: 'ignore' }); c.unref();
  writeFileSync(join(root, '.big.pid'), JSON.stringify({ pid: c.pid, url: 'git@github.com:o/big.git', own_key: true }));
  const l = ops('source_list', a).sources;
  assert.deepEqual(l.map((x) => [x.name, x.state, x.url, x.own_key]), [['big', 'cloning', 'git@github.com:o/big.git', true]]);
  assert.match(ops('source_add', { ...a, name: 'big', url: 'git@github.com:o/big.git' }).error, /already being copied/);
  assert.equal(existsSync(join(root, '.big.cloning')), true);
  assert.deepEqual(ops('source_remove', { ...a, name: 'big' }), { ok: true, removed: true });
  await until(() => { try { process.kill(c.pid, 0); return false; } catch { return true; } });
  assert.deepEqual(ops('source_list', a).sources, []); assert.equal(existsSync(join(root, '.big.cloning')), false);
  // a runner that died with its working folder left behind = failed (and the folder is tidied); Remove clears the note
  mkdirSync(join(root, '.dead.cloning'), { recursive: true });
  const d = ops('source_list', a).sources;
  assert.deepEqual([d.length, d[0].name, d[0].state, d[0].error], [1, 'dead', 'failed', 'the copy stopped before it finished']);
  assert.equal(existsSync(join(root, '.dead.cloning')), false);
  assert.deepEqual(ops('source_remove', { ...a, name: 'dead' }), { ok: true, removed: true });
  assert.deepEqual(ops('source_list', a).sources, []);
});

part++; // the next slice of this file (see the top)
test('code sources and the second seat: seat_create copies them (same key), source_add / source_remove act on both seats, either seat\'s unpushed work blocks', async () => {
  const pdir = join(HOME, 'projects/octo/seatsrc'), full = 'octo/seatsrc', a = { fullPath: full, projectDir: pdir };
  const sdir = join(HOME, '.local/share/mam/seats/2', full);
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8' });
  const sources2 = () => ops('source_list', { ...a, seat: 2 }).sources;
  mkdirSync(pdir, { recursive: true }); git(pdir, 'init', '-q', '-b', 'main'); writeFileSync(join(pdir, 'README'), 'x\n'); git(pdir, 'add', '.'); git(pdir, 'commit', '-qm', 'one');
  writeFileSync(join(HOME, '.gitconfig'), '[url "/"]\n\tinsteadOf = localhost:/\n');
  const up = join(HOME, 'upseat.git'), seed = join(HOME, 'upseatseed');
  execFileSync('git', ['init', '-q', '--bare', up], { env }); execFileSync('git', ['clone', '-q', up, seed], { env, stdio: 'ignore' });
  writeFileSync(join(seed, 'r'), '0\n'); git(seed, 'add', '.'); git(seed, 'commit', '-qm', 'r0'); git(seed, 'push', '-q', 'origin', 'HEAD');
  assert.deepEqual(sources2(), []); // no second seat yet
  const key = ops('source_key', { ...a, name: 'lib', create: true }).key; assert.ok(key);
  ops('source_add', { ...a, name: 'lib', url: 'localhost:' + up, own_key: true });
  await until(() => ops('source_list', a).sources.every((x) => x.state === 'ready') && ops('source_list', a).sources.length);
  // the second seat is made: it gets its own clone of lib, the same key setting, and ignores sources/
  assert.equal(ops('seat_create', a).created, true);
  const s2 = await until(() => { const x = sources2(); return x.length && x.every((e) => e.state === 'ready') ? x : null; });
  assert.deepEqual([s2[0].name, s2[0].url, s2[0].own_key], ['lib', 'localhost:' + up, true]);
  assert.equal(git(sdir, 'status', '--porcelain'), '');
  assert.match(git(join(sdir, 'sources/lib'), 'config', '--get', 'core.sshCommand'), /mam_src_/);
  // a source added now is cloned in both seats
  ops('source_add', { ...a, name: 'two', url: 'localhost:' + up });
  await until(() => ['', 'seat'].every((w) => { const x = ops('source_list', w ? { ...a, seat: 2 } : a).sources; return x.length === 2 && x.every((e) => e.state === 'ready'); }));
  assert.match(ops('source_add', { ...a, name: 'two', url: 'localhost:' + up }).error, /already there/);
  // work in the SECOND seat's clone blocks the removal (nothing is removed) and the seat's removal, each naming where it is
  writeFileSync(join(sdir, 'sources/lib/wip'), 'w\n');
  const r = ops('source_remove', { ...a, name: 'lib' });
  assert.equal(r.removed, false); assert.match(r.blocked, /sources\/lib in the second seat still has 1 uncommitted change\. Commit and push them from the second seat first\./);
  assert.equal(existsSync(join(pdir, 'sources/lib')), true);
  const sr = ops('seat_remove', a);
  assert.equal(sr.removed, false); assert.match(sr.blocked, /^sources\/lib in the second seat still has 1 uncommitted change/);
  assert.equal(existsSync(sdir), true);
  rmSync(join(sdir, 'sources/lib/wip'));
  assert.deepEqual(ops('source_remove', { ...a, name: 'lib' }), { ok: true, removed: true });
  assert.equal(existsSync(join(pdir, 'sources/lib')) || existsSync(join(sdir, 'sources/lib')), false);
  assert.equal(ops('source_key', { ...a, name: 'lib' }).key, ''); // the key went when both clones were gone
  assert.deepEqual(sources2().map((e) => e.name), ['two']);
  // a seat whose sources are clean can go, taking them along
  assert.equal(ops('seat_remove', a).removed, true);
  assert.equal(existsSync(sdir), false); assert.deepEqual(ops('source_list', a).sources.map((e) => e.name), ['two']);
});

test('project_links: a second seat\'s sessions are captured into SEAT 2\'s clone (own transcripts, own state); seat 1 is untouched', () => {
  const dir = join(HOME, 'projects/lk2/repo'), dir2 = join(HOME, '.local/share/mam/seats/2/lk2/repo'), a = { fullPath: 'lk2/repo', projectDir: dir };
  for (const d of [dir, dir2]) { mkdirSync(d, { recursive: true }); gitq(d, 'init', '-q', '-b', 'main'); }
  const sdirOf = (d) => join(HOME, '.claude/projects', resolve(d).replace(/[^A-Za-z0-9]/g, '-'));
  mkdirSync(sdirOf(dir), { recursive: true }); mkdirSync(sdirOf(dir2), { recursive: true });
  const f1 = join(sdirOf(dir), 's1.jsonl'), f2 = join(sdirOf(dir2), 's2.jsonl');
  writeFileSync(f1, txt('assistant', 'old https://old1.example/x')); writeFileSync(f2, txt('assistant', 'old https://old2.example/x'));
  assert.deepEqual(ops('project_links', a), { ok: true, added: 0, paths: [], seat2: { added: 0, paths: [] } }, 'first run: offsets only, per seat');
  writeFileSync(f1, readFileSync(f1, 'utf8') + txt('assistant', 'one https://seat1.example.com/a'));
  writeFileSync(f2, readFileSync(f2, 'utf8') + txt('assistant', 'two https://seat2.example.com/b and again https://seat1.example.com/a'));
  const r = ops('project_links', a);
  assert.deepEqual([r.added, r.paths], [1, ['links/seat1.example.com a.url']], 'the response top level stays seat 1\'s');
  assert.equal(r.seat2.added, 2, 'a URL seat 1 holds is still seat 2\'s own capture (the seen list is per seat)');
  assert.ok(existsSync(join(dir2, 'links/seat2.example.com b.url')) && !existsSync(join(dir, 'links/seat2.example.com b.url')), 'each seat writes only its own clone');
  assert.match(gitq(dir2, 'ls-files', '--stage', 'links'), /seat2\.example\.com b\.url/, 'git-added in seat 2');
  assert.deepEqual(ops('project_links', a), { ok: true, added: 0, paths: [], seat2: { added: 0, paths: [] } }, 'already captured: not again');
});

// Project archives: the pack / unpack runs detached, so the tests wait for the listing to settle.
const settled = async (pred) => { for (let i = 0; i < 100; i++) { const l = ops('archive_list').archives; if (pred(l)) return l; await new Promise((r) => setTimeout(r, 50)); } assert.fail('the archive runner did not settle'); };
test('archive_create packs the whole project into one ~/archives file and removes the folder; list, read, restore, delete', async () => {
  const dir = join(HOME, 'projects/arc/demo'), a = { fullPath: 'arc/demo', projectDir: dir };
  mkdirSync(join(dir, 'sub'), { recursive: true }); gitq(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, '.gitignore'), '*.log\n'); writeFileSync(join(dir, 'sub/a.md'), 'kept'); gitq(dir, 'add', '.'); gitq(dir, 'commit', '-q', '-m', 'x');
  writeFileSync(join(dir, 'free.md'), 'untracked'); writeFileSync(join(dir, 'x.log'), 'ignored');
  assert.deepEqual(ops('archive_list'), { ok: true, archives: [] });
  assert.equal(ops('archive_create', { ...a, session: 'bash' }).error, 'refusing to stop a non-claw session');
  assert.equal(ops('archive_create', { fullPath: 'arc/none', projectDir: join(HOME, 'projects/arc/none') }).error, 'the project folder is not in your workspace');
  assert.equal(ops('archive_create', { fullPath: 'arc/demo', projectDir: HOME }).error, 'that folder is not a project of this workspace');
  const made = ops('archive_create', { ...a, meta: { remote: 'git@h:g/demo.git', name_depth: 1 } });
  assert.equal(made.ok, true); assert.match(made.name, /^demo-\d{8}-\d{6}\.tar\.gz$/);
  let l = await settled((x) => x.length === 1 && x[0].state === 'ready');
  assert.equal(l[0].name, made.name); assert.equal(l[0].project, 'arc/demo'); assert.ok(l[0].size > 0 && !l[0].error);
  assert.ok(!existsSync(dir) && !existsSync(join(HOME, 'projects/arc')), 'the folder and its now-empty group are gone');
  assert.deepEqual(readdirSync(join(HOME, 'archives')), [made.name], 'one file, no leftovers');
  const file = join(HOME, 'archives', made.name), names = execFileSync('tar', ['-tzf', file], { encoding: 'utf8' }).split('\n');
  assert.equal(names[0], '.mam-archive.json'); for (const f of ['demo/sub/a.md', 'demo/free.md', 'demo/x.log', 'demo/.git/HEAD']) assert.ok(names.includes(f), f);
  // read: pieces by offset, the whole size on each
  const size = statSync(file).size, p1 = ops('archive_read', { name: made.name, offset: 0, len: 10 }), p2 = ops('archive_read', { name: made.name, offset: 10 });
  assert.deepEqual([p1.size, p1.eof, p2.eof], [size, false, true]);
  assert.deepEqual(Buffer.concat([Buffer.from(p1.data, 'base64'), Buffer.from(p2.data, 'base64')]), readFileSync(file));
  for (const name of ['', '../x.tar.gz', '.hidden.tar.gz', 'a/b.tar.gz', 'x.zip']) assert.equal(ops('archive_read', { name }).error, 'invalid archive name', name);
  assert.equal(ops('archive_read', { name: 'nope.tar.gz' }).error, 'no such archive');
  assert.equal(ops('archive_read', { name: made.name, offset: -1 }).error, 'invalid range');
  // restore: only into its own project, never over a folder
  assert.equal(ops('archive_restore', { fullPath: 'arc/other', projectDir: join(HOME, 'projects/arc/other'), name: made.name }).error, 'that archive does not hold this project');
  mkdirSync(dir, { recursive: true });
  assert.equal(ops('archive_restore', { ...a, name: made.name }).error, 'a folder for that project is already in your workspace');
  rmSync(join(HOME, 'projects/arc'), { recursive: true });
  const back = ops('archive_restore', { ...a, name: made.name });
  assert.deepEqual(back, { ok: true, started: true, name: made.name, project: 'arc/demo', entry: { remote: 'git@h:g/demo.git', name_depth: 1 } });
  await settled((x) => x.length === 0);
  assert.equal(readFileSync(join(dir, 'sub/a.md'), 'utf8'), 'kept'); assert.equal(readFileSync(join(dir, 'x.log'), 'utf8'), 'ignored');
  assert.equal(gitq(dir, 'log', '--oneline').trim().split('\n').length, 1, 'the history came back');
  assert.deepEqual(readdirSync(join(HOME, 'archives')), [], 'a restored archive is removed');
  // delete
  const again = ops('archive_create', a); await settled((x) => x.length === 1 && x[0].state === 'ready');
  assert.deepEqual(ops('archive_delete', { name: again.name }), { ok: true, deleted: true });
  assert.equal(ops('archive_delete', { name: again.name }).error, 'no such archive');
  assert.deepEqual(ops('archive_list'), { ok: true, archives: [] });
});

test('archives: a dead runner is listed as failed once and tidied; a failure note is cleared by marker', () => {
  const adir = join(HOME, 'archives'), name = 'gone-20260101-000000.tar.gz';
  mkdirSync(adir, { recursive: true });
  writeFileSync(join(adir, `.${name}.pid`), JSON.stringify({ pid: 2 ** 22 + 7, mode: 'pack', project: 'arc/gone' })); writeFileSync(join(adir, `.${name}.part`), 'half');
  const l = ops('archive_list').archives;
  assert.deepEqual(l.map((x) => [x.name, x.state, x.project, x.error]), [[name, 'failed', 'arc/gone', 'it was interrupted']]);
  assert.deepEqual(readdirSync(adir), [`.${name}.failed`], 'the half-written file and the pid file are gone');
  assert.deepEqual(ops('archive_delete', { name, marker: true }), { ok: true, deleted: false, cleared: true });
  assert.deepEqual(ops('archive_list'), { ok: true, archives: [] });
});

test('project_create with `fresh`: ANY existing folder (git repo, loose files, empty) is "taken" and left untouched; without it the old answers', () => {
  const at = (name) => ({ fullPath: 'pc/fresh/' + name, projectDir: join(HOME, 'projects/pc/fresh', name) });
  const git = at('repo');
  assert.deepEqual(ops('project_create', { ...git, files: { 'README.md': 'x' } }), { ok: true, created: true });
  const head = execFileSync('git', ['-C', git.projectDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  assert.deepEqual(ops('project_create', { ...git, files: { a: 'b' }, fresh: true }), { ok: true, created: false, taken: true });
  assert.equal(existsSync(join(git.projectDir, 'a')), false);
  assert.equal(execFileSync('git', ['-C', git.projectDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }), head);
  assert.deepEqual(ops('project_create', { ...git, files: { a: 'b' } }), { ok: true, created: false, adopted: true }); // without the flag: adopted
  const loose = at('loose');
  mkdirSync(loose.projectDir, { recursive: true }); writeFileSync(join(loose.projectDir, 'x.txt'), 'x');
  assert.deepEqual(ops('project_create', { ...loose, files: { a: 'b' }, fresh: true }), { ok: true, created: false, taken: true });
  assert.deepEqual(ops('project_create', { ...loose, files: { a: 'b' } }), { ok: false, error: 'that folder already has files but is not a git repository' });
  assert.equal(existsSync(join(loose.projectDir, '.git')), false);
  const empty = at('empty'); mkdirSync(empty.projectDir, { recursive: true });
  assert.deepEqual(ops('project_create', { ...empty, files: { a: 'b' }, fresh: true }), { ok: true, created: false, taken: true });
  assert.equal(existsSync(join(empty.projectDir, 'a')), false);
  const fresh = at('new');
  assert.deepEqual(ops('project_create', { ...fresh, files: { a: 'b' }, fresh: true }), { ok: true, created: true });
  assert.equal(readFileSync(join(fresh.projectDir, 'a'), 'utf8'), 'b');
});

test('project_create pre-answers the folder trust question for its own scaffold, only in an existing ~/.claude.json, never for an adopted repo', () => {
  const cfg = join(HOME, '.claude.json');
  const dir = join(HOME, 'projects/pc/trust/one'), a = (p, d) => ({ fullPath: p, projectDir: d, files: { 'README.md': 'x' } });
  rmSync(cfg, { force: true });
  assert.equal(ops('project_create', a('pc/trust/one', dir)).created, true);
  assert.equal(existsSync(cfg), false); // no file of Claude Code's yet: none is made
  writeFileSync(cfg, JSON.stringify({ userID: 'u', projects: { '/other': { x: 1 } } }));
  const dir2 = join(HOME, 'projects/pc/trust/two');
  assert.equal(ops('project_create', a('pc/trust/two', dir2)).created, true);
  const d = JSON.parse(readFileSync(cfg, 'utf8'));
  assert.deepEqual([d.userID, d.projects['/other'], d.projects[dir2]], ['u', { x: 1 }, { hasTrustDialogAccepted: true }]);
  assert.equal(ops('project_create', a('pc/trust/one', dir)).adopted, true);
  assert.equal(JSON.parse(readFileSync(cfg, 'utf8')).projects[dir], undefined);
  rmSync(cfg, { force: true });
});

test('connect_sync: a host the member\'s own ssh config routes keeps that route; its relay block is <name>-relay', () => {
  const HK = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIhost';
  const cfgPath = join(HOME, '.ssh/config');
  writeFileSync(cfgPath, 'Include config.d/*\nHost delta lanbox\n  HostName 192.168.1.40\n  User m\nHost *.lan star*\n  HostName x\nHost nohostname\n  User q\n# Host commented\n#   HostName y\n');
  const mk = (name) => ({ name, ssh_user: 'm', ssh_port: 22, host_key: HK });
  assert.deepEqual(ops('connect_sync', { machines: ['delta', 'studio-pc', 'nohostname', 'commented'].map(mk) }), { ok: true, count: 4, direct: ['delta'] });
  const conf = readFileSync(join(HOME, '.ssh/config.d/mam'), 'utf8');
  assert.deepEqual(conf.match(/^Host .*$/gm), ['Host delta-relay', 'Host studio-pc', 'Host nohostname', 'Host commented']);
  assert.match(conf, /Host delta-relay\n  User m\n  HostKeyAlias mam-delta\n[^]*?ProxyCommand mam-connect delta\n/);
  writeFileSync(cfgPath, 'Include config.d/*\n');
  assert.deepEqual(ops('connect_sync', { machines: [mk('delta')] }), { ok: true, count: 1 });
  assert.match(readFileSync(join(HOME, '.ssh/config.d/mam'), 'utf8'), /^Host delta\n/);
});

// project_relocate (lib/folderMove.js): a task moved in the tree takes its folder along. All or nothing.
test('project_relocate: the folder, its Claude Code records and the second seat\'s clone move; a session in it is closed; the outer repository ignores it', { skip: !hasTmux }, () => {
  const P = (p) => join(HOME, 'projects', p), K = (abs) => join(HOME, '.claude/projects', abs.replace(/[/.]/g, '-'));
  mkdirSync(join(P('rl/app'), 'src'), { recursive: true }); writeFileSync(join(P('rl/app'), 'src/a.txt'), 'x');
  mkdirSync(join(P('rl/app'), 'inner'), { recursive: true }); writeFileSync(join(P('rl/app'), 'inner/b.txt'), 'y');
  mkdirSync(join(P('work'), '.git/info'), { recursive: true });
  mkdirSync(K(P('rl/app')), { recursive: true }); writeFileSync(join(K(P('rl/app')), 'c.jsonl'), '{}\n');
  mkdirSync(K(P('rl/app/inner')), { recursive: true }); writeFileSync(join(K(P('rl/app/inner')), 'd.jsonl'), '{}\n');
  const s2 = join(HOME, '.local/share/mam/seats/2/rl/app'); mkdirSync(s2, { recursive: true }); writeFileSync(join(s2, 'seat.txt'), 's');
  tmux('new-session', '-d', '-s', 'claude-rl-app-x', '-c', P('rl/app/src'), 'exec sleep 300');
  // the outer folder and the one inside it, in one call
  const r = ops('project_relocate', { moves: [{ from: 'rl/app', to: 'work/app' }, { from: 'rl/app/inner', to: 'work/inner' }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(readFileSync(join(P('work/app'), 'src/a.txt'), 'utf8'), 'x');
  assert.equal(readFileSync(join(P('work/inner'), 'b.txt'), 'utf8'), 'y');
  assert.ok(!existsSync(P('work/app/inner')) && !existsSync(P('rl/app')));
  assert.ok(existsSync(join(K(P('work/app')), 'c.jsonl')) && existsSync(join(K(P('work/inner')), 'd.jsonl')) && !existsSync(K(P('rl/app'))));
  assert.equal(readFileSync(join(HOME, '.local/share/mam/seats/2/work/app/seat.txt'), 'utf8'), 's');
  assert.equal(spawnSync('tmux', ['-L', 'claw', 'has-session', '-t', '=claude-rl-app-x'], { env }).status, 1, 'the session is closed');
  assert.ok(existsSync(join(HOME, '.cache/claw-stop/claude-rl-app-x.stopped')));
  assert.deepEqual(readFileSync(join(P('work'), '.git/info/exclude'), 'utf8').split('\n').filter(Boolean).sort(), ['/app/', '/inner/']);
  assert.ok(!readdirSync(join(HOME, 'projects')).some((n) => n.startsWith('.mam-move-')), 'nothing left aside');
});

test('project_relocate: refused when a target exists or a source is missing; when the second of two moves fails everything goes back', () => {
  const P = (p) => join(HOME, 'projects', p), K = (abs) => join(HOME, '.claude/projects', abs.replace(/[/.]/g, '-'));
  for (const d of ['rb/one', 'rb/two', 'rb/taken']) mkdirSync(P(d), { recursive: true });
  mkdirSync(K(P('rb/one')), { recursive: true });
  assert.match(ops('project_relocate', { moves: [{ from: 'rb/one', to: 'rb/taken' }] }).error, /rb\/taken is already taken/);
  assert.match(ops('project_relocate', { moves: [{ from: 'rb/none', to: 'rb/x' }] }).error, /rb\/none is not in your workspace/);
  assert.match(ops('project_relocate', { moves: [{ from: '../etc', to: 'x' }] }).error, /bad source folder/);
  writeFileSync(P('blocker'), 'a file where a folder should go');
  const r = ops('project_relocate', { moves: [{ from: 'rb/one', to: 'rb/moved-one' }, { from: 'rb/two', to: 'blocker/two' }] });
  assert.equal(r.ok, false); assert.match(r.error, /could not move rb\/two/);
  assert.ok(existsSync(P('rb/one')) && existsSync(P('rb/two')) && !existsSync(P('rb/moved-one')), 'both are where they were');
  assert.ok(existsSync(K(P('rb/one'))) && !existsSync(K(P('rb/moved-one'))), 'the records too');
  assert.ok(!readdirSync(join(HOME, 'projects')).some((n) => n.startsWith('.mam-move-')));
});

// ---- the crash-safe relocate: journal, status, recover; the key rule; records by cwd ----
const KEYS = ['/home/mam/projects/a.b/c_d', '/x/with space', '/x/caf\u00e9', '/x/\u{1F600}', '/x/foo-bar', '/x/\u65e5\u672c\u8a9e', '/x/' + 'abcdefghij'.repeat(25)];
const pyKeys = (list) => { const py = spawnSync('python3', ['-c', `import sys,io,json,runpy; sys.stdin=io.StringIO('{}'); ns=runpy.run_path(sys.argv[1]); print(json.dumps([ns['claude_key_name'](k) for k in json.loads(sys.argv[2])]))`, OPS, JSON.stringify(list)], { env, encoding: 'utf8' }); return JSON.parse(py.stdout.trim().split('\n').pop()); };
test('the Claude Code key rule: every character that is not an ASCII letter or digit becomes -, in mam-ops and claw-attach', () => {
  const got = pyKeys(KEYS);
  assert.deepEqual(got.slice(0, 6), ['-home-mam-projects-a-b-c-d', '-x-with-space', '-x-caf-', '-x---', '-x-foo-bar', '-x----']); // beyond the BMP: one - per UTF-16 unit, as JavaScript; 日本語 = 3
  // measured with Claude Code 2.1.355 (a real `claude -p` in a throwaway HOME, 2026-12-22): over 200 characters the key is cut to 200 and "-" + base36 hash of the original path follows.
  // The hash that Claude Code itself wrote for one real folder is asserted in an install's own tests (a real path belongs there, not here).
  assert.equal(got[6].length > 200 && got[6].length <= 207, true); assert.match(got[6], /-[0-9a-z]{3,7}$/); assert.equal(got[6].slice(0, 200), '-x-' + 'abcdefghij'.repeat(25).slice(0, 197));
  const lines = readFileSync(resolve(import.meta.dirname, '../../sandbox/bin/claw-attach'), 'utf8').split('\n');
  const attach = lines.slice(lines.findIndex((l) => l.startsWith('claude_key()')), lines.findIndex((l) => l.startsWith('claude_key()')) + 6).join('\n');
  for (const i of [0, 1, 2, 4, 5, 6]) assert.equal(execFileSync('bash', ['-c', `${attach}\nclaude_key "$1"`, '_', KEYS[i]], { encoding: 'utf8', env: { ...process.env, MAM_OPS: OPS } }), got[i], KEYS[i]);
  assert.equal(got[0].endsWith('-c-d'), true);
});

test('the claw-attach cwd check takes letters of any script and refuses what a shell would read', () => {
  const lines = readFileSync(resolve(import.meta.dirname, '../../sandbox/bin/claw-attach'), 'utf8').split('\n');
  const fn = lines.find((l) => l.startsWith('cwd_ok()'));
  for (const [c, ok] of [['/home/mam/projects/\u65e5\u672c\u8a9e/x', true], ['/home/mam/projects/caf\u00e9-2', true], ['/a/\u0939\u093f\u0928\u094d\u0926\u0940', true], ['/a b', false], ['/a;b', false], ['/a$(x)', false], ['/a`x`', false], ['/a\nb', false], ["/a'b", false]]) {
    const r = spawnSync('bash', ['-c', `${fn}\ncwd_ok "$1"`, '_', c], { encoding: 'utf8' });
    assert.equal(r.status === 0, ok, JSON.stringify(c));
  }
});

test('the path checks of the ops take a folder in another script and still refuse traversal and odd characters', () => {
  const dir = join(HOME, 'projects/\u65e5\u672c\u8a9e/\u043f\u0440\u0438\u0432\u0435\u0442');
  const a = { fullPath: '\u65e5\u672c\u8a9e/\u043f\u0440\u0438\u0432\u0435\u0442', projectDir: dir, files: { 'README.md': 'x\n' } };
  assert.deepEqual(ops('project_create', a), { ok: true, created: true });
  assert.equal(existsSync(join(dir, 'README.md')), true);
  for (const bad of ['\u65e5 \u672c', '\u65e5/../x', '\u65e5;x', '$(x)']) assert.equal(ops('project_create', { ...a, fullPath: bad, projectDir: join(HOME, 'projects/zz') }).ok, false, bad);
  // the archive's file name stays ASCII (the stamp keeps it unique)
  const mv = ops('project_relocate', { moves: [{ from: '\u65e5\u672c\u8a9e/\u043f\u0440\u0438\u0432\u0435\u0442', to: '\u65e5\u672c\u8a9e/\u0434\u0440\u0443\u0433\u043e\u0439' }] });
  assert.equal(mv.ok, true, JSON.stringify(mv)); assert.equal(existsSync(join(HOME, 'projects/\u65e5\u672c\u8a9e/\u0434\u0440\u0443\u0433\u043e\u0439/README.md')), true);
});

const RP = (p) => join(HOME, 'projects', p), RS2 = (p) => join(HOME, '.local/share/mam/seats/2', p);
const RK = (abs) => join(HOME, '.claude/projects', abs.replace(/[^A-Za-z0-9]/g, '-'));
const session = (dir, cwd, name = 's.jsonl') => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, name), JSON.stringify({ type: 'summary' }) + '\n' + JSON.stringify({ type: 'user', cwd, message: 'secret words' }) + '\n'); };
const JDIR = join(HOME, '.local/state/mam/relocate');
const killedAt = (point, args) => spawnSync(RUN, [], { input: JSON.stringify({ op: 'project_relocate', args }), env: { ...env, MAM_TEST_RELOCATE_EXIT: point }, cwd: HOME, encoding: 'utf8' });

test('project_relocate: the records found by their working folder when the key differs; subfolder records move; a sibling foo-bar stays', () => {
  mkdirSync(RP('rc/foo/sub'), { recursive: true }); mkdirSync(RP('rc/foo-bar'), { recursive: true });
  session(join(HOME, '.claude/projects', 'some-other-rule-foo'), RP('rc/foo')); // the folder's own records under a key the rule does not give
  session(RK(RP('rc/foo/sub')), RP('rc/foo/sub')); // a session started in a subfolder
  session(RK(RP('rc/foo-bar')), RP('rc/foo-bar')); // the sibling: its key begins with foo's key + '-'
  const r = ops('project_relocate', { id: 'rc1', moves: [{ from: 'rc/foo', to: 'rc2/foo' }] });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.records, 2);
  assert.ok(existsSync(join(RK(RP('rc2/foo')), 's.jsonl')), 'the folder\'s records, found by cwd, at the new key');
  assert.ok(!existsSync(join(HOME, '.claude/projects', 'some-other-rule-foo')));
  assert.ok(existsSync(join(RK(RP('rc2/foo/sub')), 's.jsonl')) && !existsSync(RK(RP('rc/foo/sub'))), 'the subfolder\'s records moved');
  assert.ok(existsSync(join(RK(RP('rc/foo-bar')), 's.jsonl')), 'the sibling\'s records stay');
  assert.ok(existsSync(RP('rc/foo-bar')) && existsSync(RP('rc2/foo/sub')));
  assert.ok(!existsSync(join(JDIR, 'rc1.json')), 'the journal is gone after success');
  assert.ok(!JSON.stringify(r).includes('secret words'));
});

// One move with everything a move touches: the seat-1 folder, the second seat's clone, the records, a parent folder the move creates.
function crashSetup(tag) {
  const from = `cr${tag}/app`, to = `crd${tag}/deep/app`;
  mkdirSync(RP(from), { recursive: true }); writeFileSync(join(RP(from), 'f.txt'), 'one');
  mkdirSync(RS2(from), { recursive: true }); writeFileSync(join(RS2(from), 's.txt'), 'two');
  session(RK(RP(from)), RP(from)); session(RK(RS2(from)), RS2(from));
  ccWrite({ [RP(from)]: { hasTrustDialogAccepted: true, allowedTools: ['x'] }, [RP(from) + '/inner']: { hasTrustDialogAccepted: false }, [RS2(from)]: { hasTrustDialogAccepted: true }, '/elsewhere': { hasTrustDialogAccepted: true } });
  return { from, to, moves: [{ from, to }] };
}
const CCJ = join(HOME, '.claude.json');
const ccWrite = (projects) => writeFileSync(CCJ, JSON.stringify({ numStartups: 3, projects }));
const ccRead = () => JSON.parse(readFileSync(CCJ, 'utf8')).projects;
function atTo({ from, to }) {
  assert.deepEqual(ccRead(), { [RP(to)]: { hasTrustDialogAccepted: true, allowedTools: ['x'] }, [RP(to) + '/inner']: { hasTrustDialogAccepted: false }, [RS2(to)]: { hasTrustDialogAccepted: true }, '/elsewhere': { hasTrustDialogAccepted: true } }, 'the entries followed, nothing added');
  assert.equal(readFileSync(join(RP(to), 'f.txt'), 'utf8'), 'one'); assert.equal(readFileSync(join(RS2(to), 's.txt'), 'utf8'), 'two');
  assert.ok(!existsSync(RP(from)) && !existsSync(RS2(from)));
  assert.ok(existsSync(join(RK(RP(to)), 's.jsonl')) && existsSync(join(RK(RS2(to)), 's.jsonl')) && !existsSync(RK(RP(from))) && !existsSync(RK(RS2(from))));
}
function atFrom({ from, to }, tag) {
  assert.deepEqual(ccRead(), { [RP(from)]: { hasTrustDialogAccepted: true, allowedTools: ['x'] }, [RP(from) + '/inner']: { hasTrustDialogAccepted: false }, [RS2(from)]: { hasTrustDialogAccepted: true }, '/elsewhere': { hasTrustDialogAccepted: true } }, 'the entries are back');
  assert.equal(readFileSync(join(RP(from), 'f.txt'), 'utf8'), 'one'); assert.equal(readFileSync(join(RS2(from), 's.txt'), 'utf8'), 'two');
  assert.ok(!existsSync(RP(to)) && !existsSync(RS2(to)));
  assert.ok(!existsSync(RP(`crd${tag}`)) && !existsSync(RS2(`crd${tag}`)), 'the parent folders the move made are gone again');
  assert.ok(existsSync(join(RK(RP(from)), 's.jsonl')) && existsSync(join(RK(RS2(from)), 's.jsonl')) && !existsSync(RK(RP(to))));
}
const noAside = () => { for (const root of [join(HOME, 'projects'), RS2('')]) assert.ok(!readdirSync(root).some((n) => n.startsWith('.mam-move-cr')), 'nothing left aside in ' + root); };

test('project_trust pre-answers the trust question for a directory that is there (a directory task took it), writes nothing into it, and skips a missing one', () => {
  const cfg = join(HOME, '.claude.json'), dir = join(HOME, 'projects/pt/level'), gone = join(HOME, 'projects/pt/none');
  mkdirSync(join(dir, 'inner'), { recursive: true });
  writeFileSync(cfg, JSON.stringify({ projects: {} }));
  assert.equal(ops('project_trust', { fullPath: 'pt/level', projectDir: dir }).trusted, true);
  assert.equal(ops('project_trust', { fullPath: 'pt/none', projectDir: gone }).trusted, false);
  const d = JSON.parse(readFileSync(cfg, 'utf8'));
  assert.deepEqual(d.projects, { [dir]: { hasTrustDialogAccepted: true } });
  assert.deepEqual(readdirSync(dir), ['inner']);
  rmSync(cfg, { force: true });
});

test('project_relocate: ~/.claude.json follows the folder (trust and the rest of the entry), nested entries too; none, untrusted and an unreadable file never fail the move', () => {
  const T = { hasTrustDialogAccepted: true, history: [1] };
  mkdirSync(RP('ccj/one/deep'), { recursive: true });
  ccWrite({ [RP('ccj/one')]: T, [RP('ccj/one/deep')]: { hasTrustDialogAccepted: false }, [RP('ccj/onex')]: T });
  assert.equal(ops('project_relocate', { id: 'ccj1', moves: [{ from: 'ccj/one', to: 'ccj/two' }] }).ok, true);
  assert.deepEqual(ccRead(), { [RP('ccj/two')]: T, [RP('ccj/two/deep')]: { hasTrustDialogAccepted: false }, [RP('ccj/onex')]: T }, 'the sibling onex stays; the untrusted one stays untrusted');
  // no entry: nothing is added (a folder the old path never trusted is not trusted at the new one)
  ccWrite({ '/other': T });
  assert.equal(ops('project_relocate', { id: 'ccj2', moves: [{ from: 'ccj/two', to: 'ccj/three' }] }).ok, true);
  assert.deepEqual(ccRead(), { '/other': T });
  // an unreadable file, then a missing one
  writeFileSync(CCJ, '{not json');
  assert.equal(ops('project_relocate', { id: 'ccj3', moves: [{ from: 'ccj/three', to: 'ccj/four' }] }).ok, true);
  assert.equal(readFileSync(CCJ, 'utf8'), '{not json');
  rmSync(CCJ);
  assert.equal(ops('project_relocate', { id: 'ccj4', moves: [{ from: 'ccj/four', to: 'ccj/five' }] }).ok, true);
  assert.ok(!existsSync(CCJ), 'no file is made');
  // the new place has an entry although it did not exist on disk (an older folder of that name): it is stale and goes, whatever the source had
  mkdirSync(RP('ccj/six'), { recursive: true });
  ccWrite({ [RP('ccj/five')]: T, [RP('ccj/seven')]: { hasTrustDialogAccepted: true }, [RP('ccj/seven/in')]: { hasTrustDialogAccepted: true } });
  assert.equal(ops('project_relocate', { id: 'ccj5', moves: [{ from: 'ccj/five', to: 'ccj/seven' }] }).ok, true);
  assert.deepEqual(ccRead(), { [RP('ccj/seven')]: T }, 'the stale trusted entries at the new place are gone; the moved entry is the source\'s own');
  // the source has NO entry and the new place has a stale trusted one: the folder that arrives is not trusted
  mkdirSync(RP('ccj/eight'), { recursive: true });
  ccWrite({ [RP('ccj/nine')]: { hasTrustDialogAccepted: true } });
  assert.equal(ops('project_relocate', { id: 'ccj6', moves: [{ from: 'ccj/eight', to: 'ccj/nine' }] }).ok, true);
  assert.deepEqual(ccRead(), {}, 'nothing trusted at the new place, nothing moved');
});
const ccCrash = (id, moves, point = 'journal') => { const r = killedAt(point, { id, moves }); assert.equal(r.status, 9, point); };
test('project_relocate: the ~/.claude.json keys that moved are recorded; a reverse puts back exactly those (parent + child, a stale destination, a swap)', () => {
  const T = { hasTrustDialogAccepted: true, n: 1 }, U = { hasTrustDialogAccepted: false };
  // a parent and its child, the child going to a place inside the parent's new place
  mkdirSync(RP('cr1/p/c'), { recursive: true });
  ccWrite({ [RP('cr1/p')]: T, [RP('cr1/p/c')]: U, '/else': T });
  const mv1 = [{ from: 'cr1/p', to: 'cr1/q' }, { from: 'cr1/p/c', to: 'cr1/q/d' }];
  assert.equal(ops('project_relocate', { id: 'cr1a', moves: mv1 }).ok, true);
  assert.deepEqual(ccRead(), { [RP('cr1/q')]: T, [RP('cr1/q/d')]: U, '/else': T });
  assert.equal(ops('project_relocate', { id: 'cr1b', moves: [{ from: 'cr1/q', to: 'cr1/p' }, { from: 'cr1/q/d', to: 'cr1/p/c' }] }).ok, true);
  // reverse after a kill at the very end of the forward walk: exactly the recorded pairs go back
  ccWrite({ [RP('cr1/p')]: T, [RP('cr1/p/c')]: U });
  ccCrash('cr1c', mv1, 'excludes');
  assert.equal(ops('project_relocate_recover', { id: 'cr1c', direction: 'reverse' }).state, 'from');
  assert.deepEqual(ccRead(), { [RP('cr1/p')]: T, [RP('cr1/p/c')]: U }, 'parent and child entries exactly where they were');
  // a source with no entry and a stale TRUSTED entry at the destination: removed forward, put back by the reverse, never given to the source
  mkdirSync(RP('cr2/src'), { recursive: true });
  ccWrite({ [RP('cr2/dst')]: T });
  const mv2 = [{ from: 'cr2/src', to: 'cr2/dst' }];
  ccCrash('cr2a', mv2, 'excludes');
  assert.deepEqual(ccRead(), {}, 'forward: the stale entry is gone, the arriving folder is not trusted');
  assert.equal(ops('project_relocate_recover', { id: 'cr2a', direction: 'reverse' }).state, 'from');
  assert.deepEqual(ccRead(), { [RP('cr2/dst')]: T }, 'reverse: the stale entry is back where it was, the source got no trust');
  // a swap of two folders
  mkdirSync(RP('cr3/a'), { recursive: true }); mkdirSync(RP('cr3/b'), { recursive: true });
  ccWrite({ [RP('cr3/a')]: T, [RP('cr3/b')]: U });
  const mv3 = [{ from: 'cr3/a', to: 'cr3/b' }, { from: 'cr3/b', to: 'cr3/a' }];
  ccCrash('cr3a', mv3, 'excludes');
  assert.deepEqual(ccRead(), { [RP('cr3/b')]: T, [RP('cr3/a')]: U }, 'swap: each entry follows its folder');
  assert.equal(ops('project_relocate_recover', { id: 'cr3a', direction: 'reverse' }).state, 'from');
  assert.deepEqual(ccRead(), { [RP('cr3/a')]: T, [RP('cr3/b')]: U });
});
const OPSPY = (code, extra = {}) => spawn('python3', ['-c', `import sys,io,json,runpy; sys.stdin=io.StringIO('{}'); ns=runpy.run_path(sys.argv[1]); ${code}`, OPS], { env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
const outOf = (ch) => new Promise((res) => { let o = ''; ch.stdout.on('data', (d) => { o += d; }); ch.on('close', () => res(o.trim().split('\n').pop())); });
test('~/.claude.json writes: Claude Code\'s lock directory is taken and the file read again under it; a symlinked file stays a symlink; the temp file is unique and gone', async () => {
  const real = join(HOME, 'cc-real.json'); writeFileSync(real, JSON.stringify({ projects: { '/a': { x: 1 } } }));
  rmSync(CCJ, { force: true }); symlinkSync(real, CCJ);
  const lock = real + '.lock';
  mkdirSync(lock); // another writer (Claude Code) holds the lock
  const child = OPSPY(`print(ns['cc_edit'](lambda d: d['projects'].update({'/mine': {'y': 2}}) or True))`);
  const done = outOf(child);
  await new Promise((r) => setTimeout(r, 400));
  writeFileSync(real, JSON.stringify({ projects: { '/a': { x: 1 }, '/theirs': { z: 3 } } })); // their write lands while we wait
  rmSync(lock, { recursive: true });
  assert.equal(await done, 'True');
  assert.deepEqual(JSON.parse(readFileSync(real, 'utf8')).projects, { '/a': { x: 1 }, '/theirs': { z: 3 }, '/mine': { y: 2 } }, 'their write survived: the file was read again under the lock');
  assert.ok(lstatSync(CCJ).isSymbolicLink(), 'still a symlink'); assert.ok(!existsSync(lock), 'our lock is released');
  assert.deepEqual(readdirSync(HOME).filter((n) => /^\.claude\.json\.(mam-|tmp)/.test(n)), [], 'no temp file left');
  // a dead lock (older than Claude Code\'s own limit) is taken over
  mkdirSync(lock); const old = new Date(Date.now() - 60000); utimesSync(lock, old, old);
  assert.equal(await outOf(OPSPY(`print(ns['cc_edit'](lambda d: d['projects'].update({'/late': {}}) or True))`)), 'True');
  assert.ok('/late' in JSON.parse(readFileSync(real, 'utf8')).projects);
  // two writers at once: both changes are in the file, whole
  const a = outOf(OPSPY(`print(ns['cc_edit'](lambda d: d['projects'].update({'/w1': {}}) or True))`)), b = outOf(OPSPY(`print(ns['cc_edit'](lambda d: d['projects'].update({'/w2': {}}) or True))`));
  assert.deepEqual([await a, await b], ['True', 'True']);
  const fin = JSON.parse(readFileSync(real, 'utf8')).projects; assert.ok('/w1' in fin && '/w2' in fin && '/mine' in fin);
  rmSync(CCJ); rmSync(real);
});
test('project_relocate: the sessions closed come back in the answer with the conversation each was writing (an interactive one, not a scheduled -p run); the op waits for the pane\'s processes', { skip: !hasTmux }, () => {
  const P = (p) => join(HOME, 'projects', p);
  mkdirSync(P('cl/app'), { recursive: true });
  const K = join(HOME, '.claude/projects', P('cl/app').replace(/[^A-Za-z0-9]/g, '-')); mkdirSync(K, { recursive: true });
  tmux('new-session', '-d', '-s', 'claude-cl-app-x', '-c', P('cl/app'), 'exec sleep 301');
  const mine = '3f2504e0-4f89-41d3-9a0c-0305e82c3301', sched = '3f2504e0-4f89-41d3-9a0c-0305e82c3302', older = '3f2504e0-4f89-41d3-9a0c-0305e82c3303';
  const line = (e) => JSON.stringify({ type: 'user', cwd: P('cl/app'), entrypoint: e }) + '\n';
  writeFileSync(join(K, older + '.jsonl'), line('cli')); utimesSync(join(K, older + '.jsonl'), new Date(Date.now() - 86400000), new Date(Date.now() - 86400000));
  writeFileSync(join(K, mine + '.jsonl'), line('cli')); writeFileSync(join(K, sched + '.jsonl'), line('sdk-cli')); utimesSync(join(K, mine + '.jsonl'), new Date(Date.now() - 2000), new Date(Date.now() - 2000));
  const t0 = Date.now();
  const r = ops('project_relocate', { id: 'clx', moves: [{ from: 'cl/app', to: 'cl/renamed' }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.closed.map((c) => [c.name, c.seat, c.rel, c.convo]), [['claude-cl-app-x', 1, 'cl/app', mine]]);
  assert.ok(Date.now() - t0 < 6000);
  assert.equal(spawnSync('pgrep', ['-f', '^sleep 301'], { env }).stdout.toString().trim(), '', 'the pane\'s process is gone when the op answers');
});
test('project_relocate: a session that wrote nothing since it started still comes back in its conversation: the id it was started inside, or the newest interactive transcript for "continue" (live marker line 3)', { skip: !hasTmux }, () => {
  const P = (p) => join(HOME, 'projects', p);
  const A = '3f2504e0-4f89-41d3-9a0c-0305e82c3311', B = '3f2504e0-4f89-41d3-9a0c-0305e82c3312', B0 = '3f2504e0-4f89-41d3-9a0c-0305e82c3313', C = '3f2504e0-4f89-41d3-9a0c-0305e82c3314';
  const old = new Date(Date.now() - 86400000);
  const tr = (dir, id, entry, when) => { const k = join(HOME, '.claude/projects', P(dir).replace(/[^A-Za-z0-9]/g, '-')); mkdirSync(k, { recursive: true }); const f = join(k, id + '.jsonl'); writeFileSync(f, JSON.stringify({ type: 'user', entrypoint: entry }) + '\n'); if (when) utimesSync(f, when, when); };
  const mark = (name, dir, third) => { mkdirSync(join(HOME, '.cache/claw-live'), { recursive: true }); writeFileSync(join(HOME, '.cache/claw-live', name), `${P(dir)}\nsonnet\n${third}\n`); };
  for (const d of ['fb/a', 'fb/b', 'fb/c']) mkdirSync(P(d), { recursive: true });
  tr('fb/a', A, 'cli', old);                                   // started with --resume A, wrote nothing since
  tr('fb/b', B0, 'cli', new Date(Date.now() - 2 * 86400000)); tr('fb/b', B, 'cli', old); tr('fb/b', '3f2504e0-4f89-41d3-9a0c-0305e82c3399', 'sdk-cli', old); // "continue": the newest INTERACTIVE one
  tr('fb/c', C, 'cli', old);                                   // no marker line: a plain start, an old transcript is not its conversation
  for (const [n, d, third] of [['claude-fb-a-x', 'fb/a', A], ['claude-fb-b-x', 'fb/b', 'continue'], ['claude-fb-c-x', 'fb/c', '']]) { mark(n, d, third); tmux('new-session', '-d', '-s', n, '-c', P(d), 'exec sleep 302'); }
  const r = ops('project_relocate', { id: 'fbx', moves: ['a', 'b', 'c'].map((x) => ({ from: `fb/${x}`, to: `fb/${x}2` })) });
  assert.equal(r.ok, true, JSON.stringify(r));
  const by = Object.fromEntries(r.closed.map((c) => [c.name, c.convo]));
  assert.deepEqual(by, { 'claude-fb-a-x': A, 'claude-fb-b-x': B, 'claude-fb-c-x': '' });
  // the marker keeps parsing for claw-attach --restore (it reads lines 1 and 2 with sed -n 1p / 2p)
  assert.equal(execFileSync('bash', ['-c', 'sed -n 1p "$1"; sed -n 2p "$1"', '_', join(HOME, '.cache/claw-live/claude-fb-a-x')], { encoding: 'utf8' }), `${P('fb/a')}\nsonnet\n`);
});
test('project_relocate: a journal killed after it was written with only stale entries to remove (no entry to carry) is finished by a forward recover and undone by a reverse one', () => {
  const T = { hasTrustDialogAccepted: true };
  for (const direction of ['forward', 'reverse']) {
    const id = `st-${direction}`, src = `stl/${direction}-src`, dst = `stl/${direction}-dst`;
    mkdirSync(RP(src), { recursive: true });
    ccWrite({ [RP(dst)]: T });
    ccCrash(id, [{ from: src, to: dst }], 'cc'); // after the journal holds keys=[] and the stale entry, before the file is replaced
    assert.deepEqual(ccRead(), { [RP(dst)]: T }, 'nothing written yet');
    const lk = CCJ + '.lock'; if (existsSync(lk)) { const o = new Date(Date.now() - 60000); utimesSync(lk, o, o); }
    const st = ops('project_relocate_status', { id, moves: [{ from: src, to: dst }] });
    assert.equal(st.state, 'partial', JSON.stringify(st)); // the step is NOT read as done
    assert.equal(ops('project_relocate_recover', { id, direction }).state, direction === 'forward' ? 'to' : 'from');
    assert.deepEqual(ccRead(), direction === 'forward' ? {} : { [RP(dst)]: T }, direction);
  }
});
test('project_relocate: a journal of the older per-folder `cc` shape (a/b, no pairs/keys), or a broken cc step, is finished and never strands the move', () => {
  const T = { hasTrustDialogAccepted: true };
  for (const [tag, shape] of [['old', (src, dst) => [{ k: 'cc', a: src, b: dst, f: 'x' }]], ['bare', () => [{ k: 'cc', f: 'x' }]], ['junk', () => [{ k: 'cc', a: 5, b: [], pairs: 'no', f: 'x' }]]]) {
    const id = `old-${tag}`, src = `olc/${tag}-src`, dst = `olc/${tag}-dst`;
    mkdirSync(RP(src), { recursive: true });
    ccWrite({ [RP(src)]: T });
    assert.equal(killedAt('step:1', { id, moves: [{ from: src, to: dst }] }).status, 9); // aside and place are done, the cc step is not
    const jf = join(JDIR, id + '.json'), j = JSON.parse(readFileSync(jf, 'utf8'));
    j.steps = j.steps.filter((x) => x.k !== 'cc').concat(shape(RP(src), RP(dst))); writeFileSync(jf, JSON.stringify(j));
    const rec = ops('project_relocate_recover', { id, direction: 'forward' });
    assert.deepEqual([rec.ok, rec.state], [true, 'to'], tag + JSON.stringify(rec));
    assert.ok(!existsSync(jf), 'the journal is gone: the move is not pending');
    assert.ok(existsSync(RP(dst)) && !existsSync(RP(src)));
    if (tag === 'old') assert.deepEqual(ccRead(), { [RP(dst)]: T }, 'the old shape still carries its folder\'s entry');
  }
});
test('~/.claude.json lock: many writers that all see the same dead lock: exactly one takes it at a time, every change lands, nothing is left behind', async () => {
  const real = CCJ; writeFileSync(real, JSON.stringify({ projects: {} }));
  const lock = real + '.lock'; mkdirSync(lock); const old = new Date(Date.now() - 60000); utimesSync(lock, old, old);
  const kids = Array.from({ length: 8 }, (_, i) => outOf(OPSPY(`print(ns['cc_edit'](lambda d: d['projects'].update({'/w${i}': {}}) or True))`)));
  assert.deepEqual(await Promise.all(kids), Array(8).fill('True'));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(real, 'utf8')).projects).sort(), Array.from({ length: 8 }, (_, i) => '/w' + i).sort());
  assert.deepEqual(readdirSync(HOME).filter((n) => /^\.claude\.json\.(lock|mam-|tmp)/.test(n)), [], 'no lock, dead-lock or temp file left');
  rmSync(real);
});
test('project_relocate killed after every step: status tells, recover finishes it forward or reverses it, every time; the journal goes only at the end', () => {
  // how many steps a move like this has: from its journal (killed right after writing it)
  const probe = crashSetup('p');
  assert.equal(killedAt('journal', { id: 'crp', moves: probe.moves }).status, 9);
  const n = JSON.parse(readFileSync(join(JDIR, 'crp.json'), 'utf8')).steps.length;
  assert.equal(n, 7, 'aside x2, place x2, records x2, Claude settings x1');
  assert.equal(ops('project_relocate_recover', { id: 'crp', direction: 'reverse' }).state, 'from'); atFrom(probe, 'p');
  const points = ['journal', ...Array.from({ length: n }, (_, i) => `step:${i}`), 'cc', 'excludes'];
  let k = 0;
  for (const point of points) {
    for (const direction of ['forward', 'reverse']) {
      const tag = `${++k}`, s = crashSetup(tag), id = `cr-${tag}`;
      const r = killedAt(point, { id, moves: s.moves });
      assert.equal(r.status, 9, point); assert.equal(r.stdout, '', 'no answer: killed');
      const lk = CCJ + '.lock'; if (existsSync(lk)) { const o = new Date(Date.now() - 60000); utimesSync(lk, o, o); } // a run killed inside the file edit leaves Claude Code\'s lock: it has gone stale by the time of the recover
      assert.ok(existsSync(join(JDIR, id + '.json')), `the journal stays (${point})`);
      const st = ops('project_relocate_status', { id, moves: s.moves });
      assert.equal(st.ok, true); assert.equal(st.journal, true); assert.equal(st.busy, false);
      assert.equal(st.state, point === 'journal' ? 'from' : point === 'excludes' || point === `step:${n - 1}` ? 'to' : 'partial', `${point}: ${JSON.stringify(st)}`);
      const rec = ops('project_relocate_recover', { id, direction });
      assert.equal(rec.ok, true, JSON.stringify(rec)); assert.equal(rec.state, direction === 'forward' ? 'to' : 'from');
      if (direction === 'forward') atTo(s); else atFrom(s, tag);
      assert.ok(!existsSync(join(JDIR, id + '.json')), 'the journal is gone at the end');
      assert.deepEqual(ops('project_relocate_recover', { id, direction }), { ok: true, id, recovered: false }, 'a second recover finds nothing to do');
      const after = ops('project_relocate_status', { id, moves: s.moves });
      assert.deepEqual([after.journal, after.state], [false, direction === 'forward' ? 'to' : 'from']);
    }
  }
  noAside();
});

part++; // the next slice of this file (see the top)
test('project_relocate_recover killed while it reverses: a second recover finishes it; a move id is never run twice', () => {
  const s = crashSetup('b'), id = 'cr-b';
  assert.equal(killedAt('step:3', { id, moves: s.moves }).status, 9);
  const back = spawnSync(RUN, [], { input: JSON.stringify({ op: 'project_relocate_recover', args: { id, direction: 'reverse' } }), env: { ...env, MAM_TEST_RELOCATE_EXIT: 'back:1' }, cwd: HOME, encoding: 'utf8' });
  assert.equal(back.status, 9);
  const st = ops('project_relocate_status', { id, moves: s.moves });
  assert.deepEqual([st.journal, st.phase, st.state], [true, 'reverse', 'partial']);
  assert.match(ops('project_relocate', { id, moves: s.moves }).error, /already started/);
  assert.equal(ops('project_relocate_recover', { id, direction: 'forward' }).state, 'from', 'a reverse in progress is finished as a reverse');
  atFrom(s, 'b'); noAside();
});

test('project_relocate_recover: a step that cannot be moved back is reported (with the others still done) and the journal stays for the next recover', () => {
  const s = crashSetup('u'), id = 'cr-u';
  assert.equal(killedAt('step:3', { id, moves: s.moves }).status, 9); // both folders placed, no records moved yet
  mkdirSync(RP(s.from), { recursive: true }); // something took the old place meanwhile
  const r = ops('project_relocate_recover', { id, direction: 'reverse' });
  assert.equal(r.ok, false); assert.match(r.error, /could not be reversed: could not move cru\/app: .*cru\/app is already taken/);
  assert.equal(readFileSync(join(RS2(s.from), 's.txt'), 'utf8'), 'two', 'the other seat\'s folder went back all the same');
  const st = ops('project_relocate_status', { id, moves: s.moves });
  assert.deepEqual([st.journal, st.phase], [true, 'reverse-failed']); assert.equal(st.errors.length, 1);
  rmSync(RP(s.from), { recursive: true });
  assert.equal(ops('project_relocate_recover', { id, direction: 'reverse' }).state, 'from');
  atFrom(s, 'u'); assert.ok(!existsSync(join(JDIR, id + '.json')));
});

test('project_relocate: the second seat\'s clone gets the same .git/info/exclude lines as the first', () => {
  for (const root of [RP(''), RS2('')]) { mkdirSync(join(root, 'exo/.git/info'), { recursive: true }); mkdirSync(join(root, 'exi/inner'), { recursive: true }); }
  writeFileSync(RP('exo/.git/info/exclude'), '# keep\n');
  const r = ops('project_relocate', { id: 'ex1', moves: [{ from: 'exi/inner', to: 'exo/inner' }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(readFileSync(RP('exo/.git/info/exclude'), 'utf8'), '# keep\n/inner/\n');
  assert.equal(readFileSync(RS2('exo/.git/info/exclude'), 'utf8'), '/inner/\n');
  assert.ok(existsSync(RS2('exo/inner')) && !existsSync(RS2('exi/inner')));
});

// A directory that follows its folders (kind 'dir'; lib/folderMove.js dirMoves): the rest of its contents follows, the old directory goes;
// a crash at any step is finished or reversed by recover with the rest of the directory back in place; a `to` that exists is refused.
test('project_relocate kind dir: the directory\'s other contents follow and it is removed; killed at any step, recover reverses it all', () => {
  const W = (p) => join(HOME, 'projects', p);
  const setup = (tag) => {
    const d = `dd${tag}`;
    for (const f of [`${d}/x`, `${d}/sub/y`, `${d}/notes`]) mkdirSync(W(f), { recursive: true });
    writeFileSync(W(`${d}/x/f.txt`), 'x'); writeFileSync(W(`${d}/sub/y/f.txt`), 'y'); writeFileSync(W(`${d}/README.md`), 'r');
    writeFileSync(W(`${d}/sub/loose.txt`), 'l'); writeFileSync(W(`${d}/notes/n.txt`), 'n');
    return { d, e: `ee${tag}`, moves: [{ from: `${d}/x`, to: `ee${tag}/x` }, { from: `${d}/sub/y`, to: `ee${tag}/sub/y` }, { from: d, to: `ee${tag}`, kind: 'dir' }] };
  };
  const at = (root, files) => files.every((f) => existsSync(W(`${root}/${f}`)));
  const FILES = ['x/f.txt', 'sub/y/f.txt', 'README.md', 'sub/loose.txt', 'notes/n.txt'];
  const s = setup('1');
  const r = ops('project_relocate', { id: 'dd1', moves: s.moves });
  assert.equal(r.ok, true, r.error);
  assert.ok(at(s.e, FILES) && !existsSync(W(s.d)), 'everything at the new name, the old directory gone');
  const st = ops('project_relocate_status', { moves: s.moves });
  assert.equal(st.state, 'to');
  // a `to` that exists: refused before anything moves; the status still reads "from" (a directory is never merged)
  const t = setup('2'); mkdirSync(W(t.e), { recursive: true }); writeFileSync(W(`${t.e}/keep.txt`), 'k');
  assert.match(ops('project_relocate', { moves: t.moves }).error, /ee2 is already taken/);
  assert.ok(at(t.d, FILES)); assert.equal(ops('project_relocate_status', { moves: t.moves }).state, 'from');
  // killed after every step: recover reverses it, the directory comes back whole
  const probe = setup('p');
  assert.equal(killedAt('journal', { id: 'ddp', moves: probe.moves }).status, 9);
  const n = JSON.parse(readFileSync(join(JDIR, 'ddp.json'), 'utf8')).steps.length;
  assert.equal(n, 10, 'aside x2, place x2, rest x3 (README, notes, sub/loose.txt), gone x2 (sub, the directory), Claude settings x1');
  assert.equal(ops('project_relocate_recover', { id: 'ddp', direction: 'reverse' }).state, 'from');
  assert.ok(at(probe.d, FILES) && !existsSync(W(probe.e)));
  for (let i = 0; i < n; i++) {
    const c = setup(`k${i}`);
    assert.equal(killedAt(`step:${i}`, { id: `ddk${i}`, moves: c.moves }).status, 9);
    assert.equal(ops('project_relocate_status', { id: `ddk${i}` }).journal, true);
    assert.equal(ops('project_relocate_recover', { id: `ddk${i}`, direction: i % 2 ? 'forward' : 'reverse' }).state, i % 2 ? 'to' : 'from');
    assert.ok(i % 2 ? at(c.e, FILES) && !existsSync(W(c.d)) : at(c.d, FILES) && !existsSync(W(c.e)), `killed at step ${i}`);
  }
});

// ---- two folders that share ONE Claude Code key directory (a.b and a_b: every character that is not an ASCII letter or digit is one "-"; 日本 and 中文) ----
const sharedSetup = (tag, names = ['a.b', 'a_b'], dst = 'z') => {
  const A = RP(`sk${tag}/${names[0]}`), B = RP(`sk${tag}/${names[1]}`), K = RK(A);
  assert.equal(K, RK(B), 'the two folders share a key');
  mkdirSync(A, { recursive: true }); mkdirSync(B, { recursive: true });
  session(K, A, 'aaaa.jsonl'); mkdirSync(join(K, 'aaaa/subagents'), { recursive: true }); writeFileSync(join(K, 'aaaa/subagents/x.jsonl'), '{}\n');
  session(K, B, 'bbbb.jsonl'); mkdirSync(join(K, 'memory'), { recursive: true }); writeFileSync(join(K, 'memory/m.md'), 'mem');
  return { A, B, K, Z: RP(`sk${tag}/${dst}`), moves: [{ from: `sk${tag}/${names[0]}`, to: `sk${tag}/${dst}` }] };
};
const sharedTo = (s) => { const KZ = RK(s.Z); assert.ok(existsSync(join(KZ, 'aaaa.jsonl')) && existsSync(join(KZ, 'aaaa/subagents/x.jsonl')), 'its conversation and sidecar follow it'); assert.ok(!existsSync(join(s.K, 'aaaa.jsonl')) && !existsSync(join(s.K, 'aaaa')), 'and leave the shared key'); assert.ok(existsSync(join(s.K, 'bbbb.jsonl')) && readFileSync(join(s.K, 'memory/m.md'), 'utf8') === 'mem', 'the other folder\'s conversation and the memory stay'); assert.ok(!existsSync(join(KZ, 'bbbb.jsonl'))); };
const sharedFrom = (s) => { assert.ok(existsSync(join(s.K, 'aaaa.jsonl')) && existsSync(join(s.K, 'aaaa/subagents/x.jsonl')) && existsSync(join(s.K, 'bbbb.jsonl')) && existsSync(join(s.K, 'memory/m.md'))); assert.ok(!existsSync(RK(s.Z)), 'the key directory made for the move is gone again'); };

test('project_relocate: a key directory shared by two folders moves only the moved folder\'s conversations (and their sidecar folders); the other folder\'s stay', () => {
  const s = sharedSetup('m');
  const r = ops('project_relocate', { id: 'skm', moves: s.moves });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.records, 2, 'the conversation and its sidecar folder');
  sharedTo(s);
  // and back: the key directory of the new place is merged into the shared one again
  assert.equal(ops('project_relocate', { id: 'skn', moves: [{ from: s.moves[0].to, to: s.moves[0].from }] }).ok, true);
  assert.ok(existsSync(join(s.K, 'aaaa.jsonl')) && existsSync(join(s.K, 'bbbb.jsonl')) && existsSync(join(s.K, 'memory/m.md')));
});

test('project_relocate: a folder that moves into a place whose key directory somebody else holds merges its conversations in (no "in the way" refusal)', () => {
  const A = RP('ski/p.q'), B = RP('ski/p_q'), C = RP('ski/other');
  mkdirSync(A, { recursive: true }); mkdirSync(C, { recursive: true });
  session(RK(A), A, 'p1.jsonl'); session(RK(C), C, 'o1.jsonl'); // p.q holds the key ski-p-q; `other` has its own
  const r = ops('project_relocate', { id: 'ski1', moves: [{ from: 'ski/other', to: 'ski/p_q' }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(existsSync(join(RK(B), 'o1.jsonl')) && existsSync(join(RK(A), 'p1.jsonl')), 'both conversations live in the shared key directory now');
  assert.ok(!existsSync(RK(C)) || !existsSync(join(RK(C), 'o1.jsonl')));
});

test('project_relocate (shared key) killed after every step: recover finishes it forward or reverses it, every time', () => {
  const probe = sharedSetup('p0');
  assert.equal(killedAt('journal', { id: 'skp', moves: probe.moves }).status, 9);
  const n = JSON.parse(readFileSync(join(JDIR, 'skp.json'), 'utf8')).steps.length;
  assert.equal(ops('project_relocate_recover', { id: 'skp', direction: 'reverse' }).state, 'from'); sharedFrom(probe);
  assert.ok(n >= 5, 'aside, place, two records, Claude settings: ' + n);
  let k = 0;
  for (const point of ['journal', ...Array.from({ length: n }, (_, i) => `step:${i}`)]) {
    for (const direction of ['forward', 'reverse']) {
      const tag = `k${++k}`, s = sharedSetup(tag), id = `sk-${tag}`;
      assert.equal(killedAt(point, { id, moves: s.moves }).status, 9, point);
      const lk = CCJ + '.lock'; if (existsSync(lk)) { const o = new Date(Date.now() - 60000); utimesSync(lk, o, o); }
      const rec = ops('project_relocate_recover', { id, direction });
      assert.equal(rec.ok, true, point + ' ' + JSON.stringify(rec)); assert.equal(rec.state, direction === 'forward' ? 'to' : 'from');
      if (direction === 'forward') sharedTo(s); else sharedFrom(s);
      assert.ok(!existsSync(join(JDIR, id + '.json')));
    }
  }
});

test('project_relocate: native names that share a key (日本 and 中文) are told apart by their conversations\' cwd', () => {
  const s = sharedSetup('n', ['\u65e5\u672c', '\u4e2d\u6587'], 'zed');
  const r = ops('project_relocate', { id: 'skn1', moves: s.moves });
  assert.equal(r.ok, true, JSON.stringify(r));
  sharedTo(s);
});

test('own_convos / pane_convo: a conversation of the other folder with the same key is not this folder\'s', () => {
  const s = sharedSetup('c');
  const py = (code) => spawnSync('python3', ['-c', `import sys,io,json,runpy; sys.stdin=io.StringIO('{}'); ns=runpy.run_path(sys.argv[1]); ${code}`, OPS, s.A, s.B], { env, encoding: 'utf8' }).stdout.trim();
  assert.equal(py(`print(json.dumps([p.split("/")[-1] for p in ns["own_convos"](sys.argv[2])]))`), '["aaaa.jsonl"]');
  assert.equal(py(`print(json.dumps([p.split("/")[-1] for p in ns["own_convos"](sys.argv[3])]))`), '["bbbb.jsonl"]');
});

// ---- a key directory with no real sharer moves WHOLE, whatever its conversations' last working folders say ----
const writeConvo = (dir, name, { first, last, entry = 'cli', mt } = {}) => {
  mkdirSync(dir, { recursive: true });
  const lines = [];
  if (first !== undefined) lines.push(JSON.stringify({ type: 'user', entrypoint: entry, cwd: first }));
  else lines.push(JSON.stringify({ type: 'user', entrypoint: entry }));
  if (last !== undefined) lines.push(JSON.stringify({ type: 'assistant', cwd: last }));
  writeFileSync(join(dir, name), lines.join('\n') + '\n');
  if (mt) utimesSync(join(dir, name), mt, mt);
};
const pyOwn = (cwd, cli = true) => { const r = spawnSync('python3', ['-c', `import sys,io,json,runpy; sys.stdin=io.StringIO('{}'); ns=runpy.run_path(sys.argv[1]); print(json.dumps(sorted(p.split("/")[-1] for p in ns["own_convos"](sys.argv[2], ${cli ? 'True' : 'False'}))))`, OPS, cwd], { env, encoding: 'utf8' }); return JSON.parse(r.stdout.trim().split('\n').pop()); };

test('a project whose conversations name a subfolder, /home/mam, nothing, a corrupt record or a gone folder: rename, restore and a second rename move ALL of it, memory/ and sidecars too; an old name made again changes nothing', () => {
  const A = RP('wh/a'), B = RP('wh/b'), C = RP('wh/c');
  mkdirSync(join(A, 'server'), { recursive: true });
  const K = RK(A);
  writeConvo(K, 'c1.jsonl', { first: A, last: join(A, 'server') });           // a `cd` inside the project persists in the records
  writeConvo(K, 'c2.jsonl', { first: A, last: HOME });                         // reached /home/mam
  writeConvo(K, 'c3.jsonl', {});                                              // names no folder
  writeFileSync(join(K, 'c4.jsonl'), '{"cwd":"/unterminated\n{{{ not json');   // corrupt
  writeConvo(K, 'c5.jsonl', { first: A, last: RP('wh/gone') });                // a folder that is gone
  mkdirSync(join(K, 'c1/subagents'), { recursive: true }); writeFileSync(join(K, 'c1/subagents/x.jsonl'), '{}\n');
  mkdirSync(join(K, 'memory'), { recursive: true }); writeFileSync(join(K, 'memory/m.md'), 'mem');
  const here = (dir) => ['c1.jsonl', 'c2.jsonl', 'c3.jsonl', 'c4.jsonl', 'c5.jsonl', 'c1/subagents/x.jsonl', 'memory/m.md'].every((f) => existsSync(join(dir, f)));
  let r = ops('project_relocate', { id: 'wh1', moves: [{ from: 'wh/a', to: 'wh/b' }] });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.records, 1, 'ONE record: the whole key directory'); assert.ok(!r.warnings);
  assert.ok(here(RK(B)) && !existsSync(K), 'everything is in the new key, nothing stayed behind');
  assert.deepEqual(pyOwn(B, false), ['c1.jsonl', 'c2.jsonl', 'c3.jsonl', 'c4.jsonl', 'c5.jsonl'], 'restore / pane / model / heal see them all as the folder\'s own');
  // the old name is made again (a new project, a swap, an undo): the moved conversations still name it, and are still this folder's
  mkdirSync(A, { recursive: true });
  assert.deepEqual(pyOwn(B, false), ['c1.jsonl', 'c2.jsonl', 'c3.jsonl', 'c4.jsonl', 'c5.jsonl']); assert.deepEqual(pyOwn(B), ['c1.jsonl', 'c2.jsonl', 'c3.jsonl', 'c5.jsonl'], '(interactive ones only for a restart: the corrupt file has no entrypoint)');
  r = ops('project_relocate', { id: 'wh2', moves: [{ from: 'wh/b', to: 'wh/c' }] });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.ok(here(RK(C)) && !existsSync(RK(B)), 'the second rename takes everything again');
  assert.ok(existsSync(RK(A)) === false);
});

test('a session started in a subfolder keeps its own key directory, which follows the INNER folder to its new place', () => {
  const A = RP('sf/a'); mkdirSync(join(A, 'server'), { recursive: true });
  writeConvo(RK(A), 'top.jsonl', { first: A, last: join(A, 'server') }); writeConvo(RK(join(A, 'server')), 'inner.jsonl', { first: join(A, 'server'), last: join(A, 'server') });
  const r = ops('project_relocate', { id: 'sf1', moves: [{ from: 'sf/a', to: 'sf/b' }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(existsSync(join(RK(RP('sf/b')), 'top.jsonl')), 'the project\'s conversation went to the key of the project\'s new folder, not of the subfolder it last visited');
  assert.ok(existsSync(join(RK(RP('sf/b/server')), 'inner.jsonl')));
  assert.ok(!existsSync(join(RK(RP('sf/b/server')), 'top.jsonl')));
});

test('a truly shared key still splits per conversation, memory/ stays and one line says so', () => {
  const s = sharedSetup('w');
  const r = ops('project_relocate', { id: 'skw', moves: s.moves });
  assert.equal(r.ok, true, JSON.stringify(r)); sharedTo(s);
  assert.ok((r.warnings || []).some((w) => /memory of .* stays/.test(w)), JSON.stringify(r.warnings));
});

test('restore resumes the terminal\'s own conversation; a scheduled job\'s transcript written later is not it', () => {
  const A = RP('jb/a'); mkdirSync(A, { recursive: true });
  const t0 = new Date(Date.now() - 3600e3), t1 = new Date();
  writeConvo(RK(A), 'term.jsonl', { first: A, last: A, mt: t0 }); writeConvo(RK(A), 'job.jsonl', { first: A, last: A, entry: 'sdk-cli', mt: t1 });
  assert.deepEqual(pyOwn(A, true), ['term.jsonl']); assert.deepEqual(pyOwn(A, false), ['job.jsonl', 'term.jsonl']);
  const id = spawnSync('python3', [OPS, '--own-convo', A], { env, encoding: 'utf8' }).stdout.trim();
  assert.equal(id, 'term');
  const only = RP('jb/only'); mkdirSync(only, { recursive: true }); writeConvo(RK(only), 'job.jsonl', { first: only, last: only, entry: 'sdk-cli' });
  assert.equal(spawnSync('python3', [OPS, '--own-convo', only], { env, encoding: 'utf8' }).stdout.trim(), '', 'only a job transcript: none named (claw-attach starts it fresh)');
});

// ---- review fixes 2026-12-23 (A1-A3): who shares a key is decided from the DISK, the folders beneath a moved one come from the tree ----
const keyOf = (p) => spawnSync('python3', [OPS, '--claude-key', p], { env, encoding: 'utf8' }).stdout.trim();
const RKL = (abs) => join(HOME, '.claude/projects', keyOf(abs));

test('A1 project_relocate: legacy ai_tools next to the app-made ai-tools (transcripts naming the gone /tools): only ai_tools\'s own conversations follow it, the rest and memory/ stay', () => {
  const A = RP('ra1/ai_tools'), B = RP('ra1/ai-tools'), K = RK(A);
  assert.equal(K, RK(B)); mkdirSync(A, { recursive: true }); mkdirSync(B, { recursive: true });
  writeConvo(K, 'own1.jsonl', { first: A, last: A }); writeConvo(K, 'old1.jsonl', { first: RP('ra1/tools'), last: RP('ra1/tools') }); // ai-tools's, renamed from the gone `tools`
  writeConvo(K, 'nocwd.jsonl', {}); mkdirSync(join(K, 'memory'), { recursive: true }); writeFileSync(join(K, 'memory/m.md'), 'mem');
  const r = ops('project_relocate', { id: 'ra1', moves: [{ from: 'ra1/ai_tools', to: 'ra1/zed' }], known: ['ra1/ai-tools'] });
  assert.equal(r.ok, true, JSON.stringify(r));
  const KZ = RK(RP('ra1/zed'));
  assert.ok(existsSync(join(KZ, 'own1.jsonl')), 'its own conversation follows');
  for (const n of ['old1.jsonl', 'nocwd.jsonl', 'memory/m.md']) assert.ok(existsSync(join(K, n)), `${n} stays with ai-tools`);
  assert.ok(!existsSync(join(KZ, 'old1.jsonl')) && !existsSync(join(KZ, 'memory')));
  assert.ok((r.warnings || []).some((w) => /memory of .* stays/.test(w)) && (r.warnings || []).some((w) => /could not be told/.test(w)), JSON.stringify(r.warnings));
});

test('A1 project_relocate: the sub path too: moving app takes app/server\'s own conversations, never the sibling app-server\'s (its transcripts name a gone path)', () => {
  const S = RP('ra1b/app/server'), O = RP('ra1b/app-server'), K = RK(S);
  assert.equal(K, RK(O)); mkdirSync(S, { recursive: true }); mkdirSync(O, { recursive: true });
  writeConvo(K, 'in.jsonl', { first: S, last: S }); writeConvo(K, 'gone.jsonl', { first: RP('ra1b/server'), last: RP('ra1b/server') });
  const r = ops('project_relocate', { id: 'ra1b', moves: [{ from: 'ra1b/app', to: 'ra1b/web-app' }], known: ['ra1b/app-server'] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(existsSync(join(RK(RP('ra1b/web-app/server')), 'in.jsonl')), 'the subfolder\'s own conversation follows');
  assert.ok(existsSync(join(K, 'gone.jsonl')) && !existsSync(join(K, 'in.jsonl')), 'the sibling\'s stays');
});

test('A1 project_relocate: a sharer the app names (known) is found at any depth, beyond the bounded walk', () => {
  const A = RP('ra1c/a.b'), B = RP('ra1c/a_b'), K = RK(A);
  mkdirSync(A, { recursive: true }); mkdirSync(B, { recursive: true });
  writeConvo(K, 'own.jsonl', { first: A, last: A }); writeConvo(K, 'unk.jsonl', { first: RP('ra1c/was'), last: RP('ra1c/was') });
  const r = ops('project_relocate', { id: 'ra1c', moves: [{ from: 'ra1c/a.b', to: 'ra1c/zz' }], known: ['ra1c/a_b', '../bad', 7] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(existsSync(join(K, 'unk.jsonl')) && existsSync(join(RK(RP('ra1c/zz')), 'own.jsonl')));
});

test('A1 project_relocate: with no other folder on the disk the directory still moves whole, stale transcripts and all', () => {
  const A = RP('ra1d/ai_tools'), K = RK(A); mkdirSync(A, { recursive: true });
  writeConvo(K, 'own.jsonl', { first: A, last: A }); writeConvo(K, 'old.jsonl', { first: RP('ra1d/tools'), last: RP('ra1d/tools') }); mkdirSync(join(K, 'memory'), { recursive: true }); writeFileSync(join(K, 'memory/m.md'), 'mem');
  const r = ops('project_relocate', { id: 'ra1d', moves: [{ from: 'ra1d/ai_tools', to: 'ra1d/zed' }] });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.ok(!r.warnings, JSON.stringify(r.warnings));
  const KZ = RK(RP('ra1d/zed')); assert.ok(existsSync(join(KZ, 'own.jsonl')) && existsSync(join(KZ, 'old.jsonl')) && existsSync(join(KZ, 'memory/m.md')) && !existsSync(K));
});

test('A2 project_relocate: a subfolder\'s records follow a SECOND rename (its transcripts name a path that is gone, or no folder at all)', () => {
  const S = RP('ra2/app/server'); mkdirSync(S, { recursive: true });
  writeConvo(RK(S), 'x.jsonl', { first: RP('ra2/older/server'), last: RP('ra2/older/server') }); writeConvo(RK(S), 'y.jsonl', {});
  for (const [id, from, to] of [['ra2a', 'ra2/app', 'ra2/web-app'], ['ra2b', 'ra2/web-app', 'ra2/site']]) {
    const r = ops('project_relocate', { id, moves: [{ from, to }] }); assert.equal(r.ok, true, JSON.stringify(r));
  }
  const K2 = RK(RP('ra2/site/server')); assert.ok(existsSync(join(K2, 'x.jsonl')) && existsSync(join(K2, 'y.jsonl')), 'both conversations followed twice');
  assert.ok(!existsSync(RK(RP('ra2/web-app/server'))) && !existsSync(RK(S)));
});

test('A2 project_relocate: a project whose own key is over 200 characters (hashed) still carries its subfolder\'s records', () => {
  const top = RP(`ra2l/${'p'.repeat(180)}`), sub = join(top, 'server'); mkdirSync(sub, { recursive: true });
  assert.ok(keyOf(top).length > 200 && keyOf(sub).length > 200, 'both keys are cut and hashed');
  writeConvo(RKL(sub), 'c.jsonl', { first: sub, last: sub }); writeConvo(RKL(top), 't.jsonl', { first: top, last: top });
  const to = RP(`ra2l/${'q'.repeat(180)}`);
  const r = ops('project_relocate', { id: 'ra2l', moves: [{ from: `ra2l/${'p'.repeat(180)}`, to: `ra2l/${'q'.repeat(180)}` }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(existsSync(join(RKL(join(to, 'server')), 'c.jsonl')), 'the hashed key directory followed to the hashed new key');
  assert.ok(existsSync(join(RKL(to), 't.jsonl')) && !existsSync(RKL(sub)));
});

test('A3 project_relocate: a stale target key directory with no sharer: memory/ comes too and no false "shares its key" line; a target memory/ is kept and said so', () => {
  const A = RP('ra3/a'), Z = RP('ra3/z'); mkdirSync(A, { recursive: true });
  writeConvo(RK(A), 'own.jsonl', { first: A, last: A }); mkdirSync(join(RK(A), 'memory'), { recursive: true }); writeFileSync(join(RK(A), 'memory/m.md'), 'mem');
  writeConvo(RK(Z), 'stale.jsonl', { first: Z, last: Z });
  let r = ops('project_relocate', { id: 'ra3', moves: [{ from: 'ra3/a', to: 'ra3/z' }] });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.ok(!r.warnings, JSON.stringify(r.warnings));
  assert.ok(existsSync(join(RK(Z), 'own.jsonl')) && existsSync(join(RK(Z), 'stale.jsonl')) && readFileSync(join(RK(Z), 'memory/m.md'), 'utf8') === 'mem');
  const B = RP('ra3/b'), Y = RP('ra3/y'); mkdirSync(B, { recursive: true });
  writeConvo(RK(B), 'own.jsonl', { first: B, last: B }); mkdirSync(join(RK(B), 'memory'), { recursive: true }); writeFileSync(join(RK(B), 'memory/m.md'), 'mine');
  mkdirSync(join(RK(Y), 'memory'), { recursive: true }); writeFileSync(join(RK(Y), 'memory/m.md'), 'theirs');
  r = ops('project_relocate', { id: 'ra3b', moves: [{ from: 'ra3/b', to: 'ra3/y' }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok((r.warnings || []).some((w) => /new place has memory of its own/.test(w) && !/shares its key/.test(w)), JSON.stringify(r.warnings));
  assert.equal(readFileSync(join(RK(Y), 'memory/m.md'), 'utf8'), 'theirs'); assert.equal(readFileSync(join(RK(B), 'memory/m.md'), 'utf8'), 'mine');
});

test('A3 project_relocate (stale target key directory, memory/ moves too) killed after every step: recover finishes it forward or reverses it, every time', () => {
  const setup = (tag) => { const A = RP(`ra3k${tag}/a`), Z = RP(`ra3k${tag}/z`); mkdirSync(A, { recursive: true }); writeConvo(RK(A), 'own.jsonl', { first: A, last: A }); mkdirSync(join(RK(A), 'memory'), { recursive: true }); writeFileSync(join(RK(A), 'memory/m.md'), 'mem'); writeConvo(RK(Z), 'stale.jsonl', { first: Z, last: Z }); return { A, Z, moves: [{ from: `ra3k${tag}/a`, to: `ra3k${tag}/z` }] }; };
  const probe = setup('p');
  assert.equal(killedAt('journal', { id: 'ra3kp', moves: probe.moves }).status, 9);
  const steps = JSON.parse(readFileSync(join(JDIR, 'ra3kp.json'), 'utf8')).steps;
  assert.ok(steps.filter((s) => s.k === 'records').length === 2, 'the conversation and memory/ : ' + steps.map((s) => s.k));
  assert.equal(ops('project_relocate_recover', { id: 'ra3kp', direction: 'reverse' }).state, 'from');
  let k = 0;
  for (const point of ['journal', ...Array.from({ length: steps.length }, (_, i) => `step:${i}`)]) {
    for (const direction of ['forward', 'reverse']) {
      const tag = `k${++k}`, s = setup(tag), id = `ra3k-${tag}`;
      assert.equal(killedAt(point, { id, moves: s.moves }).status, 9, point);
      const lk = CCJ + '.lock'; if (existsSync(lk)) { const o = new Date(Date.now() - 60000); utimesSync(lk, o, o); }
      const rec = ops('project_relocate_recover', { id, direction });
      assert.equal(rec.ok, true, point + ' ' + JSON.stringify(rec)); assert.equal(rec.state, direction === 'forward' ? 'to' : 'from');
      if (direction === 'forward') assert.ok(existsSync(join(RK(s.Z), 'own.jsonl')) && existsSync(join(RK(s.Z), 'stale.jsonl')) && existsSync(join(RK(s.Z), 'memory/m.md')) && !existsSync(join(RK(s.A), 'own.jsonl')));
      else assert.ok(existsSync(join(RK(s.A), 'own.jsonl')) && existsSync(join(RK(s.A), 'memory/m.md')) && existsSync(join(RK(s.Z), 'stale.jsonl')) && !existsSync(join(RK(s.Z), 'own.jsonl')) && !existsSync(join(RK(s.Z), 'memory')));
      assert.ok(!existsSync(join(JDIR, id + '.json')));
    }
  }
});

// ---- A8 (review fixes 2026-12-23): project_clone: temp sibling + rename, one at a time, nothing at the path unless it succeeded ----
test('A8 project_clone: a clone lands by rename; a present folder is left alone; a failing clone leaves nothing; a killed one leaves nothing at the path and the next run cleans up', async () => {
  sh(`printf '[url "${HOME}/remotes/"]\\n\\tinsteadOf = fakehost:/\\n' > '${HOME}/.gitconfig'`);
  project('cl8', 'repo');
  const dir = join(HOME, 'projects', 'c8', 'one'), a = (extra = {}) => ({ fullPath: 'c8/one', projectDir: dir, cloneUrl: 'fakehost:/cl8/repo.git', ...extra });
  const bad = ops('project_clone', { ...a(), cloneUrl: 'fakehost:/cl8/nothere.git' });
  assert.equal(bad.ok, false); assert.match(bad.error, /could not clone c8\/one/);
  assert.ok(!existsSync(dir) && !existsSync(join(HOME, 'projects/c8/.mam-clone-one')) && !(existsSync(join(HOME, '.cache/mam-clone')) && readdirSync(join(HOME, '.cache/mam-clone')).length), 'a failed clone leaves nothing at the path and no temporary directory');
  // a slow git that is killed with the op: the path is still empty (a half clone lived in the temporary directory only)
  const bin = join(HOME, 'fakebin'); mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'git'), '#!/bin/sh\nfor a; do last=$a; done\nmkdir -p "$last/.git"\nexec sleep 30\n'); chmodSync(join(bin, 'git'), 0o755);
  const slow = spawn(RUN, [], { env: { ...env, PATH: `${bin}:${process.env.PATH}` }, cwd: HOME, detached: true });
  slow.stdin.end(JSON.stringify({ op: 'project_clone', args: a() }));
  await new Promise((r) => setTimeout(r, 700));
  const cacheDir = join(HOME, '.cache/mam-clone');
  assert.ok(readdirSync(cacheDir).length === 1 && existsSync(join(cacheDir, readdirSync(cacheDir)[0], '.git')) && !existsSync(dir), 'the half clone is in the temporary directory, OUTSIDE the projects tree');
  assert.deepEqual(ops('project_clone', { ...a(), probe: true }), { ok: true, present: false, running: true }, 'the probe sees it running');
  const second = ops('project_clone', a());
  assert.equal(second.ok, false); assert.match(second.error, /another clone of c8\/one is running/, 'one clone of a path at a time');
  process.kill(-slow.pid, 'SIGKILL'); await new Promise((r) => setTimeout(r, 300));
  assert.ok(!existsSync(dir), 'killed: nothing at the path');
  const ok = ops('project_clone', a());
  assert.deepEqual([ok.ok, ok.cloned], [true, true]); assert.ok(existsSync(join(dir, '.git')) && existsSync(join(dir, 'ToDo.md')));
  assert.deepEqual(readdirSync(join(HOME, '.cache/mam-clone')), [], 'the leftover of the killed run is gone');
  assert.deepEqual(ops('project_clone', { ...a(), probe: true }), { ok: true, present: true, running: false });
  const again = ops('project_clone', a());
  assert.deepEqual([again.ok, again.cloned, again.present], [true, false, true], 'a folder that is there is never touched');
  assert.equal(ops('project_clone', a({ cloneUrl: '' })).ok, false);
  rmSync(join(HOME, '.gitconfig'));
});

// ---- review round 2 (2026-12-23): items 6-9, 11 ----
test('a plain directory nobody ran Claude in is no sharer: foo-bar moves whole (memory/ and old-path conversations with it)', () => {
  const A = RP('r6/foo-bar'); mkdirSync(A, { recursive: true }); mkdirSync(RP('r6/foo/bar'), { recursive: true }); const K = RK(A);
  assert.equal(K, RK(RP('r6/foo/bar')));
  writeConvo(K, 'own.jsonl', { first: A, last: A }); writeConvo(K, 'old.jsonl', { first: RP('r6/older'), last: A }); writeConvo(K, 'nocwd.jsonl', {});
  mkdirSync(join(K, 'memory'), { recursive: true }); writeFileSync(join(K, 'memory/m.md'), 'mem');
  const r = ops('project_relocate', { id: 'r6', moves: [{ from: 'r6/foo-bar', to: 'r6/zed' }] });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.ok(!r.warnings, JSON.stringify(r.warnings));
  const KZ = RK(RP('r6/zed')); assert.ok(['own.jsonl', 'old.jsonl', 'nocwd.jsonl', 'memory/m.md'].every((n) => existsSync(join(KZ, n))) && !existsSync(K));
});

test('the inner walk: venv/target/build/dist do not eat the budget, .github is walked, a session deeper than the walk is found by the old key-prefix rule', () => {
  const S = RP('r7/app'); mkdirSync(join(S, 'venv/lib/x'), { recursive: true }); mkdirSync(join(S, '.github/wf'), { recursive: true });
  let deep = S; for (let i = 0; i < 14; i++) deep = join(deep, `d${i}`); mkdirSync(deep, { recursive: true });
  writeConvo(RK(join(S, '.github/wf')), 'gh.jsonl', { first: join(S, '.github/wf'), last: join(S, '.github/wf') });
  writeConvo(RK(deep), 'deep.jsonl', { first: deep, last: deep });
  const r = ops('project_relocate', { id: 'r7', moves: [{ from: 'r7/app', to: 'r7/web' }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(existsSync(join(RK(RP('r7/web/.github/wf')), 'gh.jsonl')), '.github is walked');
  assert.ok(existsSync(join(RK(RP('r7/web' + deep.slice(S.length))), 'deep.jsonl')), 'a folder deeper than the walk: found by the key prefix + cwd rule');
});

test('two inner folders with one key inside one move (a/b-c and a/b/c) are not "shared": the key directory moves whole', () => {
  const X = RP('r8/a/b-c'), Y = RP('r8/a/b/c'); mkdirSync(X, { recursive: true }); mkdirSync(Y, { recursive: true });
  assert.equal(RK(X), RK(Y)); writeConvo(RK(X), 'x.jsonl', { first: X, last: X }); writeConvo(RK(X), 'y.jsonl', { first: Y, last: Y }); mkdirSync(join(RK(X), 'memory'), { recursive: true }); writeFileSync(join(RK(X), 'memory/m.md'), 'mem');
  const r = ops('project_relocate', { id: 'r8', moves: [{ from: 'r8/a', to: 'r8/z' }] });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.ok(!r.warnings, JSON.stringify(r.warnings));
  const KZ = RK(RP('r8/z/b-c')); assert.ok(existsSync(join(KZ, 'x.jsonl')) && existsSync(join(KZ, 'y.jsonl')) && existsSync(join(KZ, 'memory/m.md')));
});

const restoreOf = (cwd, marker = '') => spawnSync('python3', [OPS, '--restore-convo', cwd, marker], { env, encoding: 'utf8' }).stdout.trim();
test('restore: the marker\'s own id wins while it belongs to the folder; no named interactive conversation but transcripts of an older format = continue (as before); a job-only key or a real sharer = fresh', () => {
  const A = RP('r9/a'); mkdirSync(A, { recursive: true });
  const ID1 = '11111111-1111-4111-8111-111111111111', ID2 = '22222222-2222-4222-8222-222222222222';
  writeConvo(RK(A), ID1 + '.jsonl', { first: A, last: A, mt: new Date(Date.now() - 7200e3) }); writeConvo(RK(A), ID2 + '.jsonl', { first: A, last: A });
  assert.equal(restoreOf(A, ID1), ID1, 'a pane on an older conversation comes back on its own'); assert.equal(restoreOf(A, ''), ID2);
  const O = RP('r9/old'); mkdirSync(O, { recursive: true }); // an older transcript format: no entrypoint at all
  mkdirSync(RK(O), { recursive: true }); writeFileSync(join(RK(O), ID1 + '.jsonl'), JSON.stringify({ type: 'user', cwd: O }) + '\n');
  assert.equal(restoreOf(O), 'continue');
  const J = RP('r9/job'); mkdirSync(J, { recursive: true }); writeConvo(RK(J), ID1 + '.jsonl', { first: J, last: J, entry: 'sdk-cli' });
  assert.equal(restoreOf(J), '');
  const big = RP('r9/big'); mkdirSync(big, { recursive: true }); mkdirSync(RK(big), { recursive: true }); // a first record over 64 KiB: the entrypoint is read further in
  writeFileSync(join(RK(big), ID1 + '.jsonl'), JSON.stringify({ type: 'user', pad: 'x'.repeat(80000), entrypoint: 'cli', cwd: big }) + '\n');
  assert.equal(restoreOf(big), ID1);
  const S1 = RP('r9/s.a'), S2 = RP('r9/s_a'); mkdirSync(S1, { recursive: true }); mkdirSync(S2, { recursive: true });
  writeFileSync(join((mkdirSync(RK(S1), { recursive: true }), RK(S1)), ID1 + '.jsonl'), JSON.stringify({ type: 'user', cwd: S2 }) + '\n');
  assert.equal(restoreOf(S1), '', 'a real sharer: fresh');
});

test('project_clone: a registered MISSING parent folder is not made on the way; leftovers older than an hour are swept at the start of a clone', () => {
  sh(`printf '[url "${HOME}/remotes/"]\\n\\tinsteadOf = fakehost:/\\n' > '${HOME}/.gitconfig'`);
  project('cl11', 'repo');
  const dir = join(HOME, 'projects', 'par11', 'kid'), a = (extra = {}) => ({ fullPath: 'par11/kid', projectDir: dir, cloneUrl: 'fakehost:/cl11/repo.git', ...extra });
  const r = ops('project_clone', a({ known: ['par11'] }));
  assert.equal(r.ok, false); assert.match(r.error, /par11 that this project sits in is not in your workspace/); assert.ok(!existsSync(join(HOME, 'projects/par11')));
  const old = join(HOME, '.cache/mam-clone/leftover'); mkdirSync(old, { recursive: true }); const t = new Date(Date.now() - 2 * 3600e3); utimesSync(old, t, t);
  const fresh = join(HOME, '.cache/mam-clone/fresh'); mkdirSync(fresh, { recursive: true });
  const ok = ops('project_clone', a());
  assert.deepEqual([ok.ok, ok.cloned], [true, true]); assert.ok(!existsSync(old) && existsSync(fresh), 'only the old leftover is swept');
  rmSync(join(HOME, '.gitconfig'));
});
