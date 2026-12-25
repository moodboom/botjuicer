// cron.js: the cron dialect of the scheduled jobs (docs/design/schedule.md), own code, PURE (no DB, no clock unless asked).
// 5 fields `min hour dom mon dow`: `*`, lists `1,5`, ranges `1-5`, steps `*/15` `10-40/10` `5/20`, month names (jan..dec) and weekday names
// (sun..sat; 0 and 7 are both Sunday), and the macros @hourly @daily @weekly @monthly. Day-of-month and day-of-week are OR-ed when BOTH are
// restricted (a field that starts with `*` is unrestricted), as in classic cron. Times are WALL-CLOCK times in the job's IANA zone:
// 09:00 stays 09:00 across DST; a time that spring-forward skips does not fire, a repeated one (fall-back) fires once (its first pass).
const MACROS = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *' };
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const FIELDS = [
  { name: 'minute', lo: 0, hi: 59 },
  { name: 'hour', lo: 0, hi: 23 },
  { name: 'day of month', lo: 1, hi: 31 },
  { name: 'month', lo: 1, hi: 12, names: MONTHS, base: 1 },
  { name: 'day of week', lo: 0, hi: 7, names: DAYS, base: 0 },
];

const bad = (msg) => { const e = new Error(msg); e.code = 'bad_cron'; return e; };

function value(tok, f) {
  if (/^\d+$/.test(tok)) {
    const n = Number(tok);
    if (n < f.lo || n > f.hi) throw bad(`${f.name}: ${n} is out of range ${f.lo}-${f.hi}`);
    return n;
  }
  const i = f.names ? f.names.indexOf(tok.toLowerCase()) : -1;
  if (i < 0) throw bad(`${f.name}: "${tok}" is not a number${f.names ? ' or a name' : ''}`);
  return i + f.base;
}

// One field -> Set of its values (day of week folded 7 -> 0).
function parseField(text, f) {
  const out = new Set();
  for (const part of text.split(',')) {
    if (!part) throw bad(`${f.name}: empty list item`);
    const [range, step, ...extra] = part.split('/');
    if (extra.length) throw bad(`${f.name}: bad step in "${part}"`);
    let a, b;
    if (range === '*') { a = f.lo; b = f.name === 'day of week' ? 6 : f.hi; }
    else if (range.includes('-')) {
      const r = range.split('-');
      if (r.length !== 2) throw bad(`${f.name}: bad range "${range}"`);
      a = value(r[0], f); b = value(r[1], f);
      if (a > b) throw bad(`${f.name}: range ${range} runs backwards`);
    } else { a = value(range, f); b = step === undefined ? a : f.hi; }
    let s = 1;
    if (step !== undefined) {
      if (!/^\d+$/.test(step) || Number(step) < 1) throw bad(`${f.name}: step must be a positive number`);
      s = Number(step);
    }
    for (let v = a; v <= b; v += s) out.add(f.name === 'day of week' && v === 7 ? 0 : v);
  }
  return out;
}

// -> {min, hour, dom, mon, dow (Sets), domStar, dowStar}; throws Error code bad_cron with a member-readable message.
export function parse(expr) {
  let text = String(expr ?? '').trim().replace(/\s+/g, ' ');
  if (text.startsWith('@')) {
    text = MACROS[text.toLowerCase()];
    if (!text) throw bad(`unknown macro ${String(expr).trim()} (use @hourly @daily @weekly @monthly)`);
  }
  const parts = text.split(' ');
  if (parts.length !== 5) throw bad(`need 5 fields (minute hour day-of-month month day-of-week), got ${text ? parts.length : 0}`);
  const [min, hour, dom, mon, dow] = parts.map((p, i) => parseField(p, FIELDS[i]));
  return { min, hour, dom, mon, dow, domStar: parts[2].startsWith('*'), dowStar: parts[4].startsWith('*') };
}
export const validCron = (expr) => { try { parse(expr); return true; } catch { return false; } };

// ---- zones: wall-clock <-> epoch ----
const fmts = new Map();
const fmt = (tz) => {
  let f = fmts.get(tz);
  if (!f) { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }); fmts.set(tz, f); }
  return f;
};
export function validTz(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try { fmt(tz); return true; } catch { return false; }
}
// local wall-clock parts of an epoch (ms) in tz
function wall(ms, tz) {
  const p = {};
  for (const x of fmt(tz).formatToParts(ms)) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return { y: p.year, mo: p.month, d: p.day, h: p.hour % 24, mi: p.minute, s: p.second };
}
const offCache = new Map();
// zone offset (ms, local - UTC) at an epoch; cached per 15-minute bucket (every zone's transitions sit on 15-minute marks)
function offsetAt(ms, tz) {
  const key = `${tz}|${Math.floor(ms / 900000)}`;
  let o = offCache.get(key);
  if (o === undefined) {
    const t = Math.floor(ms / 900000) * 900000;
    const w = wall(t, tz);
    o = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - t;
    if (offCache.size > 20000) offCache.clear();
    offCache.set(key, o);
  }
  return o;
}
// The epochs (ms, ascending) whose wall clock in tz is exactly y-mo-d h:mi: [] for a skipped time, 2 for a repeated one.
function epochsOf(y, mo, d, h, mi, tz) {
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  const out = [];
  for (const probe of [naive - 86400000, naive, naive + 86400000]) {
    const e = naive - offsetAt(probe, tz);
    if (out.includes(e)) continue;
    const w = wall(e, tz);
    if (w.y === y && w.mo === mo && w.d === d && w.h === h && w.mi === mi) out.push(e);
  }
  return out.sort((a, b) => a - b);
}

