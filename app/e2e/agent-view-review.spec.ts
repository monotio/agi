import { test, expect } from "./test.ts";
import {
  agentAsksFirst,
  configureAi,
  isolateStorage,
  openWorkspaceAgent,
  waitForRoom,
} from "./engineProbe.ts";
import { STARTER_EGO_VIEW_SOURCE } from "../../src/authoring/starterProject.ts";
import { providerReply } from "../../test/provider-stream.ts";

// A six-cel proposal for a four-cel walk. Loop 1 mirrors the edit and 2 and 3 stay untouched.
const proposal = STARTER_EGO_VIEW_SOURCE.replace(
  "loop 0 stand_r stride_r pass_r stride_r",
  `cel reach_r 9 23 5
..000....
.00000...
.000CC...
.00C0C...
.00CCC...
..0CC....
...CC....
..EEE....
..EEE6...
..6666...
.6EEE6...
.CEEEE...
..EEE.C..
..1111...
..1111...
..11.1...
.11..11..
.11...1..
.11...1..
.11...11.
.1.....1.
.1.....1.
.00....00
endcel
loop 0 stand_r reach_r pass_r stand_r stride_r pass_r`,
).replace(
  "..333..\n..3333.\n..3333.\n..3333.\n..3C33.\n..3C33.",
  "..EEE..\n..EEEE.\n..EEEE.\n..EEEE.\n..ECEE.\n..ECEE.",
);

for (const [width, height, tag] of [
  [1440, 900, "@webkit-desktop"],
  [390, 844, "@phone"],
] as const) {
  test(`compare four and six cels before applying a walk at ${width} ${tag}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.clock.install();
    await isolateStorage(page);
    await agentAsksFirst(page);
    await page.goto("/");
    await configureAi(page, { provider: "openai", key: "test-placeholder" });
    let requests = 0;
    await page.route("**/api/openai/v1/responses", async (route) => {
      await route.fulfill(
        providerReply("openai", {
          id: `walk-${++requests}`,
          output:
            requests === 1
              ? [0, 23, 24].map((num) => ({
                  type: "function_call" as const,
                  name: "write_view",
                  call_id: "walk-" + num,
                  arguments: JSON.stringify({ num, source: proposal }),
                }))
              : [
                  {
                    type: "message",
                    role: "assistant",
                    content: [{ type: "output_text", text: "Try the six-cel walk." }],
                  },
                ],
        }),
      );
    });
    await page.goto("/#create-adventure");
    await page.getByTestId("local-create-kind-starter").click();
    await page.getByRole("button", { name: "Start building", exact: true }).click();
    await waitForRoom(page, 1, { coldBoot: true });
    await openWorkspaceAgent(page);
    await page.getByTestId("agent-message").fill("Give the hero a six-cel walk");
    await page.getByTestId("agent-send").click();
    const views = page.getByTestId("agent-review").getByTestId("agent-view-review");
    const view = views.first();
    await expect(view).toBeVisible();
    const button = (name: string) => view.getByRole("button", { name, exact: true });
    const frame = (side: string, index: number) => button(`Select ${side} cel ${index}`);
    const selected = (side: string, index: number) =>
      expect(frame(side, index)).toHaveAttribute("aria-pressed", "true");
    await expect(button("Play animation")).toBeVisible();
    await expect(button("Loop 1 changed")).toBeVisible();
    await expect(button("Loop 2")).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("initial.png") });
    await selected("Before", 0);
    await selected("After", 0);
    expect(await view.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    for (let i = 0; i < 4; i++) await button("Next cel").click();
    await selected("Before", 0);
    await selected("After", 4);
    await expect(view.getByRole("button", { name: /in the VIEW editor/ })).toBeDisabled();
    await button("Previous cel").click();
    await selected("Before", 3);
    await selected("After", 3);
    await frame("After", 1).click();
    await selected("Before", 3);
    await selected("After", 1);
    const before = await view.getByRole("img", { name: /Before, loop 0, cel 3/ }).boundingBox();
    const after = await view.getByRole("img", { name: /After, loop 0, cel 1/ }).boundingBox();
    expect(before!.x + before!.width).toBeLessThan(after!.x);
    expect(before!.width / 14).toBeCloseTo(before!.height / 24, 1);
    expect(after!.width / 18).toBeCloseTo(before!.height / 24, 1);
    expect(after!.y + after!.height).toBeCloseTo(before!.y + before!.height, 0);
    await view.screenshot({ path: test.info().outputPath("compare.png") });
    await button("Overlay").click();
    await expect(button("Overlay")).toHaveAttribute("aria-pressed", "true");
    await view.screenshot({ path: test.info().outputPath("overlay.png") });
    await view.getByRole("combobox", { name: "Animation speed" }).selectOption({ label: "3 fps" });
    const firstStage = view.getByRole("figure").first();
    if (width === 390) {
      await view
        .locator(".view-review__controls")
        .evaluate((el) => el.scrollIntoView({ block: "start" }));
      await expect(button("Play animation")).toBeInViewport({ ratio: 0.9 });
      await expect(firstStage).not.toBeInViewport();
    }
    await button("Play animation").click();
    await expect(firstStage).toBeInViewport();
    await expect(frame("After", 1)).toHaveAttribute("aria-pressed", "false");
    // Scrolling down to another change suspends both clocks. Returning
    // resumes the same pair of loops without another click.
    const stages = view.getByRole("img", { name: /(?:Before|After), loop 0, cel/ });
    await expect(stages).toHaveCount(2);
    await expect(views).toHaveCount(3);
    await views.last().evaluate((el) => el.scrollIntoView({ block: "end" }));
    await expect(firstStage).not.toBeInViewport();
    const poses = () =>
      stages.evaluateAll((images) => images.map((img) => img.getAttribute("alt")));
    const held = await poses();
    await page.clock.runFor(800);
    expect(await poses()).toEqual(held);
    await stages.first().scrollIntoViewIfNeeded();
    await expect(stages.first()).toBeInViewport();
    await expect.poll(async () => (await poses()).every((p, i) => p !== held[i])).toBe(true);
    await button("Pause animation").click();
    await expect(button("Play animation")).toBeVisible();
    await firstStage.scrollIntoViewIfNeeded();
    const paused = await poses();
    await page.clock.runFor(800);
    expect(await poses()).toEqual(paused);

    // Focusing the selected cel holds the animation so the arrow keys start there.
    await button("Play animation").click();
    const beforeCels = view.getByRole("group", { name: "Before cels" });
    const focusedName = await beforeCels.evaluate((group) => {
      const cel = group.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
      const name = cel?.getAttribute("aria-label");
      if (!cel || !name) throw new Error("Expected a selected, labelled Before cel");
      cel.focus();
      return name;
    });
    const focusedCel = beforeCels.getByRole("button", { name: focusedName, exact: true });
    await expect(focusedCel).toHaveAttribute("aria-pressed", "true");
    await expect(focusedCel).toBeFocused();
    const focused = await poses();
    await page.clock.runFor(800);
    await expect(button("Play animation")).toBeVisible();
    await expect(focusedCel).toHaveAttribute("aria-pressed", "true");
    await expect(focusedCel).toBeFocused();
    expect(await poses()).toEqual(focused);
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowRight");
    await selected("Before", 1);
    await expect(frame("Before", 1)).toBeFocused();
    await view.getByRole("button", { name: /^Loop 1\b/ }).click();
    await selected("Before", 0);
    await selected("After", 0);
    await expect(page.getByTestId("agent-approve")).toBeEnabled();
    expect(requests).toBe(2);
  });
}
