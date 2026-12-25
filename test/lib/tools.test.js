import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
await freshDb();
const X = await import('../../server/lib/tools.js');
const P = await import('../../server/lib/perms.js');
const T = await import('../../server/lib/tiers.js');
const D = await import('../../server/lib/runtime/docker.js');
let u;
beforeEach(async () => { await freshDb(); u = await addUser(); for (const k of ['MAM_TOOLS_DISABLED', 'MAM_TIERS', 'MAM_SANDBOX_IMAGE']) delete process.env[k]; process.env.MAM_TIER_DEFAULT = 'low'; });

test('the shipped registry validates and carries browser + mail + schedule + amazon + devtools', () => {
  assert.deepEqual(X.toolNames(), ['browser', 'mail', 'schedule', 'amazon', 'devtools']);
  assert.deepEqual(X.REGISTRY.mail.limits, { per_day: 50, recipients: 5, attach_mb: 10 });
  assert.deepEqual(X.variants(), ['browser']);
  assert.deepEqual(X.registryEnv(), ['MAM_TOOL_BROWSER=1', 'MAM_TOOL_PACKS=webmcp', 'MAM_MAIL_URL=http://mailgw:7690', 'MAM_TOOL_PACKS=devtools']);
  assert.deepEqual(X.packNames(), ['webmcp', 'devtools']); // a pack a non-pack tool brings along (browser -> webmcp) is a known pack: the dockerproxy admits it
});

test('validateRegistry: closed kinds, perm naming, variant chain, env shape', () => {
  const ok = { kind: 'image', variant: 'browser', perm: 'tool_a', tiers: [], desc: 'd' };
  const bad = (reg, re) => assert.throws(() => X.validateRegistry(reg), re);
  assert.ok(X.validateRegistry({ a: ok }));
  bad({ a: { ...ok, kind: 'vm' } }, /kind must be one of image\|pack\|gateway\|app/);
  bad({ a: { ...ok, perm: 'tool_b' } }, /perm must be tool_a/);
  bad({ a: { ...ok, variant: 'gpu' } }, /variant must be one of browser/);
  bad({ a: { ...ok, kind: 'pack' } }, /only image tools have a variant/);
  bad({ a: { ...ok, tiers: 'low' } }, /tiers/);
  bad({ a: { ...ok, env: { lower: '1' } } }, /bad env/);
  bad({ a: { ...ok, desc: '' } }, /desc required/);
  const gw = { kind: 'gateway', perm: 'tool_g', tiers: [], desc: 'd', limits: { per_day: 5 } };
  assert.ok(X.validateRegistry({ g: gw }));
  assert.ok(X.validateRegistry({ s: { kind: 'app', perm: 'tool_s', tiers: ['low'], desc: 'd' } })); // an app-served tool: no variant, no limits
  bad({ s: { kind: 'app', perm: 'tool_s', tiers: [], desc: 'd', variant: 'browser' } }, /only image tools have a variant/);
  bad({ s: { kind: 'app', perm: 'tool_s', tiers: [], desc: 'd', limits: { a: 1 } } }, /only gateway tools have limits/);
  bad({ g: { ...gw, limits: { per_day: -1 } } }, /bad limit per_day/);
  bad({ g: { ...gw, limits: { per_day: 1.5 } } }, /bad limit/);
  bad({ g: { ...gw, limits: [] } }, /limits must be an object/);
  bad({ a: { ...ok, limits: { per_day: 1 } } }, /only gateway tools have limits/);
  bad({ A: ok }, /bad name/);
  bad([], /not an object/);
});

test('perms: every registry tool has a tool_<name> perm in the closed set; grant/revoke work', () => {
  assert.ok(P.knownPerms().includes('tool_browser') && P.knownPerms().includes('tool_devtools'));
  assert.equal(P.grantPerm(u.id, 'tool_browser'), true);
  assert.equal(P.revokePerm(u.id, 'tool_browser'), true);
});

test('resolveTools (pure): tier defaults ∪ grants minus the kill switch', () => {
  assert.deepEqual(X.resolveTools('low', []), ['schedule', 'amazon', 'devtools']);
  assert.deepEqual(X.resolveTools('med', []), ['browser', 'mail', 'schedule', 'amazon', 'devtools']);
  assert.deepEqual(X.resolveTools('low', ['tool_browser']), ['browser', 'schedule', 'amazon', 'devtools']);
  assert.deepEqual(X.resolveTools('low', ['tool_mail']), ['mail', 'schedule', 'amazon', 'devtools']);
  assert.deepEqual(X.resolveTools('high', ['tool_browser'], new Set(['browser'])), ['mail', 'schedule', 'amazon', 'devtools']);
  assert.deepEqual(X.resolveTools('nope', []), []);
});

