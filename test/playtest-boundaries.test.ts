import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgentSessionState } from "../src/agent/agentState.ts";
import { assembleLogic } from "../src/logic/assembler.ts";
import { buildView } from "../src/view/view.ts";
import { Engine } from "../src/runtime/engine.ts";
import { OVERLAY_PICTURE } from "../src/runtime/textSurface.ts";
import { openContainer } from "../src/container/container.ts";
import { playtestRoom } from "../src/agent/playtest.ts";
import { validateVarAssertion } from "../src/agent/gameTestSteps.ts";

function world(caption?: {
  width: number;
  height: number;
  pixels: number[];
  y?: number;
  rewrite?: boolean;
}) {
  const state = createAgentSessionState();
  const { width = 1, height = 1, pixels = [1] } = caption ?? {};
  state.container.putResource("picture", 1, Uint8Array.of(0xf0, 2, 0xf8, 0, 0, 0xff));
  state.container.putResource(
    "view",
    0,
    buildView({ loops: [{ cels: [{ width, height, pixels, transparentColor: 0 }] }] }),
  );
  for (const [num, source] of [
    [0, "if(equaln(v0,0)){new.room(1);}call(1);return;"],
    [
      1,
      `if(isset(f5)){
        configure.screen(0,23,24);load.pic(v0);draw.pic(v0);show.pic();load.view(0);
        animate.obj(o0);set.view(o0,0);
        position(o0,${caption ? `40,${caption.y ?? 100}` : "80,120"});
        ${caption ? 'display(12,9,"ABC");' : ""}
        draw(o0);
        ${caption?.rewrite ? 'stop.update(o0);display(12,10,"B");' : ""}
        accept.input();
      }return;`,
    ],
  ] as const)
    state.container.putResource(
      "logic",
      num,
      assembleLogic(source, { dictionary: new Map() }).payload,
    );
  const engine = new Engine(openContainer(state.getFiles()), {
    print() {},
    displayAt() {},
    statusLine() {},
    takeInputLine: () => null,
    takeKeys: () => [],
  });
  engine.tick();
  engine.tick();
  return { state, engine };
}

test("walkTo accepts the final permitted tick, but rejects a target one tick farther", () => {
  const { state, engine } = world();
  for (const [x, success] of [
    [80, true],
    [81, true],
    [82, false],
  ] as const) {
    const result = playtestRoom(
      state,
      { room: 1, steps: [{ action: "walkTo", x, y: 120, ticks: 1 }] },
      { setupImage: engine.serialize() },
    );
    assert.equal(result.success, success, result.error ?? "unexpected playtest result");
  }
});

test("reachable accepts arrival on the last available cycle", () => {
  const { state, engine } = world();
  for (const [x, success] of [
    [80, true],
    [81, true],
    [82, false],
  ] as const) {
    const result = playtestRoom(
      state,
      { room: 1, steps: [], cycleBudget: 1, expect: { reachable: { x, y: 120 } } },
      { setupImage: engine.serialize() },
    );
    assert.equal(result.success, success, result.error ?? "unexpected playtest result");
  }
});

test("consecutive one-cycle goals account for the preceding queued stop", () => {
  const { state, engine } = world();
  const result = playtestRoom(
    state,
    {
      room: 1,
      steps: [
        { action: "walkTo", x: 81, y: 120, ticks: 1 },
        { action: "walkTo", x: 82, y: 120, ticks: 1 },
      ],
    },
    { setupImage: engine.serialize() },
  );
  assert.equal(result.success, true, result.error ?? "");
  assert.equal((result.details?.["state"] as { egoX: number }).egoX, 82);
});

test("visible text assertions reject captions occluded in the presented surface", () => {
  const { state, engine } = world({ width: 1, height: 1, pixels: [1] });
  assert.match(engine.textRow(12), /ABC/);
  const { text, windowOverlay } = engine.getPresentation();
  assert.equal(text[(12 * 40 + 10) * 2], "B".charCodeAt(0));
  const overlay = new Uint8Array(320 * 200);
  overlay[100 * 320 + 80] = OVERLAY_PICTURE;
  overlay[100 * 320 + 81] = OVERLAY_PICTURE;
  assert.deepEqual(windowOverlay, overlay);

  for (const text of ["A", "C"]) {
    const result = playtestRoom(state, { room: 1, steps: [], expect: { text } });
    assert.equal(result.success, true, result.error);
  }
  for (const text of ["B", "ABC", "A C"]) {
    const result = playtestRoom(state, { room: 1, steps: [], expect: { text } });
    assert.equal(result.success, false, JSON.stringify(text));
    assert.match(result.error ?? "", /Expected visible text/);
    assert.deepEqual(result.details?.["text"], ["         A C"]);
  }
});

