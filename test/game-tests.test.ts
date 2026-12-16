import assert from "node:assert/strict";
import { test } from "node:test";
import { readGameFiles, readGameZip } from "../app/src/archive/gameZip.ts";
import { buildProjectZip, buildPublicGameZip } from "../app/src/archive/projectArchive.ts";
import {
  GAME_TESTS_FILE,
  GAME_TESTS_FORMAT,
  GAME_TESTS_MAX_BYTES,
  parseGameTests,
  serializeGameTests,
  type GameTest,
} from "../src/agent/gameTestFormat.ts";
import { testsForResource, verdictLine } from "../src/agent/gameTestsRunner.ts";
import { DIRECTION_KEYS, directionForDelta, randomSource } from "../src/agent/gameTestSteps.ts";
import { playtestRoom } from "../src/agent/playtest.ts";
import { splitToolResult } from "../src/agent/toolTransport.ts";
import {
  AGI_SYSTEM_PROMPT,
  createGenesisPrompt,
  createOrientationPrompt,
} from "../src/agent/prompt.ts";
import {
  buildObjectFile,
  createAgentSessionState,
  type AgentSessionState,
} from "../src/agent/agentState.ts";
import { ASK_TOOLS, executeAgentTool, validateAgentHandover } from "../src/agent/tools.ts";
import { gameTestActionCount, gameTestReviewChanges } from "../src/agent/gameTestReview.ts";
import { createStarterProject } from "../src/authoring/starterProject.ts";
import { createContainer, openContainer } from "../src/container/container.ts";
import { assembleLogic } from "../src/logic/assembler.ts";
import { buildWordsTok } from "../src/logic/words.ts";
import { requireProjectId } from "../src/gameIdentity.ts";
import { Engine, type EngineHost } from "../src/runtime/engine.ts";
import { buildView } from "../src/view/view.ts";
import {
  DIRECTION_KEYS as RUNNER_DIRECTION_KEYS,
  randomSource as runnerRandomSource,
} from "./speedrun/runner.ts";

/**
 * Game tests are playtest_room scenarios stored with the game in TESTS.JSON:
 * written and listed through tools, replayed on demand with a verdict-first
 * result, and rerun automatically by the write tools whose change can affect
 * them. The world here is the playtest test's: room 1 with a key to take.
 */
const DICTIONARY = new Map([
  ["take", 10],
  ["key", 11],
  ["look", 12],
  ["keycard", 13],
  ["dont", 14],
  ["ice cream", 15],
  ["juggle", 0],
  ["the", 0],
]);

const ROOM_LOGIC = `
if (isset(f5)) {
 assignn(v10, 1); load.pic(v10); draw.pic(v10); show.pic();
 load.view(0); animate.obj(0); set.view(0,0); position(0,80,120); draw(0); accept.input();
 display(20, 1, "Room one");
 random(1, 100, v50);
}
if (said("take", "key")) {get(0);set(f30);assignn(v40, 7);assignn(v3, 5);print("You take the key.");}
if (said("look")) {get.string(s0, "Name?", 0, 0, 10);assignn(v41, 1);}
return;`;

function world(logic = ROOM_LOGIC): AgentSessionState {
  const state = createAgentSessionState();
  state.wordsPayload = buildWordsTok([...DICTIONARY].map(([word, id]) => ({ word, id })));
  state.objectPayload = buildObjectFile([{ name: "Key", startingRoom: 1 }]);
  for (const word of DICTIONARY.keys()) state.sources.words.set(word, DICTIONARY.get(word)!);
  state.container.putResource(
    "view",
    0,
    buildView({
      loops: [{ cels: [{ width: 3, height: 2, transparentColor: 0, pixels: [1, 1, 1, 1, 1, 1] }] }],
    }),
  );
  state.container.putResource("picture", 1, Uint8Array.of(0xf0, 2, 0xf8, 0, 0, 0xff));
  state.container.putResource(
    "logic",
    0,
    assembleLogic(`if (!isset(f200)) {set(f200);new.room(1);} call.v(v0); return;`, {
      dictionary: DICTIONARY,
    }).payload,
  );
  state.container.putResource("logic", 1, assembleLogic(logic, { dictionary: DICTIONARY }).payload);
  return state;
}

/** One stored step in the normalized full shape; pass the fields the action uses. */
const step = (action: string, fields: Record<string, unknown> = {}) => ({
  action,
  command: null,
  direction: null,
  key: null,
  x: null,
  y: null,
  answer: null,
  until: null,
  ticks: null,
  captureTicks: null,
  waypoints: null,
  target: null,
  ...fields,
});
/** One stored expectation set in the normalized full shape. */
const expectation = (fields: Record<string, unknown> = {}) => ({
  room: null,
  carriedItems: null,
  flags: null,
  vars: null,
  printed: null,
  text: null,
  score: null,
  object: null,
  reachable: null,
  ...fields,
});
const takeKey = {
  name: "take the key",
  room: 1,
  spawnX: null,
  spawnY: null,
  steps: [step("command", { command: "take key" }), step("enter")],
  expect: expectation({
    carriedItems: [0],
    flags: [{ id: 30, value: true }],
    vars: [{ id: 40, value: 7, min: null, max: null }],
    printed: "take the key",
    text: "Room one",
  }),
  cycleBudget: null,
};

test("the stored format round-trips and rejects what it cannot run", () => {
  const bytes = serializeGameTests([takeKey]);
  const doc = parseGameTests(bytes);
  assert.equal(doc.format, GAME_TESTS_FORMAT);
  assert.deepEqual(doc.tests, [takeKey]);
  assert.deepEqual(parseGameTests(undefined).tests, []);
  // A sparse step (only the fields its action uses) parses to the full shape.
  const sparse = parseGameTests(
    new TextEncoder().encode(
      JSON.stringify({
        format: GAME_TESTS_FORMAT,
        tests: [{ name: "sparse", room: 1, steps: [{ action: "wait", ticks: 3 }] }],
      }),
    ),
  );
  assert.deepEqual(sparse.tests[0]!.steps, [step("wait", { ticks: 3 })]);
  assert.equal(sparse.tests[0]!.expect, null);
  assert.throws(() => parseGameTests(new TextEncoder().encode("{")), /not valid JSON/);
  assert.throws(
    () => parseGameTests(new TextEncoder().encode(JSON.stringify({ format: "x", tests: [] }))),
    /format must be/,
  );
  const twice = JSON.stringify({ format: GAME_TESTS_FORMAT, tests: [takeKey, takeKey] });
  assert.throws(() => parseGameTests(new TextEncoder().encode(twice)), /unique/);
  // A large game keeps a test per puzzle: well past the 64 tests and
  // 256 KiB that were once the limit. The one bound is a game archive entry.
  const bulky = {
    ...takeKey,
    steps: Array.from({ length: 256 }, () =>
      step("command", { command: "take key".padEnd(80, " x") }),
    ),
  };
  const many = serializeGameTests(
    Array.from({ length: 100 }, (_, index) => ({ ...bulky, name: `bulky ${index}` })),
  );
  assert.ok(many.length > 262144);
  assert.equal(parseGameTests(many).tests.length, 100);
  assert.throws(
    () => parseGameTests(new Uint8Array(GAME_TESTS_MAX_BYTES + 1)),
    /larger than 64 MiB/,
  );
});

test("validateGameTest rejects non-spec shapes at parse time, not at runtime", () => {
  const doc = (tests: unknown[]) =>
    parseGameTests(new TextEncoder().encode(JSON.stringify({ format: GAME_TESTS_FORMAT, tests })));
  const badStep = { ...takeKey, steps: [{ action: "dance" }] };
  assert.throws(() => doc([badStep]), /action must be one of/);
  // Negative and zero ticks are rejected at parse time.
  assert.throws(
    () => doc([{ ...takeKey, steps: [{ action: "wait", ticks: -1 }] }]),
    /ticks must be an integer from 1 to 60000/,
  );
  assert.throws(
    () => doc([{ ...takeKey, steps: [{ action: "wait", ticks: 0 }] }]),
    /ticks must be an integer from 1 to 60000/,
  );
  // Unknown step fields and fields that do not apply to the action are rejected.
  assert.throws(
    () => doc([{ ...takeKey, steps: [{ action: "wait", ticks: 1, turbo: true }] }]),
    /turbo is not a known field/,
  );
  assert.throws(
    () => doc([{ ...takeKey, steps: [{ action: "wait", ticks: 1, command: "look" }] }]),
    /command does not apply to a wait step/,
  );
  // Malformed nested expectations fail at parse time.
  assert.throws(
    () => doc([{ ...takeKey, expect: { flags: [{ id: "30", value: true }] } }]),
    /flags\[0\]\.id must be an integer/,
  );
  assert.throws(
    () => doc([{ ...takeKey, expect: { vars: [{ id: 40 }] } }]),
    /needs an exact value or a min\/max range/,
  );
  assert.throws(
    () => doc([{ ...takeKey, expect: { vars: [{ id: 40, min: 9, max: 2 }] } }]),
    /min must not exceed/,
  );
  assert.throws(
    () => doc([{ ...takeKey, expect: { score: -1 } }]),
    /score must be an integer from 0 to 255/,
  );
  assert.throws(
    () => doc([{ ...takeKey, expect: { mood: "happy" } }]),
    /mood is not a known field/,
  );
  assert.throws(
    () => doc([{ ...takeKey, steps: [{ action: "wait", until: {}, ticks: 5 }] }]),
    /needs at least one condition/,
  );
  assert.throws(
    () => doc([{ ...takeKey, steps: [{ action: "wait", ticks: 2, captureTicks: [2, 1] }] }]),
    /strictly increasing/,
  );
  assert.throws(
    () => doc([{ ...takeKey, steps: [{ action: "wait", ticks: 1, captureTicks: [3] }] }]),
    /exceeds the step's ticks/,
  );
});

