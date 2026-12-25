import { expect, test } from "./test.ts";
import { buildTutorial } from "../../games/adventure-department/game.ts";
import {
  isolateStorage,
  openDeveloperActivity,
  openSavedGameDetails,
  textHook,
} from "./engineProbe.ts";
import { buildPublicGameZip } from "../src/archive/projectArchive.ts";
import { readGameZip } from "../src/archive/gameZip.ts";

// A hosted catalog serves the public game, not the author's project files.
const game = await readGameZip(buildPublicGameZip(buildTutorial()));
const manifest = {
  format: "monotio.agi.catalog",
  version: 1,
  games: [
    {
      id: "constructor",
      version: "1.0.0",
      title: "The Hosted Workshop",
      description: "An adventure supplied by this site.",
      author: "Monotio",
      license: "MIT",
      path: "games/workshop/",
      files: Object.keys(game.files),
    },
  ],
};

test("hosted games preview, play and resume in the same library without a provider", async ({
  page,
}) => {
  await isolateStorage(page);
  const requests: string[] = [];
  await page.route("**/fixtures/", (route) => route.fulfill({ json: [] }));
  await page.route("**/catalog.json", (route) => route.fulfill({ json: manifest }));
  await page.route("**/games/workshop/**", (route) => {
    const name = new URL(route.request().url()).pathname.split("/").at(-1)!;
    requests.push(name);
    const bytes = game.files[name];
    return bytes ? route.fulfill({ body: Buffer.from(bytes) }) : route.fulfill({ status: 404 });
  });
  const external: string[] = [];
  page.on("request", (request) => {
    if (/api\.(openai|anthropic)\.com|\/api\//.test(request.url())) external.push(request.url());
  });
  await page.goto("/");
  const card = page.getByTestId("hosted-game-card-constructor");
  await card.scrollIntoViewIfNeeded();
  await expect(card).toContainText("The Hosted Workshop");
  await expect(card.getByRole("img")).toHaveCount(0);
  expect(requests).toEqual([]);
  await card.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  expect(requests.sort()).toEqual(Object.keys(game.files).sort());
  await page.getByTestId("btn-exit").click();
  const saved = page.getByTestId("saved-game-card-catalog-constructor-1.0.0");
  await expect(saved.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  await expect(card).toHaveCount(0);
  await expect(saved).not.toContainText("Tutorial 1.0.0");
  await expect(saved.getByTestId("library-thumbnail")).toHaveAttribute(
    "data-preview-kind",
    "progress",
  );
  // The reload happened from the menu, so the app stays on the menu; resume from the card.
  await page.reload();
  await expect(saved).toBeVisible();
  await saved.getByRole("button", { name: "Resume", exact: true }).click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await page.getByTestId("btn-exit").click();
  await expect(saved).toBeVisible();
  await expect(card).toHaveCount(0);
  expect(requests.length).toBe(Object.keys(game.files).length);
  expect(external).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("hosted-library.png"), fullPage: true });
});

