/**
 * Pure-TypeScript PNG mask inspector for Gemini Nano Banana 3 hard mask edits.
 *
 * Verifies synchronously — in browser and Node, with zero dependencies — that
 * a binary PNG mask's decoded pixels contain at least one editable white pixel
 * (luminance > 127), as Google's hard-mask contract requires. Supports both
 * stored and deflated (fixed/dynamic Huffman) zlib IDAT streams across standard
 * and Adam7-interlaced PNG color types and filter modes.
 */

const PNG_IHDR = 0x49484452;
const PNG_PLTE = 0x504c5445;
const PNG_IDAT = 0x49444154;
const PNG_IEND = 0x49454e44;

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];

interface HuffmanTable {
  readonly counts: Int32Array;
  readonly symbols: Int32Array;
  readonly maxBits: number;
}

function buildHuffman(lengths: Uint8Array, count: number): HuffmanTable {
  const counts = new Int32Array(16);
  let maxBits = 0;
  for (let i = 0; i < count; i++) {
    const len = lengths[i]!;
    if (len > 15) throw new RangeError("Invalid Huffman bit length.");
    if (len > 0) {
      counts[len] = counts[len]! + 1;
      if (len > maxBits) maxBits = len;
    }
  }
  const offsets = new Int32Array(16);
  let total = 0;
  for (let bits = 1; bits <= 15; bits++) {
    offsets[bits] = total;
    total += counts[bits]!;
  }
  const symbols = new Int32Array(total);
  for (let sym = 0; sym < count; sym++) {
    const len = lengths[sym]!;
    if (len > 0) {
      const idx = offsets[len]!;
      symbols[idx] = sym;
      offsets[len] = idx + 1;
    }
  }
  return { counts, symbols, maxBits };
}

const FIXED_LIT_LEN = (() => {
  const lengths = new Uint8Array(288);
  lengths.fill(8, 0, 144);
  lengths.fill(9, 144, 256);
  lengths.fill(7, 256, 280);
  lengths.fill(8, 280, 288);
  return buildHuffman(lengths, 288);
})();

const FIXED_DIST = (() => {
  const lengths = new Uint8Array(32);
  lengths.fill(5);
  return buildHuffman(lengths, 32);
})();

