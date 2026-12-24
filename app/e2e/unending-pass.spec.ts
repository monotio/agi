import type { Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { readGameZip } from "../src/archive/gameZip.ts";
import { DEADLINES } from "./deadlines.ts";
import {
  downloadFromSettings,
  enterCreateMode,
  isolateStorage,
  playFromCreate,
  savedGameCard,
  textHook,
  waitForAutosaveAfter,
  waitForCycles,
  workspaceSaved,
} from "./engineProbe.ts";
import { expect, reviewShot, test } from "./test.ts";
import {
  openStoredWorkspace,
  openWorkspaceLogic,
  replaceWorkspaceDocument,
  runningWorkspaceDocument,
  workspaceDocument,
} from "./workspaceShared.ts";

/** The compiler behind Update, served by Vite's /@fs escape for seeding. */
const COMPILE_MODULE =
  "/@fs" + fileURLToPath(new URL("../../src/authoring/projectDocuments.ts", import.meta.url));

// Most tests wait out the notice's five seconds more than once.
test.describe.configure({ timeout: 120_000 });

const TITLE = "Endless loop";
/** A first loop's usual mistake: nothing sets the flag it waits for. */
const LOOP = "\nwaiting:\nif (!isset(f99)) {\n  goto waiting;\n}\n";
/** The same loop with something to wait for: the interpreter sets f99 when the sound ends. */
const SOUND_WAIT =
  "\nif (isset(new_room)) {\n  load.sound(chime_sound);\n  sound(chime_sound, f99);\n" +
  "  waiting:\n  if (!isset(f99)) {\n    goto waiting;\n  }\n}\n";

/**
 * Store a starter whose LOGIC 1 ends with `added`, through the commit that
 * Update makes, without running it. Returns LOGIC 1 as it was before.
 */
async function storeStarter(page: Page, added: string): Promise<string> {
  await isolateStorage(page);
  await page.route("**/fixtures/", (route) => route.fulfill({ json: [] }));
  await page.goto("/");
  const healthy = await page.evaluate(
    async ({ title, added, compileModule }) => {
      const { prepareLocalProject } = await import("/src/project/localProject.ts");
      const { commitProject } = await import("/src/project/gameStorage.ts");
      const { compileProjectDocuments } = await import(compileModule);
      const { readProjectWorkspace, writeProjectWorkspace } = await import(
        compileModule.replace("projectDocuments.ts", "projectWorkspace.ts")
      );
      const prepared = prepareLocalProject({ title, kind: "starter" });
      const data = prepared.data();
      const documents = { ...readProjectWorkspace(data.workspace) };
      const healthy = documents["logic:1"] as string;
      documents["logic:1"] = healthy + added;
      const { sources } = data.authoringState as unknown as {
        sources: { logics: [number, string][] };
      };
      sources.logics.find(([num]) => num === 1)![1] = documents["logic:1"];
      const compiled = compileProjectDocuments({
        files: data.files,
        profileId: data.library!.profile,
        documents,
      });
      await commitProject({
        projectId: prepared.projectId,
        commitId: crypto.randomUUID(),
        workspaceId: prepared.workspaceId,
        buildId: compiled.build.identity.buildId,
        expected: null,
        documents: Object.keys(documents)
          .sort()
          .map((key) => ({ key, version: 0 })),
        data: {
          ...data,
          files: Object.fromEntries(compiled.files()),
          workspace: writeProjectWorkspace(compiled.documents()),
          library: { ...data.library!, revision: compiled.build.identity.revision },
        },
      });
      return healthy;
    },
    { title: TITLE, added, compileModule: COMPILE_MODULE },
  );
  await page.reload();
  await expect(savedGameCard(page, TITLE)).toBeVisible();
  return healthy;
}

const notice = (page: Page) => page.getByTestId("repeating-notice");

/** The page names the LOGIC five seconds into the pass, and the game stands still. */
async function expectStuck(page: Page, words: string): Promise<void> {
  await expect(notice(page).getByText(words, { exact: true })).toBeVisible({
    timeout: DEADLINES.project,
  });
  await expect(notice(page)).toBeInViewport({ ratio: 1 });
}
const IN_CREATE = "LOGIC 1 seems to repeat forever. Change it, then update the game.";
const IN_PLAY = "The game seems stuck in LOGIC 1. Restart it if it does not go on.";

async function expectPlaysOn(page: Page): Promise<void> {
  await expect(notice(page)).toBeHidden();
  await waitForCycles(page, 20);
  expect((await textHook(page)).room).toBe(1);
}

test("a project saved with an endless loop opens, says so, is fixed and plays on @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const healthy = await storeStarter(page, LOOP);
  await openStoredWorkspace(page, TITLE);
  await expectStuck(page, IN_CREATE);
  await reviewShot(page, "endless-loop-create-1280");

  await page.reload();
  await expectStuck(page, IN_CREATE);
  await page.getByTestId("parts-list").getByTestId("part-words").click();
  await notice(page).getByRole("button", { name: "Open LOGIC 1", exact: true }).click();
  await expect(page.getByTestId("project-tab-logic:1")).toHaveAttribute("aria-selected", "true");
  await expect(notice(page).getByRole("button")).toHaveCount(0);

  await replaceWorkspaceDocument(page, "logic:1", healthy);
  await expect.poll(() => runningWorkspaceDocument(page, "logic:1")).toBe(healthy);
  await expectPlaysOn(page);
  await reviewShot(page, "endless-loop-fixed-1280");

  await page.reload();
  await expectPlaysOn(page);
});

