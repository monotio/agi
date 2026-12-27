import type { BrowserContext, Page } from "@playwright/test";
import type { ProjectSession } from "../src/project/projectSession.ts";
import {
  configureAi,
  editFromCard,
  enterPlayMode,
  isolateStorage,
  openLibraryActions,
  openSavedGameDetails,
  openWorldMap,
  openWorldRoom,
  openWorkspaceAgent,
  refuseDraftWrites,
  savedGameCard,
  textHook,
  waitForGameInput,
  waitForRoom,
  workspaceSaved,
  workspaceUpdated,
} from "./engineProbe.ts";
import { expect, test } from "./test.ts";
import { openParts, storedDocument } from "./workspaceShared.ts";

// One tab edits a game. A tab that opens it, or takes it back, asks the tab that has it to save
// and close it first, so the tab in use starts with everything typed before and nothing that the
// other tab does can stop it. A tab that does not answer holds the opening up for a few seconds.

type Probe = { __AGI_PROJECT__: { getSession(): ProjectSession | null } };

test.use({ viewport: { width: 1280, height: 720 } });

async function openNotes(page: Page) {
  await page.waitForFunction(
    () => (window as unknown as Probe).__AGI_PROJECT__.getSession() !== null,
  );
  await openParts(page);
  await page.getByTestId("part-notes").click();
  const notes = page.getByLabel("Game notes", { exact: true });
  await expect(notes).toBeVisible();
  return notes;
}

/** A phone shows either the editor or the game. */
async function show(page: Page, view: "Edit" | "Game"): Promise<void> {
  if (page.viewportSize()!.width > 600) return;
  await page
    .getByRole("group", { name: "Workspace view", exact: true })
    .getByRole("button", { name: view, exact: true })
    .click();
}

/** A new starter game, open in Create on its Notes. */
async function starter(page: Page) {
  await isolateStorage(page);
  await page.goto("/");
  await configureAi(page, { provider: "stub" });
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await waitForRoom(page, 1);
  const notes = await openNotes(page);
  await workspaceSaved(page);
  const projectId = await page.evaluate(() => location.hash.split("/")[1]!);
  return { notes, projectId };
}

async function openTab(page: Page, url: string) {
  await page.goto(url);
  await waitForRoom(page, 1, { coldBoot: true });
  return openNotes(page);
}

const notice = (page: Page) => page.getByTestId("other-tab-notice");
const takeBack = (page: Page) =>
  notice(page).getByRole("button", { name: "Take back", exact: true }).click();

/** This tab edits: it takes a letter, and Update brings the text into the stored game. */
async function editAndUpdate(page: Page, projectId: string, text: string): Promise<void> {
  await show(page, "Edit");
  const notes = page.getByLabel("Game notes", { exact: true });
  await expect(notes).toHaveJSProperty("readOnly", false);
  await notes.fill(text);
  await show(page, "Game");
  await workspaceUpdated(page);
  await show(page, "Edit");
  await expect(notes).toHaveJSProperty("readOnly", false);
  expect(await storedDocument(page, projectId, "notes")).toBe(text);
}