/** Bounded RFC 1950 zlib inflate into a buffer of exact `expectedBytes`. */
function inflateZlib(zlib: Uint8Array, expectedBytes: number): Uint8Array {
  if (zlib.length < 6) throw new RangeError("Truncated zlib stream.");
  const cmf = zlib[0]!;
  const flg = zlib[1]!;
  if ((cmf & 0x0f) !== 8 || ((cmf << 8) | flg) % 31 !== 0 || (flg & 0x20) !== 0)
    throw new RangeError("Unsupported zlib header.");

  const out = new Uint8Array(expectedBytes);
  let outPos = 0;
  let bytePos = 2;
  let bitBuf = 0;
  let bitCount = 0;

  const readBits = (n: number): number => {
    while (bitCount < n) {
      if (bytePos >= zlib.length) throw new RangeError("Truncated deflate stream.");
      bitBuf |= zlib[bytePos++]! << bitCount;
      bitCount += 8;
    }
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCount -= n;
    return val;
  };

  const decode = (table: HuffmanTable): number => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= table.maxBits; len++) {
      code |= readBits(1);
      const count = table.counts[len]!;
      if (code - count < first) return table.symbols[index + (code - first)]!;
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new RangeError("Invalid Huffman code.");
  };

  for (;;) {
    const bfinal = readBits(1);
    const btype = readBits(2);
    if (btype === 0) {
      // Align to next byte boundary for stored block.
      const drop = bitCount & 7;
      bitBuf >>>= drop;
      bitCount -= drop;
      const len = readBits(16);
      const nlen = readBits(16);
      if ((len ^ nlen) !== 0xffff) throw new RangeError("Corrupt stored deflate block.");
      if (outPos + len > expectedBytes) throw new RangeError("Deflate output exceeds image size.");
      if (bitCount === 0) {
        if (bytePos + len > zlib.length) throw new RangeError("Truncated stored deflate block.");
        out.set(zlib.subarray(bytePos, bytePos + len), outPos);
        bytePos += len;
        outPos += len;
      } else {
        for (let i = 0; i < len; i++) out[outPos++] = readBits(8);
      }
    } else if (btype === 1 || btype === 2) {
      let litTable: HuffmanTable;
      let distTable: HuffmanTable;
      if (btype === 1) {
        litTable = FIXED_LIT_LEN;
        distTable = FIXED_DIST;
      } else {
        const hlit = readBits(5) + 257;
        const hdist = readBits(5) + 1;
        const hclen = readBits(4) + 4;
        const clLengths = new Uint8Array(19);
        for (let i = 0; i < hclen; i++) clLengths[CL_ORDER[i]!] = readBits(3);
        const clTable = buildHuffman(clLengths, 19);
        const lengths = new Uint8Array(hlit + hdist);
        let idx = 0;
        while (idx < lengths.length) {
          const sym = decode(clTable);
          if (sym < 16) {
            lengths[idx++] = sym;
          } else if (sym === 16) {
            if (idx === 0) throw new RangeError("Invalid repeat code.");
            const repeat = 3 + readBits(2);
            const prev = lengths[idx - 1]!;
            if (idx + repeat > lengths.length) throw new RangeError("Code length overflow.");
            lengths.fill(prev, idx, idx + repeat);
            idx += repeat;
          } else if (sym === 17) {
            const repeat = 3 + readBits(3);
            if (idx + repeat > lengths.length) throw new RangeError("Code length overflow.");
            idx += repeat;
          } else if (sym === 18) {
            const repeat = 11 + readBits(7);
            if (idx + repeat > lengths.length) throw new RangeError("Code length overflow.");
            idx += repeat;
          } else {
            throw new RangeError("Invalid code length symbol.");
          }
        }
        litTable = buildHuffman(lengths.subarray(0, hlit), hlit);
        distTable = buildHuffman(lengths.subarray(hlit), hdist);
      }
      for (;;) {
        const sym = decode(litTable);
        if (sym < 256) {
          if (outPos >= expectedBytes) throw new RangeError("Deflate output exceeds image size.");
          out[outPos++] = sym;
        } else if (sym === 256) {
          break;
        } else if (sym <= 285) {
          const li = sym - 257;
          const length = LEN_BASE[li]! + readBits(LEN_EXTRA[li]!);
          const di = decode(distTable);
          if (di > 29) throw new RangeError("Invalid distance code.");
          const dist = DIST_BASE[di]! + readBits(DIST_EXTRA[di]!);
          if (dist > outPos || outPos + length > expectedBytes)
            throw new RangeError("Deflate back-reference out of range.");
          for (let i = 0; i < length; i++) out[outPos + i] = out[outPos - dist + i]!;
          outPos += length;
        } else {
          throw new RangeError("Invalid literal/length code.");
        }
      }
    } else {
      throw new RangeError("Invalid deflate block type.");
    }
    if (bfinal === 1) break;
  }
  if (outPos !== expectedBytes) throw new RangeError("Inflated PNG size mismatch.");
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function channelsOf(colorType: number): number {
  switch (colorType) {
    case 0:
    case 3:
      return 1;
    case 2:
      return 3;
    case 4:
      return 2;
    case 6:
      return 4;
    default:
      return 0;
  }
}

