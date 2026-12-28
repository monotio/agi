import { countWork } from "./workCounts.ts";
import { DEADLINES } from "./deadlines.ts";
import { recordPerformance } from "./performanceTrend.ts";
import { expect, test } from "./test.ts";
import type { Page } from "@playwright/test";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { fixtureSkip, KNOWN_GAME_HASH } from "../../test/fixtures.ts";
import { testProjectId } from "../test/identity.ts";
import {
  cacheGame,
  enterCreateMode,
  playFromCreate,
  isolateStorage,
  observe,
  openCardMenu,
  openInspector,
  openWorldMap,
  openWorldRoom,
  textHook,
  waitForAutosaveAfter,
  waitForCycles,
  waitForRoom,
  workspaceSaved,
} from "./engineProbe.ts";
import {
  focusWorkspaceLogic,
  openWorkspaceLogic,
  workspaceDocumentEnd,
} from "./workspaceShared.ts";

test.use({ headless: true });

/**
 * The world map reads three sources: the journal (observed), the authoring
 * world (planned) and the logic scan (static). This fixture gives one room
 * all three kinds of evidence at once: room 2 is planned ("east"), named in
 * logic 1's literal new.room, and visited through the f6 flag write.
 */
function mapGame() {
  const game = createContainer();
  game.putResource("picture", 1, Uint8Array.of(0xf0, 3, 0xf8, 0, 0, 0xff));
  game.putResource(
    "logic",
    0,
    assembleLogic("if(!isset(f200)){set(f200);accept.input();new.room(1);}call.v(v0);return;", {
      dictionary: new Map(),
    }).payload,
  );
  game.putResource(
    "logic",
    1,
    assembleLogic(
      "if(isset(f5)){load.pic(v0);draw.pic(v0);show.pic();}if(isset(f6)){new.room(2);}return;",
      { dictionary: new Map() },
    ).payload,
  );
  game.putResource("logic", 2, assembleLogic("return;", { dictionary: new Map() }).payload);
  // Room 9 exists in logic but nobody routes to it; its own exit is computed.
  game.putResource(
    "logic",
    9,
    assembleLogic("new.room.v(v60);return;", { dictionary: new Map() }).payload,
  );
  return game;
}

const MAP_GAME = {
  projectId: testProjectId("world-map-fixture"),
  title: "Map fixture",
  provider: "stub",
  model: "stub",
  // Not "imported": only an app-authored record gets the stub provider config
  // back on resume, which is what restores the authoring session (and with it
  // the planned world.rooms) without a real provider key.
  imported: false,
  roomGeneration: true,
  authoringState: {
    authoring: {
      version: 1,
      bindings: {},
      world: {
        rooms: {
          "1": {
            title: "Lobby",
            description: "The entry hall.",
            exits: { ladder: 4, east: 2 },
          },
          "4": { title: "Attic", description: "Dusty storage.", exits: {} },
        },
        facts: {},
        quests: {},
      },
      sources: { logics: [[0, "return;"]] },
    },
  },
};

async function bootMapGame(page: Page): Promise<void> {
  const game = mapGame();
  await page.goto("/");
  await cacheGame(page, {
    ...MAP_GAME,
    files: Object.fromEntries(game.files),
    words: [],
  });
  await page.reload();
  await page.getByTestId("btn-resume-cached").click();
  await expect(page.getByRole("heading", { name: MAP_GAME.title, level: 1 })).toBeVisible();
  await expect(page.getByTestId("input-line")).toBeEnabled();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
}

