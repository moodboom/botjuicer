// account.js (routes): the member's sign-in security, inside the api gate (session user, CSRF on writes).
//   GET  account/security      -> { twoStep, twoStepMethod: 'totp' | null, providers: ['google', ...], hasPassword }
//   POST account/2fa/start     -> { secret (base32), uri (otpauth://), qr (svg string) }   the SAME secret while the set-up is unconfirmed (a reload must not change the QR); 409 while on
//   POST account/2fa/confirm   { code } -> { recovery: [10 codes] }   turns it on; the codes are shown this once
//   POST account/2fa/replace   { code, method? } -> { secret, uri, qr }   "Set up again" (a new phone or app): code = a current app code or an unused
//                              recovery code, every time; method 'totp' only (the hook for later methods); the old app keeps working until confirmed
//   POST account/2fa/replace/confirm { code } -> { recovery: [10 codes] }   a code from the NEW app: it becomes the active one, new recovery codes
//   POST account/2fa/off       { code }  a current app code or an unused recovery code -> { ok }   (no button in the page; 403 where two-step is mandatory)
//   POST account/delete        { proof, now? } -> { ok } | { ok, scheduled: <unix> }   Settings, Delete account (paid time left = removed on that day unless `now`): a two-step code, else the password, else the email typed out
//   POST account/delete/undo   -> { ok, kept }   takes a scheduled removal off again
//   POST account/cancel-signup -> { ok }   the first-run wizard's Cancel: removes a sign-up that never got through set-up (ready.js freshSignup); 409 for anybody else
// Wrong codes: 5 per 15 minutes per member (shared with the sign-in step), then 429. docs/design/sign-in.md.
import { config } from '../lib/config.js';
import { get, run, tx } from '../lib/db.js';
import { freshSignup } from '../lib/ready.js';
import { keepAccount, paidUntil, removalAt, removeAccount, scheduleRemoval } from '../lib/removeAccount.js';
import { destroySession, destroyOtherSessions } from '../lib/session.js';
import { ApiError } from '../lib/posts.js';
import { hasPassword, verifyPassword, hit } from '../lib/auth.js';
import { isAdmin } from '../lib/perms.js';
import { providersOf } from '../lib/oauth.js';
import * as twostep from '../lib/twostep.js';

const fresh = (uid) => get('SELECT * FROM users WHERE id = :id', { id: uid });
const codeOf = (req) => (req.body && typeof req.body.code === 'string' ? req.body.code : '');
const locked = () => new ApiError(429, 'bp_2fa_locked', 'Too many wrong codes. Wait a few minutes and try again.');

// The removal itself is lib/removeAccount.js; here it also ends this browser's session.
async function remove(req, reply, u, why) {
  await removeAccount(u.id);
  if (req.session) destroySession(reply, req.session.id);
  req.log.info({ uid: u.id }, why);
  return { ok: true };
}

// Two-step was just turned on (or moved to a new app): a change of who may be signed in. Every OTHER session of the member ends, and so
// does every sign-up browser still waiting and every sign-in waiting for a code of the old secret.
function onlyThisSession(req) {
  const uid = req.user.id;
  tx(() => {
    destroyOtherSessions(uid, req.session?.id);
    for (const t of ['pending_signups', 'twofa_pending']) run(`DELETE FROM ${t} WHERE user_id = :uid`, { uid });
  });
}

