import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { ProjectId } from "../../src/gameIdentity.ts";
import { loadAuthoredGameWithHistoryLifetime } from "../src/project/gameStorage.ts";
import { prepareLocalProject } from "../src/project/localProject.ts";
import { openProjectSession } from "../src/project/projectSession.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { installWebLocksFixture } from "./webLocksFixture.ts";

/** The stand-in browser storage a saved game needs; returns its IndexedDB records. */
export function installSavedGameStorage() {
  installWebLocksFixture();
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() {
        return values.size;
      },
      key: (index: number) => [...values.keys()][index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    },
  });
  return installIndexedDbFixture();
}

/** Save a new game made of the plain template and return its id. */
export async function newSavedGame(title: string): Promise<ProjectId> {
  const game = prepareLocalProject({ title, kind: "boilerplate" });
  await game.save();
  return game.projectId;
}

export async function storedGame(projectId: ProjectId) {
  const stored = await loadAuthoredGameWithHistoryLifetime(projectId);
  assert.ok(stored?.lifetime);
  return { data: stored.data, lifetime: stored.lifetime };
}

/**
 * Open a saved game as Create does, with a running game that takes every change. `loaded` opens
 * what an earlier read of the store returned.
 */
export async function openSavedGame(
  t: TestContext,
  projectId: ProjectId,
  loaded?: Awaited<ReturnType<typeof storedGame>>,
) {
  const { data, lifetime } = loaded ?? (await storedGame(projectId));
  const session = openProjectSession({
    data,
    lifetime,
    admission: {
      runToken: crypto.randomUUID(),
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  t.after(() => session.dispose());
  await session.drafts().ready;
  return session;
}
