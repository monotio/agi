import { test } from "node:test";
import assert from "node:assert/strict";
import { createContainer } from "../src/container/container.ts";
import { assembleLogic } from "../src/logic/assembler.ts";
import { Engine, type EngineHost } from "../src/runtime/engine.ts";
import { AGI_KEY } from "../src/runtime/keys.ts";
import { PROFILES, type ProfileId } from "../src/runtime/profile.ts";
import { exportOriginalSav } from "../src/runtime/savFile.ts";

// docs/fidelity.md "Original click-to-walk": the Amiga and IIgs interpreters
// start ego's click-move on a left-button-down. Expected targets are worked
// by hand from the starter: x = click x / 2 - ego width / 2 (+ nudge),
// y = click y - play-area top (+ nudge).

const DICT = new Map<string, number>();

class ClickHost implements EngineHost {
  keys: number[] = [];
  clicks: [number, number][] = [];
  print(): void {}
  displayAt(): void {}
  statusLine(): void {}
  takeInputLine(): string | null {
    return null;
  }
  takeKeys(): number[] {
    return this.keys.splice(0);
  }
  takePointerClicks(): [number, number][] {
    return this.clicks.splice(0);
  }
}

/** 1 loop, `cels` identical frames: a solid width x height block of color 5. */
function solidView(width: number, height: number, cels = 1): Uint8Array {
  const rowBytes = Array.from({ length: height }, () => [0x50 | width, 0]).flat();
  const celSize = 3 + rowBytes.length;
  const loopHeaderSize = 1 + cels * 2;
  const celOffsets = Array.from({ length: cels }, (_, i) => {
    const off = loopHeaderSize + i * celSize;
    return [off & 0xff, (off >> 8) & 0xff];
  }).flat();
  const celPayloads = Array.from({ length: cels }, () => [width, height, 0, ...rowBytes]).flat();
  return new Uint8Array([0, 0, 1, 0, 0, 7, 0, cels, ...celOffsets, ...celPayloads]);
}

/**
 * Ego is a 4-pixel-wide block at (20, 100) on a blank picture; a cold boot
 * zeroes object records, so the setup sets step size and time to 1.
 * Logic 0 mirrors click.move.pending into f221 where the profile has it, and
 * `after` runs every cycle after the setup.
 */
function boot(profile: ProfileId, after = "", cels = 1) {
  const pending = PROFILES[profile].condition0x13 === "click-move";
  const pcAccept = PROFILES[profile].clickMove === "none" ? "accept.input();" : "";
  const source = `
    if (!isset(f200)) {
      set(f200);
      configure.screen(1, 22, 0);
      load.pic(v250); overlay.pic(v250); show.pic();
      animate.obj(o0); load.view(0); set.view(o0, 0); position(o0, 20, 100);
      assignn(v251, 1); step.size(o0, v251); step.time(o0, v251); draw(o0);
      ${pcAccept}
    }
    ${pending ? "reset(f221); if (click.move.pending()) { set(f221); }" : ""}
    ${after}
    return;
  `;
  const container = createContainer();
  container.putResource(
    "logic",
    0,
    assembleLogic(source, { dictionary: DICT, profile: PROFILES[profile] }).payload,
  );
  container.putResource("picture", 0, Uint8Array.of(0xff));
  container.putResource("view", 0, solidView(4, 10, cels));
  const host = new ClickHost();
  const engine = new Engine(container, host, DICT, { profile });
  engine.tick();
  return { engine, host, ego: engine.screenObjects[0]! };
}

function run(engine: Engine, cycles: number): void {
  for (let i = 0; i < cycles; i++) engine.tick();
}

