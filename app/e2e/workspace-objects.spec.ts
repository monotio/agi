import { test, expect, reviewShot } from "./test.ts";
import { start, open } from "./pictureWorkspaceShared.ts";
import { workspaceSaved } from "./engineProbe.ts";
import type { Page } from "@playwright/test";
import type { ProjectSession } from "../src/project/projectSession.ts";
import type { WorkerQueryFn } from "../src/worker/workerProtocol.ts";
import { openParts } from "./workspaceShared.ts";

async function workingDocument(page: Page, key: string): Promise<string> {
  return page.evaluate((key) => {
    const session = (
      window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
    ).__AGI_PROJECT__.getSession();
    return String(session.workingSnapshot().read(key)?.content);
  }, key);
}

for (const [width, height] of [
  [1440, 900],
  [390, 844],
] as const) {
  test.describe(`Objects locations ${width}`, () => {
    test.use({ hasTouch: width === 390, isMobile: width === 390 });
    test(`named rooms and other numbers round-trip in Objects and Launch${width === 390 ? " @phone" : " @webkit-desktop"}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      await start(page);
      await open(page, "part-inventory");
      const table = page.getByTestId("workspace-table-editor");
      await table.getByRole("button", { name: "Add object", exact: true }).click();
      const name = table.getByRole("textbox").first();
      await name.fill("toothbrush");
      await name.press("Tab");
      // On a phone an object is a block of fields: a line between objects, none between fields.
      if (width === 390) {
        await table.getByRole("button", { name: "Add object", exact: true }).click();
        await expect(table.locator("tbody tr")).toHaveCount(2);
        const fields = Array<string>(4).fill("td 0px 0px");
        expect(
          await table.locator("tbody tr, tbody td").evaluateAll((boxes) =>
            boxes.map((box) => {
              const { borderTopWidth, borderBottomWidth } = getComputedStyle(box);
              return `${box.localName} ${borderTopWidth} ${borderBottomWidth}`;
            }),
          ),
        ).toEqual(["tr 0px 0px", ...fields, "tr 1px 0px", ...fields]);
      }
      const room = table.getByRole("combobox").first();
      // A new object lies nowhere until its room is chosen.
      await expect(room).toHaveValue("0");
      await expect(room.locator("option:checked")).toHaveText("Nowhere");
      await room.selectOption("255");
      await expect(room.locator("option:checked")).toHaveText("Carried by the player");
      await expect(room.locator('option[value="8"]')).toHaveText("Garden · Room 8");
      const fits = await room.evaluate((element) => {
        const select = element as HTMLSelectElement;
        const style = getComputedStyle(select);
        const canvas = document.createElement("canvas");
        const context = canvas.getContext("2d")!;
        context.font = style.font;
        return (
          select.clientWidth >=
          context.measureText(select.selectedOptions[0]!.text).width +
            parseFloat(style.paddingLeft) +
            parseFloat(style.paddingRight) +
            24
        );
      });
      expect(fits, "selected location label fits beside the dropdown arrow").toBe(true);
      await reviewShot(page, `objects-${width}`);
      await room.selectOption("8");
      await workspaceSaved(page);
      expect(JSON.parse(String(await workingDocument(page, "inventory")))[0].startingRoom).toBe(8);
      await room.selectOption("other");
      const number = table.getByRole("spinbutton").first();
      await number.fill("12");
      await number.press("Tab");
      await workspaceSaved(page);
      expect(JSON.parse(String(await workingDocument(page, "inventory")))[0].startingRoom).toBe(12);
      await page.reload();
      await workspaceSaved(page);
      await open(page, "part-inventory");
      await expect(room.locator("option:checked")).toHaveText("Room 12");
      await expect(number).toHaveValue("12");
      await reviewShot(page, `objects-other-${width}`);
      await open(page, "part-room:1:logic");
      await page.getByTestId("workspace-update-menu").click();
      await page.getByRole("menuitem", { name: "New launch…" }).click();
      await page.getByTestId("launch-add-row-menu").click();
      await page.getByRole("menuitem", { name: "Item", exact: true }).click();
      const location = page.getByTestId("launch-item-location");
      await expect(location.locator("option:checked")).toHaveText("Carried by the player");
      await location.selectOption("other");
      const launchNumber = page.getByRole("spinbutton", { name: "Item location number" });
      await launchNumber.fill("12");
      await launchNumber.press("Tab");
      await workspaceSaved(page);
      const world = JSON.parse(String(await workingDocument(page, "world")));
      expect(world.launches["1"].entries[0].items["0"]).toBe(12);
      await reviewShot(page, `launch-objects-other-${width}`);
      await page.reload();
      await workspaceSaved(page);
      await expect(location.locator("option:checked")).toHaveText("Room 12");
      await expect(launchNumber).toHaveValue("12");
    });
  });
}

for (const [width, height] of [
  [1280, 720],
  [390, 844],
  [844, 390],
] as const)
  test(`moving an object says that the game shows it From the beginning at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await start(page);
    const parts = page.getByTestId("parts-list");
    await parts.getByRole("button", { name: "Add an object", exact: true }).click();
    const room = page.getByTestId("workspace-table-editor").getByRole("combobox").first();
    await expect(room.locator("option:checked")).toHaveText("Nowhere");
    const lies = () =>
      page.evaluate(async () => {
        const probe = (window as unknown as { __AGI_PROJECT__: { query: WorkerQueryFn } })
          .__AGI_PROJECT__;
        return (await probe.query("state"))?.inventory[0]?.room;
      });
    const updated = page.getByTestId("workspace-updated");
    await page.getByTestId("workspace-update").click();
    await expect(updated).toContainText("Updated · kept your place");
    expect(await lies()).toBe(0);

    // A phone shows the game after an update.
    if (width !== 1280) await page.getByRole("button", { name: "Edit", exact: true }).click();
    await room.selectOption("8");
    await page.getByTestId("workspace-update").click();
    await expect(updated).toContainText("Restart from the beginning to see it");
    await reviewShot(page, `object-moved-${width}`);
    const fits = await updated.evaluate((el) => el.scrollWidth <= el.clientWidth);
    expect(fits, "the whole sentence and Undo show").toBe(true);
    expect(await lies(), "the running game keeps the object where it was").toBe(0);

    await page.getByTestId("workspace-update-menu").click();
    await page.getByRole("menuitem", { name: "From the beginning", exact: true }).click();
    await page.getByTestId("workspace-update").click();
    await expect.poll(lies).toBe(8);
  });

for (const editor of ["Objects", "Launch"] as const) {
  test(`${editor} keeps an item location awaiting blur through a saved publication @webkit-desktop`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await start(page);
    await open(page, "part-inventory");
    const table = page.getByTestId("workspace-table-editor");
    await table.getByRole("button", { name: "Add object", exact: true }).click();
    if (editor === "Launch") {
      await open(page, "part-room:1:logic");
      await page.getByTestId("workspace-update-menu").click();
      await page.getByRole("menuitem", { name: "New launch…" }).click();
      await page.getByTestId("launch-add-row-menu").click();
      await page.getByRole("menuitem", { name: "Item", exact: true }).click();
    }
    await workspaceSaved(page);
    const location =
      editor === "Objects"
        ? table.getByRole("combobox").first()
        : page.getByTestId("launch-item-location");
    await location.selectOption("other");
    const number =
      editor === "Objects"
        ? table.getByRole("spinbutton").first()
        : page.getByRole("spinbutton", { name: "Item location number" });
    await number.fill("12");
    // Publish another field while the number is still awaiting its change event.
    await page.evaluate(async (editor) => {
      const session = (
        window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
      ).__AGI_PROJECT__.getSession();
      const key = editor === "Objects" ? "inventory" : "world";
      const document = JSON.parse(String(session.workingSnapshot().read(key)!.content));
      if (editor === "Objects") document[0].name = "toothbrush";
      else document.launches["1"].entries[0].note = "Starting setup";
      await session.stage([{ key, content: JSON.stringify(document) }]);
    }, editor);
    await workspaceSaved(page);
    await expect(number).toHaveValue("12");
    await number.press("Tab");
    await workspaceSaved(page);
    const key = editor === "Objects" ? "inventory" : "world";
    const document = JSON.parse(await workingDocument(page, key));
    if (editor === "Objects") {
      expect(document[0]).toEqual({ name: "toothbrush", startingRoom: 12 });
    } else {
      expect(document.launches["1"].entries[0]).toMatchObject({
        note: "Starting setup",
        items: { "0": 12 },
      });
    }
    await page.reload();
    await workspaceSaved(page);
    await expect(number).toHaveValue("12");
    await expect(location.locator("option:checked")).toHaveText("Room 12");
  });
}

for (const width of [1280, 390] as const)
  test(`an object put in a room can be shown there at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 720 });
    await start(page);
    const objects = () => open(page, "part-inventory");
    await objects();
    const table = page.getByTestId("workspace-table-editor");
    await page.getByRole("button", { name: "Add object" }).click();
    const name = table.getByRole("textbox").first();
    await name.fill("lamp");
    await name.press("Tab");
    const show = table.getByRole("button", { name: "Show it in the room…", exact: true });
    await expect(show, "an object that lies nowhere has no room to be shown in").toHaveCount(0);
    await table.getByRole("combobox").first().selectOption("255");
    await expect(show, "nor has one that the player carries").toHaveCount(0);
    await table.getByRole("combobox").first().selectOption("8");
    await expect(show).toBeVisible();
    await reviewShot(page, `object-unseen-${width}`);
    await show.click();
    const form = page.getByTestId("workspace-guided-form");
    await expect(form).toContainText("Thing to pick up");
    await expect(form.getByLabel("What is it called?", { exact: true })).toHaveValue("lamp");
    await reviewShot(page, `object-show-${width}`);
    await form.getByRole("button", { name: "Add", exact: true }).click();
    await expect(form).toBeHidden();
    await workspaceSaved(page);
    expect(await workingDocument(page, "logic:8")).toContain("get(i0);");
    expect(JSON.parse(await workingDocument(page, "inventory"))).toEqual([
      { name: "lamp", startingRoom: 8 },
    ]);
    await objects();
    await expect(table.getByRole("combobox")).toHaveCount(1);
    await expect(show).toHaveCount(0);
  });

for (const [width, height] of [
  [1280, 720],
  [390, 844],
] as const)
  test(`typing names an object added from the list of parts at ${width}${width === 390 ? " @phone" : ""}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await start(page);
    const table = page.getByTestId("workspace-table-editor");
    // OBJECTS opens for the first one, and is open already for the second.
    for (const [index, name] of ["lamp", "rope"].entries()) {
      await openParts(page);
      await page.getByRole("button", { name: "Add an object", exact: true }).click();
      const field = table.getByRole("textbox").nth(index);
      await expect(field).toBeFocused();
      await page.keyboard.type(name);
      await expect(field).toHaveValue(name);
      await page.keyboard.press("Tab");
    }
  });

