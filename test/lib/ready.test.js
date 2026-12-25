// ready.test.js: lib/ready.js, the one "is this member set up" answer (two-step, the Claude plan gate), the set-up route list and
// the sign-in-terminal-only rule of the terminal gate.
import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const R = await import('../../server/lib/ready.js');
const S = await import('../../server/lib/sandbox.js');
let u;
beforeEach(async () => { await freshDb(); u = await addUser(); });
afterEach(() => { process.env.MAM_TWOSTEP_REQUIRED = '0'; for (const k of ['MAM_CHAT_AUTH', 'MAM_CLAUDE_PLANS']) delete process.env[k]; });
const planGate = () => { process.env.MAM_CHAT_AUTH = 'member'; process.env.MAM_CLAUDE_PLANS = 'max'; };

test('notReady: nothing required -> null; mandatory two-step without a confirmed authenticator -> bp_2fa_required', () => {
  assert.equal(R.notReady(u), null);
  process.env.MAM_TWOSTEP_REQUIRED = '1';
  assert.equal(R.notReady(u).code, 'bp_2fa_required');
  assert.equal(R.notReady({ ...u, totp_secret: 'x' }).code, 'bp_2fa_required'); // started, never confirmed
  assert.equal(R.notReady({ ...u, totp_secret: 'x', totp_confirmed_at: 5 }), null);
});

test('claudeMissing: only where the plan gate is on; needs a seen Claude login that is not on a refused plan', () => {
  assert.equal(R.claudeMissing(u.id), false); // no gate
  process.env.MAM_CHAT_AUTH = 'member';
  assert.equal(R.claudeMissing(u.id), false); // member mode, no plan list (the single-host deploy)
  planGate();
  assert.equal(R.claudeMissing(u.id), true); // never signed in
  assert.equal(R.notReady(u).code, 'bp_claude_plan');
  db.setUserKv(u.id, '_mam_claude_login', { logged_in: true, at: 'x' });
  assert.equal(R.claudeMissing(u.id), false); // signed in, plan not read yet: a failed read never blocks
  db.setUserKv(u.id, '_mam_claude_plan', { plan: 'pro', ok: false, at: 1 });
  assert.equal(R.claudeMissing(u.id), true);
  db.setUserKv(u.id, '_mam_claude_plan', { plan: 'max', ok: true, at: 1 });
  assert.equal(R.claudeMissing(u.id), false);
  assert.equal(R.notReady(u), null);
  db.setUserKv(u.id, '_mam_claude_logout', new Date().toISOString()); // a sign-out not yet carried into the sandbox
  assert.equal(R.claudeMissing(u.id), true);
  db.delUserKv(u.id, '_mam_claude_logout');
  db.setUserKv(u.id, '_mam_claude_login', { logged_in: false, at: 'x' });
  assert.equal(R.claudeMissing(u.id), true);
});

test('claudeMissing: a member a module says the Claude step is not asked of (the claudeOptional hook) is ready without any Claude login; a module\'s set-up route is let through', async () => {
  const { withModules, load } = await import('../helpers.js');
  const undo = await withModules('none');
  try {
    const M = await load('lib/modules.js');
    let on = false;
    M.hooks.on('claudeOptional', (uid) => on && uid === u.id);
    M.hooks.on('setupPaths', () => ['hello/setup']);
    planGate();
    assert.equal(R.claudeMissing(u.id), true);
    assert.equal(R.setupRoute('hello/setup', {}), true);
    on = true;
    assert.equal(R.claudeMissing(u.id), false);
    db.setUserKv(u.id, '_mam_claude_plan', { plan: 'pro', ok: false, at: 1 }); // before the plan check: a refused plan on record does not matter
    assert.equal(R.notReady(u), null);
    on = false;
    assert.equal(R.claudeMissing(u.id), true);
  } finally { undo(); }
  assert.equal(R.setupRoute('hello/setup', {}), false);
});

test('setupRoute: the set-up routes and the sign-in terminal start, nothing else', () => {
  for (const p of ['recents', 'wizard/done', 'account/2fa/start', 'account/2fa/confirm', 'account/security', 'claw/sandbox', 'claw/sandbox/claude', 'claw/sandbox/claude/logout']) assert.equal(R.setupRoute(p, {}), true, p);
  for (const p of ['todo', 'account/2fa/off', 'claw/sandbox/stop', 'claw/sessions', 'projects', 'chat/x', '']) assert.equal(R.setupRoute(p, {}), false, p);
  process.env.MAM_CHAT_AUTH = 'member';
  assert.equal(R.setupRoute('claw/start', { project: 'claude-login', host: 'sandbox' }, u), true);
  assert.equal(R.setupRoute('claw/start', { project: 'claude-login', host: 'sandbox' }), false); // no member: nobody's sign-in
  assert.equal(R.setupRoute('claw/start', { project: 'claude-login', host: 'sandbox', seat: 2 }, u), false);
  assert.equal(R.setupRoute('claw/start', { project: 'me/app', host: 'sandbox' }, u), false);
  assert.equal(R.setupRoute('claw/start', { project: 'claude-login', host: 'beta' }, u), false);
  assert.equal(R.setupRoute('claw/start', undefined, u), false);
});