test("a click on 2.31x walks ego to the click and hands control back", () => {
  const { engine, host, ego } = boot("amiga-2.316");
  // Screen (161, 108): target x = 80 - 2 = 78; y = 108 - 8 (display base row 1) = 100.
  host.clicks.push([161, 108]);
  engine.tick();
  assert.equal(ego.motionMode, 4, "the click starts click-move");
  assert.equal(engine.flags[221], 1, "click.move.pending sees it the same cycle");
  assert.equal(engine.flags[19], 1, "the 2.31x click sets f19");
  assert.deepEqual(ego.paramBank.slice(0, 3), [78, 100, 1], "target and saved step");
  run(engine, 80);
  assert.equal(ego.x, 78);
  assert.equal(ego.y, 100);
  assert.equal(ego.motionMode, 0, "arrival ends click-move");
  assert.equal(engine.flags[221], 0);
  assert.equal(engine.vars[6], 0, "arrival clears ego's heading");
  assert.equal(engine.movementControlEnabled, true);
});

test("mouse.posn reports the last click, X halved, Y unadjusted", () => {
  const { engine, host } = boot("amiga-2.316", "mouse.posn(v100, v101);");
  assert.deepEqual([engine.vars[100], engine.vars[101]], [0, 0], "no click yet");
  host.clicks.push([161, 108]);
  engine.tick();
  assert.deepEqual([engine.vars[100], engine.vars[101]], [80, 108]);
});

test("the nudge is two zero-extended bytes added to every later click", () => {
  const { engine, host, ego } = boot("amiga-2.316", "adj.ego.move.to.x.y(255, 2);");
  assert.deepEqual([...engine.clickMoveNudge], [255, 2]);
  host.clicks.push([161, 108]);
  engine.tick();
  assert.deepEqual(ego.paramBank.slice(0, 2), [78 + 255, 100 + 2]);
});

test("a click in the status line stores a negative target word", () => {
  const { engine, host, ego } = boot("amiga-2.316");
  // y = 0 - 8 = -8 -> 0xfff8; nothing clamps the target.
  host.clicks.push([161, 0]);
  engine.tick();
  assert.equal(ego.paramBank[1], 0xfff8);
  run(engine, 3);
  assert.ok(ego.y < 100, "ego heads up toward the negative target");
});

test("a text window blocks the walk but 2.31x still latches the click", () => {
  const { engine, host, ego } = boot(
    "amiga-2.316",
    'if (!isset(f201)) { set(f201); set(f15); print("Hello"); } mouse.posn(v100, v101);',
  );
  engine.tick();
  assert.equal(engine.modalOpen, true, "the non-blocking window is up");
  host.clicks.push([161, 108]);
  engine.tick();
  assert.equal(ego.motionMode, 0);
  assert.equal(engine.flags[19], 1);
  assert.deepEqual([engine.vars[100], engine.vars[101]], [80, 108]);
});

test("program control ignores the click", () => {
  const { engine, host, ego } = boot("amiga-2.316", "program.control();");
  host.clicks.push([161, 108]);
  engine.tick();
  assert.equal(ego.motionMode, 0);
});

test("a direction key under player control cancels the walk", () => {
  const { engine, host, ego } = boot("amiga-2.316");
  host.clicks.push([161, 108]);
  engine.tick();
  assert.equal(ego.motionMode, 4);
  host.keys.push(AGI_KEY.UP);
  engine.tick();
  assert.equal(ego.motionMode, 0);
});

test("reaching the screen edge does not end the walk", () => {
  // Target x = 0 - 2 = -2: ego walks into the left edge and keeps click-move
  // (the edge handler completes only move.obj).
  const { engine, host, ego } = boot("amiga-2.316");
  host.clicks.push([0, 108]);
  run(engine, 40);
  assert.equal(ego.x, 0);
  assert.equal(engine.vars[2], 4, "the left edge is reported");
  assert.equal(ego.motionMode, 4);
});

