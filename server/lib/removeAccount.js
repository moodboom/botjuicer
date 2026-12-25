// removeAccount.js: remove a member for good, and the "delete on the day the paid month ends" mark (2026-12-16).
//
// removeAccount(uid): nothing of theirs stays. The subscription and the Stripe customer (their copy of the email and the card), the Claude
// login (the file in the workspace and the warm chat processes that hold it), the workspace and its home, then the row (every table
// cascades, sessions included: signed out everywhere). The order of `cli.js delete-user`; a step that throws leaves the account as it was.
//
// A member who has PAID for time that is not over keeps the account until that day: `scheduleRemoval` stops the renewal at Stripe and
// stores user_kv `_mam_delete_at` (unix seconds = the end of the paid period); `sweepRemovals` (hourly, index.js) removes the account
// once that day has come AND Stripe agrees the subscription is over. `keepAccount` takes the mark off and lets the subscription renew.
import { all, delUserKv, get, getUserKv, run, setUserKv } from './db.js';
import { hooks } from './modules.js';
import { memberMode } from './chatd.js';
import { requestClaudeLogout } from './claudeLogout.js';

const KEY = '_mam_delete_at';
const now = () => Math.floor(Date.now() / 1000);

export async function removeAccount(uid) {
  // FIRST what can refuse without anything being gone yet: a copy of their home that a move left on another workspace host
  // (docs/design/autoscale.md "Moving a member"). It throws mam_home_copy_left and the member is exactly as they were: the
  // subscription, the customer, the login, the home. Nothing is asked of any host for a member no move ever touched.
  const rt0 = await import('./runtime/index.js');
  if (rt0.configured()) await rt0.dropHomeCopies(uid);
  await hooks.each('accountRemoval.purge', uid); // what the modules hold outside our database (billing: the subscription and the customer); a throw stops here
  if (memberMode()) await requestClaudeLogout(uid); // never throws
  const rt = await import('./runtime/index.js');
  if (rt.configured()) await rt.destroyHome(uid);
  run('DELETE FROM users WHERE id = :id', { id: uid });
}

// The end of the time this member has paid for (unix seconds), 0 = none: only an `active` subscription with its period still running.
// The free month (`trialing`) is not paid time, and `past_due` has not paid for the period it is in.
export function paidUntil(uid) {
  return Number(hooks.first('accountRemoval.paidUntil', uid)) || 0; // nobody answers (no billing): no paid time, removal is immediate
}
export const removalAt = (uid) => Number(getUserKv(uid, KEY, 0)) || 0;

export async function scheduleRemoval(uid, at) {
  await hooks.each('accountRemoval.schedule', uid); // billing stops the renewal; throws when Stripe refuses: nothing is marked then
  setUserKv(uid, KEY, at);
  return at;
}
export async function keepAccount(uid) {
  if (!removalAt(uid)) return false;
  await hooks.each('accountRemoval.keep', uid); // billing lets the subscription renew again
  delUserKv(uid, KEY);
  return true;
}

// Hourly. Never removes on the mark alone: the subscription is re-read from Stripe first, and an account whose subscription is still
// running (the period moved, or it renews again) is left alone (the mark moves to the new end, or goes when it renews).
export async function sweepRemovals(log = console) {
  for (const k of all('SELECT user_id FROM user_kv WHERE key = :k', { k: KEY })) {
    const uid = k.user_id, at = removalAt(uid);
    if (!at || at > now() || !get('SELECT id FROM users WHERE id = :id', { id: uid })) continue;
    try {
      const d = (await hooks.each('accountRemoval.due', uid))[0]; // billing re-reads Stripe: { staying, until } while the subscription runs
      if (d) {
        if (d.staying) delUserKv(uid, KEY); // renews again: they are staying
        else if (d.until > now()) setUserKv(uid, KEY, d.until);
        continue; // still running at Stripe: not today
      }
      await removeAccount(uid);
      log.info?.({ uid }, 'account removed at the end of its paid period');
    } catch (e) { log.warn?.({ uid, err: e.message }, 'scheduled account removal failed; tried again next hour'); }
  }
}