test("testsForResource follows real dependencies and stays conservative when they are unknown", () => {
  const state = world();
  // Isolate the room graph; the normal global call.v dispatcher has unknown reach.
  state.container.putResource(
    "logic",
    0,
    assembleLogic("return;", { dictionary: DICTIONARY }).payload,
  );
  const roomTwo = { ...takeKey, name: "room two", room: 2 };
  const roomThree = { ...takeKey, name: "room three", room: 3 };
  const tests = [takeKey, roomTwo, roomThree];
  const names = (
    touched: { kind: "logic" | "picture" | "view" | "sound" | "words" | "objects"; num: number }[],
  ) => testsForResource(state, tests, touched).map((entry) => entry.name);
  // A room's own logic selects that room's tests; room three's logic is
  // unreadable, so its dependencies are unknown and it is always selected.
  assert.deepEqual(names([{ kind: "logic", num: 2 }]), ["room two", "room three"]);
  // Global changes touch everything.
  assert.equal(names([{ kind: "logic", num: 0 }]).length, 3);
  assert.equal(names([{ kind: "words", num: 0 }]).length, 3);
  assert.equal(names([{ kind: "objects", num: 0 }]).length, 3);
  assert.equal(names([{ kind: "view", num: 0 }]).length, 3);
  // A called shared logic affects the caller's tests; an uncalled one does not.
  state.sources.logics.set(1, "call(5);\nreturn;");
  state.sources.logics.set(2, "return;");
  state.sources.logics.set(5, "return;");
  assert.deepEqual(names([{ kind: "logic", num: 5 }]), ["take the key", "room three"]);
  assert.deepEqual(names([{ kind: "logic", num: 6 }]), ["room three"]);
  // Picture operands always name variables, so their target is unknown.
  state.sources.logics.set(1, "load.pic(2);\ndraw.pic(2);\nreturn;");
  assert.deepEqual(names([{ kind: "picture", num: 2 }]), ["take the key", "room three"]);
  assert.deepEqual(names([{ kind: "picture", num: 3 }]), ["take the key", "room three"]);
  // A runtime-chosen picture or call target is unknown: select the test.
  state.sources.logics.set(1, "assignn(v10, 2);\nload.pic(v10);\nreturn;");
  assert.deepEqual(names([{ kind: "picture", num: 2 }]), ["take the key", "room three"]);
  state.sources.logics.set(1, "call.v(v50);\nreturn;");
  assert.deepEqual(names([{ kind: "logic", num: 5 }]), ["take the key", "room three"]);
  // Disassembled container logic is used when no authored source is stored.
  state.sources.logics.delete(1);
  state.sources.logics.delete(2);
  assert.equal(names([{ kind: "picture", num: 2 }]).length, 3, "room 1 loads its picture via v10");
  // Multi-resource writes consider every touched resource.
  state.sources.logics.set(1, "call(5);\nreturn;");
  assert.deepEqual(
    names([
      { kind: "logic", num: 2 },
      { kind: "logic", num: 5 },
    ]),
    ["take the key", "room two", "room three"],
  );
});

test("Write tests first: test documents accept rooms and commands before the game knows them", () => {
  const state = world();
  const written = executeAgentTool(state, "write_game_tests", {
    mode: null,
    names: null,
    tests: [takeKey],
  });
  assert.equal(written.success, true, written.error ?? "");
  assert.deepEqual(written.details?.["updatedFiles"], ["TESTS.JSON"]);
  assert.ok(state.getFiles().has(GAME_TESTS_FILE), "the file travels with the game");
  const unknown = executeAgentTool(state, "write_game_tests", {
    mode: "merge",
    names: null,
    tests: [
      {
        ...takeKey,
        name: "frobnicate",
        steps: [step("command", { command: "frobnicate key" })],
      },
    ],
  });
  assert.equal(unknown.success, true, unknown.error ?? "");
  const close = executeAgentTool(state, "write_game_tests", {
    mode: "merge",
    names: null,
    tests: [{ ...takeKey, name: "typo", steps: [step("command", { command: "tak key" })] }],
  });
  assert.equal(close.success, true, close.error ?? "");
  const merged = executeAgentTool(state, "write_game_tests", {
    mode: "merge",
    names: null,
    tests: [{ ...takeKey, name: "look around", steps: [step("wait", { ticks: 3 })], expect: null }],
  });
  assert.equal(merged.success, true, merged.error ?? "");
  assert.deepEqual(merged.details?.["names"], [
    "take the key",
    "frobnicate",
    "typo",
    "look around",
  ]);
  const listed = executeAgentTool(state, "read_game_tests", { names: ["look around"] });
  assert.equal(listed.success, true);
  assert.equal((JSON.parse(listed.details?.["definition"] as string) as unknown[]).length, 1);
  const removed = executeAgentTool(state, "write_game_tests", {
    mode: "remove",
    names: ["look around"],
    tests: null,
  });
  assert.equal(removed.success, true, removed.error ?? "");
  assert.deepEqual(removed.details?.["names"], ["take the key", "frobnicate", "typo"]);
  const replaced = executeAgentTool(state, "write_game_tests", {
    mode: "replace",
    names: null,
    tests: [{ ...takeKey, name: "only one" }],
  });
  assert.deepEqual(replaced.details?.["names"], ["only one"]);
  assert.ok(ASK_TOOLS.includes("read_game_tests") && ASK_TOOLS.includes("run_game_tests"));
  assert.ok(!ASK_TOOLS.includes("write_game_tests"), "writing is a Remix action");
  assert.ok(AGI_SYSTEM_PROMPT.includes("write_game_tests"));
});

test("editing a released game test keeps its RNG version during v2 migration", () => {
  const state = world();
  state.testsPayload = new TextEncoder().encode(
    JSON.stringify({
      format: "monotio.agi.tests.v1",
      tests: [{ name: "old stream", room: 1, steps: [] }],
    }),
  );
  const result = executeAgentTool(state, "write_game_tests", {
    mode: "merge",
    names: null,
    tests: [{ name: "old stream", room: 1, steps: [{ action: "wait", ticks: 1 }] }],
  });
  assert.equal(result.success, true, result.error ?? "");
  const migrated = parseGameTests(state.testsPayload);
  assert.equal(migrated.format, GAME_TESTS_FORMAT);
  assert.equal(migrated.tests[0]!.rngVersion, 1);
});

/** Whether the REAL parser (engine said()/dictionary path) accepts a command line. */
function realParserAccepts(command: string): boolean {
  const container = createContainer();
  container.putResource(
    "logic",
    0,
    assembleLogic("accept.input();\nreturn;", { dictionary: DICTIONARY }).payload,
  );
  let line: string | null = null;
  const host: EngineHost = {
    print: () => {},
    displayAt: () => {},
    statusLine: () => {},
    takeInputLine: () => {
      const taken = line;
      line = null;
      return taken;
    },
    takeKeys: () => [],
  };
  const engine = new Engine(container, host, DICTIONARY);
  engine.tick();
  line = command;
  engine.tick();
  return engine.vars[9] === 0;
}

test("Write tests first: command words are checked when tests run, using the real parser", () => {
  // The dictionary knows keycard, dont, "ice cream" and the ignored filler "the".
  const cases: [command: string, accepted: boolean][] = [
    ["take key", true],
    ["TAKE KEY", true],
    ["take, the key!", true],
    ["take key-card", true],
    ["don't look", true],
    ["take ice cream", true],
    ["frobnicate key", false],
  ];
  for (const [command, accepted] of cases)
    assert.equal(realParserAccepts(command), accepted, `real parser: ${command}`);
  for (const [command, accepted] of cases) {
    const state = world();
    const written = executeAgentTool(state, "write_game_tests", {
      mode: "replace",
      names: null,
      tests: [{ ...takeKey, steps: [step("command", { command })], expect: null }],
    });
    assert.equal(
      written.success,
      true,
      `well-formed command ${JSON.stringify(command)} saves before its vocabulary exists`,
    );
    const run = executeAgentTool(state, "run_game_tests", { names: null });
    assert.equal(run.success, accepted, `runtime parser: ${command}`);
    if (!accepted) assert.match(run.error ?? "", /frobnicate/);
  }
});

test("run_game_tests replays stored tests and puts the verdict first", () => {
  const state = world();
  const broken = {
    ...takeKey,
    name: "key opens nothing",
    expect: expectation({ flags: [{ id: 31, value: true }] }),
  };
  executeAgentTool(state, "write_game_tests", {
    mode: null,
    names: null,
    tests: [takeKey, broken],
  });
  const all = executeAgentTool(state, "run_game_tests", { names: null });
  assert.equal(all.success, false);
  assert.match(
    all.error ?? "",
    /^1 game test pass, 1 fail: "key opens nothing" Expected flag 31=true; observed false\. \(room 1, cycle \d+\)\.$/,
  );
  const outcomes = all.details?.["gameTests"] as { name: string; passed: boolean }[];
  assert.deepEqual(
    outcomes.map((outcome) => [outcome.name, outcome.passed]),
    [
      ["take the key", true],
      ["key opens nothing", false],
    ],
  );
  assert.equal(all.images?.length, 1, "the failing frame comes along");
  const one = executeAgentTool(state, "run_game_tests", { names: ["take the key"] });
  assert.equal(one.success, true, one.error ?? "");
  assert.match(one.message ?? "", /^1 game test pass, 0 fail\./);
  const missing = executeAgentTool(state, "run_game_tests", { names: ["nope"] });
  assert.equal(missing.success, false);
  assert.match(missing.error ?? "", /No game test named "nope"/);
  assert.equal(verdictLine([]), "No game tests stored.");
});

