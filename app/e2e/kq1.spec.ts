import {
  agentAsksFirst,
  gameHint,
  openGameOptions,
  enterCreateMode,
  waitForRoom,
} from "./engineProbe.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { fixtureSkip, KNOWN_GAME_HASH } from "../../test/fixtures.ts";
import { readFile } from "node:fs/promises";
import { providerReply } from "../../test/provider-stream.ts";
import { readGameZip } from "../src/archive/gameZip.ts";
import { openContainer } from "../../src/container/container.ts";
import { disassembleLogic } from "../../src/logic/disassembler.ts";
import { expect, test } from "./test.ts";
import type { Page } from "@playwright/test";
import {
  canvasColors,
  canvasHash,
  configureAi,
  isolateStorage,
  agentActivity,
  downloadFromSettings,
  openCreateAdventure,
  openGameControls,
  openGameDownload,
  observe,
  probe,
  progressStorageKey,
  screenText,
  settled,
  storedAutosave,
  textHook,
  waitForAutosaveAfter,
  waitForCycles,
  workspaceSaved,
} from "./engineProbe.ts";

/**
 * Proof runs against the REAL app in REAL Chrome (per the project method:
 * interface changes are proven by scripted browser runs, not unit tests).
 *
 * The authentic KQ1 fixture is local-only (gitignored Sierra data). When it
 * is absent — CI, fresh clones — every test here skips.
 *
 * Every wait in this file is a poll on state the app publishes (the text
 * hook's rows / modal / textMode / profile / paused, its cycle counter, the
 * presented-frame counter, locator visibility, canvas pixels). There are no
 * wall-clock sleeps: see e2e/engineProbe.ts.
 */
const missingFixture = fixtureSkip(KNOWN_GAME_HASH.KQ1, ["AGIDATA.OVL"]);
test.skip(Boolean(missingFixture), missingFixture || "");
if (missingFixture) console.warn(`[fixture skipped] ${missingFixture}`);

test.beforeEach(async ({ page }) => {
  await isolateStorage(page);
});

async function expectModal(page: Page, kind: string | null, timeout = 10_000): Promise<void> {
  await expect.poll(async () => (await textHook(page)).modal, { timeout }).toBe(kind);
}

/** One composed 320×200 frame pixel as [r, g, b] from the probe canvas. */
async function canvasPixel(page: Page, x: number, y: number): Promise<number[]> {
  return page.evaluate(
    ([px, py]) => {
      const canvas = document.querySelector<HTMLCanvasElement>("[data-testid='game-canvas']")!;
      const data = canvas.getContext("2d")!.getImageData(px!, py!, 1, 1).data;
      return [data[0]!, data[1]!, data[2]!];
    },
    [x, y],
  );
}

async function clickGameKey(page: Page, key: number): Promise<void> {
  await openGameControls(page);
  await page.getByTestId("game-controls").locator(`button[data-key="${key}"]`).click();
}

/** Boot KQ1 and wait for the title screen (room 83) to be up and drawn. */
async function bootKq1(page: Page): Promise<void> {
  await page
    .locator(`[data-hash="${KNOWN_GAME_HASH.KQ1}"], [data-alias="kq1"], [data-testid="boot-kq1"]`)
    .first()
    .click();
  await expect(page.getByTestId("input-line")).toBeVisible({ timeout: 15_000 });
  await expect(await gameHint(page, "title-prompt-hint")).toBeVisible({ timeout: 15_000 });
  await page.mouse.move(0, 0);
}

/**
 * Press Enter through the title screen and wait for room 1. The courtyard is
 * the first room with a status line, so `Score:` on row 0 is the arrival
 * signal. A click on the screen only focuses the game; it never advances it.
 */
async function advanceToCourtyard(page: Page): Promise<void> {
  await expect(await gameHint(page, "title-prompt-hint")).toBeVisible({ timeout: 15_000 });
  await page.mouse.move(0, 0);
  await page.keyboard.press("Enter");
  await expect
    .poll(async () => (await textHook(page)).rows[0] ?? "", { timeout: 20_000 })
    .toContain("Score:");
  await expect(await gameHint(page, "title-prompt-hint")).toBeHidden();
  await page.mouse.move(0, 0);
}

test("boots authentic KQ1 on its detected profile to the title screen and advances to courtyard", async ({
  page,
}) => {
  await page.goto("/");
  await bootKq1(page);
  // games/kq1/AGIDATA.OVL carries "Adventure Game Interpreter\n      Version 2.917";
  // the loader ships that file to the worker, which detects the 2.917 profile
  // (actions 0x00..0xad, exactly-four-loop direction selection) instead of the
  // 2.936 fallback. Verified by hand against the fixture bytes.
  await expect
    .poll(async () => (await textHook(page)).profile, {
      message: "the interpreter profile detected from KQ1's own AGIDATA.OVL",
      timeout: 15_000,
    })
    .toBe("2.917");

  // The title screen (Room 83) uses the authentic vector renderer with Roberta Williams credits
  await expect.poll(() => canvasColors(page), { timeout: 15_000 }).toBeGreaterThanOrEqual(8);
  await page.screenshot({ path: test.info().outputPath("kq1-title-screen.png") });

  // Advance past title screen to room 1 (courtyard): status line on row 0.
  await advanceToCourtyard(page);
  await expect.poll(async () => (await textHook(page)).rows[0]).toContain("Score:");
  await expect.poll(() => canvasColors(page), { timeout: 15_000 }).toBeGreaterThanOrEqual(8);
  await page.screenshot({ path: test.info().outputPath("kq1-courtyard.png") });
});

