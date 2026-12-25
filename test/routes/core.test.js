import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
process.env.MAM_TWOSTEP_REQUIRED = '0'; // the wizard tests below run in the optional mode; the mandatory default is the last test
const db = await freshDb();
let app, a, admin, ca, cadmin, anon;
before(async () => {
  app = await makeApp();
  a = await addUser(); admin = await addUser({ role: 'admin' });
  ca = client(app, await sessionFor(a)); cadmin = client(app, await sessionFor(admin)); anon = client(app, null);
});
after(() => app.close());

test('no session: 401 rest_not_logged_in on every member route', async () => {
  for (const [m, u] of [['GET', '/api/bp/v1/recents'], ['GET', '/api/bp/v1/todo'], ['POST', '/api/bp/v1/view'], ['GET', '/api/bp/v1/today'], ['GET', '/api/bp/v1/github/status'], ['GET', '/api/bp/v1/claw/sessions']]) {
    const r = await anon(m, u, m === 'POST' ? {} : undefined);
    assert.equal(r.status, 401, u);
    assert.deepEqual(r.body, { code: 'rest_not_logged_in', message: 'You are not currently logged in.', data: { status: 401 } });
  }
});

test('open routes need no login: app-version (GET/HEAD, trailing slash and query) and claw/authz', async () => {
  const r = await anon('GET', '/api/bp/v1/app-version');
  assert.equal(r.status, 200);
  assert.match(r.body.version, /^\d+$/);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal((await anon('GET', '/api/bp/v1/app-version/?x=1')).status, 200);
  assert.equal((await anon('HEAD', '/api/bp/v1/app-version')).status, 200);
  assert.equal((await anon('GET', '/api/bp/v1/claw/authz')).status, 403);
});

test('writes need the session CSRF in X-WP-Nonce: missing or wrong is 403 rest_cookie_invalid_nonce, right passes', async () => {
  for (const nonce of ['', 'wrong']) {
    const r = await ca('POST', '/api/bp/v1/view', { type: 'journal' }, { nonce });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'rest_cookie_invalid_nonce');
  }
  assert.equal((await ca('POST', '/api/bp/v1/view', { type: 'journal' })).status, 200);
});

test('PUT/PATCH/DELETE are nonce-gated too; GET is not', async () => {
  for (const m of ['PUT', 'PATCH', 'DELETE']) assert.equal((await ca(m, '/api/bp/v1/todo/1', {}, { nonce: 'bad' })).status, 403, m);
  assert.equal((await ca('GET', '/api/bp/v1/recents', undefined, { nonce: 'bad' })).status, 200);
});

test('another user\'s CSRF token is not accepted', async () => {
  const other = await sessionFor(admin);
  assert.equal((await ca('POST', '/api/bp/v1/view', { type: 'journal' }, { nonce: other.csrf })).status, 403);
});

test('POST view: unknown type is 400 bp_bad_view; a todo view lands in recents with a sanitized title', async () => {
  const bad = await ca('POST', '/api/bp/v1/view', { type: 'nope' });
  assert.deepEqual([bad.status, bad.body.code], [400, 'bp_bad_view']);
  const t = await ca('POST', '/api/bp/v1/todo', { title: 'Real', status: 'publish' });
  const ok = await ca('POST', '/api/bp/v1/view', { type: ' TODO ', id: String(t.body.id), title: '<b>X</b>  y' });
  assert.deepEqual(ok.body, { ok: true });
  assert.deepEqual(db.getUserKv(a.id, '_bp_last_view'), { type: 'todo', id: t.body.id });
  const rec = await ca('GET', '/api/bp/v1/recents');
  assert.equal(rec.headers['cache-control'], 'no-cache, must-revalidate, max-age=0');
  assert.deepEqual(rec.body.recents.map((r) => [r.type, r.id, r.title]), [['todo', t.body.id, 'Real']]);
  assert.equal(rec.body.theme, (await import('../../server/lib/themes.js')).themeNow(a.id)); // the default day clock
  assert.match(rec.body.app_version, /^\d+$/);
});