test("Create's map shows the rooms of the game and the planned ones, which look different", async ({
  page,
}) => {
  await bootMapGame(page);
  await enterCreateMode(page);
  const map = await openWorldMap(page);
  await expect(map).toHaveAttribute("data-analysis", "resolved");

  // The game has rooms 1, 2 and 9. Only the plan has room 4.
  for (const room of [1, 2, 9])
    await expect(map.getByTestId(`map-node-${room}`)).not.toContainText("Planned");
  const attic = map.getByTestId("map-node-4");
  await expect(attic).toHaveAccessibleName("Attic (Room 4)");
  await expect(attic).toHaveAccessibleDescription("Planned");
  await expect(map.getByTestId("map-node-1")).toHaveAccessibleDescription("The hero is here");

  const card = await openWorldRoom(map, 4);
  await expect(card.getByRole("textbox", { name: "Room name" })).toHaveValue("Attic");
  await expect(card.getByRole("textbox", { name: "What happens here" })).toHaveValue(
    "Dusty storage.",
  );
  await expect(card.getByTestId("map-runtime-exits")).toHaveCount(0);
  await openWorldRoom(map, 9);
  await expect(card.getByTestId("map-runtime-exits")).toContainText("worked out while you play");
  await page.screenshot({ path: test.info().outputPath("world-map-desktop.png") });
});

test("Play's map shows the found rooms and their notes, and closing it preserves play", async ({
  page,
}) => {
  await bootMapGame(page);

  // Partial input must survive the round trip through the map.
  const input = page.getByTestId("input-line");
  await input.fill("lo");

  const mapDialog = await openWorldMap(page);
  await expect.poll(async () => (await textHook(page)).paused).toBe(true);
  // The plan and the LOGIC name rooms 2, 4 and 9 too. The player has found one.
  await expect(mapDialog.locator(".map-node")).toHaveCount(1);
  await expect(mapDialog.getByRole("radio")).toHaveCount(0);
  await expect(mapDialog.getByTestId("map-add-room")).toHaveCount(0);

  // The hero's room shows its card at once: a picture and the player's own words, nothing to build.
  const card = mapDialog.getByTestId("map-detail");
  await expect(card).toHaveAttribute("data-room", "1");
  await expect(card.getByRole("heading", { name: "Lobby" })).toBeVisible();
  await expect(card.getByTestId("map-picture")).toBeVisible();
  await expect(card.getByRole("textbox")).toHaveCount(1);
  await expect(card.getByRole("button")).toHaveCount(0);
  const note = card.getByRole("textbox", { name: "Playing notes" });
  await note.fill("The ladder creaks");

  // Escape closes the map. What was typed is kept, and the game goes on where it was.
  await page.keyboard.press("Escape");
  await expect(mapDialog).not.toBeVisible();
  await expect.poll(async () => (await textHook(page)).paused).toBe(false);
  await expect(input).toHaveValue("lo");
  const before = await textHook(page);
  await waitForCycles(page, 2);
  expect((await textHook(page)).cycle).toBeGreaterThan(before.cycle);
  await openWorldMap(page);
  await expect(note).toHaveValue("The ladder creaks");
});

test("a phone shows the World map above the room's card, and nothing is wider than the screen @phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await bootMapGame(page);
  await enterCreateMode(page);
  const map = await openWorldMap(page);
  const card = await openWorldRoom(map, 4);
  const graph = (await map.getByTestId("map-graph-pane").boundingBox())!;
  const below = (await card.boundingBox())!;
  expect(graph.y + graph.height).toBeLessThanOrEqual(below.y + 1);
  for (const { x, width } of [graph, below]) {
    expect(x).toBeGreaterThanOrEqual(0);
    expect(x + width).toBeLessThanOrEqual(390);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await card.getByRole("textbox", { name: "Room name" }).fill("The Loft");
  await card.getByRole("textbox", { name: "What happens here" }).fill("Bats sleep here.");
  await expect(map.getByTestId("map-node-4")).toHaveAccessibleName("The Loft (Room 4)");
  await page.screenshot({ path: test.info().outputPath("world-map-phone.png") });
});

