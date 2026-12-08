import assert from "node:assert/strict";
import { test } from "node:test";
import { runWatched } from "./watchdog.ts";

const REPO_ROOT = new URL("..", import.meta.url);
const WATCHDOG_URL = new URL("./watchdog.ts", import.meta.url).href;

test("normal completion requires a ready line boundary and trims stdout after it", async () => {
  const run = await runWatched(
    `
    import { writeSync } from "node:fs";
    writeSync(1, "already\\nstill not ready\\n");
    writeSync(1, "ready\\n");
    writeSync(1, "payload\\nready\\nkept\\n");
  `,
    { cwd: REPO_ROOT, limitMs: 3_000 },
  );
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.timedOut, null);
  assert.equal(run.stdout, "payload\nready\nkept\n");
  assert.equal(run.ready, true);
  assert.equal(run.stderr, "");
});

test("a tight synchronous loop after ready triggers the work deadline", async () => {
  const run = await runWatched(
    `
    import { writeSync } from "node:fs";
    writeSync(1, "ready\\n");
    for (;;) {}
  `,
    { cwd: REPO_ROOT, limitMs: 200 },
  );
  assert.equal(run.ready, true);
  assert.equal(run.timedOut, "work");
  assert.equal(run.code, null);
});

test("a script that never prints ready reports ready false and empty stdout", async () => {
  const run = await runWatched(
    `
    import { writeSync } from "node:fs";
    writeSync(1, "already\\nnot ready\\n");
  `,
    { cwd: REPO_ROOT, limitMs: 3_000 },
  );
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.timedOut, null);
  assert.equal(run.stdout, "");
  assert.equal(run.ready, false);
});

test("a child that fails before ready returns its exit code and stderr", async () => {
  const run = await runWatched(
    `
    import { writeSync } from "node:fs";
    writeSync(2, "startup failure\\n");
    process.exit(3);
  `,
    { cwd: REPO_ROOT, limitMs: 3_000 },
  );
  assert.equal(run.code, 3);
  assert.equal(run.timedOut, null);
  assert.equal(run.ready, false);
  assert.equal(run.stdout, "");
  assert.equal(run.stderr, "startup failure\n");
});

test("a child that hangs before ready triggers the imports deadline", async () => {
  const run = await runWatched("for (;;) {}", {
    cwd: REPO_ROOT,
    limitMs: 3_000,
    importsLimitMs: 150,
  });
  assert.equal(run.ready, false);
  assert.equal(run.timedOut, "imports");
  assert.equal(run.code, null);
  assert.equal(run.stdout, "");
});

test("a spawn error rejects and clears its startup timer", async () => {
  const missingCwd = new URL("./nonexistent-watchdog-cwd/", import.meta.url).href;
  const run = await runWatched(
    `
    import { writeSync } from "node:fs";
    import { runWatched } from ${JSON.stringify(WATCHDOG_URL)};
    writeSync(1, "ready\\n");
    try {
      await runWatched("", { cwd: new URL(${JSON.stringify(missingCwd)}), limitMs: 200 });
      writeSync(1, "unexpected-success");
    } catch (error) {
      writeSync(1, "caught:" + error.code);
    }
  `,
    { cwd: REPO_ROOT, limitMs: 3_000 },
  );
  assert.equal(run.timedOut, null, "spawn failure must not leak the startup timer");
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.ready, true);
  assert.equal(run.stdout, "caught:ENOENT");
});
