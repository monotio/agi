import type * as ProjectDocumentsModule from "../../src/authoring/projectDocuments.ts";
import type * as ProjectWorkspaceModule from "../../src/authoring/projectWorkspace.ts";
import type * as ContainerModule from "../../src/container/container.ts";
import type * as ProjectHistoryModule from "../../src/authoring/projectHistory.ts";
import type * as CryptoModule from "../../src/crypto.ts";
import type * as ProjectContentModule from "../../src/authoring/projectContent.ts";
import type * as ResourceRevisionModule from "../../src/authoring/resourceRevision.ts";
import type * as GameIdentityModule from "../../src/gameIdentity.ts";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Page, Download } from "@playwright/test";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { releasedTemplates } from "../../test/released-template-fixtures.ts";
import type { BuildViewInput } from "../../src/view/view.ts";
import { test, expect } from "./test.ts";
import {
  downloadFromSettings,
  isolateStorage,
  openGameOptions,
  workspaceSaved,
  workspaceUpdated,
  refuseDraftWrites,
} from "./engineProbe.ts";
import {
  clickContextAction,
  heardFrom,
  openWorkspaceLogic,
  openStoredWorkspace,
  withoutEditHandover,
} from "./workspaceShared.ts";
import { readGameZip } from "../src/archive/gameZip.ts";

async function starter(page: Page): Promise<void> {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill("Recovery proof");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await workspaceSaved(page);
}

/**
 * Another tab updates or removes the game. Removing from Home needs no handover; updating while
 * this tab cannot save happens when another tab has no edit handover (such as an older release).
 */
async function moveStorage(
  page: Page,
  other: Page,
  notice: "other-tab-notice" | "stale-tab-note" | "removed-tab-note",
): Promise<void> {
  if (notice === "stale-tab-note") await withoutEditHandover(other);
  await other.goto("/");
  if (notice === "removed-tab-note") {
    await other.evaluate(async () => {
      const { clearCachedGame, listCachedGames } = await import("/src/project/gameStorage.ts");
      await clearCachedGame(
        listCachedGames().find((game) => game.title === "Recovery proof")!.projectId,
      );
    });
  } else {
    await openStoredWorkspace(other, "Recovery proof");
    await other.getByTestId("part-notes").click();
    await other.getByLabel("Game notes", { exact: true }).fill("From the other tab");
    await workspaceUpdated(other);
  }
  await heardFrom(page, other);
  await page.bringToFront();
  await expect(page.getByTestId(notice)).toBeVisible();
  await expect(page.getByTestId("stale-tab-note")).toHaveCount(notice === "stale-tab-note" ? 1 : 0);
}

