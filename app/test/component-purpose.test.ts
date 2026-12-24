import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { componentPurpose } from "../src/ui/componentPurpose.ts";

// ui-gallery.html lists the shared components with these sentences, so a contributor finds the
// one that exists before writing another.
test("every shared component says in one sentence what it is for", () => {
  const folder = new URL("../src/ui/", import.meta.url);
  const silent = readdirSync(folder)
    .filter((name) => name.endsWith(".vue"))
    .filter((name) => !componentPurpose(readFileSync(new URL(name, folder), "utf8")));
  assert.deepEqual(silent, []);
});
