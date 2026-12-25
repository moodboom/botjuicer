// qr.js: a small QR code encoder (no dependency), written for the two-step set-up page: byte mode, error correction level M,
// versions 1 to 10 (up to 213 bytes), all eight masks scored by the standard penalty rules. Pure: text -> module matrix -> SVG string.
// Layout and tables follow ISO/IEC 18004. Used by lib/twostep.js (the otpauth:// URI); the secret is ALSO always shown as text.

/* ---- GF(256) (x^8 + x^4 + x^3 + x^2 + 1) and Reed-Solomon ---- */
const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

// The generator polynomial of degree `deg` without its leading 1: coefficients of x^(deg-1) .. x^0 of prod (x - a^i), i = 0..deg-1.
function generator(deg) {
  const g = new Array(deg).fill(0);
  g[deg - 1] = 1;
  let root = 1;
  for (let i = 0; i < deg; i++) {
    for (let j = 0; j < deg; j++) { g[j] = mul(g[j], root); if (j + 1 < deg) g[j] ^= g[j + 1]; }
    root = mul(root, 2);
  }
  return g;
}
// The `deg` error-correction codewords of `data` (the remainder of data * x^deg divided by the generator).
export function rsRemainder(data, deg) {
  const g = generator(deg), r = new Array(deg).fill(0);
  for (const b of data) {
    const f = b ^ r.shift();
    r.push(0);
    if (f) for (let i = 0; i < deg; i++) r[i] ^= mul(g[i], f);
  }
  return r;
}

/* ---- tables for level M, versions 1..10: [EC codewords per block, [[blocks, data codewords per block], ...]] ---- */
const M_BLOCKS = {
  1: [10, [[1, 16]]], 2: [16, [[1, 28]]], 3: [26, [[1, 44]]], 4: [18, [[2, 32]]], 5: [24, [[2, 43]]],
  6: [16, [[4, 27]]], 7: [18, [[4, 31]]], 8: [22, [[2, 38], [2, 39]]], 9: [22, [[3, 36], [2, 37]]], 10: [26, [[4, 43], [1, 44]]],
};
const ALIGN = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50] };
export const MAX_VERSION = 10;
const dataCodewords = (v) => M_BLOCKS[v][1].reduce((n, [c, d]) => n + c * d, 0);
// Bytes that fit in version v (byte mode, level M): 4 mode bits + 8 (v1-9) or 16 (v10) count bits + the data.
export const capacity = (v) => Math.floor((dataCodewords(v) * 8 - 4 - (v < 10 ? 8 : 16)) / 8);

const bit = (n, i) => ((n >>> i) & 1) === 1;

// Format information: level M (bits 00) + mask, BCH(15,5), xor 0x5412. Returns the 15 bits as a number.
export function formatBits(mask) {
  const data = (0 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}
// Version information (versions 7 and up): 6 bits + BCH(18,6). Returns the 18 bits as a number.
export function versionBits(v) {
  let rem = v;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (v << 12) | rem;
}

// The data + error-correction codewords for `bytes` in version v: the bit stream, padding, blocks, Reed-Solomon, interleaving.
export function buildCodewords(bytes, v) {
  const cap = dataCodewords(v), bits = [];
  const push = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  push(0b0100, 4); push(bytes.length, v < 10 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  push(0, Math.min(4, cap * 8 - bits.length)); // terminator
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; data.length < cap; pad ^= 0xec ^ 0x11) data.push(pad);
  const [ecLen, groups] = M_BLOCKS[v], blocks = [];
  let at = 0;
  for (const [count, len] of groups) {
    for (let i = 0; i < count; i++) { const d = data.slice(at, at + len); at += len; blocks.push({ d, e: rsRemainder(d, ecLen) }); }
  }
  const out = [];
  for (let i = 0; i < Math.max(...blocks.map((b) => b.d.length)); i++) for (const b of blocks) if (i < b.d.length) out.push(b.d[i]);
  for (let i = 0; i < ecLen; i++) for (const b of blocks) out.push(b.e[i]);
  return out;
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

// The penalty score of a finished matrix (the four rules of the standard: runs, 2x2 blocks, finder-like patterns, dark balance).
export function penalty(m) {
  const n = m.length;
  let p = 0;
  for (let pass = 0; pass < 2; pass++) { // rows, then columns
    const at = (i, j) => (pass ? m[j][i] : m[i][j]);
    for (let i = 0; i < n; i++) {
      let run = 1;
      for (let j = 1; j <= n; j++) {
        if (j < n && at(i, j) === at(i, j - 1)) run++;
        else { if (run >= 5) p += 3 + (run - 5); run = 1; }
      }
      for (let j = 0; j + 11 <= n; j++) { // 1:1:3:1:1 with four light modules on one side
        const A = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0], B = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
        let a = true, b = true;
        for (let k = 0; k < 11 && (a || b); k++) { const c = at(i, j + k) ? 1 : 0; if (c !== A[k]) a = false; if (c !== B[k]) b = false; }
        if (a) p += 40;
        if (b) p += 40;
      }
    }
  }
  let dark = 0;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (m[y][x]) dark++;
      if (x + 1 < n && y + 1 < n && m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] && m[y][x] === m[y + 1][x + 1]) p += 3;
    }
  }
  p += 10 * Math.floor(Math.abs((dark * 100) / (n * n) - 50) / 5);
  return p;
}

