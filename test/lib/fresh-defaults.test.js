// The settings a fresh install starts with when nothing is set (D1 of the layering plan): the site is called `botjuicer`, there
// is no support address and no Associate tag, the spool-dir voice backend is off, the sandbox host's region has no default, and a
// workspace commit without an identity is nobody's. helpers.js gives the rest of the suite a site name; this file takes it away.
// (Sign-up, the first admin and the default tier: fresh-install.test.js. The two defaults that belong to an optional module are
// tested with it: test/modules/amazon/fresh-default.test.js, test/modules/host-aws/fresh-default.test.js.)
import { browser, dir, freshDb, makeApp, withModules } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
for (const k of ['MAM_BRAND', 'MAM_MAIL_FROM', 'MAM_MAIL_GW_FROM', 'MAM_SUPPORT_EMAIL', 'MAM_AMAZON_TAG', 'MAM_WHISPER_DIR', 'MAM_WHISPER_URL', 'MAM_SANDBOX_HOST_REGION']) delete process.env[k];
await freshDb();
const { config, DEFAULT_BRAND, brandSlug } = await import('../../server/lib/config.js');
// The names no default may hold: the first site's name, and, in a checkout that has the private overlay, the names listed there
// (site/test/own-names.txt, one regular expression per line: the author's company and domain).
const ownFile = fileURLToPath(new URL('../../site/test/own-names.txt', import.meta.url));
const ownMore = existsSync(ownFile) ? readFileSync(ownFile, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')) : [];
const OWN = new RegExp(['my[ -]ai[ -]mind', ...ownMore].join('|'), 'i');
let app;
before(async () => { app = await makeApp(); });
after(() => app.close());

test('MAM_BRAND unset: the site is called botjuicer on the welcome and login pages, in the account mail, the two-step issuer and the shortcut name', async () => {
  assert.equal(DEFAULT_BRAND, 'botjuicer');
  assert.equal(config.brand, 'botjuicer');
  const b = browser(app);
  const w = await b('GET', '/');
  assert.match(w.text, /<title>BOTJUICER<\/title>/);
  assert.match(w.text, /"brand":"botjuicer"/);
  const l = await b('GET', '/login/');
  assert.match(l.text, /<title>Sign in · botjuicer<\/title>/);
  assert.match(l.text, /<p class="brand">botjuicer<\/p>/);
  // what a visitor reads (the page's own markup: not the stylesheet and scripts it carries inline, which are the SPA's files)
  const shown = (html) => html.replace(/<(style|script)\b[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, ' ');
  for (const page of [w.text, l.text]) { assert.ok(shown(page).length > 20); assert.ok(!OWN.test(shown(page)), 'the page names the author\'s own site'); }
  const { accountMail } = await import('../../server/lib/mail.js');
  for (const kind of ['verify', 'reset']) {
    const m = accountMail(kind, 'https://x.test/l');
    assert.match(m.subject, /^\[botjuicer\] /);
    assert.doesNotMatch(m.subject + m.text, OWN);
  }
  const { otpauthUri } = await import('../../server/lib/twostep.js');
  assert.match(otpauthUri('ABCDEFGHIJKLMNOP', 'a@example.test'), /^otpauth:\/\/totp\/botjuicer:a%40example\.test\?secret=ABCDEFGHIJKLMNOP&issuer=botjuicer&/);
  assert.equal((await import('../../server/lib/spa.js')).shortcutName(), 'botjuicer');
});

test('MAM_MAIL_FROM unset: the sender carries the same name, for account mail and for the mail gateway', async () => {
  assert.equal(config.mailFrom, 'botjuicer <noreply@localhost>');
  const { createBackend } = await import('../../server/lib/mailbackend.js');
  const seen = [];
  const nm = { createTransport: () => ({ sendMail: async (m) => { seen.push(m); return { messageId: '<id>' }; }, verify: async () => true }) };
  await createBackend({ MAM_MAIL_BACKEND: 'smtp', MAM_SMTP_URL: 'smtp://app:1' }, { nodemailer: nm }).send({ to: 'a@example.test', subject: 's', text: 't', replyTo: 'm@example.test' });
  assert.equal(seen[0].from, 'botjuicer <noreply@localhost>');
});

test('MAM_SUPPORT_EMAIL unset: there is no address, a legal page shows nothing for {mail}, a message names nobody', async (t) => {
  assert.equal(config.supportEmail, '');
  const legal = join(dir, 'legal-fresh');
  mkdirSync(legal, { recursive: true });
  writeFileSync(join(legal, 'terms.md'), '# Terms\n\n{brand}: write to [{mail}].\n');
  process.env.MAM_LEGAL_DIR = legal;
  t.after(() => { delete process.env.MAM_LEGAL_DIR; delete process.env.MAM_SUPPORT_EMAIL; });
  const r = await app.inject({ method: 'GET', url: '/terms/' });
  assert.equal(r.statusCode, 200);
  assert.ok(r.body.includes('<p>BOTJUICER: write to [].</p>'), 'the place of the address is empty');
  assert.doesNotMatch(r.body, /mailto:/);
  assert.doesNotMatch(r.body, OWN);
  const { startFailure } = await import('../../server/lib/exec.js');
  const used = () => startFailure(Object.assign(new Error('x'), { code: 'mam_net_used' })).message;
  assert.equal(used(), "This month's network allowance is used up. It starts again on the 1st.");
  process.env.MAM_SUPPORT_EMAIL = ' help@example.test '; // read live, trimmed
  assert.equal(config.supportEmail, 'help@example.test');
  assert.match(used(), / Write to help@example\.test if you need more\.$/);
  assert.ok((await app.inject({ method: 'GET', url: '/terms/' })).body.includes('<a href="mailto:help@example.test">help@example.test</a>'));
});

test('MAM_WHISPER_DIR unset (no MAM_WHISPER_URL, no module backend): voice input is off, no directory is made anywhere', async (t) => {
  t.after(await withModules('none'));
  const T = await import('../../server/lib/transcribe.js');
  assert.equal(T.whisperDir(), '');
  await assert.rejects(T.transcribe('UklGRg=='), (e) => e.statusCode === 422 && e.code === 'bp_bridge_failed' && e.message === 'transcription is not set up on this site');
  const spool = join(dir, 'spool-fresh');
  process.env.MAM_WHISPER_DIR = spool; process.env.MAM_WHISPER_PORT = '1'; // set = that backend is tried (nothing listens: unavailable)
  try {
    await assert.rejects(T.transcribe('UklGRg=='), /transcription daemon unavailable/);
    assert.ok(existsSync(spool));
  } finally { delete process.env.MAM_WHISPER_DIR; delete process.env.MAM_WHISPER_PORT; }
});

test('the name as one word (user agents, the start line of the log) follows the name of the site; the computer agent says it too', () => {
  assert.equal(brandSlug(), 'botjuicer'); assert.equal(brandSlug('My Site!'), 'my-site'); assert.equal(brandSlug(' ?? '), 'botjuicer');
  const AGENT = fileURLToPath(new URL('../../connect/unix/agent.py', import.meta.url));
  const ua = (file) => execFileSync('python3', ['-c', 'import runpy,sys; ns = runpy.run_path(sys.argv[1], run_name="x"); print(ns["BRAND"] + "|" + ns["USER_AGENT"])', file], { encoding: 'utf8' }).trim();
  assert.equal(ua(AGENT), 'botjuicer|botjuicer-agent', 'not filled in (run by hand): the public name');
  const filled = join(dir, 'agent-filled.py'); writeFileSync(filled, readFileSync(AGENT, 'utf8').replaceAll('__MAM_BRAND__', 'My Site'));
  assert.equal(ua(filled), 'My Site|my-site-agent', 'as the server serves it');
  for (const f of ['unix/agent.py', 'windows/agent.ps1']) assert.equal(readFileSync(fileURLToPath(new URL('../../connect/' + f, import.meta.url)), 'utf8').split('__MAM_BRAND__').length, 2, f + ': one line to fill');
});

test('two-step is required unless a site switches it off (helpers.js does, for the suite)', () => {
  const was = process.env.MAM_TWOSTEP_REQUIRED;
  delete process.env.MAM_TWOSTEP_REQUIRED;
  try { assert.equal(config.twostepRequired, true); } finally { process.env.MAM_TWOSTEP_REQUIRED = was; }
});

test('a workspace commit made by the app: the git identity is GIT_AUTHOR_*, else the member (MAM_GIT_NAME / MAM_GIT_EMAIL), else nobody (member <noreply@localhost>)', () => {
  const OPS = fileURLToPath(new URL('../../sandbox/bin/mam-ops', import.meta.url));
  const HOME = join(dir, 'ops-home');
  mkdirSync(HOME, { recursive: true });
  const base = { PATH: process.env.PATH, HOME, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const made = (name, extra) => {
    const pdir = join(HOME, 'projects', name);
    const r = spawnSync(OPS, [], { input: JSON.stringify({ op: 'project_create', args: { fullPath: name, projectDir: pdir, files: { 'README.md': 'hi\n' } } }), env: { ...base, ...extra }, cwd: HOME, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(r.stdout), { ok: true, created: true }, r.stderr);
    return execFileSync('git', ['-C', pdir, 'log', '--format=%an <%ae> / %cn <%ce>'], { encoding: 'utf8', env: base }).trim();
  };
  assert.equal(made('nobody', {}), 'member <noreply@localhost> / member <noreply@localhost>');
  assert.equal(made('theirs', { MAM_GIT_NAME: 'Ada L', MAM_GIT_EMAIL: 'ada@example.test' }), 'Ada L <ada@example.test> / Ada L <ada@example.test>');
  assert.equal(made('env', { MAM_GIT_NAME: 'Ada L', MAM_GIT_EMAIL: 'ada@example.test', GIT_AUTHOR_NAME: 'sbx', GIT_AUTHOR_EMAIL: 'sbx@t', GIT_COMMITTER_NAME: 'sbx', GIT_COMMITTER_EMAIL: 'sbx@t' }), 'sbx <sbx@t> / sbx <sbx@t>');
});
