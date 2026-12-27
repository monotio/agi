/**
 * Test harness for worker/* modules: a context whose ports record posted
 * messages, wired to a real Engine built from createContainer() plus
 * assembleLogic (the test/host-wait.test.ts pattern).
 */
import assert from "node:assert/strict";
import { Engine } from "../../src/runtime/engine.ts";
import { createContainer } from "../../src/container/container.ts";
import type { GameContainer } from "../../src/types.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import {
  createWorkerContext,
  type WorkerContext,
  type WorkerPorts,
} from "../src/worker/context.ts";
import { createEngineHost } from "../src/worker/host.ts";
import { createDebugController } from "../src/worker/debugController.ts";
import { createPlayHere } from "../src/worker/playHere.ts";
import { installDebugController } from "../src/worker/debugLoader.ts";
import {
  openHistoryDrive,
  type HistoryDrive,
  type HistoryReplayOptions,
} from "../src/worker/historyDrive.ts";
import type { HistoryBatch, HistorySegment } from "../../src/agent/history.ts";
import type { WorkerControl, WorkerPresentation } from "../src/worker/workerProtocol.ts";

export interface WorkerHarness {
  ctx: WorkerContext;
  control: WorkerControl[];
  presentation: WorkerPresentation[];
  /** Transfer lists posted alongside each presentation message. */
  transfers: (Transferable[] | undefined)[];
}

/** One logic resource per entry, numbered from 0. */
export function gameContainer(logics: string[], extra?: (c: GameContainer) => void): GameContainer {
  const container = createContainer();
  for (const [num, source] of logics.entries())
    container.putResource("logic", num, assembleLogic(source, { dictionary: new Map() }).payload);
  extra?.(container);
  return container;
}

export function workerHarness(
  container: GameContainer,
  now: () => number = () => 0,
): WorkerHarness {
  const control: WorkerControl[] = [];
  const presentation: WorkerPresentation[] = [];
  const transfers: (Transferable[] | undefined)[] = [];
  const ports: WorkerPorts = {
    control: (message) => control.push(message),
    presentation: (message, transfer) => {
      presentation.push(message);
      transfers.push(transfer);
    },
    now,
  };
  const ctx = createWorkerContext(ports);
  // Fake-port tests stay synchronous: the lazy controller installs up front.
  installDebugController(ctx, createDebugController(ctx));
  Object.assign(ctx.fns, createPlayHere(ctx));
  ctx.host = createEngineHost(ctx);
  ctx.run.engine = new Engine(container, ctx.host, new Map());
  ctx.run.engine.flags[9] = 1;
  return { ctx, control, presentation, transfers };
}

/** Step a worker context through `hostTick` frames at 60 Hz while advancing its clock. */
export function hostTicker(ctx: WorkerContext, clock: { now: number }): (n?: number) => void {
  return (n = 1): void => {
    for (let i = 0; i < n; i++) {
      clock.now += 1000 / 60;
      ctx.fns.hostTick();
    }
  };
}

/** Replay a whole recorded segment on a scratch drive — the offline proof and verifier. */
export function replayHistorySegment(
  segment: HistorySegment,
  options: HistoryReplayOptions = {},
): HistoryDrive {
  const drive = openHistoryDrive(segment, createWorkerContext, options);
  while (!drive.halted) drive.step();
  return drive;
}

/**
 * Fold the posted historyBatch traffic into per-segment records, deduped by
 * batch number — the resend path reposts un-acked batches and the host
 * filters the duplicates the same way.
 */
export function collectSegments(control: WorkerControl[]): HistorySegment[] {
  const segments = new Map<string, HistorySegment>();
  const seen = new Set<string>();
  for (const message of control) {
    if (message.type !== "historyBatch") continue;
    const batch: HistoryBatch = message.batch;
    const key = `${batch.segment}:${batch.batch}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let segment = segments.get(batch.segment);
    if (segment === undefined) {
      assert.ok(batch.boot !== undefined, `segment ${batch.segment} opens with a boot batch`);
      segment = {
        id: batch.segment,
        boot: batch.boot,
        anchors: [],
        events: [],
        marks: [],
        sync: [],
      };
      segments.set(batch.segment, segment);
    }
    segment.events.push(...batch.events);
    segment.marks.push(...batch.marks);
    segment.sync.push(...batch.sync);
    if (batch.clock !== undefined) (segment.clock ??= []).push(...batch.clock);
    if (batch.anchor !== undefined) segment.anchors.push(batch.anchor);
    if (batch.end !== undefined) segment.end = batch.end;
  }
  return [...segments.values()];
}
