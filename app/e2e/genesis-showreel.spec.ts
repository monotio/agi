import { providerReply } from "../../test/provider-stream.ts";
import { expect, test } from "./test.ts";
import { configureAi, openWorkspaceAgent } from "./engineProbe.ts";

const ROOM_PIC_SOURCE = [
  "vis 1",
  "rect 0,0 159,95",
  "fill 10,10",
  "vis 3",
  "rect 0,96 159,167",
  "fill 10,120",
  "vis 14",
  "rect 68,54 92,94",
  "fill 80,70",
  "vis off",
  "pri 12",
  "rect 68,54 92,94",
  "fill 80,70",
  "end",
].join("\n");

const HERO_VIEW_SOURCE = [
  "view",
  'description "Neon explorer"',
  "cel r0 6 10 0",
  "..EE..",
  ".EEEE.",
  "..BB..",
  ".BBBB.",
  ".BBBB.",
  "..99..",
  "..99..",
  ".9..9.",
  ".9..9.",
  "7....7",
  "endcel",
  "cel r1 copy r0",
  "row 8 ..99..",
  "row 9 ..77..",
  "endcel",
  "loop 0 r0 r1",
  "loop 1 mirror 0",
  "loop 2 r0 r1",
  "loop 3 r0 r1",
  "endview",
].join("\n");

const ROOM_LOGIC_SOURCE = [
  '#message 1 "Welcome to Neon Plaza."',
  "if (isset(new_room)) {",
  "  assignn(v40, 1);",
  "  load.pic(v40);",
  "  draw.pic(v40);",
  "  discard.pic(v40);",
  "  load.view(0);",
  "  animate.obj(o0);",
  "  set.view(o0, 0);",
  "  position(o0, 74, 130);",
  "  draw(o0);",
  "  show.pic();",
  "  accept.input();",
  "  print(m1);",
  "}",
  "if (equaln(ego_edge, 2)) {",
  "  new.room(2);",
  "}",
  "return;",
].join("\n");

