import { test } from "node:test";
import assert from "node:assert/strict";
import { createContainer } from "../src/container/container.ts";
import { assembleLogic } from "../src/logic/assembler.ts";
import { Engine, type EngineHost } from "../src/runtime/engine.ts";
import { PROFILES, type ProfileId } from "../src/runtime/profile.ts";
import { buildView } from "../src/view/view.ts";
import { decodeSave } from "../src/runtime/persistence.ts";
import { placeWindow } from "../src/runtime/textSurface.ts";

const host: EngineHost = {
  print() {},
  displayAt() {},
  statusLine() {},
  takeInputLine: () => null,
  takeKeys: () => [],
};
// Fresh records are zeroed, so the shared preamble sets a one-cell cadence the
// way a real room script does before animating an actor.
const setup = `load.view(1); animate.obj(o0); set.view(o0, 1); position(o0, 20, 100); draw(o0); stop.cycling(o0); ignore.objs(o0); assignn(v60, 1); step.size(o0, v60); step.time(o0, v60); cycle.time(o0, v60);`;
const setupZeroed = `load.view(1); animate.obj(o0); set.view(o0, 1); position(o0, 20, 100); draw(o0); stop.cycling(o0); ignore.objs(o0);`;

function game(source: string, profile: ProfileId = "2.936", engineHost: EngineHost = host): Engine {
  const container = createContainer();
  container.putResource(
    "logic",
    0,
    assembleLogic(source, { dictionary: new Map(), profile: PROFILES[profile] }).payload,
  );
  container.putResource("logic", 1, assembleLogic("return;", { dictionary: new Map() }).payload);
  container.putResource(
    "view",
    1,
    buildView({
      loops: [
        {
          cels: [
            { width: 2, height: 1, pixels: [1, 1] },
            { width: 2, height: 1, pixels: [2, 2] },
            { width: 2, height: 1, pixels: [3, 3] },
          ],
        },
        { cels: [{ width: 2, height: 1, pixels: [4, 4] }] },
      ],
    }),
  );
  return new Engine(container, engineHost, undefined, { profile });
}

test("reanimating an object clears prior drawing and movement flags but preserves its data", () => {
  const engine = game(`
    load.view(1); animate.obj(o1); set.view(o1, 1); position(o1, 20, 100);
    set.priority(o1, 15); fix.loop(o1); ignore.horizon(o1);
    ignore.blocks(o1); ignore.objs(o1); obj.on.water(o1);
    assignn(v60, 7); cycle.time(o1, v60); step.time(o1, v60);
    draw(o1); stop.update(o1); stop.cycling(o1);
    unanimate.all(); animate.obj(o1); return;
  `);
  engine.execute(0);
  const o = engine.screenObjects[1]!;
  assert.equal(o.fixedPriority, false, "a reused actor must regain scenery occlusion");
  assert.equal(o.loopFixed, false, "a reused actor must turn with its movement");
  assert.equal(o.observeHorizon, true);
  assert.equal(o.observeBlocks, true);
  assert.equal(o.observeObjects, true);
  assert.equal(o.waterGate, null);
  assert.equal(o.active, false, "animate does not draw the object");
  assert.equal(o.update, true);
  assert.equal(o.cycling, true);
  assert.equal(o.earlierPartition, false);
  assert.equal(o.newlyPositioned, false);
  assert.deepEqual([o.view, o.x, o.y, o.cycleTime, o.stepTime], [1, 20, 100, 7, 7]);

  // The old priority-15 value remains data, but must no longer bypass barriers.
  engine.surface.priority.fill(4);
  engine.surface.priority[100 * 160 + 22] = 0;
  engine.patchResources([
    {
      kind: "logic",
      num: 1,
      payload: assembleLogic(
        `
    draw(o1); stop.cycling(o1); assignn(v61, 1); step.time(o1, v61);
    assignn(v62, 3); set.dir(o1, v62); return;
  `,
        { dictionary: new Map() },
      ).payload,
    },
  ]);
  engine.execute(1);
  engine.patchResources([
    { kind: "logic", num: 0, payload: assembleLogic("return;", { dictionary: new Map() }).payload },
  ]);
  for (let i = 0; i < 4; i++) engine.tick();
  assert.equal(o.x, 20, "the actor cannot step onto the wall at x=22");

  // Repeating animate on an initialized object must preserve its settings.
  const initialized = game(`
    load.view(1); animate.obj(o1); set.view(o1, 1); position(o1, 20, 100);
    set.priority(o1, 15); fix.loop(o1); ignore.horizon(o1);
    ignore.blocks(o1); ignore.objs(o1); obj.on.water(o1);
    draw(o1); stop.cycling(o1); animate.obj(o1); return;
  `);
  initialized.execute(0);
  const kept = initialized.screenObjects[1]!;
  assert.equal(kept.fixedPriority, true);
  assert.equal(kept.loopFixed, true);
  assert.equal(kept.observeHorizon, false);
  assert.equal(kept.observeBlocks, false);
  assert.equal(kept.observeObjects, false);
  assert.equal(kept.waterGate, "on");
  assert.equal(kept.active, true);
  assert.equal(kept.cycling, false);
});

test("step.time restarts cadence and a positioned actor steps on the first due pass", () => {
  const engine = game(
    `if (!isset(f200)) { set(f200); ${setup} assignn(v60, 3); step.time(o0, v60); set.dir(o0, v60); } return;`,
  );
  const positions: number[] = [];
  const movementUpdates: number[] = [];
  for (let i = 0; i < 9; i++) {
    engine.tick();
    positions.push(engine.screenObjects[0]!.x);
    movementUpdates.push(engine.movementUpdateCount);
  }
  // position no longer schedules a suppressing zero-step pass (the originals
  // never mark it), so the first real step lands on the first due pass.
  assert.deepEqual(positions, [20, 20, 21, 21, 21, 22, 22, 22, 23]);
  assert.deepEqual(movementUpdates, [0, 0, 1, 1, 1, 2, 2, 2, 3]);
});

for (const [profile, expected] of [
  ["2.272", [1, 1, 1]],
  ["2.936", [0, 0, 1]],
] as const) {
  test(`${profile} selects direction loops at its specified cadence`, () => {
    const engine = game(
      `if (!isset(f200)) { set(f200); ${setup} assignn(v60, 3); step.time(o0, v60); assignn(v61, 7); set.dir(o0, v61); } return;`,
      profile,
    );
    const loops: number[] = [];
    for (let i = 0; i < 3; i++) {
      engine.tick();
      loops.push(engine.screenObjects[0]!.loop);
    }
    assert.deepEqual(loops, expected);
  });
}

for (const [profile, direction] of [
  ["2.272", 7],
  ["2.936", 4],
] as const) {
  test(`${profile} applies target setup timing and strict direction bands`, () => {
    const engine = game(
      `${setup} assignn(v60, 7); set.dir(o0, v60); move.obj(o0, 23, 109, 2, f60); get.dir(o0, v61); return;`,
      profile,
    );
    engine.tick();
    assert.equal(engine.vars[61], direction);
  });
}

test("target completion occurs before logic and restores the original step", () => {
  const engine = game(
    `if (!isset(f200)) { set(f200); ${setup} move.obj(o0, 24, 100, 3, f60); } if (isset(f60)) { set(f61); } return;`,
  );
  engine.tick();
  assert.equal(engine.screenObjects[0]!.stepSize, 3);
  engine.tick();
  assert.equal(engine.screenObjects[0]!.x, 23);
  engine.tick();
  assert.equal(engine.screenObjects[0]!.stepSize, 1);
  assert.equal(engine.flags[61], 1, "logic sees completion from this cycle's pre-logic update");
});

