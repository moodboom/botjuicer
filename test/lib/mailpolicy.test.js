import '../helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HARD_RECIPIENTS, b64Bytes, capsFor, decide, mdToHtml, probationUntil, safeName } from '../../server/lib/mailpolicy.js';

const LIM = { per_day: 50, recipients: 5, attach_mb: 10 };
const user = { email: 'ann@example.test', verified: true };
const base = (o = {}) => ({ body: { to: ['bob@example.org'], subject: 'Hi', text: 'Hello' }, enabled: true, user, caps: capsFor({ limits: LIM }), ...o });
const b64 = (n) => Buffer.alloc(n, 1).toString('base64');

test('decide: an accepted send carries To/Subject/Text, Reply-To = the member, no From and no raw headers', () => {
  const d = decide(base());
  assert.deepEqual(d, { ok: true, mail: { to: ['bob@example.org'], subject: 'Hi', text: 'Hello', replyTo: 'ann@example.test', attachments: [] }, meta: { to: 1, attachments: 0, bytes: 0, md: false } });
  assert.ok(!('from' in d.mail) && !('html' in d.mail));
  const m = decide(base({ body: { to: 'a@x.io, b@x.io,a@x.io', subject: 'S', text: 't', md: true, from: 'ceo@evil', headers: { X: 1 } } }));
  assert.deepEqual(m.mail.to, ['a@x.io', 'b@x.io']); // comma string accepted, deduped
  assert.ok(m.mail.html.startsWith('<div') && !('from' in m.mail) && !('headers' in m.mail));
});

test('decide: refusals carry a status + reason, in order: disabled, unverified, shape, caps', () => {
  const no = (o, status, re) => { const d = decide(base(o)); assert.equal(d.ok, false); assert.equal(d.status, status, JSON.stringify(d)); assert.match(d.reason, re); };
  no({ enabled: false }, 403, /not enabled/);
  no({ user: { email: 'a@b.c', verified: false } }, 403, /verify/);
  no({ body: null }, 400, /JSON object/);
  no({ body: { subject: 's', text: 't' } }, 400, /recipient/);
  no({ body: { to: ['not-an-address'], subject: 's', text: 't' } }, 400, /not an email/);
  no({ body: { to: ['a@b.co\nBcc: x@y.zz'], subject: 's', text: 't' } }, 400, /not an email/);
  no({ body: { to: ['a@b.co'], subject: 'a\nBcc: x', text: 't' } }, 400, /one line/);
  no({ body: { to: ['a@b.co'], subject: 's', text: ' ' } }, 400, /text is required/);
  no({ body: { to: ['a@b.co'], subject: 's', text: 't', html: '<b>x</b>' } }, 400, /html is not accepted/);
  no({ body: { to: ['a@b.co'], subject: 's', text: 't', attachments: 'x' } }, 400, /list/);
  no({ body: { to: ['a@b.co'], subject: 's', text: 'x'.repeat(200 * 1024 + 1) } }, 413, /text/);
});

test('decide: caps - recipients, per_day, site cap, attachment size and types', () => {
  const six = Array.from({ length: 6 }, (_, i) => `r${i}@x.io`);
  let d = decide(base({ body: { to: six, subject: 's', text: 't' } }));
  assert.deepEqual([d.status, /at most 5/.test(d.reason)], [422, true]);
  assert.equal(decide(base({ sentToday: 49 })).ok, true);
  d = decide(base({ sentToday: 50 }));
  assert.deepEqual([d.status, /per_day: you have used your 50/.test(d.reason)], [429, true]);
  d = decide(base({ siteToday: 100, siteCap: 100 }));
  assert.deepEqual([d.status, /service-wide/.test(d.reason)], [429, true]);
  assert.equal(decide(base({ siteToday: 99, siteCap: 100 })).ok, true);
  assert.equal(decide(base({ siteToday: 9999, siteCap: 0 })).ok, true); // 0 = no site cap
  const att = (name, n) => ({ to: ['a@b.co'], subject: 's', text: 't', attachments: [{ name, content_b64: b64(n) }] });
  d = decide(base({ body: att('r.pdf', 3000) }));
  assert.deepEqual([d.ok, d.mail.attachments[0].filename, d.meta.bytes], [true, 'r.pdf', 3000]);
  d = decide(base({ body: att('big.pdf', 10 * 1048576 + 1) }));
  assert.deepEqual([d.status, /at most 10 MB/.test(d.reason)], [413, true]);
  assert.equal(decide(base({ body: att('ok.png', 10 * 1048576) })).ok, true);
  for (const bad of ['evil.exe', 'x.html', 'x.svg', 'x.zip', 'noext', '.pdf', 'a.sh']) assert.equal(decide(base({ body: att(bad, 10) })).status, 415, bad);
  assert.equal(decide(base({ body: { to: ['a@b.co'], subject: 's', text: 't', attachments: [{ name: 'a.txt', content_b64: '!!!' }] } })).status, 400);
  assert.equal(decide(base({ body: att('../../etc/pass.txt', 4) })).mail.attachments[0].filename, 'pass.txt');
});

