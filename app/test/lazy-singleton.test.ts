import assert from "node:assert/strict";
import { test } from "node:test";
import { createLazySingleton } from "../src/engine/lazySingleton.ts";

test("concurrent callers coalesce onto a single in-flight load and cache the fulfilled value", async () => {
  const deferred = Promise.withResolvers<{ id: string }>();
  let calls = 0;
  const singleton = createLazySingleton(() => {
    calls++;
    return deferred.promise;
  });

  assert.equal(singleton.peek(), undefined);
  assert.equal(singleton.pending(), undefined);

  const first = singleton.load();
  const second = singleton.load();
  assert.equal(calls, 1, "concurrent callers share one loader invocation");
  assert.equal(first, second, "concurrent callers receive the same in-flight promise");
  assert.equal(singleton.pending(), first);
  assert.equal(singleton.peek(), undefined);

  const value = { id: "audio-engine" };
  deferred.resolve(value);
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, value);
  assert.equal(b, value);
  assert.equal(singleton.peek(), value);
  assert.equal(singleton.pending(), undefined);

  const third = await singleton.load();
  assert.equal(third, value);
  assert.equal(calls, 1, "fulfilled value stays cached across subsequent calls");
});

test("a transient rejection clears the cached slot so the next caller retries cleanly", async () => {
  const firstAttempt = Promise.withResolvers<string>();
  const secondAttempt = Promise.withResolvers<string>();
  let calls = 0;
  const singleton = createLazySingleton(() => {
    calls++;
    return calls === 1 ? firstAttempt.promise : secondAttempt.promise;
  });

  const callerA = singleton.load();
  const callerB = singleton.load();
  assert.equal(calls, 1);

  firstAttempt.reject(new Error("chunk fetch failed"));
  await assert.rejects(callerA, /chunk fetch failed/);
  await assert.rejects(callerB, /chunk fetch failed/);
  assert.equal(singleton.peek(), undefined);
  assert.equal(singleton.pending(), undefined);

  const callerC = singleton.load();
  assert.equal(calls, 2, "next caller retries after rejection");
  assert.equal(singleton.pending(), callerC);

  secondAttempt.resolve("loaded-module");
  assert.equal(await callerC, "loaded-module");
  assert.equal(singleton.peek(), "loaded-module");
  assert.equal(singleton.pending(), undefined);
});

test("repeated rejections and synchronous factory throws never poison future retries", async () => {
  let calls = 0;
  const singleton = createLazySingleton<number>(() => {
    calls++;
    if (calls === 1) throw new Error("sync throw");
    if (calls === 2) return Promise.reject(new Error("first async failure"));
    if (calls === 3) return Promise.reject(new Error("second async failure"));
    return Promise.resolve(42);
  });

  await assert.rejects(singleton.load(), /sync throw/);
  assert.equal(singleton.pending(), undefined);
  await assert.rejects(singleton.load(), /first async failure/);
  assert.equal(singleton.pending(), undefined);
  await assert.rejects(singleton.load(), /second async failure/);
  assert.equal(singleton.pending(), undefined);

  assert.equal(await singleton.load(), 42);
  assert.equal(calls, 4);
  assert.equal(singleton.peek(), 42);
});

test("void singletons cache their fulfilled undefined result without reloading", async () => {
  let calls = 0;
  const singleton = createLazySingleton<void>(async () => {
    calls++;
  });

  await singleton.load();
  await singleton.load();
  assert.equal(calls, 1);
  assert.equal(singleton.peek(), undefined);
  assert.equal(singleton.pending(), undefined);
});

test("reset clears fulfilled values and fences stale in-flight completions", async () => {
  const stale = Promise.withResolvers<string>();
  const fresh = Promise.withResolvers<string>();
  let calls = 0;
  const singleton = createLazySingleton(() => {
    calls++;
    return calls === 1 ? stale.promise : fresh.promise;
  });

  const first = singleton.load();
  assert.equal(singleton.pending(), first);
  singleton.reset();
  assert.equal(singleton.pending(), undefined);
  assert.equal(singleton.peek(), undefined);

  const second = singleton.load();
  assert.equal(calls, 2);
  assert.notEqual(second, first);

  // Stale load resolving after reset must not clobber the newer in-flight load or cache.
  stale.resolve("stale-value");
  assert.equal(await first, "stale-value");
  assert.equal(singleton.peek(), undefined);
  assert.equal(singleton.pending(), second);

  fresh.resolve("fresh-value");
  assert.equal(await second, "fresh-value");
  assert.equal(singleton.peek(), "fresh-value");

  // Resetting a fulfilled value allows a fresh load.
  singleton.reset();
  assert.equal(singleton.peek(), undefined);
  assert.equal(singleton.pending(), undefined);
});

test("reset called synchronously inside the factory prevents caching the abandoned promise", async () => {
  const deferred = Promise.withResolvers<string>();
  let calls = 0;
  const singleton = createLazySingleton<string>(() => {
    calls++;
    if (calls === 1) {
      singleton.reset();
      return deferred.promise;
    }
    return Promise.resolve("after-reset");
  });

  const abandoned = singleton.load();
  assert.equal(singleton.pending(), undefined);
  deferred.resolve("abandoned-value");
  assert.equal(await abandoned, "abandoned-value");
  assert.equal(singleton.peek(), undefined);

  assert.equal(await singleton.load(), "after-reset");
  assert.equal(singleton.peek(), "after-reset");
});