test('toolsOf / variantFor / envFor follow the tier, the grant and MAM_TOOLS_DISABLED', () => {
  assert.deepEqual([X.toolsOf(u.id), X.variantFor(u.id), X.envFor(u.id)], [['schedule', 'amazon', 'devtools'], '', ['MAM_TOOL_PACKS=devtools']]);
  P.grantPerm(u.id, 'tool_browser');
  assert.deepEqual([X.toolsOf(u.id), X.variantFor(u.id), X.envFor(u.id)], [['browser', 'schedule', 'amazon', 'devtools'], 'browser', ['MAM_TOOL_BROWSER=1', 'MAM_TOOL_PACKS=webmcp,devtools']]);
  process.env.MAM_TOOLS_DISABLED = ' browser , nosuch';
  assert.deepEqual([X.toolsOf(u.id), X.variantFor(u.id), X.envFor(u.id)], [['schedule', 'amazon', 'devtools'], '', ['MAM_TOOL_PACKS=devtools']]);
  delete process.env.MAM_TOOLS_DISABLED;
  P.revokePerm(u.id, 'tool_browser');
  T.setTier(u.id, 'med');
  assert.deepEqual([X.toolsOf(u.id), X.variantFor(u.id)], [['browser', 'mail', 'schedule', 'amazon', 'devtools'], 'browser']);
});

test('the runtime kill switch (site_kv tools_disabled) unions with MAM_TOOLS_DISABLED and applies at once', async () => {
  const db = await import('../../server/lib/db.js');
  P.grantPerm(u.id, 'tool_mail');
  assert.ok(X.toolsOf(u.id).includes('mail'));
  db.setSiteKv('tools_disabled', ['mail']);
  assert.ok(!X.toolsOf(u.id).includes('mail'));
  process.env.MAM_TOOLS_DISABLED = 'browser';
  assert.deepEqual([...X.disabled()].sort(), ['browser', 'mail']);
  delete process.env.MAM_TOOLS_DISABLED;
  db.setSiteKv('tools_disabled', []);
  assert.ok(X.toolsOf(u.id).includes('mail'));
});

test('variantOf picks the highest variant of a chain; non-image tools never need one', () => {
  const reg = { a: { kind: 'image', variant: 'browser' }, b: { kind: 'image', variant: 'gpu' }, c: { kind: 'pack' } };
  assert.equal(X.variantOf(['c']), '');
  assert.equal(X.variantOf(['a', 'c'], reg, ['browser', 'gpu']), 'browser');
  assert.equal(X.variantOf(['b', 'a'], reg, ['browser', 'gpu']), 'gpu');
});

test('variantImage inserts -variant before the tag and keeps registry prefixes, ports and digests', () => {
  const f = X.variantImage;
  assert.deepEqual([f('mam-sandbox:latest', 'browser'), f('mam-sandbox:latest', ''), f('mam-sandbox', 'browser')],
    ['mam-sandbox-browser:latest', 'mam-sandbox:latest', 'mam-sandbox-browser']);
  assert.equal(f('ghcr.io/me/mam-sandbox:20261106-ab', 'browser'), 'ghcr.io/me/mam-sandbox-browser:20261106-ab');
  assert.equal(f('reg:5000/me/mam-sandbox', 'browser'), 'reg:5000/me/mam-sandbox-browser');
  assert.equal(f('reg:5000/mam-sandbox:1', 'browser'), 'reg:5000/mam-sandbox-browser:1');
  assert.equal(f('img@sha256:abc123', 'browser'), 'img-browser@sha256:abc123');
});

test('docker.js imageFor / createBody: base without the tool, variant image + env with it; the quota image stays base', () => {
  assert.equal(D.imageFor(u.id), 'mam-sandbox:latest');
  assert.equal(D.createBody(u.id).Env.some((e) => e.startsWith('MAM_TOOL_BROWSER')), false);
  P.grantPerm(u.id, 'tool_browser');
  process.env.MAM_SANDBOX_IMAGE = 'reg.example/mam-sandbox:7';
  const b = D.createBody(u.id);
  assert.equal(b.Image, 'reg.example/mam-sandbox-browser:7');
  assert.ok(b.Env.includes('MAM_TOOL_BROWSER=1'));
  assert.equal(D.image(), 'reg.example/mam-sandbox:7');
});

