// PNG Squeeze — lossless re-encoder for make.fun png-squeeze-01-run-20261127.
// One program, Node built-ins only, deterministic (fixed block sizes, fixed
// chain limits, fixed iteration counts — no clock, no randomness).
//
// Pipeline per image: decode the stored PNG to RGBA, reduce the colour type
// (palette <=256 colours / grey / RGB / RGBA + tRNS key), pick the best
// per-row filter per row (fixed / minsum / pairs / brute-force, screened with
// zlib-9), then compress the filtered bytes with a custom optimal-parse
// DEFLATE encoder (hash-chain LZ77 with a near-distance second match,
// length-limited Huffman via package-merge, DP optimal parse, 2 iterations,
// 128 KiB blocks, dynamic-or-fixed block choice).
//
// Reads MAKEFUN_INPUT_DIR (default /input), writes MAKEFUN_OUTPUT_DIR
// (default /output), one image.png per instance id.
import { deflateSync, inflateSync, constants } from 'node:zlib';
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

// PNG squeeze encoder — written fresh in this session for png-squeeze-01.
// Lossless re-encoder: colour-type reduction (palette / grey / RGB / RGBA +
// tRNS key), per-row filter choice (fixed / minsum / pairs / brute-force),
// zlib level 9 best-of-strategies. Node built-ins only, deterministic.

// ---------------------------------------------------------------- PNG codec
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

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

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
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
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
    return;
  }
  if (type === 2) {
    if (prev === null) { out.set(cur); return; }
    for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// ---------------------------------------------------------------- PNG decode
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('bad signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null, palette = null, trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`${type} CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error(`unexpected chunk ${type}`);
  }
  if (!header || !ended || idat.length === 0) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('inflate length mismatch');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else if (ft === 4) for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      samples[o + i] = raw[src + i] + paeth(a, b, c);
    } else throw new Error(`filter ${ft}`);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analysis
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
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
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

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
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

// ---------------------------------------------------------------- filtering
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  const size = height * (stride + 1);
  raw = raw && raw.length === size ? raw : new Uint8Array(size);
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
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

// ---------------------------------------------------------------- forms
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns,
        filters: order === 'count' ? [0, 'minsum', 'brute'] : [0, 'minsum', 'brute'] });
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns,
    filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Two-phase screen (fast): pick the FORM by filter 0 + zlib level 6, then
// screen all FILTER choices of that form alone with zlib level 6. Screening
// every (form, filter) pair with level-9 best-of-strategies cost ~33 s on the
// practice set; this costs ~a third of that and ranks the same in practice
// (forms differ by bytes-per-pixel, so filter 0 already separates them).
function screenSize(data) {
  const z = deflateSync(data, { level: 6, memLevel: 9 });
  return z.length;
}
function encodeBest(rgba, width, height) {
  const forms = formsOf(rgba);
  let bestForm = null, bestFormBytes = Infinity;
  for (const form of forms) {
    const size = height * (width * form.bpp + 1);
    const data = filtered(form.samples, width, height, form.bpp, 0);
    const bytes = screenSize(data) + chunkBytes(form) + 8 + 12 + 12 + 12;
    if (bytes < bestFormBytes) { bestFormBytes = bytes; bestForm = form; }
  }
  const form = bestForm;
  const size = height * (width * form.bpp + 1);
  const chunks = chunkBytes(form) + 8 + 12 + 12 + 12; // signature + IHDR + IDAT hdr + IEND
  let best = null;
  let spare = null;
  for (const choice of form.filters) {
    const data = filtered(form.samples, width, height, form.bpp, choice,
      spare !== null && spare.length === size ? spare : undefined);
    spare = null;
    const bytes = screenSize(data) + chunks;
    if (best === null || bytes < best.bytes) {
      if (best !== null) spare = best.data;
      best = { form, choice, data, bytes };
    } else spare = data;
  }
  // Final encode of the winning filtered data with the optimal-parse encoder.
  // Chain limit by size (deterministic, not clock-based): long chains are
  // cheap on small data and buy the most there; large data uses 64 to stay
  // well inside the 60 s wall.
  const zlib = deflateOptimal(best.data, { chainLimit: best.data.length < 1500000 ? 128 : 64 });
  const chunksOut = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunksOut.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunksOut.push(['tRNS', best.form.trns]);
  chunksOut.push(['IDAT', zlib]);
  chunksOut.push(['IEND', new Uint8Array(0)]);
  const png = pngOf(chunksOut);
  return { png, bytes: png.length, form: best.form.colourType, choice: best.choice };
}