function rowHasEditablePixel(
  row: Uint8Array,
  width: number,
  colorType: number,
  sampleBits: number,
  palette: Uint8Array | null,
): boolean {
  if (colorType === 0) {
    if (sampleBits === 1) {
      for (let x = 0; x < width; x++) {
        if (((row[x >> 3]! >> (7 - (x & 7))) & 1) === 1) return true;
      }
      return false;
    }
    if (sampleBits === 2) {
      for (let x = 0; x < width; x++) {
        if (((row[x >> 2]! >> (6 - 2 * (x & 3))) & 3) >= 2) return true;
      }
      return false;
    }
    if (sampleBits === 4) {
      for (let x = 0; x < width; x++) {
        if (((row[x >> 1]! >> (4 - 4 * (x & 1))) & 15) >= 8) return true;
      }
      return false;
    }
    if (sampleBits === 8) {
      for (let x = 0; x < width; x++) if (row[x]! > 127) return true;
      return false;
    }
    if (sampleBits === 16) {
      for (let x = 0; x < width; x++) if (row[x * 2]! > 127) return true;
      return false;
    }
    return false;
  }
  if (colorType === 3) {
    if (!palette) return false;
    const isBright = (idx: number): boolean => {
      const off = idx * 3;
      if (off + 2 >= palette.length) return false;
      return (77 * palette[off]! + 150 * palette[off + 1]! + 29 * palette[off + 2]!) >>> 8 > 127;
    };
    if (sampleBits === 1) {
      for (let x = 0; x < width; x++)
        if (isBright((row[x >> 3]! >> (7 - (x & 7))) & 1)) return true;
      return false;
    }
    if (sampleBits === 2) {
      for (let x = 0; x < width; x++)
        if (isBright((row[x >> 2]! >> (6 - 2 * (x & 3))) & 3)) return true;
      return false;
    }
    if (sampleBits === 4) {
      for (let x = 0; x < width; x++)
        if (isBright((row[x >> 1]! >> (4 - 4 * (x & 1))) & 15)) return true;
      return false;
    }
    if (sampleBits === 8) {
      for (let x = 0; x < width; x++) if (isBright(row[x]!)) return true;
      return false;
    }
    return false;
  }
  if (colorType === 4) {
    const step = sampleBits === 16 ? 4 : 2;
    for (let x = 0; x < width; x++) if (row[x * step]! > 127) return true;
    return false;
  }
  if (colorType === 2 || colorType === 6) {
    const channels = colorType === 2 ? 3 : 4;
    const sampleBytes = sampleBits === 16 ? 2 : 1;
    const step = channels * sampleBytes;
    for (let x = 0; x < width; x++) {
      const o = x * step;
      const r = row[o]!;
      const g = row[o + sampleBytes]!;
      const b = row[o + sampleBytes * 2]!;
      if ((77 * r + 150 * g + 29 * b) >>> 8 > 127) return true;
    }
    return false;
  }
  return false;
}

export type PngMaskCheck =
  | { readonly ok: true; readonly hasWhitePixel: boolean }
  | { readonly ok: false; readonly message: string };

const ADAM7_X0 = [0, 4, 0, 2, 0, 1, 0];
const ADAM7_DX = [8, 8, 4, 4, 2, 2, 1];
const ADAM7_Y0 = [0, 0, 4, 0, 2, 0, 1];
const ADAM7_DY = [8, 8, 8, 4, 4, 2, 2];

/**
 * Inspect a validated PNG mask's decoded scanlines to confirm at least one
 * editable pixel has luminance > 127. Supports standard (interlace 0) and
 * Adam7-interlaced (interlace 1) PNGs. Returns `{ ok: false }` if the PNG
 * header or IDAT zlib stream is unreadable.
 */