test("stored test runs are deterministic: seeded random and a virtual clock", () => {
  const state = world();
  const args = {
    room: 1,
    spawnX: null,
    spawnY: null,
    steps: takeKey.steps,
    expect: null,
    cycleBudget: null,
    instructionBudget: null,
  };
  const first = playtestRoom(state, args);
  const second = playtestRoom(state, args);
  assert.equal(first.success, true, first.error ?? "");
  // v50 is random(1, 100) from room setup: identical across runs, and every
  // other observed state field too.
  assert.deepEqual(first.details?.["state"], second.details?.["state"]);
  const v50 = (
    first.details?.["state"] as { nonzeroVariables: { id: number; value: number }[] }
  ).nonzeroVariables.find((entry) => entry.id === 50);
  assert.ok(v50 && v50.value >= 1 && v50.value <= 100, "the seeded random source ran");
});

test("a write tool leads with the verdict and reports selection, coverage and parse failures", () => {
  const state = world();
  executeAgentTool(state, "write_game_tests", { mode: null, names: null, tests: [takeKey] });
  const kept = executeAgentTool(state, "write_logic", { room: 1, source: ROOM_LOGIC });
  assert.equal(kept.success, true, kept.error ?? "");
  assert.match(
    kept.message ?? "",
    /^Game tests: 1 game test pass, 0 fail\. 1 of 1 game tests rerun \(selection: room 1\)(?:; \d+ reused unchanged-tree verdicts?)?\. Logic 1 compiled successfully/,
  );
  assert.deepEqual(kept.details?.["gameTestsRerun"], { ran: 1, stored: 1, notRun: 0 });
  const broken = executeAgentTool(state, "write_logic", {
    room: 1,
    source: ROOM_LOGIC.replace("set(f30);", ""),
  });
  assert.equal(broken.success, false);
  assert.match(
    broken.message ?? "",
    /^Game tests: 0 game tests pass, 1 fail: "take the key" Expected flag 30=true/,
  );
  const outcomes = broken.details?.["gameTests"] as { passed: boolean }[];
  assert.equal(outcomes[0]?.passed, false);
  // The global dynamic dispatcher means another room cannot be proven irrelevant.
  const elsewhere = executeAgentTool(state, "write_logic", { room: 2, source: "return;" });
  assert.equal(elsewhere.success, false);
  assert.match(elsewhere.message ?? "", /^Game tests:/);
});

test("reruns report skipped coverage instead of looking like full coverage", () => {
  const state = world();
  const nine = Array.from({ length: 9 }, (_, index) => ({ ...takeKey, name: `puzzle ${index}` }));
  executeAgentTool(state, "write_game_tests", { mode: null, names: null, tests: nine });
  const written = executeAgentTool(state, "write_logic", { room: 1, source: ROOM_LOGIC });
  assert.equal(written.success, true, written.error ?? "");
  assert.match(
    written.message ?? "",
    /^Game tests: 8 game tests pass, 0 fail\. 8 of 9 game tests rerun \(selection: room 1\)(?:; \d+ reused unchanged-tree verdicts?)?; 1 not run\./,
  );
  assert.deepEqual(written.details?.["gameTestsRerun"], { ran: 8, stored: 9, notRun: 1 });
});

test("verdicts are reused for the same tree and rerun when the tree moves", () => {
  const state = world();
  executeAgentTool(state, "write_game_tests", { mode: null, names: null, tests: [takeKey] });
  // Saving a document does not run it. A second run reuses the first verdict.
  const initial = executeAgentTool(state, "run_game_tests", { names: null });
  assert.equal(initial.details?.["reused"], 0);
  const first = executeAgentTool(state, "run_game_tests", { names: null });
  assert.equal(first.success, true, first.error ?? "");
  assert.equal(first.details?.["reused"], 1);
  const reusedOutcome = (first.details?.["gameTests"] as { reused?: boolean }[])[0];
  assert.equal(reusedOutcome?.reused, true);

  // A real change moves the tree; the write's own rerun simulates fresh and
  // caches the new verdict, so a later re-ask reuses it again.
  const written = executeAgentTool(state, "write_logic", {
    room: 1,
    source: ROOM_LOGIC.replace("set(f30);", ""),
  });
  const freshOutcome = (
    written.details?.["gameTests"] as { reused?: boolean; passed: boolean }[]
  )[0];
  assert.equal(freshOutcome?.reused, undefined, "the write simulated on the new tree");
  assert.equal(freshOutcome?.passed, false);
  const moved = executeAgentTool(state, "run_game_tests", { names: null });
  assert.equal(moved.details?.["reused"], 1);
});

test("a malformed stored test document is reported loudly on the next write", () => {
  const state = world();
  state.testsPayload = new TextEncoder().encode("{");
  const written = executeAgentTool(state, "write_logic", { room: 1, source: ROOM_LOGIC });
  assert.equal(written.success, true, written.error ?? "");
  assert.match(
    written.message ?? "",
    /^Game tests: TESTS\.JSON could not be parsed \(TESTS\.JSON is not valid JSON\.\)/,
  );
  // run_game_tests fails loudly too instead of running nothing.
  const run = executeAgentTool(state, "run_game_tests", { names: null });
  assert.equal(run.success, false);
  assert.match(run.error ?? "", /not valid JSON/);
});

test("replace repairs malformed tests while failed validation preserves the original bytes", () => {
  const state = world();
  const corrupt = new TextEncoder().encode("{");
  state.testsPayload = corrupt;
  const bad = executeAgentTool(state, "write_game_tests", {
    mode: "replace",
    names: null,
    tests: [{ ...takeKey, cycleBudegt: 10 }],
  });
  assert.equal(bad.success, false);
  assert.equal(state.testsPayload, corrupt);
  const merge = executeAgentTool(state, "write_game_tests", {
    mode: "merge",
    names: null,
    tests: [takeKey],
  });
  assert.equal(merge.success, false);
  assert.equal(state.testsPayload, corrupt);
  const replaced = executeAgentTool(state, "write_game_tests", {
    mode: "replace",
    names: null,
    tests: [takeKey],
  });
  assert.equal(replaced.success, true, replaced.error ?? "");
  const run = executeAgentTool(state, "run_game_tests", { names: null });
  assert.equal(run.success, true, run.error ?? "");
});

test("the extended step vocabulary runs in the simulation", () => {
  const state = world();
  // key: a PC key word dismisses the opening modal like Enter does.
  const withModal = world(
    ROOM_LOGIC.replace(
      'if (said("take", "key"))',
      'if (!isset(f31)) {set(f31);print("Welcome");}\nif (said("take", "key"))',
    ),
  );
  const keyed = playtestRoom(withModal, {
    room: 1,
    spawnX: null,
    spawnY: null,
    steps: [step("key", { key: 13 }), ...takeKey.steps],
    expect: takeKey.expect,
    cycleBudget: null,
    instructionBudget: null,
  });
  assert.equal(keyed.success, true, keyed.error ?? "");
  // direction: a numeric heading steers ego like a named move.
  const headed = playtestRoom(state, {
    room: 1,
    spawnX: null,
    spawnY: null,
    steps: [step("direction", { direction: 3, ticks: 20 })],
    expect: expectation({
      object: { num: 0, view: 0, x0: 82, y0: 118, x1: 159, y1: 122, active: true },
    }),
    cycleBudget: null,
    instructionBudget: null,
  });
  assert.equal(headed.success, true, headed.error ?? "");
  // direction with compass name synonym 'east' and move with numeric '3' both work equivalently
  const headedSynonym = playtestRoom(state, {
    room: 1,
    spawnX: null,
    spawnY: null,
    steps: [step("direction", { direction: "east", ticks: 20 })],
    expect: expectation({
      object: { num: 0, view: 0, x0: 82, y0: 118, x1: 159, y1: 122, active: true },
    }),
    cycleBudget: null,
    instructionBudget: null,
  });
  assert.equal(headedSynonym.success, true, headedSynonym.error ?? "");
  const movedNumeric = playtestRoom(state, {
    room: 1,
    spawnX: null,
    spawnY: null,
    steps: [step("move", { direction: 3, ticks: 20 })],
    expect: expectation({
      object: { num: 0, view: 0, x0: 82, y0: 118, x1: 159, y1: 122, active: true },
    }),
    cycleBudget: null,
    instructionBudget: null,
  });
  assert.equal(movedNumeric.success, true, movedNumeric.error ?? "");
  // walkTo steers to the target; reachable asserts the same from the final state.
  const walked = playtestRoom(state, {
    room: 1,
    spawnX: null,
    spawnY: null,
    steps: [step("walkTo", { x: 100, y: 120 })],
    expect: expectation({
      object: { num: 0, view: null, x0: 98, y0: 118, x1: 102, y1: 122, active: true },
      reachable: { x: 120, y: 120 },
    }),
    cycleBudget: null,
    instructionBudget: null,
  });
  assert.equal(walked.success, true, walked.error ?? "");
  // walkWaypoints steers through intermediate points to a destination.
  const waypointed = playtestRoom(state, {
    room: 1,
    spawnX: null,
    spawnY: null,
    steps: [
      step("walkWaypoints", {
        waypoints: [
          [85, 120],
          [85, 125],
        ],
      }),
    ],
    expect: expectation({
      object: { num: 0, view: null, x0: 84, y0: 124, x1: 86, y1: 126, active: true },
    }),
    cycleBudget: null,
    instructionBudget: null,
  });
  assert.equal(waypointed.success, true, waypointed.error ?? "");
  // walkPath routes ego into a target bounding box.
  const pathWalked = playtestRoom(state, {
    room: 1,
    spawnX: null,
    spawnY: null,
    steps: [step("walkPath", { target: { x0: 90, y0: 120, x1: 95, y1: 125 } })],
    expect: expectation({
      object: { num: 0, view: null, x0: 89, y0: 119, x1: 96, y1: 126, active: true },
    }),
    cycleBudget: null,
    instructionBudget: null,
  });
  assert.equal(pathWalked.success, true, pathWalked.error ?? "");
  // A barrier blocks both walkTo and reachable. Allow enough movement for the
  // unobstructed distance so this checks geometry, not a shorter route budget.
  const blocked = world();
  blocked.container.putResource("picture", 1, Uint8Array.of(0xf2, 0, 0xf6, 156, 0, 156, 167, 0xff));
  const walled = playtestRoom(blocked, {
    room: 1,
    spawnX: null,
    spawnY: null,
    steps: [step("walkTo", { x: 158, y: 120, ticks: 120 })],
    expect: null,
    cycleBudget: null,
    instructionBudget: null,
  });
  assert.equal(walled.success, false);
  assert.match(walled.error ?? "", /walkTo did not reach its goal/);
  assert.equal(
    (walled.details?.["navigation"] as { status: string }).status,
    "unreachable_under_current_model",
  );
  const unreachable = playtestRoom(blocked, {
    room: 1,
    spawnX: null,
    spawnY: null,
    steps: [],
    expect: expectation({ reachable: { x: 158, y: 120 } }),
    cycleBudget: null,
    instructionBudget: null,
  });
  assert.equal(unreachable.success, false);
  assert.match(unreachable.error ?? "", /\(158,120\) reachable/);
  // answer feeds get.string; without one the game reports the missing input.
  const answered = playtestRoom(state, {
    room: 1,
    spawnX: null,
    spawnY: null,
    steps: [
      step("answer", { answer: "xyzzy" }),
      step("command", { command: "look" }),
      step("wait", { ticks: 2 }),
    ],
    expect: expectation({ vars: [{ id: 41, value: 1, min: null, max: null }] }),
    cycleBudget: null,
    instructionBudget: null,
  });
  assert.equal(answered.success, true, answered.error ?? "");
  const unanswered = playtestRoom(state, {
    room: 1,
    spawnX: null,
    spawnY: null,
    steps: [step("command", { command: "look" }), step("wait", { ticks: 2 })],
    expect: null,
    cycleBudget: null,
    instructionBudget: null,
  });
  assert.equal(unanswered.success, false);
  assert.match(unanswered.error ?? "", /answer step/);
});

