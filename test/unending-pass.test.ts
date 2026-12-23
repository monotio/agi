/**
 * A LOGIC pass that never returns gives the host its turn back: the clock, the
 * sound and an edit still reach the game (docs/fidelity.md, "A pass that never
 * returns"). The counts below come from the instruction loops in this file.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createContainer, openContainer } from "../src/container/container.ts";
import { assembleLogic } from "../src/logic/assembler.ts";
import { buildView } from "../src/view/view.ts";
import type { GameContainer } from "../src/types.ts";
import { Engine, type EngineHost } from "../src/runtime/engine.ts";

const host: EngineHost = {
  print() {},
  displayAt() {},
  statusLine() {},
  takeInputLine: () => null,
  takeKeys: () => [],
};

/** One-channel tone of two ticks, then its end mark. */
const SHORT_SOUND = new Uint8Array([
  8, 0, 15, 0, 15, 0, 15, 0, 2, 0, 0x23, 0x81, 0x94, 0xff, 0xff, 0xff, 0xff,
]);

const logic = (source: string) => assembleLogic(source, { dictionary: new Map() }).payload;

function gameFiles(logics: Record<number, string>): GameContainer {
  const container = createContainer();
  for (const [num, source] of Object.entries(logics))
    container.putResource("logic", Number(num), logic(source));
  container.putResource("sound", 1, SHORT_SOUND);
  return container;
}

type Options = ConstructorParameters<typeof Engine>[3];

const game = (logics: Record<number, string>, options?: Options) =>
  new Engine(gameFiles(logics), host, undefined, options);

const BOOT = `
if (!isset(f200)) { set(f200); new.room(1); }
call.v(v0);
return;
`;
const ENDLESS = "assignn(v60, 7); set(f210); again: goto again; return;";

/** Three nested counters: the body runs outer * middle * 250 times. */
const counted = (outer: number, middle: number) => `
if (!isset(f201)) {
  set(f201);
  assignn(v50, 0);
  outer:
  assignn(v51, 0);
  middle:
  assignn(v52, 0);
  inner:
  addn(v53, 3);
  increment(v52);
  if (!equaln(v52, 250)) { goto inner; }
  increment(v51);
  if (!equaln(v51, ${middle})) { goto middle; }
  increment(v50);
  if (!equaln(v50, ${outer})) { goto outer; }
  set(f202);
}
return;
`;

test("a LOGIC that jumps back for ever gives the host its turn and names itself", () => {
  const engine = game({ 0: BOOT, 1: ENDLESS });
  engine.tick();
  assert.equal(engine.continuationPending, true, "the pass waits instead of holding the host");
  assert.equal(engine.repeatingLogic, 1);
  assert.equal(engine.vars[60], 7, "everything before the jump has run");
  engine.advanceClock(2000);
  assert.equal(engine.vars[11], 2, "the game's clock runs on");
  engine.tick();
  assert.equal(engine.repeatingLogic, 1, "the pass goes on, and is still the same one");
  assert.equal(engine.autosaveImage(), null, "a game is not saved in the middle of a pass");
});

test("the outermost LOGIC that jumps back is the one to change", () => {
  const engine = game({
    0: BOOT,
    1: "again: call(2); goto again; return;",
    2: "assignn(v70, 0); count: increment(v70); if (!equaln(v70, 9)) { goto count; } return;",
  });
  for (let tick = 0; tick < 4; tick++) engine.tick();
  assert.equal(engine.repeatingLogic, 1);
});

test("two rooms that send the player to each other give the host its turn", () => {
  const engine = game({
    0: BOOT,
    1: "if (isset(f5)) { new.room(2); } return;",
    2: "if (isset(f5)) { new.room(1); } return;",
  });
  for (let tick = 0; tick < 3; tick++) engine.tick();
  assert.equal(engine.continuationPending, true);
  assert.equal(engine.repeatingLogic, 1, "the first of the two rooms is named, every time");
});

test("a LOGIC that calls itself stops growing", () => {
  const engine = game({ 0: BOOT, 1: "increment(v80); call(1); return;" });
  engine.tick();
  const calls = engine.vars[80];
  assert.equal(engine.repeatingLogic, 1);
  for (let tick = 0; tick < 5; tick++) engine.tick();
  assert.equal(engine.vars[80], calls, "no further call is stacked");
  assert.equal(engine.repeatingLogic, 1);
});

