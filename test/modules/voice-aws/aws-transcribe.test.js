// modules/voice-aws/awsTranscribe.js: the SigV4 presigned URL, the event-stream framing, the WAV reader, and a whole exchange against a fake
// Transcribe streaming endpoint (a ws server speaking the same frames); then lib/transcribe.js picking the backend.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { awsTranscribe, decodeEvent, encodeEvent, presign, wavPcm } from '../../../server/modules/voice-aws/awsTranscribe.js';

function wav(pcm, { rate = 16000, channels = 1, bits = 16, format = 1 } = {}) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'latin1'); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8, 'latin1'); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(format, 20); h.writeUInt16LE(channels, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * channels * bits / 8, 28);
  h.writeUInt16LE(channels * bits / 8, 32); h.writeUInt16LE(bits, 34); h.write('data', 36, 'latin1'); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
const EV = { ':message-type': 'event', ':event-type': 'TranscriptEvent', ':content-type': 'application/json' };
const result = (text, partial = false) => encodeEvent(EV, Buffer.from(JSON.stringify({ Transcript: { Results: [{ IsPartial: partial, Alternatives: [{ Transcript: text }] }] } })));

let wss, seen, mode;
before(async () => {
  wss = new WebSocketServer({ port: 0, host: '127.0.0.1', verifyClient: () => mode !== 'refuse' });
  await new Promise((r) => wss.on('listening', r));
  wss.on('connection', (ws, req) => {
    seen = { url: req.url, bytes: 0, frames: 0, ended: false };
    ws.on('message', (d) => {
      const m = decodeEvent(Buffer.from(d));
      assert.equal(m.headers[':event-type'], 'AudioEvent');
      seen.frames++; seen.bytes += m.payload.length;
      if (m.payload.length) return;
      seen.ended = true;
      if (mode === 'exception') { ws.send(encodeEvent({ ':message-type': 'exception', ':exception-type': 'BadRequestException' }, Buffer.from(JSON.stringify({ Message: 'bad stream' })))); return ws.close(); }
      ws.send(result('hello', true)); ws.send(result('Hello there.')); ws.send(result(' General  Kenobi. '));
      ws.close();
    });
  });
  Object.assign(process.env, { MAM_TRANSCRIBE_REGION: 'us-west-2', MAM_TRANSCRIBE_KEY_ID: 'AKIDEXAMPLE', MAM_TRANSCRIBE_SECRET: 'secret', MAM_TRANSCRIBE_ENDPOINT: `ws://127.0.0.1:${wss.address().port}` });
});
after(() => wss.close());

test('presign: sorted query, host with the port in the signature, verifiable by recomputing it', () => {
  const url = presign({ region: 'us-west-2', keyId: 'AKID', secret: 's3cret', params: { 'language-code': 'en-US', 'media-encoding': 'pcm', 'sample-rate': '16000' }, now: new Date('2026-11-13T12:00:00.123Z') });
  const u = new URL(url);
  assert.equal(u.origin + u.pathname, 'wss://transcribestreaming.us-west-2.amazonaws.com:8443/stream-transcription-websocket');
  assert.equal(u.searchParams.get('X-Amz-Credential'), 'AKID/20261113/us-west-2/transcribe/aws4_request');
  assert.equal(u.searchParams.get('X-Amz-Date'), '20261113T120000Z');
  const [query, sig] = u.search.slice(1).split('&X-Amz-Signature=');
  assert.deepEqual(query.split('&').map((p) => p.split('=')[0]), ['X-Amz-Algorithm', 'X-Amz-Credential', 'X-Amz-Date', 'X-Amz-Expires', 'X-Amz-SignedHeaders', 'language-code', 'media-encoding', 'sample-rate']);
  assert.match(query, /X-Amz-Credential=AKID%2F20261113%2F/);
  const sha = (s) => createHash('sha256').update(s).digest('hex'), h = (k, s) => createHmac('sha256', k).update(s).digest();
  const canonical = `GET\n/stream-transcription-websocket\n${query}\nhost:transcribestreaming.us-west-2.amazonaws.com:8443\n\nhost\n${sha('')}`;
  const key = h(h(h(h('AWS4s3cret', '20261113'), 'us-west-2'), 'transcribe'), 'aws4_request');
  assert.equal(sig, h(key, `AWS4-HMAC-SHA256\n20261113T120000Z\n20261113/us-west-2/transcribe/aws4_request\n${sha(canonical)}`).toString('hex'));
});

