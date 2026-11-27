// PNG Squeeze — a lossless PNG re-encoder that writes the smallest PNG it can.
//
// One program, Node 22 standard library only. It reads every screenshot in
// /input/<id>/image.png (1280x720 RGBA), and writes /output/<id>/image.png
// as the smallest lossless PNG it can find: colour-form reduction (palette,
// grey, grey+alpha, RGB, RGBA), a per-row filter choice by signed-sum, and
// a DEFLATE stream chosen between Node's zlib level 9 and this file's own
// optimal-parse deflater (hash-chain LZ77, shortest-path parse, dynamic
// Huffman with length limiting, iterated twice). Everything is deterministic:
// no clock, no randomness, no network, no files outside /input and /output.
//
// The scorer reads the answers with its own decoder, which accepts only bit
// depth 8, non-interlaced PNGs of colour type 0/2/3/4/6 holding only the
// chunks IHDR, PLTE, tRNS, IDAT and IEND, so this file writes exactly those.
import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// CRC-32 (PNG's, ISO 3309) and Adler-32 (zlib's), both built from scratch.
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG chunk assembly: signature, then chunks with length, type, data, CRC.
// Only IHDR, PLTE, tRNS, IDAT and IEND are ever written, in that order.
// ---------------------------------------------------------------------------
const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdrBytes(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  d[10] = 0; // compression
  d[11] = 0; // filter method
  d[12] = 0; // no interlace
  return d;
}

