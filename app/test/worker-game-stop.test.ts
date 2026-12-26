import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { enterCreateRun } from "../src/worker/resumePoint.ts";
import { gameContainer, workerHarness } from "./worker-ctx.ts";

const PICTURE = Uint8Array.of(0xf0, 0x01, 0xf6, 10, 10, 60, 10, 0xff);

/** Every number is worked out while the game runs, so no check before it can find the mistake. */
const MISTAKES = [
  ["a missing PICTURE", "assignn(v201,77);load.pic(v201);", "picture resource 77"],
  ["a missing VIEW", "assignn(v201,77);load.view.v(v201);", "view resource 77"],
  ["a missing SOUND", "assignn(v201,77);load.sound(77);", "sound resource 77"],
  ["a missing LOGIC", "assignn(v201,77);call.v(v201);", "logic resource 77"],
  ["a random number from an empty range", "assignn(v201,77);random(1,0,v202);", "zero range"],
] as const;

/** Room 1 is sound until f200 sets off the mistake in it; room 2 makes the mistake at its door. */
function start(t: TestContext, mistake: string, debug: boolean) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const room = `if(isset(f5)){load.pic(v0);draw.pic(v0);show.pic();}\nif(isset(f200)){\n${mistake}}return;`;
  const harness = workerHarness(
    gameContainer(
      [
        "if(equaln(v0,0)){new.room(1);}call.v(v0);return;",
        room,
        `if(isset(f5)){${mistake}}return;`,
      ],
      (game) => game.putResource("picture", 1, PICTURE),
    ),
  );
  const { ctx, control, presentation } = harness;
  t.after(() => ctx.fns.stopTimers());
  let now = 0;
  ctx.ports.now = () => now;
  const run = (): void => {
    now += 1_000;
    t.mock.timers.tick(1_000);
  };
  ctx.fns.startTimers();
  run();
  enterCreateRun(ctx);
  if (debug) {
    onWorkerMessage(ctx, { type: "debugAttach", id: 1, sources: { "1": room } });
    onWorkerMessage(ctx, {
      type: "debugConfigure",
      id: 2,
      epoch: ctx.run.debugger.epoch,
      revision: 1,
      breakpoints: [{ id: "a", enabled: true, logic: 1, line: 3, mode: "statement" }],
    });
  }
  return {
    ctx,
    run,
    launch(room: number) {
      onWorkerMessage(ctx, {
        type: "playHere",
        id: 9,
        room,
        x: 0,
        y: 0,
        launch: { state: { flags: { "200": false } } },
      });
      const reply = control.findLast((message) => message.type === "playedHere");
      return reply?.type === "playedHere" && reply.ok;
    },
    /** Go on from the breakpoint before the mistake. */
    resume() {
      const stop = control.findLast((message) => message.type === "debugStopped");
      assert.ok(stop?.type === "debugStopped", "the breakpoint stops first");
      const { epoch, stopId } = stop;
      onWorkerMessage(ctx, { type: "debugResume", id: 3, epoch, stopId, action: "continue" });
    },
    stops: () => control.filter((message) => message.type === "error"),
    cycles: () => presentation.filter((message) => message.type === "cycle").length,
  };
}

for (const debug of [false, true])
  for (const [name, mistake, message] of MISTAKES)
    test(`in Create ${name} stops the game where it stands, and a Launch plays on${debug ? " after a breakpoint" : ""}`, (t) => {
      const game = start(t, mistake, debug);
      game.ctx.run.engine!.flags[200] = 1;
      game.run();
      if (debug) game.resume();
      game.run();
      const [stop, ...more] = game.stops();
      assert.equal(more.length, 0, "the page is told once");
      assert.ok(stop?.type === "error" && stop.message.includes(message), stop?.type);
      assert.equal(stop.fault?.logic, 1);
      assert.ok(stop.fault.pc! > 0);

      const stood = game.cycles();
      game.run();
      assert.equal(game.cycles(), stood, "the game stands still");

      assert.ok(game.launch(1));
      game.run();
      assert.ok(game.cycles() > stood, "the room plays again");
      assert.equal(game.stops().length, 1);

      // A room whose own entry makes the mistake has started, and says why it stopped.
      assert.ok(game.launch(2));
      const entry = game.stops()[1];
      assert.ok(entry?.type === "error" && entry.message.includes(message), entry?.type);
      assert.equal(entry.fault?.logic, 2);
      assert.ok(game.launch(1));
      game.run();
      assert.equal(game.stops().length, 2);
    });
