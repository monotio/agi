/**
 * Minimal PNG encoder for the engine core: zero dependencies, no `node:*`,
 * no browser APIs. Runs in the browser, a Web Worker and Node.
 *
 * The agent's picture, view and frame tools return rendered rooms and contact
 * sheets as PNG image blocks, so the encoder lives in `src/` next to the
 * renderer rather than in `scripts/`. IDAT streams are compressed synchronously
 * with pure-TS LZ77 + RFC 1951 fixed-Huffman DEFLATE wrapped in an RFC 1950
 * zlib container, falling back to stored blocks only if compression does not
 * shrink the payload.
 */

import { EGA_TABLE } from "../runtime/colourTables.ts";

/** The authentic 16-colour EGA palette, RGB (the shared table in colourTables.ts). */
export const EGA_RGB: readonly (readonly [number, number, number])[] = EGA_TABLE;

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Adler-32 over the uncompressed data, as the zlib trailer requires. */
export function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]!) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** Max payload of one stored deflate block (LEN is u16). */
const STORED_BLOCK_MAX = 0xffff;

/** zlib stream (CMF/FLG + stored deflate blocks + Adler-32) over `raw`. */
export function zlibStored(raw: Uint8Array): Uint8Array {
  const blocks = Math.max(1, Math.ceil(raw.length / STORED_BLOCK_MAX));
  const out = new Uint8Array(2 + blocks * 5 + raw.length + 4);
  let p = 0;
  out[p++] = 0x78; // CM=8 (deflate), CINFO=7 (32K window)
  out[p++] = 0x01; // FCHECK so (0x78<<8|0x01) % 31 === 0, no preset dict, level 0
  for (let i = 0; i < blocks; i++) {
    const start = i * STORED_BLOCK_MAX;
    const len = Math.min(STORED_BLOCK_MAX, raw.length - start);
    out[p++] = i === blocks - 1 ? 1 : 0; // BFINAL, BTYPE=00 (stored)
    out[p++] = len & 0xff;
    out[p++] = (len >> 8) & 0xff;
    out[p++] = ~len & 0xff;
    out[p++] = (~len >> 8) & 0xff;
    out.set(raw.subarray(start, start + len), p);
    p += len;
  }
  const sum = adler32(raw);
  out[p] = (sum >>> 24) & 0xff;
  out[p + 1] = (sum >>> 16) & 0xff;
  out[p + 2] = (sum >>> 8) & 0xff;
  out[p + 3] = sum & 0xff;
  return out;
}

function reverseBits(code: number, bits: number): number {
  let out = 0;
  for (let i = 0; i < bits; i++) out = (out << 1) | ((code >>> i) & 1);
  return out;
}

// RFC 1951 §3.2.6 fixed literal/length Huffman codes (bit-reversed for LSB-first writing).
const LIT_LEN_CODE = new Uint16Array(288);
const LIT_LEN_BITS = new Uint8Array(288);
for (let i = 0; i <= 143; i++) {
  LIT_LEN_CODE[i] = reverseBits(0x30 + i, 8);
  LIT_LEN_BITS[i] = 8;
}
for (let i = 144; i <= 255; i++) {
  LIT_LEN_CODE[i] = reverseBits(0x190 + (i - 144), 9);
  LIT_LEN_BITS[i] = 9;
}
for (let i = 256; i <= 279; i++) {
  LIT_LEN_CODE[i] = reverseBits(i - 256, 7);
  LIT_LEN_BITS[i] = 7;
}
for (let i = 280; i <= 287; i++) {
  LIT_LEN_CODE[i] = reverseBits(0xc0 + (i - 280), 8);
  LIT_LEN_BITS[i] = 8;
}

const DIST_CODE = new Uint8Array(30);
for (let i = 0; i < 30; i++) DIST_CODE[i] = reverseBits(i, 5);

const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const LEN_SYM = new Uint16Array(259);
const LEN_EX_BITS = new Uint8Array(259);
const LEN_EX_VAL = new Uint8Array(259);
for (let i = 0; i < LEN_BASE.length; i++) {
  const base = LEN_BASE[i]!;
  const extra = LEN_EXTRA[i]!;
  const max = i === LEN_BASE.length - 1 ? 258 : LEN_BASE[i + 1]! - 1;
  for (let len = base; len <= max; len++) {
    LEN_SYM[len] = 257 + i;
    LEN_EX_BITS[len] = extra;
    LEN_EX_VAL[len] = len - base;
  }
}

