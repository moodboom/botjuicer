// awsTranscribe.js: Amazon Transcribe streaming over a WebSocket, for the mic voice input on the AWS deploy (lib/transcribe.js picks the
// backend). No SDK: the handshake is a SigV4 presigned GET (node:crypto), the audio goes up as event-stream frames (prelude + CRC32,
// node:zlib crc32) on Node's own WebSocket, the transcript comes back the same way. Streaming, not a batch job: a job needs an S3
// upload and takes tens of seconds, a short voice note over the stream comes back in about its own length or less.
//   MAM_TRANSCRIBE_REGION   set = this backend is on (e.g. us-east-1)
//   MAM_TRANSCRIBE_KEY_ID / MAM_TRANSCRIBE_SECRET   the IAM user `mam-transcribe` (deploy/aws/transcribe.tf): StartStreamTranscriptionWebSocket only
//   MAM_TRANSCRIBE_LANG     one language code (default en-US), or a comma list (2+) = Transcribe identifies the language among them
//   MAM_TRANSCRIBE_ENDPOINT override the wss:// origin (tests)
import { createHash, createHmac } from 'node:crypto';
import { crc32 } from 'node:zlib';

const SERVICE = 'transcribe';
const PATH = '/stream-transcription-websocket';
const CHUNK = 8000;          // bytes of PCM per audio event (250 ms at 16 kHz mono 16-bit)
const TIMEOUT_MS = 60000;

export const awsEnabled = () => !!process.env.MAM_TRANSCRIBE_REGION;

const sha = (s) => createHash('sha256').update(s).digest('hex');
const hmac = (k, s) => createHmac('sha256', k).update(s).digest();
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

