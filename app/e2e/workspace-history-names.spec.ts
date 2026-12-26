import { expect, test } from "./test.ts";
import { isolateStorage, textHook, workspaceUpdated } from "./engineProbe.ts";
import { openStoredWorkspace } from "./workspaceShared.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";

test("version names are visible, survive reload, rename and clear", async ({ page }) => {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill("Named history");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await workspaceUpdated(page);
  await page.getByTestId("workspace-saved").click();
  const history = page.getByTestId("workspace-history");
  await history.getByLabel("Version name", { exact: true }).fill("Opening room");
  await history.getByRole("button", { name: "Name this version", exact: true }).click();
  await expect(history.locator(".workspace-history__name")).toHaveText("Opening room");
  await expect(history.locator(".workspace-history__label")).toHaveText("Opened");
  await workspaceUpdated(page);
  await page.reload();
  await page.goto("/");
  await openStoredWorkspace(page, "Named history");
  await page.getByTestId("workspace-saved").click();
  await expect(history.locator(".workspace-history__name")).toHaveText("Opening room");
  await history.getByRole("button", { name: "Rename Opening room", exact: true }).click();
  await history.getByLabel("Version name", { exact: true }).fill("First room");
  await history.getByRole("button", { name: "Rename", exact: true }).click();
  await expect(history.locator(".workspace-history__name")).toHaveText("First room");
  await history.getByRole("button", { name: "Clear First room", exact: true }).click();
  await expect(history.locator(".workspace-history__name")).toHaveCount(0);
  await expect(history.locator(".workspace-history__label")).toHaveText("Opened");
  await workspaceUpdated(page);
  await page.screenshot({ path: test.info().outputPath("history-cleared.png") });
  await page.reload();
  await page.goto("/");
  await openStoredWorkspace(page, "Named history");
  await page.getByTestId("workspace-saved").click();
  await expect(history.locator(".workspace-history__name")).toHaveCount(0);
});

test("each version says what changed and when", async ({ page }) => {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill("Told history");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await workspaceUpdated(page);
  const change = async (keys: string[]) => {
    await page.evaluate(async (keys) => {
      const session = (
        window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
      ).__AGI_PROJECT__.getSession();
      const working = session.workingSnapshot();
      await session.stage(
        keys.map((key) => ({
          key,
          content:
            key === "inventory"
              ? JSON.stringify([{ name: "lamp", startingRoom: 1 }])
              : key === "words"
                ? JSON.stringify([...JSON.parse(String(working.read(key)!.content)), ["glow", 900]])
                : `${String(working.read(key)?.content ?? "")}\n// Changed`,
        })),
      );
      await session.flush();
    }, keys);
    // Create can still be opening its editor, and Update is there once the change is on screen.
    await expect(page.getByTestId("workspace-pending")).toBeVisible();
  };
  await change(["inventory"]);
  await workspaceUpdated(page);
  await change(["logic:0", "logic:1", "words", "notes"]);
  await workspaceUpdated(page);
  await page.getByTestId("workspace-saved").click();
  const history = page.getByTestId("workspace-history");
  const labels = history.locator(".workspace-history__label");
  await expect(labels).toHaveText([
    /LOGIC 0, first_room · LOGIC 1, and 2 more$/,
    "Objects",
    "Opened",
  ]);
  const rows = history.locator(".workspace-history__row");
  await expect(history.locator(".workspace-history__detail")).toHaveText(
    Array(3).fill(/^(just now|1 min ago)$/),
  );
  await rows.nth(2).getByRole("button", { name: "Restore", exact: true }).click();
  await expect(labels.first()).toHaveText("Restore");
  await expect(rows.first()).toContainText(/LOGIC 0, first_room · LOGIC 1, and 3 more · just now/);
  await page.screenshot({ path: test.info().outputPath("history-versions.png") });
});
