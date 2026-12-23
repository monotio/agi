import { AxeBuilder } from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { DEADLINES } from "./deadlines.ts";
import { enterCreateMode, isolateStorage, waitForRoom } from "./engineProbe.ts";
import { expect, test } from "./test.ts";

/**
 * Every control in Create can be seen and pressed: nothing lies over its middle, its icon or its
 * text, nothing cuts it off, and scrolling reaches it. One visit opens each editor of a new Starter
 * at a 13-inch laptop's size and on a phone, and audits the editor's accessibility there.
 */
const EDITORS: readonly { name: string; part: string; shows: string; lens?: string }[] = [
  { name: "LOGIC", part: "room:1:logic", shows: ".view-line" },
  { name: "PICTURE Visual", part: "room:1:picture:1", shows: ".studio__stage", lens: "Visual" },
  {
    name: "PICTURE Priority",
    part: "room:1:picture:1",
    shows: '[data-tool="edge"]',
    lens: "Priority",
  },
  { name: "VIEW", part: "view:0", shows: ".timeline__cel" },
  { name: "SOUND", part: "sound:1", shows: '[data-testid="sound-grid"]' },
  { name: "WORDS", part: "words", shows: ".chip-remove" },
  { name: "OBJECTS", part: "inventory", shows: '[data-testid="workspace-table-editor"]' },
  { name: "Game state", part: "state", shows: '[data-testid="workspace-state"]' },
  { name: "Problems", part: "problems", shows: '[data-testid="workspace-problems"]' },
  { name: "Messages", part: "messages", shows: '[data-testid="workspace-messages"]' },
  { name: "Notes", part: "notes", shows: ".workspace-notes" },
];