test("a printable key wakes a graphics-mode have.key wait on the title screen", async ({
  page,
}) => {
  await page.goto("/");
  // Room 83 is a GRAPHICS-mode wait screen (picture + display()ed prompt, not
  // text mode); its have.key() loop parks the worker on the host's waitKey.
  await bootKq1(page);
  expect((await textHook(page)).textMode).toBe(false);

  // A letter, not Enter or Space, and typed with the input line unfocused.
  await page.locator("body").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("x");

  // The wait resolved and the game advanced to the courtyard status line.
  await expect
    .poll(async () => (await textHook(page)).rows[0] ?? "", { timeout: 20_000 })
    .toContain("Score:");
  await expect(await gameHint(page, "title-prompt-hint")).toBeHidden();
  await page.mouse.move(0, 0);
});

test("intro credits in room 83 land on the engine's text rows below the picture", async ({
  page,
}) => {
  await page.goto("/");
  await bootKq1(page);
  await expect(page.getByTestId("input-line")).toBeVisible({ timeout: 15_000 });
  // Room 83 configures display base 0: the copyright line and the key prompt
  // are display()ed on rows 22 and 24 (hand-checked in logic 83), each once.
  // Row 24 is the last of them to be written, so it is the arrival signal.
  await expect
    .poll(async () => (await textHook(page)).rows[24] ?? "", { timeout: 15_000 })
    .toContain("Press any key");

  const { rows, textMode } = await textHook(page);
  expect(textMode).toBe(false);
  expect(rows[22]).toMatch(/copyright/i);
  expect(rows[24]).toContain("Press any key");
  expect(rows.filter((r) => r.includes("Press any key")).length).toBe(1);
  expect(rows.filter((r) => /copyright/i.test(r)).length).toBe(1);
});

test("ego walks with the arrow keys", async ({ page }) => {
  await page.goto("/");
  await bootKq1(page);
  await advanceToCourtyard(page);

  const before = await canvasHash(page);
  await page.locator("canvas.game-surface:visible").click(); // focus for key events
  await page.keyboard.down("ArrowLeft");
  await expect.poll(() => canvasHash(page), { timeout: 15_000 }).not.toBe(before);
  await page.keyboard.up("ArrowLeft");
  await page.keyboard.press("ArrowLeft"); // AGI: press the direction again to stop.
});

test("parser: typing 'look' produces a game response", async ({ page }) => {
  await page.goto("/");
  await bootKq1(page);
  await advanceToCourtyard(page);

  await page.getByTestId("input-line").fill("look");
  await page.getByTestId("input-line").press("Enter");
  await expectModal(page, "print");
  await settled(page);
  // The window carries the room's response as text cells, and its frame is
  // the 2.917 OpenWndw pixel overlay, never border glyphs (docs/fidelity.md
  // F-text-03, "pc"): white fill from x0 = 8·leftCol − 10, y0 = 8·topRow − 5,
  // a red top bar one scanline inside it and red side bars two pixels inside,
  // with the text between them.
  const { rows } = await textHook(page);
  const windowRows = rows
    .map((text, row) => ({ text, row }))
    .filter(({ text, row }) => row > 0 && row < 22 && /[a-z]/i.test(text));
  expect(windowRows.length).toBeGreaterThan(0);
  const topRow = windowRows[0]!.row;
  const leftCol = Math.min(...windowRows.map(({ text }) => text.search(/\S/)));
  const cols = Math.max(...windowRows.map(({ text }) => text.trimEnd().length)) - leftCol;
  const x0 = 8 * leftCol - 10;
  const x1 = 8 * (leftCol + cols) + 9;
  const y0 = 8 * topRow - 5;
  const RED = [0xaa, 0x00, 0x00];
  const WHITE = [0xff, 0xff, 0xff];
  expect(await canvasPixel(page, x0, y0)).toEqual(WHITE);
  expect(await canvasPixel(page, x0 + 8, y0 + 1)).toEqual(RED);
  expect(await canvasPixel(page, x0 + 2, y0 + 8)).toEqual(RED);
  expect(await canvasPixel(page, x1 - 2, y0 + 8)).toEqual(RED);
  expect(await canvasPixel(page, 8 * leftCol - 1, y0 + 8)).toEqual(WHITE);
  await page.screenshot({ path: test.info().outputPath("kq1-print-window.png") });
});

test("print modal pauses the world until dismissed (classic AGI)", async ({ page }) => {
  await page.goto("/");
  await bootKq1(page);
  await advanceToCourtyard(page);

  await page.getByTestId("input-line").fill("look");
  await page.getByTestId("input-line").press("Enter");
  await expectModal(page, "print");

  // The world freezes: identical frames while the window is open. `settled`
  // waits out the window's own draw before the comparison starts, and the
  // observation window is browser frames, not a wall-clock guess.
  const frozen = (await settled(page)).hash;
  await observe(page);
  expect(await canvasHash(page)).toBe(frozen);

  // Enter dismisses; the world resumes and ego can move again.
  await page.keyboard.press("Enter");
  await expectModal(page, null);
  await page.keyboard.down("ArrowRight");
  await expect.poll(() => canvasHash(page), { timeout: 15_000 }).not.toBe(frozen);
  await page.keyboard.up("ArrowRight");
  await page.keyboard.press("ArrowRight"); // AGI: press the direction again to stop.
});

