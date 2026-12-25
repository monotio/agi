#!/usr/bin/env node
/**
 * Standalone CLI Genesis Evaluation Runner.
 *
 * Runs the AGI Genesis world-authoring loop directly from the terminal against
 * OpenAI, Anthropic, Gemini, or the offline deterministic stub, logging exact tool
 * arguments, byte lengths, and compiler diagnostics.
 *
 * Framework-free TypeScript, runs directly with Node >= 22.6:
 *   node --experimental-strip-types evals/genesis-cli.ts --template knights-trial --provider stub
 *   node --experimental-strip-types evals/genesis-cli.ts --template knights-trial --provider openai --model gpt-6-sol --live --budget-usd 5
 *
 * --after <trace> puts this run on the budget of the one before it, and of those before that:
 * --budget-usd then covers them all, and nothing is sent unless the last one finished its game.
 * --game-usd N is a lower cap for this game alone.
 * --effort overrides the production model default.
 * --max-turns N (default 100) guards a paid run against a loop that never
 * finishes; --trace and --out choose where the trace and game files go. Both are written after
 * every reply, so a run that ends early, also by Ctrl-C, keeps all that was paid for.
 * The budget counts every reply at the price of the model that wrote it. No reply may be longer than
 * what is left pays for, the one that crosses the budget is used, and no request follows. A reply
 * that breaks off is asked for once more. The run stops when another model takes over after a
 * refusal.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createLlmConversation,
  LlmResponseError,
  type LlmTurnResult,
} from "../app/src/agent/llmClient.ts";
import { ProviderRequestError } from "../app/src/agent/providerFailure.ts";
import { createAgentSessionState, type AgentToolResult } from "../src/agent/agentState.ts";
import {
  executeAgentTool,
  executeAgentToolAsync,
  finishAfterFailures,
  GENESIS_TOOLS,
  withImageGen,
  withReferences,
} from "../src/agent/tools.ts";
import { projectToolResult, serializeAgentLog } from "../src/agent/toolTransport.ts";
import { validateGenesis } from "../src/agent/playtest.ts";
import { createGenesisPrompt } from "../src/agent/prompt.ts";
import { installBoilerplateSeed } from "../src/agent/baseTemplate.ts";
import {
  DEFAULT_MODELS,
  MODEL_CAPABILITIES,
  modelPrice,
  resolveModelEffort,
  type ModelEffort,
} from "../src/agent/modelEffort.ts";
import { assertLiveRun, LiveRunRefused } from "./lib/live-guard.ts";
import { measuredCommit } from "./lib/agent-snapshot.ts";
import { PaidReplies, spentBefore } from "./lib/usage.ts";

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
};

interface TraceEntry {
  turn: number;
  type: string;
  payload: unknown;
  durationMs?: number;
}

function metrics(trace: TraceEntry[], elapsedMs: number, boot: AgentToolResult) {
  const usage = { input: 0, output: 0, cachedInput: 0, cacheWriteInput: 0 };
  const failedTurns = new Set<number>();
  let modelTurns = 0,
    repairTurns = 0,
    toolFailures = 0,
    modelLatencyMs = 0,
    toolLatencyMs = 0;
  for (const entry of trace) {
    if (entry.type === "model_output") {
      modelTurns++;
      if (failedTurns.has(entry.turn - 1)) repairTurns++;
      modelLatencyMs += entry.durationMs ?? 0;
      const data = (entry.payload as LlmTurnResult).usage;
      usage.input += data?.input ?? 0;
      usage.output += data?.output ?? 0;
      usage.cachedInput += data?.cachedInput ?? 0;
      usage.cacheWriteInput += data?.cacheWriteInput ?? 0;
    } else if (entry.type === "tool_execution") {
      toolLatencyMs += entry.durationMs ?? 0;
      if (!(entry.payload as { result: AgentToolResult }).result.success) {
        toolFailures++;
        failedTurns.add(entry.turn);
      }
    }
  }
  return {
    usage,
    modelTurns,
    repairTurns,
    toolFailures,
    modelLatencyMs,
    toolLatencyMs,
    elapsedMs,
    boots: {
      success: boot.success,
      ...(boot.error ? { error: boot.error } : {}),
    },
    repairDefinition:
      "A model response immediately following a turn with one or more failed tool calls.",
  };
}

/** What the app lets a new game use without reference art or a picture model. */
const NEW_GAME_TOOLS = withImageGen(withReferences(GENESIS_TOOLS, undefined), false);

