// feedback.js (mail-ses): Amazon SNS -> our bounce/complaint feedback loop for member mail (docs/design/tooling.md T5). SES publishes the members
// configuration set's BOUNCE / COMPLAINT / REJECT events to an SNS topic, SNS POSTs them to routes.js (no session, no CSRF: the
// SIGNATURE is the authentication). Everything here is verified before anything is trusted or written:
//   1. verifySns(): SigningCertURL is https on sns.<region>.amazonaws.com (a pem), the cert is fetched once + cached, the canonical
//      string is rebuilt per the SNS docs, and the RSA signature is checked (SignatureVersion 1 = SHA1, 2 = SHA256).
//   2. TopicArn must equal MAM_MAIL_FEEDBACK_TOPIC: a valid signature alone proves only "some SNS topic said so", and anyone can
//      create a topic; with the variable unset the route refuses everything.
//   3. SubscriptionConfirmation: fetch SubscribeURL (https, sns host) only after 1 and 2. Notification: apply the SES event.
// A permanent bounce or a complaint on a member's mail: revoke an explicit tool_mail grant, set the user_kv marker `mail_blocked` (the
// policy treats it as cap 0 until an admin clears it) and add a tool_events row {tool:'mail', meta:{feedback}} (not counted as a send).
import { createVerify } from 'node:crypto';
import { get, getUserKv, setUserKv, delUserKv } from '../../lib/db.js';
import { revokePerm } from '../../lib/perms.js';
import { recordEvent } from '../../lib/toolevents.js';

const SNS_HOST = /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/;
const FIELDS = {
  Notification: ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'], // Subject only when present
  SubscriptionConfirmation: ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'],
  UnsubscribeConfirmation: ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'],
};
const ALGO = { 1: 'RSA-SHA1', 2: 'RSA-SHA256' };

// An https URL on an SNS host (certificates and SubscribeURL), else null. Anything else could point the server at an internal address.
export function snsUrl(u, pem = false) {
  let x;
  try { x = new URL(String(u)); } catch { return null; }
  if (x.protocol !== 'https:' || !SNS_HOST.test(x.hostname) || x.port || x.username || x.password) return null;
  if (pem && !/\.pem$/.test(x.pathname)) return null;
  return x;
}

// The string SNS signed: "Key\nValue\n" for each present field, in the documented (alphabetical) order.
export const canonical = (msg) => (FIELDS[msg?.Type] || []).filter((k) => msg[k] !== undefined && msg[k] !== null).map((k) => `${k}\n${msg[k]}\n`).join('');

const certs = new Map(); // url -> PEM (a cert is valid for years; the cache is bounded by the https+host check above)
async function fetchCert(url, fetchImpl) {
  if (certs.has(url)) return certs.get(url);
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`certificate fetch HTTP ${r.status}`);
  const pem = await r.text();
  if (!/BEGIN CERTIFICATE/.test(pem) || pem.length > 20000) throw new Error('not a certificate');
  if (certs.size > 20) certs.clear();
  certs.set(url, pem);
  return pem;
}

// -> true / false; never throws (any fetch / parse failure is "not verified").
export async function verifySns(msg, { fetchImpl = fetch } = {}) {
  try {
    if (!msg || typeof msg !== 'object' || !FIELDS[msg.Type] || typeof msg.Signature !== 'string') return false;
    const algo = ALGO[String(msg.SignatureVersion)];
    const u = snsUrl(msg.SigningCertURL, true);
    if (!algo || !u) return false;
    const v = createVerify(algo);
    v.update(canonical(msg), 'utf8');
    return v.verify(await fetchCert(u.href, fetchImpl), msg.Signature, 'base64');
  } catch { return false; }
}