for (const mode of ["refusal", "storage", "stale", "removed"] as const) {
  test(`Project file download preserves a backup after ${mode}`, async ({ page, context }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await starter(page);
    if (mode === "stale" || mode === "removed") {
      await page.getByTestId("part-notes").click();
      await expect(page.getByTestId("project-tab-notes")).not.toContainText("Missing");
      await page.evaluate(() => {
        const session = (
          window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
        ).__AGI_PROJECT__.getSession();
        session.drafts().flush = () => Promise.reject(new Error("Retained buffer"));
      });
      await refuseDraftWrites(page, "Retained buffer");
      await page.getByLabel("Game notes", { exact: true }).fill("LOCAL_TYPED_SENTINEL");
      await expect(page.getByTestId("workspace-saved")).toContainText("Could not save");
      const other = await context.newPage();
      await moveStorage(page, other, mode === "removed" ? "removed-tab-note" : "stale-tab-note");
      await expect(page.getByLabel("Game notes", { exact: true })).toHaveAttribute("readonly", "");
      await expect(page.getByLabel("Game notes", { exact: true })).toHaveValue(
        "LOCAL_TYPED_SENTINEL",
      );
      await expect(page.getByTestId("workspace-saved")).toContainText(
        mode === "removed" ? "Project removed" : "Changed in another tab",
      );
      await expect(page.getByTestId("pending-edit-recovery")).toHaveCount(0);
      await expect(page.getByTestId("download-unsaved-edits")).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Download unsaved edits", exact: true }),
      ).toHaveCount(1);
      await expect(page.getByTestId("project-tab-notes")).toContainText("Draft");
      await expect(page.getByTestId("project-tab-notes")).not.toContainText("Missing");
      await expect(
        page
          .getByTestId(mode === "removed" ? "removed-tab-note" : "stale-tab-note")
          .getByRole("button", { name: "Download unsaved edits", exact: true }),
      ).toBeVisible();
      const unsaved = page.waitForEvent("download");
      await page
        .getByTestId(mode === "removed" ? "removed-tab-note" : "stale-tab-note")
        .getByRole("button", { name: "Download unsaved edits", exact: true })
        .click();
      const downloaded = await unsaved;
      expect(downloaded.suggestedFilename()).toBe("agi-unsaved-edits.zip");
      const bytes = await readFile((await downloaded.path())!);
      expect(bytes.toString()).toContain("LOCAL_TYPED_SENTINEL");
    } else {
      await page.evaluate((mode) => {
        if (mode === "refusal") {
          const session = (
            window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
          ).__AGI_PROJECT__.getSession();
          session.drafts().flush = () => Promise.reject(new Error("Injected draft write refusal"));
        } else {
          const put = IDBObjectStore.prototype.put;
          IDBObjectStore.prototype.put = function (...args) {
            if (this.name === "projects")
              throw new DOMException("Injected quota failure", "QuotaExceededError");
            return put.apply(this, args);
          };
        }
      }, mode);
      if (mode === "refusal") await refuseDraftWrites(page, "Injected draft write refusal");
      await page.getByTestId("part-notes").click();
      await page.getByLabel("Game notes", { exact: true }).fill("Local recovery note");
      await expect(page.getByTestId("workspace-saved")).toContainText("Could not save");
    }
    const downloads: Download[] = [];
    page.on("download", (download) => downloads.push(download));
    await openGameOptions(page, "settings-menu");
    await page.getByTestId("btn-download-game").click();
    const downloadDialog = page.getByTestId("settings-download-dialog");
    await expect(downloadDialog).toBeVisible();
    const projectFile = downloadDialog.getByTestId("download-library-game");
    await expect(projectFile).toContainText("Private backup with your drafts");
    await projectFile.click();
    await expect
      .poll(async () => ({
        downloads: downloads.length,
        refusal: await page.getByTestId("export-refusal").allTextContents(),
      }))
      .toMatchObject({ downloads: 1 });
    const downloaded = downloads[0]!;
    const archive = await readGameZip(new Uint8Array(await readFile((await downloaded.path())!)));
    expect(archive.files["LOGDIR"]).toBeDefined();
    await expect(page.getByTestId("export-refusal")).toContainText("Downloaded the game.");
    if (mode === "stale" || mode === "removed") {
      await expect(page.getByTestId("export-refusal")).toContainText(
        "Your unsaved edits are not in it",
      );
      await expect(page.getByTestId("export-refusal")).not.toContainText(
        "Browser storage did not save",
      );
      await expect(page.getByTestId("export-refusal")).not.toContainText(
        "Latest editor changes could not be saved",
      );
    }
    if (mode === "refusal") {
      expect(archive.history).toBeDefined();
      expect(archive.map).toBeDefined();
      expect(
        archive.project?.workspace?.documents.find(({ key }) => key === "notes")?.content,
      ).not.toEqual({ type: "text", text: "Local recovery note" });
      expect(
        archive.project?.recoveryDraft?.documents.find(({ key }) => key === "notes")?.content,
      ).toEqual({ type: "text", text: "Local recovery note" });
      await expect(page.getByTestId("export-refusal")).toContainText(
        "Browser storage did not save",
      );
      await expect(page.getByTestId("workspace-saved")).toContainText("Could not save");
    }
    expect(errors).toEqual([]);
    await page.screenshot({ path: test.info().outputPath(`backup-${mode}.png`) });
  });
}

for (const [tab, notice, action] of [
  ["a tab whose game another tab updated", "other-tab-notice", "Take back"],
  ["a tab whose game another tab updated", "other-tab-notice", "Exit"],
  ["a tab whose text could not be saved", "stale-tab-note", "Reload"],
  ["a tab whose game was removed", "removed-tab-note", "Exit"],
] as const) {
  test(`${tab} can ${action} without a save attempt`, async ({ page, context }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await starter(page);
    if (notice === "stale-tab-note") {
      await refuseDraftWrites(page, "Storage refused the draft");
      await page.getByTestId("part-notes").click();
      await page.getByLabel("Game notes", { exact: true }).fill("Only in this tab");
      await expect(page.getByTestId("workspace-saved")).toContainText("Could not save");
    }
    const other = await context.newPage();
    await moveStorage(page, other, notice);
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (
          this.name === "projects" &&
          !(args[0] as { projectId?: string }).projectId?.includes("/")
        )
          throw new Error("Stale tab tried to save");
        return put.apply(this, args);
      };
    });
    if (action === "Exit") {
      await openGameOptions(page, "settings-menu");
      await page.getByTestId("btn-exit").click();
      await expect(page.getByTestId("saved-game-gallery")).toBeVisible();
      await expect(page.getByTestId("eject-refusal")).toBeHidden();
    } else {
      await page.getByTestId(notice).getByRole("button", { name: action, exact: true }).click();
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (
                window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
              ).__AGI_PROJECT__
                .getSession()
                ?.model.capture()
                .read("notes")?.content,
          ),
        )
        .toBe("From the other tab");
      // After Reload the text that could not be saved is offered beside the other tab's.
      if (notice === "other-tab-notice") await workspaceSaved(page);
      else await expect(page.getByRole("button", { name: "Keep my edit" })).toBeVisible();
      await expect(page.getByTestId(notice)).toBeHidden();
    }
    expect(errors).toEqual([]);
  });
}

