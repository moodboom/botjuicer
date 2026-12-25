// On-demand media transcription: lib/transcribe.js transcribeMedia options, lib/media.js runTranscribe (validation, busy, quota, disabled),
// the bearer-authenticated helper routes (routes/media.js) and sandbox/bin/mam-transcribe, all against a fake whisper.cpp HTTP server.
import { addUser, freshDb, makeApp } from '../helpers.js';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
await freshDb();
process.env.MAM_CHATD_SECRET = 'cd'.repeat(32);
const { transcribeMedia } = await import('../../server/lib/transcribe.js');
const M = await import('../../server/lib/media.js');
const { mediaCredential } = await import('../../server/lib/chatd.js');
const { getUserKv, run: dbRun } = await import('../../server/lib/db.js');

let hs, got, answer, hold, app, u;
const data = Buffer.from('fakeaudio').toString('base64');
const good = { detected_language: 'spanish', duration: 90.4, segments: [{ start: 0, text: ' Hola. ' }, { start: 75.4, text: 'Buenos  dias.' }] };
before(async () => {
  hs = createServer((req, res) => {
    const parts = []; req.on('data', (d) => parts.push(d));
    req.on('end', async () => {
      got = Buffer.concat(parts).toString('latin1');
      if (hold) await hold;
      res.writeHead(answer[0], { 'content-type': 'application/json' }); res.end(JSON.stringify(answer[1]));
    });
  });
  await new Promise((r) => hs.listen(0, '127.0.0.1', r));
  app = await makeApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
});
after(async () => { delete process.env.MAM_WHISPER_URL; delete process.env.MAM_MEDIA_DAILY_MIN; hs.closeAllConnections(); hs.close(); await app.close(); });
beforeEach(async () => {
  await freshDb(); u = await addUser(); answer = [200, good]; hold = null; got = '';
  process.env.MAM_WHISPER_URL = `http://127.0.0.1:${hs.address().port}`; delete process.env.MAM_MEDIA_DAILY_MIN;
});
const fail = (p, status, code) => assert.rejects(p, (e) => e.statusCode === status && e.code === code, `${status} ${code}`);

test('transcribeMedia: language / translate options reach the server, duration comes back, a bad code is 422', async () => {
  let r = await transcribeMedia(Buffer.from('x'), 'a.mp3');
  assert.deepEqual(r, { language: 'spanish', text: '[00:00] Hola.\n[01:15] Buenos dias.', duration: 90.4 });
  assert.match(got, /name="language"\r\n\r\nauto/); assert.doesNotMatch(got, /name="translate"/);
  r = await transcribeMedia(Buffer.from('x'), 'a.mp3', { language: 'es', translate: true });
  assert.match(got, /name="language"\r\n\r\nes/); assert.match(got, /name="translate"\r\n\r\ntrue/);
  answer = [200, { text: 'plain' }];
  assert.equal((await transcribeMedia(Buffer.from('x'), 'a.mp3')).duration, 0);
  for (const l of ['Spanish', 'e', 'espa', '', 'es;x']) await assert.rejects(transcribeMedia(Buffer.from('x'), 'a.mp3', { language: l }), (e) => e.statusCode === 422 && /bad language/.test(e.message));
});

test('runTranscribe: validates the name and the data, refuses when there is no service', async () => {
  const ok = { name: 'clip.MP4', data };
  const r = await M.runTranscribe(u.id, ok);
  assert.deepEqual(r, { ok: true, language: 'spanish', text: '[00:00] Hola.\n[01:15] Buenos dias.', duration: 90.4 });
  for (const name of ['', 'notes.pdf', '../clip.mp4', 'a/clip.mp4', undefined]) await fail(M.runTranscribe(u.id, { ...ok, name }), 400, 'bp_media_name');
  for (const d of ['', '***', 'abc', undefined]) await fail(M.runTranscribe(u.id, { ...ok, data: d }), 400, 'bp_media_data');
  // the per-file cap is the member's tier `media` (low 25 MB, med 50 MB, ...), never over the transport ceiling (unlimited = 100 MB)
  const T = await import('../../server/lib/tiers.js');
  const big = (mb) => 'A'.repeat(Math.ceil(mb * 1048576 / 3) * 4 + 4);
  assert.equal(M.mediaMax(u.id), 25 * 1048576);
  await assert.rejects(M.runTranscribe(u.id, { ...ok, data: big(25) }), (e) => e.statusCode === 413 && e.code === 'bp_media_size' && /25 MB/.test(e.message));
  T.setTier(u.id, 'med'); assert.equal(M.mediaMax(u.id), 50 * 1048576);
  T.setTier(u.id, 'unlimited'); assert.equal(M.mediaMax(u.id), M.MEDIA_CEILING);
  T.setTier(u.id, '');
  await fail(M.runTranscribe(u.id, { ...ok, language: 'Klingon' }), 422, 'bp_bridge_failed');
  delete process.env.MAM_WHISPER_URL;
  await assert.rejects(M.runTranscribe(u.id, ok), (e) => e.statusCode === 422 && /No transcription service/.test(e.message));
});

