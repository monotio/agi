/**
 * The always-on recording's proof: a live session driven through the real
 * dispatch — boot, ticks on a controlled clock, input, a suspended prompt,
 * a pause, a quit — must replay offline from its boot and from any anchor to
 * the same observed state, with every recorded sync mark holding.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { GameContainer } from "../../src/types.ts";
import {
  computeSyncMark,
  HISTORY_INFLIGHT_MAX,
  historySyncDigest,
  type HistorySegment,
} from "../../src/agent/history.ts";
import { traceImageChanges } from "../../src/creative/imageOperations.ts";
import { encodePngRgba } from "../../src/creative/composite.ts";
import {
  readProjectWorkspace,
  writeProjectWorkspace,
} from "../../src/authoring/projectWorkspace.ts";
import { projectDocumentId } from "../../src/authoring/projectContent.ts";
import { sha256Hex } from "../../src/crypto.ts";
import { resourceSetHint } from "../../src/agent/authoringState.ts";
import { rngDraw } from "../../src/runtime/rng.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { createAgentSessionState } from "../../src/agent/agentState.ts";
import { collectSegments, gameContainer, replayHistorySegment } from "./worker-ctx.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { testRevision } from "./identity.ts";
import { appendHistoryBatch, loadGameHistory } from "../src/history/historyStorage.ts";
import { installedProgressTarget } from "../src/project/progressTarget.ts";
import { loadAppearance } from "../src/render/appearance.ts";

/** The installed instance these ephemeral sessions persist under, bound at boot. */
const TAPE_TARGET = installedProgressTarget(
  { folder: "tape-session-identity" },
  testRevision("tape"),
);
assert.ok(TAPE_TARGET !== null);
/** The installed lifetime its boot captured before any receipt existed. */
const TAPE_LIFETIME = "initial";

installIndexedDbFixture();
import {
  createWorkerContext,
  type WorkerContext,
  type WorkerPorts,
} from "../src/worker/context.ts";
import { enterCreateRun } from "../src/worker/resumePoint.ts";
import { createEngineHost } from "../src/worker/host.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import type {
  BootMessage,
  WorkerControl,
  WorkerInbound,
  WorkerPresentation,
} from "../src/worker/workerProtocol.ts";
import { installBaseTemplate } from "../../test/installBaseTemplate.ts";

// Blue box — the same fixture bytes test/worker-journal uses.
const PICTURE_1 = new Uint8Array([
  0xf0, 0x01, 0xf6, 10, 10, 60, 10, 60, 40, 10, 40, 10, 10, 0xf8, 30, 20, 0xf1, 0xf2, 0x05, 0xf6, 0,
  150, 159, 150, 0xf3, 0xff,
]);
const OBJECT_FILE = new Uint8Array([
  6, 0, 10, 6, 0, 0, 10, 0, 0, 107, 101, 121, 0, 99, 111, 105, 110, 0,
]);

/**
 * A 32-tick tone — the same fixture layout test/runtime-sound uses, with a
 * longer duration so a test can complete it between host polls: after
 * `sound(1, f60)` runs, thirty-three discharged sound ticks set f60.
 */
const SOUND_1 = new Uint8Array([
  8, 0, 15, 0, 15, 0, 15, 0, 32, 0, 0x23, 0x81, 0x94, 0xff, 0xff, 0xff, 0xff,
]);

/**
 * logic 0 scripts the session's boundaries: f200 an edge exit to room 2
 * with a score gain and a pickup, f201 a get.num suspension whose resumed
 * pass scores and rooms to 3, f202 an LCG roll, f203 the quit confirmation,
 * f206/f215 the string/number prompts,
 * f207–f210 the save selector's cancel/write-failure/write/restore chain,
 * f211 restart, f212/f213 missing-room authoring, f214 a call into patched
 * logic. Each room logic draws a picture so anchors can snapshot.
 */
function historyGame(): GameContainer {
  return gameContainer(
    [
      `if (isset(f6)) { reset(f6); new.room(1); }
       if (isset(f200)) { reset(f200); assignn(v3, 5); get(0); assignn(v2, 3); new.room(2); }
       if (isset(f201)) { reset(f201); get.num("n?", v11); addv(v3, v11); new.room(3); }
       if (isset(f202)) { reset(f202); random(1, 250, v60); }
       if (isset(f203)) { reset(f203); quit(0); }
       if (isset(f204)) { reset(f204); hold.key(); }
       if (isset(f206)) { reset(f206); get.string(s1, "name?", 22, 1, 20); assignn(v64, 1); }
       if (isset(f207)) { reset(f207); save.game(); assignn(v65, 1); }
       if (isset(f208)) { reset(f208); save.game(); assignn(v66, 1); }
       if (isset(f209)) { reset(f209); save.game(); assignn(v67, 1); }
       if (isset(f210)) { reset(f210); restore.game(); }
       if (isset(f211)) { reset(f211); restart.game(); }
       if (isset(f212)) { reset(f212); new.room(8); }
       if (isset(f213)) { reset(f213); new.room(9); }
       if (isset(f217)) { reset(f217); new.room(10); }
       if (isset(f214)) { reset(f214); call(12); }
       if (isset(f215)) { reset(f215); get.num("p2?", v12); }
       if (isset(f216)) { reset(f216); accept.input(); }
       if (isset(f220)) { reset(f220); set(f9); load.sound(1); sound(1, f60); }
       if (v0 > 0) { call.v(v0); }
       return;`,
      `if (isset(f5)) { assignn(v50, 1); load.pic(v50); draw.pic(v50); show.pic(); } return;`,
      `if (isset(f5)) { assignn(v50, 2); load.pic(v50); draw.pic(v50); show.pic(); } return;`,
      `if (isset(f5)) { assignn(v50, 3); load.pic(v50); draw.pic(v50); show.pic(); } return;`,
    ],
    (c) => {
      c.putResource("picture", 1, PICTURE_1);
      c.putResource("picture", 2, PICTURE_1);
      c.putResource("picture", 3, PICTURE_1);
      c.putResource("sound", 1, SOUND_1);
      c.putFile("OBJECT", OBJECT_FILE);
    },
  );
}

interface HistoryHarness {
  ctx: WorkerContext;
  control: WorkerControl[];
  presentation: WorkerPresentation[];
  send(msg: WorkerInbound): void;
  /** One 60 Hz host poll: one recorded sound tick and one cycle poll. */
  tick(n?: number): void;
  /** The sound timer's own callback: discharges between host polls. */
  soundStep(n?: number): void;
  /** Pending resend timers (the backoff schedule), run on demand. */
  timers: { fn: () => void; ms: number }[];
  /** Fire and consume the oldest pending resend timer. */
  fireTimer(): void;
}