// The member an SES event belongs to: the `mam_uid` message tag the gateway sets, else the Reply-To address (our members' verified emails).
export function memberOf(ev) {
  const tag = ev?.mail?.tags?.mam_uid;
  const t = Array.isArray(tag) ? tag[0] : tag;
  if (/^\d{1,12}$/.test(String(t ?? ''))) { const u = get('SELECT id FROM users WHERE id = :id', { id: Number(t) }); if (u) return u.id; }
  const rt = ev?.mail?.commonHeaders?.replyTo?.[0] ?? (ev?.mail?.headers || []).find((h) => /^reply-to$/i.test(h?.name))?.value;
  const addr = /<([^>]+)>/.exec(String(rt ?? ''))?.[1] ?? String(rt ?? '').trim();
  return (addr && get('SELECT id FROM users WHERE email = :e', { e: addr })?.id) || null;
}

// Apply one SES event (already authenticated). Returns {action, uid?}: 'ignored' (not ours / transient / unknown member), 'blocked', 'logged'.
export function applyEvent(ev, now = Math.floor(Date.now() / 1000)) {
  const type = String(ev?.eventType || ev?.notificationType || '').toLowerCase();
  const kind = type === 'bounce' ? (ev.bounce?.bounceType === 'Permanent' ? 'bounce' : null) : type === 'complaint' ? 'complaint' : type === 'reject' ? 'reject' : null;
  if (!kind) return { action: 'ignored' };
  const uid = memberOf(ev);
  if (!uid) return { action: 'ignored' };
  const rcpt = (type === 'bounce' ? ev.bounce?.bouncedRecipients : type === 'complaint' ? ev.complaint?.complainedRecipients : ev.mail?.destination || [])
    .map((r) => (typeof r === 'string' ? r : r?.emailAddress)).filter(Boolean).length;
  const detail = String(ev.bounce?.bounceSubType || ev.complaint?.complaintFeedbackType || ev.reject?.reason || '').slice(0, 60);
  recordEvent(uid, 'mail', { feedback: kind, detail, recipients: rcpt, messageId: String(ev.mail?.messageId || '').slice(0, 80) }, now);
  if (kind === 'reject') return { action: 'logged', uid };
  const revoked = revokePerm(uid, 'tool_mail');
  if (!getUserKv(uid, 'mail_blocked')) setUserKv(uid, 'mail_blocked', { at: now, feedback: kind, detail });
  return { action: 'blocked', uid, revoked };
}

// The whole route body: -> {status, body}. Nothing is written unless the signature AND the topic check out.
export async function handleFeedback(msg, { topic = process.env.MAM_MAIL_FEEDBACK_TOPIC || '', fetchImpl = fetch, now } = {}) {
  if (!topic) return { status: 404, body: { ok: false, error: 'feedback is not configured' } };
  if (!(await verifySns(msg, { fetchImpl }))) return { status: 403, body: { ok: false, error: 'bad signature' } };
  if (msg.TopicArn !== topic) return { status: 403, body: { ok: false, error: 'unexpected topic' } };
  if (msg.Type === 'SubscriptionConfirmation') {
    const u = snsUrl(msg.SubscribeURL);
    if (!u) return { status: 400, body: { ok: false, error: 'bad SubscribeURL' } };
    try {
      const r = await fetchImpl(u.href, { signal: AbortSignal.timeout(5000) });
      return r.ok ? { status: 200, body: { ok: true, confirmed: true } } : { status: 502, body: { ok: false, error: `confirm HTTP ${r.status}` } };
    } catch { return { status: 502, body: { ok: false, error: 'confirm failed' } }; }
  }
  if (msg.Type !== 'Notification') return { status: 200, body: { ok: true, ignored: msg.Type } };
  let ev;
  try { ev = JSON.parse(msg.Message); } catch { return { status: 200, body: { ok: true, ignored: 'message is not JSON' } }; } // 2xx: SNS must not retry garbage
  return { status: 200, body: { ok: true, ...applyEvent(ev, now) } };
}

// The admin clear: drops the marker (the member's tool_mail grant, if any, was revoked and stays revoked: grant it again if wanted).
export const mailBlockedOf = (uid) => getUserKv(uid, 'mail_blocked', null);
export function setMailBlocked(uid, on, now = Math.floor(Date.now() / 1000)) {
  if (on) { if (!mailBlockedOf(uid)) setUserKv(uid, 'mail_blocked', { at: now, feedback: 'admin', detail: '' }); } else delUserKv(uid, 'mail_blocked');
}
