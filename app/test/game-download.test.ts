/**
 * What a finished download says: a file named after the game that Windows and
 * macOS both accept, and an exits note only for LOGIC the scan could not
 * follow in the creator's own work.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createStarterProject } from "../../src/authoring/starterProject.ts";
import { openContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { inspectDownloadExits } from "../src/library/downloadExits.ts";
import { downloadName } from "../src/library/downloadName.ts";

test("a download is named after the game", () => {
  assert.equal(downloadName("My adventure", "project"), "My adventure-project.zip");
  assert.equal(downloadName("My adventure", "game"), "My adventure-game.zip");
  assert.equal(downloadName("Äventyret på ön 🏝️ 2.0", "game"), "Äventyret på ön 🏝️ 2.0-game.zip");
});

test("a download name leaves out what Windows and macOS refuse", () => {
  const names: [title: string, name: string][] = [
    ['Who? "Me" <or> you|them*', "Who Me or you them-game.zip"],
    ["AC/DC: C:\\Games\\..\\Quest", "AC DC C Games .. Quest-game.zip"],
    ["Line\none\ttab\u0000\u007f", "Line one tab-game.zip"],
    ["  ..hidden. . ", "hidden-game.zip"],
    // A right-to-left mark can make "gpj.exe" read as "exe.jpg".
    ["quest\u202egpj.exe", "questgpj.exe-game.zip"],
    // Windows reads a device name up to the first dot.
    ["CON.dungeon", "CON dungeon-game.zip"],
    ["CON.. .dungeon", "CON dungeon-game.zip"],
    ["lpt1 . txt", "lpt1 txt-game.zip"],
    ["Console.quest", "Console.quest-game.zip"],
    ["\ud800", "Untitled-game.zip"],
    ["???", "Untitled-game.zip"],
    ["", "Untitled-game.zip"],
  ];
  for (const [title, name] of names) assert.equal(downloadName(title, "game"), name);
});

test("a long title still fits a file name", () => {
  const bytes = (name: string): number => new TextEncoder().encode(name).length;
  const plain = downloadName("a".repeat(160), "project");
  assert.match(plain, /^a+-project\.zip$/);
  for (const title of ["a".repeat(160), "🏰".repeat(160), "word ".repeat(40)]) {
    const name = downloadName(title, "project");
    assert.ok(bytes(name) <= 255, `${bytes(name)} bytes`);
    assert.ok(name.isWellFormed(), "a character is never cut in half");
    assert.doesNotMatch(name, /[ .]-project/);
  }
});

const profile = createStarterProject("starter").profileId;
function edited(
  kind: "starter" | "boilerplate",
  logics: Record<number, string | null>,
): Record<string, Uint8Array> {
  const game = openContainer(createStarterProject(kind).files());
  game.putResources(
    Object.entries(logics).map(([num, source]) => ({
      kind: "logic",
      num: Number(num),
      payload: source === null ? null : assembleLogic(source, { dictionary: new Map() }).payload,
    })),
  );
  return Object.fromEntries(game.files);
}

for (const kind of ["starter", "boilerplate"] as const)
  test(`the ${kind} starting code gives no exits note`, () => {
    assert.deepEqual(inspectDownloadExits(edited(kind, {}), profile), {
      status: "complete",
      exits: [],
      unresolvedCount: 0,
    });
    assert.equal(
      inspectDownloadExits(edited(kind, { 2: "return;", 1: "new.room(2); return;" }), profile)
        .status,
      "complete",
      "a room the scan can follow does not bring the note back",
    );
  });

test("the exits note stays for code the creator wrote or changed", () => {
  const status = (logics: Record<number, string | null>) =>
    inspectDownloadExits(edited("starter", logics), profile).status;
  assert.equal(status({ 1: "new.room.v(v40); return;" }), "incomplete", "a room of their own");
  assert.equal(
    status({ 0: "new.room.v(v0); call.v(v0); return;" }),
    "incomplete",
    "a changed LOGIC 0",
  );
  assert.equal(status({ 1: null }), "incomplete", "the starting code opens room 1");
});

test("an exit to an unbuilt room is still listed beside the starting code", () => {
  const scan = inspectDownloadExits(
    edited("starter", { 1: "if (isset(f5)) { new.room(7); } return;" }),
    profile,
  );
  assert.deepEqual(
    scan.exits.map(({ from, to }) => [from, to]),
    [[1, 7]],
  );
});