// The presigned wss:// URL (valid 5 min; the signature covers the host header and the query).
export function presign({ region, keyId, secret, endpoint, params, now = new Date() }) {
  const origin = (endpoint || `wss://transcribestreaming.${region}.amazonaws.com:8443`).replace(/\/+$/, '');
  const host = origin.replace(/^wss?:\/\//, '');
  const stamp = now.toISOString().replace(/[-:]|\.\d+/g, ''); // 20261113T120000Z
  const day = stamp.slice(0, 8);
  const scope = `${day}/${region}/${SERVICE}/aws4_request`;
  const q = { ...params, 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${keyId}/${scope}`, 'X-Amz-Date': stamp, 'X-Amz-Expires': '300', 'X-Amz-SignedHeaders': 'host' };
  const query = Object.keys(q).sort().map((k) => `${enc(k)}=${enc(q[k])}`).join('&');
  const canonical = ['GET', PATH, query, `host:${host}\n`, 'host', sha('')].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', stamp, scope, sha(canonical)].join('\n');
  const key = [day, region, SERVICE, 'aws4_request'].reduce((k, s) => hmac(k, s), 'AWS4' + secret);
  return `${origin}${PATH}?${query}&X-Amz-Signature=${hmac(key, toSign).toString('hex')}`;
}

// One event-stream message: total length, headers length, prelude CRC, headers (all strings here), payload, message CRC.
export function encodeEvent(headers, payload) {
  const hs = Buffer.concat(Object.entries(headers).map(([k, v]) => {
    const n = Buffer.from(k), val = Buffer.from(v), b = Buffer.alloc(1 + n.length + 3 + val.length);
    b.writeUInt8(n.length, 0); n.copy(b, 1); b.writeUInt8(7, 1 + n.length); b.writeUInt16BE(val.length, 2 + n.length); val.copy(b, 4 + n.length);
    return b;
  }));
  const total = 16 + hs.length + payload.length, out = Buffer.alloc(total);
  out.writeUInt32BE(total, 0); out.writeUInt32BE(hs.length, 4); out.writeUInt32BE(crc32(out.subarray(0, 8)), 8);
  hs.copy(out, 12); Buffer.from(payload).copy(out, 12 + hs.length);
  out.writeUInt32BE(crc32(out.subarray(0, total - 4)), total - 4);
  return out;
}

// -> { headers, payload } or null for a frame that is not a whole, well-formed message.
export function decodeEvent(buf) {
  if (buf.length < 16 || buf.readUInt32BE(0) !== buf.length) return null;
  const hl = buf.readUInt32BE(4), headers = {};
  if (12 + hl + 4 > buf.length) return null;
  for (let i = 12; i < 12 + hl;) {
    const nl = buf.readUInt8(i), name = buf.toString('utf8', i + 1, i + 1 + nl); i += 1 + nl;
    if (buf.readUInt8(i) !== 7) break; // Transcribe only sends string headers
    const vl = buf.readUInt16BE(i + 1); headers[name] = buf.toString('utf8', i + 3, i + 3 + vl); i += 3 + vl;
  }
  return { headers, payload: buf.subarray(12 + hl, buf.length - 4) };
}

// The PCM samples and sample rate of a 16-bit mono PCM WAV (what the SPA records), or null.
export function wavPcm(wav) {
  if (wav.length < 12 || wav.toString('latin1', 0, 4) !== 'RIFF' || wav.toString('latin1', 8, 12) !== 'WAVE') return null;
  let rate = 0;
  for (let i = 12; i + 8 <= wav.length;) {
    const id = wav.toString('latin1', i, i + 4), len = wav.readUInt32LE(i + 4), at = i + 8;
    if (id === 'fmt ' && at + 16 <= wav.length) {
      if (wav.readUInt16LE(at) !== 1 || wav.readUInt16LE(at + 2) !== 1 || wav.readUInt16LE(at + 14) !== 16) return null;
      rate = wav.readUInt32LE(at + 4);
    }
    if (id === 'data') return rate ? { rate, pcm: wav.subarray(at, Math.min(wav.length, at + len)) } : null; // a streamed WAV may carry a bogus data length: clamp
    i = at + len + (len & 1);
  }
  return null;
}

const AUDIO = { ':content-type': 'application/octet-stream', ':event-type': 'AudioEvent', ':message-type': 'event' };

// wav: Buffer. Resolves the transcript ('' = no speech); rejects with an Error whose message is safe to show.
export function awsTranscribe(wav) {
  const a = wavPcm(wav);
  if (!a || a.rate < 8000 || a.rate > 48000) return Promise.reject(new Error('bad audio data'));
  const langs = String(process.env.MAM_TRANSCRIBE_LANG || 'en-US').split(',').map((s) => s.trim()).filter(Boolean);
  const params = { 'media-encoding': 'pcm', 'sample-rate': String(a.rate), ...(langs.length > 1 ? { 'identify-language': 'true', 'language-options': langs.join(',') } : { 'language-code': langs[0] }) };
  const url = presign({ region: process.env.MAM_TRANSCRIBE_REGION, keyId: process.env.MAM_TRANSCRIBE_KEY_ID || '', secret: process.env.MAM_TRANSCRIBE_SECRET || '', endpoint: process.env.MAM_TRANSCRIBE_ENDPOINT, params });
  return new Promise((resolve, reject) => {
    const parts = [];
    let over = false, opened = false;
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    const finish = (err) => {
      if (over) return;
      over = true; clearTimeout(timer);
      try { ws.close(); } catch { /* already closed */ }
      if (err) reject(err); else resolve(parts.join(' ').replace(/\s+/g, ' ').trim());
    };
    const timer = setTimeout(() => finish(new Error('transcription timed out')), TIMEOUT_MS);
    ws.onopen = () => {
      opened = true;
      for (let i = 0; i < a.pcm.length; i += CHUNK) ws.send(encodeEvent(AUDIO, a.pcm.subarray(i, i + CHUNK)));
      ws.send(encodeEvent(AUDIO, Buffer.alloc(0))); // an empty audio event ends the stream; Transcribe sends the last results and closes
    };
    ws.onmessage = (ev) => {
      const m = typeof ev.data === 'string' ? null : decodeEvent(Buffer.from(ev.data));
      if (!m) return;
      let j = null;
      try { j = JSON.parse(m.payload.toString('utf8')); } catch { /* reported below when it is an exception */ }
      if (m.headers[':message-type'] !== 'event') return finish(new Error(String(j?.Message || m.headers[':exception-type'] || 'transcription failed').slice(0, 200)));
      for (const r of j?.Transcript?.Results || []) if (!r.IsPartial && r.Alternatives?.[0]?.Transcript) parts.push(r.Alternatives[0].Transcript);
    };
    ws.onerror = () => finish(new Error(opened ? 'transcription failed' : 'transcription service unavailable')); // a refused handshake (bad key, no right) lands here too
    ws.onclose = () => finish(opened ? null : new Error('transcription service unavailable'));
  });
}