test("wait accepts cycles or an until predicate over room, flag and var", () => {
  const state = world();
  const until = (predicate: unknown, ticks = 10) =>
    playtestRoom(state, {
      room: 1,
      spawnX: null,
      spawnY: null,
      steps: [
        step("command", { command: "take key" }),
        step("enter"),
        step("wait", { until: predicate, ticks }),
      ],
      expect: null,
      cycleBudget: null,
      instructionBudget: null,
    });
  assert.equal(until({ room: 1, flag: null, var: null }).success, true);
  assert.equal(until({ room: null, flag: { id: 30, value: true }, var: null }).success, true);
  assert.equal(
    until({ room: null, flag: null, var: { id: 40, value: 7, min: null, max: null } }).success,
    true,
  );
  assert.equal(
    until({ room: null, flag: null, var: { id: 40, value: null, min: 5, max: 10 } }).success,
    true,
  );
  const unmet = until({ room: null, flag: { id: 31, value: true }, var: null }, 5);
  assert.equal(unmet.success, false);
  assert.match(unmet.error ?? "", /did not satisfy.*within 5 cycles/);
});

test("expect.printed sees every message of a long scenario", () => {
  // Only the first 32 printed messages used to be kept, so a message printed
  // late in a long test was reported as never printed.
  const state = world(`
if (isset(f5)) {
 assignn(v10, 1); load.pic(v10); draw.pic(v10); show.pic();
 load.view(0); animate.obj(0); set.view(0,0); position(0,80,120); draw(0); accept.input();
}
if (said("look")) {
 addn(v44, 1);
 if (equaln(v44, 40)) { print("The fortieth look."); } else { print("Again."); }
}
return;`);
  const result = playtestRoom(state, {
    room: 1,
    spawnX: null,
    spawnY: null,
    steps: Array.from({ length: 40 }, () => [
      step("command", { command: "look" }),
      step("enter"),
    ]).flat(),
    expect: expectation({ printed: "fortieth look" }),
    cycleBudget: null,
    instructionBudget: null,
  });
  assert.equal(result.success, true, result.error ?? "");
});

test("a direction or move step can walk until a predicate holds", () => {
  // Opus wrote "walk right until room 2" as a direction step with until in
  // two Genesis benchmark runs. The room copies ego's x into v42 each cycle.
  const state = world(`${ROOM_LOGIC.replace("return;", "")}get.posn(o0, v42, v43);\nreturn;`);
  const walk = (action: string, ticks: number | null) =>
    playtestRoom(state, {
      room: 1,
      spawnX: null,
      spawnY: null,
      steps: [
        step(action, {
          direction: "right",
          until: { room: null, flag: null, var: { id: 42, value: null, min: 100, max: null } },
          ticks,
        }),
      ],
      expect: null,
      cycleBudget: null,
      instructionBudget: null,
    });
  for (const action of ["direction", "move"]) {
    const walked = walk(action, null);
    assert.equal(walked.success, true, walked.error ?? "");
    const short = walk(action, 5);
    assert.equal(short.success, false);
    assert.match(short.error ?? "", new RegExp(`${action} did not satisfy v42 .* within 5 cycles`));
  }
  const stored = parseGameTests(
    new TextEncoder().encode(
      JSON.stringify({
        format: GAME_TESTS_FORMAT,
        tests: [
          {
            ...takeKey,
            steps: [{ action: "direction", direction: 3, until: { room: 2 }, ticks: 60 }],
          },
        ],
      }),
    ),
  );
  assert.deepEqual(stored.tests[0]?.steps[0]?.["until"], { room: 2, flag: null, var: null });
});

test("score, var range, object and reachable expectations report observed values", () => {
  const state = world();
  const run = (expect: unknown) =>
    playtestRoom(state, {
      room: 1,
      spawnX: null,
      spawnY: null,
      steps: takeKey.steps,
      expect,
      cycleBudget: null,
      instructionBudget: null,
    });
  assert.equal(run(expectation({ score: 5 })).success, true);
  const score = run(expectation({ score: 4 }));
  assert.equal(score.success, false);
  assert.match(score.error ?? "", /Expected score 4; observed 5/);
  assert.equal(
    run(expectation({ vars: [{ id: 40, value: null, min: 5, max: 10 }] })).success,
    true,
  );
  const range = run(expectation({ vars: [{ id: 40, value: null, min: 8, max: 10 }] }));
  assert.equal(range.success, false);
  assert.match(range.error ?? "", /Expected v40 in 8\.\.10; observed 7/);
  const view = run(
    expectation({
      object: { num: 0, view: 1, x0: null, y0: null, x1: null, y1: null, active: null },
    }),
  );
  assert.equal(view.success, false);
  assert.match(view.error ?? "", /object 0/);
});

test("the speedrun runner imports the shared step vocabulary", () => {
  assert.equal(RUNNER_DIRECTION_KEYS, DIRECTION_KEYS, "one PC direction-key table");
  assert.equal(runnerRandomSource, randomSource, "one seeded random source");
  assert.deepEqual(Array.from({ length: 4 }, randomSource(1)), [50, 92, 122, 150]);
  for (const [dx, dy, direction] of [
    [0, 0, 0],
    [0, -1, 1],
    [1, -1, 2],
    [1, 0, 3],
    [1, 1, 4],
    [0, 1, 5],
    [-1, 1, 6],
    [-1, 0, 7],
    [-1, -1, 8],
  ] as const)
    assert.equal(directionForDelta(dx, dy), direction, `delta ${dx},${dy}`);
});

test("genesis and orientation prompts require a stored test per puzzle", () => {
  const genesis = createGenesisPrompt("A quiet courtyard.", createStarterProject("boilerplate"));
  assert.match(genesis, /write_game_tests/);
  assert.match(genesis, /run_game_tests/);
  assert.match(genesis, /each puzzle|every puzzle/);
  const orientation = createOrientationPrompt({
    game: "kq1",
    profile: "2.917",
    room: 1,
    roomBrief: "logic 1",
  });
  assert.match(orientation, /write_game_tests/);
  assert.match(orientation, /run_game_tests/);
  assert.match(orientation, /each puzzle|every puzzle/);
});

test("TESTS.JSON survives a ZIP import beside the game files", () => {
  const state = world();
  executeAgentTool(state, "write_game_tests", { mode: null, names: null, tests: [takeKey] });
  const files = new Map<string, Uint8Array>();
  for (const [name, bytes] of state.getFiles()) files.set(`Game/${name}`, bytes);
  const opened = readGameFiles(files);
  assert.deepEqual(parseGameTests(opened.files[GAME_TESTS_FILE]).tests, [takeKey]);
});

