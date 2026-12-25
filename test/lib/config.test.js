import { dir } from '../helpers.js';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const { loadSecrets, config } = await import('../../server/lib/config.js');
const f = join(dir, 'secrets.env');
beforeEach(() => { for (const k of Object.keys(process.env)) if (/^MAM_(T_|SECRET)/.test(k)) delete process.env[k]; });
afterEach(() => { delete process.env.MAM_SECRETS; });

test('loadSecrets reads MAM_* KEY=value lines and counts them', () => {
  writeFileSync(f, 'MAM_T_A=one\nMAM_T_B=two=with=equals\n');
  assert.equal(loadSecrets(f), 2);
  assert.equal(process.env.MAM_T_A, 'one');
  assert.equal(process.env.MAM_T_B, 'two=with=equals');
});

test('an environment variable that is already set wins over the file', () => {
  process.env.MAM_T_A = 'fromenv';
  writeFileSync(f, 'MAM_T_A=fromfile\nMAM_T_B=fromfile\n');
  assert.equal(loadSecrets(f), 1);
  assert.equal(process.env.MAM_T_A, 'fromenv');
  assert.equal(process.env.MAM_T_B, 'fromfile');
});

test('comments, blank lines, lowercase and non-MAM_ keys are ignored; leading space tolerated', () => {
  writeFileSync(f, '# MAM_T_A=no\n\nOTHER_T=x\nmam_t_b=no\n  MAM_T_C=yes\nMAM_T_D\n');
  assert.equal(loadSecrets(f), 1);
  assert.equal(process.env.MAM_T_C, 'yes');
  assert.equal(process.env.OTHER_T, undefined);
  assert.equal(process.env.MAM_T_D, undefined);
});

test('a missing file loads nothing', () => {
  assert.equal(loadSecrets(join(dir, 'nope.env')), 0);
});

test('/dev/null loads nothing', () => {
  assert.equal(loadSecrets('/dev/null'), 0);
});

test('with no argument the file comes from $MAM_SECRETS', () => {
  writeFileSync(f, 'MAM_T_A=viaenvpath\n');
  process.env.MAM_SECRETS = f;
  assert.equal(loadSecrets(), 1);
  assert.equal(process.env.MAM_T_A, 'viaenvpath');
});

test('config is frozen with the test defaults', () => {
  assert.ok(Object.isFrozen(config));
  assert.equal(config.baseUrl, 'http://localhost:3000');
  assert.equal(config.port, 3000);
  assert.equal(config.signupMode, 'open'); // helpers.js sets MAM_SIGNUP_OPEN=1; unset = 'auto' (test/lib/fresh-install.test.js)
  assert.equal(config.firstAdmin, false);
  assert.equal(config.localBase, true);
  assert.equal(config.cookieSecure, false);
  assert.equal(config.trustProxy, false);
  assert.equal(config.githubApi, 'https://api.github.com');
  assert.equal(config.clawUrl, '/claw/');
  assert.deepEqual(config.adminEmails, []);
  assert.ok(config.dbFile.startsWith(dir));
});

// Plain http is for this machine only (owner 2026-12-21): the base address must be https, or localhost.
const { httpOnlyBase } = await import('../../server/lib/config.js');
const { spawnSync } = await import('node:child_process');
const { fileURLToPath } = await import('node:url');
test('httpOnlyBase: http on anything but localhost, and an address that is no URL', () => {
  for (const u of ['https://example.test', 'https://staging.example.test', 'http://localhost:3000', 'http://localhost', 'http://app.localhost:8180', 'http://127.0.0.1:8181', 'http://[::1]:3000']) assert.equal(httpOnlyBase(u), false, u);
  for (const u of ['http://alpha:8181', 'http://192.168.50.42:8181', 'http://example.test', 'http://localhost.example.com', 'ftp://x', 'not a url', '']) assert.equal(httpOnlyBase(u), true, u);
});
test('the server refuses to start on an http address that is not localhost, says why, and MAM_ALLOW_HTTP=1 is the way past', () => {
  const index = fileURLToPath(new URL('../../server/index.js', import.meta.url));
  const run = (env) => spawnSync(process.execPath, ['-e', `process.argv[1]=${JSON.stringify(index)};const c=(await import(${JSON.stringify(new URL('../../server/lib/config.js', import.meta.url).href)})).config;console.log(c.insecureBase)`, '--input-type=module'], { env: { PATH: process.env.PATH, MAM_SECRETS: '/dev/null', ...env }, encoding: 'utf8', timeout: 20000 });
  assert.equal(run({ MAM_BASE_URL: 'http://alpha:8181' }).stdout.trim(), 'true');
  assert.equal(run({ MAM_BASE_URL: 'http://alpha:8181', MAM_ALLOW_HTTP: '1' }).stdout.trim(), 'false');
  assert.equal(run({ MAM_BASE_URL: 'https://staging.example.test' }).stdout.trim(), 'false');
  assert.equal(run({}).stdout.trim(), 'false'); // the default, http://localhost:3000
  const r = spawnSync(process.execPath, [index], { env: { PATH: process.env.PATH, MAM_SECRETS: '/dev/null', MAM_BASE_URL: 'http://alpha:8181', MAM_DB: join(dir, 'never.sqlite') }, encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /plain http is only served on localhost/);
  assert.match(r.stderr, /MAM_ALLOW_HTTP=1/);
});

// a stock install on a localhost base address is served to this machine only.
test('the listen address: MAM_HOST unset = 127.0.0.1 when the base address is localhost, 0.0.0.0 for a public one; MAM_HOST always wins', async () => {
  const { execFileSync } = await import('node:child_process');
  const hostFor = (env) => {
    const e = { ...process.env, ...env }; for (const k of Object.keys(env)) if (env[k] === undefined) delete e[k];
    return execFileSync(process.execPath, ['-e', "import('./server/lib/config.js').then((m) => console.log(m.config.host))"], { env: e, cwd: new URL('../..', import.meta.url).pathname, encoding: 'utf8' }).trim();
  };
  assert.equal(hostFor({ MAM_HOST: undefined, MAM_BASE_URL: undefined }), '127.0.0.1'); // npm start, nothing set
  assert.equal(hostFor({ MAM_HOST: undefined, MAM_BASE_URL: 'http://localhost:8180' }), '127.0.0.1');
  assert.equal(hostFor({ MAM_HOST: undefined, MAM_BASE_URL: 'https://example.test' }), '0.0.0.0'); // the live sites: unchanged
  assert.equal(hostFor({ MAM_HOST: '0.0.0.0', MAM_BASE_URL: 'http://localhost:8180' }), '0.0.0.0'); // the container image sets it
  assert.equal(hostFor({ MAM_HOST: '192.168.1.5', MAM_BASE_URL: undefined }), '192.168.1.5');
});
