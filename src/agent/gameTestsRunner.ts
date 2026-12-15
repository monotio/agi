import { mergeGameTestsByName } from "./gameTestComparison.ts";
/** Stored tests run through the same detached interpreter as Agent playtests. */
import { createContainer } from "../container/container.ts";
import { assembleLogic } from "../logic/assembler.ts";
import { parseWordsTok } from "../logic/words.ts";
import { Engine, type EngineHost } from "../runtime/engine.ts";
import { readInventoryObjects } from "./inventory.ts";
import { testSetupReferences } from "../authoring/renumberTestSetup.ts";
import { decodeRecordedReplay } from "./recordedReplay.ts";
import { decodeBase64, type UntilPredicate } from "./gameTestSteps.ts";
import { playtestRoom, type PlaytestFailure } from "./playtest.ts";
import { resourceSetHint } from "./authoringState.ts";
import type { AgentSessionState, AgentToolResult } from "./agentState.ts";
import { disassembleLogic } from "../logic/disassembler.ts";
import type { ResourceKind } from "../types.ts";
import { GAME_TESTS_FILE, parseGameTests, type GameTest } from "./gameTestFormat.ts";
const RERUN_LIMIT = 8;
/** One resource a successful write touched; rerun selection considers every one of them. */
export interface TouchedResource {
  readonly kind: ResourceKind | "words" | "objects";
  readonly num: number;
}

export function readStoredTests(session: AgentSessionState): readonly GameTest[] {
  return parseGameTests(session.getFiles().get(GAME_TESTS_FILE), session.profile).tests;
}

function parseTestsContent(
  session: AgentSessionState,
  content: string | Uint8Array | null | undefined,
): readonly GameTest[] {
  return parseGameTests(
    typeof content === "string" ? new TextEncoder().encode(content) : (content ?? undefined),
    session.profile,
  ).tests;
}

/**
 * Runs check the tests as Apply would leave them: the committed document with
 * the Agent's proposed additions, edits and deletions merged by name.
 * Unreadable proposed tests leave the committed ones to run, with the cause.
 */
