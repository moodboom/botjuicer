// productStore.js: hot updates of the product's own sandbox files (2026-11-10: updates reach the RUNNING system fast, without
// any hiccup). The bundle (productBundle.js) is published into the shared Claude Code store volume, which every sandbox already mounts
// read-only at /opt/mam/claude:   <store>/product/versions/<hash>/...   +   <store>/product/current -> versions/<hash>.
// Inside a sandbox, /usr/local/bin/<tool> is `mam-shim`: it runs product/current/bin/<tool> when present, else the copy baked into the
// image (/opt/mam/image). So an APP roll alone updates claw-attach, the hooks, mam-chatd, the skills ... in every RUNNING sandbox:
// scripts and hooks are resolved per use; mam-chatd notices the flip, exits when idle and its respawn loop refreshes the home's
// product files and starts the new daemon. No container is restarted and no terminal session is touched.
// `<store>/product/disabled` (cli.js `product disable`) sends every sandbox back to its image copy at once - the way out of a bad bundle.
import { existsSync, mkdirSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { available, buildBundle, bundleHash } from './productBundle.js';
import { kick as mirror } from './storeMirror.js';

const env = () => process.env;
const KEEP = 3; // versions kept besides `current`: a long-running process may still be executing an older one
const root = () => (env().MAM_CLAUDE_STORE ? join(env().MAM_CLAUDE_STORE, 'product') : '');
export const enabled = () => !!root() && existsSync(env().MAM_CLAUDE_STORE) && available();
const current = () => { try { return readlinkSync(join(root(), 'current')).replace(/^versions\//, ''); } catch { return ''; } };

export function status() {
  if (!enabled()) return { enabled: false, current: '', bundle: available() ? bundleHash() : '', disabled: false, versions: [] };
  let versions = [];
  try { versions = readdirSync(join(root(), 'versions')).filter((n) => !n.startsWith('.')); } catch { /* none yet */ }
  return { enabled: true, current: current(), bundle: bundleHash(), disabled: existsSync(join(root(), 'disabled')), versions };
}

export function setDisabled(on) {
  if (!enabled()) throw new Error('product store not configured (MAM_CLAUDE_STORE unset, or this image carries no sandbox/ bundle)');
  mkdirSync(root(), { recursive: true });
  if (on) writeFileSync(join(root(), 'disabled'), new Date().toISOString() + '\n'); else rmSync(join(root(), 'disabled'), { force: true });
  mirror();
  return on;
}

// Publish this app's bundle and point `current` at it. Idempotent; never throws (a store problem must not keep the app from booting).
export function publish({ log = console.log } = {}) {
  if (!enabled()) return null;
  try {
    const v = bundleHash();
    const dir = join(root(), 'versions', v);
    mkdirSync(join(root(), 'versions'), { recursive: true });
    if (!existsSync(join(dir, 'VERSION'))) { // build beside, then rename: a sandbox never sees a half-written version
      const tmp = join(root(), 'versions', `.tmp-${process.pid}`);
      rmSync(tmp, { recursive: true, force: true });
      buildBundle(tmp);
      rmSync(dir, { recursive: true, force: true });
      renameSync(tmp, dir);
    }
    const was = current();
    if (was !== v) {
      const tmp = join(root(), `.current-${process.pid}`);
      rmSync(tmp, { force: true });
      symlinkSync(join('versions', v), tmp);
      renameSync(tmp, join(root(), 'current')); // atomic flip
      log(`product store: ${was || 'none'} -> ${v} (running sandboxes pick it up; no restart)`);
    }
    const old = readdirSync(join(root(), 'versions')).filter((n) => n !== v && !n.startsWith('.'))
      .map((n) => ({ n, t: statSync(join(root(), 'versions', n)).mtimeMs })).sort((a, b) => b.t - a.t).slice(KEEP);
    for (const o of old) rmSync(join(root(), 'versions', o.n), { recursive: true, force: true });
    if (was !== v) mirror();
    return v;
  } catch (e) { log(`product store: publish failed: ${e.message}`); return null; }
}
