// claudeStore.js: the managed Claude Code store (node-app skill "Claude Code store"). A shared docker volume (<prefix>-claude) mounted
// read-write here at MAM_CLAUDE_STORE and read-only in every sandbox at /opt/mam/claude holds versions/<semver>/ (npm --prefix trees) and a
// relative `current` symlink. Installing a version never touches a running session (its files stay put); flipping `current` moves every
// NEW claude process onto it. Old versions are pruned only after 7 days, always keeping current and the 3 newest.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { getSiteKv, setSiteKv } from './db.js';
import { kick as mirror } from './storeMirror.js';

const PKG = '@anthropic-ai/claude-code';
const DAY = 86400 * 1000;
const SEMVER = /^\d+\.\d+\.\d+$/;

export const _deps = {
  fetch: (url, opts) => fetch(url, opts),
  // runs npm install -g into `prefix`; tests replace it with a fake that creates the layout
  npmInstall: (prefix, version) => new Promise((resolve, reject) => execFile('npm', ['install', '-g', '--prefix', prefix, '--no-audit', '--no-fund', '--no-progress', `${PKG}@${version}`],
    { timeout: 600000 }, (e, so, se) => (e ? reject(new Error(String(se || e.message).trim().slice(-300))) : resolve(so)))),
  // `<prefix>/bin/claude --version`, run as the executable it is: the npm package is a wrapper around a native binary
  // (bin/claude -> ../lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe); there is no cli.js to hand to node.
  cliVersion: (bin) => new Promise((resolve, reject) => execFile(bin, ['--version'], { timeout: 30000 }, (e, so) => (e ? reject(e) : resolve(String(so).trim())))),
  now: () => Date.now(),
};

const root = () => process.env.MAM_CLAUDE_STORE || '';
export const enabled = () => !!root() && existsSync(root());
const vdir = (v) => join(root(), 'versions', v);
const cliOf = (dir) => join(dir, 'bin/claude');

export function installed() {
  try { const t = readlinkSync(join(root(), 'current')); return t.split('/').pop() || null; } catch { return null; }
}
export function versions() {
  try { return readdirSync(join(root(), 'versions')).filter((v) => SEMVER.test(v)).sort(cmp); } catch { return []; }
}
const cmp = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };

// The npm registry's latest; null on any failure (the caller keeps the last known value).
export async function latest() {
  try {
    const r = await _deps.fetch(`https://registry.npmjs.org/${PKG}`, { signal: AbortSignal.timeout(10000), headers: { accept: 'application/vnd.npm.install-v1+json' } });
    if (!r.ok) return null;
    const v = (await r.json())?.['dist-tags']?.latest;
    return typeof v === 'string' && SEMVER.test(v) ? v : null;
  } catch { return null; }
}

let lock = Promise.resolve();
let busy = 0;
const serial = (fn) => { busy++; const run = lock.then(fn); lock = run.catch(() => {}).finally(() => { busy--; }); return run; };

function flip(v) {
  const tmp = join(root(), 'current.tmp');
  rmSync(tmp, { force: true });
  symlinkSync(join('versions', v), tmp);
  renameSync(tmp, join(root(), 'current'));
}

export function prune() {
  const cur = installed(), all = versions(), keep = new Set(all.slice(-3));
  if (cur) keep.add(cur);
  const removed = [];
  for (const v of all) {
    if (keep.has(v)) continue;
    try {
      if (_deps.now() - statSync(vdir(v)).mtimeMs < 7 * DAY) continue;
      rmSync(vdir(v), { recursive: true, force: true }); removed.push(v);
    } catch { /* leave it */ }
  }
  return removed;
}

// Install `version` (if absent) and make it current. Serialized: one install at a time.
export function install(version) {
  if (!SEMVER.test(String(version))) return Promise.reject(new Error(`bad version ${version}`));
  return serial(async () => {
    mkdirSync(join(root(), 'versions'), { recursive: true });
    const dir = vdir(version);
    if (!existsSync(join(dir, 'bin/claude'))) {
      const tmp = `${dir}.tmp-${process.pid}`;
      rmSync(tmp, { recursive: true, force: true });
      try {
        await _deps.npmInstall(tmp, version);
        if (!existsSync(join(tmp, 'bin/claude'))) throw new Error('install produced no bin/claude');
        const got = await _deps.cliVersion(cliOf(tmp));
        if (!got.startsWith(version)) throw new Error(`installed CLI reports ${got}, wanted ${version}`);
        rmSync(dir, { recursive: true, force: true });
        renameSync(tmp, dir);
      } catch (e) { rmSync(tmp, { recursive: true, force: true }); throw e; }
    }
    if (installed() !== version) flip(version);
    prune();
    mirror(); // a sandbox host apart from the app gets the same version (no-op otherwise)
    return version;
  });
}

const auto = () => getSiteKv('claude_auto_upgrade', true) !== false;
export function setAuto(on) { setSiteKv('claude_auto_upgrade', !!on); return !!on; }

// One check: refresh the latest, install it when newer and (auto on or force). Never throws.
export async function check({ force = false } = {}) {
  if (!enabled()) return status();
  const rec = { at: Math.floor(_deps.now() / 1000), latest: getSiteKv('claude_latest', null), installed: installed() };
  const l = await latest();
  if (l) { setSiteKv('claude_latest', l); rec.latest = l; } else rec.error = 'registry unreachable';
  if (rec.latest && rec.latest !== rec.installed && (auto() || force)) {
    try { await install(rec.latest); rec.installed = installed(); } catch (e) { rec.error = `install ${rec.latest} failed: ${e.message}`; }
  }
  setSiteKv('claude_last_check', rec);
  return status();
}

export const isBusy = () => busy > 0;
export function status() {
  return { enabled: enabled(), installed: enabled() ? installed() : null, versions: enabled() ? versions() : [], latest: getSiteKv('claude_latest', null), auto: auto(), lastCheck: getSiteKv('claude_last_check', null), busy: busy > 0 };
}

// Scheduler (server/index.js): first check shortly after boot (seeds a fresh store), then every MAM_CLAUDE_CHECK_HOURS (6). Returns a stop().
export function startScheduler() {
  if (!enabled()) return () => {};
  const run = () => check().catch((e) => console.error('claude store check:', e.message));
  const hours = Number(process.env.MAM_CLAUDE_CHECK_HOURS) > 0 ? Number(process.env.MAM_CLAUDE_CHECK_HOURS) : 6;
  const first = setTimeout(run, 60000); first.unref();
  const every = setInterval(run, hours * 3600 * 1000); every.unref();
  return () => { clearTimeout(first); clearInterval(every); };
}
