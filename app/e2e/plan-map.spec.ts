import { expect, test } from "./test.ts";
import type { Page } from "@playwright/test";
import {
  configureAi,
  enterCreateMode,
  enterPlayMode,
  isolateStorage,
  agentActivity,
  openCreateAdventure,
  openDeveloperActivity,
  screenText,
  textHook,
  waitForRoom,
  openWorldRoom,
  workspaceSaved,
} from "./engineProbe.ts";
import { open } from "./pictureWorkspaceShared.ts";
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

async function openMap(page: Page): Promise<void> {
  // The plan surface is the creator entry — "Discovered" is the player's
  // view and shows no plan.
  await enterPlayMode(page);
  await page.getByTestId("btn-world-map").click();
  await expect(page.getByTestId("world-map")).toBeVisible();
  await page.getByTestId("btn-world-plan").click();
  await expect(page.getByTestId("world-map")).toBeVisible();
  await expect.poll(async () => (await textHook(page)).paused).toBe(true);
  const allRooms = page.getByTestId("world-map").getByTestId("world-all-rooms");
  if (await allRooms.isVisible()) await allRooms.click();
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
  await page.evaluate(async () => {
    const session = (window as unknown as ProjectWindow).__AGI_PROJECT__.getSession();
    const base = session.model.capture();
    const plan = JSON.parse(String(base.read("world")!.content));
    plan.rooms["9"] = { title: "Attic", description: "", exits: {} };
    await session.submit({
      proposal: session.model.propose(base, "Attic", [
        { key: "world", content: JSON.stringify(plan) },
      ]),
      label: "Attic",
      origin: "agent",
      author: "agent",
    });
  });

  await page.getByTestId("btn-world-map").click();
  const allRooms = page.getByTestId("world-map").getByTestId("world-all-rooms");
  if (await allRooms.isVisible()) await allRooms.click();
  await openWorldRoom(page.getByTestId("world-map"), 9);
  await expect(page.getByTestId("plan-room-title")).toHaveValue("Attic");
  await openWorldRoom(page.getByTestId("world-map"), 2);
  const brief = page.getByTestId("plan-room-brief");
  await brief.fill("A gallery full of paintings");
  await brief.press("Tab");
  await expect.poll(world).toContain("gallery full of paintings");
  expect(await world()).toContain("Practice");
  expect(await world()).toContain("Attic");
  await expect(page.getByTestId("map-plan-unsaved")).toBeHidden();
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
  await openMap(page);
  await expect(page.getByTestId("world-map").getByTestId("map-node-1")).toBeVisible();
  await expect(page.getByTestId("world-map").getByTestId("map-node-2")).toContainText("The Hall");
  await expect(page.getByTestId("world-map").getByTestId("map-node-3")).toContainText("The Vault");
  await openWorldRoom(page.getByTestId("world-map"), 2);
  await expect(page.getByTestId("map-detail")).toContainText("planned");
  await page.screenshot({ path: test.info().outputPath("plan-map-created.png") });
});

test("Attach reference art opens the upload over the open world plan", async ({ page }) => {
  await createAdventure(page);
  await openMap(page);
  await openWorldRoom(page.getByTestId("world-map"), 1);

  // The map is a native modal on the top layer; a plain positioned overlay
  // would land behind it. The upload must be a top-layer dialog itself.
  await page.getByTestId("map-attach-reference").click();
  const upload = page.getByTestId("reference-upload");
  await expect(upload).toBeVisible();
  await expect(page.getByTestId("world-map")).toBeVisible();
  expect(await upload.evaluate((element) => element.matches(":modal"))).toBe(true);
  // Its first control holds focus while the map stays open beneath.
  const uploadClose = upload.getByRole("button", { name: "Close", exact: true });
  await expect(uploadClose).toBeFocused();

  await uploadClose.click();
  await expect(upload).toBeHidden();
  await expect(page.getByTestId("world-map")).toBeVisible();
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
  await page.getByTestId("btn-world-map").click();
  const map = page.getByTestId("world-map");
  await expect(map).toBeVisible();
  // The plan entry is the in-dialog switch — the player menu carries no
  // creator surface.
  await expect(page.getByTestId("btn-world-plan")).toBeVisible();
  await expect(map.getByRole("heading", { name: "Map" })).toBeVisible();
  await expect(page.getByTestId("btn-world-discovered")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("world-map").getByTestId("map-node-1")).toBeVisible();
  await expect(page.getByTestId("world-map").getByTestId("map-node-2")).toHaveCount(0);
  await expect(page.getByTestId("world-map").getByTestId("map-node-3")).toHaveCount(0);
  await expect(map).not.toContainText("planned");
  await expect(map).not.toContainText("in code");
  await expect(page.getByTestId("map-add-room")).toHaveCount(0);
  // Even the visited room's detail carries no plan editor.
  await openWorldRoom(page.getByTestId("world-map"), 1);
  await expect(page.getByTestId("plan-room-title")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("world-map-player.png") });
  await page.getByTestId("map-close").click();

  // The creator entry on the same session shows the full plan.
  await enterPlayMode(page);
  await page.getByTestId("btn-world-map").click();
  await expect(page.getByTestId("world-map")).toBeVisible();
  await page.getByTestId("btn-world-plan").click();
  await expect(map).toBeVisible();
  await expect(page.getByTestId("btn-world-plan")).toHaveText("Plan");
  await expect(page.getByTestId("btn-world-plan")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("world-map").getByTestId("map-node-2")).toContainText("The Hall");
  await expect(page.getByTestId("world-map").getByTestId("map-node-3")).toContainText("The Vault");
  // The room picked earlier still shows; its list, with Add a room, is one step back.
  await expect(map.getByTestId("map-detail")).toHaveAttribute("data-room", "1");
  await map.getByTestId("world-all-rooms").click();
  await expect(page.getByTestId("map-add-room")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("world-map-creator.png") });
});

