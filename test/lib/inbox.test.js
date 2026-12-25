// sandbox/bin/mam-inbox (docs/design/email.md) against a minimal in-process fake IMAP server: setup login, read-only access, attachments, drafts.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../../sandbox/bin/mam-inbox', import.meta.url));
const PW = 'pw-good-123';
const CRLF = (s) => s.replace(/\r?\n/g, '\r\n');
const ATT = 'hello attachment';
const MSGS = [
  { uid: 1, flags: '\\Seen', raw: CRLF(`Date: Mon, 01 Jun 2026 10:00:00 +0000
From: Alice <alice@example.com>
To: me@example.com
Subject: Hello
Message-ID: <m1@example.com>
Content-Type: text/plain; charset=utf-8

Plain hello body.
`) },
  { uid: 2, flags: '', raw: CRLF(`Date: Tue, 02 Jun 2026 11:30:00 +0000
From: Bob <bob@example.com>
To: me@example.com
Cc: carol@example.com
Subject: Report
Message-ID: <m2@example.com>
References: <m0@example.com>
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="BB"

--BB
Content-Type: text/plain; charset=utf-8

Report body text.
--BB
Content-Type: text/plain; name="note.txt"
Content-Disposition: attachment; filename="note.txt"
Content-Transfer-Encoding: base64

${Buffer.from(ATT).toString('base64')}
--BB--
`) },
  { uid: 3, flags: '\\Seen', raw: CRLF(`Date: Wed, 03 Jun 2026 12:00:00 +0000
From: Dora <dora@example.com>
To: me@example.com
Subject: =?UTF-8?B?${Buffer.from('Café ☕ menu').toString('base64')}?=
Message-ID: <m3@example.com>
Content-Type: text/html; charset=utf-8

<html><head><style>p{color:red}</style></head><body><p>Hi <a href="https://example.com/x">there</a></p><script>bad()</script></body></html>
`) },
];