test("the World map follows the hero, and a walked way is there in Play", async ({ page }) => {
  await bootMapGame(page);
  // Read the live marker before the transition: reopening must update a
  // previously evaluated current-room subscription, not retain its first room.
  const hero = (room: number) => page.getByTestId(`map-node-${room}`).getByTestId("map-hero");
  await openWorldMap(page);
  await expect(hero(1)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("world-map")).not.toBeVisible();
  // Visit room 2 through the inspector's flag write: logic 1's literal new.room(2) fires.
  await enterCreateMode(page);
  await openInspector(page);
  await page.getByTestId("dbg-tab-state").click();
  await page.getByTestId("dbg-flags").locator("button").nth(6).click();
  await expect.poll(async () => (await textHook(page)).room).toBe(2);

  const found = await openWorldMap(page);
  await expect(hero(2)).toBeVisible();
  await expect(found.getByTestId("map-node-1").getByTestId("map-hero")).toHaveCount(0);
  await expect(found.locator(".way")).toHaveCount(1);
  // A game with many rooms needs a closer look in Play too.
  const zoom = found.getByRole("group", { name: "Zoom" });
  const width = async () => (await found.getByTestId("map-node-1").boundingBox())!.width;
  const before = await width();
  await zoom.getByRole("button", { name: "Zoom out" }).click();
  await expect.poll(width).toBeLessThan(before);
  await zoom.getByRole("button", { name: "Zoom to fit" }).click();
  await expect.poll(width).toBeCloseTo(before, 0);
  await page.screenshot({ path: test.info().outputPath("world-map-transition.png") });
  await page.keyboard.press("Escape");

  // In Create the same pair has its name from the plan and is no longer only planned.
  await enterCreateMode(page);
  const map = await openWorldMap(page);
  await expect(map.getByTestId("map-node-2").getByTestId("map-hero")).toBeVisible();
  const card = await openWorldRoom(map, 1);
  const exits = card.getByTestId("map-exit");
  await expect(exits.filter({ hasText: "east" })).toContainText("Room 2");
  await expect(exits.filter({ hasText: "east" })).not.toContainText("planned");
  await expect(exits.filter({ hasText: "ladder" })).toContainText("planned");
  await expect(exits).toHaveCount(2);
});

const kq1Missing = fixtureSkip(KNOWN_GAME_HASH.KQ1, ["AGIDATA.OVL"]);

test("an imported game shows its static graph before any visit", async ({ page }) => {
  test.skip(Boolean(kq1Missing), kq1Missing || "");
  await page.goto("/");
  await page
    .locator(`[data-hash="${KNOWN_GAME_HASH.KQ1}"], [data-alias="kq1"], [data-testid="boot-kq1"]`)
    .first()
    .click();
  await expect(page.getByTestId("input-line")).toBeVisible({ timeout: 15_000 });

  await enterCreateMode(page);
  const map = await openWorldMap(page);
  // The map opens on the live room, not on the world's empty corner.
  await expect(page.getByTestId("map-node-83")).toBeInViewport();

  await expect
    .poll(() => map.locator(".map-node").count(), { timeout: 15_000 })
    .toBeGreaterThan(10);

  // KQ1's courtyard logic encodes the geography: room 2 lies off room 1's
  // left edge (v2==4), room 8 off its right (v2==2), room 16 off its top
  // (v2==1) — the static edges carry those sides and the layout must honor
  // them before any visit.
  const pos = async (room: number) => {
    const t = await page.getByTestId(`map-node-${room}`).getAttribute("transform");
    const m = /translate\(([-\d.]+) ([-\d.]+)\)/.exec(t ?? "");
    if (!m) throw new Error(`node ${room} has no position`);
    return { x: Number(m[1]), y: Number(m[2]) };
  };
  const [p1, p2, p8, p16] = await Promise.all([pos(1), pos(2), pos(8), pos(16)]);
  expect(p2.x, "room 2 left of room 1").toBeLessThan(p1.x);
  expect(p8.x, "room 8 right of room 1").toBeGreaterThan(p1.x);
  expect(p16.y, "room 16 above room 1").toBeLessThan(p1.y);

  // The card names the side that each exit is on.
  const exits = (await openWorldRoom(map, 1)).getByTestId("map-exit");
  await expect(exits.filter({ hasText: "west" })).toContainText("Room 2");
  await page.screenshot({ path: test.info().outputPath("world-map-imported.png") });
});

