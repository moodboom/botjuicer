// themes.js: the selectable appearance themes as data. Replaces journal-app/includes/themes.php
// (bp_themes, bp_theme_css, bp_theme_head_script, bp_themes_boot, bp_theme_now).
import { getUserKv, setUserKv, delUserKv } from './db.js';
import { nonceAttr } from './csp.js';

// Token order shared by every row of THEMES (the CSS custom properties, without the leading --).
const KEYS = ["bg", "bg2", "panel", "panel-2", "line", "ink", "ink-dim", "accent", "accent-dim", "done", "ok", "warn", "bad", "g-todo", "g-journal", "g-project", "g-off", "g-edge", "g-elink", "g-etree", "g-ement"];

// id, display name, mode, then the token values in KEYS order.
const ROWS = [
  ["bitpost", "Bitpost", "dark", "#14161a", "#14161a", "#1d2026", "#23272f", "#2e333d", "#e7e9ee", "#9aa1ad", "#6ea8fe", "#2b3a55", "#3fb950", "#34d399", "#fbbf24", "#f87171", "#6ea8fe", "#34d399", "#fbbf24", "#4b5563", "#3a4150", "#6ea8fe", "#aab3c2", "#8b93a3"],
  ["periwinkle", "Periwinkle", "light", "#e8edfb", "#d9e1f6", "#f8faff", "#eef2fc", "#c3cde6", "#161b2b", "#556178", "#2f5fd0", "#dfe6f7", "#1f8a45", "#1f8a45", "#b87b05", "#c62f3d", "#1b86a0", "#1f8a45", "#b87b05", "#c3cde6", "#d5dcef", "#2f5fd0", "#3a4560", "#556178"],
  ["mint", "Mint", "light", "#e6f4e8", "#d7ecdc", "#f6fcf7", "#eaf6ed", "#bcd8c3", "#122016", "#516c59", "#1e7a3e", "#d9ebdd", "#1e7a3e", "#1e7a3e", "#a8720a", "#c0392b", "#0f7d8f", "#1e7a3e", "#a8720a", "#bcd8c3", "#d0e5d5", "#1e7a3e", "#2f4a37", "#516c59"],
  ["paper", "Paper", "light", "#f5f0e6", "#ece4d6", "#fdfbf6", "#f4eee2", "#d8ccb8", "#241d16", "#6b5c4d", "#b4502a", "#ebe2d2", "#3c7d2c", "#3c7d2c", "#9a7000", "#b8322e", "#2a7a8c", "#3c7d2c", "#9a7000", "#d8ccb8", "#e4dac9", "#b4502a", "#4a3f33", "#6b5c4d"],
  ["midnight", "Midnight", "dark", "#081d4d", "#2b1440", "#13224f", "#1c2d62", "#35478a", "#e4e9f7", "#8c98bf", "#00cddb", "#243673", "#3ddc84", "#3ddc84", "#f2c94c", "#ff7a8a", "#7cc4ff", "#3ddc84", "#f2c94c", "#35478a", "#28386f", "#00cddb", "#b8c2e0", "#8c98bf"],
  ["forest", "Forest", "dark", "#11151f", "#12290f", "#182420", "#1f3128", "#365a3e", "#e3ede4", "#86a08b", "#3ddc84", "#233d2a", "#3ddc84", "#3ddc84", "#f0c14b", "#ff7a7a", "#66c7e6", "#3ddc84", "#f0c14b", "#365a3e", "#28432f", "#3ddc84", "#b5c9b8", "#86a08b"],
  ["graphite", "Graphite", "dark", "#15181d", "#0f1114", "#1d2127", "#262b33", "#3a414d", "#e8eaee", "#8b93a1", "#5eb3ff", "#2b313a", "#4cd47a", "#4cd47a", "#ffc857", "#ff6b6b", "#5ed3e6", "#4cd47a", "#ffc857", "#3a414d", "#2c323b", "#5eb3ff", "#bcc2cc", "#8b93a1"],
];

// bp_themes(): id -> { name, mode, t: {token: value} }.
export const THEMES = Object.fromEntries(ROWS.map(([id, name, mode, ...vals]) =>
  [id, { name, mode, t: Object.fromEntries(KEYS.map((k, i) => [k, vals[i]])) }]));

// bp_theme_css(): one html[data-bp-theme=...] token block per theme.
export function themeCss() {
  return Object.entries(THEMES).map(([id, th]) =>
    `html[data-bp-theme="${id}"]{${Object.entries(th.t).map(([k, v]) => `--${k}:${v};`).join('')}color-scheme:${th.mode === 'light' ? 'light' : 'dark'};}`).join('\n') + '\n';
}

// The day clock: user_kv `theme_schedule`
// = {tz, slots: [["HH:MM", themeId], ...]} sorted by time. The slot in force is the last one at or before the member's local
// time, else the day's last slot (it carries over midnight). Evaluated per request - no cron, the same on every host.
export const KV_SCHEDULE = 'theme_schedule';
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const validTz = (tz) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } };

