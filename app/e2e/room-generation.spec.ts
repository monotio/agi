import { expect, test } from "./test.ts";
import type { Page, Request } from "@playwright/test";
import { AgentSession } from "../src/agent/agentSession.ts";
import { buildProjectZip } from "../src/archive/projectArchive.ts";
import { testProjectId } from "../test/identity.ts";
import { providerReply } from "../../test/provider-stream.ts";
import {
  configureAi,
  enterCreateMode,
  isolateStorage,
  textHook,
  workspaceSaved,
} from "./engineProbe.ts";

async function openGame(page: Page, mode: "Play" | "Create") {
  const session = new AgentSession({ provider: "stub", apiKey: "", model: "stub" }, () => {});
  const resources = await session.startGenesis("A clearing and a hall.");
  const zip = await buildProjectZip({
    projectId: testProjectId("room-overlay"),
    title: "Room overlay",
    authoredAt: "",
    provider: "openai",
    model: "gpt-6-sol",
    ...resources,
    roomGeneration: true,
    authoringState: session.getAuthoringState(),
  });
  await isolateStorage(page);
  await page.goto("/");
  await configureAi(page, {
    provider: "openai",
    model: "gpt-6.2-sol",
    key: "test-placeholder",
    budget: 5,
  });
  await page.getByTestId("game-zip-input").setInputFiles({
    name: "room-overlay.zip",
    mimeType: "application/zip",
    buffer: Buffer.from(zip),
  });
  // An import arrives with AI rooms off; the notice's switch turns them on.
  const rooms = page.getByRole("switch", {
    name: "AI makes new rooms when the hero walks into one",
    exact: true,
  });
  await rooms.click();
  await expect(rooms).toHaveAttribute("aria-checked", "true");
  await expect(rooms).toBeEnabled();
  await page.getByTestId("btn-resume-cached").click();
  await expect(page.locator(".game-surface:visible")).toBeVisible();
  await expect.poll(async () => (await textHook(page)).modal).toBe("print");
  const input = page.getByTestId("input-line");
  await input.focus();
  await input.press("Enter");
  await expect.poll(async () => (await textHook(page)).modal).toBe(null);
  if (mode === "Create") {
    await enterCreateMode(page);
    if ((page.viewportSize()?.width ?? 0) > 900) {
      await page.getByTestId("part-room:1:picture:1").click();
      await expect(page.getByTestId("picture-studio")).toBeVisible();
    }
  }
  await expect(page.getByTestId("workspace-agent-panel")).toBeHidden();
  await expect(page.getByTestId("workspace-agent-panel")).toBeHidden();
}

const room = `if (isset(f5)) {
  load.pic(v0); draw.pic(v0); show.pic(); set.horizon(40);
  animate.obj(o0); set.view(o0,0); position(o0,20,120); draw(o0); accept.input();
  print("The hall is ready.");
}
if (said("west")) { new.room(1); }
if (said("north")) { new.room(3); }
return;`;
function roomReply(id: string) {
  return providerReply("openai", {
    id,
    usage: { input_tokens: 0, output_tokens: 0 },
    output: [
      {
        type: "function_call",
        call_id: `${id}-pic`,
        name: "write_picture",
        arguments: JSON.stringify({ room: 2, source: "vis 3\nfill 0,0\nend\n" }),
      },
      {
        type: "function_call",
        call_id: `${id}-logic`,
        name: "write_logic",
        arguments: JSON.stringify({ room: 2, source: room }),
      },
      {
        type: "function_call",
        call_id: `${id}-finish`,
        name: "finish",
        arguments: '{"testReasons":null}',
      },
    ],
  });
}
async function walkEast(page: Page) {
  const input = page.getByTestId("input-line");
  await input.focus();
  await input.fill("east");
  await input.press("Enter");
}