test("Discard and exit stays disabled through Retry's save barrier", async ({ page }) => {
  await starter(page);
  await page.evaluate(() => {
    const session = (
      window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
    ).__AGI_PROJECT__.getSession();
    const flush = session.flush.bind(session);
    const surface = window as unknown as {
      releaseSave?: () => void;
      saveEntered?: boolean;
      allowSave?: boolean;
    };
    const gate = new Promise<void>((resolve) => {
      surface.releaseSave = resolve;
    });
    session.flush = async () => {
      if (!surface.allowSave) throw new Error("Injected project save failure");
      surface.saveEntered = true;
      await gate;
      await flush();
    };
  });
  await openGameOptions(page, "settings-menu");
  await page.getByTestId("btn-exit").click();
  await expect(page.getByTestId("eject-refusal")).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { allowSave: boolean }).allowSave = true;
  });
  await page.getByTestId("eject-retry").click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { saveEntered?: boolean }).saveEntered))
    .toBe(true);
  await expect(page.getByTestId("eject-leave-anyway")).toBeDisabled();
  await expect(page.getByTestId("eject-dismiss")).toBeDisabled();
  await page.screenshot({ path: test.info().outputPath("retry-pending.png") });
  await page.evaluate(() => {
    (window as unknown as { releaseSave(): void }).releaseSave();
  });
  await expect(page.getByTestId("saved-game-gallery")).toBeVisible();
  await expect(page.getByTestId("eject-refusal")).toBeHidden();
  await page.screenshot({ path: test.info().outputPath("retry-saved.png") });
});

for (const failure of ["flush", "admission", "journal"] as const) {
  test(
    failure === "journal"
      ? "guided changes save when recovery storage is unavailable"
      : `guided changes report ${failure} and keep the action available`,
    async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await starter(page);
      await page.getByTestId("part-room:1:logic").click();
      await page.evaluate((failure) => {
        const session = (
          window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
        ).__AGI_PROJECT__.getSession();
        if (failure === "flush")
          session.flush = () => Promise.reject(new Error("Injected flush failure"));
        else if (failure === "admission")
          session.drafts().flush = () => Promise.reject(new Error("Injected admission failure"));
        else {
          const set = Storage.prototype.setItem;
          Storage.prototype.setItem = function (key, value) {
            if (key.startsWith("monotio_agi.part-drafts/")) {
              Object.assign(window, { journalFailed: true });
              throw new DOMException("Injected journal quota", "QuotaExceededError");
            }
            return set.call(this, key, value);
          };
        }
      }, failure);
      await page.getByRole("button", { name: "Add a room", exact: true }).click();
      if (failure === "journal") {
        const rename = page.getByTestId("room-rename-input");
        await expect(rename).toBeVisible();
        await rename.fill("Recovered room");
        await rename.press("Enter");
        await expect(page.getByTestId("parts-list")).toContainText("Recovered room");
        await workspaceSaved(page);
        expect(
          await page.evaluate(
            () => (window as unknown as { journalFailed: boolean }).journalFailed,
          ),
        ).toBe(true);
      } else
        await expect(page.locator(".workspace-error")).toContainText(`Injected ${failure} failure`);
      expect(errors).toEqual([]);
      if (failure === "admission") {
        const journal = await page.evaluate(() =>
          Object.keys(localStorage)
            .filter((key) => key.startsWith("monotio_agi.part-drafts/"))
            .map((key) => localStorage.getItem(key))
            .join("\n"),
        );
        expect(journal).not.toContain("Recovered room");
        await expect(page.getByTestId("room-rename-input")).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Add a room", exact: true })).toBeEnabled();
      }
    },
  );
}