test("Genesis shows live slowly-drawn room art, planned rooms, animated VIEWs and opt-in SOUND preview @webkit-desktop @phone", async ({
  page,
}, testInfo) => {
  const isPhone = testInfo.project.name.includes("phone");
  await page.setViewportSize(isPhone ? { width: 390, height: 844 } : { width: 1280, height: 800 });

  let requests = 0;
  let releaseFinish!: () => void;
  const holdBeforeFinish = new Promise<void>((resolve) => {
    releaseFinish = resolve;
  });

  await page.route("**/api/openai/v1/responses", async (route) => {
    const reqNum = ++requests;
    if (reqNum === 2) await holdBeforeFinish;
    try {
      await route.fulfill(
        providerReply("openai", {
          id: `showreel-${reqNum}`,
          usage: { input_tokens: 1000, output_tokens: 200 },
          output:
            reqNum === 1
              ? [
                  {
                    type: "message",
                    role: "assistant",
                    content: [
                      { type: "output_text", text: "Building Neon Plaza and its soundtrack." },
                    ],
                  },
                  {
                    type: "function_call",
                    call_id: "plan-1",
                    name: "update_plan",
                    arguments: JSON.stringify({
                      rooms: [
                        {
                          num: 1,
                          title: "Neon Plaza",
                          description: "A glowing synth square",
                          exits: [{ name: "east", room: 2 }],
                        },
                        {
                          num: 2,
                          title: "Synth Vault",
                          description: "Echoing bass chamber",
                          exits: [{ name: "west", room: 1 }],
                        },
                      ],
                      facts: [],
                      quests: [],
                    }),
                  },
                  {
                    type: "function_call",
                    call_id: "pic-1",
                    name: "write_picture",
                    arguments: JSON.stringify({ room: 1, source: ROOM_PIC_SOURCE }),
                  },
                  {
                    type: "function_call",
                    call_id: "view-0",
                    name: "write_view",
                    arguments: JSON.stringify({ num: 0, source: HERO_VIEW_SOURCE }),
                  },
                  {
                    type: "function_call",
                    call_id: "music-1",
                    name: "write_music",
                    arguments: JSON.stringify({
                      num: 1,
                      tempo: 132,
                      tracks: [
                        {
                          channel: "melody",
                          volume: 14,
                          events: [
                            { note: "C5", beats: 1, repeat: 1 },
                            { note: "E5", beats: 1, repeat: 1 },
                            { note: "G5", beats: 1, repeat: 1 },
                          ],
                        },
                      ],
                    }),
                  },
                  {
                    type: "function_call",
                    call_id: "logic-1",
                    name: "write_logic",
                    arguments: JSON.stringify({ room: 1, source: ROOM_LOGIC_SOURCE }),
                  },
                ]
              : reqNum === 2
                ? [
                    {
                      type: "function_call",
                      call_id: "finish-1",
                      name: "finish",
                      arguments: JSON.stringify({ testReasons: null }),
                    },
                  ]
                : [
                    {
                      type: "message",
                      role: "assistant",
                      content: [{ type: "output_text", text: "Neon Plaza is ready." }],
                    },
                  ],
        }),
      );
    } catch {
      // Browser closed before delayed fulfillment.
    }
  });

  await page.goto("/");
  await configureAi(page, { provider: "openai", key: "sk-showreel-test" });
  await page.goto("/#create-adventure");
  const dialog = page.getByRole("dialog", { name: "Make a new game" });
  await dialog.getByRole("textbox", { name: "Name" }).fill("Neon Demo");
  await dialog.getByRole("radio", { name: /Create with AI/i }).click();
  await page.getByTestId("template-knights-trial").click();
  await dialog.getByRole("button", { name: "Create with AI", exact: true }).click();

  const showreel = page.getByTestId("genesis-showreel");
  await expect(showreel).toBeVisible();
  await expect(page.getByTestId("genesis-room-pill-1")).toContainText("Neon Plaza");
  await expect(page.getByTestId("genesis-room-pill-2")).toContainText("Synth Vault");
  await expect(page.getByTestId("genesis-cast-view-0")).toBeVisible();
  await expect(page.getByTestId("genesis-sound-toggle")).toHaveText("Hear SOUND 1");
  await expect(page.getByTestId("genesis-counts")).toContainText("PICTURE");
  await expect(page.getByTestId("genesis-counts")).toContainText("VIEW");
  await expect(page.getByTestId("genesis-counts")).toContainText("SOUND");

  const stopBox = await page.getByTestId("agent-stop").boundingBox();
  expect(stopBox).not.toBeNull();
  expect(stopBox!.height).toBeGreaterThanOrEqual(40);

  if (isPhone) {
    await expect(page.getByTestId("genesis-logic-ticker")).toBeHidden();
  } else {
    await expect(page.getByTestId("genesis-logic-ticker")).toBeVisible();
  }

  // Wait for the slow stroke/fill replay to paint real non-black EGA pixels on the stage canvas.
  await expect
    .poll(async () => {
      return page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>(
          '[data-testid="genesis-stage-canvas"]',
        );
        if (!canvas) return 0;
        const ctx = canvas.getContext("2d");
        if (!ctx) return 0;
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let lit = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i]! > 0 || data[i + 1]! > 0 || data[i + 2]! > 0) lit++;
        }
        return lit;
      });
    })
    .toBeGreaterThan(200);

  await page.screenshot({
    path: testInfo.outputPath(
      isPhone ? "genesis-showreel-phone.png" : "genesis-showreel-desktop.png",
    ),
  });

  // Release finish and verify clean teardown into the running game.
  releaseFinish();
  await expect(showreel).toBeHidden();
  await expect(page.getByRole("heading", { name: "Neon Demo", level: 1 })).toBeVisible();
  await expect(page.locator("canvas.game-surface:visible")).toBeVisible();
  // The chat opens with the brief that was sent, without the app's own instructions around it.
  if (isPhone) return;
  await openWorkspaceAgent(page);
  const chat = page.getByTestId("agent-conversation");
  await expect(chat.getByRole("heading", { name: "Knight's Trial" })).toBeVisible();
  await expect(chat).toContainText("Building Neon Plaza and its soundtrack.");
  await expect(chat).not.toContainText("GENESIS");
  await expect(chat.getByText("You", { exact: true })).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath("genesis-chat.png") });
});