test("opening the map during a walkthrough stops the replay ticks", async ({ page }) => {
  test.skip(Boolean(kq1Missing), kq1Missing || "");
  await page.goto("/");
  await openCardMenu(page, "game-actions-kq1");
  await page.getByTestId("run-walkthrough").click();
  await expect(page.getByTestId("walkthrough-transport")).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.__AGI_REPLAY__?.latest?.tick ?? 0), {
      timeout: 15_000,
    })
    .toBeGreaterThan(0);

  await page.getByTestId("btn-world-map").click();
  await expect(page.getByTestId("world-map")).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.__AGI_STATE__?.walkthrough.status))
    .toBe("paused");

  // The claim is that replay stops, not that a label says so: hold a real
  // frame window and the virtual tick must not move.
  const frozen = await page.evaluate(() => window.__AGI_REPLAY__?.latest?.tick ?? 0);
  await observe(page, 60);
  expect(await page.evaluate(() => window.__AGI_REPLAY__?.latest?.tick ?? 0)).toBe(frozen);

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("world-map")).not.toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.__AGI_REPLAY__?.latest?.tick ?? 0), {
      timeout: 15_000,
    })
    .toBeGreaterThan(frozen);
});

test("closing the map restores only the pause it owns", async ({ page }) => {
  await bootMapGame(page);
  // The Agent drawer holds a pause the map must not release.
  await page.getByTestId("menu-agent").click();
  await expect.poll(async () => (await textHook(page)).paused).toBe(true);

  await page.getByTestId("btn-world-map").click();
  await expect(page.getByTestId("world-map")).toBeVisible();
  await expect.poll(async () => (await textHook(page)).paused).toBe(true);

  // Escape closes the topmost shell overlay — the map — not the bubble.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("world-map")).not.toBeVisible();
  await expect(page.getByTestId("workspace-agent-panel")).toBeVisible();
  await observe(page, 30);
  expect((await textHook(page)).paused).toBe(true);

  // The bubble's own close is what resumes the game.
  await page.getByTestId("agent-panel-close").click();
  await expect.poll(async () => (await textHook(page)).paused).toBe(false);
});

test("opening and using the map makes no provider request", async ({ page }) => {
  const providerCalls: string[] = [];
  await page.route(/\/api\//, (route) => {
    providerCalls.push(route.request().url());
    return route.abort();
  });
  await bootMapGame(page);
  const traceCount = () =>
    page.evaluate(
      () =>
        (window.__AGI_TRACE__ ?? []).filter(
          (e) => e.kind === "request" || e.kind === "response" || e.kind === "telemetry",
        ).length,
    );
  const before = await traceCount();

  await enterCreateMode(page);
  const map = await openWorldMap(page);

  // Use the map: select a room, write a note, drag a room, tidy the rooms.
  const card = await openWorldRoom(map, 4);
  await card.getByTestId("map-note").fill("check the ladder");
  const box = (await map.getByTestId("map-node-4").boundingBox())!;
  await page.mouse.move(box.x + 10, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + 40, { steps: 4 });
  await page.mouse.up();
  await page.getByTestId("workspace-more").click();
  await page.getByTestId("map-reset-layout").click();
  await page.getByRole("button", { name: "Close World map" }).click();
  await expect(map).toHaveCount(0);

  expect(providerCalls, "no /api/ request may leave the map").toEqual([]);
  expect(await traceCount()).toBe(before);
});