function historyHarness(
  container: GameContainer,
  boot?: Partial<BootMessage>,
  opts?: { autoAck?: boolean; stepMs?: (n: number) => number; seedWords?: number[] },
): HistoryHarness {
  const control: WorkerControl[] = [];
  const presentation: WorkerPresentation[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  let now = 0;
  const ports: WorkerPorts = {
    control: (message) => control.push(message),
    presentation: (message) => presentation.push(message),
    now: () => now,
    seedWord: () => opts?.seedWords?.shift() ?? 0x1234,
    schedule: (fn, ms) => {
      const entry = { fn, ms };
      timers.push(entry);
      return entry;
    },
    cancelSchedule: (timer) => {
      const index = timers.indexOf(timer as { fn: () => void; ms: number });
      if (index >= 0) timers.splice(index, 1);
    },
  };
  const ctx = createWorkerContext(ports);
  ctx.host = createEngineHost(ctx);
  // The host commits each batch and acks it; resent duplicates get acked
  // again — that is how the worker's resend converges. Track messages by
  // cursor, not batch number, so a reposted batch is answered every time.
  let ackCursor = 0;
  const ackAll = (): void => {
    while (ackCursor < control.length) {
      const message = control[ackCursor++]!;
      if (message.type === "historyBatch")
        onWorkerMessage(ctx, {
          type: "historyAck",
          epoch: message.epoch,
          batch: message.batch.batch,
        });
    }
  };
  const autoAck = opts?.autoAck !== false;
  const send = (msg: WorkerInbound): void => {
    onWorkerMessage(ctx, msg);
    if (autoAck) ackAll();
  };
  send({ type: "boot", files: Object.fromEntries(container.files), words: [], ...boot });
  // The test drives hostTick on the controlled clock; the real timers would
  // interleave polls at unpredictable points.
  ctx.fns.stopTimers();
  let polls = 0;
  const tick = (n = 1): void => {
    for (let i = 0; i < n; i++) {
      now += opts?.stepMs?.(polls) ?? 1000 / 60;
      polls++;
      ctx.fns.hostTick();
    }
    if (autoAck) ackAll();
  };
  const soundStep = (n = 1): void => {
    // Advance the wall clock without a host poll — exactly what the sound
    // timer's own interval does between polls.
    now += (n * 1000) / 60;
    ctx.fns.advanceSoundClock();
    if (autoAck) ackAll();
  };
  const fireTimer = (): void => {
    timers.shift()?.fn();
  };
  return { ctx, control, presentation, send, tick, soundStep, timers, fireTimer };
}

test("a recorded live session replays from its boot to the same observed state", () => {
  const h = historyHarness(historyGame(), { rngSeed: 0x5eed });
  const { ctx, send, tick } = h;
  tick(4);

  // hold.key arms the key-release gate so direction messages record as
  // direction/release boundaries rather than raw keys.
  send({ type: "debugWrite", id: 0, flags: [[204, 1]] });
  tick(3);

  // Player boundaries: a direction hold+release, a raw key, a typed line
  // and an edit mirror — each lands in the stream.
  send({ type: "key", code: 65 });
  send({ type: "direction", dir: 8 });
  tick(2);
  send({ type: "direction", dir: 0 });
  send({ type: "input", text: "look" });
  send({ type: "edit", text: "loo" });
  tick(2);

  // An edge exit to room 2 — journal marks it, history anchors it.
  send({ type: "debugWrite", id: 1, flags: [[200, 1]] });
  tick(4);
  assert.equal(ctx.run.engine!.vars[0], 2);

  // The LCG roll — replay must reproduce v60 exactly.
  send({ type: "debugWrite", id: 2, flags: [[202, 1]] });
  tick(3);
  const rolled = ctx.run.engine!.vars[60];
  assert.ok(rolled! >= 1 && rolled! <= 250);

  // A suspended prompt and its host answer; the resumed pass rooms to 3.
  send({ type: "debugWrite", id: 3, flags: [[201, 1]] });
  tick(3);
  const request = h.control.find((m) => m.type === "hostRequest" && m.op === "getnum");
  assert.ok(request && request.type === "hostRequest");
  send({ type: "hostAnswer", generation: ctx.run.generation, id: request.id, response: "7" });
  tick(4);
  assert.equal(ctx.run.engine!.vars[0], 3);
  assert.equal(ctx.run.engine!.vars[3], 12, "5 + the answered 7");

  // A pause still polls — the recorded tick (one per host poll) advances,
  // which is how the pause's duration stays in the stream — but no cycle
  // or sound tick runs.
  send({ type: "pause", paused: true });
  const frozenCycle = ctx.run.cycle.cycleCount;
  tick(3);
  assert.equal(ctx.run.cycle.cycleCount, frozenCycle, "paused host polls run no cycle");
  send({ type: "pause", paused: false });
  tick(3);

  // The quit confirmation parks on a key; an arriving Enter answers it and
  // ends the segment.
  send({ type: "debugWrite", id: 4, flags: [[203, 1]] });
  tick(8);
  assert.equal(ctx.run.engine!.awaitingKey, true, "the quit confirmation parked");
  send({ type: "key", code: 13 });
  tick(2);
  assert.ok(
    h.presentation.some((m) => m.type === "quit"),
    "the confirmed quit reached the host",
  );

  const segments = collectSegments(h.control);
  assert.equal(segments.length, 1);
  const segment = segments[0]!;
  assert.ok(segment.end !== undefined);
  assert.equal(segment.end.reason, "quit");

  const kinds = new Set(segment.events.map((e) => e.cause.kind));
  for (const kind of ["direction", "key", "input", "edit", "debugWrite", "answer", "end"])
    assert.ok(kinds.has(kind as never), `stream carries ${kind}`);

  assert.deepEqual(
    segment.marks.map((m) => ({ room: m.room, via: m.via })),
    [
      { room: 0, via: "boot" },
      { room: 2, via: "edge" },
      { room: 3, via: "logic" },
    ],
  );
  assert.ok(segment.anchors.length >= 2, "room entries anchored");
  assert.ok(segment.sync.length >= 2, "anchors carry sync marks");

  // The recorded boot names the exact resource set it replays onto.
  const bootFiles = new Map<string, Uint8Array>();
  for (const [name, data] of Object.entries(segment.boot.files))
    bootFiles.set(
      name,
      Uint8Array.from(atob(data), (c) => c.charCodeAt(0)),
    );
  assert.equal(segment.boot.resourceSet, resourceSetHint({ getFiles: () => bootFiles }));

  const liveDigest = historySyncDigest(ctx.run.engine!);
  const replayed = replayHistorySegment(segment);
  assert.equal(replayed.error, null);
  assert.equal(replayed.diverged, null, "every recorded sync mark holds");
  assert.equal(replayed.applied, segment.events.length);
  assert.equal(historySyncDigest(replayed.ctx.run.engine!), liveDigest);
  assert.equal(
    replayed.ctx.run.rng.word,
    ctx.run.rng.word,
    "the LCG state matches live's at the same boundary",
  );
});

/** Answers every submitted line with a "Try LOOK" window. */
const parserRoom = () =>
  gameContainer([
    `if (!isset(f200)) { set(f200); accept.input(); }
     if (isset(f2) && !isset(f4)) { set(f4); print("Try LOOK"); }
     return;`,
  ]);

test("letters that waited behind an Enter replay to the screen the player saw", () => {
  const h = historyHarness(parserRoom());
  const { ctx, send, tick } = h;
  tick(8);
  send({ type: "key", code: 13 });
  send({ type: "edit", text: "l" });
  send({ type: "edit", text: "lo" });
  tick(8);
  assert.equal(ctx.run.engine!.modalKind, null);
  assert.equal(ctx.run.engine!.inputEdit, "lo");
  send({ type: "pause", paused: true });

  const segment = collectSegments(h.control)[0]!;
  assert.deepEqual(
    segment.events
      .filter((event) => event.cause.kind !== "pause")
      .map(({ cause }) => (cause.kind === "edit" ? cause.text : cause.kind)),
    ["key", "l", "lo"],
  );
  const replayed = replayHistorySegment(segment);
  assert.equal(replayed.error, null);
  assert.equal(replayed.diverged, null);
  assert.equal(replayed.ctx.run.engine!.inputEdit, "lo");
  assert.equal(historySyncDigest(replayed.ctx.run.engine!), historySyncDigest(ctx.run.engine!));
});

test("an older recording whose Enter sent the letters typed after it replays as recorded", () => {
  const h = historyHarness(parserRoom());
  h.tick(16);
  h.send({ type: "pause", paused: true });
  const played = collectSegments(h.control)[0]!;
  // Earlier releases entered a letter at once, so both causes share a tick and
  // the cycle after them read the Enter with the letter already on the line.
  const at = { tick: 8, cycle: played.events[0]!.cycle };
  const replayed = replayHistorySegment(
    {
      ...played,
      sync: [],
      events: [
        { seq: 0, ...at, cause: { kind: "key", code: 13 } },
        { seq: 1, ...at, cause: { kind: "edit", text: "l" } },
      ],
    },
    { tailTicks: 8 },
  );
  assert.equal(replayed.error, null);
  assert.equal(replayed.applied, 2);
  assert.equal(replayed.ctx.run.engine!.modalKind, "print", "the recorded answer window opens");
  assert.equal(replayed.ctx.run.engine!.inputEdit, "");
});

/** The text value a recording stores for these 25 rows. */
const textMark = (rows: string[]): string =>
  computeSyncMark(
    {
      vars: [],
      flags: [],
      readObjects: () => [],
      textRow: (row) => rows[row]!,
      patchGeneration: 0,
      modalKind: null,
    },
    0,
    0,
    0,
  ).text;

/** Text on the rows an item's window covers now and covered in released versions. */
const itemRoom = () =>
  gameContainer(
    [
      `if (isset(f5)) {
         load.pic(v50); draw.pic(v50); show.pic(); load.view(1);
         ${[2, 3, 10, 11].map((row) => `display(${row}, 0, "Row ${row} of the text behind the window ...");`).join("\n")}
       }
       if (isset(f200)) { reset(f200); show.obj(1); }
       return;`,
    ],
    (c) => {
      c.putResource("picture", 0, PICTURE_1);
      const description = [...new TextEncoder().encode("A small key"), 0];
      c.putResource(
        "view",
        1,
        new Uint8Array([0, 0, 1, 15, 0, 7, 0, 1, 3, 0, 3, 1, 0, 0x53, 0, ...description]),
      );
    },
  );

/** Look at the item, take a save point, close its window and play on. */
function itemRecording(
  close: WorkerInbound = { type: "dismissPrint" },
  boot: Partial<BootMessage> = {},
): { segment: HistorySegment; textWithWindowOn(row: number): string } {
  const h = historyHarness(itemRoom(), boot);
  h.tick(120); // the Amiga dissolves the picture in first
  h.send({ type: "debugWrite", id: 1, flags: [[200, 1]] });
  h.tick(4);
  const engine = h.ctx.run.engine!;
  assert.equal(engine.modalKind, "showObj");
  h.send({ type: "pause", paused: true });
  h.send({ type: "pause", paused: false });
  h.ctx.fns.stopTimers();
  h.send(close);
  h.tick(60);
  h.send({ type: "pause", paused: true });
  assert.equal(engine.modalKind, null);
  const segment = collectSegments(h.control)[0]!;
  assert.ok(segment.sync.some((mark) => mark.modal === "showObj"));
  assert.ok(segment.sync.at(-1)!.modal === null, "play went on after the window closed");
  const room = Array.from({ length: 25 }, (_, row) => engine.textRow(row));
  const textWithWindowOn = (row: number): string => {
    return textMark(room.with(row, `${room[row]!.slice(0, 14)}A small key${room[row]!.slice(25)}`));
  };
  return { segment, textWithWindowOn };
}

const withItemWindowText = (segment: HistorySegment, text: string): HistorySegment => ({
  ...segment,
  sync: segment.sync.map((mark) => (mark.modal === "showObj" ? { ...mark, text } : mark)),
});

test("a recording from a release that opened the item window near the top replays to its end", () => {
  const { segment, textWithWindowOn } = itemRecording();
  // Releases 1.2.5 to 1.3.4 opened it two rows below the picture's top row (docs/fidelity.md, F-VIEWS-13).
  const replayed = replayHistorySegment(withItemWindowText(segment, textWithWindowOn(3)));
  assert.equal(replayed.error, null);
  assert.equal(replayed.diverged, null);
  assert.equal(replayed.seq, segment.end?.seq ?? segment.events.at(-1)!.seq + 1);
});

test("a click that closed the item window in a release closes it on replay", async () => {
  await loadAppearance("amiga-2.316");
  // The Amiga takes a click only on the window: text row 10 now, row 2 in those releases.
  const click = (row: number) => ({ type: "click" as const, x: 160, y: row * 8 + 4 });
  const { segment, textWithWindowOn } = itemRecording(click(10), { profile: "amiga-2.316" });
  assert.equal(replayHistorySegment(segment).diverged, null, "a recording made now");
  const released = withItemWindowText(segment, textWithWindowOn(2));
  const { type: _type, ...at } = click(2);
  released.events = segment.events.map((event) =>
    event.cause.kind === "click" ? { ...event, cause: { kind: "click", ...at } } : event,
  );
  const replayed = replayHistorySegment(released);
  assert.equal(replayed.error, null);
  assert.equal(replayed.diverged, null);
  assert.equal(replayed.ctx.run.engine!.modalKind, null);
});

test("other text beside an open item window is still a divergence", () => {
  const { segment, textWithWindowOn } = itemRecording();
  assert.ok(
    segment.sync.every((mark) => mark.modal !== "showObj" || mark.text === textWithWindowOn(11)),
    "a recording made now holds the centered window",
  );
  assert.equal(replayHistorySegment(segment).diverged, null);
  for (const row of [4, 10]) {
    const replayed = replayHistorySegment(withItemWindowText(segment, textWithWindowOn(row)));
    assert.match(replayed.diverged?.detail ?? "", /text digest/, `the window on row ${row}`);
  }
});

test("a recording from a release that printed a message's backslash replays to its end", () => {
  // The message holds one backslash. Releases up to 1.3.4 showed it (docs/fidelity.md, F-text-12).
  const h = historyHarness(
    gameContainer(
      [
        `if (isset(f5)) { load.pic(v50); draw.pic(v50); show.pic(); }
         if (isset(f200)) { reset(f200); display(5, 0, "CITY \\\\| PRESIDENT"); }
         if (isset(f201)) { reset(f201); text.screen(); graphics(); }
         return;`,
      ],
      (c) => c.putResource("picture", 0, PICTURE_1),
    ),
  );
  const engine = h.ctx.run.engine!;
  const act = (flag: number): string[] => {
    h.send({ type: "debugWrite", id: 1, flags: [[flag, 1]] });
    h.tick(8);
    h.send({ type: "pause", paused: true });
    h.send({ type: "pause", paused: false });
    h.ctx.fns.stopTimers();
    return Array.from({ length: 25 }, (_, row) => engine.textRow(row));
  };
  h.tick(8);
  const shown = act(200);
  assert.equal(shown[5], "CITY | PRESIDENT".padEnd(40));
  const cleared = act(201);
  assert.equal(cleared[5], " ".repeat(40));
  h.send({ type: "pause", paused: true });
  const segment = collectSegments(h.control)[0]!;
  assert.equal(replayHistorySegment(segment).diverged, null, "a recording made now");

  const released = shown.with(5, String.raw`CITY \| PRESIDENT`.padEnd(40));
  const retext = (from: string[], to: string): HistorySegment => ({
    ...segment,
    sync: segment.sync.map((mark) => (mark.text === textMark(from) ? { ...mark, text: to } : mark)),
  });
  const replayed = replayHistorySegment(retext(shown, textMark(released)));
  assert.equal(replayed.error, null);
  assert.equal(replayed.diverged, null);

  const late = replayHistorySegment(retext(cleared, textMark(released)));
  assert.match(late.diverged?.detail ?? "", /text digest/, "text counts again on a cleared screen");
});

test("a recorded click that did nothing to the Inventory leaves it open on replay", () => {
  const h = historyHarness(
    gameContainer(
      [
        `if (isset(f5)) { load.pic(v50); draw.pic(v50); show.pic(); }
         if (isset(f200)) { reset(f200); status(); }
         return;`,
      ],
      (c) => c.putResource("picture", 0, PICTURE_1),
    ),
  );
  h.tick(8);
  h.send({ type: "debugWrite", id: 1, flags: [[200, 1]] });
  h.tick(8);
  h.send({ type: "click", x: 160, y: 100 });
  h.tick(8);
  h.send({ type: "pause", paused: true });
  assert.equal(h.ctx.run.engine!.modalKind, "inventory");
  const segment = collectSegments(h.control)[0]!;
  const kinds = segment.events.map((event) => event.cause.kind);
  assert.equal(kinds.includes("click"), false, "a click on the open Inventory is not recorded");

  const mark = segment.sync.at(-1)!;
  assert.equal(mark.modal, "inventory");
  const { seq, tick, cycle } = segment.events.at(-1)!;
  const clicked = {
    ...segment,
    events: [
      ...segment.events.slice(0, -1),
      { seq, tick: tick - 4, cycle, cause: { kind: "click" as const, x: 160, y: 100 } },
      { ...segment.events.at(-1)!, seq: seq + 1 },
    ],
    sync: segment.sync.map((entry) =>
      entry.seq >= seq ? { ...entry, seq: entry.seq + 1 } : entry,
    ),
  };
  for (const recording of [segment, clicked]) {
    const replayed = replayHistorySegment(recording);
    assert.equal(replayed.error, null);
    assert.equal(replayed.diverged, null);
    assert.equal(replayed.ctx.run.engine!.modalKind, "inventory");
  }
});

test("released combined-digest sync marks replay unverified, however their fields drift", () => {
  const h = historyHarness(historyGame(), { rngSeed: 0x5eed });
  const { send, tick } = h;
  tick(4);
  send({ type: "debugWrite", id: 1, flags: [[200, 1]] });
  tick(4);
  const segment = collectSegments(h.control)[0]!;
  assert.ok(segment.sync.length >= 1, "the session recorded sync marks");
  assert.ok(
    segment.sync.every(
      (m) => m.state !== undefined && m.text !== undefined && typeof m.digest === "string",
    ),
    "current recordings write the split digests alongside the combined digest",
  );

  // The released shape: a combined digest only. Released v1–v2 tapes replay
  // without verification — the released build's legitimately-different
  // behavior (e.g. the version() modal) can move any field, so a released
  // tape can never set outcome.diverged.
  const legacy: HistorySegment = {
    ...segment,
    sync: segment.sync.map(({ seq, tick, cycle, room, score, patchGeneration, modal }) => ({
      seq,
      tick,
      cycle,
      digest: "00000000",
      room,
      score,
      patchGeneration,
      modal,
    })),
  };
  const replayed = replayHistorySegment(legacy);
  assert.equal(replayed.error, null);
  assert.equal(replayed.diverged, null, "a released tape never diverges on its combined digest");
  assert.equal(replayed.applied, segment.events.length);

  // The drift astra reproduced on a released 1.0 recording: every field the
  // old replay policy compared has legitimately moved — replay still cannot
  // diverge on a combined-digest mark.
  const drifted: HistorySegment = {
    ...legacy,
    sync: legacy.sync.map((m, i) =>
      i === 0
        ? {
            ...m,
            room: m.room + 1,
            score: m.score + 1,
            patchGeneration: m.patchGeneration + 1,
            modal: m.modal === null ? "print" : null,
          }
        : m,
    ),
  };
  const driftReplay = replayHistorySegment(drifted);
  assert.equal(driftReplay.error, null);
  assert.equal(
    driftReplay.diverged,
    null,
    "drifted room, score, patchGeneration and modal cannot diverge a released mark",
  );
  assert.equal(driftReplay.applied, segment.events.length);
});

test("a released tape of the version() logic does not diverge on the fixed modal behavior", () => {
  // A released-1.0 recording: logic
  // `if (!isset(f200)) { set(f200); version(); } return;` reported
  // "recording diverges here" at tick 20 — the released build recorded
  // modal null where the version()-modal fix now legitimately shows "print".
  // The same condition, staged so a current recording can carry it: the
  // modal parks the cycle mid-pass, so version() must fire after the room
  // entry anchored — a recorded debugWrite flips f200 once the anchor sits.
  const h = historyHarness(
    gameContainer(
      [
        `if (!isset(f201)) { set(f201); new.room(1); }
         if (isset(f200)) { reset(f200); version(); }
         if (v0 > 0) { call.v(v0); } return;`,
        `if (isset(f5)) { assignn(v50, 1); load.pic(v50); draw.pic(v50); show.pic(); } return;`,
      ],
      (c) => c.putResource("picture", 1, PICTURE_1),
    ),
    { rngSeed: 0x5eed },
  );
  const { ctx, send, tick } = h;
  tick(6);
  send({ type: "debugWrite", id: 1, flags: [[200, 1]] });
  tick(30);
  // The modal parks every cycle from here on, so no anchor closes the open
  // batch on its own — flush to collect the debugWrite with the segment.
  ctx.fns.historyFlush("flush");
  const segment = collectSegments(h.control)[0]!;
  assert.equal(segment.events.length, 1, "the debugWrite made the tape");
  assert.ok(segment.sync.length >= 1, "the session recorded sync marks");
  assert.equal(ctx.run.engine?.modalKind, "print", "the version() modal is open live");
  // The released build's marks — cycles still running, modal still null —
  // have no current counterpart past the modal's tick: the modal pauses the
  // interpreter, so a current recording never marks while it is open. Keep
  // the pre-modal marks and place the tick-20 mark exactly as released
  // wrote it; the released shape carries the combined digest only.
  const releasedMark = (m: HistorySegment["sync"][number]) => ({
    seq: m.seq,
    tick: m.tick,
    cycle: m.cycle,
    digest: "00000000",
    room: m.room,
    score: m.score,
    patchGeneration: m.patchGeneration,
    modal: null,
  });
  const boot = segment.sync[0]!;
  const released: HistorySegment = {
    ...segment,
    sync: [
      ...segment.sync.filter((m) => m.modal === null).map(releasedMark),
      {
        seq: segment.events.length,
        tick: 20,
        cycle: 20,
        digest: "00000000",
        room: boot.room,
        score: boot.score,
        patchGeneration: boot.patchGeneration,
        modal: null,
      },
    ],
  };
  const replayed = replayHistorySegment(released);
  assert.equal(replayed.error, null);
  assert.equal(
    replayed.ctx.run.engine?.modalKind,
    "print",
    "replay still reaches the legitimately-different modal",
  );
  assert.equal(replayed.diverged, null, "the released tape replays unverified");
  assert.equal(replayed.applied, segment.events.length);
});

test("a released tape whose later events are stranded by the v19 ordering reports compatibility, never divergence", () => {
  // Repro: under the released consume-first input ordering, typing 'A'
  // (code 65) while accept.input() was active went into the input line without
  // setting v19, so `if (v19 == 65) { quit(1); }` did not terminate and a later
  // key 'B' at tick 18 was recorded. Under the authentic store-first ordering,
  // v19 is set to 65 before the input line consumes the key, so quit(1)
  // terminates at tick 7 and 'B' at tick 18 is unreachable.
  const h = historyHarness(
    gameContainer(
      [
        `if (!isset(f201)) { set(f201); new.room(1); }
         accept.input();
         if (v19 == 65) { quit(1); }
         if (v0 > 0) { call.v(v0); } return;`,
        `if (isset(f5)) { assignn(v50, 1); load.pic(v50); draw.pic(v50); show.pic(); } return;`,
      ],
      (c) => c.putResource("picture", 1, PICTURE_1),
    ),
    { rngSeed: 0x5eed },
  );
  const { ctx, send, tick } = h;
  tick(6);
  ctx.fns.historyFlush("flush");
  const base = collectSegments(h.control)[0]!;
  const released: HistorySegment = {
    ...base,
    events: [
      { seq: 0, tick: 6, cycle: 6, cause: { kind: "key", code: 65 } },
      { seq: 1, tick: 18, cycle: 18, cause: { kind: "key", code: 66 } },
    ],
    sync: base.sync.map(({ seq, tick, cycle, room, score, patchGeneration, modal }) => ({
      seq,
      tick,
      cycle,
      digest: "00000000",
      room,
      score,
      patchGeneration,
      modal,
    })),
    end: { seq: 2, tick: 24, cycle: 24, reason: "quit" },
  };
  const replayed = replayHistorySegment(released);
  assert.equal(replayed.error, null);
  assert.equal(replayed.diverged, null, "a released tape never claims verified divergence");
  assert.ok(replayed.incompatible !== null, "the unreachable tail is noted as incompatible");
  assert.equal(replayed.incompatible.at.tick, 18);
  assert.match(replayed.incompatible.detail, /engine terminated/);

  send({ type: "pause", paused: true });
  send({
    type: "historyViewStart",
    id: 77,
    recording: {
      version: 2,
      identity: { project: "p" as never, revision: "r" as never },
      profile: "2.936",
      resourceSet: released.boot.resourceSet,
      startedAt: 0,
      segments: [released],
    },
    segment: 0,
    tick: 24,
  });
  const viewReply = h.control.find(
    (m): m is Extract<WorkerControl, { type: "historyView" }> =>
      m.type === "historyView" && m.id === 77 && m.final,
  );
  assert.ok(viewReply);
  assert.equal(viewReply.diverged, null);
  assert.equal(viewReply.incompatible?.at.tick, 18);
  assert.equal(viewReply.canResume, false);
});

test("split-digest sync marks verify the state and text digests separately", () => {
  const h = historyHarness(historyGame(), { rngSeed: 0x5eed });
  const { send, tick } = h;
  tick(4);
  send({ type: "debugWrite", id: 1, flags: [[200, 1]] });
  tick(4);
  const segment = collectSegments(h.control)[0]!;
  const flip = (value: string): string => (value[0] === "0" ? "1" : "0") + value.slice(1);

  const corruptState: HistorySegment = {
    ...segment,
    sync: segment.sync.map((m, i) => (i === 0 ? { ...m, state: flip(m.state!) } : m)),
  };
  const stateReplay = replayHistorySegment(corruptState);
  assert.match(stateReplay.diverged?.detail ?? "", /state digest/);

  const corruptText: HistorySegment = {
    ...segment,
    sync: segment.sync.map((m, i) => (i === 0 ? { ...m, text: flip(m.text!) } : m)),
  };
  const textReplay = replayHistorySegment(corruptText);
  assert.match(textReplay.diverged?.detail ?? "", /text digest/);
});

test("replay from a later anchor reaches the same observed state", () => {
  const h = historyHarness(historyGame(), { rngSeed: 77 });
  const { ctx, send, tick } = h;
  tick(4);
  send({ type: "debugWrite", id: 1, flags: [[200, 1]] });
  tick(4);
  send({ type: "debugWrite", id: 2, flags: [[202, 1]] });
  tick(3);
  send({ type: "debugWrite", id: 3, flags: [[201, 1]] });
  tick(3);
  const request = h.control.find((m) => m.type === "hostRequest" && m.op === "getnum");
  assert.ok(request && request.type === "hostRequest");
  send({ type: "hostAnswer", generation: ctx.run.generation, id: request.id, response: "7" });
  tick(4);
  send({ type: "flush", id: 9 });
  const liveDigest = historySyncDigest(ctx.run.engine!);

  const segment = collectSegments(h.control)[0]!;
  const anchorIndex = segment.anchors.length - 1;
  assert.ok(anchorIndex >= 0);
  const replayed = replayHistorySegment(segment, { anchor: anchorIndex });
  assert.equal(replayed.error, null);
  assert.equal(replayed.diverged, null);
  assert.equal(historySyncDigest(replayed.ctx.run.engine!), liveDigest);
});

/**
 * The plan's §1.3 matrix: same-tick key order, prompts (string/number), a
 * pause while a prompt is suspended, the save selector's cancel and write
 * failure paths, a write whose image a restore consumes, restart,
 * missing-room authoring declined and accepted, a live patch plus a
 * metadata patch plus a re-enter — all replayed offline to the same
 * observed state.
 */
test("the full boundary matrix replays to the same observed state", () => {
  const h = historyHarness(historyGame(), { rngSeed: 0xc0ffee, authorRooms: true });
  const { ctx, send, tick } = h;
  tick(4);

  const seen = new Set<number>();
  const awaitOp = (op: string) => {
    for (let i = 0; i < 40; i++) {
      const req = h.control.find((m) => m.type === "hostRequest" && m.op === op && !seen.has(m.id));
      if (req && req.type === "hostRequest") {
        seen.add(req.id);
        return req;
      }
      tick(1);
    }
    return assert.fail(`host request ${op} never posted`);
  };
  const answer = (op: string, response: string) => {
    send({ type: "hostAnswer", generation: ctx.run.generation, id: awaitOp(op).id, response });
  };

  // Same-tick ordering: with the parser's input line open, the keys queued
  // inside one host poll reach it in arrival order — the digest hashes the
  // row they draw on.
  send({ type: "debugWrite", id: 0, flags: [[216, 1]] });
  tick(3);
  send({ type: "key", code: 97 });
  send({ type: "key", code: 98 });
  tick(3);
  assert.equal(ctx.run.engine!.inputEdit, "ab", "same-tick keys kept queue order");

  // get.string suspends on a host request; the accepted reply echoes onto
  // the text surface the sync digest hashes.
  send({ type: "debugWrite", id: 1, flags: [[206, 1]] });
  answer("getstring", "KING");
  tick(3);
  assert.equal(ctx.run.engine!.strings[1], "KING");
  assert.equal(ctx.run.engine!.vars[64], 1, "the resumed pass ran past get.string");

  // A pause while the prompt is suspended: paused polls still advance the
  // recorded tick, the answer applies at its recorded position, and play
  // resumes unpaused.
  send({ type: "debugWrite", id: 2, flags: [[215, 1]] });
  const numReq = awaitOp("getnum");
  send({ type: "pause", paused: true });
  const frozenCycle = ctx.run.cycle.cycleCount;
  tick(3);
  assert.equal(ctx.run.cycle.cycleCount, frozenCycle, "paused host polls run no cycle");
  send({ type: "hostAnswer", generation: ctx.run.generation, id: numReq.id, response: "42" });
  send({ type: "pause", paused: false });
  tick(3);
  assert.equal(ctx.run.engine!.vars[12], 42, "the suspended answer landed through the pause");

  // The selector's write-failure path: list, select an empty slot,
  // describe, confirm, the write fails, ESC dismisses.
  send({ type: "debugWrite", id: 3, flags: [[208, 1]] });
  answer("saveList", "[]");
  send({ type: "key", code: 13 });
  answer("saveDescription", JSON.stringify({ value: "mine" }));
  send({ type: "key", code: 13 });
  answer("saveWrite", "false");
  send({ type: "key", code: 27 });
  tick(3);
  assert.equal(ctx.run.engine!.modalKind, null, "the failed save dismissed");
  assert.equal(ctx.run.engine!.vars[66], 1, "the failed write still resumed the pass");

  // A successful write: the image the selector handed the host is the file
  // restore.game consumes.
  send({ type: "debugWrite", id: 4, flags: [[209, 1]] });
  answer("saveList", "[]");
  send({ type: "key", code: 13 });
  answer("saveDescription", JSON.stringify({ value: "checkpoint" }));
  send({ type: "key", code: 13 });
  const write = awaitOp("saveWrite");
  const savedImage = String(write.context["image"]);
  send({ type: "hostAnswer", generation: ctx.run.generation, id: write.id, response: "true" });
  tick(3);
  assert.equal(ctx.run.engine!.vars[67], 1, "the written save resumed its pass");

  // The selector's cancel path: ESC abandons the list without a write.
  send({ type: "debugWrite", id: 5, flags: [[207, 1]] });
  answer("saveList", "[]");
  send({ type: "key", code: 27 });
  tick(3);
  assert.equal(ctx.run.engine!.modalKind, null);
  assert.equal(ctx.run.engine!.vars[65], 1);

  // Move to room 2 and mark a var the save predates, then restore the
  // room-0 image — a recorded answer carrying bytes rewinds the whole
  // interpreter.
  send({ type: "debugWrite", id: 6, flags: [[200, 1]] });
  tick(4);
  assert.equal(ctx.run.engine!.vars[0], 2);
  send({ type: "debugWrite", id: 7, vars: [[70, 77]] });
  send({ type: "debugWrite", id: 8, flags: [[210, 1]] });
  answer("saveList", JSON.stringify([{ slot: 1, image: savedImage }]));
  send({ type: "key", code: 13 });
  answer("restore", savedImage);
  tick(4);
  assert.equal(ctx.run.engine!.vars[0], 0, "the saved image restored its room");
  assert.equal(ctx.run.engine!.vars[70], 0, "state written after the save rewound with it");

  // A live logic patch, a metadata patch and a re-enter — each a recorded
  // boundary that moves patchGeneration onto the marks.
  send({
    type: "patch",
    resources: [
      {
        kind: "logic",
        num: 12,
        payload: assembleLogic("assignn(v63,42);return;", { dictionary: new Map() }).payload,
      },
    ],
  });
  send({ type: "debugWrite", id: 9, flags: [[214, 1]] });
  tick(3);
  assert.equal(ctx.run.engine!.vars[63], 42, "the patched logic ran");
  send({ type: "patchMetadata", files: { "TESTS.JSON": new Uint8Array([123, 125]) } });
  send({ type: "reenter" });
  tick(3);

  // Missing-room authoring: a declined answer keeps the room; an accepted
  // patch lands the transition and its anchor.
  send({ type: "debugWrite", id: 10, flags: [[212, 1]] });
  answer("room", "not a patch");
  tick(3);
  assert.equal(ctx.run.engine!.vars[0], 0, "a declined room never lands");
  // The decline prints a refusal — the open message window pauses the
  // cycle until a click dismisses it.
  assert.equal(ctx.run.engine!.modalKind, "print");
  send({ type: "dismissPrint" });
  tick(2);
  assert.equal(ctx.run.engine!.modalKind, null);
  const room9 = JSON.stringify({
    room: 9,
    resources: [
      {
        kind: "logic",
        num: 9,
        data: Array.from(
          assembleLogic(
            "if (isset(f5)) { assignn(v50,9); load.pic(v50); draw.pic(v50); show.pic(); } return;",
            { dictionary: new Map() },
          ).payload,
        ),
      },
      { kind: "picture", num: 9, data: Array.from(PICTURE_1) },
    ],
  });
  send({ type: "debugWrite", id: 11, flags: [[213, 1]] });
  answer("room", room9);
  tick(4);
  assert.equal(ctx.run.engine!.vars[0], 9, "the authored room landed");

  // Restart: the confirmation parks on a key; Enter restarts and the
  // fresh boot pass rooms back to 1.
  send({ type: "debugWrite", id: 12, flags: [[211, 1]] });
  tick(4);
  send({ type: "key", code: 13 });
  tick(4);
  assert.equal(ctx.run.engine!.vars[0], 1, "restart re-entered through f6");

  send({ type: "flush", id: 99 });
  const segments = collectSegments(h.control);
  assert.equal(segments.length, 1);
  const segment = segments[0]!;
  const kinds = new Set(segment.events.map((e) => e.cause.kind));
  for (const kind of [
    "key",
    "dismiss",
    "answer",
    "pause",
    "patch",
    "patchMeta",
    "reenter",
    "restart",
    "debugWrite",
  ])
    assert.ok(kinds.has(kind as never), `stream carries ${kind}`);

  const liveDigest = historySyncDigest(ctx.run.engine!);
  const replayed = replayHistorySegment(segment);
  assert.equal(replayed.error, null);
  assert.equal(replayed.diverged, null, "every recorded sync mark holds");
  assert.equal(historySyncDigest(replayed.ctx.run.engine!), liveDigest);

  // The fold path: replaying from the last anchor replays the recorded
  // patches onto the boot files before the anchor's image restores.
  const last = replayHistorySegment(segment, { anchor: segment.anchors.length - 1 });
  assert.equal(last.error, null);
  assert.equal(last.diverged, null);
  assert.equal(historySyncDigest(last.ctx.run.engine!), liveDigest);
});

test("a tampered stream reports its divergence at the broken mark", () => {
  const h = historyHarness(historyGame(), { rngSeed: 1 });
  const { send, tick } = h;
  tick(4);
  send({ type: "debugWrite", id: 1, flags: [[200, 1]] });
  tick(4);
  send({ type: "debugWrite", id: 2, flags: [[201, 1]] });
  tick(3);
  const request = h.control.find((m) => m.type === "hostRequest" && m.op === "getnum");
  assert.ok(request && request.type === "hostRequest");
  send({ type: "hostAnswer", generation: h.ctx.run.generation, id: request.id, response: "7" });
  tick(4);

  const segment = JSON.parse(JSON.stringify(collectSegments(h.control)[0])) as HistorySegment;
  // The answered 7 becomes a 9: the resumed pass scores differently.
  const answer = segment.events.find((e) => e.cause.kind === "answer");
  assert.ok(answer && answer.cause.kind === "answer");
  answer.cause.response = "9";

  const replayed = replayHistorySegment(segment);
  assert.equal(replayed.error, null);
  assert.ok(replayed.diverged !== null, "the changed answer must diverge");
});

test("un-acked batches stay under the in-flight bound and drain on acks", () => {
  const h = historyHarness(historyGame(), { rngSeed: 3 }, { autoAck: false });
  const { ctx, send, tick } = h;
  tick(4);
  const epoch = ctx.history.epoch;

  // The boot batch is already posted. Six forced batches follow: a key plus
  // a flush each, so the backlog grows past the credit without any ack.
  for (let i = 0; i < 6; i++) {
    send({ type: "key", code: 49 + (i % 9) });
    tick(1);
    send({ type: "flush", id: 100 + i });
  }
  const posted = h.control.filter((m) => m.type === "historyBatch");
  const postedIds = new Set(posted.map((m) => m.batch.batch));
  assert.equal(ctx.history.sent.length, HISTORY_INFLIGHT_MAX, "credit caps the posted set");
  assert.ok(ctx.history.queue.length > 0, "the overflow waits in the queue");
  assert.equal(postedIds.size, HISTORY_INFLIGHT_MAX, "each retained batch posted once");

  // The host commits one: the ack frees a slot and the backlog drains into it.
  const first = [...postedIds][0]!;
  send({ type: "historyAck", epoch, batch: first });
  assert.equal(ctx.history.sent.length, HISTORY_INFLIGHT_MAX, "the freed slot refilled");
  assert.equal(ctx.history.queue.length, 2, "one ack drains exactly one batch");

  // Acking everything the worker holds drains the backlog completely.
  let guard = 0;
  while (ctx.history.sent.length > 0 && guard++ < 16)
    send({ type: "historyAck", epoch, batch: ctx.history.sent[0]!.batch });
  assert.equal(ctx.history.sent.length, 0);
  assert.equal(ctx.history.queue.length, 0);
});

test("a budget overflow still posts its end marker at full credit", () => {
  const h = historyHarness(historyGame(), { rngSeed: 5 }, { autoAck: false });
  const { ctx, send, tick } = h;
  tick(4);

  // Fill the credit: the boot batch plus enough forced batches to hold every
  // in-flight slot, with more waiting in the queue.
  for (let i = 0; i < 6; i++) {
    send({ type: "key", code: 49 + (i % 9) });
    tick(1);
    send({ type: "flush", id: 100 + i });
  }
  assert.equal(ctx.history.sent.length, HISTORY_INFLIGHT_MAX, "credit is full");
  const segment = ctx.history.segment;
  assert.ok(segment !== null);

  // The host still isn't acking and the backlog keeps growing — past the
  // byte budget the recorder must shed it and close the segment so the
  // stored tail stays replayable.
  ctx.history.queuedBytes = 48 * 1024 * 1024;
  send({ type: "key", code: 50 });
  tick(1);
  send({ type: "flush", id: 200 });

  const ends = h.control.filter(
    (m) => m.type === "historyBatch" && m.batch.end?.reason === "budget",
  );
  assert.equal(ends.length, 1, "the end marker posts even past the credit bound");
  assert.equal(ends[0]!.type === "historyBatch" ? ends[0]!.batch.segment : null, segment);
  assert.equal(ctx.history.segment, null, "the segment closed");
  assert.equal(ctx.history.resumedFrom?.segment, segment);
  assert.equal(ctx.history.resumedFrom?.seq, ctx.history.seq);
  assert.ok((ctx.history.resumedFrom?.tick ?? 0) > 0, "the resume marker survives the drop");
});

test("historyEnd posts its batch at full credit and replies once the tail is durable", () => {
  const h = historyHarness(historyGame(), { rngSeed: 7 }, { autoAck: false });
  const { ctx, send, tick } = h;
  tick(4);
  for (let i = 0; i < 6; i++) {
    send({ type: "key", code: 49 + (i % 9) });
    tick(1);
    send({ type: "flush", id: 100 + i });
  }
  assert.equal(ctx.history.sent.length, HISTORY_INFLIGHT_MAX, "credit is full");
  const epoch = ctx.history.epoch;

  send({ type: "historyEnd", id: 300 });
  // The eject end batch posts past the credit bound — but the reply holds:
  // the host destroys the worker when the query settles, and the queued
  // tail is still owed acks.
  const ends = h.control.filter(
    (m) => m.type === "historyBatch" && m.batch.end?.reason === "eject",
  );
  assert.equal(ends.length, 1, "the eject end batch posts past the credit bound");
  assert.equal(ctx.history.segment, null);
  assert.equal(
    h.control.filter((m) => m.type === "historyEnded").length,
    0,
    "the reply waits for the tail's acks",
  );

  // Every commit lands — the reply follows the last ack.
  let guard = 0;
  while (ctx.history.sent.length > 0 && guard++ < 16)
    send({ type: "historyAck", epoch, batch: ctx.history.sent[0]!.batch });
  assert.equal(ctx.history.queue.length, 0);
  const ended = h.control.filter((m) => m.type === "historyEnded");
  assert.equal(ended.length, 1, "the reply confirms a durable tape");
  assert.equal(ended[0]!.type === "historyEnded" ? ended[0]!.id : null, 300);
});

/**
 * Storage as the page keeps it (`appendHistoryBatch`): a boot batch opens its segment, any
 * other batch lands only as the next number of an open segment, and only a landed batch is
 * acked. While `refusing` nothing lands.
 */
function orderedStorage(h: HistoryHarness) {
  const segments: Record<string, number> = {};
  const stored: number[] = [];
  let cursor = 0;
  const storage = {
    refusing: true,
    stored,
    /** Answer every batch the worker has posted since the last call. */
    deliver(): void {
      while (cursor < h.control.length) {
        const message = h.control[cursor++]!;
        if (message.type !== "historyBatch" || storage.refusing) continue;
        const { segment, batch, boot } = message.batch;
        const last = segments[segment];
        if (last === undefined ? boot === undefined : batch > last + 1) continue;
        if (last === undefined || batch === last + 1) {
          segments[segment] = batch;
          stored.push(batch);
        }
        h.send({ type: "historyAck", epoch: message.epoch, batch });
      }
    },
  };
  return storage;
}
const upTo = (last: number): number[] => Array.from({ length: last }, (_, index) => index + 1);

// Rule: play history that storage refused is stored once storage works again, however the
// refusal met the queue. A segment's end batch goes out ahead of the batches still waiting, so
// the batches owed to storage are not held in their order.
test("after storage recovers every batch lands and the held Exit is answered", () => {
  const h = historyHarness(historyGame(), { rngSeed: 7 }, { autoAck: false });
  const { ctx, send, tick } = h;
  const storage = orderedStorage(h);
  tick(4);
  // More batches than the credit allows, while storage refuses them all.
  for (let i = 0; i < 6; i++) {
    send({ type: "key", code: 49 + (i % 9) });
    tick(1);
    send({ type: "flush", id: 100 + i });
  }
  assert.ok(ctx.history.queue.length > 0, "batches wait behind the credit");
  send({ type: "historyEnd", id: 300 });
  const last = ctx.history.batch;
  storage.deliver();
  assert.deepEqual(storage.stored, []);

  storage.refusing = false;
  // The backoff timer resends, and each batch that lands brings the next.
  for (let round = 0; round < 4 && h.timers.length > 0; round++) {
    h.fireTimer();
    storage.deliver();
  }
  assert.deepEqual(storage.stored, upTo(last));
  assert.equal(ctx.history.sent.length, 0);
  assert.deepEqual(
    h.control.filter((m) => m.type === "historyEnded").map((m) => m.id),
    [300],
  );
});

// The way a player meets it: Exit while storage refuses, play on, Exit again.
test("a second Exit after a refused one stores the play between them", () => {
  const h = historyHarness(historyGame(), { rngSeed: 7 }, { autoAck: false });
  const { ctx, send, tick } = h;
  const storage = orderedStorage(h);
  send({ type: "debugWrite", id: 0, flags: [[200, 1]] });
  tick(8);
  // Storage worked until now, and stops.
  storage.refusing = false;
  storage.deliver();
  assert.equal(ctx.history.sent.length, 0);
  storage.refusing = true;
  send({ type: "pause", paused: true });
  send({ type: "historyEnd", id: 301 });
  storage.deliver();
  // Exit gave up waiting and the game plays on, in a new segment.
  send({ type: "pause", paused: false });
  tick(2);
  assert.ok(ctx.history.segment, "recording goes on");
  for (let i = 0; i < 6; i++) {
    send({ type: "key", code: 49 + (i % 9) });
    tick(1);
    send({ type: "flush", id: 100 + i });
  }
  assert.ok(ctx.history.queue.length > 0, "the play between the two waits behind the credit");
  storage.deliver();

  storage.refusing = false;
  send({ type: "pause", paused: true });
  send({ type: "historyEnd", id: 302 });
  const last = ctx.history.batch;
  storage.deliver();
  // The second segment's first batch may land before the first segment's last.
  assert.deepEqual(
    storage.stored.toSorted((a, b) => a - b),
    upTo(last),
  );
  assert.deepEqual(
    h.control.filter((m) => m.type === "historyEnded").map((m) => m.id),
    [302],
  );
});

test("a jittered wall clock replays to the same observed state", () => {
  // Main-thread stutter: nine 8 ms polls then a 150 ms catch-up, repeating.
  // The burst discharges nine sound ticks inside one poll and shifts the
  // cycle-fire boundary — the virtual 1/60 s clock replays neither.
  const h = historyHarness(
    historyGame(),
    { rngSeed: 0x5eed },
    { stepMs: (n) => (n % 10 === 9 ? 150 : 8) },
  );
  const { ctx, send, tick } = h;
  send({ type: "debugWrite", id: 1, vars: [[10, 2]] });
  tick(60);
  send({ type: "debugWrite", id: 2, flags: [[200, 1]] });
  tick(60);
  send({ type: "key", code: 65 });
  tick(10);
  send({ type: "flush", id: 9 });
  const liveDigest = historySyncDigest(ctx.run.engine!);

  const segment = collectSegments(h.control)[0]!;
  // The tape carried the observation: the stutter shows up as bursts that
  // are not the virtual clock's uniform one-sound-tick-per-poll.
  assert.ok(
    segment.clock !== undefined &&
      segment.clock.some((r) => r.sound !== 1) &&
      segment.clock.some((r) => r.cycle),
    "the clock lane recorded the real discharge and fire pattern",
  );
  const replayed = replayHistorySegment(segment);
  assert.equal(replayed.error, null);
  assert.equal(replayed.diverged, null, "a jittered tape must not diverge");
  assert.equal(historySyncDigest(replayed.ctx.run.engine!), liveDigest);

  // The lane is load-bearing: replaying the same tape with it stripped —
  // the pre-lane virtual derivation — diverges at a sync mark.
  const torn = { ...segment };
  delete torn.clock;
  const without = replayHistorySegment(torn);
  assert.equal(without.error, null);
  assert.ok(without.diverged !== null, "the same tape without its clock lane must diverge");
});

test("a suspended-tab gap in the host polls replays to the same observed state", () => {
  // A background tab's polls stall for a second, then resume — the gap's
  // elapsed time must not leak into the replayed clock observations.
  let gap = false;
  const h = historyHarness(
    historyGame(),
    { rngSeed: 0x5eed },
    { stepMs: () => (gap ? ((gap = false), 1000) : 1000 / 60) },
  );
  const { ctx, send, tick } = h;
  tick(9);
  send({ type: "debugWrite", id: 1, flags: [[200, 1]] });
  tick(4);
  gap = true;
  tick(1); // one poll carrying a whole second of elapsed wall time
  tick(4);
  send({ type: "key", code: 65 });
  tick(9);
  send({ type: "flush", id: 9 });
  const liveDigest = historySyncDigest(ctx.run.engine!);

  const segment = collectSegments(h.control)[0]!;
  const replayed = replayHistorySegment(segment);
  assert.equal(replayed.error, null);
  assert.equal(replayed.diverged, null, "a gapped tape must not diverge");
  assert.equal(historySyncDigest(replayed.ctx.run.engine!), liveDigest);
});

test("a between-poll sound discharge lands on the tape before the pause it preceded", () => {
  const h = historyHarness(historyGame(), { rngSeed: 9 });
  const { ctx, send, tick, soundStep } = h;
  tick(4);
  send({ type: "debugWrite", id: 0, flags: [[220, 1]] });
  tick(3);
  assert.equal(ctx.run.engine!.flags[60], 0, "the sound is playing");

  // The sound timer's own interval discharges the remaining ticks between
  // polls — completing the sound live (f60 sets). The pause lands after
  // that mutation but before the next host poll: folding the discharges
  // into the next poll's observation would replay the completion AFTER
  // the pause boundary that already sealed its anchor.
  soundStep(40);
  assert.equal(ctx.run.engine!.flags[60], 1, "the between-poll discharge completed the sound");
  send({ type: "pause", paused: true });
  tick(3);
  send({ type: "pause", paused: false });
  tick(4);
  send({ type: "flush", id: 9 });

  const segment = collectSegments(h.control)[0]!;
  const kinds = segment.events.map((e) => e.cause.kind);
  const clockAt = kinds.indexOf("clock");
  const pauseAt = kinds.indexOf("pause");
  assert.ok(
    clockAt >= 0 && clockAt < pauseAt,
    `the spilled discharges precede the pause on the tape: ${kinds.join(",")}`,
  );
  const clock = segment.events[clockAt]!;
  assert.ok(clock.cause.kind === "clock" && clock.cause.ticks === 40);

  const replayed = replayHistorySegment(segment);
  assert.equal(replayed.error, null);
  assert.equal(replayed.diverged, null, "the pause boundary verifies post-discharge state");
  assert.equal(replayed.ctx.run.engine!.flags[60], 1, "the completion replays before the pause");
  assert.equal(historySyncDigest(replayed.ctx.run.engine!), historySyncDigest(ctx.run.engine!));
});

test("a between-poll sound discharge lands on the tape before the input it preceded", () => {
  const h = historyHarness(historyGame(), { rngSeed: 10 });
  const { ctx, send, tick, soundStep } = h;
  tick(4);
  send({ type: "debugWrite", id: 0, flags: [[220, 1]] });
  tick(3);
  soundStep(40);
  assert.equal(ctx.run.engine!.flags[60], 1);
  send({ type: "key", code: 65 });
  tick(6);
  send({ type: "flush", id: 9 });

  const segment = collectSegments(h.control)[0]!;
  const kinds = segment.events.map((e) => e.cause.kind);
  assert.ok(kinds.indexOf("clock") >= 0 && kinds.indexOf("clock") < kinds.indexOf("key"));
  const replayed = replayHistorySegment(segment);
  assert.equal(replayed.error, null);
  assert.equal(replayed.diverged, null);
  assert.equal(historySyncDigest(replayed.ctx.run.engine!), historySyncDigest(ctx.run.engine!));
});

test("a fresh worker never reuses another session's persisted identity", async () => {
  // Two independent sessions of the same game — the reload/resume case.
  // Their segment ids must differ end-to-end, and the persisted committer
  // must fold both tapes without one deduping the other's batches.
  const first = historyHarness(historyGame(), { rngSeed: 0xaa });
  first.tick(4);
  first.send({ type: "debugWrite", id: 0, flags: [[200, 1]] });
  first.tick(4);
  first.send({ type: "key", code: 65 });
  first.tick(3);

  const second = historyHarness(historyGame(), { rngSeed: 0xbb });
  second.tick(4);
  // The second session is longer and different — dedup must not fold it.
  second.send({ type: "debugWrite", id: 0, flags: [[200, 1]] });
  second.tick(4);
  second.send({ type: "input", text: "look" });
  second.tick(2);
  second.send({ type: "debugWrite", id: 1, flags: [[202, 1]] });
  second.tick(4);
  second.send({ type: "pause", paused: true });

  const segmentsA = collectSegments(first.control);
  const segmentsB = collectSegments(second.control);
  const idsA = new Set(segmentsA.map((s) => s.id));
  const idsB = new Set(segmentsB.map((s) => s.id));
  assert.ok(idsA.size > 0 && idsB.size > 0);
  for (const id of idsB) assert.ok(!idsA.has(id), `${id} must be unique per session`);

  // Both sessions persist under one storage target and replay separately.
  for (const message of first.control)
    if (message.type === "historyBatch")
      assert.equal(
        await appendHistoryBatch(TAPE_TARGET, message.batch, "2.936", TAPE_LIFETIME),
        true,
      );
  for (const message of second.control)
    if (message.type === "historyBatch")
      assert.equal(
        await appendHistoryBatch(TAPE_TARGET, message.batch, "2.936", TAPE_LIFETIME),
        true,
      );

  const stored = await loadGameHistory(TAPE_TARGET.locator);
  assert.ok(stored !== null);
  assert.equal(stored.segments.length, segmentsA.length + segmentsB.length);

  const replayA = replayHistorySegment(stored.segments.find((s) => idsA.has(s.id))!);
  assert.equal(replayA.diverged, null);
  assert.equal(
    historySyncDigest(replayA.ctx.run.engine!),
    historySyncDigest(first.ctx.run.engine!),
  );
  const replayB = replayHistorySegment(stored.segments.find((s) => idsB.has(s.id))!);
  assert.equal(replayB.diverged, null);
  assert.equal(
    historySyncDigest(replayB.ctx.run.engine!),
    historySyncDigest(second.ctx.run.engine!),
  );
});

test("session ids stay distinct when the platform has no crypto", () => {
  // The CodeQL-flagged path: crypto.getRandomValues is absent (embedded or
  // locked-down contexts), so the clock/counter mix must still mint unique
  // segment ids — even for two fresh workers booted in the same instant.
  const real = globalThis.crypto;
  Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true });
  try {
    const first = historyHarness(historyGame(), { rngSeed: 1 });
    const second = historyHarness(historyGame(), { rngSeed: 1 });
    first.tick(2);
    second.tick(2);
    const ids = [
      ...collectSegments(first.control).map((s) => s.id),
      ...collectSegments(second.control).map((s) => s.id),
    ];
    assert.equal(new Set(ids).size, ids.length, `colliding session ids: ${ids.join(",")}`);
  } finally {
    Object.defineProperty(globalThis, "crypto", { value: real, configurable: true });
  }
});

