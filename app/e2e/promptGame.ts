import { buildZip } from "../src/archive/zip.ts";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildWordsTok } from "../../src/logic/words.ts";

/** A one-room game where "look" asks for a number: its position cannot be saved until the answer. */
export function promptGame(): Buffer {
  const game = createContainer();
  game.putResource("picture", 1, Uint8Array.of(0xf0, 1, 0xf8, 0, 0, 0xff));
  const dictionary = new Map([["look", 1]]);
  game.putResource(
    "logic",
    0,
    assembleLogic("if(!isset(f200)){set(f200);new.room(1);}call(1);return;", {
      dictionary,
    }).payload,
  );
  game.putResource(
    "logic",
    1,
    assembleLogic(
      "if(isset(f5)){assignn(v50,1);load.pic(v50);draw.pic(v50);show.pic();accept.input();}" +
        'if(said("look")){get.num("Pick a number",v60);}return;',
      { dictionary },
    ).payload,
  );
  return Buffer.from(
    buildZip(
      [...game.files]
        .map(([name, data]) => ({ name, data }))
        .concat([{ name: "WORDS.TOK", data: buildWordsTok([{ word: "look", id: 1 }]) }]),
    ),
  );
}
