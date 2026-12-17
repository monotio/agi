import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deflateSync, inflateSync } from "node:zlib";
import { encodePngPaletteRgb, encodePngPaletteRgbDeflated } from "../src/picture/png.ts";
import { PROVIDER_IMAGE_BYTES } from "../src/agent/toolTransport.ts";
import { decodePng } from "../scripts/png.ts";

interface ParsedPng {
  chunks: Map<string, Uint8Array>;
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function parsePng(png: Uint8Array): ParsedPng {
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);
  const chunks = new Map<string, Uint8Array>();
  let offset = 8;
  while (offset < png.length) {
    const view = new DataView(png.buffer, png.byteOffset + offset);
    const length = view.getUint32(0);
    const type = String.fromCharCode(...png.subarray(offset + 4, offset + 8));
    const data = png.subarray(offset + 8, offset + 8 + length);
    assert.equal(
      view.getUint32(8 + length),
      crc32(png.subarray(offset + 4, offset + 8 + length)),
      `${type} CRC`,
    );
    chunks.set(type, data);
    offset += 12 + length;
  }
  const header = new DataView(chunks.get("IHDR")!.buffer, chunks.get("IHDR")!.byteOffset);
  return {
    chunks,
    width: header.getUint32(0),
    height: header.getUint32(4),
    bitDepth: header.getUint8(8),
    colorType: header.getUint8(9),
  };
}

function reconstruct(parsed: ParsedPng): Uint8Array {
  const palette = parsed.chunks.get("PLTE")!;
  const raw = new Uint8Array(inflateSync(parsed.chunks.get("IDAT")!));
  const rgb = new Uint8Array(parsed.width * parsed.height * 3);
  for (let y = 0; y < parsed.height; y++) {
    const row = y * (parsed.width + 1);
    assert.equal(raw[row], 0, `row ${y} filter`);
    for (let x = 0; x < parsed.width; x++) {
      const index = raw[row + x + 1]!;
      rgb.set(palette.subarray(index * 3, index * 3 + 3), (y * parsed.width + x) * 3);
    }
  }
  return rgb;
}