test("a failed commit's batch resends on its own schedule and on retry", () => {
  const h = historyHarness(historyGame(), { rngSeed: 3 }, { autoAck: false });
  const { ctx, send, tick } = h;
  tick(4);
  const epoch = ctx.history.epoch;

  send({ type: "key", code: 65 });
  tick(1);
  send({ type: "flush", id: 50 });
  const sent = ctx.history.sent.map((b) => b.batch);
  assert.ok(sent.length >= 2, "the boot batch and the flushed batch are owed acks");

  // The backoff timer is armed — running it reposts the OLDEST owed batch
  // and rearms at double the delay, without touching the credit count.
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0]!.ms, 4_000);
  const before = h.control.filter((m) => m.type === "historyBatch").length;
  h.fireTimer();
  const reposts = h.control.filter((m) => m.type === "historyBatch").slice(before);
  assert.equal(reposts.length, 1);
  assert.equal(reposts[0]!.batch.batch, sent[0]);
  assert.equal(ctx.history.sent.length, sent.length, "a resend spends no new credit");
  assert.equal(h.timers.length, 1, "the backoff rearmed");
  assert.equal(h.timers[0]!.ms, 8_000, "the delay doubles");

  // The player's retry does the same immediately, restarting the short delay.
  h.fireTimer();
  send({ type: "historyRetry" });
  assert.equal(h.timers[0]!.ms, 4_000, "retry restarts the backoff");

  // Once the host commits, the ack frees credit and the timer disarms.
  let guard = 0;
  while (ctx.history.sent.length > 0 && guard++ < 16)
    send({ type: "historyAck", epoch, batch: ctx.history.sent[0]!.batch });
  assert.equal(h.timers.length, 0, "nothing left to resend");
});