test("cycle.time advances on the decrement that reaches zero", () => {
  const engine = game(
    `if (!isset(f200)) { set(f200); ${setup} assignn(v60, 2); cycle.time(o0, v60); start.cycling(o0); } return;`,
  );
  const cels: number[] = [];
  for (let i = 0; i < 4; i++) {
    engine.tick();
    cels.push(engine.screenObjects[0]!.cel);
  }
  assert.deepEqual(cels, [0, 1, 1, 2]);
});

test("end.of.loop delays once, then completes as the last cel is reached", () => {
  const engine = game(`if (!isset(f200)) { set(f200); ${setup} end.of.loop(o0, f60); } return;`);
  const cels: number[] = [];
  for (let i = 0; i < 3; i++) {
    engine.tick();
    cels.push(engine.screenObjects[0]!.cel);
  }
  assert.deepEqual(cels, [0, 1, 2]);
  assert.equal(engine.flags[60], 1);
  assert.equal(engine.screenObjects[0]!.cycling, false);
});

test("movement rectangles stop a crossing before logic using strict membership", () => {
  // A direction set during logic gets its first move before the next
  // transition check, so the block must already exist and the actor must not
  // be due until a later pass — step.time 3 defers the first step past the
  // pre-logic check that sees direction 3 already set.
  const engine = game(
    `if (!isset(f200)) { set(f200); ${setup} block(20, 50, 30, 150); assignn(v60, 3); step.time(o0, v60); set.dir(o0, v60); return; } get.dir(o0, v61); return;`,
  );
  engine.tick();
  engine.tick();
  engine.tick();
  assert.equal(engine.vars[61], 0);
  assert.equal(engine.screenObjects[0]!.x, 20);
});

test("activation finds the first acceptable placement in the specified spiral", () => {
  const engine = game(`${setup} return;`);
  engine.surface.priority[100 * 160 + 20] = 0;
  engine.tick();
  // Requested(20,100) and left(19,100) both cover the blocked pixel.
  // Down(19,101) is the next candidate, and its two-pixel footprint is clear.
  assert.equal(engine.screenObjects[0]!.x, 19);
  assert.equal(engine.screenObjects[0]!.y, 101);
});

test("room transition clears loaded views, resets cadence/block and uses actual ego width", () => {
  const engine = game(`
    if (!isset(f200)) { set(f200); ${setup} assignn(v60, 4); step.time(o0, v60); step.size(o0, v60); cycle.time(o0, v60); block(20, 50, 30, 150); assignn(v2, 4); new.room(1); }
    return;
  `);
  engine.tick();
  const ego = engine.screenObjects[0]!;
  assert.equal(ego.x, 158);
  assert.deepEqual(
    [ego.stepSize, ego.stepTime, ego.stepCount, ego.cycleTime, ego.cycleCount],
    [1, 1, 1, 1, 1],
  );
  assert.equal(decodeSave(engine.serialize(), PROFILES["2.936"]).blockEnabled, 0);
  engine.patchResources([
    {
      kind: "logic",
      num: 0,
      payload: assembleLogic("draw(o0); return;", { dictionary: new Map() }).payload,
    },
  ]);
  assert.throws(() => engine.tick(), /draw requires a selected cel/);
});

test("room transition returns the stopped partition selection, like the original flag write", () => {
  // The original new.room object loop writes flags &= ~0x41; flags |= 0x10:
  // drawn and animated membership clear, but the updating partition is
  // selected. Engine's earlierPartition is the inverse selection.
  const engine = game(`
    if (!isset(f200)) {
      set(f200); load.view(1); animate.obj(o1); set.view(o1, 1);
      position(o1, 50, 100); draw(o1); stop.update(o1); new.room(1);
    }
    return;
  `);
  engine.tick();
  const o = engine.screenObjects[1]!;
  assert.equal(o.active, false);
  assert.equal(o.update, false);
  assert.equal(o.earlierPartition, false, "new.room selects the updating partition");
});

test("room transition leaves ego's motion byte latent until re-animation", () => {
  // The original's new.room object loop does not touch the motion-type byte,
  // but it clears the animated membership bit and only animate.obj can set
  // it again — and animate.obj clears the motion type on that path. The
  // carried mode is therefore dead state: it never drives motion, and the
  // new room's first animate.obj(ego) ends it (docs/fidelity.md, "Original
  // new.room sequence").
  const engine = game(`
    if (!isset(f200)) {
      set(f200); ${setup} ignore.horizon(o0); ignore.blocks(o0);
      move.obj(o0, 26, 100, 1, f62); new.room(1);
    }
    if (isset(f63)) { animate.obj(o0); }
    return;
  `);
  for (let i = 0; i < 4; i++) engine.tick();
  const ego = engine.screenObjects[0]!;
  assert.equal(ego.motionMode, 1, "the transition leaves the motion byte alone");
  assert.equal(engine.flags[62], 0, "latent motion cannot complete");
  engine.flags[63] = 1;
  engine.tick();
  assert.equal(ego.motionMode, 0, "the new room's animate.obj ends the carried mode");
});

test("a direction event ends ego's scripted motion under player control", () => {
  // The original's direction-event case forces ego's motion type to normal
  // while the player controls movement (0x3616, unconditional on the
  // animated state), so a carried move.obj ends on the next direction
  // input — not on the room boundary itself.
  let polls = 0;
  const engine = game(
    `
    if (!isset(f200)) {
      set(f200); ${setup} ignore.horizon(o0); ignore.blocks(o0);
      move.obj(o0, 100, 100, 1, f62); new.room(1);
    }
    return;
  `,
    "2.936",
    { ...host, takeKeys: () => (polls++ === 3 ? [0x4b00] : []) },
  );
  engine.tick();
  engine.tick();
  const ego = engine.screenObjects[0]!;
  assert.equal(ego.motionMode, 1, "the carried mode survives until input");
  for (let i = 0; i < 4; i++) engine.tick();
  assert.equal(ego.motionMode, 0, "the direction event restored normal motion");
  assert.equal(engine.flags[62], 0, "the interrupted move never completes");
});

test("room transition flushes queued input and re-entry input state", () => {
  // new.room's core clears the mapped controller array, then its zero
  // continuation result takes the original's shared re-entry path: v9, v4,
  // v5 and f2 clear before logic 0 re-invokes in the same pass. Only v19 and
  // f4 set by the old room's last pass stay visible (docs/fidelity.md,
  // "Original new.room sequence").
  let polls = 0;
  const engine = game(
    `
    if (!isset(f200)) { set(f200); set.key(120, 0, 3); return; }
    if (!isset(f201)) {
      set(f201); assignn(v19, 65); assignn(v4, 1); assignn(v5, 1);
      assignn(v9, 3); set(f2); set(f4); new.room(1);
    }
    call(1);
    return;
  `,
    "2.936",
    { ...host, takeKeys: () => (polls++ === 0 ? [] : [120]) },
  );
  engine.patchResources([
    {
      kind: "logic",
      num: 1,
      payload: assembleLogic(
        `if (isset(f2)) { assignn(v101, 1); }
       if (isset(f4)) { assignn(v102, 1); }
       assignv(v103, v19);
       if (controller(3)) { assignn(v104, 1); }
       assignv(v105, v4); assignv(v106, v5); assignv(v107, v9);
       return;`,
        { dictionary: new Map() },
      ).payload,
    },
  ]);
  engine.tick();
  engine.tick();
  assert.equal(engine.vars[101], 0, "f2 clears on the re-entry path");
  assert.equal(engine.vars[102], 1, "f4 survives the room boundary");
  assert.equal(engine.vars[103], 65, "v19 survives the room boundary");
  assert.equal(engine.vars[104], 0, "controller bits clear inside the transition core");
  assert.equal(engine.vars[105], 0, "v4 clears on the re-entry path");
  assert.equal(engine.vars[106], 0, "v5 clears on the re-entry path");
  assert.equal(engine.vars[107], 0, "v9 clears on the re-entry path");
});

