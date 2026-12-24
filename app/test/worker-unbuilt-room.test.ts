import { test } from "node:test";
import assert from "node:assert/strict";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { enterCreateRun } from "../src/worker/resumePoint.ts";
import { gameContainer, workerHarness } from "./worker-ctx.ts";

const PICTURE = Uint8Array.of(0xf0, 0x01, 0xf6, 10, 10, 60, 10, 0xff);

/** Room 1 draws its picture, then leads to room 2, which was never made. */
function unfinishedGame() {
  return gameContainer(
    [
      "if(equaln(v0,0)){new.room(1);}call.v(v0);return;",
      "if(isset(f5)){load.pic(v0);draw.pic(v0);show.pic();}if(isset(f200)){new.room(2);}return;",
    ],
    (game) => game.putResource("picture", 1, PICTURE),
  );
}

test("walking into a room that was never built names the room and keeps the last save", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { ctx, control, presentation } = workerHarness(unfinishedGame());
  t.after(() => ctx.fns.stopTimers());
  let now = 0;
  ctx.ports.now = () => now;
  const run = (ms: number): void => {
    now += ms;
    t.mock.timers.tick(ms);
  };
  ctx.fns.startTimers();
  run(500);
  ctx.fns.autosave(true);
  const saves = () => presentation.filter((message) => message.type === "autosave");
  const before = saves().length;
  assert.ok(before > 0);
  assert.ok(saves().every((save) => save.type === "autosave" && save.room === 1));

  ctx.run.engine!.flags[200] = 1;
  run(500);
  const stopped = control.filter((message) => message.type === "error");
  assert.deepEqual(
    stopped.map((message) => message.type === "error" && message.unbuiltRoom),
    [2],
  );
  // Hiding or leaving the page asks for a save: the room that is missing must not replace room 1.
  ctx.fns.onFlush({ type: "flush", id: 1 });
  assert.equal(saves().length, before);

  // A launch out of the missing room runs and saves again.
  ctx.fns.onPlayHere({
    type: "playHere",
    id: 2,
    room: 1,
    x: 0,
    y: 0,
    launch: { state: { flags: { "200": false } } },
  });
  const cycles = () => presentation.filter((message) => message.type === "cycle").length;
  const stood = cycles();
  run(1_000);
  assert.ok(cycles() > stood);
  assert.equal(ctx.run.engine!.vars[0], 1);
  ctx.fns.onFlush({ type: "flush", id: 3 });
  assert.ok(saves().length > before);
});

test("Play names the unbuilt room its own game still stands in after a visit to Create", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { ctx, control } = workerHarness(unfinishedGame());
  t.after(() => ctx.fns.stopTimers());
  let now = 0;
  ctx.ports.now = () => now;
  const run = (): void => {
    now += 500;
    t.mock.timers.tick(500);
  };
  ctx.fns.startTimers();
  run();
  ctx.run.engine!.flags[200] = 1;
  run();
  enterCreateRun(ctx);
  // Create's own game goes on elsewhere; the player's still waits at the missing room.
  ctx.fns.onPlayHere({
    type: "playHere",
    id: 1,
    room: 1,
    x: 0,
    y: 0,
    launch: { state: { flags: { "200": false } } },
  });
  assert.equal(ctx.run.engine!.vars[0], 1);
  onWorkerMessage(ctx, { type: "projectPlay", id: 2 });
  const played = control.findLast((message) => message.type === "projectPlayed");
  assert.ok(played?.type === "projectPlayed");
  assert.deepEqual([played.ok, played.unbuiltRoom], [false, 2]);
});

test("another fault is not blamed on an unbuilt room", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { ctx, control } = workerHarness(
    gameContainer(["if(isset(f200)){assignn(v0,9);load.view(77);}return;"]),
  );
  t.after(() => ctx.fns.stopTimers());
  let now = 0;
  ctx.ports.now = () => now;
  ctx.fns.startTimers();
  ctx.run.engine!.flags[200] = 1;
  now = 500;
  t.mock.timers.tick(500);
  assert.equal(ctx.run.engine!.vars[0], 9);
  assert.deepEqual(
    control.filter((message) => message.type === "error"),
    [{ type: "error", message: "Error: view resource 77 not in container" }],
  );
});