for (const failure of ["flush", "admission", "journal"] as const) {
  test(
    failure === "journal"
      ? "WORDS meaning changes save when recovery storage is unavailable"
      : `WORDS meaning changes report ${failure} and keep the action available`,
    async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await starter(page);
      await page.evaluate(async () => {
        const session = (
          window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
        ).__AGI_PROJECT__.getSession();
        const words = JSON.parse(String(session.model.capture().read("words")!.content)) as [
          string,
          number,
        ][];
        await session.submit({
          proposal: session.model.propose(session.model.capture(), "Recovery word", [
            { key: "words", content: JSON.stringify([...words, ["recoveryword", 800]]) },
          ]),
          label: "Recovery word",
          origin: "words",
          author: "creator",
        });
        await session.flush();
      });
      await page.getByTestId("part-words").click();
      const remove = page.getByRole("button", { name: "Remove recoveryword", exact: true });
      await expect(remove).toBeVisible();
      await page.evaluate((failure) => {
        const session = (
          window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
        ).__AGI_PROJECT__.getSession();
        if (failure === "flush")
          session.flush = () => Promise.reject(new Error("Injected flush failure"));
        else if (failure === "admission")
          session.drafts().flush = () => Promise.reject(new Error("Injected admission failure"));
        else {
          const set = Storage.prototype.setItem;
          Storage.prototype.setItem = function (key, value) {
            if (key.startsWith("monotio_agi.part-drafts/")) {
              Object.assign(window, { journalFailed: true });
              throw new DOMException("Injected journal quota", "QuotaExceededError");
            }
            return set.call(this, key, value);
          };
        }
      }, failure);
      await remove.locator("..").hover();
      await remove.click();
      if (failure === "journal") {
        await expect
          .poll(() =>
            page.evaluate(() => {
              const session = (
                window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
              ).__AGI_PROJECT__.getSession();
              return String(session.workingSnapshot().read("words")!.content);
            }),
          )
          .not.toContain("recoveryword");
        await workspaceSaved(page);
        expect(
          await page.evaluate(
            () => (window as unknown as { journalFailed: boolean }).journalFailed,
          ),
        ).toBe(true);
      } else
        await expect(page.locator(".workspace-error")).toContainText(`Injected ${failure} failure`);
      expect(errors).toEqual([]);
      if (failure === "admission") {
        const pending = await page.evaluate(() =>
          Object.keys(localStorage)
            .filter((key) => key.startsWith("monotio_agi.part-drafts/"))
            .map((key) => localStorage.getItem(key))
            .join("\n"),
        );
        expect(pending).not.toContain("editorIntent");
        await expect(remove).toBeVisible();
      }
    },
  );
}

test("Export game reports a refused editor draft", async ({ page }) => {
  await starter(page);
  await page.evaluate(() => {
    const session = (
      window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
    ).__AGI_PROJECT__.getSession();
    session.drafts().flush = () => Promise.reject(new Error("Injected export refusal"));
  });
  await page.getByTestId("part-notes").click();
  await refuseDraftWrites(page, "Injected export refusal");
  await page.getByLabel("Game notes", { exact: true }).fill("Unaccepted export note");
  await expect(page.getByTestId("workspace-saved")).toContainText("Could not save");
  const exported = page.waitForEvent("download");
  await downloadFromSettings(page);
  const archive = await readGameZip(
    new Uint8Array(await readFile((await (await exported).path())!)),
  );
  expect(archive.files["LOGDIR"]).toBeDefined();
  await expect(page.getByTestId("export-refusal")).toContainText("Downloaded the game.");
  await expect(page.getByTestId("export-refusal")).toContainText(
    "Your unsaved edits are not in it",
  );
  await page.screenshot({ path: test.info().outputPath("export-refused-draft.png") });
});

test("closing before the queued write commits recovers the exact editor changes", async ({
  page,
  context,
}) => {
  await starter(page);
  await page.evaluate(async () => {
    const put = IDBObjectStore.prototype.put;
    const held = new WeakSet<IDBTransaction>();
    IDBObjectStore.prototype.put = function (...args) {
      if (
        String((args[0] as { projectId?: string }).projectId).startsWith("part-drafts/") &&
        !held.has(this.transaction)
      ) {
        held.add(this.transaction);
        Object.assign(window, { draftWriteHeld: true });
        const pump = () => {
          this.get("__hold_draft_write__").onsuccess = pump;
        };
        pump();
      }
      return put.apply(this, args);
    };
  });
  await page.getByTestId("part-notes").click();
  await page.getByLabel("Game notes", { exact: true }).fill("CLOSE_BEFORE_COMMIT_SENTINEL");
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.keys(localStorage)
          .filter((key) => key.startsWith("monotio_agi.part-drafts/"))
          .map((key) => localStorage.getItem(key))
          .join("\n"),
      ),
    )
    .toContain("CLOSE_BEFORE_COMMIT_SENTINEL");
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { draftWriteHeld?: boolean }).draftWriteHeld),
    )
    .toBe(true);
  const recovered = await context.newPage();
  const journalKeys = await page.evaluate(() =>
    Object.keys(localStorage).filter((key) => key.startsWith("monotio_agi.part-drafts/")),
  );
  await page.close();
  await recovered.goto("/");
  await recovered.evaluate(
    (keys) => Promise.all(keys.map((key) => navigator.locks.request(key, () => {}))),
    journalKeys,
  );
  await openStoredWorkspace(recovered, "Recovery proof");
  await recovered.getByTestId("part-notes").click();
  await expect(recovered.getByLabel("Game notes", { exact: true })).toHaveValue(
    "CLOSE_BEFORE_COMMIT_SENTINEL",
  );
  await workspaceSaved(recovered);
  expect(
    await recovered.evaluate(() =>
      Object.keys(localStorage).filter((key) => key.startsWith("monotio_agi.part-drafts/")),
    ),
  ).toEqual([]);
  await recovered.screenshot({ path: test.info().outputPath("close-before-commit-recovered.png") });
});

