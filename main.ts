// png-squeeze: a lossless PNG re-encoder that writes 1280x720 screenshots in as
// few bytes as it can. Pipeline per image: decode the stored PNG, pick the
// cheapest colour form (palette / grey / RGB / RGBA, with a tRNS key where one
// transparent value covers every non-opaque pixel), pick each row's filter by
// screening (unfiltered, minimum-sum, fewest-pairs, and brute force by real
// zlib cost), then compress the filtered bytes with the best of zlib level 9
// and a small optimal-parsing DEFLATE encoder written here. Node 22 stdlib
// only; no network, no clock, no randomness, so two runs write equal bytes.
import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;

// ---------- PNG chunk plumbing ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const b = new Uint8Array(13);
  const v = new DataView(b.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  b[8] = 8; b[9] = colourType; b[10] = 0; b[11] = 0; b[12] = 0;
  return b;
}

// ---------- PNG decoding (8-bit, non-interlaced; types 0,2,3,4,6) ----------
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function paeth(left, up, upLeft) {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) throw new Error('not a PNG');
  let at = 8, width = 0, height = 0, bitDepth = 0, colourType = 0;
  let plte = null, trns = null;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8); height = view.getUint32(at + 12);
      bitDepth = data[8]; colourType = data[9];
      if (bitDepth !== 8 || data[12] !== 0) throw new Error('unsupported PNG');
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  const ch = CHANNELS[colourType];
  if (!ch) throw new Error('bad colour type');
  const total = idat.reduce((a, b) => a + b.length, 0);
  const z = new Uint8Array(total);
  let o = 0;
  for (const d of idat) { z.set(d, o); o += d.length; }
  const raw = inflateSync(z);
  const stride = width * ch;
  const samples = new Uint8Array(height * stride);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = samples.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? out[x - ch] : 0;
      const b = prev[x];
      const c = x >= ch ? prev[x - ch] : 0;
      const v = row[x];
      out[x] = f === 0 ? v : f === 1 ? (v + a) & 255 : f === 2 ? (v + b) & 255
        : f === 3 ? (v + ((a + b) >> 1)) & 255 : (v + paeth(a, b, c)) & 255;
    }
    prev = out;
  }
  // Expand to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, s = 0; i < width * height; i++, s += ch) {
    const d = i * 4;
    if (colourType === 6) { rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = samples[s + 3]; }
    else if (colourType === 2) { rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = 255; }
    else if (colourType === 0) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = 255; }
    else if (colourType === 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1]; }
    else {
      const idx = samples[s];
      rgba[d] = plte[idx * 3]; rgba[d + 1] = plte[idx * 3 + 1]; rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- PNG row filters ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  for (let x = 0; x < n; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev ? prev[x] : 0;
    const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
    let v = cur[x];
    if (type === 1) v -= left;
    else if (type === 2) v -= up;
    else if (type === 3) v -= (left + up) >> 1;
    else v -= paeth(left, up, upLeft);
    out[x] = v & 255;
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : v - 256; }
  return Math.abs(s);
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const p = (row[i - 1] << 8) | row[i];
    if (seen[p] !== stamp) { seen[p] = stamp; n++; }
  }
  return n;
}
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = [];
  for (let t = 0; t < 5; t++) { const row = new Uint8Array(stride + 1); row[0] = t; trial.push(row); }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0
        ? { level: BRUTE_LEVEL, memLevel: 9 }
        : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- Image analysis and colour forms ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', [0]], ['luminance', [0, 'minsum', 'brute']]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 'minsum', 'pairs', 'brute'] });
  return forms;
}
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}
// Screen every form and filter choice at zlib level 6; keep the smallest total.
function screen(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) best = { form, choice, data, bytes };
    }
  }
  return best;
}
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- Optimal-parsing DEFLATE (zopfli-style, written for this entry) ----------
// Splits the input into blocks, finds matches with hash chains, then picks the
// cheapest parse by dynamic programming over the true Huffman bit costs,
// rebuilding the code lengths from each parse and re-parsing (two or three
// rounds). A block is emitted with dynamic or fixed Huffman codes, whichever
// is shorter. Everything is decided by the data alone.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const LEN_MAX = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function distSym(d) { let s = 0; for (let i = 0; i < 30; i++) if (d >= DIST_BASE[i]) s = i; return s; }
function lenSym(l) { let s = 0; for (let i = 0; i < 29; i++) if (l >= LEN_BASE[i]) s = i; return s; }

