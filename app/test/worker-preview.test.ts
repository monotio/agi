import assert from "node:assert/strict";
import { test } from "node:test";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { createWorkerContext, type WorkerPorts } from "../src/worker/context.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import type { WorkerControl, WorkerPresentation } from "../src/worker/workerProtocol.ts";
import { waitUntil } from "./async.ts";

test("the shared engine worker inspects an opening without booting it", async () => {
  const control: WorkerControl[] = [];
  const controlTransfers: (Transferable[] | undefined)[] = [];
  const presentation: WorkerPresentation[] = [];
  const ports: WorkerPorts = {
    control: (message, transfer) => {
      control.push(message);
      controlTransfers.push(transfer);
    },
    presentation: (message) => presentation.push(message),
    now: () => 0,
  };
  const ctx = createWorkerContext(ports);
  const container = createContainer();
  container.putResource(
    "logic",
    0,
    assembleLogic('print("Hello! Press Enter to begin."); call(99); return;', {
      dictionary: new Map(),
    }).payload,
  );

  onWorkerMessage(ctx, {
    type: "inspectGame",
    files: Object.fromEntries(container.files),
    words: [],
  });

  await waitUntil(
    () => control.some((message) => message.type === "gameInspection"),
    "the inspection reply did not arrive",
  );
  const index = control.findIndex((message) => message.type === "gameInspection");
  const reply = control[index]!;
  assert.ok(reply.type === "gameInspection");
  assert.equal(reply.result.status, "needs-input");
  assert.ok(reply.result.rows.join(" ").includes("Hello!"));
  assert.equal(reply.result.rgba.length, 320 * 200 * 4);
  assert.equal(controlTransfers[index]?.[0], reply.result.rgba.buffer);
  assert.equal(ctx.run.engine, null);
  assert.deepEqual(presentation, []);
});