test('event stream: a frame round-trips; a truncated or foreign buffer is null', () => {
  const f = encodeEvent({ ':event-type': 'AudioEvent', ':message-type': 'event' }, Buffer.from([1, 2, 3]));
  assert.equal(f.readUInt32BE(0), f.length);
  const m = decodeEvent(f);
  assert.deepEqual(m.headers, { ':event-type': 'AudioEvent', ':message-type': 'event' });
  assert.deepEqual([...m.payload], [1, 2, 3]);
  assert.equal(decodeEvent(f.subarray(0, f.length - 1)), null);
  assert.equal(decodeEvent(Buffer.from('nope')), null);
});

test('wavPcm: 16-bit mono PCM only; an oversized data length is clamped', () => {
  const pcm = Buffer.alloc(100, 7);
  assert.deepEqual(wavPcm(wav(pcm)), { rate: 16000, pcm });
  assert.equal(wavPcm(wav(pcm, { rate: 48000 })).rate, 48000);
  for (const o of [{ channels: 2 }, { bits: 8 }, { format: 3 }]) assert.equal(wavPcm(wav(pcm, o)), null);
  assert.equal(wavPcm(Buffer.from('not a wav file at all')), null);
  const w = wav(pcm); w.writeUInt32LE(0xffffffff, 40);
  assert.equal(wavPcm(w).pcm.length, 100);
});

test('awsTranscribe: the PCM goes up in chunks then an empty event, final results are joined, partials dropped', async () => {
  mode = 'ok';
  assert.equal(await awsTranscribe(wav(Buffer.alloc(20000, 1))), 'Hello there. General Kenobi.');
  assert.deepEqual([seen.bytes, seen.frames, seen.ended], [20000, 4, true]);
  const q = new URL('http://x' + seen.url).searchParams;
  assert.deepEqual([q.get('language-code'), q.get('media-encoding'), q.get('sample-rate'), q.get('identify-language')], ['en-US', 'pcm', '16000', null]);
  process.env.MAM_TRANSCRIBE_LANG = 'en-US, es-US';
  try {
    await awsTranscribe(wav(Buffer.alloc(10)));
    const q2 = new URL('http://x' + seen.url).searchParams;
    assert.deepEqual([q2.get('identify-language'), q2.get('language-options'), q2.get('language-code')], ['true', 'en-US,es-US', null]);
  } finally { delete process.env.MAM_TRANSCRIBE_LANG; }
});

test('awsTranscribe: an exception frame, a refused handshake and a bad WAV reject with a showable message', async () => {
  mode = 'exception';
  await assert.rejects(awsTranscribe(wav(Buffer.alloc(10))), /bad stream/);
  mode = 'refuse';
  await assert.rejects(awsTranscribe(wav(Buffer.alloc(10))), /transcription service unavailable/);
  mode = 'ok';
  await assert.rejects(awsTranscribe(Buffer.from('junk')), /bad audio data/);
});

test('transcribe(): MAM_TRANSCRIBE_REGION picks this backend (MAM_WHISPER_URL still wins); failures are 422 bp_bridge_failed; media stays off', async () => {
  const saved = process.env.MAM_WHISPER_URL; delete process.env.MAM_WHISPER_URL;
  try {
    const { transcribe, mediaEnabled } = await import('../../../server/lib/transcribe.js');
    mode = 'ok';
    assert.deepEqual(await transcribe(wav(Buffer.alloc(64)).toString('base64')), { ok: true, text: 'Hello there. General Kenobi.' });
    assert.equal(mediaEnabled(), false);
    mode = 'exception';
    await assert.rejects(transcribe(wav(Buffer.alloc(64)).toString('base64')), (e) => e.statusCode === 422 && e.code === 'bp_bridge_failed' && /bad stream/.test(e.message));
  } finally { if (saved !== undefined) process.env.MAM_WHISPER_URL = saved; }
});