test("retry drains refused batches in order before posting queued newer batches", () => {
  const h = historyHarness(historyGame(), { rngSeed: 3 }, { autoAck: false });
  const { ctx, send, tick } = h;
  tick(4);
  const epoch = ctx.history.epoch;

  // Fill the in-flight window and queue one newer batch behind it.
  for (let i = 0; i < 6; i++) {
    send({ type: "key", code: 65 + i });
    tick(1);
    send({ type: "flush", id: 60 + i });
  }
  assert.equal(ctx.history.sent.length, 4);
  assert.ok(ctx.history.queue.length >= 1, "at least one newer batch waits in the queue");
  const queuedBatch = ctx.history.queue[0]!.batch.batch;

  // Retry resends the oldest refused batch; its ack must not post queued batches ahead of older sent ones.
  send({ type: "historyRetry" });
  const oldest = ctx.history.sent[0]!.batch;
  const beforeAck = h.control.filter((m) => m.type === "historyBatch").length;
  send({ type: "historyAck", epoch, batch: oldest });
  const postedOnAck = h.control
    .filter((m) => m.type === "historyBatch")
    .slice(beforeAck)
    .map((m) => m.batch.batch);
  assert.deepEqual(postedOnAck, [], "queued batch waits until older refused batches are acked");

  // Once the remaining refused batches ack, the queued batch drains in order.
  while (ctx.history.sent.length > 0 && ctx.history.sent[0]!.batch < queuedBatch)
    send({ type: "historyAck", epoch, batch: ctx.history.sent[0]!.batch });
  assert.ok(
    ctx.history.sent.some((b) => b.batch === queuedBatch),
    "queued batch posts once older refused batches finish",
  );
});