test('POST view with an empty or non-object body is a 400, not a crash', async () => {
  assert.equal((await ca('POST', '/api/bp/v1/view', '')).status, 400);
  assert.equal((await ca('POST', '/api/bp/v1/view', '[1]')).status, 400);
});

test('recents are per user', async () => {
  const r = await cadmin('GET', '/api/bp/v1/recents');
  assert.deepEqual(r.body.recents, []);
});

test('an unknown API path is the WordPress-style 404 JSON', async () => {
  const r = await ca('GET', '/api/bp/v1/does-not-exist');
  assert.deepEqual(r.body, { code: 'rest_no_route', message: 'No route was found matching the URL and request method.', data: { status: 404 } });
  assert.equal(r.status, 404);
});

test('a malformed JSON body is 400 rest_invalid_json; an empty one means "no params"', async () => {
  const bad = await ca('POST', '/api/bp/v1/view', '{nope');
  assert.deepEqual([bad.status, bad.body.code], [400, 'rest_invalid_json']);
  const empty = await ca('POST', '/api/bp/v1/github/disconnect', '', { headers: { 'content-type': 'application/json' } });
  assert.deepEqual([empty.status, empty.body], [200, { ok: true }]);
});


test('POST tz stores a valid browser zone (the default zone of a new scheduled task) and refuses junk', async () => {
  const u = await addUser(); const c = client(app, await sessionFor(u));
  assert.deepEqual((await c('POST', '/api/bp/v1/tz', { tz: 'America/New_York' })).body, { ok: true });
  assert.equal(db.getUserKv(u.id, 'tz'), 'America/New_York');
  assert.match((await c('GET', '/app/')).text, /"tz":"America\\?\/New_York"/);
  assert.deepEqual((await c('POST', '/api/bp/v1/tz', { tz: 'Not/AZone' })).body, { ok: false });
  assert.deepEqual((await c('POST', '/api/bp/v1/tz', {})).body, { ok: false });
  assert.equal(db.getUserKv(u.id, 'tz'), 'America/New_York');
});

test('wizard/done keeps no "wizard finished" mark: it checks the set-up and stores the time zone; the page carries no such flag', async () => {
  const u = await addUser(); const c = client(app, await sessionFor(u));
  assert.deepEqual((await c('POST', '/api/bp/v1/wizard/done', { tz: 'Europe/Paris' })).body, { ok: true, done: true });
  assert.equal(db.getUserKv(u.id, 'wizard_done', null), null);
  assert.equal(db.getUserKv(u.id, 'tz'), 'Europe/Paris'); // the zone the default day clock runs in
  const page = (await c('GET', '/app/')).text;
  assert.doesNotMatch(page, /wizard_done/);
  assert.match(page, /"twostep":false/); // what the SPA reads instead (accountOpen)
});

test('voice/pause: the default is 1 s, a member stores their own (500 to 10000 ms), junk is 400, it is per member', async () => {
  const u = await addUser(); const c = client(app, await sessionFor(u));
  const boot = async (cl) => Number(/"voice_pause_ms":(\d+)/.exec((await cl('GET', '/app/')).text)[1]);
  assert.equal(await boot(c), 1000);
  assert.deepEqual((await c('POST', '/api/bp/v1/voice/pause', { ms: 6000 })).body, { ok: true, ms: 6000 });
  assert.equal(await boot(c), 6000);
  for (const ms of [499, 10001, 1500.5, '2000', null]) assert.equal((await c('POST', '/api/bp/v1/voice/pause', { ms })).status, 400);
  assert.equal(await boot(c), 6000);
  assert.equal(await boot(client(app, await sessionFor(await addUser()))), 1000);
});