for (const size of [
  { width: 1280, height: 720, tag: "" },
  { width: 390, height: 844, tag: " @phone" },
])
  test(`a tab that cannot save keeps editing until Try again brings the latest text across${size.width === 1280 ? "" : ` ${size.width}`}${size.tag}`, async ({
    page,
    context,
  }) => {
    await page.setViewportSize(size);
    const { notes, projectId } = await starter(page);
    await editAndUpdate(page, projectId, "A locked door.");
    const second = await context.newPage();
    await second.setViewportSize(size);
    const other = await openTab(second, page.url());
    await expect(other).toHaveValue("A locked door.");
    await expect(notice(page)).toBeVisible();
    const put = await second.evaluateHandle(() => IDBObjectStore.prototype.put);
    await refuseDraftWrites(second, "Storage is full");
    await other.fill("A hidden key.");
    const save = second.getByTestId("workspace-saved");
    await expect(save).toBeVisible();
    await expect(save).toHaveText("Could not save. Retry");

    await takeBack(page);
    for (const view of size.width <= 600 ? (["Edit", "Game"] as const) : (["Edit"] as const)) {
      await show(page, view);
      await expect(notice(page)).toContainText(
        "This game is open in another tab. Close that tab, then try again.",
      );
      await expect(notice(page)).toBeInViewport({ ratio: 1 });
      if (size.width <= 600)
        await page.screenshot({
          path: test.info().outputPath(`kept-notice-${view}-${size.width}.png`),
          animations: "disabled",
        });
    }
    await show(page, "Edit");
    await expect(notes).toHaveJSProperty("readOnly", true);
    await expect(notice(second)).toHaveCount(0);
    await expect(other).toBeEditable();
    await expect(other).toHaveValue("A hidden key.");
    await second.screenshot({
      path: test.info().outputPath(`kept-unsaved-note-${size.width}.png`),
      animations: "disabled",
    });

    await second.evaluate((original) => {
      IDBObjectStore.prototype.put = original;
    }, put);
    await save.click();
    await workspaceSaved(second);
    await second.getByTestId("workspace-undo").click();
    await expect(other).toHaveValue("A locked door.");
    await other.fill("The key is under the mat.");
    await workspaceSaved(second);
    await notice(page).getByRole("button", { name: "Try again", exact: true }).click();
    await expect(notice(page)).toBeHidden();
    await expect(notes).toHaveValue("The key is under the mat.");
    await expect(other).toHaveJSProperty("readOnly", true);
    await editAndUpdate(page, projectId, "The key opens the door.");
  });

test("the older tab's Agent cannot stop the tab in use from updating the game @webkit-desktop", async ({
  page,
  context,
}) => {
  const { notes, projectId } = await starter(page);
  await notes.fill("Typed in the first tab.");
  await openWorkspaceAgent(page);
  await page.getByTestId("agent-message").fill("Add a welcome sign");

  const second = await context.newPage();
  await expect(await openTab(second, page.url())).toHaveValue("Typed in the first tab.");
  await expect(notice(page)).toBeVisible();
  await page.getByTestId("agent-send").click();
  await expect(page.getByTestId("agent-error")).toHaveText(
    "This game is open in another tab. Press Take back to go on here.",
  );
  await expect(page.getByTestId("agent-message")).toHaveValue("Add a welcome sign");
  await page.screenshot({ path: test.info().outputPath("older-tab-agent.png") });

  await editAndUpdate(second, projectId, "Typed in the first tab. And in the second.");
  await expect(notice(second)).toHaveCount(0);
  // The older tab has nothing left to save, so it can leave.
  await page.getByTestId("btn-exit").click();
  await expect(page.getByTestId("saved-game-gallery")).toBeVisible();
  await editAndUpdate(second, projectId, "Typed after the first tab left.");
});

test("the older tab's Agent opens without a failed save, and only Take back is offered", async ({
  page,
  context,
}) => {
  await starter(page);
  const second = await context.newPage();
  await openTab(second, page.url());
  await expect(notice(page)).toBeVisible();

  // The Agent's first chat here is a new one, which this tab may not save.
  await openWorkspaceAgent(page);
  const panel = page.getByTestId("workspace-agent-panel");
  await expect(page.getByTestId("agent-message")).toBeEnabled();
  await panel.getByRole("button", { name: "Chats", exact: true }).click();
  await panel.getByRole("button", { name: "New chat", exact: true }).click();
  await panel.getByRole("button", { name: "Chats", exact: true }).click();
  await panel.getByRole("button", { name: "Untitled chat", exact: true }).last().click();
  await expect(page.getByTestId("agent-retry-save")).toHaveCount(0);
  await expect(page.getByTestId("agent-error")).toHaveCount(0);
  await expect(panel).not.toContainText("failed");
  await page.screenshot({ path: test.info().outputPath("older-tab-agent-opens.png") });

  // A chat belongs to the game, so deleting one needs Take back too.
  await panel.getByRole("button", { name: "Chats", exact: true }).click();
  const chats = panel.getByRole("navigation", { name: "Chats", exact: true });
  const remove = chats.getByRole("button", { name: /^Delete / });
  const before = await remove.count();
  await remove.first().click();
  await expect(page.getByTestId("agent-error")).toHaveText(
    "This game is open in another tab. Press Take back to go on here.",
  );
  await expect(remove).toHaveCount(before);
  await expect(page.getByTestId("agent-retry-save")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("older-tab-agent-delete.png") });

  await takeBack(page);
  await expect(notice(page)).toBeHidden();
  await expect(page.getByTestId("agent-error")).toHaveCount(0);
  await expect(page.getByTestId("agent-retry-save")).toHaveCount(0);
});

