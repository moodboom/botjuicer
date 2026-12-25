import { FAKE_SECRET, fakeAgent, resetAgent, addUser, client, dir, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after, beforeEach, afterEach, mock } from 'node:test';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { startFakeDocker } from '../docker-fake.js';
const db = await freshDb();
const Pj = await import('../../server/lib/projects.js');
let app, m, adm, cm, cadm;
const fd = await startFakeDocker();
before(async () => {
  app = await makeApp(); m = await addUser(); adm = await addUser({ role: 'admin' });
  cm = client(app, await sessionFor(m)); cadm = client(app, await sessionFor(adm));
});
after(async () => { await app.close(); await fd.close(); });
const base = '/api/bp/v1';
// The member sandbox's fake agent (test/helpers.js fakeAgent): the bridge ops are POST /ops to it. reply(o) = what mam-ops prints next.
let ag;
const reply = (o) => { ag.set(typeof o === 'string' ? { opsRaw: o } : { ops: () => o, opsRaw: undefined }); };
// the /ops request the agent last saw as {op, args}; it never carries a host or an exec token, and the agent secret is what authenticated it
const sent = () => { const r = ag.opsCalls.at(-1); assert.equal(r.auth, 'Bearer ' + FAKE_SECRET); assert.ok(!('host' in r.args) && !('exec' in r.args)); return { op: r.op, args: r.args }; };
const callCount = () => ag.opsCalls.length;
const useFake = () => { ag.set({ ops: { claude_usage: { ok: true, five_hour: 0.4, seven_day: 0.2, windows: { '5h': { utilization: 0.4, reset: 4102444800 }, '7d': { utilization: 0.2, reset: 4102444800 } }, tiers: {} } } }); }; // a realistic usage reply; the default is {ok:true}
beforeEach(async () => { fd.reset(); (await import('../../server/lib/runtime/index.js')).resetCache(); process.env.MAM_RUNTIME = 'docker';
  for (const u of [m, adm]) fd.seed(`mam-sandbox-u${u.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' }); // each member's RUNNING sandbox + its exec agent
  ag = fakeAgent().install();
});
afterEach(() => { mock.restoreAll(); resetAgent(); });
const code = (r) => [r.status, r.body.code];

test('every claw/usage/transcribe route is 403 bp_feature_off for a member', async () => {
  const routes = 'GET:claw/sessions POST:claw/start GET:claw/sandbox POST:claw/sandbox/stop POST:claw/sandbox/sweep POST:claw/kill POST:claw/stop POST:claw/upload POST:claw/sync GET:claw/buffer GET:claw/health POST:transcribe GET:claude/usage POST:claw/heal GET:claw/model'.split(' ');
  for (const r of routes) {
    const [meth, path] = r.split(':');
    assert.deepEqual(code(await cm(meth, `${base}/${path}`, meth === 'POST' ? {} : undefined)), [403, 'bp_feature_off'], r);
  }
  assert.equal(callCount(), 0);
});

test('member-login mode: a member may start/poll ONLY their own sandbox; every other claw route and host stays 403', async () => {
  const keep = process.env.MAM_CHAT_AUTH;
  process.env.MAM_CHAT_AUTH = 'member';
  try {
    // start on the sandbox host passes the gate (no docker runtime here, so it fails further in - but not with bp_feature_off)
    const st = await cm('POST', `${base}/claw/start`, { project: 'claude-login', host: 'sandbox' });
    assert.notEqual(st.body.code, 'bp_feature_off');
    assert.notEqual((await cm('GET', `${base}/claw/sandbox`)).body.code, 'bp_feature_off');
    // any other host, are still 403
    assert.deepEqual(code(await cm('POST', `${base}/claw/start`, { project: 'p', host: 'hostX' })), [403, 'bp_feature_off']);
    // voice is open to a member here (metered by the daily audio budget): the gate passes, the empty body is refused further in
    assert.deepEqual(code(await cm('POST', `${base}/transcribe`, {})), [400, 'bp_tx_data']);
    // sessions, kill, usage and the sandbox stop pass the gate for the member's own sandbox (host absent or 'sandbox'): never bp_feature_off
    for (const r of ['GET:claw/sessions', 'POST:claw/kill', 'GET:claude/usage']) { // (sandbox/stop: claw-sandbox.test.js; it removes the container)
      const [meth, path] = r.split(':');
      assert.notEqual((await cm(meth, `${base}/${path}`, meth === 'POST' ? {} : undefined)).body.code, 'bp_feature_off', r);
      assert.notEqual((await cm(meth, `${base}/${path}${meth === 'GET' ? '?host=sandbox' : ''}`, meth === 'POST' ? { host: 'sandbox' } : undefined)).body.code, 'bp_feature_off', r + ' host=sandbox');
    }
    const calls0 = callCount(); // the own-sandbox calls above may reach the bridge; the refusals below must not
    // the sweep (every member's sandbox) stays admin-only
    assert.deepEqual(code(await cm('POST', `${base}/claw/sandbox/sweep`, {})), [403, 'bp_feature_off']);
    // another host is refused on every route that takes one
    for (const r of ['POST:claw/start', 'POST:claw/kill', 'POST:claw/stop', 'POST:claw/sync', 'POST:claw/upload', 'POST:claw/heal', 'POST:claw/sandbox/stop', 'POST:transcribe']) {
      const [meth, path] = r.split(':');
      if (path === 'transcribe') continue; // voice has its own gate (no host)
      assert.deepEqual(code(await cm(meth, `${base}/${path}`, { project: 'p', host: 'hostX' })), [403, 'bp_feature_off'], r);
    }
    for (const r of ['claw/buffer', 'claw/health', 'claw/sessions', 'claude/usage']) assert.deepEqual(code(await cm('GET', `${base}/${r}?host=hostX`)), [403, 'bp_feature_off'], r);
    assert.equal(callCount(), calls0);
    // ... while a member's OWN sandbox ops run: the bridge target is derived from THEIR uid (their sandbox, never request input)
    reply({ ok: true, output: 'synced' });
    assert.deepEqual((await cm('POST', `${base}/claw/sync`, { host: 'sandbox', project: 'a/b' })).body, { ok: true, output: 'synced' });
    assert.deepEqual(sent(), { op: 'claw_sync', args: { fullPath: 'a/b', projectDir: '/home/mam/projects/a/b' } });
    reply({ ok: true, text: 'pane' });
    assert.deepEqual((await cm('GET', `${base}/claw/buffer?host=sandbox&session=claude-a`)).body, { ok: true, text: 'pane' });
    assert.deepEqual(code(await cm('POST', `${base}/claw/stop`, { host: 'sandbox', session: 'bash' })), [400, 'bp_claw_session']);
    // their own sandbox only: stopped = 409, and no session = 403
    fd.containers.clear(); (await import('../../server/lib/runtime/index.js')).resetCache();
    assert.deepEqual(code(await cm('GET', `${base}/claw/buffer?host=sandbox&session=claude-a`)), [409, 'mam_exec_not_running']);
    assert.deepEqual((await app.inject({ method: 'GET', url: `${base}/claw/buffer?host=sandbox&session=claude-a` })).statusCode >= 400, true);
  } finally { if (keep === undefined) delete process.env.MAM_CHAT_AUTH; else process.env.MAM_CHAT_AUTH = keep; }
});

test('GET claw/sessions (page open) wakes a sweep-hibernated sandbox and lists its restored session', async () => {
  const db = await import('../../server/lib/db.js');
  fd.reset(); (await import('../../server/lib/runtime/index.js')).resetCache(); // the owner's container is gone (hibernated)
  const session = { name: 'claude-p-1', cwd: '/home/mam/projects/p', project: 'p' };
  db.setUserKv(adm.id, '_mam_sandbox_hibernated', { at: 5, idle_min: 30, sessions: ['claude-p-1'], session });
  const r = await cadm('GET', `${base}/claw/sessions`);
  assert.equal(r.status, 200);
  assert.equal(fd.calls(/POST \/containers\/create/).length, 1, 'ensure() recreated the container');
  assert.deepEqual(r.body, [{ name: 'claude-p-1', host: 'sandbox', cwd: '/home/mam/projects/p', project: 'p', label: 'p', harness: 'claude' }], 'the remembered session is listed at once');
  assert.equal(db.getUserKv(adm.id, '_mam_sandbox_hibernated', null), null);
  assert.deepEqual(db.getUserKv(adm.id, '_mam_sandbox_session', null), session);
  db.delUserKv(adm.id, '_mam_sandbox_session');
});

test('claw/authz (REST probe): admin ok, member 403 bp_claw_forbidden', async () => {
  assert.deepEqual((await cadm('GET', `${base}/claw/authz`)).body, { ok: true });
  assert.deepEqual(code(await cm('GET', `${base}/claw/authz`)), [403, 'bp_claw_forbidden']);
});

test('start: required fields, known host, charset', async () => {
  assert.deepEqual(code(await cadm('POST', `${base}/claw/start`, {})), [400, 'bp_claw_bad']);
  assert.deepEqual(code(await cadm('POST', `${base}/claw/start`, { project: 'p' })), [400, 'bp_claw_bad']);
  assert.deepEqual(code(await cadm('POST', `${base}/claw/start`, { project: 'p', host: 'nope' })), [400, 'bp_claw_host']);
  assert.deepEqual(code(await cadm('POST', `${base}/claw/start`, { project: 'bad project!', host: 'sandbox' })), [400, 'bp_claw_charset']);
  assert.deepEqual(code(await cadm('POST', `${base}/claw/start`, { project: '-lead', host: 'sandbox' })), [400, 'bp_claw_charset']);
});

test('stop / sync / model pass a validated payload to the bridge', async () => {
  reply({ ok: true });
  assert.deepEqual((await cadm('POST', `${base}/claw/stop`, { host: 'sandbox', session: 'claude-a-1' })).body, { ok: true });
  assert.deepEqual(sent(), { op: 'claw_stop', args: { session: 'claude-a-1' } });
  reply({ ok: true, output: 'synced' });
  assert.deepEqual((await cadm('POST', `${base}/claw/sync`, { host: 'sandbox', project: 'a//b' })).body, { ok: true, output: 'synced' });
  assert.deepEqual(sent(), { op: 'claw_sync', args: { fullPath: 'a/b', projectDir: '/home/mam/projects/a/b' } });
  await cadm('GET', `${base}/claw/model?host=sandbox&cwd=/x&session=claude-a`);
  assert.deepEqual(sent(), { op: 'claw_model', args: { cwd: '/x', session: 'claude-a' } });
});

test('input validation 400s: kill/stop/sync/heal/model', async () => {
  const k = (path, body, c) => cadm('POST', `${base}/${path}`, body).then((r) => assert.deepEqual(code(r), c, path + JSON.stringify(body)));
  await k('claw/kill', {}, [400, 'bp_claw_bad']);
  await k('claw/kill', { host: 'zzz', session: 'claude-a' }, [400, 'bp_claw_host']);
  await k('claw/kill', { host: 'sandbox', session: 'bash' }, [400, 'bp_claw_session']);
  await k('claw/kill', { host: 'sandbox', session: 'claude-a;rm -rf' }, [400, 'bp_claw_session']);
  await k('claw/stop', { host: 'sandbox', session: 'nope' }, [400, 'bp_claw_session']);
  await k('claw/sync', { host: 'sandbox' }, [400, 'bp_claw_bad']);
  await k('claw/sync', { host: 'zzz', project: 'p' }, [400, 'bp_claw_host']);
  await k('claw/heal', { host: 'sandbox', session: 'claude-a' }, [400, 'bp_heal_bad']);
  await k('claw/heal', { host: 'zzz', session: 'claude-a', cwd: '/x' }, [400, 'bp_heal_host']);
  await k('claw/heal', { host: 'sandbox', session: 'x', cwd: '/x' }, [400, 'bp_heal_session']);
  await k('claw/heal', { host: 'sandbox', session: 'claude-a', cwd: '/x', model: 'bad model!' }, [400, 'bp_heal_model']);
  assert.deepEqual(code(await cadm('GET', `${base}/claw/model?host=sandbox`)), [400, 'bp_model_bad']);
  assert.deepEqual(code(await cadm('GET', `${base}/claw/model?host=zzz&cwd=/x`)), [400, 'bp_model_host']);
});

test('heal passes update and a sanitized model through', async () => {
  await cadm('POST', `${base}/claw/heal`, { host: 'sandbox', session: 'claude-a', cwd: '/x', update: '1', model: 'claude-opus-4[1m]' });
  assert.deepEqual(sent(), { op: 'claw_heal', args: { session: 'claude-a', cwd: '/x', update: '1', model: 'claude-opus-4[1m]' } });
  await cadm('POST', `${base}/claw/heal`, { host: 'sandbox', session: 'claude-a', cwd: '/x', update: '0' });
  assert.deepEqual(sent(), { op: 'claw_heal', args: { session: 'claude-a', cwd: '/x' } });
});

test('heal: a connected open model pin (open:m<conn>/<id>) passes the charset; quotes, spaces and shell characters never do', async () => {
  await cadm('POST', `${base}/claw/heal`, { host: 'sandbox', session: 'claude-a', cwd: '/x', model: 'open:m12/qwen3-coder:30b' });
  assert.deepEqual(sent(), { op: 'claw_heal', args: { session: 'claude-a', cwd: '/x', model: 'open:m12/qwen3-coder:30b' } });
  await cadm('POST', `${base}/claw/heal`, { host: 'sandbox', session: 'claude-a', cwd: '/x', model: 'open:m3/hf.co/acme/qwen:Q4_K_M' });
  assert.equal(sent().args.model, 'open:m3/hf.co/acme/qwen:Q4_K_M');
  for (const bad of ["open:m1/a'b", 'open:m1/a b', 'open:m1/$(id)', 'open:m1/a;b', 'open:m1/`x`', 'open:m1/a|b', 'open:m1/a\\b', `open:m1/${'a'.repeat(160)}`]) {
    const r = await cadm('POST', `${base}/claw/heal`, { host: 'sandbox', session: 'claude-a', cwd: '/x', model: bad });
    assert.deepEqual(code(r), [400, 'bp_heal_model'], bad);
  }
});

test('buffer: whole pane or selection; health needs a session', async () => {
  reply({ ok: true, text: 'pane' });
  assert.deepEqual((await cadm('GET', `${base}/claw/buffer?host=sandbox&session=claude-a`)).body, { ok: true, text: 'pane' });
  assert.equal(sent().op, 'claw_buffer');
  await cadm('GET', `${base}/claw/buffer?host=sandbox&session=claude-a&sel=1`);
  assert.equal(sent().op, 'claw_selection');
  await cadm('GET', `${base}/claw/buffer?host=sandbox&session=claude-a&sel=0`);
  assert.equal(sent().op, 'claw_buffer');
  assert.deepEqual(code(await cadm('GET', `${base}/claw/buffer?host=zzz`)), [400, 'bp_claw_host']);
  assert.deepEqual(code(await cadm('GET', `${base}/claw/health?host=sandbox`)), [400, 'bp_claw_session']);
  reply({ ok: true, raw: 'EXISTS=1' });
  assert.deepEqual((await cadm('GET', `${base}/claw/health?host=sandbox&session=s`)).body, { ok: true, raw: 'EXISTS=1' });
});

test('upload with a project: one of the member\'s own projects sends fullPath (the op writes <project>/upload/), anything else does not', async () => {
  const { upsertEntry } = await import('../../server/lib/registry.js');
  upsertEntry(adm.id ?? adm, 'grp/up-proj', {});
  reply({ ok: true, path: '/home/mam/projects/grp/up-proj/upload/a.txt' });
  await cadm('POST', `${base}/claw/upload`, { host: 'sandbox', name: 'a.txt', data: 'aGk=', project: 'grp/up-proj' });
  assert.equal(sent().args.fullPath, 'grp/up-proj');
  assert.match(String(sent().args.projectDir), /grp\/up-proj$/);
  reply({ ok: true, path: '/tmp/up/a.txt' });
  await cadm('POST', `${base}/claw/upload`, { host: 'sandbox', name: 'a.txt', data: 'aGk=', project: 'grp/not-mine' });
  assert.ok(!('fullPath' in sent().args));
});

test('upload (JSON): validated name/data, bridge gets op/host/name/data and the path comes back', async () => {
  reply({ ok: true, path: '/tmp/up/a.txt' });
  const r = await cadm('POST', `${base}/claw/upload`, { host: 'sandbox', name: 'my file?.txt', data: Buffer.from('hi').toString('base64') });
  assert.deepEqual(r.body, { ok: true, path: '/tmp/up/a.txt', size: 2 });
  assert.deepEqual(sent(), { op: 'upload', args: { name: 'my-file.txt', data: 'aGk=', offset: 0 } });
});

test('upload in chunks: offset reaches the sandbox; the tier attach size caps offset + chunk; a sandbox without chunk support is a 409', async () => {
  reply({ ok: true, path: '/tmp/up/a.bin', size: 6 });
  const r = await cadm('POST', `${base}/claw/upload`, { host: 'sandbox', name: 'a.bin', data: 'aGk=', offset: 4 });
  assert.deepEqual(r.body, { ok: true, path: '/tmp/up/a.bin', size: 6 });
  assert.deepEqual(sent(), { op: 'upload', args: { name: 'a.bin', data: 'aGk=', offset: 4 } });
  reply({ ok: true, path: '/tmp/up/a.bin' }); // an older mam-ops: no size, the chunk overwrote the file
  assert.deepEqual(code(await cadm('POST', `${base}/claw/upload`, { host: 'sandbox', name: 'a.bin', data: 'aGk=', offset: 4 })), [409, 'bp_claw_upload']);
  for (const offset of [-1, 1.5, 'x']) assert.deepEqual(code(await cadm('POST', `${base}/claw/upload`, { host: 'sandbox', name: 'a.bin', data: 'aGk=', offset })), [400, 'bp_claw_data']);
  const T = await import('../../server/lib/tiers.js');
  const cap = T.limitsOf(adm.id).attach; // the low tier: 6 MiB
  assert.equal(cap, 6 * 1024 * 1024);
  reply({ ok: true, path: '/tmp/up/a.bin', size: cap });
  assert.equal((await cadm('POST', `${base}/claw/upload`, { host: 'sandbox', name: 'a.bin', data: 'aGk=', offset: cap - 2 })).status, 200);
  const over = await cadm('POST', `${base}/claw/upload`, { host: 'sandbox', name: 'a.bin', data: 'aGk=', offset: cap - 1 });
  assert.deepEqual(code(over), [413, 'bp_claw_size']); assert.match(over.body.message, /6 MB/);
  T.setTier(adm.id, 'unlimited');
  try {
    reply({ ok: true, path: '/tmp/up/a.bin', size: 5e9 + 2 });
    assert.equal((await cadm('POST', `${base}/claw/upload`, { host: 'sandbox', name: 'a.bin', data: 'aGk=', offset: 5e9 })).status, 200);
  } finally { T.setTier(adm.id, ''); }
});

test('upload rejects: unknown host, bad name, empty/oversized/non-base64 data', async () => {
  const ok = Buffer.from('x').toString('base64');
  assert.deepEqual(code(await cadm('POST', `${base}/claw/upload`, { host: 'zzz', name: 'a', data: ok })), [400, 'bp_claw_host']);
  assert.deepEqual(code(await cadm('POST', `${base}/claw/upload`, { host: 'sandbox', name: '', data: ok })), [400, 'bp_claw_name']);
  assert.deepEqual(code(await cadm('POST', `${base}/claw/upload`, { host: 'sandbox', name: '...', data: ok })), [400, 'bp_claw_name']);
  assert.deepEqual(code(await cadm('POST', `${base}/claw/upload`, { host: 'sandbox', name: 'a', data: '' })), [400, 'bp_claw_data']);
  assert.deepEqual(code(await cadm('POST', `${base}/claw/upload`, { host: 'sandbox', name: 'a', data: 'not base64!!' })), [400, 'bp_claw_data']);
  assert.deepEqual(code(await cadm('POST', `${base}/claw/upload`, { host: 'sandbox', name: 'a', data: 'A'.repeat(8 * 1024 * 1024 + 4) })), [400, 'bp_claw_data']);
});

const multipart = (fields, file) => {
  const b = '----mamtest';
  let body = '';
  for (const [k, v] of Object.entries(fields)) body += `--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  if (file) body += `--${b}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.name}"\r\nContent-Type: application/octet-stream\r\n\r\n${file.content}\r\n`;
  return { payload: body + `--${b}--\r\n`, headers: { 'content-type': `multipart/form-data; boundary=${b}` } };
};

test('upload (multipart): the file part becomes base64 data and its filename the name', async () => {
  reply({ ok: true, path: '/tmp/up/n.txt' });
  const mp = multipart({ host: 'sandbox' }, { field: 'file', name: 'note.txt', content: 'hello' });
  const res = await app.inject({ method: 'POST', url: `${base}/claw/upload`, payload: mp.payload, headers: { ...mp.headers, cookie: (await sessionFor(adm)).cookie, 'x-wp-nonce': db.get('SELECT csrf FROM sessions WHERE user_id = :u ORDER BY created_at DESC, rowid DESC', { u: adm.id }).csrf } });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(sent(), { op: 'upload', args: { name: 'note.txt', data: Buffer.from('hello').toString('base64'), offset: 0 } });
});

// a 16 kHz mono WAV of `n` data bytes whose header byte rate is `rate` (a forged value to cheat the meter)
const wav = (n, rate = 32000) => { const b = Buffer.alloc(44 + n); b.write('RIFF', 0, 'latin1'); b.write('WAVE', 8, 'latin1'); b.writeUInt32LE(rate, 28); return b; };

test('transcribe (member): charged from the body size BEFORE the call, refunded when the daemon fails, 2 in flight at most', async () => {
  const { createServer } = await import('node:net');
  const { getUserKv } = await import('../../server/lib/db.js');
  const key = '_mam_media_' + new Date().toISOString().slice(0, 10);
  const held = []; let fail = false;
  const srv = createServer((s) => { s.once('data', () => { if (fail) return s.end('{"ok":false,"error":"boom"}\n'); held.push(s); }); s.on('error', () => {}); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  Object.assign(process.env, { MAM_WHISPER_PORT: String(srv.address().port), MAM_WHISPER_DIR: join(dir, 'whisper-in2'), MAM_CHAT_AUTH: 'member' });
  const body = { data: wav(32000 * 10, 1000000).toString('base64') }; // 10 s of audio, header claims a rate 31x too high
  try {
    const p1 = cm('POST', `${base}/transcribe`, body), p2 = cm('POST', `${base}/transcribe`, body);
    for (let i = 0; i < 100 && held.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(getUserKv(m.id, key, 0), 20, 'charged before the transcriber answers, from the byte count');
    assert.deepEqual(code(await cm('POST', `${base}/transcribe`, body)), [429, 'bp_tx_busy']);
    assert.equal(getUserKv(m.id, key, 0), 20, 'a refused third call costs nothing');
    for (const s of held) s.end('{"ok":true,"text":"x"}\n');
    assert.deepEqual([(await p1).status, (await p2).status], [200, 200]);
    fail = true;
    assert.notEqual((await cm('POST', `${base}/transcribe`, body)).status, 200);
    assert.equal(getUserKv(m.id, key, 0), 20, 'a failed transcription is refunded');
  } finally { srv.close(); for (const s of held) s.destroy(); delete process.env.MAM_WHISPER_PORT; delete process.env.MAM_WHISPER_DIR; delete process.env.MAM_CHAT_AUTH; }
});

test('transcribe: JSON base64 audio -> text via the whisper daemon (no bridge call); empty or invalid audio is 400 bp_tx_data', async () => {
  const { createServer } = await import('node:net');
  const asked = [];
  const srv = createServer((s) => { s.once('data', (d) => { asked.push(String(d).trim()); s.end('{"ok":true,"text":"hello world"}\n'); }); s.on('error', () => {}); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  Object.assign(process.env, { MAM_WHISPER_PORT: String(srv.address().port), MAM_WHISPER_DIR: join(dir, 'whisper-in') });
  try {
    assert.deepEqual((await cadm('POST', `${base}/transcribe`, { data: wav(1000).toString('base64') })).body, { ok: true, text: 'hello world' });
    assert.equal(asked.length, 1);
    assert.equal(callCount(), 0, 'no ops call');
  } finally { srv.close(); delete process.env.MAM_WHISPER_PORT; delete process.env.MAM_WHISPER_DIR; }
  assert.deepEqual(code(await cadm('POST', `${base}/transcribe`, {})), [400, 'bp_tx_data']);
  assert.deepEqual(code(await cadm('POST', `${base}/transcribe`, { data: '***' })), [400, 'bp_tx_data']);
  assert.deepEqual(code(await cadm('POST', `${base}/transcribe`, { data: Buffer.alloc(100, 1).toString('base64') })), [400, 'bp_tx_data']); // not RIFF/WAVE
  assert.deepEqual(code(await cadm('POST', `${base}/transcribe`, { data: 'A'.repeat(6 * 1024 * 1024 + 4) })), [400, 'bp_tx_data']);
});

test('claude/usage, the meter switched off (the default): { available: false, why: site }, the workspace is never asked; BOOT says so', async () => {
  useFake();
  const n = callCount();
  const r = await cadm('GET', `${base}/claude/usage?fresh=1`);
  assert.deepEqual([r.status, r.body], [200, { available: false, why: 'site' }]);
  assert.equal(callCount(), n, 'no op ran');
  const { bootPayload } = await import('../../server/lib/spa.js');
  assert.equal(bootPayload(adm, { csrf: 'x' }, {}).claudeUsage, false);
  process.env.MAM_CLAUDE_USAGE = '1';
  try { assert.equal(bootPayload(adm, { csrf: 'x' }, {}).claudeUsage, true); } finally { delete process.env.MAM_CLAUDE_USAGE; }
});

test('claude/usage, switched on, a login without usage numbers: the op\'s { available: false } is passed on, served from cache, and nothing is kept', async () => {
  process.env.MAM_CLAUDE_USAGE = '1';
  const u = await addUser({ role: 'admin' }), cu = client(app, await sessionFor(u));
  fd.seed(`mam-sandbox-u${u.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' });
  try {
    reply({ ok: true, available: false, why: 'login' });
    const r = await cu('GET', `${base}/claude/usage`);
    assert.deepEqual([r.status, r.body.available, r.body.why], [200, false, 'login']);
    assert.deepEqual(sent(), { op: 'claude_usage', args: {} });
    const n = callCount();
    assert.equal((await cu('GET', `${base}/claude/usage`)).body.available, false); assert.equal(callCount(), n, 'cached');
    assert.equal(db.getUserKv(u.id, 'bp_usage_last', null), null); assert.equal(db.getUserKv(u.id, 'bp_usage_anchors', null), null);
  } finally { delete process.env.MAM_CLAUDE_USAGE; }
});

test('claude/usage: one shared reading per user (4 min), fresh=1 only past 60 s, a rate-limited read serves the last one as stale', async () => {
  useFake(); process.env.MAM_CLAUDE_USAGE = '1';
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    const r1 = await cadm('GET', `${base}/claude/usage`);
    assert.deepEqual(r1.body.anchors, {});
    assert.ok(Math.abs(r1.body.fetched_at - Date.now() / 1000) < 5);
    assert.equal(r1.body.windows['5h'].utilization, 0.4);
    reply({ ok: true, windows: { '5h': { utilization: 0.9, reset: 4102444800 } } });
    const n = callCount();
    assert.equal((await cadm('GET', `${base}/claude/usage`)).body.windows['5h'].utilization, 0.4, 'served from cache');
    assert.equal((await cadm('GET', `${base}/claude/usage?fresh=1`)).body.windows['5h'].utilization, 0.4, 'fresh inside 60 s is the cached reading');
    assert.equal(callCount(), n, 'no op ran for either');
    mock.timers.tick(61000);
    const fresh = await cadm('GET', `${base}/claude/usage?fresh=1`);
    assert.equal(fresh.body.windows['5h'].utilization, 0.9);
    assert.deepEqual(sent(), { op: 'claude_usage', args: {} }, 'in the admin\'s own sandbox');
    assert.ok(db.getUserKv(adm.id, 'bp_usage_anchors')['pool.5h']);
    assert.equal(db.getUserKv(adm.id, 'bp_usage_last').windows['5h'].utilization, 0.9, 'every good reading is kept for the time the workspace is asleep');
    reply({ ok: false, error: 'Claude usage is rate limited right now' });
    mock.timers.tick(241000);
    const stale = await cadm('GET', `${base}/claude/usage`);
    assert.equal(stale.status, 200); assert.equal(stale.body.stale, true); assert.equal(stale.body.windows['5h'].utilization, 0.9);
    assert.equal(stale.body.fetched_at, fresh.body.fetched_at, 'fetched_at stays the time of the real reading');
    // after a start of the app nothing is in memory: a rate-limited read serves the reading kept in the database, not an error
    const u2 = await addUser({ role: 'admin' }), c2 = client(app, await sessionFor(u2));
    fd.seed(`mam-sandbox-u${u2.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(u2.id) }, ip: '127.0.0.1' });
    assert.deepEqual(code(await c2('GET', `${base}/claude/usage`)), [422, 'bp_bridge_failed'], 'no reading anywhere: the plain error');
    mock.timers.tick(241000);
    const nowS = Math.floor(Date.now() / 1000);
    db.setUserKv(u2.id, 'bp_usage_last', { fetched_at: nowS - 600, five_hour: { utilization: 0.7, reset: nowS + 900, status: 'allowed' }, seven_day: { utilization: 0.3, reset: nowS + 9000, status: 'allowed' }, windows: { '5h': { utilization: 0.7, reset: nowS + 900 } } });
    const kept = await c2('GET', `${base}/claude/usage?fresh=1`);
    assert.deepEqual([kept.status, kept.body.stale, kept.body.five_hour.utilization, kept.body.fetched_at], [200, true, 0.7, nowS - 600]);
  } finally { mock.timers.reset(); delete process.env.MAM_CLAUDE_USAGE; }
});

test('claude/usage while the workspace is asleep: 409 with no reading kept, else the last one (stale, asleep), a window that ended since at 0', async () => {
  fd.containers.clear(); (await import('../../server/lib/runtime/index.js')).resetCache();
  const keep = process.env.MAM_CHAT_AUTH; process.env.MAM_CHAT_AUTH = 'member'; process.env.MAM_CLAUDE_USAGE = '1';
  const m = await addUser(), cm = client(app, await sessionFor(m)); // a member of its own: no reading cached
  try {
  assert.deepEqual(code(await cm('GET', `${base}/claude/usage`)), [409, 'mam_exec_not_running']);
  const nowS = Math.floor(Date.now() / 1000);
  db.setUserKv(m.id, 'bp_usage_last', { fetched_at: nowS - 7200, five_hour: { utilization: 0.7, reset: nowS - 60, status: 'allowed' }, seven_day: { utilization: 0.3, reset: nowS + 9000, status: 'allowed' }, windows: { '5h': { utilization: 0.7, reset: nowS - 60 }, '7d': { utilization: 0.3, reset: nowS + 9000 } } });
  const kept = await cm('GET', `${base}/claude/usage`);
  assert.deepEqual([kept.status, kept.body.stale, kept.body.asleep, kept.body.fetched_at, kept.body.five_hour.utilization, kept.body.five_hour.reset, kept.body.seven_day.utilization, kept.body.windows['5h'].utilization, kept.body.windows['7d'].reset],
    [200, true, true, nowS - 7200, 0, null, 0.3, 0, nowS + 9000]);
  } finally { delete process.env.MAM_CLAUDE_USAGE; if (keep === undefined) delete process.env.MAM_CHAT_AUTH; else process.env.MAM_CHAT_AUTH = keep; }
});

test('claw/wslog: browser socket-close events become one sanitized `wsdrop` line each, capped at 20, nothing reaches the sandbox', async () => {
  const lines = []; mock.method(console, 'log', (x) => { lines.push(String(x)); });
  const n = callCount();
  const r = await cadm('POST', `${base}/claw/wslog`, { events: [{ t: 1, sess: 'claude-x', code: 1006, clean: false, age: 37000, reason: 'a\nb', evil: 'dropped', ua: 'x'.repeat(500) }, 'junk', ...Array(30).fill({ code: 1000 })] });
  assert.deepEqual(r.body, { ok: true, n: 20 });
  const mine = lines.filter((l) => l.startsWith('wsdrop '));
  assert.equal(mine.length, 19, '20 taken, the non-object skipped');
  const o = JSON.parse(mine[0].slice(7));
  assert.deepEqual([o.uid, o.code, o.clean, o.age, o.reason, o.sess], [adm.id, 1006, false, 37000, 'a?b', 'claude-x']);
  assert.ok(!('evil' in o) && o.ua.length === 160);
  assert.equal(callCount(), n, 'no bridge op');
});

test('sandbox host: appears once the docker runtime is configured; start/kill go through the control plane, not the bridge', async () => {
  process.env.MAM_RUNTIME = 'docker';
  ag = fakeAgent().install(); // reachable exec agent with no tmux sessions
  const n = callCount();
  const s = await cadm('POST', `${base}/claw/start`, { project: 'grp/demo', host: 'sandbox' });
  assert.deepEqual([s.status, s.body.host, s.body.cwd, s.body.sandbox.id, s.body.sandbox.status], [200, 'sandbox', '/home/mam/projects/grp/demo', `mam-sandbox-u${adm.id}`, 'RUNNING']);
  assert.match(s.body.name, /^claude-grp-demo-[0-9a-f]{8}$/);
  const k = await cadm('POST', `${base}/claw/kill`, { host: 'sandbox', session: s.body.name });
  assert.deepEqual(k.body, { ok: true, stopped: false });
  assert.equal(fd.containers.has(`mam-sandbox-u${adm.id}`), true); // 🛑 never stops the container; the sweeper does
  assert.equal(callCount(), n, 'no ops call for the sandbox host');
  const sess = await cadm('GET', `${base}/claw/sessions`);
  assert.ok(Array.isArray(sess.body));
});