test("map notes stay with your own copy of a ready-made game", async ({ page }) => {
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  const map = page.getByTestId("world-map");
  const note = page.getByTestId("map-note");
  await openWorldMap(page);
  await openWorldRoom(map, 1);
  await note.fill("From before the copy");
  await note.press("Tab");
  await map.getByTestId("map-close").click();

  await openWorkspaceLogic(page);
  await focusWorkspaceLogic(page);
  await workspaceDocumentEnd(page);
  await page.keyboard.type(" // Mine.");
  await workspaceSaved(page);
  await page.getByTestId("workspace-update").click();
  await expect(page.getByTestId("play-origin")).toHaveText("Your copy of Adventure Department");
  await workspaceSaved(page);
  await playFromCreate(page);
  const reopened = async () => {
    await waitForAutosaveAfter(page, (await textHook(page)).cycle);
    await page.reload();
    await expect(page.getByTestId("play-origin")).toHaveText("Your copy of Adventure Department");
    await openWorldMap(page);
    await openWorldRoom(map, 1);
  };
  await reopened();
  await expect(note).toHaveValue("From before the copy");
  await note.fill("The key is under the desk");
  await note.press("Tab");
  await map.getByTestId("map-close").click();
  await reopened();
  await expect(note).toHaveValue("The key is under the desk");
});

/** A planned world with a long title and a denser exit web. */
const DENSE_GAME = {
  ...MAP_GAME,
  projectId: testProjectId("world-map-dense"),
  title: "Dense map fixture",
  authoringState: {
    authoring: {
      version: 1,
      bindings: {},
      world: {
        rooms: Object.fromEntries(
          Array.from({ length: 18 }, (_, i) => [
            String(i + 1),
            {
              title:
                i === 3
                  ? "The remarkably long corridor between the northern gallery and the stair"
                  : `Room ${i + 1}`,
              description: "",
              exits:
                i === 0
                  ? { east: 2, north: 5 }
                  : {
                      back: 1,
                      ...(i % 3 === 0 ? { down: ((i + 4) % 18) + 1 } : {}),
                      ...(i % 2 === 0 ? { side: ((i + 7) % 18) + 1 } : {}),
                    },
            },
          ]),
        ),
        facts: {},
        quests: {},
      },
      sources: { logics: [[0, "return;"]] },
    },
  },
};

test("long labels and a dense planned graph stay navigable", async ({ page }) => {
  const game = mapGame();
  await page.goto("/");
  await cacheGame(page, {
    ...DENSE_GAME,
    files: Object.fromEntries(game.files),
    words: [],
  });
  await page.reload();
  await page.getByTestId("btn-resume-cached").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);

  await enterCreateMode(page);
  const map = await openWorldMap(page);
  const long = map.getByTestId("map-node-4");
  await expect(long).toHaveAccessibleName(/northern gallery and the stair \(Room 4\)$/);
  // The name is cut to its room, and the card has it whole.
  await expect(long.locator(".node-label")).toHaveText(/^The remarkably.*…$/);
  const name = (await long.locator(".node-label").boundingBox())!;
  const face = (await long.locator(".node-box").boundingBox())!;
  expect(name.x + name.width).toBeLessThanOrEqual(face.x + face.width);
  await openWorldRoom(map, 4);
  await expect(page.getByTestId("plan-room-title")).toHaveValue(/northern gallery/);
  await page.screenshot({ path: test.info().outputPath("world-map-dense.png") });
});

test("an unexplored game shows only the room the player is in", async ({ page }) => {
  const game = createContainer();
  game.putResource(
    "logic",
    0,
    assembleLogic("if(!isset(f200)){set(f200);accept.input();}return;", {
      dictionary: new Map(),
    }).payload,
  );
  await page.goto("/");
  await cacheGame(page, {
    projectId: testProjectId("world-map-empty"),
    title: "Empty map fixture",
    provider: "stub",
    model: "stub",
    imported: true,
    roomGeneration: false,
    files: Object.fromEntries(game.files),
    words: [],
  });
  await page.reload();
  await page.getByTestId("btn-resume-cached").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(0);

  const map = await openWorldMap(page);
  await expect(map.locator(".map-node")).toHaveCount(1);
  await expect(map.getByTestId("map-node-0")).toHaveAccessibleDescription("The hero is here");
  await page.screenshot({ path: test.info().outputPath("world-map-empty.png") });
});