test("words and art waiting for the Agent are there after Take back, in their own game only", async ({
  page,
  context,
}) => {
  const { encodePngRgb } = await import("../../src/picture/png.ts");
  const { projectId } = await starter(page);
  const game = page.url();
  await openWorkspaceAgent(page);
  const words = page.getByTestId("agent-message");
  const art = page.getByTestId("agent-pending-references");
  await page.getByTestId("agent-attach-reference").click();
  const upload = page.getByTestId("reference-upload");
  await upload.getByTestId("reference-room-file").setInputFiles({
    name: "bridge.png",
    mimeType: "image/png",
    buffer: Buffer.from(encodePngRgb(1, 1, new Uint8Array([0, 0, 170]))),
  });
  await upload.getByTestId("reference-attach").click();
  await expect(upload.getByTestId("reference-staged")).toBeVisible();
  await upload.getByRole("button", { name: "Close", exact: true }).click();
  await words.fill("Paint the bridge like this");
  await expect(art).toContainText("Room 1");

  const second = await context.newPage();
  await openTab(second, game);
  await expect(notice(page)).toBeVisible();
  await expect(words).toHaveValue("Paint the bridge like this");
  await words.fill("Paint the bridge like this, at night");
  await takeBack(page);
  await expect(notice(page)).toBeHidden();
  await openWorkspaceAgent(page);
  await expect(words).toHaveValue("Paint the bridge like this, at night");
  await expect(art).toContainText("Room 1");
  await page.screenshot({ path: test.info().outputPath("words-after-take-back.png") });

  await page.goto("/#create-adventure");
  await page.getByRole("button", { name: "Make a new game", exact: true }).click();
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page).not.toHaveURL(game);
  await waitForRoom(page, 1);
  await openWorkspaceAgent(page);
  await expect(words).toBeEnabled();
  await expect(words).toHaveValue("");
  await expect(art).toHaveCount(0);

  await page.goto("/#create-adventure");
  await editFromCard(page, page.locator(`[data-project-id="${projectId}"]`));
  await waitForRoom(page, 1);
  await openWorkspaceAgent(page);
  await expect(words).toHaveValue("Paint the bridge like this, at night");
  await expect(art).toContainText("Room 1");
  const panel = page.getByTestId("workspace-agent-panel");
  await panel.getByRole("button", { name: "Send", exact: true }).click();
  await expect(words).toHaveValue("");
  await expect(art).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await takeBack(second);
  await expect(notice(page)).toBeVisible();
  await takeBack(page);
  await expect(notice(page)).toBeHidden();
  await openWorkspaceAgent(page);
  await expect(panel).toContainText("Paint the bridge like this, at night");
  await expect(words).toBeEnabled();
  await expect(words).toHaveValue("");
  await expect(art).toHaveCount(0);
});

test("the tab that opens a game gets what is still being typed in a field of the other @webkit-desktop", async ({
  page,
  context,
}) => {
  await starter(page);
  await page.getByTestId("part-inventory").click();
  const table = page.getByTestId("workspace-table-editor");
  await table.getByRole("button", { name: "Add object", exact: true }).click();
  await workspaceSaved(page);
  const object = (tab: Page) =>
    tab.getByTestId("workspace-table-editor").locator("tbody tr").first().getByRole("textbox");
  await object(page).fill("golden key");
  await expect(object(page)).toBeFocused();
  const second = await context.newPage();
  await openTab(second, page.url());
  await second.getByTestId("part-inventory").click();
  await expect(object(second)).toHaveValue("golden key");

  await enterPlayMode(second);
  await openWorldRoom(await openWorldMap(second), 1);
  await second.getByTestId("map-note").fill("The gardener hides the key here.");
  await expect(second.getByTestId("map-note")).toBeFocused();
  await takeBack(page);
  await expect(notice(page)).toBeHidden();
  await workspaceSaved(page);
  await enterPlayMode(page);
  await openWorldRoom(await openWorldMap(page), 1);
  await expect(page.getByTestId("map-note")).toHaveValue("The gardener hides the key here.");
});