const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];

function distCodeIndex(dist: number): number {
  if (dist <= 4) return dist - 1;
  const n = dist - 1;
  const msb = 31 - Math.clz32(n);
  return (msb << 1) | ((n >>> (msb - 1)) & 1);
}

const DEFLATE_WINDOW = 32_768;
const DEFLATE_WINDOW_MASK = DEFLATE_WINDOW - 1;
const DEFLATE_HASH_SIZE = 32_768;
const DEFLATE_HASH_MASK = DEFLATE_HASH_SIZE - 1;
const DEFLATE_MAX_CHAIN = 48;
const DEFLATE_GOOD_MATCH = 64;
const DEFLATE_MAX_MATCH = 258;

/**
 * Deterministic pure-TS zlib DEFLATE stream (RFC 1950 header + RFC 1951
 * LZ77 fixed-Huffman block + Adler-32 trailer). Falls back to stored blocks
 * if fixed-Huffman output is not strictly smaller.
 */
export function zlibDeflate(raw: Uint8Array): Uint8Array {
  const storedLength =
    2 + Math.max(1, Math.ceil(raw.length / STORED_BLOCK_MAX)) * 5 + raw.length + 4;
  if (raw.length < 3) return zlibStored(raw);

  let buf = new Uint8Array(Math.max(64, (raw.length >> 2) + 32));
  let outLen = 0;
  const ensure = (extra: number): void => {
    if (outLen + extra <= buf.length) return;
    let nextLen = buf.length * 2;
    while (nextLen < outLen + extra) nextLen *= 2;
    const grown = new Uint8Array(nextLen);
    grown.set(buf.subarray(0, outLen));
    buf = grown;
  };

  buf[outLen++] = 0x78; // CM=8 (deflate), CINFO=7 (32K window)
  buf[outLen++] = 0x9c; // FLEVEL=2 (default), FCHECK so (0x78<<8|0x9c) % 31 === 0

  let bitBuf = 0;
  let bitCount = 0;
  const writeBits = (value: number, bits: number): void => {
    bitBuf |= value << bitCount;
    bitCount += bits;
    if (bitCount >= 8) {
      ensure(4);
      while (bitCount >= 8) {
        buf[outLen++] = bitBuf & 0xff;
        bitBuf >>>= 8;
        bitCount -= 8;
      }
    }
  };

  // BFINAL=1 (bit 0), BTYPE=01 fixed Huffman (bits 1..2).
  writeBits(0b011, 3);

  const head = new Int32Array(DEFLATE_HASH_SIZE).fill(-1);
  const prev = new Int32Array(DEFLATE_WINDOW).fill(-1);
  const len = raw.length;
  const hash3 = (i: number): number =>
    (Math.imul((raw[i]! << 16) | (raw[i + 1]! << 8) | raw[i + 2]!, 2654435761) >>> 17) &
    DEFLATE_HASH_MASK;

  let pos = 0;
  while (pos < len) {
    let bestLen = 0;
    let bestDist = 0;
    if (pos + 2 < len) {
      const h = hash3(pos);
      let candidate = head[h]!;
      prev[pos & DEFLATE_WINDOW_MASK] = candidate;
      head[h] = pos;

      const maxLen = Math.min(DEFLATE_MAX_MATCH, len - pos);
      const b0 = raw[pos]!;
      const b1 = raw[pos + 1]!;
      const b2 = raw[pos + 2]!;
      let chain = DEFLATE_MAX_CHAIN;
      while (candidate >= 0 && pos - candidate <= DEFLATE_WINDOW && chain-- > 0) {
        if (
          (bestLen < 3 || raw[candidate + bestLen] === raw[pos + bestLen]) &&
          raw[candidate] === b0 &&
          raw[candidate + 1] === b1 &&
          raw[candidate + 2] === b2
        ) {
          let matchLen = 3;
          while (matchLen < maxLen && raw[candidate + matchLen] === raw[pos + matchLen]) {
            matchLen++;
          }
          if (matchLen > bestLen) {
            bestLen = matchLen;
            bestDist = pos - candidate;
            if (bestLen >= maxLen || bestLen >= DEFLATE_GOOD_MATCH) break;
          }
        }
        const next = prev[candidate & DEFLATE_WINDOW_MASK]!;
        if (next >= candidate) break;
        candidate = next;
      }
    }

    if (bestLen >= 3) {
      const sym = LEN_SYM[bestLen]!;
      writeBits(LIT_LEN_CODE[sym]!, LIT_LEN_BITS[sym]!);
      const lenExBits = LEN_EX_BITS[bestLen]!;
      if (lenExBits > 0) writeBits(LEN_EX_VAL[bestLen]!, lenExBits);

      const dIdx = distCodeIndex(bestDist);
      writeBits(DIST_CODE[dIdx]!, 5);
      const distExBits = DIST_EXTRA[dIdx]!;
      if (distExBits > 0) writeBits(bestDist - DIST_BASE[dIdx]!, distExBits);

      const end = Math.min(pos + bestLen, len - 2);
      for (let p = pos + 1; p < end; p++) {
        const h = hash3(p);
        prev[p & DEFLATE_WINDOW_MASK] = head[h]!;
        head[h] = p;
      }
      pos += bestLen;
    } else {
      const byte = raw[pos]!;
      writeBits(LIT_LEN_CODE[byte]!, LIT_LEN_BITS[byte]!);
      pos++;
    }
  }

  // End-of-block symbol (256).
  writeBits(LIT_LEN_CODE[256]!, LIT_LEN_BITS[256]!);
  if (bitCount > 0) {
    ensure(1);
    buf[outLen++] = bitBuf & 0xff;
  }

  if (outLen + 4 >= storedLength) return zlibStored(raw);

  ensure(4);
  const sum = adler32(raw);
  buf[outLen++] = (sum >>> 24) & 0xff;
  buf[outLen++] = (sum >>> 16) & 0xff;
  buf[outLen++] = (sum >>> 8) & 0xff;
  buf[outLen++] = sum & 0xff;
  return buf.subarray(0, outLen);
}

