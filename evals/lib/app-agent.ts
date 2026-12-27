/**
 * The Agent of the app on a game held in memory: the same project session,
 * conversation, prompt and tools as the Agent panel, with memory in place of
 * browser storage. app/e2e/eval-requests.spec.ts sends one message through the
 * real panel and through here and compares the two requests.
 */
import { AgentSession } from "../../app/src/agent/agentSession.ts";
import type { AgentRunState } from "../../app/src/agent/agentRun.ts";
import {
  createLlmConversation,
  type LlmConfig,
  type LlmRequestTelemetry,
  type LlmTurnResult,
  type UnifiedConversation,
} from "../../app/src/agent/llmClient.ts";
import {
  createWorkspaceAgent,
  type WorkspaceAgentRuntime,
} from "../../app/src/agent/workspaceAgent.ts";
import type { CachedGameData } from "../../app/src/project/gameTypes.ts";
import { openProjectSession } from "../../app/src/project/projectSession.ts";
import type { ProjectChange } from "../../src/authoring/projectContent.ts";
import { requireProjectId } from "../../src/gameIdentity.ts";
import { requestCost } from "./usage.ts";

/** A run still going after this long ends and is recorded. */
const RUN_TIMEOUT_MS = 20 * 60_000;

export type EvalGame = Pick<CachedGameData, "title" | "files" | "words"> &
  Partial<Pick<CachedGameData, "authoringState" | "library">>;

interface EvalToolCall {
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly success: boolean;
}

/** What the runs so far asked of the provider and did to the game. */
function openRecord(config: LlmConfig) {
  const telemetry: LlmRequestTelemetry[] = [];
  const calls: EvalToolCall[] = [];
  let ended = 0;
  let current: AgentRunState | null = null;
  return {
    telemetry,
    calls,
    /** The app's own account of the task in hand. */
    noteTask(task: AgentRunState | null) {
      if (task) current = task;
    },
    endTask() {
      ended += current?.spent ?? 0;
      current = null;
    },
    /** The larger of the app's account and the priced replies: a failed request is in only one. */
    costUsd: () =>
      Math.max(
        ended + (current?.spent ?? 0),
        telemetry.reduce(
          (sum, { usage }) => sum + (usage ? (requestCost(config.model, usage) ?? 0) : 0),
          0,
        ),
      ),
  };
}

export interface EvalAgentOptions {
  readonly config: LlmConfig;
  /** The running game as the Agent's tools see it. */
  readonly runtime?: WorkspaceAgentRuntime;
}

/** Bytes too long to read in a stored transcript become their length. */
export function lightTranscript(items: readonly unknown[]): string {
  return JSON.stringify(items, (_key, value: unknown) =>
    typeof value === "string" && value.length > 2000 ? `[${value.length} chars]` : value,
  );
}

let opened = 0;

