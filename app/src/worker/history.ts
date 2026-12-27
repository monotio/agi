/**
 * Always-on history recording — the one intake. Every accepted live
 * boundary — input, host answers, patches, pauses — lands in the open
 * batch; batches post to the host under bounded in-flight credit and the
 * host persists them, then acks. Anchors — taken on the autosave cadence,
 * at every room entry and on flush — carry a full resume point, so a
 * segment replays offline from its boot or from any anchor.
 *
 * Live randomness runs the interpreter's 16-bit RNG (docs/fidelity.md,
 * "Original RNG") — the state word rides the segment's boot and anchors,
 * and every zero-state clock read lands on the tape as a `reseed` event —
 * so the recorded event stream reproduces identically offline. A segment
 * ends explicitly — boot,
 * walkthrough, quit, eject or budget — and a live session that outlives its
 * segment continues under a new one whose boot snapshots the current state.
 *
 * The stored game-test session rides this stream: its player-action list is
 * a view of the recorded causes (`recordedEventFromCause`), so a recording
 * and the tape can never disagree about what the player did.
 *
 * Pure functions of the worker context — importable under Node.
 */
import {
  readProjectWorkspace,
  writeProjectWorkspace,
} from "../../../src/authoring/projectWorkspace.ts";
import { projectDocumentId } from "../../../src/authoring/projectContent.ts";
import { readProjectDocumentKey } from "../../../src/authoring/projectDocumentKey.ts";
import { sha256Hex } from "../../../src/crypto.ts";
import { bytesToBase64 } from "../project/bytes.ts";
import { openRecordedImage, type RecordedImage } from "./recordedImage.ts";
import { OperationRecorder } from "../../../src/agent/recordedReplay.ts";
import { recordedEventFromCause } from "../authoring/gameRecording.ts";
import {
  HISTORY_BYTE_LIMIT,
  HISTORY_EVENT_LIMIT,
  HISTORY_INFLIGHT_MAX,
  HISTORY_SEGMENT_BYTE_LIMIT,
  HISTORY_SEGMENT_EVENT_LIMIT,
  computeSyncMark,
  stampAnchor,
  stampBoot,
  type HistoryAnchor,
  type HistoryBatch,
  type HistoryBoot,
  type HistoryEndReason,
  type HistoryEventCause,
} from "../../../src/agent/history.ts";
import { resourceSetHint } from "../../../src/agent/authoringState.ts";
import type { EdgeSide } from "../../../src/agent/roomMap.ts";
import type { BootMessage } from "./workerProtocol.ts";
import type { Inbound, WorkerContext } from "./context.ts";

/** One cheap divergence check per second of logic time, plus at every anchor. */
const SYNC_CYCLE_INTERVAL = 20;
/** Close the accumulating batch before a single post grows unwieldy. */
const BATCH_EVENT_MAX = 256;
const BATCH_BYTE_MAX = 256 * 1024;
/** Resend backoff for un-acked batches: starts short, doubles to a minute. */
const RESEND_MS = 4_000;
const RESEND_MAX_MS = 60_000;

/**
 * Clock/counter mix for session ids when the platform lacks crypto —
 * module-level so two fresh workers booting in the same millisecond still
 * mint distinct ids.
 */
let nonceCounter = 0;

/** Native source keeps Create editable after rewind; attachments stay in the project archive. */
function executableProject(project: NonNullable<HistoryBoot["project"]>) {
  const documents = readProjectWorkspace({
    ...project.documents,
    documents: project.documents.documents.filter(
      ({ key }) => (readProjectDocumentKey(key)?.type ?? "metadata") !== "metadata",
    ),
  });
  return {
    documents: writeProjectWorkspace(documents),
    documentId: projectDocumentId(documents, sha256Hex),
  };
}

