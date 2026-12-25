import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const T = await import('../../server/lib/themes.js');
beforeEach(async () => { await freshDb(); });

test('THEMES has the seven palettes, each with the full token set', () => {
  assert.deepEqual(Object.keys(T.THEMES), ['bitpost', 'periwinkle', 'mint', 'paper', 'midnight', 'forest', 'graphite']);
  const keys = Object.keys(T.THEMES.bitpost.t);
  assert.equal(keys.length, 21);
  for (const th of Object.values(T.THEMES)) {
    assert.deepEqual(Object.keys(th.t), keys);
    assert.ok(['light', 'dark'].includes(th.mode));
    for (const v of Object.values(th.t)) assert.match(v, /^#[0-9a-f]{6}$/i);
  }
});

test('themeCss: one html[data-bp-theme] block per theme with color-scheme by mode', () => {
  const css = T.themeCss();
  assert.equal(css.trim().split('\n').length, 7);
  assert.match(css, /html\[data-bp-theme="paper"\]\{--bg:#f5f0e6;/);
  assert.match(css, /data-bp-theme="paper"\][^\n]*color-scheme:light;\}/);
  assert.match(css, /data-bp-theme="bitpost"\][^\n]*color-scheme:dark;\}/);
});

test('themeNow: the user\'s stored theme, else the default clock in their zone; bitpost for anonymous', async () => {
  const u = await addUser();
  const noon = new Date('2026-07-01T16:10:00Z'); // 12:10 in New York, 18:10 in Paris
  assert.equal(T.themeNow(u.id, noon), 'periwinkle');
  assert.equal(T.setTz(u.id, 'Not/AZone'), false);
  assert.equal(T.setTz(u.id, 'Europe/Paris'), true);
  assert.equal(T.themeNow(u.id, noon), 'forest');
  db.setUserKv(u.id, 'theme', 'mint');
  assert.equal(T.themeNow(u.id), 'mint');
  db.setUserKv(u.id, 'theme', 'nope');
  assert.equal(T.themeNow(u.id, noon), 'forest');
  assert.equal(T.themeNow(null), 'bitpost');
  assert.equal(T.themeNow(0), 'bitpost');
});

test('themeHeadScript embeds the clock palette id as JSON in a script tag', () => {
  const s = T.themeHeadScript('mint');
  assert.match(s, /^<script>.*<\/script>$/);
  assert.match(s, /id="mint";/);
  assert.match(s, /setAttribute\('data-bp-theme',id\)/);
});

test('themesBoot lists id/name/mode and a 7-colour swatch per theme', () => {
  const b = T.themesBoot();
  assert.equal(b.length, 7);
  assert.deepEqual(Object.keys(b[0]), ['id', 'name', 'mode', 'sw']);
  assert.equal(b[0].sw.length, 7);
  assert.equal(b[0].sw[0], T.THEMES.bitpost.t.bg);
  assert.equal(b[1].mode, 'light');
});

test('day clock: the last slot at or before local time wins, the last slot carries over midnight, bad specs throw', () => {
  const s = T.parseSchedule('09:25=paper, 07:00=midnight,21:55=bitpost', 'America/New_York');
  assert.deepEqual(s.slots.map((x) => x[0]), ['07:00', '09:25', '21:55']);
  const at = (iso) => T.scheduledTheme(s, new Date(iso));
  assert.equal(at('2026-11-05T12:00:00Z'), 'midnight'); // 07:00 EST
  assert.equal(at('2026-11-05T14:30:00Z'), 'paper');    // 09:30 EST
  assert.equal(at('2026-11-05T05:00:00Z'), 'bitpost');  // 00:00 EST: yesterday's last slot
  assert.equal(at('2026-11-06T03:00:00Z'), 'bitpost');  // 22:00 EST
  assert.throws(() => T.parseSchedule('25:00=paper', 'UTC'), /bad time/);
  assert.throws(() => T.parseSchedule('07:00=nope', 'UTC'), /unknown theme/);
  assert.throws(() => T.parseSchedule('07:00=paper', 'Mars/Base'), /time zone/);
  assert.equal(T.scheduledTheme({ tz: 'UTC', slots: [] }), '');
});

test('themeNow: the day clock beats the stored theme; clearing it falls back', async () => {
  const u = await addUser();
  db.setUserKv(u.id, 'theme', 'forest');
  assert.equal(T.themeNow(u.id), 'forest');
  T.setSchedule(u.id, T.parseSchedule('00:00=mint', 'UTC'));
  assert.equal(T.themeNow(u.id), 'mint');
  T.setSchedule(u.id, null);
  assert.equal(T.themeNow(u.id), 'forest');
});

test('themeHeadScript with slots: the browser picks the slot in force at ITS local time (the public welcome page has no member zone)', () => {
  const s = T.themeHeadScript('bitpost', T.DEFAULT_SLOTS);
  const body = s.replace(/^<script>|<\/script>$/g, '');
  const at = (h, m, store = {}) => {
    let got = '';
    class D { getHours() { return h; } getMinutes() { return m; } }
    new Function('localStorage', 'document', 'Date', 'window', body)(
      { getItem: (k) => store[k] ?? null }, { documentElement: { setAttribute: (_k, v) => { got = v; } } }, D, {});
    return got;
  };
  assert.equal(at(3, 0), 'bitpost'); // before the first slot: the last one carries over midnight
  assert.equal(at(7, 0), 'midnight');
  assert.equal(at(10, 30), 'paper');
  assert.equal(at(12, 55), 'mint');
  assert.equal(at(23, 59), 'bitpost');
  assert.equal(at(10, 30, { bp_theme_mode: 'dark', bp_theme_dark: 'forest' }), 'forest'); // a device preference still wins
});