// ---- DEFLATE tables (RFC 1951) ----
const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// length symbol index (0..28) for a match length, and its extra bits value
function lengthSym(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LENGTH_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distSym(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}
// For a max match length, the candidate lengths to try in DP: the largest
// length in each length-symbol range (longer is never worse within a range).
function candidateLengths(maxlen) {
  const out = [];
  for (let s = 0; s < 29; s++) {
    const hi = s === 28 ? 258 : LENGTH_BASE[s + 1] - 1;
    const len = Math.min(maxlen, hi);
    if (len >= LENGTH_BASE[s] && len >= 3) out.push(len);
  }
  return out;
}
const CANDIDATES = Array.from({ length: 259 }, (_, ml) => candidateLengths(ml));

// ---- length-limited Huffman code lengths (boundary package-merge) ----
// Returns Int32Array of code lengths (0 = unused), max 15, Kraft sum == 1
// over used symbols (or all-zero when fewer than 2 symbols are used).
// Length-limited Huffman code lengths via the coin-collector package-merge
// (Larmore & Hirschberg): one coin per (symbol, level), denomination
// 2^-level, value = frequency; package smallest denominations first, then
// select the m-1 least-value denomination-1 packages; a symbol's length is
// how many of its coins were selected. Returns Int32Array of code lengths
// (0 = unused), max maxBits, Kraft sum == 1 over used symbols.
function codeLengths(freq, maxBits = 15) {
  const n = freq.length;
  const lengths = new Int32Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) { lengths[used[0]] = 1; return lengths; }
  const m = used.length;
  // Items of one denomination: { v: total value, coins: symbol ids }.
  const byVal = (a, b) => (a.v - b.v) || (a.coins[0] - b.coins[0]) || (a.coins.length - b.coins.length);
  let list = used.map((s) => ({ v: freq[s], coins: [s] })); // level maxBits
  for (let k = maxBits; k >= 1; k--) {
    list.sort(byVal);
    const packaged = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      packaged.push({ v: list[i].v + list[i + 1].v, coins: list[i].coins.concat(list[i + 1].coins) });
    }
    // The leftover item (highest value) is set aside and ignored.
    if (k === 1) {
      packaged.sort(byVal);
      const take = Math.min(m - 1, packaged.length);
      for (let i = 0; i < take; i++) for (const s of packaged[i].coins) lengths[s]++;
      break;
    }
    const next = used.map((s) => ({ v: freq[s], coins: [s] }));
    list = packaged.concat(next);
  }
  for (const s of used) if (lengths[s] === 0) lengths[s] = 1;
  return lengths;
}

// Canonical Huffman codes from lengths: returns { codes, lengths }.
function huffmanCodes(lengths) {
  const n = lengths.length;
  const codes = new Int32Array(n);
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len !== 0) codes[i] = nextCode[len]++;
  }
  return codes;
}

// Reverse bits (DEFLATE writes Huffman codes MSB-first into an LSB stream).
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

// Fixed Huffman lengths (RFC 1951).
function fixedLitLengths() {
  const l = new Int32Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
}
const FIXED_LIT_LEN = fixedLitLengths();
const FIXED_LIT_CODE = huffmanCodes(FIXED_LIT_LEN);
const FIXED_DIST_LEN = new Int32Array(30).fill(5);
const FIXED_DIST_CODE = huffmanCodes(FIXED_DIST_LEN);

