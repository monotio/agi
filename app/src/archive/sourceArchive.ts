/**
 * The source files download: the playable game with a `src` folder of text beside it, the
 * layout AGI Studio's own template has. One `logicN.txt` per LOGIC, `globals.txt` with the
 * names every LOGIC includes, and plain lists of the words, objects and room names. The game
 * files stay the truth: a LOGIC gets its text only where that text compiles to its bytes.
 * This is a way out for other tools and for git, not a saved format; nothing reads it back.
 */
import { compileProjectLogic, expandProjectLogic } from "../../../src/authoring/projectLogic.ts";
import { sameProjectContent } from "../../../src/authoring/projectContent.ts";
import {
  readBindingsDocument,
  untypedLogicBindings,
} from "../../../src/authoring/projectDocuments.ts";
import { readInventoryObjects } from "../../../src/authoring/inventory.ts";
import { openContainer } from "../../../src/container/container.ts";
import { disassembleLogic } from "../../../src/logic/disassembler.ts";
import { numberedLabel, numberedSlot } from "../../../src/logic/numberedLabels.ts";
import { scanLogicTokens } from "../../../src/logic/syntax.ts";
import { systemBindingInfos, systemBindings } from "../../../src/logic/systemNames.ts";
import { parseWordsTok } from "../../../src/logic/words.ts";
import { PROFILES } from "../../../src/runtime/profile.ts";
import type { CachedGameData } from "../project/gameTypes.ts";
import { inspectEditableProject } from "../project/projectWorkspaceSource.ts";
import { projectLabelContext } from "../shell/projectLabelContext.ts";
import { finishArchive } from "./projectArchive.ts";
import { gameEntries } from "./projectArchiveShared.ts";

type Bindings = Parameters<typeof expandProjectLogic>[1];

export function buildSourceZip(data: CachedGameData): {
  zip: Uint8Array<ArrayBuffer>;
  /** What the download says about parts that have no text. */
  notes: string[];
} {
  const { documents, profileId } = inspectEditableProject(data);
  const profile = PROFILES[profileId];
  const container = openContainer(new Map(Object.entries(data.files)), { profile });
  const unread: string[] = [];
  function read<T>(part: string, from: () => T): T | undefined {
    try {
      return from();
    } catch {
      unread.push(part);
      return undefined;
    }
  }

  const words = read("WORDS.TOK", () => parseWordsTok(data.files["WORDS.TOK"]!)) ?? [];
  const objects = read("OBJECT", () => readInventoryObjects(data.files["OBJECT"], profile)) ?? [];
  const { rooms = [] } = projectLabelContext(documents, profile);
  const bindings = readBindingsDocument(String(documents["bindings"]));
  const dictionary = new Map(words.map(({ word, id }) => [word, id]));

  // The built-in names are this editor's own, so the ones the LOGIC uses are defined too.
  const used = new Set(
    Object.entries(documents).flatMap(([key, source]) =>
      key.startsWith("logic:") && typeof source === "string"
        ? scanLogicTokens(source).map((token) => token.text)
        : [],
    ),
  );
  const available = systemBindings(bindings);
  const builtins = systemBindingInfos().filter(
    ({ name }) => used.has(name) && Object.hasOwn(available, name),
  );
  const names: Bindings = {
    ...Object.fromEntries(builtins.map(({ name, kind, num }) => [name, { kind, num }])),
    ...bindings,
  };
  const include = Object.keys(names).length ? '#include "globals.txt"\n\n' : "";

  const compiles = (payload: Uint8Array, source: string, known: Bindings): boolean => {
    try {
      const { assembly } = compileProjectLogic(source, { profile, dictionary, bindings: known });
      return sameProjectContent(assembly.payload, payload);
    } catch {
      return false;
    }
  };
  function logicText(num: number): string | undefined {
    const payload = container.getResource("logic", num);
    if (!payload) return undefined;
    const source = documents[`logic:${num}`];
    if (typeof source === "string") {
      if (compiles(payload, source, names)) return include + source;
      // Released 1.2 compiled every name as a bare number, so such a LOGIC keeps its own list.
      const numbers = { ...names, ...untypedLogicBindings(bindings) };
      return `${expandProjectLogic(source, numbers).prelude}\n${source}`;
    }
    const text = `// Decompiled from the game files.\n${disassembleLogic(payload, { profile, dictionary })}`;
    if (!compiles(payload, text, {})) throw new Error(`LOGIC ${num} does not decompile.`);
    return text;
  }

  const entries = gameEntries(data);
  const add = (name: string, lines: readonly string[]): void => {
    if (lines.length) entries.push({ name: `src/${name}.txt`, data: `${lines.join("\n")}\n` });
  };
  for (let num = 0; num < 256; num++) {
    const text = read(`LOGIC ${num}`, () => logicText(num));
    if (text !== undefined) entries.push({ name: `src/logic${num}.txt`, data: text });
  }
  add(
    "globals",
    Object.entries(names).map(([name, binding]) => {
      const define = expandProjectLogic("", { [name]: binding }).prelude.trimEnd();
      return `${define} // ${numberedSlot(binding.kind!, binding.num)}`;
    }),
  );
  const meanings = { words: [...dictionary] };
  add(
    "words",
    [...new Set(dictionary.values())]
      .sort((a, b) => a - b)
      .map((id) => `${id}: ${numberedLabel("word", id, meanings)}`),
  );
  add(
    "objects",
    objects.map(({ name, startingRoom }, num) => `${num}: ${name} (room ${startingRoom})`),
  );
  // A planned room nobody has built is a note to the creator, so only the game's own rooms count.
  add(
    "rooms",
    rooms
      .filter(({ room, title }) => title && title !== `Room ${room}` && documents[`logic:${room}`])
      .map(({ room, title }) => `${room}: ${title}`),
  );

  const more = unread.length > 5 ? ` and ${unread.length - 5} more` : "";
  return {
    zip: finishArchive(entries),
    notes: unread.length
      ? [
          `No text could be made for ${unread.slice(0, 5).join(", ")}${more}. The game files in the ZIP are unchanged.`,
        ]
      : [],
  };
}
