// netguard.js: the sandbox egress guard (docs/design/portable-runtime.md item 7). A member's sandbox has full internet egress but must
// not reach private networks (the LAN, other RFC1918, CGNAT, link-local incl. the cloud metadata service) nor the docker host
// itself, unless the member holds `lan_access` - and even then never 169.254/16 (instance-role credentials). Two bridges per stack
// with FIXED interface names (compose: <prefix>-sbx restricted, <prefix>-sbxlan), so host rules can name them:
//
//   node server/netguard.js            # compose service `netguard`: network_mode host, NET_ADMIN, this image + iptables
//   node server/netguard.js --health   # exit 0 when the last successful apply is recent (the compose healthcheck)
//
// It owns three chains per stack, MAM-<PREFIX> (forward path, jumped to from the TOP of DOCKER-USER) and MAM-<PREFIX>-IN (sandbox ->
// host, jumped to from the top of INPUT). Rules are loaded atomically with iptables-restore --noflush (never touching any other
// rule), re-checked every MAM_NETGUARD_INTERVAL_S (30) because a docker restart can reorder DOCKER-USER, and LEFT IN PLACE on exit
// (fail-closed). Env: MAM_SANDBOX_PREFIX (mam), MAM_SANDBOX_NET (172.29; the first two octets of this stack's /16 slice, see plan),
// MAM_NETGUARD_DNS (extra resolver IPs to allow on port 53 besides those found in the host's resolv.conf files), MAM_NET_UP_MBIT (the
// upload cap per sandbox IP in Mbit/s toward non-private destinations: default 20, 0 = no cap, junk = 20; AWS bills egress, node-app skill "Network limits").
// A third chain MAM-<PREFIX>-UP holds the cap (see rules()).
import { execFile } from 'node:child_process';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const env = () => process.env;
export const STATUS_FILE = '/tmp/netguard.ok';
const PRIVATE = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '169.254.0.0/16'];
const METADATA = '169.254.0.0/16';
const MAIL_PORTS = '25,465,587';
const SANDBOX_PORTS = '7681,7682'; // ttyd, chatd

// MAM_NET_UP_MBIT -> Mbit/s (pure): unset or junk (not a number, negative) = 20; 0 = no cap.
export function upMbit(v) {
  if (v === undefined || v === null || String(v).trim() === '') return 20;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 20;
}
// The hashlimit rule's rate and burst for a cap in Mbit/s: hashlimit byte mode counts BYTES (kb/s), 1 Mbit/s = 125 kB/s; the burst is
// about 2 seconds of the rate (in kb, at least 64 kb).
export const upLimit = (mbit) => { const kb = Math.max(1, Math.round(mbit * 125)); return { rate: `${kb}kb/s`, burst: `${Math.max(64, kb * 2)}kb` }; };

// This stack's network layout from env (pure). Linux interface names are <= 15 chars, so the prefix is <= 8 (`-sbxlan` is 7).
// MAM_SANDBOX_NET=A.B gives the restricted net A.B.0.0/20 (infra: app A.B.0.2, edge A.B.0.3, mailgw A.B.0.4; sandboxes are allocated from the
// ip_range A.B.4.0/22 so they never sit on an infra address) and the lan net A.B.16.0/20 (A.B.16.2 / .3 / .4 / A.B.20.0/22).
export function plan(e = env()) {
  const prefix = e.MAM_SANDBOX_PREFIX || 'mam';
  if (!/^[a-z0-9][a-z0-9_]{0,7}$/.test(prefix)) throw new Error(`MAM_SANDBOX_PREFIX "${prefix}" must be 1-8 chars of [a-z0-9_] (it names the bridges: <prefix>-sbxlan is a Linux interface name, max 15)`);
  const net = e.MAM_SANDBOX_NET || '172.29';
  const m = /^(\d{1,3})\.(\d{1,3})$/.exec(net);
  if (!m || +m[1] > 255 || +m[2] > 255) throw new Error(`MAM_SANDBOX_NET "${net}" must be two octets like 172.29`);
  const side = (bridge, third) => ({ bridge, subnet: `${net}.${third}.0/20`, members: `${net}.${third + 4}.0/22`, infra: [`${net}.${third}.2`, `${net}.${third}.3`, `${net}.${third}.4`] });
  // MAM_NETGUARD_APP_HOSTS: on a sandbox host apart from the app (docs/design/sandbox-host.md step 3), the app host's address(es). They
  // alone may open the sandboxes' ttyd and chatd ports from outside this machine; docker forwards nothing routed in by default.
  const appHosts = String(e.MAM_NETGUARD_APP_HOSTS || '').split(/[\s,]+/).filter(Boolean);
  for (const h of appHosts) if (!/^(\d{1,3})(\.\d{1,3}){3}$/.test(h) || h.split('.').some((o) => +o > 255)) throw new Error(`MAM_NETGUARD_APP_HOSTS "${h}" must be an IPv4 address`);
  return { prefix, chain: `MAM-${prefix.toUpperCase()}`, restricted: side(`${prefix}-sbx`, 0), lan: side(`${prefix}-sbxlan`, 16), appHosts, upMbit: upMbit(e.MAM_NET_UP_MBIT) };
}

