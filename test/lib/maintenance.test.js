// deploy/compose/edge/maintenance.html is generated (dev/make-maintenance.mjs) and committed: the edge serves it while the app is down.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const { render } = await import('../../dev/make-maintenance.mjs');
const read = (f) => readFileSync(new URL('../../' + f, import.meta.url), 'utf8');

test('maintenance.html is up to date with the mascot rig, self-contained, and comes back by itself', () => {
  const html = read('deploy/compose/edge/maintenance.html');
  assert.equal(html, render(), 'stale: run node dev/make-maintenance.mjs');
  assert.ok(!/(src|href)="(https?:)?\/\//.test(html) && !/<link /.test(html) && !/<script src=/.test(html), 'nothing to fetch: the app is down');
  assert.match(html, /BPMascot\.mount/);
  assert.match(html, /fetch\('\/healthz'/);
  assert.match(html, /location\.reload\(\)/);
});

test('the edge serves it for a dead upstream (503, Retry-After), JSON for API calls, and roll.sh leaves the edge up', () => {
  const caddy = read('deploy/compose/Caddyfile');
  assert.match(caddy, /handle_errors \{[\s\S]*\[502, 503, 504\][\s\S]*"code":"maintenance"[\s\S]*rewrite \* \/maintenance\.html[\s\S]*status 503/);
  assert.match(caddy, /header Retry-After 5/);
  const compose = read('deploy/compose/compose.yml');
  assert.match(compose, /- \.\/edge:\/srv\/edge:ro/);
  assert.ok(!/caddy:[\s\S]{0,200}depends_on:\s*\n\s*app:/.test(compose.slice(compose.indexOf('\n  caddy:'))), 'the edge must not restart with the app');
  const roll = read('deploy/roll.sh');
  assert.match(roll, /grep -vx -e caddy -e nginx/);
  assert.match(roll, /up -d --no-deps \$svcs/);
});