for (const size of [
  { width: 1063, height: 815 },
  { width: 390, height: 844 },
]) {
  for (const mode of ["Play", "Create"] as const) {
    test(`${mode} shows room generation with the drawer closed ${size.width} ${size.width === 390 ? "@phone" : "@webkit-desktop"}`, async ({
      page,
    }) => {
      await page.setViewportSize(size);
      await openGame(page, mode);
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      let requests = 0;
      await page.route("**/api/openai/v1/responses", async (route) => {
        requests++;
        await pending;
        await route.fulfill(roomReply("room"));
      });
      try {
        await walkEast(page);
        await expect.poll(() => requests).toBe(1);
        const overlay = page.getByTestId("room-generation");
        await expect(overlay).toBeVisible();
        await expect(overlay).toContainText("Creating the next room");
        await expect(page.getByTestId("room-generation-step")).toBeVisible();
        await expect(page.getByTestId("room-generation-step")).toHaveText(
          "Building the next room…",
        );
        await expect(page.getByTestId("room-generation-spent")).toBeVisible();
        await expect(page.getByTestId("room-generation-spent")).toHaveText("$0.00 of $5 spent");
        const bounds = (await overlay.boundingBox())!;
        const screen = (await page.locator(".screen:visible").boundingBox())!;
        expect(bounds).toEqual(screen);
        const header = page.getByRole("banner");
        await expect(header).toBeVisible();
        const headerBounds = (await header.boundingBox())!;
        expect(bounds.y).toBeGreaterThanOrEqual(headerBounds.y + headerBounds.height);
        expect(bounds.y + bounds.height).toBeLessThanOrEqual(size.height);
        await page.screenshot({ path: test.info().outputPath(`room-${mode}-${size.width}.png`) });
        const before = await textHook(page);
        expect(before.room).toBe(1);
        await expect(page.getByTestId("workspace-agent-panel")).toBeHidden();
        await expect(page.getByTestId("workspace-agent-panel")).toBeHidden();
        release();
        await expect.poll(async () => (await textHook(page)).room).toBe(2);
        await expect(overlay).toBeHidden();
        await expect
          .poll(async () => (await textHook(page)).rows.join(" "))
          .toContain("The hall is ready.");
        await page.screenshot({
          path: test.info().outputPath(`room-ready-${mode}-${size.width}.png`),
        });
      } finally {
        release();
      }
    });
  }
}

for (const mode of ["Play", "Create"] as const) {
  test(`${mode} Stop pauses a room request, and Discard keeps the departure room${mode === "Play" ? " @webkit-desktop" : ""}`, async ({
    page,
  }) => {
    await openGame(page, mode);
    const release = Promise.withResolvers<void>();
    let intercepted: { request: Request; reply: Promise<void> } | undefined;
    await page.route("**/api/openai/v1/responses", (route) => {
      const reply = release.promise.then(() => route.fulfill(roomReply("stopped")));
      intercepted ??= { request: route.request(), reply };
      return reply;
    });
    try {
      await walkEast(page);
      await expect(page.getByTestId("room-generation")).toBeVisible();
      const stop = page.getByTestId("room-generation-stop");
      await expect(stop).toBeVisible();
      await expect.poll(() => intercepted?.request.method()).toBe("POST");
      const { request, reply } = intercepted!;
      expect(request.failure()).toBeNull();
      await stop.click();
      await expect
        .poll(() => request.failure(), { message: "Stop aborts the held room request" })
        .toBeTruthy();
      await expect(page.getByTestId("room-generation-step")).toHaveText(
        "Stopped. Your work is kept.",
      );
      await expect(page.getByTestId("room-generation-continue")).toHaveText("Continue");
      await expect(stop).toBeHidden();
      await page.screenshot({ path: test.info().outputPath("room-stopped.png") });
      // Only the player can end this wait, so Reload names it and what to do.
      await page.evaluate(() => window.dispatchEvent(new Event("vite:preloadError")));
      const update = page.getByTestId("stale-version-notice");
      await update.getByRole("button", { name: "Reload", exact: true }).click();
      await expect(page.getByTestId("stale-version-problem")).toHaveText(
        "Your latest work isn't saved yet. The next room is waiting for you. Finish or discard it, then try Reload again.",
      );
      await update.getByRole("button", { name: "Close", exact: true }).click();
      await page.getByTestId("room-generation-discard").click();
      await expect(page.getByTestId("room-generation")).toBeHidden();
      release.resolve();
      await reply;
      // The worker opens a print window when it resumes a declined room change.
      await expect
        .poll(() =>
          page.evaluate(async () => {
            const state = await window.__AGI_PROJECT__?.query("state");
            return { modal: state?.modalKind, room: state?.room };
          }),
        )
        .toEqual({ modal: "print", room: 1 });
      await expect(page.getByTestId("input-line")).toBeEnabled();
    } finally {
      release.resolve();
    }
  });
}