test("typing names a new object @webkit-desktop", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await start(page);
  await open(page, "part-inventory");
  const table = page.getByTestId("workspace-table-editor");
  for (const [index, name] of ["lamp", "rope"].entries()) {
    await table.getByRole("button", { name: "Add object", exact: true }).click();
    const field = table.getByRole("textbox").nth(index);
    await expect(field).toBeFocused();
    await page.keyboard.type(name);
    await expect(field).toHaveValue(name);
    await page.keyboard.press("Tab");
  }
  await workspaceSaved(page);
  const objects = JSON.parse(await workingDocument(page, "inventory")) as { name: string }[];
  expect(objects.map((object) => object.name)).toEqual(["lamp", "rope"]);
});

test("names still being typed when the tab closes are kept @webkit-desktop", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await start(page);
  await open(page, "part-inventory");
  const objectName = (tab: Page) =>
    tab.getByTestId("workspace-table-editor").getByRole("textbox").first();
  await page.getByRole("button", { name: "Add object", exact: true }).click();
  await expect(objectName(page)).toBeFocused();
  await page.keyboard.type("key");
  const address = page.url();
  await page.close({ runBeforeUnload: true });

  const second = await context.newPage();
  await second.setViewportSize({ width: 1280, height: 720 });
  await second.goto(address);
  await expect(objectName(second)).toHaveValue("key");
  await reviewShot(second, "object-name-reopened");
  await second.getByRole("button", { name: "Add a room", exact: true }).click();
  await expect(second.getByTestId("room-rename-input")).toBeFocused();
  await second.keyboard.type("Moonlit grove");
  await second.close({ runBeforeUnload: true });

  const third = await context.newPage();
  await third.setViewportSize({ width: 1280, height: 720 });
  await third.goto(address);
  await expect(third.getByTestId("parts-list")).toContainText("Moonlit grove");
});

