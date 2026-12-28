import { expect, test } from "./test.ts";
import type { Locator, Page } from "@playwright/test";
import {
  configureAi,
  enterCreateMode,
  enterPlayMode,
  isolateStorage,
  agentActivity,
  openCreateAdventure,
  openDeveloperActivity,
  openWorldMap,
  playFromCreate,
  screenText,
  textHook,
  waitForRoom,
  openWorldRoom,
  workspaceSaved,
} from "./engineProbe.ts";
import { open } from "./pictureWorkspaceShared.ts";
import { refuseSaves } from "./roomGenerationShared.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";

interface ProjectWindow {
  __AGI_PROJECT__: { getSession(): ProjectSession };
}

/**
 * The map as a plan surface under one-flow genesis: the agent records the
 * world through update_plan and builds the opening room in the same turn,
 * the map shows the plan on the running game and stays editable, and a
 * planned room builds just-in-time — by walking into it or from "Build this
 * room". No fixture needed — every byte here is generated.
 */

test.beforeEach(async ({ page }) => {
  await isolateStorage(page);
});

/** Create an adventure through the same controls a player uses. */
async function createAdventure(page: Page): Promise<void> {
  await page.goto("/");
  await configureAi(page, { provider: "stub" });
  await openCreateAdventure(page);
  await page.getByTestId("template-custom").click();
  await page.getByTestId("custom-adventure-input").fill("A small stub adventure.");
  await page.getByTestId("boot-game").click();
  await expect(page.getByTestId("input-line")).toBeVisible({ timeout: 30_000 });
  await waitForRoom(page, 1, { coldBoot: true });
}

/** The map with the plan, which only Create has. */
async function openMap(page: Page): Promise<Locator> {
  await enterCreateMode(page);
  return openWorldMap(page);
}

/** The plan as the open project has it. */
const plannedRooms = (page: Page) =>
  page.evaluate(() => {
    const { model } = (window as unknown as ProjectWindow).__AGI_PROJECT__.getSession();
    return JSON.parse(String(model.capture().read("world")!.content)).rooms as Record<
      string,
      { title: string; description: string; exits: Record<string, number> }
    >;
  });

/** Change the project beside the map, as the Agent or a form does. */
async function submitBeside(page: Page, rooms: object, parts: [string, string][] = []) {
  await page.evaluate(
    async ({ rooms, parts }) => {
      const session = (window as unknown as ProjectWindow).__AGI_PROJECT__.getSession();
      const base = session.model.capture();
      const plan = JSON.parse(String(base.read("world")!.content));
      Object.assign(plan.rooms, rooms);
      const result = await session.submit({
        proposal: session.model.propose(base, "Beside the map", [
          ...parts.map(([key, content]) => ({ key, content })),
          { key: "world", content: JSON.stringify(plan) },
        ]),
        label: "Beside the map",
        origin: "agent",
        author: "agent",
      });
      if (result.status !== "committed") throw new Error(JSON.stringify(result));
    },
    { rooms, parts },
  );
}

/**
 * Type a parser command once the game is idle enough to hear it. A reply
 * can surface a pass or two late — an entry print after new.room, the
 * parser's refusal after an unmatched line — and a window that opens while
 * a line is being typed spends the keystrokes on itself (the submitted line
 * then sits in the worker's input queue behind the parked pass), so a lone
 * `modal` check before typing races it. A parked window also freezes the
 * interpreter's cycle counter, so require it to keep ticking for a few
 * samples with no window open; every window that does surface gets an
 * Enter and the count restarts.
 */
async function say(page: Page, text: string): Promise<void> {
  const input = page.getByTestId("input-line");
  await input.focus();
  let lastCycle = -1;
  let quietTicks = 0;
  await expect
    .poll(
      async () => {
        const hook = await textHook(page);
        if (hook.paused) return "paused";
        if (hook.modal !== null) {
          await page.keyboard.press("Enter");
          lastCycle = -1;
          quietTicks = 0;
          return "modal";
        }
        if (hook.cycle !== lastCycle) {
          lastCycle = hook.cycle;
          quietTicks += 1;
        }
        return quietTicks >= 3 ? "ready" : "ticking";
      },
      { timeout: 30_000, intervals: [100] },
    )
    .toBe("ready");
  await input.fill(text);
  await input.press("Enter");
}

