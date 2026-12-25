import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { healthy, jumpAtTop, plan, resolvers, restoreText, rules, upLimit, upMbit } from '../server/netguard.js';

const p = plan({ MAM_SANDBOX_PREFIX: 'mamx', MAM_SANDBOX_NET: '172.30' });

test('plan: bridges, chains, subnets and infra addresses derive from the prefix and net; bad values are refused', () => {
  assert.deepEqual(plan({}), { prefix: 'mam', chain: 'MAM-MAM', restricted: { bridge: 'mam-sbx', subnet: '172.29.0.0/20', members: '172.29.4.0/22', infra: ['172.29.0.2', '172.29.0.3', '172.29.0.4'] },
    lan: { bridge: 'mam-sbxlan', subnet: '172.29.16.0/20', members: '172.29.20.0/22', infra: ['172.29.16.2', '172.29.16.3', '172.29.16.4'] }, appHosts: [], upMbit: 20 });
  assert.deepEqual([p.chain, p.restricted.bridge, p.lan.bridge, p.lan.infra[0]], ['MAM-MAMX', 'mamx-sbx', 'mamx-sbxlan', '172.30.16.2']);
  assert.throws(() => plan({ MAM_SANDBOX_PREFIX: 'toolongpfx' }), /1-8 chars/); // toolongpfx-sbxlan > 15
  assert.throws(() => plan({ MAM_SANDBOX_PREFIX: 'Bad Prefix' }), /1-8 chars/);
  assert.throws(() => plan({ MAM_SANDBOX_NET: '172.29.0' }), /two octets/);
  assert.throws(() => plan({ MAM_SANDBOX_NET: '300.1' }), /two octets/);
});

test('app hosts (a sandbox host apart from the app): only they may open ttyd / chatd on both bridges, first in the chain; bad values refused', () => {
  const p = plan({ MAM_SANDBOX_NET: '172.30', MAM_NETGUARD_APP_HOSTS: '10.20.0.7, 10.20.0.8' });
  assert.deepEqual(p.appHosts, ['10.20.0.7', '10.20.0.8']);
  const f = rules(p).forward;
  assert.deepEqual(f.slice(0, 4), ['mam-sbx', 'mam-sbxlan', 'mam-sbx', 'mam-sbxlan'].map((br, i) =>
    ['-s', i < 2 ? '10.20.0.7' : '10.20.0.8', '-o', br, '-p', 'tcp', '-m', 'multiport', '--dports', '7681,7682', '-j', 'ACCEPT']));
  assert.equal(f.filter((r) => r.includes('ACCEPT')).length, 4); // nothing else is ever accepted outright
  assert.deepEqual(plan({}).appHosts, []);
  assert.equal(rules(plan({})).forward.some((r) => r.includes('ACCEPT')), false);
  assert.throws(() => plan({ MAM_NETGUARD_APP_HOSTS: '10.20.0.0/16' }), /must be an IPv4 address/);
  assert.throws(() => plan({ MAM_NETGUARD_APP_HOSTS: '10.20.0.999' }), /must be an IPv4 address/);
});

test('resolvers: non-loopback IPv4 nameservers only, deduped and sorted', () => {
  assert.deepEqual(resolvers('nameserver 127.0.0.53\nsearch x', 'nameserver 192.168.50.1\n# nameserver 1.2.3.4\nnameserver  8.8.8.8 \nnameserver 192.168.50.1\nnameserver ::1'), ['192.168.50.1', '8.8.8.8']);
  assert.deepEqual(resolvers(undefined, ''), []);
});

test('rules: the exact forward + input lists for both bridges', () => {
  const r = rules(p, ['192.168.50.1']);
  const j = (l) => l.map((a) => a.join(' '));
  assert.deepEqual(j(r.forward), [
    '-s 172.30.0.2 -j RETURN', '-s 172.30.0.3 -j RETURN', '-s 172.30.0.4 -j RETURN', '-s 172.30.16.2 -j RETURN', '-s 172.30.16.3 -j RETURN', '-s 172.30.16.4 -j RETURN',
    '-i mamx-sbx -o mamx-sbx -s 172.30.4.0/22 -d 172.30.4.0/22 -j DROP', '-i mamx-sbxlan -o mamx-sbxlan -s 172.30.20.0/22 -d 172.30.20.0/22 -j DROP', // member to member: cut
    '-i mamx-sbx ! -o mamx-sbx -j MAM-MAMX-UP', '-i mamx-sbxlan ! -o mamx-sbxlan -j MAM-MAMX-UP', // the upload cap: after the infra exemptions, before the established RETURN
    '-i mamx-sbx -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN',
    '-i mamx-sbx -o mamx-sbx -j RETURN',
    '-i mamx-sbx -p udp -d 192.168.50.1 --dport 53 -j RETURN', '-i mamx-sbx -p tcp -d 192.168.50.1 --dport 53 -j RETURN',
    '-i mamx-sbx -p tcp -m multiport --dports 25,465,587 -j DROP', // no SMTP out of the restricted bridge: mailgw (an infra address, above) is the only way
    '-i mamx-sbx -d 10.0.0.0/8 -j DROP', '-i mamx-sbx -d 172.16.0.0/12 -j DROP', '-i mamx-sbx -d 192.168.0.0/16 -j DROP',
    '-i mamx-sbx -d 100.64.0.0/10 -j DROP', '-i mamx-sbx -d 169.254.0.0/16 -j DROP',
    '-i mamx-sbxlan -p udp -d 192.168.50.1 --dport 53 -j RETURN', '-i mamx-sbxlan -p tcp -d 192.168.50.1 --dport 53 -j RETURN',
    '-i mamx-sbxlan -d 169.254.0.0/16 -j DROP',
  ]);
  assert.deepEqual(j(r.input), [
    '-s 172.30.0.2 -j RETURN', '-s 172.30.0.3 -j RETURN', '-s 172.30.0.4 -j RETURN', '-s 172.30.16.2 -j RETURN', '-s 172.30.16.3 -j RETURN', '-s 172.30.16.4 -j RETURN',
    '-i mamx-sbx -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN', '-i mamx-sbx -j DROP',
  ]);
  // exemptions come before every DROP; the lan bridge is never dropped for anything but 169.254/16 and never touches INPUT
  const f = j(r.forward);
  assert.ok(f.findIndex((l) => l.startsWith('-s ')) < f.findIndex((l) => l.endsWith('DROP')));
  assert.deepEqual(f.filter((l) => l.includes('sbxlan') && l.endsWith('DROP')), ['-i mamx-sbxlan -o mamx-sbxlan -s 172.30.20.0/22 -d 172.30.20.0/22 -j DROP', '-i mamx-sbxlan -d 169.254.0.0/16 -j DROP']); // member to member, and the metadata range
  assert.ok(!j(r.input).some((l) => l.includes('sbxlan')));
  assert.ok(!f.some((l) => l.includes('sbxlan') && l.includes('dports'))); // the lan bridge keeps SMTP (a mail relay on the LAN)
  assert.ok(f.indexOf('-s 172.30.0.4 -j RETURN') < f.findIndex((l) => l.includes('dports'))); // mailgw is exempt from the SMTP drop
  assert.equal(rules(p).forward.length, 19); // no resolvers: no DNS rules
});

