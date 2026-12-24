import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { DEADLINES } from "./deadlines.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

test("the unit test output names failures only and says that skips are normal", () => {
  const folder = mkdtempSync(join(tmpdir(), "agi-reporter-"));
  try {
    const file = join(folder, "sample.test.mjs");
    writeFileSync(
      file,
      `import assert from "node:assert/strict";
import { describe, test } from "node:test";
test("passes quietly", () => {});
test("needs a game", { skip: "Place your own game files in games/x/ to run this test." }, () => {});
describe("a game's tests", { skip: "Place your own game files in games/y/ to run this test." }, () => {});
test("parent", (t) => t.test("the hero walks", () => assert.equal(1, 2, "no step")));
`,
    );
    const { NODE_TEST_CONTEXT: _, ...env } = process.env;
    const { status, stdout } = spawnSync(
      process.execPath,
      ["--test", `--test-reporter=${join(root, "scripts/test-reporter.mjs")}`, file],
      { cwd: folder, env, encoding: "utf8", timeout: DEADLINES.childProcess },
    );
    assert.equal(status, 1);
    assert.deepEqual(stdout.match(/^✖ .*/gm), ["✖ the hero walks"]);
    assert.match(stdout, /location: .*sample\.test\.mjs:6:/);
    assert.match(stdout, /no step/);
    assert.doesNotMatch(stdout, /passes quietly|needs a game/);
    assert.match(
      stdout,
      /^Tests: 1 passed, 1 failed, 2 skipped .*games\/: 2, .*normal without them.*\n$/m,
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
