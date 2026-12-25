import { test, expect } from "./test.ts";
import {
  agentAsksFirst,
  configureAi,
  isolateStorage,
  openWorkspaceAgent,
  waitForRoom,
} from "./engineProbe.ts";
import { providerReply } from "../../test/provider-stream.ts";

for (const inline of [false, true]) {
  const decision = inline ? "reject" : "approve";
  test(`a question sent during an edit gets its answer ${inline ? "with" : "after"} finish, before and after ${decision} ${inline ? "@phone" : "@webkit-desktop"}`, async ({
    page,
  }) => {
    await page.setViewportSize(inline ? { width: 390, height: 844 } : { width: 1440, height: 900 });
    await isolateStorage(page);
    await agentAsksFirst(page);
    await page.goto("/");
    await configureAi(page, { provider: "openai", key: "test-placeholder" });
    const question = "Which part of my game will change?";
    const answer = "Only the picture in room one will change.";
    const reply = {
      type: "message",
      role: "assistant",
      phase: "final_answer",
      content: [{ type: "output_text", text: answer }],
    };
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const requests: { input: unknown; tool_choice?: unknown }[] = [];
    await page.route("**/api/openai/v1/responses", async (route) => {
      requests.push(route.request().postDataJSON());
      const turn = requests.length;
      if (turn === 1) {
        started.resolve();
        await release.promise;
      }
      const output =
        turn === 1
          ? [
              {
                type: "function_call",
                name: "propose_changes",
                call_id: "meadow",
                arguments: JSON.stringify({
                  label: "Blue meadow",
                  changes: [{ key: "picture:1", content: "vis 1\nfill 0,0\nend\n" }],
                }),
              },
            ]
          : turn === 2
            ? [
                ...(inline ? [reply] : []),
                {
                  type: "function_call",
                  name: "finish",
                  call_id: "finish",
                  arguments: JSON.stringify({ testReasons: null }),
                },
              ]
            : [reply];
      await route.fulfill(
        providerReply("openai", { id: `meadow-${turn}`, status: "completed", output }),
      );
    });
    await page.goto("/#create-adventure");
    await page.getByTestId("local-create-kind-starter").click();
    await page.getByRole("button", { name: "Start building", exact: true }).click();
    await waitForRoom(page, 1, { coldBoot: true });
    await openWorkspaceAgent(page);
    const send = async (text: string) => {
      await page.getByTestId("agent-message").fill(text);
      await page.getByTestId("agent-send").click();
    };
    await send("Paint the meadow blue");
    await started.promise;
    try {
      await send(question);
      await expect(page.getByTestId("agent-delivery")).toContainText("Waiting");
    } finally {
      release.resolve();
    }
    const review = page.getByTestId("agent-result-preview");
    await expect(review.getByTestId("agent-review")).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("question-in-review.png") });
    await expect(review.getByText(answer, { exact: true })).toBeVisible();
    await page.getByTestId(`agent-${decision}`).click();
    const chat = page.getByTestId("agent-conversation");
    await expect(chat.getByText(answer, { exact: true })).toBeVisible();
    await expect(chat.getByText(question, { exact: true })).toHaveCount(1);
    expect(JSON.stringify(requests[1]!.input)).toContain(question);
    expect(requests).toHaveLength(inline ? 2 : 3);
    if (!inline) expect(requests[2]!.tool_choice).toBe("none");
  });
}
