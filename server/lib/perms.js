// perms.js: per-member permissions (table user_permissions, migration 003). A closed set: `admin` (the site admin role), `operator` (whoever runs the install; unlocks its site extension), and the
// resource waivers that lift one tier limit each (applied by tiers.js limitsOf), `lan_access` (which sandbox network the container joins), and `tool_<name>` (managed tools, derived from the registry server/lib/tools.json). users.role is a MIRROR of `admin`, kept in
// step by triggers in both directions, so there is one truth however it is written. Limit changes apply at the next sandbox start.
import { all, get, run } from './db.js';
import { REGISTRY } from './toolsRegistry.js';

export const PERMS = {
  admin: 'operator: terminals/projects for any host, usage, admin routes',
  operator: 'site operator: whoever runs the install; unlocks the site extension (MAM_EXT_DIR: routes, assets, UI). Not implied by admin',
  unlimited_cpu: 'no CPU limit on the sandbox',
  unlimited_disk: 'no disk quota on the sandbox home (XFS homes mode)',
  unlimited_memory: 'no memory limit on the sandbox',
  unlimited_sessions: 'no cap on concurrent terminal sessions',
  unlimited_tools: 'no per-member limits on the managed tools (the registry `limits`: mail per_day / recipients / attach_mb; the site-wide caps still apply)',
  lan_access: 'the sandbox may reach the LAN / private networks (never the cloud metadata service); applies at the next start',
  shares: 'the sandbox mounts the site\'s network shares (MAM_SANDBOX_SHARES, each at /mnt/<name>); applies at the next start',
  billing_exempt: 'no Stripe subscription needed (billing on): the member passes the billing gate without one',
  // tool_<name>: one per managed tool (server/lib/tools.json, docs/design/tooling.md): the tool is ON for this member beyond their tier's defaults
  ...Object.fromEntries(Object.values(REGISTRY).map((t) => [t.perm, `managed tool: ${t.desc}; applies at the next start`])),
};
export const knownPerms = () => Object.keys(PERMS);
export const knownList = () => knownPerms().join(', ');

export const permsOf = (uid) => all('SELECT perm FROM user_permissions WHERE uid = :uid ORDER BY perm', { uid: Number(uid) }).map((r) => r.perm);
export const hasPerm = (uid, perm) => !!get('SELECT 1 AS x FROM user_permissions WHERE uid = :uid AND perm = :perm', { uid: Number(uid), perm });
export const isAdmin = (user) => !!user && hasPerm(user.id, 'admin');

function check(perm) {
  if (!PERMS[perm]) throw new Error(`unknown permission ${perm} (known: ${knownList()})`);
}
// Grant (idempotent; returns true when newly granted). granted_by = the granting user's id, null for the CLI.
export function grantPerm(uid, perm, by = null) {
  check(perm);
  return run('INSERT OR IGNORE INTO user_permissions (uid, perm, granted_at, granted_by) VALUES (:uid, :perm, unixepoch(), :by)',
    { uid: Number(uid), perm, by }).changes > 0;
}
// Revoke (idempotent; returns true when it was held).
export function revokePerm(uid, perm) {
  check(perm);
  return run('DELETE FROM user_permissions WHERE uid = :uid AND perm = :perm', { uid: Number(uid), perm }).changes > 0;
}