test("TESTS.JSON travels in the project archive and never in the game export", async () => {
  // The tests are walkthroughs (rooms, commands, the flags a puzzle sets): a
  // project archive continues the work elsewhere, a game export is published.
  const state = world();
  executeAgentTool(state, "write_game_tests", { mode: null, names: null, tests: [takeKey] });
  const data = {
    projectId: requireProjectId("world"),
    title: "World",
    authoredAt: "2026-09-07T00:00:00.000Z",
    provider: "stub",
    model: "local-playback",
    files: Object.fromEntries(state.getFiles()),
    words: [...DICTIONARY] as [string, number][],
  };
  const published = await readGameZip(buildPublicGameZip(data));
  assert.equal(published.files[GAME_TESTS_FILE], undefined, "a published game keeps its secrets");
  const project = await readGameZip(await buildProjectZip(data));
  assert.deepEqual(parseGameTests(project.files[GAME_TESTS_FILE]).tests, [takeKey]);
});

/**
 * The recorder's setup capture, played by hand: the real engine boots, the
 * player takes the key, and serialize() writes the interpreter state exactly
 * as the browser recorder does when a recording starts.
 */
function recordSetupImage(state: AgentSessionState): string {
  const container = openContainer(state.getFiles(), { kind: state.profile.container });
  let line: string | null = null;
  const host: EngineHost = {
    print: () => {},
    displayAt: () => {},
    statusLine: () => {},
    randomByte: () => 42,
    takeInputLine: () => {
      const taken = line;
      line = null;
      return taken;
    },
    takeKeys: () => [],
  };
  const engine = new Engine(container, host, state.sources.words, {
    profile: state.profile,
  });
  engine.tick(); // Boot: logic 0 enters room 1.
  line = "take key";
  engine.tick(); // The said("take", "key") rule fires and prints.
  assert.equal(engine.flags[30], 1, "the recording engine really took the key");
  assert.equal(engine.vars[40], 7);
  if (engine.modalKind) engine.ackPrint();
  engine.tick();
  return Buffer.from(engine.serialize()).toString("base64");
}

test("Review shows a changed start state, even when only the saved game behind it changed", () => {
  const state = world();
  const booted = new Engine(
    openContainer(state.getFiles()),
    {
      print() {},
      displayAt() {},
      statusLine() {},
      takeInputLine: () => null,
      takeKeys: () => [],
    },
    state.sources.words,
    { profile: state.profile },
  );
  booted.tick();
  const first = Buffer.from(booted.serialize()).toString("base64");
  const second = recordSetupImage(state);
  const document = (setup?: { image: string }) =>
    serializeGameTests([{ ...takeKey, ...(setup ? { setup } : {}) }]);
  const startRow = (before: Uint8Array, after: Uint8Array) =>
    gameTestReviewChanges(before, after, state.profile)[0]?.rows.find(
      (row) => row.label === "Start state",
    );
  assert.deepEqual(startRow(document(), document({ image: first })), {
    label: "Start state",
    before: "Fresh start",
    after: "Saved game",
  });
  assert.deepEqual(startRow(document({ image: first }), document({ image: second })), {
    label: "Start state",
    before: "Saved game",
    after: "Different saved game",
  });
});

test("The tests table counts what the player did, including a recording that typed look", () => {
  const state = world();
  const engine = new Engine(
    openContainer(state.getFiles()),
    {
      print() {},
      displayAt() {},
      statusLine() {},
      takeInputLine: () => null,
      takeKeys: () => [],
    },
    state.sources.words,
    { profile: state.profile },
  );
  engine.tick();
  const setup = {
    image: Buffer.from(engine.recordingImage()!).toString("base64"),
    replay: JSON.stringify({
      state: engine.captureReplayState(),
      operations: [
        [
          "tick",
          [
            ["line", "look"],
            ["keys", []],
            ["random", 4],
          ],
        ],
        ["clock", 1],
        [
          "tick",
          [
            ["line", null],
            ["keys", [13]],
          ],
        ],
        ["release", [["keys", []]]],
        ["ack"],
        ["navigate", 2],
      ],
    }),
  };
  const [recorded, authored] = parseGameTests(
    serializeGameTests([{ ...takeKey, name: "look", steps: [], setup }, takeKey]),
    state.profile,
  ).tests;
  // "look", the Enter that closed its message, a click that closed the next one and a menu arrow.
  assert.equal(gameTestActionCount(recorded!), 4);
  assert.equal(gameTestActionCount(authored!), 2);
});

test("recorded test reads omit opaque setup and paginate complete editable definitions", () => {
  const state = world();
  const engine = new Engine(
    openContainer(state.getFiles()),
    {
      print() {},
      displayAt() {},
      statusLine() {},
      takeInputLine: () => null,
      takeKeys: () => [],
    },
    state.sources.words,
    { profile: state.profile },
  );
  engine.tick();
  const setup = {
    image: Buffer.from(engine.recordingImage()!).toString("base64"),
    replay: JSON.stringify({
      state: engine.captureReplayState(),
      operations: Array.from({ length: 1000 }, () => ["clock", 1]),
    }),
  };
  state.testsPayload = serializeGameTests([
    { ...takeKey, setup, steps: Array.from({ length: 256 }, () => step("wait", { ticks: 1 })) },
  ]);
  const original = state.testsPayload;
  const listed = executeAgentTool(state, "read_game_tests", { names: null, offset: null });
  assert.equal(listed.success, true, listed.error ?? "");
  assert.ok(splitToolResult(listed).text.length < 12000);
  assert.equal(JSON.stringify(listed).includes(setup.image), false);
  let offset: number | null = 0;
  let definition = "";
  let pages = 0;
  do {
    const page = executeAgentTool(state, "read_game_tests", { names: [takeKey.name], offset });
    assert.equal(page.success, true, page.error ?? "");
    assert.ok(splitToolResult(page).text.length < 131072);
    assert.equal(typeof page.details?.["definition"], "string");
    definition += page.details!["definition"] as string;
    const next = page.details!["nextOffset"];
    assert.ok(next === null || (typeof next === "number" && next > offset));
    offset = next as number | null;
    assert.ok(++pages < 100, "pagination makes bounded progress");
  } while (offset !== null);
  const decoded = JSON.parse(definition) as GameTest[];
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0]!.steps.length, 256);
  assert.equal(decoded[0]!.setup, undefined);
  assert.equal(pages, 1, "ordinary definitions fit in a whole-resource read");
  assert.equal(state.testsPayload, original, "reading never mutates the archive");
  assert.equal(
    executeAgentTool(state, "read_game_tests", { names: [takeKey.name], offset: -1 }).success,
    false,
  );
});

test("merge edits preserve the recorded setup and legacy RNG when the model omits them or sends null", () => {
  const state = world();
  const setup = { image: recordSetupImage(state) };
  state.testsPayload = serializeGameTests([{ ...takeKey, setup, rngVersion: 1 }]);
  for (const supplied of [undefined, null]) {
    const result = executeAgentTool(state, "write_game_tests", {
      mode: "merge",
      names: null,
      tests: [
        {
          ...takeKey,
          ...(supplied === undefined ? {} : { setup: supplied, rngVersion: supplied }),
        },
      ],
    });
    assert.equal(result.success, true, result.error ?? "");
    const stored: GameTest = parseGameTests(state.testsPayload).tests[0]!;
    assert.deepEqual(stored.setup, setup);
    assert.equal(stored.rngVersion, 1);
  }
  const replaced = executeAgentTool(state, "write_game_tests", {
    mode: "replace",
    names: null,
    tests: [takeKey],
  });
  assert.equal(replaced.success, true, replaced.error ?? "");
  const stored = parseGameTests(state.testsPayload).tests[0]!;
  assert.equal(stored.setup, undefined);
  assert.equal(stored.rngVersion, undefined);
});

test("test-read summaries remain bounded at capacity and JSON pages preserve escaped text", () => {
  const state = world();
  const tests = Array.from({ length: 64 }, (_, i) => ({
    ...takeKey,
    name: String(i).padEnd(60, "x"),
    expect: { printed: '"\\\n'.repeat(66) },
  }));
  state.testsPayload = serializeGameTests(tests);
  const summary = executeAgentTool(state, "read_game_tests", { names: null });
  assert.equal(summary.success, true, summary.error ?? "");
  assert.equal((summary.details!["tests"] as unknown[]).length, 64);
  assert.ok(splitToolResult(summary).text.length < 12000);
  const names = tests.map((test) => test.name);
  let offset: number | null = 0;
  let definition = "";
  do {
    const page = executeAgentTool(state, "read_game_tests", { names, offset });
    assert.equal(page.success, true, page.error ?? "");
    assert.ok(splitToolResult(page).text.length < 400000);
    definition += page.details!["definition"] as string;
    const next = page.details!["nextOffset"] as number | null;
    assert.ok(next === null || next > offset);
    offset = next;
  } while (offset !== null);
  assert.deepEqual(JSON.parse(definition), parseGameTests(state.testsPayload).tests);
});

