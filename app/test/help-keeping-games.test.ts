// Help tells a creator where their games are and how to keep a copy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { HELP_SECTIONS } from "../src/shell/helpContent.ts";

test("Help says games live in this browser, Safari's limit and the backup", () => {
  const topic = HELP_SECTIONS.find((section) => section.id === "games")?.topics.find(
    ({ id }) => id === "keep",
  );
  const text = topic?.body.join(" ") ?? "";
  assert.match(text, /stored in this browser/);
  assert.match(text, /Safari can delete them after seven days of Safari use without a visit/);
  assert.match(text, /Project file is your backup/);
});
