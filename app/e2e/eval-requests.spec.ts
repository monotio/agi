/**
 * The evals measure the Agent that people use. One message goes through the
 * Agent panel and through the evals' runner, on the same new game with the
 * same scripted replies, and both must ask the provider for the same thing:
 * instructions, tools, message and what the tools found in the game. The key is
 * Anthropic's: an OpenAI or Gemini key also gives the panel tools that make
 * pictures, which the evals cannot run.
 */
import { openAppAgent } from "../../evals/lib/app-agent.ts";
import { installScriptedProvider, queueScript } from "../../evals/lib/scripted-provider.ts";
import { DEFAULT_MODELS } from "../../src/agent/modelEffort.ts";
import { prepareLocalProject } from "../src/project/localProject.ts";
import {
  configureAi,
  isolateStorage,
  openWorkspaceAgent,
  playFromCreate,
  waitForCycles,
  waitForRoom,
} from "./engineProbe.ts";
import { expect, test } from "./test.ts";

const TITLE = "Quiet meadow";
const REPLIES = [
  { text: "I read the game first.", calls: [{ name: "read_project_context", input: {} }] },
  { text: "Rooms one and two are open." },
];
const ACCOUNT = { provider: "anthropic", key: "test-placeholder" } as const;

/** A request without the id of its conversation, which is new every time. */
const withoutSession = ({ body }: { body: Record<string, unknown> }) => {
  const { metadata: _, ...rest } = body;
  return rest;
};

for (const [mode, message] of [
  ["create", "Which rooms can I still build?"],
  ["play", "Where can I go from here?"],
] as const)
  test(`the evals send what the Agent panel sends in ${mode === "create" ? "Create" : "Play"}`, async ({
    page,
  }) => {
    const panel = installScriptedProvider(ACCOUNT.provider);
    const answerPanel = globalThis.fetch;
    panel.restore();
    panel.use(queueScript(REPLIES));
    await page.route("**/api/anthropic/v1/messages*", async (route) => {
      const response = await answerPanel("", { body: route.request().postData()! });
      await route.fulfill({
        contentType: "text/event-stream",
        body: await response.text(),
      });
    });
    await isolateStorage(page);
    await page.goto("/");
    await configureAi(page, ACCOUNT);
    await page.goto("/#create-adventure");
    await page.getByTestId("local-create-kind-starter").click();
    await page.getByTestId("local-create-title").fill(TITLE);
    await page.getByRole("button", { name: "Start building", exact: true }).click();
    await waitForRoom(page, 1, { coldBoot: true });
    if (mode === "play") {
      // An open Agent pauses Play, so the game enters its room first.
      await playFromCreate(page);
      await waitForCycles(page, 3);
      await waitForRoom(page, 1);
      await page.getByRole("button", { name: "Agent", exact: true }).click();
    } else await openWorkspaceAgent(page);
    await page.getByTestId("agent-message").fill(message);
    await page.getByTestId("agent-send").click();
    await expect(
      page.getByTestId("agent-conversation").getByText("Rooms one and two are open."),
    ).toBeVisible();

    const runner = installScriptedProvider(ACCOUNT.provider);
    try {
      runner.use(queueScript(REPLIES));
      await openAppAgent(prepareLocalProject({ title: TITLE, kind: "starter" }).data(), {
        config: {
          provider: ACCOUNT.provider,
          apiKey: ACCOUNT.key,
          model: DEFAULT_MODELS[ACCOUNT.provider],
        },
      }).send(mode, message, 1);
    } finally {
      runner.restore();
    }
    expect(runner.requests).toHaveLength(REPLIES.length);
    expect(panel.requests.map(withoutSession)).toEqual(runner.requests.map(withoutSession));
  });