export function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** Encode 8-bit RGB pixels (row-major, 3 bytes per pixel) as a PNG file. */
export function encodePngRgb(width: number, height: number, rgb: Uint8Array): Uint8Array {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new RangeError(`png: bad dimensions ${width}x${height}`);
  }
  const stride = width * 3;
  if (rgb.length !== stride * height) {
    throw new RangeError(`png: expected ${stride * height} RGB bytes, got ${rgb.length}`);
  }
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter type: none
    raw.set(rgb.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour RGB
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlibDeflate(raw)),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const png = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    png.set(p, off);
    off += p.length;
  }
  return png;
}

/** An indexed image's palette and scanlines, or null when the image has more than 256 colors. */
function tryIndexedScanlines(
  width: number,
  height: number,
  rgb: Uint8Array,
): { palette: Uint8Array; raw: Uint8Array } | null {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new RangeError(`png: bad dimensions ${width}x${height}`);
  }
  const expectedLength = width * height * 3;
  if (rgb.length !== expectedLength) {
    throw new RangeError(`png: expected ${expectedLength} RGB bytes, got ${rgb.length}`);
  }

  const paletteByColor = new Map<number, number>();
  const palette: number[] = [];
  const indexes = new Uint8Array(width * height);
  for (let pixel = 0; pixel < indexes.length; pixel++) {
    const offset = pixel * 3;
    const key = (rgb[offset]! << 16) | (rgb[offset + 1]! << 8) | rgb[offset + 2]!;
    let index = paletteByColor.get(key);
    if (index === undefined) {
      index = paletteByColor.size;
      if (index === 256) return null;
      paletteByColor.set(key, index);
      palette.push(rgb[offset]!, rgb[offset + 1]!, rgb[offset + 2]!);
    }
    indexes[pixel] = index;
  }

  const raw = new Uint8Array((width + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width + 1);
    raw[row] = 0;
    raw.set(indexes.subarray(y * width, (y + 1) * width), row + 1);
  }
  return { palette: Uint8Array.from(palette), raw };
}

/** An indexed image's palette and its PNG scanlines (filter byte 0, then indices), ready to deflate. */
function indexedScanlines(
  width: number,
  height: number,
  rgb: Uint8Array,
): { palette: Uint8Array; raw: Uint8Array } {
  const result = tryIndexedScanlines(width, height, rgb);
  if (!result) throw new RangeError("png: image contains more than 256 colors");
  return result;
}