export function createHistory(ctx: WorkerContext) {
  let bootOverBudget = false;
  let resending = false;
  /** What the open segment recorded of the game's files and sources. */
  let recorded: RecordedImage | null = null;
  /** A live segment records; scratch replay traffic never does. */
  function live(): boolean {
    return ctx.history.segment !== null && ctx.replay.replay === null && ctx.run.engine !== null;
  }
  const tick = () => ctx.run.cycle.tickCount - ctx.history.tickBase;
  const cycle = () => ctx.run.cycle.cycleCount - ctx.history.cycleBase;

  /** resourceSetHint of the live container — patches included. */
  function currentResourceSet(): string {
    const files = new Map(ctx.run.engine!.containerFiles);
    if (ctx.boot.authoredWords) files.set("WORDS.TOK", ctx.boot.authoredWords);
    return resourceSetHint({ getFiles: () => files });
  }

  function bootFiles(): Record<string, string> {
    const files: Record<string, string> = {};
    for (const [name, bytes] of ctx.run.engine!.containerFiles) files[name] = bytesToBase64(bytes);
    return files;
  }

  /**
   * Between-poll sound discharges sit in pendingSpill until the recording
   * can order them: a recorded boundary that follows emits them as a
   * `clock` event first — replay must apply the mutation before the pause,
   * input or answer that observed its effect — while a poll that reaches
   * them first just folds them into its observation.
   */
  function flushSpill(): void {
    const h = ctx.history;
    if (h.pendingSpill === 0 || h.segment === null) {
      h.pendingSpill = 0;
      return;
    }
    h.open.events.push({
      seq: h.seq++,
      tick: h.spillTick,
      cycle: cycle(),
      cause: { kind: "clock", ticks: h.pendingSpill },
    });
    h.openBytes += 48;
    h.pendingSpill = 0;
  }

  /**
   * One host poll's clock observation: the sound ticks wall time discharged
   * since the previous poll — pendingSound counts this poll's own advance
   * and pendingSpill the between-poll discharges no boundary claimed, all
   * of which precede the cycle decision — plus whether the cycle poll
   * fired. The run lane is RLE on the tick axis: a steady 60 Hz cadence is
   * one long run.
   */
  function historyClockObs(cycleFired: boolean): void {
    const h = ctx.history;
    const sound = h.pendingSound + h.pendingSpill;
    h.pendingSound = 0;
    h.pendingSpill = 0;
    if (!live()) return;
    const t = tick();
    const last = h.open.clock[h.open.clock.length - 1];
    if (
      last !== undefined &&
      last.tick + last.n === t &&
      last.sound === sound &&
      last.cycle === cycleFired
    )
      last.n++;
    else h.open.clock.push({ tick: t, n: 1, sound, cycle: cycleFired });
    h.openBytes += 24;
  }

  /**
   * Push one accepted boundary cause into the accumulating batch. The
   * stored-test event list is a view of this same stream — a game-test
   * recording still captures its player actions while the tape sits between
   * segments (an overflow gap), so the projection precedes the live check.
   */
  function historyRecord(cause: HistoryEventCause): void {
    if (cause.kind === "projectImage") {
      cause = {
        ...cause,
        ...executableProject({ documents: cause.documents, documentId: cause.documentId }),
      };
    }
    const rec = ctx.run.recording.recording;
    if (rec !== null) {
      if (rec.events.length >= 5000) {
        rec.tainted = "Recording reached its action limit; record a shorter scenario.";
      } else {
        const event = recordedEventFromCause(cause, ctx.run.cycle.cycleCount);
        if (event !== null) rec.events.push(event);
      }
    }
    if (!live()) return;
    const h = ctx.history;
    flushSpill();
    if (cause.kind !== "reseed") historyMoment();
    if (cause.kind === "projectImage") cause = recorded!.shorten(cause);
    else recorded!.record(cause);
    h.open.events.push({ seq: h.seq++, tick: tick(), cycle: cycle(), cause });
    h.openBytes += JSON.stringify(cause).length + 64;
  }

  /**
   * A room transition the journal posted — history's map lane. Returns the
   * recorded position so the journal entry can carry it as its jump target.
   */
  function historyMark(
    to: number,
    via: string,
    edge?: EdgeSide,
  ): { segment: string; seq: number; tick: number } | null {
    if (!live()) return null;
    const h = ctx.history;
    flushSpill();
    const mark = {
      seq: h.seq,
      tick: tick(),
      cycle: cycle(),
      room: to,
      via,
      ...(edge !== undefined ? { edge } : {}),
    };
    h.open.marks.push(mark);
    h.openBytes += 64;
    return { segment: h.segment!, seq: mark.seq, tick: mark.tick };
  }

  function syncMark(): void {
    const h = ctx.history;
    // A mark positions itself at the next event's seq — a pending spill
    // must claim that seq first or the mark would verify a pre-discharge
    // replay against post-discharge live state.
    flushSpill();
    h.open.sync.push(computeSyncMark(ctx.run.engine!, h.seq, tick(), cycle()));
    h.lastSyncCycle = ctx.run.cycle.cycleCount;
    h.openBytes += 96;
  }

  /**
   * Per-cycle boundary work: periodic sync marks, a pending resume, and the
   * segment rollover — a live segment ends with "budget" and continues under
   * a fresh one rather than growing the persisted segment without bound.
   */
  function historyBoundary(): void {
    maybeResume();
    if (!live()) return;
    const h = ctx.history;
    if (
      h.segmentBytes >= HISTORY_SEGMENT_BYTE_LIMIT ||
      h.segmentEvents >= HISTORY_SEGMENT_EVENT_LIMIT
    ) {
      historyEnd("budget");
      h.resumePending = true;
      maybeResume();
      return;
    }
    if (ctx.run.cycle.cycleCount - h.lastSyncCycle >= SYNC_CYCLE_INTERVAL) syncMark();
  }

  /**
   * Capture a full resume point and close the open batch with it. Refused at
   * the boundaries where the engine refuses a snapshot — a live host request
   * owns the answer, a text screen owns the surface, or no room has drawn —
   * and the next boundary retries.
   */
  function historyAnchor(reason: HistoryAnchor["reason"]): void {
    if (!live()) {
      maybeResume();
      return;
    }
    const engine = ctx.run.engine!;
    const image = engine.recordingImage();
    if (!image) return;
    const h = ctx.history;
    syncMark();
    // The fingerprint is recorded now and re-derived from the restored
    // scratch at replay — drift the sync digest does not cover (PRNG,
    // strings, motion state, queues, clocks) fails at the resume point.
    const anchor = stampAnchor({
      seq: h.seq,
      tick: tick(),
      cycle: cycle(),
      reason,
      image: bytesToBase64(image),
      replay: engine.captureReplayState(),
      inputQueue: [...ctx.run.input.keyQueue],
      directionQueue: [...ctx.run.input.deferredMovement],
      inputLines: [...ctx.run.input.inputBuffer],
      ...(ctx.run.input.joystickObserved
        ? { joystick: ctx.run.input.joystick === null ? null : { ...ctx.run.input.joystick } }
        : {}),
      // Omitted while empty: a click-free session's fingerprint is unchanged.
      ...(ctx.run.input.clickQueue.length > 0
        ? { clickQueue: ctx.run.input.clickQueue.map(([x, y]): [number, number] => [x, y]) }
        : {}),
      requestSerial: ctx.run.hostRequests.hostRequestSerial,
      rng: ctx.run.rng.word,
      ...(ctx.run.rng.policy.kind === "sequence" ? { rngPolicy: { ...ctx.run.rng.policy } } : {}),
      soundDevice: ctx.boot.selectedSoundDevice,
      // A deferred adoption clock pending release is the session's clock —
      // the same rule snapshotBoot follows.
      clock: ctx.run.cycle.pendingClock ?? ctx.run.clocks.cycle.snapshot(),
      soundRemainder: ctx.run.clocks.sound.snapshot(),
      resourceSet: currentResourceSet(),
      patchGeneration: engine.patchGeneration,
    });
    closeBatch({ anchor });
  }

  function closeBatch(extra?: {
    boot?: HistoryBoot;
    anchor?: HistoryAnchor;
    end?: { seq: number; tick: number; cycle: number; reason: HistoryEndReason };
  }): void {
    const h = ctx.history;
    const batch: HistoryBatch = {
      segment: h.segment ?? "",
      batch: ++h.batch,
      seqStart: h.open.events.length ? h.open.events[0]!.seq : h.seq,
      seqEnd: h.seq,
      events: h.open.events,
      marks: h.open.marks,
      sync: h.open.sync,
      ...(h.open.clock.length ? { clock: h.open.clock } : {}),
      ...(extra?.boot !== undefined ? { boot: extra.boot } : {}),
      ...(extra?.anchor !== undefined ? { anchor: extra.anchor } : {}),
      ...(extra?.end !== undefined ? { end: extra.end } : {}),
    };
    h.open = { events: [], marks: [], sync: [], clock: [] };
    h.openBytes = 0;
    enqueue(batch);
  }

  function enqueue(batch: HistoryBatch): void {
    const h = ctx.history;
    if (batch.end !== undefined) {
      // A segment's closer never queues behind the credit bound — a queued
      // end dies unposted on eject or stalls behind a host that stopped
      // acking, and the stored stream would never show where play stopped.
      post(batch);
      return;
    }
    const size = JSON.stringify(batch).length;
    h.queue.push({ batch, size });
    h.queuedBytes += size;
    h.queuedEvents += batch.events.length;
    h.segmentBytes += size;
    h.segmentEvents += batch.events.length;
    drain();
    if (h.queuedBytes > HISTORY_BYTE_LIMIT || h.queuedEvents > HISTORY_EVENT_LIMIT) overflow();
  }

  /**
   * The host stopped draining: rather than grow without bound, drop the
   * backlog and end the segment so its committed tail stays replayable. The
   * end batch declares the abandoned batch numbers in `gap` — storage may
   * skip exactly those, while an undeclared jump still refuses — and its
   * seq exposes the dropped tail as a gap in the stored stream.
   */
  function overflow(): void {
    const h = ctx.history;
    const segment = h.segment;
    const abandoned = h.queue.map((entry) => entry.batch.batch);
    h.queue.length = 0;
    h.queuedBytes = 0;
    h.queuedEvents = 0;
    h.open = { events: [], marks: [], sync: [], clock: [] };
    h.openBytes = 0;
    h.segment = null;
    h.resumePending = true;
    if (segment === null) return;
    h.resumedFrom = { segment, seq: h.seq, tick: tick() };
    const batch: HistoryBatch = {
      segment,
      batch: ++h.batch,
      seqStart: h.seq,
      seqEnd: h.seq,
      events: [],
      marks: [],
      sync: [],
      end: { seq: h.seq, tick: tick(), cycle: cycle(), reason: "budget" },
      ...(abandoned.length ? { gap: abandoned } : {}),
    };
    // The end marker always posts, even past the credit bound — the bound
    // exists to cap NEW batches, and this one usually fires exactly because
    // the bound is full. Without it the stored segment never closes and the
    // dropped tail is a silent hole instead of a marked gap.
    h.sent.push(batch);
    send(batch);
    armResend();
  }

  function post(batch: HistoryBatch): void {
    const h = ctx.history;
    h.sent.push(batch);
    send(batch);
    armResend();
  }

  /**
   * A batch names the profile the engine runs: the first one opens the
   * stored tape, possibly before the page has heard that the game booted.
   */
  function send(batch: HistoryBatch): void {
    ctx.ports.control({
      type: "historyBatch",
      epoch: ctx.history.epoch,
      batch,
      ...(ctx.run.engine ? { profile: ctx.run.engine.profile.id } : {}),
    });
  }

  /**
   * Resend the oldest un-acked batch, bypassing the new-batch credit. A segment's end batch
   * is posted ahead of the queue, so the oldest is the lowest number and not always the first
   * posted. Storage takes batches in order.
   */
  function resend(): void {
    const { sent } = ctx.history;
    if (sent.length === 0) return;
    resending = true;
    send(sent.reduce((oldest, batch) => (batch.batch < oldest.batch ? batch : oldest)));
  }

  /**
   * While batches sit un-acked, keep retrying on a backoff schedule — the
   * credit cap bounds NEW posts, never the recovery of ones already owed an
   * ack. Without this, four refused commits would stall the tape forever.
   */
  function armResend(): void {
    const h = ctx.history;
    if (h.resendTimer !== null || h.sent.length === 0) return;
    const schedule = ctx.ports.schedule;
    if (schedule === undefined) return;
    h.resendTimer = schedule(() => {
      h.resendTimer = null;
      if (h.sent.length === 0) {
        h.resendDelay = RESEND_MS;
        return;
      }
      resend();
      h.resendDelay = Math.min(h.resendDelay * 2, RESEND_MAX_MS);
      armResend();
    }, h.resendDelay);
  }

  function disarmResend(): void {
    const h = ctx.history;
    if (h.resendTimer === null) return;
    ctx.ports.cancelSchedule?.(h.resendTimer);
    h.resendTimer = null;
  }

  function drain(): void {
    const h = ctx.history;
    if (resending && h.queue.length > 0 && h.sent.some((b) => b.batch < h.queue[0]!.batch.batch))
      return;
    while (h.queue.length > 0 && h.sent.length < HISTORY_INFLIGHT_MAX) {
      const { batch, size } = h.queue.shift()!;
      h.queuedBytes -= size;
      h.queuedEvents -= batch.events.length;
      post(batch);
    }
    // Un-acked recovery belongs to the backoff timer alone — resending the
    // oldest on every drain double-posts each new batch and every ack.
  }

  /** The host persisted one batch — free the credit and drain the backlog. */
  function onHistoryAck(msg: Inbound<"historyAck">): void {
    const h = ctx.history;
    if (msg.epoch !== h.epoch) return;
    const index = h.sent.findIndex((batch) => batch.batch === msg.batch);
    if (index < 0) return; // a stale or duplicate ack
    h.sent.splice(index, 1);
    h.resendDelay = RESEND_MS; // progress resets the backoff
    if (h.sent.length === 0) {
      resending = false;
      disarmResend();
    }
    drain();
    // A parked eject reply releases once the whole tail is durable.
    if (h.pendingEndReply !== null && h.sent.length === 0 && h.queue.length === 0) {
      const id = h.pendingEndReply;
      h.pendingEndReply = null;
      ctx.ports.control({ type: "historyEnded", id });
    } else if (h.pendingEndReply !== null) {
      // Exit is a durability barrier. Once storage recovers, drain the
      // remaining refused batches now instead of one per backoff interval.
      resend();
    }
  }

  /**
   * The player's "retry" on the unsaved-history notice: repost the oldest
   * un-acked batch now and restart the backoff from its short delay.
   */
  function onHistoryRetry(): void {
    const h = ctx.history;
    h.resendDelay = RESEND_MS;
    disarmResend(); // rearm at the short delay, not the doubled one
    resend();
    armResend();
  }

  /**
   * The eject handshake: end the segment, then hold the reply until every
   * posted and queued batch carries its ack — the host destroys the worker
   * once the query settles, so anything still owed an ack would die with
   * it. A storage layer that never acks is bounded by the query's own
   * timeout; the resend backoff keeps retrying in the meantime.
   */
  function onHistoryEnd(msg: Inbound<"historyEnd">): void {
    historyEnd("eject");
    const h = ctx.history;
    // A refused Exit resumes play; the next safe boundary starts a new segment.
    h.resumePending = true;

    if (h.sent.length > 0 || h.queue.length > 0) {
      h.pendingEndReply = msg.id;
      onHistoryRetry();
      return;
    }
    ctx.ports.control({ type: "historyEnded", id: msg.id });
  }

  /**
   * End the open segment: the last batch carries the end marker so the
   * stored stream shows where and why the recording stopped.
   */
  function historyEnd(reason: HistoryEndReason): void {
    const h = ctx.history;
    h.resumePending = false;
    if (h.segment === null) return;
    const segment = h.segment;
    flushSpill();
    h.resumedFrom = { segment, seq: h.seq, tick: tick() };
    h.open.events.push({
      seq: h.seq++,
      tick: tick(),
      cycle: cycle(),
      cause: { kind: "end", reason },
    });
    h.openBytes += 64;
    closeBatch({ end: { seq: h.seq, tick: tick(), cycle: cycle(), reason } });
    h.segment = null;
  }

  /**
   * A poll begins, or something from outside that may set off a pass at once. Only here does a
   * batch close for its size: what comes next may still leave the timeline (historyStop).
   */
  function historyMoment(): void {
    const h = ctx.history;
    if (live() && (h.open.events.length >= BATCH_EVENT_MAX || h.openBytes >= BATCH_BYTE_MAX))
      closeBatch();
    h.moment = { seq: h.seq, tick: ctx.run.cycle.tickCount };
  }

  /** The game stopped inside a pass, and replay would stop there too: end at the moment before. */
  function historyStop(): void {
    if (!live()) return;
    const h = ctx.history;
    ctx.run.cycle.tickCount = h.moment.tick;
    while (h.open.events.length > 0 && h.open.events.at(-1)!.seq >= h.moment.seq)
      h.seq = h.open.events.pop()!.seq;
    h.pendingSound = 0;
    historyEnd("quit");
  }

  /**
   * The recording session's persisted identity. A fresh id per boot keeps
   * every session's segment ids unique across worker lifetimes — the
   * storage dedup sees retransmissions of one session, never two different
   * sessions colliding on `e1.s1`. crypto.getRandomValues supplies the
   * entropy; where the platform lacks it a clock-and-counter mix fills in —
   * not random, only a collision guard, since ids just have to be unique.
   */
  function sessionNonce(): string {
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      const bytes = crypto.getRandomValues(new Uint8Array(9));
      let hex = "";
      for (const b of bytes) hex += b.toString(16).padStart(2, "0");
      return hex;
    }
    nonceCounter = (nonceCounter + 1) & 0xffff;
    // The 40-bit clock plus 16-bit counter exceeds Number's exact integer range.
    const mixed = BigInt(Date.now() % 2 ** 40) * 0x10000n + BigInt(nonceCounter);
    return mixed.toString(36).padStart(12, "0").slice(-12);
  }

  function newSessionId(): string {
    return `s${sessionNonce().slice(0, 12)}`;
  }

  /**
   * Boot starts a fresh epoch: any open segment ends, the stream resets, and
   * a live (non-seeded) boot begins a new segment with a full boot record.
   */
  function historyBoot(msg: BootMessage): void {
    const h = ctx.history;
    historyEnd("boot");
    bootOverBudget = false;
    resending = false;
    disarmResend();
    h.epoch++;
    h.session = newSessionId();
    h.segmentSerial = 0;
    h.batch = 0;
    h.sent = [];
    h.queue = [];
    h.queuedBytes = 0;
    h.queuedEvents = 0;
    h.segmentBytes = 0;
    h.segmentEvents = 0;
    h.resendDelay = RESEND_MS;
    h.open = { events: [], marks: [], sync: [], clock: [] };
    h.openBytes = 0;
    h.seq = 0;
    h.lastSyncCycle = 0;
    h.resumePending = false;
    h.resumedFrom = null;
    h.pendingSound = 0;
    h.pendingSpill = 0;
    h.pendingEndReply = null;
    if (ctx.replay.replay) return; // a seeded boot is a scratch replay session
    const image = msg.restoreImage ? ctx.run.engine?.recordingImage() : null;
    const project = ctx.boot.project ? executableProject(ctx.boot.project) : undefined;
    const boot = stampBoot({
      files: bootFiles(),
      ...(project ? { project } : {}),
      dictionary: [...ctx.boot.liveDictionary.entries()],
      authorRooms: ctx.boot.authorRooms,
      replayBehavior: ctx.run.engine!.replayBehavior,
      ...(ctx.boot.profile ? { profile: ctx.boot.profile } : {}),
      ...(ctx.run.engine?.amigaRegion === "pal" ? { amigaRegion: "pal" as const } : {}),
      ...(ctx.run.engine?.pcDisplay === "cga-rgb" ? { pcDisplay: "cga-rgb" as const } : {}),
      ...(ctx.run.engine?.adoptsDeclaredScriptSize
        ? { adoptDeclaredScriptSize: true as const }
        : {}),
      ...(ctx.run.engine?.legacyRoomMemory ? { legacyRoomMemory: true as const } : {}),
      rng: ctx.run.rng.word,
      ...(ctx.run.rng.policy.kind === "sequence" ? { rngPolicy: { ...ctx.run.rng.policy } } : {}),
      soundDevice: ctx.boot.selectedSoundDevice,
      resourceSet: currentResourceSet(),
      requestSerial: ctx.run.hostRequests.hostRequestSerial,
      ...(image
        ? {
            image: bytesToBase64(image),
            replay: ctx.run.engine!.captureReplayState(),
            menus: ctx.run.engine!.readMenuState(),
          }
        : {}),
    });
    beginSegment(boot);
  }

  function beginSegment(boot: HistoryBoot): void {
    const h = ctx.history;
    h.segment = `${h.session}.s${++h.segmentSerial}`;
    recorded = openRecordedImage({
      files: new Map(ctx.run.engine!.containerFiles),
      profile: boot.profile,
      project: boot.project,
    });
    h.seq = 0;
    h.tickBase = ctx.run.cycle.tickCount;
    h.cycleBase = ctx.run.cycle.cycleCount;
    h.lastSyncCycle = ctx.run.cycle.cycleCount;
    h.segmentBytes = 0;
    h.segmentEvents = 0;
    h.open = { events: [], marks: [], sync: [], clock: [] };
    h.openBytes = 0;
    historyMoment();
    closeBatch({ boot });
    if (h.segmentBytes >= HISTORY_SEGMENT_BYTE_LIMIT) {
      bootOverBudget = true;
      historyEnd("budget");
      h.resumePending = false;
      ctx.ports.presentation({
        type: "status",
        text: "Recording paused. This game's starting state is too large. Play can continue.",
      });
    }
  }

  /** A segment continues live play — after replay exit or a budget rollover. */
  function historyResume(): void {
    if (bootOverBudget) return;
    ctx.history.resumePending = true;
    maybeResume();
  }

  /**
   * A mid-play segment boot snapshots everything replay needs: the full file
   * set, the resumable image plus host replay state, queues, RNG, the cycle
   * clock accumulators and the resource-set identity.
   */
  function snapshotBoot(cold = false, allowUndrawn = false, leavePass = false): HistoryBoot | null {
    const engine = ctx.run.engine;
    if (!engine) return null;
    // A debugger-parked or armed mid-pass engine has no resumable boundary —
    // recordingImage refuses; the next boundary retries instead. The
    // pre-check cannot see a private cycle cursor, so a refusal reads as
    // "no boundary yet" here too.
    if (ctx.fns.debugCaptureBlocked()) return null;
    let image: Uint8Array | null;
    try {
      image = engine.recordingImage(allowUndrawn, leavePass);
    } catch {
      return null;
    }
    if (!image && !cold) return null;
    const h = ctx.history;
    const project = ctx.boot.project ? executableProject(ctx.boot.project) : undefined;
    const boot = stampBoot({
      files: bootFiles(),
      ...(project ? { project } : {}),
      dictionary: [...ctx.boot.liveDictionary.entries()],
      authorRooms: ctx.boot.authorRooms,
      replayBehavior: ctx.run.engine!.replayBehavior,
      profile: engine.profile.id,
      ...(ctx.run.engine?.amigaRegion === "pal" ? { amigaRegion: "pal" as const } : {}),
      ...(ctx.run.engine?.pcDisplay === "cga-rgb" ? { pcDisplay: "cga-rgb" as const } : {}),
      ...(ctx.run.engine?.adoptsDeclaredScriptSize
        ? { adoptDeclaredScriptSize: true as const }
        : {}),
      ...(engine.legacyRoomMemory ? { legacyRoomMemory: true as const } : {}),
      ...(image
        ? {
            image: bytesToBase64(image),
            replay: engine.captureReplayState(allowUndrawn, leavePass),
          }
        : {}),
      menus: engine.readMenuState(),
      inputQueue: [...ctx.run.input.keyQueue],
      directionQueue: [...ctx.run.input.deferredMovement],
      inputLines: [...ctx.run.input.inputBuffer],
      ...(ctx.run.input.joystickObserved
        ? { joystick: ctx.run.input.joystick === null ? null : { ...ctx.run.input.joystick } }
        : {}),
      ...(ctx.run.input.clickQueue.length > 0
        ? { clickQueue: ctx.run.input.clickQueue.map(([x, y]): [number, number] => [x, y]) }
        : {}),
      // An adoption's clock sits in pendingClock until the host releases the
      // parked session — snapshot it so the segment's boot records the
      // adopted continuation, not the abandoned session's stale live clock.
      clock: ctx.run.cycle.pendingClock ?? ctx.run.clocks.cycle.snapshot(),
      soundRemainder: ctx.run.clocks.sound.snapshot(),
      rng: ctx.run.rng.word,
      ...(ctx.run.rng.policy.kind === "sequence" ? { rngPolicy: { ...ctx.run.rng.policy } } : {}),
      soundDevice: ctx.boot.selectedSoundDevice,
      resourceSet: currentResourceSet(),
      requestSerial: ctx.run.hostRequests.hostRequestSerial,
      ...(h.resumedFrom !== null ? { resumedFrom: h.resumedFrom } : {}),
    });
    return boot;
  }

  function maybeResume(): void {
    const h = ctx.history;
    // A debugger attach holds normal recording in hiatus: the pending resume
    // stays pending until detach's explicit historyResume, even across a gap.
    if (
      bootOverBudget ||
      !h.resumePending ||
      h.segment !== null ||
      ctx.replay.replay ||
      !ctx.run.engine ||
      ctx.fns.debugAttached()
    )
      return;
    const boot = snapshotBoot();
    if (boot === null) return; // not a resumable boundary — the next one retries
    h.resumePending = false;
    beginSegment(boot);
  }

  /**
   * Seal the open batch — the page is going away or the session is parking.
   * The anchor the boundary allows rides with it so the stream's tail
   * replays from storage alone.
   */
  function historyFlush(reason: HistoryAnchor["reason"] = "flush"): void {
    if (!live()) return;
    historyAnchor(reason);
    const h = ctx.history;
    if (h.open.events.length || h.open.marks.length || h.open.sync.length) closeBatch();
  }

  /**
   * The stored game-test session: an op tape for the setup replay plus the
   * event view historyRecord fills. The same safe-boundary gates an
   * autosave uses: a suspended host request, a text screen or the
   * pre-first-room gap cannot resume; a parked window or key wait records
   * with its continuation.
   */
  function onStartRecording(msg: Inbound<"startRecording">): void {
    if (!ctx.run.engine) {
      ctx.ports.control({
        type: "recordingStarted",
        id: msg.id,
        ok: false,
        error: "No game is running.",
      });
      return;
    }
    let hostImage: Uint8Array | null = null;
    if (!ctx.fns.debugCaptureBlocked()) {
      try {
        hostImage = ctx.run.engine.recordingImage();
      } catch {
        hostImage = null;
      }
    }
    if (!hostImage) {
      ctx.ports.control({
        type: "recordingStarted",
        id: msg.id,
        ok: false,
        error: "Recording needs a quiet moment: answer the open prompt and let the room draw.",
      });
      return;
    }
    ctx.run.recording.recording = {
      tape: new OperationRecorder(),
      events: [],
      printed: [],
      tainted: null,
    };
    ctx.ports.control({
      type: "recordingStarted",
      id: msg.id,
      ok: true,
      image: bytesToBase64(hostImage),
      replayState: ctx.run.engine.captureReplayState(),
      cycle: ctx.run.cycle.cycleCount,
      state: ctx.run.engine.readState(),
    });
  }

  function onStopRecording(msg: Inbound<"stopRecording">): void {
    const taken = ctx.run.recording.recording;
    ctx.run.recording.recording = null;
    ctx.ports.control({
      type: "recordingStopped",
      id: msg.id,
      operations: taken?.tape.operations ?? [],
      events: taken?.events ?? [],
      printed: taken?.printed ?? [],
      tainted: taken?.tainted ?? taken?.tape.error ?? null,
      cycle: ctx.run.cycle.cycleCount,
      state: ctx.run.engine ? ctx.run.engine.readState() : null,
    });
  }

  function onCancelRecording(): void {
    ctx.run.recording.recording = null;
  }

  return {
    historyBoot,
    historyRecord,
    historyClockObs,
    historyMark,
    historyAnchor,
    historyBoundary,
    historyEnd,
    historyMoment,
    historyStop,
    historyResume,
    historyFlush,
    historySnapshot: snapshotBoot,
    onHistoryAck,
    onHistoryEnd,
    onHistoryRetry,
    onStartRecording,
    onStopRecording,
    onCancelRecording,
  };
}