test('voice/review: off by default, a member turns it on and off, junk is 400', async () => {
  const u = await addUser(); const c = client(app, await sessionFor(u));
  const boot = async () => /"voice_review":(true|false)/.exec((await c('GET', '/app/')).text)[1];
  assert.equal(await boot(), 'false');
  assert.deepEqual((await c('POST', '/api/bp/v1/voice/review', { on: true })).body, { ok: true, on: true });
  assert.equal(await boot(), 'true');
  assert.equal((await c('POST', '/api/bp/v1/voice/review', { on: 'yes' })).status, 400);
  assert.deepEqual((await c('POST', '/api/bp/v1/voice/review', { on: false })).body, { ok: true, on: false });
  assert.equal(await boot(), 'false');
});

test('mascot/skin stores the colour on the account: BOOT + the recents poll carry it, empty resets, junk is 400', async () => {
  const u = await addUser(); const c = client(app, await sessionFor(u));
  const boot = async () => /"mascot_skin":"([^"]*)"/.exec((await c('GET', '/app/')).text)[1];
  assert.equal(await boot(), '');
  assert.deepEqual((await c('POST', '/api/bp/v1/mascot/skin', { color: '#8D5A3B' })).body, { ok: true, color: '#8d5a3b' });
  assert.equal(db.getUserKv(u.id, 'mascot_skin'), '#8d5a3b');
  assert.equal(await boot(), '#8d5a3b');
  assert.equal((await c('GET', '/api/bp/v1/recents')).body.skin, '#8d5a3b');
  const bad = await c('POST', '/api/bp/v1/mascot/skin', { color: 'red' });
  assert.deepEqual([bad.status, bad.body.code], [400, 'bad_color']);
  assert.equal(await boot(), '#8d5a3b');
  const other = client(app, await sessionFor(await addUser()));
  assert.equal((await other('GET', '/api/bp/v1/recents')).body.skin, '');
  assert.deepEqual((await c('POST', '/api/bp/v1/mascot/skin', { color: '' })).body, { ok: true, color: '' });
  assert.equal(await boot(), '');
});

test('wizard routes: anonymous is 401, missing nonce is 403 rest_cookie_invalid_nonce', async () => {
  assert.equal((await anon('POST', '/api/bp/v1/wizard/done', {})).status, 401);
  const bad = await ca('POST', '/api/bp/v1/wizard/done', {}, { nonce: '' });
  assert.deepEqual([bad.status, bad.body.code], [403, 'rest_cookie_invalid_nonce']);
});


test('mandatory two-step (the default): wizard/done is refused until two-step sign-in is on', async () => {
  process.env.MAM_TWOSTEP_REQUIRED = '1';
  try {
    const u = await addUser({ email: 'needs2fa@example.test' });
    const c = client(app, await sessionFor(u));
    const r = await c('POST', '/api/bp/v1/wizard/done', {});
    assert.deepEqual([r.status, r.body.code], [422, 'bp_2fa_required']);
  } finally { process.env.MAM_TWOSTEP_REQUIRED = '0'; }
});

