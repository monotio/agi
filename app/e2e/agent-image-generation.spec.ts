import { expect, test } from "./test.ts";
import {
  agentAsksFirst,
  isolateStorage,
  openAiSettings,
  openWorkspaceAgent,
} from "./engineProbe.ts";
import { providerReply } from "../../test/provider-stream.ts";
import { encodePngRgba } from "../../src/creative/composite.ts";

function makeVisualRoomPng(): string {
  const w = 160;
  const h = 112;
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const off = (y * w + x) * 4;
      if (x >= 60 && x <= 95 && y >= 15 && y <= 92) rgba.set([170, 0, 0, 255], off);
      else if (y < 42) rgba.set([0, 0, 170, 255], off);
      else rgba.set([0, 170, 0, 255], off);
    }
  }
  return Buffer.from(encodePngRgba(w, h, rgba)).toString("base64");
}

function makeDepthMapPng(): string {
  const w = 160;
  const h = 112;
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const floor = y < 42 ? 0 : Math.round(50 + ((y - 42) / (h - 43)) * 160);
    for (let x = 0; x < w; x++) {
      const d = x >= 60 && x <= 95 && y >= 15 && y <= 92 ? 190 : floor;
      rgba.set([d, d, d, 255], (y * w + x) * 4);
    }
  }
  return Buffer.from(encodePngRgba(w, h, rgba)).toString("base64");
}

function makeCelSheetPng(): string {
  const w = 160;
  const h = 40;
  const rgba = new Uint8Array(w * h * 4);
  for (let frame = 0; frame < 4; frame++) {
    const left = 8 + frame * 38;
    for (let y = 6; y < 34; y++) {
      for (let x = left; x < left + 16; x++) {
        rgba.set(y < 14 ? [255, 85, 255, 255] : [0, 170, 170, 255], (y * w + x) * 4);
      }
    }
  }
  return Buffer.from(encodePngRgba(w, h, rgba)).toString("base64");
}

test("workspace agent autonomously generates room art with depth priority and transparent view cels via Nano Banana 3 @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await isolateStorage(page);
  await agentAsksFirst(page);
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill("Gemini Autonomous Art");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("input-line")).toBeEnabled();

  await openAiSettings(page);
  const dialog = page.getByTestId("ai-settings-dialog");
  await dialog.getByTestId("provider-select").selectOption("gemini");
  await dialog.getByTestId("api-key-input").fill("gemini-autonomous-test-key");
  await dialog.getByTestId("task-budget").fill("5");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();

  const imageBodies: Record<string, unknown>[] = [];
  await page.route(
    "**/api/test-gemini-images/v1beta/models/gemini-nano-banana-3:generateContent",
    async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      imageBodies.push(body);
      const genCfg = body["generationConfig"] as Record<string, unknown>;
      const imgCfg = genCfg["imageConfig"] as Record<string, unknown>;
      const contents = body["contents"] as { parts: Record<string, unknown>[] }[];
      const hasInlineInput = contents[0]!.parts.some((p) => "inlineData" in p);
      const isTransparent = imgCfg["background"] === "TRANSPARENT";
      const data = isTransparent
        ? makeCelSheetPng()
        : hasInlineInput
          ? makeDepthMapPng()
          : makeVisualRoomPng();
      await route.fulfill({
        json: {
          responseId: `resp-nb3-${imageBodies.length}`,
          candidates: [
            {
              content: { role: "model", parts: [{ inlineData: { mimeType: "image/png", data } }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 1000,
            candidatesTokenCount: 1120,
            thoughtsTokenCount: 200,
            totalTokenCount: 2320,
            promptTokensDetails: [{ modality: "TEXT", tokenCount: 1000 }],
            candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1120 }],
          },
        },
      });
    },
  );

  let llmTurn = 0;
  await page.route(
    "**/api/gemini/v1beta/models/gemini-4-neon:streamGenerateContent*",
    async (route) => {
      llmTurn++;
      if (llmTurn === 1) {
        await route.fulfill(
          providerReply("gemini", {
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      functionCall: {
                        name: "generate_picture_art",
                        args: {
                          room: 1,
                          prompt: "A red stone pillar in a green meadow under blue night sky",
                          includePriority: true,
                          quality: "medium",
                          priorityBase: null,
                        },
                      },
                    },
                  ],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { promptTokenCount: 5000, candidatesTokenCount: 200 },
          }),
        );
        return;
      }
      if (llmTurn === 2) {
        await route.fulfill(
          providerReply("gemini", {
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      functionCall: {
                        name: "generate_view_art",
                        args: {
                          num: 0,
                          prompt: "A neon cyber hero walking right",
                          cels: 4,
                          height: 28,
                          loop: 0,
                          replace: false,
                          mirrorOppositeLoop: true,
                          transparent: true,
                          quality: "medium",
                        },
                      },
                    },
                  ],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { promptTokenCount: 6000, candidatesTokenCount: 200 },
          }),
        );
        return;
      }
      if (llmTurn === 3) {
        await route.fulfill(
          providerReply("gemini", {
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ functionCall: { name: "finish", args: { testReasons: null } } }],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { promptTokenCount: 7000, candidatesTokenCount: 100 },
          }),
        );
        return;
      }
      await route.fulfill(
        providerReply("gemini", {
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  { text: "Generated Picture 1 with 3D depth priority and View 0 walk cels." },
                ],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 7200, candidatesTokenCount: 80 },
        }),
      );
    },
  );

  await openWorkspaceAgent(page);
  await page.getByTestId("agent-message").fill("Generate room 1 art and hero walk cels.");
  await page.getByRole("button", { name: "Send", exact: true }).click();

  const approve = page.getByRole("button", { name: /^Apply/ });
  await expect(approve).toBeVisible();
  // Verify all 3 Nano Banana 3 calls ran: visual room, conditioned Priority map, transparent cel sheet.
  expect(imageBodies).toHaveLength(3);
  const celCfg = (imageBodies[2]!["generationConfig"] as Record<string, unknown>)[
    "imageConfig"
  ] as Record<string, unknown>;
  expect(celCfg["background"]).toBe("TRANSPARENT");

  // Spend badge reflects combined LLM + 3 Nano Banana 3 image calls (each image is ~$0.0366 -> >$0.10 total).
  const spentText = await page.getByTestId("agent-spent").innerText();
  expect(spentText).toMatch(/\$0\.\d{2} \/ \$5 spent/);

  // Apply commits Picture 1 and View 0 cleanly into the project History!
  await approve.click();
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeEnabled();
  const back = page.getByRole("button", { name: "Back to chat", exact: true });
  if (await back.isVisible()) await back.click();
  await expect(page.getByTestId("agent-review-outcome")).toHaveText("Applied");
});