// Length-limited Huffman code lengths (maxBits) from symbol frequencies:
// build the Huffman tree with a heap, then fix any length over maxBits the
// way zlib's gen_bitlen does, and reassign lengths by frequency rank.
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return len;
  if (used.length === 1) { len[used[0]] = 1; return len; }
  const heapF = [], heapN = [];
  const left = [], right = [];
  for (const i of used) { heapF.push(freq[i]); heapN.push(i); }
  const less = (a, b) => heapF[a] < heapF[b] || (heapF[a] === heapF[b] && heapN[a] < heapN[b]);
  const swap = (a, b) => {
    const tf = heapF[a]; heapF[a] = heapF[b]; heapF[b] = tf;
    const tn = heapN[a]; heapN[a] = heapN[b]; heapN[b] = tn;
  };
  const siftDown = (p) => {
    for (;;) {
      const l = p * 2 + 1, r = l + 1;
      let m = p;
      if (l < heapF.length && less(l, m)) m = l;
      if (r < heapF.length && less(r, m)) m = r;
      if (m === p) break;
      swap(p, m); p = m;
    }
  };
  for (let i = (heapF.length >> 1) - 1; i >= 0; i--) siftDown(i);
  const pop = () => {
    const f = heapF[0], nn = heapN[0];
    const lf = heapF.pop(), ln = heapN.pop();
    if (heapF.length) { heapF[0] = lf; heapN[0] = ln; siftDown(0); }
    return [f, nn];
  };
  const push = (f, nn) => {
    heapF.push(f); heapN.push(nn);
    let p = heapF.length - 1;
    while (p > 0) { const q = (p - 1) >> 1; if (!less(p, q)) break; swap(p, q); p = q; }
  };
  let next = n;
  while (heapF.length > 1) {
    const [f1, n1] = pop();
    const [f2, n2] = pop();
    left[next] = n1; right[next] = n2;
    push(f1 + f2, next); next++;
  }
  const root = heapN[0];
  const bl = new Int32Array(64);
  const stack = [[root, 0]];
  let maxLen = 0;
  while (stack.length) {
    const [node, d] = stack.pop();
    if (node < n) { len[node] = d; if (d > maxLen) maxLen = d; if (d > 0) bl[d]++; }
    else { stack.push([left[node], d + 1]); stack.push([right[node], d + 1]); }
  }
  if (maxLen <= maxBits) return len;
  let overflow = 0;
  for (let b = maxBits + 1; b <= maxLen; b++) overflow += bl[b];
  const blc = new Int32Array(maxBits + 1);
  for (let b = 1; b <= maxBits; b++) blc[b] = bl[b];
  while (overflow > 0) {
    let bits = maxBits - 1;
    while (bits > 0 && blc[bits] === 0) bits--;
    if (bits === 0) break;
    blc[bits]--; blc[bits + 1] += 2; blc[maxBits]--; overflow -= 2;
  }
  const order = used.slice().sort((a, b) => freq[b] - freq[a] || a - b);
  let k = 0;
  for (let b = 1; b <= maxBits; b++) for (let c = 0; c < blc[b]; c++) { if (k < order.length) len[order[k++]] = b; }
  while (k < order.length) len[order[k++]] = maxBits;
  return len;
}
function canonicalCodes(len) {
  const n = len.length;
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) blCount[len[i]]++;
  blCount[0] = 0;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let b = 1; b <= 15; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) if (len[i]) codes[i] = nextCode[len[i]]++;
  return codes;
}
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | ((code >> i) & 1); }
  return r;
}
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  put(code, len) {
    this.acc |= code << this.nbits; this.nbits += len;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  align() { if (this.nbits) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; } }
  get out() { return Uint8Array.from(this.bytes); }
}
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// Hash chains over past positions only: a position is inserted once the scan
// reaches it, so a match never points forward.
class Chains {
  constructor(data) {
    this.data = data;
    this.head = new Int32Array(32768).fill(-1);
    this.prev = new Int32Array(data.length).fill(-1);
    this.inserted = 0;
  }
  insertUpTo(pos) {
    const d = this.data;
    const end = Math.min(pos, d.length - 2);
    for (let i = this.inserted; i < end; i++) {
      const h = ((d[i] * 31 + d[i + 1]) * 31 + d[i + 2]) & 32767;
      this.prev[i] = this.head[h]; this.head[h] = i;
    }
    this.inserted = Math.max(this.inserted, end);
  }
  longest(pos, maxChain, maxLen) {
    const d = this.data, n = d.length;
    if (pos + 3 > n) return [0, 0];
    const h = ((d[pos] * 31 + d[pos + 1]) * 31 + d[pos + 2]) & 32767;
    let bestLen = 0, bestDist = 0, tried = 0;
    let limit = maxChain;
    const cap = Math.min(maxLen, n - pos);
    let cand = this.head[h];
    while (cand !== -1 && tried < limit) {
      const dist = pos - cand;
      if (dist > 32768 || dist <= 0) break;
      tried++;
      if (bestLen < 3 || d[cand + bestLen] === d[pos + bestLen]) {
        let l = 0;
        while (l < cap && d[cand + l] === d[pos + l]) l++;
        if (l > bestLen) {
          bestLen = l; bestDist = dist;
          if (l >= cap) break;
          if (l >= 128) break;
          if (l >= 32) limit = Math.min(limit, Math.max(32, maxChain >> 2));
        }
      }
      cand = this.prev[cand];
    }
    return [bestLen, bestDist];
  }
}
// Cheapest parse of one block by dynamic programming. For each position the
// match options are the longest length of each length-symbol range (lengths
// inside one range cost the same bits, so the longest dominates).
function parseBlock(data, start, end, chains, litLen, distLen, maxChain) {
  const B = end - start;
  const cost = new Float64Array(B + 1).fill(Infinity);
  const decLen = new Int32Array(B + 1);
  const decDist = new Int32Array(B + 1);
  cost[0] = 0;
  for (let i = 0; i < B; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const pos = start + i;
    chains.insertUpTo(pos);
    const lc = ci + litLen[data[pos]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; decLen[i + 1] = 0; }
    const [mlen, mdist] = chains.longest(pos, maxChain, Math.min(258, B - i));
    if (mlen >= 3) {
      const ds0 = distSym(mdist);
      const dc = distLen[ds0] + DIST_EXTRA[ds0];
      for (let r = 0; r < 29; r++) {
        if (mlen < LEN_BASE[r]) continue;
        const L = Math.min(LEN_MAX[r], mlen, B - i);
        if (!L) continue;
        const c = ci + litLen[257 + r] + LEN_EXTRA[r] + dc;
        if (c < cost[i + L]) { cost[i + L] = c; decLen[i + L] = L; decDist[i + L] = mdist; }
      }
    }
  }
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  let i = B;
  while (i > 0) {
    const L = decLen[i];
    if (L === 0) { litFreq[data[start + i - 1]]++; i--; }
    else { const d = decDist[i]; litFreq[257 + lenSym(L)]++; distFreq[distSym(d)]++; i -= L; }
  }
  litFreq[256]++;
  return { litFreq, distFreq, decLen, decDist };
}
function greedyParse(data, start, end, chains, maxChain) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  let i = start;
  while (i < end) {
    chains.insertUpTo(i);
    const [mlen, mdist] = chains.longest(i, maxChain, Math.min(258, end - i));
    if (mlen >= 3) {
      litFreq[257 + lenSym(mlen)]++; distFreq[distSym(mdist)]++;
      chains.insertUpTo(i + mlen);
      i += mlen;
    } else { litFreq[data[i]]++; i++; }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}