test("Tab key opens authentic inventory modal", async ({ page }) => {
  await page.goto("/");
  await bootKq1(page);
  await advanceToCourtyard(page);

  // Press Tab to open inventory
  await page.keyboard.press("Tab");
  await expectModal(page, "inventory", 5_000);
  expect(await screenText(page)).toContain("You are carrying:");
  await page.screenshot({ path: test.info().outputPath("kq1-inventory.png") });

  // Dismiss with Escape
  await page.keyboard.press("Escape");
  await expectModal(page, null);
});

test("discovered game shortcuts trigger inventory and debug mode", async ({ page }) => {
  await page.goto("/");
  await bootKq1(page);
  await advanceToCourtyard(page);

  // Click the discovered Tab shortcut; Escape acknowledges the inventory.
  await clickGameKey(page, 9);
  await expectModal(page, "inventory", 5_000);
  await page.keyboard.press("Escape");
  await expectModal(page, null);

  // Click the discovered Alt+D shortcut. KQ1 logic 0 runs print("VERSION
  // 2.0F") and then version(): two modal windows in a row, each dismissed by
  // Enter, and the second carries the interpreter's own version
  // (docs/fidelity.md F-OPCORE-07; v21 is 0 here, so neither window times out).
  await clickGameKey(page, 8192);
  await expectModal(page, "print", 5_000);
  expect(await screenText(page)).toContain("VERSION 2.0F");
  await page.keyboard.press("Enter");
  await expect.poll(() => screenText(page)).not.toContain("VERSION 2.0F");
  await expectModal(page, "print");
  const versionModalText = await screenText(page);
  expect(versionModalText).toContain("Adventure Game Interpreter");
  expect(versionModalText).toContain("Version 2.917");
  await page.keyboard.press("Enter");
  await expectModal(page, null);
});

test("F1 help screen displays in text mode and is dismissed on key", async ({ page }) => {
  await page.goto("/");
  await bootKq1(page);
  await advanceToCourtyard(page);

  // Use the game-registered F1 shortcut
  await clickGameKey(page, 15104);
  await expect.poll(async () => (await textHook(page)).textMode, { timeout: 5_000 }).toBe(true);
  await expect(await gameHint(page, "text-mode-hint")).toBeVisible();
  await page.mouse.move(0, 0);

  // Verify help text contains "Help"
  expect(await screenText(page)).toContain("Help");
  await page.screenshot({ path: test.info().outputPath("kq1-text-screen.png") });

  // Dismiss help screen with a key
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await textHook(page)).textMode, { timeout: 5_000 }).toBe(false);
  await expect(await gameHint(page, "text-mode-hint")).toBeHidden();
  await page.mouse.move(0, 0);
});

test("Escape opens the authentic menu bar; arrows navigate; Escape closes it", async ({ page }) => {
  await page.goto("/");
  await bootKq1(page);
  await advanceToCourtyard(page);

  await page.keyboard.press("Escape");
  await expectModal(page, "menu", 5_000);
  const { rows } = await textHook(page);
  // KQ1 logic 0 builds headings Info, File, Game, Action, Special, Speed.
  expect(rows[0]).toContain("Info");
  expect(rows[0]).toContain("File");
  expect(rows[0]).toContain("Speed");
  expect(rows[2]).toContain("About KQ");
  await page.screenshot({ path: test.info().outputPath("kq1-menu-bar.png") });

  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await textHook(page)).rows[2]).toContain("Save Game");
  await page.keyboard.press("Escape");
  await expectModal(page, null);
  await expect.poll(async () => (await textHook(page)).rows[0]).toContain("Score:");
});

test("typed input echoes on the engine's input row with the cursor marker", async ({ page }) => {
  await page.goto("/");
  await bootKq1(page);
  await advanceToCourtyard(page);

  await page.getByTestId("input-line").fill("open door");
  await expect.poll(async () => (await textHook(page)).rows[22]).toContain("_open door");
  await page.getByTestId("input-line").press("Enter");
  await expect.poll(async () => (await textHook(page)).rows[22]).not.toContain("open door");
});