test('the set-up gate: without two-step every route but the set-up ones is 422 bp_2fa_required; with it the routes open', async () => {
  process.env.MAM_TWOSTEP_REQUIRED = '1';
  try {
    const u = await addUser({ email: 'gate2fa@example.test' });
    const c = client(app, await sessionFor(u));
    for (const [m, p, b] of [['GET', 'todo'], ['GET', 'today'], ['POST', 'view', { type: 'journal', id: 1 }], ['POST', 'claw/start', { project: 'me/app', host: 'sandbox' }], ['GET', 'claw/sessions'], ['GET', 'github/status'], ['POST', 'account/2fa/off', { code: '1' }]]) {
      const r = await c(m, '/api/bp/v1/' + p, b);
      assert.deepEqual([r.status, r.body.code], [422, 'bp_2fa_required'], p);
    }
    for (const [m, p, b] of [['GET', 'recents'], ['GET', 'account/security'], ['POST', 'account/2fa/start', {}], ['GET', 'app-version'], ['GET', 'claw/sandbox/claude']]) {
      const r = await c(m, '/api/bp/v1/' + p, b);
      assert.equal(r.status, 200, p);
    }
    // the sign-in terminal's start: refused where there is no member login to do (the chat on the server's key) ...
    assert.equal((await c('POST', '/api/bp/v1/claw/start', { project: 'claude-login', host: 'sandbox' })).body.code, 'bp_2fa_required');
    // ... passes the gate in member-login mode while the Claude login is still to do (what answers then is the route's own check, not the gate) ...
    process.env.MAM_CHAT_AUTH = 'member';
    try {
      assert.notEqual((await c('POST', '/api/bp/v1/claw/start', { project: 'claude-login', host: 'sandbox' })).body.code, 'bp_2fa_required');
      assert.equal((await c('POST', '/api/bp/v1/claw/start', { project: 'claude-login', host: 'sandbox', resume: 'x' })).body.code, 'bp_2fa_required'); // nothing but the two fields
      // ... and is refused again once the member is connected (the login is done; the gate stays as a second line)
      db.setUserKv(u.id, '_mam_claude_login', { logged_in: true, at: 'x' });
      assert.deepEqual([(await c('POST', '/api/bp/v1/claw/start', { project: 'claude-login', host: 'sandbox' })).status, (await c('POST', '/api/bp/v1/claw/start', { project: 'claude-login', host: 'sandbox' })).body.code], [422, 'bp_2fa_required']);
    } finally { delete process.env.MAM_CHAT_AUTH; }
    assert.equal((await client(app, null)('GET', '/api/bp/v1/todo')).status, 401); // no session is still a 401, not the gate's 422
    db.run('UPDATE users SET totp_secret = :s, totp_confirmed_at = 5 WHERE id = :id', { s: 'x', id: u.id });
    assert.equal((await c('GET', '/api/bp/v1/todo')).status, 200);
  } finally { process.env.MAM_TWOSTEP_REQUIRED = '0'; }
});

test('the set-up gate: the plan gate refuses a member with no admitted Claude login (422 bp_claude_plan), wizard/done included', async () => {
  process.env.MAM_CHAT_AUTH = 'member'; process.env.MAM_CLAUDE_PLANS = 'max';
  try {
    const u = await addUser({ email: 'gateplan@example.test' });
    const c = client(app, await sessionFor(u));
    for (const p of ['todo', 'today']) { const r = await c('GET', '/api/bp/v1/' + p); assert.deepEqual([r.status, r.body.code], [422, 'bp_claude_plan'], p); }
    assert.deepEqual([(await c('POST', '/api/bp/v1/wizard/done', {})).body.code], ['bp_claude_plan']); // never signed in: no longer passes as "unknown"
    assert.equal((await c('GET', '/api/bp/v1/recents')).status, 200);
    db.setUserKv(u.id, '_mam_claude_login', { logged_in: true, at: 'x' });
    db.setUserKv(u.id, '_mam_claude_plan', { plan: 'pro', ok: false, at: 1 });
    assert.equal((await c('GET', '/api/bp/v1/todo')).body.code, 'bp_claude_plan');
    db.setUserKv(u.id, '_mam_claude_plan', { plan: 'max', ok: true, at: 1 });
    assert.equal((await c('GET', '/api/bp/v1/todo')).status, 200);
    assert.equal((await c('POST', '/api/bp/v1/wizard/done', {})).status, 200);
  } finally { delete process.env.MAM_CHAT_AUTH; delete process.env.MAM_CLAUDE_PLANS; }
});