test('runTranscribe: one at a time per member (429 bp_media_busy), and the slot is freed afterwards even after a failure', async () => {
  let release; hold = new Promise((r) => { release = r; });
  const first = M.runTranscribe(u.id, { name: 'a.mp3', data });
  await new Promise((r) => setTimeout(r, 50));
  await fail(M.runTranscribe(u.id, { name: 'b.mp3', data }), 429, 'bp_media_busy');
  const other = await addUser(); // another member is not blocked
  const second = M.runTranscribe(other.id, { name: 'b.mp3', data });
  release(); await first; await second; hold = null;
  answer = [400, { error: 'failed to read audio data' }];
  await assert.rejects(M.runTranscribe(u.id, { name: 'a.mp3', data }), /failed to read/);
  answer = [200, good];
  assert.equal((await M.runTranscribe(u.id, { name: 'a.mp3', data })).ok, true);
});

test('runTranscribe: the daily budget counts the returned duration per member and UTC day; 0 = unlimited', async () => {
  process.env.MAM_MEDIA_DAILY_MIN = '2'; // 120 s: the first call (90 s) fits, the second runs (30 s left) and goes over, the third is refused
  await M.runTranscribe(u.id, { name: 'a.mp3', data });
  assert.equal(M.usedMin(u.id), 1.5);
  await M.runTranscribe(u.id, { name: 'a.mp3', data });
  await fail(M.runTranscribe(u.id, { name: 'a.mp3', data }), 429, 'bp_media_quota');
  assert.equal(getUserKv(u.id, '_mam_media_' + new Date().toISOString().slice(0, 10), 0), 180.8);
  const other = await addUser();
  assert.equal((await M.runTranscribe(other.id, { name: 'a.mp3', data })).ok, true);
  process.env.MAM_MEDIA_DAILY_MIN = '0';
  assert.equal((await M.runTranscribe(u.id, { name: 'a.mp3', data })).ok, true);
  delete process.env.MAM_MEDIA_DAILY_MIN; assert.equal(M.dailyMin(), 120);
});

test('wavSeconds / charge: the larger of header and body-size seconds; a non-WAV is 0; a refund never goes below 0', () => {
  const wav = (n, rate) => { const b = Buffer.alloc(44 + n); b.write('RIFF', 0, 'latin1'); b.write('WAVE', 8, 'latin1'); b.writeUInt32LE(rate, 28); return b; };
  assert.equal(M.wavSeconds(wav(32000 * 5, 32000)), 5);
  assert.equal(M.wavSeconds(wav(32000 * 5, 1e9)), 5, 'a forged high byte rate cannot lower the charge');
  assert.equal(M.wavSeconds(wav(32000 * 5, 0)), 5);
  assert.equal(M.wavSeconds(wav(16000 * 5, 16000)), 5, 'a header rate below 32000 B/s still charges by the 32000 floor');
  assert.equal(M.wavSeconds(wav(32000 * 5, 8000)), 20, 'a slower stated rate gives the larger figure');
  assert.equal(M.wavSeconds(Buffer.alloc(100, 1)), 0);
  assert.equal(M.isWav(Buffer.alloc(100, 1)), false);
  M.charge(u.id, 5); M.charge(u.id, -2); assert.equal(M.usedSeconds(u.id), 3);
  M.charge(u.id, -50); assert.equal(M.usedSeconds(u.id), 0);
});

test('voiceSlot: 2 per member, the third is 429, release frees one, other members are separate', () => {
  const a = M.voiceSlot(u.id), b = M.voiceSlot(u.id);
  assert.throws(() => M.voiceSlot(u.id), (e) => e.statusCode === 429 && e.code === 'bp_tx_busy');
  assert.doesNotThrow(() => M.voiceSlot(u.id + 1000)());
  a(); const c = M.voiceSlot(u.id); b(); c();
  M.voiceSlot(u.id)();
});

test('formatTranscript: one header line, then the text', () => {
  assert.equal(M.formatTranscript({ language: 'spanish', duration: 90.4, text: 'T' }), 'language: spanish, duration: 01:30\nT');
});

const call = (method, uid, path, bearer, body) => app.inject({ method, url: `/api/bp/v1/media/${path}/${uid}`, payload: body && JSON.stringify(body),
  headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) } });