test("new.room cancels a pending walk and clears ego's heading", () => {
  const { engine, host, ego } = boot(
    "amiga-2.316",
    "if (isset(f202)) { reset(f202); new.room(0); }",
  );
  host.clicks.push([161, 108]);
  run(engine, 2);
  assert.equal(ego.motionMode, 4);
  engine.flags[202] = 1;
  engine.tick();
  assert.equal(ego.motionMode, 0);
  assert.equal(engine.vars[6], 0);
});

test("earlier Amiga builds walk on a click without the 2.31x bookkeeping", () => {
  for (const id of ["amiga-2.082", "amiga-2.176", "amiga-2.202"] as const) {
    const { engine, host, ego } = boot(id);
    host.clicks.push([161, 108]);
    engine.tick();
    assert.equal(ego.motionMode, 4, id);
    assert.deepEqual(ego.paramBank.slice(0, 2), [78, 100], id);
    assert.equal(engine.flags[19], 0, id);
    assert.deepEqual([engine.pointerX, engine.pointerY], [0, 0], id);
  }
});

test("the IIgs ignores clicks on the menu bar rows", () => {
  const { engine, host, ego } = boot("iigs-1.014");
  host.clicks.push([161, 7]);
  engine.tick();
  assert.equal(ego.motionMode, 0, "row 7 is the menu bar");
  host.clicks.push([161, 108]);
  engine.tick();
  assert.equal(ego.motionMode, 4);
  assert.deepEqual(ego.paramBank.slice(0, 2), [78, 100]);
  assert.equal(engine.flags[19], 0);
});

// README "Click to walk": the PC interpreters had no pointer, and the app
// passes a PC click only while that setting is on. A click that reaches a PC
// engine steers ego to the spot in normal player motion and stops on arrival
// without mutating authentic PC motionMode or paramBank bytes.
test("a click the host passes on PC walks ego to the spot and stops there", () => {
  for (const id of ["3.002.149", "2.936"] as const) {
    const { engine, host, ego } = boot(id);
    host.clicks.push([161, 108]);
    engine.tick();
    assert.equal(ego.motionMode, 0, `${id}: PC motionMode stays MOTION_NORMAL`);
    assert.equal(engine.vars[6], 3, `${id}: ego heads east toward target`);
    run(engine, 80);
    assert.deepEqual([ego.x, ego.y], [78, 100], id);
    assert.equal(ego.motionMode, 0, `${id}: arrival ends the walk`);
    assert.equal(engine.vars[6], 0, `${id}: ego stands still`);
    assert.equal(engine.flags[19], 0, `${id}: no 2.31x bookkeeping`);
    assert.deepEqual([engine.pointerX, engine.pointerY], [0, 0], id);
  }
});

test("a direction key cancels a PC click walk, on the early PC builds too", () => {
  for (const id of ["3.002.149", "2.089"] as const) {
    const { engine, host, ego } = boot(id);
    host.clicks.push([161, 108]);
    engine.tick();
    assert.equal(ego.x, 21, id);
    // Pressing RIGHT while heading RIGHT (3) toggles v6 to 0 and cancels the walk.
    host.keys.push(AGI_KEY.RIGHT);
    engine.tick();
    assert.equal(engine.vars[6], 0, id);
    const stoppedX = ego.x;
    run(engine, 10);
    assert.equal(ego.x, stoppedX, `${id}: walk stays cancelled`);
  }
});

test("program control and prevent.input ignore a PC click", () => {
  for (const script of ["program.control();", "prevent.input();"] as const) {
    const { engine, host, ego } = boot("3.002.149", script);
    host.clicks.push([161, 108]);
    run(engine, 5);
    assert.deepEqual([ego.x, ego.y], [20, 100], script);
    assert.equal(engine.vars[6], 0, script);
  }
});

