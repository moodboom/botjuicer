// cli.js: admin tooling without a UI. `node server/cli.js verify <email>`, `tier <email> [name|-]`, and permissions:
// `perms <email>` (list), `grant|revoke <email> <perm>` (promote/demote = grant/revoke admin; `tool_<name>` perms turn a managed tool
// on for one member, docs/design/tooling.md); `tools` (the registry + per-tier defaults), `tools <email>` (that member's effective tools + image variant); `theme-schedule <email>
// ["HH:MM=theme,..." [tz] | -]` (the day clock); `tools usage <email>` (metered tool use, today / 7 days: tool_events), `tools disable|enable <tool>` (the
// runtime kill switch, site_kv `tools_disabled`; applies to the next sandbox start and at once to the mail gateway);
// `2fa off <email>` (clears a member's two-step sign-in and recovery codes: the admin escape hatch, docs/design/sign-in.md), `seed-projects <projects.json> <email>` ([--dry-run]). Replaces `wp user set-role` etc.
import { config } from './lib/config.js';
import { openDb, closeDb, get, run, all } from './lib/db.js';
import { provisionSoon, configured as sandboxConfigured, describe, ensure, preflight, stop, markUpdating, clearUpdating } from './lib/sandbox.js';
import { exec } from './lib/exec.js';
import { setTier, tierOf, tiers, limitsOf } from './lib/tiers.js';
import { readFileSync } from 'node:fs';
import { connectCredential } from './lib/chatd.js';
import { seedRegistry } from './lib/registry.js';
import { getSchedule, parseSchedule, setSchedule, themeNow } from './lib/themes.js';
import { REGISTRY, disabled, toolsOf, variantFor } from './lib/tools.js';
import { registryView, setToolDisabled } from './lib/toolsAdmin.js';
import * as claudeStore from './lib/claudeStore.js';
import * as productStore from './lib/productStore.js';
import * as storeMirror from './lib/storeMirror.js';
import { usageOf } from './lib/toolevents.js';
import { PERMS, grantPerm, knownList, permsOf, revokePerm } from './lib/perms.js';
import { disable as disableTwoStep } from './lib/twostep.js';
import { allowanceOf, human, monthOf, reset as resetNet, usedBy } from './lib/netuse.js';
import { cliCommands, hooks, loadModules } from './lib/modules.js';

const ARGV = process.argv.slice(2);
const FLAGS = new Set(ARGV.filter((a) => a.startsWith('--')));
const [cmd, email, arg, arg2] = ARGV.filter((a) => !a.startsWith('--') || a === '-');
const ALIAS = { promote: ['grant', 'admin'], demote: ['revoke', 'admin'] };
const FILE_FIRST = new Set(['seed-projects']); // <file> <email> [--dry-run]
await loadModules(); // the optional modules (lib/modules.js): their hooks and the commands they add
const MODCLI = cliCommands(); // { name: { fn, usage } }
const KNOWN = new Set([...Object.keys(MODCLI), 'moves', 'tree-from-paths', 'tree-check', '2fa', 'product', 'sandbox', 'claude', 'autoscale', 'hosts', 'verify', 'delete-user', 'tier', 'net', 'connect-cred', 'theme-schedule', ...FILE_FIRST, 'perms', 'tools', 'grant', 'revoke', ...Object.keys(ALIAS)]);