test("a wait for a sound inside one pass ends when the sound does", () => {
  const engine = game({
    0: BOOT,
    1: `
      if (isset(f5)) {
        load.sound(1);
        sound(1, f97);
        wait: if (!isset(f97)) { goto wait; }
        set(f98);
      }
      return;
    `,
  });
  engine.flags[9] = 1;
  engine.tick();
  assert.equal(engine.flags[98], 0, "the sound still plays");
  let polls = 0;
  while (engine.flags[98] === 0 && polls++ < 10) {
    engine.soundTick();
    engine.tick();
  }
  assert.equal(engine.flags[97], 1);
  assert.equal(engine.flags[98], 1, "the LOGIC goes on after the wait");
  assert.equal(engine.repeatingLogic, null);
  assert.equal(engine.continuationPending, false);
});

test("a long pass that ends reaches the same state, however many turns it takes", () => {
  // One body is four instructions and a condition list of three: seven steps.
  // 4 * 128 * 250 = 128,000 bodies: about 900,000 steps.
  const short = game({ 0: counted(4, 128) });
  short.tick();
  assert.equal(short.continuationPending, false, "it ends inside its first turn");
  // 12 * 143 * 250 = 429,000 bodies: about 3,000,000 steps.
  const long = game({ 0: counted(12, 143) });
  let ticks = 0;
  while (long.flags[202] === 0 && ticks < 1000) {
    long.advanceClock(1000 / 60);
    long.tick();
    ticks++;
  }
  assert.ok(ticks > 1, "it needs more than one turn");
  assert.equal(long.repeatingLogic, null);
  assert.equal(long.continuationPending, false);
  for (const [engine, outer, middle] of [
    [short, 4, 128],
    [long, 12, 143],
  ] as const) {
    assert.equal(engine.vars[50], outer);
    assert.equal(engine.vars[51], middle);
    assert.equal(engine.vars[52], 250);
    assert.equal(engine.vars[53], (3 * outer * middle * 250) % 256);
  }
});

test("each LOGIC a host runs by itself gets a whole first turn", () => {
  const engine = game({ 0: counted(4, 128) });
  for (const run of ["first", "second"]) {
    engine.flags[201] = engine.flags[202] = 0;
    engine.execute(0);
    assert.equal(engine.flags[202], 1, `the ${run} run ends`);
  }
});

test("a playtest with an instruction budget still reports the endless pass as an error", () => {
  const engine = game({ 0: ENDLESS }, { instructionBudget: 2_000_000 });
  assert.throws(() => engine.tick(), /Playtest instruction budget exceeded in logic 0/);
});

test("a clock wait after a long wait for something else keeps its own ten minutes", () => {
  const engine = game({
    0: `
      wait: if (!isset(f97)) { goto wait; }
      assignn(v11, 0);
      second: if (lessn(v11, 1)) { goto second; }
      set(f98);
      return;
    `,
  });
  engine.tick();
  for (let minute = 0; minute < 12; minute++) engine.advanceClock(60_000);
  engine.flags[97] = 1;
  for (let tick = 0; tick < 3; tick++) engine.tick();
  engine.advanceClock(1000);
  engine.tick();
  assert.equal(engine.flags[98], 1);
});

test("with the debugger attached a wait for a sound still ends", () => {
  const engine = game({
    0: `
      if (!isset(f200)) {
        set(f200);
        load.sound(1);
        sound(1, f97);
        wait: if (!isset(f97)) { goto wait; }
        set(f98);
      }
      return;
    `,
  });
  engine.flags[9] = 1;
  engine.setExecutionGate(() => false);
  for (let poll = 0; poll < 70 && engine.flags[98] === 0; poll++) {
    engine.advanceClock(1000 / 60);
    engine.soundTick();
    engine.tick();
  }
  assert.equal(engine.flags[98], 1);
});

/** The live game's files with some LOGIC resources changed. */
function edited(engine: Engine, logics: Record<number, string>): ReadonlyMap<string, Uint8Array> {
  const next = openContainer(
    new Map([...engine.containerFiles].map(([name, bytes]) => [name, bytes.slice()])),
  );
  for (const [num, source] of Object.entries(logics))
    next.putResource("logic", Number(num), logic(source));
  return next.files;
}