test("saving with F5 writes a real save-file image and F7 restores it without looping", async ({
  page,
}) => {
  await page.goto("/");
  await bootKq1(page);
  await advanceToCourtyard(page);
  const saveKey = `monotio_agi.saves.${encodeURIComponent(await progressStorageKey(page, "kq1"))}`;

  // Save game (F5): select a slot, name it and confirm the engine's dialog.
  await clickGameKey(page, 16128);
  await expectModal(page, "save");
  await page.keyboard.press("Enter");
  await expect(await gameHint(page, "prompt-hint")).toBeVisible();
  await page.mouse.move(0, 0);
  await page.getByTestId("input-line").fill("Courtyard");
  await page.keyboard.press("Enter");
  await expect.poll(() => screenText(page)).toContain("Save in slot 1?");
  await expect.poll(() => screenText(page)).toContain("Courtyard");
  await page.keyboard.press("Enter");
  await expect
    .poll(() => page.evaluate((key) => localStorage.getItem(key) !== null, saveKey), {
      timeout: 15_000,
    })
    .toBe(true);

  // The stored value is the authentic save envelope, not a JSON snapshot:
  // base64 of a 31-byte description header followed by the 2.917 profile's
  // five u16le length-prefixed blocks, the first of which is 0x05e1 bytes.
  const envelope = await page.evaluate((key) => {
    const stored = JSON.parse(localStorage.getItem(key) ?? "{}").slots["1"];
    if (!stored) return null;
    const binary = atob(stored);
    return { length: binary.length, block1: binary.charCodeAt(31) | (binary.charCodeAt(32) << 8) };
  }, saveKey);
  expect(envelope).not.toBeNull();
  expect(envelope!.block1).toBe(0x05e1);
  expect(envelope!.length).toBeGreaterThan(31 + 2 + 0x05e1);

  // Restore game (F7)
  await clickGameKey(page, 16640);
  await expectModal(page, "restore");
  await expect.poll(() => screenText(page)).toContain("Courtyard");
  await page.keyboard.press("Enter");

  // Telemetry checks
  await expect
    .poll(() => agentActivity(page))
    .toContain("Restoring saved game from local storage...");

  // Verify only 1 restore request was sent (infinite loop bug fixed): the
  // count must reach one and then STAY at one across an observation window.
  const restoreRequests = async (): Promise<number> =>
    page.evaluate(
      () =>
        (window.__AGI_TRACE__ ?? []).filter(
          (e) => e.kind === "request" && e.detail.startsWith("restore"),
        ).length,
    );
  await expect.poll(restoreRequests, { timeout: 15_000 }).toBe(1);
  await observe(page);
  expect(await restoreRequests()).toBe(1);

  // Verify game is alive and responsive after restore
  await page.keyboard.press("Tab");
  await expectModal(page, "inventory", 5_000);
  await page.keyboard.press("Escape");
  await expectModal(page, null);
});

/**
 * Autosave and resume: nobody loses
 * progress to a browser reload. The worker snapshots the running game every
 * five seconds through the host-initiated save path — the same envelope
 * save.game writes, taken without the game's own save action — and the next
 * page load boots that game and replays the image before its first cycle.
 *
 * The reload is issued only after the HOST has stored a snapshot taken later
 * than the walk, which the text hook publishes; nothing here waits on a clock.
 *
 * The Vite HMR half of the same mechanism (flush on `vite:beforeFullReload`,
 * in-memory finish through `import.meta.hot.dispose`) is NOT covered here:
 * proving it means editing files under app/src while the dev server watches
 * them, which is exactly what invalidates a suite run (AGENTS.md). It has a
 * manual proof run instead — `node app/e2e/manual/hmr-resume.mjs`, whose
 * header documents the procedure and what it asserts.
 */

/** Walk ego left for a while, then let him come to rest. */
async function walkAndRest(page: Page): Promise<void> {
  await page.locator("canvas.game-surface:visible").click();
  await page.keyboard.down("ArrowLeft");
  await waitForCycles(page, 12);
  await page.keyboard.up("ArrowLeft");
  await page.keyboard.press("ArrowLeft"); // AGI: press the direction again to stop.
  // Ego stops on the next input phase; give the world a few cycles to settle
  // so the position sampled below is the position the autosave will hold.
  await waitForCycles(page, 6);
}

test("an autosave resumes the courtyard across a browser reload", async ({ page }) => {
  await page.goto("/");
  await bootKq1(page);
  await advanceToCourtyard(page);
  await walkAndRest(page);

  // Wait for a snapshot taken AFTER the walk, then read where it left ego.
  const walked = await textHook(page);
  await waitForAutosaveAfter(page, walked.cycle);
  const before = await textHook(page);
  expect(before.room).toBe(1);

  // What is stored is the authentic envelope, not a JSON snapshot: the same
  // 31-byte header plus five length-prefixed blocks F5 writes, with 0x05e1
  // for block 1 on the 2.917 profile (hand-checked in games-persistence).
  const stored = await storedAutosave(page, "kq1");
  expect(stored).not.toBeNull();
  expect(stored!.room).toBe(1);
  expect(stored!.imageLength).toBeGreaterThan(31 + 2 + 0x05e1);
  // The player's own F5 slot was never touched behind their back.
  expect(await page.evaluate(() => localStorage.getItem("monotio_agi.save"))).toBeNull();

  await page.reload();

  // No picker, no title screen: the same game comes back by itself.
  await expect(page.getByTestId("input-line")).toBeVisible({ timeout: 20_000 });
  await expect(await gameHint(page, "resume-caption")).toBeVisible({ timeout: 20_000 });
  await page.mouse.move(0, 0);
  await expect(page.locator(".setup-panel")).toBeHidden();
  await expect
    .poll(async () => (await textHook(page)).rows[0] ?? "", { timeout: 20_000 })
    .toContain("Score:");
  await expect(await gameHint(page, "title-prompt-hint")).toBeHidden();
  await page.mouse.move(0, 0);

  const after = await textHook(page);
  expect(after.room).toBe(1);
  // Ego is standing where he was. A couple of pixels of slack: the restored
  // game keeps cycling while the assertion is read, and KQ1's ego has a
  // step size of one or two per cycle.
  expect(Math.abs(after.egoX - before.egoX)).toBeLessThanOrEqual(4);
  expect(Math.abs(after.egoY - before.egoY)).toBeLessThanOrEqual(4);
  await page.screenshot({ path: test.info().outputPath("kq1-resumed.png") });

  // ...and the resumed game is a live game, not a restored still frame.
  await waitForCycles(page, 10);
  await page.keyboard.press("Tab");
  await expectModal(page, "inventory", 5_000);
  await page.keyboard.press("Escape");
  await expectModal(page, null);
});