// ---- bit writer ----
class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0; // byte position
    this.bit = 0; // bits used in current byte
  }
  writeBits(value, len) {
    for (let i = 0; i < len; i++) {
      if (value & (1 << i)) this.buf[this.pos] |= (1 << this.bit);
      this.bit++;
      if (this.bit === 8) { this.bit = 0; this.pos++; }
    }
  }
  writeCode(code, len) {
    // Huffman code: emit MSB first.
    for (let i = len - 1; i >= 0; i--) {
      if (code & (1 << i)) this.buf[this.pos] |= (1 << this.bit);
      this.bit++;
      if (this.bit === 8) { this.bit = 0; this.pos++; }
    }
  }
  alignByte() {
    if (this.bit !== 0) { this.bit = 0; this.pos++; }
  }
  bytes() {
    return this.buf.subarray(0, this.pos + (this.bit ? 1 : 0));
  }
}

// ---- LZ77 longest matches (hash chains) ----
// Fills matchDist/matchLen (Int32Array, per position) for data[0..n).
// Only positions 0..n-3 can start a match; the rest get len 0.
// ---- LZ77 longest matches (hash chains) ----
// Fills matchDist/matchLen (Int32Array, per position) for data[0..n), plus a
// second pair (matchDist2/matchLen2): the longest match at distance <= 1024.
// A slightly shorter match nearby is often cheaper than the longest match
// far away (a near distance costs ~2 bits, a far one ~15), so the optimal
// parse weighs both. Only positions 0..n-3 can start a match.
function findMatches(data, chainLimit) {
  const n = data.length;
  const HASH_BITS = 15;
  const HASH_SIZE = 1 << HASH_BITS;
  const HASH_MASK = HASH_SIZE - 1;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const matchDist = new Int32Array(n);
  const matchLen = new Int32Array(n);
  const matchDist2 = new Int32Array(n);
  const matchLen2 = new Int32Array(n);
  const maxMatch = 258;
  const minMatch = 3;
  const NEAR = 1024;
  // same[i]: length of the run of identical bytes starting at i.
  const same = new Int32Array(n + 1);
  for (let i = n - 1; i >= 0; i--) same[i] = data[i] === data[i + 1] ? same[i + 1] + 1 : 1;
  for (let i = 0; i < n; i++) {
    if (i + minMatch > n) break;
    const h = (Math.imul((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2], 0x9e3779b1) >>> (32 - HASH_BITS)) & HASH_MASK;
    let cand = head[h];
    head[h] = i;
    prev[i] = cand;
    const maxLen = Math.min(maxMatch, n - i);
    const limit = Math.max(0, i - 32768);
    // A LONG run of identical bytes continuing from the byte before: the
    // distance-1 match covers it, and a longer match elsewhere is worth at
    // most one extra match op per run, so only a few chain candidates are
    // checked. Short runs fall through to the full chain walk: a longer
    // match at another distance is often what compresses them.
    if (same[i] >= 32 && i >= 1 && data[i - 1] === data[i]) {
      let bestLen = Math.min(same[i], maxLen);
      let bestDist = 1;
      let steps = 8;
      let c = cand;
      while (bestLen < maxLen && c >= limit && c >= 0 && steps-- > 0) {
        if (data[c + bestLen] !== data[i + bestLen]) { c = prev[c]; continue; }
        let len = 0;
        while (len < maxLen && data[c + len] === data[i + len]) len++;
        if (len > bestLen) {
          bestLen = len; bestDist = i - c;
          if (len >= maxLen) break;
        }
        c = prev[c];
      }
      matchLen[i] = bestLen; matchDist[i] = bestDist;
      matchLen2[i] = Math.min(same[i], maxLen); matchDist2[i] = 1;
      continue;
    }
    // Chain walk.
    let bestLen = 0, bestDist = 0;
    let bestLen2 = 0, bestDist2 = 0;
    let steps = chainLimit;
    let c = cand;
    while (c >= limit && c >= 0 && steps-- > 0) {
      // Quick reject: the byte after the current best length must match.
      if (bestLen > 0 && data[c + bestLen] !== data[i + bestLen]) { c = prev[c]; continue; }
      let len = 0;
      while (len < maxLen && data[c + len] === data[i + len]) len++;
      if (len > bestLen) {
        bestLen = len; bestDist = i - c;
        if (len >= maxLen) break;
        if (len >= 32) steps >>= 1; // good enough: search less (zlib-style)
      }
      const d = i - c;
      if (d <= NEAR && len > bestLen2) { bestLen2 = len; bestDist2 = d; }
      c = prev[c];
    }
    if (bestLen >= minMatch) { matchLen[i] = bestLen; matchDist[i] = bestDist; }
    if (bestLen2 >= minMatch) { matchLen2[i] = bestLen2; matchDist2[i] = bestDist2; }
  }
  return { matchDist, matchLen, matchDist2, matchLen2 };
}

