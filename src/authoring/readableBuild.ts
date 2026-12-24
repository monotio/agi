/** Source for the debugger in a game whose LOGICs nobody has written as text yet. */
import { openContainer } from "../container/container.ts";
import { PROFILES } from "../runtime/profile.ts";
import type { captureProjectBuild } from "./projectBuild.ts";
import { compileProjectLogic } from "./projectLogic.ts";
import { projectLogicReader } from "./projectLogicText.ts";

type CapturedBuild = ReturnType<typeof captureProjectBuild>;
type CapturedLogic = CapturedBuild["logics"][number];

/**
 * The same build, where an untouched LOGIC also has the text its editor shows. A LOGIC is
 * read when someone asks for it, and keeps its bytes only when that text compiles to
 * exactly them. Its identity stays the captured one.
 */
export function readableBuild(build: CapturedBuild): CapturedBuild {
  const profile = PROFILES[build.identity.profileId];
  let files: ReadonlyMap<string, Uint8Array> | undefined;
  function read({ num }: CapturedLogic): Partial<CapturedLogic> {
    files ??= build.files();
    const payload = openContainer(files, { profile }).getResource("logic", num);
    const words = files.get("WORDS.TOK");
    if (!payload) return {};
    const reader = projectLogicReader(
      { [`logic:${num}`]: payload, ...(words ? { words } : {}) },
      profile,
    );
    try {
      const authored = reader.text(`logic:${num}`)!;
      const { assembly, expansion } = compileProjectLogic(authored, {
        profile,
        dictionary: reader.dictionary(),
        bindings: {},
        sourceMap: true,
      });
      if (
        assembly.payload.length !== payload.length ||
        assembly.payload.some((byte, index) => byte !== payload[index])
      )
        return {};
      return {
        authored,
        authoredStart: expansion.authoredStart,
        ...(assembly.sourceMap ? { sourceMap: assembly.sourceMap } : {}),
      };
    } catch {
      // Its bytes still run and stop; the debugger names the byte.
      return {};
    }
  }
  function readable(logic: CapturedLogic): CapturedLogic {
    let text: Partial<CapturedLogic> | undefined;
    const source = () => (text ??= read(logic));
    return {
      num: logic.num,
      payloadHash: logic.payloadHash,
      get authored() {
        return source().authored;
      },
      get authoredStart() {
        return source().authoredStart;
      },
      get sourceMap() {
        return source().sourceMap;
      },
    } as CapturedLogic;
  }
  return {
    ...build,
    logics: build.logics.map((logic) => (logic.authored === undefined ? readable(logic) : logic)),
  };
}
