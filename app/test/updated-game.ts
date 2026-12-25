/** A small game open in Create that takes Updates, for tests of the timeline. */
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { createWorkerContext, type WorkerContext } from "../src/worker/context.ts";
import { createEngineHost } from "../src/worker/host.ts";
import { createDebugController } from "../src/worker/debugController.ts";
import { installDebugController } from "../src/worker/debugLoader.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { projectAdmissionIdentity } from "../src/worker/projectAdmission.ts";
import { decodeTextRows } from "../src/project/gameTypes.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { projectDocumentId } from "../../src/authoring/projectContent.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { createContainer } from "../../src/container/container.ts";
import { sha256Hex } from "../../src/crypto.ts";
import {
  validateHistoryRecording,
  type HistoryRecording,
  type HistorySegment,
} from "../../src/agent/history.ts";
import { testProjectId, testRevision } from "./identity.ts";
import { collectSegments } from "./worker-ctx.ts";
import type { RoomLaunchRequest } from "../src/worker/roomLaunch.ts";
import type {
  WorkerControl,
  WorkerInbound,
  WorkerPresentation,
} from "../src/worker/workerProtocol.ts";

const GLOBAL = `if (v0 == 0) { new.room(1); }
call.v(v0);
if (said("look")) { print("Old words"); }
if (isset(f90)) { reset(f90); stuck: goto stuck; }
if (isset(f91)) { reset(f91); new.room(9); }
return;`;
// A room draws its picture, plays a sound that sets f60 when it ends, and rolls v84 once on entry
// and v85 every cycle.
const ROOM = (visit: number) => `if (isset(f5)) {
  increment(v83);
  assignn(v81, ${visit});
  random(1, 200, v84);
  load.pic(v0);
  draw.pic(v0);
  show.pic();
  load.sound(1);
  sound(1, f60);
  accept.input();
}
random(1, 200, v85);
return;`;
export const DOCUMENTS: Readonly<Record<string, string>> = {
  "logic:0": GLOBAL,
  "logic:1": ROOM(1),
  "logic:2": ROOM(1),
  "picture:1": "vis 1\nfill 1,1\nend\n",
  "picture:2": "vis 2\nfill 1,1\nend\n",
  "sound:1": JSON.stringify([{ notes: [{ duration: 900, freqDivisor: 226, attenuation: 0 }] }]),
  words: '[["look",10]]',
  inventory: '[{"name":"key","startingRoom":1},{"name":"coin","startingRoom":2}]',
  world: "{}",
};
export const NEW_PICTURE = { ...DOCUMENTS, "picture:1": "vis 4\nfill 1,1\nend\n" };
export const NEW_ROOM = { ...NEW_PICTURE, "logic:1": ROOM(2) };

type Profile = "2.936" | "3.002.149";

/** An empty version 3 game: one combined directory, and volumes with the game's prefix. */
function combinedFiles(): Record<string, Uint8Array> {
  const directory = new Uint8Array(8 + 4 * 768).fill(0xff);
  for (let i = 0; i < 4; i++) new DataView(directory.buffer).setUint16(i * 2, 8 + i * 768, true);
  return { GAMEDIR: directory, "GAMEVOL.0": new Uint8Array(0) };
}

export function compile(documents: Readonly<Record<string, string>>, profile: Profile = "2.936") {
  const compiled = compileProjectDocuments({
    files: profile === "2.936" ? Object.fromEntries(createContainer().files) : combinedFiles(),
    documents,
    profileId: profile,
  });
  const sources = Object.fromEntries(
    Object.entries(documents)
      .filter(([key]) => key.startsWith("logic:"))
      .map(([key, text]) => [key.slice(6), text]),
  );
  return {
    files: Object.fromEntries(compiled.files()),
    profile,
    sources,
    sourceBindings: {},
    buildId: compiled.build.identity.buildId,
    revision: compiled.build.identity.revision,
    origins: [],
    documents: writeProjectWorkspace(compiled.documents()),
    documentId: projectDocumentId(compiled.documents(), sha256Hex),
  };
}