test("a recorded setup replays from mid-game state against the CURRENT resources", () => {
  const state = world();
  const image = recordSetupImage(state);
  // After the recording, the game is patched: the take-key rule no longer
  // carries the item or sets the flag, and its message text changed.
  const patched = executeAgentTool(state, "write_logic", {
    room: 1,
    source: ROOM_LOGIC.replace(
      'if (said("take", "key")) {get(0);set(f30);assignn(v40, 7);assignn(v3, 5);print("You take the key.");}',
      'if (said("take", "key")) {assignn(v3, 5);print("You grab the key.");}',
    ),
  });
  assert.equal(patched.success, true, patched.error ?? "");
  const resumed = {
    name: "resume with the key",
    room: 1,
    spawnX: null,
    spawnY: null,
    setup: { image },
    steps: [step("command", { command: "take key" }), step("enter")],
    expect: expectation({
      carriedItems: [0],
      flags: [{ id: 30, value: true }],
      vars: [{ id: 40, value: 7, min: null, max: null }],
      printed: "You grab the key.",
      score: 5,
    }),
    cycleBudget: null,
  };
  // f30 and the carried item can only come from the restored image (the
  // patched logic never sets them); the new message text can only come from
  // the CURRENT resources. One verdict proves both halves of the contract.
  const fresh = {
    name: "fresh boot has no key",
    room: 1,
    spawnX: null,
    spawnY: null,
    steps: resumed.steps,
    expect: resumed.expect,
    cycleBudget: null,
  };
  const written = executeAgentTool(state, "write_game_tests", {
    mode: null,
    names: null,
    tests: [resumed, fresh],
  });
  assert.equal(written.success, true, written.error ?? "");
  const only = executeAgentTool(state, "run_game_tests", { names: ["resume with the key"] });
  assert.equal(only.success, true, only.error ?? "");
  const all = executeAgentTool(state, "run_game_tests", { names: null });
  assert.equal(all.success, false);
  assert.match(
    all.error ?? "",
    /^1 game test pass, 1 fail: "fresh boot has no key" Expected item 0 carried; observed room 1\. Expected flag 30=true; observed false\. Expected v40=7; observed 0\./,
  );
});

test("a malformed setup image is rejected at parse and at write_game_tests", () => {
  const state = world();
  const docBytes = (setup: unknown) =>
    new TextEncoder().encode(
      JSON.stringify({ format: GAME_TESTS_FORMAT, tests: [{ ...takeKey, setup }] }),
    );
  // Shape and base64 checks need no profile.
  assert.throws(
    () => parseGameTests(docBytes({ image: "not base64!!" })),
    /setup\.image must be standard padded base64/,
  );
  assert.throws(() => parseGameTests(docBytes({ image: 42 })), /setup\.image must be base64/);
  assert.throws(
    () => parseGameTests(docBytes({ image: "AAAA", extra: true })),
    /setup\.extra is not a known field/,
  );
  // Well-formed base64 that is not a save image this profile can restore
  // fails the decodeSave validation when the profile is known.
  const truncated = Buffer.from(recordSetupImage(state), "base64").subarray(0, 16);
  const alien = truncated.toString("base64");
  assert.throws(
    () => parseGameTests(docBytes({ image: alien }), state.profile),
    /setup\.image is not a save image/,
  );
  // write_game_tests runs the same validation with the session's profile.
  const written = executeAgentTool(state, "write_game_tests", {
    mode: null,
    names: null,
    tests: [{ ...takeKey, setup: { image: alien } }],
  });
  assert.equal(written.success, false);
  assert.match(written.error ?? "", /setup\.image is not a save image/);
  const badBase64 = executeAgentTool(state, "write_game_tests", {
    mode: null,
    names: null,
    tests: [{ ...takeKey, setup: { image: "??" } }],
  });
  assert.equal(badBase64.success, false);
  assert.match(badBase64.error ?? "", /setup\.image must be standard padded base64/);
  // Tests without setup serialize exactly like the pre-setup format.
  assert.ok(
    !new TextDecoder().decode(serializeGameTests([takeKey])).includes("setup"),
    "no-setup tests stay byte-identical",
  );
});

// Keep the GameTest type referenced so the stored shape stays exported.
const _typecheck: GameTest = takeKey;
void _typecheck;

test("a failing game test reports exact expected and observed values for the Tests panel", () => {
  const result = playtestRoom(world(), {
    room: 1,
    steps: [],
    expect: { room: 2, flags: [{ id: 30, value: true }], vars: [{ id: 40, value: 7 }] },
  });
  assert.equal(result.success, false);
  assert.deepEqual(result.details?.["failures"], [
    { kind: "room", id: null, expected: 2, observed: 1, stepIndex: null },
    { kind: "flag", id: 30, expected: true, observed: false, stepIndex: null },
    { kind: "var", id: 40, expected: 7, observed: 0, stepIndex: null },
  ]);
  const stepFailure = playtestRoom(world(), {
    room: 1,
    steps: [{ action: "wait", ticks: 1, until: { flag: { id: 30, value: true } } }],
  });
  assert.equal(stepFailure.details?.["failingStepIndex"], 0);
  assert.deepEqual(stepFailure.details?.["failures"], [
    {
      kind: "until",
      id: null,
      expected: { room: null, flag: { id: 30, value: true }, var: null },
      observed: { room: 1, flag: false, var: null },
      stepIndex: 0,
    },
  ]);
});

test("Write tests first: runs name missing rooms even when those rooms are planned", () => {
  const state = world();
  state.authoring.world.rooms["3"] = { title: "Future", description: "", exits: {} };
  const write = executeAgentTool(state, "write_game_tests", {
    mode: "replace",
    names: null,
    tests: [{ name: "Future room", room: 3, steps: [] }],
  });
  assert.equal(write.success, true);
  const run = executeAgentTool(state, "run_game_tests", { names: null });
  assert.equal(run.success, false);
  assert.match(run.error ?? "", /Room 3 is missing/);
});

const PLANNED_EXITS_LOGIC = `${ROOM_LOGIC.replace(/return;$/, "")}
if (said("dont")) { new.room(2); }
if (v2 == 2) { new.room(3); }
if (posn(o0, 99, 120, 99, 120)) { new.room(4); }
return;`;

for (const [name, room, spawnX, steps] of [
  ["command exit", 2, null, [{ action: "command", command: "dont" }]],
  ["edge exit", 3, 156, [{ action: "direction", direction: 3, until: { room: 3 } }]],
  ["position exit", 4, 99, [{ action: "wait", until: { room: 4 } }]],
] as const) {
  test(`a stored ${name} can prove the transition to a declared future room`, () => {
    const state = world(PLANNED_EXITS_LOGIC);
    state.authoring.world.rooms[String(room)] = { title: "Future", description: "", exits: {} };
    const scenario = { name, room: 1, spawnX, steps, expect: { room } };
    const probe = playtestRoom(state, scenario);
    assert.equal(probe.details?.["simulation"], "reached_planned_room", probe.error);
    assert.equal(probe.details?.["plannedRoom"], room);
    const write = executeAgentTool(state, "write_game_tests", { tests: [scenario] });
    assert.equal(write.success, true, write.error);
    const run = executeAgentTool(state, "run_game_tests", { names: null });
    assert.equal(run.success, true, run.error);
    assert.match(run.message ?? "", /verified a planned exit/);
    assert.deepEqual(
      (
        run.details?.["gameTests"] as { status: string; passed: boolean; plannedRoom: number }[]
      ).map(({ status, passed, plannedRoom }) => [status, passed, plannedRoom]),
      [["reached_planned_room", true, room]],
    );
    delete state.authoring.world.rooms[String(room)];
    const undeclared = executeAgentTool(state, "run_game_tests", { names: null });
    assert.equal(undeclared.success, false);
    assert.match(undeclared.error ?? "", new RegExp(`Room ${room} is missing`));
  });
}

test("a repeated command on the exit tick counts only if the game accepted that submission", () => {
  for (const disableInput of [false, true]) {
    const state = world(`${ROOM_LOGIC.replace(/return;$/, "")}
if (isset(f35)) { new.room(2); }
if (said("dont")) { set(f35); ${disableInput ? "prevent.input();" : ""} }`);
    state.authoring.world.rooms["2"] = { title: "Future", description: "", exits: {} };
    const command = { action: "command", command: "dont" };
    const scenario = { name: "exit", room: 1, steps: [command, command], expect: { room: 2 } };
    const write = executeAgentTool(state, "write_game_tests", { tests: [scenario] });
    assert.equal(write.success, true, write.error);
    const probe = playtestRoom(state, scenario);
    assert.equal(probe.success, true, probe.error);
    assert.equal(probe.details?.["plannedRoom"], 2);
    assert.match(probe.message ?? "", /steps and expectations after the transition were not run/);
    const planned = executeAgentTool(state, "run_game_tests", { names: null });
    assert.equal(planned.success, !disableInput, planned.error);

    state.container.putResource(
      "logic",
      2,
      assembleLogic("return;", { dictionary: DICTIONARY }).payload,
    );
    const built = executeAgentTool(state, "run_game_tests", { names: null });
    assert.equal(built.success, !disableInput, built.error);
  }
});

test("a stored planned exit accepts replies consumed in this room or an earlier room", () => {
  const state = world(PLANNED_EXITS_LOGIC);
  state.container.putResource(
    "logic",
    2,
    assembleLogic(PLANNED_EXITS_LOGIC.replace("new.room(2)", "new.room(3)"), {
      dictionary: DICTIONARY,
    }).payload,
  );
  state.authoring.world.rooms["3"] = { title: "Future", description: "", exits: {} };
  const reply = { action: "answer", answer: "Ada" };
  const prompt = { action: "command", command: "look" };
  const exit = { action: "command", command: "dont" };
  for (const [name, steps, passed] of [
    ["reply consumed in room 2", [exit, reply, prompt, exit], true],
    ["reply consumed in room 1", [reply, prompt, exit, exit], true],
    ["one reply still queued", [reply, reply, prompt, exit, exit], false],
  ] as const) {
    const scenario = { name, room: 1, steps, expect: { room: 3 } };
    const probe = playtestRoom(state, scenario);
    assert.equal(probe.success, true, probe.error);
    assert.equal(probe.details?.["plannedRoom"], 3);
    assert.match(probe.message ?? "", /steps and expectations after the transition were not run/);
    const write = executeAgentTool(state, "write_game_tests", { tests: [scenario] });
    assert.equal(write.success, true, write.error);
    const run = executeAgentTool(state, "run_game_tests", { names: [name] });
    assert.equal(run.success, passed, run.error ?? name);
  }
});

