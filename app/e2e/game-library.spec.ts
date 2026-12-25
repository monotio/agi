import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TUTORIAL_LOGIC_SOURCES } from "../../games/adventure-department/game.ts";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { providerReply } from "../../test/provider-stream.ts";
import { buildProjectZip } from "../src/archive/projectArchive.ts";
import { buildZip } from "../src/archive/zip.ts";
import { testProjectId } from "../test/identity.ts";
import {
  agentAsksFirst,
  configureAi,
  enterCreateMode,
  gameHint,
  isolateStorage,
  openLibraryActions,
  openWorkspaceAgent,
  savedGameCard,
  storedAutosave,
  textHook,
  waitForCycles,
  waitForRoom,
} from "./engineProbe.ts";
import { expect, test } from "./test.ts";
import { readFile } from "node:fs/promises";
import { decodeJournalValue } from "../src/project/projectJournalCapture.ts";

for (const mode of ["create", "play"]) {
  test(`future-version project stays on the shelf and its ${mode} link offers recovery`, async ({
    page,
  }) => {
    await isolateStorage(page);
    await page.goto("/");
    const id = testProjectId(`future-${mode}`);
    await page.evaluate(async (projectId) => {
      const storage = await import("/src/project/gameStorage.ts");
      await storage.saveAuthoredGame(projectId, {
        title: "Tomorrow's adventure",
        files: { "WORDS.TOK": new Uint8Array([0, 128, 255]) },
        words: [],
      });
      await storage.bodyTransaction("readwrite", (store) => {
        const request = store.get(projectId);
        request.onsuccess = () =>
          store.put({
            ...request.result,
            version: 999,
            future: { bytes: new Uint8Array([4, 5, 255]), optional: undefined },
          });
        return request;
      });
    }, id);
    await page.goto("/");
    const card = page.getByTestId(`unsupported-project-card-${id}`);
    await expect(card.getByRole("heading")).toHaveText("Tomorrow's adventure");
    await expect(card).toContainText("Saved project format needs another app version");
    const before = await page.evaluate(async (id) => {
      const storage = await import("/src/project/gameStorage.ts");
      const codec = await import("/src/project/projectJournalCapture.ts");
      const value = await storage.bodyTransaction("readonly", (store) => store.get(id));
      return JSON.stringify(codec.encodeJournalValue(value));
    }, id);
    const download = page.waitForEvent("download");
    await card.getByRole("button", { name: "Download", exact: true }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe(`${id}-stored-project.json`);
    const downloaded = JSON.parse(await readFile((await file.path())!, "utf8"));
    expect(downloaded.record).toEqual(JSON.parse(before));
    const decoded = decodeJournalValue(downloaded.record) as { files: Record<string, Uint8Array> };
    expect(decoded.files["WORDS.TOK"]).toEqual(new Uint8Array([0, 128, 255]));
    await page.goto(`/#${mode}/${id}`);
    const note = page.getByTestId("unsupported-project-route");
    await expect(note).toContainText("Saved project format needs another app version");
    await expect(note.getByRole("button", { name: "Download", exact: true })).toBeVisible();
    await expect(page.getByTestId("input-line")).toBeHidden();
    await note.getByRole("button", { name: "Remove", exact: true }).click();
    const dialog = note.getByTestId("remove-game-dialog");
    await expect(dialog.getByRole("heading")).toHaveText("Remove Tomorrow's adventure?");
    await expect(dialog.getByTestId("remove-game-cancel")).toBeFocused();
    await dialog.getByTestId("remove-game-cancel").click();
    expect(
      await page.evaluate(async (id) => {
        const storage = await import("/src/project/gameStorage.ts");
        const codec = await import("/src/project/projectJournalCapture.ts");
        return JSON.stringify(
          codec.encodeJournalValue(
            await storage.bodyTransaction("readonly", (store) => store.get(id)),
          ),
        );
      }, id),
    ).toBe(before);
    await page.screenshot({ path: test.info().outputPath(`future-${mode}.png`), fullPage: true });
    await note.getByRole("button", { name: "Remove", exact: true }).click();
    await dialog.getByTestId("remove-game-confirm").click();
    await expect(card).toHaveCount(0);
    await expect(note).toHaveCount(0);
    expect(
      await page.evaluate(async (id) => {
        const storage = await import("/src/project/gameStorage.ts");
        return (await storage.bodyTransaction("readonly", (store) => store.get(id))) === undefined;
      }, id),
    ).toBe(true);
  });
}

function tinyGame(message = "A library adventure."): {
  files: { name: string; data: Uint8Array }[];
  zip: Buffer;
} {
  const game = createContainer();
  game.putResource(
    "logic",
    0,
    assembleLogic(`assignn(v0, 1); display(5, 4, "${message}"); accept.input(); return;`, {
      dictionary: new Map(),
    }).payload,
  );
  game.putFile("WORDS.TOK", new Uint8Array(52));
  const files = [...game.files].map(([name, data]) => ({ name, data }));
  return { files, zip: Buffer.from(buildZip(files)) };
}

/** A one-room game that draws a picture, which is what an autosave snapshot needs. */
function roomGame(): Buffer {
  const game = createContainer();
  game.putResource(
    "logic",
    0,
    assembleLogic("assignn(v10,1);if(equaln(v0,0)){new.room(1);}call(1);return;", {
      dictionary: new Map(),
    }).payload,
  );
  game.putResource(
    "logic",
    1,
    assembleLogic(
      "if(isset(f5)){assignn(v60,1);load.pic(v60);draw.pic(v60);show.pic();accept.input();}return;",
      { dictionary: new Map() },
    ).payload,
  );
  game.putResource("picture", 1, new Uint8Array([0xf0, 1, 0xf8, 0, 0, 0xff]));
  game.putFile("WORDS.TOK", new Uint8Array(52));
  return Buffer.from(buildZip([...game.files].map(([name, data]) => ({ name, data }))));
}

test("ZIP import is checked and staged before Play, with a stable duplicate", async ({ page }) => {
  await isolateStorage(page);
  await page.goto("/");
  const { zip } = tinyGame();
  await page.getByTestId("game-zip-input").setInputFiles({
    name: "library.zip",
    mimeType: "application/zip",
    buffer: zip,
  });
  const card = savedGameCard(page, "library");
  await expect(card.getByTestId("btn-resume-cached")).toBeEnabled();
  await expect(card.getByTestId("library-thumbnail")).toHaveAttribute("src", /^data:image\/png/);
  await expect(page.getByTestId("input-line")).toBeHidden();
  const firstProjectId = await card.getAttribute("data-project-id");
  expect(firstProjectId).toBeTruthy();
  await page.getByTestId("game-zip-input").setInputFiles({
    name: "renamed.zip",
    mimeType: "application/zip",
    buffer: zip,
  });
  // The notice names the game as its card does, not the file it came in.
  await expect(page.getByTestId("game-import-ready")).toContainText(
    "library added to your library",
  );
  await expect(page.locator("[data-testid^='saved-game-card-']")).toHaveCount(1);
  await expect(card).toHaveAttribute("data-project-id", firstProjectId!);
  await card.getByTestId("btn-resume-cached").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
});

test("re-importing a project ZIP adds another copy and says so", async ({ page }) => {
  const game = createContainer();
  game.putResource(
    "logic",
    0,
    assembleLogic('display(5, 4, "A project copy."); accept.input(); return;', {
      dictionary: new Map(),
    }).payload,
  );
  game.putFile("WORDS.TOK", new Uint8Array(52));
  const archive = Buffer.from(
    await buildProjectZip({
      projectId: testProjectId("repeat-import"),
      title: "Knight's Trial",
      authoredAt: new Date(0).toISOString(),
      provider: "stub",
      model: "stub",
      files: Object.fromEntries(game.files),
      words: [],
    }),
  );
  await isolateStorage(page);
  await page.goto("/");
  const notice = page.getByTestId("game-import-ready");
  const cards = page.locator("[data-testid^='saved-game-card-']");
  const upload = () =>
    page.getByTestId("game-zip-input").setInputFiles({
      name: "knights-trial-project.zip",
      mimeType: "application/zip",
      buffer: archive,
    });
  await upload();
  await expect(notice).toContainText("Knight's Trial added to your library");
  await expect(cards).toHaveCount(1);
  await upload();
  // Each project import is its own card; the second is named for what it is.
  await expect(cards).toHaveCount(2);
  await expect(notice).toContainText("Added another copy of Knight's Trial to your library");
});

test("a selected folder is checked, deduplicated with its ZIP, and can be copied independently", async ({
  page,
}) => {
  await isolateStorage(page);
  await page.goto("/");
  const { files, zip } = tinyGame("Folder adventure.");
  const root = await mkdtemp(join(tmpdir(), "agi-library-"));
  const folder = join(root, "Folder Adventure");
  try {
    await mkdir(folder);
    await Promise.all(files.map(({ name, data }) => writeFile(join(folder, name), data)));
    // Add game is enabled again once an import has finished, profile offer included.
    const addGame = page.getByRole("button", { name: "Add game", exact: true });
    await page.getByTestId("game-folder-input").setInputFiles(folder);
    const original = savedGameCard(page, "Folder Adventure");
    await expect(original.getByTestId("btn-resume-cached")).toBeEnabled();
    await expect(addGame).toBeEnabled();
    await page.getByTestId("game-zip-input").setInputFiles({
      name: "same-resources.zip",
      mimeType: "application/zip",
      buffer: zip,
    });
    await expect(addGame).toBeEnabled();
    await expect(page.locator("[data-testid^='saved-game-card-']")).toHaveCount(1);
    await openLibraryActions(page, original);
    await page.getByTestId("copy-library-game").click();
    await expect(page.locator("[data-testid^='saved-game-card-']")).toHaveCount(2);
    await expect(savedGameCard(page, "Folder Adventure Remix")).toBeVisible();
    await expect(original).not.toContainText("Folder Adventure Remix");
  } finally {
    await rm(root, { recursive: true });
  }
});

test("bad input fails before Play without mutating the library", async ({ page }) => {
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("game-zip-input").setInputFiles({
    name: "broken.zip",
    mimeType: "application/zip",
    buffer: Buffer.from("broken"),
  });
  await expect(page.getByTestId("game-zip-error")).toContainText("valid game ZIP");
  await expect(page.locator("[data-testid^='saved-game-card-']")).toHaveCount(0);
});

test("index recovery preserves a game saved while another entry is being reconciled", async ({
  page,
}) => {
  await isolateStorage(page);
  await page.goto("/");
  const retained = await page.evaluate(
    async ({ entries, firstId, secondId }) => {
      const storage = await import("/src/project/gameStorage.ts");
      const files = Object.fromEntries(
        entries.map(({ name, bytes }) => [name, new Uint8Array(bytes)]),
      );
      const data = {
        title: "Before recovery",
        provider: "stub",
        model: "local-playback",
        files,
        words: [],
      };
      if (!(await storage.saveAuthoredGame(firstId, data))) throw new Error("Initial save failed");
      const completion = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, "oncomplete")!;
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let first = true;
      Object.defineProperty(IDBTransaction.prototype, "oncomplete", {
        configurable: true,
        get: completion.get!,
        set(handler) {
          const hold = first;
          first = false;
          completion.set!.call(this, function (this: IDBTransaction, event: Event) {
            if (hold) {
              enter();
              void gate.then(() => handler.call(this, event));
            } else handler.call(this, event);
          });
        },
      });
      try {
        const recovery = storage.reconcileGameIndex();
        await entered;
        if (
          !(await storage.saveAuthoredGame(secondId, {
            ...data,
            title: "New arrival",
          }))
        )
          throw new Error("Concurrent save failed");
        release();
        await recovery;
        return storage
          .listCachedGames()
          .map(({ projectId }) => projectId)
          .sort();
      } finally {
        release();
        Object.defineProperty(IDBTransaction.prototype, "oncomplete", completion);
      }
    },
    {
      entries: tinyGame().files.map(({ name, data }) => ({ name, bytes: [...data] })),
      firstId: testProjectId("before-recovery"),
      secondId: testProjectId("during-recovery"),
    },
  );
  expect(retained).toEqual(["before-recovery", "during-recovery"]);
});

