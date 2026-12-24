// Help links the project's own guides.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { HELP_SECTIONS } from "../src/shell/helpContent.ts";

test("Help links the guides for making and opening games, and each exists", () => {
  const links = HELP_SECTIONS.flatMap(({ topics }) => topics.flatMap((topic) => topic.links ?? []));
  assert.deepEqual(
    links.map(({ label }) => label),
    [
      "Build your first game",
      "LOGIC cookbook",
      "Create guide",
      "LOGIC reference",
      "Existing games and troubleshooting",
    ],
  );
  for (const { href } of links) {
    const path = href.replace("https://github.com/monotio/agi/blob/main/", "../../");
    assert.ok(existsSync(new URL(path, import.meta.url)), href);
  }
});