test("Start over discards the autosave and boots the game from the top @webkit-desktop", async ({
  page,
}) => {
  // Starts the game three times and reads its saves in between.
  test.setTimeout(120_000);
  await page.goto("/");
  await bootKq1(page);
  await advanceToCourtyard(page);
  await walkAndRest(page);

  const walked = await textHook(page);
  await waitForAutosaveAfter(page, walked.cycle);
  await page.reload();
  await waitForRoom(page, walked.room, { coldBoot: true });
  await expect(await gameHint(page, "resume-caption")).toBeVisible({ timeout: 20_000 });
  await page.mouse.move(0, 0);

  // Observe the clear at its storage boundary: a fresh title-screen autosave
  // may legitimately exist by the time the UI assertions finish.
  const autosaveKey = `monotio_agi.autosave.${await progressStorageKey(page, "kq1")}`;
  interface ProgressChange {
    action: "remove" | "write";
    before: number | null;
    after: number | null;
  }
  await page.evaluate((key) => {
    const changes: ProgressChange[] = [];
    Object.assign(window, { __restartProgressChanges: changes });
    function room(raw: string | null): number | null {
      return raw === null ? null : Number(JSON.parse(raw).room);
    }
    const remove = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function (name) {
      const before = name === key ? room(this.getItem(name)) : null;
      remove.call(this, name);
      if (this === localStorage && name === key)
        changes.push({ action: "remove", before, after: room(this.getItem(name)) });
    };
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      const before = name === key ? room(this.getItem(name)) : null;
      set.call(this, name, value);
      if (this === localStorage && name === key)
        changes.push({ action: "write", before, after: room(this.getItem(name)) });
    };
  }, autosaveKey);

  // Start over throws the courtyard snapshot away and boots KQ1 from its title screen.
  await openGameOptions(page, "settings-menu");
  await page.getByTestId("btn-start-over").click();
  await expect(await gameHint(page, "title-prompt-hint")).toBeVisible({ timeout: 20_000 });
  await page.mouse.move(0, 0);
  await expect(await gameHint(page, "resume-caption")).toBeHidden();
  await page.mouse.move(0, 0);
  const cleared = await page.evaluate(
    () =>
      (window as unknown as { __restartProgressChanges: ProgressChange[] })
        .__restartProgressChanges,
  );
  expect(cleared.filter((change) => change.action === "remove")).toEqual([
    { action: "remove", before: 1, after: null },
  ]);

  // Let the fresh boot take its own checkpoint, then prove a reload returns
  // to the title rather than resurrecting the discarded courtyard position.
  await waitForAutosaveAfter(page, 0);
  const changes = await page.evaluate(
    () =>
      (window as unknown as { __restartProgressChanges: ProgressChange[] })
        .__restartProgressChanges,
  );
  const removed = changes.findIndex((change) => change.action === "remove");
  const freshWrites = changes.slice(removed + 1);
  expect(freshWrites.length).toBeGreaterThan(0);
  for (const change of freshWrites) expect(change).toMatchObject({ action: "write", after: 83 });
  await page.reload();
  await waitForRoom(page, 83, { coldBoot: true });
  await expect(await gameHint(page, "title-prompt-hint")).toBeVisible({ timeout: 20_000 });
  await page.mouse.move(0, 0);
  await expect(await gameHint(page, "resume-caption")).toBeVisible({ timeout: 20_000 });
  await page.mouse.move(0, 0);
});

interface KeyEditPosting {
  type: string;
  code?: number;
  text?: string;
}

/** The init script parks its transport tap on this window key. */
const TAP_KEY = "__keyEditPostings";

test("typing after Start over while the input is unfocused does not double the first letter", async ({
  page,
}) => {
  // The engine appends a printable key event to its edit line and applies a
  // host edit at once, so a letter must never travel both ways: spy on the
  // worker transport (the visible outcome is a tick-timing race — the
  // reported "llook" appeared only when the edit beat the buffered key).
  await page.addInitScript((key: string) => {
    // Test-only tap installed on window; no runtime shape to validate.
    const w = window as unknown as Record<string, KeyEditPosting[]>;
    const seen: KeyEditPosting[] = [];
    w[key] = seen;
    const original = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, message: unknown, ...rest: never[]) {
      if (typeof message === "object" && message !== null && "type" in message) {
        const m = message as KeyEditPosting;
        if (m.type === "key" || m.type === "edit") seen.push(m);
      }
      return original.call(this, message, ...rest);
    };
  }, TAP_KEY);
  await page.goto("/");
  await bootKq1(page);
  await advanceToCourtyard(page);

  await openGameOptions(page, "settings-menu");
  await page.getByTestId("btn-start-over").click();
  await expect(await gameHint(page, "title-prompt-hint")).toBeVisible({ timeout: 20_000 });
  await page.mouse.move(0, 0);
  await advanceToCourtyard(page);

  // With focus anywhere but the hidden input (the menu button holds it after
  // Start over), the first letter must go as an edit only.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.evaluate((key) => {
    (window as unknown as Record<string, KeyEditPosting[]>)[key]?.splice(0);
  }, TAP_KEY);
  await page.keyboard.type("look");
  await expect(page.getByTestId("input-line")).toHaveValue("look");
  const postings = await page.evaluate(
    (key) => (window as unknown as Record<string, KeyEditPosting[]>)[key] ?? [],
    TAP_KEY,
  );
  expect(
    postings.filter((m) => m.type === "key" && m.code === 0x6c),
    "the first letter must not also go as a raw key event",
  ).toEqual([]);
});