// ---- optimal parse (DP) over one block ----
// litLen/distLen: code lengths for this iteration. Returns the parse as
// arrays: ops: 0 = literal (value = byte), 1 = match (value = len, dist).
// costs are integer bits.
function optimalParse(data, start, end, matchDist, matchLen, matchDist2, matchLen2, litLen, distLen) {
  const m = end - start;
  const INF = 1 << 30;
  const cost = new Int32Array(m + 1).fill(INF);
  const choice = new Int32Array(m + 1); // 0 = literal; else match length
  const choiceDist = new Int32Array(m + 1);
  cost[0] = 0;
  for (let i = 0; i < m; i++) {
    const base = cost[i];
    if (base === INF) continue;
    const pos = start + i;
    // Literal. A symbol the current lengths give zero to (unused by the
    // previous parse) costs 15 here, never 0: a free symbol would let the
    // parse use a code the emitted table does not hold.
    const ll = litLen[data[pos]] || 15;
    const lc = base + ll;
    if (lc < cost[i + 1]) { cost[i + 1] = lc; choice[i + 1] = 0; }
    // Matches: the longest match and the longest near match (<= 1024).
    // A shorter match nearby often costs fewer bits than the longest far one.
    for (let k = 0; k < 2; k++) {
      const ml = k === 0 ? matchLen[pos] : matchLen2[pos];
      if (ml < 3) continue;
      const dist = k === 0 ? matchDist[pos] : matchDist2[pos];
      if (k === 1 && dist === matchDist[pos]) continue;
      const ds = distSym(dist);
      const dc = (distLen[ds] || 15) + DIST_EXTRA[ds];
      for (const len of CANDIDATES[ml]) {
        const ls = lengthSym(len);
        const mc = base + (litLen[257 + ls] || 15) + LENGTH_EXTRA[ls] + dc;
        if (mc < cost[i + len]) { cost[i + len] = mc; choice[i + len] = len; choiceDist[i + len] = dist; }
      }
    }
  }
  // Walk back.
  const ops = [];
  let i = m;
  while (i > 0) {
    const len = choice[i];
    if (len === 0) ops.push({ lit: data[start + i - 1] });
    else ops.push({ len, dist: choiceDist[i] });
    i -= len === 0 ? 1 : len;
  }
  ops.reverse();
  return { ops, bits: cost[m] };
}

// Frequencies of a parse (lit/len symbols incl. 256 end, dist symbols).
function parseFrequencies(ops) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (const op of ops) {
    if (op.lit !== undefined) litFreq[op.lit]++;
    else {
      litFreq[257 + lengthSym(op.len)]++;
      distFreq[distSym(op.dist)]++;
    }
  }
  litFreq[256] = 1; // end of block
  return { litFreq, distFreq };
}