// Resolver addresses (non-loopback IPv4) found in resolv.conf text. The embedded DNS (127.0.0.11) forwards from the CONTAINER's
// netns, so the sandbox's queries to the host's upstream resolver (often a private LAN address) must be let through, port 53 only.
export function resolvers(...texts) {
  const out = new Set();
  for (const t of texts) for (const m of String(t || '').matchAll(/^\s*nameserver\s+(\d{1,3}(?:\.\d{1,3}){3})\s*$/gm)) if (!m[1].startsWith('127.')) out.add(m[1]);
  return [...out].sort();
}

// The exact rules (pure): { forward: [[args]], input: [[args]] } for chains p.chain and p.chain-IN. dns = resolver IPs.
export function rules(p, dns = []) {
  const R = p.restricted.bridge, L = p.lan.bridge;
  const infra = [...p.restricted.infra, ...p.lan.infra];
  const fwd = [], inp = [];
  for (const h of p.appHosts || []) for (const br of [R, L]) fwd.push(['-s', h, '-o', br, '-p', 'tcp', '-m', 'multiport', '--dports', SANDBOX_PORTS, '-j', 'ACCEPT']); // the app host -> ttyd / chatd
  for (const ip of infra) { fwd.push(['-s', ip, '-j', 'RETURN']); inp.push(['-s', ip, '-j', 'RETURN']); } // app + edge + mailgw: never guarded (mailgw is the one path to SMTP)
  const est = (b) => ['-i', b, '-m', 'conntrack', '--ctstate', 'RELATED,ESTABLISHED', '-j', 'RETURN'];
  const dnsRules = (b) => dns.flatMap((d) => ['udp', 'tcp'].map((pr) => ['-i', b, '-p', pr, '-d', d, '--dport', '53', '-j', 'RETURN']));
  // restricted: replies, own bridge (so sandboxes reach mailgw), resolvers, then NO SMTP out (25/465/587: mail leaves only through the mail
  // gateway, docs/design/tooling.md T3), then no private networks (the rest - the internet - falls through to docker's ACCEPT). The lan bridge keeps SMTP.
  // MEMBER TO MEMBER IS CUT on both bridges (2026-11-29; measured: a container in the members' range got an answer from another
  // member's ttyd and chatd, so only their credentials stood between two subscribers, and a member's own dev server had nothing):
  // a sandbox talks to the infra addresses (app, edge, mailgw) and the internet, never to another sandbox. The members' range is the
  // networks' ip_range (compose.yml); the infra addresses were returned above, so app/edge -> sandbox is untouched.
  // THE UPLOAD CAP (MAM_NET_UP_MBIT): a sandbox-sourced packet that leaves its own bridge (`-i B ! -o B`) jumps to the chain MAM-<PREFIX>-UP,
  // which RETURNs at once for private destinations (those are not billed, and the lan bridge may keep reaching them) and otherwise DROPs
  // what exceeds the rate per source IP (hashlimit, bytes). A packet that passes simply returns and meets exactly the rules it met before.
  // FINAL ORDER of the forward chain: (1) app host -> ttyd/chatd ACCEPT, (2) infra source RETURN (app, edge, mailgw: never capped),
  // (3) member-to-member DROP, (4) THE CAP JUMPS (restricted, lan), (5) restricted: established RETURN, own bridge RETURN, resolvers, SMTP
  // DROP, private DROPs, (6) lan: resolvers, metadata DROP. Placed after (2) and before the established RETURN of (5), so replies
  // and ongoing flows are counted too, but never before the infra exemptions.
  const up = [], capJumps = [];
  if (p.upMbit > 0) {
    const lim = upLimit(p.upMbit);
    for (const b of [R, L]) capJumps.push(['-i', b, '!', '-o', b, '-j', `${p.chain}-UP`]);
    for (const c of PRIVATE) up.push(['-d', c, '-j', 'RETURN']);
    up.push(['-m', 'hashlimit', '--hashlimit-above', lim.rate, '--hashlimit-burst', lim.burst, '--hashlimit-mode', 'srcip', '--hashlimit-name', `${p.prefix}-up`, '-j', 'DROP']);
  }
  const apart = (side) => ['-i', side.bridge, '-o', side.bridge, '-s', side.members, '-d', side.members, '-j', 'DROP'];
  fwd.push(apart(p.restricted), apart(p.lan), ...capJumps);
  fwd.push(est(R), ['-i', R, '-o', R, '-j', 'RETURN'], ...dnsRules(R), ['-i', R, '-p', 'tcp', '-m', 'multiport', '--dports', MAIL_PORTS, '-j', 'DROP'], ...PRIVATE.map((c) => ['-i', R, '-d', c, '-j', 'DROP']));
  inp.push(est(R), ['-i', R, '-j', 'DROP']); // sandbox -> the docker host itself
  // lan: only the link-local range (metadata service) is cut; private networks and the host stay reachable
  fwd.push(...dnsRules(L), ['-i', L, '-d', METADATA, '-j', 'DROP']);
  return { forward: fwd, input: inp, up };
}