test("clicking the game screen only focuses it, never acts as Enter", async ({ page }) => {
  await page.goto("/");
  await bootKq1(page);

  // On the title screen a click must not start the game.
  await page.locator(".screen").click();
  await expect(await gameHint(page, "title-prompt-hint")).toBeVisible();
  await page.mouse.move(0, 0);
  await waitForCycles(page, 4);
  expect((await textHook(page)).rows[0] ?? "").not.toContain("Score:");

  await page.keyboard.press("Enter");
  await expect
    .poll(async () => (await textHook(page)).rows[0] ?? "", { timeout: 20_000 })
    .toContain("Score:");

  // In play, a click must not submit the half-typed command either.
  await page.keyboard.type("look");
  await expect(page.getByTestId("input-line")).toHaveValue("look");
  await page.locator(".screen").click();
  await waitForCycles(page, 4);
  await expect(page.getByTestId("input-line")).toHaveValue("look");
});

// Touchscreen laptops match any-pointer: coarse, which enables touch controls;
// a mouse click there must still never act as Enter.
test.describe("hybrid pointer", () => {
  test.use({ hasTouch: true });

  test("mouse click only focuses while a tap advances the title screen", async ({ page }) => {
    await page.goto("/");
    await bootKq1(page);
    await expect(page.getByTestId("touch-controls")).toBeVisible();

    await page.locator(".screen").click();
    await waitForCycles(page, 4);
    expect((await textHook(page)).rows[0] ?? "").not.toContain("Score:");
    await expect(await gameHint(page, "title-prompt-hint")).toBeVisible();
    await page.mouse.move(0, 0);

    await page.locator(".screen").tap();
    await expect
      .poll(async () => (await textHook(page)).rows[0] ?? "", { timeout: 20_000 })
      .toContain("Score:");
  });
});

test("returning to the menu preserves the installed game autosave", async ({ page }) => {
  await page.goto("/");
  await bootKq1(page);
  await advanceToCourtyard(page);
  const walked = await textHook(page);
  await waitForAutosaveAfter(page, walked.cycle);
  expect(await storedAutosave(page, "kq1")).not.toBeNull();

  await page.getByTestId("btn-exit").click();
  await expect(page.locator(".setup-panel")).toBeVisible();
  expect((await storedAutosave(page, "kq1"))?.room).toBe(1);
  await page
    .locator(`[data-hash="${KNOWN_GAME_HASH.KQ1}"], [data-testid="local-game-card-kq1"]`)
    .first()
    .getByRole("button", { name: "Resume", exact: true })
    .click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await expect(page.locator(".screen")).toBeVisible();
});

test("a corrupt autosave refuses recovery and preserves the stored progress entry @webkit-desktop", async ({
  page,
}) => {
  await page.goto("/");
  await bootKq1(page);
  await advanceToCourtyard(page);
  const walked = await textHook(page);
  await waitForAutosaveAfter(page, walked.cycle);

  // Pause before corrupting storage so a periodic autosave tick under heavy
  // load cannot overwrite the damaged payload before reload.
  await page.getByTestId("btn-transport-pause").click();
  await expect.poll(async () => (await textHook(page)).paused).toBe(true);

  // Truncate the stored envelope past repair: the decode has to throw.
  const autosaveKey = `monotio_agi.autosave.${await progressStorageKey(page, "kq1")}`;
  const damaged = await page.evaluate((key) => {
    const raw = JSON.parse(localStorage.getItem(key)!);
    raw.image = raw.image.slice(0, 40);
    const serialized = JSON.stringify(raw);
    localStorage.setItem(key, serialized);
    return serialized;
  }, autosaveKey);

  await page.reload();
  // Recovery reports the unreadable image and keeps the contributor's bytes. The reload boots
  // KQ1 again before it reads the checkpoint: the same budget as the resume after a reload above.
  const error = page.getByTestId("error-panel");
  await expect(error).toBeVisible({ timeout: 20_000 });
  await expect(error).toContainText("The progress entry could not be restored");
  await expect(page.locator(".screen")).toBeHidden();
  expect(await page.evaluate((key) => localStorage.getItem(key), autosaveKey)).toBe(damaged);
});