/** Failures that pass by themselves, so that asking again can help. */
const PASSING: Record<string, true> = {
  "cut-off": true,
  offline: true,
  "rate-limit": true,
  timeout: true,
  unavailable: true,
};

interface CliArgs {
  template: string;
  provider: "openai" | "anthropic" | "gemini" | "stub";
  model: string;
  apiKey: string;
  effort?: ModelEffort;
  outDir?: string;
  tracePath: string;
  /** A runaway guard for a paid run, not a target: recorded Genesis runs took 15 to 37 turns. */
  maxTurns: number;
  /** The paid run's cap, charged per request at the model's rates; absent for the stub. */
  budgetUsd?: number;
  /** What the runs before this one (--after) already took of that cap. */
  spentUsd?: number;
  /** How long to wait before a reply that broke off is asked for again. */
  retryWaitMs?: number;
}

function parseCliArgs(): CliArgs {
  const args = process.argv.slice(2);
  const options: Record<string, string> = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith("--")) {
        options[key] = next;
        i++;
      } else {
        options[key] = "true";
      }
    }
  }

  const template = options["template"] || "knights-trial";
  let provider = (options["provider"] as CliArgs["provider"]) || "stub";
  if (!options["provider"]) {
    if (process.env["OPENAI_API_KEY"]) provider = "openai";
    else if (process.env["ANTHROPIC_API_KEY"]) provider = "anthropic";
    else if (process.env["GEMINI_API_KEY"]) provider = "gemini";
  }

  const apiKey =
    options["api-key"] ||
    (provider === "openai"
      ? process.env["OPENAI_API_KEY"]
      : provider === "gemini"
        ? process.env["GEMINI_API_KEY"]
        : process.env["ANTHROPIC_API_KEY"]) ||
    "";

  const model = options["model"] || (provider === "stub" ? "stub" : DEFAULT_MODELS[provider]);

  const outDir = options["out"];
  const tracePath = options["trace"] || "evals/last-genesis-trace.json";
  const maxTurns = Number(options["max-turns"] ?? 100);
  if (!Number.isInteger(maxTurns) || maxTurns < 1)
    throw new Error("--max-turns must be a positive integer.");

  let budgetUsd: number | undefined;
  let spentUsd = 0;
  if (provider !== "stub") {
    if (!MODEL_CAPABILITIES[model]?.price)
      throw new Error(`No price is known for ${model}, so --budget-usd could not be enforced.`);
    budgetUsd = assertLiveRun({
      live: options["live"] === "true",
      budgetUsd: options["budget-usd"] === undefined ? undefined : Number(options["budget-usd"]),
      plan: `genesis on ${template} with ${provider} ${model}`,
      offline: "--provider stub",
    });
    if (!apiKey)
      throw new LiveRunRefused(`Refusing to start: ${provider.toUpperCase()}_API_KEY is not set.`);
    if (options["after"] !== undefined) spentUsd = spentBefore(options["after"]);
    if (spentUsd >= budgetUsd)
      throw new LiveRunRefused(
        `Refusing to start: $${spentUsd.toFixed(2)} of $${budgetUsd} is already spent.`,
      );
    if (options["game-usd"] !== undefined) {
      const gameUsd = Number(options["game-usd"]);
      if (!(gameUsd > 0)) throw new LiveRunRefused("Refusing to start: --game-usd is no amount.");
      budgetUsd = Math.min(budgetUsd, spentUsd + gameUsd);
    }
    // The first reply already writes over what is there.
    const paidFor = [options["trace"], outDir].find((path) => path && existsSync(path));
    if (paidFor)
      throw new LiveRunRefused(
        `Refusing to start: ${paidFor} holds an earlier run. Choose another name.`,
      );
  }

  return {
    template,
    provider,
    model,
    apiKey,
    ...(options["effort"] === undefined
      ? {}
      : {
          effort: resolveModelEffort(model, options["effort"] as ModelEffort, provider),
        }),
    ...(outDir === undefined ? {} : { outDir }),
    tracePath,
    maxTurns,
    ...(budgetUsd === undefined ? {} : { budgetUsd, spentUsd }),
  };
}

