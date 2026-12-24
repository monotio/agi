import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgentSessionState } from "../src/agent/agentState.ts";
import { LOGIC_RECIPES } from "../src/agent/authoringGuide.ts";
import { runGameTests } from "../src/agent/gameTestsRunner.ts";
import { GAME_TESTS_FORMAT } from "../src/agent/gameTestFormat.ts";
import { buildObjectFile } from "../src/authoring/inventory.ts";
import { createStarterProject } from "../src/authoring/starterProject.ts";
import { openContainer } from "../src/container/container.ts";
import { assembleLogic } from "../src/logic/assembler.ts";
import { buildWordsTok } from "../src/logic/words.ts";
import { PROFILES } from "../src/runtime/profile.ts";

/**
 * docs/logic-cookbook.md promises that a recipe works when a creator pastes it
 * at the end of a room and gives it the words and objects it asks for. Each one
 * is played that way here, in the second room of a Starter game.
 */

const starter = createStarterProject("starter");

/** What Rooms + and Place hero write. */
const room = (picture: number) => `if (isset(new_room)) {
  assignn(v32, ${picture});
  load.pic(v32);
  draw.pic(v32);
  show.pic();
  accept.input();
  animate.obj(o0);
  load.view(0);
  set.view(o0, 0);
  position(o0, 76, 140);
  draw(o0);
  player.control();
}
`;

interface Play {
  /** Rooms of the key, the apple and the lantern: 2 is this room, 255 the player, 0 nowhere. */
  readonly objects?: readonly number[];
  /** LOGIC 0 lines the recipe asks for. */
  readonly boot?: string;
  /** The recipe is the room's whole LOGIC. */
  readonly whole?: true;
  /** The room to come from. */
  readonly from?: number;
  /** Extra LOGIC that shows what the recipe did. */
  readonly after?: string;
  /** The floor's Priority: 2 is a Trigger. */
  readonly floor?: number;
  readonly steps: readonly Record<string, unknown>[];
  readonly expect: Record<string, unknown>;
}

const type = (command: string) => [{ action: "command", command }, { action: "enter" }];
const wait = (ticks: number) => ({ action: "wait", ticks });
const walkRight = (ticks: number) => ({ action: "move", direction: 3, ticks });

const PLAYS: Record<string, readonly Play[]> = {
  "Pick up an object": [
    { steps: type("get key"), expect: { printed: "You take the key.", carriedItems: [0] } },
    { objects: [255], steps: type("get key"), expect: { printed: "You already have the key." } },
    { objects: [3], steps: type("get key"), expect: { printed: "You see no key here." } },
  ],
  "Show an object until the player takes it": [
    { steps: [wait(5)], expect: { object: { num: 1, view: 1, active: true } } },
    {
      steps: type("get key"),
      expect: { carriedItems: [0], object: { num: 1, active: false } },
    },
    { objects: [3], steps: type("get key"), expect: { printed: "You see no key here." } },
  ],
  "Open a door with a key": [
    { steps: type("open door"), expect: { room: 2, printed: "The door is locked." } },
    { objects: [255], steps: type("open door"), expect: { room: 3 } },
  ],
  "Answer only when the hero stands close": [
    { steps: type("knock"), expect: { printed: "Walk up to the door first." } },
    {
      steps: [{ action: "walkTo", x: 25, y: 105 }, ...type("knock")],
      expect: { printed: "Nobody answers." },
    },
  ],
  "Let something happen only once, and score it": [
    {
      boot: "assignn(max_score, 10);",
      steps: [...type("shake tree"), ...type("shake tree")],
      expect: { score: 5, printed: "nothing left to drop", text: "Score:5 of 10" },
    },
  ],
  "Trade one object for another": [
    {
      objects: [0, 255, 0],
      steps: type("give apple"),
      expect: { carriedItems: [2], printed: "hands you a lantern" },
    },
    { objects: [0, 0, 0], steps: type("give apple"), expect: { printed: "You have no apple." } },
  ],
  "Say something different each time": [
    {
      steps: type("talk parrot"),
      expect: { vars: [{ id: 41, min: 1, max: 3 }], printed: "s" },
    },
  ],
  "Leave by the edge of the screen": [
    { steps: [walkRight(80)], expect: { room: 3 } },
    {
      steps: [walkRight(80), ...type("look")],
      expect: { room: 2, object: { num: 0, x0: 145, x1: 145 } },
    },
  ],
  "Stand still when the hero stops": [4, 5, 6].map((ticks) => ({
    after: "current.cel(o0, v60);",
    steps: [wait(ticks)],
    expect: { vars: [{ id: 60, value: 0 }] },
  })),
  "End the game at a dangerous place": [
    {
      floor: 2,
      steps: [{ action: "enter" }],
      expect: { printed: "The old bridge breaks", text: "You have died." },
    },
  ],
  "Wait, then do something": [
    { steps: [...type("light fuse"), wait(45)], expect: { vars: [{ id: 40, min: 1 }] } },
    { steps: [...type("light fuse"), wait(49)], expect: { printed: "BOOM!" } },
  ],
  "Walk the hero in a scene": [
    {
      steps: [{ action: "command", command: "follow path" }, wait(44)],
      expect: {
        printed: "The path ends here.",
        object: { num: 0, x0: 120, x1: 120, y0: 150, y1: 150 },
      },
    },
  ],
  "Tell a story on a black screen": [
    {
      whole: true,
      from: 3,
      steps: [{ action: "command", command: "look" }, wait(35)],
      expect: { room: 2, text: "drifts toward an uncharted star." },
    },
    {
      whole: true,
      from: 3,
      steps: [{ action: "command", command: "look" }, wait(5), { action: "key", key: 32 }],
      expect: { room: 3 },
    },
  ],
  "Point at things with a cursor": [
    {
      whole: true,
      boot: "set.key(13, 0, 20);",
      steps: [walkRight(25), { action: "key", key: 13 }],
      expect: { printed: "The chest creaks open.", flags: [{ id: 42, value: true }] },
    },
  ],
};

