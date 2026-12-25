// voicePause.js: how long the voice listener waits in silence before it sends what was said, per account (user_kv voice_pause_ms;
// no row = the default). Set by POST voice/pause (routes/core.js), read into BOOT.voice_pause_ms (spa.js).
import { getUserKv } from './db.js';

export const VOICE_PAUSE = { def: 1000, min: 500, max: 10000 };
export function voicePause(uid) {
  const v = getUserKv(uid, 'voice_pause_ms', null);
  return Number.isInteger(v) && v >= VOICE_PAUSE.min && v <= VOICE_PAUSE.max ? v : VOICE_PAUSE.def;
}
// Show the member what was heard, in the box, instead of sending it at once (user_kv voice_review = true; no row = send at once).
// It is the starting state of the checkbox in the listening window; POST voice/review sets it (the wizard's voice page, Settings).
export const voiceReview = (uid) => getUserKv(uid, 'voice_review', null) === true;