for (const missingBody of [false, true]) {
  test(
    missingBody
      ? "a vanished saved game fails locally without contacting a provider"
      : "a saved game survives index loss without contacting a provider",
    async ({ page }) => {
      let providerCalls = 0;
      await page.route("**/api/**", (route) => {
        providerCalls++;
        return route.abort();
      });
      await isolateStorage(page);
      await page.goto("/");
      const { zip } = tinyGame();
      await page.getByTestId("game-zip-input").setInputFiles({
        name: "vanishing.zip",
        mimeType: "application/zip",
        buffer: zip,
      });
      const card = savedGameCard(page, "vanishing");
      await expect(card.getByTestId("btn-resume-cached")).toBeVisible();
      const projectId = await card.getAttribute("data-project-id");
      if (!projectId) throw new Error("Imported game has no project identity");
      await page.evaluate(
        async ({ projectId, missingBody }) => {
          localStorage.removeItem(`monotio_agi.authored.${projectId}`);
          if (missingBody) {
            const storage = await import("/src/project/gameStorage.ts");
            // Simulate storage loss after the card rendered, without a UI delete event.
            await storage.bodyTransaction("readwrite", (store) => store.delete(projectId));
          }
        },
        { projectId, missingBody },
      );
      await card.getByTestId("btn-resume-cached").click();
      if (missingBody) {
        await expect(page.getByTestId("error-panel")).toContainText("is missing from this browser");
      } else {
        await expect.poll(async () => (await textHook(page)).room).toBe(1);
        await expect
          .poll(async () => (await textHook(page)).rows.join(" "))
          .toContain("A library adventure.");
        await expect(page.getByTestId("error-panel")).toBeHidden();
      }
      expect(providerCalls).toBe(0);
    },
  );
}

