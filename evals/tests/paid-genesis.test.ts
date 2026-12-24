/**
 * A paid new-game run measures the app's own Agent, counts every reply at the price of the model
 * that wrote it, and keeps what was paid for however it ends. The replies are made up; the real
 * provider clients read them, and nothing leaves the computer.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AgentSession } from "../../app/src/agent/agentSession.ts";
import { createAgentSessionState } from "../../src/agent/agentState.ts";
import { installBoilerplateSeed } from "../../src/agent/baseTemplate.ts";
import { createGenesisPrompt } from "../../src/agent/prompt.ts";
import { DEADLINES } from "../../test/deadlines.ts";
import { providerSse } from "../../test/provider-stream.ts";
import { runProviderGenesis } from "../genesis-cli.ts";
import { installScriptedProvider, queueScript } from "../lib/scripted-provider.ts";

type Args = Parameters<typeof runProviderGenesis>[0];
type Trace = Parameters<typeof runProviderGenesis>[3];
interface Call {
  name: string;
  input: Record<string, unknown>;
}

const MODEL = { anthropic: "claude-opus-5-5", openai: "gpt-6.2-sol" } as const;
const FINISH: Call = { name: "finish", input: { testReasons: null } };
const WORDS: Call = { name: "write_words", input: { words: ["lamp"] } };

/** One reply of Claude: $20 per million tokens on Opus 5.5. */
function claude(n: number, calls: readonly Call[], output: number, usage = {}): string {
  return providerSse("anthropic", {
    id: `m${n}`,
    type: "message",
    role: "assistant",
    model: MODEL.anthropic,
    stop_reason: calls.length ? "tool_use" : "end_turn",
    content: calls.length
      ? calls.map((call, i) => ({ type: "tool_use", id: `t${n}-${i}`, ...call }))
      : [{ type: "text", text: "Working." }],
    usage: { input_tokens: 0, output_tokens: output, ...usage },
  });
}

