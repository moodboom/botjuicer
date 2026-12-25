// transcribe.js: voice-to-text for the journal's mic input (the transcribe route). Replaces the bash `transcribe` op: write the decoded
// 16 kHz mono WAV into the whisper daemon's spool dir (under HOME, not /tmp - a service's PrivateTmp would hide /tmp from the resident
// daemon), hand the PATH to the always-on whisper daemon over localhost TCP ("<path>\n" in, one JSON line out), delete the file. The
// daemon keeps its model in memory so this is ~0.7 s, not the ~2.4 s a cold load costs. No child process. The daemon already answers
// {"ok":..,"text":..} / {"ok":false,"error":..}: returned as parsed.
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ApiError } from './posts.js';
import { hooks } from './modules.js';

const bad = (msg) => new ApiError(422, 'bp_bridge_failed', msg); // 422, never 5xx: a proxy would swallow the JSON body
const TIMEOUT_MS = 60000;

export const whisperDir = () => String(process.env.MAM_WHISPER_DIR || '').trim(); // the spool-dir daemon's directory; unset = that backend is off
export const whisperPort = () => Number(process.env.MAM_WHISPER_PORT) || 8763;

// One request/response line to the daemon; resolves the line, or '' when the daemon is down, hangs up silently or times out.
function ask(path) {
  return new Promise((done) => {
    let buf = '', over = false;
    const s = createConnection({ host: '127.0.0.1', port: whisperPort() });
    const finish = (v) => { if (!over) { over = true; s.destroy(); done(v); } };
    s.setTimeout(TIMEOUT_MS, () => finish(''));
    s.setEncoding('utf8');
    s.on('connect', () => s.write(path + '\n'));
    s.on('data', (d) => { buf += d; const i = buf.indexOf('\n'); if (i >= 0) finish(buf.slice(0, i)); });
    s.on('end', () => finish(buf));
    s.on('error', () => finish(''));
    s.on('close', () => finish(buf));
  });
}

// The backend is per deploy (2026-11-11: a single-host deploy and a hosted deploy on AWS both run, for good): MAM_WHISPER_URL = a whisper.cpp server
// (deploy/compose profile `whisper`; the WAV is POSTed to <url>/inference, nothing touches the disk) - else the spool-dir daemon above.
// MAM_TRANSCRIBE_REGION = Amazon Transcribe streaming (the AWS deploy; the voice-aws module through the `transcriber` hook), mic voice input only: attached media
// stays off there (a stream takes PCM, not a video file; that needs a batch job + S3).
// The whisper.cpp server: multipart `file` + response_format=json in, {"text": "..."} out ({"error": "..."} on a bad file).
async function viaServer(url, wav) {
  const form = new FormData();
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'voice.wav');
  form.append('response_format', 'json');
  let r, j = null;
  try {
    r = await fetch(url.replace(/\/+$/, '') + '/inference', { method: 'POST', body: form, signal: AbortSignal.timeout(TIMEOUT_MS) });
    j = await r.json();
  } catch {
    throw bad('transcription service unavailable');
  }
  if (!r.ok || !j || typeof j.text !== 'string') throw bad(String(j?.error || 'transcription failed').slice(0, 200));
  return { ok: true, text: j.text.replace(/\s+/g, ' ').trim() };
}

// data: base64 (charset already validated by the route). Resolves {ok:true, text}; throws 422 bp_bridge_failed otherwise.
export async function transcribe(data) {
  const wav = Buffer.from(String(data), 'base64');
  if (!wav.length || String(data).length % 4) throw bad('bad audio data'); // base64 -d refuses unpadded input
  if (process.env.MAM_WHISPER_URL) return viaServer(process.env.MAM_WHISPER_URL, wav);
  const t = hooks.first('transcriber'); // a module's voice backend { voice(wav) -> text } (voice-aws: Amazon Transcribe)
  if (t) {
    let text;
    try { text = await t.voice(wav); } catch (e) { throw bad(e.message); }
    return { ok: true, text };
  }
  const dir = whisperDir();
  if (!dir) throw bad('transcription is not set up on this site'); // no MAM_WHISPER_URL, no module's backend, no MAM_WHISPER_DIR
  const path = join(dir, `v-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}.wav`);
  let line;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, wav);
    line = (await ask(path)).trim();
  } catch {
    throw bad('transcription daemon unavailable');
  } finally {
    try { unlinkSync(path); } catch { /* never written, or the daemon removed it */ }
  }
  if (!line) throw bad('transcription daemon unavailable');
  let r = null;
  try { r = JSON.parse(line); } catch { /* reported below */ }
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw bad('transcription daemon unavailable');
  if (!r.ok) throw bad(r.error || 'bridge failed');
  return r;
}

// ---- attached media (audio / video) -> transcript -------------------------------------------------------------------------------
// A session cannot hear: an audio / video file is useless to it until it is transcribed (2026-11-12, a Spanish video in the todo
// chat). Called ON DEMAND (not at upload) through lib/media.js runTranscribe: the `mam-transcribe` helper + skill in the terminals and
// the chat's media_transcribe MCP tool. Only the whisper.cpp server backend does this: it is started with --convert (its image
// carries ffmpeg, so any container/codec ffmpeg reads works, video included) and a multilingual model; `language=auto` detects the
// spoken language. No MAM_WHISPER_URL (the spool daemon, Amazon Transcribe on AWS) = off.
export const MEDIA_RE = /\.(mp4|m4v|mov|webm|mkv|avi|3gp|mp3|m4a|aac|wav|ogg|oga|opus|flac|wma|amr)$/i;
export const mediaEnabled = () => !!process.env.MAM_WHISPER_URL;
const MEDIA_TIMEOUT_MS = 600000; // a 100 MB video (the largest tier cap) is converted and transcribed in one request
const stamp = (sec) => { const s = Math.max(0, Math.floor(Number(sec) || 0)); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };

// buf: the raw file. language: 'auto' or an ISO code; translate: whisper's own speech-to-ENGLISH. Resolves { language, text, duration } where text is one "[mm:ss] ..." line per segment (plain text when the server
// gives no segments); throws 422 bp_bridge_failed (no speech found counts as a failure: an empty transcript helps nobody).
export async function transcribeMedia(buf, name = 'media', { language = 'auto', translate = false } = {}) {
  if (!mediaEnabled()) throw bad('no transcription service on this deploy');
  if (!(language === 'auto' || /^[a-z]{2,3}$/.test(String(language)))) throw bad('bad language code');
  const form = new FormData();
  form.append('file', new Blob([buf]), name);
  form.append('response_format', 'verbose_json');
  form.append('language', language);
  if (translate) form.append('translate', 'true');
  let r, j = null;
  try {
    r = await fetch(process.env.MAM_WHISPER_URL.replace(/\/+$/, '') + '/inference', { method: 'POST', body: form, signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS) });
    j = await r.json();
  } catch {
    throw bad('transcription service unavailable');
  }
  if (!r.ok || !j || typeof j !== 'object' || j.error) throw bad(String(j?.error || 'transcription failed').slice(0, 200));
  const clean = (t) => String(t ?? '').replace(/\s+/g, ' ').trim();
  const segs = Array.isArray(j.segments) ? j.segments.map((s) => ({ at: s?.start, text: clean(s?.text) })).filter((s) => s.text) : [];
  const text = segs.length ? segs.map((s) => `[${stamp(s.at)}] ${s.text}`).join('\n') : clean(j.text);
  if (!text) throw bad('no speech found in the file');
  return { language: clean(j.detected_language || j.language), text, duration: Number(j.duration) || 0 };
}