test("the offline tutorial has a cached thumbnail and fits a phone", async ({ page }) => {
  let providerCalls = 0;
  await page.route("**/api/**", (route) => {
    providerCalls++;
    return route.abort();
  });
  await isolateStorage(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const card = page.getByTestId("catalog-adventure-department");
  await expect(card).toBeVisible();
  await expect(card.getByRole("img")).toHaveAttribute("src", "catalog/adventure-department.png");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath("game-library-phone.png"), fullPage: true });
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await expect.poll(async () => (await textHook(page)).cycle).toBeGreaterThan(5);
  await expect.poll(async () => (await textHook(page)).rows.join(" ")).toContain("HELP");
  await expect(await gameHint(page, "resume-caption")).toHaveCount(0);
  await page.mouse.move(0, 0);
  expect(providerCalls).toBe(0);
});

test("the first catalog edit forks a remix and preserves the original", async ({ page }) => {
  await isolateStorage(page);
  await agentAsksFirst(page);
  await page.goto("/");
  const card = page.getByTestId("catalog-adventure-department");
  await expect(card.getByRole("button", { name: "Play", exact: true })).toBeEnabled();
  await card.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  const before = await page.evaluate(async () => {
    const storage = await import("/src/project/gameStorage.ts");
    const metadata = await import("/src/project/gameMetadata.ts");
    const original = storage.listCachedGames().find((game) => game.library?.source === "catalog")!;
    const data = await storage.loadAuthoredGame(original.projectId);
    return {
      projectId: original.projectId,
      revision: original.library!.revision,
      actualRevision: await metadata.gameRevision(data!.files),
    };
  });
  const patched = TUTORIAL_LOGIC_SOURCES[1]!.replace(
    "ADVENTURE DEPARTMENT: PICTURE GALLERY",
    "ADVENTURE DEPARTMENT: REMIX GALLERY",
  );
  let requests = 0;
  await page.route("**/api/openai/v1/responses", async (route) => {
    requests++;
    await route.fulfill(
      providerReply("openai", {
        id: `catalog-remix-${requests}`,
        output:
          requests === 1
            ? [
                {
                  type: "function_call",
                  id: "patch",
                  call_id: "patch",
                  name: "write_logic",
                  arguments: JSON.stringify({ room: 1, source: patched }),
                },
              ]
            : [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "The gallery is remixed." }],
                },
              ],
      }),
    );
  });
  await enterCreateMode(page);
  await openWorkspaceAgent(page);
  await configureAi(page, { provider: "openai", key: "test-placeholder" });
  await page.getByTestId("agent-message").fill("Rename the picture gallery");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByTestId("agent-review")).toBeVisible();
  await page.getByTestId("agent-approve").click();
  await expect(page.getByTestId("agent-review")).toHaveCount(0);
  await expect.poll(() => requests).toBe(2);
  const after = await page.evaluate(async (originalProjectId) => {
    const storage = await import("/src/project/gameStorage.ts");
    const metadata = await import("/src/project/gameMetadata.ts");
    const games = storage.listCachedGames();
    const original = games.find((game) => game.projectId === originalProjectId)!;
    const remix = games.find((game) => game.library?.source === "remix")!;
    const originalData = await storage.loadAuthoredGame(original.projectId);
    return {
      count: games.length,
      originalRevision: original.library!.revision,
      originalActualRevision: await metadata.gameRevision(originalData!.files),
      remixProjectId: remix.projectId,
      remixSource: remix.library!.source,
      parent: remix.library!.parent,
      currentProjectId: localStorage.getItem("monotio_agi.resumeTarget")?.split(":")[1],
    };
  }, before.projectId);
  expect(after.count).toBe(2);
  expect(after.originalRevision).toBe(before.revision);
  expect(after.originalActualRevision).toBe(before.actualRevision);
  expect(after.remixSource).toBe("remix");
  expect(after.parent).toEqual({
    project: before.projectId,
    revision: before.revision,
  });
  expect(after.currentProjectId).toBe(after.remixProjectId);
});

