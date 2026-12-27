import type { Page } from "@playwright/test";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { test, expect } from "./test.ts";
import {
  configureAi,
  isolateStorage,
  openCreateAdventure,
  savedGameCard,
  textHook,
  waitForAutosaveAfter,
  workspaceSaved,
  workspaceUpdated,
} from "./engineProbe.ts";
import { DEADLINES } from "./deadlines.ts";
import {
  focusWorkspaceLogic,
  openStoredWorkspace,
  openWorkspaceLogic,
  storedDocument,
  workspaceDocument,
  workspaceDocumentEnd,
} from "./workspaceShared.ts";

/** What the open project reports about its unsaved edits. */
async function unsavedEdits(page: Page) {
  // A page that just reloaded opens its project a moment after the game shows.
  await page.waitForFunction(
    () =>
      (
        window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession | null } }
      ).__AGI_PROJECT__.getSession() !== null,
  );
  return page.evaluate(async () => {
    const probe = window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } };
    const drafts = probe.__AGI_PROJECT__.getSession().drafts();
    await drafts.ready;
    const text = (edits: readonly { key: string; content: unknown }[]) =>
      Object.fromEntries(edits.map(({ key, content }) => [key, String(content)]));
    return {
      error: drafts.status().error,
      readOnly: drafts.isBlocked(),
      pending: text(drafts.changes()),
      waiting: text(drafts.waiting()),
    };
  });
}

/** A new starter project, saved and open in Create. */
async function starter(page: Page, name: string): Promise<string> {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill(name);
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("create-adventure-disclosure")).toBeHidden();
  await workspaceSaved(page);
  return page.evaluate(() => location.hash.split("/")[1]!);
}

/**
 * Rewrite stored edits as 1.3.3 left them: no record of their own part. With `older`, they
 * also name an older game, which is the state 1.3.3 opened read-only.
 */
async function storeAsReleased(
  page: Page,
  projectId: string,
  keys: readonly string[],
  older: boolean,
): Promise<number> {
  return page.evaluate(
    async ({ projectId, keys, older }) => {
      let rewritten = 0;
      for (const { name } of await indexedDB.databases()) {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open(name!);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error!);
        });
        if (db.objectStoreNames.contains("projects")) {
          const store = db.transaction("projects", "readwrite").objectStore("projects");
          for (const key of keys) {
            const row = await new Promise<Record<string, unknown> | undefined>(
              (resolve, reject) => {
                const request = store.get(`part-drafts/${projectId}/${key}`);
                request.onsuccess = () => resolve(request.result as Record<string, unknown>);
                request.onerror = () => reject(request.error!);
              },
            );
            if (!row) continue;
            delete row["basePart"];
            if (older) row["baseImage"] = "0".repeat(64);
            await new Promise<void>((resolve, reject) => {
              const request = store.put(row);
              request.onsuccess = () => resolve();
              request.onerror = () => reject(request.error!);
            });
            rewritten++;
          }
        }
        db.close();
      }
      return rewritten;
    },
    { projectId, keys, older },
  );
}

/** Open the choice for a waiting part from the notice shown over another part. */
async function openChoice(page: Page, label: string) {
  const choice = page.getByTestId("waiting-edit-choice").filter({ visible: true });
  const open = page.getByTestId("kept-edits-open");
  await expect(open).toHaveText(`Open ${label}`);
  await open.click();
  await expect(choice).toBeVisible();
  await expect(choice).toHaveAccessibleName(`Two versions of ${label}`);
  return choice;
}

async function typeInLogic(page: Page, room: number, text: string): Promise<void> {
  await openWorkspaceLogic(page, room);
  await focusWorkspaceLogic(page);
  await workspaceDocumentEnd(page);
  await page.keyboard.type(text);
  await expect.poll(() => workspaceDocument(page, `logic:${room}`)).toContain(text.trim());
  await workspaceSaved(page);
  await expect(page.getByTestId("workspace-saved")).toHaveText("Draft saved");
}

