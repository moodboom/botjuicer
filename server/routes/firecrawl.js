// firecrawl.js (routes): the member's own Firecrawl account for the project settings "Web search" (docs/design/tooling.md; the logic is
// lib/firecrawl.js and sandbox/bin/mam-firecrawl). Session + CSRF like every /api/bp/v1 write.
//   GET  firecrawl/account       -> { ok, configured, hint, credits }
//   POST firecrawl/account { key } -> the same (+ warning?); 422 with Firecrawl's / the tool's reason
//   POST firecrawl/forget        -> { ok, configured: false }
//   POST firecrawl/login/start   -> { ok, url } (sign in at it) | { ok, configured: true, mode }; 422 with the helper's words
//   POST firecrawl/login/finish { redirect } -> { ok, configured: true, mode: 'account', ... }; 422 refused
//   POST firecrawl/login/cancel  -> { ok }
// The key is passed straight to the member's sandbox and is never stored, logged or returned here.
import { ApiError } from '../lib/posts.js';
import { firecrawlForget, firecrawlLoginCancel, firecrawlLoginFinish, firecrawlLoginStart, firecrawlSetup, firecrawlStatus } from '../lib/firecrawl.js';

const getAccount = async (req) => ({ ok: true, ...(await firecrawlStatus(req.user.id)) });

async function postAccount(req) {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const key = typeof b.key === 'string' ? b.key.trim() : '';
  if (!key) throw new ApiError(400, 'bp_bad', 'The Firecrawl API key is required.');
  if (key.length > 200 || /\s/.test(key)) throw new ApiError(400, 'bp_bad', 'That does not look like a Firecrawl API key.');
  return { ok: true, ...(await firecrawlSetup(req.user.id, key)) };
}

const postForget = async (req) => ({ ok: true, ...(await firecrawlForget(req.user.id)) });

const postLoginStart = async (req) => ({ ok: true, ...(await firecrawlLoginStart(req.user.id)) });
async function postLoginFinish(req) {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const redirect = typeof b.redirect === 'string' ? b.redirect.trim() : '';
  if (!redirect) throw new ApiError(400, 'bp_bad', 'Paste the address your browser ended on.');
  if (redirect.length > 4000 || /[\s\x00-\x1f\x7f]/.test(redirect)) throw new ApiError(400, 'bp_bad', 'That does not look like the address of the page that could not be opened.');
  return { ok: true, ...(await firecrawlLoginFinish(req.user.id, redirect)) };
}
const postLoginCancel = async (req) => ({ ok: true, ...(await firecrawlLoginCancel(req.user.id)) });

export async function firecrawlRoutes(app) {
  app.get('/firecrawl/account', getAccount);
  app.post('/firecrawl/account', postAccount);
  app.post('/firecrawl/forget', postForget);
  app.post('/firecrawl/login/start', postLoginStart);
  app.post('/firecrawl/login/finish', postLoginFinish);
  app.post('/firecrawl/login/cancel', postLoginCancel);
}