test("2.411 restart accepts confirmation even though f16 never bypasses it", () => {
  let waits = 0;
  const engine = game(
    "if (isset(f6)) { assignn(v101, 1); return; } assignn(v100, 42); set(f16); restart.game(); assignn(v100, 99); return;",
    "2.411",
    {
      ...host,
      waitKey: () => {
        waits++;
        return 13;
      },
    },
  );
  engine.tick();
  assert.equal(waits, 1);
  assert.equal(engine.vars[101], 1, "resumed logic observes restart in the same cycle");
  assert.equal(engine.flags[6], 0, "normal cycle tail clears restart");
  assert.equal(engine.vars[100], 0);
});

test("quit confirmation can cancel and continue after the action", () => {
  const engine = game("quit(0); assignn(v100, 42); return;", "2.936", {
    ...host,
    waitKey: () => 27,
  });
  engine.tick();
  assert.equal(engine.vars[100], 42);
});

test("immediate quit notifies the host once and stops execution", () => {
  let quits = 0;
  const engine = game("quit(1); assignn(v100, 42); return;", "2.936", {
    ...host,
    quit: () => {
      quits++;
    },
  });
  engine.tick();
  engine.tick();
  assert.equal(quits, 1);
  assert.equal(engine.vars[100], 0);
});

test("a drawn object without step.size or step.time keeps the zeroed record's cadence", () => {
  // Cold-boot object records are zeroed 43-byte slots; animate.obj writes only
  // the flags word (0x70) and three bytes, so a game that never calls
  // set.step/step.time leaves stepSize = stepTime = stepCount = 0. The
  // countdown-zero record is due every pass but moves zero cells, and the
  // countdown-equals-1 pre-logic gate never runs its direction update.
  // docs/fidelity.md: Startup and reconstruction; Original complete movement
  // and follow audit.
  const engine = game(`if (!isset(f200)) { set(f200); ${setupZeroed} wander(o0); } return;`);
  const ego = engine.screenObjects[0]!;
  assert.deepEqual(
    [ego.stepSize, ego.stepTime, ego.stepCount, ego.cycleTime, ego.cycleCount],
    [0, 0, 0, 0, 0],
    "fresh records carry the zeroed cadence fields",
  );
  for (let i = 0; i < 4; i++) engine.tick();
  assert.deepEqual([ego.x, ego.y], [20, 100], "the zero-step object never leaves its cell");
  assert.equal(ego.direction, 0, "no direction update without a countdown of 1");
  assert.equal(engine.movementUpdateCount, 0);
});

test("wander's first update draws only a direction; the wrapped count counts down", () => {
  // Binary contract (docs/fidelity.md, wander countdown): a zero old count
  // wraps to 255 and is kept — the below-six reroll is a `while`, not a
  // do/while — so the first update consumes exactly one draw.
  const words = [0, 5, 6];
  let calls = 0;
  const engine = game(`if (!isset(f200)) { set(f200); ${setup} wander(o0); } return;`, "2.936", {
    ...host,
    randomByte: () => {
      calls++;
      return words.shift() ?? 6;
    },
  });
  engine.tick();
  engine.tick();
  assert.equal(calls, 1);
  assert.equal(engine.screenObjects[0]!.direction, 0);
});

test("stationary reads the committed pair, so a repositioned wanderer counts as moved", () => {
  // docs/fidelity.md "Original previous-position commit": the stationary bit
  // compares post-move x/y with the record's saved pair, which reposition
  // and cel clipping leave untouched. A wanderer nudged to the border
  // mid-logic and then blocked reads "moved", so it rerolls its direction
  // instead of just decrementing the count.
  let calls = 0;
  const engine = game(
    `if (!isset(f200)) { set(f200); ${setup}
      animate.obj(o1); set.view(o1, 1); ignore.objs(o1); position(o1, 10, 100);
      draw(o1); stop.cycling(o1); assignn(v60, 1); step.size(o1, v60); step.time(o1, v60);
      wander(o1);
    } return;`,
    "2.936",
    {
      ...host,
      randomByte: () => {
        calls++;
        return 7; // direction 7 (left); the wrapped count stays ≥6
      },
    },
  );
  const o1 = engine.screenObjects[1]!;
  engine.tick(); // setup logic; direction still 0, no wander draw yet
  engine.tick(); // updateMotion draws direction 7; the move commits the pair
  engine.tick(); // second step left; pair = the new cell
  assert.equal(calls, 1);
  o1.x = 0; // mid-logic reposition moves x/y without touching the pair
  engine.tick(); // the leftward step clamps at the border: post == start ≠ pair
  assert.equal(o1.stationary, false);
  engine.tick(); // updateMotion consults the stationary bit set last pass
  assert.equal(o1.direction, 7);
  assert.equal(calls, 1, "the mover still counts as moved, so wander must not reroll yet");
});

test("draw clears a pending completion-animation delay", () => {
  // docs/fidelity.md flag table: the originals' draw clears the 0x1000
  // delay bit set by end.of.loop/reverse.loop, so an erased and redrawn
  // object starts its completion animation without the extra cycle.
  const engine = game(`if (!isset(f200)) { set(f200); ${setup}
    animate.obj(o1); set.view(o1, 1); ignore.objs(o1); position(o1, 40, 100); draw(o1);
    end.of.loop(o1, f60); erase(o1); draw(o1);
  } return;`);
  engine.tick();
  assert.equal(engine.screenObjects[1]!.cycleDelay, false);
});

test("follow completion uses strict per-axis bands rather than Manhattan distance", () => {
  const engine = game(`if (!isset(f200)) { set(f200); ${setup}
    animate.obj(o1); set.view(o1, 1); ignore.objs(o1); position(o1, 18, 98); draw(o1); stop.cycling(o1);
    assignn(v60, 1); step.size(o1, v60); step.time(o1, v60); follow.ego(o1, 3, f60);
  } return;`);
  engine.tick();
  engine.tick();
  assert.equal(engine.flags[60], 1);
  assert.equal(engine.screenObjects[1]!.motionMode, 0);
});

test("a stationary follower retries with a nonzero direction and restore resets its delay", () => {
  const words = [0, 1, 0, 2];
  let calls = 0;
  const engine = game(
    `if (!isset(f200)) { set(f200); ${setup}
    animate.obj(o1); set.view(o1, 1); ignore.objs(o1); position(o1, 10, 100); draw(o1); stop.cycling(o1);
    assignn(v60, 1); step.size(o1, v60); step.time(o1, v60); follow.ego(o1, 1, f60);
  } return;`,
    "2.936",
    {
      ...host,
      randomByte: () => {
        calls++;
        return words.shift() ?? 2;
      },
    },
  );
  engine.surface.priority[100 * 160 + 12] = 0;
  engine.tick();
  engine.tick();
  engine.tick();
  assert.equal(calls, 4);
  assert.equal(engine.screenObjects[1]!.direction, 1);
  assert.equal(engine.screenObjects[1]!.paramBank[2], 2);
  engine.restoreImage(engine.serialize());
  assert.equal(engine.screenObjects[1]!.paramBank[2], 255);
});

