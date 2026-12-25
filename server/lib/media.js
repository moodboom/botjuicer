// media.js: on-demand transcription of an audio / video file for a member (docs/design/tooling.md "Media transcription"). ONE function behind both
// entry points: the member helper route (routes/media.js, for `mam-transcribe` and the `transcribe` skill in the terminals) and the chat's
// media_transcribe MCP tool (chat/tools.js via routes/internal.js; the chat has no shell). The backend is lib/transcribe.js transcribeMedia.
// Guards: a basename that is a media file, <= the member's tier `media` size (never over MEDIA_CEILING) of decoded data, one running transcription per member, and a daily budget of
// transcribed minutes per member (MAM_MEDIA_DAILY_MIN, default 120, 0 = unlimited) counted from the duration the backend reports.
import { ApiError } from './posts.js';
import { getUserKv, setUserKv } from './db.js';
import { MEDIA_RE, mediaEnabled, transcribeMedia } from './transcribe.js';
import { limitsOf } from './tiers.js';

// The transport ceiling, whatever the tier: the file rides as base64 in ONE JSON body that the app buffers (body + string + decoded
// buffer + the multipart copy to the backend), so "no limit" (the unlimited tier) still means this much until the transport streams.
export const MEDIA_CEILING = 100 * 1024 * 1024; // decoded bytes
const b64Len = (n) => Math.ceil(n / 3) * 4;
export const MEDIA_BODY_LIMIT = b64Len(MEDIA_CEILING) + 64 * 1024; // the JSON body of a MEDIA_CEILING file as base64 (~133 MiB) + envelope
// The member's per-file cap in decoded bytes: their tier's `media` (0 = no limit), never over the ceiling.
export const mediaMax = (uid) => { const t = limitsOf(Number(uid)).media; return t > 0 ? Math.min(t, MEDIA_CEILING) : MEDIA_CEILING; };
export const mediaBodyMax = (uid) => b64Len(mediaMax(uid)) + 64 * 1024;
const mb = (n) => Math.round(n / 1048576);
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const running = new Set(); // uids with a transcription in flight (one process, so a Set is enough)

export const dailyMin = () => { const n = Number(process.env.MAM_MEDIA_DAILY_MIN); return process.env.MAM_MEDIA_DAILY_MIN === undefined || process.env.MAM_MEDIA_DAILY_MIN === '' || !Number.isFinite(n) || n < 0 ? 120 : n; };
const dayKey = () => '_mam_media_' + new Date().toISOString().slice(0, 10); // per UTC day; old keys are tiny and left behind
export const usedSeconds = (uid) => Number(getUserKv(uid, dayKey(), 0)) || 0;
export const usedMin = (uid) => Math.round(usedSeconds(uid) / 60 * 10) / 10;
// Voice input (POST transcribe: one short WAV clip from the mic) shares the daily budget: refuse when it is spent, charge the clip's
// length BEFORE the transcriber runs (parallel requests would all pass overBudget otherwise) and refund it if the transcriber fails.
// wavSeconds is the larger of the RIFF header's byte-rate figure and the body size at the 16 kHz mono 16-bit rate the client sends
// (32000 B/s): the header is client-controlled, so a forged byte rate cannot lower the charge. 0 = not a WAV.
export const VOICE_BYTES_PER_SEC = 32000;
export const overBudget = (uid) => { const cap = dailyMin() * 60; return cap > 0 && usedSeconds(uid) >= cap; };
export const charge = (uid, sec) => { if (sec) setUserKv(uid, dayKey(), Math.max(0, usedSeconds(uid) + sec)); }; // negative = a refund, never below 0
export const isWav = (buf) => !!buf && buf.length >= 44 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WAVE';
export const wavSeconds = (buf) => {
  if (!isWav(buf)) return 0;
  const rate = buf.readUInt32LE(28);
  const byHeader = rate > 0 ? (buf.length - 44) / rate : 0;
  return Math.round(Math.max(byHeader, (buf.length - 44) / VOICE_BYTES_PER_SEC) * 10) / 10;
};
const voiceInFlight = new Map(); // uid -> transcribe calls running (one process, so a Map is enough)
export const VOICE_PARALLEL = 2;
// Take a voice slot for the member or throw 429; the caller calls the returned release() in finally.
export const voiceSlot = (uid) => {
  const n = voiceInFlight.get(uid) || 0;
  if (n >= VOICE_PARALLEL) throw new ApiError(429, 'bp_tx_busy', 'Too many voice clips are being transcribed at once; try again in a moment.');
  voiceInFlight.set(uid, n + 1);
  return () => { const m = (voiceInFlight.get(uid) || 1) - 1; if (m > 0) voiceInFlight.set(uid, m); else voiceInFlight.delete(uid); };
};

export async function runTranscribe(uid, { name, data, language = 'auto', translate = false } = {}) {
  uid = Number(uid);
  const n = String(name ?? '');
  if (!n || n.length > 200 || /[/\\\0]/.test(n) || !MEDIA_RE.test(n)) throw new ApiError(400, 'bp_media_name', 'Not an audio or video file.');
  const b64 = String(data ?? '');
  const max = mediaMax(uid);
  const tooBig = () => new ApiError(413, 'bp_media_size', `The file is larger than the ${mb(max)} MB your plan can have transcribed.`);
  if (b64.length > b64Len(max)) throw tooBig();
  if (!b64 || b64.length % 4 || !B64.test(b64)) throw new ApiError(400, 'bp_media_data', 'Bad file data.');
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) throw new ApiError(400, 'bp_media_data', 'Bad file data.');
  if (buf.length > max) throw tooBig();
  if (!mediaEnabled()) throw new ApiError(422, 'bp_bridge_failed', 'No transcription service on this deploy.');
  const cap = dailyMin() * 60;
  if (running.has(uid)) throw new ApiError(429, 'bp_media_busy', 'A transcription is already running for you; wait for it to finish.');
  if (cap && usedSeconds(uid) >= cap) throw new ApiError(429, 'bp_media_quota', `Daily transcription budget used up (${dailyMin()} minutes of audio per day); try again tomorrow (UTC).`);
  running.add(uid);
  try {
    const t = await transcribeMedia(buf, n, { language: language ?? 'auto', translate: translate === true || translate === 'true' });
    if (t.duration > 0) setUserKv(uid, dayKey(), usedSeconds(uid) + t.duration);
    return { ok: true, language: t.language, text: t.text, duration: t.duration };
  } finally { running.delete(uid); }
}

export const mmss = (sec) => { const s = Math.max(0, Math.round(Number(sec) || 0)); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
// The chat tool's answer: one header line, then the transcript.
export const formatTranscript = (r) => `language: ${r.language || 'unknown'}, duration: ${mmss(r.duration)}\n${r.text}`;
