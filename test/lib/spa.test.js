import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
Object.assign(process.env, { MAM_RUNTIME: 'docker', MAM_CLAW_URL: '/claw/' });
const db = await freshDb();
const SPA = await import('../../server/lib/spa.js');
const T = await import('../../server/lib/themes.js');
const { config } = await import('../../server/lib/config.js');
let u;
beforeEach(async () => { await freshDb(); u = await addUser({ display_name: 'Ann', role: 'member' }); });
const session = { csrf: 'abcDEF1234567890abcd' };

test('appVersion is the newest mtime (epoch seconds) of the SPA files, module files included, as a string', () => {
  const m = (f) => Math.floor(statSync(join(config.dashboardDir, f)).mtimeMs / 1000);
  assert.equal(SPA.appVersion(), String(Math.max(m('app.js'), m('mascot.js'), m('mascot-triggers.js'), m('term-input.js'), m('welcome.js'), ...SPA.moduleFiles().map(m), ...SPA.cssFiles().map(m)))); // every module file and every css slice counts
  assert.match(SPA.appVersion(), /^\d{9,}$/);
});

test('manifest: standalone PWA scoped to /app/ with the mascot icons on the base URL', () => {
  const m = SPA.manifest();
  assert.deepEqual([m.name, m.short_name, m.display, m.start_url, m.scope], ['my-ai-mind', 'my-ai-mind', 'standalone', 'http://localhost:3000/app/', 'http://localhost:3000/app/']);
  assert.deepEqual(m.icons.map((i) => i.sizes), ['512x512', '192x192', '180x180', '32x32']); // the mascot (lib/icons.js)
  assert.ok(m.icons.every((i) => i.src.startsWith('http://localhost:3000/') && i.type === 'image/png'));
  assert.equal(m.theme_color, '#14161a');
});

test('journalUrl and loginRedirectUrl', () => {
  assert.equal(SPA.journalUrl(), 'http://localhost:3000/app/');
  assert.equal(SPA.loginRedirectUrl(), 'http://localhost:3000/login/?redirect_to=http%3A%2F%2Flocalhost%3A3000%2Fapp%2F');
});

test('bootPayload has every key the SPA reads', () => {
  const b = SPA.bootPayload(u, session);
  assert.deepEqual(Object.keys(b).sort(), ['amazon', 'app_version', 'attachMax', 'billing', 'brand', 'chat_ws', 'claudePlans', 'claudeUsage', 'claw_hosts', 'claw_models', 'claw_url', 'connect', 'd3_url', 'email', 'features', 'fresh', 'github', 'last_view', 'legal', 'login', 'logout', 'mascot_skin', 'memberChat', 'nonce', 'nonce_url', 'perms', 'recents', 'restRoot', 'rev', 'schedule', 'seats', 'shortcuts', 'themeNow', 'themes', 'twostep', 'twostepRequired', 'tz', 'uid', 'user', 'voice_pause_ms', 'voice_review']);
});

test('bootPayload: schedule follows the schedule tool switch', () => {
  try {
    assert.equal(typeof SPA.bootPayload(u, session).schedule, 'boolean');
    process.env.MAM_TOOLS_DISABLED = 'schedule'; assert.equal(SPA.bootPayload(u, session).schedule, false);
  } finally { delete process.env.MAM_TOOLS_DISABLED; }
});

test('bootPayload: connect follows MAM_CONNECT', () => {
  try { assert.equal(SPA.bootPayload(u, session).connect, false); process.env.MAM_CONNECT = '1'; assert.equal(SPA.bootPayload(u, session).connect, true); } finally { delete process.env.MAM_CONNECT; }
});

test('bootPayload values: nonce is the session csrf, user is the display name, uid the id, member has no bridge feature', () => {
  const b = SPA.bootPayload(u, session);
  assert.deepEqual([b.restRoot, b.nonce, b.nonce_url, b.user, b.uid, b.features], ['/api/', session.csrf, '/app/?bp_nonce=1', 'Ann', u.id, { bridge: false }]);
  assert.match(b.logout, /^http:\/\/localhost:3000\/login\/\?action=logout&redirect_to=.*&_wpnonce=abcDEF1234567890abcd$/);
  assert.equal(b.login, SPA.loginRedirectUrl());
  assert.deepEqual([b.claw_url, b.claw_hosts], ['/claw/', ['sandbox']]);
  assert.deepEqual(b.github, { configured: false, connected: false, login: '' });
  assert.equal(b.app_version, SPA.appVersion());
  assert.match(b.d3_url, /^\/app\/vendor\/d3\.v7\.min\.js\?v=\d+$/);
  assert.equal(b.themeNow, T.themeNow(u.id)); // the default day clock
  assert.equal(b.themes.length, 7);
});