// the sign-in terminal runs only the sign-in and is never a session; this gate is the second line.
test('setupRoute lets the sign-in terminal start ONLY while the Claude login is still to do: not for a member who is connected and lacks two-step or the card; again after the login expired, a sign-out, or a plan the site does not admit', async () => {
  const login = { project: 'claude-login', host: 'sandbox' };
  assert.equal(R.setupRoute('claw/start', login, u), false); // the chat on the server's key: no member login to do
  process.env.MAM_CHAT_AUTH = 'member'; process.env.MAM_TWOSTEP_REQUIRED = '1';
  assert.equal(R.claudeLoginNeeded(u.id), true);
  assert.equal(R.setupRoute('claw/start', login, u), true); // the first-run wizard: Connect Claude comes before two-step and the card
  db.setUserKv(u.id, '_mam_claude_login', { logged_in: true, at: 'x' });
  assert.equal(R.notReady(u).code, 'bp_2fa_required');
  assert.equal(R.claudeLoginNeeded(u.id), false);
  assert.equal(R.setupRoute('claw/start', login, u), false); // connected, two-step missing
  const { withModules, load } = await import('../helpers.js');
  const undo = await withModules('none');
  try {
    const M = await load('lib/modules.js');
    let on = false;
    M.hooks.on('notReady', (m) => (m.id === u.id ? { code: 'bp_billing_required', message: 'Start your subscription first.' } : undefined));
    M.hooks.on('claudeOptional', (uid) => on && uid === u.id);
    const paidUp = { ...u, totp_secret: 'x', totp_confirmed_at: 5 };
    assert.equal(R.notReady(paidUp).code, 'bp_billing_required');
    assert.equal(R.gated(paidUp), true);
    assert.equal(R.setupRoute('claw/start', login, paidUp), false); // connected, only the card missing
    db.setUserKv(u.id, '_mam_claude_login', { logged_in: false, at: 'x' }); // the Claude login expired
    assert.equal(R.setupRoute('claw/start', login, paidUp), true);
    on = true;
    assert.equal(R.setupRoute('claw/start', login, paidUp), false); // the Claude step is not asked of them: no login to do before they are set up
    on = false;
    db.setUserKv(u.id, '_mam_claude_login', { logged_in: true, at: 'x' });
    db.setUserKv(u.id, '_mam_claude_logout', new Date().toISOString()); // signed out in the app, not yet carried into the workspace
    assert.equal(R.setupRoute('claw/start', login, paidUp), true);
    db.delUserKv(u.id, '_mam_claude_logout');
    process.env.MAM_CLAUDE_PLANS = 'max';
    db.setUserKv(u.id, '_mam_claude_plan', { plan: 'pro', ok: false, at: 1 });
    assert.equal(R.setupRoute('claw/start', login, paidUp), true); // signed out by the plan gate: they sign in with another account
  } finally { undo(); }
  // a member who is set up but for the Claude login (expired, plan gate on) is not "gated": the sweep leaves their workspace to the idle rule
  process.env.MAM_CLAUDE_PLANS = 'max';
  db.setUserKv(u.id, '_mam_claude_login', { logged_in: false, at: 'x' });
  const member = { ...u, totp_secret: 'x', totp_confirmed_at: 5 };
  assert.equal(R.notReady(member).code, 'bp_claude_plan');
  assert.equal(R.gated(member), false);
  assert.equal(R.gated(u), true);
});

