/**
 * Tap-to-walk on profiles without click-to-walk: a tap on the picture
 * presses the arrow that points from ego toward the tap, exactly as the
 * touch pad's arrow would. It never positions ego, and it is dropped
 * whenever an open window, a key wait or a host answer owns input.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DIRECTION_KEYS } from "../../src/runtime/keys.ts";
import type { ProfileId } from "../../src/runtime/profile.ts";
import { gameContainer } from "./worker-ctx.ts";
import { createWorkerContext, type WorkerContext } from "../src/worker/context.ts";
import { createEngineHost } from "../src/worker/host.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { tapDirection } from "../src/worker/input.ts";
import type { WorkerInbound } from "../src/worker/workerProtocol.ts";
import { loadAppearance } from "../src/render/appearance.ts";

// The Amiga session below boots only once its platform assets are ready.
await loadAppearance("amiga-2.310");

/** 1 loop, 1 cel: a solid width x height block of color 5. */
function solidView(width: number, height: number): Uint8Array {
  const rows = Array.from({ length: height }, () => [0x50 | width, 0]).flat();
  return new Uint8Array([0, 0, 1, 0, 0, 7, 0, 1, 3, 0, width, height, 0, ...rows]);
}

/** Ego: a 4x10 block whose baseline sits at (20, 100), step 1. */
const EGO_SETUP = `
  if (!isset(f200)) {
    set(f200);
    configure.screen(1, 22, 0);
    load.pic(v250); overlay.pic(v250); show.pic();
    animate.obj(o0); load.view(0); set.view(o0, 0); position(o0, 20, 100);
    assignn(v251, 1); step.size(o0, v251); step.time(o0, v251); draw(o0);
  }
  return;
`;

function tapSession(profile: ProfileId, logic = EGO_SETUP) {
  const container = gameContainer([logic], (c) => {
    c.putResource("picture", 0, Uint8Array.of(0xff));
    c.putResource("view", 0, solidView(4, 10));
  });
  let now = 0;
  const ctx: WorkerContext = createWorkerContext({
    control: () => {},
    presentation: () => {},
    now: () => now,
  });
  ctx.host = createEngineHost(ctx);
  const send = (msg: WorkerInbound): void => onWorkerMessage(ctx, msg);
  send({ type: "boot", profile, files: Object.fromEntries(container.files), words: [] });
  ctx.fns.stopTimers();
  const tick = (n = 1): void => {
    for (let i = 0; i < n; i++) {
      now += 1000 / 60;
      ctx.fns.hostTick();
    }
  };
  const causes = () => ctx.history.open.events.map((e) => e.cause);
  return { ctx, send, tick, causes };
}

// Ego's on-screen centre for EGO_SETUP: AGI x 20..23 -> frame x 40..47,
// picture rows 91..100 -> frame rows 99..108 under display base 1.
const EGO_CX = 44;
const EGO_CY = 104;

test("tapDirection maps a tap around ego onto the eight AGI directions", () => {
  const ego = { left: 40, right: 48, top: 99, bottom: 109 };
  const at = (x: number, y: number) => tapDirection(ego, x, y);
  assert.equal(at(EGO_CX, 20), 1, "straight up is north");
  assert.equal(at(EGO_CX + 60, EGO_CY - 50), 2, "up-right is northeast");
  assert.equal(at(300, EGO_CY), 3, "straight right is east");
  assert.equal(at(EGO_CX + 60, EGO_CY + 50), 4, "down-right is southeast");
  assert.equal(at(EGO_CX, 190), 5, "straight down is south");
  assert.equal(at(EGO_CX - 40, EGO_CY + 34), 6, "down-left is southwest");
  assert.equal(at(0, EGO_CY), 7, "straight left is west");
  assert.equal(at(EGO_CX - 40, EGO_CY - 34), 8, "up-left is northwest");
  // A tap well right and a little up still reads as plain east.
  assert.equal(at(300, EGO_CY - 20), 3, "near-horizontal snaps to east");
  assert.equal(at(EGO_CX + 6, 20), 1, "near-vertical snaps to north");
  assert.equal(at(EGO_CX, EGO_CY), 0, "a tap on ego presses nothing");
  assert.equal(at(41, 100), 0, "anywhere on ego presses nothing");
});

test("a tap right of ego presses the right arrow; a second tap stops, ego is never placed", () => {
  const { ctx, send, tick, causes } = tapSession("3.002.149");
  tick(2);
  const ego = ctx.run.engine!.screenObjects[0]!;
  assert.equal(ego.x, 20);

  send({ type: "tapWalk", x: 300, y: EGO_CY });
  assert.equal(ego.x, 20, "the tap itself never moves ego");
  assert.deepEqual(causes().at(-1), { kind: "key", code: DIRECTION_KEYS[3] });
  tick(5);
  assert.equal(ego.direction, 3, "ego walks east like the arrow key");
  assert.ok(ego.x > 20);

  send({ type: "tapWalk", x: 300, y: EGO_CY });
  tick(2);
  assert.equal(ego.direction, 0, "the same arrow again stops, as on the original");
});

test("a tap up and to the left walks northwest", () => {
  const { ctx, send, tick } = tapSession("2.936");
  tick(2);
  send({ type: "tapWalk", x: EGO_CX - 40, y: EGO_CY - 34 });
  tick(3);
  assert.equal(ctx.run.engine!.screenObjects[0]!.direction, 8);
});

test("a tap under an open message window presses nothing", () => {
  const { ctx, send, tick, causes } = tapSession(
    "3.002.149",
    EGO_SETUP.replace("return;", 'if (!isset(f201)) { set(f201); print("Hello"); } return;'),
  );
  tick(1);
  assert.notEqual(ctx.run.engine!.modalKind, null, "the print window is open");
  const before = causes().length;
  send({ type: "tapWalk", x: 300, y: 100 });
  assert.equal(causes().length, before, "nothing recorded");
});

test("a tap on a click-to-walk profile is left to the original click-move", () => {
  const { ctx, send, tick, causes } = tapSession("amiga-2.316");
  tick(2);
  const before = causes().length;
  send({ type: "tapWalk", x: 300, y: EGO_CY });
  tick(3);
  assert.equal(causes().length, before);
  assert.equal(ctx.run.engine!.screenObjects[0]!.direction, 0);
});

test("a tap while the game holds ego's movement presses nothing", () => {
  const { ctx, send, tick, causes } = tapSession(
    "3.002.149",
    EGO_SETUP.replace("draw(o0);", "draw(o0); program.control();"),
  );
  tick(2);
  assert.equal(ctx.run.engine!.movementControlEnabled, false);
  const before = causes().length;
  send({ type: "tapWalk", x: 300, y: EGO_CY });
  assert.equal(causes().length, before);
});

test("out-of-frame or malformed taps are dropped", () => {
  const { send, tick, causes } = tapSession("3.002.149");
  tick(2);
  const before = causes().length;
  send({ type: "tapWalk", x: 320, y: 100 });
  send({ type: "tapWalk", x: -1, y: 100 });
  send({ type: "tapWalk", x: 1.5, y: 100 });
  assert.equal(causes().length, before);
});