for (const [profile, lines] of [
  ["2.411", 3],
  ["2.936", 4],
] as const) {
  test(`${profile} heap diagnostic has the specified line count`, () => {
    const output: string[] = [];
    const engine = game("show.mem(); return;", profile, {
      ...host,
      logText: (line) => {
        output.push(...line.split("\n"));
      },
    });
    engine.tick();
    assert.equal(output.length, lines);
    assert.equal(
      output.some((line) => line.startsWith("rm.0, etc.")),
      lines === 4,
    );
  });
}

test("set.scan.start resumes at the following opcode on the next cycle", () => {
  const engine = game("increment(v60); set.scan.start(); increment(v61); return;");
  engine.tick();
  engine.tick();
  assert.equal(engine.vars[60], 1);
  assert.equal(engine.vars[61], 2);
});

test("reposition.to places the object and suppresses its next due movement", () => {
  const engine = game(`if (!isset(f200)) { set(f200); ${setup} return; }
    assignn(v60, 3); set.dir(o0, v60); reposition.to(o0, 50, 20); return;
  `);
  engine.tick();
  engine.tick();
  assert.equal(engine.screenObjects[0]!.x, 50);
  assert.equal(engine.screenObjects[0]!.y, 37, "placement obeys the default horizon");
});

test("footprint scan: trigger latches on any cell, water needs every cell", () => {
  // Ego is a two-cell-wide actor at (20,100); logic 0 idles, so every tick's
  // due movement pass re-scans the baseline in place and rewrites f0/f3.
  // The rules are the shipped v3 interpreters' (see footprintAccepts).
  const engine = game(`if (!isset(f200)) { set(f200); ${setup} } return;`);
  engine.tick();
  const cells = (left: number, right: number): void => {
    engine.surface.priority.fill(4);
    engine.surface.priority[100 * 160 + 20] = left;
    engine.surface.priority[100 * 160 + 21] = right;
    engine.tick();
  };
  cells(2, 4);
  assert.deepEqual([engine.flags[3], engine.flags[0]], [1, 0], "trigger under the left cell only");
  cells(4, 2);
  assert.deepEqual([engine.flags[3], engine.flags[0]], [1, 0], "trigger under the right cell only");
  cells(2, 3);
  assert.deepEqual(
    [engine.flags[3], engine.flags[0]],
    [1, 0],
    "trigger latched; not every cell water",
  );
  cells(3, 4);
  assert.deepEqual([engine.flags[3], engine.flags[0]], [0, 0], "water under the left cell only");
  cells(4, 3);
  assert.deepEqual([engine.flags[3], engine.flags[0]], [0, 0], "water under the final cell only");
  cells(3, 3);
  assert.deepEqual([engine.flags[3], engine.flags[0]], [0, 1], "every cell water");
  cells(4, 4);
  assert.deepEqual([engine.flags[3], engine.flags[0]], [0, 0]);
});

test("priority 15 skips the footprint scan and clears ego's class flags", () => {
  const engine = game(`if (!isset(f200)) { set(f200); ${setup} } return;`);
  engine.tick();
  engine.surface.priority[100 * 160 + 20] = 2;
  engine.surface.priority[100 * 160 + 21] = 3;
  engine.tick();
  assert.equal(engine.flags[3], 1);
  engine.patchResources([
    {
      kind: "logic",
      num: 0,
      payload: assembleLogic("set.priority(o0, 15); return;", { dictionary: new Map() }).payload,
    },
  ]);
  engine.tick();
  assert.deepEqual([engine.flags[3], engine.flags[0]], [0, 0], "no scan, both flags cleared");
  assert.deepEqual([engine.screenObjects[0]!.x, engine.screenObjects[0]!.y], [20, 100]);
});

test("reposition runs placement, refreshes f3 and suppresses the next due step", () => {
  // Cells (22,100) and (23,100) are barriers; the requested (22,100) is
  // rejected, the spiral's first candidate left (21,100) still covers 22, and
  // the second, down (21,101), is clear.
  const engine = game(`if (!isset(f200)) { set(f200); ${setup} return; }
    if (!isset(f201)) {
      set(f201); assignn(v60, 2); assignn(v61, 0); reposition(o0, v60, v61);
      assignn(v62, 3); set.dir(o0, v62);
    }
    return;
  `);
  engine.tick();
  engine.surface.priority[100 * 160 + 22] = 0;
  engine.surface.priority[100 * 160 + 23] = 0;
  engine.surface.priority[101 * 160 + 21] = 2;
  engine.tick();
  const ego = engine.screenObjects[0]!;
  assert.deepEqual([ego.x, ego.y], [21, 101], "placement spiral: left 1 rejected, down 1 accepted");
  assert.equal(engine.flags[3], 1, "placement scanned the trigger under the new baseline");
  assert.equal(engine.vars[6], 3, "the requested direction survives the reposition");
  engine.tick();
  assert.deepEqual([ego.x, ego.y], [22, 101], "one due step was suppressed, then movement resumes");
});

test("reposition rides a trigger line to an exact cell (observed 3.002.102 demo geometry)", () => {
  // A control-2 line descends one row per four cells from (0,112); its row-128
  // run is x 63..66. The script steps ego one cell right every pass and one
  // cell down whenever f3 is clear, until ego stands on exactly (67,128). The
  // 16-cell-wide actor's latched trigger arrives; a final-cell trigger crosses
  // row 128 at x 49..52 and walks off the bottom of the screen instead.
  const container = createContainer();
  container.putResource(
    "logic",
    0,
    assembleLogic(
      `if (!isset(f200)) {
        set(f200); load.view(1); animate.obj(o0); set.view(o0, 1); ignore.horizon(o0);
        ignore.objs(o0); ignore.blocks(o0); position(o0, 0, 111); draw(o0); stop.cycling(o0);
        return;
      }
      if (posn(o0, 67, 128, 67, 128)) { set(f201); return; }
      if (isset(f3)) { assignn(v61, 0); } else { assignn(v61, 1); }
      assignn(v60, 1); reposition(o0, v60, v61); return;`,
      { dictionary: new Map() },
    ).payload,
  );
  container.putResource(
    "view",
    1,
    buildView({ loops: [{ cels: [{ width: 16, height: 1, pixels: Array(16).fill(1) }] }] }),
  );
  const engine = new Engine(container, host);
  engine.tick();
  for (let row = 112; row <= 141; row++) {
    for (let x = (row - 112) * 4 - 1; x <= (row - 112) * 4 + 2; x++) {
      if (x >= 0 && x < 160) engine.surface.priority[row * 160 + x] = 2;
    }
  }
  const ego = engine.screenObjects[0]!;
  let arrived = false;
  for (let i = 0; i < 200 && !arrived; i++) {
    engine.tick();
    arrived = engine.flags[201] === 1;
  }
  assert.equal(arrived, true, `ego ended at (${ego.x},${ego.y}) without reaching (67,128)`);
});

test("a border contact is visible to logic for exactly one cycle", () => {
  // Ego walks up from just below the default horizon (36): the movement pass
  // clamps it at 37 with edge code 1, the next cycle's logic sees v2 = 1 and
  // stops ego, and the following pass clears the code again (shipped
  // interpreters zero v2, v4 and v5 at the start of every movement pass).
  const engine = game(`
    if (!isset(f200)) { set(f200); ${setup} position(o0, 20, 40); assignn(v60, 1); set.dir(o0, v60); }
    assignv(v61, v2);
    if (equaln(v2, 1)) { assignn(v60, 0); set.dir(o0, v60); }
    return;
  `);
  const seen: number[] = [];
  for (let i = 0; i < 8; i++) {
    engine.tick();
    seen.push(engine.vars[61]!);
  }
  assert.equal(engine.screenObjects[0]!.y, 37, "clamped at the horizon");
  assert.equal(seen.filter((v) => v === 1).length, 1, `edge code seen once: ${seen}`);
  assert.equal(seen[seen.length - 1], 0, `cleared afterwards: ${seen}`);
});