for (const mode of ["an update in another tab", "removal", "refusal"] as const) {
  test(`History actions preserve pending work after ${mode}`, async ({ page, context }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await starter(page);
    await page.getByTestId("workspace-saved").click();
    const history = page.getByTestId("workspace-history");
    await history.getByLabel("Version name", { exact: true }).fill("Opening");
    await history.getByRole("button", { name: "Name this version", exact: true }).click();
    await expect(history.locator(".workspace-history__name")).toHaveText("Opening");
    await workspaceSaved(page);
    await page.getByTestId("part-notes").click();
    await page.getByLabel("Game notes", { exact: true }).fill("Accepted note");
    await workspaceUpdated(page);
    if (mode === "refusal") {
      await page.evaluate(() => {
        const session = (
          window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
        ).__AGI_PROJECT__.getSession();
        session.drafts().flush = () => Promise.reject(new Error("Injected draft write refusal"));
      });
      await refuseDraftWrites(page, "Injected draft write refusal");
      await page.getByLabel("Game notes", { exact: true }).fill("FAILED_HISTORY_DRAFT");
      await expect(page.getByTestId("workspace-saved")).toContainText("Could not save");
    } else {
      await moveStorage(
        page,
        await context.newPage(),
        mode === "removal" ? "removed-tab-note" : "other-tab-notice",
      );
    }
    if (!(await history.isVisible())) await page.getByTestId("workspace-saved").click();
    const restore = history
      .locator(".workspace-history__row")
      .filter({ has: page.locator(".workspace-history__name", { hasText: "Opening" }) })
      .getByRole("button", { name: "Restore", exact: true });
    const clear = history.getByRole("button", { name: "Clear Opening", exact: true });
    const name = history.getByRole("button", { name: "Name this version", exact: true });
    if (mode === "refusal") {
      await restore.click();
      await clear.click();
      await history.getByLabel("Version name", { exact: true }).fill("Blocked name");
      await name.click();
      await expect(history.locator(".workspace-history__name")).toHaveText("Opening");
      await expect(page.getByLabel("Game notes", { exact: true })).toHaveValue(
        "FAILED_HISTORY_DRAFT",
      );
    } else {
      await expect(restore).toBeDisabled();
      await expect(clear).toBeDisabled();
      await expect(name).toBeDisabled();
    }
    expect(errors).toEqual([]);
  });
}

test("a guided action finishing keeps Draft saving while LOGIC typing is pending", async ({
  page,
}) => {
  await starter(page);
  await openWorkspaceLogic(page, 1);
  await page.evaluate(() => {
    const session = (
      window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
    ).__AGI_PROJECT__.getSession();
    const stage = session.stage.bind(session);
    const surface = window as unknown as {
      releaseGuided?: () => void;
      releaseTyping?: () => void;
      guidedHeld?: boolean;
      allowDraftCommit?: boolean;
    };
    const held = new Promise<void>((resolve) => {
      surface.releaseGuided = resolve;
    });
    session.stage = async (changes) => {
      const result = await stage(changes);
      surface.guidedHeld = true;
      await held;
      return result;
    };
    surface.releaseTyping = () => {
      surface.allowDraftCommit = true;
    };
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (
        !surface.allowDraftCommit &&
        String((args[0] as { projectId?: string }).projectId).startsWith("part-drafts/")
      ) {
        const pump = () => {
          if (!surface.allowDraftCommit) this.get("__hold_typing__").onsuccess = pump;
        };
        pump();
      }
      return put.apply(this, args);
    };
  });
  await clickContextAction(page, "room-action-place-ego");
  const form = page.getByTestId("workspace-guided-form");
  await expect(form).toBeVisible();
  await form.getByText("Exact numbers", { exact: true }).click();
  await form.getByLabel("VIEW", { exact: true }).fill("0");
  await form.getByLabel("X", { exact: true }).fill("40");
  await form.getByLabel("Y", { exact: true }).fill("140");
  await form.getByRole("button", { name: "Update hero", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { guidedHeld?: boolean }).guidedHeld))
    .toBe(true);
  await expect(page.getByTestId("workspace-saved")).toBeVisible();
  const status = await page.evaluate(async () => {
    const { monaco } = await import("/src/studio/logic/monacoLanguage.ts");
    const model = monaco.editor.getModels().find((model) => model.uri.path.endsWith("/logic:1"))!;
    model.setValue(`${model.getValue()}\n// Pending typing\n`);
    (window as unknown as { releaseGuided(): void }).releaseGuided();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    return document.querySelector('[data-testid="workspace-saved"]')!.textContent;
  });
  expect(status).toBe("Draft saving…");
  await page.evaluate(() => (window as unknown as { releaseTyping(): void }).releaseTyping());
  await workspaceSaved(page);
});