test("a plan edit on the map keeps a Launch and shows a room added elsewhere", async ({ page }) => {
  await createAdventure(page);
  await enterCreateMode(page);
  await open(page, "part-room:1:logic");
  await page.getByTestId("workspace-update-menu").click();
  await page.getByRole("menuitem", { name: "New launch…" }).click();
  const name = page.getByTestId("launch-name-input");
  await name.fill("Practice");
  await name.press("Tab");
  await workspaceSaved(page);
  const world = () =>
    page.evaluate(() => {
      const { model } = (window as unknown as ProjectWindow).__AGI_PROJECT__.getSession();
      return String(model.capture().read("world")!.content);
    });
  await expect.poll(world).toContain("Practice");
  // A room that comes into the plan without the map, as from the Agent.
  await submitBeside(page, { 9: { title: "Attic", description: "", exits: {} } });

  const map = await openWorldMap(page);
  await openWorldRoom(map, 9);
  await expect(page.getByTestId("plan-room-title")).toHaveValue("Attic");
  await openWorldRoom(map, 2);
  const brief = page.getByTestId("plan-room-brief");
  await brief.fill("A gallery full of paintings");
  await brief.press("Tab");
  await expect.poll(world).toContain("gallery full of paintings");
  expect(await world()).toContain("Practice");
  expect(await world()).toContain("Attic");
});

test("a text that changed while it was typed stays in its field, and the creator chooses", async ({
  page,
}) => {
  await createAdventure(page);
  await openWorldRoom(await openMap(page), 2);
  const title = page.getByTestId("plan-room-title");
  await title.fill("The Gallery");
  const { exits } = (await plannedRooms(page))["2"]!;
  await submitBeside(page, { 2: { title: "The Library", description: "", exits } });
  await expect(title).toHaveValue("The Gallery");
  await title.press("Tab");
  const clash = page.getByTestId("plan-title-conflict");
  await expect(clash).toContainText("The plan now says “The Library”.");
  await expect(title).toHaveValue("The Gallery");
  expect((await plannedRooms(page))["2"]!.title).toBe("The Library");
  await page.screenshot({ path: test.info().outputPath("plan-clash.png") });
  await page.getByTestId("plan-title-keep").click();
  await expect(clash).toHaveCount(0);
  await expect.poll(async () => (await plannedRooms(page))["2"]!.title).toBe("The Gallery");
  // One step in the project like any other change.
  await page.getByTestId("workspace-undo").click();
  await expect.poll(async () => (await plannedRooms(page))["2"]!.title).toBe("The Library");
});

test("a fresh create yields a playable room 1 and the planned map in one turn", async ({
  page,
}) => {
  await createAdventure(page);

  // One flow, one turn: the agent log records a single Genesis request —
  // the world plan and the opening room landed together.
  await expect.poll(() => agentActivity(page), { timeout: 30_000 }).toContain("Starting Genesis");
  await expect
    .poll(() => agentActivity(page), { timeout: 30_000 })
    .toContain("planned a three-room world");
  const genesisRuns = (await agentActivity(page)).split("Starting Genesis").length - 1;
  expect(genesisRuns).toBe(1);

  // The map shows the plan over the running game: room 1 is authored and
  // visited, rooms 2 and 3 are planned nodes the player can already edit.
  const map = await openMap(page);
  await expect(map.getByTestId("map-node-1")).toBeVisible();
  await expect(map.getByTestId("map-node-2")).toContainText("The Hall");
  await expect(map.getByTestId("map-node-3")).toContainText("The Vault");
  const card = await openWorldRoom(map, 2);
  await expect(map.getByTestId("map-node-2")).toContainText("Planned");
  await expect(card.getByTestId("map-build-room")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("plan-map-created.png") });
});

test("Attach reference art opens the upload for the selected room", async ({ page }) => {
  await createAdventure(page);
  const map = await openMap(page);
  const card = await openWorldRoom(map, 2);
  await card.getByRole("button", { name: "Room actions" }).click();
  await page.getByTestId("map-attach-reference").click();
  const upload = page.getByTestId("reference-upload");
  await expect(upload).toBeVisible();
  const uploadClose = upload.getByRole("button", { name: "Close", exact: true });
  await expect(uploadClose).toBeFocused();
  await uploadClose.click();
  await expect(upload).toBeHidden();
  await expect(card).toHaveAttribute("data-room", "2");
});

