// lib/qr.js: the QR encoder. Known answers (the published HELLO WORLD 1-M Reed-Solomon vector, the format / version bit tables, the penalty of an
// all-dark matrix), Reed-Solomon re-derived from its definition, and a DECODER written here (its own function-pattern map, zigzag reader,
// de-interleaver and parser) that must read every version's matrix back to the input bytes with the right error-correction codewords.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capacity, encode, formatBits, penalty, rsRemainder, toSvg, versionBits } from '../../server/lib/qr.js';

/* ---- Reed-Solomon from the definition: GF(256) by shift-and-xor multiplication, generator = prod (x - 2^i), long division ---- */
function gmul(a, b) { let r = 0; while (b) { if (b & 1) r ^= a; a <<= 1; if (a & 0x100) a ^= 0x11d; b >>= 1; } return r; }
function rsDef(data, deg) {
  let gen = [1]; // coefficients, highest degree first
  for (let i = 0, root = 1; i < deg; i++, root = gmul(root, 2)) {
    const next = new Array(gen.length + 1).fill(0);
    gen.forEach((c, j) => { next[j] ^= c; next[j + 1] ^= gmul(c, root); }); // (x + root): minus is plus in GF(2^8)
    gen = next;
  }
  const rem = [...data, ...new Array(deg).fill(0)];
  for (let i = 0; i < data.length; i++) { const f = rem[i]; if (f) for (let j = 0; j < gen.length; j++) rem[i + j] ^= gmul(gen[j], f); }
  return rem.slice(data.length);
}

test('Reed-Solomon: the published HELLO WORLD 1-M vector, and the definition agrees for every degree used by level M', () => {
  const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
  assert.deepEqual(rsRemainder(data, 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  assert.deepEqual(rsDef(data, 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) & 255;
  for (const deg of [10, 16, 18, 22, 24, 26]) for (const len of [16, 28, 43, 44]) {
    const d = Array.from({ length: len }, rnd);
    assert.deepEqual(rsRemainder(d, deg), rsDef(d, deg), `deg ${deg} len ${len}`);
  }
});

test('capacity per version (byte mode, level M) and the version chosen by length; over 213 bytes throws', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(capacity), [14, 26, 42, 62, 84, 106, 122, 152, 180, 213]);
  const caps = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213];
  caps.forEach((c, i) => { assert.equal(encode('a'.repeat(c)).version, i + 1); if (i < 9) assert.equal(encode('a'.repeat(c + 1)).version, i + 2); });
  assert.equal(encode('').version, 1);
  assert.throws(() => encode('a'.repeat(214)), RangeError);
});

test('format information bits for level M (all 8 masks) and the version information of versions 7 to 10 match the standard\'s tables', () => {
  const M = ['101010000010010', '101000100100101', '101111001111100', '101101101001011', '100010111111001', '100000011001110', '100111110010111', '100101010100000'];
  M.forEach((bits, mask) => assert.equal(formatBits(mask).toString(2).padStart(15, '0'), bits, `mask ${mask}`));
  assert.deepEqual([7, 8, 9, 10].map((v) => versionBits(v)), [0x07c94, 0x085bc, 0x09a99, 0x0a4d3]);
});

test('penalty: an all-dark 21x21 scores runs 2*21*(3+16) + blocks 3*20*20 + balance 100', () => {
  const m = Array.from({ length: 21 }, () => new Array(21).fill(true));
  assert.equal(penalty(m), 2 * 21 * 19 + 3 * 400 + 100);
  const flat = Array.from({ length: 21 }, (_, y) => Array.from({ length: 21 }, (_, x) => (x + y) % 2 === 0)); // checkerboard: no runs, no blocks, balanced
  assert.equal(penalty(flat) < 200, true);
});