test("a PC click during end.of.loop preserves the completion flag instead of clobbering paramBank", () => {
  const { engine, host, ego } = boot(
    "2.936",
    "if (!isset(f201)) { set(f201); cycle.time(o0, v251); end.of.loop(o0, f240); }",
    4,
  );
  engine.tick();
  assert.equal(engine.flags[240], 0);
  // Click target X is 78; must never overwrite end.of.loop's completion flag 240.
  host.clicks.push([161, 108]);
  run(engine, 80);
  assert.equal(engine.flags[240], 1, "end.of.loop sets its own completion flag f240");
  assert.equal(engine.flags[78], 0, "target X 78 never clobbers f78");
  assert.deepEqual([ego.x, ego.y], [78, 100]);
  assert.equal(engine.vars[6], 0);
});

test("restoring a mid-walk PC save at negative target X preserves westward walk", () => {
  const { engine, host, ego } = boot("2.936");
  // Click (0, 108) with 4-px-wide ego -> signed target X = 0 - 2 = -2.
  host.clicks.push([0, 108]);
  engine.tick();
  assert.equal(ego.x, 19);

  const autosave = engine.autosaveImage();
  assert.ok(autosave);
  const nativeSave = engine.serialize();

  // Live tick advances west to x = 18.
  engine.tick();
  assert.equal(ego.x, 18, "live tick steps west from 19 to 18");

  // Restored browser autosave preserves exact pcWalkTarget = [-2, 100] and steps west to 18, then 0.
  const restoredHost = boot("2.936").engine;
  restoredHost.restoreImage(autosave);
  restoredHost.tick();
  assert.equal(restoredHost.screenObjects[0]!.x, 18, "restored autosave steps west to 18, not 20");
  run(restoredHost, 30);
  assert.equal(restoredHost.screenObjects[0]!.x, 0);

  // Restored authentic DOS save.game image also keeps westward heading 7 instead of reversing to 20.
  const restoredDos = boot("2.936").engine;
  try {
    restoredDos.applyRestore(nativeSave);
  } catch {
    // applyRestore unwinds via ContinuationAbort
  }
  restoredDos.tick();
  assert.equal(restoredDos.screenObjects[0]!.x, 18, "authentic DOS save does not reverse east");
});

test("exporting an original DOS .SAV mid-walk on PC succeeds without motionMode 4 rejection", () => {
  const { engine, host, ego } = boot("2.936");
  host.clicks.push([0, 108]);
  engine.tick();
  assert.equal(ego.x, 19);
  const sav = exportOriginalSav(engine, "Mid-walk");
  assert.ok(sav.length > 0);
});

test("program.control cancels an active PC walk without restoring player control, while repeated player.control keeps walking", () => {
  // 1. Calling program.control() once mid-walk stops the host walk and never restores player control.
  const takeover = boot("2.936", "if (isset(f205)) { reset(f205); program.control(); }");
  takeover.host.clicks.push([161, 108]);
  takeover.engine.tick();
  assert.equal(takeover.ego.x, 21);
  takeover.engine.flags[205] = 1;
  takeover.engine.tick();
  const stoppedX = takeover.ego.x;
  assert.equal(takeover.engine.movementControlEnabled, false);
  run(takeover.engine, 80);
  assert.equal(takeover.ego.x, stoppedX, "ego stops instead of continuing to old destination");
  assert.equal(
    takeover.engine.movementControlEnabled,
    false,
    "player control is never silently restored",
  );

  // 2. Calling player.control() every cycle keeps pcWalkTarget intact and stops at target x = 23.
  const repeated = boot("2.936", "player.control();");
  repeated.host.clicks.push([51, 108]);
  run(repeated.engine, 12);
  assert.deepEqual([repeated.ego.x, repeated.ego.y], [23, 100]);
  assert.equal(repeated.engine.vars[6], 0);

  // 3. Scripted repositioning, motion commands, erase, and prevent.input cancel an active PC walk.
  for (const [label, command, expectedX] of [
    ["prevent.input", "prevent.input();", 21],
    ["stop.motion", "stop.motion(o0);", 21],
    ["position", "position(o0, 40, 100);", 40],
    ["reposition.to", "reposition.to(o0, 40, 100);", 40],
  ] as const) {
    const session = boot("2.936", `if (isset(f205)) { reset(f205); ${command} }`);
    session.host.clicks.push([161, 108]);
    session.engine.tick();
    assert.equal(session.ego.x, 21, label);
    session.engine.flags[205] = 1;
    run(session.engine, 20);
    assert.equal(session.ego.x, expectedX, `${label} cancels active PC walk`);
  }
});