// WebKit can crash when a text field loses the cursor while the page closes.
test("a page that goes away stores the typed name and leaves the cursor where it is @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await start(page);
  await page.getByRole("button", { name: "Add a room", exact: true }).click();
  const name = page.getByTestId("room-rename-input");
  await expect(name).toBeFocused();
  await page.keyboard.type("Moonlit grove");
  const moved = await page.evaluate(() => {
    let left = false;
    document.addEventListener("focusout", () => (left = true), { once: true });
    window.dispatchEvent(new PageTransitionEvent("pagehide"));
    return left;
  });
  expect(moved).toBe(false);
  await expect(page.getByTestId("parts-list")).toContainText("Moonlit grove");
});

test("a page that the browser sets aside comes back with its name field open and its code editor ready @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page);
  const setAside = () =>
    page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
  await page.getByRole("button", { name: "Add a room", exact: true }).click();
  const name = page.getByTestId("room-rename-input");
  await expect(name).toBeFocused();
  await page.keyboard.type("Moon");
  await setAside();
  await page.keyboard.type("lit grove");
  await expect(name).toHaveValue("Moonlit grove");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("parts-list")).toContainText("Moonlit grove");

  await open(page, "part-room:1:logic");
  const code = page.getByTestId("workspace-logic-editor").filter({ visible: true });
  await code.locator("textarea.inputarea").focus();
  await setAside();
  await page.keyboard.press("ControlOrMeta+f");
  await expect(page.getByRole("textbox", { name: "Find", exact: true })).toBeFocused();
});