// The rule: a room the AI builds while you play changes other parts of the game, so an
// unsaved edit in LOGIC 1 stays yours to keep typing in. No part of the project locks.
test("an unsaved LOGIC 1 edit stays editable after Play builds a new room", async ({ page }) => {
  await isolateStorage(page);
  await page.goto("/");
  await configureAi(page, { provider: "stub" });
  await openCreateAdventure(page);
  await page.getByTestId("template-custom").click();
  await page.getByTestId("custom-adventure-input").fill("A small stub adventure.");
  await page.getByTestId("boot-game").click();
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await workspaceSaved(page);
  const title = (await page.getByRole("heading", { level: 1 }).first().textContent())!.trim();

  await typeInLogic(page, 1, "\n// KEPT_EDIT");

  // Home, then Play: walking east has the stub provider build room 2 in the saved game.
  await page.goto("/");
  await savedGameCard(page, title).getByTestId("btn-resume-cached").click();
  const input = page.getByTestId("input-line");
  await expect(input).toBeEnabled();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  // Room 1's opening print modal arrives on the first frame, after roomTransition sets room = 1.
  await expect.poll(async () => (await textHook(page)).modal).toBe("print");
  await input.focus();
  await input.press("Enter");
  await expect.poll(async () => (await textHook(page)).modal).toBe(null);
  await input.fill("east");
  await input.press("Enter");
  await expect.poll(async () => (await textHook(page)).room, { timeout: 30_000 }).toBe(2);
  await expect.poll(async () => (await textHook(page)).modal, { timeout: 10_000 }).toBe("print");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await textHook(page)).modal).toBe(null);
  await waitForAutosaveAfter(page, (await textHook(page)).cycle);

  await page.goto("/");
  await openStoredWorkspace(page, title);
  // The room Play built is part of the game that Create opens.
  expect(
    await page.evaluate(() => {
      const probe = window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } };
      return Object.keys(probe.__AGI_PROJECT__.getSession().model.capture().documents());
    }),
  ).toContain("logic:2");
  const reopened = await unsavedEdits(page);
  expect(reopened.error).toBe("");
  expect(reopened.readOnly).toBe(false);
  expect(reopened.waiting).toEqual({});
  expect(reopened.pending["logic:1"]).toContain("KEPT_EDIT");
  await expect(page.getByTestId("kept-edits")).toHaveCount(0);
  await expect(page.getByTestId("stale-tab-note")).toHaveCount(0);
  await expect(page.getByText(/another tab/)).toHaveCount(0);

  await typeInLogic(page, 1, "\n// TYPED_AFTER_REOPENING");
  expect(await workspaceDocument(page, "logic:1")).toContain("KEPT_EDIT");
  await page.screenshot({ path: test.info().outputPath("kept-edit-after-new-room.png") });

  // Update saves both lines into the game beside the room Play built, and a reload shows them.
  const projectId = await page.evaluate(() => location.hash.split("/")[1]!);
  await workspaceUpdated(page);
  await page.reload();
  await workspaceSaved(page);
  const saved = (await storedDocument(page, projectId, "logic:1"))!;
  expect(saved).toContain("KEPT_EDIT");
  expect(saved).toContain("TYPED_AFTER_REOPENING");
  expect(
    await page.evaluate(async (projectId) => {
      const { loadAuthoredGame } = await import("/src/project/gameStorage.ts");
      const game = await loadAuthoredGame(projectId as never);
      return game?.workspace?.documents.map((part) => part.key);
    }, projectId),
  ).toContain("logic:2");
  const after = await unsavedEdits(page);
  expect(after.pending).toEqual({});
  expect(after.waiting).toEqual({});
  expect(after.readOnly).toBe(false);
});

