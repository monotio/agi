#!/usr/bin/env node
/**
 * Benchmark of the Agent panel: questions in Play and changes in Create.
 *
 * Drives the app's Agent (lib/app-agent.ts) and provider clients against a
 * real engine standing at a playable room. Loads a game directory, or
 * restores a frozen cycle from a host image, runs the named cases, and
 * reports cost, latency, cache behavior and acceptance per run.
 *
 *   node --experimental-strip-types evals/remix-benchmark.ts \
 *     --game games/gr --case keys-help,recolor --provider openai --model gpt-6-astra \
 *     --live --budget-usd 5 [--checkpoint autosave.bin] [--warm] [--repeats 3] [--out evals/results/remix]
 *
 * --warm asks the keyboard question first in the same conversation so Create
 * cases measure warm-prefix behavior; cold runs start a fresh conversation per
 * case. Live provider runs are billed to the key's account and need both
 * --live and --budget-usd: each case gets the remaining allowance as its task
 * budget and the runs stop once the cap is spent. --provider stub exercises
 * the whole harness offline.
 */

import { readFileSync, readdirSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { openContainer } from "../src/container/container.ts";
import { parseWordsTok } from "../src/logic/words.ts";
import { createAgentSessionState } from "../src/agent/agentState.ts";
import { Simulation } from "../src/agent/playtest.ts";
import { DEFAULT_MODELS, MODEL_CAPABILITIES } from "../src/agent/modelEffort.ts";
import type { AgentFrame } from "../src/agent/frames.ts";
import type { LlmConfig } from "../app/src/agent/llmClient.ts";
import { lightTranscript, openAppAgent } from "./lib/app-agent.ts";
import { keepAgentSnapshot } from "./lib/agent-snapshot.ts";
import { assertLiveRun } from "./lib/live-guard.ts";

/** Below this remaining allowance no further run starts. */
const MIN_RUN_USD = 0.01;

interface BenchmarkCase {
  id: string;
  mode: "play" | "create";
  instruction: string;
}

/**
 * The release-gate case list. Instructions stay deliberately generic so any
 * installed game can run them; the frozen Gold Rush room-8 checkpoint is the
 * reference fixture for release measurements.
 */
const CASES: Record<string, BenchmarkCase> = {
  "keys-help": {
    id: "keys-help",
    mode: "play",
    instruction: "What keys do I press to play this game?",
  },
  recolor: {
    id: "recolor",
    mode: "create",
    instruction: "Recolor the main character's outfit to bright red.",
  },
  multicel: {
    id: "multicel",
    mode: "create",
    instruction:
      "Pick the animated prop in this room and redraw its animation cels so it visibly changes.",
  },
  collision: {
    id: "collision",
    mode: "create",
    instruction:
      "Change the room picture so a decorative object now blocks walking, matching its priority.",
  },
  message: {
    id: "message",
    mode: "create",
    instruction:
      "Change what the game says when I look around this room: add one custom line about its most prominent feature.",
  },
  persistence: {
    id: "persistence",
    mode: "create",
    instruction:
      "Add a small persistent object: a keepsake the player can pick up here and still carry after leaving and re-entering the room.",
  },
};

interface Args {
  game: string;
  checkpoint?: string;
  cases: string[];
  provider: string;
  model?: string;
  effort?: LlmConfig["effort"];
  warm: boolean;
  live: boolean;
  budgetUsd?: number;
  repeats: number;
  out: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    game: "",
    cases: [],
    provider: "stub",
    warm: false,
    live: false,
    repeats: 1,
    out: "evals/results/remix",
  };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]!;
    if (key === "--warm") {
      args.warm = true;
      continue;
    }
    if (key === "--live") {
      args.live = true;
      continue;
    }
    const value = argv[++i];
    if (key === "--game") args.game = value!;
    else if (key === "--checkpoint") args.checkpoint = value!;
    else if (key === "--case") args.cases = value!.split(",");
    else if (key === "--provider") args.provider = value!;
    else if (key === "--model") args.model = value!;
    else if (key === "--effort") args.effort = value as LlmConfig["effort"];
    else if (key === "--budget-usd") args.budgetUsd = Number(value);
    else if (key === "--repeats") args.repeats = Number(value);
    else if (key === "--out") args.out = value!;
    else throw new Error(`Unknown option ${key}`);
  }
  if (!args.game) throw new Error("--game <dir> is required (a directory of AGI game files).");
  if (!Number.isInteger(args.repeats) || args.repeats < 1 || args.repeats > 5)
    throw new Error("--repeats must be an integer from 1 to 5.");
  if (args.cases.length === 0 || args.cases.includes("all")) args.cases = Object.keys(CASES);
  for (const id of args.cases)
    if (!CASES[id]) throw new Error(`Unknown case ${id}; known: ${Object.keys(CASES).join(", ")}.`);
  if (args.provider !== "stub") {
    const model = args.model ?? DEFAULT_MODELS[args.provider as "openai" | "anthropic"];
    if (!MODEL_CAPABILITIES[model]?.price)
      throw new Error(`No price is known for ${model}, so --budget-usd could not be enforced.`);
    args.budgetUsd = assertLiveRun({
      live: args.live,
      budgetUsd: args.budgetUsd,
      plan: `the remix cases ${args.cases.join(", ")} on ${args.game} with ${args.provider} ${model}`,
      offline: "--provider stub",
    });
  }
  return args;
}