test("game frame follows boot and exit while New game preserves its draft", async ({ page }) => {
  await page.goto("/");

  // 1. Initially (idle), the screen container must be hidden
  await expect(page.locator(".screen")).toBeHidden();
  await expect(page.locator(".setup-panel")).toBeVisible();

  // 2. Creating without a configured key opens shared AI settings and preserves the draft.
  await openCreateAdventure(page);
  await page.getByTestId("template-knights-trial").click();
  await page.getByRole("button", { name: "Edit as text", exact: true }).click();
  await expect(page.getByTestId("custom-adventure-input")).toBeVisible();
  const draft = await page.getByTestId("custom-adventure-input").inputValue();
  await page.getByTestId("connect-create-ai").click();
  await expect(page.getByTestId("ai-settings-dialog")).toBeVisible();
  await expect(page.getByTestId("custom-adventure-input")).toHaveValue(draft);
  await page.getByTestId("ai-settings-cancel").click();
  await expect(page.locator(".screen")).toBeHidden();
  await page.getByTestId("create-adventure-close").click();
  await expect(page.getByTestId("create-adventure-disclosure")).toBeHidden();

  // 3. Boot KQ1: screen becomes visible
  await bootKq1(page);
  await expect(page.locator(".screen")).toBeVisible({ timeout: 15_000 });
  await expect(page.locator(".setup-panel")).toBeHidden();

  // 4. In Room 83 title screen, title prompt hint is visible
  await expect(await gameHint(page, "title-prompt-hint")).toBeVisible({ timeout: 15_000 });
  await page.mouse.move(0, 0);

  // 5. Enter advances to courtyard (Room 1).
  await advanceToCourtyard(page);
  await expect.poll(() => canvasColors(page), { timeout: 15_000 }).toBeGreaterThanOrEqual(8);
  await expect(await gameHint(page, "title-prompt-hint")).toBeHidden();
  await page.mouse.move(0, 0);

  // 6. Clicking Menu button returns to setup panel and hides screen
  await page.getByTestId("btn-exit").click();
  await expect(page.locator(".setup-panel")).toBeVisible();
  await expect(page.locator(".screen")).toBeHidden();
});

/** The first submitted agent request gets real fixture context without changing the game. */
test("KQ1 orientation accompanies the first question, Escape resumes", async ({ page }) => {
  await page.goto("/");
  await configureAi(page, { provider: "openai", key: "test-placeholder" });
  let requests = 0;
  await page.route("**/api/openai/v1/responses", async (route) => {
    requests++;
    await route.fulfill(
      providerReply("openai", {
        id: `orientation-${requests}`,
        output:
          requests === 1
            ? [
                {
                  type: "function_call",
                  call_id: "room",
                  name: "read_room",
                  arguments: JSON.stringify({
                    room: 1,
                    state: { compact: true, variables: [0], flags: null },
                    frames: null,
                  }),
                },
                {
                  type: "function_call",
                  call_id: "logic",
                  name: "read_logic",
                  arguments: JSON.stringify({ num: 1, offset: null, limit: null }),
                },
              ]
            : [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "You are in the courtyard." }],
                },
              ],
      }),
    );
  });
  await bootKq1(page);
  await advanceToCourtyard(page);
  await expect.poll(async () => (await textHook(page)).cycle).toBeGreaterThan(0);

  await page.getByTestId("menu-agent").click();
  await expect(page.getByTestId("workspace-agent-panel")).toBeVisible();
  await expect.poll(async () => (await textHook(page)).paused).toBe(true);

  await expect(page.getByTestId("agent-message")).toBeEnabled();
  expect(requests).toBe(0);
  await page.getByTestId("agent-message").fill("Where am I?");
  await page.getByTestId("agent-send").click();
  await expect(page.getByTestId("agent-message")).toBeEnabled();
  await expect(page.getByTestId("agent-current-room")).toContainText(/room 1/i);
  await expect(page.getByTestId("agent-conversation")).toContainText("You are in the courtyard.");
  await expect(page.getByTestId("agent-task-controls")).toBeHidden();
  const submitted = await page.evaluate(async () => {
    const { loadGameConversation } = await import("/src/project/gameStorage.ts");
    const { lastGameKey } = await import("/src/saves/useAutosaveController.ts");
    const locator = lastGameKey();
    if (!locator) throw new Error("Missing installed conversation locator");
    const stored = await loadGameConversation(locator);
    const owner = {
      current: () => stored?.chats?.chats.find((chat) => chat.id === stored.chats?.active),
    };
    const turn = owner.current()?.messages.find((message) => message.request);
    const inspected = owner
      .current()
      ?.messages.find((message) => message.result?.kind === "resources")?.result;
    return { request: turn?.request, inspected };
  });
  expect(submitted.request).toMatchObject({
    mode: "play",
    capability: "inspect",
    profileId: "2.917",
  });
  expect(submitted.request?.context.trim()).toBe("Current room 1");
  expect(submitted.inspected?.kind).toBe("resources");
  if (submitted.inspected?.kind !== "resources")
    throw new Error("Missing inspected native game context");
  expect(submitted.inspected.resources).toContain("logic:1");
  expect(submitted.inspected.profileId).toBe("2.917");
  await page.screenshot({ path: test.info().outputPath("kq1-agent.png") });

  // The world really is frozen: the interpreter's cycle counter stops dead
  // and KQ1's animating courtyard stops changing with it.
  const parked = await settled(page);
  expect(parked.cycle).toBeGreaterThan(0);
  await observe(page);
  const stillParked = await probe(page);
  expect(stillParked.cycle).toBe(parked.cycle);
  expect(stillParked.hash).toBe(parked.hash);

  // Escape closes the bubble without patching anything and the world runs on.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("workspace-agent-panel")).toBeHidden();
  await expect.poll(async () => (await textHook(page)).paused).toBe(false);
  await expect
    .poll(async () => (await textHook(page)).cycle, { timeout: 15_000 })
    .toBeGreaterThan(parked.cycle);

  // Ego still walks: the arrow keys move him and the frame changes again.
  const before = await canvasHash(page);
  await page.locator("canvas.game-surface:visible").click();
  await page.keyboard.down("ArrowLeft");
  await expect.poll(() => canvasHash(page), { timeout: 15_000 }).not.toBe(before);
  await page.keyboard.up("ArrowLeft");
  await page.keyboard.press("ArrowLeft"); // AGI: press the direction again to stop.
  await page.screenshot({ path: test.info().outputPath("kq1-power-up-resumed.png") });
});

