import { expect, test } from "./test.ts";
import type { Page, Request } from "@playwright/test";
import { providerReply } from "../../test/provider-stream.ts";
import {
  configureAi,
  enterPlayMode,
  openAiSettings,
  openGameOptions,
  openWorldMap,
  openWorldRoom,
  textHook,
  waitForCycles,
  workspaceSaved,
} from "./engineProbe.ts";
import {
  loseFileReads,
  openGame,
  refuseSaves,
  roomReply,
  walkEast,
} from "./roomGenerationShared.ts";
import {
  focusWorkspaceLogic,
  openWorkspaceLogic,
  pasteWorkspaceLogic,
  runningWorkspaceDocument,
} from "./workspaceShared.ts";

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

async function startOver(page: Page) {
  await openGameOptions(page, "settings-menu");
  await page.getByTestId("btn-start-over").click();
}

for (const [width, height, tag] of [
  [1280, 720, "@webkit-desktop"],
  [390, 844, "@phone"],
] as const)
  test(`Back, the arrow and Start over stay in the game while a room is built or waits ${width} ${tag}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await openGame(page, "Play");
    const address = new URL(page.url()).hash;
    let requests = 0;
    // The answer never comes, so the room is built until it is stopped.
    await page.route("**/api/openai/v1/responses", () => {
      requests++;
    });
    await walkEast(page);
    await expect.poll(() => requests).toBe(1);
    const stays = page.getByTestId("room-stays");
    const staysFor = async (reason: string) => {
      for (const leave of [
        () => page.goBack(),
        () => page.getByTestId("btn-exit").click(),
        () => startOver(page),
      ] as const) {
        await leave();
        await expect(stays).toHaveText(reason);
        await expect.poll(() => new URL(page.url()).hash).toBe(address);
        await expect(page.getByTestId("room-generation")).toBeVisible();
        await stays.getByRole("button", { name: "Close", exact: true }).click();
        await expect(stays).toHaveCount(0);
      }
    };
    await staysFor("The Agent is still working. Try again when it finishes.");
    await expect(page.getByTestId("room-generation-stop")).toBeVisible();
    await page.getByTestId("room-generation-stop").click();
    await expect(page.getByTestId("room-generation-continue")).toBeVisible();
    await staysFor("The next room is waiting for you. Finish or discard it, then leave.");
    await page.goBack();
    await expect(stays).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`room-stays-${width}.png`) });
    await page.getByTestId("room-generation-discard").click();
    await expect(page.getByTestId("room-generation")).toBeHidden();
    await page.goBack();
    await expect(page.getByTestId("saved-game-gallery")).toBeVisible();
    await expect(stays).toHaveCount(0);
    expect(requests).toBe(1);
  });

test("Back says that a room from the World map is still being built, and stays @webkit-desktop", async ({
  page,
}) => {
  await openGame(page, "Create");
  const release = Promise.withResolvers<void>();
  await page.route("**/api/openai/v1/responses", (route) =>
    release.promise.then(() => route.fulfill(roomReply("built"))),
  );
  const map = await openWorldMap(page);
  await openWorldRoom(map, 2);
  await map.getByTestId("map-build-room").click();
  await expect(map.getByTestId("map-build-room")).toHaveText("Building…");
  // The first step back is from Create to Play, in the same game.
  await page.goBack();
  await expect(page).toHaveURL(/#play\//);
  await page.goBack();
  const stays = page.getByTestId("room-stays");
  await expect(stays).toHaveText("The Agent is still working. Try again when it finishes.");
  await expect(page.getByTestId("input-line")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("room-stays-map.png") });
  release.resolve();
  await expect(page.getByTestId("room-generation")).toHaveCount(0);
  // The room is in the game before its save is through.
  await expect.poll(() => page.evaluate(() => window.__AGI_STATE__?.roomGeneration)).toBeNull();
  await page.goBack();
  await expect(page.getByTestId("saved-game-gallery")).toBeVisible();
});

/** Build room 2 from the World map. The first reply uses the whole budget once `spend` is called. */
async function buildFromMap(page: Page) {
  const bodies: string[] = [];
  const spend = Promise.withResolvers<void>();
  await page.route("**/api/openai/v1/responses", async (route) => {
    if (bodies.push(route.request().postData() ?? "") > 1)
      return route.fulfill(roomReply("finished"));
    await spend.promise;
    return route.fulfill(
      providerReply("openai", {
        id: "whole-budget",
        usage: { input_tokens: 0, output_tokens: 520_000 },
        output: [
          {
            type: "function_call",
            call_id: "paid-pic",
            name: "write_picture",
            arguments: JSON.stringify({ room: 2, source: "vis 3\nfill 0,0\nend\n" }),
          },
        ],
      }),
    );
  });
  const map = await openWorldMap(page);
  await openWorldRoom(map, 2);
  await map.getByTestId("map-build-room").click();
  await expect.poll(() => bodies.length).toBe(1);
  return { map, bodies, spend: spend.resolve };
}

test("a World map room that reaches the budget waits over the game, and Continue finishes it @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openGame(page, "Create");
  const { bodies, spend } = await buildFromMap(page);
  await expect(page.getByTestId("room-generation-continue")).toHaveCount(0);
  spend();
  await expect(page.getByTestId("room-generation-continue")).toBeVisible();
  await expect(page.getByTestId("room-generation-discard")).toBeVisible();
  await expect(page.getByTestId("room-generation-spent")).toHaveText("$5.20 of $5 spent");
  await expect(page.getByTestId("agent-drawer")).toBeHidden();
  await page.getByTestId("btn-exit").click();
  await expect(page.getByTestId("room-stays")).toHaveText(
    "The next room is waiting for you. Finish or discard it, then leave.",
  );
  await page.screenshot({ path: test.info().outputPath("map-room-waits.png") });
  await page.getByTestId("room-generation-continue").click();
  await expect(page.getByTestId("room-generation")).toHaveCount(0);
  // The picture that was paid for went along, and the room is there without another request.
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toContain("fill 0,0");
  await expect.poll(async () => (await textHook(page)).paused).toBe(false);
  await walkEast(page);
  await expect.poll(async () => (await textHook(page)).room).toBe(2);
  expect(bodies).toHaveLength(2);
});

test("a World map room can be stopped over the game while it is built", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openGame(page, "Create");
  const { bodies } = await buildFromMap(page);
  await expect(page.getByTestId("room-generation-stop")).toBeVisible();
  await expect(page.getByTestId("room-generation-spent")).toHaveText("$0.00 of $5 spent");
  await page.screenshot({ path: test.info().outputPath("map-room-builds.png") });
  await page.getByTestId("room-generation-stop").click();
  await expect(page.getByTestId("room-generation-step")).toHaveText("Stopped. Your work is kept.");
  await expect(page.getByTestId("agent-drawer")).toBeHidden();
  await page.getByTestId("room-generation-discard").click();
  await expect(page.getByTestId("room-generation")).toHaveCount(0);
  await expect.poll(async () => (await textHook(page)).paused).toBe(false);
  expect(bodies).toHaveLength(1);
});

test("a World map room that waits behind an editor shows its card there, and Discard ends it @phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openGame(page, "Create");
  const { map, bodies, spend } = await buildFromMap(page);
  spend();
  // The game is behind the map.
  await expect(page.locator(".game-surface:visible")).toHaveCount(0);
  const card = page.getByTestId("room-generation").filter({ visible: true });
  await expect(card.getByTestId("room-generation-continue")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("map-room-waits-phone.png") });

  await card.getByTestId("room-generation-discard").click();
  await expect(page.getByTestId("room-generation")).toHaveCount(0);
  await openWorldMap(page);
  await openWorldRoom(map, 2);
  await expect(map.getByTestId("map-build-room")).toHaveText("Build this room");
  await expect(map.getByTestId("map-build-room")).toBeEnabled();
  await expect(map.getByTestId("map-plan-error")).toHaveCount(0);
  await page.getByTestId("btn-exit").click();
  await expect(page.getByTestId("saved-game-gallery")).toBeVisible();
  expect(bodies).toHaveLength(1);
});

/** A game whose rooms AI finishes, while the browser has no space left to save them. */
async function openWithoutSpace(page: Page, mode: "Play" | "Create") {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openGame(page, mode);
  return finishRoomsWithoutSpace(page);
}

async function finishRoomsWithoutSpace(page: Page) {
  let requests = 0;
  await page.route("**/api/openai/v1/responses", (route) => {
    requests++;
    return route.fulfill(roomReply("finished"));
  });
  return { storage: await refuseSaves(page), requests: () => requests };
}

/** Finish room 2 from the World map while the browser has no space left to save it. */
async function finishUnsavedFromMap(page: Page) {
  const { storage, requests } = await openWithoutSpace(page, "Create");
  const map = await openWorldMap(page);
  await openWorldRoom(map, 2);
  await map.getByTestId("map-build-room").click();
  await expect(map.getByTestId("map-plan-error")).toHaveText("Could not save. Retry");
  // The room is in the game like any other change, so it has no card.
  await expect(page.getByTestId("room-generation")).toHaveCount(0);
  await expect(map.getByTestId("map-build-room")).toHaveCount(0);
  return { map, storage, requests };
}

test("a finished World map room that cannot be saved is in the game, and Retry saves it without asking the model again", async ({
  page,
}) => {
  const { storage, requests } = await finishUnsavedFromMap(page);
  const saved = page.getByTestId("workspace-saved");
  await expect(saved).toHaveText("Could not save. Retry");
  await expect(page.getByTestId("part-room:2:logic")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("map-room-not-saved.png") });
  await walkEast(page);
  await expect.poll(async () => (await textHook(page)).room).toBe(2);

  const refused = await storage.refused();
  await saved.click();
  await expect.poll(storage.refused).toBeGreaterThan(refused);
  await expect(saved).toHaveText("Could not save. Retry");
  await storage.makeSpace();
  await saved.click();
  await workspaceSaved(page);

  await page.reload();
  await expect(page.getByTestId("part-room:2:logic")).toBeVisible();
  expect(requests()).toBe(1);
});

test("a finished World map room waits in Create when the game does not answer, and Retry adds it without asking the model again", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openGame(page, "Create");
  let requests = 0;
  await page.route("**/api/openai/v1/responses", (route) => {
    requests++;
    return route.fulfill(roomReply("finished"));
  });
  const reads = await loseFileReads(page);
  const map = await openWorldMap(page);
  await openWorldRoom(map, 2);
  await map.getByTestId("map-build-room").click();
  await expect(page.getByTestId("room-generation-error")).toHaveText(
    "The game did not answer. Retry or discard.",
  );
  // The room is finished and paid for. Only Discard, which says so, throws it away.
  await expect(map.getByTestId("map-build-stop")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("map-room-no-answer.png") });
  await page.getByTestId("room-generation-retry").click();
  await expect(page.getByTestId("room-generation-step")).toBeVisible();
  // While the game keeps silent, so count now and do not wait for them to go.
  expect(await page.getByTestId("room-generation-stop").count()).toBe(0);
  expect(await map.getByTestId("map-build-stop").count()).toBe(0);
  await expect(page.getByTestId("room-generation-error")).toBeVisible();
  await reads.answer();
  await page.getByTestId("room-generation-retry").click();
  await expect(map.getByTestId("map-build-room")).toHaveCount(0);
  await expect(page.getByTestId("room-generation")).toHaveCount(0);
  await expect(map.getByTestId("map-plan-error")).toHaveCount(0);
  await expect(page.getByTestId("part-room:2:logic")).toBeVisible();
  await workspaceSaved(page);
  expect(requests).toBe(1);
});

/** Ask for room 2 and hold the model's reply until `finish`. */
async function heldRoom(page: Page, ...also: Parameters<typeof roomReply>[1] & object) {
  let requests = 0;
  const gate = Promise.withResolvers<void>();
  await page.route("**/api/openai/v1/responses", async (route) => {
    requests++;
    await gate.promise;
    return route.fulfill(roomReply("held", also));
  });
  return { requests: () => requests, finish: () => gate.resolve() };
}

/** Type a line at the top of a LOGIC. */
async function addLine(page: Page, logic: number, line: string) {
  await openWorkspaceLogic(page, logic);
  await focusWorkspaceLogic(page);
  await page.keyboard.press("ControlOrMeta+Home");
  await pasteWorkspaceLogic(page, `${line}\n`);
  await expect(page.getByTestId("workspace-pending")).toHaveText("1 pending");
}

/** The part as the game has it; empty while it holds the original bytes and no text. */
const partText = (page: Page, key: string) => runningWorkspaceDocument(page, key).catch(() => "");

test("a room from the World map goes in beside a part changed in Create meanwhile, and Undo takes back the room alone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openGame(page, "Create");
  const room = await heldRoom(page);
  const map = await openWorldMap(page);
  await openWorldRoom(map, 2);
  await map.getByTestId("map-build-room").click();
  await expect.poll(room.requests).toBe(1);
  await addLine(page, 1, "assignn(v201, 7);");
  await page.getByTestId("workspace-update").click();
  await expect(page.getByTestId("workspace-updated")).toBeVisible();
  room.finish();
  await expect(page.getByTestId("part-room:2:logic")).toBeVisible();
  await expect(page.getByTestId("room-generation")).toHaveCount(0);
  expect(await partText(page, "logic:1")).toContain("assignn(v201, 7);");
  await workspaceSaved(page);
  await page.screenshot({ path: test.info().outputPath("both-in.png") });
  await page.getByTestId("workspace-undo").click();
  await expect(page.getByTestId("part-room:2:logic")).toHaveCount(0);
  expect(await partText(page, "logic:1")).toContain("assignn(v201, 7);");
  expect(room.requests()).toBe(1);
});

test("Build this room goes on while the game asks the player something, and the question stays @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openGame(page, "Create");
  let requests = 0;
  await page.route("**/api/openai/v1/responses", (route) => {
    requests++;
    return route.fulfill(roomReply("during-question"));
  });
  const update = page.getByTestId("workspace-update");
  await addLine(page, 1, 'if (v201 == 0) { v201 = 1; get.num("How many?", v202); }');
  await update.click();
  await expect.poll(async () => (await textHook(page)).rows.join(" ")).toContain("How many?");
  await addLine(page, 1, "assignn(v203, 7);");
  await update.click();
  await expect(page.getByTestId("workspace-updated")).toContainText("when the game resumes");
  const card = await openWorldRoom(await openWorldMap(page), 2);
  await card.getByTestId("map-build-room").click();
  await expect(card.getByTestId("map-open-logic")).toBeVisible();
  await expect(page.getByTestId("room-generation")).toHaveCount(0);
  await expect.poll(async () => (await textHook(page)).paused).toBe(false);
  expect((await textHook(page)).rows.join(" ")).toContain("How many?");
  const held = page.getByText("Updates when the game continues", { exact: true });
  await expect(held).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("built-while-asking.png") });
  const input = page.getByTestId("input-line");
  await input.fill("3");
  await input.press("Enter");
  await expect(held).toHaveCount(0);
  expect(await partText(page, "logic:1")).toContain("assignn(v203, 7);");
  expect(await partText(page, "logic:2")).not.toBe("");
  expect(requests).toBe(1);
});

test("the plan can be changed while a room is made, and both stay", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openGame(page, "Create");
  const room = await heldRoom(page);
  const map = await openWorldMap(page);
  await openWorldRoom(map, 2);
  await map.getByTestId("map-build-room").click();
  await expect.poll(room.requests).toBe(1);
  await openWorldRoom(map, 3);
  const title = map.getByTestId("plan-room-title");
  await title.fill("The Crypt");
  await title.press("Tab");
  await expect(map.getByTestId("map-node-3")).toHaveAccessibleName("The Crypt (Room 3)");
  await expect(map.getByTestId("map-plan-error")).toHaveCount(0);
  room.finish();
  await expect(page.getByTestId("room-generation")).toHaveCount(0);
  await expect(page.getByTestId("part-room:2:logic")).toBeVisible();
  await workspaceSaved(page);
  await page.reload();
  await expect(page.getByTestId("part-room:2:logic")).toBeVisible();
  await openWorldMap(page);
  await expect(map.getByTestId("map-node-3")).toHaveAccessibleName("The Crypt (Room 3)");
  expect(room.requests()).toBe(1);
});

test("a World map room that changes the same part as the creator waits, and Retry adds it after Undo", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openGame(page, "Create");
  const room = await heldRoom(page, {
    name: "write_logic",
    arguments: JSON.stringify({
      room: 1,
      source: `if (isset(f5)) {
  load.pic(v0); draw.pic(v0); show.pic(); accept.input();
  animate.obj(o0); set.view(o0,0); position(o0,20,120); draw(o0);
}
if (said("east")) { assignn(v202, 8); new.room(2); }
return;`,
    }),
  });
  const map = await openWorldMap(page);
  await openWorldRoom(map, 2);
  await map.getByTestId("map-build-room").click();
  await expect.poll(room.requests).toBe(1);
  await addLine(page, 1, "assignn(v201, 7);");
  await page.getByTestId("workspace-update").click();
  await expect(page.getByTestId("workspace-updated")).toBeVisible();
  room.finish();
  const says =
    "You and the room both changed LOGIC 1. Your version stays. Undo it and Retry, or discard.";
  await expect(page.getByTestId("room-generation-error")).toHaveText(says);
  await page.screenshot({ path: test.info().outputPath("same-part.png") });
  await page.getByTestId("room-generation-retry").click();
  await expect(page.getByTestId("room-generation-error")).toHaveText(says);
  await expect(page.getByTestId("part-room:2:logic")).toHaveCount(0);
  expect(await partText(page, "logic:1")).toContain("assignn(v201, 7);");
  await page.getByTestId("workspace-undo").click();
  await expect.poll(() => partText(page, "logic:1")).not.toContain("assignn(v201, 7);");
  await page.getByTestId("room-generation-retry").click();
  await expect(page.getByTestId("part-room:2:logic")).toBeVisible();
  await expect(page.getByTestId("room-generation")).toHaveCount(0);
  expect(await partText(page, "logic:1")).toContain("assignn(v202, 8);");
  // The running game has the room and its new way in.
  await walkEast(page);
  await expect.poll(async () => (await textHook(page)).room).toBe(2);
  expect(room.requests()).toBe(1);
});

test("a room the hero waits for stays on its card after Undo in Create, and Redo lets it in", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openGame(page, "Create");
  await addLine(page, 0, "assignn(v201, 7);");
  await page.getByTestId("workspace-update").click();
  await expect(page.getByTestId("workspace-updated")).toBeVisible();
  const room = await heldRoom(page);
  await walkEast(page);
  await expect.poll(room.requests).toBe(1);
  await page.getByTestId("workspace-undo").click();
  await expect.poll(() => partText(page, "logic:0")).not.toContain("assignn(v201, 7);");
  room.finish();
  await expect(page.getByTestId("room-generation-error")).toHaveText(
    "You changed the game while it waited for this room. Undo or Redo that change and Retry, or discard.",
  );
  await page.screenshot({ path: test.info().outputPath("at-the-door.png") });
  await page.getByTestId("workspace-redo").click();
  await expect.poll(() => partText(page, "logic:0")).toContain("assignn(v201, 7);");
  await page.getByTestId("room-generation-retry").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(2);
  await expect(page.getByTestId("part-room:2:logic")).toBeVisible();
  await workspaceSaved(page);
  expect(room.requests()).toBe(1);
});

test("a room at the door is not paid for while the game lacks an Update made meanwhile, and Undo lets it in", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openGame(page, "Create");
  let requests = 0;
  await page.route("**/api/openai/v1/responses", (route) =>
    ++requests === 1
      ? route.fulfill({ status: 400, json: { error: { message: "Not now." } } })
      : route.fulfill(roomReply("after-undo")),
  );
  await walkEast(page);
  const error = page.getByTestId("room-generation-error");
  await expect(error).toHaveText("OpenAI could not complete the request. Try again.");
  // The project takes this at once; the game takes it when the hero is through the door.
  await addLine(page, 0, "assignn(v201, 7);");
  await page.getByTestId("workspace-update").click();
  await expect(page.getByTestId("workspace-updated")).toBeVisible();
  await workspaceSaved(page);
  await page.getByTestId("room-generation-retry").click();
  await expect(error).toHaveText(
    "The game does not have your last change yet. Undo it and Retry, or discard.",
  );
  await page.screenshot({ path: test.info().outputPath("update-at-the-door.png") });
  expect(requests).toBe(1);

  await page.getByTestId("workspace-undo").click();
  await expect.poll(() => partText(page, "logic:0")).not.toContain("assignn(v201, 7);");
  await page.getByTestId("room-generation-retry").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(2);
  await expect(page.getByTestId("part-room:2:logic")).toBeVisible();
  await expect(page.getByTestId("room-generation")).toHaveCount(0);
  await workspaceSaved(page);
  expect(requests).toBe(2);
});

test("a room that the hero is in waits when the game's word about it is lost, and Retry saves it, also in an imported game", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openGame(page, "Create", true);
  const room = await heldRoom(page);
  await walkEast(page);
  await expect.poll(room.requests).toBe(1);
  const reads = await loseFileReads(page);
  room.finish();
  await expect.poll(async () => (await textHook(page)).room).toBe(2);
  await expect(page.getByTestId("room-generation-error")).toHaveText(
    "The game did not answer. Retry or discard.",
    { timeout: 20_000 },
  );
  await expect(page.getByTestId("part-room:2:logic")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("in-the-room.png") });
  await reads.answer();
  // Play would start the game again without the room, and then Retry could not save it.
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await expect(page.getByTestId("room-stays")).toHaveText(
    "The next room is waiting for you. Finish or discard it, then leave.",
  );
  await expect(page.getByRole("radio", { name: "Create", exact: true })).toBeChecked();
  await page.screenshot({ path: test.info().outputPath("in-the-room-stays.png") });
  await page.getByTestId("room-generation-retry").click();
  await expect(page.getByTestId("part-room:2:logic")).toBeVisible();
  await expect(page.getByTestId("room-generation")).toHaveCount(0);
  await workspaceSaved(page);
  expect(room.requests()).toBe(1);
  // The next Update finds the game and the project alike.
  await addLine(page, 2, "assignn(v201, 7);");
  await page.getByTestId("workspace-update").click();
  await expect(page.getByTestId("workspace-updated")).toBeVisible();
});

test("the next room asks the model nothing while the browser cannot save the one before, and Retry in the bar saves that one", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openGame(page, "Create");
  let requests = 0;
  await page.route("**/api/openai/v1/responses", (route) => {
    requests++;
    return route.fulfill(roomReply(`room-${requests}`, [], requests === 1 ? 2 : 3));
  });
  const storage = await refuseSaves(page);
  const map = await openWorldMap(page);
  await openWorldRoom(map, 2);
  await map.getByTestId("map-build-room").click();
  await expect(map.getByTestId("map-plan-error")).toHaveText("Could not save. Retry");
  const saved = page.getByTestId("workspace-saved");
  await expect(saved).toHaveText("Could not save. Retry");

  // The game has room 2 already. Its door north leads to a room that AI makes.
  await walkEast(page);
  await expect.poll(async () => (await textHook(page)).modal).toBe("print");
  const input = page.getByTestId("input-line");
  await input.press("Enter");
  await expect.poll(async () => (await textHook(page)).modal).toBe(null);
  await input.fill("north");
  await input.press("Enter");
  await expect(page.getByTestId("room-generation-error")).toHaveText("Could not save. Retry");
  expect(requests).toBe(1);
  await expect(saved).toHaveText("Could not save. Retry");
  await page.screenshot({ path: test.info().outputPath("next-room-not-paid.png") });

  await storage.makeSpace();
  await saved.click();
  await workspaceSaved(page);
  await expect(page.getByTestId("part-room:2:logic")).toBeVisible();
  expect(requests).toBe(1);
  await page.getByTestId("room-generation-retry").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(3);
  await expect(page.getByTestId("part-room:3:logic")).toBeVisible();
  await workspaceSaved(page);
  expect(requests).toBe(2);
});

test("a World map room that could not be saved is not left without a question", async ({
  page,
}) => {
  const { storage, requests } = await finishUnsavedFromMap(page);
  const question = page.waitForEvent("dialog");
  await page.close({ runBeforeUnload: true });
  expect((await question).type()).toBe("beforeunload");
  await (await question).dismiss();
  await page.getByTestId("btn-exit").click();
  await expect(page.getByTestId("eject-refusal")).toContainText("Could not save.");
  await page.screenshot({ path: test.info().outputPath("map-room-not-saved-exit.png") });
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await storage.makeSpace();
  await page.getByTestId("btn-exit").click();
  await expect(page.getByTestId("saved-game-gallery")).toBeVisible();
  expect(requests()).toBe(1);
});

test("Undo takes out a World map room that could not be saved, and the map can build it again", async ({
  page,
}) => {
  const { map, storage, requests } = await finishUnsavedFromMap(page);
  await expect(page.getByTestId("part-room:2:logic")).toBeVisible();
  await page.getByTestId("workspace-undo").click();
  await expect(page.getByTestId("part-room:2:logic")).toHaveCount(0);
  await storage.makeSpace();
  await page.getByTestId("workspace-saved").click();
  await workspaceSaved(page);
  expect(requests()).toBe(1);
  await openWorldMap(page);
  await openWorldRoom(map, 2);
  await map.getByTestId("map-build-room").click();
  await expect(map.getByTestId("map-build-room")).toHaveCount(0);
  await expect(map.getByTestId("map-plan-error")).toHaveCount(0);
  expect(requests()).toBe(2);
});

test("Start over keeps a World map room that waited to be saved", async ({ page }) => {
  const { storage, requests } = await finishUnsavedFromMap(page);
  await walkEast(page);
  await expect.poll(async () => (await textHook(page)).room).toBe(2);
  await storage.makeSpace();
  await enterPlayMode(page);
  await startOver(page);
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await expect.poll(async () => (await textHook(page)).modal).toBe("print");
  await page.getByTestId("input-line").press("Enter");
  await expect.poll(async () => (await textHook(page)).modal).toBe(null);
  await walkEast(page);
  await expect.poll(async () => (await textHook(page)).room).toBe(2);
  expect(requests()).toBe(1);
});

test("Start over keeps a finished walked room that waits for Retry, and says why", async ({
  page,
}) => {
  const { storage, requests } = await openWithoutSpace(page, "Play");
  await walkEast(page);
  const retry = page.getByTestId("room-generation-retry");
  await expect(retry).toBeVisible();
  // With space again, nothing else would hold Start over back.
  await storage.makeSpace();
  await startOver(page);
  await expect(page.getByTestId("room-stays")).toHaveText(
    "The next room is waiting for you. Finish or discard it, then leave.",
  );
  await expect(retry).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("start-over-room-stays.png") });
  await retry.click();
  await expect(page.getByTestId("room-generation")).toHaveCount(0);
  await expect.poll(async () => (await textHook(page)).room).toBe(2);
  expect(requests()).toBe(1);
  // The room is saved, so Start over does what it says.
  await expect.poll(async () => (await textHook(page)).modal).toBe("print");
  await startOver(page);
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
});

test("Undo start over keeps a finished room that waits for Retry, and says why", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openGame(page, "Play");
  await waitForCycles(page, 10);
  await startOver(page);
  const undo = page.getByTestId("btn-undo-start-over");
  await expect(undo).toBeVisible();
  await expect.poll(async () => (await textHook(page)).modal).toBe("print");
  await page.getByTestId("input-line").press("Enter");
  await expect.poll(async () => (await textHook(page)).modal).toBe(null);
  const { storage, requests } = await finishRoomsWithoutSpace(page);
  await walkEast(page);
  const retry = page.getByTestId("room-generation-retry");
  await expect(retry).toBeVisible();
  await storage.makeSpace();
  // The card covers the note for a pointer; Tab still reaches its button.
  await undo.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("room-stays")).toHaveText(
    "The next room is waiting for you. Finish or discard it, then leave.",
  );
  await expect(retry).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("undo-start-over-room-stays.png") });
  await retry.click();
  await expect.poll(async () => (await textHook(page)).room).toBe(2);
  expect(requests()).toBe(1);
});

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

for (const size of [
  { width: 1280, height: 720 },
  { width: 390, height: 844 },
])
  test(`AI settings save while a room is made, and the next room uses them ${size.width}${size.width === 390 ? " @phone" : ""}`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    await openGame(page, "Play");
    const release = Promise.withResolvers<void>();
    const models: string[] = [];
    await page.route("**/api/openai/v1/responses", async (route) => {
      const request = models.push((route.request().postDataJSON() as { model: string }).model);
      if (request > 1) return; // The next room is still being made.
      await release.promise;
      await route.fulfill(roomReply("room"));
    });
    await walkEast(page);
    await expect.poll(() => models.length).toBe(1);
    await openAiSettings(page);
    const dialog = page.getByTestId("ai-settings-dialog");
    await expect(dialog.getByTestId("ai-task-running")).toHaveText(
      "The current task keeps its model and budget.",
    );
    await page.screenshot({ path: test.info().outputPath(`settings-room-${size.width}.png`) });
    const model = dialog.getByTestId("model-select");
    const other = (await model.locator("option:not(:checked)").first().getAttribute("value"))!;
    await model.selectOption(other);
    await dialog.getByTestId("ai-settings-save").click();
    await expect(dialog).toBeHidden();
    // The room is ready behind the open dialog, and the game goes on when that closes.
    await openAiSettings(page);
    await expect(model).toHaveValue(other);
    release.resolve();
    await expect(dialog.getByTestId("ai-task-running")).toHaveCount(0);
    expect(await page.evaluate(() => window.__AGI_STATE__?.paused)).toBe(true);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect.poll(() => page.evaluate(() => window.__AGI_STATE__?.paused)).toBe(false);
    await expect.poll(async () => (await textHook(page)).room).toBe(2);
    await expect.poll(async () => (await textHook(page)).modal).toBe("print");
    const input = page.getByTestId("input-line");
    await input.press("Enter");
    await expect.poll(async () => (await textHook(page)).modal).toBe(null);
    await input.fill("north");
    await input.press("Enter");
    await expect.poll(() => models.length).toBe(2);
    expect(models).toEqual(["gpt-6.2-sol", other]);
  });

test("a room stops when its key is removed, also after another provider was saved", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openGame(page, "Play");
  let requests = 0;
  // No answer comes; the request ends when the room stops.
  await page.route("**/api/openai/v1/responses", () => void requests++);
  let next = 0;
  await page.route("**/api/anthropic/v1/messages*", () => void next++);
  await walkEast(page);
  await expect.poll(() => requests).toBe(1);
  await configureAi(page, { provider: "anthropic", key: "another-placeholder" });
  await expect(page.getByTestId("room-generation-stop")).toBeVisible();
  // An unused key can go without stopping anything.
  await openAiSettings(page);
  const dialog = page.getByTestId("ai-settings-dialog");
  await dialog.getByTestId("api-key-remove").click();
  await expect(dialog.getByTestId("api-key-note")).toContainText("The key is removed");
  await expect(dialog.getByTestId("ai-task-running")).toBeVisible();
  await dialog.getByTestId("api-key-input").fill("another-placeholder");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  await openAiSettings(page);
  await dialog.getByTestId("provider-select").selectOption("openai");
  await dialog.getByTestId("api-key-remove").click();
  await expect(dialog.getByTestId("ai-task-running")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("room-generation-step")).toHaveText("Stopped. Your work is kept.");
  await page.screenshot({ path: test.info().outputPath("room-key-removed.png") });
  await page.getByTestId("room-generation-continue").click();
  await expect.poll(() => next).toBe(1);
  expect(requests).toBe(1);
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