/** The indexed PNG file around a palette and a zlib stream of its scanlines. */
function indexedPng(width: number, height: number, palette: Uint8Array, zlib: Uint8Array) {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 3; // indexed color
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("PLTE", palette),
    pngChunk("IDAT", zlib),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const png = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    png.set(part, offset);
    offset += part.length;
  }
  return png;
}

/** Encode RGB pixels losslessly as a compressed 8-bit indexed PNG when they use at most 256 colors. */
export function encodePngPaletteRgb(width: number, height: number, rgb: Uint8Array): Uint8Array {
  const { palette, raw } = indexedScanlines(width, height, rgb);
  return indexedPng(width, height, palette, zlibDeflate(raw));
}

/**
 * Encode RGB pixels losslessly as a compressed 8-bit indexed PNG when they use
 * at most 256 colors, falling back to compressed 24-bit RGB otherwise.
 */
export function encodePngAutoRgb(width: number, height: number, rgb: Uint8Array): Uint8Array {
  const indexed = tryIndexedScanlines(width, height, rgb);
  if (indexed) return indexedPng(width, height, indexed.palette, zlibDeflate(indexed.raw));
  return encodePngRgb(width, height, rgb);
}

/**
 * Encode a 1-bit grayscale PNG (`colorType = 0`, MSB-first):
 * `bits` holds one byte per pixel (0 = black, non-zero = white).
 */
export function encodePngGrayscale1(width: number, height: number, bits: Uint8Array): Uint8Array {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new RangeError(`png: bad dimensions ${width}x${height}`);
  }
  if (bits.length !== width * height) {
    throw new RangeError(`png: expected ${width * height} binary pixels, got ${bits.length}`);
  }
  const rowBytes = Math.ceil(width / 8);
  const raw = new Uint8Array((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    const outRow = y * (rowBytes + 1);
    raw[outRow] = 0; // filter type: none
    const srcRow = y * width;
    for (let x = 0; x < width; x++) {
      if (bits[srcRow + x]! !== 0) {
        raw[outRow + 1 + (x >> 3)]! |= 1 << (7 - (x & 7));
      }
    }
  }
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 1; // bit depth: 1-bit
  ihdr[9] = 0; // colour type: grayscale
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlibDeflate(raw)),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const png = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    png.set(p, off);
    off += p.length;
  }
  return png;
}

/**
 * `encodePngPaletteRgb`, compressed: `deflate` turns the scanlines into a
 * zlib stream (RFC 1950, as IDAT requires). The host supplies it, e.g. the
 * browser's CompressionStream("deflate"), so the core stays platform-free.
 */
export async function encodePngPaletteRgbDeflated(
  width: number,
  height: number,
  rgb: Uint8Array,
  deflate: (raw: Uint8Array) => Promise<Uint8Array>,
): Promise<Uint8Array> {
  const { palette, raw } = indexedScanlines(width, height, rgb);
  return indexedPng(width, height, palette, await deflate(raw));
}

export interface SurfacePngOptions {
  /** Integer nearest-neighbour scale, both axes. Default 2. */
  scale?: number;
  /** Map a nibble to RGB; default EGA. */
  palette?: readonly (readonly [number, number, number])[];
}

/**
 * Encode a nibble surface (one byte per logical pixel, values 0..15) as a
 * nearest-neighbour upscaled indexed PNG using the EGA palette.
 */
export function surfaceToPng(
  nibbles: Uint8Array,
  width: number,
  height: number,
  opts?: SurfacePngOptions,
): Uint8Array {
  const scale = Math.max(1, Math.floor(opts?.scale ?? 2));
  const palette = opts?.palette ?? EGA_RGB;
  const w = width * scale;
  const h = height * scale;
  const rgb = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    const srcRow = ((y / scale) | 0) * width;
    for (let x = 0; x < w; x++) {
      const entry = palette[nibbles[srcRow + ((x / scale) | 0)]! & 0x0f]!;
      const o = (y * w + x) * 3;
      rgb[o] = entry[0];
      rgb[o + 1] = entry[1];
      rgb[o + 2] = entry[2];
    }
  }
  return encodePngPaletteRgb(w, h, rgb);
}
