/**
 * No harness starts a paid run on the strength of an API key in the
 * environment: each one refuses without both `--live` and `--budget-usd`
 * (`EVAL_LIVE=1` and a budget variable for the promptfoo lanes), naming the
 * flag, and sends nothing. The command-line harnesses are spawned with keys
 * set and their provider base URLs pointed at a local server that counts
 * requests; a leak is a request. Watched failing before the guard: the
 * harnesses ran against the local server (exit 0 or provider errors, hits
 * above zero).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertLiveEnv, assertLiveRun, LiveRunRefused } from "../lib/live-guard.ts";
import { providerMatrix } from "../configs/providers.ts";
import { DEADLINES } from "../../test/deadlines.ts";
import { spentBefore } from "../lib/usage.ts";
import { runGenesisSession, type GenesisOptions } from "../providers/genesis-session.ts";

const KEYS = {
  OPENAI_API_KEY: "sk-test-placeholder",
  ANTHROPIC_API_KEY: "sk-ant-test-placeholder",
};

test("the guard needs both --live and --budget-usd, whatever the environment holds", () => {
  const base = { plan: "a test", offline: "--dry-run" };
  assert.throws(
    () => assertLiveRun({ ...base, live: false, budgetUsd: 1 }),
    (error: unknown) => error instanceof LiveRunRefused && /--live/.test(error.message),
  );
  assert.throws(
    () => assertLiveRun({ ...base, live: true, budgetUsd: undefined }),
    (error: unknown) => error instanceof LiveRunRefused && /--budget-usd/.test(error.message),
  );
  assert.throws(() => assertLiveRun({ ...base, live: true, budgetUsd: 0 }), LiveRunRefused);
  assert.equal(assertLiveRun({ ...base, live: true, budgetUsd: 2.5 }), 2.5);
  assert.throws(
    () => assertLiveRun({ ...base, live: true, budgetUsd: NaN, cap: "--max-usd" }),
    /Add --max-usd <cap in USD>/,
  );
  assert.throws(
    () => assertLiveEnv({ ...KEYS, EVAL_BUDGET: "3" }, "EVAL_BUDGET", "x"),
    /EVAL_LIVE=1/,
  );
  assert.throws(
    () => assertLiveEnv({ ...KEYS, EVAL_LIVE: "1" }, "EVAL_BUDGET", "x"),
    /EVAL_BUDGET/,
  );
  assert.equal(assertLiveEnv({ EVAL_LIVE: "1", EVAL_BUDGET: "3" }, "EVAL_BUDGET", "x"), 3);
});

test("the promptfoo lanes list no paid provider without EVAL_LIVE", (t) => {
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  Object.assign(process.env, KEYS);
  delete process.env["EVAL_LIVE"];
  delete process.env["EVAL_RUN_BUDGET_USD"];
  assert.deepEqual(providerMatrix(), []);
  process.env["EVAL_LIVE"] = "1";
  process.env["EVAL_RUN_BUDGET_USD"] = "1";
  assert.ok(providerMatrix().length > 0);
});

test("the effort lane refuses a live session without EVAL_LIVE even with a key", async (t) => {
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  Object.assign(process.env, KEYS);
  delete process.env["EVAL_LIVE"];
  await assert.rejects(
    runGenesisSession({
      provider: "openai",
      model: "gpt-6-sol",
      templateText: "x",
      promptVariant: "lean",
      budgetUsd: 1,
    } as GenesisOptions),
    /EVAL_LIVE=1/,
  );
});

const HARNESSES: readonly { file: string; args: (dir: string) => string[] }[] = [
  { file: "evals/cache-probe.ts", args: () => ["--provider", "openai", "--budget-usd", "1"] },
  {
    file: "evals/reference-benchmark.ts",
    args: () => ["--provider", "openai", "--budget-usd", "1"],
  },
  {
    file: "evals/remix-benchmark.ts",
    args: (dir) => ["--game", dir, "--provider", "openai", "--budget-usd", "1"],
  },
  { file: "evals/genesis-cli.ts", args: () => ["--provider", "openai", "--budget-usd", "1"] },
  {
    file: "evals/picture-fidelity.ts",
    args: () => ["--provider", "openai", "--budget-usd", "1"],
  },
  {
    file: "evals/picture-judge.ts",
    args: (dir) => [dir, "--out", join(dir, "judge"), "--max-usd", "1"],
  },
];

test("every command-line harness refuses without --live and sends nothing", async () => {
  let hits = 0;
  const server = createServer((_req, res) => {
    hits++;
    res.writeHead(500, { "content-type": "application/json" });
    res.end('{"error":"the live guard test must never be reached"}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}`;
  const directory = mkdtempSync(join(tmpdir(), "agi-live-guard-"));
  try {
    for (const harness of HARNESSES) {
      const child = spawn(
        process.execPath,
        ["--experimental-strip-types", harness.file, ...harness.args(directory)],
        {
          env: {
            ...process.env,
            ...KEYS,
            OPENAI_BASE_URL: endpoint,
            ANTHROPIC_BASE_URL: endpoint,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk;
      });
      child.stderr.on("data", (chunk) => {
        output += chunk;
      });
      const timer = setTimeout(() => child.kill(), DEADLINES.childProcess);
      const code = await new Promise((resolve) => child.on("close", resolve));
      clearTimeout(timer);
      assert.notEqual(code, 0, `${harness.file} exited 0:\n${output}`);
      assert.match(output, /--live/, `${harness.file} did not name --live:\n${output}`);
      assert.equal(hits, 0, `${harness.file} sent a provider request`);
    }
  } finally {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

/** What a new-game run leaves behind that cost $2. */
function writeTrace(path: string, changes: Record<string, unknown> = {}): void {
  const run = { spentUsd: 2, genesisComplete: true, metrics: { boots: { success: true } } };
  writeFileSync(path, JSON.stringify({ ...run, ...changes }));
}