// The rule: a project that version 1.3.3 opened read-only opens for editing. An edit whose
// part the game may have changed shows both versions in place of the part's editor, and the
// creator keeps one. Every other part stays editable meanwhile, and Undo moves between the
// two versions without ever taking the game's change out.
for (const version of ["edit", "game"] as const)
  test(`a part with two versions is settled by ${version === "edit" ? "Keep my edit" : "Use the game's version"}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    const projectId = await starter(page, `Two versions ${version}`);
    await typeInLogic(page, 1, "\n// TYPED_IN_133");

    // Saved over the game as it still stands: an ordinary unsaved edit, with no choice.
    expect(await storeAsReleased(page, projectId, ["logic:1"], false)).toBe(1);
    await page.reload();
    await workspaceSaved(page);
    const current = await unsavedEdits(page);
    expect(current.waiting).toEqual({});
    expect(current.pending["logic:1"]).toContain("TYPED_IN_133");
    await expect(page.getByTestId("kept-edits")).toHaveCount(0);
    await expect(page.getByTestId("waiting-edit-choice")).toHaveCount(0);

    // Saved over an older game: the project that 1.3.3 locked.
    expect(await storeAsReleased(page, projectId, ["logic:1"], true)).toBe(1);
    await page.reload();
    await workspaceSaved(page);
    const locked = await unsavedEdits(page);
    expect(locked.error).toBe("");
    expect(locked.readOnly).toBe(false);
    expect(locked.waiting["logic:1"]).toContain("TYPED_IN_133");
    await expect(page.getByTestId("stale-tab-note")).toHaveCount(0);
    await expect(page.getByText(/another tab/)).toHaveCount(0);

    // Another part is edited while LOGIC 1 waits.
    await page.getByTestId("part-notes").click();
    await page.getByLabel("Game notes", { exact: true }).fill("Typed while LOGIC 1 waits");
    await workspaceSaved(page);
    await expect(page.getByTestId("kept-edits")).toContainText(
      "LOGIC 1 has two versions: the game's and your unsaved edit. Choose the version to keep.",
    );

    const choice = await openChoice(page, "LOGIC 1");
    await expect(page.getByTestId("kept-edits")).toHaveCount(0);
    await expect(choice.getByTestId("waiting-edit-happened")).toHaveText(
      "LOGIC 1 has two versions: the game's and your unsaved edit. Choose the version to keep.",
    );
    await expect(choice.getByText("The game's version", { exact: true })).toBeVisible();
    await expect(choice.getByText("My edit", { exact: true })).toBeVisible();
    await expect(choice.locator(".monaco-diff-editor")).toContainText("TYPED_IN_133");
    await page.screenshot({ path: test.info().outputPath("choice-logic-1280.png") });

    // The other part is updated while LOGIC 1 waits. Update leaves LOGIC 1 alone, and so does
    // reopening: with no part open, the choice shows again.
    await page.getByTestId("workspace-update").click();
    await expect
      .poll(() => storedDocument(page, projectId, "notes"), { timeout: DEADLINES.save })
      .toBe("Typed while LOGIC 1 waits");
    await workspaceSaved(page);
    expect(await storedDocument(page, projectId, "logic:1")).not.toContain("TYPED_IN_133");
    expect((await unsavedEdits(page)).waiting["logic:1"]).toContain("TYPED_IN_133");
    await page.reload();
    await workspaceSaved(page);
    expect((await unsavedEdits(page)).waiting["logic:1"]).toContain("TYPED_IN_133");
    await expect(choice).toBeVisible();

    await choice
      .getByRole("button", {
        name: version === "edit" ? "Keep my edit" : "Use the game's version",
        exact: true,
      })
      .click();
    await expect(page.getByTestId("waiting-edit-choice")).toHaveCount(0);
    const mine = version === "edit";
    expect((await unsavedEdits(page)).waiting).toEqual({});
    expect((await workspaceDocument(page, "logic:1")).includes("TYPED_IN_133")).toBe(mine);
    // The part's own editor is back.
    await expect(
      page
        .getByTestId("workspace-logic-editor")
        .filter({ visible: true })
        .locator('.monaco-editor[role="code"]'),
    ).toBeVisible();

    // Undo moves to the other version, Redo returns, and neither waits again.
    await page.getByTestId("workspace-undo").click();
    await expect
      .poll(async () => (await workspaceDocument(page, "logic:1")).includes("TYPED_IN_133"))
      .toBe(!mine);
    expect((await unsavedEdits(page)).waiting).toEqual({});
    await page.getByTestId("workspace-redo").click();
    await expect
      .poll(async () => (await workspaceDocument(page, "logic:1")).includes("TYPED_IN_133"))
      .toBe(mine);

    // Another part is edited after the choice, and one Update saves both.
    await page.getByTestId("part-notes").click();
    await page.getByLabel("Game notes", { exact: true }).fill("Typed after choosing");
    await workspaceSaved(page);
    await page.getByTestId("workspace-update").click();
    await expect
      .poll(() => storedDocument(page, projectId, "notes"), { timeout: DEADLINES.save })
      .toBe("Typed after choosing");
    await workspaceSaved(page);
    expect(
      ((await storedDocument(page, projectId, "logic:1")) ?? "").includes("TYPED_IN_133"),
    ).toBe(mine);

    await page.reload();
    await workspaceSaved(page);
    const reopened = await unsavedEdits(page);
    expect(reopened.waiting).toEqual({});
    expect(reopened.error).toBe("");
    await expect(page.getByTestId("kept-edits")).toHaveCount(0);
    await expect(page.getByTestId("waiting-edit-choice")).toHaveCount(0);
    expect(
      ((await storedDocument(page, projectId, "logic:1")) ?? "").includes("TYPED_IN_133"),
    ).toBe(mine);
  });

// The rule: Undo and Redo step over a part that waits for a choice, also while its two versions
// are on the screen after a reload. The choice stays until the creator makes it.
test("a choice over Words or a deleted PICTURE is between the game and my edit, never the Agent", async ({
  page,
}) => {
  const projectId = await starter(page, "Whose version");
  await page.evaluate(async () => {
    const probe = window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } };
    const session = probe.__AGI_PROJECT__.getSession();
    const drafts = session.drafts();
    const words = JSON.parse(String(session.model.capture().read("words")!.content)) as unknown[];
    drafts.stageTransaction([{ key: "words", content: JSON.stringify([...words, ["zyx", 999]]) }]);
    drafts.stageTransaction([{ key: "picture:1", content: null }]);
    await drafts.flush();
  });
  expect(await storeAsReleased(page, projectId, ["words", "picture:1"], true)).toBe(2);
  await page.reload();
  await workspaceSaved(page);
  const choice = page.getByTestId("waiting-edit-choice").filter({ visible: true });
  for (let part = 0; part < 2; part++) {
    if (part > 0) await page.getByTestId("kept-edits-open").click();
    await expect(choice).toBeVisible();
    if ((await choice.getAttribute("aria-label")) === "Two versions of PICTURE 1") {
      await expect(choice.getByTestId("agent-art-review").locator("figcaption")).toHaveText([
        "The game's version",
      ]);
      await expect(choice.getByText("Lines marked")).toHaveCount(0);
    } else {
      await expect(
        choice.getByText("+ ", { exact: false }).filter({ hasText: "zyx" }),
      ).toBeVisible();
      await expect(
        choice.getByText("Lines marked − are the game's version. Lines marked + are your edit."),
      ).toBeVisible();
    }
    await expect(choice).not.toContainText("Agent");
    await expect(choice).not.toContainText("deleted this");
    await page.screenshot({ path: test.info().outputPath(`whose-${part}.png`) });
    await choice.getByRole("button", { name: "Use the game's version", exact: true }).click();
    await expect(choice).toHaveCount(0);
  }
});

test("Undo takes back another part's edit while LOGIC 1 has two versions", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const projectId = await starter(page, "Two versions and Undo");
  const notes = page.getByLabel("Game notes", { exact: true });
  await page.getByTestId("part-notes").click();
  await notes.fill("The plan");
  await workspaceSaved(page);
  await page.getByTestId("workspace-update").click();
  await expect
    .poll(() => storedDocument(page, projectId, "notes"), { timeout: DEADLINES.save })
    .toBe("The plan");
  await typeInLogic(page, 1, "\n// TYPED_IN_133");
  expect(await storeAsReleased(page, projectId, ["logic:1"], true)).toBe(1);
  await page.reload();
  await workspaceSaved(page);
  await page.getByTestId("part-notes").click();
  await notes.fill("Typed while LOGIC 1 waits");
  await workspaceSaved(page);
  await openChoice(page, "LOGIC 1");
  await page.reload();
  await workspaceSaved(page);
  await expect(page.getByTestId("waiting-edit-choice").filter({ visible: true })).toBeVisible();

  await page.getByTestId("workspace-undo").click();
  await expect(notes).toBeVisible();
  await expect(notes).toHaveValue("The plan");
  await expect(page.getByTestId("kept-edits")).toContainText("LOGIC 1 has two versions");
  await expect(page.getByText(/keep first/)).toHaveCount(0);
  expect((await unsavedEdits(page)).waiting["logic:1"]).toContain("TYPED_IN_133");
  await page.screenshot({ path: test.info().outputPath("undo-beside-a-choice-1280.png") });
  await page.getByTestId("workspace-redo").click();
  await expect(notes).toHaveValue("Typed while LOGIC 1 waits");
  await openChoice(page, "LOGIC 1");
});

// The choice shows what each kind of part can show: text in two columns, or one column on a
// phone; a PICTURE through its preview; and a deleted part in words with the version left.
for (const layout of [
  { name: "a laptop", tag: "", phone: false, size: { width: 1280, height: 720 } },
  { name: "a phone", tag: " @phone", phone: true, size: { width: 390, height: 844 } },
])
  test.describe(`the choice on ${layout.name}`, () => {
    test.use({ viewport: layout.size, hasTouch: layout.phone });
    test(`the choice fits ${layout.name} for LOGIC, a PICTURE and a deleted part${layout.tag}`, async ({
      page,
    }) => {
      const projectId = await starter(page, "Choice layout");
      await page.evaluate(async () => {
        const probe = window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } };
        const session = probe.__AGI_PROJECT__.getSession();
        const drafts = session.drafts();
        const game = session.model.capture();
        const logic = game.read("logic:1")!.content;
        const picture = game.read("picture:1")!.content;
        drafts.stageTransaction([
          { key: "logic:1", content: `${String(logic)}\n// TYPED_IN_133` },
          {
            key: "picture:1",
            // The same picture with one more colour command, or its source with a trailing space.
            content:
              typeof picture === "string"
                ? `${picture} `
                : Uint8Array.from([...picture.slice(0, -1), 0xf0, 0x02, 0xff]),
          },
        ]);
        drafts.stageTransaction([{ key: "logic:255", content: null }]);
        await drafts.flush();
      });
      expect(
        await storeAsReleased(page, projectId, ["logic:1", "picture:1", "logic:255"], true),
      ).toBe(3);
      await page.reload();
      await workspaceSaved(page);
      expect(Object.keys((await unsavedEdits(page)).waiting).sort()).toEqual([
        "logic:1",
        "logic:255",
        "picture:1",
      ]);

      // With no part open, the first waiting part shows its choice. While a choice is open it
      // is the only message; once it is made, the notice names the parts still waiting.
      const choice = page.getByTestId("waiting-edit-choice").filter({ visible: true });
      const seen: string[] = [];
      for (let part = 0; part < 3; part++) {
        if (part > 0) {
          await expect(page.getByTestId("kept-edits")).toContainText(
            part === 1 ? "each have two versions" : "has two versions",
          );
          await page.getByTestId("kept-edits-open").click();
        }
        await expect(choice).toBeVisible();
        await expect(page.getByTestId("kept-edits")).toHaveCount(0);
        // The part's own editing actions wait with its editor.
        await expect(page.getByTestId("workspace-context")).toHaveCount(0);
        const label = (await choice.getAttribute("aria-label"))!;
        const happened = choice.getByTestId("waiting-edit-happened");
        const name =
          label === "Two versions of PICTURE 1"
            ? "picture"
            : label === "Two versions of LOGIC 255"
              ? "deleted"
              : "logic";
        seen.push(name);
        if (name === "logic") {
          await expect(happened).toHaveText(
            "LOGIC 1 has two versions: the game's and your unsaved edit. Choose the version to keep. You edited it together with PICTURE 1.",
          );
          await expect(choice.locator(".monaco-diff-editor")).toContainText("TYPED_IN_133");
          // Two columns have a heading each; one column says which lines are whose.
          await expect(choice.getByText("The game's version", { exact: true })).toHaveCount(
            layout.phone ? 0 : 1,
          );
          await expect(
            choice.getByText(
              "Lines marked − are the game's version. Lines marked + are your edit.",
            ),
          ).toHaveCount(layout.phone ? 1 : 0);
        } else if (name === "picture") {
          const sides = choice.getByTestId("agent-art-review").locator("figure");
          await expect(sides).toHaveCount(2);
          await expect(sides.nth(0).locator("figcaption")).toHaveText("The game's version");
          await expect(sides.nth(1).locator("figcaption")).toHaveText("My edit");
          await expect(choice.getByText(/Before|After/)).toHaveCount(0);
        } else {
          await expect(happened).toHaveText(
            "Your unsaved edit deletes LOGIC 255, and the game still has it. Keep my edit deletes it.",
          );
          await expect(choice.getByText("The game's version:", { exact: true })).toBeVisible();
          await expect(choice.getByTestId("waiting-edit-only")).not.toBeEmpty();
        }
        for (const button of ["Keep my edit", "Use the game's version"]) {
          const box = (await choice
            .getByRole("button", { name: button, exact: true })
            .boundingBox())!;
          expect(box.x).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width).toBeLessThanOrEqual(layout.size.width);
          expect(box.y + box.height).toBeLessThanOrEqual(layout.size.height);
        }
        await page.screenshot({
          path: test.info().outputPath(`choice-${name}-${layout.size.width}.png`),
        });
        await choice.getByRole("button", { name: "Keep my edit", exact: true }).click();
        await expect(choice).toHaveCount(0);
      }
      await expect(page.getByTestId("kept-edits")).toHaveCount(0);
      expect(seen.sort()).toEqual(["deleted", "logic", "picture"]);
    });
  });
