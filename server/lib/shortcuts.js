// The configurable keyboard shortcuts, server side: every id with its group and default, the key notation, the fixed keys and the
// conflict rule. KEEP IN SYNC with the SPA's SHORTCUTS registry (journal-app/dashboard/app.js; test/lib/shortcuts.test.js compares ids,
// labels, groups and defaults). A member's overrides are user_kv `shortcuts` { id: key } (routes/core.js POST prefs/shortcut).
// Notation: optional `Ctrl+`, `Alt+`, then a typed character (a bare printable: Shift implied, `<`, `A`) or a named key (ArrowLeft, F2)
// with optional `Shift+`; with Ctrl/Alt a LETTER is lowercase and Shift is explicit (`Ctrl+Shift+s`).
export const SHORTCUTS = [
  { id: 'switcher', label: 'Search or switch', group: 'Everywhere', def: 'Ctrl+k' },
  { id: 'checkpoint', label: 'Full checkpoint', group: 'Everywhere', def: 'Ctrl+Shift+s' },
  { id: 'pane_up', label: 'Upper pane', group: 'Everywhere', def: 'Ctrl+ArrowUp' },
  { id: 'pane_down', label: 'Lower pane', group: 'Everywhere', def: 'Ctrl+ArrowDown' },
  { id: 'day_prev', label: 'Previous day', group: 'Journal', def: '<' },
  { id: 'day_next', label: 'Next day', group: 'Journal', def: '>' },
  { id: 'task_done', label: 'Finish and log', group: 'Task', def: 'x' },
  { id: 'task_archive', label: 'Archive', group: 'Task', def: 'a' },
  { id: 'task_top', label: 'Move to top', group: 'Task', def: 't' },
  { id: 'task_bottom', label: 'Move to bottom', group: 'Task', def: 'b' },
  { id: 'cal_today', label: 'Today', group: 'Calendar', def: 't' },
  { id: 'cal_next', label: 'Next day', group: 'Calendar', def: 'j' },
  { id: 'cal_prev', label: 'Previous day', group: 'Calendar', def: 'k' },
  { id: 'cal_add_task', label: 'Add task', group: 'Calendar', def: 'a' },
  { id: 'cal_add_event', label: 'Add event', group: 'Calendar', def: 'e' },
  { id: 'cal_find', label: 'Find', group: 'Calendar', def: '/' },
  { id: 'term_address', label: 'Address bar', group: 'Terminal', def: 'Ctrl+l' },
];
// Keys the app itself uses and no action may take (the SPA's SHORTCUT_FIXED is the same list).
export const SHORTCUT_FIXED = ['Escape', 'Enter', 'Tab', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Ctrl+Enter', 'Ctrl+Shift+Enter', 'Ctrl+Shift+ArrowUp',
  'Ctrl+v', 'Ctrl+Shift+v', 'Ctrl+Shift+Delete', 'F5', 'F6', 'Alt+d'];
const KEY = /^(?:(?:Ctrl\+)?(?:Alt\+)?(?:Shift\+)?[A-Z][A-Za-z0-9]+|(?:Ctrl\+)?(?:Alt\+)?[^\s]|(?:Ctrl\+|Alt\+|Ctrl\+Alt\+)Shift\+[a-z])$/;
export const shortcutDef = (id) => SHORTCUTS.find((a) => a.id === id);
export const validShortcutKey = (k) => typeof k === 'string' && k.length <= 40 && KEY.test(k);
const norm = (k) => (/^[A-Za-z]$/.test(k) ? k.toLowerCase() : k); // a bare letter matches either case
const clash = (a, b) => a.group === b.group || a.group === 'Everywhere' || b.group === 'Everywhere';
// The effective key of every action: the default unless an override (not conflicting with another action's key) is set.
export function effectiveKeys(over) {
  const out = {}, ov = (a) => (over && typeof over[a.id] === 'string' && validShortcutKey(over[a.id]) ? norm(over[a.id]) : '');
  SHORTCUTS.forEach((a, i) => {
    const o = ov(a);
    // an earlier action's resolved key, or a later one's default (a later override checks itself when its turn comes), blocks it
    const taken = o && SHORTCUTS.some((b, j) => b !== a && clash(a, b) && norm(j < i ? out[b.id] : ov(b) ? '' : b.def) === o);
    out[a.id] = o && !taken && !SHORTCUT_FIXED.includes(o) ? o : a.def;
  });
  return out;
}
// null, or { code, message } when giving `id` the key (or '' = its default) would collide.
export function shortcutProblem(over, id, key) {
  const a = shortcutDef(id), k = norm(key || a.def);
  if (SHORTCUT_FIXED.includes(k)) return { code: 'shortcut_fixed', message: 'That key is used by the app.' };
  const eff = effectiveKeys(over);
  const b = SHORTCUTS.find((x) => x !== a && clash(a, x) && norm(eff[x.id]) === k);
  return b ? { code: 'shortcut_conflict', message: `Already used for ${b.label}.` } : null;
}