test("object position conditions use the selected cel width", () => {
  const engine = game(`${setup}
    if (obj.in.box(o0, 20, 100, 21, 100)) { set(f60); }
    if (center.posn(o0, 21, 100, 21, 100)) { set(f61); }
    if (right.posn(o0, 21, 100, 21, 100)) { set(f62); }
    return;
  `);
  engine.tick();
  assert.deepEqual(Array.from(engine.flags.slice(60, 63)), [1, 1, 1]);
});

test("loop and view selection keep an index the new loop or view has, else fall back to 0", () => {
  const indices = (engine: Engine) => [engine.screenObjects[0]!.loop, engine.screenObjects[0]!.cel];
  // set.loop keeps the cel: Manhunter's knife game (logic 118) re-selects the
  // barker's loop 0 every cycle while waiting for his cel to come round.
  let engine = game(`${setup} set.cel(o0, 2); set.loop(o0, 0); return;`);
  engine.execute(0);
  assert.deepEqual(indices(engine), [0, 2]);
  // A loop without that many cels resets the cel to 0.
  engine = game(`${setup} set.cel(o0, 2); assignn(v60, 1); set.loop.v(o0, v60); return;`);
  engine.execute(0);
  assert.deepEqual(indices(engine), [1, 0]);
  // set.view keeps a loop and cel the new view has.
  engine = game(`${setup} set.cel(o0, 1); set.view(o0, 1); return;`);
  engine.execute(0);
  assert.deepEqual(indices(engine), [0, 1]);
  // A view with fewer loops resets the loop, and its loop's cel count applies.
  const single = buildView({ loops: [{ cels: [{ width: 2, height: 1, pixels: [5, 5] }] }] });
  engine = game(`${setup} load.view(2); set.loop(o0, 1); set.view(o0, 2); return;`);
  engine.patchResources([{ kind: "view", num: 2, payload: single }]);
  engine.execute(0);
  assert.deepEqual(indices(engine), [0, 0]);
  engine = game(`${setup} load.view(2); set.cel(o0, 2); set.view(o0, 2); return;`);
  engine.patchResources([{ kind: "view", num: 2, payload: single }]);
  engine.execute(0);
  assert.deepEqual(indices(engine), [0, 0]);
  // The direction-driven loop change goes through the same selection: an
  // out-of-range cel becomes 0 rather than the loop's last cel.
  const twoCels = buildView({
    loops: [
      {
        cels: [
          { width: 2, height: 1, pixels: [1, 1] },
          { width: 2, height: 1, pixels: [2, 2] },
          { width: 2, height: 1, pixels: [3, 3] },
        ],
      },
      {
        cels: [
          { width: 2, height: 1, pixels: [4, 4] },
          { width: 2, height: 1, pixels: [5, 5] },
        ],
      },
    ],
  });
  engine = game(
    `load.view(3); animate.obj(o0); set.view(o0, 3); position(o0, 20, 100); draw(o0);
     stop.cycling(o0); ignore.blocks(o0); set.cel(o0, 2); assignn(v60, 1); step.time(o0, v60); assignn(v6, 7); return;`,
  );
  engine.patchResources([{ kind: "view", num: 3, payload: twoCels }]);
  engine.tick();
  assert.deepEqual(indices(engine), [1, 0]);
});

test("a patched view repaints drawn objects; a shrunken view re-clamps their indexes", () => {
  // The keep-a-staged-VIEW path patches a view the room already draws — the
  // object must show the new pixels without a fresh load.view or set.view.
  const engine = game(setup);
  engine.execute(0);
  assert.equal(engine.getFrame().visual[100 * 160 + 20], 1);
  const repainted = buildView({
    loops: [
      {
        cels: [
          { width: 2, height: 1, pixels: [9, 9] },
          { width: 2, height: 1, pixels: [10, 10] },
          { width: 2, height: 1, pixels: [11, 11] },
        ],
      },
      { cels: [{ width: 2, height: 1, pixels: [12, 12] }] },
    ],
  });
  engine.patchResources([{ kind: "view", num: 1, payload: repainted }]);
  assert.equal(engine.getFrame().visual[100 * 160 + 20], 9);

  // An object parked on loop 1 survives a patch to a single-loop view by
  // falling back to loop 0 — the same clamp set.view applies.
  const selected = game(`${setup} set.loop(o0, 1); return;`);
  selected.execute(0);
  assert.equal(selected.screenObjects[0]!.loop, 1);
  const single = buildView({
    loops: [{ cels: [{ width: 2, height: 1, pixels: [13, 13] }] }],
  });
  selected.patchResources([{ kind: "view", num: 1, payload: single }]);
  assert.equal(selected.screenObjects[0]!.loop, 0);
  assert.equal(selected.getFrame().visual[100 * 160 + 20], 13);
});

