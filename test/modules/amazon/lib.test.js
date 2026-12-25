// amazon.js: the per-member config (marketplace + Associate tag), the cart-link builder and its validation.
import { addUser, freshDb } from '../../helpers.js';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
const A = await import('../../../server/modules/amazon/amazon.js');
const db = await import('../../../server/lib/db.js');

let u;
beforeEach(async () => { await freshDb(); u = await addUser(); });
afterEach(() => { delete process.env.MAM_TOOLS_DISABLED; });
const code = (fn) => { try { fn(); } catch (e) { return [e.statusCode, e.code, e.message]; } return null; };

test('getConfig: defaults to www.amazon.com and no tag; a stale stored value falls back', () => {
  assert.deepEqual(A.getConfig(u.id), { domain: 'www.amazon.com', tag: '' });
  db.setUserKv(u.id, 'amazon', { domain: 'evil.example', tag: 'bad tag!' });
  assert.deepEqual(A.getConfig(u.id), { domain: 'www.amazon.com', tag: '' });
});

test('setConfig: saves a listed marketplace and a valid tag, is per member, defaults an empty domain', () => {
  db.setUserKv(u.id, '_mam_tier', 'med');
  assert.deepEqual(A.setConfig(u.id, { domain: 'www.amazon.co.uk', tag: ' mytag-20 ' }), { domain: 'www.amazon.co.uk', tag: 'mytag-20' });
  assert.deepEqual(A.getConfig(u.id), { domain: 'www.amazon.co.uk', tag: 'mytag-20' });
  assert.deepEqual(A.setConfig(u.id, { domain: '', tag: '' }), { domain: 'www.amazon.com', tag: '' });
  assert.equal(A.MARKETPLACES.length, 15);
  for (const d of A.MARKETPLACES) assert.equal(A.setConfig(u.id, { domain: d }).domain, d);
});

test('setConfig: refuses an unlisted marketplace and a bad tag with 422 and saves nothing', async () => {
  db.setUserKv(u.id, '_mam_tier', 'med');
  A.setConfig(u.id, { domain: 'www.amazon.de', tag: 'keep-1' });
  for (const bad of [{ domain: 'amazon.com' }, { domain: 'https://www.amazon.com' }, { domain: 'www.amazon.xx' }]) assert.deepEqual(code(() => A.setConfig(u.id, bad)).slice(0, 2), [422, 'bp_amazon']);
  for (const tag of ['-lead', 'has space', 'a'.repeat(33), 'x&y=1', 'ünï']) assert.deepEqual(code(() => A.setConfig(u.id, { domain: 'www.amazon.de', tag })).slice(0, 2), [422, 'bp_amazon'], tag);
  assert.deepEqual(A.getConfig(u.id), { domain: 'www.amazon.de', tag: 'keep-1' });
  assert.equal(A.setConfig(u.id, { tag: 'a'.repeat(32) }).tag, 'a'.repeat(32));
});

test('Associate tag: the service tag by default on www.amazon.com only; an own tag needs the med tier or higher and replaces it', () => {
  const env = process.env.MAM_AMAZON_TAG;
  try {
    delete process.env.MAM_AMAZON_TAG;
    assert.equal(A.defaultTag(), '', 'no site tag set: none (a fresh install adds no tag)');
    assert.deepEqual(A.linkConfig(u.id), { domain: 'www.amazon.com', tag: '' });
    process.env.MAM_AMAZON_TAG = 'site-20';
    assert.equal(A.defaultTag(), 'site-20');
    assert.equal(A.tagAllowed(u.id), false, 'the default (low) tier');
    assert.deepEqual(A.linkConfig(u.id), { domain: 'www.amazon.com', tag: 'site-20' });
    assert.deepEqual(code(() => A.setConfig(u.id, { domain: 'www.amazon.com', tag: 'mine-20' })).slice(0, 2), [403, 'bp_amazon_tag']);
    assert.deepEqual(A.setConfig(u.id, { domain: 'www.amazon.de', tag: '' }), { domain: 'www.amazon.de', tag: '' }, 'the marketplace alone saves on any tier');
    assert.deepEqual(A.linkConfig(u.id), { domain: 'www.amazon.de', tag: '' }, 'the service tag belongs to www.amazon.com');
    for (const tier of ['med', 'high', 'unlimited']) { db.setUserKv(u.id, '_mam_tier', tier); assert.equal(A.tagAllowed(u.id), true, tier); }
    A.setConfig(u.id, { domain: 'www.amazon.com', tag: 'mine-20' });
    assert.deepEqual(A.linkConfig(u.id), { domain: 'www.amazon.com', tag: 'mine-20' });
    db.setUserKv(u.id, '_mam_tier', 'low');
    assert.deepEqual(A.getConfig(u.id), { domain: 'www.amazon.com', tag: '' }, 'a tag saved before a downgrade is ignored');
    assert.deepEqual(A.linkConfig(u.id), { domain: 'www.amazon.com', tag: 'site-20' });
    process.env.MAM_AMAZON_TAG = 'other-20'; assert.equal(A.linkConfig(u.id).tag, 'other-20');
    process.env.MAM_AMAZON_TAG = ''; assert.equal(A.linkConfig(u.id).tag, '', 'an empty MAM_AMAZON_TAG = no service tag');
    process.env.MAM_AMAZON_TAG = 'bad tag'; assert.equal(A.defaultTag(), '');
  } finally { if (env === undefined) delete process.env.MAM_AMAZON_TAG; else process.env.MAM_AMAZON_TAG = env; }
});