test("a stored planned exit leaves unfinished actions and assertions failing", () => {
  const state = world(PLANNED_EXITS_LOGIC);
  state.authoring.world.rooms["2"] = { title: "Future", description: "", exits: {} };
  state.authoring.world.rooms["3"] = { title: "Other future", description: "", exits: {} };
  const exit = { action: "command", command: "dont" };
  const tests = [
    { name: "later action", steps: [exit, { action: "wait" }], expect: { room: 2 } },
    { name: "later assertion", steps: [exit], expect: { room: 2, score: 99 } },
    { name: "wrong destination", steps: [exit], expect: { room: 3 } },
    { name: "interrupted action", steps: [{ ...exit, ticks: 2 }], expect: { room: 2 } },
    { name: "unrecorded capture", steps: [{ ...exit, captureTicks: [1] }], expect: { room: 2 } },
    {
      name: "unused answer",
      steps: [{ action: "answer", answer: "hello" }, exit],
      expect: { room: 2 },
    },
    { name: "never reached", steps: [{ action: "wait", ticks: 1 }], expect: { room: 2 } },
  ];
  const write = executeAgentTool(state, "write_game_tests", {
    tests: tests.map((scenario) => ({ ...scenario, room: 1 })),
  });
  assert.equal(write.success, true, write.error);
  const run = executeAgentTool(state, "run_game_tests", { names: null });
  assert.equal(run.success, false);
  const outcomes = run.details?.["gameTests"] as {
    name: string;
    passed: boolean;
    failure: string;
  }[];
  assert.deepEqual(
    outcomes.map(({ name, passed }) => [name, passed]),
    tests.map(({ name }) => [name, false]),
  );
  assert.match(outcomes.at(-1)?.failure ?? "", /Expected room 2; observed room 1/);
});

test("a stored exit to an unbuilt room needs a transition request, and the built room runs its assertions", () => {
  const state = world(PLANNED_EXITS_LOGIC.replace("new.room(2)", "assignn(v0, 2)"));
  state.authoring.world.rooms["2"] = { title: "Future", description: "", exits: {} };
  const scenario = {
    name: "command exit",
    room: 1,
    steps: [{ action: "command", command: "dont" }],
    expect: { room: 2 },
  };
  const probe = playtestRoom(state, scenario);
  assert.equal(probe.success, true, probe.error);
  assert.deepEqual(probe.details?.["missingRooms"], []);
  const write = executeAgentTool(state, "write_game_tests", { tests: [scenario] });
  assert.equal(write.success, true, write.error);

  const run = executeAgentTool(state, "run_game_tests", { names: null });
  assert.equal(run.success, false);
  assert.match(run.error ?? "", /Did not reach the exit to planned room 2/);
  assert.deepEqual(
    (run.details?.["gameTests"] as { status: string; passed: boolean }[]).map(
      ({ status, passed }) => [status, passed],
    ),
    [["failed", false]],
  );

  state.container.putResource(
    "logic",
    1,
    assembleLogic(PLANNED_EXITS_LOGIC, {
      dictionary: DICTIONARY,
    }).payload,
  );
  state.container.putResource(
    "logic",
    2,
    assembleLogic("if (isset(f5)) { assignn(v3, 9); } return;", { dictionary: DICTIONARY }).payload,
  );
  const built = executeAgentTool(state, "write_game_tests", {
    mode: "replace",
    tests: [
      {
        ...scenario,
        steps: [...scenario.steps, { action: "wait" }],
        expect: { room: 2, score: 9 },
      },
    ],
  });
  assert.equal(built.success, true, built.error);
  const rerun = executeAgentTool(state, "run_game_tests", { names: null });
  assert.equal(rerun.success, true, rerun.error);
  assert.deepEqual(
    (rerun.details?.["gameTests"] as { status: string; passed: boolean }[]).map(
      ({ status, passed }) => [status, passed],
    ),
    [["passed", true]],
  );
});

test("Write tests first: runs name inventory objects that do not exist yet", () => {
  const state = world();
  const write = executeAgentTool(state, "write_game_tests", {
    mode: "replace",
    names: null,
    tests: [{ name: "Future key", room: 1, steps: [], expect: { carriedItems: [77] } }],
  });
  assert.equal(write.success, true);
  const run = executeAgentTool(state, "run_game_tests", { names: null });
  assert.equal(run.success, false);
  assert.match(run.error ?? "", /Object 77 is missing/);
});

test("Runs check the tests as Apply would leave them: the Agent's edits merge over the committed document", () => {
  const state = world();
  const committedTests = [takeKey, { ...takeKey, name: "Open door", expect: { score: 99 } }];
  let committed: string | undefined = JSON.stringify({
    format: GAME_TESTS_FORMAT,
    tests: committedTests,
  });
  state.readCommittedTests = () => committed;
  state.finishTestsBase = committed;
  state.testsPayload = new TextEncoder().encode(committed);
  executeAgentTool(state, "write_game_tests", {
    mode: "merge",
    names: null,
    tests: [
      { ...takeKey, expect: { score: 99 } },
      { ...takeKey, name: "Open door" },
    ],
  });
  const outcomes = () =>
    (
      executeAgentTool(state, "run_game_tests", { names: null }).details?.["gameTests"] as {
        name: string;
        passed: boolean;
      }[]
    ).map((test) => [test.name, test.passed]);
  // The edit that breaks "take the key" fails, and the edit that fixes "Open door" passes.
  assert.deepEqual(outcomes(), [
    ["take the key", false],
    ["Open door", true],
  ]);
  // A test the creator adds during the turn runs too.
  committed = JSON.stringify({
    format: GAME_TESTS_FORMAT,
    tests: [...committedTests, { ...takeKey, name: "Creator" }],
  });
  assert.deepEqual(outcomes(), [
    ["take the key", false],
    ["Open door", true],
    ["Creator", true],
  ]);
  // A test the creator deletes comes back only as the Agent's changed version, as Apply does.
  committed = JSON.stringify({ format: GAME_TESTS_FORMAT, tests: [committedTests[1]] });
  assert.deepEqual(outcomes(), [
    ["Open door", true],
    ["take the key", false],
  ]);
  committed = undefined;
  executeAgentTool(state, "write_game_tests", {
    mode: "replace",
    names: null,
    tests: committedTests,
  });
  assert.equal(executeAgentTool(state, "run_game_tests", { names: null }).details?.["ran"], 0);
});

for (const direction of ["fixes", "breaks"] as const)
  test(`Finish reports a test edit that ${direction} a test as Apply would leave it`, () => {
    const state = world();
    state.genesisComplete = true;
    const red = { ...takeKey, expect: { score: 99 } };
    const committed = JSON.stringify({
      format: GAME_TESTS_FORMAT,
      tests: [direction === "fixes" ? red : takeKey],
    });
    state.readCommittedTests = () => committed;
    state.finishTestsBase = committed;
    executeAgentTool(state, "write_game_tests", {
      mode: "merge",
      names: null,
      tests: [direction === "fixes" ? takeKey : red],
    });
    const refused = validateAgentHandover(state);
    assert.equal(refused.success, false);
    assert.equal(
      refused.details?.["testsVerdict"],
      direction === "fixes" ? "1 test passes." : "1 test fails: take the key",
    );
    assert.match(refused.error!, /^Not finished: give testReasons for "take the key"\./);
    const reason =
      direction === "fixes" ? "it checks the key, as you asked." : "it needs score 99.";
    const accepted = validateAgentHandover(state, [{ test: "take the key", reason }]);
    assert.equal(accepted.success, true, accepted.error ?? "");
    assert.equal(
      accepted.details?.["testsReport"],
      `${direction === "fixes" ? "1 test passes." : "1 test fails: take the key"}\n- take the key: ${reason}`,
    );
  });

test("Tests never block game edits: malformed tests remain visible in a successful handover verdict", () => {
  const state = world();
  state.genesisComplete = true;
  state.testsPayload = new TextEncoder().encode("{");
  const verdict = validateAgentHandover(state);
  assert.equal(verdict.success, true, verdict.error ?? "");
  assert.match(verdict.message ?? "", /TESTS.JSON.*valid JSON/);
  assert.match(String(verdict.details?.["testsVerdict"]), /valid JSON/);
});

test("Write tests first: recorded setup names missing resources and ignores unrelated object locations", () => {
  const state = world();
  state.objectPayload = buildObjectFile([
    { name: "key", startingRoom: 1 },
    { name: "future item", startingRoom: 77 },
  ]);
  const image = recordSetupImage(state);
  executeAgentTool(state, "write_game_tests", {
    mode: "replace",
    names: null,
    tests: [{ name: "Recorded key", room: 1, steps: [], expect: { room: 1 }, setup: { image } }],
  });
  const present = executeAgentTool(state, "run_game_tests", { names: null });
  assert.equal(present.success, true, present.error ?? "");
  state.container.putResources([{ kind: "view", num: 0, payload: null }]);
  const missing = executeAgentTool(state, "run_game_tests", { names: null });
  assert.equal(missing.success, false);
  assert.match(missing.error ?? "", /setup needs missing view 0/);
});

