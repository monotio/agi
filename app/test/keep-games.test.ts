/**
 * The browser is asked to keep this site's storage once: after the first game
 * a person made or added is saved, or when a person whose games are older than
 * the question opens one. The browser itself is the seam here; the library is
 * the real stored index.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { askToKeepFirstGame, askToKeepOwnGames } from "../src/library/keepGames.ts";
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

/** One browser's local storage, shared by its tabs. */
function storage(t: { after(callback: () => void): void }, full = false): Map<string, string> {
  const items = new Map<string, string>();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (full) throw new DOMException("full", "QuotaExceededError");
        items.set(key, value);
      },
    },
  });
  return items;
}

/** A browser that refuses, and counts how often it was asked. */
function refusing(t: { after(callback: () => void): void }): () => number {
  let asked = 0;
  browser(t, {
    persisted: () => Promise.resolve(false),
    persist: () => {
      asked++;
      return Promise.resolve(false);
    },
  });
  return () => asked;
}

test("a person who already has games is asked at the first one they open, and a refusal is an answer", async (t) => {
  storage(t);
  const asked = refusing(t);
  const tutorial = game("tutorial", "catalog");
  const games = [tutorial, game("one", "authored"), game("two", "zip")];
  await askToKeepOwnGames(tutorial.projectId, games);
  assert.equal(asked(), 0, "a built-in game can be opened again from the site");
  await askToKeepOwnGames(games[1]!.projectId, games);
  assert.equal(asked(), 1);
  await askToKeepOwnGames(games[1]!.projectId, games);
  await askToKeepOwnGames(games[2]!.projectId, games);
  assert.equal(asked(), 1);
});

test("two tabs that open a game together ask once", async (t) => {
  storage(t);
  const asked = refusing(t);
  const games = [game("one", "authored")];
  await Promise.all([
    askToKeepOwnGames(games[0]!.projectId, games),
    askToKeepOwnGames(games[0]!.projectId, games),
  ]);
  assert.equal(asked(), 1);
});

test("the first game's question is not repeated when that game opens or replaces a deleted library", async (t) => {
  const items = storage(t);
  const asked = refusing(t);
  const first = game("first", "authored");
  await askToKeepFirstGame(first.projectId, [first]);
  await askToKeepOwnGames(first.projectId, [first]);
  assert.equal(asked(), 1);
  // Every game was removed in the app, then a new one was made.
  const again = game("again", "authored");
  await askToKeepFirstGame(again.projectId, [again]);
  assert.equal(asked(), 1);
  // The browser deleted the site's storage, and the answer with it.
  items.clear();
  await askToKeepFirstGame(again.projectId, [again]);
  assert.equal(asked(), 2);
});

test("storage too full to remember the question never puts it at every visit", async (t) => {
  storage(t, true);
  const asked = refusing(t);
  const games = [game("one", "authored"), game("two", "authored")];
  await askToKeepOwnGames(games[0]!.projectId, games);
  assert.equal(asked(), 0);
});