test("leaving the page while a room is built asks first", async ({ page }) => {
  await openGame(page, "Create");
  const release = Promise.withResolvers<void>();
  await page.route("**/api/openai/v1/responses", (route) =>
    release.promise.then(() => route.fulfill(roomReply("built"))),
  );
  let questions = 0;
  page.on("dialog", (dialog) => {
    if (dialog.type() === "beforeunload") questions++;
    void dialog.dismiss();
  });
  try {
    await walkEast(page);
    await expect(page.getByTestId("room-generation-stop")).toBeVisible();
    await page.close({ runBeforeUnload: true });
    await expect.poll(() => questions).toBe(1);
    await page.getByTestId("room-generation-stop").click();
    await expect(page.getByTestId("room-generation-continue")).toBeVisible();
    await page.close({ runBeforeUnload: true });
    await expect.poll(() => questions).toBe(2);
    release.resolve();
    await page.getByTestId("room-generation-continue").click();
    await expect.poll(async () => (await textHook(page)).room).toBe(2);
    await expect(page.getByTestId("room-generation")).toBeHidden();
    await workspaceSaved(page);
    const closed = page.waitForEvent("close");
    await page.close({ runBeforeUnload: true });
    await closed;
    expect(questions).toBe(2);
  } finally {
    release.resolve();
  }
});

for (const size of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`room budget stays live below budget and pauses once after crossing ${size.width} ${size.width === 390 ? "@phone" : "@webkit-desktop"}`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    await openGame(page, "Play");
    let requests = 0;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/openai/v1/responses", async (route) => {
      const n = ++requests;
      if (n === 2) await pending;
      await route.fulfill(
        n <= 2
          ? providerReply("openai", {
              id: `usage-${n}`,
              usage: { input_tokens: 0, output_tokens: n === 1 ? 47_000 : 465_000 },
              output: [
                { type: "function_call", call_id: `read-${n}`, name: "read_plan", arguments: "{}" },
              ],
            })
          : roomReply("finished"),
      );
    });
    try {
      await walkEast(page);
      const spend = page.getByTestId("room-generation-spent");
      await expect(spend).toBeVisible();
      await expect(spend).toHaveText("$0.47 of $5 spent");
      await expect.poll(() => requests).toBe(2);
      await expect(page.getByTestId("room-generation-continue")).toBeHidden();
      release();
      await expect(page.getByTestId("room-generation-continue")).toBeVisible();
      await expect(spend).toHaveText("$5.12 of $5 spent");
      expect(requests).toBe(2);
      await expect(page.getByTestId("room-generation-discard")).toBeVisible();
      await page.screenshot({
        path: test.info().outputPath(`room-budget-crossed-${size.width}.png`),
      });
      await page.getByTestId("room-generation-continue").click();
      await expect.poll(async () => (await textHook(page)).room).toBe(2);
      expect(requests).toBe(3);
      await expect(page.getByTestId("room-generation")).toBeHidden();
    } finally {
      release();
    }
  });
}