function loadTemplateText(nameOrPath: string): string {
  if (existsSync(nameOrPath)) {
    return readFileSync(nameOrPath, "utf-8");
  }
  const builtinPath = resolve(`games/${nameOrPath}/SKILL.md`);
  if (existsSync(builtinPath)) {
    return readFileSync(builtinPath, "utf-8");
  }
  throw new Error(`Template not found: ${nameOrPath} (tried ${builtinPath})`);
}

async function runCliGenesis(): Promise<void> {
  const args = parseCliArgs();
  console.log(`${ANSI.bold}${ANSI.cyan}=== AGI Genesis CLI Runner ===${ANSI.reset}`);
  console.log(`${ANSI.gray}Template:  ${ANSI.reset}${args.template}`);
  console.log(`${ANSI.gray}Provider:  ${ANSI.reset}${args.provider} (${args.model})`);

  const templateText = loadTemplateText(args.template);
  const session = createAgentSessionState();
  const trace: TraceEntry[] = [];
  const started = performance.now();
  const commit = measuredCommit();
  let runError: string | undefined;
  let spentUsd = 0;
  /** Write the trace and the game as they stand. */
  const save = () => {
    const boot = validateGenesis(session);
    const summary = metrics(trace, performance.now() - started, boot);
    const run = {
      timestamp: new Date().toISOString(),
      commit,
      template: args.template,
      provider: args.provider,
      model: args.model,
      genesisComplete: session.genesisComplete,
      ...(runError ? { error: runError } : {}),
      spentUsd,
      ...(args.budgetUsd === undefined ? {} : { budgetUsd: args.budgetUsd }),
      ...(args.spentUsd ? { spentBeforeUsd: args.spentUsd } : {}),
      metrics: summary,
      trace,
    };
    mkdirSync(resolve(args.tracePath, ".."), { recursive: true });
    writeFileSync(args.tracePath, JSON.stringify(run, null, 2));
    if (args.outDir) {
      mkdirSync(args.outDir, { recursive: true });
      for (const [filename, content] of session.getFiles())
        writeFileSync(join(args.outDir, filename), content);
    }
    return { boot, summary };
  };

  if (args.provider === "stub") {
    console.log(`\n${ANSI.yellow}Running with offline deterministic stub...${ANSI.reset}`);
    // Write standard words
    executeAgentTool(session, "write_words", {
      words: [
        "look/examine",
        "take/get",
        "open",
        "door",
        "candle",
        "inventory",
        "north",
        "south",
        "east",
        "west",
      ],
    });
    // Write ego view
    executeAgentTool(session, "write_view", {
      num: 0,
      source: [
        "view",
        'description "Ego view"',
        "cel ego 4 4 0",
        ...new Array(4).fill("1111"),
        "endcel",
        "loop 0 ego",
        "loop 1 mirror 0",
        "endview",
      ].join("\n"),
    });
    // Write room 1 picture
    executeAgentTool(session, "write_picture", {
      room: 1,
      source: "vis 1\nline 0,0 159,167\nend\n",
    });
    // Write logic 0
    executeAgentTool(session, "write_logic", {
      room: 0,
      source: `
      if (!isset(f200)) {
        set(f200);
        assignn(v0, 1);
        new.room.v(v0);
      }
      call.v(v0);
      return;
      `,
    });
    // Write logic 1
    executeAgentTool(session, "write_logic", {
      room: 1,
      source: `
      #message 1 "Starting room."
      if (isset(f5)) {
        load.pic(v0);
        draw.pic(v0);
        show.pic();
        load.view(0); animate.obj(0); set.view(0,0); position(0,80,120); draw(0); accept.input();
        print(1);
      }
      return;
      `,
    });
    const finish = executeAgentTool(session, "finish", {
      testReasons: null,
    });
    if (!finish.success) {
      console.error(`${ANSI.red}Stub genesis failed: ${finish.error}${ANSI.reset}`);
      runError = finish.error ?? "Stub genesis failed.";
    } else console.log(`${ANSI.green}✔ Stub genesis completed successfully!${ANSI.reset}`);
  }

  if (args.provider !== "stub") {
    try {
      // Install the same complete Boilerplate the app seeds before Genesis, then
      // describe THAT seed in the prompt — the offered tools must see what
      // the prompt claims, not a lookalike or a blank session. The offline
      // stub above keeps its own intentional direct-authoring fixture.
      const seed = installBoilerplateSeed(session);
      const genesisPrompt = createGenesisPrompt(templateText, seed);
      // Handled between two steps of the run, so no file is left half written.
      process.once("SIGINT", () => {
        runError = "Stopped with Ctrl-C.";
        save();
        console.error(`\n${runError} $${spentUsd.toFixed(4)} counted.`);
        process.exit(130);
      });
      await runProviderGenesis(args, genesisPrompt, session, trace, (spent) => {
        spentUsd = spent;
        save();
      });
    } catch (error) {
      runError = error instanceof Error ? error.message : String(error);
      trace.push({ turn: 0, type: "run_error", payload: { error: runError } });
      console.error(`${ANSI.red}${runError}${ANSI.reset}`);
    }
  }
  const { boot, summary } = save();
  console.log(`${ANSI.gray}Trace written to: ${args.tracePath}${ANSI.reset}`);
  if (args.outDir) console.log(`${ANSI.gray}Game written to: ${args.outDir}${ANSI.reset}`);
  if (args.provider !== "stub") console.log(`This run cost $${spentUsd.toFixed(4)}.`);

  console.log(`${ANSI.gray}Metrics: ${JSON.stringify(summary)}${ANSI.reset}`);
  if (!session.genesisComplete || runError || !boot.success) {
    console.error(`\n${ANSI.red}${ANSI.bold}Genesis authoring failed to complete.${ANSI.reset}`);
    process.exit(1);
  } else {
    console.log(
      `\n${ANSI.green}${ANSI.bold}Genesis authoring finished successfully! All resources compiled.${ANSI.reset}`,
    );
  }
}