const dim = (y, mo) => new Date(Date.UTC(y, mo, 0)).getUTCDate();
function dayMatches(c, y, mo, d) {
  if (!c.mon.has(mo)) return false;
  const dowOk = c.dow.has(new Date(Date.UTC(y, mo - 1, d)).getUTCDay());
  const domOk = c.dom.has(d);
  if (c.domStar || c.dowStar) return domOk && dowOk; // an unrestricted side matches everything, so AND is just the restricted side
  return domOk || dowOk; // both restricted: OR (classic cron)
}

// The first fire time (epoch ms) strictly after `afterMs`, or null when none within ~9 years (e.g. `0 0 31 2 *`). `c` may be a parsed expr.
export function next(expr, tz, afterMs) {
  const c = typeof expr === 'object' ? expr : parse(expr);
  if (!validTz(tz)) throw bad(`unknown time zone ${tz}`);
  const mins = [...c.min].sort((a, b) => a - b), hours = [...c.hour].sort((a, b) => a - b);
  const start = wall(afterMs, tz);
  let y = start.y, mo = start.mo, d = start.d;
  for (let n = 0; n < 366 * 9 + 2; n++) {
    if (dayMatches(c, y, mo, d)) {
      for (const h of hours) for (const mi of mins) {
        if (n === 0 && (h < start.h || (h === start.h && mi < start.mi))) continue; // earlier wall times on the first day cannot be after `afterMs`
        const e = epochsOf(y, mo, d, h, mi, tz)[0]; // a repeated wall time fires once: its first pass
        if (e !== undefined && e > afterMs) return e;
      }
    }
    d++;
    if (d > dim(y, mo)) { d = 1; mo++; if (mo > 12) { mo = 1; y++; } }
  }
  return null;
}

// The shortest gap in minutes between two consecutive fires over the next 7 days from `fromMs` (and, when fewer than two fall in that
// window, between the next two whenever they are). Infinity when the expression fires fewer than twice (it never fires, or is far apart).
export function minGapMinutes(expr, tz, fromMs = Date.now()) {
  const c = parse(expr);
  const end = fromMs + 7 * 86400000;
  const fires = [];
  let t = fromMs;
  while (fires.length < 10100) {
    const n = next(c, tz, t);
    if (n === null) break;
    if (n > end && fires.length >= 2) break;
    if (n > end && fires.length === 0) { fires.push(n); t = n; continue; } // nothing in the window: take the next two wherever they are
    if (n > end && fires.length === 1) { fires.push(n); break; }
    fires.push(n); t = n;
  }
  if (fires.length < 2) return Infinity;
  let gap = Infinity;
  for (let i = 1; i < fires.length; i++) gap = Math.min(gap, (fires[i] - fires[i - 1]) / 60000);
  return gap;
}

// A short English reading of an expression for the SPA ("every 15 minutes", "daily at 09:00"); the raw expression when it is not a common shape.
export function describe(expr) {
  let c;
  try { c = parse(expr); } catch { return String(expr || ''); }
  const raw = String(expr).trim();
  const two = (n) => String(n).padStart(2, '0');
  const only = (s) => (s.size === 1 ? [...s][0] : null);
  const all = (s, f) => s.size === (f.name === 'day of week' ? 7 : f.hi - f.lo + 1) || (f.name === 'day of week' && s.size === 7);
  const every = (s, lo, hi, n) => { const a = [...s].sort((x, y) => x - y); return a[0] === lo && a.length === Math.floor((hi - lo) / n) + 1 && a.every((v, i) => v === lo + i * n); };
  const daily = all(c.dom, FIELDS[2]) && all(c.mon, FIELDS[3]) && all(c.dow, FIELDS[4]);
  if (daily && all(c.hour, FIELDS[1])) {
    if (all(c.min, FIELDS[0])) return 'every minute';
    for (const n of [2, 3, 5, 10, 15, 20, 30]) if (every(c.min, 0, 59, n)) return `every ${n} minutes`;
    if (only(c.min) === 0) return 'every hour';
    if (only(c.min) !== null) return `hourly at :${two(only(c.min))}`;
  }
  if (only(c.min) !== null && only(c.hour) !== null) {
    const at = `${two(only(c.hour))}:${two(only(c.min))}`;
    if (daily) return `daily at ${at}`;
    if (all(c.dom, FIELDS[2]) && all(c.mon, FIELDS[3])) {
      const d = [...c.dow].sort((a, b) => a - b);
      if (d.join() === '1,2,3,4,5') return `weekdays at ${at}`;
      if (d.length === 1) return `${['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'][d[0]]} at ${at}`;
    }
    if (all(c.mon, FIELDS[3]) && all(c.dow, FIELDS[4]) && only(c.dom) !== null) return `monthly on day ${only(c.dom)} at ${at}`;
  }
  return raw;
}