// "07:00=midnight,09:25=paper" + tz -> the stored shape; throws with the reason on a bad time, theme or zone.
export function parseSchedule(spec, tz) {
  if (!validTz(tz)) throw new Error(`unknown time zone ${tz}`);
  const slots = String(spec || '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const [at, id] = s.split('=').map((x) => (x || '').trim());
    if (!HHMM.test(at)) throw new Error(`bad time ${at} (HH:MM, 24 h)`);
    if (!THEMES[id]) throw new Error(`unknown theme ${id} (known: ${Object.keys(THEMES).join(', ')})`);
    return [at, id];
  }).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  if (!slots.length) throw new Error('no slots');
  return { tz, slots };
}

// The scheduled palette id at `now`, or '' for no / a broken schedule.
export function scheduledTheme(sched, now = new Date()) {
  const slots = Array.isArray(sched?.slots) ? sched.slots.filter((s) => HHMM.test(s?.[0]) && THEMES[s?.[1]]) : [];
  if (!slots.length || !validTz(sched.tz)) return '';
  const hm = new Intl.DateTimeFormat('en-GB', { timeZone: sched.tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
  let id = slots[slots.length - 1][1];
  for (const [at, t] of slots) if (at <= hm) id = t;
  return id;
}

export const getSchedule = (uid) => getUserKv(uid, KV_SCHEDULE, null);

// The clock every member starts on (2026-11-21: no palette step in the wizard; a new member gets one fixed day of palettes),
// run in the member's own time zone: user_kv `tz`, sent by the browser when the wizard closes; New York until then.
export const KV_TZ = 'tz';
export const DEFAULT_TZ = 'America/New_York';
export const DEFAULT_SLOTS = [['07:00', 'midnight'], ['09:25', 'paper'], ['11:55', 'periwinkle'], ['12:55', 'mint'], ['15:45', 'midnight'], ['17:30', 'forest'], ['21:55', 'bitpost']];
export function setTz(uid, tz) { if (typeof tz === 'string' && tz.length <= 64 && validTz(tz)) { setUserKv(uid, KV_TZ, tz); return true; } return false; }
export function defaultSchedule(uid) {
  const tz = getUserKv(uid, KV_TZ, '');
  return { tz: typeof tz === 'string' && tz && validTz(tz) ? tz : DEFAULT_TZ, slots: DEFAULT_SLOTS };
}
export function setSchedule(uid, sched) { if (sched) setUserKv(uid, KV_SCHEDULE, sched); else delUserKv(uid, KV_SCHEDULE); }

// bp_theme_now(): the palette id for a user: their day clock when set, else user_kv 'theme', else the default clock;
// anonymous -> 'bitpost'.
export function themeNow(uid, now = new Date()) {
  const sched = uid ? scheduledTheme(getSchedule(uid), now) : '';
  if (sched) return sched;
  const id = uid ? getUserKv(uid, 'theme', '') : '';
  if (THEMES[id]) return id;
  return (uid && scheduledTheme(defaultSchedule(uid), now)) || 'bitpost';
}

// bp_theme_head_script(): pre-paint <script> stamping data-bp-theme from localStorage or the clock palette.
// `slots` (optional, [["HH:MM", id], ...]) = a day clock the BROWSER evaluates in its own local time: the public welcome page has
// no member and so no stored zone, and it must not flash dark at noon. Without it, "schedule" mode stamps `nowId`.
export function themeHeadScript(nowId, slots = null, nonce = '') {
  const clock = slots
    ? 'var n=new Date(),hm=("0"+n.getHours()).slice(-2)+":"+("0"+n.getMinutes()).slice(-2),s=' + JSON.stringify(slots)
      + ';id=s[s.length-1][1];for(var i=0;i<s.length;i++)if(s[i][0]<=hm)id=s[i][1];'
    : 'id=' + JSON.stringify(nowId) + ';';
  return `<script${nonceAttr(nonce)}>` + "(function(){try{var m=localStorage.getItem('bp_theme_mode')||'schedule',l=localStorage.getItem('bp_theme_light')||'periwinkle',d=localStorage.getItem('bp_theme_dark')||'bitpost',id;if(m==='schedule'){" + clock + "}else{var dk=m==='dark'||(m==='system'&&window.matchMedia&&matchMedia('(prefers-color-scheme: dark)').matches);id=dk?d:l;}document.documentElement.setAttribute('data-bp-theme',id);}catch(e){document.documentElement.setAttribute('data-bp-theme'," + JSON.stringify(nowId) + ");}})();</script>";
}

// bp_themes_boot(): theme metadata rows for the client picker (BP_BOOT.themes).
export function themesBoot() {
  return Object.entries(THEMES).map(([id, th]) => {
    const t = th.t;
    return { id, name: th.name, mode: th.mode, sw: [t.bg, t.bg2, t.accent, t.done, t.warn, t.bad, t.panel] };
  });
}