async function updateAndKeepPlaying(page: Page): Promise<void> {
  await workspaceSaved(page);
  await page.getByTestId("workspace-update-menu").click();
  await page.getByRole("menuitem", { name: "Update and keep playing", exact: true }).click();
}

test("Undo and History take the game back to before the loop", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const healthy = await storeStarter(page, "");
  await openStoredWorkspace(page, TITLE);
  await waitForCycles(page, 5);

  await replaceWorkspaceDocument(page, "logic:1", healthy + LOOP, false);
  await updateAndKeepPlaying(page);
  await expectStuck(page, IN_CREATE);
  await page.getByTestId("workspace-undo").click();
  await expect.poll(() => runningWorkspaceDocument(page, "logic:1")).toBe(healthy);
  await expectPlaysOn(page);

  await replaceWorkspaceDocument(page, "logic:1", healthy + LOOP);
  await expectStuck(page, IN_CREATE);
  await page.getByTestId("workspace-saved").click();
  await page
    .getByTestId("workspace-history")
    .getByRole("button", { name: "Restore", exact: true })
    .last()
    .click();
  await expect.poll(() => runningWorkspaceDocument(page, "logic:1")).toBe(healthy);
  await expectPlaysOn(page);
});

test("the Project file and the library answer while the loop runs", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const healthy = await storeStarter(page, LOOP);
  await openStoredWorkspace(page, TITLE);
  await expectStuck(page, IN_CREATE);
  const download = page.waitForEvent("download");
  await downloadFromSettings(page, true);
  const file = await readGameZip(new Uint8Array(await readFile(await (await download).path())));
  expect(
    file.project?.workspace?.documents.find((part) => part.key === "logic:1")?.content,
  ).toEqual({ type: "text", text: healthy + LOOP });
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("settings-download-dialog")).toBeHidden();

  await page.getByTestId("btn-exit").click();
  await openStoredWorkspace(page, TITLE);
  await expectStuck(page, IN_CREATE);
  await replaceWorkspaceDocument(page, "logic:1", healthy, false);
  await updateAndKeepPlaying(page);
  await expect.poll(() => runningWorkspaceDocument(page, "logic:1")).toBe(healthy);
  await expectPlaysOn(page);
});

/** A starter that scores 7 points and is stuck for good when the player types "open tree". */
const TYPED_LOOP =
  '\nif (said("open", "tree")) {\n  assignn(v3, 7);\n  set(f98);\n}\n' +
  `if (isset(f98)) {${LOOP}}\n`;

async function getStuckInPlay(page: Page): Promise<void> {
  await waitForCycles(page, 60);
  await page.getByTestId("input-line").fill("open tree");
  await page.getByTestId("input-line").press("Enter");
  await expectStuck(page, IN_PLAY);
}

/** Views the first tenth of the timeline, which lies before the loop. */
async function viewBeforeTheLoop(page: Page): Promise<void> {
  const resume = page.getByTestId("btn-history-resume");
  if (!(await resume.isVisible())) await page.getByTestId("btn-transport-pause").click();
  const timeline = page.getByTestId("history-timeline");
  const box = (await timeline.boundingBox())!;
  await timeline.click({ position: { x: box.width * 0.1, y: box.height / 2 } });
  await expect(resume).toBeEnabled();
  await expect(notice(page)).toBeHidden();
}

