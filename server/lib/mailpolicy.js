// mailpolicy.js: the mail gateway's policy, PURE (docs/design/tooling.md section 4; server/mailgw.js does the I/O). `decide()` turns one
// request + the facts about the member into either a refusal {ok:false, status, reason} or the message to hand to a backend
// {ok:true, mail, meta}. From is never in the result (the backend config fixes it); Reply-To is the member's verified address; the
// body is text plus the light markdown rendering below, never user-supplied HTML.

// Attachment types the gateway will carry (by extension, lower case): documents, plain data, common images. No archives, no
// executables, no html/svg (script carriers), no office macro formats.
export const SAFE_EXT = new Set(['pdf', 'txt', 'md', 'csv', 'json', 'log', 'ics', 'png', 'jpg', 'jpeg', 'gif', 'webp']);
export const MAX_SUBJECT = 200;
export const MAX_TEXT = 200 * 1024;
export const HARD_RECIPIENTS = 100; // even unlimited_tools: a sanity ceiling, not a product limit
const ADDR = /^[^\s@<>(),;:"\\[\]]+@[^\s@<>(),;:"\\[\]]+\.[^\s@<>(),;:"\\[\]]+$/;

const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// Light markdown -> styled HTML (ported from an older command-line mail tool's --md): paragraphs split on blank lines; "1. " and "- "/"* " lists;
// **bold**, *em*, `code`; "#".."###" headings; "> " quotes; "---" rules; pipe tables; bare http(s) URLs linked. EVERYTHING is escaped first (quotes too, so a URL
// cannot leave its href attribute), so the only tags in the output are the ones written here.
export function mdToHtml(text) {
  const inline = (t) => esc(t)
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/(^|[\s(])\*(?!\s)(.+?)\*(?=[\s.,;:!?)]|$)/g, '$1<i>$2</i>')
    .replace(/`([^`]+)`/g, '<code style="font-family:Menlo,Consolas,monospace;font-size:13px;background:#f3f3f3;padding:1px 4px;border-radius:3px">$1</code>')
    .replace(/(https?:\/\/(?:(?!&quot;|&#39;)[^\s<])*[^\s<.,;:!?)])/g, '<a href="$1" style="color:#1a5fb4">$1</a>');
  const P = 'margin:0 0 14px 0';
  const blocks = String(text).replace(/\r\n/g, '\n').trim().split(/\n\s*\n/);
  let wide = false; // a table needs more room than prose
  const out = blocks.map((b) => {
    const lines = b.split('\n');
    if (lines.every((l) => /^\s*\d+[.)]\s+/.test(l))) {
      return `<ol start="${Number(lines[0].match(/\d+/)[0])}" style="${P};padding-left:24px">` + lines.map((l) => `<li style="margin:0 0 6px 0">${inline(l.replace(/^\s*\d+[.)]\s+/, ''))}</li>`).join('') + '</ol>';
    }
    if (lines.every((l) => /^\s*[-*]\s+/.test(l))) return `<ul style="${P};padding-left:24px">` + lines.map((l) => `<li style="margin:0 0 6px 0">${inline(l.replace(/^\s*[-*]\s+/, ''))}</li>`).join('') + '</ul>';
    if (lines.every((l) => /^\s*>\s?/.test(l))) return `<blockquote style="${P};padding:2px 0 2px 12px;border-left:3px solid #ccc;color:#555">${lines.map((l) => inline(l.replace(/^\s*>\s?/, ''))).join('<br>')}</blockquote>`;
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(b)) return '<hr style="border:0;border-top:1px solid #ccc;margin:22px 0">';
    // a pipe table: | head | head | then |---|---| then rows (2026-11-29: the site watch's member table arrived as ASCII pipes)
    if (lines.length >= 2 && lines.every((l) => /^\s*\|.*\|\s*$/.test(l)) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[1])) {
      wide = true;
      const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim()));
      const TD = 'border:1px solid #d0d0d0;padding:6px 9px;text-align:left;vertical-align:top';
      return `<table style="${P};border-collapse:collapse;font-size:13px;line-height:1.4"><thead><tr>` + cells(lines[0]).map((c) => `<th style="${TD};background:#f1f1f1;font-weight:600">${c}</th>`).join('') + '</tr></thead><tbody>'
        + lines.slice(2).map((l) => '<tr>' + cells(l).map((c) => `<td style="${TD}">${c}</td>`).join('') + '</tr>').join('') + '</tbody></table>';
    }
    const h = b.match(/^(#{1,3})\s+(.*)$/);
    if (h) return `<h${h[1].length + 1} style="margin:18px 0 8px 0;font-size:${h[1].length === 1 ? 20 : 17}px;font-weight:600">${inline(h[2])}</h${h[1].length + 1}>`;
    return `<p style="${P}">${lines.map(inline).join('<br>')}</p>`;
  });
  return `<div style="font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#222;max-width:${wide ? 1100 : 680}px">${out.join('')}</div>`;
}

// An attachment file name made safe for a header: base name only, [\w. -] only, <= 100 chars; '' when nothing is left.
export const safeName = (n) => String(n ?? '').split(/[\\/]/).pop().replace(/[^\w. -]/g, '_').replace(/^\.+/, '').slice(0, 100).trim();
// The decoded size of a base64 string without decoding it.
export const b64Bytes = (s) => Math.floor((s.length * 3) / 4) - (s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0);
const refuse = (status, reason) => ({ ok: false, status, reason });

// Probation (2026-11-06): an account younger than MAM_MAIL_PROBATION_DAYS (default 7) has per_day 0 unless the member holds an explicit
// tool_mail grant (the admin vouched) or unlimited_tools. -> epoch s when probation ends, 0 when not on probation. PURE.
export const PROBATION_DAYS = 7;
export function probationUntil({ createdAt = 0, days = PROBATION_DAYS, now = Math.floor(Date.now() / 1000), granted = false, unlimited = false }) {
  if (granted || unlimited || !(days > 0)) return 0;
  const end = Number(createdAt) + Math.round(days * 86400);
  return end > now ? end : 0;
}
const ymd = (s) => new Date(s * 1000).toISOString().slice(0, 10);

// The effective caps: the member's TIER fields (`tier` = tierOf(uid): mailPerDay, mailRecipients, mailAttach bytes; 0 = no limit, recipients keep the
// HARD ceiling), the registry limits for what the tier names none of (a null mailPerDay: low once tool_mail is granted, or no tier given), the
// test override (MAM_MAIL_TEST_PER_DAY, staging acceptance only), or none for unlimited_tools.
export function capsFor({ limits = {}, tier = null, unlimited = false, testPerDay = 0 }) {
  if (unlimited) return { per_day: Infinity, recipients: HARD_RECIPIENTS, attach_mb: Infinity };
  const c = { per_day: limits.per_day ?? 0, recipients: limits.recipients ?? 0, attach_mb: limits.attach_mb ?? 0 };
  if (tier) {
    if (tier.mailPerDay === 0) c.per_day = Infinity; else if (tier.mailPerDay > 0) c.per_day = tier.mailPerDay;
    if (tier.mailRecipients === 0) c.recipients = HARD_RECIPIENTS; else if (tier.mailRecipients > 0) c.recipients = Math.min(tier.mailRecipients, HARD_RECIPIENTS);
    if (tier.mailAttach === 0) c.attach_mb = Infinity; else if (tier.mailAttach > 0) c.attach_mb = tier.mailAttach / 1048576;
  }
  if (testPerDay > 0) c.per_day = testPerDay;
  return c;
}

// One request. in = {
//   body       the parsed JSON {to, subject, text, md?, attachments?}
//   enabled    tool_mail is effective for this uid right now (lib/tools.js: tier default or grant, minus the kill switch)
//   user       { email, verified } the member (Reply-To = email; an unverified member cannot send)
//   caps       from capsFor()
//   sentToday  this member's accepted sends since 00:00 UTC (tool_events)
//   blocked    the user_kv marker `mail_blocked` ({at, feedback}) set by a bounce/complaint or an admin: cap 0 until an admin clears it
//   probation  probationUntil() for this member (0 = none)
//   siteToday  every member's accepted sends since 00:00 UTC; siteCap = MAM_MAIL_DAY_CAP (0 = no site cap)
// }
//   adminOnly  the gateway backend says so (a backend on an account that is not the site's own sending identity): a member without the
//              `admin` permission is then refused as "not enabled" whatever the tier, tool_mail grant or unlimited_tools says.
//              admin = the member holds the `admin` permission.
export const mailEnabled = ({ enabled, adminOnly = false, admin = false }) => !!enabled && (!adminOnly || !!admin);
export function decide({ body, enabled, user, caps, sentToday = 0, siteToday = 0, siteCap = 0, blocked = null, probation = 0, adminOnly = false, admin = false }) {
  if (!mailEnabled({ enabled, adminOnly, admin })) return refuse(403, 'the mail tool is not enabled for your account (ask the admin for the tool_mail permission)');
  if (blocked) return refuse(403, `mail is suspended on your account after a ${blocked.feedback === 'complaint' ? 'spam complaint' : blocked.feedback === 'bounce' ? 'hard bounce' : 'review'} (${ymd(blocked.at)}); ask the admin to clear it`);
  if (!user?.verified || !user.email) return refuse(403, 'verify your email address first');
  if (!body || typeof body !== 'object' || Array.isArray(body)) return refuse(400, 'the body must be a JSON object');
  const to = [...new Set((Array.isArray(body.to) ? body.to : typeof body.to === 'string' ? body.to.split(',') : []).map((a) => String(a).trim()).filter(Boolean))];
  if (!to.length) return refuse(400, 'to: at least one recipient is required');
  const badAddr = to.find((a) => a.length > 254 || !ADDR.test(a));
  if (badAddr) return refuse(400, `to: not an email address: ${badAddr.slice(0, 60)}`);
  if (typeof body.subject !== 'string' || !body.subject.trim()) return refuse(400, 'subject is required');
  if (/[\r\n\0]/.test(body.subject) || body.subject.length > MAX_SUBJECT) return refuse(400, `subject: one line, at most ${MAX_SUBJECT} characters`);
  if (typeof body.text !== 'string' || !body.text.trim()) return refuse(400, 'text is required');
  if (body.text.length > MAX_TEXT) return refuse(413, `text: at most ${MAX_TEXT / 1024} KB`);
  if (body.html !== undefined) return refuse(400, 'html is not accepted (send text, optionally with md:true)');
  const atts = body.attachments ?? [];
  if (!Array.isArray(atts)) return refuse(400, 'attachments must be a list');
  // caps, cheapest first. Refusals say which cap and its value so the member's Claude can explain it.
  if (to.length > caps.recipients) return refuse(422, `recipients: at most ${caps.recipients} per message (you sent ${to.length})`);
  let bytes = 0;
  const attachments = [];
  for (const a of atts) {
    const name = safeName(a?.name);
    const ext = (name.split('.').pop() || '').toLowerCase();
    if (!name || !SAFE_EXT.has(ext) || !name.includes('.')) return refuse(415, `attachment ${name || '(no name)'}: type not allowed (allowed: ${[...SAFE_EXT].join(', ')})`);
    if (typeof a.content_b64 !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(a.content_b64) || a.content_b64.length % 4) return refuse(400, `attachment ${name}: content_b64 is not base64`);
    bytes += b64Bytes(a.content_b64);
    attachments.push({ filename: name, content: a.content_b64, encoding: 'base64' });
  }
  if (bytes > caps.attach_mb * 1024 * 1024) return refuse(413, `attachments: at most ${caps.attach_mb} MB in total (you sent ${(bytes / 1048576).toFixed(1)} MB)`);
  if (probation) return refuse(429, `per_day: 0 while your account is on mail probation until ${ymd(probation)} (new accounts cannot send for the first days; the admin can lift it)`);
  if (sentToday >= caps.per_day) return refuse(429, `per_day: you have used your ${caps.per_day} messages for today (resets at 00:00 UTC)`);
  if (siteCap > 0 && siteToday >= siteCap) return refuse(429, 'the service-wide daily mail limit is reached; try again tomorrow');
  const mail = { to, subject: body.subject.trim(), text: body.text, replyTo: user.email, attachments };
  if (body.md === true) mail.html = mdToHtml(body.text); // text stays as the plain-text alternative
  return { ok: true, mail, meta: { to: to.length, attachments: attachments.length, bytes, md: body.md === true } };
}
