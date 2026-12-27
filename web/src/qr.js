/**
 * A QR code of a short text, drawn here: the address it carries has a key in it,
 * so it goes to no service, and one 60-character URL does not earn a dependency.
 *
 * ISO/IEC 18004, reduced to what that needs: byte mode, error correction M,
 * versions 1 to 6 (up to 106 bytes). From version 7 a code also carries its
 * version number and mixes block sizes, which is where this stops.
 */

// Per version: error-correction bytes per block, and the data bytes of each block.
const BLOCKS = [null, [10, 16, 1], [16, 28, 1], [26, 44, 1], [18, 32, 2], [24, 43, 2], [16, 27, 4]];

// GF(256) with the QR polynomial, as powers and logarithms of 2.
const EXP = [];
const LOG = [];
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x = (x << 1) ^ (x & 0x80 ? 0x11d : 0); }
const times = (a, b) => (a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0);

function errorBytes(data, count) {
  let gen = [1];
  for (let i = 0; i < count; i++) {
    const next = [...gen, 0];
    gen.forEach((c, j) => { next[j + 1] ^= times(c, EXP[i]); });
    gen = next;
  }
  const rest = [...data, ...Array(count).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const lead = rest[i];
    if (lead) gen.forEach((c, j) => { rest[i + j] ^= times(c, lead); });
  }
  return rest.slice(data.length);
}

/** The text as the code's bytes, blocks interleaved. */
function codewords(bytes, version) {
  const [ec, size, count] = BLOCKS[version];
  const total = size * count;
  const bits = [0, 1, 0, 0];                                    // byte mode
  const put = (value, n) => { for (let i = n - 1; i >= 0; i--) bits.push((value >> i) & 1); };
  put(bytes.length, 8);
  bytes.forEach((b) => put(b, 8));
  put(0, Math.min(4, total * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; data.length < total; pad ^= 0xec ^ 0x11) data.push(pad);
  const blocks = Array.from({ length: count }, (_, i) => data.slice(i * size, (i + 1) * size));
  const checks = blocks.map((b) => errorBytes(b, ec));
  const out = [];
  for (let i = 0; i < size; i++) for (const b of blocks) out.push(b[i]);
  for (let i = 0; i < ec; i++) for (const c of checks) out.push(c[i]);
  return out;
}

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

/** How hard a pattern is to read, by the standard's four rules. */
function penalty(m) {
  const n = m.length;
  const lines = [...m, ...m.map((_, c) => m.map((row) => row[c]))].map((l) => l.map(Number).join(''));
  let score = 0;
  for (const line of lines) {
    for (const run of line.match(/0{5,}|1{5,}/g) ?? []) score += run.length - 2;
    for (let i = 0; i + 11 <= n; i++) {
      const at = line.slice(i, i + 11);
      if (at === '10111010000' || at === '00001011101') score += 40;
    }
  }
  let dark = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (m[r][c]) dark++;
      if (r && c && m[r][c] === m[r - 1][c] && m[r][c] === m[r][c - 1] && m[r][c] === m[r - 1][c - 1]) score += 3;
    }
  }
  return score + Math.floor(Math.abs((dark * 100) / (n * n) - 50) / 5) * 10;
}

/** The code as rows of booleans (true = dark), without the quiet zone. */
export function qrMatrix(text) {
  const bytes = [...new TextEncoder().encode(text)];
  const version = BLOCKS.findIndex((b) => b && b[1] * b[2] >= bytes.length + 2);
  if (version < 0) throw new RangeError('qr: text too long'); // i18n-ok: a developer error
  const n = 17 + 4 * version;
  const m = Array.from({ length: n }, () => Array(n).fill(false));
  const fixed = Array.from({ length: n }, () => Array(n).fill(false));
  const set = (r, c, dark) => { if (r >= 0 && c >= 0 && r < n && c < n) { m[r][c] = dark; fixed[r][c] = true; } };

  for (let i = 0; i < n; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  const square = (row, col, half, dark) => {
    for (let r = -half; r <= half; r++) for (let c = -half; c <= half; c++) set(row + r, col + c, dark(Math.max(Math.abs(r), Math.abs(c))));
  };
  for (const [r, c] of [[3, 3], [3, n - 4], [n - 4, 3]]) square(r, c, 4, (d) => d !== 2 && d !== 4);
  if (version > 1) square(n - 7, n - 7, 2, (d) => d !== 1);

  const format = (mask) => {
    let rest = mask << 10;                                       // level M is 00
    for (let i = 14; i >= 10; i--) if ((rest >> i) & 1) rest ^= 0x537 << (i - 10);
    const code = ((mask << 10) | rest) ^ 0x5412;
    for (let i = 0; i < 15; i++) {
      const bit = Boolean((code >> i) & 1);
      set(i < 6 ? i : i < 8 ? i + 1 : n - 15 + i, 8, bit);       // the column, top and bottom
      set(8, i < 8 ? n - 1 - i : i === 8 ? 7 : 14 - i, bit);     // the row, right and left
    }
    set(n - 8, 8, true);
  };
  format(0);                                                     // takes its cells before the data goes in

  const stream = codewords(bytes, version).flatMap((b) => [7, 6, 5, 4, 3, 2, 1, 0].map((i) => (b >> i) & 1));
  const free = [];
  for (let right = n - 1, up = true; right > 0; right -= 2, up = !up) {
    if (right === 6) right = 5;
    for (let i = 0; i < n; i++) {
      const r = up ? n - 1 - i : i;
      for (const c of [right, right - 1]) if (!fixed[r][c]) free.push([r, c]);
    }
  }
  const paint = (mask) => {
    free.forEach(([r, c], i) => { m[r][c] = Boolean(stream[i]) !== MASKS[mask](r, c); });
    format(mask);
  };
  let best = 0;
  let least = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    paint(mask);
    const score = penalty(m);
    if (score < least) { least = score; best = mask; }
  }
  paint(best);
  return m;
}

/** The dark cells as one SVG path, offset by the four-cell quiet zone, and the side of the drawing. */
export function qrPath(text) {
  const m = qrMatrix(text);
  let d = '';
  m.forEach((row, r) => row.forEach((dark, c) => { if (dark) d += `M${c + 4} ${r + 4}h1v1h-1z`; }));
  return { d, size: m.length + 8 };
}