// Encode `text` (a string, UTF-8, or a Buffer / Uint8Array). Returns { version, size, mask, modules (modules[y][x] true = dark), codewords }.
// opts.mask (0..7) forces a mask instead of the lowest penalty (tests). Throws RangeError when it does not fit version 10.
export function encode(input, opts = {}) {
  const bytes = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  let v = 1;
  while (v <= MAX_VERSION && bytes.length > capacity(v)) v++;
  if (v > MAX_VERSION) throw new RangeError(`QR: ${bytes.length} bytes do not fit (version ${MAX_VERSION} holds ${capacity(MAX_VERSION)})`);
  const size = v * 4 + 17, codewords = buildCodewords(bytes, v);
  const mod = Array.from({ length: size }, () => new Array(size).fill(false));
  const fn = Array.from({ length: size }, () => new Array(size).fill(false)); // function modules (never masked, never data)
  const set = (x, y, dark) => { if (x >= 0 && y >= 0 && x < size && y < size) { mod[y][x] = dark; fn[y][x] = true; } };

  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); } // timing
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) { // finders with their separators
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) { const d = Math.max(Math.abs(dx), Math.abs(dy)); set(cx + dx, cy + dy, d !== 2 && d !== 4); }
  }
  const al = ALIGN[v];
  for (let i = 0; i < al.length; i++) {
    for (let j = 0; j < al.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === al.length - 1) || (i === al.length - 1 && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(al[i] + dx, al[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  const drawFormat = (mask) => {
    const bits = formatBits(mask);
    for (let i = 0; i <= 5; i++) set(8, i, bit(bits, i));
    set(8, 7, bit(bits, 6)); set(8, 8, bit(bits, 7)); set(7, 8, bit(bits, 8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(bits, i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(bits, i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(bits, i));
    set(8, size - 8, true); // the always-dark module
  };
  drawFormat(0); // reserves the format areas as function modules
  if (v >= 7) {
    const bits = versionBits(v);
    for (let i = 0; i < 18; i++) { const a = size - 11 + (i % 3), b = Math.floor(i / 3); set(a, b, bit(bits, i)); set(b, a, bit(bits, i)); }
  }
  // the codewords, zigzag in column pairs from the bottom right, skipping the timing column
  let k = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j, y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
        if (!fn[y][x] && k < codewords.length * 8) { mod[y][x] = bit(codewords[k >>> 3], 7 - (k & 7)); k++; }
      }
    }
  }
  const applyMask = (m) => { for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fn[y][x] && MASKS[m](x, y)) mod[y][x] = !mod[y][x]; };
  let best = 0, bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    if (opts.mask !== undefined && opts.mask !== m) continue;
    applyMask(m); drawFormat(m);
    const s = penalty(mod);
    if (s < bestScore) { bestScore = s; best = m; }
    applyMask(m); // xor again: undone
  }
  applyMask(best); drawFormat(best);
  return { version: v, size, mask: best, modules: mod, codewords };
}

// The module matrix as an SVG string: a white rect (so it scans on a dark page), a 4-module quiet zone, the dark modules as ONE path
// painted with currentColor, which the svg itself pins to black.
export function toSvg(modules, quiet = 4) {
  const n = modules.length, total = n + quiet * 2;
  let d = '';
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (!modules[y][x]) continue;
      let w = 1;
      while (x + w < n && modules[y][x + w]) w++;
      d += `M${x + quiet} ${y + quiet}h${w}v1h-${w}z`;
      x += w - 1;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="QR code" style="color:#000">`
    + `<rect width="${total}" height="${total}" fill="#fff"/><path d="${d}" fill="currentColor"/></svg>`;
}

export const qrSvg = (text) => toSvg(encode(text).modules);
