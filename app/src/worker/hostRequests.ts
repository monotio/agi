/**
 * The host-request suspension protocol: a request posts as an ordinary
 * worker message while the interpreter parks on the thrown HostWait; the
 * matching hostAnswer message delivers the response and resumes the pass.
 * Pure functions of the worker context — importable under Node.
 */
import { saveCandidatePrefix } from "../../../src/runtime/persistence.ts";
import { Engine, HostWait } from "../../../src/runtime/engine.ts";
import { prepareRoomPatch } from "../../../src/agent/roomPatch.ts";
import { buildWordsTok, parseWordsTok } from "../../../src/logic/words.ts";
import { openContainer } from "../../../src/container/container.ts";
import { configureSessionTiming } from "./session.ts";
import { base64ToBytes, bytesToBase64 } from "../../../src/crypto.ts";
import type { HistoryCommittedPatch } from "../../../src/agent/history.ts";
import type { HostRequestOp } from "./workerProtocol.ts";
import type {
  PreviewUpdateCandidate,
  PreviewUpdatePlan,
  PreviewUpdateResult,
} from "../../../src/runtime/previewAdmission.ts";
import type { Inbound, WorkerContext } from "./context.ts";
import type { RoomLaunchRequest } from "./roomLaunch.ts";

/** The screen edge the hero touches (v2). */
const V_EDGE = 2;

/** Timeline policy is explicit for every admitted room entry. */
export function commitRoomReentry(
  ctx: WorkerContext,
  engine: Engine,
  plan: PreviewUpdatePlan,
  segment: "continue" | "resume",
  beforeEntry?: () => void,
): PreviewUpdateResult {
  return engine.commitRoomReentry(plan, () => {
    beginRoomReentry(ctx);
    if (segment === "resume") ctx.fns.historyEnd("resume");
    ctx.fns.setKeyWaiting(false);
    ctx.fns.abandonHostRequest();
    beforeEntry?.();
    ctx.fns.markReenter();
  });
}

/**
 * An Update that restarts a room with the game's own state needs no new timeline segment: the
 * changed image and the room entry are two events it can replay. Anything they cannot tell starts
 * a segment of its own: chosen flags or items, an attached debugger, a test recording, the edge the
 * hero stands at, a game that stopped on an error, and an image that does not go in where the game
 * stands.
 */
export function restartInSegment(
  ctx: WorkerContext,
  engine: Engine,
  launch: RoomLaunchRequest,
  image: PreviewUpdateCandidate & { files: ReadonlyMap<string, Uint8Array> },
): { room: number; plan: PreviewUpdatePlan } | null {
  const { room } = launch;
  if (launch.state || launch.beginning || launch.fromMyGame || launch.debug) return null;
  if (!ctx.run.owner.active || ctx.run.debugger.epoch || ctx.run.recording.recording) return null;
  if (engine.vars[V_EDGE] !== 0 || ctx.run.cycle.stopped !== null) return null;
  const files = openContainer(image.files, { profile: engine.profile });
  if (!Number.isInteger(room) || files.getResource("logic", room) === null) return null;
  const plan = engine.preparePreviewUpdate(image, { refit: true });
  return engine.previewGoesInNow(plan) ? { room, plan } : null;
}

function beginRoomReentry(ctx: WorkerContext): void {
  // A test recording cannot replay the changed resources or the fresh entry.
  const recording = ctx.run.recording.recording;
  if (recording && recording.tainted === null)
    recording.tainted = "Game resources changed during recording.";
}

/** The outcome an accepted host answer produced — what history records. */
export interface HostAnswerOutcome {
  room?: number;
  prepared?: boolean;
  patch?: HistoryCommittedPatch;
  /** A restore answer applied a new image — the run's identity changed. */
  restored?: boolean;
}

