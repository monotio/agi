import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inflateSync } from "node:zlib";
import { EGA_RGB, encodePngRgb, surfaceToPng, zlibDeflate } from "../src/picture/png.ts";

/** Independent bitwise CRC-32 (no lookup table) so the encoder's table is checked, not trusted. */
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function be32(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function parseChunks(png: Uint8Array): Map<string, Uint8Array> {
  assert.deepEqual([...png.subarray(0, 8)], SIGNATURE);
  let p = 8;
  const chunks = new Map<string, Uint8Array>();
  while (p < png.length) {
    const len = (png[p]! << 24) | (png[p + 1]! << 16) | (png[p + 2]! << 8) | png[p + 3]!;
    const type = String.fromCharCode(png[p + 4]!, png[p + 5]!, png[p + 6]!, png[p + 7]!);
    const data = png.subarray(p + 8, p + 8 + len);
    const crc =
      (png[p + 8 + len]! << 24) |
      (png[p + 9 + len]! << 16) |
      (png[p + 10 + len]! << 8) |
      png[p + 11 + len]!;
    assert.equal(crc >>> 0, crc32(png.subarray(p + 4, p + 8 + len)), `${type} chunk CRC`);
    chunks.set(type, data);
    p += 12 + len;
  }
  return chunks;
}

describe("png encoder (zero dependency, synchronous deflate)", () => {
  it("encodes a 1x1 RGB pixel with exact header, CRC and lossless zlib payload", () => {
    const png = encodePngRgb(1, 1, new Uint8Array([0xaa, 0x00, 0x00]));
    const chunks = parseChunks(png);
    assert.deepEqual([...chunks.keys()], ["IHDR", "IDAT", "IEND"]);
    assert.deepEqual(
      [...chunks.get("IHDR")!],
      [...be32(1), ...be32(1), 8, 2, 0, 0, 0],
      "1x1 8-bit RGB IHDR",
    );
    assert.deepEqual([...chunks.get("IEND")!], []);
    assert.deepEqual(
      [...new Uint8Array(inflateSync(chunks.get("IDAT")!))],
      [0x00, 0xaa, 0x00, 0x00],
    );
  });

  it("produces an IDAT stream a real inflater accepts, across large RGB buffers", () => {
    const width = 200;
    const height = 200;
    const rgb = new Uint8Array(width * height * 3);
    for (let i = 0; i < rgb.length; i++) rgb[i] = (i * 7) & 0xff;
    const png = encodePngRgb(width, height, rgb);
    const chunks = parseChunks(png);
    assert.deepEqual([...chunks.keys()], ["IHDR", "IDAT", "IEND"]);

    const inflated = new Uint8Array(inflateSync(Buffer.from(chunks.get("IDAT")!)));
    assert.equal(inflated.length, (width * 3 + 1) * height);
    for (let y = 0; y < height; y++) {
      assert.equal(inflated[y * (width * 3 + 1)], 0, `row ${y} filter byte`);
      assert.deepEqual(
        [...inflated.subarray(y * (width * 3 + 1) + 1, (y + 1) * (width * 3 + 1))],
        [...rgb.subarray(y * width * 3, (y + 1) * width * 3)],
        `row ${y} pixels`,
      );
    }
  });

  it("upscales a nibble surface nearest-neighbour through the EGA palette as an indexed PNG", () => {
    // 2x2 surface: colours 0 (black), 4 (dark red), 15 (white), 2 (green).
    const surface = new Uint8Array([0, 4, 15, 2]);
    const png = surfaceToPng(surface, 2, 2, { scale: 2 });
    const chunks = parseChunks(png);
    const ihdr = chunks.get("IHDR")!;
    const dims: [number, number] = [
      (ihdr[0]! << 24) | (ihdr[1]! << 16) | (ihdr[2]! << 8) | ihdr[3]!,
      (ihdr[4]! << 24) | (ihdr[5]! << 16) | (ihdr[6]! << 8) | ihdr[7]!,
    ];
    assert.deepEqual(dims, [4, 4]);
    assert.equal(ihdr[9], 3, "indexed color type");

    const palette = chunks.get("PLTE")!;
    const px = new Uint8Array(inflateSync(Buffer.from(chunks.get("IDAT")!)));
    const row = (y: number): number[] => {
      assert.equal(px[y * 5], 0, `row ${y} filter byte`);
      const out: number[] = [];
      for (let x = 0; x < 4; x++) {
        const index = px[y * 5 + 1 + x]! * 3;
        out.push(palette[index]!, palette[index + 1]!, palette[index + 2]!);
      }
      return out;
    };
    const c = (n: number): number[] => [...EGA_RGB[n]!];

    // Rows 0 and 1 are the top surface row doubled: 0 0 4 4.
    const top = [...c(0), ...c(0), ...c(4), ...c(4)];
    const bottom = [...c(15), ...c(15), ...c(2), ...c(2)];
    assert.deepEqual(row(0), top);
    assert.deepEqual(row(1), top);
    assert.deepEqual(row(2), bottom);
    assert.deepEqual(row(3), bottom);
  });

  it("roundtrips empty, tiny, long-run, max-distance and incompressible buffers through zlibDeflate", () => {
    const empty = new Uint8Array(0);
    assert.deepEqual(new Uint8Array(inflateSync(zlibDeflate(empty))), empty);

    const tiny = Uint8Array.of(42, 99);
    assert.deepEqual(new Uint8Array(inflateSync(zlibDeflate(tiny))), tiny);

    const longRun = new Uint8Array(4000).fill(7);
    const deflatedRun = zlibDeflate(longRun);
    assert.ok(
      deflatedRun.length < 100,
      `expected 4000-byte run < 100 bytes, got ${deflatedRun.length}`,
    );
    assert.deepEqual(new Uint8Array(inflateSync(deflatedRun)), longRun);

    // Distance right at the 32768-byte window boundary.
    const distant = new Uint8Array(40_000);
    let seed = 0x12345678;
    for (let i = 0; i < 32_768; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      distant[i] = seed >>> 24;
    }
    distant.set(distant.subarray(0, 2000), 32_768);
    assert.deepEqual(new Uint8Array(inflateSync(zlibDeflate(distant))), distant);

    // Incompressible pseudo-random bytes fall back cleanly without expanding past stored overhead.
    const noisy = distant.subarray(0, 5000);
    const deflatedNoisy = zlibDeflate(noisy);
    assert.ok(deflatedNoisy.length <= noisy.length + 11);
    assert.deepEqual(new Uint8Array(inflateSync(deflatedNoisy)), noisy);
  });

  it("rejects a pixel buffer that does not match the declared dimensions", () => {
    assert.throws(() => encodePngRgb(2, 2, new Uint8Array(11)), /expected 12 RGB bytes, got 11/);
    assert.throws(() => encodePngRgb(0, 1, new Uint8Array(0)), /bad dimensions/);
  });
});
