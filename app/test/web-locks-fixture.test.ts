import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { installWebLocksFixture } from "./webLocksFixture.ts";

function useLocks(t: TestContext): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "navigator", previous);
    else Reflect.deleteProperty(globalThis, "navigator");
  });
  installWebLocksFixture();
}

test("a rejected lock holder releases the next queued waiter", async (t) => {
  useLocks(t);
  const calls: string[] = [];
  let reject!: (reason: Error) => void;
  const held = new Promise<void>((_resolve, fail) => {
    reject = fail;
  });
  const first = navigator.locks.request("project", () => {
    calls.push("holder");
    return held;
  });
  const refusal = assert.rejects(first, /holder failed/);
  const second = navigator.locks.request("project", () => {
    calls.push("waiter");
  });
  // Observe both requests even when the faulty fixture propagates the rejection.
  const finished = Promise.allSettled([first, second]);
  reject(new Error("holder failed"));
  await refusal;
  const results = await finished;
  assert.equal(results[1]!.status, "fulfilled");
  assert.deepEqual(calls, ["holder", "waiter"]);
});

test("an aborted waiter is refused at once, and the next one still waits its turn", async (t) => {
  useLocks(t);
  const calls: string[] = [];
  let release!: () => void;
  const first = navigator.locks.request(
    "project",
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const controller = new AbortController();
  let refused = false;
  const second = navigator.locks
    .request("project", { signal: controller.signal }, () => {
      calls.push("aborted");
    })
    .catch(() => {
      refused = true;
    });
  const third = navigator.locks.request("project", () => {
    calls.push("next");
  });
  controller.abort();
  await setImmediate();
  assert.equal(refused, true, "the holder still has the lock");
  assert.deepEqual(calls, []);
  release();
  await Promise.all([first, second, third]);
  assert.deepEqual(calls, ["next"]);
});

test("a lock that is held stays held when its request is aborted", async (t) => {
  useLocks(t);
  const controller = new AbortController();
  const held = navigator.locks.request("project", { signal: controller.signal }, async () => {
    controller.abort();
    await setImmediate();
    return "done";
  });
  assert.equal(await held, "done");
});