test('prefs/shortcut: saves an override, "" removes it, junk is 400, BOOT carries it', async () => {
  const u = await addUser(); const c = client(app, await sessionFor(u));
  const boot = async (cl) => JSON.parse(/"shortcuts":(\{[^}]*\})/.exec((await cl('GET', '/app/')).text)[1]);
  assert.deepEqual(await boot(c), {});
  assert.deepEqual((await c('POST', '/api/bp/v1/prefs/shortcut', { id: 'day_prev', key: '[' })).body, { ok: true, id: 'day_prev', key: '[' });
  assert.deepEqual((await c('POST', '/api/bp/v1/prefs/shortcut', { id: 'day_next', key: 'Ctrl+Shift+ArrowRight' })).body, { ok: true, id: 'day_next', key: 'Ctrl+Shift+ArrowRight' });
  assert.deepEqual(await boot(c), { day_prev: '[', day_next: 'Ctrl+Shift+ArrowRight' });
  assert.deepEqual(await boot(client(app, await sessionFor(await addUser()))), {});
  for (const b of [{ id: 'nope', key: '[' }, { key: '[' }, { id: 'day_prev', key: 'ab' }, { id: 'day_prev', key: 'x'.repeat(41) }, { id: 'day_prev', key: 7 }, { id: 'day_prev' }, { id: 'day_prev', key: 'Shift+a' }, { id: 'day_prev', key: ' ' }])
    assert.equal((await c('POST', '/api/bp/v1/prefs/shortcut', b)).status, 400, JSON.stringify(b));
  assert.deepEqual((await c('POST', '/api/bp/v1/prefs/shortcut', { id: 'day_prev', key: '' })).body, { ok: true, id: 'day_prev', key: '' });
  assert.deepEqual(await boot(c), { day_next: 'Ctrl+Shift+ArrowRight' });
  assert.equal((await anon('POST', '/api/bp/v1/prefs/shortcut', { id: 'day_prev', key: '[' })).status, 401);
  assert.equal((await c('POST', '/api/bp/v1/prefs/shortcut', { id: 'day_prev', key: '[' }, { nonce: 'wrong' })).status, 403);
});

test('prefs/shortcut conflicts: same group or Everywhere clash (409), other groups may share a key, fixed keys and Reset are checked', async () => {
  const u = await addUser(); const c = client(app, await sessionFor(u));
  const post = (id, key) => c('POST', '/api/bp/v1/prefs/shortcut', { id, key });
  const boot = async () => JSON.parse(/"shortcuts":(\{[^}]*\})/.exec((await c('GET', '/app/')).text)[1]);
  let r = await post('task_archive', 't'); assert.equal(r.status, 409); assert.equal(r.body.code, 'shortcut_conflict'); assert.match(r.body.message, /Already used for Move to top\./);
  assert.equal((await post('task_archive', 'T')).status, 409); // a bare letter matches either case
  assert.equal((await post('cal_find', 'x')).status, 200); // Calendar vs Task: allowed
  assert.equal((await post('cal_add_task', 't')).status, 409); // Calendar t is Today
  assert.equal((await post('switcher', 't')).status, 409); // Everywhere clashes with every group
  assert.equal((await post('day_prev', 'Ctrl+k')).status, 409); // ... including with the switcher's key
  assert.equal((await post('term_address', 'Ctrl+ArrowUp')).status, 409);
  for (const k of ['Escape', 'Enter', 'Tab', 'Ctrl+Shift+ArrowUp', 'F5', 'ArrowLeft']) { r = await post('task_top', k); assert.equal(r.status, 409, k); assert.equal(r.body.code, 'shortcut_fixed'); assert.equal(r.body.message, 'That key is used by the app.'); }
  assert.equal((await post('task_archive', 'Ctrl+s')).status, 200); // Ctrl+s is not Ctrl+Shift+s
  assert.equal((await post('task_top', 'Ctrl+Shift+s')).status, 409);
  // Reset: give Archive 'q', Finish 'a', then Archive's default 'a' is taken
  assert.equal((await post('task_archive', 'q')).status, 200); assert.equal((await post('task_done', 'a')).status, 200);
  r = await post('task_archive', ''); assert.equal(r.status, 409); assert.equal(r.body.message, 'Already used for Finish and log.');
  assert.deepEqual(await boot(), { cal_find: 'x', task_archive: 'q', task_done: 'a' });
  assert.equal((await post('task_done', '')).status, 200); assert.equal((await post('task_archive', '')).status, 200);
  assert.deepEqual(await boot(), { cal_find: 'x' });
  assert.equal((await post('nope', 'q')).status, 400); assert.equal((await post('task_top', 'ab')).status, 400);
});
