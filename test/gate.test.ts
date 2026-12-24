import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { firstFailure, gateStages, runStages } from "../scripts/gate.mjs";
import { reworkedFiles } from "../scripts/rework.mjs";
import { DEADLINES } from "./deadlines.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

function stage(name: string, size: number, after: string[] = []) {
  return { name, size, after, command: "" };
}

/** Runs stages by hand: `finish` ends one, and `started` lists them in order. */
function harness(stages: ReturnType<typeof stage>[], workers: number) {
  const started: string[] = [];
  const ends = new Map<string, (ok: boolean) => void>();
  const outcomes = runStages(stages, workers, ({ name }) => {
    started.push(name);
    return new Promise<boolean>((resolve) => ends.set(name, resolve));
  });
  const finish = async (name: string, ok = true) => {
    ends.get(name)!(ok);
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { started, finish, outcomes };
}

test("the gate starts with the walkthroughs, ends with performance alone and runs all of `npm run check`", () => {
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  const names = gateStages(16).map(({ name }) => name);
  assert.equal(names[0], "test:walkthroughs");
  // Only these take the whole computer, and nothing may start after them.
  assert.deepEqual(
    gateStages(16)
      .slice(-3)
      .map(({ name, size }) => [name, size]),
    [
      ["performance", 16],
      ["performance-production", 16],
      ["storage", 16],
    ],
  );
  const steps = scripts["check"]!.split(" ").filter((word) => word in scripts);
  assert.ok(steps.length > 10);
  assert.deepEqual(
    steps.filter((step) => !names.includes(step)),
    [],
  );
});

test("every stage fits a gate with a single worker, and waits only for an earlier stage", () => {
  for (const workers of [1, 4, 16]) {
    const seen = new Set<string>();
    for (const { name, size, after } of gateStages(workers)) {
      assert.ok(size >= 1 && size <= workers, `${name} takes ${size} of ${workers}`);
      assert.ok(after.every((earlier: string) => seen.has(earlier)));
      seen.add(name);
    }
  }
});

test("no two browser suites share a port, and so a folder for screenshots and traces", () => {
  const ports = gateStages(4)
    .filter(({ command }) => command.includes("e2e"))
    .map(({ env }) => env?.AGI_E2E_PORT);
  assert.equal(ports.length, 7);
  assert.equal(new Set(ports).size, 7, ports.join());
});

test("the last line says when files were not committed, and an edit during the run fails it", () => {
  const cwd = mkdtempSync(join(tmpdir(), "agi-gate-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd });
  const gate = (stage: string) => {
    const run = spawnSync(process.execPath, ["scripts/gate.mjs", stage], {
      cwd,
      encoding: "utf8",
      timeout: DEADLINES.childProcess,
    });
    return { status: run.status, last: run.stdout.trim().split("\n").at(-1) };
  };
  try {
    cpSync(join(root, "scripts/gate.mjs"), join(cwd, "scripts/gate.mjs"));
    cpSync(join(root, "scripts/rework.mjs"), join(cwd, "scripts/rework.mjs"));
    cpSync(join(root, "scripts/turn.mjs"), join(cwd, "scripts/turn.mjs"));
    writeFileSync(join(cwd, ".gitignore"), ".local\nnode_modules\n");
    mkdirSync(join(cwd, "node_modules/.cache"), { recursive: true });
    writeFileSync(join(cwd, "node_modules/.cache/eslint.json"), "[]");
    writeFileSync(join(cwd, "note.txt"), "committed\n");
    const edit = `node -e "require('fs').appendFileSync('note.txt', 'more')"`;
    const scripts = { check: "npm run lint && npm run edit", lint: "node -v", edit };
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({ scripts: { ...scripts, "test:walkthroughs": "node -v" } }),
    );
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "start");
    const clean = gate("lint");
    assert.match(clean.last!, /^Passed for [0-9a-f]{12}: lint\./);
    // Lint, type and format results that an earlier run kept are not taken over.
    assert.deepEqual(readdirSync(join(cwd, "node_modules/.cache")), []);
    writeFileSync(join(cwd, "note.txt"), "edited\n");
    const dirty = gate("lint");
    assert.equal(dirty.status, 0);
    assert.match(dirty.last!, /^Passed for [0-9a-f]{12} with files that are not committed: lint\./);
    const editedAgain = gate("edit");
    assert.equal(editedAgain.status, 1);
    assert.match(editedAgain.last!, /files changed during the run/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a large stage starts as soon as there is room, and small ones fill the rest", async () => {
  const run = harness([stage("tapes", 2), stage("browser", 3), stage("lint", 1)], 4);
  assert.deepEqual(run.started, ["tapes", "lint"]);
  await run.finish("lint");
  await run.finish("tapes");
  assert.deepEqual(run.started, ["tapes", "lint", "browser"]);
  await run.finish("browser");
  assert.equal((await run.outcomes).get("browser"), true);
});

test("performance runs alone, one suite at a time, after everything else", async () => {
  const run = harness([stage("lint", 1), stage("perf", 4), stage("bench", 4)], 4);
  assert.deepEqual(run.started, ["lint"]);
  await run.finish("lint");
  assert.deepEqual(run.started, ["lint", "perf"]);
  await run.finish("perf");
  assert.deepEqual(run.started, ["lint", "perf", "bench"]);
  await run.finish("bench");
  await run.outcomes;
});

test("a failed build leaves its browser checks out and the other stages running", async () => {
  const run = harness([stage("build", 1), stage("production", 1, ["build"]), stage("lint", 1)], 4);
  await run.finish("build", false);
  await run.finish("lint");
  assert.deepEqual(run.started, ["build", "lint"]);
  assert.deepEqual(Object.fromEntries(await run.outcomes), {
    build: false,
    lint: true,
    production: false,
  });
});

test("a failed stage is summed up by its first failing test", () => {
  assert.equal(
    firstFailure("✖ the hero walks\n  location: test/a.test.ts:12:1\n  Error: no\n\n✖ later\n"),
    "✖ the hero walks (test/a.test.ts:12:1)",
  );
  assert.equal(
    firstFailure(
      "[WebServer] error: noise\n  ✓  1 a\n\n  1) [chromium] › e2e/a.spec.ts:14:1 › title\n",
    ),
    "1) [chromium] › e2e/a.spec.ts:14:1 › title",
  );
  assert.equal(
    firstFailure("src/a.ts(3,5): error TS2345: no\n"),
    "src/a.ts(3,5): error TS2345: no",
  );
  assert.equal(
    firstFailure("\n/agi/src/a.ts\n  3:5  error  No enums  no-restricted-syntax\n\n✖ 1 problem\n"),
    "3:5  error  No enums  no-restricted-syntax (/agi/src/a.ts)",
  );
  assert.equal(firstFailure("one\nlast words\n\n"), "last words");
});

test("a file is reported once three commits rewrote lines the same branch wrote", () => {
  const cwd = mkdtempSync(join(tmpdir(), "agi-rework-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  const commit = (loop: string, steady: string) => {
    writeFileSync(join(cwd, "src/loop.ts"), loop);
    writeFileSync(join(cwd, "src/steady.ts"), steady);
    git("add", ".");
    git("commit", "-q", "--allow-empty", "-m", "step");
    return git("rev-parse", "HEAD");
  };
  const lines = (text: string) => `${text} 1\n${text} 2\n${text} 3\n`;
  try {
    git("init", "-q");
    mkdirSync(join(cwd, "src"));
    const base = commit(lines("released"), lines("released"));
    // The first change rewrites released lines, and the steady file only grows.
    commit(lines("a"), lines("released") + lines("a"));
    const fixes = ["b", "c"].map((text, index) =>
      commit(lines(text), lines("released") + lines("a").repeat(index + 2)),
    );
    assert.deepEqual(reworkedFiles(base, { cwd }), []);
    fixes.push(commit(lines("d"), lines("released") + lines("a").repeat(4)));
    assert.deepEqual(reworkedFiles(base, { cwd }), [{ file: "src/loop.ts", commits: fixes }]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
