import { providerReply } from "../../test/provider-stream.ts";
import { expect, test } from "./test.ts";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildZip } from "../src/archive/zip.ts";
import {
  configureAi,
  enterCreateMode,
  openGameOptions,
  openWorkspaceAgent,
} from "./engineProbe.ts";

function zipGame(logics: Record<number, string>): Buffer {
  const game = createContainer();
  for (const [num, source] of Object.entries(logics)) {
    game.putResource(
      "logic",
      Number(num),
      assembleLogic(source, { dictionary: new Map() }).payload,
    );
  }
  return Buffer.from(
    buildZip(
      [...game.files]
        .map(([name, data]) => ({ name, data }))
        .concat([{ name: "WORDS.TOK", data: new Uint8Array(52) }]),
    ),
  );
}

test("Download dialog suppresses false warnings on complete games and offers Seal unbuilt exits when missing @webkit-desktop", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });

  // 1. Complete game: Room 1 <-> Room 2, zero unbuilt exits.
  const completeZip = zipGame({
    0: "if (equaln(v0, 0)) { new.room(1); } call.v(v0); return;",
    1: "if (isset(f5)) { accept.input(); } if (equaln(v2, 2)) { new.room(2); } return;",
    2: "if (isset(f5)) { accept.input(); } if (equaln(v2, 4)) { new.room(1); } return;",
  });
  await page.goto("/");
  await page.getByTestId("game-zip-input").setInputFiles({
    name: "complete-game.zip",
    mimeType: "application/zip",
    buffer: completeZip,
  });
  await page.getByTestId("btn-resume-cached").click();
  await expect(page.getByTestId("settings-menu")).toBeVisible();
  await openGameOptions(page, "settings-menu");
  await page.getByTestId("btn-download-game").click();
  const completeDialog = page.getByTestId("settings-download-dialog");
  await expect(completeDialog).toBeVisible();
  await expect(
    completeDialog.getByRole("heading", { name: "Download", exact: true }),
  ).toBeVisible();
  await expect(completeDialog.getByTestId("export-library-game")).toContainText(
    "Standard Sierra AGI files",
  );
  await expect(completeDialog.getByTestId("export-work-in-progress")).toHaveCount(0);
  await completeDialog.getByTestId("download-cancel").click();
  await expect(completeDialog).toBeHidden();

  // 2. Unfinished game: Room 1 exits to missing Room 4.
  await page.getByRole("button", { name: "Back to library" }).click();
  const unfinishedZip = zipGame({
    0: "if (equaln(v0, 0)) { new.room(1); } call.v(v0); return;",
    1: "if (isset(f5)) { accept.input(); } if (equaln(v2, 2)) { new.room(4); } return;",
  });
  await page.getByTestId("game-zip-input").setInputFiles({
    name: "unfinished-game.zip",
    mimeType: "application/zip",
    buffer: unfinishedZip,
  });
  await page
    .locator("article")
    .filter({ hasText: "unfinished-game" })
    .getByRole("button", { name: "Play", exact: true })
    .click();
  await expect(page.getByRole("heading", { name: "unfinished-game", level: 1 })).toBeVisible();
  await openGameOptions(page, "settings-menu");
  await page.getByTestId("btn-download-game").click();
  const warnDialog = page.getByTestId("settings-download-dialog");
  await expect(warnDialog).toBeVisible();
  await expect(warnDialog.getByTestId("export-work-in-progress")).toContainText("Room 4");
  await page.screenshot({ path: testInfo.outputPath("download-dialog-warning.png") });

  // Clicking "Ask Agent to seal unfinished exits" closes Download and prefills Agent in Create mode.
  await warnDialog.getByTestId("seal-unbuilt-exits").click();
  await expect(warnDialog).toBeHidden();
  await expect(page.getByTestId("agent-message")).toBeVisible();
  await expect(page.getByTestId("agent-message")).toHaveValue(/LOGIC 1 -> Room 4/);
});