// The iptables-restore --noflush input declaring (= atomically flushing) both chains.
export function restoreText(p, dns = []) {
  const r = rules(p, dns);
  const lines = ['*filter', `:${p.chain} - [0:0]`, `:${p.chain}-IN - [0:0]`, `:${p.chain}-UP - [0:0]`];
  for (const a of r.forward) lines.push(['-A', p.chain, ...a].join(' '));
  for (const a of r.input) lines.push(['-A', `${p.chain}-IN`, ...a].join(' '));
  for (const a of r.up) lines.push(['-A', `${p.chain}-UP`, ...a].join(' '));
  lines.push('COMMIT', '');
  return lines.join('\n');
}

// Is `target`'s jump at the top of `chain`'s rules, i.e. only other stacks' MAM-* jumps before it? (-S output lines in)
export function jumpAtTop(sLines, chain, target) {
  const rs = sLines.filter((l) => l.startsWith(`-A ${chain} `));
  const i = rs.indexOf(`-A ${chain} -j ${target}`);
  return i >= 0 && rs.slice(0, i).every((l) => l.startsWith(`-A ${chain} -j MAM-`));
}

function ipt(cmd, args, input) {
  return new Promise((resolve, reject) => {
    const c = execFile(cmd, args, { timeout: 15000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args.join(' ')}: ${String(stderr || err.message).trim().slice(0, 300)}`)); else resolve(stdout);
    });
    if (input !== undefined) c.stdin.end(input); else c.stdin.end();
  });
}
const listing = async (chain) => (await ipt('iptables', ['-w', '5', '-S', chain])).split('\n').filter(Boolean);

const readOr = (f) => { try { return readFileSync(f, 'utf8'); } catch { return ''; } };
export const hostResolvers = () => resolvers(readOr('/etc/resolv.conf'), readOr('/run/systemd/resolve/resolv.conf'), (env().MAM_NETGUARD_DNS || '').split(/[\s,]+/).map((x) => `nameserver ${x}`).join('\n'));

// One pass: read the current state, re-apply when it differs from what the last apply left (or on the first pass), keep the
// jumps on top. Returns {changed, rules}. `state.last` carries the post-apply listing between passes.
export async function tick(p, state, log = console.log) {
  const dns = hostResolvers();
  const text = restoreText(p, dns);
  const chains = [p.chain, `${p.chain}-IN`, `${p.chain}-UP`];
  const read = async () => {
    const out = [];
    for (const c of chains) out.push(...await listing(c).catch(() => [`(no chain ${c})`]));
    return out.join('\n');
  };
  const jumps = [['DOCKER-USER', p.chain], ['INPUT', `${p.chain}-IN`]];
  const top = async () => { const ok = []; for (const [c, t] of jumps) ok.push(jumpAtTop(await listing(c).catch(() => []), c, t)); return ok; };
  let before = await read();
  let ok = await top();
  if (state.last !== before || !ok.every(Boolean)) {
    await ipt('iptables-restore', ['--noflush', '-w', '5'], text);
    for (let i = 0; i < jumps.length; i++) {
      const [c, t] = jumps[i];
      if (!ok[i]) {
        await ipt('iptables', ['-w', '5', '-D', c, '-j', t]).catch(() => {}); // drop a misplaced copy (and ignore "not there")
        await ipt('iptables', ['-w', '5', '-I', c, '1', '-j', t]);
      }
    }
    const after = await read();
    const n = after.split('\n').filter((l) => l.startsWith('-A ')).length;
    log(`netguard ${p.chain}: ${state.last === undefined ? 'applied' : 're-applied'} ${n} rules (dns ${dns.join(',') || 'none'}; ${ok.every(Boolean) ? 'jumps ok' : 'jumps fixed'})`);
    state.last = after;
    writeFileSync(STATUS_FILE, `${Math.floor(Date.now() / 1000)}\n`);
    return { changed: true, rules: n };
  }
  writeFileSync(STATUS_FILE, `${Math.floor(Date.now() / 1000)}\n`);
  return { changed: false };
}

export function healthy(maxAgeS = 90, file = STATUS_FILE) {
  try { return Date.now() - statSync(file).mtimeMs < maxAgeS * 1000; } catch { return false; }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  if (process.argv.includes('--health')) process.exit(healthy() ? 0 : 1);
  const p = plan();
  const every = (Number(env().MAM_NETGUARD_INTERVAL_S) || 30) * 1000;
  const state = {};
  const loop = async () => {
    try { await tick(p, state); } catch (e) { console.error(`netguard ${p.chain}: ${e.message}`); }
    setTimeout(loop, every);
  };
  process.on('SIGTERM', () => process.exit(0)); // rules stay (fail-closed)
  loop();
}