// Lazy parse (for initial frequencies): greedy with one-step lookahead.
function lazyParse(data, start, end, matchDist, matchLen, matchDist2, matchLen2) {
  const ops = [];
  let i = start;
  while (i < end) {
    // Best match here: longest wins, a nearer one on a tie.
    let ml = i + 3 <= end ? matchLen[i] : 0;
    let md = matchDist[i];
    const ml2 = i + 3 <= end ? matchLen2[i] : 0;
    if (ml2 > ml || (ml2 === ml && ml2 >= 3 && matchDist2[i] < md)) { ml = ml2; md = matchDist2[i]; }
    if (ml < 3) { ops.push({ lit: data[i] }); i++; continue; }
    let mlN = i + 1 + 3 <= end ? matchLen[i + 1] : 0;
    const mlN2 = i + 1 + 3 <= end ? matchLen2[i + 1] : 0;
    if (mlN2 > mlN) mlN = mlN2;
    if (mlN > ml) { ops.push({ lit: data[i] }); i++; continue; }
    ops.push({ len: Math.min(ml, end - i), dist: md });
    i += Math.min(ml, end - i);
  }
  return ops;
}

// ---- dynamic header ----
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// A distance alphabet with no used symbol needs one dummy 1-bit code, or
// the dynamic header names zero distance codes. A code-length alphabet
// with a single used symbol needs a second dummy 1-bit code: inflate
// rejects a one-code code-length alphabet as incomplete.
function fixDistLengths(distLen) {
  let used = 0;
  for (let i = 0; i < distLen.length; i++) if (distLen[i] > 0) used++;
  if (used === 0) distLen[0] = 1;
}
function fixClLengths(clLen) {
  let used = -1, count = 0;
  for (let i = 0; i < clLen.length; i++) if (clLen[i] > 0) { used = i; count++; }
  if (count === 1) {
    for (let i = 0; i < clLen.length; i++) {
      if (clLen[i] === 0) { clLen[i] = 1; break; }
    }
  }
}

// Emit one block's dynamic header + ops. Returns bit count.
function emitDynamic(w, litLen, distLen, ops) {
  // Trim trailing zero lengths.
  let hlit = 29; while (hlit > 0 && litLen[256 + hlit] === 0) hlit--;
  let hdist = 30; while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const hlitN = 257 + hlit, hdistN = hdist;
  // RLE-encode the lit+dist lengths.
  const all = new Int32Array(hlitN + hdistN);
  all.set(litLen.subarray(0, hlitN), 0);
  all.set(distLen.subarray(0, hdistN), hlitN);
  const clSyms = []; // {sym, extra, extraBits}
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); clSyms.push({ sym: 18, extra: take - 11, bits: 7 }); r -= take; }
      if (r >= 3) { clSyms.push({ sym: 17, extra: r - 3, bits: 3 }); r = 0; }
      while (r > 0) { clSyms.push({ sym: 0 }); r--; }
    } else {
      clSyms.push({ sym: v });
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); clSyms.push({ sym: 16, extra: take - 3, bits: 2 }); r -= take; }
      while (r > 0) { clSyms.push({ sym: v }); r--; }
    }
    i += run;
  }
  const clFreq = new Int32Array(19);
  for (const s of clSyms) clFreq[s.sym]++;
  const clLen = codeLengths(clFreq, 7);
  fixClLengths(clLen);
  // Trim trailing zero cl lengths in CL_ORDER.
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  const clCode = huffmanCodes(clLen);
  w.writeBits(hlitN - 257, 5);
  w.writeBits(hdistN - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.writeBits(clLen[CL_ORDER[k]], 3);
  const litCode = huffmanCodes(litLen);
  const distCode = huffmanCodes(distLen);
  for (const s of clSyms) {
    w.writeCode(clCode[s.sym], clLen[s.sym]);
    if (s.bits) w.writeBits(s.extra, s.bits);
  }
  return { litCode, distCode };
}

