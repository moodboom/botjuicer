// productBundle.js: the PRODUCT's files inside a member sandbox, as one tree built from the repo - the single source for both the
// sandbox image (dev/sandbox-build.sh stages it as /opt/mam/image) and the live product store (productStore.js publishes it into the
// shared volume, where running sandboxes pick it up with no restart). Layout:
//   bin/      claw-attach, claw-attention, mam-chatd.mjs, mam-ops, mam-sync, mam-tools, mam-browser, mam-mail, mam-transcribe, mam-inbox, mam-firecrawl, mam-lookup, mam-schedule, mam-calendar, mam-task, mam-amazon, mam-connect, mam-model, mam-refresh-home, sandbox-entry
//   skel/     .claude/ (CLAUDE.md, settings.json, skills/) + .config/claw/claw.tmux.conf   (copied into the home by mam-refresh-home)
//   chat/     bin/bp-claude-bridge, chat/CLAUDE.md, mcp.js, package.json                    (the todo chat bridge)
//   tools/ + tools.json   the managed-tool packs and registry
//   settings.env          the app's settings for the workspace tools, only when one is set (workspaceSettings below)
//   VERSION   sha256 over every path, mode and content: the store's version name
// NOT in the bundle: the `claude` shim, `mam-shim` and /etc/claude-code/managed-settings.json (image-only: they are what finds the bundle).
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
const SKIP = new Set(['__pycache__', 'README.md']);
const IMAGE_ONLY = new Set(['claude', 'mam-shim']);

// every file under dir (relative paths, sorted), skipping caches and READMEs
function walk(dir, base = dir, out = []) {
  for (const n of readdirSync(dir).sort()) {
    if (SKIP.has(n)) continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, base, out); else out.push(relative(base, p));
  }
  return out;
}

// [{from (abs), to (bundle-relative), mode}] - what the bundle is made of
export function manifest(repo = REPO) {
  const m = [];
  const add = (from, to, mode = 0o644) => m.push({ from: join(repo, from), to, mode });
  for (const n of readdirSync(join(repo, 'sandbox/bin')).sort()) {
    if (SKIP.has(n) || IMAGE_ONLY.has(n) || statSync(join(repo, 'sandbox/bin', n)).isDirectory()) continue;
    add(`sandbox/bin/${n}`, `bin/${n}`, 0o755);
  }
  add('sandbox/sandbox-entry', 'bin/sandbox-entry', 0o755);
  for (const f of walk(join(repo, 'sandbox/claude'))) add(`sandbox/claude/${f}`, `skel/.claude/${f}`, /^skills\/[^/]+\/[^/]+\.(sh|py)$/.test(f) ? 0o755 : 0o644);
  add('sandbox/tmux/claw.tmux.conf', 'skel/.config/claw/claw.tmux.conf');
  add('journal-app/bin/bp-claude-bridge', 'chat/bin/bp-claude-bridge', 0o755);
  add('journal-app/chat/CLAUDE.md', 'chat/chat/CLAUDE.md');
  add('server/chat/mcp.js', 'chat/mcp.js', 0o755);
  add('server/lib/tools.json', 'tools.json');
  for (const f of walk(join(repo, 'sandbox/tools'))) add(`sandbox/tools/${f}`, `tools/${f}`, 0o755);
  return m;
}

// The app's settings that the workspace tools read (dev/app.env.example, "Settings the workspace tools read"). They travel in the bundle
// as settings.env, one KEY=value line each, written ONLY when one is set: an install that sets none has the bundle (and the version)
// it had before. A value is printable ASCII without quotes, $, ` or \ (the readers never evaluate the file; this keeps it so).
export const WORKSPACE_SETTINGS = ['MAM_PARALLEL_URL', 'MAM_LOOKUP_CONTACT', 'MAM_CLAUDE_USAGE'];
export function workspaceSettings(env = process.env) {
  return WORKSPACE_SETTINGS.map((k) => [k, String(env[k] || '').trim()]).filter(([, v]) => /^[\x21-\x7e]{1,200}$/.test(v) && !/["'$`\\]/.test(v))
    .map(([k, v]) => `${k}=${v}\n`).join('');
}
const generated = (env) => { // mcp.js is ESM
  const s = workspaceSettings(env);
  return [['chat/package.json', '{"type":"module"}\n'], ...(s ? [['settings.env', s]] : [])];
};

export function bundleHash(repo = REPO, env = process.env) {
  const h = createHash('sha256');
  for (const e of manifest(repo)) h.update(`${e.to}\0${e.mode.toString(8)}\0`).update(readFileSync(e.from)).update('\0');
  for (const [to, body] of generated(env)) h.update(`${to}\0${body}\0`);
  return h.digest('hex').slice(0, 16);
}

// Write the bundle into dest (created; must not hold another bundle). Returns its version.
export function buildBundle(dest, repo = REPO, env = process.env) {
  const v = bundleHash(repo, env);
  for (const e of manifest(repo)) {
    const to = join(dest, e.to);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(e.from, to);
    chmodSync(to, e.mode);
  }
  for (const [to, body] of generated(env)) { mkdirSync(dirname(join(dest, to)), { recursive: true }); writeFileSync(join(dest, to), body); }
  writeFileSync(join(dest, 'VERSION'), v + '\n');
  return v;
}

export const available = (repo = REPO) => existsSync(join(repo, 'sandbox/bin/claw-attach')); // an app image built without sandbox/ has no bundle

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) { // node server/lib/productBundle.js <dest>   (dev/sandbox-build.sh)
  if (!process.argv[2]) { console.error('usage: node server/lib/productBundle.js <dest dir>'); process.exit(2); }
  console.log(buildBundle(process.argv[2]));
}
