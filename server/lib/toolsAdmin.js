// toolsAdmin.js: the admin view/edit of the managed tools, shared by server/cli.js and the admin routes (routes/admin.js) so the two
// never drift (docs/design/tooling.md T4). Registry + per-tier defaults, the runtime kill switch (site_kv `tools_disabled`), the members
// table with effective tools and usage, and the gateway health probe.
import { all, getSiteKv, setSiteKv } from './db.js';
import { permsOf } from './perms.js';
import { tierOf, tiers } from './tiers.js';
import { usageOf } from './toolevents.js';
import { hooks } from './modules.js';
import { REGISTRY, disabled, probationOf, toolsOf, variantFor } from './tools.js';

// The registry with the tiers each tool is ON for by default (a tier name that no longer exists is dropped: MAM_TIERS can rename).
export function registryView(reg = REGISTRY) {
  const names = Object.keys(tiers());
  return Object.entries(reg).map(([name, t]) => ({
    name, kind: t.kind, variant: t.variant || '', perm: t.perm, desc: t.desc, tiers: names.filter((x) => t.tiers.includes(x)), limits: t.limits || null,
  }));
}

// Flip one tool's site-wide kill switch; throws on an unknown tool. Returns the sorted site_kv list (MAM_TOOLS_DISABLED env is separate).
export function setToolDisabled(tool, off) {
  if (!REGISTRY[tool]) throw new Error(`unknown tool ${tool || '(none)'} (known: ${Object.keys(REGISTRY).join(', ')})`);
  const cur = new Set(getSiteKv('tools_disabled', []));
  if (off) cur.add(tool); else cur.delete(tool);
  const list = [...cur].sort();
  setSiteKv('tools_disabled', list);
  return list;
}
export const disabledView = () => ({ site: getSiteKv('tools_disabled', []), env: String(process.env.MAM_TOOLS_DISABLED || '').split(',').map((s) => s.trim()).filter(Boolean), effective: [...disabled()].sort() });

// One row per member, oldest first. usage = {tool: {today, week}} (tool_events; today = since 00:00 UTC).
export function membersView() {
  return all('SELECT id, email, display_name, verified_at, created_at FROM users ORDER BY id').map((u) => hooks.merge('adminMember', {
    uid: u.id, email: u.email, name: u.display_name || '', verified: !!u.verified_at, tier: tierOf(u.id).name, perms: permsOf(u.id),
    mailBlocked: null, probationUntil: probationOf(u.id, u), // marker {at, feedback, detail} | null (the mail-ses module's `adminMember` answer); epoch s | 0
    tools: toolsOf(u.id), variant: variantFor(u.id) || 'base',
    usage: Object.fromEntries(usageOf(u.id).map((r) => [r.tool, { today: r.today, week: r.d7 }])),
  }, u.id)); // adminMember(uid): the modules' own fields of a row
}

// The mail gateway's /health (no auth, no secrets) within 2 s; any failure = {ok:false, reason}. `fetchImpl` is injectable for tests.
export async function mailHealth(fetchImpl = fetch, url = `${REGISTRY.mail?.env?.MAM_MAIL_URL || 'http://mailgw:7690'}/health`) {
  try {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return { ok: false, reason: `HTTP ${r.status}` };
    return await r.json();
  } catch (e) { return { ok: false, reason: e?.name === 'TimeoutError' ? 'timeout (2 s)' : String(e?.message || e).slice(0, 120) }; }
}