test("removal freezes retained buffers before the same project ID is reused", async ({
  page,
  context,
}) => {
  await starter(page);
  await page.getByTestId("part-notes").click();
  await page.evaluate(() => {
    const session = (
      window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
    ).__AGI_PROJECT__.getSession();
    session.drafts().flush = () => Promise.reject(new Error("Injected pending admission"));
  });
  await refuseDraftWrites(page, "Injected pending admission");
  await page.getByLabel("Game notes", { exact: true }).fill("REMOVED_OWNER_DRAFT");
  await expect(page.getByTestId("workspace-saved")).toContainText("Could not save");
  expect(
    await page.evaluate(() =>
      Object.keys(localStorage).filter((key) => key.startsWith("monotio_agi.part-drafts/")),
    ),
  ).not.toEqual([]);
  const other = await context.newPage();
  await other.goto("/");
  await other.evaluate(async () => {
    const storage = await import("/src/project/gameStorage.ts");
    const id = storage.listCachedGames().find((game) => game.title === "Recovery proof")!.projectId;
    const data = (await storage.loadAuthoredGame(id))!;
    await storage.clearCachedGame(id);
    await storage.commitProject({
      projectId: id,
      commitId: "recreated",
      workspaceId: "recreated",
      expected: null,
      buildId: "a".repeat(64),
      documents: [],
      data: {
        title: "Recreated proof",
        files: data.files,
        words: data.words,
        workspace: data.workspace!,
      },
    });
  });
  await page.bringToFront();
  await expect(page.getByTestId("removed-tab-note")).toBeVisible();
  await expect(page.getByLabel("Game notes", { exact: true })).toHaveAttribute("readonly", "");
  await expect(page.getByLabel("Game notes", { exact: true })).toHaveValue("REMOVED_OWNER_DRAFT");
  const disposedJournals = await page.evaluate(() => {
    (window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }).__AGI_PROJECT__
      .getSession()
      .dispose();
    return Object.keys(localStorage).filter((key) => key.startsWith("monotio_agi.part-drafts/"));
  });
  expect(disposedJournals.length).toBeGreaterThan(0);
  await openGameOptions(page, "settings-menu");
  await page.getByTestId("btn-exit").click();
  await expect(page.getByTestId("saved-game-gallery")).toBeVisible();
  expect(
    await page.evaluate(() =>
      Object.keys(localStorage).filter((key) => key.startsWith("monotio_agi.part-drafts/")),
    ),
  ).not.toEqual([]);
  await page.reload();
  await openStoredWorkspace(page, "Recreated proof");
  await page.getByTestId("part-notes").click();
  await expect(page.getByLabel("Game notes", { exact: true })).not.toHaveValue(
    "REMOVED_OWNER_DRAFT",
  );
  await expect(page.getByLabel("Game notes", { exact: true })).not.toHaveValue(
    "LATER_REMOVED_DRAFT",
  );
  await expect(page.getByTestId("pending-edit-recovery")).toHaveCount(0);
});

test("Unsaved edits downloads current buffers when IndexedDB writes are refused", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await starter(page);
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === "projects") throw new DOMException("Writes refused", "QuotaExceededError");
      return put.apply(this, args);
    };
  });
  await page.getByTestId("part-notes").click();
  await page.getByLabel("Game notes", { exact: true }).fill("UNSAVED_DOWNLOAD_SENTINEL");
  await expect(page.getByTestId("workspace-saved")).toContainText("Could not save");
  await page.evaluate(() => {
    const session = (
      window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
    ).__AGI_PROJECT__.getSession();
    session.flush = () => Promise.reject(new Error("Download awaited saving"));
  });
  const download = page.waitForEvent("download");
  await page.getByTestId("download-unsaved-edits").click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("agi-unsaved-edits.zip");
  const bytes = await readFile((await file.path())!);
  expect(bytes.readUInt32LE(0)).toBe(0x04034b50);
  expect(bytes.toString()).toContain("unsaved-edits/notes.txt");
  expect(bytes.toString()).toContain("UNSAVED_DOWNLOAD_SENTINEL");
  await expect(page.getByLabel("Game notes", { exact: true })).toHaveValue(
    "UNSAVED_DOWNLOAD_SENTINEL",
  );
  await page.screenshot({ path: test.info().outputPath("unsaved-download.png") });
  expect(pageErrors).toEqual([]);
});