/** The game open in Create, a while into room 1. */
export async function create(
  t: Pick<TestContext, "after">,
  {
    authorRooms = false,
    profile = "2.936",
    documents = DOCUMENTS,
  }: {
    authorRooms?: boolean;
    profile?: Profile;
    documents?: Readonly<Record<string, string>>;
  } = {},
) {
  const control: WorkerControl[] = [];
  /** Everything the page heard, in its order. */
  const heard: (WorkerControl | WorkerPresentation)[] = [];
  let now = 0;
  const ctx = createWorkerContext({
    control: (message) => {
      control.push(message);
      heard.push(message);
      if (message.type === "historyBatch")
        onWorkerMessage(ctx, {
          type: "historyAck",
          epoch: message.epoch,
          batch: message.batch.batch,
        });
    },
    presentation: (message) => heard.push(message),
    now: () => now,
    seedWord: () => 4711,
  });
  installDebugController(ctx, createDebugController(ctx));
  ctx.host = createEngineHost(ctx);
  t.after(() => ctx.fns.stopTimers());
  const send = (message: WorkerInbound) => onWorkerMessage(ctx, message);
  const first = compile(documents, profile);
  send({
    type: "boot",
    files: first.files,
    words: [["look", 10]],
    profile,
    projectMode: "create",
    projectDocuments: first.documents,
    authorRooms,
  });
  await ctx.projectLoader.loading;
  ctx.fns.stopTimers();
  const tick = (polls = 1) => {
    for (let i = 0; i < polls; i++) {
      now += 50;
      ctx.fns.hostTick();
    }
  };
  tick(40);
  assert.equal(ctx.run.engine!.vars[0], 1);
  let id = 100;
  const update = (
    documents: Readonly<Record<string, string>>,
    launch?: RoomLaunchRequest,
    mode: "reenter" | "keep" | "ordinary" = launch ? "reenter" : "keep",
  ) => {
    const lane = ctx.run.projectAdmission!;
    send({
      type: "previewUpdate",
      id: ++id,
      runToken: lane.runToken,
      expected: projectAdmissionIdentity(ctx, lane)!,
      candidate: compile(documents, profile),
      ...(mode === "ordinary" ? {} : { mode }),
      ...(launch ? { launch } : {}),
    });
    ctx.fns.stopTimers();
    const result = control.findLast((message) => message.type === "previewUpdateResult");
    assert.ok(result?.type === "previewUpdateResult");
    assert.equal(result.status, "committed", result.reason);
  };
  const cycles = (count: number) => {
    const end = ctx.run.cycle.cycleCount + count;
    for (let polls = 0; ctx.run.cycle.cycleCount < end && polls < 500; polls++) tick();
  };
  const segments = () => {
    ctx.fns.historyFlush();
    return collectSegments(control);
  };
  return { ctx, control, heard, send, tick, update, cycles, segments };
}

/** The room of the game's own state, as Update and restart asks for it. */
export const restart = (room = 1): RoomLaunchRequest => ({
  room,
  beginning: false,
  fromMyGame: false,
});

/** Everything a player could tell two games apart by; the count of taken changes is not part of it. */
export function game(ctx: WorkerContext) {
  const engine = ctx.run.engine!;
  const { text, visual } = engine.getPresentation();
  return {
    vars: [...engine.vars],
    flags: [...engine.flags],
    random: ctx.run.rng,
    sound: engine.captureReplayState(true).sound,
    window: engine.modalKind,
    text: decodeTextRows(text),
    screen: visual.slice(),
    priority: engine.getPictureSurface().priority.slice(),
    state: { ...engine.readState(), patchGeneration: 0 },
  };
}
export const picture = (ctx: WorkerContext) => ctx.run.engine!.getPictureSurface().visual[161];
export const image = (ctx: WorkerContext) => ctx.run.engine!.recordingImage();

/** The timeline as a browser reads it back from storage. */
export const stored = (segments: HistorySegment[]): HistoryRecording =>
  validateHistoryRecording(
    JSON.parse(
      JSON.stringify({
        version: 3,
        identity: { project: testProjectId("update"), revision: testRevision("update") },
        profile: "2.936",
        resourceSet: segments[0]!.boot.resourceSet,
        startedAt: 0,
        segments,
      } satisfies HistoryRecording),
    ),
  );
