// Help links the project's own guides, and both name what the app offers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { HELP_SECTIONS } from "../src/shell/helpContent.ts";
import { ROOM_ACTION_LABELS } from "../src/studio/workspace/guidedActions.ts";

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

test("Help, the README and the Create guide name every download and everything Add writes", () => {
  const read = (path: string) =>
    readFileSync(new URL(`../../${path}`, import.meta.url), "utf8").replace(/\s+/g, " ");
  const dialog = read("app/src/home/GameDownloadDialog.vue");
  const downloads = [...dialog.matchAll(/ name: "([^"]+)", about:/g)].map((match) => match[1]!);
  assert.deepEqual(downloads, ["Project file", "Playable game", "Source files"]);
  const help = JSON.stringify(HELP_SECTIONS);
  const guide = read("docs/create.md");
  for (const name of downloads)
    for (const [place, text] of Object.entries({ help, guide, readme: read("README.md") }))
      assert.ok(text.includes(name), `${place}: ${name}`);
  for (const name of Object.values(ROOM_ACTION_LABELS))
    for (const [place, text] of Object.entries({ help, guide }))
      assert.ok(text.includes(name), `${place}: ${name}`);
});