const DRAFT_BASE = [
  { uid: 11, flags: '\\Draft', raw: CRLF(`From: me@example.com
To: x@y.org
Subject: Marked draft
Message-ID: <abc@example.com>
X-Mam-Draft: 1

body
`) },
  { uid: 12, flags: '\\Draft', raw: CRLF(`From: Me <me@example.com>
To: x@y.org
Subject: Old draft
Message-ID: <1765000000.123.456@example.com>

body
`) },
  { uid: 13, flags: '\\Draft', raw: CRLF(`From: me@example.com
To: x@y.org
Subject: Mail program draft
Message-ID: <CAF+abc@mail.example.com>

body
`) },
];
let srv, port, cmds, appended, drafts, uidplus;
const tokens = (l) => [...l.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((m) => (m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2]));
function handle(sock) {
  let buf = Buffer.alloc(0), lit = null, sel = null;
  const store = () => (sel === 'Drafts' ? drafts : MSGS);
  const send = (s) => sock.write(s);
  const fetchResp = (m, i, line) => {
    let attrs = `UID ${m.uid} FLAGS (${m.flags}) RFC822.SIZE ${m.raw.length}`;
    const sep = m.raw.indexOf('\r\n\r\n');
    const head = m.raw.slice(0, sep + 4);
    const part = /BODY\.PEEK\[HEADER\.FIELDS/.test(line) ? ['BODY[HEADER.FIELDS (DATE FROM TO SUBJECT MESSAGE-ID)]', head]
      : /BODY\.PEEK\[HEADER\]/.test(line) ? ['BODY[HEADER]', head] : /BODY\.PEEK\[\]/.test(line) ? ['BODY[]', m.raw] : null;
    if (part) attrs += ` ${part[0]} {${Buffer.byteLength(part[1])}}\r\n${part[1]}`;
    send(`* ${i} FETCH (${attrs})\r\n`);
  };
  const run = (line) => {
    cmds.push(line);
    const t = tokens(line), tag = t[0], c = (t[1] || '').toUpperCase();
    if (c === 'CAPABILITY') send(`* CAPABILITY IMAP4rev1${uidplus ? ' UIDPLUS' : ''}\r\n${tag} OK done\r\n`);
    else if (c === 'LOGIN') send(t[2] === 'me@example.com' && t[3] === PW ? `${tag} OK logged in\r\n` : `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
    else if (c === 'LIST') send(`* LIST (\\HasNoChildren) "/" "INBOX"\r\n* LIST (\\HasNoChildren \\Drafts) "/" "Drafts"\r\n* LIST (\\Noselect) "/" "Hidden"\r\n${tag} OK done\r\n`);
    else if (c === 'SELECT' || c === 'EXAMINE') {
      if (!['INBOX', 'Drafts'].includes(t[2])) return send(`${tag} NO no such folder\r\n`);
      sel = t[2];
      send(`* ${store().length} EXISTS\r\n${tag} OK [${c === 'EXAMINE' ? 'READ-ONLY' : 'READ-WRITE'}] done\r\n`);
    } else if (c === 'UID' && (t[2] || '').toUpperCase() === 'SEARCH' && /DELETED/i.test(t[3] || '')) {
      send(`* SEARCH ${store().filter((m) => m.flags.includes('\\Deleted')).map((m) => m.uid).join(' ')}\r\n${tag} OK done\r\n`);
    } else if (c === 'UID' && (t[2] || '').toUpperCase() === 'STORE') {
      const m = store().find((x) => x.uid === Number(t[3]));
      if (m && /\\Deleted/.test(line)) m.flags += ' \\Deleted';
      send(`${tag} OK stored\r\n`);
    } else if (c === 'UID' && (t[2] || '').toUpperCase() === 'EXPUNGE') {
      const i = store().findIndex((x) => x.uid === Number(t[3]) && x.flags.includes('\\Deleted'));
      if (i >= 0) { store().splice(i, 1); send(`* ${i + 1} EXPUNGE\r\n`); }
      send(`${tag} OK expunged\r\n`);
    } else if (c === 'EXPUNGE') {
      for (let i = store().length - 1; i >= 0; i--) if (store()[i].flags.includes('\\Deleted')) { store().splice(i, 1); send(`* ${i + 1} EXPUNGE\r\n`); }
      send(`${tag} OK expunged\r\n`);
    } else if (c === 'UID' && (t[2] || '').toUpperCase() === 'SEARCH') {
      const un = /UNSEEN/i.test(line);
      send(`* SEARCH ${MSGS.filter((m) => !un || !m.flags).map((m) => m.uid).join(' ')}\r\n${tag} OK done\r\n`);
    } else if (c === 'UID' && (t[2] || '').toUpperCase() === 'FETCH') {
      const want = t[3].split(',').map(Number);
      store().forEach((m, i) => { if (want.includes(m.uid)) fetchResp(m, i + 1, line); });
      send(`${tag} OK done\r\n`);
    } else if (c === 'APPEND') {
      const n = Number(/\{(\d+)\+?\}$/.exec(line)[1]);
      lit = { need: n, tag, folder: t[2], flags: t[3] };
      send('+ go ahead\r\n');
    } else if (c === 'NOOP') send(`${tag} OK done\r\n`);
    else if (c === 'LOGOUT') { send(`* BYE bye\r\n${tag} OK done\r\n`); sock.end(); } else send(`${tag} BAD unknown\r\n`);
  };
  const pump = () => {
    for (;;) {
      if (lit && lit.need > 0) {
        if (buf.length < lit.need) return;
        appended.push({ folder: lit.folder, flags: lit.flags, text: buf.subarray(0, lit.need).toString('utf8') });
        buf = buf.subarray(lit.need);
        lit = { tag: lit.tag, need: 0 };
      }
      if (lit) {
        const e = buf.indexOf('\r\n');
        if (e < 0) return;
        buf = buf.subarray(e + 2);
        send(`${lit.tag} OK [APPENDUID 1 9] appended\r\n`);
        lit = null;
        continue;
      }
      const e = buf.indexOf('\r\n');
      if (e < 0) return;
      const line = buf.subarray(0, e).toString('utf8');
      buf = buf.subarray(e + 2);
      run(line);
    }
  };
  send('* OK IMAP4rev1 fake ready\r\n');
  sock.on('data', (d) => { buf = Buffer.concat([buf, d]); pump(); });
  sock.on('error', () => {});
}

before(async () => {
  srv = createServer(handle);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  port = srv.address().port;
});
after(() => srv.close());
beforeEach(() => { cmds = []; appended = []; drafts = structuredClone(DRAFT_BASE); uidplus = false; });

const mam = (args, { stdin = '', cwd, env } = {}) => new Promise((res) => {
  const ch = execFile('python3', [CLI, ...args], { cwd, env: { PATH: process.env.PATH, HOME: tmpdir(), ...env }, timeout: 40000 },
    (err, stdout, stderr) => res({ code: err ? err.code : 0, stdout, stderr }));
  ch.stdin.end(stdin);
});
const sandbox = () => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-'));
  mkdirSync(join(dir, 'proj'));
  return { dir, cwd: join(dir, 'proj'), cfg: join(dir, 'cfg', 'inbox.json'), env: { MAM_INBOX_CONFIG: join(dir, 'cfg', 'inbox.json') } };
};
const good = (o = {}) => JSON.stringify({ address: 'me@example.com', password: PW, host: '127.0.0.1', port, security: 'plain', ...o });
const account = async () => {
  const s = sandbox();
  const r = await mam(['setup', '--json-stdin'], { stdin: good(), env: s.env, cwd: s.cwd });
  assert.equal(r.code, 0, r.stderr);
  cmds = [];
  return s;
};

test('no account: status and folders exit 3', async () => {
  const s = sandbox();
  let r = await mam(['status'], { env: s.env });
  assert.deepEqual([r.code, /no mail account yet/.test(r.stderr)], [3, true]);
  r = await mam(['status', '--json'], { env: s.env });
  assert.deepEqual([r.code, JSON.parse(r.stdout)], [3, { ok: true, configured: false }]);
  assert.equal((await mam(['folders'], { env: s.env })).code, 3);
  assert.equal((await mam(['bogus'], { env: s.env })).code, 2);
});

test('setup --json-stdin: wrong password writes nothing; right one saves 0600 and the password never shows', async () => {
  const s = sandbox();
  let r = await mam(['setup', '--json-stdin'], { stdin: good({ password: 'wrong-pw-777' }), env: s.env });
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.stdout).ok, false);
  assert.match(r.stdout, /Invalid credentials/);
  assert.equal(existsSync(s.cfg), false);
  assert.ok(!(r.stdout + r.stderr).includes('wrong-pw-777'));
  r = await mam(['setup', '--json-stdin'], { stdin: good(), env: s.env });
  assert.deepEqual([r.code, JSON.parse(r.stdout)], [0, { ok: true, address: 'me@example.com', host: '127.0.0.1', via: '' }]);
  assert.equal(statSync(s.cfg).mode & 0o777, 0o600);
  assert.equal(statSync(join(s.dir, 'cfg')).mode & 0o777, 0o700);
  r = await mam(['status', '--json', '--check'], { env: s.env });
  const j = JSON.parse(r.stdout);
  assert.deepEqual([r.code, j.address, j.host, j.port, j.security, j.configured], [0, 'me@example.com', '127.0.0.1', port, 'plain', true]);
  assert.ok(!(r.stdout + r.stderr).includes(PW) && !('password' in j));
  r = await mam(['status'], { env: s.env });
  assert.ok(r.code === 0 && !r.stdout.includes(PW) && r.stdout.includes('127.0.0.1'));
  // the password-stdin path, and gmail-style spaces are not an issue for other hosts
  r = await mam(['setup', '--address', 'me@example.com', '--host', '127.0.0.1', '--port', String(port), '--security', 'plain', '--password-stdin'], { stdin: `${PW}\nignored\n`, env: s.env });
  assert.deepEqual([r.code, r.stdout.trim()], [0, 'mail account saved: me@example.com']);
});

test('setup refusals: proton, unknown domain, plain to a remote host, bad via', async () => {
  const s = sandbox();
  const t = (args) => mam(['setup', '--password-stdin', ...args], { stdin: 'xpass-1234\n', env: s.env });
  let r = await t(['--address', 'a@proton.me']);
  assert.deepEqual([r.code, /Proton needs Proton Bridge/.test(r.stderr)], [1, true]);
  r = await t(['--address', 'a@foo.example']);
  assert.deepEqual([r.code, /unknown mail server for foo\.example/.test(r.stderr)], [1, true]);
  r = await t(['--address', 'a@foo.example', '--host', 'mail.example.com', '--security', 'plain']);
  assert.deepEqual([r.code, /plain/.test(r.stderr)], [1, true]);
  r = await t(['--address', 'a@foo.example', '--host', '127.0.0.1', '--security', 'plain', '--via=-bad;x']);
  assert.deepEqual([r.code, /bad ssh name/.test(r.stderr)], [1, true]);
  r = await t(['--host', '127.0.0.1']);
  assert.equal(r.code, 2);
  assert.equal(existsSync(s.cfg), false);
});

test('folders, search, read: read-only on the wire', async () => {
  const s = await account();
  const o = { env: s.env, cwd: s.cwd };
  let r = await mam(['folders'], o);
  assert.deepEqual([r.code, r.stdout], [0, 'INBOX\nDrafts  [Drafts]\n']);
  r = await mam(['folders', '--json'], o);
  assert.deepEqual(JSON.parse(r.stdout).folders.map((f) => f.name), ['INBOX', 'Drafts']);
  r = await mam(['search', '--json'], o);
  let j = JSON.parse(r.stdout);
  assert.deepEqual([j.ok, j.folder, j.total, j.mails.map((m) => m.uid)], [true, 'INBOX', 3, [3, 2, 1]]);
  assert.deepEqual(j.mails.map((m) => m.seen), [true, false, true]);
  assert.equal(j.mails[0].subject, 'Café ☕ menu');
  assert.equal(j.mails[1].date, '2026-06-02 11:30');
  r = await mam(['search'], o);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^3 {2}2026-06-03 12:00 {2}Dora <dora@example\.com> {2}Café ☕ menu$/);
  assert.match(lines[1], /^\*2 {2}2026-06-02 11:30 {2}Bob/);
  j = JSON.parse((await mam(['search', '--unseen', '--json'], o)).stdout);
  assert.deepEqual(j.mails.map((m) => m.uid), [2]);
  j = JSON.parse((await mam(['search', '-n', '2', '--json', '--subject', 'e', '--since', '2026-01-01', '--before', '2027-01-01'], o)).stdout);
  assert.deepEqual([j.total, j.mails.length], [3, 2]);
  assert.ok(cmds.some((c) => /SEARCH.*SUBJECT "e" SINCE 1-Jan-2026 BEFORE 1-Jan-2027/.test(c)), cmds.join('|'));
  r = await mam(['read', '2'], o);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^From: Bob <bob@example\.com>\nTo: me@example\.com\nCc: carol@example\.com\nDate: .*\nSubject: Report\n\nReport body text\.\n\nAttachments:\n1 {2}note\.txt {2}text\/plain {2}16\n$/);
  j = JSON.parse((await mam(['read', '2', '--json'], o)).stdout);
  assert.deepEqual([j.uid, j.subject, j.message_id, j.attachments], [2, 'Report', '<m2@example.com>', [{ n: 1, name: 'note.txt', type: 'text/plain', size: 16 }]]);
  r = await mam(['read', '3'], o);
  assert.match(r.stdout, /Hi there \(https:\/\/example\.com\/x\)/);
  assert.ok(!/bad\(\)|color:red/.test(r.stdout));
  assert.match((await mam(['read', '3', '--html'], o)).stdout, /<script>bad\(\)<\/script>/);
  assert.match((await mam(['read', '1', '--raw'], o)).stdout, /^Date: Mon, 01 Jun 2026/);
  r = await mam(['read', '99'], o);
  assert.deepEqual([r.code, /no mail with UID 99 in INBOX/.test(r.stderr)], [1, true]);
  const all = cmds.join('\n');
  assert.match(all, /EXAMINE "INBOX"/);
  assert.ok(!/\bSELECT\b/i.test(all) && !/\bSTORE\b/i.test(all), all);
  assert.ok(!/BODY\[/.test(all) && !/RFC822(?!\.SIZE)/.test(all), all);
  assert.match(all, /BODY\.PEEK\[\]/);
});

test('save: attachments go under cwd/upload/mail, never overwrite, never leave the project', async () => {
  const s = await account();
  const o = { env: s.env, cwd: s.cwd };
  let r = await mam(['save', '2'], o);
  assert.deepEqual([r.code, r.stdout.trim()], [0, 'upload/mail/note.txt']);
  assert.equal(readFileSync(join(s.cwd, 'upload/mail/note.txt'), 'utf8'), ATT);
  r = await mam(['save', '2', '1'], o);
  assert.equal(r.stdout.trim(), 'upload/mail/note-1.txt');
  assert.equal(readFileSync(join(s.cwd, 'upload/mail/note.txt'), 'utf8'), ATT);
  r = await mam(['save', '2', '-d', 'docs/in', '--all'], o);
  assert.equal(r.stdout.trim(), 'docs/in/note.txt');
  for (const d of ['../x', join(s.dir, 'outside')]) {
    r = await mam(['save', '2', '-d', d], o);
    assert.deepEqual([r.code, /inside the current project only/.test(r.stderr)], [1, true]);
  }
  assert.equal(existsSync(join(s.dir, 'x')) || existsSync(join(s.dir, 'outside')), false);
  assert.equal((await mam(['save', '2', '5'], o)).code, 1);
});

test('draft: APPEND to the \\Drafts folder with \\Draft, reply headers, usage errors', async () => {
  const s = await account();
  writeFileSync(join(s.cwd, 'extra.txt'), 'attached text');
  const o = { env: s.env, cwd: s.cwd };
  let r = await mam(['draft', '--to', 'x@y.org', '--subject', 'Test mail', '-a', 'extra.txt', 'Hello body'], o);
  assert.deepEqual([r.code, r.stdout.trim(), r.stderr], [0, 'draft saved in Drafts (UID 9): Test mail (not sent)', '']);
  assert.equal(appended.length, 1);
  assert.deepEqual([appended[0].folder, appended[0].flags], ['Drafts', '(\\Draft)']);
  const t = appended[0].text;
  assert.match(t, /^From: me@example\.com$/m);
  assert.match(t, /^To: x@y\.org$/m);
  assert.match(t, /^Subject: Test mail$/m);
  assert.match(t, /^Message-ID: </m);
  assert.match(t, /^X-Mam-Draft: 1$/m);
  assert.match(t, /Hello body/);
  assert.match(t, /filename="extra\.txt"/);
  assert.ok(t.includes(Buffer.from('attached text').toString('base64')));
  r = await mam(['draft', '--reply', '2', 'Thanks!'], o);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^draft saved in Drafts \(UID 9\): Re: Report \(not sent\)/);
  const rt = appended[1].text;
  assert.match(rt, /^In-Reply-To: <m2@example\.com>$/m);
  assert.match(rt, /^References: <m0@example\.com> <m2@example\.com>$/m);
  assert.match(rt, /^Subject: Re: Report$/m);
  assert.match(rt, /^To: Bob <bob@example\.com>$/m);
  r = await mam(['draft', '--subject', 'x', 'body'], o);
  assert.equal(r.code, 2);
  r = await mam(['draft', '--to', 'a@b.c', 'body'], o);
  assert.equal(r.code, 2);
  assert.ok(!cmds.some((c) => /\bSTORE\b|\bSELECT\b/i.test(c)));
});

const wire = () => cmds.join('\n');

test('draft --delete: own drafts only; UID EXPUNGE with UIDPLUS, plain EXPUNGE without', async () => {
  const s = await account();
  const o = { env: s.env, cwd: s.cwd };
  uidplus = true;
  let r = await mam(['draft', '--delete', '11'], o);
  assert.deepEqual([r.code, r.stdout.trim(), r.stderr], [0, 'draft deleted from Drafts: Marked draft', '']);
  assert.match(wire(), /EXAMINE "Drafts"[\s\S]*SELECT "Drafts"[\s\S]*UID STORE 11 \+FLAGS\.SILENT \(\\Deleted\)[\s\S]*UID EXPUNGE 11/);
  assert.ok(!/ EXPUNGE\s*$/m.test(wire().replace(/UID EXPUNGE 11/, '')), wire());
  assert.deepEqual(drafts.map((d) => d.uid), [12, 13]);
  uidplus = false;
  cmds = [];
  r = await mam(['draft', '--delete', '12'], o); // legacy draft without the marker
  assert.deepEqual([r.code, r.stdout.trim()], [0, 'draft deleted from Drafts: Old draft']);
  assert.match(wire(), /UID SEARCH DELETED/);
  assert.match(wire(), /^\S+ EXPUNGE$/m);
  assert.ok(!/UID EXPUNGE/.test(wire()));
  assert.deepEqual(drafts.map((d) => d.uid), [13]);
});

test('draft --delete: other mails already marked deleted are left alone', async () => {
  const s = await account();
  drafts.find((d) => d.uid === 13).flags += ' \\Deleted';
  const r = await mam(['draft', '--delete', '11'], { env: s.env, cwd: s.cwd });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^draft marked deleted in Drafts \(the mail program removes it when it tidies the folder\): Marked draft/);
  assert.match(wire(), /UID STORE 11/);
  assert.ok(!/EXPUNGE/.test(wire()), wire());
  assert.deepEqual(drafts.map((d) => d.uid), [11, 12, 13]);
});

test('draft --delete: refuses foreign mail and unknown UIDs without a write', async () => {
  const s = await account();
  const o = { env: s.env, cwd: s.cwd };
  uidplus = true;
  let r = await mam(['draft', '--delete', '13'], o);
  assert.deepEqual([r.code, /UID 13 in Drafts is not a draft saved by mam-inbox/.test(r.stderr), r.stdout], [1, true, '']);
  r = await mam(['draft', '--delete', '99'], o);
  assert.deepEqual([r.code, /no mail with UID 99 in Drafts/.test(r.stderr)], [1, true]);
  assert.ok(!/\bSELECT\b|\bSTORE\b|EXPUNGE/i.test(wire()), wire());
  assert.equal(drafts.length, 3);
});

test('draft --delete: usage errors', async () => {
  const s = await account();
  const o = { env: s.env, cwd: s.cwd };
  for (const extra of [['--to', 'a@b.c'], ['--subject', 'x'], ['--reply', '2'], ['body text'], ['-a', 'f.txt']]) {
    const r = await mam(['draft', '--delete', '11', ...extra], o);
    assert.equal(r.code, 2, extra.join(' '));
  }
  assert.equal((await mam(['draft', '--delete', 'abc'], o)).code, 2);
  assert.equal((await mam(['draft', '--delete'], o)).code, 2);
  assert.equal(cmds.length, 0);
});

test('the source has no sending code', () => {
  const src = readFileSync(CLI, 'utf8');
  assert.ok(!src.includes('smtplib') && !src.includes('SMTP'));
});

test('forget removes the account', async () => {
  const s = await account();
  const r = await mam(['forget'], { env: s.env });
  assert.deepEqual([r.code, r.stdout.trim(), existsSync(s.cfg)], [0, 'mail account removed', false]);
  assert.equal((await mam(['status'], { env: s.env })).code, 3);
  assert.equal((await mam(['forget'], { env: s.env })).code, 0);
});

test('via: opens the ssh -L tunnel, reads through it, and stops ssh at exit', async () => {
  const s = sandbox();
  const ssh = join(s.dir, 'fakessh');
  const log = join(s.dir, 'ssh.log');
  writeFileSync(ssh, `#!/usr/bin/env node
const net = require('node:net'), fs = require('node:fs');
const a = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, args: a }));
const [, lport, host, port] = a[a.indexOf('-L') + 1].split(':');
net.createServer((c) => { const u = net.connect(Number(port), host); c.pipe(u); u.pipe(c); c.on('error', () => u.destroy()); u.on('error', () => c.destroy()); }).listen(Number(lport), '127.0.0.1');
`);
  chmodSync(ssh, 0o755);
  const env = { ...s.env, MAM_INBOX_SSH: ssh };
  let r = await mam(['setup', '--json-stdin'], { stdin: good({ via: 'testbox' }), env, cwd: s.cwd });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.equal(JSON.parse(r.stdout).via, 'testbox');
  r = await mam(['folders'], { env, cwd: s.cwd });
  assert.deepEqual([r.code, r.stdout.startsWith('INBOX')], [0, true]);
  const { pid, args } = JSON.parse(readFileSync(log, 'utf8'));
  assert.ok(args.includes('BatchMode=yes') && args.includes('-N') && args.at(-1) === 'testbox');
  assert.match(args[args.indexOf('-L') + 1], new RegExp(`^127\\.0\\.0\\.1:\\d+:127\\.0\\.0\\.1:${port}$`));
  let alive = true;
  for (let i = 0; i < 30 && alive; i++) {
    try { process.kill(pid, 0); await new Promise((x) => setTimeout(x, 100)); } catch { alive = false; }
  }
  assert.equal(alive, false, 'ssh must be terminated at exit');
  // a failing ssh surfaces its stderr
  writeFileSync(ssh, '#!/bin/sh\necho "no route to testbox" >&2\nexit 255\n');
  r = await mam(['folders'], { env, cwd: s.cwd });
  assert.deepEqual([r.code, /no route to testbox/.test(r.stderr)], [1, true]);
  rmSync(s.dir, { recursive: true, force: true });
});