function loadGame(dir: string): Record<string, Uint8Array> {
  return Object.fromEntries(
    readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => [
        entry.name.toUpperCase(),
        new Uint8Array(readFileSync(join(dir, entry.name))),
      ]),
  );
}

function configFor(args: Args, budgetUsd?: number): LlmConfig {
  const provider = args.provider as LlmConfig["provider"];
  const apiKey =
    provider === "openai"
      ? (process.env["OPENAI_API_KEY"] ?? "")
      : provider === "anthropic"
        ? (process.env["ANTHROPIC_API_KEY"] ?? "")
        : "";
  return {
    provider,
    apiKey,
    model: args.model ?? DEFAULT_MODELS[provider],
    ...(args.effort !== undefined ? { effort: args.effort } : {}),
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
  };
}

interface RunReport {
  case: string;
  repeat: number;
  warm: boolean;
  ok: boolean;
  error?: string;
  wallMs: number;
  requests: number;
  calls: readonly unknown[];
  telemetry: readonly unknown[];
  costUsd: number;
  patched?: string[];
  text?: string;
}

/**
 * One case in a fresh conversation beside a fresh engine. The engine boots (or
 * restores the frozen checkpoint) to a playable room, then serves the frames,
 * state and checkpoint that the app's worker provides.
 */