function play(code: string, scene: Play): string {
  const container = openContainer(new Map(starter.files()), { profile: PROFILES["2.936"] });
  const words = new Map(starter.sources.words);
  for (const [word] of code.matchAll(/(?<=said\([^)]*")[a-z]+(?=")/g))
    if (!words.has(word)) words.set(word, 500 + words.size);
  const state = createAgentSessionState(container, "2.936", words);
  state.wordsPayload = buildWordsTok([...words].map(([word, id]) => ({ word, id })));
  const objects = ["key", "apple", "lantern"];
  state.objectPayload = buildObjectFile(
    objects.map((name, index) => ({ name, startingRoom: scene.objects?.[index] ?? 2 })),
  );
  const logic = (num: number, source: string) => {
    const built = assembleLogic(source, { dictionary: words, profile: PROFILES["2.936"] });
    container.putResource("logic", num, built.payload);
  };
  const hero = container.getResource("view", 0)!;
  container.putResource("view", 1, hero);
  container.putResource("view", 5, hero);
  // f2 chooses a Priority and f8 fills from the hero's feet.
  const floor = scene.floor === undefined ? [] : [0xf2, scene.floor, 0xf8, 76, 140];
  container.putResource("picture", 2, Uint8Array.of(...floor, 0xff));
  container.putResource("picture", 3, Uint8Array.of(0xff));
  const boot = starter.sources.logics
    .get(0)!
    .replace("set(f200);", `set(f200);${scene.boot ?? ""}`);
  logic(0, boot.replace("assignn(current_room, 1);", "assignn(current_room, 2);"));
  // Room 2 is the one the recipe is in here, so its way out leads to Room 3.
  const recipe = code.replace(/(?<=new\.room\(|prev_room, )2/g, "3");
  logic(2, `${scene.whole ? "" : room(2)}${recipe}\n${scene.after ?? ""}`);
  logic(3, `${room(3)}if (said("look")) { new.room(2); }`);
  state.testsPayload = new TextEncoder().encode(
    JSON.stringify({
      format: GAME_TESTS_FORMAT,
      tests: [{ name: "recipe", room: scene.from ?? 2, steps: scene.steps, expect: scene.expect }],
    }),
  );
  const result = runGameTests(state, null);
  return result.success ? "" : `${result.error}\n${JSON.stringify(result.details)}`.slice(0, 900);
}

for (const recipe of LOGIC_RECIPES)
  test(`cookbook recipe plays: ${recipe.title}`, () => {
    const scenes = PLAYS[recipe.title];
    assert.ok(scenes, "every recipe is played");
    for (const scene of scenes) assert.equal(play(recipe.code, scene), "");
  });

test("recipes keep to their own flags and variables, so one game can use them all", () => {
  const owner = new Map<string, string>();
  for (const { title, code } of LOGIC_RECIPES)
    for (const [slot] of code.matchAll(/\b[fv]\d+\b/g)) {
      assert.equal(owner.get(slot) ?? title, title, slot);
      owner.set(slot, title);
    }
});