/**
 * Run the CLI's authoring loop through the same conversation transport as the app. `keep` gets what
 * the run has cost so far, after every reply and again after its tools.
 */
export async function runProviderGenesis(
  args: CliArgs,
  prompt: string,
  session: ReturnType<typeof createAgentSessionState>,
  trace: TraceEntry[],
  keep: (spentUsd: number) => void = () => {},
): Promise<void> {
  // The longest reply of the dearest models costs more than a whole game may.
  const affordable = (spentUsd: number) => {
    const left = (args.budgetUsd ?? Infinity) - (args.spentUsd ?? 0) - spentUsd;
    return Math.max(1000, Math.round((left / (modelPrice(args.model)?.output ?? 0)) * 1e6));
  };
  const replies: PaidReplies = new PaidReplies(args.model, () => affordable(replies.spentUsd));
  const conversation = createLlmConversation({
    config: {
      provider: args.provider,
      apiKey: args.apiKey,
      model: args.model,
      ...(args.effort === undefined ? {} : { effort: args.effort }),
    },
    run: replies,
  });
  conversation.setAvailableTools(NEW_GAME_TOOLS);
  let message: string | undefined = prompt;
  let again = false;
  for (let turn = 1; turn <= args.maxTurns && !session.genesisComplete; turn++) {
    const total = (args.spentUsd ?? 0) + replies.spentUsd;
    if (args.budgetUsd !== undefined && total >= args.budgetUsd)
      throw new Error(`Budget reached: $${total.toFixed(4)} of $${args.budgetUsd} spent.`);
    console.log(
      `\n${ANSI.bold}--- Turn ${turn} (${args.provider}: ${args.model}) ---${ANSI.reset}`,
    );
    const requestedAt = performance.now();
    const before = conversation.getTranscript().length;
    const paid = replies.spentUsd;
    const note = (payload: object) => {
      const transcript = conversation.getTranscript().slice(before);
      trace.push({
        turn,
        type: "model_output",
        payload: { ...payload, costUsd: replies.spentUsd - paid, transcript },
        durationMs: performance.now() - requestedAt,
      });
      keep(replies.spentUsd);
    };
    let response: LlmTurnResult;
    try {
      response =
        message === undefined
          ? await conversation.complete()
          : await conversation.sendUserMessage(message);
    } catch (error) {
      const broken = error instanceof ProviderRequestError ? error : null;
      const { usage, telemetry } = error instanceof LlmResponseError ? error : {};
      note({ usage, telemetry, error: error instanceof Error ? error.message : String(error) });
      if (again || turn === args.maxTurns || !broken || !PASSING[broken.kind]) throw error;
      again = true;
      // The conversation holds the message already.
      message = undefined;
      console.log(`${ANSI.yellow}${broken.message} Asking once more...${ANSI.reset}`);
      await setTimeout(args.retryWaitMs ?? 30_000);
      continue;
    }
    again = false;
    message = undefined;
    note(response);
    const other = [...replies.models].find((model) => model !== args.model);
    if (other)
      throw new Error(
        `${other} took over from ${args.model} after a refusal. The run stops, because the game would no longer measure ${args.model}.`,
      );
    if (response.text) console.log(`${ANSI.gray}${response.text}${ANSI.reset}`);
    if (response.toolCalls.length === 0) {
      console.log(`${ANSI.yellow}Model provided text without tool calls. Nudging...${ANSI.reset}`);
      message =
        "Genesis is not yet complete. Please call write_words, write_view, write_picture, write_logic, and finish.";
      continue;
    }
    const results = [];
    const failed: string[] = [];
    for (const tc of response.toolCalls) {
      console.log(`${ANSI.cyan}▶ [Tool Call] ${ANSI.bold}${tc.name}${ANSI.reset}`);
      const toolStarted = performance.now();
      const waiting = tc.name === "finish" ? finishAfterFailures(failed) : undefined;
      const toolRes: AgentToolResult = session.genesisComplete
        ? { success: false, error: "Not executed: genesis was completed earlier in this response." }
        : waiting
          ? { success: false, error: waiting }
          : await executeAgentToolAsync(session, tc.name, tc.input, {
              allowedTools: NEW_GAME_TOOLS,
            });
      if (toolRes.success) {
        console.log(
          `  ${ANSI.green}✔ ${tc.name} succeeded${ANSI.reset} ${ANSI.gray}${JSON.stringify(toolRes.details || {})}${ANSI.reset}`,
        );
      } else {
        if (!toolRes.details?.["gameTestsFailed"]) failed.push(tc.name);
        console.log(`  ${ANSI.red}✖ ${tc.name} failed: ${toolRes.error}${ANSI.reset}`);
        console.log(`  ${ANSI.gray}Args: ${JSON.stringify(tc.input, null, 2)}${ANSI.reset}`);
      }
      trace.push({
        turn,
        type: "tool_execution",
        durationMs: performance.now() - toolStarted,
        payload: JSON.parse(serializeAgentLog({ tool: tc.name, args: tc.input, result: toolRes })),
      });
      results.push({
        toolCallId: tc.id,
        result: projectToolResult(toolRes, session.diagnostics),
      });
    }
    conversation.appendToolResults(results);
    keep(replies.spentUsd);
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCliGenesis().catch((e) => {
    console.error("Fatal Genesis error:", e);
    process.exit(1);
  });
}
