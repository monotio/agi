/**
 * What a model is told, so that a stored result can say which Agent it measured.
 *
 * A snapshot is the first request the app sends for one fixed task in the
 * starter game: the system prompt, the tool list and the message around the
 * task. Runners keep the text beside their results and name it by hash;
 * evals/results-status.ts asks today's app for the same request and compares.
 * No request leaves the computer.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentSession } from "../../app/src/agent/agentSession.ts";
import { prepareLocalProject } from "../../app/src/project/localProject.ts";
import { openAppAgent } from "./app-agent.ts";
import { installScriptedProvider, queueScript, type ScriptProvider } from "./scripted-provider.ts";

/** Where the app talks to a model: the panel in Play or Create, a missing room, or a new game. */
export type AgentSurface = "play" | "create" | "room" | "genesis";
export const AGENT_PARTS = ["system", "tools", "message"] as const;
type PerPart = Record<(typeof AGENT_PARTS)[number], string>;

/** What a result says about the Agent it measured. */
export interface MeasuredAgent {
  readonly surface: AgentSurface;
  readonly provider: ScriptProvider;
  readonly model: string;
  /** 1.0.0's results name the first two parts only. */
  readonly sha256: Partial<PerPart>;
}

/** The commit a result was measured at, ending in "-dirty" when files differed from it. */
export function measuredCommit(): string {
  const args = ["describe", "--always", "--dirty", "--abbrev=40", "--exclude=*"];
  const git = spawnSync("git", args, { cwd: import.meta.dirname, encoding: "utf8" });
  return git.stdout?.trim() || "unknown";
}

const textOf = (value: unknown) =>
  typeof value === "string" ? value : JSON.stringify(value ?? null);

/** The parts of one provider request that the app writes. */
export function requestParts(provider: ScriptProvider, body: Record<string, unknown>): PerPart {
  const [system, message] =
    provider === "openai"
      ? [body["instructions"], body["input"]]
      : provider === "gemini"
        ? [body["systemInstruction"], body["contents"]]
        : [body["system"], body["messages"]];
  return { system: textOf(system), tools: textOf(body["tools"]), message: textOf(message) };
}

async function firstRequest(
  surface: AgentSurface,
  provider: ScriptProvider,
  model: string,
): Promise<PerPart> {
  const config = { provider, apiKey: "snapshot", model };
  const game = prepareLocalProject({ title: "Snapshot", kind: "starter" }).data();
  const scripted = installScriptedProvider(provider);
  try {
    if (surface === "play" || surface === "create") {
      scripted.use(queueScript([{ text: "Done." }]));
      await openAppAgent(game, { config }).send(surface, "Look around.", 1);
    } else {
      const session =
        surface === "genesis"
          ? new AgentSession(config, () => {})
          : AgentSession.fromAuthoredData(config, () => {}, game.files, game.words);
      // One request is enough: the task ends as soon as it has been sent.
      const stop = () => {
        session.task.cancel();
        return { text: "Done." };
      };
      scripted.use(queueScript([stop]));
      await (
        surface === "genesis"
          ? session.startGenesis("A quiet meadow.")
          : session.handle({ op: "room", context: { room: 200, from: 1 } })
      ).catch(() => {});
    }
  } finally {
    scripted.restore();
  }
  return requestParts(provider, scripted.requests[0]!.body);
}

/** Today's Agent, and the text that its hashes stand for. */
export async function snapshotAgent(
  surface: AgentSurface,
  provider: ScriptProvider,
  model: string,
): Promise<{ agent: MeasuredAgent; text: PerPart }> {
  const text = await firstRequest(surface, provider, model);
  const hash = (part: string) => createHash("sha256").update(part).digest("hex");
  return {
    agent: {
      surface,
      provider,
      model,
      sha256: { system: hash(text.system), tools: hash(text.tools), message: hash(text.message) },
    },
    text,
  };
}

/** Keep today's Agent beside the results in `dir`; each result there names it. */
export async function keepAgentSnapshot(
  dir: string,
  ...asked: Parameters<typeof snapshotAgent>
): Promise<MeasuredAgent> {
  const { agent, text } = await snapshotAgent(...asked);
  const name = createHash("sha256").update(JSON.stringify(agent.sha256)).digest("hex").slice(0, 12);
  writeFileSync(
    join(dir, `agent-${agent.surface}-${name}.json`),
    JSON.stringify({ ...agent, text }, null, 2) + "\n",
  );
  return agent;
}