test("a new-game run without its provider's key says so and leaves no files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agi-no-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [out, trace] = [join(dir, "game"), join(dir, "trace.json")];
  const { status, stderr } = spawnSync(
    process.execPath,
    [
      ...["--import", "./test/no-network.ts", "--experimental-strip-types", "evals/genesis-cli.ts"],
      ...["--provider", "gemini", "--live", "--budget-usd", "1", "--out", out, "--trace", trace],
    ],
    // The keys of the others are no use to it.
    {
      env: { PATH: process.env["PATH"], ...KEYS },
      encoding: "utf8",
      timeout: DEADLINES.childProcess,
    },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /GEMINI_API_KEY is not set/);
  assert.deepEqual([existsSync(out), existsSync(trace)], [false, false]);
});

test("a run after another shares its budget, and never starts when that one failed", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agi-shared-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [first, trace] = [join(dir, "first.json"), join(dir, "second.json")];
  writeTrace(first);
  assert.equal(spentBefore(first), 2);
  writeTrace(first, { spentBeforeUsd: 1.5 });
  assert.equal(spentBefore(first), 3.5, "a third run counts the first one too");
  writeTrace(first);

  const second = (budget: string, ...more: string[]) => {
    const paid = ["--provider", "anthropic", "--live", "--budget-usd", budget, ...more];
    const args = [...paid, "--after", first, "--trace", trace, "--max-turns", "1"];
    const { status, stderr } = spawnSync(
      process.execPath,
      [
        "--import",
        "./test/no-network.ts",
        "--experimental-strip-types",
        "evals/genesis-cli.ts",
        ...args,
      ],
      { env: { ...process.env, ...KEYS }, encoding: "utf8", timeout: DEADLINES.childProcess },
    );
    assert.notEqual(status, 0);
    // A run that starts leaves a trace, also when its first request fails.
    return { started: existsSync(trace), stderr };
  };
  assert.deepEqual(second("1.5").started, false, "the first run spent the whole budget");
  for (const failed of [
    { genesisComplete: false },
    { error: "Budget reached: $0.9000 of $0.9 spent." },
    { metrics: { boots: { success: false } } },
    { spentUsd: undefined },
  ]) {
    writeTrace(first, failed);
    const { started, stderr } = second("4");
    assert.equal(started, false, JSON.stringify(failed));
    assert.match(stderr, /Refusing to start/);
  }
  writeTrace(first);
  assert.equal(second("8", "--game-usd", "0").started, false);
  assert.equal(second("8", "--game-usd", "3").started, true);
  const { budgetUsd, spentBeforeUsd } = JSON.parse(readFileSync(trace, "utf8")) as {
    budgetUsd: number;
    spentBeforeUsd: number;
  };
  assert.deepEqual([budgetUsd, spentBeforeUsd], [5, 2], "this game may take $3 of the $8");
  assert.match(second("4").stderr, /second\.json holds an earlier run/);
});