test("a zero-state draw records its clock word; replay drains the lane back", () => {
  // rngSeed 0 enters the first draw at zero state — the original reads the
  // BIOS clock there, so the worker records the injected seed word as a
  // `reseed` event and the replay drive feeds it back in draw order.
  const h = historyHarness(historyGame(), { rngSeed: 0 }, { seedWords: [0xbeef] });
  const { ctx, send, tick } = h;
  tick(4);
  send({ type: "debugWrite", id: 0, flags: [[202, 1]] });
  tick(3);
  const rolled = ctx.run.engine!.vars[60]!;
  assert.equal(rolled, 1 + (rngDraw(0xbeef, () => 0).byte % 250), "v60 is the seeded draw");
  // A room entry anchors past the draw so a sync mark covers it.
  send({ type: "debugWrite", id: 1, flags: [[200, 1]] });
  tick(4);
  assert.equal(ctx.run.engine!.vars[0], 2);

  const segment = collectSegments(h.control)[0]!;
  const reseeds = segment.events.filter((e) => e.cause.kind === "reseed");
  assert.equal(reseeds.length, 1, "one clock read hit the tape");
  assert.equal(
    (reseeds[0]!.cause as { kind: "reseed"; value: number }).value,
    0xbeef,
    "the injected word is what the tape recorded",
  );
  // rngDraw(0xbeef) → state, byte — the live draw consumed the seeded lane.
  const expected = rngDraw(0xbeef, () => 0);
  assert.equal(ctx.run.rng.word, expected.state);

  const replayed = replayHistorySegment(segment);
  assert.equal(replayed.error, null);
  assert.equal(replayed.diverged, null, "every recorded sync mark holds");
  assert.equal(replayed.ctx.run.engine!.vars[60], rolled, "the replayed draw matches live");
  assert.equal(replayed.ctx.replay.reseedCursor, 1, "the replay consumed the recorded word");
  assert.equal(replayed.ctx.run.rng.word, ctx.run.rng.word);

  // From the anchor the reseed's draw has already run — its word must not
  // re-enter the lane: the FIFO holds only reseeds at-or-after the start.
  const anchored = replayHistorySegment(segment, { anchor: segment.anchors.length - 1 });
  assert.equal(anchored.error, null);
  assert.equal(anchored.diverged, null);
  assert.equal(anchored.ctx.replay.reseedCursor, 0, "the pre-anchor reseed stays consumed");
  assert.equal(anchored.ctx.run.engine!.vars[60], rolled, "the anchored replay lands identically");

  // A tampered reseed word feeds a different clock read: the stream must
  // not pass as verified.
  const torn: HistorySegment = {
    ...segment,
    events: segment.events.map((e) =>
      e.cause.kind === "reseed"
        ? { ...e, cause: { kind: "reseed", value: (e.cause.value + 1) & 0xffff } }
        : e,
    ),
  };
  const replayedTorn = replayHistorySegment(torn);
  assert.ok(
    replayedTorn.error !== null ||
      replayedTorn.diverged !== null ||
      historySyncDigest(replayedTorn.ctx.run.engine!) !== historySyncDigest(ctx.run.engine!),
    "a forged clock word cannot replay to the recorded state",
  );

  // Removing the entry starves the lane — replay must refuse, not reseed
  // from live entropy.
  const stripped: HistorySegment = {
    ...segment,
    events: segment.events.filter((e) => e.cause.kind !== "reseed"),
  };
  const replayedStripped = replayHistorySegment(stripped);
  assert.ok(
    replayedStripped.error !== null ||
      replayedStripped.diverged !== null ||
      historySyncDigest(replayedStripped.ctx.run.engine!) !== historySyncDigest(ctx.run.engine!),
    "a missing clock word cannot replay to the recorded state",
  );
});