test("Agent finish names every red committed test, including creator tests, before handing over", () => {
  const state = world();
  state.genesisComplete = true;
  state.readCommittedTests = () =>
    JSON.stringify({
      format: GAME_TESTS_FORMAT,
      tests: [
        { ...takeKey, name: "Open door", expect: { score: 99 } },
        { ...takeKey, name: "Treasure", room: 5 },
      ],
    });
  const refused = validateAgentHandover(state);
  assert.equal(refused.success, false);
  assert.equal(
    refused.error,
    'Not finished: give testReasons for "Open door", "Treasure". Each red test needs a reason it stays red, and each existing test you changed or deleted needs a reason for the change.',
  );
  const partial = validateAgentHandover(state, [{ test: "Open door", reason: "needs work" }]);
  assert.match(partial.error!, /^Not finished: give testReasons for "Treasure"\./);
  const accepted = validateAgentHandover(state, [
    { test: "Open door", reason: "the score is wrong." },
    { test: "Treasure", reason: "room 5 is not built." },
  ]);
  assert.equal(accepted.success, true, accepted.error ?? "");
  assert.match(accepted.message!, /^2 tests fail: Open door, Treasure/);
});

test("The player sees each red test with the Agent's reason as written: an empty reason or the test's name is not one", () => {
  const state = world();
  state.genesisComplete = true;
  const names = ["Room 1. Intro", "Dr. Lee's door", "Score"];
  state.readCommittedTests = () =>
    JSON.stringify({
      format: GAME_TESTS_FORMAT,
      tests: names.map((name) => ({ ...takeKey, name, room: 5 })),
    });
  const reasons = ["Room 5 is not built yet. It comes next.", "部屋5がまだない", "0 -> 10"];
  const given = names.map((test, index) => ({ test, reason: ` ${reasons[index]} ` }));
  for (const testReasons of [
    null,
    "Room 1. Intro: room 5 is missing.\nDr. Lee's door: 部屋5がまだない\nScore: 0 -> 10",
    given.slice(1),
    [{ ...given[0], reason: "  " }, ...given.slice(1)],
    [{ ...given[0], reason: "room 1. intro." }, ...given.slice(1)],
    [{ test: "Room 1.", reason: "Intro needs room 5." }, ...given.slice(1)],
  ]) {
    const refused = validateAgentHandover(state, testReasons);
    assert.equal(refused.success, false, JSON.stringify(testReasons));
    assert.match(refused.error!, /"Room 1\. Intro"/);
  }
  const accepted = validateAgentHandover(state, given);
  assert.equal(accepted.success, true, accepted.error ?? "");
  const lines = names.map((name, index) => `${name}: ${reasons[index]}`);
  assert.deepEqual(accepted.details?.["testNotes"], lines);
  const report = [
    "3 tests fail: Room 1. Intro, Dr. Lee's door, Score",
    ...lines.map((line) => `- ${line}`),
  ].join("\n");
  assert.equal(accepted.details?.["testsReport"], report);
  assert.ok(accepted.message!.startsWith(`${report}\n`));
  assert.deepEqual(state.finishTestsNotes, lines);
});

test("A red test's reason matches its stored name exactly, so a name with spaces can still finish", () => {
  const state = world();
  state.genesisComplete = true;
  state.readCommittedTests = () =>
    JSON.stringify({
      format: GAME_TESTS_FORMAT,
      tests: [{ ...takeKey, name: "Open door ", room: 5 }],
    });
  const trimmed = validateAgentHandover(state, [{ test: "Open door", reason: "room 5 is next." }]);
  assert.match(trimmed.error!, /^Not finished: give testReasons for "Open door "\./);
  const accepted = validateAgentHandover(state, [
    { test: "Open door ", reason: "room 5 is next." },
  ]);
  assert.equal(accepted.success, true, accepted.error ?? "");
  assert.deepEqual(state.finishTestsNotes, ["Open door : room 5 is next."]);
});

test("Test edits the creator asked for finish once testReasons say why each changed", () => {
  const state = world();
  state.genesisComplete = true;
  state.finishTestsBase = new TextDecoder().decode(serializeGameTests([takeKey]));
  state.testsPayload = serializeGameTests([
    { ...takeKey, expect: expectation({ printed: "take the key" }) },
  ]);
  const refused = validateAgentHandover(state, null);
  assert.equal(refused.success, false);
  assert.match(refused.error!, /^Not finished: give testReasons for "take the key"\./);
  const accepted = validateAgentHandover(state, [
    { test: "take the key", reason: "it now checks only the printed message, as you asked." },
  ]);
  assert.equal(accepted.success, true, accepted.error ?? "");
  assert.equal(
    accepted.details?.["testsReport"],
    "1 test passes.\n- take the key: it now checks only the printed message, as you asked.",
  );
});

test("Agent finish starts with passing-test status and stays silent when no tests exist", () => {
  const state = world();
  state.genesisComplete = true;
  state.testsPayload = serializeGameTests([takeKey, { ...takeKey, name: "again" }]);
  assert.match(validateAgentHandover(state).message!, /^All 2 tests pass\./);
  state.testsPayload = serializeGameTests([takeKey]);
  assert.match(validateAgentHandover(state).message!, /^1 test passes\./);
  state.testsPayload = undefined;
  assert.doesNotMatch(validateAgentHandover(state).message!, /tests/i);
});

test("A failing affected-test rerun reports failure without losing the game edit", () => {
  const state = world();
  executeAgentTool(state, "write_game_tests", { mode: null, names: null, tests: [takeKey] });
  const result = executeAgentTool(state, "write_logic", {
    room: 1,
    source: ROOM_LOGIC.replace("set(f30);", ""),
  });
  assert.equal(result.success, false);
  assert.match(result.error!, /take the key/);
  state.genesisComplete = true;
  assert.equal(validateAgentHandover(state).success, false);
  assert.equal(
    validateAgentHandover(state, [{ test: "take the key", reason: "needs its flag set" }]).success,
    true,
  );
});

for (const change of ["delete", "weaken"] as const)
  test(`Agent finish shows a red test the Agent ${change === "delete" ? "deleted" : "weakened"} with its reason`, () => {
    const state = world();
    state.genesisComplete = true;
    const red = { ...takeKey, name: "Open door", expect: { score: 99 } };
    const committed = JSON.stringify({ format: GAME_TESTS_FORMAT, tests: [red] });
    state.readCommittedTests = () => committed;
    state.finishTestsBase = committed;
    executeAgentTool(
      state,
      "write_game_tests",
      change === "delete"
        ? { mode: "remove", names: ["Open door"], tests: null }
        : { mode: "merge", names: null, tests: [{ ...takeKey, name: "Open door" }] },
    );
    assert.match(validateAgentHandover(state).error!, /give testReasons for "Open door"/);
    const accepted = validateAgentHandover(state, [
      { test: "Open door", reason: "you asked to drop the score check." },
    ]);
    assert.equal(accepted.success, true, accepted.error ?? "");
    assert.equal(
      accepted.details?.["testsReport"],
      `${change === "delete" ? "" : "1 test passes.\n"}- Open door: you asked to drop the score check.`,
    );
  });

test("Agent finish includes proposed tests written first but ignores echoes the creator deleted", () => {
  const state = world();
  state.genesisComplete = true;
  const echo = { ...takeKey, name: "Echo" };
  state.finishTestsBase = JSON.stringify({ format: GAME_TESTS_FORMAT, tests: [echo] });
  state.testsPayload = serializeGameTests([echo]);
  state.readCommittedTests = () => undefined;
  assert.doesNotMatch(validateAgentHandover(state).message!, /tests/i);
  state.testsPayload = new TextEncoder().encode(
    JSON.stringify({
      format: GAME_TESTS_FORMAT,
      tests: [echo, { name: "Future room", room: 5, steps: [] }],
    }),
  );
  assert.equal(validateAgentHandover(state).success, false);
  assert.equal(
    validateAgentHandover(state, [{ test: "Future room", reason: "needs room 5" }]).success,
    true,
  );
});

test("Agent finish always checks creator's committed failures even when its original tests are unreadable", () => {
  const state = world();
  state.genesisComplete = true;
  state.testsPayload = new TextEncoder().encode("{");
  state.finishTestsBase = "{";
  state.readCommittedTests = () =>
    JSON.stringify({
      format: GAME_TESTS_FORMAT,
      tests: [{ name: "Creator future", room: 5, steps: [] }],
    });
  assert.equal(validateAgentHandover(state).success, false);
  assert.match(validateAgentHandover(state).error!, /"Creator future"/);
  const explained = validateAgentHandover(state, [
    { test: "Creator future", reason: "needs room 5" },
  ]);
  assert.equal(explained.success, true, explained.error ?? "");
  assert.match(explained.message!, /^1 test fails: Creator future/);
  assert.match(explained.message!, /valid JSON/);
});

test("Agent finish checks an intentional changed test re-added after the creator removed it", () => {
  const state = world();
  state.genesisComplete = true;
  state.finishTestsBase = JSON.stringify({
    format: GAME_TESTS_FORMAT,
    tests: [{ ...takeKey, name: "Re-add" }],
  });
  state.readCommittedTests = () => undefined;
  state.testsPayload = new TextEncoder().encode(
    JSON.stringify({ format: GAME_TESTS_FORMAT, tests: [{ name: "Re-add", room: 5, steps: [] }] }),
  );
  const refused = validateAgentHandover(state);
  assert.equal(refused.success, false);
  assert.match(refused.error!, /"Re-add"/);
  assert.equal(
    validateAgentHandover(state, [{ test: "Re-add", reason: "needs room 5" }]).success,
    true,
  );
});
