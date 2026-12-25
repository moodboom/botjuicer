// usage.js: Claude usage window-anchor tracking. Replaces bp_usage_track_anchors() in includes/claw.php. Anthropic's
// rate-limit headers carry each window's END (reset) but never its START, so a re-base mid-window or a moved boundary is
// detected by comparing each fresh probe with the previous one (user_kv bp_usage_anchors, keyed "<scope>.<win>"):
//  - utilization DROPPED past rounding jitter with the reset unchanged -> re-base (rebased_at/rebased_from);
//  - reset moved while the old window still had > 60 s to run -> boundary shift (shifted_at/prev_reset);
//  - reset moved after the old window ended -> normal rollover, events clear.
import { getUserKv, setUserKv } from './db.js';

const isNum = (v) => v !== null && v !== '' && v !== undefined && Number.isFinite(Number(v));
const obj = (v) => v && typeof v === 'object' && !Array.isArray(v);

// Every window in a bridge claude_usage payload keyed "pool.<win>" / "<tier>.<win>".
function windowsOf(r) {
  const wins = {};
  if (obj(r.windows)) for (const [k, w] of Object.entries(r.windows)) wins['pool.' + k] = w;
  if (obj(r.tiers)) for (const [tn, tier] of Object.entries(r.tiers)) if (obj(tier?.windows)) for (const [k, w] of Object.entries(tier.windows)) wins[`${tn}.${k}`] = w;
  return wins;
}

// The next stored entry for one window given the previous one (e) and the fresh reading.
function nextEntry(e, util, reset, now) {
  const next = { reset, util, at: now };
  if (!e || e.reset === undefined || e.util === undefined) return next;
  if (Math.abs(Number(e.reset) - reset) < 60) { // same window; headers round to 2 decimals
    if (util < Number(e.util) - 0.02) { next.rebased_at = now; next.rebased_from = Number(e.util); } else {
      for (const f of ['rebased_at', 'rebased_from']) if (e[f] !== undefined) next[f] = e[f];
    }
    if (e.shifted_at !== undefined && e.prev_reset !== undefined) { next.shifted_at = e.shifted_at; next.prev_reset = e.prev_reset; }
  } else if (now < Number(e.reset) - 60) { next.shifted_at = now; next.prev_reset = Number(e.reset); }
  return next;
}

// Mutates the payload: adds `anchors` ({} when no window has an active event) and persists the new anchors.
export function trackAnchors(uid, r, now = Math.floor(Date.now() / 1000)) {
  const stored = getUserKv(uid, 'bp_usage_anchors', {});
  const store = obj(stored) ? stored : {};
  const exposed = {};
  for (const [key, w] of Object.entries(windowsOf(r))) {
    if (!obj(w) || !isNum(w.utilization) || !isNum(w.reset)) continue;
    const next = nextEntry(obj(store[key]) ? store[key] : null, Number(w.utilization), Number(w.reset), now);
    store[key] = next;
    const ev = Object.fromEntries(['rebased_at', 'rebased_from', 'shifted_at', 'prev_reset'].filter((f) => next[f] !== undefined).map((f) => [f, next[f]]));
    if (Object.keys(ev).length) exposed[key] = ev;
  }
  setUserKv(uid, 'bp_usage_anchors', store);
  r.anchors = exposed;
  return r;
}

// The last good reading, kept per member (user_kv bp_usage_last) so the usage bars still show something true while the workspace is
// asleep (the reading comes from the member's own workspace, which is never woken for it) and after an app restart.
export const saveReading = (uid, r) => setUserKv(uid, 'bp_usage_last', r);
// -> a copy of the stored reading as it stands NOW, or null: a window whose end has passed reads 0 (nothing can have been used in
// the new window from a workspace that is asleep; use elsewhere on the same Claude account is not seen, the reading says when it is from).
export function storedReading(uid, now = Math.floor(Date.now() / 1000)) {
  const r = getUserKv(uid, 'bp_usage_last', null);
  if (!obj(r) || (!obj(r.five_hour) && !obj(r.windows))) return null;
  const age = (v) => {
    if (Array.isArray(v)) return v.map(age);
    if (!obj(v)) return v;
    const o = {}; for (const [k, x] of Object.entries(v)) o[k] = age(x);
    if (isNum(o.reset) && isNum(o.utilization) && Number(o.reset) <= now) { o.utilization = 0; o.reset = null; o.status = 'allowed'; }
    return o;
  };
  return age(r);
}