/** The Agent panel. The stub provider answers with the app's own offline script. */
export function openAppAgent(game: EvalGame, { config, runtime }: EvalAgentOptions) {
  const record = openRecord(config);
  const session = openProjectSession({
    data: { ...game, projectId: requireProjectId(`eval-${++opened}`), authoredAt: "" },
    lifetime: "eval",
    admission: {
      runToken: "eval",
      async admit() {
        return { status: "committed", expected: null, current: null, patchGeneration: 1 };
      },
    },
    async write(request) {
      return {
        commitId: request.commitId,
        workspaceId: request.workspaceId,
        candidateHash: "eval",
        documents: request.documents,
        saved: {
          ...request.expected!,
          generation: request.expected!.generation + 1,
          buildId: request.buildId,
        },
      };
    },
  });
  /** The app's own conversation; its replies and tool results are noted on the way. */
  function noted(conversation: UnifiedConversation): UnifiedConversation {
    const open = new Map<string, LlmTurnResult["toolCalls"][number]>();
    const note = async (pending: Promise<LlmTurnResult>) => {
      const turn = await pending;
      if (turn.telemetry) record.telemetry.push(turn.telemetry);
      for (const call of turn.toolCalls) open.set(call.id, call);
      return turn;
    };
    return {
      ...conversation,
      sendUserMessage: (...args) => note(conversation.sendUserMessage(...args)),
      complete: () => note(conversation.complete()),
      appendToolResults(results) {
        for (const { toolCallId, result } of results) {
          const call = open.get(toolCallId);
          if (call)
            record.calls.push({ tool: call.name, args: call.input, success: result.success });
        }
        conversation.appendToolResults(results);
      },
    };
  }
  const agent = createWorkspaceAgent({
    session,
    profileId: session.model.capture().lastAdmissibleBuild!.identity.profileId,
    config: () => config,
    ...(config.provider === "stub"
      ? {}
      : {
          conversation: (config, transcript, run, catalog, sessionId) =>
            noted(createLlmConversation({ config, transcript, run, catalog, sessionId })),
        }),
  });
  // send() reads the proposed change before it applies it.
  agent.autoApprove = false;
  return {
    record,
    /** The game's files as they stand now. */
    files: () => session.model.capture().lastAdmissibleBuild!.files(),
    transcript: () => agent.current().transcript,
    /**
     * Type `instruction` in the Agent panel, in Play or in Create, and apply what comes back. A
     * task that pauses would wait for a person, so it ends here with the reason of its pause.
     */
    async send(
      mode: "play" | "create",
      instruction: string,
      room: number,
      attachedReferences: readonly string[] = [],
    ): Promise<{ text: string; changes: readonly ProjectChange[] }> {
      let ended = "";
      const leave = (reason: string) => {
        ended ||= reason;
        agent.leave();
      };
      const note = () => {
        const { task } = agent;
        record.noteTask(task);
        return task?.status === "paused" ? `paused: ${task.reason}` : "";
      };
      const off = agent.subscribe(() => {
        const paused = note();
        if (paused) queueMicrotask(() => leave(paused));
      });
      const timer = setTimeout(() => leave("timed out"), RUN_TIMEOUT_MS);
      try {
        const text = await agent.submit({
          instruction,
          mode,
          // What the panel sends along when nothing is selected.
          context: `\nCurrent room ${room}`,
          runtime: () => ({
            ...runtime,
            referenceArt: async () => runtime?.referenceArt?.(attachedReferences),
          }),
        });
        const changes = agent.pending()?.changes() ?? [];
        if (changes.length) await agent.approve();
        return { text, changes };
      } catch (error) {
        ended ||= note();
        // The next message would join the unfinished task, so that goes too.
        await agent.cancel();
        throw ended ? new Error(ended, { cause: error }) : error;
      } finally {
        clearTimeout(timer);
        off();
        record.endTask();
      }
    },
  };
}

/** The app's room builder: it writes a missing room when the player walks in or asks on the map. */
export function openRoomBuilder(game: EvalGame, options: EvalAgentOptions) {
  const record = openRecord(options.config);
  let args: Record<string, unknown> = {};
  const session = AgentSession.fromAuthoredData(
    options.config,
    (kind, _message, data) => {
      const event = (data ?? {}) as {
        telemetry?: LlmRequestTelemetry;
        tool?: string;
        args?: Record<string, unknown>;
        result?: { success: boolean };
      };
      if (kind === "telemetry" && event.telemetry) record.telemetry.push(event.telemetry);
      // A call is announced with its arguments and reported again with its result.
      if (event.args) args = event.args;
      if (event.tool && event.result)
        record.calls.push({ tool: event.tool, args, success: event.result.success });
    },
    game.files,
    game.words,
    [],
    undefined,
    game.authoringState,
  );
  if (options.runtime) session.setRuntime(options.runtime);
  return {
    record,
    files: (): ReadonlyMap<string, Uint8Array> => session.state.getFiles(),
    transcript: () => session.getBackgroundChats().flatMap((chat) => chat.transcript),
    async build(context: { room: number; from: number; description?: string }): Promise<void> {
      const { description, ...request } = context;
      if (description !== undefined) {
        const key = String(context.room);
        const world = session.state.authoring.world;
        world.rooms = {
          ...world.rooms,
          [key]: {
            ...(world.rooms[key] ?? { title: `Room ${context.room}`, exits: {} }),
            description,
          },
        };
      }
      let ended = "";
      const end = (reason: string) => {
        ended ||= reason;
        session.task.cancel();
      };
      const monitor = setInterval(() => {
        const task = session.task.snapshot();
        if (task.status === "paused") end(`paused: ${task.reason}`);
      }, 20);
      const timer = setTimeout(() => end("timed out"), RUN_TIMEOUT_MS);
      try {
        await session.handle({ op: "room", context: request });
      } catch (error) {
        throw ended ? new Error(ended, { cause: error }) : error;
      } finally {
        clearInterval(monitor);
        clearTimeout(timer);
        record.noteTask(session.task.snapshot());
        record.endTask();
      }
    },
  };
}