test("a hosted game's supplied cover shows on its card, and only the cover loads before Play", async ({
  page,
}) => {
  // A 1×1 PNG, enough for the browser to decode the cover.
  const cover = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  const covered = {
    ...manifest,
    games: [
      { ...manifest.games[0]!, id: "covered", preview: "cover.png" },
      { ...manifest.games[0]!, id: "plain" },
    ],
  };
  await isolateStorage(page);
  let playClicked = false;
  const beforePlay: string[] = [];
  const afterPlay: string[] = [];
  await page.route("**/fixtures/", (route) => route.fulfill({ json: [] }));
  await page.route("**/catalog.json", (route) => route.fulfill({ json: covered }));
  await page.route("**/games/workshop/**", (route) => {
    const name = new URL(route.request().url()).pathname.split("/").at(-1)!;
    (playClicked ? afterPlay : beforePlay).push(name);
    if (name === "cover.png") return route.fulfill({ body: cover, contentType: "image/png" });
    const bytes = game.files[name];
    return bytes ? route.fulfill({ body: Buffer.from(bytes) }) : route.fulfill({ status: 404 });
  });
  await page.goto("/");
  const card = page.getByTestId("hosted-game-card-covered");
  await card.scrollIntoViewIfNeeded();
  const image = card.getByRole("img");
  await expect(image).toHaveAttribute("src", /\/games\/workshop\/cover\.png$/);
  await expect(image).toHaveAttribute("alt", "The Hosted Workshop cover");
  await expect
    .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
    .toBe(1);
  const plain = page.getByTestId("hosted-game-card-plain");
  await plain.scrollIntoViewIfNeeded();
  await expect(plain).toContainText("The Hosted Workshop");
  await expect(plain.getByRole("img")).toHaveCount(0);
  const playButton = card.getByRole("button", { name: "Play", exact: true });
  await playButton.scrollIntoViewIfNeeded();
  await expect(playButton).toBeEnabled();
  expect(beforePlay).toEqual(["cover.png"]);
  playClicked = true;
  await playButton.click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  expect(beforePlay).toEqual(["cover.png"]);
  expect(afterPlay.sort()).toEqual(Object.keys(game.files).sort());
});

test("a missing hosted cover falls back to the monogram without loading game files before Play", async ({
  page,
}) => {
  const missingCover = {
    ...manifest,
    games: [{ ...manifest.games[0]!, id: "missing-cover", preview: "cover.png" }],
  };
  await isolateStorage(page);
  let playClicked = false;
  const beforePlay: string[] = [];
  const afterPlay: string[] = [];
  await page.route("**/fixtures/", (route) => route.fulfill({ json: [] }));
  await page.route("**/catalog.json", (route) => route.fulfill({ json: missingCover }));
  await page.route("**/games/workshop/**", (route) => {
    const name = new URL(route.request().url()).pathname.split("/").at(-1)!;
    (playClicked ? afterPlay : beforePlay).push(name);
    if (name === "cover.png") return route.fulfill({ status: 404 });
    const bytes = game.files[name];
    return bytes ? route.fulfill({ body: Buffer.from(bytes) }) : route.fulfill({ status: 404 });
  });
  await page.goto("/");
  const card = page.getByTestId("hosted-game-card-missing-cover");
  await card.scrollIntoViewIfNeeded();
  await expect(card.locator(".game-card__monogram")).toBeVisible();
  await expect(card.locator(".game-card__monogram")).toHaveText("AGI");
  await expect(card.getByRole("img")).toHaveCount(0);
  const playButton = card.getByRole("button", { name: "Play", exact: true });
  await expect(playButton).toBeEnabled();
  expect(beforePlay).toEqual(["cover.png"]);
  playClicked = true;
  await playButton.click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  expect(beforePlay).toEqual(["cover.png"]);
  expect(afterPlay.sort()).toEqual(Object.keys(game.files).sort());
});

test("a hosted game's declared interpreter is the one its library entry and playback use", async ({
  page,
}) => {
  // The tutorial detects as 2.936; its GAME.JSON asks for 2.917.
  const gameJson = JSON.stringify({
    format: "monotio.agi",
    version: 1,
    title: "Declared",
    profile: "2.917",
  });
  const declared = {
    ...manifest,
    games: [
      { ...manifest.games[0]!, id: "declared", files: [...Object.keys(game.files), "GAME.JSON"] },
    ],
  };
  await isolateStorage(page);
  await page.route("**/fixtures/", (route) => route.fulfill({ json: [] }));
  await page.route("**/catalog.json", (route) => route.fulfill({ json: declared }));
  await page.route("**/games/workshop/**", (route) => {
    const name = new URL(route.request().url()).pathname.split("/").at(-1)!;
    if (name === "GAME.JSON") return route.fulfill({ body: gameJson });
    const bytes = game.files[name];
    return bytes ? route.fulfill({ body: Buffer.from(bytes) }) : route.fulfill({ status: 404 });
  });
  await page.goto("/");
  const card = page.getByTestId("hosted-game-card-declared");
  await card.scrollIntoViewIfNeeded();
  await expect(card.getByRole("img")).toHaveCount(0);
  await card.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(async () => (await textHook(page)).profile).toBe("2.917");
  // The library entry holds the same choice (read through the UI, so the
  // production bundle runs this too).
  await page.getByTestId("btn-exit").click();
  const saved = page.getByTestId("saved-game-card-catalog-declared-1.0.0");
  const details = await openSavedGameDetails(saved);
  await expect(details.getByTestId("interpreter-profile-menu-item")).toBeVisible();
  await expect(details).toContainText("2.917 (set for this game)");
  await page.keyboard.press("Escape");
});