test('capsFor with a tier: the tier fields win, 0 = no limit (recipients keep the ceiling), a null mailPerDay falls back to the registry', () => {
  const t = (o) => ({ mailPerDay: null, mailRecipients: 5, mailAttach: 10 * 1048576, ...o });
  assert.deepEqual(capsFor({ limits: LIM, tier: t({}) }), LIM); // low, once granted: registry per_day, tier recipients + attach
  assert.deepEqual(capsFor({ limits: LIM, tier: t({ mailPerDay: 500, mailRecipients: 20, mailAttach: 25 * 1048576 }) }), { per_day: 500, recipients: 20, attach_mb: 25 });
  assert.deepEqual(capsFor({ limits: LIM, tier: t({ mailPerDay: 0, mailRecipients: 0, mailAttach: 0 }) }), { per_day: Infinity, recipients: HARD_RECIPIENTS, attach_mb: Infinity });
  assert.equal(capsFor({ limits: LIM, tier: t({ mailRecipients: 5000 }) }).recipients, HARD_RECIPIENTS);
  assert.equal(capsFor({ limits: LIM, tier: t({ mailPerDay: 500 }), testPerDay: 1 }).per_day, 1);
  assert.equal(capsFor({ limits: LIM, tier: t({ mailPerDay: 3 }), unlimited: true }).per_day, Infinity);
});

test('capsFor: registry limits; unlimited_tools lifts them (recipients keep a sanity ceiling); the test override lowers per_day only', () => {
  assert.deepEqual(capsFor({ limits: LIM }), LIM);
  assert.deepEqual(capsFor({ limits: LIM, unlimited: true }), { per_day: Infinity, recipients: HARD_RECIPIENTS, attach_mb: Infinity });
  assert.deepEqual(capsFor({ limits: LIM, testPerDay: 1 }), { ...LIM, per_day: 1 });
  assert.deepEqual(capsFor({ limits: LIM, unlimited: true, testPerDay: 1 }).per_day, Infinity);
  assert.equal(capsFor({ limits: { ...LIM, per_day: 0 } }).per_day, 0); // zero cap: tool present, nothing allowed
  assert.equal(decide(base({ caps: capsFor({ limits: { ...LIM, per_day: 0 } }) })).status, 429);
  assert.equal(decide(base({ caps: capsFor({ limits: LIM, unlimited: true }), sentToday: 1e6 })).ok, true);
});

test('mdToHtml: paragraphs, lists, bold/em/code, headings, quotes, links; all input is escaped (no user HTML survives)', () => {
  const h = mdToHtml('## Title\n\nHello **bold** and *em* and `code` see https://a.io/x.\n\n1. one\n2. two\n\n- a\n- b\n\n> quoted');
  for (const re of [/<h3 [^>]*>Title<\/h3>/, /<b>bold<\/b>/, /<i>em<\/i>/, /<code [^>]*>code<\/code>/, /<a href="https:\/\/a\.io\/x"/, /<ol start="1"/, /<ul /, /<blockquote /]) assert.match(h, re);
  const x = mdToHtml('<script>alert(1)</script> <img src=x onerror=1> [l](javascript:alert(1)) https://e.com/"onmouseover="alert(1)');
  assert.ok(!/<script|<img/.test(x));
  assert.ok(!/href="[^"]*"[^>]*onmouseover/.test(x) && !/ onmouseover="/.test(x));
  assert.match(x, /&lt;script&gt;/);
});