function emitBlock(bw, data, start, end, decLen, decDist, litLen, distLen, isFinal) {
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  const fixedLitCode = canonicalCodes(FIXED_LIT_LEN);
  const fixedDistCode = canonicalCodes(FIXED_DIST_LEN);
  const decs = [];
  let i = end - start;
  while (i > 0) {
    const L = decLen[i];
    if (L === 0) { decs.push([0, data[start + i - 1]]); i--; }
    else { decs.push([L, decDist[i]]); i -= L; }
  }
  decs.reverse();
  let dynBits = 0, fixBits = 0;
  for (const [L, v] of decs) {
    if (L === 0) { dynBits += litLen[v]; fixBits += FIXED_LIT_LEN[v]; }
    else {
      const s = lenSym(L);
      dynBits += litLen[257 + s] + LEN_EXTRA[s] + distLen[distSym(v)] + DIST_EXTRA[distSym(v)];
      fixBits += FIXED_LIT_LEN[257 + s] + LEN_EXTRA[s] + FIXED_DIST_LEN[distSym(v)] + DIST_EXTRA[distSym(v)];
    }
  }
  dynBits += litLen[256]; fixBits += FIXED_LIT_LEN[256];
  let nLit = 288; while (nLit > 257 && litLen[nLit - 1] === 0) nLit--;
  let nDist = 30; while (nDist > 1 && distLen[nDist - 1] === 0) nDist--;
  const all = new Uint8Array(nLit + nDist);
  all.set(litLen.subarray(0, nLit), 0); all.set(distLen.subarray(0, nDist), nLit);
  const ops = [];
  const clFreq = new Int32Array(19);
  let j = 0;
  while (j < all.length) {
    const v = all[j];
    let run = 1;
    while (j + run < all.length && all[j + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const t = Math.min(r, 138); ops.push([18, t]); clFreq[18]++; r -= t; }
      if (r >= 3) { ops.push([17, r]); clFreq[17]++; r = 0; }
      while (r-- > 0) { ops.push([0, 0]); clFreq[0]++; }
    } else {
      ops.push([v, 0]); clFreq[v]++;
      let r = run - 1;
      while (r >= 3) { const t = Math.min(r, 6); ops.push([16, t]); clFreq[16]++; r -= t; }
      while (r-- > 0) { ops.push([v, 0]); clFreq[v]++; }
    }
    j += run;
  }
  const clLen = buildLengths(clFreq, 7);
  const clCode = canonicalCodes(clLen);
  let hclen = 19; while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let hdrBits = 5 + 5 + 4 + 3 * hclen;
  for (const [sym, extra] of ops) {
    hdrBits += clLen[sym];
    if (sym === 16) hdrBits += 2; else if (sym === 17) hdrBits += 3; else if (sym === 18) hdrBits += 7;
  }
  const useDyn = dynBits + hdrBits < fixBits;
  bw.put(isFinal ? 1 : 0, 1);
  if (useDyn) {
    bw.put(2, 2);
    bw.put(nLit - 257, 5); bw.put(nDist - 1, 5); bw.put(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) bw.put(clLen[CL_ORDER[k]], 3);
    for (const [sym, extra] of ops) {
      bw.put(reverseBits(clCode[sym], clLen[sym]), clLen[sym]);
      if (sym === 16) bw.put(extra - 3, 2);
      else if (sym === 17) bw.put(extra - 3, 3);
      else if (sym === 18) bw.put(extra - 11, 7);
    }
    for (const [L, v] of decs) {
      if (L === 0) bw.put(reverseBits(litCode[v], litLen[v]), litLen[v]);
      else {
        const s = lenSym(L);
        bw.put(reverseBits(litCode[257 + s], litLen[257 + s]), litLen[257 + s]);
        if (LEN_EXTRA[s]) bw.put(L - LEN_BASE[s], LEN_EXTRA[s]);
        const ds = distSym(v);
        bw.put(reverseBits(distCode[ds], distLen[ds]), distLen[ds]);
        if (DIST_EXTRA[ds]) bw.put(v - DIST_BASE[ds], DIST_EXTRA[ds]);
      }
    }
    bw.put(reverseBits(litCode[256], litLen[256]), litLen[256]);
  } else {
    bw.put(1, 2);
    for (const [L, v] of decs) {
      if (L === 0) bw.put(reverseBits(fixedLitCode[v], FIXED_LIT_LEN[v]), FIXED_LIT_LEN[v]);
      else {
        const s = lenSym(L);
        bw.put(reverseBits(fixedLitCode[257 + s], FIXED_LIT_LEN[257 + s]), FIXED_LIT_LEN[257 + s]);
        if (LEN_EXTRA[s]) bw.put(L - LEN_BASE[s], LEN_EXTRA[s]);
        const ds = distSym(v);
        bw.put(reverseBits(fixedDistCode[ds], FIXED_DIST_LEN[ds]), FIXED_DIST_LEN[ds]);
        if (DIST_EXTRA[ds]) bw.put(v - DIST_BASE[ds], DIST_EXTRA[ds]);
      }
    }
    bw.put(reverseBits(fixedLitCode[256], FIXED_LIT_LEN[256]), FIXED_LIT_LEN[256]);
  }
}
function deflateOptimal(data) {
  const blockSize = 262144;
  const maxChain = 128;
  const iters = data.length <= 1000000 ? 3 : 2;
  const bw = new BitWriter();
  const nBlocks = Math.ceil(data.length / blockSize);
  for (let b = 0; b < nBlocks; b++) {
    const start = b * blockSize;
    const end = Math.min(data.length, start + blockSize);
    const chains = new Chains(data);
    chains.insertUpTo(start);
    const g = greedyParse(data, start, end, chains, maxChain);
    let litLen = buildLengths(g.litFreq, 15);
    let distLen = buildLengths(g.distFreq, 15);
    if (!distLen.some((x) => x > 0)) distLen[0] = 1;
    let parsed = null;
    for (let it = 0; it < iters; it++) {
      const chains2 = new Chains(data);
      chains2.insertUpTo(start);
      parsed = parseBlock(data, start, end, chains2, litLen, distLen, maxChain);
      litLen = buildLengths(parsed.litFreq, 15);
      distLen = buildLengths(parsed.distFreq, 15);
      if (!distLen.some((x) => x > 0)) distLen[0] = 1;
    }
    emitBlock(bw, data, start, end, parsed.decLen, parsed.decDist, litLen, distLen, b === nBlocks - 1);
  }
  bw.align();
  const raw = bw.out;
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  out.set(raw, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff; out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff; out[out.length - 1] = ad & 0xff;
  return out;
}

// ---------- Driver ----------
// One image: screen for the cheapest form and filter set, then write it with
// the smaller of zlib level 9 and the optimal-parsing encoder. Palette forms
// are already near-optimal under zlib, so they skip the optimal pass.
function encodeImage(rgba, width, height) {
  const { form, data } = screen(rgba, width, height);
  const z9 = deflateSync(data, { level: 9, memLevel: 9 });
  let best = z9;
  if (form.colourType !== 3) {
    const opt = deflateOptimal(data);
    if (opt.length < best.length) best = opt;
  }
  return pngOfForm(width, height, form, best);
}
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(image.rgba, image.width, image.height));
}
