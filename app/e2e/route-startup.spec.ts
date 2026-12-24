import { test, expect } from "./test.ts";
import { isolateStorage, waitForRoom } from "./engineProbe.ts";
import { buildTutorial } from "../../games/adventure-department/game.ts";
import { buildPublicGameZip } from "../src/archive/projectArchive.ts";
import { readGameZip } from "../src/archive/gameZip.ts";

test("a game route resolves before Home starts its card previews", async ({ page }) => {
  await isolateStorage(page);
  let release!: () => void;
  let requested!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const discovery = new Promise<void>((resolve) => {
    requested = resolve;
  });
  await page.route("**/fixtures/", async (route) => {
    requested();
    await held;
    await route.fulfill({ json: [] });
  });
  try {
    await page.goto("/#play/unavailable-game");
    await discovery;
    await expect(page.getByTestId("game-zip-drop")).toBeHidden();
    release();
    await expect(page.getByTestId("game-zip-drop")).toBeVisible();
    await expect(page.getByTestId("route-note")).toHaveText(
      "That game isn't in this browser. Ask the person who shared it for the Playable game file, then use Add game.",
    );
  } finally {
    release();
  }
});

for (const [name, key] of [
  ["its library copy's address", "catalog-adventure-department-1.2.0"],
  ["an earlier version's address", "catalog-adventure-department-1.0.0"],
] as const) {
  test(`a link to a catalog game plays it in a fresh browser: ${name}`, async ({ page }) => {
    await isolateStorage(page);
    await page.route("**/fixtures/", (route) => route.fulfill({ json: [] }));
    await page.goto(`/#play/${key}`);
    await waitForRoom(page, 1, { coldBoot: true });
    await expect(page).toHaveURL(/#play\/catalog-adventure-department-1\.2\.0$/);
    await expect(page.getByTestId("route-note")).toHaveCount(0);
  });
}

test("a link to a game in the site's own list waits for the list and plays it", async ({
  page,
}) => {
  const game = await readGameZip(buildPublicGameZip(buildTutorial()));
  await isolateStorage(page);
  await page.route("**/fixtures/", (route) => route.fulfill({ json: [] }));
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requested!: () => void;
  const listed = new Promise<void>((resolve) => {
    requested = resolve;
  });
  await page.route("**/catalog.json", async (route) => {
    requested();
    await held;
    await route.fulfill({
      json: {
        format: "monotio.agi.catalog",
        version: 1,
        games: [
          {
            id: "workshop",
            version: "1.0.0",
            title: "The Hosted Workshop",
            license: "MIT",
            path: "games/workshop/",
            files: Object.keys(game.files),
          },
        ],
      },
    });
  });
  await page.route("**/games/workshop/**", (route) => {
    const bytes = game.files[new URL(route.request().url()).pathname.split("/").at(-1)!];
    return bytes ? route.fulfill({ body: Buffer.from(bytes) }) : route.fulfill({ status: 404 });
  });
  try {
    await page.goto("/#create/catalog-workshop-1.0.0");
    await listed;
    await expect(page.getByTestId("game-zip-drop")).toBeHidden();
    release();
    await waitForRoom(page, 1, { coldBoot: true });
    await expect(page.getByRole("radio", { name: "Create", exact: true })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  } finally {
    release();
  }
});

test("a link opens an installed game in Create with its parts, also after a reload", async ({
  page,
}) => {
  const { files } = await readGameZip(buildPublicGameZip(buildTutorial()));
  await isolateStorage(page);
  await page.route("**/fixtures/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/fixtures/") return route.fulfill({ json: ["workshop"] });
    if (path === "/fixtures/workshop/") return route.fulfill({ json: Object.keys(files) });
    const bytes = files[path.split("/").at(-1)!];
    return route.fulfill(bytes ? { body: Buffer.from(bytes) } : { status: 404 });
  });
  await page.goto("/#create/workshop");
  await waitForRoom(page, 1, { coldBoot: true });
  const room = page.getByTestId("parts-list").getByText("Room 1", { exact: true });
  await expect(room).toBeVisible();
  await page.reload();
  await waitForRoom(page, 1, { coldBoot: true });
  await expect(room).toBeVisible();
});