test("the player's world map shows walked rooms only — no plan, no controls", async ({ page }) => {
  await createAdventure(page);
  await expect
    .poll(() => agentActivity(page), { timeout: 30_000 })
    .toContain("planned a three-room world");

  // The player entry is the discovered view: room 1 was walked; rooms 2 and
  // 3 exist only in the creator's plan and must not appear — nor may any
  // plan affordance.
  await enterPlayMode(page);
  const found = await openWorldMap(page);
  await expect(found.getByRole("heading", { name: "World map" })).toBeVisible();
  await expect(found.getByTestId("map-node-1")).toBeVisible();
  await expect(found.getByTestId("map-node-2")).toHaveCount(0);
  await expect(found.getByTestId("map-node-3")).toHaveCount(0);
  await expect(found).not.toContainText("Planned");
  await expect(found.getByTestId("map-add-room")).toHaveCount(0);
  // Even the visited room's card has nothing of the plan.
  await openWorldRoom(found, 1);
  await expect(found.getByTestId("plan-room-title")).toHaveCount(0);
  await expect(found.getByTestId("map-exit")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("world-map-player.png") });
  await found.getByTestId("map-close").click();

  // The same game in Create shows the full plan.
  const map = await openMap(page);
  await expect(map.getByTestId("map-node-2")).toContainText("The Hall");
  await expect(map.getByTestId("map-node-3")).toContainText("The Vault");
  await expect(map.getByTestId("map-add-room")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("world-map-creator.png") });
});

test("editing a planned node and walking into it builds the edited version", async ({ page }) => {
  await createAdventure(page);

  // Rename the planned east neighbor and give it a brief — the edits commit
  // against the live world while the game runs beside the map.
  const map = await openMap(page);
  await openWorldRoom(map, 2);
  const title = page.getByTestId("plan-room-title");
  await expect(title).toHaveValue("The Hall");
  await title.fill("The Gallery");
  await title.press("Tab");
  const brief = page.getByTestId("plan-room-brief");
  await brief.fill("A long gallery of portraits.");
  await brief.press("Tab");
  await expect(map.getByTestId("map-node-2")).toHaveAccessibleName("The Gallery (Room 2)");

  // Walk east into the unbuilt room: the just-in-time room turn authors it.
  await playFromCreate(page);
  await say(page, "east");
  await expect.poll(() => agentActivity(page), { timeout: 30_000 }).toContain("authored room 2");
  await expect.poll(async () => (await textHook(page)).room, { timeout: 30_000 }).toBe(2);

  // The plan kept the edits, and the exits that the player saw on the map.
  expect((await plannedRooms(page))["2"]).toMatchObject({
    title: "The Gallery",
    description: "A long gallery of portraits.",
    exits: { west: 1, north: 3 },
  });
  await openMap(page);
  await expect(map.getByTestId("map-node-2")).toHaveAccessibleName("The Gallery (Room 2)");
});

test("a plan edit that the browser cannot save stays, and the project's own Retry saves it", async ({
  page,
}) => {
  await createAdventure(page);
  await enterCreateMode(page);
  await workspaceSaved(page);
  const storage = await refuseSaves(page);
  await openWorldRoom(await openMap(page), 2);
  const title = page.getByTestId("plan-room-title");
  await title.fill("The Gallery");
  await title.press("Tab");
  await expect.poll(storage.refused).toBeGreaterThan(0);
  await expect(title).toHaveValue("The Gallery");
  await expect(page.getByTestId("map-plan-error")).toHaveCount(0);
  const saved = page.getByTestId("workspace-saved");
  await expect(saved).toHaveText("Could not save. Retry");
  await page.screenshot({ path: test.info().outputPath("plan-not-saved.png") });
  await storage.makeSpace();
  await saved.click();
  await workspaceSaved(page);

  await page.reload();
  await expect(page.getByTestId("input-line")).toBeVisible({ timeout: 30_000 });
  await openWorldRoom(await openMap(page), 2);
  await expect(title).toHaveValue("The Gallery");
});