/* ---- the decoder ---- */
const M_TABLE = { 1: [10, [[1, 16]]], 2: [16, [[1, 28]]], 3: [26, [[1, 44]]], 4: [18, [[2, 32]]], 5: [24, [[2, 43]]], 6: [16, [[4, 27]]], 7: [18, [[4, 31]]], 8: [22, [[2, 38], [2, 39]]], 9: [22, [[3, 36], [2, 37]]], 10: [26, [[4, 43], [1, 44]]] };
const CENTERS = { 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50] };
const MASK = [(x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0, (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0, (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0];
const bch = (v, gen, bits) => { let r = v << bits; for (let i = 14 + 3; i >= bits; i--) if ((r >>> i) & 1) r ^= gen << (i - bits); return r; }; // remainder of v*x^bits by gen
const fmtWord = (level, mask) => { const d = (level << 3) | mask; return ((d << 10) | bch(d, 0x537, 10)) ^ 0x5412; };

// Which modules carry data (true) and which are patterns, drawn as rectangles from the standard's description.
function dataMap(v) {
  const n = 4 * v + 17, data = Array.from({ length: n }, () => new Array(n).fill(true));
  const block = (x0, y0, x1, y1) => { for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (y >= 0 && y < n && x >= 0 && x < n) data[y][x] = false; };
  block(0, 0, 8, 8); block(n - 8, 0, n - 1, 8); block(0, n - 8, 8, n - 1); // finder + separator + format strips
  block(0, 6, n - 1, 6); block(6, 0, 6, n - 1); // timing
  const c = CENTERS[v] || [];
  c.forEach((cx, i) => c.forEach((cy, j) => { if (!((i === 0 && j === 0) || (i === 0 && j === c.length - 1) || (i === c.length - 1 && j === 0))) block(cx - 2, cy - 2, cx + 2, cy + 2); }));
  if (v >= 7) { block(n - 11, 0, n - 9, 5); block(0, n - 11, 5, n - 9); }
  return data;
}
function decode(m) {
  const n = m.length, v = (n - 17) / 4, bit = (x, y) => (m[y][x] ? 1 : 0);
  // format info, both copies, MSB first
  const c1 = [[0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8], [8, 7], [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0]];
  const c2 = [...Array.from({ length: 7 }, (_, i) => [8, n - 1 - i]), ...Array.from({ length: 8 }, (_, i) => [n - 8 + i, 8])];
  const word = (cells) => cells.reduce((a, [x, y]) => (a << 1) | bit(x, y), 0);
  assert.equal(word(c1), word(c2), 'the two format copies agree');
  let found = null;
  for (let level = 0; level < 4; level++) for (let mask = 0; mask < 8; mask++) if (fmtWord(level, mask) === word(c1)) found = { level, mask };
  assert.ok(found, 'a valid format word');
  assert.equal(m[n - 8][8], true, 'the dark module');
  const unmasked = m.map((row, y) => row.map((d, x) => (dataMap(v)[y][x] && MASK[found.mask](x, y) ? !d : d)));
  const isData = dataMap(v), bits = [];
  for (let right = n - 1, up = true; right >= 1; right -= 2, up = !up) {
    if (right === 6) right = 5;
    for (let i = 0; i < n; i++) for (const x of [right, right - 1]) { const y = up ? n - 1 - i : i; if (isData[y][x]) bits.push(unmasked[y][x] ? 1 : 0); }
  }
  const [ecLen, groups] = M_TABLE[v], lens = groups.flatMap(([c, d]) => new Array(c).fill(d)), total = lens.reduce((a, b) => a + b, 0) + ecLen * lens.length;
  const cw = Array.from({ length: total }, (_, i) => bits.slice(i * 8, i * 8 + 8).reduce((a, b) => (a << 1) | b, 0));
  // de-interleave: data column by column over the blocks, then the error-correction codewords
  const blocks = lens.map(() => ({ d: [], e: [] }));
  let at = 0;
  for (let i = 0; i < Math.max(...lens); i++) lens.forEach((l, b) => { if (i < l) blocks[b].d.push(cw[at++]); });
  for (let i = 0; i < ecLen; i++) blocks.forEach((b) => b.e.push(cw[at++]));
  blocks.forEach((b, i) => assert.deepEqual(b.e, rsDef(b.d, ecLen), `block ${i} error-correction codewords`));
  const data = blocks.flatMap((b) => b.d), s = data.flatMap((b) => Array.from({ length: 8 }, (_, i) => (b >> (7 - i)) & 1));
  const take = (k) => { const x = s.splice(0, k).reduce((a, b) => (a << 1) | b, 0); return x; };
  assert.equal(take(4), 0b0100, 'byte mode');
  const len = take(v < 10 ? 8 : 16);
  return { ...found, version: v, bytes: Buffer.from(Array.from({ length: len }, () => take(8))), leftover: s };
}

const SAMPLES = [1, 5, 14, 15, 26, 27, 42, 43, 62, 63, 84, 85, 106, 107, 122, 123, 152, 153, 180, 181, 213].map((n) => Array.from({ length: n }, (_, i) => String.fromCharCode(33 + ((i * 7 + n) % 90))).join(''));

test('decoder: every version\'s matrix decodes to its input, format = level M + the chosen mask, error-correction codewords right', () => {
  const seen = new Set();
  for (const text of SAMPLES) {
    const r = encode(text), d = decode(r.modules);
    assert.equal(d.version, r.version);
    assert.equal(d.level, 0, 'level M'); assert.equal(d.mask, r.mask);
    assert.equal(d.bytes.toString('latin1'), text);
    seen.add(r.version);
  }
  assert.deepEqual([...seen].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test('decoder: UTF-8 input, the otpauth URI, and every one of the 8 masks (forced) decode back', () => {
  const uri = 'otpauth://totp/my%20AI%20mind:user@example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=my%20AI%20mind&algorithm=SHA1&digits=6&period=30';
  for (const text of ['héllo wörld ✓', uri, 'HELLO WORLD']) {
    for (let mask = 0; mask < 8; mask++) {
      const r = encode(text, { mask }), d = decode(r.modules);
      assert.equal(d.mask, mask); assert.equal(d.bytes.toString('utf8'), text);
    }
  }
  assert.ok(encode(uri).version <= 10);
});

test('the chosen mask is the lowest-penalty one (ties to the lowest number)', () => {
  for (const text of ['HELLO WORLD', SAMPLES[7], SAMPLES[12]]) {
    const scores = Array.from({ length: 8 }, (_, m) => penalty(encode(text, { mask: m }).modules));
    assert.equal(encode(text).mask, scores.indexOf(Math.min(...scores)));
  }
});

test('structure: finders, separators, timing, alignment patterns, version information and the dark module', () => {
  for (const text of [SAMPLES[0], SAMPLES[7], SAMPLES[12], SAMPLES[20]]) {
    const { modules: m, version: v, size: n } = encode(text);
    assert.equal(n, 4 * v + 17);
    const finder = (x0, y0) => { for (let dy = 0; dy < 7; dy++) for (let dx = 0; dx < 7; dx++) { const ring = Math.max(Math.abs(dx - 3), Math.abs(dy - 3)); assert.equal(m[y0 + dy][x0 + dx], ring !== 2, `finder ${x0},${y0} ${dx},${dy}`); } };
    finder(0, 0); finder(n - 7, 0); finder(0, n - 7);
    for (let i = 0; i < 8; i++) { // separators
      assert.equal(m[7][i], false); assert.equal(m[i][7], false); assert.equal(m[7][n - 1 - i], false); assert.equal(m[i][n - 8], false); assert.equal(m[n - 8][i], false); assert.equal(m[n - 1 - i][7], false);
    }
    for (let i = 8; i < n - 8; i++) { assert.equal(m[6][i], i % 2 === 0); assert.equal(m[i][6], i % 2 === 0); }
    const c = CENTERS[v] || [];
    c.forEach((cx, i) => c.forEach((cy, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === c.length - 1) || (i === c.length - 1 && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) assert.equal(m[cy + dy][cx + dx], Math.max(Math.abs(dx), Math.abs(dy)) !== 1, `alignment ${cx},${cy}`);
    }));
    if (v >= 7) {
      const want = versionBits(v);
      for (let i = 0; i < 18; i++) { assert.equal(m[Math.floor(i / 3)][n - 11 + (i % 3)], ((want >> i) & 1) === 1); assert.equal(m[n - 11 + (i % 3)][Math.floor(i / 3)], ((want >> i) & 1) === 1); }
    }
    assert.equal(m[n - 8][8], true);
  }
});

test('toSvg: one white rect, a 4-module quiet zone, the dark modules as ONE currentColor path that rebuilds the matrix', () => {
  const { modules: m, size } = encode('HELLO WORLD'), svg = toSvg(m);
  assert.match(svg, /^<svg [^>]*viewBox="0 0 29 29"/); assert.equal(size, 21);
  assert.equal((svg.match(/<path /g) || []).length, 1); assert.equal((svg.match(/<rect /g) || []).length, 1);
  assert.match(svg, /<rect width="29" height="29" fill="#fff"\/>/); assert.match(svg, /fill="currentColor"/); assert.match(svg, /style="color:#000"/);
  const back = Array.from({ length: size }, () => new Array(size).fill(false));
  for (const [, x, y, w] of svg.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) for (let i = 0; i < Number(w); i++) back[Number(y) - 4][Number(x) - 4 + i] = true;
  assert.deepEqual(back, m);
  assert.equal(toSvg(m, 2).includes('viewBox="0 0 25 25"'), true);
});