test("a tab keeps its game while a Playing note waits for storage, also when the game is only played", async ({
  page,
  context,
}) => {
  await starter(page);
  const title = await page.getByRole("heading", { level: 1 }).innerText();
  await page.getByTestId("btn-exit").click();
  await savedGameCard(page, title).getByTestId("btn-resume-cached").click();
  await waitForRoom(page, 1);
  await openWorldRoom(await openWorldMap(page), 1);
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem;
    const storage = window as unknown as { hasSpace?: boolean };
    Storage.prototype.setItem = function (key, value) {
      if (!storage.hasSpace && key.startsWith("monotio_agi.map."))
        throw new DOMException("Full storage", "QuotaExceededError");
      setItem.call(this, key, value);
    };
  });
  const note = (tab: Page) => tab.getByTestId("map-note");
  await note(page).fill("The gardener hides the key here.");
  const second = await context.newPage();
  await second.goto(page.url());
  await expect(second.getByRole("alert")).toHaveText(
    "This game is open in another tab. Close that tab, then try again.",
  );
  await expect(note(page)).toBeEditable();
  await expect(note(page)).toHaveValue("The gardener hides the key here.");

  await page.evaluate(() => Object.assign(window, { hasSpace: true }));
  await note(page).fill("The gardener hides a golden key here.");
  await savedGameCard(second, title).getByTestId("btn-resume-cached").click();
  await waitForRoom(second, 1, { coldBoot: true });
  await openWorldRoom(await openWorldMap(second), 1);
  await expect(note(second)).toHaveValue("The gardener hides a golden key here.");
});

test("Home changes a game only after the tab that edits it has closed @webkit-desktop", async ({
  page,
  context,
}) => {
  const refusal = "This game is open in another tab. Close that tab, then try again.";
  const { projectId } = await starter(page);
  const title = await page.getByRole("heading", { level: 1 }).innerText();
  const home = await context.newPage();
  await home.goto("/");
  const card = savedGameCard(home, title);
  const details = await openSavedGameDetails(card);
  const rooms = details.getByRole("switch", {
    name: "AI makes new rooms when the hero walks into one",
  });
  const before = await rooms.isChecked();
  await rooms.click();
  await expect(details.getByRole("alert")).toHaveText(refusal);
  expect(await rooms.isChecked()).toBe(before);
  await home.screenshot({ path: test.info().outputPath("room-setting-on-home.png") });
  await home.keyboard.press("Escape");
  await expect(details).toBeHidden();

  await openLibraryActions(home, card);
  await home.getByTestId("rename-game").click();
  await home.getByLabel("Game name", { exact: true }).fill("A better name");
  const rename = home.getByRole("button", { name: "Rename", exact: true });
  await rename.click();
  await expect(home.getByText(refusal)).toBeVisible();
  await home.getByText(refusal).scrollIntoViewIfNeeded();
  await home.screenshot({ path: test.info().outputPath("rename-on-home.png") });

  await editAndUpdate(page, projectId, "Typed after both.");
  await page.close();
  // A browser may let go of a closed tab a moment later.
  await expect
    .poll(() =>
      home.evaluate(async () =>
        (await navigator.locks.query()).held!.some(({ name }) =>
          name!.startsWith("monotio_agi.edit."),
        ),
      ),
    )
    .toBe(false);
  await rename.click();
  await expect(savedGameCard(home, "A better name")).toBeVisible();
  expect(await storedDocument(home, projectId, "notes")).toBe("Typed after both.");
});

test("a tab that does not answer holds the game back for a few seconds, and what it saved is there", async ({
  page,
  context,
}) => {
  // This tab never hears that another one opens the game, like a tab that hangs.
  await page.addInitScript(() => Reflect.deleteProperty(window, "BroadcastChannel"));
  const { notes, projectId } = await starter(page);
  await notes.fill("Typed in the first tab.");
  await workspaceSaved(page);
  const second = await context.newPage();
  await expect(await openTab(second, page.url())).toHaveValue("Typed in the first tab.");
  await expect(notice(page)).toBeVisible();
  await editAndUpdate(second, projectId, "Typed in the second tab.");
  // The tab that hung closes, and a third one asks the tab in use as usual.
  await page.close();
  const third = await context.newPage();
  await expect(await openTab(third, second.url())).toHaveValue("Typed in the second tab.");
  await expect(notice(second)).toBeVisible();
  await editAndUpdate(third, projectId, "Typed in the third tab.");
});