test("room errors offer Retry and Discard with the drawer closed", async ({ page }) => {
  await openGame(page, "Create");
  let requests = 0;
  await page.route("**/api/openai/v1/responses", async (route) => {
    if (++requests === 1)
      await route.fulfill({
        status: 400,
        json: { error: { message: "The model could not create this room." } },
      });
    else await route.fulfill(roomReply("retried"));
  });
  await walkEast(page);
  await expect(page.getByTestId("room-generation-error")).toBeVisible();
  // A provider refusal reads in plain words; the raw provider text stays in Activity.
  await expect(page.getByTestId("room-generation-error")).toHaveText(
    "OpenAI could not complete the request. Try again.",
  );
  await expect(page.getByTestId("room-generation-discard")).toBeVisible();
  await expect(page.getByTestId("room-generation-activity")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("room-error.png") });
  await page.getByTestId("room-generation-retry").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(2);
  await expect(page.getByTestId("room-generation")).toBeHidden();
  expect(requests).toBe(2);
});

test("a room that the model declined goes on with another model", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openGame(page, "Play");
  const models: string[] = [];
  await page.route("**/api/openai/v1/responses", async (route) => {
    const request = models.push((route.request().postDataJSON() as { model: string }).model);
    const usage = { input_tokens: 0, output_tokens: 1 };
    if (request === 1)
      await route.fulfill(
        providerReply("openai", {
          id: "look",
          usage,
          output: [{ type: "function_call", call_id: "read", name: "read_plan", arguments: "{}" }],
        }),
      );
    else if (request === 2)
      await route.fulfill(
        providerReply("openai", {
          id: "declined",
          usage,
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "refusal", refusal: "I cannot help with that." }],
            },
          ],
        }),
      );
    else await route.fulfill(roomReply("built"));
  });
  await walkEast(page);
  const step = page.getByTestId("room-generation-step");
  await expect(step).toHaveText(
    "The model declined this request. Choose another model in AI settings.",
  );
  await expect(page.getByTestId("room-generation-continue")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("room-declined-1280.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: test.info().outputPath("room-declined-390.png") });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByTestId("room-generation-settings").click();
  const dialog = page.getByTestId("ai-settings-dialog");
  const other = await dialog
    .getByTestId("model-select")
    .locator("option:not(:checked)")
    .first()
    .getAttribute("value");
  await dialog.getByTestId("model-select").selectOption(other!);
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  await expect(step).toHaveText("Stopped. Your work is kept.");
  await page.screenshot({ path: test.info().outputPath("room-declined-other-model.png") });
  await page.getByTestId("room-generation-continue").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(2);
  expect(models[2]).toBe(other);
});

test("a room that waits for a key goes on with the one saved in AI settings", async ({ page }) => {
  await openGame(page, "Play");
  const keys: (string | undefined)[] = [];
  await page.route("**/api/openai/v1/responses", async (route) => {
    const request = keys.push(route.request().headers()["authorization"]);
    if (request === 1)
      await route.fulfill(
        providerReply("openai", {
          id: "look",
          usage: { input_tokens: 0, output_tokens: 1 },
          output: [{ type: "function_call", call_id: "read", name: "read_plan", arguments: "{}" }],
        }),
      );
    else if (request === 2)
      await route.fulfill({
        status: 401,
        json: { error: { code: "invalid_api_key", message: "Incorrect API key provided." } },
      });
    else await route.fulfill(roomReply("built"));
  });
  await walkEast(page);
  await expect(page.getByTestId("room-generation-step")).toHaveText(
    "OpenAI did not accept your API key. Check it in AI settings.",
  );
  await page.screenshot({ path: test.info().outputPath("room-rejected-key.png") });
  await page.getByTestId("room-generation-settings").click();
  const dialog = page.getByTestId("ai-settings-dialog");
  await dialog.getByTestId("api-key-input").fill("another-placeholder");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  await page.getByTestId("room-generation-continue").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(2);
  expect(keys[1]).toBe("Bearer test-placeholder");
  expect(keys[2]).toBe("Bearer another-placeholder");
});
