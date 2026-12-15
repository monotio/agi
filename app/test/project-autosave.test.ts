import { scheduler as testScheduler } from "node:timers/promises";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProjectAutosave } from "../src/project/projectAutosave.ts";

test("flush waits for the saved target to acquire its progress owner", async () => {
  let acquired = false;
  let release!: () => void;
  const acquisition = new Promise<void>((resolve) => {
    release = resolve;
  });
  const writer = createProjectAutosave({
    current: () => true,
    write: async (value: number) => value,
    saved: async () => {
      await acquisition;
      acquired = true;
    },
    conflict: () => false,
  });
  writer.enqueue(1);
  const flush = writer.flush();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(writer.status().state, "saving");
  release();
  await flush;
  assert.equal(acquired, true);
  assert.equal(writer.status().state, "saved");
  writer.dispose();
});

test("autosave serializes captures, retries the exact failed request, and fences newer content", async () => {
  const calls: number[] = [];
  let fail = true;
  let release: (() => void) | undefined;
  const saver = createProjectAutosave<number, number>({
    current: () => true,
    write: async (value) => {
      calls.push(value);
      if (fail) throw new Error("quota");
      await new Promise<void>((r) => {
        release = r;
      });
      return value;
    },
    saved: () => {},
    conflict: () => false,
  });
  saver.enqueue(1);
  await saver.flush();
  assert.equal(saver.status().message, "Could not save. Retry");
  saver.enqueue(2);
  fail = false;
  const retry = saver.retry();
  await testScheduler.yield();
  assert.deepEqual(calls, [1, 1]);
  release!();
  await testScheduler.yield();
  assert.deepEqual(calls, [1, 1, 2]);
  assert.equal(saver.status().state, "saving");
  release!();
  await retry;
  assert.equal(saver.status().state, "saved");
  saver.dispose();
});

test("autosave has a maximum interval during continuous editing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const written: number[] = [];
  const saver = createProjectAutosave<number, number>({
    current: () => true,
    write: async (n) => {
      written.push(n);
      return n;
    },
    saved: () => {},
    conflict: () => false,
  });
  for (let n = 0; n < 5; n++) {
    saver.enqueue(n);
    t.mock.timers.tick(400);
  }
  assert.deepEqual(written, [4]);
  await saver.flush();
  saver.dispose();
});

test("a CAS conflict stops queued writes and a disposed write publishes no saved receipt", async () => {
  let saved = 0;
  let resolve: ((receipt: number) => void) | undefined;
  const saver = createProjectAutosave<number, number>({
    current: () => true,
    write: () =>
      new Promise((r) => {
        resolve = r;
      }),
    saved: () => {
      saved++;
    },
    conflict: () => false,
  });
  saver.enqueue(1);
  const writing = saver.flush();
  saver.dispose();
  resolve!(1);
  await writing;
  assert.equal(saved, 0);
  let calls = 0;
  const conflict = createProjectAutosave<number, number>({
    current: () => true,
    write: async () => {
      calls++;
      throw new Error("CAS conflict");
    },
    saved: () => {
      saved++;
    },
    conflict: () => true,
  });
  conflict.enqueue(1);
  await conflict.flush();
  conflict.enqueue(2);
  await conflict.retry();
  assert.equal(conflict.status().state, "conflict");
  assert.equal(calls, 1);
  conflict.dispose();
});

test("an external conflict fences an in-flight write and preserves the unsaved state", async () => {
  let release: ((value: number) => void) | undefined;
  let saved = 0;
  const saver = createProjectAutosave<number, number>({
    current: () => true,
    write: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
    saved: () => {
      saved++;
    },
    conflict: () => false,
  });
  saver.enqueue(1);
  const writing = saver.flush();
  saver.stop();
  release!(1);
  await writing;
  assert.equal(saver.status().state, "conflict");
  assert.equal(saved, 0);
  saver.dispose();
});

test("flush includes a capture queued as the active write finishes", async () => {
  const written: number[] = [];
  let queued = false;
  let finalFlush: Promise<void> | undefined;
  const saver = createProjectAutosave<number, number>({
    current: () => true,
    write: async (value) => {
      written.push(value);
      return value;
    },
    saved: () => {},
    conflict: () => false,
    changed: () => {
      if (!queued && saver.status().state === "saved") {
        queued = true;
        saver.enqueue(2);
        finalFlush = saver.flush();
      }
    },
  });
  saver.enqueue(1);
  await saver.flush();
  await finalFlush;
  assert.deepEqual(written, [1, 2]);
  assert.equal(saver.status().state, "saved");
  saver.dispose();
});

test("a failed save keeps the Retry label and its separate cause until the exact capture saves", async () => {
  const cause = new Error("Disk is full");
  const first = { text: "recorded test" };
  const second = { text: "next edit" };
  const calls: object[] = [];
  let failing = true;
  const saver = createProjectAutosave({
    current: () => true,
    write: async (capture: object) => {
      calls.push(capture);
      if (failing) throw cause;
      return capture;
    },
    saved: () => {},
    conflict: () => false,
  });
  try {
    saver.enqueue(first);
    await saver.flush();
    assert.equal(saver.status().cause, cause);
    assert.equal(saver.status().message, "Could not save. Retry");
    saver.enqueue(second);
    failing = false;
    await saver.retry();
    assert.deepEqual(calls, [first, first, second]);
    assert.equal(calls[1], first);
    assert.equal(saver.status().state, "saved");
    assert.equal(saver.status().cause, undefined);
    assert.equal(saver.status().message, "");
  } finally {
    saver.dispose();
  }
});