test('safeName / b64Bytes', () => {
  assert.deepEqual([safeName('a b/c\\d..e f.pdf'), safeName('..hidden'), safeName(null)], ['d..e f.pdf', 'hidden', '']);
  assert.deepEqual([b64Bytes('QQ=='), b64Bytes('QUI='), b64Bytes('QUJD')], [1, 2, 3]);
});

test('probationUntil: younger than N days = the end date; an explicit grant, unlimited_tools, 0 days or an old account = none', () => {
  const now = 10 * 86400;
  assert.equal(probationUntil({ createdAt: now - 86400, days: 7, now }), now - 86400 + 7 * 86400);
  assert.equal(probationUntil({ createdAt: now - 86400, now }), now + 6 * 86400, 'default is 7 days');
  assert.equal(probationUntil({ createdAt: now - 8 * 86400, days: 7, now }), 0);
  assert.equal(probationUntil({ createdAt: now - 86400, days: 0, now }), 0);
  assert.equal(probationUntil({ createdAt: now - 86400, days: 7, now, granted: true }), 0);
  assert.equal(probationUntil({ createdAt: now - 86400, days: 7, now, unlimited: true }), 0);
});

test('decide: probation refuses with per_day 0 and the end date; a block marker refuses first and names the cause', () => {
  const p = decide(base({ probation: Date.UTC(2026, 10, 13) / 1000 }));
  assert.deepEqual([p.ok, p.status], [false, 429]);
  assert.match(p.reason, /per_day: 0.*probation until 2026-11-13/);
  const bad = decide(base({ body: null, probation: 1 })); // shape errors still come first
  assert.equal(bad.status, 400);
  const b = decide(base({ blocked: { at: Date.UTC(2026, 10, 6) / 1000, feedback: 'complaint' } }));
  assert.deepEqual([b.ok, b.status], [false, 403]);
  assert.match(b.reason, /spam complaint.*2026-11-06.*clear/);
  assert.equal(decide(base({ probation: 0, blocked: null })).ok, true);
});

test('decide: on a backend that is adminOnly only an admin may send; tier, grant and unlimited_tools do not matter', () => {
  for (const o of [{}, { enabled: true, caps: capsFor({ unlimited: true }) }, { caps: capsFor({ limits: LIM, tier: { mailPerDay: 0, mailRecipients: 0, mailAttach: 0 } }) }]) {
    const d = decide(base({ ...o, adminOnly: true, admin: false }));
    assert.deepEqual([d.ok, d.status], [false, 403]);
    assert.match(d.reason, /the mail tool is not enabled for your account/);
  }
  assert.equal(decide(base({ adminOnly: true, admin: true })).ok, true);
  assert.equal(decide(base({ adminOnly: true, admin: true, enabled: false })).ok, false, 'an admin still needs the tool on');
  assert.equal(decide(base({ adminOnly: false, admin: false })).ok, true, 'unchanged on any other backend');
  assert.equal(decide(base()).ok, true, 'unchanged with nothing said');
 
});

test('mdToHtml: a "---" block is a rule and a pipe table is a real table (cells escaped and inline-formatted); pipes in prose stay prose', async () => {
  const { mdToHtml } = await import('../../server/lib/mailpolicy.js');
  const h = mdToHtml('## Site\n\nintro\n\n| Name | Email |\n|---|---|\n| **Ann** | a@x.test |\n| <b>Bo</b> | b@x.test |\n\n---\n\na | b is not a table');
  assert.match(h, /<hr style=/);
  assert.match(h, /<table style=[^>]*><thead><tr><th [^>]*>Name<\/th><th [^>]*>Email<\/th><\/tr><\/thead><tbody><tr><td [^>]*><b>Ann<\/b><\/td><td [^>]*>a@x\.test<\/td><\/tr><tr><td [^>]*>&lt;b&gt;Bo&lt;\/b&gt;<\/td>/);
  assert.match(h, /max-width:1100px/);
  assert.match(h, /<p [^>]*>a \| b is not a table<\/p>/);
  assert.match(mdToHtml('plain'), /max-width:680px/);
});