export function inspectBinaryPngMask(bytes: Uint8Array): PngMaskCheck {
  if (bytes.length < 33) return { ok: false, message: "The mask PNG is truncated." };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8, false) !== 13 || view.getUint32(12, false) !== PNG_IHDR)
    return { ok: false, message: "The mask PNG header is malformed." };
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  const sampleBits = bytes[24]!;
  const colorType = bytes[25]!;
  const compression = bytes[26]!;
  const filter = bytes[27]!;
  const interlace = bytes[28]!;
  const channels = channelsOf(colorType);
  if (channels === 0 || compression !== 0 || filter !== 0 || ![1, 2, 4, 8, 16].includes(sampleBits))
    return { ok: false, message: "The mask PNG format is unsupported." };
  if (interlace !== 0 && interlace !== 1)
    return { ok: false, message: "The mask PNG interlace mode is unsupported." };

  let palette: Uint8Array | null = null;
  const idatSlices: Uint8Array[] = [];
  let idatTotal = 0;
  let pos = 33;
  while (pos < bytes.length) {
    if (pos + 12 > bytes.length) return { ok: false, message: "The mask PNG is truncated." };
    const len = view.getUint32(pos, false);
    const type = view.getUint32(pos + 4, false);
    const dataStart = pos + 8;
    const next = dataStart + len + 4;
    if (next > bytes.length) return { ok: false, message: "The mask PNG is truncated." };
    if (type === PNG_PLTE) {
      palette = bytes.subarray(dataStart, dataStart + len);
    } else if (type === PNG_IDAT) {
      idatSlices.push(bytes.subarray(dataStart, dataStart + len));
      idatTotal += len;
    } else if (type === PNG_IEND) {
      break;
    }
    pos = next;
  }
  if (idatTotal === 0) return { ok: false, message: "The mask PNG has no image data." };

  const zlib = new Uint8Array(idatTotal);
  let off = 0;
  for (const slice of idatSlices) {
    zlib.set(slice, off);
    off += slice.length;
  }

  const passes: { readonly w: number; readonly h: number; readonly stride: number }[] = [];
  if (interlace === 0) {
    passes.push({ w: width, h: height, stride: Math.ceil((width * channels * sampleBits) / 8) });
  } else {
    for (let p = 0; p < 7; p++) {
      const x0 = ADAM7_X0[p]!;
      const y0 = ADAM7_Y0[p]!;
      if (width <= x0 || height <= y0) continue;
      const pw = Math.ceil((width - x0) / ADAM7_DX[p]!);
      const ph = Math.ceil((height - y0) / ADAM7_DY[p]!);
      passes.push({ w: pw, h: ph, stride: Math.ceil((pw * channels * sampleBits) / 8) });
    }
  }
  const expectedBytes = passes.reduce((sum, pass) => sum + (pass.stride + 1) * pass.h, 0);
  const bpp = Math.max(1, Math.ceil((channels * sampleBits) / 8));
  let raw: Uint8Array;
  try {
    raw = inflateZlib(zlib, expectedBytes);
  } catch {
    return { ok: false, message: "The mask PNG stream could not be decoded." };
  }

  let passOffset = 0;
  for (const pass of passes) {
    let prev = new Uint8Array(pass.stride);
    let cur = new Uint8Array(pass.stride);
    for (let y = 0; y < pass.h; y++) {
      const rowStart = passOffset + y * (pass.stride + 1);
      const mode = raw[rowStart]!;
      if (mode > 4) return { ok: false, message: "The mask PNG uses an unknown filter mode." };
      for (let i = 0; i < pass.stride; i++) {
        const x = raw[rowStart + 1 + i]!;
        const left = i >= bpp ? cur[i - bpp]! : 0;
        const up = prev[i]!;
        const upLeft = i >= bpp ? prev[i - bpp]! : 0;
        if (mode === 0) cur[i] = x;
        else if (mode === 1) cur[i] = (x + left) & 0xff;
        else if (mode === 2) cur[i] = (x + up) & 0xff;
        else if (mode === 3) cur[i] = (x + ((left + up) >>> 1)) & 0xff;
        else cur[i] = (x + paeth(left, up, upLeft)) & 0xff;
      }
      if (rowHasEditablePixel(cur, pass.w, colorType, sampleBits, palette)) {
        return { ok: true, hasWhitePixel: true };
      }
      const swap = prev;
      prev = cur;
      cur = swap;
    }
    passOffset += (pass.stride + 1) * pass.h;
  }
  return { ok: true, hasWhitePixel: false };
}
