// config.js parsing of explicit environment values (a separate process from config.test.js: config is read at import).
import { dir } from '../helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
Object.assign(process.env, {
  MAM_BASE_URL: 'https://example.test///', MAM_PORT: '8123', MAM_HOST: '127.0.0.1', MAM_SIGNUP_OPEN: 'off', MAM_TRUST_PROXY: '1',
  MAM_ADMIN_EMAILS: ' A@x.test, ,B@x.test ', MAM_GITHUB_API: 'http://gh.local/', MAM_GITHUB_OAUTH: 'http://oauth.local//', MAM_CLAW_URL: '/c/', MAM_DASHBOARD_DIR: '/spa',
});
const { config } = await import('../../server/lib/config.js');

test('baseUrl loses trailing slashes; https base turns on secure cookies', () => {
  assert.equal(config.baseUrl, 'https://example.test');
  assert.equal(config.cookieSecure, true);
});
test('MAM_DASHBOARD_DIR moves the SPA files (live-edit bind mount)', () => {
  assert.equal(config.dashboardDir, '/spa');
});
test('port/host/flags parse (off -> false, 1 -> true)', () => {
  assert.equal(config.port, 8123);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.signupMode, 'closed');
  assert.equal(config.localBase, false);
  assert.equal(config.trustProxy, 1); // a plain integer is a hop count
});
test('MAM_TRUST_PROXY: integer = hop count; yes/on = true; 0/empty/off = false', async () => {
  assert.equal(config.trustProxy, 1);
  const t = async (v) => { process.env.MAM_TRUST_PROXY = v; return (await import(`../../server/lib/config.js?t=${v || 'empty'}`)).config.trustProxy; };
  assert.equal(await t('2'), 2);
  assert.equal(await t('yes'), true);
  assert.equal(await t('on'), true);
  assert.equal(await t('0'), false);
  assert.equal(await t('off'), false);
  assert.equal(await t(''), false);
  process.env.MAM_TRUST_PROXY = '1';
});
test('proxyTrust: the edge is trusted for N hops, a workspace on a sandbox bridge never is', async () => {
  const { proxyTrust } = await import('../../server/lib/config.js');
  const Fastify = (await import('fastify')).default;
  assert.equal(proxyTrust(false), false);
  const ipSeen = async (tp, remoteAddress, xff) => {
    const app = Fastify({ trustProxy: proxyTrust(tp, '172.29') }); app.get('/', (r) => r.ip);
    return (await app.inject({ url: '/', remoteAddress, headers: xff ? { 'x-forwarded-for': xff } : {} })).body;
  };
  assert.equal(await ipSeen(1, '172.29.0.3', '6.6.6.6, 8.8.8.8'), '8.8.8.8');   // the edge on the restricted bridge: last entry, a client-sent one is ignored
  assert.equal(await ipSeen(1, '172.29.16.3', '8.8.8.8'), '8.8.8.8');           // the edge on the lan bridge
  assert.equal(await ipSeen(1, '::ffff:172.29.0.3', '8.8.8.8'), '8.8.8.8');
  assert.equal(await ipSeen(1, '172.18.0.5', '8.8.8.8'), '8.8.8.8');            // the edge over the default compose network
  assert.equal(await ipSeen(1, '172.29.4.7', '8.8.8.8'), '172.29.4.7');         // a workspace calling the app directly: its header is not believed
  assert.equal(await ipSeen(1, '172.29.20.9', '8.8.8.8'), '172.29.20.9');
  assert.equal(await ipSeen(true, '172.29.4.7', '8.8.8.8'), '172.29.4.7');
  assert.equal(await ipSeen(1, '172.29.0.3'), '172.29.0.3');                    // no header: the peer itself
  assert.equal(await ipSeen(2, '172.18.0.5', '8.8.8.8, 10.0.0.1'), '8.8.8.8');
});
test('adminEmails are trimmed, lowercased, empties dropped', () => {
  assert.deepEqual(config.adminEmails, ['a@x.test', 'b@x.test']);
});
test('github endpoints are normalized without trailing slashes', () => {
  assert.equal(config.githubApi, 'http://gh.local');
  assert.equal(config.githubOauth, 'http://oauth.local');
  assert.equal(config.clawUrl, '/c/');
});
test('dbFile resolves from MAM_DB', () => {
  assert.ok(config.dbFile.startsWith(dir));
});