test("editing a planned node and walking into it builds the edited version", async ({ page }) => {
  await createAdventure(page);

  // Rename the planned east neighbor and give it a brief — the edits commit
  // against the live world while the game is paused under the map.
  await openMap(page);
  await openWorldRoom(page.getByTestId("world-map"), 2);
  const title = page.getByTestId("plan-room-title");
  await expect(title).toHaveValue("The Hall");
  await title.fill("The Gallery");
  await title.press("Tab");
  const brief = page.getByTestId("plan-room-brief");
  await brief.fill("A long gallery of portraits.");
  await brief.press("Tab");
  await expect(page.getByTestId("world-map").getByTestId("map-node-2")).toHaveAccessibleName(
    "The Gallery (Room 2)",
  );
  await page.getByTestId("map-close").click();
  await expect.poll(async () => (await textHook(page)).paused).toBe(false);

  // Walk east into the unbuilt room: the just-in-time room turn authors it.
  await say(page, "east");
  await expect.poll(() => agentActivity(page), { timeout: 30_000 }).toContain("authored room 2");
  await expect.poll(async () => (await textHook(page)).room, { timeout: 30_000 }).toBe(2);

  // World state kept the edits: the built node's plan entry still reads The
  // Gallery and its planned exits are the ones the player saw on the map.
  await openMap(page);
  await openWorldRoom(page.getByTestId("world-map"), 2);
  await expect(page.getByTestId("plan-room-title")).toHaveValue("The Gallery");
  await expect(page.getByTestId("plan-room-brief")).toHaveValue("A long gallery of portraits.");
  await expect(page.getByTestId("map-detail")).toContainText("west");
  await expect(page.getByTestId("map-detail")).toContainText("north");
});

test("a refused plan write flags unsaved, retains the edit, and Retry lands it", async ({
  page,
}) => {
  // Refuse project-store writes while armed — the flag is a page global, so
  // arming and disarming it needs no app hooks.
  await page.addInitScript(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore["put"]>
    ) {
      const w = window as Window & { __agiFailSaves?: boolean };
      if (w.__agiFailSaves && this.name === "projects")
        throw new DOMException("quota", "QuotaExceededError");
      return put.apply(this, args);
    };
  });
  await createAdventure(page);
  await openMap(page);
  await openWorldRoom(page.getByTestId("world-map"), 2);
  const title = page.getByTestId("plan-room-title");
  await expect(title).toHaveValue("The Hall");

  // Storage refuses the write: the edit stays in memory, flagged visibly.
  await page.evaluate(() => {
    (window as Window & { __agiFailSaves?: boolean }).__agiFailSaves = true;
  });
  await title.fill("The Gallery");
  await title.press("Tab");
  const flag = page.getByTestId("map-plan-unsaved");
  await expect(flag).toContainText("could not be saved");
  await expect(title).toHaveValue("The Gallery");

  // Close and reopen: the in-memory edit and its flag are still there.
  await page.getByTestId("map-close").click();
  await expect(page.getByTestId("world-map")).toBeHidden();
  await openMap(page);
  await openWorldRoom(page.getByTestId("world-map"), 2);
  await expect(page.getByTestId("plan-room-title")).toHaveValue("The Gallery");
  await expect(flag).toBeVisible();

  // Retry with healthy storage writes the exact in-memory revision.
  await page.evaluate(() => {
    (window as Window & { __agiFailSaves?: boolean }).__agiFailSaves = false;
  });
  await page.getByTestId("map-plan-retry").click();
  await expect(flag).toBeHidden();
  const stored = await page.evaluate(async () => {
    const { listCachedGames, loadAuthoredGame } = await import("/src/project/gameStorage.ts");
    const id = listCachedGames()[0]!.projectId;
    const data = await loadAuthoredGame(id);
    const authoring = data?.authoringState?.["authoring"] as
      { world?: { rooms?: Record<string, { title?: string }> } } | undefined;
    return authoring?.world?.rooms?.["2"]?.title ?? null;
  });
  expect(stored).toBe("The Gallery");

  // Across a reload the durable revision is what the session reopens with.
  await page.getByTestId("map-close").click();
  await page.reload();
  await expect(page.getByTestId("input-line")).toBeVisible({ timeout: 30_000 });
  await openMap(page);
  await openWorldRoom(page.getByTestId("world-map"), 2);
  await expect(page.getByTestId("plan-room-title")).toHaveValue("The Gallery");
});

