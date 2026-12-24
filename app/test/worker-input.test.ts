import { test } from "node:test";
import assert from "node:assert/strict";
import { OperationRecorder } from "../../src/agent/recordedReplay.ts";
import { gameContainer, workerHarness } from "./worker-ctx.ts";
import { buildView } from "../../src/view/view.ts";
import { gamepadSample } from "../src/play/useGameKeys.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import type { WorkerInbound } from "../src/worker/workerProtocol.ts";

test("a parked have.key plus a key message delivers exactly one key", () => {
  const { ctx, presentation } = workerHarness(
    gameContainer([
      `
      wait: if (!have.key()) { goto wait; }
      assignv(v100,v19);
      assignn(v101, 7);
      return;
      `,
    ]),
  );
  ctx.fns.tickEngine();
  assert.equal(ctx.run.engine!.awaitingKey, true, "the have.key wait parked the pass");
  assert.deepEqual(
    presentation.filter((m) => m.type === "waitingForKey").map((m) => m.waiting),
    [true],
  );

  ctx.run.recording.recording = {
    tape: new OperationRecorder(),
    events: [],
    printed: [],
    tainted: null,
  };
  ctx.fns.onKey({ type: "key", code: 0x62 });

  assert.equal(ctx.run.engine!.vars[100], 0x62, "the delivered key reached the IF once");
  assert.equal(ctx.run.engine!.vars[101], 7, "execution continued past the resumed IF");
  const hostCalls = ctx.run.recording.recording!.tape.operations.flatMap((op) =>
    op[0] === "tick" || op[0] === "release" ? op[1] : [],
  );
  assert.deepEqual(
    hostCalls.filter((call) => call[0] === "waitKey"),
    [["waitKey", 0x62]],
    "one waitKey host call recorded",
  );
  assert.deepEqual(
    ctx.run.recording.recording!.events.filter((e) => e.kind === "key"),
    [{ cycle: 0, kind: "key", code: 0x62 }],
  );
  assert.deepEqual(
    presentation.filter((m) => m.type === "waitingForKey").map((m) => m.waiting),
    [true, false],
    "waitingForKey cleared on delivery",
  );
});

test("an eligible held-direction release stops walking on the next input phase", () => {
  const { ctx } = workerHarness(
    gameContainer(
      [
        `if (!isset(f200)) {
          set(f200); load.view(0); animate.obj(0); set.view(0,0);
          position(0,60,120); draw(0); assignn(v99,1); step.size(0,v99); hold.key();
        } return;`,
      ],
      (game) =>
        game.putResource(
          "view",
          0,
          buildView({ loops: [{ cels: [{ width: 1, height: 1, pixels: [1] }] }] }),
        ),
    ),
  );
  const ego = ctx.run.engine!.screenObjects[0]!;
  ctx.fns.tickEngine();
  ctx.fns.onDirection({ type: "direction", dir: 3 });
  ctx.fns.tickEngine();
  assert.deepEqual([ego.direction, ego.x, ego.y], [3, 61, 120]);

  ctx.fns.onDirection({ type: "direction", dir: 0, releaseEligible: true });
  ctx.fns.tickEngine();
  assert.deepEqual([ego.direction, ego.x, ego.y], [0, 61, 120]);

  for (let i = 0; i < 3; i++) {
    ctx.fns.tickEngine();
    assert.deepEqual([ego.direction, ego.x, ego.y], [0, 61, 120]);
  }
});

test("toggle release keeps northeast direction when the horizon clips its vertical step", () => {
  const { ctx } = workerHarness(
    gameContainer(
      [
        `if (!isset(f200)) {
          set(f200); load.view(0); animate.obj(0); set.view(0,0);
          position(0,38,46); draw(0); assignn(v99,1); step.size(0,v99);
        } return;`,
      ],
      (game) =>
        game.putResource(
          "view",
          0,
          buildView({ loops: [{ cels: [{ width: 1, height: 1, pixels: [1] }] }] }),
        ),
    ),
  );
  ctx.fns.tickEngine();
  ctx.fns.onDirection({ type: "direction", dir: 2 });
  for (let i = 0; i < 10; i++) ctx.fns.tickEngine();
  const ego = ctx.run.engine!.screenObjects[0]!;
  assert.deepEqual([ego.x, ego.y], [48, 37]);
  const before = { x: ego.x, y: ego.y };
  ctx.fns.onDirection({ type: "direction", dir: 0, releaseEligible: false });
  for (let i = 0; i < 10; i++) ctx.fns.tickEngine();
  // CI's pixel-delta oracle reported [1, 0] even though direction 2 survived.
  assert.deepEqual([Math.sign(ego.x - before.x), Math.sign(ego.y - before.y)], [1, 0]);
  assert.equal(ego.direction, 2);
  assert.equal(ctx.run.engine!.vars[6], 2);
});

