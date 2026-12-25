import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSound } from "../src/sound/sound.ts";
import { PROFILES } from "../src/runtime/profile.ts";
import { Engine, type EngineHost } from "../src/runtime/engine.ts";
import { starterGame } from "./guided-game.ts";

const ENTER = 0x0d;
const ARROW_DOWN = 0x5000;

class JourneyHost implements EngineHost {
  keys: number[] = [];
  lines: string[] = [];
  sounds: number[] = [];
  printed: string[] = [];
  waitKey(): number {
    return 0;
  }
  takeKeys(): number[] {
    return this.keys.splice(0);
  }
  takeInputLine(): string | null {
    return this.lines.shift() ?? null;
  }
  playSound(num: number): void {
    this.sounds.push(num);
  }
  print(text: string): void {
    this.printed.push(text);
  }
  displayAt(): void {}
  statusLine(): void {}
}

function rows(engine: Engine): string {
  const out: string[] = [];
  for (let r = 0; r < 25; r++) out.push(engine.textRow(r));
  return out.join("\n");
}

/**
 * The authored walkthrough: Starter seed, then nothing but the forms — hero
 * placed, a second room added, doors connected both ways, a custom command
 * answered, a sound bound to it — then played by the real interpreter.
 */
test("a novice's guided chain produces a playable two-room game", () => {
  const game = starterGame();

  // 1. Place the hero nearer the clearing's centre.
  game.add({ kind: "place-ego", room: 1, view: 0, x: 100, y: 130 });

  // 2. Add a second room with the same hero standing at (76,110).
  const added = game.add({ kind: "add-room", title: "Moonlit Hall" });
  assert.ok(added.affectedKeys.includes("logic:2"));
  assert.ok(added.affectedKeys.includes("picture:2"));
  game.add({ kind: "place-ego", room: 2, view: 0, x: 76, y: 110 });

  // 3. Doors in both directions; the hero comes in at (100,140), and back at (100,120).
  game.add({
    kind: "door",
    room: 1,
    destination: 2,
    ...{ x1: 70, y1: 150, x2: 120, y2: 167 },
    arrival: { x: 100, y: 140 },
  });
  game.add({
    kind: "door",
    room: 2,
    destination: 1,
    ...{ x1: 90, y1: 150, x2: 110, y2: 167 },
    arrival: { x: 100, y: 120 },
  });

  // 4. A personalized answer to "wave".
  game.add({ kind: "response", room: 1, command: "wave", response: "You wave at the trees." });

  // 5. The same command starts the seeded chime.
  game.add({ kind: "play-sound", room: 1, sound: 1, command: "wave" });
  const doneFlag = JSON.parse(game.text("bindings")).cue_done.num as number;

  const dictionary = game.words();
  assert.equal(dictionary.get("quit"), 111, "the seeded recovery command still works");
  assert.equal(dictionary.get("wave"), 112, "the new word registered beside the seeded ones");
  const container = game.container();
  const host = new JourneyHost();
  const engine = new Engine(container, host, dictionary, { profile: PROFILES[game.profileId] });

  const tickUntil = (want: () => boolean, limit: number, what: string) => {
    for (let i = 0; i < limit && !want(); i++) engine.tick();
    assert.ok(want(), `expected ${what} within ${limit} cycles`);
  };

  // Boot into room 1: the guided position, view and picture are in effect.
  tickUntil(() => engine.readState().room === 1 && engine.readState().inputEnabled, 20, "room 1");
  const ego = () => engine.readObjects().find((o) => o.num === 0)!;
  assert.equal(ego().x, 100);
  assert.equal(ego().y, 130);
  assert.equal(ego().view, 0);

  // "wave" answers and starts the cue.
  host.lines.push("wave");
  tickUntil(() => rows(engine).includes("You wave at the trees."), 20, "the wave reply");
  assert.deepEqual(host.sounds, [1], "the cue started SOUND 1");
  host.keys.push(ENTER);
  engine.tick();

  // The completion flag sets on the host-driven 60Hz sound channel once the
  // chime's parsed duration elapses; the form's lines then reset it.
  const chimeTicks = parseSound(container.getResource("sound", 1)!).duration;
  for (let i = 0; i <= chimeTicks; i++) engine.soundTick();
  assert.equal(
    engine.readState().flags[doneFlag],
    1,
    `flag ${doneFlag} latches when the cue finishes`,
  );
  engine.tick();
  assert.equal(engine.readState().flags[doneFlag], 0, "the room resets the flag");

  // Walk south through the doorway: posn box → new.room(2), arrival override.
  host.keys.push(ARROW_DOWN);
  tickUntil(() => engine.readState().room === 2, 200, "the doorway transition");
  assert.equal(engine.readState().previousRoom, 1);
  assert.equal(ego().x, 100);
  assert.equal(ego().y, 140, "the coordinated arrival spawn, not the room's own");

  // Walk south again in room 2: the door back leads to room 1.
  host.keys.push(ARROW_DOWN);
  tickUntil(() => engine.readState().room === 1, 200, "the return doorway");
  assert.equal(ego().x, 100);
  assert.equal(ego().y, 120, "the arrival spot of the door back, not the room's own");
  for (let i = 0; i < 60; i++) engine.tick();
  assert.equal(engine.readState().room, 1, "the arrival point does not retrigger the door");
});
