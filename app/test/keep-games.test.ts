/**
 * The browser is asked to keep this site's storage once: after the first game
 * a person made or added is saved. The browser itself is the seam here; the
 * library is the real stored index.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { askToKeepFirstGame } from "../src/library/keepGames.ts";
import type { CachedGameMeta } from "../src/project/gameTypes.ts";
import { testProjectId, testRevision } from "./identity.ts";

const game = (id: string, source: "authored" | "zip" | "remix" | "catalog"): CachedGameMeta => ({
  projectId: testProjectId(id),
  title: id,
  authoredAt: "",
  library: {
    version: 1,
    revision: testRevision(id),
    source,
    validation: { status: "ready", message: "" },
  },
});

function browser(
  t: { after(callback: () => void): void },
  storage: Partial<StorageManager> | undefined,
): void {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
    else Reflect.deleteProperty(globalThis, "navigator");
  });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { storage } });
}

for (const source of ["authored", "zip", "remix"] as const)
  test(`the first ${source} game asks the browser to keep it, and later games do not`, async (t) => {
    let asked = 0;
    browser(t, {
      persisted: () => Promise.resolve(false),
      persist: () => {
        asked++;
        return Promise.resolve(false);
      },
    });
    const tutorial = game("tutorial", "catalog");
    const first = game("first", source);
    await askToKeepFirstGame(tutorial.projectId, [tutorial]);
    assert.equal(asked, 0, "a built-in game can be opened again from the site");
    await askToKeepFirstGame(first.projectId, [tutorial, first]);
    assert.equal(asked, 1);
    const second = game("second", source);
    await askToKeepFirstGame(second.projectId, [tutorial, first, second]);
    assert.equal(asked, 1, "a refusal is an answer, so the next game asks nothing");
  });

test("a browser that already keeps this storage is not asked", async (t) => {
  let asked = 0;
  browser(t, {
    persisted: () => Promise.resolve(true),
    persist: () => {
      asked++;
      return Promise.resolve(true);
    },
  });
  const first = game("first", "authored");
  await askToKeepFirstGame(first.projectId, [first]);
  assert.equal(asked, 0);
});

test("saving a game goes on where the browser cannot keep storage or throws", async (t) => {
  const first = game("first", "authored");
  browser(t, undefined);
  await askToKeepFirstGame(first.projectId, [first]);
  browser(t, { persisted: () => Promise.reject(new Error("blocked")) });
  await askToKeepFirstGame(first.projectId, [first]);
  browser(t, {
    persisted: () => Promise.resolve(false),
    persist: () => Promise.reject(new TypeError("not a secure context")),
  });
  await askToKeepFirstGame(first.projectId, [first]);
});
