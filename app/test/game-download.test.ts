/**
 * What a finished download says: a file named after the game that Windows and
 * macOS both accept, and an exits note only for exits to rooms the game does
 * not have.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createStarterProject } from "../../src/authoring/starterProject.ts";
import { openContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { downloadName } from "../src/library/downloadName.ts";
import { findUnbuiltExitsInFiles } from "../src/world/unbuiltExits.ts";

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

const exits = (files: Record<string, Uint8Array>): number[][] =>
  findUnbuiltExitsInFiles(files, profile).map(({ from, to }) => [from, to]);

for (const kind of ["starter", "boilerplate"] as const)
  test(`the ${kind} starting code gives no exits note`, () => {
    assert.deepEqual(exits(edited(kind, {})), []);
    assert.deepEqual(exits(edited(kind, { 2: "return;", 1: "new.room(2); return;" })), []);
  });

test("an exit to an unbuilt room is listed beside the starting code", () => {
  assert.deepEqual(exits(edited("starter", { 1: "if (isset(f5)) { new.room(7); } return;" })), [
    [1, 7],
  ]);
  assert.deepEqual(exits(edited("starter", { 1: null })), [[0, 1]], "the game opens in room 1");
});