test("recovery download reports browser failure and keeps the recovery data", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await starter(page);
  await page.getByTestId("btn-exit").click();
  await page.evaluate(async () => {
    const { listCachedGames } = await import("/src/project/gameStorage.ts");
    const id = listCachedGames().find((game) => game.title === "Recovery proof")!.projectId;
    const raw = "raw recovery bytes";
    const hash = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw))),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    localStorage.setItem(`monotio_agi.project-writes.${id}.downloadtest`, raw);
    localStorage.setItem(
      `monotio_agi.project-recovery.${id}.downloadtest`,
      JSON.stringify({ version: 1, hash, reason: "Earlier version" }),
    );
    window.dispatchEvent(new Event("project-save-journal"));
    URL.createObjectURL = () => {
      throw new Error("Browser refused the download");
    };
  });
  const recovery = page.getByTestId("pending-edit-recovery");
  await expect(recovery).toBeVisible();
  await recovery.getByRole("button", { name: "Download pending edits", exact: true }).click();
  await expect(recovery.getByRole("alert")).toHaveText(
    "Could not download pending edits: Browser refused the download. Try Download pending edits again.",
  );
  await page.screenshot({ path: test.info().outputPath("recovery-download-failure.png") });
  expect(errors).toEqual([]);
});

test("an older JSON VIEW journal opens its saved game with an edits download and one update @phone", async ({
  page,
}) => {
  const viewports =
    test.info().project.name === "iphone-webkit"
      ? [{ width: 390, height: 844 }]
      : [
          { width: 1063, height: 815 },
          { width: 1440, height: 900 },
          { width: 390, height: 844 },
        ];
  await page.setViewportSize(viewports[0]!);
  await isolateStorage(page);
  await page.goto("/");
  const fixture = JSON.parse(
    await readFile(new URL("../test/fixtures/view-builder-1.2.4.json", import.meta.url), "utf8"),
  ) as { cases: { profileId: string; input: BuildViewInput; bytes: number[] }[] };
  const oldView = fixture.cases.find((entry) => entry.profileId === "2.936")!;
  const retained = await page.evaluate(
    async ({ oldView, logic0, engineRoot }) => {
      const { compileProjectDocuments } = (await import(
        engineRoot + "authoring/projectDocuments.ts"
      )) as typeof ProjectDocumentsModule;
      const { writeProjectWorkspace, readProjectWorkspace } = (await import(
        engineRoot + "authoring/projectWorkspace.ts"
      )) as typeof ProjectWorkspaceModule;
      const { createContainer } = (await import(
        engineRoot + "container/container.ts"
      )) as typeof ContainerModule;
      const { ProjectHistory } = (await import(
        engineRoot + "authoring/projectHistory.ts"
      )) as typeof ProjectHistoryModule;
      const { sha256Hex } = (await import(engineRoot + "crypto.ts")) as typeof CryptoModule;
      const { projectDocumentId } = (await import(
        engineRoot + "authoring/projectContent.ts"
      )) as typeof ProjectContentModule;
      const { computeResourceRevision } = (await import(
        engineRoot + "authoring/resourceRevision.ts"
      )) as typeof ResourceRevisionModule;
      const { requireProjectId } = (await import(
        engineRoot + "gameIdentity.ts"
      )) as typeof GameIdentityModule;
      const { commitProject, loadAuthoredGameWithHistoryLifetime, authoringFingerprint } =
        await import("/src/project/gameStorage.ts");
      const { inspectEditableProject } = await import("/src/project/projectWorkspaceSource.ts");
      const { captureProjectJournal } = await import("/src/project/projectJournalCapture.ts");
      const { projectSaveJournalKey, writeProjectSaveJournal } =
        await import("/src/project/projectSaveJournal.ts");
      const projectId = requireProjectId("older-json-view-journal");
      const savedDocuments = {
        "logic:0": logic0,
        "logic:1": "accept.input(); return;",
        "view:1": JSON.stringify(oldView.input),
        words: '[["known",1]]',
        inventory: "[]",
      };
      const initial = compileProjectDocuments({
        files: Object.fromEntries(createContainer().files),
        documents: { ...savedDocuments, "view:1": Uint8Array.from(oldView.bytes) },
        profileId: "2.936",
      });
      await commitProject({
        projectId,
        workspaceId: "initial",
        commitId: "initial",
        expected: null,
        buildId: initial.build.identity.buildId,
        documents: [],
        data: {
          title: "Older journal",
          files: Object.fromEntries(initial.files()),
          words: [],
          workspace: writeProjectWorkspace(savedDocuments),
        },
      });
      const opened = (await loadAuthoredGameWithHistoryLifetime(projectId))!;
      const before = opened.data;
      const documents = {
        ...inspectEditableProject(before).documents,
        ...readProjectWorkspace(before.workspace!),
      };
      const content = 'print("UNSAVED_124_ROOM"); return;';
      const edited = { ...documents, "logic:1": content };
      const compile = (source: typeof documents) =>
        compileProjectDocuments({
          files: before.files,
          documents: { ...source, "view:1": Uint8Array.from(oldView.bytes) },
          profileId: "2.936",
        });
      const base = compile(documents);
      const image = compile(edited);
      const metadata = {
        label: "Recovered room",
        origin: "logic",
        author: "creator",
        time: 2,
      } as const;
      const history = new ProjectHistory(sha256Hex);
      history.record(documents, { ...metadata, label: "Opened", time: 1 });
      history.record(edited, metadata);
      const expected = {
        projectId,
        lifetime: opened.lifetime!,
        generation: before.generation ?? 0,
        revision: computeResourceRevision(before.files),
        authoring: authoringFingerprint(before.authoringState, before.workspace),
        buildId: base.build.identity.buildId,
      };
      const capture = captureProjectJournal({
        base: before,
        expected,
        openedAt: 1,
        baseImage: projectDocumentId(documents, sha256Hex),
        image: projectDocumentId(edited, sha256Hex),
        operations: [
          { kind: "edit", changes: [{ key: "logic:1", content, version: 2 }], metadata },
        ],
        request: {
          projectId,
          workspaceId: "released-session",
          commitId: "released-edit",
          expected,
          buildId: image.build.identity.buildId,
          documents: Object.keys(edited).map((key) => ({
            key,
            version: key === "logic:1" ? 2 : 1,
          })),
          data: {
            ...before,
            files: Object.fromEntries(image.files()),
            workspace: writeProjectWorkspace(edited),
            projectHistory: history.capturePortable(),
          },
        },
      });
      const key = projectSaveJournalKey(projectId, "released-owner");
      writeProjectSaveJournal(localStorage, key, [{ capture, attempted: false }]);
      return { key, raw: localStorage.getItem(key)! };
    },
    {
      oldView,
      logic0: releasedTemplates.at(-1)!.source,
      engineRoot: `/@fs${fileURLToPath(new URL("../../src/", import.meta.url))}`,
    },
  );
  // A full navigation reloads Home's index after the test seeds browser storage.
  await page.goto("/?proof#create/older-json-view-journal");
  const notice = page.getByTestId("pending-edit-recovery");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText(
    "These edits were made in an older version and can’t be added back automatically.",
  );
  await expect(page.getByRole("heading", { name: "Older journal", exact: true })).toBeVisible();
  await workspaceSaved(page);
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await expect(
      notice.getByRole("button", { name: "Download pending edits", exact: true }),
    ).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`older-journal-${viewport.width}.png`) });
  }
  const downloading = page.waitForEvent("download");
  await notice.getByRole("button", { name: "Download pending edits", exact: true }).click();
  const file = await downloading;
  expect(file.suggestedFilename()).toBe("agi-unsaved-edits.zip");
  const bytes = await readFile((await file.path())!);
  expect(bytes.readUInt32LE(0)).toBe(0x04034b50);
  expect(bytes.toString()).toContain("recovery-data/journal-1.json");
  expect(bytes.toString()).toContain(retained.raw);
  expect(bytes.toString()).toContain("UNSAVED_124_ROOM");
  await page.reload();
  await expect(notice).toBeVisible();
  await expect(page.getByRole("heading", { name: "Older journal", exact: true })).toBeVisible();
  await workspaceSaved(page);
  const saved = await page.evaluate(
    async ({ key, engineRoot }) => {
      const { loadAuthoredGame } = await import("/src/project/gameStorage.ts");
      const { requireProjectId } = (await import(
        engineRoot + "gameIdentity.ts"
      )) as typeof GameIdentityModule;
      const { readProjectWorkspace } = (await import(
        engineRoot + "authoring/projectWorkspace.ts"
      )) as typeof ProjectWorkspaceModule;
      const data = (await loadAuthoredGame(requireProjectId("older-json-view-journal")))!;
      return {
        updates: data.projectHistory!.commits.filter(
          (commit) => commit.label === "Updated for 1.2.5",
        ).length,
        logic: readProjectWorkspace(data.workspace!)["logic:1"],
        raw: localStorage.getItem(key),
      };
    },
    { ...retained, engineRoot: `/@fs${fileURLToPath(new URL("../../src/", import.meta.url))}` },
  );
  expect(saved).toEqual({ updates: 1, logic: "accept.input(); return;", raw: retained.raw });
});
