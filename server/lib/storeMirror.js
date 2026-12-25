// storeMirror.js: the Claude Code store + the product store on a sandbox host APART from the app (docs/design/sandbox-host.md step 5).
// claudeStore.js and productStore.js keep writing the app's own store directory (MAM_CLAUDE_STORE) exactly as before; with
// MAM_STORE_MIRROR=1 the sandboxes mount the volume `<prefix>-claude` of ANOTHER machine, which the app cannot write. This module
// makes that volume say the same: a one-shot "store" helper container there (runtime/docker.js runStoreHelper; the proxy's third
// create shape) installs the wanted Claude Code version with npm ON that machine, unpacks the product bundle handed to it in its
// arguments, flips both `current` links atomically, sets the product `disabled` flag and prunes.
// Idempotent. Runs at boot (always), after every local change (kick), and again every 5 minutes while the last run failed or the
// wanted state moved. site_kv `store_mirror` = { want, have, at, error }.
// With several workspace hosts (docs/design/autoscale.md) EVERY host's volume is made to say the same, each on its own: host 1's record is
// `store_mirror` as ever, another host's is `store_mirror_h<id>`; a host that is stopped is skipped and synced the moment it comes up.
import { execFileSync } from 'node:child_process';
import { existsSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { getSiteKv, setSiteKv } from './db.js';
import * as hosts from './runtime/hosts.js';

const env = () => process.env;
export const enabled = () => env().MAM_STORE_MIRROR === '1' && !!env().MAM_CLAUDE_STORE && env().MAM_RUNTIME === 'docker';

const SEMVER = /^\d+\.\d+\.\d+$/, HASH = /^[0-9a-f]{16}$/;
const CHUNK = 100000; // one argument may be 128 KiB at most (the kernel's MAX_ARG_STRLEN)
const MAX_B64 = 700000; // the proxy takes a 1 MB create body
const link = (p) => { try { return readlinkSync(p).split('/').pop() || ''; } catch { return ''; } };

// What the app's own store says right now.
export function desired(root = env().MAM_CLAUDE_STORE) {
  const claude = link(join(root, 'current')), product = link(join(root, 'product/current'));
  return { claude: SEMVER.test(claude) ? claude : '', product: HASH.test(product) ? product : '', disabled: existsSync(join(root, 'product/disabled')) };
}

// The product version as base64 tar.gz pieces, one per argument.
export function bundleArgs(root, product) {
  if (!product) return [];
  const b64 = execFileSync('tar', ['-cz', '-C', join(root, 'product/versions', product), '.'], { maxBuffer: 16 * 1024 * 1024 }).toString('base64');
  if (b64.length > MAX_B64) throw new Error(`product bundle too large for the mirror (${b64.length} base64 bytes, limit ${MAX_B64})`);
  const out = [];
  for (let i = 0; i < b64.length; i += CHUNK) out.push(b64.slice(i, i + CHUNK));
  return out;
}

// The helper's script: sh -c SCRIPT store <claude version|-> <product version|-> <disabled 0|1> <bundle pieces...>
export const SCRIPT = [
  // HOME: the image's is the member's (/home/mam), which root without capabilities cannot write (npm's cache; found on the first real run)
  'set -eu; export HOME=/tmp; S=/opt/mam/claude; cv="$1"; pv="$2"; dis="$3"; shift 3',
  'mkdir -p "$S/versions" "$S/product/versions"',
  'if [ "$cv" != - ]; then d="$S/versions/$cv"',
  '  if [ ! -x "$d/bin/claude" ]; then rm -rf "$d.tmp"',
  '    npm install -g --prefix "$d.tmp" --no-audit --no-fund --no-progress "@anthropic-ai/claude-code@$cv" >/dev/null',
  '    got="$("$d.tmp/bin/claude" --version)"; case "$got" in "$cv"*) ;; *) echo "installed CLI reports $got, wanted $cv"; rm -rf "$d.tmp"; exit 4;; esac',
  '    rm -rf "$d"; mv "$d.tmp" "$d"; fi',
  '  ln -sfn "versions/$cv" "$S/current.tmp"; mv -T "$S/current.tmp" "$S/current"; fi',
  'if [ "$pv" != - ]; then d="$S/product/versions/$pv"',
  '  if [ ! -f "$d/VERSION" ]; then rm -rf "$d.tmp"; mkdir "$d.tmp"',
  '    printf %s "$@" | base64 -d | tar -xz --no-same-owner -C "$d.tmp"',
  '    [ "$(cat "$d.tmp/VERSION")" = "$pv" ] || { echo "bundle is not $pv"; rm -rf "$d.tmp"; exit 5; }',
  '    rm -rf "$d"; mv "$d.tmp" "$d"; fi',
  '  ln -sfn "versions/$pv" "$S/product/current.tmp"; mv -T "$S/product/current.tmp" "$S/product/current"; fi',
  'if [ "$dis" = 1 ]; then [ -f "$S/product/disabled" ] || date > "$S/product/disabled"; else rm -f "$S/product/disabled"; fi',
  // prune: Claude Code versions older than 7 days, keeping current and the 3 newest; product versions beyond the 3 newest besides current
  'cur="$(basename "$(readlink "$S/current" 2>/dev/null || echo -)")"; pcur="$(basename "$(readlink "$S/product/current" 2>/dev/null || echo -)")"',
  'cd "$S/versions"; ls | grep -E "^[0-9]+\\.[0-9]+\\.[0-9]+$" | sort -V | head -n -3 | while read -r v; do',
  '  [ "$v" = "$cur" ] || [ -z "$(find "$v" -maxdepth 0 -mtime +7)" ] || rm -rf "$v"; done',
  'cd "$S/product/versions"; ls -t | grep -vx "$pcur" | tail -n +4 | while read -r v; do rm -rf "$v"; done',
  'echo "MIRROR claude=$cur product=$pcur disabled=$dis"',
].join('\n');

export const _deps = {
  run: async (script, args, h) => (await import('./runtime/docker.js')).runStoreHelper(script, args, h ? { host: h } : {}),
  ready: async (h) => (await import('./runtime/host.js')).at(h).ready(),
  now: () => Date.now(),
};

let chain = Promise.resolve();
// One sync at a time. Never rejects: the outcome is the record (also in site_kv). force = run even when nothing moved.
export function sync(opts = {}) {
  const run = chain.then(() => doSync(opts));
  chain = run.catch(() => {});
  return run;
}
const keyOf = (h) => (Number(h.id) === hosts.FIRST ? 'store_mirror' : `store_mirror_h${Number(h.id)}`);
const whoOf = (h) => (Number(h.id) === hosts.FIRST ? 'sandbox host' : `sandbox host ${Number(h.id)}`);
// Every host (or `only` = one host id), one after the other; the answer is host 1's record (what a caller of before the pool reads).
async function doSync({ force = false, log = console.log, only = undefined } = {}) {
  if (!enabled()) return null;
  let first = null;
  for (const h of hosts.list()) {
    if (only !== undefined && Number(only) !== Number(h.id)) continue;
    const rec = await syncHost(h, { force, log }).catch((e) => ({ error: String(e.message || e).slice(0, 300) })); // one host's trouble never stops the next host's sync
    if (Number(h.id) === hosts.FIRST) first = rec;
  }
  return only !== undefined && Number(only) !== hosts.FIRST ? getSiteKv('store_mirror', null) : first;
}
async function syncHost(h, { force, log }) {
  const KEY = keyOf(h);
  if (!(await _deps.ready(h))) return getSiteKv(KEY, null); // a stopped sandbox host is never started for this: start() follows it up
  const root = env().MAM_CLAUDE_STORE;
  const want = desired(root);
  const last = getSiteKv(KEY, null);
  if (!force && last && !last.error && JSON.stringify(last.want) === JSON.stringify(want)) return last;
  const rec = { want, at: Math.floor(_deps.now() / 1000) };
  try {
    const out = String(await _deps.run(SCRIPT, [want.claude || '-', want.product || '-', want.disabled ? '1' : '0', ...bundleArgs(root, want.product)], h));
    const m = /MIRROR claude=(\S*) product=(\S*) /.exec(out);
    if (!m) throw new Error(`the helper reported nothing: ${out.replace(/\s+/g, ' ').trim().slice(-200)}`);
    rec.have = { claude: m[1] === '-' ? '' : m[1], product: m[2] === '-' ? '' : m[2] };
    if (!last || last.error || JSON.stringify(last.have) !== JSON.stringify(rec.have)) log(`store mirror: ${whoOf(h)} has Claude Code ${rec.have.claude || '-'}, product ${rec.have.product || '-'}${want.disabled ? ' (disabled)' : ''}`);
  } catch (e) {
    rec.error = String(e.message || e).slice(0, 300);
    log(`store mirror: ${Number(h.id) === hosts.FIRST ? '' : `${whoOf(h)}: `}failed: ${rec.error}`);
  }
  setSiteKv(KEY, rec);
  return rec;
}

// After a local change (claudeStore install, productStore publish / disable): mirror it, in the background.
export const kick = () => { if (enabled()) sync().catch(() => {}); };
// Everything queued so far has run (cli.js waits on this before it exits).
export const idle = () => chain;
// Host 1's record, as ever; with several hosts also `hosts`: [{host, want, have, at, error}] for the others.
export function status() {
  if (!enabled()) return { enabled: false };
  const more = hosts.list().filter((h) => Number(h.id) !== hosts.FIRST).map((h) => ({ host: h.id, ...(getSiteKv(keyOf(h), null) || {}) }));
  return { enabled: true, ...(getSiteKv('store_mirror', null) || {}), ...(more.length ? { hosts: more } : {}) };
}

// Boot: mirror now, whatever the record says (the other machine's volume may be new), then retry / follow every 5 minutes. Returns a stop().
export function start() {
  if (!enabled()) return () => {};
  sync({ force: true }).catch(() => {});
  import('./runtime/host.js').then((m) => m.onUp((h) => { sync({ force: true, only: h?.id ?? hosts.FIRST }).catch(() => {}); })); // each time a sandbox host comes up: that host
  const every = setInterval(() => sync().catch(() => {}), 5 * 60 * 1000);
  every.unref();
  return () => clearInterval(every);
}
