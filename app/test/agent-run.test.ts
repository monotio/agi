import { waitUntil } from "./async.ts";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { AgentRun } from "../src/agent/agentRun.ts";
import { beginProviderTask } from "../src/agent/providerBudget.ts";
beforeEach(() => beginProviderTask(5));

test("budget pauses before another request and Continue preserves the task", async () => {
  const run = new AgentRun("gpt-6-sol", () => {}, 1);
  const result = run.run(async () => {
    // 100,000 output tokens at $10/M.
    run.recordUsage({ input: 0, cachedInput: 0, cacheWriteInput: 0, output: 100_000 });
    await run.checkpoint();
    return 42;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(run.snapshot().status, "paused");
  assert.equal(run.snapshot().spent, 1);
  run.resume();
  assert.equal(await result, 42);
});

test("productive runs can exceed old turn counts; repeated failures pause", async () => {
  const run = new AgentRun("gpt-6-sol", () => {});
  await run.run(async () => {
    for (let i = 0; i < 40; i++) {
      run.recordTool("read_logic", { num: i }, { success: true });
      await run.checkpoint();
    }
  });
  const stalled = run.run(async () => {
    for (let i = 0; i < 8; i++)
      run.recordTool("write_logic", { source: "bad" }, { success: false, error: "unknown action" });
    await run.checkpoint();
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(run.snapshot().status, "paused");
  assert.match(run.snapshot().reason, /repeating/i);
  run.resume();
  await stalled;
});

test("Stop aborts an in-flight request, waits, then resumes without losing the task", async () => {
  const run = new AgentRun("gpt-6-sol", () => {});
  let attempts = 0;
  const result = run.run(() =>
    run.request(async (signal) => {
      if (++attempts > 1) return "kept";
      return await new Promise<string>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  run.stop();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(run.snapshot().status, "paused");
  assert.equal(attempts, 1);
  run.resume();
  assert.equal(await result, "kept");
  assert.equal(run.snapshot().usageIncomplete, true);
});

test("cache reads use the per-model rate, and 10% of input where none is listed", () => {
  const fable = new AgentRun("claude-fable-5-1", () => {});
  fable.run(async () => {
    fable.recordUsage({ input: 1_000_000, cachedInput: 1_000_000, cacheWriteInput: 0, output: 0 });
  });
  assert.equal(fable.snapshot().spent, 0.25);
  // Opus 5.5 lists $0.20/M; 10% of its $4 input would be $0.40.
  beginProviderTask(5);
  const opus = new AgentRun("claude-opus-5-5", () => {});
  opus.run(async () => {
    opus.recordUsage({ input: 1_000_000, cachedInput: 1_000_000, cacheWriteInput: 0, output: 0 });
  });
  assert.equal(opus.snapshot().spent, 0.2);
  // GPT-6 Sol lists no cache rate: 100,000 reads at 10% of $2/M, below the long-context threshold.
  beginProviderTask(5);
  const sol = new AgentRun("gpt-6-sol", () => {});
  sol.run(async () => {
    sol.recordUsage({ input: 100_000, cachedInput: 100_000, cacheWriteInput: 0, output: 0 });
  });
  assert.equal(sol.snapshot().spent, 0.02);
  // GPT-6.1 Sol lists reads at $0.10/M (5% of input): the same reads cost half.
  beginProviderTask(5);
  const sol61 = new AgentRun("gpt-6.1-sol", () => {});
  sol61.run(async () => {
    sol61.recordUsage({ input: 100_000, cachedInput: 100_000, cacheWriteInput: 0, output: 0 });
  });
  assert.equal(sol61.snapshot().spent, 0.01);
});

test("a long task and a long request run on without a wall-clock stop", async (t) => {
  // A 15-minute pause and a 10-minute request abort used to stop unattended
  // work that was still progressing; Opus 5.5 at high effort already takes
  // five minutes for one response. The budget and Stop remain the controls.
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const run = new AgentRun("gpt-6-sol", () => {});
  let aborted = false;
  let pausedAfter16Minutes = false;
  const result = run.run(async () => {
    t.mock.timers.tick(16 * 60_000);
    const checked = run.checkpoint();
    pausedAfter16Minutes = run.snapshot().status === "paused";
    run.resume();
    await checked;
    return run.request(async (signal) => {
      signal.addEventListener("abort", () => (aborted = true));
      t.mock.timers.tick(11 * 60_000);
      return "streamed";
    });
  });
  // Resume any later pause so the old behaviour fails instead of hanging.
  let pausedLater = false;
  let finished = false;
  void result.finally(() => {
    finished = true;
  });
  await waitUntil(() => {
    if (run.snapshot().status === "paused") {
      pausedLater = true;
      run.resume();
    }
    return finished;
  }, "the long request did not settle");
  const answer = await result;
  assert.equal(pausedAfter16Minutes, false, "no pause at 15 minutes");
  assert.equal(pausedLater, false, "no pause after a long request");
  assert.equal(aborted, false, "no abort at 10 minutes");
  assert.equal(answer, "streamed");
});

test("task spend excludes image charges and pending requests", async () => {
  const { trackImageSpend } = await import("../src/agent/providerBudget.ts");
  const run = new AgentRun("gpt-6-sol", () => {});
  await run.run(async () => {
    run.recordUsage({ input: 10000, cachedInput: 0, cacheWriteInput: 0, output: 5000 });
    trackImageSpend()(0.5);
    const settle = trackImageSpend();
    try {
      // 10,000 × $2/M + 5,000 × $10/M = $0.07 for this task.
      assert.equal(run.snapshot().reportedSpent, 0.07);
      assert.ok(Math.abs(run.snapshot().spent - 0.57) < 1e-12);
    } finally {
      settle(0);
    }
  });
});

test("cancelled and interrupted requests keep only completed usage as spent", async () => {
  for (const cancelled of [true, false]) {
    beginProviderTask(5);
    const run = new AgentRun("gpt-6-sol", () => {});
    await assert.rejects(
      run.run(async () => {
        run.recordUsage({ input: 10000, cachedInput: 0, cacheWriteInput: 0, output: 5000 });
        return run.request(async () => {
          if (cancelled) run.cancel();
          throw new Error("interrupted");
        });
      }),
      /interrupted/,
    );
    assert.equal(run.snapshot().usageIncomplete, true);
    assert.equal(run.snapshot().reportedSpent, 0.07);
  }
});

test("reported usage below budget never pauses, even after an expensive input", async () => {
  let pauses = 0;
  const run = new AgentRun(
    "gpt-6-sol",
    (state) => {
      if (state.status === "paused") {
        pauses++;
        run.resume();
      }
    },
    5,
  );
  await run.run(async () => {
    await run.request(async () => {
      run.recordUsage({ input: 100_000, cachedInput: 0, cacheWriteInput: 0, output: 7_000 });
    });
    await run.request(async () => "done");
  });
  assert.equal(pauses, 0);
  assert.equal(run.snapshot().spent, 0.27);
});

test("streamed cumulative usage updates live and crossing pauses only the next request", async () => {
  const states: { spent: number; status: string }[] = [];
  const run = new AgentRun("gpt-6-sol", (state) => states.push(state), 1);
  let finish!: () => void;
  const streamEnd = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let sent = 0;
  let used = "";
  const pending = run.run(async () => {
    used = await run.request(async (signal) => {
      sent++;
      run.recordStreamUsage({ input: 0, cachedInput: 0, cacheWriteInput: 0, output: 47_000 });
      assert.equal(run.snapshot().spent, 0.47);
      run.recordStreamUsage({ input: 0, cachedInput: 0, cacheWriteInput: 0, output: 112_000 });
      assert.equal(run.snapshot().spent, 1.12);
      assert.equal(run.snapshot().status, "running");
      assert.equal(signal.aborted, false);
      await streamEnd;
      return "kept";
    });
    return run.request(async () => `next ${++sent}`);
  });
  await new Promise((resolve) => setImmediate(resolve));
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(used, "kept");
  assert.equal(sent, 1);
  assert.equal(run.snapshot().status, "paused");
  assert.equal(states.filter((state) => state.status === "paused").length, 1);
  run.resume();
  assert.equal(await pending, "next 2");
  assert.equal(run.snapshot().budget, 2);
});

test("resume during the stop-to-checkpoint window does not drop Continue or park in paused", async () => {
  const run = new AgentRun("gpt-6-sol", () => {});
  let attempts = 0;
  let rejectAborted!: (error: Error) => void;
  let aborted = false;
  let settled = false;
  const pending = run
    .run(() =>
      run.request(async (signal) => {
        if (++attempts > 1) return "continued";
        return await new Promise<string>((_resolve, reject) => {
          rejectAborted = reject;
          signal.addEventListener("abort", () => {
            aborted = true;
          });
        });
      }),
    )
    .finally(() => {
      settled = true;
    });
  await new Promise((resolve) => setImmediate(resolve));
  run.stop();
  assert.equal(aborted, true);
  // Click Continue before the aborted request unwinds into checkpoint().
  run.resume();
  rejectAborted(new Error("aborted"));
  await waitUntil(
    () => settled || run.snapshot().status === "paused",
    "request did not settle or pause",
  );
  if (!settled) run.cancel();
  assert.equal(settled, true, "Continue clicked while stopping must not park in paused");
  assert.equal(await pending, "continued");
  assert.equal(attempts, 2);
  assert.equal(run.snapshot().status, "idle");
});

test("resume during the stop-to-checkpoint window still extends budget when reached", async () => {
  const run = new AgentRun("gpt-6-sol", () => {}, 1);
  let attempts = 0;
  let rejectAborted!: (error: Error) => void;
  let settled = false;
  const pending = run
    .run(() =>
      run.request(async () => {
        if (++attempts > 1) return "extended";
        run.recordStreamUsage({ input: 0, cachedInput: 0, cacheWriteInput: 0, output: 112_000 });
        return await new Promise<string>((_resolve, reject) => {
          rejectAborted = reject;
        });
      }),
    )
    .finally(() => {
      settled = true;
    });
  await new Promise((resolve) => setImmediate(resolve));
  run.stop();
  run.resume();
  rejectAborted(new Error("aborted"));
  await waitUntil(
    () => settled || run.snapshot().status === "paused",
    "request did not settle or pause",
  );
  if (!settled) run.cancel();
  assert.equal(settled, true, "Continue clicked while stopping must not park in paused");
  assert.equal(await pending, "extended");
  assert.equal(
    run.snapshot().budget,
    2,
    "budget must extend when continuing past a reached budget",
  );
  assert.equal(attempts, 2);
});

test("concurrent checkpoint calls both wake on resume and both reject on cancel", async () => {
  const run = new AgentRun("gpt-6-sol", () => {});
  let bothResolved = false;
  const active = run.run(async () => {
    run.pause("Paused for concurrent check.");
    const first = run.checkpoint(false);
    const second = run.checkpoint(false);
    await Promise.all([first, second]);
    bothResolved = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(run.snapshot().status, "paused");
  run.resume();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bothResolved, true, "both concurrent checkpoints must wake on a single resume");
  await active;

  // Now verify cancel rejects both concurrent checkpoints.
  let settled: PromiseSettledResult<void>[] = [];
  const cancelling = run.run(async () => {
    run.pause("Paused for cancel check.");
    const first = run.checkpoint(false);
    const second = run.checkpoint(false);
    settled = await Promise.allSettled([first, second]);
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(run.snapshot().status, "paused");
  run.cancel();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled.length, 2, "both concurrent checkpoints must settle on cancel");
  assert.equal(settled[0]?.status, "rejected");
  assert.equal(settled[1]?.status, "rejected");
  await cancelling;
});

test("run cleanup clears progressTimer and ignores late updateProgress after exit or cancel", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let publishes = 0;
  const run = new AgentRun("gpt-6-sol", () => {
    publishes++;
  });
  // Case 1: work exits while a request's progressTimer is armed.
  let releaseRequest!: () => void;
  await run.run(async () => {
    const dangling = run.request(
      () =>
        new Promise<void>((resolve) => {
          releaseRequest = resolve;
          run.updateProgress("text", "partial chunk");
        }),
    );
    void dangling.catch(() => undefined);
    await Promise.resolve();
  });
  const afterExit = publishes;
  t.mock.timers.tick(250);
  assert.equal(publishes, afterExit, "no orphaned progressTimer may fire after run() exits");
  run.updateProgress("text", "late chunk");
  t.mock.timers.tick(250);
  assert.equal(publishes, afterExit, "updateProgress after run() exits must be a no-op");
  releaseRequest();

  // Case 2: cancel() clears an armed progressTimer before send() settles.
  let finishCancelled!: (error: Error) => void;
  const pending = run.run(() =>
    run.request(
      () =>
        new Promise<void>((_resolve, reject) => {
          finishCancelled = reject;
          run.updateProgress("text", "chunk before cancel");
        }),
    ),
  );
  await Promise.resolve();
  run.cancel();
  const afterCancel = publishes;
  t.mock.timers.tick(250);
  assert.equal(publishes, afterCancel, "cancel() must clear any pending progressTimer");
  finishCancelled(new Error("aborted"));
  await assert.rejects(pending, /aborted/);
});

test("cancelling immediately after run(() => request(send)) never admits a paid send", async () => {
  const run = new AgentRun("gpt-6-sol", () => {});
  let sends = 0;
  const pending = run.run(() =>
    run.request(async () => {
      sends++;
      return "should-not-send";
    }),
  );
  run.cancel();
  await assert.rejects(pending, /cancelled/i);
  assert.equal(sends, 0, "cancel before request installs its controller must never admit send");
});

test("pause followed by concurrent checkpoint(false) preserves live request abort on cancel", async () => {
  const run = new AgentRun("gpt-6-sol", () => {});
  let liveSignal: AbortSignal | undefined;
  let rejectSend!: (error: Error) => void;
  const active = run.run(async () => {
    const inFlight = run.request(
      (signal) =>
        new Promise<string>((_resolve, reject) => {
          liveSignal = signal;
          rejectSend = reject;
        }),
    );
    await waitUntil(() => liveSignal !== undefined, "send did not start");
    run.pause("Paused while send is live.");
    const pausedGate = run.checkpoint(false);
    await waitUntil(() => run.snapshot().status === "paused", "run did not enter paused");
    run.cancel();
    assert.equal(
      liveSignal!.aborted,
      true,
      "cancel while paused must still abort the live request signal",
    );
    rejectSend(new Error("aborted"));
    await Promise.allSettled([inFlight, pausedGate]);
  });
  await active;
});

test("a dangling request from a finished run cannot retry or corrupt the next run", async () => {
  const run = new AgentRun("gpt-6-sol", () => {});
  let oldSendCalls = 0;
  let rejectOld!: (error: Error) => void;
  let oldRequest!: Promise<string>;
  await run.run(async () => {
    oldRequest = run.request(
      () =>
        new Promise<string>((_resolve, reject) => {
          oldSendCalls++;
          rejectOld = reject;
        }),
    );
    void oldRequest.catch(() => undefined);
    await waitUntil(() => oldSendCalls === 1, "first run send did not start");
  });

  // Start a brand-new run on the same AgentRun while the old send is still unsettled.
  let releaseNew!: (value: string) => void;
  let newStarted = false;
  const nextRun = run.run(() =>
    run.request(
      () =>
        new Promise<string>((resolve) => {
          newStarted = true;
          releaseNew = resolve;
        }),
    ),
  );
  await waitUntil(() => newStarted, "second run send did not start");
  assert.equal(run.snapshot().requests, 1);
  assert.notEqual(run.snapshot().progress, null);

  // Reject the old run's aborted send while the new run is active.
  rejectOld(new DOMException("Aborted", "AbortError"));
  await assert.rejects(oldRequest, /Aborted/);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(oldSendCalls, 1, "finished run's request must never retry inside a newer run");
  assert.equal(run.snapshot().requests, 1, "newer run request count must stay untouched");
  assert.notEqual(run.snapshot().progress, null, "newer run progress must not be cleared");
  assert.equal(run.snapshot().usageIncomplete, false, "newer run must not inherit usageIncomplete");

  releaseNew("fresh");
  assert.equal(await nextRun, "fresh");
});

test("a billable checkpoint re-checks budget after waking and publishes pause-reason upgrades", async () => {
  // Subcase A: $3.50 spent against $1 budget requires 3 Continues ($1 -> $2 -> $3 -> $4) before sending.
  {
    const run = new AgentRun("gpt-6-sol", () => {}, 1);
    let sends = 0;
    const active = run.run(async () => {
      // 350,000 output tokens at $10/M = $3.50.
      run.recordUsage({ input: 0, cachedInput: 0, cacheWriteInput: 0, output: 350_000 });
      return run.request(async () => {
        sends++;
        return "admitted";
      });
    });
    await waitUntil(() => run.snapshot().status === "paused", "should pause at $1");
    assert.equal(sends, 0);
    run.resume(); // limit -> $2 (still < $3.50)
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sends, 0, "one Continue raising limit to $2 must not admit send with $3.50 spent");
    assert.equal(run.snapshot().status, "paused");
    assert.equal(run.snapshot().budget, 2);
    run.resume(); // limit -> $3 (still < $3.50)
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sends, 0, "second Continue raising limit to $3 must still pause with $3.50 spent");
    assert.equal(run.snapshot().status, "paused");
    assert.equal(run.snapshot().budget, 3);
    run.resume(); // limit -> $4 (> $3.50)
    assert.equal(await active, "admitted");
    assert.equal(sends, 1);
    assert.equal(run.snapshot().budget, 4);
  }

  // Subcase B: concurrent billable checkpoint upgrades pause reason to Budget reached and publishes it.
  {
    beginProviderTask(1);
    const published: Array<{ status: string; reason: string }> = [];
    const run = new AgentRun(
      "gpt-6-sol",
      (state) => published.push({ status: state.status, reason: state.reason }),
      1,
    );
    const active = run.run(async () => {
      run.recordUsage({ input: 0, cachedInput: 0, cacheWriteInput: 0, output: 100_000 });
      run.pause("Paused for another reason.");
      const nonBillable = run.checkpoint(false);
      await waitUntil(() => run.snapshot().status === "paused", "did not pause");
      const billable = run.checkpoint(true);
      await Promise.all([nonBillable, billable]);
    });
    await waitUntil(
      () =>
        published.some((entry) => entry.status === "paused" && /Budget reached/.test(entry.reason)),
      "upgraded budget pause reason was never published",
    );
    run.resume();
    await active;
  }
});

test("stop() clears any armed progressTimer so delayed abort emits no extra progress tick", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let publishes = 0;
  const run = new AgentRun("gpt-6-sol", () => {
    publishes++;
  });
  let rejectSend!: (error: Error) => void;
  let started = false;
  const pending = run.run(() =>
    run.request(
      () =>
        new Promise<string>((_resolve, reject) => {
          started = true;
          rejectSend = reject;
          run.updateProgress("text", "chunk before stop");
        }),
    ),
  );
  await Promise.resolve();
  assert.equal(started, true);
  run.stop();
  const afterStop = publishes;
  t.mock.timers.tick(250);
  assert.equal(publishes, afterStop, "stop() must clear any armed progressTimer");
  run.cancel();
  rejectSend(new Error("aborted"));
  await assert.rejects(pending, /aborted/);
});
