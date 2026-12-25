// lib/transcribe.js with MAM_WHISPER_URL: the whisper.cpp server backend (deploy/compose profile `whisper`), against a fake HTTP server.
import { dir } from '../helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
const { transcribe } = await import('../../server/lib/transcribe.js');

test('MAM_WHISPER_URL: the WAV is POSTed to /inference (multipart) and the text comes back trimmed; nothing is spooled', async () => {
  let got = null, answer = [200, { text: ' hello  there.\n' }];
  const hs = createServer((req, res) => {
    const parts = []; req.on('data', (d) => parts.push(d));
    req.on('end', () => {
      got = { url: req.url, type: req.headers['content-type'], body: Buffer.concat(parts).toString('latin1') };
      res.writeHead(answer[0], { 'content-type': 'application/json' }); res.end(JSON.stringify(answer[1]));
    });
  });
  await new Promise((r) => hs.listen(0, '127.0.0.1', r));
  process.env.MAM_WHISPER_URL = `http://127.0.0.1:${hs.address().port}/`;
  process.env.MAM_WHISPER_DIR = join(dir, 'never-made');
  try {
    assert.deepEqual(await transcribe(Buffer.from('RIFFfake').toString('base64')), { ok: true, text: 'hello there.' });
    assert.equal(got.url, '/inference'); assert.match(got.type, /^multipart\/form-data/);
    assert.match(got.body, /name="file"; filename="voice.wav"/); assert.match(got.body, /RIFFfake/); assert.match(got.body, /name="response_format"\r\n\r\njson/);
    assert.equal(existsSync(join(dir, 'never-made')), false);
    answer = [400, { error: 'failed to read audio data' }];
    await assert.rejects(transcribe('aGVsbG8='), (e) => e.statusCode === 422 && e.code === 'bp_bridge_failed' && /failed to read audio/.test(e.message));
    await assert.rejects(transcribe('aGVsbG8'), (e) => /bad audio data/.test(e.message));
    hs.closeAllConnections(); await new Promise((r) => hs.close(r));
    await assert.rejects(transcribe('aGVsbG8='), (e) => e.statusCode === 422 && /transcription service unavailable/.test(e.message));
  } finally { delete process.env.MAM_WHISPER_URL; delete process.env.MAM_WHISPER_DIR; hs.close(); }
});