test("a room answer's cross-room patch commits atomically or not at all", () => {
  const h = historyHarness(historyGame(), { rngSeed: 1, authorRooms: true });
  const { send, tick } = h;
  const ctx = h.ctx;
  tick(4);
  const seen = new Set<number>();
  const awaitOp = (op: string) => {
    for (let i = 0; i < 400; i++) {
      const req = h.control.find((m) => m.type === "hostRequest" && m.op === op && !seen.has(m.id));
      if (req && req.type === "hostRequest") {
        seen.add(req.id);
        return req;
      }
      tick(1);
    }
    return assert.fail(`host request ${op} never posted`);
  };
  const answer = (op: string, response: string) => {
    send({ type: "hostAnswer", generation: ctx.run.generation, id: awaitOp(op).id, response });
  };
  const type = (text: string) => {
    send({ type: "input", text });
  };
  const roomLogic = (n: number, extra = "", dictionary = new Map<string, number>()) =>
    Array.from(
      assembleLogic(
        `if (isset(f5)) { assignn(v50, ${n}); load.pic(v50); draw.pic(v50); show.pic(); accept.input(); } ${extra} return;`,
        { dictionary },
      ).payload,
    );
  // The one transaction: room 8's logic gains a locked door east, room 9 is
  // the destination dependency behind it (its own east exit heads for the
  // still-missing room 10), room 1 gains a clue, and the vocabulary gains
  // "east" — all-or-nothing.
  const east = new Map([["east", 5]]);
  // said() is destructive — the first matching test consumes the parse — so
  // the flag check leads each clause.
  const room8Door = roomLogic(
    8,
    `if (isset(f30) && said("east")) { new.room(9); }
     if (!isset(f30) && said("east")) { assignn(v63, 1); }`,
    east,
  );
  const room9OneWay = roomLogic(9, `if (said("east")) { new.room(10); }`, east);
  const room9Rewritten = roomLogic(
    9,
    `assignn(v64, 88); if (said("east")) { new.room(10); }`,
    east,
  );
  const room1Clue = roomLogic(1, "assignn(v61, 77);");
  const room1Second = roomLogic(1, "assignn(v62, 88);");

  // f212 parks the pass on new.room(8): the answer's patch authors rooms 8-9
  // and rewrites already-built logic 1 in the same commit — the clue.
  send({ type: "debugWrite", id: 1, flags: [[212, 1]] });
  answer(
    "room",
    JSON.stringify({
      room: 8,
      words: [["east", 5]],
      resources: [
        { kind: "logic", num: 1, data: room1Clue },
        { kind: "logic", num: 8, data: room8Door },
        { kind: "picture", num: 8, data: Array.from(PICTURE_1) },
        { kind: "logic", num: 9, data: room9OneWay },
        { kind: "picture", num: 9, data: Array.from(PICTURE_1) },
      ],
    }),
  );
  tick(4);
  assert.equal(ctx.run.engine!.vars[0], 8, "the authored room landed through the cross-room patch");

  // The conditional door: locked until f30, then ordinary input crosses it.
  type("east");
  tick(4);
  assert.equal(ctx.run.engine!.vars[63], 1, "the locked door answered east");
  assert.equal(ctx.run.engine!.vars[0], 8, "a locked door does not move the player");
  send({ type: "debugWrite", id: 2, flags: [[30, 1]] });
  type("east");
  tick(4);
  assert.equal(ctx.run.engine!.vars[0], 9, "the unlocked door delivered the promised room");

  // One-way: room 9's logic has no return — west is dead air.
  type("west");
  tick(4);
  assert.equal(ctx.run.engine!.vars[0], 9, "the one-way route has no return");

  // Back in room 1 the rewritten logic runs on entry — the clue is real.
  send({ type: "debugWrite", id: 3, flags: [[6, 1]] });
  tick(4);
  assert.equal(ctx.run.engine!.vars[0], 1);
  assert.equal(ctx.run.engine!.vars[61], 77, "the rewritten room-1 logic ran");

  // A patch whose bundle carries an invalid member refuses the whole commit:
  // no transition, and room 1's second rewrite never lands.
  send({ type: "debugWrite", id: 4, flags: [[217, 1]] });
  answer(
    "room",
    JSON.stringify({
      room: 10,
      resources: [
        { kind: "logic", num: 1, data: room1Second },
        { kind: "logic", num: 10, data: roomLogic(10) },
        { kind: "view", num: 0, data: [1, 2, 3] },
        { kind: "picture", num: 10, data: Array.from(PICTURE_1) },
      ],
    }),
  );
  tick(4);
  assert.equal(ctx.run.engine!.vars[0], 1, "a refused patch leaves the room");
  assert.equal(ctx.run.engine!.modalKind, "print");
  send({ type: "dismissPrint" });
  tick(2);
  // Re-entering room 1 runs its logic again — the refused v62 write is absent.
  send({ type: "debugWrite", id: 5, flags: [[6, 1]] });
  tick(4);
  assert.equal(ctx.run.engine!.vars[62], 0, "the refused rewrite never landed");

  // The named edge case: the source room itself parked in new.room. Room 9's
  // own logic suspends on east→10; the answer rewrites that very logic while
  // the pass is parked inside it, plus authors room 10 — the transition still
  // completes, and the rewrite is live on the next entry.
  send({ type: "debugWrite", id: 6, flags: [[212, 1]] });
  tick(4);
  assert.equal(ctx.run.engine!.vars[0], 8, "room 8 re-entered, still authored");
  type("east");
  tick(4);
  assert.equal(ctx.run.engine!.vars[0], 9);
  type("east");
  const parked = awaitOp("room");
  send({
    type: "hostAnswer",
    generation: ctx.run.generation,
    id: parked.id,
    response: JSON.stringify({
      room: 10,
      resources: [
        { kind: "logic", num: 9, data: room9Rewritten },
        { kind: "logic", num: 10, data: roomLogic(10) },
        { kind: "picture", num: 10, data: Array.from(PICTURE_1) },
      ],
    }),
  });
  tick(4);
  assert.equal(
    ctx.run.engine!.vars[0],
    10,
    "the parked source room's rewrite did not lose the transition",
  );
  // Return through 8 to 9 — the parked-room rewrite runs its new entry code.
  send({ type: "debugWrite", id: 7, flags: [[6, 1]] });
  tick(3);
  send({ type: "debugWrite", id: 8, flags: [[212, 1]] });
  tick(4);
  type("east");
  tick(4);
  assert.equal(ctx.run.engine!.vars[0], 9);
  assert.equal(ctx.run.engine!.vars[64], 88, "the parked-room rewrite is live");

  // The committed patch is what the tape carries: replay applies the recorded
  // bytes verbatim — from the boot and from the last anchor alike.
  send({ type: "flush", id: 99 });
  const segment = collectSegments(h.control).at(-1)!;
  const liveDigest = historySyncDigest(ctx.run.engine!);
  for (const replayed of [
    replayHistorySegment(segment),
    replayHistorySegment(segment, { anchor: segment.anchors.length - 1 }),
  ]) {
    assert.equal(replayed.error, null);
    assert.equal(replayed.diverged, null);
    assert.equal(historySyncDigest(replayed.ctx.run.engine!), liveDigest);
  }
});