if (FILE_FIRST.has(cmd)) { // <file> <email> [--dry-run]: positional order differs, handled below
  if (!email || !arg) { console.error(`usage: node server/cli.js ${cmd} <projects.json> <email> [--dry-run]`); process.exit(2); }
} else if (!KNOWN.has(cmd) || (!email && cmd !== 'tools' && cmd !== 'claude' && cmd !== 'autoscale' && cmd !== 'hosts' && !MODCLI[cmd] && cmd !== 'sandbox' && cmd !== 'product' && !((cmd === 'tree-from-paths' || cmd === 'tree-check') && FLAGS.has('--all')))) {
  console.error(`usage: node server/cli.js promote|demote|verify <email>\n       node server/cli.js delete-user <email> [--yes]   (the account, all its data and its sandbox home; without --yes it only reports)\n       node server/cli.js tier <email> [${Object.keys(tiers()).join('|')}|-]   (show, set, - = back to the default)\n`
    + `       node server/cli.js tools [<email>]   (the registry, or that member's effective tools)\n       node server/cli.js tools usage <email>   |   tools disable|enable <tool>\n`
    + `       node server/cli.js 2fa off <email>   (clear that member's two-step sign-in and its recovery codes: the way back in after a lost phone)\n`
    + `       node server/cli.js product [status|publish|disable|enable]   (the live product files running sandboxes use; disable = back to each image's copy)\n`
    + `       node server/cli.js sandbox preflight [<email>]   |   sandbox restart <email>   (can it start? / stop + start on the pinned image, preflight first)\n`
    + `       node server/cli.js net <email> [reset]   (this month's upload bytes against the tier's allowance; reset zeroes this month)\n`
    + `       node server/cli.js tree-from-paths <email>|--all [--dry-run]   (nested folders go under directory tasks so the tree gives every folder its path: lib/treePaths.js; safe to run again)\n`
    + `       node server/cli.js tree-check <email>|--all   (every task whose folder is not where the tree puts it, and why; and, while the workspace answers, every folder that is gone from the disk; exit 1 when any: lib/treePaths.js treeCheck, lib/folderGone.js)\n`
    + `       node server/cli.js moves <email> [--drop <id>]   (the member's PENDING folder moves with their state; --drop forgets one after showing it, refused while a move runs)\n`
    + Object.values(MODCLI).filter((c) => c.usage).map((c) => `       node server/cli.js ${c.usage}\n`).join('')
    + `       node server/cli.js autoscale [on|off|default]   |   autoscale hosts-max <n|->   |   autoscale spend-max <dollars|->   (the pool of workspace hosts and its two limits; - = back to the setting's default)\n`
    + `       node server/cli.js hosts   |   hosts add instance=<id> docker=<https://address:port> [net=<a.b>] [slot=<name>] [size=<name>] [budget=<6g>]   |   hosts place <email> <host id>   (the workspace hosts; add = register one that was made by hand; place = a member with no home yet goes to that host)\n`
    + `       node server/cli.js hosts move <email> <host id>   |   hosts move-back <email>   |   hosts move-clean <email>   (a member's home goes to another host, only while their workspace is stopped; the old home is kept a day: move-back undoes, move-clean removes kept copies now)\n`
    + `       node server/cli.js autoscale rebalance on|off|default   |   autoscale moves-day <n|->   (the rule that moves members off a host that refuses starts; off by default)\n`
    + `       node server/cli.js claude status|upgrade|auto on|off   (the managed Claude Code store)\n       node server/cli.js perms <email>   |   grant|revoke <email> <${Object.keys(PERMS).join('|')}>`);
  process.exit(2);
}
if (cmd === 'tools' && !email) { // the registry with per-tier defaults (no DB needed)
  for (const t of registryView()) {
    console.log(`${t.name.padEnd(9)} ${t.kind}${t.variant ? `/${t.variant}` : ''}  perm ${t.perm}  default on: ${t.tiers.join(', ') || '(none; grant only)'}\n          ${t.desc}`);
  }
  process.exit(0);
}
const fail = (msg) => { console.error(msg); closeDb(); process.exit(1); };
openDb(config.dbFile);
if (cmd === 'tools' && (email === 'disable' || email === 'enable')) { // the runtime kill switch (site_kv; MAM_TOOLS_DISABLED stays the boot default)
  if (!REGISTRY[arg]) fail(`unknown tool ${arg || '(none)'} (known: ${Object.keys(REGISTRY).join(', ')})`);
  setToolDisabled(arg, email === 'disable');
  console.log(`${arg}: ${email}d site-wide (switched off now: ${[...disabled()].join(', ') || 'none'}${process.env.MAM_TOOLS_DISABLED ? '; MAM_TOOLS_DISABLED env also applies' : ''})`);
  closeDb();
  process.exit(0);
}
if (cmd === 'tools' && email === 'usage') { // tools usage <email>: tool_events summary per tool
  const u = get('SELECT id FROM users WHERE email = :email', { email: arg });
  if (!u) fail(`no user with email ${arg}`);
  const rows = usageOf(u.id);
  console.log(`${arg} tool usage (today = since 00:00 UTC):`);
  for (const r of rows) console.log(`  ${r.tool.padEnd(9)} today ${String(r.today).padStart(4)}   7d ${String(r.d7).padStart(4)}   total ${String(r.total).padStart(5)}`);
  if (!rows.length) console.log('  (none)');
  closeDb();
  process.exit(0);
}
if (MODCLI[cmd]) { // a command a module registered (ctx.cli; docs/modules.md), e.g. `trials` (billing)
  await MODCLI[cmd].fn({ argv: ARGV, args: [email, arg, arg2], flags: FLAGS, fail });
  closeDb();
  process.exit(0);
}
if (cmd === '2fa') { // 2fa off <email>   (`email` holds the subcommand, `arg` the address)
  if (email !== 'off' || !arg) fail('usage: 2fa off <email>');
  const target = get('SELECT id FROM users WHERE email = :email', { email: arg });
  if (!target) fail(`no user with email ${arg}`);
  disableTwoStep(target.id);
  console.log(`${arg}: two-step sign-in is off (secret and recovery codes cleared)`);
  closeDb();
  process.exit(0);
}
if (cmd === 'product') { // product [status|publish|disable|enable]   (`email` holds the subcommand)
  try {
    if (email === 'disable' || email === 'enable') productStore.setDisabled(email === 'disable');
    else if (email === 'publish') productStore.publish();
    else if (email && email !== 'status') fail('usage: product [status|publish|disable|enable]');
  } catch (e) { fail(e.message); }
  const s = productStore.status();
  { await storeMirror.sync(); const m = storeMirror.status(); if (m.enabled) console.log(`sandbox host mirror: Claude Code ${m.have?.claude || '-'}  product ${m.have?.product || '-'}${m.error ? `  error: ${m.error}` : ''}`); }
  console.log(`product store: ${s.enabled ? 'on' : 'off'}  live ${s.current || '-'}  this app's bundle ${s.bundle || '-'}${s.disabled ? '  DISABLED (sandboxes use their image copy)' : ''}  versions ${s.versions.join(', ') || '-'}`);
  closeDb();
  process.exit(0);
}
if (cmd === 'sandbox') { // sandbox preflight [<email>] | sandbox restart <email> | sandbox host [start|stop]   (`email` holds the subcommand here)
  if (!sandboxConfigured()) fail('no sandbox runtime configured (MAM_RUNTIME)');
  if (email === 'host') { // sandbox host [start|stop] [<host id>]: a sandbox host's power (runtime/host.js; no id = host 1). The RUNNING APP has its own view and follows: it probes before a start and at every sweep.
    const { host: power, hosts, runningOn } = await import('./lib/runtime/index.js');
    const h = arg2 === undefined ? hosts.byId(hosts.FIRST) || { id: hosts.FIRST } : hosts.byId(arg2);
    if (!h || h.state === 'removed') fail(`no workspace host ${arg2} (node server/cli.js hosts lists them)`);
    const host = power.at(h), name = Number(h.id) === hosts.FIRST ? 'sandbox host' : `sandbox host ${h.id}`;
    if (!host.managed()) fail(Number(h.id) === hosts.FIRST ? 'the sandbox host is not power-managed here (MAM_SANDBOX_HOST_INSTANCE unset)' : `${name} is not power-managed (no instance, or no power driver)`);
    let up = await host.ready();
    if (arg === 'start') { await host.up(300000); up = true; }
    else if (arg === 'stop') {
      const n = up ? (await runningOn(h)).length : 0;
      if (n) fail(`${n} workspace(s) are running there: not stopped`);
      console.log(`EC2 says: ${await host.power('stop')}`); up = false;
    } else if (arg) fail('usage: sandbox host [start|stop] [<host id>]');
    console.log(`${name}: ${up ? 'up (its docker proxy answers)' : 'down'}`);
    closeDb();
    process.exit(0);
  }
  const who = arg ? [get('SELECT id, email FROM users WHERE email = :email', { email: arg })] : null;
  if (who && !who[0]) fail(`no user with email ${arg}`);
  if (email === 'preflight') { // every member (or one): would their sandbox start? exit 1 when any would not
    let bad = 0;
    for (const u of who || all('SELECT id, email FROM users ORDER BY id')) {
      const why = await preflight(u.id);
      if (why) bad++;
      console.log(`${why ? 'FAIL' : 'ok  '} u${u.id} ${u.email}${why ? `: ${why}` : ''}`);
    }
    closeDb();
    process.exit(bad ? 1 : 0);
  }
  if (email !== 'restart' || !who) fail('usage: sandbox preflight [<email>]   |   sandbox restart <email>');
  // restart = the ONLY sanctioned way to move a running sandbox onto a new image: nothing is stopped unless the start is proven first
  const uid = who[0].id;
  const why = await preflight(uid);
  if (why) fail(`NOT restarting u${uid}: its sandbox would not start again (${why}). Nothing was stopped.`);
  markUpdating(uid); // the page covers its terminals with "Updating your workspace" until this is cleared (lib/sandbox.js)
  await stop(uid);
  let t;
  try { t = await ensure(uid); } catch (e) { clearUpdating(uid); fail(`u${uid}: stopped, but the start FAILED: ${e.message}\n  fix the cause, then run this command again (a stopped sandbox is recreated)`); }
  let up = false;
  for (const until = Date.now() + 30000; Date.now() < until && !up;) {
    try { await exec('true', uid, 2); up = true; } catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  let sessions = '';
  if (up) { try { sessions = (await exec('tmux -L claw ls -F "#{session_name}" 2>/dev/null || true', uid, 5)).out.filter(Boolean).join(', '); } catch { /* listing is a nicety */ } }
  clearUpdating(uid);
  t = (await describe(uid, true)) || t;
  console.log(`u${uid} sandbox ${t.status}${up ? ', agent answering' : ', agent NOT answering after 30 s'}; sessions restored: ${sessions || 'none'}`);
  closeDb();
  process.exit(up ? 0 : 1);
}
if (cmd === 'autoscale' || cmd === 'hosts') { // the pool of workspace hosts (lib/autoscale.js, docs/design/autoscale.md). The RUNNING APP reads the same database at every decision.
  const autoscale = await import('./lib/autoscale.js');
  const { hosts } = await import('./lib/runtime/index.js');
  const { bytes } = await import('./lib/tiers.js');
  const value = (v, what) => { if (v === '-') return null; const n = Number(v); if (v === undefined || v === '' || !Number.isFinite(n)) fail(`usage: autoscale ${what}`); return n; };
  const ADD = 'usage: hosts add instance=<id> docker=<https://address:port> [net=<a.b>] [slot=<name>] [size=<name>] [budget=<6g>]';
  try {
    if (cmd === 'hosts' && email === 'add') { // a host made by hand (deploy/aws/sandbox_pool.tf + dev/sandbox-host-deploy.sh): from now on members can be placed on it
      const kv = Object.fromEntries(ARGV.slice(2).map((a) => { const i = a.indexOf('='); return i > 0 ? [a.slice(0, i), a.slice(i + 1)] : [a, '']; }));
      const unknown = Object.keys(kv).filter((k) => !['instance', 'docker', 'net', 'slot', 'size', 'budget'].includes(k));
      if (unknown.length || !kv.instance || !/^(https?|unix):\/\//.test(kv.docker || '') || (kv.net && !/^\d{1,3}\.\d{1,3}$/.test(kv.net))) fail(ADD);
      const clash = hosts.list().find((h) => h.instance === kv.instance || h.docker_host === kv.docker || (kv.net && h.net === kv.net) || (kv.slot && h.slot === kv.slot));
      if (clash) fail(`host ${clash.id} already has that instance, endpoint, range or slot`);
      const h = hosts.add({ instance: kv.instance, docker_host: kv.docker, net: kv.net || '', slot: kv.slot || '', size: kv.size || '', mem_budget: kv.budget ? bytes(kv.budget) : 0 });
      console.log(`workspace host ${h.id} added (${h.instance}, ${h.docker_host}). No member lives on it yet: with auto-scale on, new members are placed there when it has the most room.`);
    } else if (cmd === 'hosts' && email === 'place') { // put ONE member who has no home yet on a named host (trying a new host with a test account before auto-scale is switched on)
      const u = arg ? get('SELECT id FROM users WHERE email = :email', { email: arg }) : null;
      const h = /^\d+$/.test(arg2 || '') ? hosts.byId(Number(arg2)) : null;
      if (!u || !h || h.state === 'removed') fail('usage: hosts place <email> <host id>   (a member of this site, a host of the list)');
      const { getUserKv } = await import('./lib/db.js');
      const { KV_PROVISIONED } = await import('./lib/runtime/docker.js');
      if (hosts.placed(u.id) || getUserKv(u.id, KV_PROVISIONED, null)) fail(`${arg} has a home already (on host ${hosts.of(u.id).id}): a home does not move with this command`);
      hosts.assign(u.id, h.id);
      console.log(`${arg} is placed on host ${h.id}: their workspace and home are made there at their first start.`);
    } else if (cmd === 'hosts' && (email === 'move' || email === 'move-back' || email === 'move-clean')) { // a member's home goes to another host (lib/move.js): only while their workspace is stopped
      const u = arg ? get('SELECT id FROM users WHERE email = :email', { email: arg }) : null;
      if (!u) fail(`usage: hosts ${email} <email>${email === 'move' ? ' <host id>' : ''}   (a member of this site)`);
      const move = await import('./lib/move.js');
      if (email === 'move') {
        if (!/^\d+$/.test(arg2 || '')) fail('usage: hosts move <email> <host id>');
        console.log(`moving ${arg} from host ${hosts.of(u.id).id} to host ${arg2} ...`);
        const r = await move.moveMember(u.id, Number(arg2), { by: 'cli', progress: (p) => console.log(p.phase === 'copy' ? `  copied ${Math.round(p.bytes / 1048576)} MB of archive` : `  ${p.phase}${p.bytes ? ` (${Math.round(p.bytes / 1048576)} MB of archive copied)` : ''}`) });
        console.log(r.copied
          ? `moved. Both homes agreed on: ${r.sum.entries} entries, ${r.sum.files} files, ${r.sum.bytes} bytes, tree ${r.sum.tree}, data ${r.sum.data} (${r.streamBytes} bytes of archive).\nThe home on host ${r.from} is kept until ${new Date(r.keepUntil * 1000).toISOString()}: until then "hosts move-back ${arg}" undoes the move.`
          : `${arg} had no home yet: they are now placed on host ${r.to}.`);
      } else if (email === 'move-back') {
        const r = await move.moveBack(u.id);
        console.log(`${arg} lives on host ${r.to} again, with the home as it was at the move. WHAT THEY DID SINCE is in the home on host ${r.from}, which is kept until ${new Date(r.keepUntil * 1000).toISOString()} and removed after that ("hosts move-back ${arg}" again returns them to it).`);
      } else {
        const r = await move.dropKept(u.id, { wake: true });
        console.log(`copies of ${arg}'s home that are not their own: removed on host(s) ${r.removed.join(', ') || '-'}${r.left.length ? `; LEFT on host(s) ${r.left.join(', ')}` : ''}`);
      }
    } else if (cmd === 'hosts' && email) fail(`usage: hosts   |   ${ADD.slice(7)}   |   hosts place <email> <host id>   |   hosts move <email> <host id>   |   hosts move-back <email>   |   hosts move-clean <email>`);
    else if (cmd === 'autoscale' && email === 'rebalance' && (arg === 'on' || arg === 'off' || arg === 'default')) { (await import('./lib/move.js')).setSettings({ rebalance: arg === 'default' ? null : arg === 'on' }); if (arg === 'on') console.log('NOTE: the rule moves a member\'s home only while their workspace is stopped, and a member who opens their workspace during a move makes the move give up (they start on the host they live on). Before the rule is switched on at a site with members, move a home by hand between its real hosts ("hosts move"), and open that member\'s workspace during a second move, to see both go well there (docs/design/autoscale.md "Build status").'); }
    else if (cmd === 'autoscale' && email === 'moves-day') (await import('./lib/move.js')).setSettings({ movesDay: value(arg, 'moves-day <n|->') });
    else if (cmd === 'autoscale' && (email === 'on' || email === 'off' || email === 'default')) autoscale.setLimits({ on: email === 'default' ? null : email === 'on' });
    else if (cmd === 'autoscale' && email === 'hosts-max') autoscale.setLimits({ hostsMax: value(arg, 'hosts-max <n|->') });
    else if (cmd === 'autoscale' && email === 'spend-max') autoscale.setLimits({ spendMax: value(arg, 'spend-max <dollars|->') });
    else if (cmd === 'autoscale' && email) fail('usage: autoscale [on|off|default]   |   autoscale hosts-max <n|->   |   autoscale spend-max <dollars|->   |   autoscale rebalance on|off|default   |   autoscale moves-day <n|->');
  } catch (e) { fail(e.message); }
  const s = await autoscale.status(), l = s.limits;
  const src = (set) => (set ? 'set by an admin' : 'the default');
  console.log(`auto-scale: ${l.on ? 'on' : 'off'} (${src(l.onSet)})   most hosts: ${l.hostsMax} (${src(l.hostsMaxSet)})   most spend a month: ${l.spendMax > 0 ? '$' + l.spendMax : 'no ceiling set - the pool adds nothing'} (${src(l.spendMaxSet)})`);
  console.log(`this month (${s.spend.month}): about $${s.spend.spent} so far, $${s.spend.projected} if every host that is up stays up${s.spend.known ? '' : '   (no price per host hour is known for every host: MAM_SANDBOX_HOST_PRICE_HOUR)'}`);
  for (const h of s.hosts) console.log(`host ${h.id}  ${h.instance}  ${h.power}  members ${h.members}  running ${h.running ?? '-'}  ${h.usedMb ?? '-'} of ${h.budgetMb || '-'} MB  up ${h.upMin} min this month${h.slot ? `  slot ${h.slot}` : ''}${h.net ? `  net ${h.net}` : ''}${h.size ? `  ${h.size}` : ''}${h.candidate ? '  (no member: a candidate for removal)' : ''}`);
  const mv = s.moves;
  console.log(`rebalance: ${mv.rebalance ? (l.on ? 'on' : 'on, but auto-scale is off: nobody is moved') : 'off'} (${src(mv.rebalanceSet)})   most moves a day: ${mv.movesDay} (${src(mv.movesDaySet)}), ${mv.movesLastDay} in the last 24 h   a moved home is kept ${mv.keepHours} h`);
  for (const k of mv.kept) console.log(`  a copy of member ${k.uid}'s home lies on host ${k.host} ${k.until < 0 ? 'and is being removed' : `until ${new Date(k.until * 1000).toISOString()}`}${k.state === 'failed' ? ' (left by a failed move)' : ''}`);
  for (const m of mv.recent.slice(0, 5)) console.log(`  move ${m.id}: member ${m.uid}  host ${m.from} -> ${m.to}  ${m.by}  ${m.state}  ${new Date(m.at * 1000).toISOString()}${m.state === 'done' ? `  ${m.files} files, ${m.bytes} bytes` : ''}${m.note ? `  (${m.note})` : ''}`);
  if (s.notice) console.log(`NOTICE: ${s.notice.text}`);
  closeDb();
  process.exit(0);
}
if (cmd === 'claude') { // status | upgrade | auto on|off (site_kv; the running app's scheduler reads the same DB)
  if (email === 'auto') {
    if (arg !== 'on' && arg !== 'off') fail('usage: claude auto on|off');
    claudeStore.setAuto(arg === 'on');
  } else if (email === 'upgrade') {
    if (!claudeStore.enabled()) fail('Claude Code store not configured (MAM_CLAUDE_STORE unset or missing)');
    await claudeStore.check({ force: true });
  } else if (email !== 'status') fail('usage: claude status|upgrade|auto on|off');
  const s = claudeStore.status();
  { await storeMirror.sync(); const m = storeMirror.status(); if (m.enabled) console.log(`sandbox host mirror: Claude Code ${m.have?.claude || '-'}  product ${m.have?.product || '-'}${m.error ? `  error: ${m.error}` : ''}`); }
  console.log(`claude store: ${s.enabled ? 'on' : 'off'}  installed ${s.installed || '-'}  latest ${s.latest || '-'}  auto-upgrade ${s.auto ? 'on' : 'off'}  versions ${s.versions.join(', ') || '-'}`);
  if (s.lastCheck) console.log(`last check ${new Date(s.lastCheck.at * 1000).toISOString()}${s.lastCheck.error ? `  error: ${s.lastCheck.error}` : ''}`);
  closeDb();
  process.exit(0);
}
if (cmd === 'seed-projects') { // a project registry from a JSON file (its `context` field is ignored since 2026-11-09)
  const target = get('SELECT id FROM users WHERE email = :email', { email: arg });
  if (!target) fail(`no user with email ${arg}`);
  try {
    const r = seedRegistry(target.id, JSON.parse(readFileSync(email, 'utf8')), { dryRun: FLAGS.has('--dry-run') });
    console.log(`${FLAGS.has('--dry-run') ? 'would upsert' : 'upserted'} ${r.ok} of ${r.total}` + (r.skipped.length ? `; skipped ${r.skipped.length}:\n  ${r.skipped.join('\n  ')}` : ''));
  } catch (e) { fail(`seed-projects: ${e.message}`); }
  closeDb();
  process.exit(0);
}
if (cmd === 'moves') { // moves <email> [--drop <id>]: pending folder moves (lib/folderMove.js PENDING_KEY): what blocks a folder, and the way to clear one reconcile cannot
  const u = get('SELECT id, email FROM users WHERE email = :email', { email });
  if (!u) fail(`no user with email ${email}`);
  const { pendingList, dropPendingMove } = await import('./lib/folderMove.js');
  const { projectBridge } = await import('./lib/bridge.js');
  const { SANDBOX_HOST } = await import('./lib/sandbox.js');
  const stateOf = async (e) => {
    try {
      const r = await Promise.race([projectBridge({ op: 'project_relocate_status', host: SANDBOX_HOST, id: e.id, moves: e.moves }, u.id), new Promise((_, no) => setTimeout(() => no(new Error('no answer in 25 s')), 25000))]);
      return { busy: !!r.busy, text: `${r.busy ? 'a move is RUNNING in the workspace; ' : ''}${r.journal ? `journal ${e.id}: ${r.state} (${r.done}/${r.steps} steps)` : `no journal; the folders are ${r.state === 'to' ? 'at the new places' : r.state === 'from' ? 'at the old places' : r.state}`}` };
    } catch (err) { return { busy: null, text: `workspace did not answer (${err.message})` }; }
  };
  const list = pendingList(u.id);
  const di = ARGV.indexOf('--drop');
  const dropId = di >= 0 ? ARGV[di + 1] : '';
  if (di >= 0 && !dropId) fail('--drop needs the id of a pending move (node server/cli.js moves <email> lists them)');
  if (!list.length) console.log(`${u.email}: no pending folder moves`);
  for (const e of list) {
    const st = await stateOf(e);
    console.log(`${u.email}: ${e.id}${e.back ? ` (undoing: ${e.back})` : ''}  ${new Date((e.at || 0) * 1000).toISOString()}\n  ${(e.moves || []).map((m) => `${m.from} -> ${m.to}`).join(', ')}\n  tasks ${(e.ids || []).join(', ')}\n  ${st.text}`);
    if (dropId && e.id === dropId) {
      if (st.busy === true) fail(`${e.id}: a move is running in the workspace: not dropped`);
      if (st.busy === null && !FLAGS.has('--force')) fail(`${e.id}: the workspace did not answer, so it is not known whether a move runs: not dropped (--force drops it anyway)`);
      console.log(dropPendingMove(u.id, e.id) ? `${e.id}: dropped (the folders stay where they are; check them with: node server/cli.js tree-check ${u.email})` : `${e.id}: already gone`);
    }
  }
  if (dropId && !list.some((e) => e.id === dropId)) fail(`no pending move ${dropId}`);
  closeDb();
  process.exit(0);
}
if (cmd === 'tree-check') { // the invariant: every folder where the tree puts it (lib/treePaths.js treeCheck); exit 1 when any is not
  const { treeCheck, treeCheckLines } = await import('./lib/treePaths.js');
  const users = FLAGS.has('--all') ? all('SELECT id, email FROM users WHERE id IN (SELECT uid FROM task_dir) ORDER BY id') : all('SELECT id, email FROM users WHERE email = :email', { email });
  if (!users.length && !FLAGS.has('--all')) fail(`no user with email ${email}`);
  let bad = 0;
  for (const u of users) {
    const r = treeCheck(u.id);
    const n = get('SELECT COUNT(*) AS n FROM task_dir WHERE uid = :uid', { uid: u.id }).n;
    console.log(`${u.email}: ${r.length ? `${r.length} of ${n} folders NOT where the tree puts them` : `all ${n} folders where the tree puts them`}`);
    for (const line of treeCheckLines(r)) console.log(line);
    bad += r.length;
    // the disk, as its own kind of finding (2026-12-22): a task whose stored folder is not in the workspace any more (moved or renamed by hand).
    // Only while the workspace answers (it is never woken for this): otherwise the line says it was not looked at. Nothing is renamed or adopted.
    const { goneFolders, goneLines } = await import('./lib/folderGone.js');
    const gone = await Promise.race([goneFolders(u.id), new Promise((res) => setTimeout(() => res(null), 25000))]);
    if (gone === null) console.log('  disk: not checked (the workspace did not answer: asleep, or not reachable from here)');
    else { console.log(`  disk: ${gone.length ? `${gone.length} folder${gone.length === 1 ? '' : 's'} GONE from the workspace` : 'every folder is there'}`); for (const line of goneLines(gone)) console.log(line); bad += gone.length; }
  }
  closeDb();
  process.exit(bad ? 1 : 0);
}
if (cmd === 'tree-from-paths') { // the tree rebuilt to match the folder paths (lib/treePaths.js); the server runs it once per database by itself
  const { treeFromPaths, treePathsReport } = await import('./lib/treePaths.js');
  const dry = FLAGS.has('--dry-run');
  const users = FLAGS.has('--all') ? all('SELECT id, email FROM users WHERE id IN (SELECT uid FROM task_dir) ORDER BY id') : all('SELECT id, email FROM users WHERE email = :email', { email });
  if (!users.length) fail(FLAGS.has('--all') ? 'no member has a folder' : `no user with email ${email}`);
  let bad = 0;
  for (const u of users) {
    console.log(`${u.email}:`);
    try {
      const r = treeFromPaths(u.id, { dry });
      for (const line of treePathsReport(r, dry)) console.log(line);
      if (r.after.match + r.after.left !== r.total) bad++;
    } catch (e) { console.log(`  FAILED ${e.message}`); bad++; }
  }
  closeDb();
  process.exit(bad ? 1 : 0);
}
const user = get('SELECT id FROM users WHERE email = :email', { email });
if (!user) fail(`no user with email ${email}`);

if (cmd === 'delete-user') { // delete-user <email> [--yes]: the account, everything it owns (ON DELETE CASCADE) and its sandbox home. Without --yes it only says what it would do.
  const u = get('SELECT * FROM users WHERE id = :id', { id: user.id });
  const n = (q) => { try { return get(q, { id: u.id }).n; } catch { return '?'; } };
  console.log(`${email}: id ${u.id}, login ${u.login}, ${u.verified_at ? 'confirmed' : 'NOT confirmed'}, created ${new Date(u.created_at * 1000).toISOString().slice(0, 10)}, ${n('SELECT COUNT(*) AS n FROM posts WHERE user_id = :id')} posts, perms: ${permsOf(u.id).join(',') || 'none'}`);
  if (permsOf(u.id).includes('admin')) fail('refusing to delete an admin (demote first)');
  if (!FLAGS.has('--yes')) { console.log('nothing deleted: add --yes to delete this account, its data and its sandbox home'); closeDb(); process.exit(0); }
  // What the modules hold outside our database, as lib/removeAccount.js does (billing: the Stripe subscription, then the CUSTOMER too,
  // their copy of the email and the saved card: no payment data is left behind). `say` prints what was done; a throw names its step.
  // first what can refuse with nothing gone yet: a copy of the home that a move left on another workspace host (lib/removeAccount.js)
  try { const rt0 = await import('./lib/runtime/index.js'); if (rt0.configured()) await rt0.dropHomeCopies(u.id); }
  catch (e) { fail(`${e.message} The account is untouched.`); }
  try { await hooks.each('accountRemoval.purge', u.id, { say: (m) => console.log(m) }); }
  catch (e) { fail(`${e.step || 'Removal step failed'} (${e.message}); the account is untouched`); }
  const rt = await import('./lib/runtime/index.js');
  if (rt.configured()) {
    try { const r = await rt.destroyHome(u.id); console.log(r.left ? `sandbox stopped; home volume ${r.volume} is LEFT (remove it on the host: docker volume rm ${r.volume})` : 'sandbox stopped, home removed'); }
    catch (e) { fail(`sandbox home not removed (${e.message}); the account is untouched`); }
  }
  run('DELETE FROM users WHERE id = :id', { id: u.id });
  console.log(`${email}: account deleted`);
  closeDb();
  process.exit(0);
}
if (cmd === 'connect-cred') { // connect-cred <email> dial: the relay credentials (lib/relay.js), for piping into a file - never into a log
  if (arg === 'dial') console.log(`MAM_CONNECT_URL=${config.baseUrl}/api/bp/v1/connect\nMAM_CONNECT_CREDENTIAL=${connectCredential(user.id)}\nMAM_CONNECT_UID=${user.id}`);
  else fail('usage: connect-cred <email> dial');
  closeDb();
  process.exit(0);
}
if (cmd === 'net') { // net <email> [reset]: the month's upload allowance (lib/netuse.js)
  if (arg === 'reset') resetNet(user.id);
  else if (arg !== undefined) fail('usage: net <email> [reset]');
  const used = usedBy(user.id), a = allowanceOf(user.id);
  console.log(`${email} ${monthOf(Math.floor(Date.now() / 1000))} used ${human(used)} (${used} bytes) of ${a ? human(a) : 'no limit'}${arg === 'reset' ? '  (reset)' : ''}`);
  closeDb();
  process.exit(0);
}
if (cmd === 'tier') {
  try {
    console.log(`${email} tier ${JSON.stringify(arg === undefined ? tierOf(user.id) : setTier(user.id, arg === '-' ? '' : arg))}`);
  } catch (e) { fail(e.message); }
  closeDb();
  process.exit(0);
}
if (cmd === 'theme-schedule') { // theme-schedule <email> ["07:00=midnight,09:25=paper,..." [tz] | -]: show / set / clear the day clock
  try {
    if (arg === '-') setSchedule(user.id, null);
    else if (arg !== undefined) setSchedule(user.id, parseSchedule(arg, arg2 || 'America/New_York'));
  } catch (e) { fail(`theme-schedule: ${e.message}`); }
  const s = getSchedule(user.id);
  console.log(`${email} theme schedule: ${s ? `${s.tz} ${s.slots.map(([a, t]) => `${a}=${t}`).join(',')}` : '(none: the default clock)'}; theme now ${themeNow(user.id)}`);
  closeDb();
  process.exit(0);
}
if (cmd === 'tools') {
  console.log(`${email} tools: ${toolsOf(user.id).join(', ') || '(none)'}   image variant: ${variantFor(user.id) || 'base'}`);
  closeDb();
  process.exit(0);
}
if (cmd === 'perms') {
  console.log(`${email} permissions: ${permsOf(user.id).join(', ') || '(none)'}`);
  console.log(`effective limits ${JSON.stringify(limitsOf(user.id))}   (0 = no limit)`);
  closeDb();
  process.exit(0);
}
if (cmd === 'verify') {
  run('UPDATE users SET verified_at = COALESCE(verified_at, unixepoch()) WHERE email = :email', { email });
  // the admin role of MAM_ADMIN_EMAILS goes with the proof of the address (auth.js proveAddress), and here the operator is the proof
  if (config.adminEmails.includes(String(email).toLowerCase())) run("UPDATE users SET role = 'admin' WHERE email = :email", { email });
  console.log(`${email} is verified`);
  await provisionSoon(user.id); // no-op unless the sandbox runtime is configured; failures are logged, not fatal
  closeDb();
  process.exit(0);
}
const [op, perm] = ALIAS[cmd] || [cmd, arg];
if (!perm) fail(`usage: ${op} <email> <perm>   (known: ${knownList()})`);
let changed;
try { changed = (op === 'grant' ? grantPerm : revokePerm)(user.id, perm); } catch (e) { fail(e.message); }
const word = op === 'grant' ? 'granted' : 'revoked';
if (cmd === 'promote') console.log(`${email} is now an admin`);
else if (cmd === 'demote') console.log(`${email} is now a member`);
else console.log(`${email}: ${perm} ${changed ? word : `was already ${op === 'grant' ? 'granted' : 'not held'}`}`);
if (perm.startsWith('unlimited_')) console.log('sandbox limits apply at the next start (stop + start the sandbox)');
closeDb();
