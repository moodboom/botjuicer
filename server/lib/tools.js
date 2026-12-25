// tools.js: which managed tools a member has (docs/design/tooling.md T1). Effective tools = the tier's defaults (registry `tiers`) ∪ the
// member's granted tool_* perms, minus the site-wide kill switch: MAM_TOOLS_DISABLED (comma list, the boot-time default) UNION the
// site_kv row `tools_disabled` (a JSON list, runtime-writable: `node server/cli.js tools disable|enable <tool>`, no restart; T3).
// Image/pack changes apply at the next sandbox start; the mail gateway checks it per request, so a switch-off is immediate there.
import { getSiteKv } from './db.js';
import { hasPerm, permsOf } from './perms.js';
import { tierOf } from './tiers.js';
import { probationUntil } from './mailpolicy.js';
import { PACKS_ENV, REGISTRY, VARIANT_CHAIN, packNames, registryEnv, toolNames, validateRegistry, variantImage, variants } from './toolsRegistry.js';

export { PACKS_ENV, REGISTRY, VARIANT_CHAIN, packNames, registryEnv, toolNames, validateRegistry, variantImage, variants };

const fromKv = () => { try { const v = getSiteKv('tools_disabled', []); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } }; // no DB open (pure callers) = env only
export const disabled = () => new Set([...String(process.env.MAM_TOOLS_DISABLED || '').split(','), ...fromKv()].map((s) => s.trim()).filter(Boolean));

// PURE core: tier name + granted perms + kill-switch set -> enabled tool names (registry order).
export function resolveTools(tier, perms, off = new Set(), reg = REGISTRY) {
  return Object.entries(reg).filter(([n, t]) => !off.has(n) && (t.tiers.includes(tier) || perms.includes(t.perm))).map(([n]) => n);
}
export const toolsOf = (uid) => resolveTools(tierOf(uid).name, permsOf(uid), disabled());

// The highest image variant the given tools need ('' = base image).
export function variantOf(names, reg = REGISTRY, chain = VARIANT_CHAIN) {
  let best = -1;
  for (const n of names) if (reg[n]?.kind === 'image') best = Math.max(best, chain.indexOf(reg[n].variant));
  return best < 0 ? '' : chain[best];
}
export const variantFor = (uid) => variantOf(toolsOf(uid));

// KEY=VALUE for the container Env, from the enabled tools.
// MAM_TOOL_PACKS is the one key several tools share: their values merge into one comma list (registry order), so two packs are ONE entry.
export function envOf(names, reg = REGISTRY) {
  const out = new Map();
  for (const n of names) {
    for (const [k, v] of Object.entries(reg[n]?.env ?? {})) out.set(k, k === PACKS_ENV && out.has(k) ? `${out.get(k)},${v}` : v);
  }
  return [...out].map(([k, v]) => `${k}=${v}`);
}
export const envFor = (uid) => envOf(toolsOf(uid));

// Probation end for one member (0 = none): MAM_MAIL_PROBATION_DAYS (default 7; 0 disables), lifted by an explicit tool_mail grant or unlimited_tools.
export const probationOf = (uid, user, env = process.env) => probationUntil({
  createdAt: user.created_at, days: env.MAM_MAIL_PROBATION_DAYS === undefined || env.MAM_MAIL_PROBATION_DAYS === '' ? undefined : Number(env.MAM_MAIL_PROBATION_DAYS),
  granted: permsOf(uid).includes('tool_mail'), unlimited: hasPerm(uid, 'unlimited_tools'),
});