function assemblePng(chunks) {
  let size = PNG_SIGNATURE.length;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  out.set(PNG_SIGNATURE, 0);
  let at = PNG_SIGNATURE.length;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// PNG decoding to RGBA. Reads bit depth 8, colour types 0/2/3/4/6, filters
// 0-4, one zlib stream over the IDAT data. Throws on anything unreadable.
// ---------------------------------------------------------------------------
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredict(left, above, upLeft) {
  const p = left + above - upLeft;
  const pa = p >= left ? p - left : left - p;
  const pb = p >= above ? p - above : above - p;
  const pc = p >= upLeft ? p - upLeft : upLeft - p;
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return upLeft;
}

function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('file too short for a PNG signature');
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error('not a PNG file');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk header');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('truncated chunk data');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`bad CRC on ${type}`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null) throw new Error('two IHDR chunks');
      if (len !== 13) throw new Error('IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = {
        width: dv.getUint32(0),
        height: dv.getUint32(4),
        depth: data[8],
        colourType: data[9],
        interlace: data[12],
      };
      if (header.depth !== 8) throw new Error('bit depth is not 8');
      if (!(header.colourType in CHANNELS)) throw new Error(`colour type ${header.colourType} not supported`);
      if (header.interlace !== 0) throw new Error('interlaced PNG');
    } else if (type === 'PLTE') {
      if (header.colourType !== 3) throw new Error('PLTE without colour type 3');
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error(`unexpected chunk ${type}`);
    }
  }
  if (!ended) throw new Error('no IEND');
  if (idatParts.length === 0) throw new Error('no IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error(`inflated to ${raw.length} bytes, expected ${expected}`);
  // Unfilter row by row, in place into samples.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} has filter ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paethPredict(a, b, c);
      }
    }
  }
  // Expand samples to RGBA. A fully transparent pixel keeps its colour: the
  // palette form carries it in PLTE, the grey forms only exist when the
  // colour is grey, and RGB drops alpha only when every pixel is opaque.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns !== null && trns.length === 6 ? (trns[1] << 16) | (trns[3] << 8) | trns[5] : -1;
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns !== null && trns.length === 2 ? trns[1] : -1;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error(`palette index ${e} out of range`);
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis: one scan of the RGBA pixels finds whether the image is
// grey, whether every pixel is opaque, and how many distinct RGBA colours it
// holds (counted up to 257; beyond that the palette form is impossible).
// The palette itself is kept in first-seen order with a count per colour.
// ---------------------------------------------------------------------------
function analyzeImage(rgba, pixelCount) {
  const counts = new Map();
  let grey = true;
  let opaque = true;
  for (let i = 0; i < pixelCount; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (counts.size <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return { grey, opaque, colourCount: counts.size, counts };
}

// A colour form: the sample bytes of the image in that form, its colour type,
// bytes per pixel, and PLTE/tRNS when it is a palette form.
function buildForm(kind, rgba, width, height, analysis) {
  const n = width * height;
  if (kind === 'rgba') {
    return { kind, colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null };
  }
  if (kind === 'rgb') {
    const samples = new Uint8Array(n * 3);
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 4, d += 3) {
      samples[d] = rgba[s];
      samples[d + 1] = rgba[s + 1];
      samples[d + 2] = rgba[s + 2];
    }
    return { kind, colourType: 2, bpp: 3, samples, plte: null, trns: null };
  }
  if (kind === 'grey') {
    const samples = new Uint8Array(n);
    for (let i = 0, s = 0; i < n; i++, s += 4) samples[i] = rgba[s];
    return { kind, colourType: 0, bpp: 1, samples, plte: null, trns: null };
  }
  if (kind === 'greyAlpha') {
    const samples = new Uint8Array(n * 2);
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 4, d += 2) {
      samples[d] = rgba[s];
      samples[d + 1] = rgba[s + 3];
    }
    return { kind, colourType: 4, bpp: 2, samples, plte: null, trns: null };
  }
  // Palette: order the colours by falling frequency, so the commonest colour
  // is index 0 and flat runs filter to runs of zeros. A colour's RGB goes in
  // PLTE and its alpha in tRNS; fully transparent pixels keep their RGB
  // exactly, because the palette entry carries it.
  const entries = [...analysis.counts.entries()].sort((x, y) => y[1] - x[1]);
  const paletteSize = entries.length;
  const indexOf = new Map();
  const plte = new Uint8Array(paletteSize * 3);
  const alphas = new Uint8Array(paletteSize);
  for (let e = 0; e < paletteSize; e++) {
    const key = entries[e][0];
    indexOf.set(key, e);
    plte[e * 3] = (key >>> 24) & 0xff;
    plte[e * 3 + 1] = (key >>> 16) & 0xff;
    plte[e * 3 + 2] = (key >>> 8) & 0xff;
    alphas[e] = key & 0xff;
  }
  let trns = null;
  let lastNonOpaque = -1;
  for (let e = 0; e < paletteSize; e++) if (alphas[e] !== 255) lastNonOpaque = e;
  if (lastNonOpaque >= 0) trns = alphas.subarray(0, lastNonOpaque + 1);
  const samples = new Uint8Array(n);
  for (let i = 0, s = 0; i < n; i++, s += 4) {
    const key = (rgba[s] << 24) | (rgba[s + 1] << 16) | (rgba[s + 2] << 8) | rgba[s + 3];
    samples[i] = indexOf.get(key);
  }
  return { kind, colourType: 3, bpp: 1, samples, plte, trns };
}

function candidateForms(rgba, width, height, analysis) {
  const forms = [buildForm('rgba', rgba, width, height, analysis)];
  if (analysis.opaque) forms.push(buildForm('rgb', rgba, width, height, analysis));
  if (analysis.grey) {
    forms.push(buildForm('grey', rgba, width, height, analysis));
    if (!analysis.opaque) forms.push(buildForm('greyAlpha', rgba, width, height, analysis));
  }
  if (analysis.colourCount <= 256) forms.push(buildForm('palette', rgba, width, height, analysis));
  return forms;
}

// ---------------------------------------------------------------------------
// Row filtering. filterRowInto writes one row filtered by one type; the
// signed-sum of a filtered row (bytes read as signed, absolute) is the
// per-row cost, and the filter chosen for a row is the one with the least
// cost, the lower type on a tie. This is the classic minimum-sum heuristic.
// ---------------------------------------------------------------------------
function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredict(a, b, c);
    }
  }
}