/** This tab's save at a handover waits until the returned function runs. */
async function holdSave(page: Page): Promise<() => Promise<void>> {
  await page.evaluate(() => {
    const drafts = (window as unknown as Probe).__AGI_PROJECT__.getSession()!.drafts();
    const flush = drafts.flush.bind(drafts);
    const held = new Promise<void>((release) => Object.assign(window, { release }));
    drafts.flush = () => held.then(flush);
  });
  return () => page.evaluate(() => (window as unknown as { release(): void }).release());
}

test("a tab closed while it saves for another one leaves its text to that tab @webkit-desktop", async ({
  page,
  context,
}) => {
  const { notes, projectId } = await starter(page);
  await holdSave(page);
  await notes.fill("Typed just before.");
  const second = await context.newPage();
  const opening = openTab(second, page.url());
  await expect(notice(page)).toBeVisible();
  await expect(notes).toHaveJSProperty("readOnly", true);
  await page.close();
  await expect(await opening).toHaveValue("Typed just before.");
  await editAndUpdate(second, projectId, "Typed just before. And after.");
});

test("a tab closed while it opens the game leaves it to be taken back @webkit-desktop", async ({
  page,
  context,
}) => {
  const { notes, projectId } = await starter(page);
  const release = await holdSave(page);
  await notes.fill("Typed just before.");
  const second = await context.newPage();
  await second.goto(page.url());
  await expect(notice(page)).toBeVisible();
  await second.close();
  await release();
  await takeBack(page);
  await expect(notice(page)).toBeHidden();
  await expect(notes).toHaveValue("Typed just before.");
  await editAndUpdate(page, projectId, "Typed just before. And after.");
});

test("three tabs that open a game at once leave one of them editing @webkit-desktop", async ({
  page,
  context,
}) => {
  const { notes, projectId } = await starter(page);
  await notes.fill("Typed first.");
  await workspaceSaved(page);
  const url = page.url();
  await page.goto("about:blank");
  const tabs = [page, await context.newPage(), await context.newPage()];
  await Promise.all(tabs.map((tab) => tab.goto(url)));
  // The game stands still in a tab that loses it, before its first room if another tab was faster.
  const paused = () => Promise.all(tabs.map((tab) => notice(tab).isVisible()));
  await expect
    .poll(async () => (await paused()).filter(Boolean).length, { timeout: 30_000 })
    .toBe(2);
  const inUse = tabs[(await paused()).indexOf(false)]!;
  await waitForRoom(inUse, 1, { coldBoot: true });
  await expect(await openNotes(inUse)).toHaveValue("Typed first.");
  for (const tab of tabs) {
    const editing = await tab.evaluate(() => {
      const session = (window as unknown as Probe).__AGI_PROJECT__.getSession();
      return session !== null && !session.closed;
    });
    expect(editing).toBe(tab === inUse);
    // Text typed in a tab that does not have the game would be lost.
    await expect(tab.getByLabel("Game notes", { exact: true })).toHaveJSProperty(
      "readOnly",
      tab !== inUse,
    );
  }
  for (const [index, tab] of tabs.entries())
    await tab.screenshot({ path: test.info().outputPath(`tab-${index}.png`) });
  await editAndUpdate(inUse, projectId, "Typed first. Typed second.");
  // Any of the others can have the game, with everything in it.
  const next = tabs.find((tab) => tab !== inUse)!;
  await takeBack(next);
  await expect(notice(next)).toBeHidden();
  await expect(next.getByLabel("Game notes", { exact: true })).toHaveValue(
    "Typed first. Typed second.",
  );
  await editAndUpdate(next, projectId, "Typed third.");
  await expect(notice(inUse)).toBeVisible();
});

