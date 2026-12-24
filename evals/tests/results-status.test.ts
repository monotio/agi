/**
 * A stored result says which prompt and tools it measured, and the status
 * check says when the app no longer sends them.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_MODELS } from "../../src/agent/modelEffort.ts";
import { snapshotAgent, type AgentSurface, type MeasuredAgent } from "../lib/agent-snapshot.ts";
import { resultsStatus } from "../results-status.ts";

for (const surface of ["play", "create", "room", "genesis"] satisfies AgentSurface[])
  test(`the ${surface} snapshot holds the system prompt, tools and message, the same every time`, async () => {
    for (const provider of ["anthropic", "openai", "gemini"] as const) {
      const model = DEFAULT_MODELS[provider];
      const { agent, text } = await snapshotAgent(surface, provider, model);
      assert.match(text.system, /Adventure Game Interpreter|AGI/);
      assert.match(text.tools, /"write_logic"/);
      assert.match(text.message, surface === "genesis" ? /A quiet meadow\./ : /room/i);
      assert.deepEqual((await snapshotAgent(surface, provider, model)).agent, agent);
    }
  });

test("the status names the parts of the Agent that changed after a result was stored", async () => {
  const root = mkdtempSync(join(tmpdir(), "agi-results-status-"));
  const store = (dir: string, name: string, report: unknown) => {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, name), JSON.stringify(report));
  };
  try {
    const model = DEFAULT_MODELS.anthropic;
    const { agent } = await snapshotAgent("create", "anthropic", model);
    const changed = (parts: MeasuredAgent["sha256"]): MeasuredAgent => ({
      ...agent,
      sha256: { ...agent.sha256, ...parts },
    });
    store("a", "report.json", { agents: [agent] });
    store("b", "one.report.json", { agents: [changed({ tools: "older" })] });
    store("b", "two.report.json", { agents: [changed({ tools: "older" })] });
    // A 1.0.0 report, which names the system prompt and tools only.
    store("c", "x.report.json", {
      provider: "anthropic",
      model,
      promptSectionSha256: { system: "older", tools: "older" },
    });
    // A dry run measures no model.
    store("d", "report.json", { agents: [] });
    assert.deepEqual(
      (await resultsStatus([root, join(root, "missing")])).map((line) =>
        line.slice(line.indexOf(": ") + 2),
      ),
      [
        `1 create with ${model}: up to date`,
        `2 create with ${model}: out of date, changed since: tools`,
        `1 genesis with ${model}: out of date, changed since: system, tools`,
      ],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