test("an Update to the LOGIC that never ends starts a fresh pass in the same room", () => {
  for (const messageWaiting of [false, true]) {
    const engine = game({ 0: BOOT, 1: ENDLESS });
    engine.tick();
    engine.tick();
    engine.vars[61] = 9;
    const plan = engine.preparePreviewUpdate({
      files: edited(engine, { 1: "increment(v62); set(f211); show.pic(); return;" }),
    });
    assert.equal(engine.commitPreviewUpdate(plan, { messageWaiting }).status, "committed");
    assert.equal(engine.continuationPending, false, "the old pass is over");
    engine.tick();
    assert.equal(engine.repeatingLogic, null);
    assert.equal(engine.vars[0], 1, "the player is in the same room");
    assert.deepEqual([engine.vars[60], engine.vars[61]], [7, 9], "variables are kept");
    assert.equal(engine.vars[62], 1, "the new LOGIC ran once");
    engine.tick();
    assert.equal(engine.vars[62], 2, "and the game plays on");
    assert.notEqual(engine.autosaveImage(), null, "and can be saved again");
  }
});

test("an Update to a part the endless pass only calls lets the pass go on", () => {
  const engine = game({
    0: BOOT,
    1: "increment(v63); again: call(2); if (!isset(f97)) { goto again; } return;",
    2: "increment(v64); return;",
  });
  engine.tick();
  const plan = engine.preparePreviewUpdate({
    files: edited(engine, { 2: "set(f97); return;" }),
  });
  assert.equal(engine.commitPreviewUpdate(plan).status, "committed");
  assert.equal(engine.continuationPending, true, "the same pass is still running");
  engine.tick();
  assert.equal(engine.continuationPending, false, "the change let it finish");
  assert.equal(engine.vars[63], 1, "nothing before the wait ran a second time");
});

test("new source for the same bytes is accepted while a pass never ends", () => {
  const engine = game({ 0: BOOT, 1: ENDLESS });
  engine.tick();
  const plan = engine.preparePreviewUpdate({ files: edited(engine, {}) });
  assert.equal(
    engine.commitPreviewUpdate(plan, { sourceAuthorityChanged: true }).status,
    "unchanged",
  );
});

test("re-entering the room leaves a pass that never ends", () => {
  const engine = game({ 0: BOOT, 1: ENDLESS });
  engine.tick();
  const plan = engine.prepareRoomReentry({
    files: edited(engine, { 1: "if (isset(f5)) { increment(v62); } return;" }),
  });
  assert.equal(engine.commitRoomReentry(plan).status, "committed");
  engine.tick();
  engine.tick();
  assert.equal(engine.repeatingLogic, null);
  assert.equal(engine.vars[62], 1, "the room's entry ran once");
});

test("a patched LOGIC replaces the pass that never ends", () => {
  const engine = game({ 0: BOOT, 1: ENDLESS });
  engine.tick();
  engine.patchResources([{ kind: "logic", num: 1, payload: logic("increment(v62); return;") }]);
  engine.tick();
  assert.equal(engine.vars[62], 1);
  assert.equal(engine.repeatingLogic, null);
});

test("control comes off a pass that never ends, so an attached debugger allows the Update", () => {
  const engine = game({ 0: BOOT, 1: ENDLESS });
  engine.setExecutionGate(() => false);
  for (let poll = 0; poll < 70; poll++) engine.tick();
  assert.equal(engine.repeatingLogic, 1);
  assert.throws(() => engine.setExecutionGate(() => true), /completed cycle boundary/);
  engine.setExecutionGate(null);
  const plan = engine.preparePreviewUpdate({
    files: edited(engine, { 1: "increment(v62); return;" }),
  });
  assert.equal(engine.commitPreviewUpdate(plan).status, "committed");
  engine.tick();
  assert.equal(engine.vars[62], 1);
});

const square = (color: number) =>
  buildView({
    loops: [{ cels: [{ width: 4, height: 4, pixels: new Array<number>(16).fill(color) }] }],
  });

test("a room entry that never ends cannot hold up the check for a restart", () => {
  const room = (tail: string) => `
    if (isset(f5)) {
      assignn(v40, 1); load.pic(v40); draw.pic(v40); show.pic();
      load.view(1); add.to.pic(1, 0, 0, 50, 100, 4, 4);
      ${tail}
    }
    return;
  `;
  const container = gameFiles({ 0: BOOT, 1: room("") });
  container.putResource("picture", 1, new Uint8Array([0xf0, 1, 0xf8, 80, 80, 0xff]));
  container.putResource("view", 1, square(5));
  const engine = new Engine(container, host);
  engine.tick();
  engine.tick();
  const next = openContainer(
    new Map([...container.files].map(([name, bytes]) => [name, bytes.slice()])),
  );
  next.putResource("view", 1, square(9));
  next.putResource("logic", 1, logic(room("again: goto again;")));
  const plan = engine.preparePreviewUpdate({ files: next.files });
  assert.equal(engine.previewNeedsRoomReentry(plan), true, "the check itself comes to an end");
});