test("a stuck game resumes from an earlier moment and keeps its timeline and drafts", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const healthy = await storeStarter(page, TYPED_LOOP);
  await openStoredWorkspace(page, TITLE);
  const draft = `${healthy}\n// Not updated yet\n`;
  await replaceWorkspaceDocument(page, "logic:1", draft, false);
  await playFromCreate(page);
  await getStuckInPlay(page);
  await reviewShot(page, "endless-loop-play-1280");

  await viewBeforeTheLoop(page);
  await page.getByTestId("btn-history-resume").click();
  await expectPlaysOn(page);
  await expect(page.getByTestId("history-error")).toHaveCount(0);

  await viewBeforeTheLoop(page);
  await expect(page.getByTestId("btn-undo-rewind")).toHaveCount(0);
  await reviewShot(page, "endless-loop-timeline-1280");
  await page.getByRole("button", { name: "LIVE", exact: true }).click();

  await page.reload();
  await expectPlaysOn(page);
  await viewBeforeTheLoop(page);
  await page.getByTestId("btn-history-resume").click();
  await expectPlaysOn(page);
  await openWorkspaceLogic(page);
  expect(await workspaceDocument(page, "logic:1")).toBe(draft);
});

test("Play returns to the moment Create opened, and a reload to the one before the loop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const healthy = await storeStarter(page, TYPED_LOOP);
  await openStoredWorkspace(page, TITLE);
  await playFromCreate(page);
  await getStuckInPlay(page);
  await enterCreateMode(page);
  await expectStuck(page, IN_CREATE);
  await playFromCreate(page);
  await expect(notice(page)).toBeHidden();
  await expectStuck(page, IN_PLAY);
  await reviewShot(page, "endless-loop-back-in-play-1280");
  await page.reload();
  await expectPlaysOn(page);
  expect((await textHook(page)).rows[0]).toContain("Score:0");

  await getStuckInPlay(page);
  await enterCreateMode(page);
  await replaceWorkspaceDocument(page, "logic:1", healthy);
  await playFromCreate(page);
  await expectPlaysOn(page);
  const { cycle, rows } = await textHook(page);
  expect(rows[0]).toContain("Score:7");
  await waitForAutosaveAfter(page, cycle);
  await page.reload();
  await expectPlaysOn(page);
  expect((await textHook(page)).rows[0]).toContain("Score:7");
});

test("a stuck game that cannot resume keeps its notice, and Restart plays on", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  // The worker refuses a moment that is no longer the one on screen.
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message: { type?: string }, ...rest: never[]) {
      const sent = message.type === "historyViewTake" ? { ...message, generation: -1 } : message;
      Reflect.apply(post, this, [sent, ...rest]);
    };
  });
  await storeStarter(page, TYPED_LOOP);
  await openStoredWorkspace(page, TITLE);
  await playFromCreate(page);
  await getStuckInPlay(page);

  await viewBeforeTheLoop(page);
  await page.getByTestId("btn-history-resume").click();
  await expect(page.getByTestId("history-error")).toBeVisible();
  await page.getByRole("button", { name: "LIVE", exact: true }).click();
  await expectStuck(page, IN_PLAY);
  await notice(page).getByRole("button", { name: "Restart", exact: true }).click();
  await expectPlaysOn(page);
});

test("a loop that waits for a sound plays the sound and goes on without a notice", async ({
  page,
}) => {
  await storeStarter(page, SOUND_WAIT);
  await page.evaluate(() => {
    const seen = window as unknown as { noticed: boolean };
    seen.noticed = false;
    new MutationObserver(() => {
      if (document.querySelector('[data-testid="repeating-notice"]')) seen.noticed = true;
    }).observe(document.body, { childList: true, subtree: true });
  });
  await openStoredWorkspace(page, TITLE);
  await expectPlaysOn(page);
  expect(await page.evaluate(() => (window as unknown as { noticed: boolean }).noticed)).toBe(
    false,
  );
});

test("the notices fit a phone and open the LOGIC that repeats @phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const healthy = await storeStarter(page, LOOP);
  await openStoredWorkspace(page, TITLE);
  await page.getByTestId("workspace-parts").click();
  // On a phone the editor lies over the game until Game is pressed.
  const game = page
    .getByRole("group", { name: "Workspace view", exact: true })
    .getByRole("button", { name: "Game", exact: true });
  await game.click();
  await expectStuck(page, IN_CREATE);
  await reviewShot(page, "endless-loop-create-390");
  // Play starts its own game, which gets stuck in turn.
  await playFromCreate(page);
  await expect(notice(page)).toBeHidden();
  await expectStuck(page, IN_PLAY);
  await reviewShot(page, "endless-loop-play-390");

  await enterCreateMode(page);
  await game.click();
  await expectStuck(page, IN_CREATE);
  await notice(page).getByRole("button", { name: "Open LOGIC 1", exact: true }).click();
  const editor = page.getByTestId("workspace-logic-editor").filter({ visible: true });
  await expect(editor.locator(".view-lines")).toContainText("draw.pic", {
    timeout: DEADLINES.editor,
  });
  await replaceWorkspaceDocument(page, "logic:1", healthy);
  await expectPlaysOn(page);
});