test("a plan edit is saved while the game stands on a message", async ({ page }) => {
  await createAdventure(page);
  await enterCreateMode(page);
  await say(page, "dance");
  await expect.poll(async () => (await textHook(page)).modal).toBe("print");
  const map = await openMap(page);
  await map.getByTestId("map-add-room").click();
  await expect(map.getByTestId("map-detail")).toHaveAttribute("data-room", "4");
  // The new room waits for its name.
  await expect(page.getByTestId("plan-room-title")).toBeFocused();
  await page.keyboard.type("The Cellar");
  await page.keyboard.press("Tab");
  await expect.poll(async () => (await plannedRooms(page))["4"]?.title).toBe("The Cellar");
  await workspaceSaved(page);
  expect((await textHook(page)).modal).toBe("print");
});

test("the plan surface stays usable on a phone and under reduced motion", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await createAdventure(page);
  const map = await openMap(page);
  await openWorldRoom(map, 2);
  await expect(page.getByTestId("plan-room-title")).toHaveValue("The Hall");

  // Nothing animates under reduced motion.
  const animating = await map.evaluate((el) =>
    Array.from(el.querySelectorAll("*")).some((n) => getComputedStyle(n).animationName !== "none"),
  );
  expect(animating).toBe(false);
  await page.screenshot({ path: test.info().outputPath("plan-map-phone.png") });
});

test("a running authored game extends from a planned map node", async ({ page }) => {
  // The direct create path plans in the same turn it builds, so the live
  // session's world holds rooms the stub has not authored yet.
  await page.goto("/");
  await openDeveloperActivity(page);
  await page.getByTestId("boot-agent").click();
  await expect(page.getByTestId("input-line")).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => agentActivity(page), { timeout: 30_000 }).toContain("assembled room 1");
  await waitForRoom(page, 1, { coldBoot: true });
  await enterCreateMode(page);

  // Room 2 is in the plan but not yet authored: it offers "Build this room".
  const map = await openMap(page);
  const card = await openWorldRoom(map, 2);
  await card.getByTestId("map-build-room").click();
  await expect.poll(() => agentActivity(page), { timeout: 30_000 }).toContain("authored room 2");
  // The map stays, and the same card now opens what was built.
  await expect(card.getByTestId("map-open-logic")).toBeVisible();
  await expect(card).toHaveAttribute("data-room", "2");

  // Walking east enters the authored room: it exists, so no second authoring turn fires.
  await expect.poll(async () => (await textHook(page)).paused).toBe(false);
  await say(page, "east");
  await expect.poll(async () => (await textHook(page)).room, { timeout: 20_000 }).toBe(2);
});

test("a planned exit the source room lacks becomes a real route when built", async ({ page }) => {
  // Room 2's plan edge names north→3; room 2's authored logic has no north
  // route. Building room 3 from the map must rewrite room 2 in the same turn.
  await page.goto("/");
  await openDeveloperActivity(page);
  await page.getByTestId("boot-agent").click();
  await expect(page.getByTestId("input-line")).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => agentActivity(page), { timeout: 30_000 }).toContain("assembled room 1");
  await waitForRoom(page, 1, { coldBoot: true });

  // Walk east: room 2 authors just-in-time.
  await say(page, "east");
  await expect.poll(async () => (await textHook(page)).room, { timeout: 30_000 }).toBe(2);

  // North is plan intent only — the compiled logic has no such route, and
  // the parser's refusal window is the proof the command was heard.
  await say(page, "north");
  await expect.poll(async () => (await textHook(page)).modal).toBe("print");
  expect(await screenText(page)).toContain("Try LOOK, EAST or WEST.");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await textHook(page)).modal).toBe(null);
  await expect.poll(async () => (await textHook(page)).room).toBe(2);

  // Building the planned node rewrites room 2's logic in the same commit.
  await openWorldRoom(await openMap(page), 3);
  await page.getByTestId("map-build-room").click();
  await expect.poll(() => agentActivity(page), { timeout: 30_000 }).toContain("authored room 3");
  await expect
    .poll(() => agentActivity(page), { timeout: 15_000 })
    .toContain("'north' now reaches room 3");
  await expect.poll(async () => (await textHook(page)).paused).toBe(false);

  // Ordinary input now crosses it — no teleport, no host-side rule.
  await say(page, "north");
  await expect.poll(async () => (await textHook(page)).room, { timeout: 20_000 }).toBe(3);

  // The return route the stub authored still works.
  await say(page, "west");
  await expect.poll(async () => (await textHook(page)).room, { timeout: 20_000 }).toBe(2);
});