test('docker.js createBody: the mail tool adds MAM_MAIL_URL + the per-member credential + uid; no mail tool, none of them', async () => {
  const { mailCredential } = await import('../../server/lib/chatd.js');
  const has = (b, k) => b.Env.some((e) => e.startsWith(k + '='));
  assert.equal(has(D.createBody(u.id), 'MAM_MAIL_CREDENTIAL'), false);
  P.grantPerm(u.id, 'tool_mail');
  const b = D.createBody(u.id);
  for (const e of ['MAM_MAIL_URL=http://mailgw:7690', `MAM_MAIL_CREDENTIAL=${mailCredential(u.id)}`, `MAM_MAIL_UID=${u.id}`]) assert.ok(b.Env.includes(e), e);
  assert.equal(b.Image, 'mam-sandbox:latest'); // a gateway tool needs no image variant
  P.revokePerm(u.id, 'tool_mail');
  assert.equal(has(D.createBody(u.id), 'MAM_MAIL_UID'), false);
});

test('docker.js createBody: media transcription env (URL + per-member credential + uid) for every member when the deploy has a backend; none without', async () => {
  const { mediaCredential } = await import('../../server/lib/chatd.js');
  const has = (b, k) => b.Env.some((e) => e.startsWith(k + '='));
  delete process.env.MAM_WHISPER_URL;
  assert.equal(has(D.createBody(u.id), 'MAM_MEDIA_URL'), false);
  process.env.MAM_WHISPER_URL = 'http://whisper:8080';
  try {
    const b = D.createBody(u.id); // no tool_* permission needed
    for (const e of [`MAM_MEDIA_URL=${(await import('../../server/lib/config.js')).config.baseUrl}/api/bp/v1/media`, `MAM_MEDIA_CREDENTIAL=${mediaCredential(u.id)}`, `MAM_MEDIA_UID=${u.id}`]) assert.ok(b.Env.includes(e), e);
  } finally { delete process.env.MAM_WHISPER_URL; }
});

test('the sandbox build context carries the registry: dev/sandbox-build.sh stages the product bundle, the Dockerfile bakes + links it', () => {
  const sh = readFileSync(new URL('../../dev/sandbox-build.sh', import.meta.url), 'utf8');
  const df = readFileSync(new URL('../../sandbox/Dockerfile', import.meta.url), 'utf8');
  // since 2026-11-10 the registry rides in the product bundle (server/lib/productBundle.js -> /opt/mam/image), linked at the old path
  assert.match(sh, /productBundle\.js" "\$tmp\/ctx\/product"/);
  assert.match(df, /COPY product\/ \/opt\/mam\/image\//);
  assert.match(df, /ln -s image\/tools\.json \/opt\/mam\/tools\.json/);
  for (const v of X.variants()) assert.match(df, new RegExp(`^FROM os-${v} AS ${v}$`, 'm')); // the variant's packages sit below the product files
});

test('envOf merges the packs of several tools into ONE MAM_TOOL_PACKS entry; the dockerproxy accepts a comma list of registry packs only', async () => {
  const reg = { a: { kind: 'pack', env: { MAM_TOOL_PACKS: 'a' } }, b: { kind: 'pack', env: { MAM_TOOL_PACKS: 'b' } }, c: { kind: 'image', env: { X_Y: '1' } } };
  assert.deepEqual(X.envOf(['a', 'b', 'c'], reg), ['MAM_TOOL_PACKS=a,b', 'X_Y=1']);
  assert.deepEqual(X.envOf(['devtools']), ['MAM_TOOL_PACKS=devtools']);
  const { checkCreate } = await import('../../server/dockerproxy.js');
  const p = { prefix: 'mam', image: 'i', images: ['i'], network: 'n', lanNetwork: 'n-lan', runtime: '', packs: ['devtools', 'more'], envAllowed: [] };
  const body = (Env) => ({ Image: 'i', Env, Labels: { 'mam.stack': 'mam', 'mam.uid': '3' }, HostConfig: { CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'], NetworkMode: 'n', Mounts: [{ Type: 'volume', Source: 'mam-home-u3', Target: '/home/mam' }], PidsLimit: 10 } });
  const why = (Env) => checkCreate(body(Env), 'sandbox', 3, p);
  assert.ok(!/^Env/.test(why(['MAM_TOOL_PACKS=devtools,more'])), why(['MAM_TOOL_PACKS=devtools,more']));
  assert.match(why(['MAM_TOOL_PACKS=devtools,evil']), /^Env MAM_TOOL_PACKS/);
  assert.match(why(['MAM_TOOL_PACKS=']), /^Env MAM_TOOL_PACKS/);
  assert.ok(!/^Env/.test(why(['MAM_OPENCODE_VERSION=1.2.3'])), 'runtime/docker.js passes it where the site sets it: the proxy must let it through');
});
