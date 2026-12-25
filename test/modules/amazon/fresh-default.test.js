// A fresh install's default of the amazon module: no Associate tag (D1 of the layering plan; with the module's tests because core's tests import no module).
import '../../helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
delete process.env.MAM_AMAZON_TAG;

test('MAM_AMAZON_TAG unset: a cart link carries no Associate tag; a site that sets one gets it', async () => {
  const A = await import('../../../server/modules/amazon/amazon.js');
  const items = [{ asin: 'B08N5WRWNW', quantity: 2 }];
  assert.equal(A.defaultTag(), '');
  const link = A.cartLink({ domain: A.DEFAULT_TAG_DOMAIN, tag: A.defaultTag() }, items);
  assert.equal(link, 'https://www.amazon.com/gp/aws/cart/add.html?ASIN.1=B08N5WRWNW&Quantity.1=2');
  process.env.MAM_AMAZON_TAG = 'site-20';
  try {
    assert.equal(A.defaultTag(), 'site-20');
    assert.match(A.cartLink({ domain: A.DEFAULT_TAG_DOMAIN, tag: A.defaultTag() }, items), /&AssociateTag=site-20$/);
  } finally { delete process.env.MAM_AMAZON_TAG; }
});
