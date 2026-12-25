/** LOGIC of a complete set of project documents as text, in that project's own words. */
import { disassembleLogic } from "../logic/disassembler.ts";
import { buildWordsTok, parseWordsTok } from "../logic/words.ts";
import type { AgiProfile } from "../runtime/profile.ts";
import type { ProjectContent } from "./projectContent.ts";
import { readWordsDocument } from "./projectDocuments.ts";
import { compileProjectLogic } from "./projectLogic.ts";

type Documents = Readonly<Record<string, ProjectContent>>;

export function projectDictionary(documents: Documents): ReadonlyMap<string, number> {
  const words = documents["words"];
  return new Map(
    words
      ? parseWordsTok(
          typeof words === "string" ? buildWordsTok(readWordsDocument(words)) : words,
        ).map(({ word, id }) => [word, id])
      : [],
  );
}

/**
 * Reads any LOGIC of these documents as text. The words come from the same
 * documents, so a caller cannot leave them out: a said() word number above 255
 * only becomes source again as its word.
 */
export function projectLogicReader(documents: Documents, profile: AgiProfile) {
  let words: ReadonlyMap<string, number> | undefined;
  function dictionary(): ReadonlyMap<string, number> {
    if (words) return words;
    try {
      words = projectDictionary(documents);
    } catch {
      // Damaged WORDS leave the word numbers readable.
      words = new Map();
    }
    return words;
  }
  function text(key: string): string | undefined {
    const content = documents[key];
    return content instanceof Uint8Array
      ? disassembleLogic(content, { profile, dictionary: dictionary() })
      : content;
  }
  return {
    dictionary,
    text,
    /** The build of an untouched LOGIC's text, when that gives back exactly the bytes. */
    exact(key: string, bindings: Parameters<typeof compileProjectLogic>[1]["bindings"] = {}) {
      const bytes = documents[key];
      if (!(bytes instanceof Uint8Array)) return undefined;
      try {
        const build = compileProjectLogic(text(key)!, {
          profile,
          dictionary: dictionary(),
          bindings,
          sourceMap: true,
        });
        const { payload } = build.assembly;
        const same =
          payload.length === bytes.length && payload.every((byte, i) => byte === bytes[i]);
        return same ? build : undefined;
      } catch {
        return undefined;
      }
    },
  };
}