function readRunTests(session: AgentSessionState): {
  tests: readonly GameTest[];
  proposedTestsCause?: string;
} {
  if (!session.readCommittedTests) return { tests: readStoredTests(session) };
  const committed = parseTestsContent(session, session.readCommittedTests());
  let proposed: readonly GameTest[];
  try {
    proposed = readStoredTests(session);
  } catch (error) {
    return {
      tests: committed,
      proposedTestsCause: `Proposed tests could not be read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  let base: readonly GameTest[] | undefined;
  try {
    if (session.finishTestsBase !== undefined)
      base = parseTestsContent(session, session.finishTestsBase);
  } catch {
    // An unreadable base names no Agent edits.
  }
  // Without a base, only tests with new names are known to be the Agent's.
  return {
    tests: base
      ? mergeGameTestsByName(base, proposed, committed)
      : [...committed, ...proposed.filter((test) => !committed.some((c) => c.name === test.name))],
  };
}

/** A standalone parser uses the engine's normalization and dictionary matching. */
function createCommandProbe(session: AgentSessionState) {
  const words = session.getFiles().get("WORDS.TOK");
  const dictionary = new Map((words ? parseWordsTok(words) : []).map(({ word, id }) => [word, id]));
  const container = createContainer();
  container.putResource(
    "logic",
    0,
    assembleLogic("accept.input();", { dictionary, profile: session.profile }).payload,
  );
  let line: string | null = null;
  const host: EngineHost = {
    print: () => {},
    displayAt: () => {},
    statusLine: () => {},
    takeKeys: () => [],
    takeInputLine: () => {
      const taken = line;
      line = null;
      return taken;
    },
  };
  // Game tests check game logic, which runs the same on the default EGA display.
  const engine = new Engine(container, host, dictionary, { profile: session.profile });
  engine.tick();
  return (command: string): string | null => {
    line = command;
    engine.tick();
    return engine.vars[9] === 0 ? null : (engine.parsedWordTexts.at(-1) ?? command);
  };
}

/** A room-only outcome can assert the final transition to a declared room. */
function plannedExitTarget(session: AgentSessionState, test: GameTest): number | undefined {
  const expected = test.expect;
  if (!expected) return undefined;
  const room = expected["room"];
  const step = test.steps.at(-1);
  if (
    typeof room !== "number" ||
    !Object.hasOwn(session.authoring.world.rooms, String(room)) ||
    !step ||
    !["command", "move", "direction", "wait", "key", "enter"].includes(String(step["action"])) ||
    Object.entries(expected).some(
      ([key, value]) => key !== "room" && value != null && !(Array.isArray(value) && !value.length),
    ) ||
    // The full simulator normally checks unused replies after the steps end.
    test.steps.some((step) => step["action"] === "answer")
  )
    return undefined;
  const until = step["until"] as UntilPredicate | null;
  if (until && (until.room !== room || until.flag !== null || until.var !== null)) return undefined;
  return session.container.getResource("logic", room) ? undefined : room;
}

/** Tests can be written first; running them names missing game references. */
function missingReference(
  session: AgentSessionState,
  test: GameTest,
  plannedExit: number | undefined,
): string | null {
  const rooms = [
    test.room,
    ...(plannedExit === undefined ? [test.expect?.["room"]] : []),
    ...(plannedExit === undefined ? test.steps : test.steps.slice(0, -1)).map(
      (step) => (step["until"] as UntilPredicate | null)?.room,
    ),
  ];
  for (const room of rooms)
    if (typeof room === "number" && !session.container.getResource("logic", room))
      return `Room ${room} is missing. Add this room before running the test.`;
  let probe: ReturnType<typeof createCommandProbe> | undefined;
  for (const step of test.steps) {
    if (step["action"] !== "command") continue;
    probe ??= createCommandProbe(session);
    const unknown = probe(String(step["command"]));
    if (unknown !== null)
      return `Word ${JSON.stringify(unknown)} is missing from WORDS. Add this word before running the test.`;
  }
  const inventory = readInventoryObjects(session.getFiles().get("OBJECT"), session.profile);
  for (const id of (test.expect?.["carriedItems"] as number[] | undefined) ?? [])
    if (!inventory[id])
      return `Object ${id} is missing from the inventory. Add this object before running the test.`;
  if (test.setup)
    for (const { kind, num } of testSetupReferences(test.setup, session.profile, {
      activeOnly: true,
    }))
      if (!session.container.getResource(kind, num))
        return `The recorded setup needs missing ${kind} ${num}. Add this resource before running the test.`;
  return null;
}

/** The authored or disassembled source of a room's logic; null when it cannot be read. */
function roomLogicSource(session: AgentSessionState, room: number): string | null {
  const authored = session.sources.logics.get(room);
  if (authored !== undefined) return authored;
  const payload = session.container.getResource("logic", room);
  if (!payload) return null;
  try {
    return disassembleLogic(payload, {
      dictionary: session.sources.words,
      profile: session.profile,
    });
  } catch {
    return null;
  }
}

/** Logic source without comments and string literals, for reference scans. */
function scannable(source: string): string {
  return source.replace(/\/\/[^\n]*|"(?:\\[^\n]|[^"\\\n])*"/g, "");
}

/**
 * The literal call() and new.room() closure of one test's starting room, plus
 * whether those logics read pictures. Null when any part is unknown — an
 * unreadable logic source or a runtime-chosen call/room target — because then
 * no test can be proven unaffected. Following the closure transitively keeps
 * a change to a shared helper logic from silently selecting zero tests in the
 * rooms that reach it; new.room() targets are followed because a test can
 * transition into another room whose logic the change touches.
 */
function testDependencies(
  session: AgentSessionState,
  room: number,
): { logics: ReadonlySet<number>; readsPictures: boolean } | null {
  const logics = new Set<number>();
  let readsPictures = false;
  // Logic 0 runs every cycle and may call shared helpers independently of the room.
  const queue = [0, room];
  for (let head = 0; head < queue.length; head++) {
    const num = queue[head]!;
    if (logics.has(num)) continue;
    logics.add(num);
    const source = roomLogicSource(session, num);
    if (source === null) return null;
    const code = scannable(source);
    if (/\bcall\.v\s*\(/.test(code) || /\bnew\.room\.v\s*\(/.test(code)) return null;
    for (const match of code.matchAll(/\b(?:call|new\.room)\s*\(([^)]*)\)/g)) {
      // Named constants are valid authoring syntax; unknown is never unaffected.
      if (!/^\s*\d+\s*$/.test(match[1]!)) return null;
      const target = Number(match[1]);
      if (!logics.has(target)) queue.push(target);
    }
    // All picture opcodes take a VARIABLE index, including bare numeric syntax.
    // A source scan cannot prove the runtime value; select any changed picture.
    if (/\b(?:load|draw|overlay)\.pic\s*\(/.test(code)) readsPictures = true;
  }
  return { logics, readsPictures };
}

/**
 * Whether a change to one touched resource can affect a test with the given
 * dependency closure (null: unknown, so conservatively affected). Words,
 * objects, views and sounds always affect every test: the dictionary and
 * inventory drive commands anywhere, and any room may load a view or sound by
 * variable.
 */
function affectsTest(
  deps: { logics: ReadonlySet<number>; readsPictures: boolean } | null,
  touched: TouchedResource,
): boolean {
  const { kind, num } = touched;
  if (kind === "words" || kind === "objects") return true;
  if (kind === "logic" && num === 0) return true;
  if (deps === null) return true;
  if (kind === "logic") return deps.logics.has(num);
  if (kind === "picture") return deps.readsPictures;
  return true;
}

/** The stored tests a change to the touched resources can affect. */
export function testsForResource(
  session: AgentSessionState,
  tests: readonly GameTest[],
  touched: readonly TouchedResource[],
): readonly GameTest[] {
  return tests.filter((test) => {
    // A recorded setup restores interpreter state the stored file does not
    // describe; its real dependency scope is unknown, so never skip it.
    const deps = test.setup ? null : testDependencies(session, test.room);
    return touched.some((resource) => affectsTest(deps, resource));
  });
}

export interface GameTestOutcome {
  name: string;
  room: number;
  status: string;
  passed: boolean;
  cycles: number | null;
  failure: string | null;
  nextSteps: readonly string[];
  failures: readonly PlaytestFailure[];
  failingStepIndex: number | null;
  plannedRoom?: number;
  /** True when the verdict came from the evidence cache, not a fresh simulation. */
  reused?: boolean | undefined;
}

/**
 * Cache key of one test verdict: the whole resource tree, the test's
 * serialized definition and setup, declared rooms, the interpreter profile,
 * and the fixed simulation seed. A verdict is reusable only when all of them match — a
 * byte-identical room number says nothing.
 */
function testEvidenceKey(session: AgentSessionState, test: GameTest): string {
  let hash = 0x811c9dc5;
  const feed = (text: string) => {
    for (let i = 0; i < text.length; i++)
      hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
    hash = Math.imul(hash ^ 0xff, 0x01000193) >>> 0;
  };
  feed(resourceSetHint(session));
  feed(JSON.stringify(Object.keys(session.authoring.world.rooms).sort()));
  feed(JSON.stringify(test));
  feed(session.profile.id);
  feed("seed:123456789");
  feed(`rng:${test.rngVersion ?? 2}`);
  return hash.toString(16).padStart(8, "0");
}

/** A missing room interrupts the tick, so only a terminal transition can complete the test. */
function completedPlannedExit(test: GameTest, details: Record<string, unknown>): boolean {
  const step = test.steps.at(-1)!;
  const observed = (details["steps"] as readonly Record<string, unknown>[] | undefined)?.at(-1);
  if (observed?.["index"] !== test.steps.length - 1) return false;
  const completedTicks = observed["completedTicks"];
  if (typeof completedTicks !== "number") return false;
  const captures = step["captureTicks"] as readonly number[] | null;
  if (captures?.some((tick) => tick > completedTicks)) return false;
  if (step["action"] === "command") {
    const state = details["state"] as Record<string, unknown> | undefined;
    if (state?.["lastInputLine"] !== step["command"]) return false;
  }
  return step["until"] != null || completedTicks + 1 === observed["ticks"];
}

function runOne(
  session: AgentSessionState,
  test: GameTest,
): { outcome: GameTestOutcome; result: AgentToolResult } {
  const key = testEvidenceKey(session, test);
  const cached = session.testEvidence.get(key);
  if (cached)
    return {
      outcome: { ...(cached.outcome as GameTestOutcome), reused: true },
      result: cached.result,
    };
  let plannedExit: number | undefined;
  let missing: string | null;
  try {
    plannedExit = plannedExitTarget(session, test);
    missing = missingReference(session, test, plannedExit);
  } catch (error) {
    missing = `The test could not read its game references: ${error instanceof Error ? error.message : String(error)}`;
  }
  let result: AgentToolResult = missing
    ? { success: false, error: missing }
    : playtestRoom(
        session,
        {
          room: test.room,
          spawnX: test.spawnX,
          spawnY: test.spawnY,
          steps: test.steps,
          expect: test.expect,
          cycleBudget: test.cycleBudget,
          instructionBudget: null,
        },
        // A recorded setup replays from the restored interpreter state; the image
        // validated at read time, so this decode cannot fail.
        test.setup
          ? {
              rngVersion: test.rngVersion ?? 2,
              setupImage: decodeBase64(test.setup.image, "setup.image"),
              ...(test.setup.replay ? { replay: decodeRecordedReplay(test.setup.replay) } : {}),
            }
          : { rngVersion: test.rngVersion ?? 2 },
      );
  const details = result.details ?? {};
  const plannedRoom = details["plannedRoom"];
  if (details["simulation"] === "reached_planned_room" && typeof plannedRoom === "number") {
    result =
      plannedRoom === plannedExit && completedPlannedExit(test, details)
        ? { ...result, message: `Verified the exit to planned room ${plannedRoom}.` }
        : {
            ...result,
            success: false,
            message: undefined,
            error: `Reached the exit to planned room ${plannedRoom}. Build that room to run the rest of the test.`,
          };
  } else if (plannedExit !== undefined && result.success) {
    result = {
      ...result,
      success: false,
      message: undefined,
      error: `Did not reach the exit to planned room ${plannedExit}.`,
      details: { ...details, simulation: "failed" },
    };
  }
  const outcome: GameTestOutcome = {
    name: test.name,
    room: test.room,
    status: String(result.details?.["simulation"] ?? (result.success ? "passed" : "failed")),
    passed: result.success,
    cycles: typeof details["cycles"] === "number" ? details["cycles"] : null,
    failure: result.success ? null : (result.error ?? "failed"),
    failures: (details["failures"] as PlaytestFailure[] | undefined) ?? [],
    failingStepIndex:
      typeof details["failingStepIndex"] === "number" ? details["failingStepIndex"] : null,
    nextSteps: Array.isArray(details["nextSteps"]) ? (details["nextSteps"] as string[]) : [],
    ...(typeof plannedRoom === "number" ? { plannedRoom } : {}),
  };
  session.testEvidence.set(key, { outcome, result });
  return { result, outcome };
}

/** One line a reader can act on: the count first, then the first failure with its room and cycle. */
export function verdictLine(outcomes: readonly GameTestOutcome[]): string {
  const failed = outcomes.filter((outcome) => !outcome.passed);
  const passed = outcomes.length - failed.length;
  if (!outcomes.length) return "No game tests stored.";
  const head = `${passed} game test${passed === 1 ? "" : "s"} pass, ${failed.length} fail`;
  const exits = outcomes.filter(
    (outcome) => outcome.passed && outcome.plannedRoom !== undefined,
  ).length;
  const coverage =
    exits === 0
      ? ""
      : ` ${exits} test${exits === 1 ? " verified a planned exit" : "s verified planned exits"}.`;
  if (!failed.length) return `${head}.${coverage}`;
  const first = failed[0]!;
  const where =
    first.cycles === null ? `room ${first.room}` : `room ${first.room}, cycle ${first.cycles}`;
  return `${head}: ${JSON.stringify(first.name)} ${first.failure} (${where})${failed.length > 1 ? `; ${failed.length - 1} more` : ""}.${coverage}`;
}

/** Run stored tests (all, or the named ones) and shape the verdict-first result. */
function runTests(
  session: AgentSessionState,
  names: readonly string[] | null,
  limit = Infinity,
): AgentToolResult {
  let stored: readonly GameTest[];
  let proposedTestsCause: string | undefined;
  try {
    ({ tests: stored, proposedTestsCause } = readRunTests(session));
  } catch (error) {
    return { success: false, error: String(error instanceof Error ? error.message : error) };
  }
  const missing = (names ?? []).filter((name) => !stored.some((test) => test.name === name));
  if (missing.length)
    return {
      success: false,
      error: `No game test named ${missing.map((name) => JSON.stringify(name)).join(", ")}. Stored: ${stored.map((test) => JSON.stringify(test.name)).join(", ") || "none"}.`,
    };
  const selected = (names ? stored.filter((test) => names.includes(test.name)) : stored).slice(
    0,
    limit,
  );
  const outcomes: GameTestOutcome[] = [];
  const runOneResults: AgentToolResult[] = [];
  let firstFailure: AgentToolResult | null = null;
  for (const test of selected) {
    const { outcome, result } = runOne(session, test);
    outcomes.push(outcome);
    runOneResults.push(result);
    if (!outcome.passed && !firstFailure) firstFailure = result;
  }
  const line = verdictLine(outcomes);
  return {
    success: outcomes.every((outcome) => outcome.passed),
    ...(outcomes.every((outcome) => outcome.passed)
      ? { message: `${line} Each test replays its stored steps against the current resources.` }
      : { error: line }),
    details: {
      gameTests: outcomes,
      ...(proposedTestsCause ? { proposedTestsCause } : {}),
      stored: stored.length,
      ran: outcomes.length,
      reused: outcomes.filter((outcome) => outcome.reused).length,
      // Per-test evidence origins: "recorded" when a test restored its stored
      // interpreter state, "boot" when it booted fresh against staged bytes.
      origins: outcomes.map((outcome, index) => ({
        name: outcome.name,
        kind: String(
          (runOneResults[index]?.details?.["origin"] as Record<string, unknown> | undefined)?.[
            "kind"
          ] ?? "boot",
        ),
      })),
      ...(firstFailure?.details ? { firstFailure: firstFailure.details } : {}),
    },
    ...(firstFailure?.images ? { images: firstFailure.images.slice(0, 1) } : {}),
  };
}

/** Run the named tests, or all of them, as Apply would leave them. */
export function runGameTests(
  session: AgentSessionState,
  names: readonly string[] | null,
  limit = Infinity,
): AgentToolResult {
  return runTests(session, names, limit);
}

/** Finish runs every test as Apply would leave it. */
export function runFinishGameTests(session: AgentSessionState): AgentToolResult {
  return runTests(session, null);
}

/** How a touched resource reads in the rerun report, e.g. "room 3" for its logic. */
function describeTouched(touched: TouchedResource): string {
  if (touched.kind === "words") return "words";
  if (touched.kind === "objects") return "objects";
  if (touched.kind === "logic") return touched.num === 0 ? "logic 0" : `room ${touched.num}`;
  return `${touched.kind} ${touched.num}`;
}

/**
 * After a successful write, rerun the stored tests the change can affect and
 * return the verdict line for the tool result, or null when nothing applies.
 * The line reports the selection, the coverage and any validation failure, so
 * a small green subset cannot be mistaken for full coverage.
 */
export function rerunAffectedTests(
  session: AgentSessionState,
  touched: readonly TouchedResource[],
): {
  line: string;
  outcomes: readonly GameTestOutcome[];
  selection: { ran: number; stored: number; notRun: number };
} | null {
  if (!touched.length) return null;
  let stored: readonly GameTest[];
  try {
    stored = readRunTests(session).tests;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      line: `${GAME_TESTS_FILE} could not be parsed (${reason}); no game tests rerun. Fix it with write_game_tests (mode replace) or remove it.`,
      outcomes: [],
      selection: { ran: 0, stored: 0, notRun: 0 },
    };
  }
  if (!stored.length) return null;
  const affected = testsForResource(session, stored, touched);
  if (!affected.length) return null;
  const selected = affected.slice(0, RERUN_LIMIT);
  const outcomes = selected.map((test) => runOne(session, test).outcome);
  const reused = outcomes.filter((outcome) => outcome.reused).length;
  const notRun = stored.length - outcomes.length;
  const selection = touched.map(describeTouched).join(", ");
  const line = `${verdictLine(outcomes)} ${outcomes.length} of ${stored.length} game tests rerun (selection: ${selection})${reused ? `; ${reused} reused unchanged-tree verdict${reused === 1 ? "" : "s"}` : ""}${notRun ? `; ${notRun} not run` : ""}.`;
  return {
    line,
    outcomes,
    selection: { ran: outcomes.length, stored: stored.length, notRun },
  };
}