async function runCase(
  bench: BenchmarkCase,
  files: Record<string, Uint8Array>,
  args: Args,
  repeat: number,
  allowance: number | undefined,
): Promise<{ report: RunReport; transcript: string }> {
  const sim = new Simulation(
    createAgentSessionState(openContainer(new Map(Object.entries(files)))),
    4000,
    50000,
    {
      pressKeys: true,
    },
  );
  const engine = sim.engine;
  if (args.checkpoint) {
    engine.restoreImage(readFileSync(args.checkpoint));
  } else {
    // Boot past modals and the intro/title sequence (pressKeys auto-
    // answers its blocking waits): land on the first interactive room —
    // 'this room' in a case must mean a playable one. The budget needs
    // to outlast typical Sierra intro chains (GR lands in room 1 ~1278).
    let dismissed = 0;
    for (let i = 0; i < 4000; i++) {
      sim.tick();
      const s = engine.readState();
      if (s.pictureShown && s.inputEnabled) break;
      if (engine.modalKind) {
        engine.ackPrint();
        if (++dismissed > 16) break;
      }
    }
  }
  const { record, send, transcript } = openAppAgent(
    {
      title: basename(args.game),
      files,
      words: parseWordsTok(files["WORDS.TOK"] ?? new Uint8Array()).map(({ word, id }) => [
        word,
        id,
      ]),
    },
    {
      config: configFor(args, allowance),
      runtime: {
        frames: {
          read: () => {
            const raw = engine.getFrame();
            const frame: AgentFrame = {
              visual: raw.visual.slice(),
              priority: raw.priority.slice(),
              cycle: sim.cycles,
              picRow: engine.displayBase,
              text: engine.textCells.slice(),
            };
            return [frame];
          },
        },
        engine: { state: () => engine.readState(), objects: () => engine.readObjects() },
        checkpoint: () => engine.autosaveImage(),
      },
    },
  );
  const room = engine.vars[0] ?? 1;
  const t0 = performance.now();
  let outcome: Pick<RunReport, "ok" | "error" | "patched" | "text">;
  try {
    if (args.warm && bench.mode === "create")
      await send("play", CASES["keys-help"]!.instruction, room);
    const { text, changes } = await send(bench.mode, bench.instruction, room);
    // A request for a change that changes nothing did not do the work: flag it rather than
    // letting "no exception" read as acceptance.
    const ok = bench.mode === "play" || changes.length > 0;
    outcome = {
      ok,
      ...(ok ? {} : { error: "The Agent finished without changing any part of the game." }),
      patched: changes.map((change) => change.key),
      text: text.slice(0, 400),
    };
  } catch (error) {
    outcome = { ok: false, error: String(error) };
  }
  return {
    report: {
      case: bench.id,
      repeat,
      warm: args.warm,
      ...outcome,
      wallMs: performance.now() - t0,
      requests: record.telemetry.length,
      calls: record.calls,
      telemetry: record.telemetry,
      costUsd: record.costUsd(),
    },
    transcript: lightTranscript(transcript()),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const files = loadGame(args.game);
  if (!files["WORDS.TOK"] || !files["OBJECT"])
    console.warn("warning: game directory has no WORDS.TOK/OBJECT; reads may be empty.");
  const reports: RunReport[] = [];
  const skipped: { case: string; repeat: number; reason: string }[] = [];
  const cap = args.budgetUsd ?? Infinity;
  let spent = 0;
  const dir = join(
    args.out,
    `${new Date().toISOString().replace(/[:.]/g, "-")}-${args.provider}-${args.model ?? "default"}${args.warm ? "-warm" : ""}`,
  );
  mkdirSync(dir, { recursive: true });
  const { provider, model } = configFor(args);
  const agents = [];
  if (provider !== "stub")
    for (const surface of new Set(args.cases.map((id) => CASES[id]!.mode)))
      agents.push(await keepAgentSnapshot(dir, surface, provider, model));
  for (const id of args.cases) {
    for (let r = 0; r < args.repeats; r++) {
      const remaining = cap - spent;
      if (remaining < MIN_RUN_USD) {
        skipped.push({
          case: id,
          repeat: r + 1,
          reason: `budget spent ($${spent.toFixed(4)} of $${cap})`,
        });
        continue;
      }
      const { report, transcript } = await runCase(
        CASES[id]!,
        files,
        args,
        r + 1,
        Number.isFinite(remaining) ? remaining : undefined,
      );
      spent += report.costUsd;
      reports.push(report);
      writeFileSync(
        join(dir, `${report.case}-r${report.repeat}${report.warm ? "-warm" : ""}.transcript.json`),
        transcript,
      );
      console.log(
        `${report.ok ? "ok" : "FAIL"} ${report.case} r${report.repeat}${report.warm ? " warm" : ""}: ` +
          `${report.requests} req, ${(report.wallMs / 1000).toFixed(1)}s, $${report.costUsd.toFixed(4)}` +
          (report.error ? ` — ${report.error}` : ""),
      );
    }
  }
  const summary = {
    game: basename(args.game),
    provider,
    model,
    agents,
    warm: args.warm,
    budgetUsd: Number.isFinite(cap) ? cap : null,
    runs: reports,
    skipped,
    totals: {
      runs: reports.length,
      ok: reports.filter((r) => r.ok).length,
      requests: reports.reduce((n, r) => n + r.requests, 0),
      costUsd: spent,
    },
  };
  const path = join(dir, "report.json");
  writeFileSync(path, JSON.stringify(summary, null, 2) + "\n");
  console.log(`Report: ${path}`);
  if (reports.some((r) => !r.ok)) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
