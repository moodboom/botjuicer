// chatd.js: the member-login chat switch and the per-member secret for the sandbox daemon (mam-chatd, port 7682).
// MAM_CHAT_AUTH=member selects the remote transport for the whole stack (docs/design/chat-member-login.md).
import { createHmac, randomBytes } from 'node:crypto';
import { getUserKv, setUserKv } from './db.js';
import { seal, unseal } from './seal.js';
import { describe } from './sandbox.js';

export const KV_SECRET = '_mam_chatd_secret';
export const memberMode = () => process.env.MAM_CHAT_AUTH === 'member';

// The member's bearer secret: MAM_CHATD_SECRET (dev/tests) else generated once and kept sealed in user_kv.
export function secretFor(uid) {
  if (process.env.MAM_CHATD_SECRET) return process.env.MAM_CHATD_SECRET;
  const cur = unseal(String(getUserKv(uid, KV_SECRET, '') || ''));
  if (cur) return cur;
  const fresh = randomBytes(32).toString('hex');
  setUserKv(uid, KV_SECRET, seal(fresh));
  return fresh;
}

// The member's ttyd basic-auth credential `mam:<32 hex>` (P4: every sandbox port authenticated), derived from their chatd secret so
// it needs no storage of its own. The sandbox gets it as MAM_TTYD_CREDENTIAL; nginx injects it after the auth_request gate.
export const ttydCredential = (uid) => 'mam:' + createHmac('sha256', secretFor(uid)).update('ttyd').digest('hex').slice(0, 32);

// The member's mail-gateway credential (hex HMAC-SHA256 of 'mail:<uid>' under their chatd secret; docs/design/tooling.md T3): the sandbox gets it
// as MAM_MAIL_CREDENTIAL only when the mail tool is enabled, and server/mailgw.js recomputes it from the uid in the request path, so
// nothing is stored and a neighbour on the bridge cannot send as someone else. Same trust shape as ttydCredential.
export const mailCredential = (uid) => createHmac('sha256', secretFor(uid)).update('mail:' + Number(uid)).digest('hex');

// The member's media-transcription credential (hex HMAC-SHA256 of 'media:<uid>'): the sandbox gets it as MAM_MEDIA_CREDENTIAL and
// routes/media.js recomputes it from the uid in the request path (nothing stored). Same trust shape as mailCredential.
export const mediaCredential = (uid) => createHmac('sha256', secretFor(uid)).update('media:' + Number(uid)).digest('hex');

// The member's scheduled-jobs credential (hex HMAC-SHA256 of 'schedule:<uid>'): the sandbox gets it as MAM_SCHEDULE_CREDENTIAL when the schedule
// tool is enabled, routes/schedule.js recomputes it from the uid in the request path (nothing stored). Same trust shape as mediaCredential.
export const scheduleCredential = (uid) => createHmac('sha256', secretFor(uid)).update('schedule:' + Number(uid)).digest('hex');

// The member's calendar credential (hex HMAC-SHA256 of 'calendar:<uid>'): MAM_CALENDAR_CREDENTIAL in EVERY member's sandbox (no tool permission), recomputed by
// routes/calendar.js (calendarSandboxRoutes) from the uid in the request path (nothing stored). Same trust shape as scheduleCredential.
export const calendarCredential = (uid) => createHmac('sha256', secretFor(uid)).update('calendar:' + Number(uid)).digest('hex');

// The member's Amazon cart-link credential (hex HMAC-SHA256 of 'amazon:<uid>'): MAM_AMAZON_CREDENTIAL while the amazon tool is enabled, recomputed
// by modules/amazon/routes.js from the uid in the request path (nothing stored). Same trust shape as scheduleCredential.
export const amazonCredential = (uid) => createHmac('sha256', secretFor(uid)).update('amazon:' + Number(uid)).digest('hex');

// "Connect a computer" (lib/relay.js, docs/design/connect-computer.md): the sandbox's dial credential (MAM_CONNECT_CREDENTIAL, for mam-connect),
// recomputed from the request, nothing stored; same trust shape as mailCredential. A machine's agent token lives in lib/connect.js.
export const connectCredential = (uid) => createHmac('sha256', secretFor(uid)).update('connect:' + Number(uid)).digest('hex');

// The chatd base URL: MAM_CHATD_URL (dev/tests) else the member's RUNNING container address on MAM_CHATD_PORT (7682).
// Throws Error('Your workspace is not running.') when there is none. fresh bypasses the describe cache.
export async function chatdBase(uid, fresh = false) {
  if (process.env.MAM_CHATD_URL) return process.env.MAM_CHATD_URL.replace(/\/+$/, '');
  const t = await describe(uid, fresh);
  const ip = t?.status === 'RUNNING' ? t.address : '';
  if (!ip) throw new Error('Your workspace is not running.');
  return `http://${ip}:${Number(process.env.MAM_CHATD_PORT) > 0 ? Number(process.env.MAM_CHATD_PORT) : 7682}`;
}