// Text and graphics share one screen in the interpreters: a cel painted into
// the picture covers the text under its opaque pixels for good, a drawn view
// hides the older text under its painted pixels until it moves or is erased,
// and erasing or redrawing a view restores the pixels saved at its draw, so
// text written over it since then is gone. The engine keeps text in its own
// cell layer and masks the exact pixels a host presents. The demo
// pack's menu paints rows 0..9 black with clear.text.rect and then add.to.pic's
// its game cards over them; a Mother Goose demonstration redraws its speech
// bubble over the words it no longer wants.
test("graphics cover only the text pixels they paint", () => {
  // Picture row 0 is text row 0, so a cel at (20,100) covers column 5, row 12.
  const cell = (engine: Engine, row: number, col: number) =>
    engine.textCells[(row * 40 + col) * 2]!;
  const raw = (engine: Engine, row: number, col: number) => engine.textRow(row).charCodeAt(col);
  const chars = (engine: Engine, row: number) =>
    Array.from({ length: 9 }, (_, col) => cell(engine, row, col));
  const mask = (engine: Engine, y: number, x: number, width: number) =>
    Array.from(engine.getPresentation().windowOverlay.subarray(y * 320 + x, y * 320 + x + width));
  let engine = game(
    `configure.screen(0, 23, 24); load.view(1);
     clear.text.rect(10, 0, 14, 39, 0); add.to.pic(1, 0, 0, 20, 100, 15, 4);
     configure.screen(1, 23, 24); return;`,
  );
  engine.execute(0);
  assert.deepEqual(mask(engine, 100, 39, 6), [0, 255, 255, 255, 255, 0]);
  assert.deepEqual(mask(engine, 108, 40, 4), [0, 0, 0, 0], "the hole stays at its screen position");
  assert.deepEqual(mask(engine, 99, 40, 4), [0, 0, 0, 0], "the rest of the cell stays black");
  assert.equal(cell(engine, 12, 5), 0x20, "add.to.pic leaves the underlying cell in place");
  assert.equal(cell(engine, 12, 4), 0x20, "the cell beside it stays black");
  assert.equal(cell(engine, 11, 5), 0x20, "the row above stays black");
  // Only painted pixels cover: a cel whose pixels over the cell are all
  // transparent leaves the text alone.
  engine = game(
    `configure.screen(0, 23, 24); load.view(2);
     clear.text.rect(10, 0, 14, 39, 0); add.to.pic(2, 0, 0, 20, 100, 15, 0); return;`,
  );
  engine.patchResources([
    {
      kind: "view",
      num: 2,
      payload: buildView({
        loops: [
          {
            cels: [{ width: 8, height: 1, pixels: [0, 0, 0, 0, 3, 0, 3, 3], transparentColor: 0 }],
          },
        ],
      }),
    },
  ]);
  engine.execute(0);
  assert.equal(cell(engine, 12, 5), 0x20, "transparent pixels paint nothing");
  assert.deepEqual(
    mask(engine, 100, 40, 16),
    [0, 0, 0, 0, 0, 0, 0, 0, 255, 255, 0, 0, 255, 255, 255, 255],
    "even a transparent hole between painted pixels leaves text alone",
  );
  engine = game(`
    configure.screen(0, 23, 24); display(12, 5, "AB");
    assignn(v50, 1); load.pic(v50); overlay.pic(v50); return;
  `);
  engine.patchResources([
    {
      kind: "picture",
      num: 1,
      payload: Uint8Array.of(
        0xf0,
        6,
        0xf6,
        20,
        100,
        21,
        100,
        0xf1,
        0xf2,
        6,
        0xf6,
        22,
        100,
        23,
        100,
        0xff,
      ),
    },
  ]);
  engine.execute(0);
  assert.deepEqual(
    mask(engine, 100, 40, 8),
    [255, 255, 255, 255, 0, 0, 0, 0],
    "visual overlay strokes punch through text; priority-only strokes keep it",
  );
  // A view drawn over text hides it while it stands there; the text itself
  // stays and shows again once the view is erased. Text displayed after the
  // draw lies on top of the view.
  engine = game(
    `configure.screen(0, 23, 24); load.view(1); animate.obj(o0); set.view(o0, 1);
     position(o0, 20, 100); display(12, 5, "AB"); draw(o0); stop.update(o0);
     display(12, 7, "CD"); return;`,
  );
  engine.execute(0);
  assert.deepEqual(chars(engine, 12).slice(5, 9), [0x41, 0x42, 0x43, 0x44]);
  assert.deepEqual(mask(engine, 100, 39, 6), [0, 255, 255, 255, 255, 0]);
  assert.equal(raw(engine, 12, 5), 0x41, "the hidden cell is still written");
  engine = game(
    `configure.screen(0, 23, 24); load.view(1); animate.obj(o0); set.view(o0, 1);
     position(o0, 20, 100); display(12, 5, "AB"); draw(o0); stop.update(o0); erase(o0); return;`,
  );
  engine.execute(0);
  assert.deepEqual(chars(engine, 12).slice(5, 7), [0x41, 0x42], "erase uncovers older text");
  assert.deepEqual(mask(engine, 100, 40, 4), [0, 0, 0, 0]);
  // Text written over a drawn view is lost when the view is erased: the
  // pixels saved at the draw come back without it.
  engine = game(
    `configure.screen(0, 23, 24); load.view(1); animate.obj(o0); set.view(o0, 1);
     position(o0, 20, 100); draw(o0); stop.update(o0); display(12, 5, "AB"); erase(o0); return;`,
  );
  engine.execute(0);
  assert.deepEqual(
    mask(engine, 100, 39, 6),
    [0, 255, 255, 255, 255, 0],
    "erase repaints under the view",
  );
  assert.deepEqual(mask(engine, 101, 40, 4), [0, 0, 0, 0]);
  // An updating view is erased and redrawn in the same cycle's object pass,
  // so text the logic writes over it never reaches the frame; text it walks
  // onto later is hidden while covered and returns behind it.
  engine = game(
    `configure.screen(0, 23, 24); load.view(1); animate.obj(o0); set.view(o0, 1);
     position(o0, 20, 100); draw(o0); display(12, 5, "AB"); return;`,
  );
  engine.tick();
  assert.deepEqual(
    mask(engine, 100, 39, 6),
    [0, 255, 255, 255, 255, 0],
    "an updating view repaints it",
  );
  engine = game(
    `configure.screen(0, 23, 24); load.view(1);
     if (isset(f5)) { display(12, 6, "XY"); animate.obj(o0); set.view(o0, 1); position(o0, 20, 100); ignore.blocks(o0); draw(o0); assignn(v60, 1); step.size(o0, v60); }
     if (equaln(v50, 0)) { assignn(v50, 1); assignn(v6, 3); }
     return;`,
  );
  engine.tick();
  assert.deepEqual(chars(engine, 12).slice(6, 8), [0x58, 0x59], "not yet covered");
  for (let i = 0; i < 8 && engine.screenObjects[0]!.x < 24; i++) engine.tick();
  assert.equal(mask(engine, 100, 48, 1)[0], 255, "hidden while the view stands on it");
  assert.equal(raw(engine, 12, 6), 0x58, "but not erased");
  for (let i = 0; i < 20 && engine.screenObjects[0]!.x < 32; i++) engine.tick();
  assert.deepEqual(chars(engine, 12).slice(6, 8), [0x58, 0x59], "back once the view has passed");
  assert.deepEqual(
    mask(engine, 100, 48, 16),
    Array<number>(16).fill(0),
    "the moving view leaves no stale holes",
  );
});

test("views hide game text by the rules of the screen they share", () => {
  const cell = (engine: Engine, row: number, col: number) =>
    engine.textCells[(row * 40 + col) * 2]!;
  // A text screen shows no views, so a view drawn over older text hides
  // nothing there.
  let engine = game(
    `configure.screen(0, 23, 24); load.view(1); text.screen(); display(12, 5, "AB");
     animate.obj(o1); set.view(o1, 1); position(o1, 20, 100); draw(o1); stop.update(o1); return;`,
  );
  engine.execute(0);
  assert.equal(cell(engine, 12, 5), 0x41, "text mode shows every caption");
  // An erase restores the rectangle saved at the draw, not where the object
  // stands now: position moved it before the erase.
  engine = game(
    `configure.screen(0, 23, 24); load.view(1); animate.obj(o0); set.view(o0, 1);
     position(o0, 20, 100); draw(o0); stop.update(o0); display(12, 5, "AB"); display(12, 15, "CD");
     position(o0, 60, 100); erase(o0); return;`,
  );
  engine.execute(0);
  const overlay = engine.getPresentation().windowOverlay;
  assert.equal(overlay[100 * 320 + 40], 255, "text over the drawn rectangle is gone");
  assert.equal(overlay[100 * 320 + 120], 0, "no hole where the object merely moved");
  assert.equal(cell(engine, 12, 15), 0x43, "text where the object merely moved to stays");
  // A window saves and restores the cells with their age: text a view hid
  // before the window is still hidden after it.
  // Text and the view over its first cell both sit inside the "Hi" window.
  const box = placeWindow(["Hi"], 0);
  const row = box.top + 1;
  const col = box.left + 1;
  engine = game(
    `configure.screen(0, 23, 24); load.view(1); animate.obj(o0); set.view(o0, 1);
     position(o0, ${col * 4}, ${row * 8 + 4}); display(${row}, ${col}, "AB"); draw(o0); stop.update(o0);
     print("Hi"); return;`,
  );
  engine.execute(0);
  assert.equal(engine.modalKind, "print");
  assert.equal(engine.textRow(row).slice(col, col + 2), "Hi");
  engine.ackPrint();
  assert.equal(engine.modalKind, null);
  assert.equal(
    engine.getPresentation().windowOverlay[(row * 8 + 4) * 320 + col * 8],
    255,
    "still hidden under the view after the window",
  );
  assert.equal(cell(engine, row, col + 1), 0x42);
});