test("Agent activity feed scrolls inside a bounded container without pushing Stop off screen @webkit-desktop", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const archive = zipGame({
    0: "if (equaln(v0, 0)) { new.room(1); } call.v(v0); return;",
    1: "if (isset(f5)) { accept.input(); } return;",
  });

  let requests = 0;
  let releaseSecond!: () => void;
  const holdSecond = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });

  await page.route("**/api/openai/v1/responses", async (route) => {
    const reqNum = ++requests;
    if (reqNum === 2) await holdSecond;
    try {
      await route.fulfill(
        providerReply("openai", {
          id: `scroll-${reqNum}`,
          usage: { input_tokens: 500, output_tokens: 150 },
          output:
            reqNum === 1
              ? [
                  {
                    type: "message",
                    role: "assistant",
                    content: [
                      {
                        type: "output_text",
                        text: "Inspecting room logic, words, and authoring guides to plan the animation update.",
                      },
                    ],
                  },
                  ...Array.from({ length: 14 }, (_, i) => ({
                    type: "function_call" as const,
                    call_id: `read-logic-${i}`,
                    name: i % 2 === 0 ? "read_logic" : "read_words",
                    arguments:
                      i % 2 === 0
                        ? JSON.stringify({ num: i % 4 === 0 ? 0 : 1, offset: null, limit: null })
                        : JSON.stringify({ prefix: null, exact: null, offset: 0, limit: 20 }),
                  })),
                  {
                    type: "function_call",
                    call_id: "guide-1",
                    name: "read_authoring_guide",
                    arguments: JSON.stringify({ topic: "views-loops-and-cels" }),
                  },
                  {
                    type: "function_call",
                    call_id: "guide-2",
                    name: "read_authoring_guide",
                    arguments: JSON.stringify({ topic: "views-loops-and-cels" }),
                  },
                ]
              : [
                  {
                    type: "message",
                    role: "assistant",
                    content: [{ type: "output_text", text: "Inspection complete." }],
                  },
                ],
        }),
      );
    } catch {
      // Page closed before delayed response.
    }
  });

  await page.goto("/");
  await configureAi(page, { provider: "openai", key: "sk-scroll-test" });
  await page.getByTestId("game-zip-input").setInputFiles({
    name: "scroll-test.zip",
    mimeType: "application/zip",
    buffer: archive,
  });
  await page.getByTestId("btn-resume-cached").click();
  await enterCreateMode(page);
  await openWorkspaceAgent(page);
  await page.getByTestId("agent-message").fill("Inspect all room resources thoroughly.");
  await page.getByRole("button", { name: "Send", exact: true }).click();

  const details = page.getByTestId("agent-stream-progress");
  await expect(details).toBeVisible();
  await details.locator("summary").click();
  await expect(page.getByTestId("agent-activity-feed")).toContainText("Read authoring guide");
  await expect(page.getByTestId("agent-activity-feed")).toContainText("×2");
  await expect(page.getByTestId("agent-activity-feed")).toContainText("Read logic 0");
  await expect(page.getByTestId("agent-stop")).toBeInViewport();
  await expect(page.getByTestId("agent-spent")).toBeInViewport();

  const metrics = await page.evaluate(() => {
    const body = document.querySelector<HTMLElement>('[data-testid="agent-stream-body"]');
    if (!body) return null;
    const style = getComputedStyle(body);
    return {
      overflowY: style.overflowY,
      overscrollY: style.overscrollBehaviorY,
      scrollHeight: body.scrollHeight,
      clientHeight: body.clientHeight,
    };
  });
  expect(metrics).not.toBeNull();
  expect(metrics!.overflowY).toBe("auto");
  expect(metrics!.overscrollY).toBe("contain");
  expect(metrics!.scrollHeight).toBeGreaterThan(metrics!.clientHeight);

  await page.screenshot({ path: testInfo.outputPath("agent-activity-scroll.png") });
  releaseSecond();
  await expect(page.getByTestId("agent-stream-progress")).toBeHidden();
});