test("the plan surface stays usable on a phone and under reduced motion", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await createAdventure(page);
  await openMap(page);

  // The room list leads on a small screen; the plan editor is reachable.
  await expect(page.getByTestId("map-room-list")).toBeVisible();
  await openWorldRoom(page.getByTestId("world-map"), 2);
  await expect(page.getByTestId("plan-room-title")).toHaveValue("The Hall");

  // Nothing animates under reduced motion.
  const animating = await page
    .getByTestId("world-map")
    .evaluate((el) =>
      Array.from(el.querySelectorAll("*")).some(
        (n) => getComputedStyle(n).animationName !== "none",
      ),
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

  await openMap(page);

  // Room 2 is in the plan but not yet authored: it offers "Build this room".
  await openWorldRoom(page.getByTestId("world-map"), 2);
  const detail = page.getByTestId("map-detail");
  await expect(detail).toContainText("planned");
  await page.getByTestId("map-build-room").click();
  await expect.poll(() => agentActivity(page), { timeout: 30_000 }).toContain("authored room 2");
  // The map stayed open on the paused game and the node is now authored.
  await expect(page.getByTestId("world-map")).toBeVisible();
  await expect(page.getByTestId("map-detail")).toContainText("logic");

  // Closing the map resumes play; walking east enters the authored room —
  // it exists, so no second authoring turn fires.
  await page.getByTestId("map-close").click();
  await expect(page.getByTestId("world-map")).toBeHidden();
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
  await enterCreateMode(page);
  await openMap(page);
  await openWorldRoom(page.getByTestId("world-map"), 3);
  await expect(page.getByTestId("map-detail")).toContainText("planned");
  await page.getByTestId("map-build-room").click();
  await expect.poll(() => agentActivity(page), { timeout: 30_000 }).toContain("authored room 3");
  await expect
    .poll(() => agentActivity(page), { timeout: 15_000 })
    .toContain("'north' now reaches room 3");
  await page.getByTestId("map-close").click();
  await expect.poll(async () => (await textHook(page)).paused).toBe(false);

  // Ordinary input now crosses it — no teleport, no host-side rule.
  await say(page, "north");
  await expect.poll(async () => (await textHook(page)).room, { timeout: 20_000 }).toBe(3);

  // The return route the stub authored still works.
  await say(page, "west");
  await expect.poll(async () => (await textHook(page)).room, { timeout: 20_000 }).toBe(2);
});

// A build started from Create keeps the Agent open into Play, where the open
// Agent holds the game. When the build finishes and closes the Agent, Play
// runs again: the Agent's own hold goes with it.
test("a map build that finishes after Play opens closes the Agent and lets Play run", async ({
  page,
}) => {
  await page.goto("/");
  await openDeveloperActivity(page);
  await page.getByTestId("boot-agent").click();
  await expect(page.getByTestId("input-line")).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => agentActivity(page), { timeout: 30_000 }).toContain("assembled room 1");
  await waitForRoom(page, 1, { coldBoot: true });
  await enterCreateMode(page);
  await page.getByTestId("btn-world-map").click();
  await page.getByTestId("btn-world-plan").click();
  const allRooms = page.getByTestId("world-map").getByTestId("world-all-rooms");
  if (await allRooms.isVisible()) await allRooms.click();
  await openWorldRoom(page.getByTestId("world-map"), 2);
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
  await page.getByTestId("map-close").click();
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__AGI_STATE__?.powerUp.open)).toBe(true);
  await expect.poll(async () => (await textHook(page)).paused).toBe(true);
  await page.evaluate(() => (window as unknown as { releaseState(): void }).releaseState());
  await expect.poll(() => agentActivity(page), { timeout: 30_000 }).toContain("authored room 2");
  await expect.poll(() => page.evaluate(() => window.__AGI_STATE__?.powerUp.open)).toBe(false);
  await expect.poll(async () => (await textHook(page)).paused).toBe(false);
});