test("a room of a town that is planned further than it is built can be built", async ({ page }) => {
  await createAdventure(page);
  await expect
    .poll(() => agentActivity(page), { timeout: 30_000 })
    .toContain("planned a three-room world");
  await enterCreateMode(page);
  await workspaceSaved(page);
  // Rooms 1 and 2 stand; every other exit leads to a room that waits on the map.
  const exits: Record<string, Record<string, number>> = {
    1: { north: 2, south: 3, west: 5 },
    2: { south: 1, up: 4 },
    3: { north: 1, cave: 6 },
    4: { down: 2 },
    5: { east: 1 },
    6: {},
  };
  const room = (door: string) =>
    `if (isset(f5)) { load.pic(v0); draw.pic(v0); show.pic(); accept.input(); } ${door} return;`;
  await submitBeside(
    page,
    Object.fromEntries(
      Object.entries(exits).map(([id, to]) => [
        id,
        { title: `Place ${id}`, description: "", exits: to },
      ]),
    ),
    [
      ["logic:1", room('if (said("north")) { new.room(2); }')],
      ["logic:2", room('if (said("south")) { new.room(1); }')],
      ["picture:1", "vis 1\nfill 5,5\nend\n"],
      ["picture:2", "vis 2\nfill 5,5\nend\n"],
    ],
  );
  await workspaceSaved(page);
  const map = await openMap(page);
  await openWorldRoom(map, 3);
  await map.getByTestId("map-build-room").click();
  await expect.poll(() => agentActivity(page), { timeout: 30_000 }).toContain("authored room 3");
  await expect(map.getByTestId("map-build-room")).toHaveCount(0);
  await expect(map.getByTestId("map-plan-error")).toHaveCount(0);
  await expect(page.getByTestId("part-room:3:logic")).toBeVisible();
  await workspaceSaved(page);
});

// The game stands still while a room is built, also in Play, which runs again when the room is in.
test("a map build that finishes after Play opens lets Play run", async ({ page }) => {
  await page.goto("/");
  await openDeveloperActivity(page);
  await page.getByTestId("boot-agent").click();
  await expect(page.getByTestId("input-line")).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => agentActivity(page), { timeout: 30_000 }).toContain("assembled room 1");
  await waitForRoom(page, 1, { coldBoot: true });
  await openWorldRoom(await openMap(page), 2);
  // The build's first question to the game waits until the test lets it go.
  await page.evaluate(() => {
    const worker = (
      window as unknown as { __AGI_PROJECT__: { getWorker(): Worker } }
    ).__AGI_PROJECT__.getWorker();
    const post = worker.postMessage.bind(worker);
    const held: unknown[] = [];
    worker.postMessage = ((message: { type?: string }, transfer?: Transferable[]) => {
      if (message?.type === "state" && held !== null) {
        held.push(message);
        return;
      }
      post(message, transfer ?? []);
    }) as Worker["postMessage"];
    Object.assign(window, {
      stateHeld: () => held.length > 0,
      releaseState: () => {
        worker.postMessage = post;
        for (const message of held.splice(0)) post(message);
      },
    });
  });
  await page.getByTestId("map-build-room").click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { stateHeld(): boolean }).stateHeld()))
    .toBe(true);
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await expect.poll(async () => (await textHook(page)).paused).toBe(true);
  await page.evaluate(() => (window as unknown as { releaseState(): void }).releaseState());
  await expect.poll(() => agentActivity(page), { timeout: 30_000 }).toContain("authored room 2");
  await expect(page.getByTestId("agent-drawer")).toBeHidden();
  await expect.poll(async () => (await textHook(page)).paused).toBe(false);
});