function signedSumOf(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function filterFormMinSum(form, width, height) {
  const { samples, bpp } = form;
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let bestType = 0;
    let bestSum = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trial[t]);
      const s = signedSumOf(trial[t]);
      if (s < bestSum) {
        bestSum = s;
        bestType = t;
      }
    }
    raw[y * (stride + 1)] = bestType;
    raw.set(trial[bestType], y * (stride + 1) + 1);
  }
  return raw;
}

// Filter every row with one fixed filter type. The minimum-sum choice is a
// good proxy, but a single filter for the whole image sometimes compresses
// better (Paeth on photographic rows, for instance), so the caller tries
// both and keeps whichever zlib level 6 likes.
function filterFormFixed(form, width, height, type) {
  const { samples, bpp } = form;
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    raw[y * (stride + 1)] = type;
    filterRowInto(type, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
  }
  return raw;
}

// A zlib stream (header 0x78 0x9c, raw deflate, Adler-32) around raw deflate
// bytes, for the deflater below, which emits raw DEFLATE only.
function zlibWrap(rawDeflate, uncompressed) {
  const out = new Uint8Array(2 + rawDeflate.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(rawDeflate, 2);
  const view = new DataView(out.buffer);
  view.setUint32(2 + rawDeflate.length, adler32(uncompressed));
  return out;
}

// ---------------------------------------------------------------------------
// DEFLATE, part 1: the fixed tables of RFC 1951 and the LZ77 matcher.
//
// Length codes 257-285 and distance codes 0-29, each with a base value and a
// count of extra bits. LEN_CODE_OF[L] and DIST_CODE_OF[d] map a match length
// and a distance to their code; the extra value is the amount over the base.
// RANGE_MAX lists the largest length of each length code's range: inside one
// range every length costs the same number of bits, and reaching further
// never costs more, so the shortest-path parse only ever needs those lengths.
// ---------------------------------------------------------------------------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const RANGE_MAX = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 258];

const LEN_CODE_OF = new Uint16Array(259); // NOT Uint8Array: codes run 257..285
const LEN_EXTRA_OF = new Uint8Array(259);
for (let c = 0; c < 29; c++) {
  const nextBase = c < 28 ? LEN_BASE[c + 1] : 259;
  for (let L = LEN_BASE[c]; L < nextBase; L++) {
    LEN_CODE_OF[L] = 257 + c;
    LEN_EXTRA_OF[L] = LEN_EXTRA[c];
  }
}
const DIST_CODE_OF = new Uint16Array(32769);
const DIST_EXTRA_OF = new Uint8Array(32769);
for (let c = 0; c < 30; c++) {
  const nextBase = c < 29 ? DIST_BASE[c + 1] : 32769;
  for (let d = DIST_BASE[c]; d < nextBase; d++) {
    DIST_CODE_OF[d] = c;
    DIST_EXTRA_OF[d] = DIST_EXTRA[c];
  }
}

// Fixed Huffman code lengths (RFC 1951 section 3.2.6).
const FIXED_LIT_LEN = new Uint8Array(288);
for (let s = 0; s < 288; s++) FIXED_LIT_LEN[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Uint8Array(32).fill(5);

// ---------------------------------------------------------------------------
// LZ77 matching: for every position, the longest match that starts there and
// the distance of the closest such match. A 3-byte hash with chains of past
// positions, at most MAX_CHAIN candidates per position, the longest match
// capped at 258 and the distance at 32768. The search runs once per image;
// both shortest-path passes reuse its result.
// ---------------------------------------------------------------------------
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_CHAIN = 32;
const MAX_MATCH = 258;

function hashThree(d0, d1, d2) {
  return (((d0 << 10) ^ (d1 << 5) ^ d2) & HASH_MASK);
}

function findMatches(data) {
  const n = data.length;
  const longestLen = new Uint16Array(n);
  const longestDist = new Uint16Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i + 2 < n; i++) {
    const h = hashThree(data[i], data[i + 1], data[i + 2]);
    const maxLen = Math.min(MAX_MATCH, n - i);
    let bestLen = 0;
    let bestDist = 0;
    let j = head[h];
    let chain = 0;
    while (j >= 0 && chain < MAX_CHAIN) {
      const dist = i - j;
      if (dist > 32768) break;
      // A candidate can only improve the longest match if the byte at the
      // current best length matches; otherwise its match is no longer.
      // The hash is only 15 bits, so a candidate may be a collision whose
      // first bytes differ: the match is always verified from byte 0, never
      // extended from bestLen (that would record a bogus length).
      if (bestLen < maxLen && data[j] === data[i] && data[j + bestLen] === data[i + bestLen]) {
        let len = 0;
        while (len < maxLen && data[j + len] === data[i + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = dist;
          if (len >= maxLen) break;
        }
      }
      j = prev[j];
      chain++;
    }
    longestLen[i] = bestLen;
    longestDist[i] = bestDist;
    prev[i] = head[h];
    head[h] = i;
  }
  return { longestLen, longestDist };
}

// ---------------------------------------------------------------------------
// Shortest-path parse. cost[i] is the cheapest bit cost of encoding data[0,i).
// From each reachable position the parse may emit a literal, or a match of
// any range-maximum length up to the longest match there, at that match's
// distance. All edge costs are positive and every edge moves forward, so one
// sweep in order finds the optimum. The choices are kept for backtracking.
// ---------------------------------------------------------------------------
function shortestParse(data, matches, litBits, distBits) {
  const n = data.length;
  const { longestLen, longestDist } = matches;
  // Bit cost of a match of length L (by range) and of a distance d.
  const rangeLenCost = new Float64Array(RANGE_MAX.length);
  for (let k = 0; k < RANGE_MAX.length; k++) {
    const L = RANGE_MAX[k];
    rangeLenCost[k] = litBits[LEN_CODE_OF[L]] + LEN_EXTRA_OF[L];
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = distBits[DIST_CODE_OF[d]] + DIST_EXTRA_OF[d];

  const cost = new Float64Array(n + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const choiceLen = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const litCost = ci + litBits[data[i]];
    if (litCost < cost[i + 1]) {
      cost[i + 1] = litCost;
      choiceLen[i + 1] = 0;
    }
    const ml = longestLen[i];
    if (ml >= 3) {
      const dc = distCost[longestDist[i]];
      for (let k = 0; k < RANGE_MAX.length; k++) {
        const L = RANGE_MAX[k];
        if (L > ml) break;
        const nc = ci + rangeLenCost[k] + dc;
        if (nc < cost[i + L]) {
          cost[i + L] = nc;
          choiceLen[i + L] = L;
          choiceDist[i + L] = longestDist[i];
        }
      }
    }
  }
  // Backtrack into operations, and count symbol frequencies for the tables.
  // The three parallel arrays are collected backwards and then reversed, so
  // a match stays one entry: kinds 0 is a literal (vals holds the byte),
  // kinds 1 is a match (vals holds the length, dists the distance).
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(32);
  const kinds = [];
  const vals = [];
  const dists = [];
  let p = n;
  while (p > 0) {
    const L = choiceLen[p];
    if (L === 0) {
      const sym = data[p - 1];
      kinds.push(0);
      vals.push(sym);
      dists.push(0);
      litFreq[sym]++;
      p--;
    } else {
      const d = choiceDist[p];
      kinds.push(1);
      vals.push(L);
      dists.push(d);
      litFreq[LEN_CODE_OF[L]]++;
      distFreq[DIST_CODE_OF[d]]++;
      p -= L;
    }
  }
  kinds.reverse();
  vals.reverse();
  dists.reverse();
  litFreq[256]++; // end of block
  return { kinds, vals, dists, litFreq, distFreq, totalBits: cost[n] };
}

// ---------------------------------------------------------------------------
// DEFLATE, part 2: Huffman code lengths, canonical codes, the bit writer,
// and the block encoders (dynamic and fixed).
//
// buildLengths builds a Huffman tree from symbol frequencies and returns the
// code length of every symbol, limited to maxBits. When the tree's longest
// code fits, those lengths are used as built. When it does not, the lengths
// are rebuilt greedily: every symbol starts at maxBits and the most frequent
// symbols are shortened first, each only while the Kraft sum stays at most 1,
// which always leaves a valid prefix code.
// ---------------------------------------------------------------------------
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) syms.push(s);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  let nodes = syms.map((s) => ({ f: freq[s], sym: s, left: null, right: null }));
  nodes.sort((a, b) => a.f - b.f);
  while (nodes.length > 1) {
    const a = nodes.shift();
    const b = nodes.shift();
    const parent = { f: a.f + b.f, sym: -1, left: a, right: b };
    let at = 0;
    while (at < nodes.length && nodes[at].f < parent.f) at++;
    nodes.splice(at, 0, parent);
  }
  const depths = new Uint8Array(n);
  const walk = (node, depth) => {
    if (node.sym >= 0) {
      depths[node.sym] = depth;
      return;
    }
    walk(node.left, depth + 1);
    walk(node.right, depth + 1);
  };
  walk(nodes[0], 0);
  let maxDepth = 0;
  for (const s of syms) if (depths[s] > maxDepth) maxDepth = depths[s];
  if (maxDepth <= maxBits) {
    for (const s of syms) lengths[s] = depths[s];
    return lengths;
  }
  const ordered = [...syms].sort((a, b) => freq[b] - freq[a]);
  // Only symbols that actually occur get a length: filling the whole array
  // would hand lengths to unused symbols and oversubscribe the code.
  for (const s of syms) lengths[s] = maxBits;
  let kraft = syms.length * Math.pow(2, -maxBits);
  for (const s of ordered) {
    for (let len = 1; len < maxBits; len++) {
      const next = kraft - Math.pow(2, -maxBits) + Math.pow(2, -len);
      if (next <= 1) {
        kraft = next;
        lengths[s] = len;
        break;
      }
    }
  }
  return lengths;
}

function canonicalCodes(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const len = lengths[s];
    if (len > 0) codes[s] = nextCode[len]++;
  }
  return { codes, maxLen };
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

function makeBitWriter() {
  const bytes = [];
  let acc = 0;
  let nbits = 0;
  return {
    write(value, count) {
      acc |= (value << nbits) >>> 0;
      nbits += count;
      while (nbits >= 8) {
        bytes.push(acc & 0xff);
        acc >>>= 8;
        nbits -= 8;
      }
    },
    writeCode(code, len) {
      this.write(reverseBits(code, len), len);
    },
    finish() {
      if (nbits > 0) bytes.push(acc & 0xff);
      return Uint8Array.from(bytes);
    },
  };
}

// Run-length encoding of a code-length sequence, with the 16/17/18 repeat
// codes: 16 repeats the previous length 3-6 times, 17 repeats zero 3-10
// times, 18 repeats zero 11-138 times.
function rleLengths(lens) {
  const tokens = [];
  let i = 0;
  const n = lens.length;
  while (i < n) {
    const v = lens[i];
    if (v === 0) {
      let run = 0;
      while (i + run < n && lens[i + run] === 0) run++;
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        tokens.push({ sym: 18, extra: take - 11, extraBits: 7 });
        left -= take;
      }
      if (left >= 3) {
        tokens.push({ sym: 17, extra: left - 3, extraBits: 3 });
        left = 0;
      }
      while (left > 0) {
        tokens.push({ sym: 0, extra: 0, extraBits: 0 });
        left--;
      }
      i += run;
    } else {
      tokens.push({ sym: v, extra: 0, extraBits: 0 });
      let run = 1;
      while (i + run < n && lens[i + run] === v) run++;
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        tokens.push({ sym: 16, extra: take - 3, extraBits: 2 });
        left -= take;
      }
      while (left > 0) {
        tokens.push({ sym: v, extra: 0, extraBits: 0 });
        left--;
      }
      i += run;
    }
  }
  return tokens;
}