test('media routes: public but bearer-gated (no cookie, no CSRF); unknown uid, no / wrong / another member\'s bearer are 401; happy path + status', async () => {
  const body = { name: 'clip.mp4', data, language: 'auto' };
  const other = await addUser();
  for (const [uid, b] of [[u.id, ''], [u.id, 'f'.repeat(64)], [u.id, mediaCredential(other.id)], [999999, mediaCredential(999999)]]) {
    assert.equal((await call('POST', uid, 'transcribe', b, body)).statusCode, 401);
    assert.equal((await call('GET', uid, 'status', b)).statusCode, 401);
  }
  const r = await call('POST', u.id, 'transcribe', mediaCredential(u.id), body);
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json(), { ok: true, language: 'spanish', text: '[00:00] Hola.\n[01:15] Buenos dias.', duration: 90.4 });
  assert.equal((await call('POST', u.id, 'transcribe', mediaCredential(u.id), { ...body, name: 'x.pdf' })).statusCode, 400);
  const s = await call('GET', u.id, 'status', mediaCredential(u.id));
  assert.deepEqual(s.json(), { ok: true, enabled: true, daily_min: 120, used_min: 1.5, max_mb: 25 });
});

const CLI = fileURLToPath(new URL('../../sandbox/bin/mam-transcribe', import.meta.url));
const mam = (args, envx = {}) => new Promise((res) => execFile(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, ...envx }, timeout: 15000 },
  (err, stdout, stderr) => res({ code: err ? err.code : 0, stdout, stderr })));

test('mam-transcribe: exit 2 without the env, usage errors; transcript on stdout + note on stderr; -o, --json, --status; refusals exit 1', async () => {
  const { writeFileSync } = await import('node:fs');
  const { dir } = await import('../helpers.js');
  const f = `${dir}/clip.mp3`; writeFileSync(f, 'fakeaudio');
  const on = { MAM_MEDIA_URL: `http://127.0.0.1:${app.server.address().port}/api/bp/v1/media`, MAM_MEDIA_CREDENTIAL: mediaCredential(u.id), MAM_MEDIA_UID: String(u.id) };
  let r = await mam([f]);
  assert.deepEqual([r.code, /not available in this sandbox yet: it needs a sandbox restart/.test(r.stderr)], [2, true]);
  assert.equal((await mam(['--status'])).code, 2);
  assert.equal((await mam([], on)).code, 2); // no file
  assert.equal((await mam(['--bogus'], on)).code, 2);
  assert.equal((await mam([`${dir}/nope.mp3`], on)).code, 2);
  r = await mam(['--language', 'es', f], on);
  assert.deepEqual([r.code, r.stdout.trim(), /language spanish, duration 01:30/.test(r.stderr)], [0, '[00:00] Hola.\n[01:15] Buenos dias.', true]);
  assert.match(got, /name="language"\r\n\r\nes/);
  r = await mam(['--translate', '-o', `${dir}/out.txt`, f], on);
  assert.deepEqual([r.code, r.stdout, /translated to English/.test(r.stderr)], [0, '', true]);
  assert.match(got, /name="translate"\r\n\r\ntrue/);
  assert.match((await import('node:fs')).readFileSync(`${dir}/out.txt`, 'utf8'), /^\[00:00\] Hola\./);
  r = await mam(['--json', f], on);
  assert.equal(JSON.parse(r.stdout).duration, 90.4);
  r = await mam(['--status'], on);
  assert.deepEqual([r.code, /enabled; today 4\.5 of 120 minutes used/.test(r.stdout)], [0, true]);
  r = await mam(['--language', 'Klingon', f], on);
  assert.deepEqual([r.code, /bad language/.test(r.stderr)], [1, true]);
  r = await mam([f], { ...on, MAM_MEDIA_CREDENTIAL: 'bad' });
  assert.deepEqual([r.code, /bad credential/.test(r.stderr)], [1, true]);
});

test('set-up gate: a member who is not set up gets 422 bp_2fa_required on the media routes (before the body is read); set up -> unchanged', async () => {
  process.env.MAM_TWOSTEP_REQUIRED = '1';
  try {
    const body = { name: 'clip.mp4', data, language: 'auto' };
    for (const [m, p, b] of [['POST', 'transcribe', body], ['GET', 'status']]) {
      const r = await call(m, u.id, p, mediaCredential(u.id), b);
      assert.deepEqual([r.statusCode, r.json().code], [422, 'bp_2fa_required'], p);
    }
    assert.equal((await call('GET', u.id, 'status', 'f'.repeat(64))).statusCode, 401);
    dbRun('UPDATE users SET totp_secret = :s, totp_confirmed_at = 5 WHERE id = :id', { s: 'x', id: u.id });
    assert.equal((await call('GET', u.id, 'status', mediaCredential(u.id))).statusCode, 200);
  } finally { process.env.MAM_TWOSTEP_REQUIRED = '0'; }
});
