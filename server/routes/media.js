// media.js (routes): the member helper's door to on-demand transcription (lib/media.js), for `mam-transcribe` in the sandbox.
//   POST /api/bp/v1/media/transcribe/<uid>   body { name, data (base64), language?, translate? } -> { ok, language, text, duration }
//   GET  /api/bp/v1/media/status/<uid>       -> { ok, enabled, daily_min, used_min, max_mb (the member's per-file cap, by tier) }
// PUBLIC (no cookie session, no CSRF, registered outside bp/v1's gates): the sandbox is not a browser. Auth = Authorization: Bearer
// <mediaCredential(uid)> recomputed from the uid in the path and compared in constant time (the mailgw pattern); an unknown uid and a
// bad bearer are the same 401. The check runs in onRequest, BEFORE the body is read; a body longer than the member's tier allows
// (or one with no Content-Length) is refused there too (413), so only a file within their cap is ever buffered.
import { createHash, timingSafeEqual } from 'node:crypto';
import { get } from '../lib/db.js';
import { ApiError } from '../lib/posts.js';
import { mediaCredential } from '../lib/chatd.js';
import { readyError } from '../lib/ready.js';
import { mediaEnabled } from '../lib/transcribe.js';
import { MEDIA_BODY_LIMIT, dailyMin, mediaBodyMax, mediaMax, runTranscribe, usedMin } from '../lib/media.js';

const digest = (s) => createHash('sha256').update(String(s)).digest();
const same = (a, b) => timingSafeEqual(digest(a), digest(b)); // constant time, equal length by construction

function auth(req, reply, done) {
  const uid = Number(req.params.uid);
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1] || '';
  const ok = Number.isInteger(uid) && uid > 0 && get('SELECT 1 AS x FROM users WHERE id = :uid', { uid }) && bearer && same(bearer, mediaCredential(uid));
  if (!ok) return done(new ApiError(401, 'bp_media_auth', 'bad credential'));
  const notSetUp = readyError(uid); // the set-up gate (lib/ready.js), before the body is read
  if (notSetUp) return done(notSetUp);
  if (req.method === 'POST' && !(Number(req.headers['content-length']) <= mediaBodyMax(uid))) return done(new ApiError(413, 'bp_media_size', `The file is larger than the ${Math.round(mediaMax(uid) / 1048576)} MB your plan can have transcribed.`));
  done();
}

export async function mediaRoutes(app) {
  app.post('/transcribe/:uid', { onRequest: auth, bodyLimit: MEDIA_BODY_LIMIT }, (req) => runTranscribe(Number(req.params.uid), req.body && typeof req.body === 'object' ? req.body : {}));
  app.get('/status/:uid', { onRequest: auth }, (req) => ({ ok: true, enabled: mediaEnabled(), daily_min: dailyMin(), used_min: usedMin(Number(req.params.uid)), max_mb: Math.round(mediaMax(Number(req.params.uid)) / 1048576) }));
}
