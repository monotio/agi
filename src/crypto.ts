/**
 * Zero-dependency pure-TypeScript SHA-256 implementation (FIPS 180-4).
 * Runs synchronously across browser, Web Worker, and Node with no platform globals.
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(n: number, x: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

/** Compute the SHA-256 hex digest of a byte array synchronously. */
export function sha256Hex(bytes: Uint8Array): string {
  const len = bytes.length;
  // Padding: length in bytes + 1 byte (0x80) + padding zeroes + 8 bytes (64-bit bit length)
  const paddedLen = ((len + 9 + 63) >>> 6) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[len] = 0x80;

  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  const bitLen = len * 8;
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + (i << 2), false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(7, w[i - 15]!) ^ rotr(18, w[i - 15]!) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(17, w[i - 2]!) ^ rotr(19, w[i - 2]!) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const s1 = rotr(6, e) ^ rotr(11, e) ^ rotr(25, e);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + K[i]! + w[i]!) >>> 0;
      const s0 = rotr(2, a) ^ rotr(13, a) ^ rotr(22, a);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const hexWord = (n: number) => n.toString(16).padStart(8, "0");
  return `${hexWord(h0)}${hexWord(h1)}${hexWord(h2)}${hexWord(h3)}${hexWord(h4)}${hexWord(h5)}${hexWord(h6)}${hexWord(h7)}`;
}

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_REVERSE = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE64_CHARS.length; i++) BASE64_REVERSE[BASE64_CHARS.charCodeAt(i)] = i;

/** Standard padded RFC 4648 base64 without platform globals, including subarray views. */
export function bytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  let chunk = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const bits = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    chunk +=
      BASE64_CHARS[(bits >>> 18) & 63]! +
      BASE64_CHARS[(bits >>> 12) & 63]! +
      (i + 1 < bytes.length ? BASE64_CHARS[(bits >>> 6) & 63]! : "=") +
      (i + 2 < bytes.length ? BASE64_CHARS[bits & 63]! : "=");
    if (chunk.length >= 32768) {
      chunks.push(chunk);
      chunk = "";
    }
  }
  chunks.push(chunk);
  return chunks.join("");
}

/** Decode base64 without platform globals, matching HTML forgiving-base64 (`atob`) rules. */
export function base64ToBytes(text: string): Uint8Array {
  const compact = text.replace(/[\t\n\f\r ]+/g, "");
  const clean = compact.length % 4 === 0 ? compact.replace(/={1,2}$/, "") : compact;
  if (clean.length % 4 === 1) throw new Error("Invalid base64.");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let at = 0;
  for (let i = 0; i < clean.length; i += 4) {
    let bits = 0;
    let count = 0;
    for (let j = 0; j < 4 && i + j < clean.length; j++) {
      const code = clean.charCodeAt(i + j);
      const digit = code < 128 ? BASE64_REVERSE[code]! : -1;
      if (digit < 0) throw new Error("Invalid base64.");
      bits = (bits << 6) | digit;
      count++;
    }
    bits <<= (4 - count) * 6;
    out[at++] = (bits >>> 16) & 0xff;
    if (count > 2) out[at++] = (bits >>> 8) & 0xff;
    if (count > 3) out[at++] = bits & 0xff;
  }
  return out;
}