test("a locally loaded patched game can be downloaded and imported", async ({ page }) => {
  await agentAsksFirst(page);
  await page.goto("/");
  await configureAi(page, { provider: "stub" });
  await bootKq1(page);
  await advanceToCourtyard(page);

  // Patch a real local game through the UI, then verify the downloaded bytes.
  await enterCreateMode(page);
  await workspaceSaved(page);
  await page.getByTestId("workspace-agent").click();
  const panel = page.getByTestId("workspace-agent-panel");
  await expect(panel).toBeVisible();
  await page.evaluate(async () => {
    await (
      window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
    ).__AGI_PROJECT__
      .getSession()
      .flush();
  });
  await expect(page.getByTestId("agent-message")).toBeVisible();
  await expect(page.getByTestId("agent-message")).toBeEnabled();
  await page.getByTestId("agent-message").fill("Add a welcome sign that answers look at sign");
  await expect(page.getByTestId("agent-message")).toHaveValue(
    "Add a welcome sign that answers look at sign",
  );
  await expect(panel.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  // Capture the UI's actual task and hold it until the click has returned.
  await page.evaluate(async () => {
    const { borrowWorkspaceAgent } = await import("/src/agent/workspaceAgent.ts");
    const session = (
      window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
    ).__AGI_PROJECT__.getSession();
    const agent = borrowWorkspaceAgent({
      session,
      profileId: "2.917",
      config: () => {
        throw new Error("The panel must own the agent.");
      },
    });
    const send = agent.submit.bind(agent);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const completed = new Promise<void>((resolve, reject) => {
      agent.submit = (...args: Parameters<typeof send>) => {
        const task = gate.then(() => send(...args));
        void task.then(() => resolve(), reject);
        return task;
      };
    });
    Object.assign(window, { releaseAgentTask: release, agentTaskCompleted: completed });
  });
  await panel.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByTestId("agent-review")).toBeHidden();
  await page.evaluate(async () => {
    const task = window as unknown as {
      releaseAgentTask(): void;
      agentTaskCompleted: Promise<void>;
    };
    task.releaseAgentTask();
    await task.agentTaskCompleted;
  });
  await expect(page.getByTestId("agent-review")).toBeVisible();
  await page.getByTestId("agent-approve").click();
  // Wait for the real project transaction before checking its completed review.
  await page.evaluate(async () => {
    await (
      window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
    ).__AGI_PROJECT__
      .getSession()
      .flush();
  });
  await expect(page.getByTestId("agent-review")).toBeHidden();
  await page.getByTestId("workspace-agent").click();
  const downloading = page.waitForEvent("download");
  await downloadFromSettings(page);
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/^King's Quest I .* Remix-game\.zip$/);
  expect(await download.failure()).toBeNull();
  const imported = await readGameZip(await readFile((await download.path())!));
  const container = openContainer(new Map(Object.entries(imported.files)));
  expect(disassembleLogic(container.getResource("logic", 1)!)).toContain("Welcome sign");
  expect(await page.evaluate(() => localStorage.getItem("monotio_agi.authored.kq1"))).toBeNull();
  // The remix resumes into queued print windows ("press enter"). Exit leaves
  // with or without a fresh checkpoint of that moment: the remix project is
  // already saved.
  const savedCard = page
    .getByTestId("saved-game-gallery")
    .locator("[data-testid^='saved-game-card-']");
  await page.getByTestId("btn-exit").click();
  const discard = page.getByRole("button", { name: "Discard and exit", exact: true });
  await expect(page.getByTestId("saved-game-gallery").or(discard)).toBeVisible();
  if (await discard.isVisible()) await discard.click();
  await expect(savedCard).toHaveCount(1);

  // The remix is a saved game of its own; it must not overwrite the
  // installed game's storage identity. The world map's discovery record is
  // scoped to the installed game itself, so it is allowed to remain.
  const stored = await page.evaluate(() =>
    Object.keys(localStorage).filter((k) => k.includes("kq1") && !k.startsWith("monotio_agi.map.")),
  );
  expect(stored).toEqual([]);
  const downloadDialog = await openGameDownload(page, savedCard);
  await expect(downloadDialog.getByTestId("export-library-game")).toBeVisible();
});