describe("indexed palette PNG encoder", () => {
  it("stores first-seen palette colors and exact 8-bit pixel indexes", () => {
    const rgb = Uint8Array.of(255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 0, 0);
    const parsed = parsePng(encodePngPaletteRgb(2, 2, rgb));
    assert.deepEqual([...parsed.chunks.keys()], ["IHDR", "PLTE", "IDAT", "IEND"]);
    assert.deepEqual(
      [parsed.width, parsed.height, parsed.bitDepth, parsed.colorType],
      [2, 2, 8, 3],
    );
    assert.deepEqual([...parsed.chunks.get("PLTE")!], [255, 0, 0, 0, 255, 0, 0, 0, 255]);
    assert.deepEqual(
      [...new Uint8Array(inflateSync(parsed.chunks.get("IDAT")!))],
      [0, 0, 1, 0, 2, 0],
    );
    assert.deepEqual(reconstruct(parsed), rgb);
  });

  it("wraps the host's zlib stream of the same scanlines when a deflate is supplied", async () => {
    const rgb = Uint8Array.of(255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 0, 0);
    const seen: number[][] = [];
    const png = await encodePngPaletteRgbDeflated(2, 2, rgb, (raw) => {
      seen.push([...raw]);
      return Promise.resolve(new Uint8Array(deflateSync(raw, { level: 9 })));
    });
    assert.deepEqual(seen, [[0, 0, 1, 0, 2, 0]]);
    const parsed = parsePng(png);
    assert.deepEqual(
      parsed.chunks.get("IDAT"),
      new Uint8Array(deflateSync(Uint8Array.of(0, 0, 1, 0, 2, 0), { level: 9 })),
    );
    assert.deepEqual(reconstruct(parsed), rgb);
  });

  it("rejects invalid dimensions, lengths and images with more than 256 colors", () => {
    assert.throws(() => encodePngPaletteRgb(0, 1, new Uint8Array()), /bad dimensions/);
    assert.throws(
      () => encodePngPaletteRgb(2, 2, new Uint8Array(11)),
      /expected 12 RGB bytes, got 11/,
    );
    const tooMany = new Uint8Array(257 * 3);
    for (let color = 0; color < 257; color++) {
      tooMany[color * 3] = color & 255;
      tooMany[color * 3 + 1] = color >> 8;
    }
    assert.throws(() => encodePngPaletteRgb(257, 1, tooMany), /more than 256 colors/i);
  });

  it("keeps an 800x400 graph below transport limits with exact pixel reconstruction", () => {
    const width = 800;
    const height = 400;
    const colors = [
      [15, 20, 30],
      [30, 120, 220],
      [240, 245, 250],
      [255, 180, 20],
      [220, 60, 70],
      [80, 190, 120],
      [125, 90, 200],
      [90, 100, 115],
      [255, 255, 255],
    ] as const;
    const rgb = new Uint8Array(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const color = colors[(Math.floor(x / 80) + Math.floor(y / 40)) % colors.length]!;
        rgb.set(color, (y * width + x) * 3);
      }
    }
    const png = encodePngPaletteRgb(width, height, rgb);
    assert.ok(
      png.length <= PROVIDER_IMAGE_BYTES,
      `${png.length} byte indexed graph exceeds the provider limit`,
    );
    assert.ok(
      png.length < 20_000,
      `expected deflated 800x400 indexed graph under 20 KB, got ${png.length} bytes`,
    );
    assert.deepEqual(reconstruct(parsePng(png)), rgb);
  });

  it("compresses a 968x608 9-frame EGA sheet well below 40 KB with exact lossless roundtrip", () => {
    const width = 968;
    const height = 608;
    const ega = [
      [0, 0, 0],
      [0, 0, 170],
      [0, 170, 0],
      [0, 170, 170],
      [170, 0, 0],
      [170, 0, 170],
      [170, 85, 0],
      [170, 170, 170],
      [85, 85, 85],
      [85, 85, 255],
      [85, 255, 85],
      [85, 255, 255],
      [255, 85, 85],
      [255, 85, 255],
      [255, 255, 85],
      [255, 255, 255],
    ] as const;
    const rgb = new Uint8Array(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        // Simulated 3x3 grid of EGA room frames with sky, horizon, floor and moving actor blocks.
        const tileCol = Math.floor(x / 324);
        const tileRow = Math.floor(y / 204);
        const lx = x - tileCol * 324;
        const ly = y - tileRow * 204;
        let colour = 0;
        if (lx < 320 && ly >= 8 && ly < 176) {
          const py = ly - 8;
          const actorX = 80 + (tileRow * 3 + tileCol) * 14;
          if (lx >= actorX && lx < actorX + 16 && py >= 90 && py < 126) colour = 14;
          else if (py < 60) colour = 9;
          else if (py < 70) colour = 6;
          else colour = (lx >> 3) % 7 === 0 && py > 130 ? 7 : 2;
        }
        rgb.set(ega[colour]!, (y * width + x) * 3);
      }
    }
    const png = encodePngPaletteRgb(width, height, rgb);
    assert.ok(
      png.length < 40_000,
      `expected compressed 968x608 EGA contact sheet under 40 KB, got ${png.length} bytes`,
    );
    assert.deepEqual(reconstruct(parsePng(png)), rgb);
  });

  it("decodes indexed PNG tRNS alpha and rejects oversize palettes or out-of-range indices", () => {
    const chunk = (type: string, data: Uint8Array): Uint8Array => {
      const out = new Uint8Array(12 + data.length);
      const view = new DataView(out.buffer);
      view.setUint32(0, data.length);
      for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
      out.set(data, 8);
      view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
      return out;
    };
    const buildIndexed = (
      width: number,
      height: number,
      plte: Uint8Array,
      rawScanlines: Uint8Array,
      trns?: Uint8Array,
    ): Uint8Array => {
      const ihdr = new Uint8Array(13);
      const view = new DataView(ihdr.buffer);
      view.setUint32(0, width);
      view.setUint32(4, height);
      ihdr[8] = 8;
      ihdr[9] = 3;
      const parts = [
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]),
        chunk("IHDR", ihdr),
        chunk("PLTE", plte),
        ...(trns ? [chunk("tRNS", trns)] : []),
        chunk("IDAT", new Uint8Array(deflateSync(rawScanlines))),
        chunk("IEND", new Uint8Array(0)),
      ];
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.length;
      }
      return out;
    };

    const withTrns = buildIndexed(
      3,
      1,
      Uint8Array.of(255, 0, 0, 0, 255, 0, 0, 0, 255),
      Uint8Array.of(0, 0, 1, 2),
      Uint8Array.of(0, 128),
    );
    const decoded = decodePng(withTrns);
    assert.deepEqual(
      [...decoded.rgba],
      [255, 0, 0, 0, 0, 255, 0, 128, 0, 0, 255, 255],
      "tRNS maps alpha per palette index and defaults trailing entries to 255",
    );

    const outOfRange = buildIndexed(1, 1, Uint8Array.of(255, 0, 0, 0, 255, 0), Uint8Array.of(0, 5));
    assert.throws(() => decodePng(outOfRange), /outside 0\.\.1/i);

    const oversizedPlte = buildIndexed(1, 1, new Uint8Array(257 * 3), Uint8Array.of(0, 0));
    assert.throws(() => decodePng(oversizedPlte), /PLTE/i);
  });
});