test('bootPayload: features.bridge is false for a member, true for a member in member-login mode (MAM_CHAT_AUTH=member), true for an admin', async () => {
  const keep = process.env.MAM_CHAT_AUTH;
  try {
    delete process.env.MAM_CHAT_AUTH;
    assert.deepEqual(SPA.bootPayload(u, session).features, { bridge: false });
    assert.deepEqual(SPA.bootPayload(await addUser({ role: 'admin' }), session).features, { bridge: true });
    process.env.MAM_CHAT_AUTH = 'member';
    assert.deepEqual(SPA.bootPayload(u, session).features, { bridge: true });
  } finally { if (keep === undefined) delete process.env.MAM_CHAT_AUTH; else process.env.MAM_CHAT_AUTH = keep; }
});

test('bootPayload for an admin enables the bridge feature', async () => {
  const admin = await addUser({ role: 'admin' });
  assert.deepEqual(SPA.bootPayload(admin, session).features, { bridge: true });
});

test('bootPayload carries the user\'s last view, recents and theme', async () => {
  db.setUserKv(u.id, '_bp_last_view', { type: 'todo', id: 3 });
  db.setUserKv(u.id, '_bp_recents', [{ type: 'project', id: 9, title: 'P' }]);
  db.setUserKv(u.id, 'theme', 'paper');
  const b = SPA.bootPayload(u, session);
  assert.deepEqual([b.last_view, b.recents, b.themeNow], [{ type: 'todo', id: 3 }, [{ type: 'project', id: 9, title: 'P' }], 'paper']);
  assert.equal(SPA.bootPayload(await addUser(), session).last_view, null);
});

test('claw_models comes from claw-models.json as {claude, open} arrays', () => {
  const m = SPA.bootPayload(u, session).claw_models;
  assert.ok(Array.isArray(m.claude) && Array.isArray(m.open));
});

test('renderShell inlines css+js, the theme script and a BOOT blob that cannot break out of its <script>', async () => {
  const evil = await addUser({ display_name: '</script><script>alert(1)</script>\u2028\u2029"' });
  const html = SPA.renderShell(SPA.bootPayload(evil, session));
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<div id="bp-app" aria-busy="true"><\/div>/);
  assert.ok(!html.includes('</script><script>alert(1)'));
  assert.ok(html.includes('\\u003c/script>\\u003cscript>alert(1)\\u003c/script>\\u2028\\u2029\\"'));
  assert.ok(!html.includes('\u2028'));
  const boot = /window\.BP_BOOT = (.*);<\/script>/.exec(html)[1];
  assert.equal(JSON.parse(boot).user, '</script><script>alert(1)</script>\u2028\u2029"');
  assert.match(html, /<link rel="manifest" href="data:application\/manifest\+json,/);
  assert.match(html, /html\[data-bp-theme="paper"\]/);
  assert.match(html, /data-bp-theme/);
  // the mascot rig + its triggers load before app.js, which mounts them
  const at = (k) => html.indexOf(k);
  assert.ok(at('window.BPMascot =') > 0 && at('root.BPMascotTriggers =') > at('window.BPMascot ='));
  // app.js is not in the page: one module script from the versioned path, after the classic scripts, and a preload per module of the entry
  assert.ok(!html.includes('function showMascotLab()'));
  const tag = `<script type="module" src="/app/m/${SPA.appVersion()}/app.js"></script>`;
  assert.ok(at(tag) > at('root.BPMascotTriggers ='));
  assert.equal(html.split('<script type="module"').length, 2);
  const pre = [...html.matchAll(/<link rel="modulepreload" href="\/app\/m\/\d+\/(app\/[a-z0-9-]+\.js)">/g)].map((x) => x[1]);
  assert.ok(pre.every((f) => SPA.moduleFiles().includes(f)));
  assert.match(SPA.renderShell(SPA.bootPayload(evil, session), 'N0nce'), /<script type="module" nonce="N0nce" src="\/app\/m\/\d+\/app\.js"><\/script>/);
});

test('MAM_SPA_INLINE=1 puts a one-file app.js inline again; a split app.js stays a module script', async () => {
  const { readFileSync } = await import('node:fs');
  const split = /^import\s/m.test(readFileSync(join(config.dashboardDir, 'app.js'), 'utf8'));
  process.env.MAM_SPA_INLINE = '1';
  try {
    const html = SPA.renderShell(SPA.bootPayload(u, session));
    assert.equal(html.includes('<script type="module"'), split);
    assert.equal(html.includes('<link rel="modulepreload"'), split);
  } finally { delete process.env.MAM_SPA_INLINE; }
});

test('bootPayload exposes perms; admin comes from the permission', async () => {
  const P2 = await import('../../server/lib/perms.js');
  assert.deepEqual(SPA.bootPayload(u, session).perms, []);
  P2.grantPerm(u.id, 'admin'); P2.grantPerm(u.id, 'unlimited_cpu');
  const row = db.get('SELECT * FROM users WHERE id = :id', { id: u.id });
  const b = SPA.bootPayload(row, session);
  assert.deepEqual([b.perms, b.features], [['admin', 'unlimited_cpu'], { bridge: true }]);
});