test("a sprite that covers all 64 pixels of a caption cell hides its letter", () => {
  const { state, engine } = world({
    width: 4,
    height: 8,
    pixels: Array<number>(32).fill(1),
    y: 103,
  });
  const overlay = new Uint8Array(320 * 200);
  for (let y = 96; y < 104; y++) overlay.fill(OVERLAY_PICTURE, y * 320 + 80, y * 320 + 88);
  assert.deepEqual(engine.getPresentation().windowOverlay, overlay);
  const result = playtestRoom(state, { room: 1, steps: [], expect: { text: "B" } });
  assert.equal(result.success, false);
  assert.match(result.error ?? "", /Expected visible text/);
});

test("transparent sprite pixels leave neighboring caption cells readable", () => {
  const { state } = world({ width: 5, height: 1, pixels: [1, 0, 0, 0, 0] });
  const visible = playtestRoom(state, { room: 1, steps: [], expect: { text: "C" } });
  assert.equal(visible.success, true, visible.error);
  const hidden = playtestRoom(state, { room: 1, steps: [], expect: { text: "B" } });
  assert.equal(hidden.success, false);
  assert.match(hidden.error ?? "", /Expected visible text/);
});

test("rewriting a caption above a sprite exposes its cell while its neighbor stays masked", () => {
  const { state } = world({ width: 5, height: 1, pixels: [1, 0, 0, 0, 1], rewrite: true });
  const visible = playtestRoom(state, { room: 1, steps: [], expect: { text: "AB" } });
  assert.equal(visible.success, true, visible.error);
  const hidden = playtestRoom(state, { room: 1, steps: [], expect: { text: "C" } });
  assert.equal(hidden.success, false);
  assert.match(hidden.error ?? "", /Expected visible text/);
});

test("variable assertions reject mixed exact values and ranges", () => {
  for (const range of [{ min: 100 }, { max: 110 }, { min: 100, max: 110 }])
    assert.throws(
      () => validateVarAssertion({ id: 40, value: 2, ...range }, "variable"),
      /exact value or.*range/,
    );
  assert.deepEqual(validateVarAssertion({ id: 40, value: 2 }, "variable"), {
    id: 40,
    value: 2,
    min: null,
    max: null,
  });
});

test("a preset writes flags and variables before the room's entry logic runs", () => {
  const state = createAgentSessionState();
  state.container.putResource("picture", 1, Uint8Array.of(0xf0, 2, 0xf8, 0, 0, 0xff));
  state.container.putResource(
    "view",
    0,
    buildView({ loops: [{ cels: [{ width: 1, height: 1, pixels: [1] }] }] }),
  );
  for (const [num, source] of [
    [0, "if(equaln(v0,0)){new.room(1);}call(1);return;"],
    [
      1,
      "if(isset(f5)){load.pic(v0);draw.pic(v0);show.pic();load.view(0);animate.obj(o0);set.view(o0,0);if(isset(f40)){position(o0,20,120);}else{position(o0,80,120);}if(equaln(v41,3)){assignn(v42,9);}draw(o0);accept.input();}return;",
    ],
  ] as const)
    state.container.putResource(
      "logic",
      num,
      assembleLogic(source, { dictionary: new Map() }).payload,
    );
  const spawn = (result: ReturnType<typeof playtestRoom>) =>
    result.details as {
      spawnX: number;
      enteredDirectly: boolean;
      state: { nonzeroVariables: unknown[] };
    };

  const plain = playtestRoom(state, { room: 1 });
  assert.equal(plain.success, true, plain.error ?? "");
  assert.equal(spawn(plain).spawnX, 80);
  assert.equal(spawn(plain).enteredDirectly, false, "boot already lands in room 1");

  const preset = playtestRoom(
    state,
    { room: 1 },
    { preset: { flags: [{ id: 40, value: true }], vars: [{ id: 41, value: 3 }] } },
  );
  assert.equal(preset.success, true, preset.error ?? "");
  assert.equal(spawn(preset).spawnX, 20, "the entry logic saw f40");
  assert.equal(spawn(preset).enteredDirectly, true, "a preset re-enters the room");
  assert.ok(
    spawn(preset).state.nonzeroVariables.some(
      (entry) => JSON.stringify(entry) === JSON.stringify({ id: 42, value: 9 }),
    ),
    "the entry logic saw v41",
  );

  const invalid = playtestRoom(state, { room: 1 }, { preset: { vars: [{ id: 41, value: 256 }] } });
  assert.equal(invalid.success, false);
  assert.match(invalid.error ?? "", /preset/);
});
