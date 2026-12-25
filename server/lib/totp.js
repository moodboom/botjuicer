// totp.js: RFC 6238 time-based one-time passwords (and RFC 4226 HOTP), pure functions on node:crypto: base32, the code for a time, and a
// constant-time match over a window of steps. SHA-1, 6 digits, 30 s are the defaults every authenticator app uses.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
// RFC 4648 base32, upper case, no padding.
export function base32(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) {
    val = (val << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
// The inverse (case and spaces ignored); null for a character outside the alphabet.
export function unbase32(text) {
  const s = String(text || '').toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0, val = 0;
  const out = [];
  for (const c of s) {
    const i = B32.indexOf(c);
    if (i < 0) return null;
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
export const newSecret = () => randomBytes(20); // 160 bits, the size RFC 4226 recommends

// RFC 4226 HOTP: the `digits`-digit code (a string, zero padded) for a counter.
export function hotp(secret, counter, digits = 6, algo = 'sha1') {
  const c = Buffer.alloc(8);
  c.writeBigUInt64BE(BigInt(counter));
  const h = createHmac(algo, secret).update(c).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** digits).padStart(digits, '0');
}
export const stepOf = (nowSec, period = 30) => Math.floor(nowSec / period);
// RFC 6238 TOTP for a time in seconds.
export const totp = (secret, nowSec, digits = 6, period = 30, algo = 'sha1') => hotp(secret, stepOf(nowSec, period), digits, algo);

const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
// The step a code matches within `window` steps either side of now, counting only steps after `after` (the last accepted one: a code
// is never accepted twice), or 0. Every candidate is compared in constant time and none stops the others.
export function matchStep(secret, code, nowSec, { window = 1, after = 0, digits = 6, period = 30 } = {}) {
  const given = String(code || '').replace(/\s/g, '');
  if (!/^\d+$/.test(given) || given.length !== digits) return 0;
  const cur = stepOf(nowSec, period);
  let found = 0;
  for (let s = cur - window; s <= cur + window; s++) {
    const ok = same(given, hotp(secret, s, digits));
    if (ok && s > after) found = Math.max(found, s);
  }
  return found;
}