test("Gamepad snapshots keep neutral distinct from absence and combine stick, D-pad and buttons", () => {
  assert.equal(gamepadSample(null), null);
  assert.deepEqual(gamepadSample({ axes: [0, 0], buttons: [] }), {
    x: 0,
    y: 0,
    button1: false,
    button2: false,
  });
  assert.deepEqual(gamepadSample({ axes: [0.8, -0.8], buttons: [{ pressed: true }] }), {
    x: 0.8,
    y: -0.8,
    button1: true,
    button2: false,
  });
  const buttons = Array.from({ length: 16 }, (_, i) => ({ pressed: i === 12 || i === 15 }));
  assert.deepEqual(gamepadSample({ axes: [0, 0], buttons }), {
    x: 1,
    y: -1,
    button1: false,
    button2: false,
  });
  assert.equal(gamepadSample({ connected: false, axes: [1, 1] }), null);
});

/**
 * A room that greets the player in a window, answers every submitted line with
 * "Try LOOK" and leaves on Escape. With f201 set it also repeats the line on
 * the input row. One `cycle` is a host poll that runs a logic cycle.
 */
function parserGame() {
  let now = 0;
  const harness = workerHarness(
    gameContainer([
      `if (!isset(f200)) { set(f200); accept.input(); print("Welcome"); }
       if (isset(f2) && !isset(f4)) { set(f4); if (isset(f201)) { echo.line(); } print("Try LOOK"); }
       if (v0 == 0 && v19 == 27) { new.room(1); }
       return;`,
      `return;`,
    ]),
    () => now,
  );
  const { ctx, presentation } = harness;
  const send = (msg: WorkerInbound) => onWorkerMessage(ctx, msg);
  const cycle = () => {
    now += 1000;
    ctx.fns.hostTick();
  };
  const type = (text: string) => {
    for (let end = 1; end <= text.length; end++) send({ type: "edit", text: text.slice(0, end) });
  };
  const submit = (text: string) => {
    send({ type: "edit", text: "" });
    send({ type: "input", text });
  };
  const windows = () => presentation.filter((m) => m.type === "print").map((m) => m.text);
  const line = () => ctx.run.engine!.inputEdit;
  return { ...harness, send, cycle, type, submit, windows, line };
}

test("letters typed after a spare Enter stay on the line until the player submits them", () => {
  const game = parserGame();
  game.cycle();
  game.send({ type: "key", code: 13 });
  game.cycle(); // Enter closes the welcome window.
  assert.equal(game.ctx.run.engine!.modalKind, null);

  game.send({ type: "key", code: 13 });
  game.type("lo");
  game.cycle();
  assert.deepEqual(game.windows(), ["Welcome"], "the spare Enter must not submit newer letters");
  assert.equal(game.line(), "lo", "the letters follow the Enter they were typed after");

  game.type("look");
  assert.equal(game.line(), "look", "with no key waiting, letters show at once");
  game.submit("look");
  game.cycle();
  assert.deepEqual(game.windows(), ["Welcome", "Try LOOK"], "the whole command is sent once");
});

test("letters wait while the second of two Enters is still unread", () => {
  const game = parserGame();
  game.cycle();
  // The first Enter closes the window; the second waits for the next cycle.
  game.send({ type: "key", code: 13 });
  game.send({ type: "key", code: 13 });
  game.type("lo");
  for (let i = 0; i < 3; i++) game.cycle();
  assert.deepEqual(game.windows(), ["Welcome"]);
  assert.equal(game.line(), "lo");
});

test("a command submitted behind a waiting key runs after its own letters", () => {
  const game = parserGame();
  game.cycle();
  game.ctx.run.engine!.flags[201] = 1;
  game.send({ type: "key", code: 13 });
  game.send({ type: "key", code: 13 });
  game.type("sing");
  game.submit("sing");
  for (let i = 0; i < 3; i++) game.cycle();
  assert.deepEqual(game.windows(), ["Welcome", "Try LOOK"], "the command is sent once");
  assert.equal(game.line(), "sing", "the game's own echo stays on the line");
});

test("letters typed after a command stay on the line when the game reads that command", () => {
  const game = parserGame();
  game.cycle();
  game.send({ type: "key", code: 13 });
  game.cycle();
  game.type("sing");
  game.submit("sing");
  game.send({ type: "edit", text: "g" });
  const before = game.presentation.length;
  game.cycle();
  assert.deepEqual(game.windows(), ["Welcome", "Try LOOK"], "the command is sent once");
  assert.equal(game.line(), "g", "the letter belongs to the next command");
  assert.deepEqual(
    game.presentation.slice(before).filter((m) => m.type === "inputEdit"),
    [],
    "the page keeps the letter it already shows",
  );
});

test("two commands typed before the game reads either both run and leave the next letters", () => {
  const game = parserGame();
  game.cycle();
  for (const command of ["sing", "dance"]) {
    game.type(command);
    game.submit(command);
  }
  game.type("lo");
  const run: string[] = [];
  for (let i = 0; i < 3; i++) {
    // The welcome window and each answer wait for one Enter.
    game.send({ type: "key", code: 13 });
    game.cycle();
    game.cycle();
    run.push(game.ctx.run.engine!.lastInputLine);
  }
  assert.deepEqual(run, ["sing", "dance", "dance"]);
  assert.deepEqual(game.windows(), ["Welcome", "Try LOOK", "Try LOOK"]);
  assert.equal(game.line(), "lo");
});