test("a template session — menu save, death box, death restore — replays to the same state", () => {
  // Genesis installs the harness template; the authored room only carries a
  // die verb. The recorded session saves through the real menu, dies,
  // restarts from the box, dies again and restores — every boundary the
  // tape carries.
  const session = createAgentSessionState();
  const dictionary = new Map<string, number>([["die", 100]]);
  installBaseTemplate(session);
  const container = session.container;
  container.putResource(
    "logic",
    1,
    assembleLogic(
      `if (isset(f5)) { assignn(v50, 1); load.pic(v50); draw.pic(v50); show.pic(); set.horizon(40); accept.input(); }
       if (said("die")) { call(255); }
       return;`,
      { dictionary, profile: session.profile },
    ).payload,
  );
  container.putResource("picture", 1, PICTURE_1);

  // 120 ms steps: at the template's Normal speed (v10 = 2, 50 ms increments)
  // every host poll fires a logic cycle.
  const h = historyHarness(
    container,
    { rngSeed: 0xbeef, words: [["die", 100]] },
    { stepMs: () => 120 },
  );
  const { ctx, send, tick } = h;
  tick(4);
  assert.equal(ctx.run.engine!.vars[0], 1, "the template booted into room 1");
  assert.match(ctx.run.engine!.textRow(0), /Score/, "the template status line is up");

  const seen = new Set<number>();
  const awaitOp = (op: string) => {
    for (let i = 0; i < 40; i++) {
      const req = h.control.find((m) => m.type === "hostRequest" && m.op === op && !seen.has(m.id));
      if (req && req.type === "hostRequest") {
        seen.add(req.id);
        return req;
      }
      tick(1);
    }
    return assert.fail(`host request ${op} never posted`);
  };
  const answer = (op: string, response: string) => {
    send({ type: "hostAnswer", generation: ctx.run.generation, id: awaitOp(op).id, response });
  };

  // File > Save through the real menu: ESC opens it with Save Game already
  // highlighted, ENTER runs save.game() through controller 201.
  send({ type: "key", code: 27 });
  tick(2);
  assert.equal(ctx.run.engine!.modalKind, "menu");
  send({ type: "key", code: 13 });
  tick(2);
  answer("saveList", "[]");
  send({ type: "key", code: 13 });
  answer("saveDescription", JSON.stringify({ value: "checkpoint" }));
  send({ type: "key", code: 13 });
  const write = awaitOp("saveWrite");
  const savedImage = String(write.context["image"]);
  send({ type: "hostAnswer", generation: ctx.run.generation, id: write.id, response: "true" });
  tick(3);
  assert.equal(ctx.run.engine!.modalKind, null, "the selector dismissed");

  // The native death window leaves immediate F9 restart and F7 restore active.
  send({ type: "input", text: "die" });
  tick(3);
  assert.equal(ctx.run.engine!.flags[202], 1, "the death ritual armed");
  assert.ok(ctx.run.engine!.modalOpen, "the native death window is visible");
  assert.equal(ctx.run.engine!.modalKind, null, "the window leaves input active");
  send({ type: "key", code: 0x4300 }); // F9
  tick(4);
  assert.equal(ctx.run.engine!.flags[202], 0, "restart left the death loop");
  assert.equal(ctx.run.engine!.vars[0], 1, "restart re-entered room 1");

  send({ type: "input", text: "die" });
  tick(3);
  assert.equal(ctx.run.engine!.flags[202], 1);
  send({ type: "key", code: 0x4100 }); // F7
  tick(2);
  answer("saveList", JSON.stringify([{ slot: 1, image: savedImage }]));
  send({ type: "key", code: 13 });
  answer("restore", savedImage);
  tick(4);
  assert.equal(ctx.run.engine!.flags[202], 0, "the restore left the death loop");
  assert.equal(ctx.run.engine!.vars[0], 1);

  send({ type: "flush", id: 99 });
  const segment = collectSegments(h.control).at(-1)!;
  const liveDigest = historySyncDigest(ctx.run.engine!);
  for (const replayed of [
    replayHistorySegment(segment),
    replayHistorySegment(segment, { anchor: segment.anchors.length - 1 }),
  ]) {
    assert.equal(replayed.error, null);
    assert.equal(replayed.diverged, null, "every recorded sync mark holds");
    assert.equal(historySyncDigest(replayed.ctx.run.engine!), liveDigest);
  }
});

