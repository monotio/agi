/** A made-up game in the packed v3 layout, as large as a test asks for. */
import { assembleLogic } from "../src/logic/assembler.ts";
import { toggleMessageEncryption } from "../src/logic/resource.ts";
import { buildWordsTok } from "../src/logic/words.ts";
import { RESOURCE_KINDS, type ResourceKind } from "../src/types.ts";
import { buildView } from "../src/view/view.ts";

export const PACKED_PROFILE = "3.002.149";

/** The dictionary packing of v3 volumes: 9 to 11 bit codes, 256 resets and 257 ends. */
export function packDictionary(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  let position = 0;
  const put = (code: number, width: number): void => {
    for (let bit = 0; bit < width; bit++, position++)
      out[position >> 3] = (out[position >> 3] ?? 0) | (((code >> bit) & 1) << (position & 7));
  };
  let codes = new Map<string, number>();
  let width = 9;
  // The reader adds an entry for every code after the first since a reset.
  let read = 0x102;
  let first = true;
  const emit = (code: number): void => {
    put(code, width);
    if (!first && (++read === 0x200 || read === 0x400)) width++;
    first = false;
  };
  put(0x100, 9);
  let run = "";
  const codeOf = (text: string): number =>
    text.length === 1 ? text.charCodeAt(0) : codes.get(text)!;
  for (const byte of bytes) {
    const longer = run + String.fromCharCode(byte);
    if (longer.length === 1 || codes.has(longer)) {
      run = longer;
      continue;
    }
    emit(codeOf(run));
    if (read === 0x7ff) {
      put(0x100, width);
      codes = new Map();
      width = 9;
      read = 0x102;
      first = true;
    } else codes.set(longer, 0x102 + codes.size);
    run = String.fromCharCode(byte);
  }
  if (run) emit(codeOf(run));
  put(0x101, width);
  return Uint8Array.from(out);
}

export interface PackedGameSize {
  readonly logics: number;
  readonly pictures: number;
  readonly views: number;
  /** Lines in every LOGIC, and rows in every cel. */
  readonly lines: number;
}

export function createPackedGame({ logics, pictures, views, lines }: PackedGameSize) {
  // Word numbers above 255, as in most large games.
  const words = Array.from({ length: 400 }, (_, n) => ({
    word: `w${String.fromCharCode(97 + (n % 26), 97 + Math.floor(n / 26))}`,
    id: 200 + n,
  }));
  const dictionary = new Map(words.map(({ word, id }) => [word, id]));
  const resources: Partial<Record<ResourceKind, Uint8Array[]>> = {
    logic: Array.from({ length: logics }, (_, num) => {
      const body = Array.from({ length: lines }, (_, n) => {
        const word = words[(num * 7 + n) % words.length]!.word;
        return `if (said("${word}") && !isset(f${40 + (n % 200)})) {\n  set(f${40 + (n % 200)});\n  print("LOGIC ${num} answers ${word} on line ${n}.");\n}`;
      });
      const draw = `if (isset(f5)) {\n  v30 = ${num % pictures};\n  load.pic(v30);\n  draw.pic(v30);\n  load.view(${num % views});\n  set.view(o1, ${num % views});\n  show.pic();\n}`;
      return toggleMessageEncryption(
        assembleLogic([draw, ...body, `new.room(${(num + 1) % logics});`, "return;"].join("\n"), {
          dictionary,
        }).payload,
      );
    }),
    picture: Array.from({ length: pictures }, (_, num) =>
      Uint8Array.from([
        0xf0,
        num & 15,
        ...Array.from({ length: lines * 12 }, (_, n) => [
          0xf6,
          (n * 7 + num) % 160,
          n % 168,
        ]).flat(),
        0xff,
      ]),
    ),
    view: Array.from({ length: views }, (_, num) =>
      buildView({
        loops: Array.from({ length: 2 }, (_, loop) => ({
          cels: Array.from({ length: 4 }, (_, cel) => ({
            width: 20,
            height: lines,
            transparentColor: 0,
            pixels: Uint8Array.from(
              { length: 20 * lines },
              (_, at) => (at * (cel + 3) + num + loop) % 7,
            ),
          })),
        })),
      }),
    ),
  };
  const volumes: number[][] = [[]];
  const directories = RESOURCE_KINDS.map((kind) => {
    const directory = new Uint8Array(768).fill(255);
    (resources[kind] ?? []).forEach((payload, num) => {
      const packed = packDictionary(payload);
      if (volumes.at(-1)!.length + packed.length + 7 > 0xfffff) volumes.push([]);
      const volume = volumes.length - 1;
      const offset = volumes[volume]!.length;
      directory.set([(volume << 4) | (offset >> 16), (offset >> 8) & 255, offset & 255], num * 3);
      for (const byte of [
        0x12,
        0x34,
        volume,
        payload.length & 255,
        payload.length >> 8,
        packed.length & 255,
        packed.length >> 8,
        ...packed,
      ])
        volumes[volume]!.push(byte);
    });
    return directory;
  });
  return new Map<string, Uint8Array>([
    [
      "BIGDIR",
      Uint8Array.from([
        ...directories.flatMap((_, n) => [(8 + n * 768) & 255, (8 + n * 768) >> 8]),
        ...directories.flatMap((directory) => [...directory]),
      ]),
    ],
    ...volumes.map((bytes, n) => [`BIGVOL.${n}`, Uint8Array.from(bytes)] as const),
    ["WORDS.TOK", buildWordsTok(words)],
  ]);
}