test("letters typed behind the key that leaves a room stay on the line in the next one", () => {
  const game = parserGame();
  game.cycle();
  game.send({ type: "key", code: 13 });
  game.cycle();
  game.send({ type: "key", code: 27 });
  game.type("lo");
  game.cycle();
  assert.equal(game.ctx.run.engine!.vars[0], 1);
  assert.equal(game.line(), "lo");
});

test("an engine line update leaves newer letters that wait behind a key alone", () => {
  const game = parserGame();
  game.cycle();
  game.send({ type: "key", code: 13 });
  game.cycle();
  game.send({ type: "edit", text: "sing", revision: 1 });
  // The page sends a raw Enter for the window it still shows, then the next word.
  game.send({ type: "key", code: 13 });
  game.send({ type: "edit", text: "d", revision: 2 });
  const before = game.presentation.length;
  game.cycle();
  assert.deepEqual(game.windows(), ["Welcome", "Try LOOK"], "the Enter sent the older line");
  assert.deepEqual(
    game.presentation.slice(before).filter((m) => m.type === "inputEdit"),
    [],
    "the page keeps the letter it already shows",
  );
  assert.equal(game.line(), "d");
});

/** Everything LOGIC can wait for the player with, and the keys (numbers) and page answers (text) that end it. */
const WAITS: Record<string, { script: string; answers: (number | string)[] }> = {
  "a message": { script: `print("Again");`, answers: [13] },
  "a menu": { script: `menu.input();`, answers: [27] },
  "the inventory": { script: `set(f13); status();`, answers: [27] },
  "a key wait": {
    // The first loop reads the key that is unread, so the second one waits.
    script: `first: if (!have.key()) { goto first; } assignn(v19, 0);
             wait: if (!have.key()) { goto wait; }`,
    answers: [13],
  },
  "get.string": { script: `get.string(1, "Name?", 10, 10, 10);`, answers: ["Rosella"] },
  "get.num": { script: `get.num("How many?", v100);`, answers: ["7"] },
  "save.game": { script: `save.game();`, answers: ["[]", 13, '{"value":"A"}', 13, "true"] },
  "restore.game": { script: `restore.game();`, answers: ["[]", 27] },
  "a restart confirmation": { script: `restart.game();`, answers: [27] },
  "a quit confirmation": { script: `quit(0);`, answers: [27] },
};
/** What the game has not read yet when the player types on. */
const UNREAD: Record<string, WorkerInbound[]> = {
  "an unread key": [{ type: "key", code: 65 }],
  "an unread command and key": [
    { type: "edit", text: "" },
    { type: "input", text: "sing" },
    { type: "key", code: 65 },
  ],
};
const WAIT_CASES = Object.entries(WAITS).flatMap(([label, wait]) =>
  Object.entries(UNREAD).map(([unread, typed]) => ({ label, ...wait, unread, typed })),
);
for (const { label, script, answers, unread, typed } of WAIT_CASES)
  test(`${label} can be answered while letters wait behind ${unread}`, () => {
    let now = 0;
    const { ctx, control } = workerHarness(
      gameContainer([
        `if (!isset(f200)) {
           set(f200); set.menu("File"); set.menu.item("Go", c1); submit.menu(); set(f14);
           accept.input(); print("Welcome"); ${script} set(f201);
         } return;`,
      ]),
      () => now,
    );
    const engine = ctx.run.engine!;
    const send = (msg: WorkerInbound) => onWorkerMessage(ctx, msg);
    const cycle = () => {
      now += 1000;
      ctx.fns.hostTick();
    };
    const letters = () => {
      for (const msg of typed) send(msg);
      send({ type: "edit", text: "a" });
    };
    const waiting = () =>
      engine.modalKind !== null || engine.awaitingKey || engine.awaitingHostAnswer;
    cycle();
    assert.equal(engine.modalKind, "print");
    send({ type: "key", code: 13 });
    letters();
    for (let i = 0; i < 3; i++) cycle();
    assert.ok(waiting(), "the game waits");
    for (const answer of answers) {
      if (typeof answer === "number") {
        letters();
        send({ type: "key", code: answer });
      } else {
        const request = control.findLast((message) => message.type === "hostRequest")!;
        assert.equal(request.id, ctx.run.hostRequests.hostRequestOutstanding?.id);
        send({
          type: "hostAnswer",
          generation: ctx.run.generation,
          id: request.id,
          response: answer,
        });
      }
      for (let i = 0; i < 3; i++) cycle();
    }
    assert.equal(waiting(), false, "the answer ended the wait");
    assert.equal(engine.flags[201], 1, "and the game goes on");
    assert.deepEqual(ctx.run.input.waitingTyping, [], "with nothing left waiting");
  });
