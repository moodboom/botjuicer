// The site's pinned settings: both compose stacks read an optional file BEFORE app.env in every service that reads app.env, so a
// site can keep a value fixed when a default of the code changes, and its own app.env still wins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

for (const f of ['deploy/compose/compose.yml', 'dev/compose.yml']) {
  test(`${f}: the pins file comes before app.env, is optional, in app and mailgw`, () => {
    const y = read(f);
    const blocks = y.split(/\n {4}env_file:\n/).slice(1).map((b) => b.split(/\n {4}[a-z_]+:/)[0]).filter((b) => /app\.env\b(?!\.example)/.test(b));
    assert.equal(blocks.length, 2, 'app and mailgw read app.env');
    for (const b of blocks) {
      const pins = b.indexOf('${MAM_SITE_PINS:-site-pins.env}'), app = b.search(/path: app\.env\b(?!\.example)/);
      assert.ok(pins >= 0 && app > pins, 'pins first, app.env after (the later file wins)');
      assert.match(b.slice(pins, app), /required: false/);
    }
    assert.doesNotMatch(y, /^\s+env_file: app\.env/m, 'a short form would drop the pins');
  });
}