test("a game list that cannot be fetched says so in plain words and loads on Retry", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.route("**/fixtures/", (route) => route.fulfill({ json: [] }));
  let online = false;
  await page.route("**/catalog.json", (route) =>
    online ? route.fulfill({ json: manifest }) : route.abort("internetdisconnected"),
  );
  await page.goto("/");
  const problem = page.getByTestId("hosted-catalog-error");
  await expect(problem.getByRole("alert")).toHaveText(
    "This site's game list did not load. Check your connection, then try again.",
  );
  await problem.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("game-list-not-loaded.png") });
  // The browser's own words are kept for a report (production bundle runs this too).
  await openDeveloperActivity(page);
  const activity = page.getByTestId("developer-activity-sheet");
  await expect(activity).toContainText(/did not load: TypeError: (Failed to fetch|Load failed)/);
  await page.keyboard.press("Escape");
  await expect(activity).toBeHidden();

  online = true;
  await problem.getByRole("button", { name: "Retry game list", exact: true }).click();
  await expect(problem).toBeHidden();
  await expect(page.getByTestId("hosted-game-card-constructor")).toBeVisible();
});

test("catalog and opening failures explain the problem before play and allow retry", async ({
  page,
}) => {
  await isolateStorage(page);
  await page.route("**/fixtures/", (route) => route.fulfill({ json: [] }));
  let valid = false;
  let fileReady = false;
  await page.route("**/catalog.json", (route) =>
    route.fulfill({ json: valid ? manifest : { ...manifest, version: 9 } }),
  );
  await page.route("**/games/workshop/**", (route) => {
    const bytes = game.files[new URL(route.request().url()).pathname.split("/").at(-1)!];
    return fileReady && bytes
      ? route.fulfill({ body: Buffer.from(bytes) })
      : route.fulfill({ status: 404 });
  });
  await page.goto("/");
  await expect(page.getByTestId("hosted-catalog-error")).toContainText("not supported");
  const retryCatalog = page.getByRole("button", { name: "Retry game list", exact: true });
  await retryCatalog.scrollIntoViewIfNeeded();
  await expect(retryCatalog).toBeInViewport();
  valid = true;
  const catalogResponse = page.waitForResponse("**/catalog.json");
  await retryCatalog.click();
  expect(await (await catalogResponse).json()).toEqual(manifest);
  await expect(page.getByTestId("hosted-catalog-error")).toBeHidden();
  const card = page.getByTestId("hosted-game-card-constructor");
  await expect(card).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  await card.getByRole("button", { name: "Play", exact: true }).click();
  await expect(card.getByRole("alert")).toContainText("404");
  await expect(card.getByRole("button", { name: "Play", exact: true })).toHaveCount(0);
  fileReady = true;
  await card.getByRole("button", { name: "Retry preview", exact: true }).click();
  await expect(card.getByRole("img")).toHaveAttribute("src", /^data:image\/png;base64,/);
  await expect(card.getByRole("img")).toHaveAttribute("alt", "The Hosted Workshop opening room");
  await expect(card.getByRole("button", { name: "Play", exact: true })).toBeEnabled();
});