test("a stopped writer clears its in-flight capture on durable receipt while retaining pending work", async () => {
  let resolve!: (receipt: number) => void;
  let saved = 0;
  const saver = createProjectAutosave<number, number>({
    current: () => true,
    write: () =>
      new Promise((r) => {
        resolve = r;
      }),
    saved: () => {
      saved++;
    },
    conflict: () => false,
  });
  try {
    saver.enqueue(1);
    const writing = saver.flush();
    saver.enqueue(2);
    saver.stop();
    assert.deepEqual(saver.captures(), [1, 2]);
    resolve(1);
    await writing;
    assert.equal(saved, 0);
    assert.equal(saver.status().state, "conflict");
    assert.deepEqual(
      saver.captures(),
      [2],
      "the durably written in-flight capture must clear while the unattempted successor stays",
    );
  } finally {
    saver.dispose();
  }
});

test("a stopped writer clears a retried capture on durable receipt and retains exact failed work on rejection", async () => {
  const firstCause = new Error("Temporary failure");
  const secondCause = new Error("Conflict while stopped");
  let attempt = 0;
  let settle!: { resolve: (receipt: number) => void; reject: (error: unknown) => void };
  const retried = createProjectAutosave<number, number>({
    current: () => true,
    write: () => {
      if (++attempt === 1) return Promise.reject(firstCause);
      return new Promise((resolve, reject) => {
        settle = { resolve, reject };
      });
    },
    saved: () => {},
    conflict: () => false,
  });
  try {
    retried.enqueue(1);
    await retried.flush();
    assert.deepEqual(retried.captures(), [1]);
    const retry = retried.retry();
    retried.stop();
    settle.resolve(1);
    await retry;
    assert.equal(retried.status().state, "conflict");
    assert.deepEqual(retried.captures(), []);
  } finally {
    retried.dispose();
  }

  let rejectWrite!: (error: unknown) => void;
  const rejected = createProjectAutosave<number, number>({
    current: () => true,
    write: () =>
      new Promise((_resolve, reject) => {
        rejectWrite = reject;
      }),
    saved: () => {},
    conflict: () => false,
  });
  try {
    rejected.enqueue(1);
    const writing = rejected.flush();
    rejected.enqueue(2);
    rejected.stop();
    rejectWrite(secondCause);
    await writing;
    assert.equal(rejected.status().state, "conflict");
    assert.equal(rejected.status().cause, secondCause);
    assert.deepEqual(rejected.captures(), [1, 2]);
  } finally {
    rejected.dispose();
  }
});

test("a save whose owner callback fails keeps the error and both edits available when stopped", async () => {
  const error = new Error("Could not open the saved project");
  const saver = createProjectAutosave({
    current: () => true,
    write: async (content: string) => content,
    saved: () => {
      throw error;
    },
    conflict: () => false,
  });
  try {
    saver.enqueue("Saved edit");
    const saving = saver.flush();
    saver.enqueue("Later edit");
    await saving;
    assert.equal(saver.status().message, "Could not save. Retry");
    assert.equal(saver.status().cause, error);
    saver.stop();
    assert.deepEqual(saver.captures(), ["Saved edit", "Later edit"]);
  } finally {
    saver.dispose();
  }
});

test("a stopped retry clears its durably written failure if saved() rejects after stop()", async () => {
  const firstCause = new Error("Initial quota error");
  const savedError = new Error("Post-write callback error");
  let attempt = 0;
  const savedEntered = Promise.withResolvers<void>();
  const releaseSaved = Promise.withResolvers<void>();
  const saver = createProjectAutosave<number, number>({
    current: () => true,
    write: async (value) => {
      if (++attempt === 1) throw firstCause;
      return value;
    },
    saved: async () => {
      savedEntered.resolve();
      await releaseSaved.promise;
      throw savedError;
    },
    conflict: () => false,
  });
  try {
    saver.enqueue(1);
    await saver.flush();
    assert.equal(saver.status().cause, firstCause);
    saver.enqueue(2);
    const retrying = saver.retry();
    await savedEntered.promise;
    saver.stop();
    releaseSaved.resolve();
    await retrying;
    assert.equal(saver.status().state, "conflict");
    assert.equal(
      saver.status().cause,
      undefined,
      "the durably written retry must not retain the earlier write failure cause",
    );
    assert.deepEqual(
      saver.captures(),
      [2],
      "the durably written retry must clear while preserving the pending successor",
    );
  } finally {
    saver.dispose();
  }
});

test("a disposed writer clears its in-flight capture on settlement", async () => {
  for (const shouldReject of [false, true]) {
    let settle!: { resolve: (receipt: number) => void; reject: (error: unknown) => void };
    const saver = createProjectAutosave<number, number>({
      current: () => true,
      write: () =>
        new Promise((resolve, reject) => {
          settle = { resolve, reject };
        }),
      saved: () => {},
      conflict: () => false,
    });
    saver.enqueue(1);
    const writing = saver.flush();
    saver.dispose();
    assert.deepEqual(
      saver.captures(),
      [1],
      "in-flight writing reference stays observable before settlement so clearing is verified",
    );
    if (shouldReject) settle.reject(new Error("closed"));
    else settle.resolve(1);
    await writing;
    assert.deepEqual(saver.captures(), []);
  }
});