function writeOps(w, parse, litCodes, litLen, distCodes, distLen) {
  const { kinds, vals, dists } = parse;
  for (let i = 0; i < kinds.length; i++) {
    if (kinds[i] === 0) {
      w.writeCode(litCodes[vals[i]], litLen[vals[i]]);
    } else {
      const L = vals[i];
      const d = dists[i];
      const lc = LEN_CODE_OF[L];
      w.writeCode(litCodes[lc], litLen[lc]);
      const le = LEN_EXTRA_OF[L];
      if (le > 0) w.write(L - LEN_BASE[lc - 257], le);
      const dc = DIST_CODE_OF[d];
      w.writeCode(distCodes[dc], distLen[dc]);
      const de = DIST_EXTRA_OF[d];
      if (de > 0) w.write(d - DIST_BASE[dc], de);
    }
  }
}

function encodeDynamic(parse, litLen, distLen) {
  const lit = canonicalCodes(litLen);
  const dist = canonicalCodes(distLen);
  let litCount = 257;
  for (let s = 287; s >= 257; s--) {
    if (litLen[s] > 0) {
      litCount = s + 1;
      break;
    }
  }
  let distCount = 1;
  for (let s = 31; s >= 1; s--) {
    if (distLen[s] > 0) {
      distCount = s + 1;
      break;
    }
  }
  const allLens = new Uint8Array(litCount + distCount);
  allLens.set(litLen.subarray(0, litCount), 0);
  allLens.set(distLen.subarray(0, distCount), litCount);
  const tokens = rleLengths(allLens);
  const clFreq = new Int32Array(19);
  for (const t of tokens) clFreq[t.sym]++;
  const clLen = buildLengths(clFreq, 7);
  const cl = canonicalCodes(clLen);
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let clCount = 4;
  for (let k = 18; k >= 4; k--) {
    if (clLen[ORDER[k]] > 0) {
      clCount = k + 1;
      break;
    }
  }
  const w = makeBitWriter();
  w.write(1, 1); // BFINAL
  w.write(2, 2); // BTYPE 10: dynamic Huffman
  w.write(litCount - 257, 5);
  w.write(distCount - 1, 5);
  w.write(clCount - 4, 4);
  for (let k = 0; k < clCount; k++) w.write(clLen[ORDER[k]], 3);
  for (const t of tokens) {
    w.writeCode(cl.codes[t.sym], clLen[t.sym]);
    if (t.extraBits > 0) w.write(t.extra, t.extraBits);
  }
  writeOps(w, parse, lit.codes, litLen, dist.codes, distLen);
  w.writeCode(lit.codes[256], litLen[256]); // end of block
  return w.finish();
}