test('restoreText: one atomic iptables-restore --noflush transaction declaring both chains', () => {
  const t = restoreText(p, []);
  const lines = t.split('\n');
  assert.deepEqual(lines.slice(0, 4), ['*filter', ':MAM-MAMX - [0:0]', ':MAM-MAMX-IN - [0:0]', ':MAM-MAMX-UP - [0:0]']);
  assert.deepEqual(lines.slice(-2), ['COMMIT', '']);
  assert.equal(lines.filter((l) => l.startsWith('-A MAM-MAMX ')).length, 19);
  assert.equal(lines.filter((l) => l.startsWith('-A MAM-MAMX-UP ')).length, 6);
  assert.ok(lines.includes('-A MAM-MAMX-UP -m hashlimit --hashlimit-above 2500kb/s --hashlimit-burst 5000kb --hashlimit-mode srcip --hashlimit-name mamx-up -j DROP'));
  assert.equal(lines.filter((l) => l.startsWith('-A MAM-MAMX-IN ')).length, 8);
  assert.ok(lines.includes('-A MAM-MAMX -i mamx-sbx -d 192.168.0.0/16 -j DROP'));
  assert.ok(!/-[FXPZ] |flush/i.test(t.replace(/^-A .*$/gm, '')));
});

test('jumpAtTop: first, or behind only other stacks\' MAM-* jumps', () => {
  const U = (l) => `-A DOCKER-USER ${l}`;
  const top = (ls) => jumpAtTop(['-N DOCKER-USER', ...ls], 'DOCKER-USER', 'MAM-MAMX');
  assert.equal(top([U('-j MAM-MAMX'), U('-j RETURN')]), true);
  assert.equal(top([U('-j MAM-OTHER'), U('-j MAM-MAMX'), U('-j RETURN')]), true);
  assert.equal(top([U('-j RETURN'), U('-j MAM-MAMX')]), false);
  assert.equal(top([U('-s 1.2.3.4 -j DROP'), U('-j MAM-MAMX')]), false);
  assert.equal(top([U('-j RETURN')]), false);
  assert.equal(top([]), false);
});

test('healthy: a recent status file', () => {
  const f = `/tmp/netguard-test-${process.pid}`;
  assert.equal(healthy(90, f), false);
  writeFileSync(f, '1\n');
  assert.equal(healthy(90, f), true);
  utimesSync(f, new Date(Date.now() - 200000), new Date(Date.now() - 200000));
  assert.equal(healthy(90, f), false);
  if (existsSync(f)) rmSync(f);
});

test('upload cap: MAM_NET_UP_MBIT default 20 = 2500kb/s on both bridges, 0 = no cap, junk = default', () => {
  assert.equal(p.upMbit, 20);
  assert.deepEqual(upLimit(20), { rate: '2500kb/s', burst: '5000kb' });
  assert.deepEqual(upLimit(0.1), { rate: '13kb/s', burst: '64kb' });
  const jumps = (q) => rules(q).forward.filter((a) => a.includes('MAM-MAMX-UP'));
  assert.equal(jumps(p).length, 2);
  const f = rules(p).forward.map((a) => a.join(' '));
  const first = f.findIndex((l) => l.endsWith('MAM-MAMX-UP'));
  assert.ok(first > f.indexOf('-s 172.30.16.4 -j RETURN') && first > f.findIndex((l) => l.endsWith('DROP')) - 1 && first < f.findIndex((l) => l.includes('ESTABLISHED')));
  const off = plan({ MAM_SANDBOX_PREFIX: 'mamx', MAM_SANDBOX_NET: '172.30', MAM_NET_UP_MBIT: '0' });
  assert.equal(off.upMbit, 0);
  assert.equal(jumps(off).length, 0);
  assert.deepEqual(rules(off).up, []);
  assert.ok(!restoreText(off, []).includes('hashlimit'));
  for (const junk of ['abc', '-5', 'NaN', '']) assert.equal(upMbit(junk), 20, junk);
  assert.equal(upMbit('8'), 8);
  assert.ok(rules(plan({ MAM_SANDBOX_PREFIX: 'mamx', MAM_SANDBOX_NET: '172.30', MAM_NET_UP_MBIT: '8' })).up.some((a) => a.includes('1000kb/s')));
});