test("a restore snapshots each view's saved rectangle at its restored position", () => {
  // restore.game rebuilds the screen with every object where the save left it,
  // so the rectangle its next erase restores is that one, not where the object
  // stood before the restore. A caption written over the old spot after the
  // restore has to survive the first update pass.
  const cell = (engine: Engine, row: number, col: number) =>
    engine.textCells[(row * 40 + col) * 2]!;
  const container = createContainer();
  container.putResource(
    "logic",
    0,
    assembleLogic(
      `if (!isset(f200)) { set(f200); assignn(v0, 1); new.room.v(v0); } call.v(v0); return;`,
      { dictionary: new Map() },
    ).payload,
  );
  container.putResource(
    "logic",
    1,
    assembleLogic(
      `if (isset(f5)) {
         configure.screen(0, 23, 24); load.view(1); animate.obj(o1); set.view(o1, 1);
         position(o1, 20, 100); draw(o1);
       }
       if (isset(f100)) { reset(f100); position(o1, 60, 100); }
       if (isset(f101)) { reset(f101); display(12, 15, "CD"); }
       return;`,
      { dictionary: new Map() },
    ).payload,
  );
  container.putResource(
    "view",
    1,
    buildView({ loops: [{ cels: [{ width: 2, height: 1, pixels: [1, 1] }] }] }),
  );
  const engine = new Engine(container, host, undefined, { profile: "2.936" });
  engine.tick();
  engine.tick();
  assert.equal(engine.screenObjects[1]!.x, 20);
  const image = engine.serialize();
  engine.flags[100] = 1;
  engine.tick();
  engine.tick();
  assert.equal(engine.screenObjects[1]!.x, 60, "the view moved on after the save");
  engine.restoreImage(image);
  assert.equal(engine.screenObjects[1]!.x, 20, "the restore put it back");
  engine.flags[101] = 1;
  engine.tick();
  assert.equal(cell(engine, 12, 15), 0x43, "a caption over the pre-restore spot stays");
  assert.equal(cell(engine, 12, 16), 0x44);
});

for (const [front, back] of [
  [0, 1],
  [1, 0],
  [255, 0],
])
  test(`only the final view owner hides text (front o${front}, back o${back})`, () => {
    const engine = game(`
    configure.screen(0, 23, 24); load.view(1);
    animate.obj(o${front}); set.view(o${front}, 1); ignore.objs(o${front}); position(o${front}, 20, 100);
    set.priority(o${front}, 15); draw(o${front}); stop.update(o${front});
    display(12, 5, "A");
    animate.obj(o${back}); set.view(o${back}, 1); ignore.objs(o${back}); set.loop(o${back}, 1); position(o${back}, 20, 100);
    set.priority(o${back}, 14); draw(o${back}); stop.update(o${back});
    return;
  `);
    engine.execute(0);
    const frame = engine.getFrame();
    assert.equal(frame.visual[100 * 160 + 20], 1, "the priority-15 view occludes the later one");
    assert.equal(engine.textCells[(12 * 40 + 5) * 2], 65, "text remains above the earlier draw");
    assert.deepEqual(engine.getFrame(), frame, "reading text cannot mutate composition");
    const presentation = engine.getPresentation();
    assert.deepEqual(presentation.visual, frame.visual);
    assert.deepEqual(presentation.priority, frame.priority);
    assert.deepEqual(presentation.text, engine.textCells);
    assert.deepEqual(
      presentation.windowOverlay.slice(100 * 320 + 40, 100 * 320 + 44),
      Uint8Array.of(0, 0, 0, 0),
      "the later, occluded draw leaves the text visible",
    );
    assert.ok(presentation.visual.buffer instanceof ArrayBuffer);
    assert.ok(presentation.priority.buffer instanceof ArrayBuffer);
    assert.ok(presentation.text.buffer instanceof ArrayBuffer);
    const transferred = structuredClone(presentation, {
      transfer: [
        presentation.visual.buffer,
        presentation.priority.buffer,
        presentation.text.buffer,
      ],
    });
    assert.deepEqual(
      engine.getPresentation(),
      transferred,
      "host transfers cannot detach engine state",
    );
  });

for (const action of ["end.of.loop", "reverse.loop"]) {
  test(`${action} resumes a stopped object's updates and reaches its completion flag`, () => {
    const start = action === "end.of.loop" ? 0 : 2;
    const finish = action === "end.of.loop" ? 2 : 0;
    const engine = game(
      `if (!isset(f200)) {
      set(f200); ${setup} set.cel(o0, ${start}); stop.update(o0);
      ${action}(o0, f60);
    } return;`,
      "2.917",
    );
    engine.tick();
    assert.equal(engine.screenObjects[0]!.earlierPartition, false);
    assert.equal(engine.flags[60], 0, "startup delay does not finish the animation");
    engine.tick();
    engine.tick();
    assert.equal(engine.flags[60], 1, "the final cel releases the waiting script");
    assert.equal(engine.screenObjects[0]!.cel, finish);
    assert.equal(engine.screenObjects[0]!.cycling, false);
  });
}

// Object-record bytes 0x27..0x2a are one shared parameter bank: move.obj
// writes [targetX, targetY, savedStep, flag], follow.ego writes [threshold,
// flag, 255] leaving the last byte, and end.of.loop/reverse.loop write their
// completion flag into the first byte, which the wander countdown also
// occupies (docs/fidelity.md, "Original motion and animation audit").

test("normal.cycle and reverse.cycle resume cycling with cadence and partition untouched", () => {
  // The countdown frozen at one by stop.cycling resumes there: the cel
  // advances on the first update after normal.cycle, not a fresh interval.
  const engine = game(`if (!isset(f200)) {
    set(f200); ${setup} assignn(v60, 3); cycle.time(o0, v60); start.cycling(o0);
  }
  if (isset(f201)) { reset(f201); stop.cycling(o0); }
  if (isset(f202)) { reset(f202); normal.cycle(o0); }
  if (isset(f203)) { reset(f203); reverse.cycle(o0); }
  return;`);
  engine.tick(); // setup runs; cadence 3 -> 2
  engine.tick(); // cadence 2 -> 1
  engine.flags[201] = 1;
  engine.tick(); // stop.cycling freezes the count at 1, cel 0
  engine.tick();
  assert.equal(engine.screenObjects[0]!.cel, 0);
  engine.flags[202] = 1;
  engine.tick(); // normal.cycle re-enables; count 1 -> 0 advances the cel
  const o = engine.screenObjects[0]!;
  assert.equal(o.cycling, true, "normal.cycle resumes a stopped cycle");
  assert.equal(o.cycleMode, 0);
  assert.equal(o.cel, 1, "the frozen cadence counter resumed, not reset");
  engine.flags[201] = 1;
  engine.tick(); // freeze again at a full count of 3, cel 1
  engine.flags[203] = 1;
  engine.tick();
  assert.equal(o.cycling, true, "reverse.cycle resumes a stopped cycle");
  assert.equal(o.cycleMode, 1);
  engine.tick();
  engine.tick();
  assert.equal(o.cel, 0, "reverse walks the cels back");
});

test("normal.cycle after stop.update keeps the stopped partition", () => {
  const engine = game(`${setup} stop.update(o0); normal.cycle(o0); return;`);
  engine.execute(0);
  const o = engine.screenObjects[0]!;
  assert.equal(o.cycling, true);
  assert.equal(o.cycleMode, 0);
  assert.equal(o.earlierPartition, true, "normal.cycle does not reselect updating");
});