/** Play `replies` to one run on the untouched seed, as the command does. */
async function play(
  t: TestContext,
  reply: (n: number) => string | Response,
  args: Partial<Args> = {},
) {
  let requests = 0;
  const fetchMock = t.mock.method(globalThis, "fetch", async () => {
    const body = reply(++requests);
    return body instanceof Response
      ? body
      : new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  const session = createAgentSessionState();
  installBoilerplateSeed(session);
  const trace: Trace = [];
  const kept: number[] = [];
  let error = "";
  await runProviderGenesis(
    {
      template: "test",
      provider: "anthropic",
      model: MODEL[args.provider === "openai" ? "openai" : "anthropic"],
      apiKey: "offline-test-key",
      tracePath: "unused",
      maxTurns: 5,
      budgetUsd: 10,
      retryWaitMs: 0,
      ...args,
    },
    "Make a game.",
    session,
    trace,
    (spentUsd) => kept.push(spentUsd),
  ).catch((cause: Error) => {
    error = cause.message;
  });
  fetchMock.mock.restore();
  const tools = trace.flatMap(({ type, payload }) =>
    type === "tool_execution"
      ? [payload as { tool: string; result: { success: boolean; error?: string } }]
      : [],
  );
  return { session, trace, tools, error, requests, spent: kept.at(-1) ?? 0 };
}

for (const provider of ["anthropic", "openai"] as const)
  test(`a new game is asked for as the app asks (${provider})`, async (t) => {
    const scripted = installScriptedProvider(provider);
    t.after(() => scripted.restore());
    const config = { provider, apiKey: "offline-test-key", model: MODEL[provider] };
    const app = new AgentSession({ ...config, budgetUsd: 5 }, () => {});
    scripted.use(
      queueScript([
        () => {
          app.task.cancel();
          return { text: "Done." };
        },
      ]),
    );
    await app.startGenesis("A quiet meadow.").catch(() => {});
    scripted.use(queueScript([{ text: "Done." }]));
    const session = createAgentSessionState();
    const prompt = createGenesisPrompt("A quiet meadow.", installBoilerplateSeed(session));
    const args = { ...config, template: "test", tracePath: "unused", maxTurns: 1, budgetUsd: 1 };
    await runProviderGenesis(args, prompt, session, []);
    // Each conversation has a name of its own.
    const [asked, sent] = scripted.requests.map(({ body }) => ({
      ...body,
      metadata: null,
      prompt_cache_key: null,
    }));
    assert.deepEqual(sent, asked);
  });

test("a tool the app runs for a new game runs here too, and a tool it withholds is refused", async (t) => {
  const { tools } = await play(
    t,
    (n) =>
      claude(
        n,
        [
          { name: "read_room", input: { room: 1, state: null, frames: null } },
          { name: "read_reference_image", input: { reference: 1, region: null } },
          FINISH,
        ],
        10,
      ),
    { maxTurns: 1 },
  );
  assert.deepEqual(
    tools.map(({ tool, result }) => [tool, result.success]),
    [
      ["read_room", true],
      ["read_reference_image", false],
      // As in the app, a game is not finished in the same reply as a call that failed.
      ["finish", false],
    ],
  );
  assert.match(tools[1]!.result.error!, /not available in this phase/);
  assert.match(tools[2]!.result.error!, /read_reference_image failed earlier/);
});

test("the reply that crosses the budget is used, and no request follows it", async (t) => {
  const over = await play(t, (n) => claude(n, [WORDS, FINISH], 1000), { budgetUsd: 0.01 });
  assert.equal(over.session.genesisComplete, true);
  assert.equal(over.error, "");
  // $0.02 a reply: the second one crosses the cap of $0.03 and its words still land.
  const words = (n: number) => claude(n, [{ ...WORDS, input: { words: [`lamp${"ab"[n]}`] } }], 1e3);
  const stopped = await play(t, words, { budgetUsd: 0.03 });
  assert.equal(stopped.requests, 2);
  assert.equal(stopped.tools.length, 2);
  assert.match(stopped.error, /Budget reached: \$0\.0400 of \$0\.03/);
});

test("replies that the client asks for by itself count against the budget", async (t) => {
  // GPT writes a note three times before it answers. Each reply costs $0.20.
  const note = (n: number) =>
    providerSse("openai", {
      id: `r${n}`,
      model: MODEL.openai,
      output: [
        {
          type: "message",
          id: `m${n}`,
          role: "assistant",
          status: "completed",
          phase: n % 4 ? "commentary" : "final_answer",
          content: [{ type: "output_text", text: "Working.", annotations: [] }],
        },
      ],
      usage: { input_tokens: 0, output_tokens: 20000, total_tokens: 20000 },
    });
  const run = await play(t, note, { provider: "openai", budgetUsd: 0.5 });
  assert.equal(run.requests, 4);
  assert.equal(run.spent.toFixed(2), "0.80");
  assert.match(run.error, /Budget reached: \$0\.8000 of \$0\.5/);
});

test("a game that another model takes over stops, with both models paid at their own price", async (t) => {
  const part = (type: string, model: string, output_tokens: number) => ({
    type,
    model,
    input_tokens: 0,
    output_tokens,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_creation: null,
  });
  const declined = part("message", "claude-opus-5-5", 50_000);
  const answered = part("fallback_message", "claude-opus-5", 100_000);
  // The first reply after a refusal bills both models; the ones after it only the second model.
  for (const [iterations, cost] of [
    [[declined, answered], "3.50"],
    [[answered], "2.50"],
  ] as const) {
    const run = await play(t, (n) => claude(n, [WORDS], 100_000, { iterations }));
    assert.equal(run.requests, 1);
    assert.equal(run.spent.toFixed(2), cost);
    assert.deepEqual(run.tools, [], "the other model writes nothing into the game");
    assert.match(run.error, /claude-opus-5 took over from claude-opus-5-5/);
  }
});

test("a reply that was cut off is asked for once more", async (t) => {
  const cut = (n: number) => {
    const whole = claude(n, [WORDS], 0);
    return whole.slice(0, whole.indexOf("event: content_block_stop"));
  };
  const run = await play(t, (n) =>
    n === 1 ? claude(n, [WORDS], 1000) : n === 2 ? cut(n) : claude(n, [FINISH], 1000),
  );
  assert.deepEqual([run.requests, run.session.genesisComplete, run.error], [3, true, ""]);
  // What the lost reply cost is not known, so it counts as the dearest one before it.
  assert.equal(run.spent.toFixed(2), "0.06");
  const twice = await play(t, (n) => (n === 1 ? claude(n, [WORDS], 1000) : cut(n)));
  assert.equal(twice.requests, 3);
  assert.match(twice.error, /cut off/);
});

/** Run the command itself against a provider on this computer. */
async function command(t: TestContext, serve: (n: number, res: ServerResponse) => void) {
  const dir = mkdtempSync(join(tmpdir(), "agi-paid-genesis-"));
  let requests = 0;
  const server: Server = createServer((request, response) => {
    request.resume();
    serve(++requests, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const [out, trace] = [join(dir, "game"), join(dir, "trace.json")];
  const child = spawn(
    process.execPath,
    [
      ...["--import", "./test/no-network.ts", "--experimental-strip-types", "evals/genesis-cli.ts"],
      ...["--template", "evals/fixtures/briefs/two-room-game.md", "--provider", "anthropic"],
      ...["--live", "--budget-usd", "3", "--out", out, "--trace", trace],
    ],
    {
      env: {
        PATH: process.env["PATH"],
        HOME: dir,
        ANTHROPIC_API_KEY: "sk-ant-test-placeholder",
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (part) => (output += part));
  const timer = setTimeout(() => child.kill("SIGKILL"), DEADLINES.childProcess);
  return {
    child,
    ended: new Promise<void>((resolve) => child.on("close", () => resolve())).then(() => {
      clearTimeout(timer);
      assert.ok(existsSync(trace), `no trace was kept:\n${output}`);
      const text = readFileSync(trace, "utf8");
      assert.doesNotMatch(output + text, /sk-ant-test-placeholder/);
      return {
        files: existsSync(out) ? readdirSync(out) : [],
        run: JSON.parse(text) as {
          commit: string;
          spentUsd: number;
          genesisComplete: boolean;
          error?: string;
          trace: Trace;
        },
      };
    }),
  };
}

for (const signal of ["SIGINT", "SIGKILL"] as const)
  test(
    `a run stopped by ${signal} keeps every reply that was paid for`,
    { timeout: DEADLINES.childProcessTest },
    async (t) => {
      const { child, ended } = await command(t, (n, response) => {
        if (n > 3) return void child.kill(signal);
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(claude(n, [{ ...WORDS, input: { words: [`lamp${"abcd"[n]}`] } }], 10_000));
      });
      const { files, run } = await ended;
      const of = (type: string) => run.trace.filter((entry) => entry.type === type).length;
      assert.deepEqual([of("model_output"), of("tool_execution")], [3, 3]);
      assert.equal(run.spentUsd.toFixed(2), "0.60");
      assert.equal(run.genesisComplete, false);
      assert.ok(files.includes("WORDS.TOK") && files.includes("LOGDIR"), files.join());
      if (signal === "SIGINT") assert.match(run.error!, /Ctrl-C/);
      const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      assert.ok(run.commit.startsWith(head), run.commit);
    },
  );
