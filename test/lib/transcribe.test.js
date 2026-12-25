// lib/transcribe.js against a fake whisper daemon (TCP, "<path>\n" in, one JSON line out): the spool file is written for the daemon
// and gone afterwards; a down or silent daemon and bad base64 are the same 422 messages the bash op had.
import { dir } from '../helpers.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const { transcribe } = await import('../../server/lib/transcribe.js');

const spool = join(dir, 'whisper-in');
let mode = 'ok', seen = [];
const srv = createServer((s) => {
  let buf = '';
  s.on('data', (d) => {
    buf += d;
    const i = buf.indexOf('\n');
    if (i < 0) return;
    const path = buf.slice(0, i);
    seen.push({ path, existed: existsSync(path), bytes: existsSync(path) ? readFileSync(path).toString() : null });
    if (mode === 'silent') return s.end();
    if (mode === 'junk') return s.end('not json\n');
    s.end(JSON.stringify(mode === 'fail' ? { ok: false, error: 'model exploded' } : { ok: true, text: 'hello world' }) + '\n');
  });
  s.on('error', () => {});
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
Object.assign(process.env, { MAM_WHISPER_DIR: spool, MAM_WHISPER_PORT: String(srv.address().port) });
after(() => { srv.close(); delete process.env.MAM_WHISPER_DIR; delete process.env.MAM_WHISPER_PORT; });
const code = (e) => [e.statusCode, e.code, e.message];

test('the WAV is spooled for the daemon, its answer parsed, the file deleted', async () => {
  mode = 'ok'; seen = [];
  const r = await transcribe(Buffer.from('RIFFfake').toString('base64'));
  assert.deepEqual(r, { ok: true, text: 'hello world' });
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].existed, seen[0].bytes, seen[0].path.startsWith(spool + '/v-')], [true, 'RIFFfake', true]);
  assert.deepEqual(readdirSync(spool), []);
});

test('a daemon error line is a 422 with its message; unparseable or silent is "unavailable"; no daemon at all too', async () => {
  mode = 'fail';
  await assert.rejects(transcribe('UklGRg=='), (e) => { assert.deepEqual(code(e), [422, 'bp_bridge_failed', 'model exploded']); return true; });
  mode = 'junk';
  await assert.rejects(transcribe('UklGRg=='), (e) => /transcription daemon unavailable/.test(e.message));
  mode = 'silent';
  await assert.rejects(transcribe('UklGRg=='), (e) => /transcription daemon unavailable/.test(e.message));
  assert.deepEqual(readdirSync(spool), [], 'no spool file is left behind');
  const keep = process.env.MAM_WHISPER_PORT;
  process.env.MAM_WHISPER_PORT = '1'; // nothing listens
  try { await assert.rejects(transcribe('UklGRg=='), (e) => /transcription daemon unavailable/.test(e.message)); } finally { process.env.MAM_WHISPER_PORT = keep; }
});

test('bad base64 is "bad audio data" and never reaches the daemon', async () => {
  seen = []; mode = 'ok';
  await assert.rejects(transcribe('UklGRg='), (e) => e.statusCode === 422 && e.message === 'bad audio data');
  await assert.rejects(transcribe(''), (e) => e.message === 'bad audio data');
  assert.equal(seen.length, 0);
});