function emitOps(w, ops, litCode, litLen, distCode, distLen) {
  for (const op of ops) {
    if (op.lit !== undefined) {
      w.writeCode(litCode[op.lit], litLen[op.lit]);
    } else {
      const ls = lengthSym(op.len);
      w.writeCode(litCode[257 + ls], litLen[257 + ls]);
      if (LENGTH_EXTRA[ls]) w.writeBits(op.len - LENGTH_BASE[ls], LENGTH_EXTRA[ls]);
      const ds = distSym(op.dist);
      w.writeCode(distCode[ds], distLen[ds]);
      if (DIST_EXTRA[ds]) w.writeBits(op.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeCode(litCode[256], litLen[256]);
}

// Fixed-Huffman block emit.
function emitFixed(w, ops) {
  for (const op of ops) {
    if (op.lit !== undefined) {
      w.writeCode(FIXED_LIT_CODE[op.lit], FIXED_LIT_LEN[op.lit]);
    } else {
      const ls = lengthSym(op.len);
      w.writeCode(FIXED_LIT_CODE[257 + ls], FIXED_LIT_LEN[257 + ls]);
      if (LENGTH_EXTRA[ls]) w.writeBits(op.len - LENGTH_BASE[ls], LENGTH_EXTRA[ls]);
      const ds = distSym(op.dist);
      w.writeCode(FIXED_DIST_CODE[ds], FIXED_DIST_LEN[ds]);
      if (DIST_EXTRA[ds]) w.writeBits(op.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeCode(FIXED_LIT_CODE[256], FIXED_LIT_LEN[256]);
}

// Estimate dynamic-block bit cost (header + ops) without emitting.
function dynamicCost(litLen, distLen, ops) {
  let hlit = 29; while (hlit > 0 && litLen[256 + hlit] === 0) hlit--;
  let hdist = 30; while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const hlitN = 257 + hlit, hdistN = hdist;
  const all = new Int32Array(hlitN + hdistN);
  all.set(litLen.subarray(0, hlitN), 0);
  all.set(distLen.subarray(0, hdistN), hlitN);
  // RLE symbol count (same rules as emitDynamic).
  let clSyms = 0;
  const clFreq = new Int32Array(19);
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    const add = (s) => { clSyms++; clFreq[s]++; };
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); add(18); r -= take; }
      if (r >= 3) { add(17); r = 0; }
      while (r > 0) { add(0); r--; }
    } else {
      add(v);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); add(16); r -= take; }
      while (r > 0) { add(v); r--; }
    }
    i += run;
  }
  const clLen = codeLengths(clFreq, 7);
  fixClLengths(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 5 + 5 + 4 + hclen * 3;
  for (let s = 0; s < 19; s++) bits += clFreq[s] * clLen[s];
  // Extra bits for RLE symbols 16/17/18.
  // (Approximation: recount — recompute exactly.)
  // Recompute the RLE list to count extra bits precisely.
  i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); bits += 7; r -= take; }
      if (r >= 3) { bits += 3; r = 0; }
    } else {
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); bits += 2; r -= take; }
    }
    i += run;
  }
  for (const op of ops) {
    if (op.lit !== undefined) bits += litLen[op.lit];
    else {
      const ls = lengthSym(op.len);
      bits += litLen[257 + ls] + LENGTH_EXTRA[ls];
      const ds = distSym(op.dist);
      bits += distLen[ds] + DIST_EXTRA[ds];
    }
  }
  bits += litLen[256];
  return bits;
}

function fixedCost(ops) {
  let bits = 0;
  for (const op of ops) {
    if (op.lit !== undefined) bits += FIXED_LIT_LEN[op.lit];
    else {
      const ls = lengthSym(op.len);
      bits += FIXED_LIT_LEN[257 + ls] + LENGTH_EXTRA[ls];
      const ds = distSym(op.dist);
      bits += FIXED_DIST_LEN[ds] + DIST_EXTRA[ds];
    }
  }
  bits += FIXED_LIT_LEN[256];
  return bits;
}

