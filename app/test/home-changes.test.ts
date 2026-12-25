import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  loadAuthoredGame,
  renameAuthoredGame,
  saveAuthoredGame,
  setLibraryGameProfile,
  setStoredRoomGeneration,
} from "../src/project/gameStorage.ts";
import type * as ProjectOwner from "../src/project/projectOwner.ts";
import { waitUntil } from "./async.ts";
import { testProjectId } from "./identity.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { installWebLocksFixture } from "./webLocksFixture.ts";

// Home can rename a game and change its computer profile and its room setting. A tab that edits the
// game saves over what it opened, so Home leaves the game alone until that tab closes it.
installIndexedDbFixture();
installWebLocksFixture();
const values = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  },
});

/** Open the game in another tab, which shares locks with this one and no memory. */
async function openElsewhere(t: TestContext, projectId: ReturnType<typeof testProjectId>) {
  const path = "../src/project/projectOwner.ts?another-tab";
  const { createProjectOwner } = (await import(path)) as typeof ProjectOwner;
  const tab = createProjectOwner(async () => {});
  t.after(() => tab.keepOnly());
  await tab.take(projectId);
  return { close: () => tab.keepOnly() };
}

for (const [name, change, read] of [
  [
    "the name",
    (id) => renameAuthoredGame(id, "Harbour"),
    (game) => [game.title, "Garden", "Harbour"],
  ],
  [
    "the computer profile",
    (id) => setLibraryGameProfile(id, "2.411"),
    (game) => [game.library?.profile, undefined, "2.411"],
  ],
  [
    "the room setting",
    (id) => setStoredRoomGeneration(id, true),
    (game) => [game.roomGeneration, undefined, true],
  ],
] satisfies [
  string,
  (id: ReturnType<typeof testProjectId>) => Promise<unknown>,
  (game: NonNullable<Awaited<ReturnType<typeof loadAuthoredGame>>>) => unknown[],
][])
  test(`Home changes ${name} of a game once no other tab has it open`, async (t) => {
    const projectId = testProjectId(`home-${name.replaceAll(" ", "-")}`);
    await saveAuthoredGame(projectId, {
      title: "Garden",
      files: { "VOL.0": Uint8Array.of(1, 2) },
      words: [],
    });
    const before = (await loadAuthoredGame(projectId))!;
    const editor = await openElsewhere(t, projectId);
    await assert.rejects(change(projectId), {
      message: "This game is open in another tab. Close that tab, then try again.",
    });
    const refused = (await loadAuthoredGame(projectId))!;
    // The same generation: the other tab's next save meets the game it opened.
    assert.equal(refused.generation, before.generation);
    const [kept, original] = read(refused);
    assert.equal(kept, original);
    editor.close();
    await waitUntil(
      async () => (await navigator.locks.query()).held!.length === 0,
      "the other tab still has the game open",
    );
    await change(projectId);
    const [changed, , wanted] = read((await loadAuthoredGame(projectId))!);
    assert.equal(changed, wanted);
  });