test("removing a game forgets its progress, so the same bytes come back fresh", async ({
  page,
}) => {
  await isolateStorage(page);
  await page.goto("/");
  const upload = { name: "forgettable.zip", mimeType: "application/zip", buffer: roomGame() };
  await page.getByTestId("game-zip-input").setInputFiles(upload);
  const card = savedGameCard(page, "forgettable");
  const projectId = (await card.getAttribute("data-project-id"))!;
  expect(projectId).toMatch(/^imported-[a-f0-9]{64}$/);
  await card.getByTestId("btn-resume-cached").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await waitForCycles(page, 4);
  // Leaving flushes a checkpoint; the card must offer it before the game is removed.
  await page.getByTestId("btn-exit").click();
  await expect(page.getByTestId("saved-game-gallery")).toBeVisible();
  await expect.poll(() => storedAutosave(page, projectId)).not.toBeNull();
  await expect(card.getByTestId("btn-resume-cached")).toHaveText("Resume");
  // What players typed that the game missed belongs to the project too.
  await page.evaluate(
    (id) =>
      localStorage.setItem(
        `monotio_agi.tried.${id}`,
        JSON.stringify([{ text: "pet dog", room: 1, unknown: "pet", count: 1 }]),
      ),
    projectId,
  );

  // Removing is previewed: the dialog names the game and what goes with it,
  // and Cancel — the default focus — keeps every record.
  const stored = () =>
    page.evaluate(async (id) => {
      const path = "/src/project/gameStorage.ts";
      const { loadAuthoredGame } = await import(path);
      const body = await loadAuthoredGame(id);
      const keys = Object.keys(localStorage).sort();
      return {
        local: Object.fromEntries(keys.map((key) => [key, localStorage.getItem(key)])),
        revision: body?.library?.revision ?? null,
      };
    }, projectId);
  const before = await stored();
  expect(before.revision).not.toBeNull();
  await openLibraryActions(page, card);
  await page.getByTestId("remove-library-game").click();
  const dialog = card.getByTestId("remove-game-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading")).toHaveText("Remove forgettable?");
  await expect(dialog).toContainText("its saves, history, notes and any changes you made");
  await expect(dialog.getByTestId("remove-game-cancel")).toBeFocused();
  await dialog.getByTestId("remove-game-cancel").click();
  await expect(dialog).toBeHidden();
  await expect(card.getByTestId("btn-resume-cached")).toHaveText("Resume");
  expect(await stored()).toEqual(before);

  // Download game first downloads the project file, and the question stays open.
  await openLibraryActions(page, card);
  await page.getByTestId("remove-library-game").click();
  const download = page.waitForEvent("download");
  await dialog.getByTestId("remove-game-download").click();
  expect((await download).suggestedFilename()).toMatch(/\.zip$/);
  await expect(dialog).toBeVisible();
  await dialog.getByTestId("remove-game-confirm").click();
  await expect(dialog).toBeHidden();
  await expect(page.locator("[data-testid^='saved-game-card-']")).toHaveCount(0);
  await expect(page.getByTestId("autosave-panel")).toHaveCount(0);
  await expect(page.getByText("IN PROGRESS", { exact: true })).toHaveCount(0);
  await expect(page.getByTestId("btn-resume-autosave")).toHaveCount(0);
  expect(
    await page.evaluate(
      (s) =>
        Object.keys(localStorage).filter(
          (key) =>
            (key.startsWith("monotio_agi.autosave.") ||
              key.startsWith("monotio_agi.saves.") ||
              key.startsWith("monotio_agi.tried.")) &&
            key.includes(s),
        ),
      projectId,
    ),
  ).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem("monotio_agi.resumeTarget"))).toBeNull();

  await page.getByTestId("game-zip-input").setInputFiles(upload);
  const readded = savedGameCard(page, "forgettable");
  await expect(readded).toHaveAttribute("data-project-id", projectId);
  await expect(readded.getByTestId("btn-resume-cached")).toHaveText("Play");
  await expect(readded.getByText("IN PROGRESS", { exact: true })).toHaveCount(0);
});

test("a late Agent panel keeps Settings open @webkit-desktop", async ({ page }) => {
  await isolateStorage(page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/agent/AgentPanel.vue", async (route) => {
    await held;
    await route.continue();
  });
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await enterCreateMode(page);
  await page.getByTestId("workspace-agent").click();
  await page.getByTestId("settings-menu").click();
  await expect(page.getByTestId("settings-menu-menu")).toBeVisible();
  await expect(page.getByTestId("toggle-mute")).toBeFocused();
  // The shell can finish its queued focus move before the panel has loaded.
  await page.locator(".agent-drawer .agent-host").focus();
  await expect(page.getByTestId("settings-menu-menu")).toBeVisible();
  await expect(page.getByTestId("toggle-mute")).toBeFocused();
  const other = await page.context().newPage();
  await other.bringToFront();
  await page.bringToFront();
  await other.close();
  await expect(page.getByTestId("settings-menu-menu")).toBeVisible();
  release();
  await expect(page.getByTestId("workspace-agent-panel")).toBeVisible();
  await expect(page.getByTestId("open-ai-settings")).toBeVisible();
  await page.getByTestId("open-ai-settings").click();
  await expect(page.getByTestId("ai-settings-dialog")).toBeVisible();
});