export async function accountRoutes(app) {
  app.get('/account/security', (req) => {
    const u = fresh(req.user.id);
    const on = twostep.isOn(u);
    return { twoStep: on, twoStepMethod: on ? 'totp' : null, providers: providersOf(u.id), hasPassword: hasPassword(u), paidUntil: paidUntil(u.id), deleteAt: removalAt(u.id) };
  });
  app.post('/account/cancel-signup', async (req, reply) => {
    const u = fresh(req.user.id);
    if (!freshSignup(u)) throw new ApiError(409, 'bp_not_fresh', 'This account is set up; it cannot be removed here.');
    return remove(req, reply, u, 'sign-up cancelled by the member');
  });
  // Settings, Delete account: every member's own way out, charged or not (2026-12-16). Proof that it is them: a current two-step
  // code (or an unused recovery code) when two-step is on, else the password, else (a Google / Apple account with neither) their email
  // typed out. Five wrong tries per 15 minutes. An admin is removed by the operator (cli.js delete-user), never from a browser.
  app.post('/account/delete', async (req, reply) => {
    const u = fresh(req.user.id), b = req.body && typeof req.body === 'object' ? req.body : {};
    if (isAdmin(u)) throw new ApiError(409, 'bp_admin', 'An admin account cannot be deleted here.');
    const proof = typeof b.proof === 'string' ? b.proof : '';
    if (twostep.isOn(u)) {
      const r = twostep.verifyCode(u.id, proof);
      if (r === 'locked') throw locked();
      if (r !== 'ok') throw new ApiError(422, 'bp_2fa_code', 'That code did not match.');
    } else {
      if (!hit(`acct-del:${u.id}`, 5, 900)) throw new ApiError(429, 'bp_locked', 'Too many tries. Wait a few minutes and try again.');
      const ok = hasPassword(u) ? verifyPassword(proof, u.pass_hash) : proof.trim().toLowerCase() === String(u.email).toLowerCase();
      if (!ok) throw new ApiError(422, 'bp_proof', hasPassword(u) ? 'That password did not match.' : 'That is not your email address.');
    }
    // Paid time that is not over is theirs (2026-12-16): the renewal stops now, the account stays usable until that day and is
    // removed then (lib/removeAccount.js sweepRemovals). `now: true` = the member chose to give the rest up and go today.
    const until = b.now === true ? 0 : paidUntil(u.id);
    if (until) return { ok: true, scheduled: await scheduleRemoval(u.id, until) };
    return remove(req, reply, u, 'account deleted by the member');
  });
  // "Keep my account": the scheduled removal is off and the subscription renews as before. No proof asked: it only keeps things.
  app.post('/account/delete/undo', async (req) => ({ ok: true, kept: await keepAccount(req.user.id) }));
  app.post('/account/2fa/start', (req) => {
    const u = fresh(req.user.id);
    if (twostep.isOn(u)) throw new ApiError(409, 'bp_2fa_on', 'Two-step sign-in is already on.');
    return twostep.begin(u, req.session?.id); // the same secret again only for THIS session; another session starts its own
  });
  app.post('/account/2fa/confirm', (req) => {
    const r = twostep.confirm(req.user.id, codeOf(req));
    if (r.error === 'locked') throw locked();
    if (r.error === 'none') throw new ApiError(409, 'bp_2fa_none', 'Start the set-up first.');
    if (r.error) throw new ApiError(422, 'bp_2fa_code', 'That code did not match. Check the clock on your phone and try again.');
    onlyThisSession(req);
    return { recovery: r.recovery };
  });
  // Set up again. The proof is asked on EVERY call (a pending replacement is never handed out without it); a wrong one counts toward the lock.
  app.post('/account/2fa/replace', (req) => {
    const u = fresh(req.user.id), b = req.body && typeof req.body === 'object' ? req.body : {};
    if (!twostep.isOn(u)) throw new ApiError(409, 'bp_2fa_off', 'Two-step sign-in is not on.');
    if (b.method !== undefined && b.method !== 'totp') throw new ApiError(400, 'bp_2fa_method', 'That kind of two-step sign-in is not offered.');
    const r = twostep.verifyCode(u.id, codeOf(req));
    if (r === 'locked') throw locked();
    if (r !== 'ok') throw new ApiError(422, 'bp_2fa_code', 'That code did not match.');
    return twostep.beginReplace(fresh(u.id));
  });
  app.post('/account/2fa/replace/confirm', (req) => {
    const r = twostep.confirmReplace(req.user.id, codeOf(req));
    if (r.error === 'locked') throw locked();
    if (r.error === 'none') throw new ApiError(409, 'bp_2fa_none', 'That took too long. Start again.');
    if (r.error) throw new ApiError(422, 'bp_2fa_code', 'That code did not match. Check the clock on your phone and try again.');
    onlyThisSession(req);
    return { recovery: r.recovery };
  });
  app.post('/account/2fa/off', (req) => {
    if (config.twostepRequired) throw new ApiError(403, 'bp_2fa_required', 'Two-step sign-in is required for every account and cannot be turned off.');
    if (!twostep.isOn(fresh(req.user.id))) throw new ApiError(409, 'bp_2fa_off', 'Two-step sign-in is not on.');
    const r = twostep.verifyCode(req.user.id, codeOf(req));
    if (r === 'locked') throw locked();
    if (r !== 'ok') throw new ApiError(422, 'bp_2fa_code', 'That code did not match.');
    twostep.disable(req.user.id);
    return { ok: true };
  });
}
