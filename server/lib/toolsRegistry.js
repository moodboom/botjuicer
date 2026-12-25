// toolsRegistry.js: the managed-tools registry (docs/design/tooling.md), PURE: load + validate server/lib/tools.json, the ONE source.
// dev/sandbox-build.sh stages a copy into the sandbox image (/opt/mam/tools.json); the app, dockerproxy and perms.js read this one.
// Split from tools.js because perms.js needs the registry at import time and tools.js needs perms.js (an ESM cycle otherwise).
import { readFileSync } from 'node:fs';

export const KINDS = ['image', 'pack', 'gateway', 'app']; // closed; `app` = served by the app itself (a per-member bearer to routes/*.js: `schedule`), nothing to install or run beside it
export const VARIANT_CHAIN = ['browser']; // image variants, lowest first: base ⊂ browser ⊂ ... (one image per member, no combinatorics)

// Throws on anything off-schema; returns the registry unchanged. `chain` is injectable for tests.
export function validateRegistry(reg, chain = VARIANT_CHAIN) {
  if (!reg || typeof reg !== 'object' || Array.isArray(reg)) throw new Error('tools registry: not an object');
  const perms = new Set();
  for (const [name, t] of Object.entries(reg)) {
    const at = `tools registry ${name}`;
    if (!/^[a-z][a-z0-9]*$/.test(name)) throw new Error(`${at}: bad name`);
    if (!t || typeof t !== 'object') throw new Error(`${at}: not an object`);
    if (!KINDS.includes(t.kind)) throw new Error(`${at}: kind must be one of ${KINDS.join('|')}`);
    if (t.perm !== `tool_${name}`) throw new Error(`${at}: perm must be tool_${name}`);
    if (perms.has(t.perm)) throw new Error(`${at}: duplicate perm`);
    perms.add(t.perm);
    if (!Array.isArray(t.tiers) || t.tiers.some((x) => typeof x !== 'string')) throw new Error(`${at}: tiers must be a list of tier names`);
    if (typeof t.desc !== 'string' || !t.desc) throw new Error(`${at}: desc required`);
    if (t.kind === 'image' ? !chain.includes(t.variant) : t.variant !== undefined) throw new Error(`${at}: ${t.kind === 'image' ? `variant must be one of ${chain.join('|')}` : 'only image tools have a variant'}`);
    for (const [k, v] of Object.entries(t.env ?? {})) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(k) || typeof v !== 'string' || /[\r\n\0]/.test(v)) throw new Error(`${at}: bad env ${k}`);
    }
    // limits (gateway tools): the per-member caps the gateway enforces, each a non-negative integer (0 = none allowed)
    if (t.limits !== undefined) {
      if (t.kind !== 'gateway') throw new Error(`${at}: only gateway tools have limits`);
      if (!t.limits || typeof t.limits !== 'object' || Array.isArray(t.limits)) throw new Error(`${at}: limits must be an object`);
      for (const [k, v] of Object.entries(t.limits)) {
        if (!/^[a-z][a-z0-9_]*$/.test(k) || !Number.isInteger(v) || v < 0) throw new Error(`${at}: bad limit ${k}`);
      }
    }
  }
  return reg;
}

export const REGISTRY = validateRegistry(JSON.parse(readFileSync(new URL('./tools.json', import.meta.url), 'utf8')));
export const toolNames = (reg = REGISTRY) => Object.keys(reg);
// The image variants the registry names, lowest first (what deploy/build.sh builds beyond base).
export const variants = (reg = REGISTRY) => VARIANT_CHAIN.filter((v) => Object.values(reg).some((t) => t.kind === 'image' && t.variant === v));
// The pack tools' names: sandbox-entry installs the ones listed in the container env MAM_TOOL_PACKS (a comma list, merged by tools.js envOf).
export const PACKS_ENV = 'MAM_TOOL_PACKS';
// Every pack a tool may switch on: a `pack` tool names itself there, and another kind of tool may bring a pack along (the browser
// tool installs `webmcp`). The dockerproxy accepts exactly these names in MAM_TOOL_PACKS.
export const packNames = (reg = REGISTRY) => [...new Set(Object.values(reg).flatMap((t) => String(t.env?.[PACKS_ENV] ?? '').split(',').filter(Boolean)))];
// Every env KEY=VALUE any tool may add to a sandbox (the dockerproxy allowlist).
export const registryEnv = (reg = REGISTRY) => Object.values(reg).flatMap((t) => Object.entries(t.env ?? {}).map(([k, v]) => `${k}=${v}`));

// `mam-sandbox:latest` + browser -> `mam-sandbox-browser:latest`; a registry prefix / port is kept; no tag = `-browser` appended; '' = base.
export function variantImage(base, variant) {
  if (!variant) return base;
  const m = /^(.*?)((?::[^:/@]+)?(?:@sha256:[0-9a-f]+)?)$/.exec(base);
  return `${m[1]}-${variant}${m[2]}`;
}