function encodeFixed(parse) {
  const lit = canonicalCodes(FIXED_LIT_LEN);
  const dist = canonicalCodes(FIXED_DIST_LEN);
  const w = makeBitWriter();
  w.write(1, 1); // BFINAL
  w.write(1, 2); // BTYPE 01: fixed Huffman
  writeOps(w, parse, lit.codes, FIXED_LIT_LEN, dist.codes, FIXED_DIST_LEN);
  w.writeCode(lit.codes[256], FIXED_LIT_LEN[256]); // end of block
  return w.finish();
}

// The optimal-parse deflater: one LZ77 search, then two shortest-path
// passes (first with fixed-Huffman costs, then with the tables the first
// pass's frequencies build), and the parse encoded both ways, keeping the
// smaller. Returns raw DEFLATE bytes, or null when the input is empty.
function optimalDeflate(data) {
  if (data.length === 0) return null;
  const matches = findMatches(data);
  const first = shortestParse(data, matches, FIXED_LIT_LEN, FIXED_DIST_LEN);
  if (first.distFreq.every((v) => v === 0)) first.distFreq[0] = 1;
  const litLen1 = buildLengths(first.litFreq, 15);
  const distLen1 = buildLengths(first.distFreq, 15);
  const second = shortestParse(data, matches, litLen1, distLen1);
  if (second.distFreq.every((v) => v === 0)) second.distFreq[0] = 1;
  const litLen2 = buildLengths(second.litFreq, 15);
  const distLen2 = buildLengths(second.distFreq, 15);
  const dynamic = encodeDynamic(second, litLen2, distLen2);
  const fixed = encodeFixed(second);
  return dynamic.length <= fixed.length ? dynamic : fixed;
}