export function createHostRequests(ctx: WorkerContext) {
  /**
   * Post a host-service request as an ordinary worker message and suspend the
   * interpreter pass that asked for it. runLogicStack parks the logic stack on
   * the thrown HostWait; the { type: "hostAnswer" } reply delivers the response
   * and resumes the parked pass — so the host keeps inspecting, saving and
   * editing while the game waits.
   */
  function postHostRequest(op: HostRequestOp, context: Record<string, unknown>): never {
    if (ctx.run.recording.recording && !["getstring", "getnum"].includes(op))
      ctx.run.recording.recording.tainted = `The recording used unsupported host service ${op}.`;
    ctx.fns.advanceSoundClock();
    // The interpreter is about to suspend: ship the frame that shows the
    // prompt (or the selector) the request belongs to.
    ctx.fns.postFrame();
    const generation = ctx.run.generation;
    const id = ++ctx.run.hostRequests.hostRequestSerial;
    const authoring = op === "room";
    ctx.run.hostRequests.hostRequestOutstanding = { generation, id, op, authoring };
    if (
      ctx.run.progress.mode === "create" &&
      !ctx.replay.historyReplay &&
      ["saveList", "saveWrite", "restore"].includes(op)
    ) {
      const run = ctx.run;
      run.hostRequests.scratchTimer = (ctx.ports.schedule ?? setTimeout)(() => {
        run.hostRequests.scratchTimer = null;
        if (
          ctx.run !== run ||
          run.progress.mode !== "create" ||
          run.hostRequests.hostRequestOutstanding?.id !== id
        )
          return;
        const slot = Number(context["slot"] ?? 1);
        let response = "";
        if (op === "saveList")
          response = JSON.stringify(
            Object.entries(run.scratchSlots).map(([slot, save]) => ({
              slot: Number(slot),
              image: bytesToBase64(saveCandidatePrefix(base64ToBytes(save.image))),
            })),
          );
        if (op === "saveWrite") {
          if (
            Number.isInteger(slot) &&
            slot >= 1 &&
            slot <= 12 &&
            typeof context["image"] === "string"
          ) {
            run.scratchSlots[String(slot)] = {
              image: context["image"],
              amigaRegion: context["amigaRegion"] === "pal" ? "pal" : "ntsc",
            };
            response = "true";
          } else response = "false";
        }
        if (op === "restore") {
          const saved = run.scratchSlots[String(slot)];
          response = saved ? JSON.stringify(saved) : "";
        }
        ctx.fns.onHostAnswer({ type: "hostAnswer", generation, id, response });
      }, 0);
    } else
      ctx.ports.control({
        type: "hostRequest",
        generation,
        id,
        op,
        context:
          op === "saveWrite" && ctx.run.owner.generation > 0
            ? { ...context, writerGeneration: ctx.run.owner.generation }
            : context,
      });
    if (ctx.replay.replay && ["getnum", "getstring", "saveDescription"].includes(op)) {
      ctx.fns.postReplay(op);
    }
    if (authoring) ctx.ports.presentation({ type: "soundPaused", paused: true });
    throw new HostWait();
  }

  /** The request finished or was abandoned: release the authoring pause. */
  function settleHostRequest(outstanding: { op: string; authoring: boolean }): void {
    if (!outstanding.authoring) return;
    ctx.run.clocks.cycle.reset(
      ctx.replay.replay ? (ctx.replay.replay.tick * 1000) / 60 : ctx.ports.now(),
    );
    ctx.ports.presentation({ type: "soundPaused", paused: false });
  }

  /**
   * Drop the in-flight host request and tell the main thread to resolve the
   * UI it opened — a superseded request's late answer is dropped by the identity
   * check in the hostAnswer handler.
   */
  function abandonHostRequest(): void {
    const outstanding = ctx.run.hostRequests.hostRequestOutstanding;
    if (ctx.run.hostRequests.scratchTimer !== null) {
      if (ctx.ports.cancelSchedule) ctx.ports.cancelSchedule(ctx.run.hostRequests.scratchTimer);
      else clearTimeout(ctx.run.hostRequests.scratchTimer as ReturnType<typeof setTimeout>);
      ctx.run.hostRequests.scratchTimer = null;
    }
    if (outstanding === null) return;
    ctx.run.hostRequests.hostRequestOutstanding = null;
    settleHostRequest(outstanding);
    // An abandoned suspended re-enter can never land its transition.
    ctx.run.journal.pendingCause = null;
    ctx.ports.control({
      type: "interactionCancelled",
      generation: outstanding.generation,
      id: outstanding.id,
      op: outstanding.op,
    });
  }

  /**
   * Apply the file-level half of a room patch — resource payloads plus the
   * auxiliary WORDS.TOK / OBJECT / TESTS.JSON — and keep the live dictionary
   * in step. Live authoring compiles the answer into this shape; a history
   * replay applies the recorded bytes directly.
   */
  function applyRoomPatchFiles(patch: {
    resources: { kind: "logic" | "picture" | "view" | "sound"; num: number; payload: Uint8Array }[];
    words?: Uint8Array;
    objects?: Uint8Array;
    tests?: Uint8Array;
  }): void {
    ctx.run.engine!.patchResources(patch.resources);
    if (patch.words) {
      const entries = parseWordsTok(patch.words);
      ctx.boot.liveDictionary.clear();
      for (const { word, id } of entries) ctx.boot.liveDictionary.set(word, id);
      ctx.boot.authoredWords = patch.words;
    }
    ctx.run.engine!.patchAuxiliaryFiles({
      ...(patch.words ? { words: patch.words } : {}),
      ...(patch.objects ? { objects: patch.objects } : {}),
      ...(patch.tests ? { tests: patch.tests } : {}),
    });
  }

  function decodeCommittedPatch(patch: HistoryCommittedPatch): {
    resources: { kind: "logic" | "picture" | "view" | "sound"; num: number; payload: Uint8Array }[];
    words?: Uint8Array;
    objects?: Uint8Array;
    tests?: Uint8Array;
  } {
    return {
      resources: patch.resources.map((r) => ({
        kind: r.kind,
        num: r.num,
        payload: base64ToBytes(r.data),
      })),
      ...(patch.words !== undefined ? { words: base64ToBytes(patch.words) } : {}),
      ...(patch.object !== undefined ? { objects: base64ToBytes(patch.object) } : {}),
      ...(patch.tests !== undefined ? { tests: base64ToBytes(patch.tests) } : {}),
    };
  }

  /**
   * Hand a host answer to the suspended interaction it resolves. `committed`
   * is the history replay path: the recorded patch bytes apply verbatim
   * instead of compiling the response again.
   */
  function deliverHostResponse(
    op: string,
    response: string,
    committed?: HistoryCommittedPatch | null,
  ): HostAnswerOutcome | undefined {
    if (!ctx.run.engine) return undefined;
    switch (op) {
      case "getnum": {
        const n = Number.parseInt(response, 10);
        const value = Number.isFinite(n) ? n : 0;
        ctx.run.recording.recording?.tape.host(["number", value]);
        ctx.run.engine.deliverHostAnswer(value);
        return;
      }
      case "getstring": {
        ctx.run.recording.recording?.tape.host(["string", response]);
        ctx.run.engine.deliverHostAnswer(response);
        return;
      }
      case "saveList": {
        // Anything unparseable ("storage-error", an empty cancel) is a failed
        // listing; the selector shows its own failure screen for null.
        let slots: { slot: number; bytes: Uint8Array }[] | null;
        try {
          const parsed = JSON.parse(response) as { slot: number; image: string }[];
          slots = parsed.map(({ slot, image }) => ({ slot, bytes: base64ToBytes(image) }));
        } catch {
          slots = null;
        }
        ctx.run.engine.deliverHostAnswer(slots);
        return;
      }
      case "saveDescription": {
        // A cancelled prompt resolves ""; the empty answer cancels the dialog.
        let value: string | null;
        try {
          value = (JSON.parse(response) as { value: string | null }).value;
        } catch {
          value = null;
        }
        ctx.run.engine.deliverHostAnswer(value);
        return;
      }
      case "saveWrite":
        ctx.run.engine.deliverHostAnswer(response === "true");
        return;
      case "restore": {
        let bytes: Uint8Array | null = null;
        if (response) {
          try {
            const parsed: unknown = response.startsWith("{") ? JSON.parse(response) : null;
            const region =
              parsed !== null && typeof parsed === "object" && "amigaRegion" in parsed
                ? parsed.amigaRegion
                : "ntsc";
            if (region !== "ntsc" && region !== "pal") throw new Error("Invalid saved region.");
            const image =
              parsed !== null && typeof parsed === "object" && "image" in parsed
                ? parsed.image
                : response;
            if (typeof image !== "string") throw new Error("Invalid saved image.");
            bytes = base64ToBytes(image);
            // Validate on disposable state before session timing changes.
            const candidate = new Engine(
              openContainer(ctx.run.engine.containerFiles, { profile: ctx.run.engine.profile }),
              {
                print() {},
                displayAt() {},
                statusLine() {},
                takeInputLine: () => null,
                takeKeys: () => [],
              },
              undefined,
              {
                profile: ctx.run.engine.profile,
                pcDisplay: ctx.run.engine.pcDisplay,
                adoptDeclaredScriptSize: ctx.run.engine.adoptsDeclaredScriptSize,
                replayBehavior: ctx.run.engine.replayBehavior,
                legacyRoomMemory: ctx.run.engine.legacyRoomMemory,
              },
            );
            try {
              candidate.restoreImage(bytes);
              ctx.run.engine.amigaRegion = region;
            } catch {
              // The original restore path reports invalid native images.
            }
          } catch {
            bytes = null;
          }
        }
        if (bytes && ctx.run.recording.recording) {
          // A restore replaces the interpreter state mid-recording; the captured
          // steps no longer describe the live game.
          ctx.run.recording.recording.tainted = "the game was restored mid-recording";
        }
        if (bytes) ctx.fns.markRestore();
        ctx.run.engine.deliverHostAnswer(bytes);
        if (bytes) ctx.fns.noteTransition();
        return bytes !== null ? { restored: true } : undefined;
      }
      case "room": {
        // Apply the authored patch the agent produced, then deliver the outcome.
        const request = ctx.run.engine.hostInteraction;
        const room = request?.kind === "room" ? request.room : -1;
        let prepared = false;
        let patch: HistoryCommittedPatch | undefined;
        if (room >= 0) {
          try {
            if (committed === null) {
              // History replay of a declined room: the tape carries no
              // patch — the refusal is the answer, nothing to compile.
              ctx.run.engine.deliverHostAnswer(false);
              return { room, prepared: false };
            }
            if (committed !== undefined) {
              // History replay: the recorded patch bytes are the answer.
              applyRoomPatchFiles(decodeCommittedPatch(committed));
              patch = committed;
            } else {
              const container = openContainer(ctx.run.engine.containerFiles, {
                profile: ctx.run.engine.profile,
              });
              const compiled = prepareRoomPatch(
                container,
                room,
                response,
                ctx.boot.liveDictionary,
                ctx.run.engine.profile,
              );
              const words =
                compiled.words && buildWordsTok(compiled.words.map(([word, id]) => ({ word, id })));
              applyRoomPatchFiles({
                resources: compiled.resources,
                ...(words ? { words } : {}),
                ...(compiled.objects ? { objects: compiled.objects } : {}),
                ...(compiled.tests ? { tests: compiled.tests } : {}),
              });
              patch = {
                resources: compiled.resources.map((resource) => ({
                  kind: resource.kind,
                  num: resource.num,
                  data: bytesToBase64(resource.payload),
                })),
                ...(words ? { words: bytesToBase64(words) } : {}),
                ...(compiled.objects ? { object: bytesToBase64(compiled.objects) } : {}),
                ...(compiled.tests ? { tests: bytesToBase64(compiled.tests) } : {}),
              };
            }
            prepared = true;
          } catch (error) {
            ctx.ports.presentation({
              type: "log",
              text: `Room ${room} authoring failed: ${String(error)}`,
            });
          }
        }
        ctx.run.engine.deliverHostAnswer(prepared);
        return { room, prepared, ...(patch !== undefined ? { patch } : {}) };
      }
    }
    return undefined;
  }

  /**
   * `committed` is the history replay path: the answer event's recorded patch
   * applies verbatim instead of recompiling the response — `null` marks a
   * recorded decline, which delivers the refusal without compiling at all.
   */
  function onHostAnswer(
    msg: Inbound<"hostAnswer">,
    committed?: HistoryCommittedPatch | null,
  ): void {
    // The replayable serial can recur after adoption. Only this run's
    // generation and request serial together identify the live interaction.
    const generation = msg.generation;
    const id = Number(msg.id);
    const outstanding = ctx.run.hostRequests.hostRequestOutstanding;
    if (
      !ctx.run.engine ||
      outstanding === null ||
      generation !== ctx.run.generation ||
      outstanding.generation !== generation ||
      outstanding.id !== id
    )
      return;
    if (!ctx.run.owner.active) {
      if (
        !ctx.run.owner.answers.some(
          (answer) => answer.generation === generation && answer.id === id,
        )
      )
        ctx.run.owner.answers.push({ generation, id, response: String(msg.response ?? "") });
      return;
    }
    // While the debugger holds the stop latch the answer is raw queued data:
    // no room patch, auxiliary file, history record or host continuation may
    // apply until the latch and every relevant hold release — the answer then
    // delivers exactly once, in order. Identity was already validated above;
    // late or duplicate answers never requeue.
    if (ctx.fns.debugStoppedHeld()) {
      const d = ctx.run.debugger;
      if (!d.queuedAnswers.some((answer) => answer.generation === generation && answer.id === id)) {
        d.queuedAnswers.push({
          generation,
          id,
          op: outstanding.op,
          response: String(msg.response ?? ""),
        });
        ctx.ports.control({
          type: "debugAnswerReady",
          epoch: d.epoch,
          stopId: d.stopId ?? 0,
          id,
          op: outstanding.op,
        });
      }
      return;
    }
    ctx.run.hostRequests.hostRequestOutstanding = null;
    settleHostRequest(outstanding);
    let outcome: HostAnswerOutcome | undefined;
    try {
      outcome = deliverHostResponse(outstanding.op, String(msg.response ?? ""), committed);
    } catch (wait) {
      if (!(wait instanceof HostWait)) throw wait;
    }
    // The accepted answer is a recorded boundary — captured before the
    // resumed pass runs, so replay delivers it at the identical position.
    if (outcome !== undefined)
      ctx.fns.historyRecord({
        kind: "answer",
        op: outstanding.op,
        request: id,
        // A room answer's raw response is the agent's compiled source; the
        // committed patch bytes are the replayable content.
        response: outcome.room !== undefined ? "" : String(msg.response ?? ""),
        ...(outcome.room !== undefined ? { room: outcome.room } : {}),
        ...(outcome.prepared !== undefined ? { prepared: outcome.prepared } : {}),
        ...(outcome.patch !== undefined ? { patch: outcome.patch } : {}),
      });
    else
      ctx.fns.historyRecord({
        kind: "answer",
        op: outstanding.op,
        request: id,
        response: String(msg.response ?? ""),
      });
    // Apply the landed answer at this boundary rather than the next timer
    // pass: a message posted after the answer — a state query, the key's
    // own echo — observes the resumed state. A re-suspension (the
    // selector's next need) posts its request inside this tick.
    if (ctx.run.engine.hostInteractionReady) ctx.fns.tickEngine();
    if (outcome?.restored === true) configureSessionTiming(ctx);
    // A restore's new image or a room patch's new bytes replace the run the
    // debug session pinned — rebind identity before another answer drains.
    if (outcome?.restored === true || outcome?.patch !== undefined) ctx.fns.debugSessionReplaced();
    // A transition resumed by this answer lands here, not in finishCycle.
    ctx.fns.noteTransition();
    // The runner holds the blocked observation postReplay(op) sent when
    // the request fired; the resumed state is its unblocked follow-up.
    // A seek needs only its revision and blocking flag, not the full state.
    if (ctx.replay.replay && !ctx.run.engine.awaitingHostAnswer)
      ctx.fns.postReplay(null, !ctx.replay.isSeeking);
  }

  /**
   * Enter a room again, or another one. The entry's first pass draws the room: `atOnce` runs it
   * as a poll the timeline records, so nobody sees, keeps or marks the screen before under the
   * new room's name.
   */
  function onReenter(msg: Inbound<"reenter">, atOnce = false): void {
    if (!ctx.run.engine || !ctx.run.owner.active) return;
    const room = typeof msg.room === "number" ? msg.room : ctx.run.engine.vars[0]!;
    if (
      !Number.isInteger(room) ||
      room < 0 ||
      room > 255 ||
      (!ctx.boot.authorRooms &&
        !openContainer(ctx.run.engine.containerFiles, {
          profile: ctx.run.engine.profile,
        }).getResource("logic", room))
    )
      throw new Error(`Room ${room} needs a LOGIC to enter.`);
    ctx.fns.debugBeforeReplace();
    beginRoomReentry(ctx);
    // A suspended interaction is abandoned: its parked continuation is
    // meaningless once the room's resources change under it, and the
    // request still in flight resolves into a dropped answer.
    if (ctx.run.engine.hostInteractionPending) {
      ctx.run.engine.abortInteraction();
      ctx.fns.setKeyWaiting(false);
      abandonHostRequest();
    }
    // Live patch landed: re-enter the room so the new resources take effect.
    // An open message window blocks the cycle, and bytecode can never issue
    // new.room while one is up, so the harness acknowledges them first —
    // otherwise the re-entered room would sit behind an invisible window.
    for (let guard = 0; ctx.run.engine.modalKind !== null && guard < 16; guard++)
      ctx.run.engine.ackPrint();
    ctx.fns.markReenter();
    try {
      ctx.run.engine.reenterRoom(typeof msg.room === "number" ? msg.room : undefined);
    } catch (wait) {
      if (!(wait instanceof HostWait)) {
        // A declined re-enter never transitions; disarm so the next real
        // transition is not mislabeled — and the tape never saw it: the
        // reenter is recorded only once the room accepts it.
        ctx.run.journal.pendingCause = null;
        throw wait;
      }
      // Room authoring suspended the transition: the hostAnswer message
      // delivers it and the timer's tick completes it, then reports.
      ctx.fns.historyRecord({
        kind: "reenter",
        ...(typeof msg.room === "number" ? { room: msg.room } : {}),
      });
      ctx.run.hostRequests.pendingReenter = true;
      ctx.fns.debugSessionReplaced();
      ctx.fns.postFrame(true);
      return;
    }
    ctx.fns.historyRecord({
      kind: "reenter",
      ...(typeof msg.room === "number" ? { room: msg.room } : {}),
    });
    ctx.fns.debugSessionReplaced();
    if (atOnce) ctx.fns.poll(true);
    // A room that stopped in that pass was never entered, as when the hero walks there.
    if (ctx.run.cycle.stopped === null) ctx.fns.noteTransition();
    ctx.fns.postFrame(true);
  }

  return {
    postHostRequest,
    settleHostRequest,
    abandonHostRequest,
    deliverHostResponse,
    onHostAnswer,
    onReenter,
  };
}