test("arrival preserves a scripted step.size change made during a PC click walk", () => {
  const { engine, host, ego } = boot(
    "2.936",
    "if (isset(f205)) { reset(f205); assignn(v252, 3); step.size(o0, v252); }",
  );
  host.clicks.push([161, 108]);
  engine.tick();
  assert.equal(ego.stepSize, 1);
  engine.flags[205] = 1;
  run(engine, 40);
  assert.equal(engine.vars[6], 0, "ego arrived and stopped");
  assert.ok(Math.abs(ego.x - 78) < 3, `arrived within step size 3 (x=${ego.x})`);
  assert.equal(ego.y, 100);
  assert.equal(ego.stepSize, 3, "arrival keeps scripted step size 3");
});

test("a PC click on the status row or prompt rows is ignored instead of wrapping or marching to an edge", () => {
  // With configure.screen(1, 22, 0), the 168-row play area occupies y = 8..175.
  const { engine, host, ego } = boot("2.936");
  for (const y of [0, 2, 7, 176, 180, 199]) {
    host.clicks.push([161, y]);
    engine.tick();
    assert.equal(engine.vars[6], 0, `y=${y} outside play area must not start walk`);
    run(engine, 5);
    assert.deepEqual([ego.x, ego.y], [20, 100], `y=${y} leaves ego stationary`);
  }

  // Exact play-area top and bottom pixels (y = 8 -> 0, y = 175 -> 167) are accepted.
  host.clicks.push([161, 8]);
  engine.tick();
  assert.notEqual(engine.vars[6], 0);
  assert.ok(ego.y < 100);

  host.clicks.push([161, 175]);
  engine.tick();
  assert.notEqual(engine.vars[6], 0);
  assert.ok(ego.y >= 100);

  // Shifted displayBaseRow = 0 puts the play area at y = 0..167 and status/input below at y >= 168.
  const topBase = boot("2.936", "configure.screen(0, 22, 23);");
  topBase.engine.tick();
  topBase.host.clicks.push([161, 168]);
  topBase.engine.tick();
  assert.equal(topBase.engine.vars[6], 0, "y=168 is below displayBaseRow=0 play area");
  topBase.host.clicks.push([161, 2]);
  topBase.engine.tick();
  assert.notEqual(topBase.engine.vars[6], 0, "y=2 is inside displayBaseRow=0 play area");
  assert.ok(topBase.ego.y < 100);
});

test("a PC click with an inactive, unanimated or stopped ego does not arm a walk", () => {
  for (const [label, script] of [
    ["erased", "erase(o0);"],
    ["stopped", "stop.update(o0);"],
    ["unanimated", "unanimate.all();"],
  ] as const) {
    const { engine, host } = boot("2.936", script);
    engine.tick();
    host.clicks.push([161, 108]);
    engine.tick();
    assert.equal(engine.vars[6], 0, `${label} ego ignores PC click-to-walk`);
  }
});

test("a native save keeps the whole click-move target words", () => {
  const { engine, host, ego } = boot("amiga-2.316");
  host.clicks.push([161, 0]);
  engine.tick();
  const image = engine.autosaveImage();
  assert.ok(image);
  const restored = boot("amiga-2.316").engine;
  restored.restoreImage(image);
  const back = restored.screenObjects[0]!;
  assert.equal(back.motionMode, 4);
  assert.deepEqual(back.paramBank.slice(0, 3), [...ego.paramBank.slice(0, 3)]);
  assert.equal(back.paramBank[1], 0xfff8);
});