// ---------------------------------------------------------------------------
// One image: pick the smallest PNG among the colour forms. Forms are ranked
// by zlib level 6 on their best filtered data (minimum-sum per row, plus each
// fixed filter for the whole image); the best two then get zlib level 9
// (default and filtered strategies), and the best form also gets the
// optimal-parse deflater. The winner is the smallest whole PNG file.
// ---------------------------------------------------------------------------
function pngSizeFor(form, zlibStream) {
  let size = 8 + 25 + 12 + zlibStream.length + 12; // signature, IHDR, IDAT, IEND
  if (form.plte !== null) size += 12 + form.plte.length;
  if (form.trns !== null) size += 12 + form.trns.length;
  return size;
}

function buildPng(form, width, height, zlibStream) {
  const chunks = [chunkBytes('IHDR', ihdrBytes(width, height, form.colourType))];
  if (form.plte !== null) chunks.push(chunkBytes('PLTE', form.plte));
  if (form.trns !== null) chunks.push(chunkBytes('tRNS', form.trns));
  chunks.push(chunkBytes('IDAT', zlibStream));
  chunks.push(chunkBytes('IEND', new Uint8Array(0)));
  return assemblePng(chunks);
}

function compressImage(rgba, width, height) {
  const pixelCount = width * height;
  const analysis = analyzeImage(rgba, pixelCount);
  const forms = candidateForms(rgba, width, height, analysis);
  const ranked = [];
  for (const form of forms) {
    // Best filtered data for this form: the minimum-sum choice, and each
    // fixed filter for the whole image, whichever zlib level 6 likes best.
    let bestRaw = null;
    let bestZ6 = Infinity;
    const raws = [filterFormMinSum(form, width, height)];
    for (let t = 0; t < 5; t++) raws.push(filterFormFixed(form, width, height, t));
    for (const raw of raws) {
      const z6 = deflateSync(raw, { level: 6 });
      if (z6.length < bestZ6) {
        bestZ6 = z6.length;
        bestRaw = raw;
      }
    }
    ranked.push({ form, raw: bestRaw, z6len: bestZ6 });
  }
  ranked.sort((a, b) => a.z6len - b.z6len);
  let bestPng = null;
  let bestSize = Infinity;
  const consider = (form, zlibStream) => {
    const size = pngSizeFor(form, zlibStream);
    if (size < bestSize) {
      bestSize = size;
      bestPng = buildPng(form, width, height, zlibStream);
    }
  };
  const contenders = ranked.slice(0, 2);
  for (const c of contenders) {
    consider(c.form, deflateSync(c.raw, { level: 9 }));
    consider(c.form, deflateSync(c.raw, { level: 9, strategy: 1 }));
  }
  const top = ranked[0];
  const optimal = optimalDeflate(top.raw);
  if (optimal !== null) consider(top.form, zlibWrap(optimal, top.raw));
  return bestPng;
}

// ---------------------------------------------------------------------------
// Driver: every instance directory under the input holds image.png; the
// answer is written as image.png under the same id in the output.
// ---------------------------------------------------------------------------
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const decoded = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const png = compressImage(decoded.rgba, decoded.width, decoded.height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