test("reduced motion renders the same map without animation", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await bootMapGame(page);
  await page.getByTestId("btn-world-map").click();
  await expect(page.getByTestId("world-map")).toBeVisible();
  await expect(page.getByTestId("map-node-1")).toBeVisible();
  const animating = await page
    .getByTestId("world-map")
    .evaluate((el) =>
      Array.from(el.querySelectorAll("*")).some(
        (n) => getComputedStyle(n).animationName !== "none",
      ),
    );
  expect(animating).toBe(false);
  await page.screenshot({ path: test.info().outputPath("world-map-reduced-motion.png") });
});

test("the World map pans in both axes, zooms, and a dragged room stays where it was put @webkit-desktop", async ({
  page,
}) => {
  // The 18-room dense plan spreads wide enough to scroll on both axes.
  const game = mapGame();
  await page.goto("/");
  await cacheGame(page, {
    ...DENSE_GAME,
    files: Object.fromEntries(game.files),
    words: [],
  });
  await page.reload();
  await page.getByTestId("btn-resume-cached").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);

  await enterCreateMode(page);
  const map = await openWorldMap(page);
  const status = page.getByTestId("workspace-status");
  const zoom = (name: string) => status.getByRole("button", { name, exact: true }).click();
  const scroll = map.getByTestId("map-graph-scroll");
  await expect(scroll).toBeVisible();

  // Zooming in makes the world larger than the pane in both axes.
  const svg = page.getByTestId("map-graph");
  const width0 = Number(await svg.getAttribute("width"));
  for (let i = 0; i < 4; i++) await zoom("Zoom in");
  await expect.poll(async () => Number(await svg.getAttribute("width"))).toBeGreaterThan(width0);
  const range = await scroll.evaluate((el) => ({
    x: el.scrollWidth - el.clientWidth,
    y: el.scrollHeight - el.clientHeight,
  }));
  expect(range.x, "horizontal scroll range").toBeGreaterThan(0);
  expect(range.y, "vertical scroll range").toBeGreaterThan(0);

  // A background drag pans the view on both axes. The press starts on the
  // world's top-left margin, which has no room at any zoom, and moves
  // toward the corner so the scroll offset grows.
  await scroll.evaluate((el) => el.scrollTo({ left: 0, top: 0, behavior: "instant" }));
  const box = (await scroll.boundingBox())!;
  await page.mouse.move(box.x + 8, box.y + 8);
  await page.mouse.down();
  await page.mouse.move(box.x - 40, box.y - 40, { steps: 4 });
  await page.mouse.up();
  await expect
    .poll(() => scroll.evaluate((el) => Math.min(el.scrollLeft, el.scrollTop)))
    .toBeGreaterThan(0);

  // A pan released outside the window must not stay latched: the browser may
  // never deliver the captured pointerup, so a pointermove arriving with no
  // buttons held must end the pan. Simulate exactly that (a real mouse.up
  // would reach the captured element and mask the defect).
  await scroll.evaluate((el) => el.scrollTo({ left: 0, top: 0, behavior: "instant" }));
  await page.mouse.move(box.x + 8, box.y + 8);
  await page.mouse.down();
  await page.mouse.move(box.x + 40, box.y + 40, { steps: 2 });
  await expect(scroll).toHaveClass(/panning/);
  await page.evaluate(() => {
    document.querySelector("[data-testid=map-graph]")!.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        pointerId: 1,
        buttons: 0,
        clientX: 500,
        clientY: 500,
      }),
    );
  });
  await expect(scroll).not.toHaveClass(/panning/);
  await page.mouse.up();

  // Fit shows every room again, or as many as stay readable around the selected one.
  await zoom("Zoom to fit");
  await expect(status.getByRole("button", { name: "Zoom to fit", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(map.getByTestId("map-node-1")).toBeInViewport();

  // A room that is picked in the parts list comes into the pane.
  for (let i = 0; i < 4; i++) await zoom("Zoom in");
  await page.getByTestId("part-room:4").click();
  await expect(page.getByTestId("map-detail")).toHaveAttribute("data-room", "4");
  await expect
    .poll(async () => {
      const nb = await page.getByTestId("map-node-4").boundingBox();
      const sb = await scroll.boundingBox();
      if (!nb || !sb) return false;
      return (
        nb.x + nb.width > sb.x &&
        nb.x < sb.x + sb.width &&
        nb.y + nb.height > sb.y &&
        nb.y < sb.y + sb.height
      );
    })
    .toBe(true);

  // Selecting a node is not a layout move; a real drag is.
  const sidecarLayout = () =>
    page.evaluate(
      () =>
        (JSON.parse(
          localStorage.getItem(
            `monotio_agi.map.${localStorage.getItem("monotio_agi.resumeTarget")}`,
          ) ?? "{}",
        ).layout ?? {}) as Record<string, unknown>,
    );
  const node = page.getByTestId("map-node-4");
  await zoom("Zoom to fit");
  await node.scrollIntoViewIfNeeded();
  await node.click();
  expect(await sidecarLayout()).not.toHaveProperty("4");
  const originalTransform = await node.getAttribute("transform");
  const cancelBox = (await node.boundingBox())!;
  await page.mouse.move(cancelBox.x + cancelBox.width / 2, cancelBox.y + cancelBox.height / 2);
  await page.mouse.down();
  await node.dispatchEvent("pointermove", {
    pointerId: 1,
    buttons: 1,
    clientX: cancelBox.x + 100,
    clientY: cancelBox.y + 60,
  });
  await node.dispatchEvent("pointercancel", { pointerId: 1 });
  await page.mouse.up();
  await expect(node).toHaveAttribute("transform", originalTransform!);
  expect(await sidecarLayout()).not.toHaveProperty("4");
  const nb2 = (await node.boundingBox())!;
  await page.mouse.move(nb2.x + nb2.width / 2, nb2.y + nb2.height / 2);
  await page.mouse.down();
  await page.mouse.move(nb2.x + nb2.width / 2 + 60, nb2.y + nb2.height / 2 + 30, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => Object.keys(await sidecarLayout())).toContain("4");
  const moved = await node.getAttribute("transform");
  expect(moved).not.toBe(originalTransform);

  // Tidy puts it back.
  await page.getByTestId("workspace-more").click();
  await page.getByTestId("map-reset-layout").click();
  await expect(node).not.toHaveAttribute("transform", moved!);
  await expect.poll(async () => Object.keys(await sidecarLayout())).toEqual([]);
});

test("cold open, warm open and select stay fast on the largest synthetic map", async ({ page }) => {
  const renders = await countWork(
    page,
    /\/src\/world\/useRoomMap\.ts(?:\?|$)/,
    "renderPicture(payload, surface, { profile });",
    "map-picture-render",
  );
  // 255 logic resources, each naming one literal room target — the largest
  // static graph the resource space supports.
  const game = createContainer();
  game.putResource(
    "logic",
    0,
    assembleLogic("if(!isset(f200)){set(f200);accept.input();}return;", {
      dictionary: new Map(),
    }).payload,
  );
  for (let i = 1; i <= 255; i++) {
    game.putResource(
      "logic",
      i,
      assembleLogic(`if(isset(f200)){new.room(${(i * 7) % 256});}return;`, {
        dictionary: new Map(),
      }).payload,
    );
  }
  await page.goto("/");
  await cacheGame(page, {
    projectId: testProjectId("world-map-perf"),
    title: "Map perf fixture",
    provider: "stub",
    model: "stub",
    imported: true,
    roomGeneration: false,
    files: Object.fromEntries(game.files),
    words: [],
  });
  await page.reload();
  await page.getByTestId("btn-resume-cached").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(0);

  const timed = async (fn: () => Promise<unknown>): Promise<number> => {
    const t0 = Date.now();
    await fn();
    return Date.now() - t0;
  };
  await enterCreateMode(page);
  const openMap = async () => {
    await openWorldMap(page);
    await expect(page.locator(".map-node").nth(200)).toBeAttached({ timeout: DEADLINES.analysis });
  };

  const coldMs = await timed(openMap);
  const coldRenders = await renders();
  await page.getByRole("button", { name: "Close World map" }).click();
  await expect(page.getByTestId("map-tab")).toBeHidden();
  const warmMs = await timed(openMap);
  expect(await renders(), "warm map reuses every prepared picture").toBe(coldRenders);
  const selectMs = await timed(async () => {
    await page.getByTestId("map-node-140").click();
    await expect(page.getByTestId("map-detail")).toHaveAttribute("data-room", "140");
  });

  const info = test.info();
  for (const [name, ms] of [
    ["cold open", coldMs],
    ["warm open", warmMs],
    ["select feedback", selectMs],
  ] as const) {
    info.annotations.push({ type: `map ${name} (ms, 256 rooms, chromium)`, description: `${ms}` });
  }
  expect(coldRenders).toBe(0);
  expect(await renders()).toBe(coldRenders);
  await recordPerformance("world-map-dense", { coldMs, warmMs, selectMs });
  await page.screenshot({ path: test.info().outputPath("world-map-dense-256.png") });
});

test("a pictured map past the old static cache stays responsive", async ({ page }) => {
  const renders = await countWork(
    page,
    /\/src\/world\/useRoomMap\.ts(?:\?|$)/,
    "renderPicture(payload, surface, { profile });",
    "map-picture-render",
  );
  // 140 rooms each drawing their own picture — past the old 128-entry static
  // cache, where read-time renders thrashed the version counter and the map
  // did not display within five seconds.
  const ROOMS = 140;
  const game = createContainer();
  const pic = Uint8Array.of(0xf0, 3, 0xf8, 0, 0, 0xff);
  game.putResource(
    "logic",
    0,
    assembleLogic("if(!isset(f200)){set(f200);accept.input();new.room(1);}return;", {
      dictionary: new Map(),
    }).payload,
  );
  for (let i = 1; i <= ROOMS; i++) {
    game.putResource("picture", i, pic);
    game.putResource(
      "logic",
      i,
      // v0 is selfRoom: room i draws picture i. The literal new.room behind a
      // never-set flag gives the scan a static edge without the room bouncing.
      assembleLogic(
        `load.pic(v0);draw.pic(v0);if(isset(f199)){new.room(${(i % ROOMS) + 1});}return;`,
        { dictionary: new Map() },
      ).payload,
    );
  }
  await page.goto("/");
  await cacheGame(page, {
    projectId: testProjectId("world-map-pictured"),
    title: "Pictured map fixture",
    provider: "stub",
    model: "stub",
    imported: true,
    roomGeneration: false,
    files: Object.fromEntries(game.files),
    words: [],
  });
  await page.reload();
  await page.getByTestId("btn-resume-cached").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);

  const timed = async (fn: () => Promise<unknown>): Promise<number> => {
    const t0 = Date.now();
    await fn();
    return Date.now() - t0;
  };
  const thumbs = page.locator(".map-node .node-thumb");
  await enterCreateMode(page);
  const openMap = async () => {
    await openWorldMap(page);
    await expect(thumbs).toHaveCount(ROOMS, { timeout: DEADLINES.analysis });
  };

  const coldMs = await timed(openMap);
  const coldRenders = await renders();
  await page.getByRole("button", { name: "Close World map" }).click();
  await expect(page.getByTestId("map-tab")).toBeHidden();
  const warmMs = await timed(openMap);
  expect(await renders(), "warm map reuses every prepared picture").toBe(coldRenders);

  const info = test.info();
  for (const [name, ms] of [
    ["cold open", coldMs],
    ["warm open", warmMs],
  ] as const) {
    info.annotations.push({
      type: `map ${name} (ms, ${ROOMS} pictured rooms, chromium)`,
      description: `${ms}`,
    });
  }
  expect(coldRenders).toBeGreaterThan(0);
  expect(coldRenders).toBeLessThanOrEqual(ROOMS);
  expect(await renders()).toBe(coldRenders);
  await recordPerformance("world-map-pictured", { coldMs, warmMs });
  await page.screenshot({ path: test.info().outputPath("world-map-pictured-140.png") });
});
