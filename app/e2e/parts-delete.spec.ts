import type { Page } from "@playwright/test";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { test, expect, reviewShot } from "./test.ts";
import { isolateStorage, textHook, workspaceSaved, workspaceUpdated } from "./engineProbe.ts";
import { runningWorkspaceDocument } from "./workspaceShared.ts";

async function start(page: Page): Promise<void> {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-blank").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await page.getByTestId("empty-add-room").click();
  await expect(page.getByTestId("room-rename-input")).toBeVisible();
  await page.getByTestId("room-rename-input").press("Escape");
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
}
async function parts(page: Page): Promise<void> {
  if (!(await page.getByTestId("parts-list").isVisible()))
    await page.getByTestId("workspace-parts").click();
  await expect(page.getByTestId("parts-list")).toBeVisible();
}
async function remove(page: Page, id: string, room = false): Promise<void> {
  await parts(page);
  await page
    .getByTestId(id)
    .locator("..")
    .getByRole("button", { name: /^Actions for / })
    .click();
  await page.getByRole("menuitem", { name: room ? "Delete room" : "Delete", exact: true }).click();
}
/** Undo opens the part that it brings back, which covers the parts list on a phone. */
async function undo(page: Page): Promise<void> {
  await page.getByTestId("workspace-undo").click();
  if (page.viewportSize()!.width === 390) await expect(page.getByTestId("parts-list")).toBeHidden();
  await parts(page);
}
/** Deleting asks nothing: no dialog opens. */
async function noQuestion(page: Page): Promise<void> {
  await expect(page.getByRole("dialog").filter({ visible: true })).toHaveCount(0);
}
async function draftDocument(page: Page, key: string): Promise<string | null> {
  return page.evaluate((key) => {
    const session = (
      window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
    ).__AGI_PROJECT__.getSession();
    const value = session.workingSnapshot().read(key)?.content;
    return value === undefined ? null : String(value);
  }, key);
}
for (const [width, height] of [
  [1440, 900],
  [1063, 900],
  [390, 844],
] as const) {
  test.describe(`Parts delete ${width}`, () => {
    test.use({ viewport: { width, height }, hasTouch: width === 390 });
    test(`all pictures appear in their section and a used delete stays a draft${width === 390 ? " @phone" : " @webkit-desktop"}`, async ({
      page,
    }) => {
      await start(page);
      await expect(page.getByTestId("picture-studio")).toBeVisible();
      await parts(page);
      await expect(page.getByTestId("part-picture:1")).toHaveText("PICTURE 1 · Room 1");
      await reviewShot(page, `parts-${width}`);
      const original = await runningWorkspaceDocument(page, "logic:1");
      const originalPicture = await runningWorkspaceDocument(page, "picture:1");
      await remove(page, "part-picture:1");
      await expect(page.getByTestId("part-picture:1")).toHaveCount(0);
      await noQuestion(page);
      await page.getByTestId("workspace-undo").click();
      expect(await draftDocument(page, "picture:1")).toBe(originalPicture);
      await remove(page, "part-room:1:picture:1");
      await expect(page.getByTestId("part-picture:1")).toHaveCount(0);
      expect(await draftDocument(page, "picture:1")).toBeNull();
      expect(await draftDocument(page, "logic:1")).toBe(original);
      expect(await runningWorkspaceDocument(page, "picture:1")).toBe(originalPicture);
      await expect(page.getByTestId("workspace-status-problems")).toBeVisible();
      await page.getByTestId("workspace-update").click();
      const notice = page
        .getByRole("alert")
        .filter({ hasText: "LOGIC 1 has errors. Fix them to update the game." });
      await expect(notice).toHaveCount(1);
      await expect(notice).toBeVisible();
      expect(await runningWorkspaceDocument(page, "logic:1")).toBe(original);
      await notice.getByRole("button", { name: "Go to error", exact: true }).click();
      const surface = page.getByTestId("workspace-logic-editor").filter({ visible: true });
      await expect(surface.locator(".squiggly-error").first()).toBeVisible();
      const selection = () =>
        page.evaluate(async () => {
          const { monaco } = await import("/src/studio/logic/monacoLanguage.ts");
          const editor = monaco.editor.getEditors().find((entry) => entry.hasTextFocus());
          const selected = editor?.getSelection();
          return selected ? editor?.getModel()?.getValueInRange(selected) : null;
        });
      await expect.poll(selection).toBe("v50");
      await expect
        .poll(() =>
          page.evaluate(async () => {
            const { monaco } = await import("/src/studio/logic/monacoLanguage.ts");
            const editor = monaco.editor.getEditors().find((entry) => entry.hasTextFocus())!;
            const model = editor.getModel()!;
            return monaco.editor
              .getModelMarkers({ resource: model.uri })
              .filter((marker) => marker.message.includes("There is no PICTURE 1."))
              .map((marker) => ({
                operand: model.getValueInRange(marker),
                startLineNumber: marker.startLineNumber,
                startColumn: marker.startColumn,
                endLineNumber: marker.endLineNumber,
                endColumn: marker.endColumn,
              }));
          }),
        )
        .toEqual([
          { operand: "v50", startLineNumber: 6, startColumn: 12, endLineNumber: 6, endColumn: 15 },
          { operand: "v50", startLineNumber: 7, startColumn: 12, endLineNumber: 7, endColumn: 15 },
        ]);
      await reviewShot(page, `deleted-picture-markers-${width}`);
      await parts(page);
      await page.getByTestId("part-problems").click();
      const problems = page.getByTestId("workspace-problems");
      await expect(problems).toContainText("There is no PICTURE 1.");
      await problems
        .getByRole("button", { name: /There is no PICTURE 1\./ })
        .first()
        .click();
      await expect.poll(selection).toBe("v50");
      await parts(page);
      await page.getByRole("button", { name: "Add a picture", exact: true }).click();
      expect(await draftDocument(page, "picture:1")).toBe("end\n");
      await expect(page.getByTestId("workspace-status-problems")).toBeHidden();
      await page.getByTestId("workspace-update").click();
      await expect.poll(() => runningWorkspaceDocument(page, "picture:1")).toBe("end\n");
      await expect(notice).toHaveCount(0);
    });
    test(`deleting a used part opens Problems, also when another part is open${width === 390 ? " @phone" : " @webkit-desktop"}`, async ({
      page,
    }) => {
      await start(page);
      await parts(page);
      await page.getByTestId("part-room:1:logic").click();
      const editor = page.getByTestId("workspace-logic-editor").filter({ visible: true });
      await expect(editor).toBeVisible();
      await remove(page, "part-picture:1");
      const problems = page.getByTestId("workspace-problems");
      await expect(problems).toContainText("There is no PICTURE 1. Add it, or change this number.");
      await reviewShot(page, `used-part-problems-${width}`);
      await problems
        .getByRole("button", { name: /There is no PICTURE 1/ })
        .last()
        .click();
      await expect(editor).toBeVisible();
      await page.getByTestId("workspace-undo").click();
      await expect(page.getByTestId("workspace-status-problems")).toBeHidden();
    });
    test(`a room that a LOGIC may jump to by number deletes with a note, and Update goes on${width === 390 ? " @phone" : ""}`, async ({
      page,
    }) => {
      await start(page);
      await page.evaluate(async () => {
        const session = (
          window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
        ).__AGI_PROJECT__.getSession();
        const world = JSON.parse(String(session.workingSnapshot().read("world")!.content));
        world.rooms["2"] = { title: "Lake", description: "", exits: {} };
        await session.stage([
          { key: "logic:2", content: "return;" },
          { key: "logic:99", content: 'get.num("Room",v20);\nnew.room.v(v20);\nreturn;' },
          { key: "world", content: JSON.stringify(world) },
        ]);
      });
      await workspaceUpdated(page);
      await remove(page, "part-room:2", true);
      await noQuestion(page);
      await expect(page.getByTestId("workspace-problems")).toContainText(
        "Room 2 can still be reached by a computed room jump in LOGIC 99 (the debug teleport).",
      );
      await reviewShot(page, `computed-jump-problems-${width}`);
      await workspaceUpdated(page);
      await expect(runningWorkspaceDocument(page, "logic:2")).rejects.toThrow("Missing text");
      await expect.poll(async () => (await textHook(page)).room).toBe(1);
      await undo(page);
      await expect(page.getByTestId("part-room:2")).toBeVisible();
    });
    test(`an unused SOUND deletes immediately and Undo restores it${width === 390 ? " @phone" : " @webkit-desktop"}`, async ({
      page,
    }) => {
      await start(page);
      await parts(page);
      await page.getByRole("button", { name: "Add a sound", exact: true }).click();
      await expect.poll(() => draftDocument(page, "sound:1")).not.toBeNull();
      const before = await draftDocument(page, "sound:1");
      expect(before).not.toBeNull();
      await page.getByTestId("workspace-update-menu").click();
      await page.getByRole("menuitem", { name: "Update and keep playing", exact: true }).click();
      await expect
        .poll(() =>
          page.evaluate(() => {
            const session = (
              window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
            ).__AGI_PROJECT__.getSession();
            const value = session.model.capture().read("sound:1")?.content;
            return value === undefined ? null : String(value);
          }),
        )
        .toBe(before);
      await remove(page, "part-sound:1");
      await expect(page.getByTestId("part-sound:1")).toHaveCount(0);
      await noQuestion(page);
      expect(await draftDocument(page, "sound:1")).toBeNull();
      await page.getByTestId("workspace-undo").click();
      expect(await draftDocument(page, "sound:1")).toBe(before);
      await parts(page);
      await expect(page.getByTestId("part-sound:1")).toBeVisible();
    });
    test(`deleting a room deletes the tests that use it, and one Undo brings them all back${width === 390 ? " @phone" : " @webkit-desktop"}`, async ({
      page,
    }) => {
      await start(page);
      const tests = JSON.stringify({
        format: "monotio.agi.tests.v2",
        tests: [
          { name: "Home", room: 1, steps: [] },
          { name: "Future", room: 2, steps: [] },
        ],
      });
      await page.evaluate(async (tests) => {
        const session = (
          window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
        ).__AGI_PROJECT__.getSession();
        await session.stage([{ key: "tests", content: tests }]);
      }, tests);
      await workspaceUpdated(page);
      const before = await draftDocument(page, "logic:1");
      await remove(page, "part-room:1", true);
      await expect(page.getByTestId("part-room:1")).toHaveCount(0);
      await noQuestion(page);
      expect(await draftDocument(page, "logic:1")).toBeNull();
      expect(
        JSON.parse((await draftDocument(page, "tests"))!).tests.map(
          (test: { name: string }) => test.name,
        ),
      ).toEqual(["Future"]);
      await page.getByTestId("workspace-undo").click();
      expect(await draftDocument(page, "tests")).toBe(tests);
      expect(await draftDocument(page, "logic:1")).toBe(before);
    });
    test(`two deletions undo one at a time, and Undo brings a deletion back after a reload, with or without an Update${width === 390 ? " @phone" : " @webkit-desktop"}`, async ({
      page,
    }) => {
      await start(page);
      await page.evaluate(async () => {
        const session = (
          window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
        ).__AGI_PROJECT__.getSession();
        const world = JSON.parse(String(session.workingSnapshot().read("world")!.content));
        world.rooms["2"] = { title: "Lake", description: "", exits: {} };
        world.rooms["3"] = { title: "Cave", description: "", exits: {} };
        await session.stage([
          { key: "logic:2", content: "return;" },
          { key: "logic:3", content: "return;" },
          { key: "world", content: JSON.stringify(world) },
        ]);
      });
      await workspaceUpdated(page);
      const world = await draftDocument(page, "world");
      await remove(page, "part-room:2", true);
      await expect(page.getByTestId("part-room:2")).toHaveCount(0);
      await remove(page, "part-room:3", true);
      await expect(page.getByTestId("part-room:3")).toHaveCount(0);
      await noQuestion(page);
      await undo(page);
      await expect(page.getByTestId("part-room:3")).toBeVisible();
      await expect(page.getByTestId("part-room:2")).toHaveCount(0);
      await undo(page);
      await expect(page.getByTestId("part-room:2")).toBeVisible();
      expect(await draftDocument(page, "world")).toBe(world);
      await remove(page, "part-room:2", true);
      await expect(page.getByTestId("part-room:2")).toHaveCount(0);
      await workspaceUpdated(page);
      await page.reload();
      await expect(page.getByTestId("workspace-undo")).toBeEnabled();
      await workspaceSaved(page);
      await parts(page);
      await expect(page.getByTestId("part-room:3")).toBeVisible();
      await expect(page.getByTestId("part-room:2")).toHaveCount(0);
      await undo(page);
      await expect(page.getByTestId("part-room:2")).toBeVisible();
      expect(await draftDocument(page, "world")).toBe(world);
      expect(await runningWorkspaceDocument(page, "logic:2")).toBe("return;");
      await workspaceSaved(page);
      await remove(page, "part-room:2", true);
      await expect(page.getByTestId("part-room:2")).toHaveCount(0);
      await workspaceSaved(page);
      await page.reload();
      await expect(page.getByTestId("workspace-undo")).toBeEnabled();
      await parts(page);
      await expect(page.getByTestId("part-room:3")).toBeVisible();
      await expect(page.getByTestId("part-room:2")).toHaveCount(0);
      await undo(page);
      await expect(page.getByTestId("part-room:2")).toBeVisible();
      expect(await draftDocument(page, "world")).toBe(world);
    });
    test(`a deletion asks first when it holds edits that a reload would lose${width === 390 ? " @phone" : " @webkit-desktop"}`, async ({
      page,
    }) => {
      await start(page);
      const question = page.getByRole("dialog", { name: /^Delete / });
      const picture = "vis 4\nend\n";
      await page.evaluate(async (picture) => {
        const session = (
          window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
        ).__AGI_PROJECT__.getSession();
        await session.stage([
          { key: "picture:1", content: picture },
          { key: "logic:2", content: "if (" },
        ]);
      }, picture);
      await remove(page, "part-picture:1");
      await expect(question).toContainText("Delete PICTURE 1?");
      await question.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(question).toBeHidden();
      expect(await draftDocument(page, "picture:1")).toBe(picture);
      // The new name is all that the game does not have of this room.
      await parts(page);
      const room = page.getByTestId("part-room:1");
      await room
        .locator("..")
        .getByRole("button", { name: /^Actions for / })
        .click();
      await page.getByRole("menuitem", { name: /^Rename / }).click();
      await page.getByTestId("room-rename-input").fill("Lake house");
      await page.getByTestId("room-rename-input").press("Enter");
      await expect(room).toContainText("Lake house");
      await remove(page, "part-room:1", true);
      await expect(question).toContainText("Lake house");
      await expect(question).toContainText(
        "It has edits that your game does not have yet. Undo cannot bring them back after you close or reload this page.",
      );
      await reviewShot(page, `delete-unsaved-room-${width}`);
      await question.getByRole("button", { name: "Delete", exact: true }).click();
      await expect(question).toBeHidden();
      expect(await draftDocument(page, "logic:1")).toBeNull();
      await undo(page);
      await expect(room).toContainText("Lake house");
    });
    test(`a part that was just added goes without a question until somebody works on it${width === 390 ? " @phone" : " @webkit-desktop"}`, async ({
      page,
    }) => {
      await start(page);
      const question = page.getByRole("dialog", { name: /^Delete / });
      const addRoom = async (name?: string) => {
        await parts(page);
        await page.getByRole("button", { name: "Add a room", exact: true }).click();
        const field = page.getByTestId("room-rename-input");
        await expect(field).toHaveValue("Room 2");
        if (name) await field.fill(name);
        await field.press("Enter");
        // Naming a new room shows its picture, which on a phone covers the parts list.
        if (width === 390) await expect(page.getByTestId("parts-list")).toBeHidden();
        await parts(page);
        await expect(page.getByTestId("part-room:2")).toContainText(name ?? "Room 2");
      };
      await addRoom();
      await remove(page, "part-room:2", true);
      await expect(page.getByTestId("part-room:2")).toHaveCount(0);
      await remove(page, "part-picture:2");
      await expect(page.getByTestId("part-picture:2")).toHaveCount(0);
      await noQuestion(page);
      await addRoom("Lagoon");
      await remove(page, "part-room:2", true);
      await expect(question).toContainText("Delete Lagoon?");
      await question.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(question).toBeHidden();
      await expect(page.getByTestId("part-room:2")).toBeVisible();
    });
    test(`a committed edit requests one progress entry${width === 390 ? " @phone" : " @webkit-desktop"}`, async ({
      page,
    }) => {
      await start(page);
      await workspaceSaved(page);
      const count = await page.evaluate(async () => {
        const project = (
          window as unknown as {
            __AGI_PROJECT__: { getSession(): ProjectSession; getWorker(): Worker };
          }
        ).__AGI_PROJECT__;
        const session = project.getSession();
        const worker = project.getWorker();
        const post = worker.postMessage.bind(worker);
        let checkpoints = 0;
        worker.postMessage = (message: { type: string }) => {
          if (message.type === "flush") checkpoints++;
          post(message);
        };
        try {
          // A code change moves the game's revision, so progress needs a fresh checkpoint.
          // Notes and other documents leave the revision alone and need none.
          const capture = session.model.capture();
          const source = String(capture.read("logic:1")!.content);
          const result = await session.submit({
            proposal: session.model.propose(capture, "Room message", [
              {
                key: "logic:1",
                content: source.replace("accept.input();", 'accept.input(); print("Hello");'),
              },
            ]),
            label: "Room message",
            origin: "logic",
            author: "creator",
          });
          if (result.status !== "committed") throw new Error(result.status);
          await session.flush();
          return checkpoints;
        } finally {
          worker.postMessage = post;
        }
      });
      expect(count, "one committed code change requests one fresh progress entry").toBe(1);
    });
    test(`Delete room preserves code and Undo restores its Launch metadata${width === 390 ? " @phone" : " @webkit-desktop"}`, async ({
      page,
    }) => {
      await start(page);
      await page.evaluate(async () => {
        const session = (
          window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
        ).__AGI_PROJECT__.getSession();
        const world = JSON.parse(String(session.workingSnapshot().read("world")!.content));
        world.launches = { "1": { entries: [{ id: "home", name: "Home" }] } };
        await session.stage([{ key: "world", content: JSON.stringify(world) }]);
      });
      const world = await draftDocument(page, "world");
      const boot = await draftDocument(page, "logic:0");
      const logic = await draftDocument(page, "logic:1");
      await remove(page, "part-room:1", true);
      await expect(page.getByTestId("part-room:1")).toHaveCount(0);
      await noQuestion(page);
      expect(await draftDocument(page, "logic:1")).toBeNull();
      expect(await draftDocument(page, "logic:0")).toBe(boot);
      expect(JSON.parse((await draftDocument(page, "world"))!).launches?.["1"]).toBeUndefined();
      await page.getByTestId("workspace-undo").click();
      expect(await draftDocument(page, "logic:1")).toBe(logic);
      expect(await draftDocument(page, "world")).toBe(world);
    });
  });
}
