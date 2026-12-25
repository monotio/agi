/**
 * The source files download: the playable game with a `src` folder of text beside it, the
 * layout AGI Studio's own template has. One `logicN.txt` per LOGIC, `globals.txt` with the
 * names the LOGICs share, and plain lists of the words, objects and room names. The game
 * files stay the truth: a LOGIC gets its text only where that text compiles to its bytes, by
 * today's compiler or as releases before 1.3.5 compiled a rule that repeats a test.
 * This is a way out for other tools and for git, not a saved format; nothing reads it back.
 */
import { expandProjectLogic } from "../../../src/authoring/projectLogic.ts";
import { sameProjectContent } from "../../../src/authoring/projectContent.ts";
import {
  readBindingsDocument,
  untypedLogicBindings,
} from "../../../src/authoring/projectDocuments.ts";
import { readInventoryObjects } from "../../../src/authoring/inventory.ts";
import { openContainer } from "../../../src/container/container.ts";
import { assembleLogic } from "../../../src/logic/assembler.ts";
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

const INCLUDE = '#include "globals.txt"\n\n';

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
  const dictionary = new Map(words.map(({ word, id }) => [word, id]));

  // The built-in names are this editor's own, so the ones the LOGIC uses are defined too.
  const used = new Set(
    Object.entries(documents).flatMap(([key, source]) =>
      key.startsWith("logic:") && typeof source === "string"
        ? scanLogicTokens(source).map((token) => token.text)
        : [],
    ),
  );
  // A name for a room or resource the game does not have is a note to the creator, unless the
  // LOGIC already uses it. Names of what is there stay, used or not: they explain the numbers.
  const bindings = Object.fromEntries(
    Object.entries(readBindingsDocument(String(documents["bindings"]))).filter(
      ([name, { kind, num, logic }]) => {
        const resource = kind === "message" ? `logic:${logic}` : `${kind}:${num}`;
        return (
          used.has(name) ||
          !/^(logic|picture|view|sound):/.test(resource) ||
          documents[resource] !== undefined
        );
      },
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
  const shared = expandProjectLogic("", names).prelude;

  /** A file is read as another tool reads it: the names it includes or lists are all it has. */
  const compiles = (payload: Uint8Array, file: string, included = ""): boolean =>
    [false, true].some((repeatTests) => {
      try {
        const { payload: made } = assembleLogic(included + file, {
          profile,
          dictionary,
          repeatTests,
        });
        return sameProjectContent(made, payload);
      } catch {
        return false;
      }
    });
  function logicText(num: number): string | undefined {
    const payload = container.getResource("logic", num);
    if (!payload) return undefined;
    const source = documents[`logic:${num}`];
    if (typeof source === "string") {
      if (compiles(payload, source, shared)) return `${shared && INCLUDE}${source}`;
      // A LOGIC that defines a shared name itself, or was compiled by released 1.2 with every
      // name as a bare number, keeps its own list.
      for (const own of [names, { ...names, ...untypedLogicBindings(bindings) }]) {
        const { prelude } = expandProjectLogic(source, own);
        const text = prelude ? `${prelude}\n${source}` : source;
        if (compiles(payload, text)) return text;
      }
    } else {
      const text = `// Decompiled from the game files.\n${disassembleLogic(payload, { profile, dictionary })}`;
      if (compiles(payload, text)) return text;
    }
    throw new Error(`LOGIC ${num} has no text that gives its bytes.`);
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