/** Findings this check starts with. Remove a line with its fix; add one only with a reason. */
const KNOWN_REACH: readonly { finding: RegExp; reason: string }[] = [
  {
    finding: /^button\.timeline__more "Loop \d+ actions" is covered by button\.timeline__cel/,
    reason: "A mirrored loop's heading is wider than its column, so its menu runs under cel 0.",
  },
  {
    finding:
      /^button\.\S+ "(Preview|Onion skin|More)" is cut off [23] px at the top by div\.view-studio/,
    reason: "The VIEW options bar is 40 px high and a touch button 44, so its edges are cut.",
  },
  {
    finding: /^button\.chip-move "Move to… .+" is covered by button\.chip-remove/,
    reason: "On a touch screen a WORDS chip's two buttons overlap at the edge of the Move icon.",
  },
];
const KNOWN_AUDIT: readonly { rule: string; target: RegExp; reason: string }[] = [
  {
    rule: "aria-required-children",
    target: /\.project-tabs$/,
    reason: "Each document tab's Close button sits inside the tab list.",
  },
  {
    rule: "aria-required-children",
    target: /\.walk-panel__legend$/,
    reason: "The legend's explain button sits directly in its list.",
  },
  {
    rule: "label-content-name-mismatch",
    target: /\.values__swatch--priority$/,
    reason: "The swatch shows None and is named by its Priority value.",
  },
  {
    rule: "target-size",
    target: /^button\[aria-label="(Move to…|Remove) /,
    reason: "The overlapping buttons of a WORDS chip on a touch screen, as above.",
  },
];

async function openStarter(page: Page): Promise<void> {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await waitForRoom(page, 1, { coldBoot: true });
  await enterCreateMode(page);
}

for (const [width, height] of [
  [1280, 720],
  [390, 844],
] as const)
  test.describe(`at ${width}×${height}`, () => {
    test.use({ viewport: { width, height }, hasTouch: width === 390 });

    test("every editor's controls are uncovered, whole and reachable", async ({ page }) => {
      await openStarter(page);
      const parts = page.getByTestId("parts-list");
      const toggle = page.getByTestId("workspace-parts");
      const surface = page.getByTestId("workspace-editor");
      for (const editor of EDITORS) {
        const name = `${editor.name} at ${width}×${height}`;
        // The button knows before the list is drawn, while Create still opens.
        if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
        await parts.getByTestId(`part-${editor.part}`).click();
        if (editor.lens) await surface.getByRole("radio", { name: editor.lens }).click();
        await expect(surface.locator(editor.shows).filter({ visible: true }).first()).toBeVisible({
          timeout: DEADLINES.editor,
        });
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({
          path: test.info().outputPath(`${editor.name.replaceAll(" ", "-")}-${width}.png`),
          scale: "css",
        });
        const reach = (await unreachableControls(page)).filter(
          (line) => !KNOWN_REACH.some(({ finding }) => finding.test(line)),
        );
        expect.soft(reach, name).toEqual([]);
        // Monaco draws the LOGIC text and its own widgets; its themes set their contrast.
        const { violations } = await new AxeBuilder({ page })
          .include('[data-testid="workspace-editor"]')
          .exclude(".monaco-editor")
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
          .analyze();
        const audit = violations.flatMap(({ id, nodes }) =>
          nodes
            .map((node) => node.target.join(" "))
            .filter(
              (target) =>
                !KNOWN_AUDIT.some((known) => known.rule === id && known.target.test(target)),
            )
            .map((target) => `${id}: ${target}`),
        );
        expect.soft(audit, `${name}, accessibility`).toEqual([]);
      }
    });
  });

/**
 * One line for each visible control that is squeezed to a sliver, covered or cut off. The scan
 * scrolls only the boxes a person can scroll, because a script can also move a box that clips.
 */
function unreachableControls(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const CONTROLS =
      "button, a[href], input, select, textarea, summary, " +
      ["button", "radio", "checkbox", "switch", "tab", "menuitem", "option", "treeitem", "slider"]
        .map((role) => `[role="${role}"]`)
        .join(", ");
    /** Pixels a box may lose to a border or to rounding. */
    const SLACK = 1;
    /** Narrower than this, a person sees a line and not a control. */
    const SLIVER = 8;
    const frame = () => new Promise((done) => requestAnimationFrame(done));

    function describe(element: Element): string {
      const text = element.textContent!.trim().replaceAll(/\s+/g, " ").slice(0, 40);
      const name = element.getAttribute("aria-label") ?? text;
      const kind = [element.localName, ...element.classList].slice(0, 2).join(".");
      return name ? `${kind} "${name}"` : kind;
    }

    /** The boxes that clip `element`, innermost first. An absolute box escapes a static one. */
    function* clippers(element: Element): Generator<HTMLElement> {
      let { position } = getComputedStyle(element);
      for (let box = element.parentElement; box; box = box.parentElement) {
        const style = getComputedStyle(box);
        const holds = style.transform !== "none" || style.contain.includes("paint");
        if (
          !holds &&
          (position === "fixed" || (position === "absolute" && style.position === "static"))
        )
          continue;
        position = style.position;
        if (style.overflowX !== "visible" || style.overflowY !== "visible") yield box;
      }
    }

    const AXES = [
      ["left", "right", "clientLeft", "clientWidth", "scrollLeft", "scrollWidth", "overflowX"],
      ["top", "bottom", "clientTop", "clientHeight", "scrollTop", "scrollHeight", "overflowY"],
    ] as const;
    /**
     * Scroll `control` to the middle of every box a person can scroll. Answers how much of it a box
     * still cuts off, or "hidden" when that box shows nothing at all.
     */
    async function cut(control: Element): Promise<string | undefined> {
      let scrolled = false;
      for (const box of clippers(control)) {
        if (box.clientWidth <= 2 || box.clientHeight <= 2) return "hidden";
        const style = getComputedStyle(box);
        for (const [start, end, border, size, scroll, content, overflow] of AXES) {
          const edge = box.getBoundingClientRect()[start] + box[border];
          const rect = control.getBoundingClientRect();
          const scrolls = /auto|scroll/.test(style[overflow]);
          const from = scrolls ? edge - box[scroll] : edge;
          const to = from + box[scrolls ? content : size];
          const before = from - rect[start];
          const after = rect[end] - to;
          if (before > SLACK || after > SLACK)
            return `${Math.round(Math.max(before, after))} px at the ${before > after ? start : end} by ${describe(box)}`;
          if (!scrolls) continue;
          const at = box[scroll];
          box[scroll] += (rect[start] + rect[end]) / 2 - (edge + box[size] / 2);
          scrolled ||= box[scroll] !== at;
        }
      }
      // Controls that follow the scroll position, such as a "more" arrow, settle a frame later.
      if (scrolled) await frame().then(frame);
      const rect = control.getBoundingClientRect();
      const outside =
        rect.left < -SLACK ||
        rect.top < -SLACK ||
        rect.right > innerWidth + SLACK ||
        rect.bottom > innerHeight + SLACK;
      return outside ? "by the window" : undefined;
    }

    /** What the control shows, each with the element that draws it: icons and lines of text. */
    function shown(control: Element): [Element, DOMRect][] {
      const found: [Element, DOMRect][] = [];
      for (const icon of control.querySelectorAll("svg, img, canvas"))
        found.push([icon, icon.getBoundingClientRect()]);
      const lines = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
      for (let node = lines.nextNode(); node; node = lines.nextNode()) {
        if (!node.textContent!.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) found.push([node.parentElement!, rect]);
      }
      return found.length ? found : [[control, control.getBoundingClientRect()]];
    }

    const clear = (colour: string) => /^rgba\(.*, 0\)$/.test(colour);
    function paints(element: Element): boolean {
      const style = getComputedStyle(element);
      return (
        element.matches("img, canvas, video, svg *") ||
        !clear(style.backgroundColor) ||
        style.backgroundImage !== "none" ||
        (parseFloat(style.borderTopWidth) > 0 && !clear(style.borderTopColor)) ||
        [...element.childNodes].some((node) => node.nodeType === 3 && node.textContent!.trim())
      );
    }

    const STEPS = [0.1, 0.3, 0.5, 0.7, 0.9];
    /** The elements over the control's middle or over anything it shows. */
    function covers(control: Element, passThrough: ReadonlySet<Element>): Element[] {
      const found = new Set<Element>();
      const probe = (owner: Element, x: number, y: number): void => {
        const stack = document.elementsFromPoint(x, y);
        // The owner is absent where its own text or icon is clipped or folded away.
        if (!stack.includes(owner)) return;
        for (const top of stack) {
          if (control.contains(top) || top.contains(control)) return;
          if (top instanceof HTMLLabelElement && top.control === control) return;
          if (!passThrough.has(top) || paints(top)) return void found.add(top);
        }
      };
      const box = control.getBoundingClientRect();
      probe(control, box.x + box.width / 2, box.y + box.height / 2);
      for (const [owner, rect] of shown(control))
        for (const x of STEPS)
          for (const y of STEPS) probe(owner, rect.x + rect.width * x, rect.y + rect.height * y);
      return [...found];
    }

    const controls = [...document.querySelectorAll<HTMLElement>(CONTROLS)].filter(
      (control) =>
        // One pixel square is a control for screen readers only.
        Math.max(control.offsetWidth, control.offsetHeight) > 1 &&
        control.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
        !control.closest("[inert], .monaco-editor"),
    );
    // Decoration over a control hides it although clicks pass through, so while the scan looks for
    // what lies on top, every element answers the hit test.
    const passThrough = new Set(
      [...document.querySelectorAll("*")].filter(
        (element) => getComputedStyle(element).pointerEvents === "none",
      ),
    );
    const solid = document.createElement("style");
    solid.textContent = "* { pointer-events: auto !important }";
    document.head.append(solid);
    const problems: string[] = [];
    try {
      for (const control of controls) {
        const box = await cut(control);
        // Scrolling can also retire a control, such as the last "more" arrow.
        if (box === "hidden" || !control.checkVisibility()) continue;
        const { width, height } = control.getBoundingClientRect();
        if (Math.min(width, height) < SLIVER)
          problems.push(`${describe(control)} is squeezed to ${width} by ${height} pixels`);
        else if (box) problems.push(`${describe(control)} is cut off ${box}`);
        else
          for (const cover of covers(control, passThrough).slice(0, 1))
            problems.push(`${describe(control)} is covered by ${describe(cover)}`);
      }
    } finally {
      solid.remove();
    }
    return problems;
  });
}