// Adler-32 (zlib's checksum).
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---- main entry ----
// Compress `data` (Uint8Array) into a zlib stream. Options:
//   blockSize: bytes per deflate block (default 131072)
//   chainLimit: hash-chain steps in match finding (default 128)
//   iterations: DP re-estimation rounds (default 2)
function deflateOptimal(data, { blockSize = 131072, chainLimit = 128, iterations = 2 } = {}) {
  const n = data.length;
  if (n === 0) {
    // One empty fixed block: BFINAL=1, BTYPE=01, end-of-block (256 = 0000000).
    const w = new BitWriter(8);
    w.writeBits(1, 1);
    w.writeBits(1, 2);
    w.writeCode(0, 7);
    w.alignByte();
    const body = w.bytes();
    const out = new Uint8Array(body.length + 6);
    out[0] = 0x78; out[1] = 0xda;
    out.set(body, 2);
    out[out.length - 4] = 0; out[out.length - 3] = 0; out[out.length - 2] = 0; out[out.length - 1] = 1; // adler32("") = 1
    return out;
  }
  const { matchDist, matchLen, matchDist2, matchLen2 } = findMatches(data, chainLimit);
  // Worst-case capacity: 9 bits/byte + headers + margin.
  const w = new BitWriter(n + 65536);
  let start = 0;
  while (start < n) {
    const end = Math.min(n, start + blockSize);
    const last = end === n;
    // Initial frequencies from a lazy parse.
    const lazy = lazyParse(data, start, end, matchDist, matchLen, matchDist2, matchLen2);
    let { litFreq, distFreq } = parseFrequencies(lazy);
    let litLen = codeLengths(litFreq, 15);
    let distLen = codeLengths(distFreq, 15);
    fixDistLengths(distLen);
    // Keep the best parse across iterations, judged by its true emit cost
    // (dynamic vs fixed, lengths computed FROM the parse): the loop can
    // oscillate, so the last parse is not always the smallest. Every symbol
    // the emitted parse uses holds a length in its table. (A further parse
    // with these lengths could use a symbol the table gives zero to, which
    // no decoder can read.)
    let ops, bestOps = null, bestLitLen = null, bestDistLen = null, bestCost = Infinity, bestFixed = false;
    for (let it = 0; it < iterations; it++) {
      const parsed = optimalParse(data, start, end, matchDist, matchLen, matchDist2, matchLen2, litLen, distLen);
      ops = parsed.ops;
      const f = parseFrequencies(ops);
      litLen = codeLengths(f.litFreq, 15);
      distLen = codeLengths(f.distFreq, 15);
      fixDistLengths(distLen);
      const dc = dynamicCost(litLen, distLen, ops);
      const fc = fixedCost(ops);
      if (Math.min(dc, fc) < bestCost) {
        bestCost = Math.min(dc, fc);
        bestOps = ops; bestLitLen = litLen; bestDistLen = distLen; bestFixed = fc <= dc;
      }
    }
    ops = bestOps; litLen = bestLitLen; distLen = bestDistLen;
    w.writeBits(last ? 1 : 0, 1);
    if (bestFixed) {
      w.writeBits(1, 2); // BTYPE=01 fixed
      emitFixed(w, ops);
    } else {
      w.writeBits(2, 2); // BTYPE=10 dynamic
      const { litCode, distCode } = emitDynamic(w, litLen, distLen, ops);
      emitOps(w, ops, litCode, litLen, distCode, distLen);
    }
    start = end;
  }
  w.alignByte();
  const body = w.bytes();
  const out = new Uint8Array(body.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  out.set(body, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}
// ---------------------------------------------------------------- driver
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const ids = readdirSync(INPUT_DIR).filter((id) => existsSync(join(INPUT_DIR, id, 'image.png'))).sort();
if (ids.length === 0) throw new Error(`no instances in ${INPUT_DIR}`);
for (const id of ids) {
  const img = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const { png, form, choice } = encodeBest(img.rgba, img.width, img.height);
  const outDir = join(OUTPUT_DIR, id);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'image.png'), png);
  console.log(`${id}: ${png.length} bytes (colour type ${form}, filter ${choice})`);
}
console.log(`done: ${ids.length} instances`);