test("two tabs take the game back from each other, and no text is lost @webkit-desktop", async ({
  page,
  context,
}) => {
  const { notes, projectId } = await starter(page);
  await notes.fill("One.");
  const second = await context.newPage();
  const other = await openTab(second, page.url());
  await expect(other).toHaveValue("One.");
  await other.fill("One. Two.");
  await takeBack(page);
  await expect(notice(second)).toBeVisible();
  await expect(notes).toHaveValue("One. Two.");
  await expect(notes).toHaveJSProperty("readOnly", false);
  await notes.fill("One. Two. Three.");
  await takeBack(second);
  await expect(notice(page)).toBeVisible();
  await expect(other).toHaveValue("One. Two. Three.");
  await editAndUpdate(second, projectId, "One. Two. Three. Four.");
  await expect(notes).toHaveJSProperty("readOnly", true);
});

/** A game in Play saves its place every few seconds. Here it only does when a tab asks for it. */
async function saveOnlyWhenAsked(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const post = Worker.prototype.postMessage as (...args: unknown[]) => void;
    Worker.prototype.postMessage = function (this: Worker, message: { type: string }, ...rest) {
      const boot = message.type === "boot" ? { autosaveMs: 3_600_000 } : {};
      Reflect.apply(post, this, [{ ...message, ...boot }, ...rest]);
    };
  });
}

/** Walk east for a while and stand still. */
async function walk(tab: Page): Promise<number> {
  await waitForGameInput(tab);
  const { egoX: from } = await textHook(tab);
  await tab.keyboard.press("ArrowRight");
  await expect.poll(async () => (await textHook(tab)).egoX).toBeGreaterThan(from + 10);
  await tab.keyboard.press("ArrowRight");
  let stands = await textHook(tab);
  await expect
    .poll(async () => {
      const now = await textHook(tab);
      if (now.egoX !== stands.egoX) stands = now;
      return now.cycle - stands.cycle;
    })
    .toBeGreaterThan(10);
  return stands.egoX;
}

test("the hero stands where the other tab left him, however lately the game was saved", async ({
  page,
  context,
}) => {
  await saveOnlyWhenAsked(context);
  await starter(page);
  await enterPlayMode(page);
  const stood = await walk(page);
  const second = await context.newPage();
  await second.goto(page.url());
  await waitForRoom(second, 1, { coldBoot: true });
  await expect.poll(async () => (await textHook(second)).egoX).toBe(stood);
  const further = await walk(second);
  await takeBack(page);
  await expect(notice(page)).toBeHidden();
  await expect.poll(async () => (await textHook(page)).egoX).toBe(further);
});

test("a game that was never saved opens where the hero stands in the other tab", async ({
  page,
  context,
}) => {
  await saveOnlyWhenAsked(context);
  await starter(page);
  const title = await page.getByRole("heading", { level: 1 }).innerText();
  const play = (tab: Page) => savedGameCard(tab, title).getByTestId("btn-resume-cached").click();
  const second = await context.newPage();
  await second.goto("/");
  await page.getByTestId("btn-exit").click();
  await play(page);
  await waitForRoom(page, 1);
  const stood = await walk(page);
  await play(second);
  await waitForRoom(second, 1);
  await expect.poll(async () => (await textHook(second)).egoX).toBe(stood);
});

test("a tab still open from the last release gives the game up and can take it back", async ({
  page,
  context,
}) => {
  // The last release takes no lock for a game it edits and asks no other tab for it.
  await page.addInitScript(() => {
    const request = LockManager.prototype.request;
    LockManager.prototype.request = function (this: LockManager, name: string, ...rest: unknown[]) {
      return name.startsWith("monotio_agi.edit.")
        ? Promise.resolve((rest.at(-1) as (lock: null) => unknown)(null))
        : Reflect.apply(request, this, [name, ...rest]);
    } as typeof request;
    Reflect.deleteProperty(window, "BroadcastChannel");
  });
  const { notes, projectId } = await starter(page);
  await notes.fill("Typed in the old tab.");
  await workspaceSaved(page);
  const second = await context.newPage();
  await expect(await openTab(second, page.url())).toHaveValue("Typed in the old tab.");
  await expect(notice(page)).toBeVisible();
  await expect(notes).toHaveJSProperty("readOnly", true);
  await editAndUpdate(second, projectId, "Typed in the new tab.");
  await takeBack(page);
  await expect(notice(second)).toBeVisible();
  await expect(notes).toHaveValue("Typed in the new tab.");
  await editAndUpdate(page, projectId, "Typed in the old tab again.");
});