for (const [request, expected] of [
  [0, 4],
  [1, 4],
  [4, 4],
  [5, 5],
  [255, 255],
] as const) {
  test(`follow.ego captures max(request ${request}, step 4) = ${expected} and closes a 3-pixel gap`, () => {
    // Ego three pixels right of the follower on the same baseline: the
    // captured threshold must complete on the next eligible follow update.
    // stop.update first — follow.ego itself selects the updating partition.
    const engine = game(`if (!isset(f200)) { set(f200); ${setup}
      animate.obj(o1); set.view(o1, 1); ignore.objs(o1); position(o1, 20, 100); draw(o1);
      assignn(v60, 4); step.size(o1, v60); assignn(v61, 1); step.time(o1, v61); position(o0, 23, 100);
      stop.update(o1); follow.ego(o1, ${request}, f60);
    } return;`);
    engine.tick();
    const o = engine.screenObjects[1]!;
    assert.equal(o.earlierPartition, false, "follow.ego selects updating");
    assert.deepEqual(
      [...o.paramBank],
      [expected, 60, 255, 0],
      "the bank holds threshold, flag and a 255 retry",
    );
    engine.tick();
    assert.equal(engine.flags[60], 1, "the next eligible follow update completes");
  });
}

test("move.obj and move.obj.v select the updating partition", () => {
  const engine = game(`if (!isset(f200)) { set(f200);
    load.view(1); animate.obj(o1); set.view(o1, 1); ignore.objs(o1); position(o1, 10, 100); draw(o1);
    assignn(v60, 1); step.time(o1, v60); stop.update(o1); move.obj(o1, 30, 100, 2, f62);
  } return;`);
  engine.tick();
  assert.equal(engine.screenObjects[1]!.earlierPartition, false);
  for (let i = 0; i < 20 && engine.flags[62] === 0; i++) engine.tick();
  assert.equal(engine.flags[62], 1, "a reselected object actually travels");
  assert.equal(engine.screenObjects[1]!.x, 30);

  const indirect = game(`if (!isset(f200)) { set(f200);
    load.view(1); animate.obj(o1); set.view(o1, 1); ignore.objs(o1); position(o1, 10, 100); draw(o1);
    assignn(v60, 30); assignn(v61, 100); assignn(v62, 2); assignn(v63, 1); step.time(o1, v63);
    stop.update(o1); move.obj.v(o1, v60, v61, v62, f62);
  } return;`);
  indirect.tick();
  assert.equal(indirect.screenObjects[1]!.earlierPartition, false);
  for (let i = 0; i < 20 && indirect.flags[62] === 0; i++) indirect.tick();
  assert.equal(indirect.flags[62], 1);
});

const bankActor = `load.view(1); animate.obj(o1); set.view(o1, 1); ignore.objs(o1);
  position(o1, 10, 80); draw(o1); assignn(v60, 4); step.size(o1, v60); assignn(v61, 1); step.time(o1, v61); cycle.time(o1, v61);`;

test("move.obj then end.of.loop: the flag byte overwrites the destination", () => {
  const engine = game(`if (!isset(f200)) { set(f200); ${bankActor}
    move.obj(o1, 90, 80, 2, f62); end.of.loop(o1, f61);
  } return;`);
  engine.tick();
  const o = engine.screenObjects[1]!;
  assert.deepEqual([...o.paramBank], [61, 80, 4, 62], "the shared bank's four bytes");
  for (let i = 0; i < 60 && engine.flags[62] === 0; i++) engine.tick();
  assert.equal(o.x, 60, "the destination became 61, inside the step-2 band");
  assert.equal(engine.flags[62], 1);
  assert.equal(engine.flags[61], 1, "loop completion read the same first byte");
});

test("end.of.loop then move.obj: completion reports the motion's target byte", () => {
  const engine = game(`if (!isset(f200)) { set(f200); ${bankActor} set.cel(o1, 1);
    end.of.loop(o1, f61); move.obj(o1, 90, 80, 2, f62);
  } return;`);
  engine.tick();
  const o = engine.screenObjects[1]!;
  assert.deepEqual([...o.paramBank], [90, 80, 4, 62]);
  for (let i = 0; i < 60 && engine.flags[62] === 0; i++) engine.tick();
  assert.equal(o.x, 90);
  assert.equal(engine.flags[62], 1);
  assert.equal(engine.flags[90], 1, "cel-2 completion set the byte now holding 90");
  assert.equal(engine.flags[61], 0, "f61 was overwritten before completion read it");
});

for (const order of ["move-then-loop", "loop-then-move"] as const) {
  test(`reverse.loop shares the bank (${order}) and completes at cel 0`, () => {
    const engine = game(`if (!isset(f200)) { set(f200); ${bankActor} set.cel(o1, 2);
      ${
        order === "move-then-loop"
          ? "move.obj(o1, 90, 80, 2, f62); reverse.loop(o1, f61);"
          : "reverse.loop(o1, f61); move.obj(o1, 90, 80, 2, f62);"
      }
    } return;`);
    engine.tick();
    const o = engine.screenObjects[1]!;
    assert.deepEqual(
      [...o.paramBank],
      order === "move-then-loop" ? [61, 80, 4, 62] : [90, 80, 4, 62],
    );
    for (let i = 0; i < 60 && engine.flags[62] === 0; i++) engine.tick();
    assert.equal(o.cel, 0, "reverse.loop completes at cel 0");
    if (order === "move-then-loop") {
      assert.equal(o.x, 60);
      assert.equal(engine.flags[61], 1);
    } else {
      assert.equal(o.x, 90);
      assert.equal(engine.flags[90], 1);
      assert.equal(engine.flags[61], 0);
    }
  });
}

test("flag index zero survives a save and still completes", () => {
  // o1, not ego: the footprint scan rewrites f0/f3 on object 0 only. The
  // record's zero byte must restore as the armed flag, not an absent one.
  const engine = game(`if (!isset(f200)) { set(f200); ${bankActor} end.of.loop(o1, f0); } return;`);
  engine.tick();
  engine.restoreImage(engine.serialize());
  for (let i = 0; i < 6 && engine.flags[0] === 0; i++) engine.tick();
  assert.equal(engine.flags[0], 1, "f0 latched at the terminal cel after restore");
});

test("the shared bank serializes into record bytes 0x27..0x2a and resumes both orderings", () => {
  const build = (sequence: string) =>
    game(`if (!isset(f200)) { set(f200); ${bankActor} set.cel(o1, 1); ${sequence} } return;`);
  for (const [sequence, bank, arriveX, loopFlag, deadFlag] of [
    ["move.obj(o1, 90, 80, 2, f62); end.of.loop(o1, f61);", [61, 80, 4, 62], 60, 61, 90],
    ["end.of.loop(o1, f61); move.obj(o1, 90, 80, 2, f62);", [90, 80, 4, 62], 90, 90, 61],
  ] as const) {
    const engine = build(sequence);
    engine.tick();
    engine.tick();
    const image = engine.serialize();
    const record = decodeSave(image, PROFILES["2.936"]).objects[1]!;
    assert.deepEqual(record.motionParams, bank, `record bytes after ${sequence}`);
    engine.restoreImage(image);
    assert.deepEqual(
      [...engine.screenObjects[1]!.paramBank],
      bank,
      "the restore returns the same four bytes",
    );
    for (let i = 0; i < 60 && engine.flags[62] === 0; i++) engine.tick();
    assert.equal(engine.screenObjects[1]!.x, arriveX);
    assert.equal(engine.flags[loopFlag], 1, `f${loopFlag} is the flag the byte names`);
    assert.equal(engine.flags[deadFlag], 0);
  }
});