test('cartLink: ASIN.n / Quantity.n pairs on the member\'s marketplace, ASIN upper-cased, default quantity 1, tag last', () => {
  const cfg = { domain: 'www.amazon.com', tag: '' };
  assert.equal(A.cartLink(cfg, [{ asin: 'b08n5wrwnw', quantity: 2 }, { asin: 'B07XJ8C8F5' }]),
    'https://www.amazon.com/gp/aws/cart/add.html?ASIN.1=B08N5WRWNW&Quantity.1=2&ASIN.2=B07XJ8C8F5&Quantity.2=1');
  assert.equal(A.cartLink({ domain: 'www.amazon.de', tag: 'me-21' }, [{ asin: '0123456789', quantity: '3' }]),
    'https://www.amazon.de/gp/aws/cart/add.html?ASIN.1=0123456789&Quantity.1=3&AssociateTag=me-21');
  assert.match(A.cartLink(null, [{ asin: 'B08N5WRWNW' }]), /^https:\/\/www\.amazon\.com\/gp\/aws\/cart\/add\.html\?/);
});

test('cartLink: 1..50 items, ASIN ^[A-Z0-9]{10}$, quantity integer 1..99; plain 422 messages', () => {
  const cfg = A.getConfig(u.id), ok = { asin: 'B08N5WRWNW' };
  assert.deepEqual(code(() => A.cartLink(cfg, [])).slice(0, 2), [422, 'bp_amazon']);
  assert.deepEqual(code(() => A.cartLink(cfg, undefined)).slice(0, 2), [422, 'bp_amazon']);
  assert.ok(A.cartLink(cfg, Array.from({ length: 50 }, () => ok)));
  assert.match(code(() => A.cartLink(cfg, Array.from({ length: 51 }, () => ok)))[2], /At most 50 items/);
  for (const asin of ['B08N5WRWN', 'B08N5WRWNW1', 'B08N5WRW-W', '', undefined, 'https://x']) assert.match(code(() => A.cartLink(cfg, [{ asin }]))[2], /not an ASIN/, String(asin));
  for (const quantity of [0, 100, -1, 1.5, 'x', '2.5', NaN]) assert.match(code(() => A.cartLink(cfg, [{ asin: 'B08N5WRWNW', quantity }]))[2], /whole number from 1 to 99/, String(quantity));
  assert.match(A.cartLink(cfg, [{ asin: 'B08N5WRWNW', quantity: 99 }]), /Quantity\.1=99/);
  assert.match(code(() => A.cartLink(cfg, [ok, { asin: 'nope' }]))[2], /^Item 2:/);
});

test('toolOn follows the registry default, the kill switch, and tools disable', () => {
  assert.equal(A.toolOn(u.id), true);
  process.env.MAM_TOOLS_DISABLED = 'amazon';
  assert.equal(A.toolOn(u.id), false);
});

test('cartLink: an optional title rides in the fragment as a slug (never in the query); junk and length are trimmed', () => {
  const cfg = { domain: 'www.amazon.com', tag: 'me-20' };
  assert.equal(A.cartLink(cfg, [{ asin: 'B07FH8XH4S' }], 'Pantry list: spices & flour!'), 'https://www.amazon.com/gp/aws/cart/add.html?ASIN.1=B07FH8XH4S&Quantity.1=1&AssociateTag=me-20#Pantry-list-spices-flour');
  assert.equal(A.cartLink(cfg, [{ asin: 'B07FH8XH4S' }], '  !!  '), A.cartLink(cfg, [{ asin: 'B07FH8XH4S' }]));
  assert.ok(A.titleSlug('x'.repeat(80)).length <= 40);
  assert.match(A.titleSlug('Gewürze für Tofu'), /^Gew%C3%BCrze-f%C3%BCr-Tofu$/);
});
