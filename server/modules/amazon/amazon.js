// amazon.js: "Amazon" as an optional account feature (registry tool `amazon`, kind app; perm tool_amazon). A shopping list becomes ONE link
// (https://<marketplace>/gp/aws/cart/add.html?ASIN.1=..&Quantity.1=..) that, opened in the member's own logged-in browser, adds every item to their
// Amazon cart; the member reviews the cart and checks out. We NEVER ask for, take or store an Amazon login, password, payment detail or session,
// never place an order and never automate the site. The link is built here, never by a third-party generator.
// Associate tag (2026-11-27): every www.amazon.com link carries the SERVICE's tag (defaultTag(): MAM_AMAZON_TAG, unset or empty = no tag;
// a tagless add.html link was ignored by Amazon). A member on the med / high / unlimited tier may save their OWN tag, which then replaces
// it on their links (tagAllowed); a lower tier cannot set one, and a tag saved before a downgrade is ignored. Other marketplaces get the
// member's own tag or none: an Associate tag belongs to one marketplace.
// Config per member = user_kv `amazon`: { domain, tag }  (tag = the member's own, '' = none).
import { getUserKv, setUserKv } from '../../lib/db.js';
import { ApiError } from '../../lib/posts.js';
import { toolsOf } from '../../lib/tools.js';
import { tierOf } from '../../lib/tiers.js';

export const MARKETPLACES = ['www.amazon.com', 'www.amazon.ca', 'www.amazon.co.uk', 'www.amazon.de', 'www.amazon.fr', 'www.amazon.it', 'www.amazon.es',
  'www.amazon.nl', 'www.amazon.se', 'www.amazon.pl', 'www.amazon.com.au', 'www.amazon.co.jp', 'www.amazon.in', 'www.amazon.com.mx', 'www.amazon.com.br'];
export const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/;
export const ASIN_RE = /^[A-Z0-9]{10}$/;
export const MAX_ITEMS = 50;
export const MAX_QTY = 99;
const KV = 'amazon';
const err = (msg) => new ApiError(422, 'bp_amazon', msg);

export const toolOn = (uid) => toolsOf(uid).includes('amazon');

// the service's tag (MAM_AMAZON_TAG, read per call; unset or empty = none); it applies to DEFAULT_TAG_DOMAIN only
export const DEFAULT_TAG_DOMAIN = MARKETPLACES[0];
export const TAG_TIERS = ['med', 'high', 'unlimited'];
export function defaultTag() {
  const v = String(process.env.MAM_AMAZON_TAG || '').trim();
  return TAG_RE.test(v) ? v : '';
}
export const tagAllowed = (uid) => TAG_TIERS.includes(tierOf(uid).name);

// the member's saved config, always a complete { domain, tag } (a stored value that is no longer valid falls back to the default)
export function getConfig(uid) {
  const v = getUserKv(uid, KV, null);
  const domain = v && MARKETPLACES.includes(v.domain) ? v.domain : MARKETPLACES[0];
  const tag = v && typeof v.tag === 'string' && TAG_RE.test(v.tag) && tagAllowed(uid) ? v.tag : '';
  return { domain, tag };
}

// what a link is built with: the member's marketplace, and their own tag or, without one, the service's tag on its marketplace
export function linkConfig(uid) {
  const c = getConfig(uid);
  return { domain: c.domain, tag: c.tag || (c.domain === DEFAULT_TAG_DOMAIN ? defaultTag() : '') };
}

// validates and saves; returns the saved config. An omitted domain = the default marketplace; an omitted tag = none.
export function setConfig(uid, input = {}) {
  const domain = input.domain === undefined || input.domain === null || input.domain === '' ? MARKETPLACES[0] : String(input.domain);
  if (!MARKETPLACES.includes(domain)) throw err('Pick one of the listed Amazon marketplaces.');
  const tag = String(input.tag ?? '').trim();
  if (tag && !TAG_RE.test(tag)) throw err('The Associate tag may only hold letters, digits and dashes (up to 32 characters).');
  if (tag && !tagAllowed(uid)) throw new ApiError(403, 'bp_amazon_tag', 'Your own Associate tag needs the med plan or higher.');
  setUserKv(uid, KV, { domain, tag });
  return { domain, tag };
}

// items = [{ asin, quantity? }] -> the cart link. The ASIN is the 10-character product id from the product page URL (/dp/<ASIN>).
// title (optional): a few words naming the list. It rides in the URL fragment (never sent to Amazon), so the SPA can label the link's button.
export const titleSlug = (title) => String(title ?? '').normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 40).trim().split(' ').filter(Boolean).map(encodeURIComponent).join('-');

export function cartLink(cfg, items, title = '') {
  if (!Array.isArray(items) || items.length < 1) throw err('Give at least one item: an ASIN (and a quantity).');
  if (items.length > MAX_ITEMS) throw err(`At most ${MAX_ITEMS} items fit in one link; make a second link for the rest.`);
  const domain = cfg && MARKETPLACES.includes(cfg.domain) ? cfg.domain : MARKETPLACES[0];
  const tag = cfg && typeof cfg.tag === 'string' && TAG_RE.test(cfg.tag) ? cfg.tag : '';
  const q = [];
  items.forEach((it, i) => {
    const asin = String(it?.asin ?? '').trim().toUpperCase();
    if (!ASIN_RE.test(asin)) throw err(`Item ${i + 1}: "${String(it?.asin ?? '').slice(0, 20)}" is not an ASIN (10 letters or digits, the product id in the /dp/ part of the product URL).`);
    const raw = it?.quantity === undefined || it?.quantity === null || it?.quantity === '' ? 1 : it.quantity;
    const n = typeof raw === 'number' ? raw : /^\d+$/.test(String(raw)) ? Number(raw) : NaN;
    if (!Number.isInteger(n) || n < 1 || n > MAX_QTY) throw err(`Item ${i + 1} (${asin}): the quantity must be a whole number from 1 to ${MAX_QTY}.`);
    q.push(`ASIN.${i + 1}=${asin}`, `Quantity.${i + 1}=${n}`);
  });
  if (tag) q.push(`AssociateTag=${tag}`);
  const frag = titleSlug(title);
  return `https://${domain}/gp/aws/cart/add.html?${q.join('&')}${frag ? `#${frag}` : ''}`;
}