test('loginTerminalOnly takes exactly what the page opens (the sign-in session, its own folder, no model, a start id) and nothing more; with a member, only while their Claude login is to do', () => {
  const L = S.sessionFor(S.LOGIN_PROJECT), login = encodeURIComponent(L.name), cwd = encodeURIComponent(L.cwd);
  const ok = `/claw/ws?arg=sandbox&arg=${login}&arg=${cwd}`;
  for (const u1 of [ok, `${ok}&arg=-`, `${ok}&arg=-&arg=start-mb1x2ab3cd`, `${ok}&arg=-&arg=start`, `/claw/?arg=sandbox&arg=${login}&arg=${cwd}&arg=-&arg=start-a1`]) assert.equal(R.loginTerminalOnly(u1), true, u1);
  for (const bad of [
    `/claw/ws?arg=sandbox&arg=${login}&arg=%2Fhome%2Fmam`, // any other folder
    `/claw/ws?arg=sandbox&arg=${login}&arg=%2Fhome%2Fmam&arg=opus&arg=start`,
    `/claw/ws?arg=sandbox&arg=${login}`, // a websocket names the folder
    `${ok}&arg=opus`, `${ok}&arg=opus&arg=start-a`, `${ok}&arg=open:m1/x&arg=start-a`, // a model
    `${ok}&arg=-&arg=restore`, `${ok}&arg=-&arg=start-a;b`,
    `${ok}&arg=-&arg=start-a&arg=11111111-1111-1111-1111-111111111111`, // a conversation to resume
    `${ok}&arg=-&arg=start-a&arg=`,
  ]) assert.equal(R.loginTerminalOnly(bad), false, bad);
  process.env.MAM_CHAT_AUTH = 'member';
  assert.equal(R.loginTerminalOnly(ok, u), true);
  assert.equal(R.loginTerminalOnly('/claw/token', u), true);
  db.setUserKv(u.id, '_mam_claude_login', { logged_in: true, at: 'x' });
  assert.equal(R.loginTerminalOnly(ok, u), false);
  assert.equal(R.loginTerminalOnly('/claw/token', u), true); // page assets open nothing
  assert.equal(R.loginTerminalOnly(ok, null), false);
});

test('loginTerminalOnly: page assets and token pass, the websocket and any named session must be the claude-login session', () => {
  const login = encodeURIComponent(S.sessionFor(S.LOGIN_PROJECT).name);
  assert.equal(R.loginTerminalOnly('/claw/token'), true);
  assert.equal(R.loginTerminalOnly('/claw/'), true);
  assert.equal(R.loginTerminalOnly(undefined), true); // the ?host= form of the gate: opens nothing
  assert.equal(R.loginTerminalOnly('/claw/ws'), false);
  assert.equal(R.loginTerminalOnly('/claw/ws?x=1'), false);
  assert.equal(R.loginTerminalOnly(`/claw/ws?arg=sandbox&arg=${login}&arg=${encodeURIComponent(S.sessionFor(S.LOGIN_PROJECT).cwd)}`), true);
  assert.equal(R.loginTerminalOnly(`/claw/?arg=sandbox&arg=${login}`), true);
  assert.equal(R.loginTerminalOnly('/claw/ws?arg=sandbox&arg=claude-me-app-12345678&arg=%2Fhome'), false);
  assert.equal(R.loginTerminalOnly(`/claw/ws?arg=sandbox&arg=other&arg=${login}`), false); // the name in another position
  assert.equal(R.loginTerminalOnly(`/claw/ws?arg=beta&arg=${login}`), false);
  assert.equal(R.loginTerminalOnly('/claw/ws?arg=sandbox&arg=%E0%A4%A'), false);
});

test('claudePlan: a login READ on a plan the site does not admit is signed out and its sign-in terminal closed; a failed read or an admitted plan never is', async () => {
  planGate();
  const { claudePlan } = await import('../../server/routes/claw-sandbox.js');
  const calls = [];
  const io = (plan) => ({ read: async () => { if (plan instanceof Error) throw plan; return { plan, tier: 't' }; }, close: async () => calls.push('close'), logout: async () => calls.push('logout') });
  assert.deepEqual(await claudePlan(u.id, true, io(new Error('busy'))), {}); // could not be read: nothing known, nobody signed out
  assert.deepEqual(await claudePlan(u.id, true, io('max')), { plan: 'max', plan_ok: true });
  assert.deepEqual(calls, []);
  db.setUserKv(u.id, '_mam_claude_plan', { plan: 'max', ok: true, at: 1 }); // older than 6 h: asked again
  assert.deepEqual(await claudePlan(u.id, true, io('pro')), { plan: 'pro', plan_ok: false });
  assert.deepEqual(calls, ['close', 'logout']);
  assert.deepEqual(await claudePlan(u.id, true, io('pro')), { plan: 'pro', plan_ok: false }); // inside 10 s: the cached answer signs nobody out again
  assert.deepEqual(calls, ['close', 'logout']);
  assert.deepEqual(await claudePlan(u.id, false, io('max')), { plan: 'pro', plan_ok: false }); // signed out now: the reason stays, nothing is read
  db.setUserKv(u.id, '_mam_claude_plan', { plan: 'pro', ok: false, at: 1 });
  assert.deepEqual(await claudePlan(u.id, true, io('max')), { plan: 'max', plan_ok: true }); // signed in again on Max
  assert.deepEqual(await claudePlan(u.id, false, io('max')), {}); // an admitted login that signs out: no reason to show
});
