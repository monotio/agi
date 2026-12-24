import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { reachedTests } from "../scripts/changed-tests.mjs";

const sources = {
  "src/a.ts": 'import { b } from "./b.ts";',
  "src/b.ts": "export const b = 1;",
  "app/src/Panel.vue": '<script setup>\nimport { a } from "../../src/a.ts";\n</script>',
  "app/src/panel.worker.ts": 'export * from "../../src/b.ts";',
  "test/files.ts": 'import { readFileSync } from "node:fs";',
  "test/a.test.ts": 'import { a } from "../src/a.ts";',
  "test/c.test.ts": 'import {\n  c,\n} from "../src/c.ts";',
  "test/docs.test.ts": 'import { files } from "./files.ts";',
  "test/fixtures.ts": 'import { readFileSync } from "node:fs";',
  "test/kq1.test.ts": 'import { game } from "./fixtures.ts";',
  "test/walkthroughs-a.test.ts": 'import { a } from "../src/a.ts";',
  "app/test/panel.test.ts": 'const panel = await import("../src/Panel.vue");',
  "app/test/worker.test.ts": 'new Worker(new URL("../src/panel.worker.ts", import.meta.url));',
  "app/test/named.test.ts": "const module = await import(`../src/${name}.ts`);",
};
/** These have inputs that their imports do not show, so every change runs them. */
const always = ["test/docs.test.ts", "app/test/named.test.ts"];

function assertReached(changed: string[], expected: string[]) {
  assert.deepEqual(reachedTests(sources, changed).sort(), [...always, ...expected].sort());
}

test("a change runs every unit test that imports it, directly or through other files", () => {
  assertReached(
    ["src/b.ts"],
    ["test/a.test.ts", "app/test/panel.test.ts", "app/test/worker.test.ts"],
  );
  assertReached(["app/src/Panel.vue"], ["app/test/panel.test.ts"]);
  assertReached(["app/test/worker.test.ts"], ["app/test/worker.test.ts"]);
});

test("deleting a file runs the tests that still import it", () => {
  assertReached(["src/c.ts"], ["test/c.test.ts"]);
});

test("a change that no test imports runs the tests that read files themselves", () => {
  assertReached(["docs/testing.md"], []);
  assertReached(["games/adventure-department/GAME.JSON"], ["test/kq1.test.ts"]);
});

test("moving a guide that Help links runs the test that looks for it", () => {
  const guides = "app/test/help-guides.test.ts";
  const text = readFileSync(new URL(`../${guides}`, import.meta.url), "utf8");
  assert.deepEqual(reachedTests({ [guides]: text }, ["docs/create.md"]), [guides]);
});