test("recovery export includes queued and unacknowledged history without waiting for storage", () => {
  const h = queuedHistory();
  h.send({ type: "historyRecover", id: 900 });
  const result = h.control.find((m) => m.type === "historyRecovery");
  assert.ok(result && result.type === "historyRecovery");
  assert.ok(result.batches.length > HISTORY_INFLIGHT_MAX);
  assert.deepEqual(result.batches, [
    ...h.ctx.history.sent,
    ...h.ctx.history.queue.map((e) => e.batch),
  ]);
  assert.ok(result.boot?.image, "current progress is captured without a storage write");
  assert.ok(h.ctx.history.sent.length > 0, "export does not acknowledge or discard recovery bytes");
});

test("a refused Exit can resume recording while preserving the unacknowledged tail", () => {
  const h = historyHarness(historyGame(), undefined, { autoAck: false });
  h.send({ type: "debugWrite", id: 0, flags: [[200, 1]] });
  h.tick(8);
  h.send({ type: "pause", paused: true });
  const original = h.ctx.history.segment;
  h.send({ type: "historyEnd", id: 901 });
  assert.equal(
    h.control.some((m) => m.type === "historyEnded"),
    false,
  );
  const pending = [...h.ctx.history.sent];
  h.tick(2);
  assert.equal(h.ctx.history.segment, null, "paused Exit cannot reopen a segment before teardown");
  h.send({ type: "pause", paused: false });
  h.tick(2);
  assert.ok(h.ctx.history.segment);
  assert.notEqual(h.ctx.history.segment, original);
  assert.deepEqual(h.ctx.history.sent.slice(0, pending.length), pending);
  h.send({ type: "key", code: 65 });
  h.send({ type: "pause", paused: true });
  h.send({ type: "historyRecover", id: 902 });
  const recovery = h.control.find((m) => m.type === "historyRecovery");
  assert.ok(recovery?.type === "historyRecovery");
  assert.ok(
    recovery.batches.some(
      (batch) => batch.segment !== original && batch.events.some((e) => e.cause.kind === "key"),
    ),
  );
});

test("recording boots retain executable source and omit authoring documents after a large image", () => {
  const h = historyHarness(historyGame());
  h.ctx.boot.project = {
    documents: {
      format: "monotio.agi.project-workspace",
      version: 1,
      documents: [
        { key: "logic:1", content: { type: "text", text: "return; // Keep authored source" } },
        { key: "notes", content: { type: "text", text: "x".repeat(12 * 1024 * 1024) } },
      ],
    },
    documentId: "a".repeat(64),
  };
  h.ctx.fns.historyBoot({
    type: "boot",
    files: Object.fromEntries(h.ctx.run.engine!.containerFiles),
    words: [],
  });
  h.tick(1800);
  h.ctx.fns.historyFlush();
  const segments = collectSegments(h.control);
  assert.equal(segments.length, 2);
  assert.equal(segments[0]!.boot.project, undefined);
  const recorded = segments[1]!.boot.project;
  assert.ok(recorded);
  assert.deepEqual(readProjectWorkspace(recorded.documents), {
    "logic:1": "return; // Keep authored source",
  });
  for (const message of h.control) {
    if (message.type === "historyBatch")
      assert.ok(JSON.stringify(message.batch).length < 256 * 1024);
  }
});

test("an oversized boot is posted once and pauses recording across later boundaries", () => {
  const game = historyGame();
  const h = historyHarness(game, {
    files: { ...Object.fromEntries(game.files), LARGE: new Uint8Array(7 * 1024 * 1024) },
  });
  h.tick(1800);
  h.ctx.fns.historyResume();
  h.tick(20);
  assert.equal(collectSegments(h.control).length, 1);
  assert.equal(h.ctx.history.segment, null);
  assert.equal(h.ctx.history.resumePending, false);
  assert.ok(h.presentation.some((m) => m.type === "status" && m.text.includes("Recording paused")));
});

test("tracing a 1024-square attachment never copies its pixels into recording batches", () => {
  const rgba = new Uint8Array(1024 * 1024 * 4).fill(255);
  const image = {
    title: "Large trace",
    mime: "image/png",
    encoded: encodePngRgba(1024, 1024, rgba),
    rgba,
    width: 1024,
    height: 1024,
  };
  const documents = {
    ...Object.fromEntries(
      traceImageChanges({}, "picture:1", image).map((c) => [c.key, c.content!]),
    ),
    words: "[]",
    inventory: '[{"name":"key","startingRoom":1}]',
    bindings: "{}",
    notes: "Authoring notes",
  };
  const h = historyHarness(historyGame());
  h.ctx.fns.historyRecord({
    kind: "projectImage",
    documents: writeProjectWorkspace(documents),
    documentId: projectDocumentId(documents, sha256Hex),
    files: Object.fromEntries(
      [...h.ctx.run.engine!.containerFiles].map(([key, bytes]) => [
        key,
        Buffer.from(bytes).toString("base64"),
      ]),
    ),
    nativeChanged: false,
  });
  h.tick(1800);
  h.ctx.fns.historyFlush();
  assert.equal(collectSegments(h.control).length, 1);
  for (const message of h.control)
    if (message.type === "historyBatch") {
      assert.ok(JSON.stringify(message.batch).length < 256 * 1024);
      for (const event of message.batch.events)
        if (event.cause.kind === "projectImage")
          assert.deepEqual(
            event.cause.documents.documents.map((document) => document.key),
            ["bindings", "inventory", "words"],
          );
    }
});

test("fallback session identities retain the full clock and a distinct counter", (t) => {
  const timestamp = 2 ** 40 - 1;
  t.mock.method(Date, "now", () => timestamp);
  const real = globalThis.crypto;
  Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true });
  try {
    const sessions = Array.from({ length: 16 }, () => {
      const h = historyHarness(historyGame(), { rngSeed: 1 });
      h.tick(2);
      return h.ctx.history.session;
    });
    assert.ok(
      sessions.every((session) => Number.parseInt(session.slice(1), 36) >= timestamp * 0x10000),
    );
    assert.equal(
      new Set(sessions).size,
      sessions.length,
      "each worker has a distinct session in the same millisecond",
    );
  } finally {
    Object.defineProperty(globalThis, "crypto", { value: real, configurable: true });
  }
});

function queuedHistory() {
  const h = historyHarness(historyGame(), undefined, { autoAck: false });
  h.send({ type: "debugWrite", id: 0, flags: [[200, 1]] });
  h.tick(8);
  for (let i = 0; i < 8; i++) {
    h.tick(2);
    h.send({ type: "pause", paused: true });
    h.send({ type: "pause", paused: false });
  }
  assert.ok(h.ctx.history.queue.length > 0);
  return h;
}

test("Project file keeps every outstanding history batch when the interpreter changed", () => {
  const h = queuedHistory();
  enterCreateRun(h.ctx);
  const progress = h.ctx.run.progress;
  assert.ok(progress.mode === "create" && progress.returnPoint.image);
  progress.returnPoint.profile = "2.917";
  const expected = structuredClone([
    ...h.ctx.history.sent,
    ...h.ctx.history.queue.map((e) => e.batch),
  ]);
  assert.ok(h.ctx.history.sent.length && h.ctx.history.queue.length);
  h.send({ type: "historyRecover", id: 905 });
  const result = h.control.findLast((m) => m.type === "historyRecovery");
  assert.ok(result);
  assert.deepEqual(result.batches, expected);
  assert.deepEqual([...h.ctx.history.sent, ...h.ctx.history.queue.map((e) => e.batch)], expected);
  assert.equal(!!result.boot, false);
});