test("a page that goes away stores a valid typed room number, skips an invalid one, and keeps the cursor @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await start(page);
  await open(page, "part-inventory");
  const table = page.getByTestId("workspace-table-editor");
  await table.getByRole("button", { name: "Add object", exact: true }).click();
  await table.getByRole("combobox").first().selectOption("other");
  const number = table.getByRole("spinbutton").first();
  await number.click();
  await page.keyboard.type("12");
  await expect(number).toBeFocused();
  const pageHide = () =>
    page.evaluate(() => {
      let left = false;
      let changed = false;
      const active = document.activeElement;
      document.addEventListener("focusout", () => (left = true), { once: true });
      active?.addEventListener("change", () => (changed = true), { once: true });
      window.dispatchEvent(new PageTransitionEvent("pagehide"));
      return { left, changed };
    });
  expect(await pageHide()).toEqual({ left: false, changed: true });
  await expect(number).toBeFocused();
  expect(JSON.parse(await workingDocument(page, "inventory"))[0].startingRoom).toBe(12);

  // An out-of-range or cleared number is half-typed and must not overwrite the stored room.
  for (const invalid of ["999", ""]) {
    await number.fill(invalid);
    await expect(number).toBeFocused();
    expect(await pageHide()).toEqual({ left: false, changed: false });
    await expect(number).toBeFocused();
    expect(JSON.parse(await workingDocument(page, "inventory"))[0].startingRoom).toBe(12);
  }

  // A step only says how far the arrows go, as for the length of a note: 12 is no half-typed number.
  await number.evaluate((field: HTMLInputElement) => (field.step = "5"));
  await number.fill("12");
  expect(await pageHide()).toEqual({ left: false, changed: true });
});

test("a page that goes to the back keeps the typed name and the cursor, as one Undo", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await start(page);
  await open(page, "part-inventory");
  const field = page.getByTestId("workspace-table-editor").getByRole("textbox");
  await page.getByRole("button", { name: "Add object", exact: true }).click();
  await expect(field).toBeFocused();
  await page.keyboard.type("lamp");
  const show = (visibility: string) =>
    page.evaluate((value) => {
      Object.defineProperty(document, "visibilityState", { value, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }, visibility);
  await show("hidden");
  expect(await workingDocument(page, "inventory")).toContain('"lamp"');
  await show("visible");
  await expect(field).toBeFocused();
  await page.keyboard.press("Tab");
  await workspaceSaved(page);
  await page.getByTestId("workspace-undo").click();
  await expect(field).toHaveValue("Object");
});
