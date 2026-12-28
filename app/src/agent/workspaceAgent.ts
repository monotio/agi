import { gameTestsNeedCreatorReview } from "../../../src/agent/gameTestReview.ts";
import { sameGameTestDefinition } from "../../../src/agent/gameTestComparison.ts";
import { finishReport, withFinishReport, withoutReport } from "../../../src/agent/finishReport.ts";
import { IMAGE_GEN_TOOL_NAMES } from "../../../src/agent/imageGenTools.ts";
import {
  agentTestReview,
  mergeAgentTestChanges,
  type AgentTestReview,
  sameNonTestDocuments,
} from "../../../src/authoring/projectTestsMerge.ts";
import { inspectedResourceKeys, resourceRenderingDependencies } from "./agentResults.ts";
import { agentStepOnto, handoverBaseOf, type AgentStep } from "./projectTurn.ts";
import { agentHandoffContext } from "./agentHandoff.ts";
import type { ProjectContent } from "../../../src/authoring/projectContent.ts";
import { beginProviderTask } from "./providerBudget.ts";
/** One task-chat adapter; ProjectSession remains the sole project writer. */
import {
  DEFAULT_TASK_BUDGET_USD,
  AgentCancelledError,
  AgentRun,
  RequestReplacedError,
  type AgentRunState,
  type TaskSpend,
} from "./agentRun.ts";
import { LENGTH_PAUSE, pauseAfter, newChatPause, STOPPED, type TaskPause } from "./taskPause.ts";
import {
  endsWithReply,
  restageChanges,
  storedTask,
  taskContent,
  type PausedTask,
  type TaskOutcome,
  type UnfinishedChange,
  type UnfinishedTask,
} from "./unfinishedTask.ts";
import { openTaskStore, type FoundTasks, type TaskStore } from "./taskStore.ts";
import {
  configuredImageModelLabel,
  createAgentImageGenerator,
  hasConfiguredImageGenerator,
  readStoredAiSettings,
} from "./agentImageGenerator.ts";
import { gameNotesBlock, imageGenerationPromptNote } from "../../../src/agent/prompt.ts";
import {
  createLlmConversation,
  LlmLengthError,
  LlmResponseError,
  LlmRefusalError,
  type LlmConfig,
  type LlmTurnResult,
  type UnifiedConversation,
} from "./llmClient.ts";
import { ProviderRequestError, refusedAsSent } from "./providerFailure.ts";
import { useAutoApply } from "../settings/autoApply.ts";
import { createProjectAgentDriver, PROJECT_AGENT_TOOLS } from "./projectAgentTools.ts";
import {
  ASK_TOOLS,
  finishAfterFailures,
  readDiagnostic,
  validateAgentHandover,
  validateAgentGameHandover,
  withImageGen,
  withReferences,
  executeAgentToolAsync,
  type AgentImageGenerator,
  type AgentRuntimeDeps,
} from "../../../src/agent/tools.ts";
import { referenceManifest } from "../../../src/agent/referenceTools.ts";
import {
  AgentCandidateError,
  captureAgentWorkspace,
  describeWorkspaceDefects,
} from "../../../src/authoring/projectAgentCandidate.ts";
import { createProjectInspection } from "../../../src/agent/projectInspection.ts";
import { computeResourceRevision } from "../../../src/authoring/resourceRevision.ts";
import { compileProjectDocuments } from "../../../src/authoring/projectDocuments.ts";
import { ProjectModel, StaleProposalError } from "../../../src/authoring/projectModel.ts";
import {
  diffProjectDocuments,
  projectDocumentId,
  sameProjectContent,
} from "../../../src/authoring/projectContent.ts";
import {
  readProjectWorkspace,
  writeProjectWorkspace,
} from "../../../src/authoring/projectWorkspace.ts";
import { base64ToBytes, sha256Hex } from "../../../src/crypto.ts";
import { prepareToolArguments } from "../../../src/agent/schemaValidate.ts";
import { projectToolResult } from "../../../src/agent/toolTransport.ts";
import type { ProjectChange } from "../../../src/authoring/projectContent.ts";
import type { ImageCel } from "../../../src/creative/imageOperations.ts";
import { PROFILES } from "../../../src/runtime/profile.ts";
import { documentLabel } from "../../../src/logic/numberedLabels.ts";
import { projectLabelContext } from "../shell/projectLabelContext.ts";
import { colourIdForProfile, colourTableForProfile } from "../../../src/runtime/colourTables.ts";
import { parseWordsTok } from "../../../src/logic/words.ts";
import { disassembleLogic } from "../../../src/logic/disassembler.ts";
import { disassemblePicture } from "../../../src/picture/source.ts";
import type { ProjectProposal, ProjectSnapshot } from "../../../src/authoring/projectModel.ts";
import { readBindingsDocument } from "../../../src/authoring/projectBindings.ts";
import type { ProjectSession } from "../project/projectSession.ts";
import type { ProfileId } from "../../../src/runtime/profile.ts";
import {
  readAgentChats,
  chatTitle,
  type AgentChat,
  type AgentRequest,
  type AgentResult,
  type PendingAgentReview,
} from "../../../src/agent/chats.ts";
import type { AgentToolResult } from "../../../src/agent/agentState.ts";
import { VOCABULARY_ACTIONS } from "../../../src/vocabulary.ts";
import { formatToolProgressLabel } from "../authoring/agentActivityFeed.ts";
import { WORKSPACE_AGENT_TOOLS } from "./workspaceAgentTools.ts";
import type { ToolDefinition } from "../../../src/agent/tools.ts";

import { workspaceSelection, selectionScene } from "./workspaceSelection.ts";
import { createSelectionStub } from "./selectionStub.ts";
import { SELECTION_TOOL_NAMES } from "../../../src/agent/selectionTools.ts";
import { proposeNames } from "../../../src/agent/namingTools.ts";

/** A turn that ends without a change and without a reply names why in place of an empty reply. */
function stoppedNotice(
  readOnly: boolean,
  cause: { stopReason?: string; failure?: string; withdrew: boolean; finished: boolean },
): string {
  const next = readOnly ? "Ask again." : "Ask again, or describe the change differently.";
  const failure = cause.failure
    ? `${cause.failure.length > 240 ? `${cause.failure.slice(0, 239)}…` : cause.failure.replace(/[^.!?…]$/, "$&.")}`
    : "";
  if (cause.stopReason === "max_tokens")
    return `The agent reached its reply length limit before it finished. ${readOnly ? "Ask a shorter question." : "Ask for a smaller change."}`;
  if (cause.stopReason === "refusal")
    return "The agent declined this request. Describe it differently.";
  if (cause.withdrew)
    return `The agent withdrew its changes${failure ? ` after this error: ${failure}` : "."} ${next}`;
  if (failure) return `The agent stopped after this error: ${failure} ${next}`;
  if (cause.finished && !readOnly) return `${UNCHANGED} ${next}`;
  return `The agent ended its turn without ${readOnly ? "an answer" : "a reply or a change"}. ${next}`;
}
const HANDOFF =
  "Summarize this task for a different model using the compaction summary pattern: objective, decisions, completed changes, unresolved work, resource identifiers, and next steps. Return only the summary. Preserve user constraints. Omit thinking blocks, credentials and protocol records.";
const FOLLOWUP_ANSWER = "Follow-up answer:";
const CONTINUE_TASK = "Continue the task from successful tool results.";
const READ_AGAIN =
  "The game may have changed since this task began. Read a part again before you change it.";

function followupReply(turn: LlmTurnResult): string {
  const text = turn.text?.trim() ?? "";
  const marked = text.match(/^Follow-up answer:[ \t]*([\s\S]*)/im)?.[1];
  if (marked !== undefined) return marked.trim();
  if (!turn.toolCalls.length) return text;
  // With tools, unmarked prose can be a progress update. Providers without
  // message phases use the requested answer label above.
  return (turn.assistantMessages ?? [])
    .filter((message) => message.phase === "final_answer")
    .map((message) => message.text)
    .join("\n")
    .trim();
}

class CreatorTestReviewRequired extends Error {}
/** The review holds a version for the creator to pick, so nothing new starts in its chat. */
export class PickFirst extends Error {}
export interface AgentReview extends AgentStep {
  /** The step as the Agent made it, to put on a later game; absent when its stored base is damaged. */
  readonly offered: ProjectProposal | undefined;
  /** The game that its tests ran on. */
  readonly tested: ProjectSnapshot | undefined;
  /** The game that it was last put on. */
  game?: ProjectSnapshot;
  readonly chatId: string;
  readonly messageId: string;
  changes(): ReturnType<ProjectProposal["changes"]>;
  /** The tests comparison Apply commits now, a plain read: Apply carries the `touched` part it was shown. */
  tests(): AgentTestReview | undefined;
}
/** Apply refused because a touched test no longer matches the comparison the creator saw. */
export class AgentTestReviewChanged extends Error {
  constructor() {
    super("A test in this review changed. Check the Tests comparison again, then choose Apply.");
  }
}
export interface ApproveOptions {
  readonly automatic?: boolean;
  readonly taskRuntime?: WorkspaceAgentRuntime;
  /** The touched definitions of the Tests comparison on screen at the Apply click; absent when none was. */
  readonly shownTests?: AgentTestReview["touched"];
  /**
   * The creator was told which unsaved edits clash with these changes and chose to apply:
   * those edits then wait beside the game's parts for a choice.
   */
  readonly chooseAfterwards?: boolean;
}
export type ReplyFormatter = (reply: string) => {
  text: string;
  context?: string;
  result?: AgentResult;
};
export interface AgentSubmission extends AgentTurnContext {
  readonly instruction: string;
  readonly context?: string;
  readonly mode: "play" | "create";
  readonly readOnly?: boolean;
  readonly formatReply?: ReplyFormatter;
}
/** What one run of a task starts from: a new message, or a task that stopped before it finished. */
interface TaskStart {
  readonly instruction: string;
  readonly context: string;
  readonly readOnly?: boolean;
  /** Background work: no card of its own, so a failure ends it. */
  readonly automatic?: boolean;
  readonly formatReply?: ReplyFormatter | undefined;
  readonly turnContext?: AgentTurnContext;
  readonly from?: UnfinishedTask;
  /** The provider refused `from`'s conversation as it was. */
  readonly refused?: boolean;
  /** The person pressed Continue at the budget: the task gets one more. */
  readonly addBudget?: boolean;
}
export interface WorkspaceAgentRuntime extends AgentRuntimeDeps {
  /** Reads of the running game go on after this task's step, or its Continue, took up `after`. */
  readonly advanceRevision?: (before: string, after: string, nativeAdmission: boolean) => void;
}
export interface AgentTurnContext {
  readonly mode?: "play" | "create";
  readonly profileId?: ProfileId;
  readonly runtime?: () => WorkspaceAgentRuntime;
}
export type ConversationSession = Pick<
  ProjectSession,
  | "allowMissingRooms"
  | "chats"
  | "closed"
  | "drafts"
  | "flush"
  | "history"
  | "model"
  | "redo"
  | "saveChats"
  | "submit"
  | "subscribe"
  | "undo"
  | "workingSnapshot"
> &
  Partial<
    Pick<ProjectSession, "beforeHandOver" | "draftClashes" | "projectId" | "lifetime" | "ready">
  >;
interface Options {
  readonly session: ConversationSession;
  /** Where unfinished tasks are stored; without it they last as long as the page. */
  readonly tasks?: (failed: (failed: boolean) => void) => TaskStore;
  readonly readOnly?: boolean;
  readonly profileId: ProfileId;
  readonly config: () => LlmConfig;
  readonly conversation?: (
    config: LlmConfig,
    transcript: unknown[],
    run: AgentRun,
    catalog?: readonly ToolDefinition[],
    sessionId?: string,
  ) => UnifiedConversation;
  readonly runtime?: () => WorkspaceAgentRuntime;
  readonly changed?: () => void;
  readonly beforeApprove?: () => Promise<void>;
}
function conversation(
  config: LlmConfig,
  transcript: unknown[],
  run: AgentRun,
  catalog: readonly ToolDefinition[] = WORKSPACE_AGENT_TOOLS,
  sessionId?: string,
): UnifiedConversation {
  if (config.provider === "stub") return stubConversation(transcript);
  return createLlmConversation({ config, transcript, run, catalog, sessionId });
}
/** The numbers read_project_context names for one kind of document, as in "logic:0-3,7; words". */
function namedNumbers(message: string, kind: "logic" | "picture"): number[] {
  const ranges = new RegExp(`\\b${kind}:([\\d,-]+)`).exec(message)?.[1]?.split(",") ?? [];
  return ranges.flatMap((range) => {
    const [first = 0, last = first] = range.split("-").map(Number);
    return Array.from({ length: last - first + 1 }, (_, index) => first + index);
  });
}
/**
 * Offline authoring uses real validation and admission, with a deterministic resource edit. It
 * reads the messages of its tools, as a model does: a long field in the details is only counted.
 */
function stubConversation(initial: unknown[]): UnifiedConversation {
  const transcript = [...initial];
  let step = 0;
  let prompt = "";
  let projectContext = "";
  let selected: UnifiedConversation | undefined;
  return {
    setAvailableTools() {},
    async sendUserMessage(text, images) {
      if (text.includes("Selection: PICTURE") || text.includes("Selection: VIEW")) {
        selected = createSelectionStub(text.split("Request:\n").at(-1) ?? text, transcript);
        return selected.sendUserMessage(text, images);
      }
      prompt = text;
      if (text.startsWith("Answer questions about this game")) {
        const reply = text.includes('Return a JSON object {"synonyms"')
          ? '{"synonyms":["inspect","check"]}'
          : text.includes('Return a JSON object {"commands"')
            ? '{"commands":["look tree","climb tree"]}'
            : "This test provider can inspect the game; connect a model for hints and debugging.";
        transcript.push({ role: "user", text }, { role: "assistant", text: reply });
        return { text: reply, toolCalls: [] };
      }
      step = 0;
      transcript.push({ role: "user", text });
      return {
        text: "Plan: inspect the project, then prepare the changes.",
        toolCalls: [{ id: "context", name: "read_project_context", input: {} }],
      };
    },
    appendToolResults(results) {
      if (selected) return selected.appendToolResults(results);
      for (const entry of results) {
        transcript.push({ role: "assistant", text: JSON.stringify(entry) });
        if (entry.result.details?.["documents"]) projectContext = entry.result.message ?? "";
      }
    },
    async complete() {
      if (selected) return selected.complete();
      if (/launch|vacuum death/i.test(prompt)) {
        if (step++ === 0) {
          const roomMatch = /room\s*(\d+)/i.exec(prompt);
          const room = roomMatch ? Number(roomMatch[1]) : 8;
          return {
            toolCalls: [
              {
                id: "launch",
                name: "configure_launch",
                input: {
                  room,
                  action: "create",
                  name: "Vacuum death",
                  cameFrom: { room: 7, edge: 4 },
                  flags: [{ id: 77, value: true }],
                  variables: [{ id: 90, value: 123 }],
                  selected: true,
                },
              },
            ],
          };
        }
        const text = "Created a launch for the vacuum death in Room 8.";
        transcript.push({ role: "assistant", text });
        return { text, toolCalls: [] };
      }
      if (step++ === 0) {
        const [picture] = namedNumbers(projectContext, "picture");
        const logics = namedNumbers(projectContext, "logic");
        const room = Number(/Current room (\d+)/.exec(prompt)?.[1]);
        const logic = logics.includes(room) ? room : logics.find((num) => num !== 0);
        if (picture === undefined || logic === undefined)
          return { text: "The project is ready for a task.", toolCalls: [] };
        return {
          toolCalls: [
            {
              id: "logic",
              name: "read_document",
              input: { key: `logic:${logic}`, offset: null, limit: null },
            },
            {
              id: "picture",
              name: "read_document",
              input: { key: `picture:${picture}`, offset: null, limit: null },
            },
            ...(prompt.includes("look at sign")
              ? [
                  {
                    id: "words",
                    name: "read_document",
                    input: { key: "words", offset: null, limit: null },
                  },
                ]
              : []),
          ],
        };
      }
      if (step === 2) {
        const reads = transcript
          .filter((item) => item && typeof item === "object" && "text" in item)
          .map((item) => {
            try {
              return JSON.parse((item as { text: string }).text) as { result?: AgentToolResult };
            } catch {
              return {};
            }
          })
          .filter((item) => item.result?.details?.["key"]);
        const signResponse = prompt.includes("look at sign");
        const changes = reads.slice(signResponse ? -3 : -2).map((item) => {
          const r = item.result!;
          const key = String(r.details!["key"]);
          const bytes =
            r.details!["kind"] === "bytes"
              ? base64ToBytes(/\): ([\w+/=]*)/.exec(r.message ?? "")![1]!)
              : undefined;
          const text =
            bytes && key.startsWith("logic:")
              ? disassembleLogic(bytes)
              : bytes && key.startsWith("picture:")
                ? disassemblePicture(bytes)
                : (r.message?.split(":\n").slice(1).join(":\n") ?? "");
          if (signResponse && key === "words") {
            const entries: [string, number][] = bytes
              ? parseWordsTok(bytes).map(({ word, id }) => [word, id])
              : JSON.parse(text);
            if (!entries.some(([word]) => word === "at")) entries.push(["at", 0]);
            if (!entries.some(([word]) => word === "sign"))
              entries.push(["sign", Math.max(1, ...entries.map(([, group]) => group)) + 1]);
            return { key, content: JSON.stringify(entries) };
          }
          if (signResponse && key.startsWith("logic:"))
            return {
              key,
              content: 'if (said("look", "sign")) { print("Welcome sign"); }\n' + text,
            };
          return {
            key,
            content: key.startsWith("logic:")
              ? /#message/.test(text)
                ? text.replace(/#message (\d+) "[^"]*"/, '#message $1 "Welcome sign"')
                : text.replace(/print\("(?:[^"\\]|\\.)*"\)/, 'print("Welcome sign")')
              : text.replace(/vis \d+/, "vis 4"),
          };
        });
        return {
          toolCalls: [
            {
              id: "proposal",
              name: "propose_changes",
              input: { label: chatTitle(prompt.split("Request:\n")[1] ?? "Welcome sign"), changes },
            },
          ],
        };
      }
      const text = "Added a welcome sign.";
      transcript.push({ role: "assistant", text });
      return { text, toolCalls: [] };
    },
    recordInterruption(text) {
      if (selected) return selected.recordInterruption?.(text);
      transcript.push({ role: "user", text });
    },
    getTranscript() {
      return selected?.getTranscript() ?? structuredClone(transcript);
    },
  };
}
function replyCount(transcript: readonly unknown[] | null): number {
  return (transcript ?? []).filter((entry) => (entry as { role?: string }).role === "assistant")
    .length;
}
/** `turnContext` is missing for a task from an earlier page; the panel then gives its own. */
type WaitingTask = PausedTask & {
  readonly turnContext?: AgentTurnContext;
  /** The provider read its last request and refused it as it was. */
  readonly refused?: boolean;
};

let sequence = 0;
const owned = new WeakMap<
  ConversationSession,
  { agent: ReturnType<typeof createWorkspaceAgent>; options: Options }
>();
export function borrowWorkspaceAgent(options: Options) {
  const existing = owned.get(options.session);
  if (existing) {
    if (options.beforeApprove)
      Object.assign(existing.options, { beforeApprove: options.beforeApprove });
    return existing.agent;
  }
  const { session } = options;
  const own: Options = {
    tasks: (failed) =>
      openTaskStore(() => ({ projectId: session.projectId!, lifetime: session.lifetime! }), failed),
    ...options,
  };
  const agent = createWorkspaceAgent(own);
  owned.set(session, { agent, options: own });
  return agent;
}
const UNCHANGED = "The agent finished without changing anything.";
const DAMAGED =
  "The project changed while the agent worked. Send a follow-up to revise these changes.";
const MOVED = "The game changed. Check these changes again, then choose Apply.";
const LEFT_ERRORS = "This change left errors. Check Problems, or choose Undo this.";
/** What the Agent reads when its step met changes of the creator: its own copies are old now. */
function creatorChangesHint(step: ProjectProposal, game: ProjectSnapshot): string {
  const [own, now] = [step.documents(), game.documents()];
  const parts = diffProjectDocuments(own, now).map(({ key }) => key);
  if (!parts.length) return "";
  const names = ({ bindings }: typeof own) => readBindingsDocument(String(bindings ?? "{}"));
  const was = names(own);
  const moved = Object.entries(names(now)).map(([name, { kind, num }]) =>
    was[name] && was[name].num !== num ? ` ${name} is ${kind} ${num} now.` : "",
  );
  return `IMPORTANT: the creator changed the game while you worked. These parts now hold the creator's changes too: ${parts.join(", ")}. Keep them. Your copies are out of date, so read each of these parts again before you change it.${moved.join("")}`;
}
export function createWorkspaceAgent(options: Options) {
  const session = options.session;
  const store = session.chats();
  let review: AgentReview | null = null;
  const reviews = new Map<string, AgentReview>();
  function reviewOf(
    offered: ProjectProposal | undefined,
    chatId: string,
    messageId: string,
    step: AgentStep,
    tested?: ProjectSnapshot,
  ): AgentReview {
    return {
      ...step,
      offered,
      tested,
      chatId,
      messageId,
      changes: () => step.proposal.changes(),
      tests: () =>
        agentTestReview(
          step.proposal.base.documents(),
          session.model.capture().documents(),
          step.proposal.changes(),
          PROFILES[options.profileId],
        ),
    };
  }
  const comparisonOf = ({ base, documents }: ProjectProposal) => ({
    baseDocumentId: base.documentId,
    base: writeProjectWorkspace(base.documents()),
    baseImage: writeProjectWorkspace(base.lastAdmissibleBuild!.documents()),
    candidate: writeProjectWorkspace(documents()),
  });
  const isGame = (game: ProjectSnapshot | undefined) =>
    !!game && sameNonTestDocuments(game.documents(), session.model.capture().documents());
  function closeReview(chat: AgentChat): void {
    delete chat.pendingReview;
    reviews.delete(chat.id);
    if (review?.chatId === chat.id) review = null;
  }
  /**
   * Puts the pending review on the game as it is now, so it compares and applies what the creator
   * sees. A report of tests that ran on another game goes. With nothing left to change it ends.
   */
  function followGame(): void {
    const game = session.model.capture();
    if (!review?.offered || applying || review.game === game) return;
    review.game = game;
    if (isGame(review.proposal.base)) return;
    const { offered, chatId, messageId, tested } = review;
    const step = agentStepOnto(session, offered, options.profileId);
    const ended = !step.problem && !step.proposal.changes().length;
    const chat = store.chats.find(({ id }) => id === chatId)!;
    const at = chat.messages.findIndex((message) => message.id === messageId);
    const { testReport, result, ...said } = chat.messages[at]!;
    const text = withoutReport(said.text, testReport);
    if (ended) chat.messages[at] = { ...said, text: `${text}\n\n${UNCHANGED}` };
    else if (step.both.length || step.problem || !isGame(tested))
      chat.messages[at] = { ...said, text, result: result! };
    reviews.set(chatId, (review = reviewOf(offered, chatId, messageId, step)));
    if (!ended) return;
    closeReview(chat);
    void saveMessages();
  }
  for (const chat of store.chats) {
    const pending = chat.pendingReview;
    if (!pending) continue;
    const currentImage = session.model.capture().lastAdmissibleBuild!;
    const files = Object.fromEntries(currentImage.files());
    const currentBase = {
      documents: currentImage.documents(),
      profileId: currentImage.identity.profileId,
    };
    let invalidBase = false;
    let build;
    try {
      build = compileProjectDocuments({
        files,
        documents: readProjectWorkspace(pending.baseImage ?? pending.base),
        profileId: options.profileId,
        base: currentBase,
      });
    } catch {
      invalidBase = true;
      build = compileProjectDocuments({
        files,
        documents: currentImage.documents(),
        profileId: options.profileId,
        base: currentBase,
      });
    }
    const model = new ProjectModel({
      documents: readProjectWorkspace(pending.base),
      digest: sha256Hex,
      build,
    });
    const base = model.capture();
    const proposal = model.propose(
      base,
      pending.label,
      diffProjectDocuments(base.documents(), readProjectWorkspace(pending.candidate)),
    );
    reviews.set(
      chat.id,
      invalidBase || base.documentId !== pending.baseDocumentId
        ? reviewOf(undefined, chat.id, pending.messageId, { proposal, both: [], problem: DAMAGED })
        : reviewOf(proposal, chat.id, pending.messageId, { proposal, both: [] }),
    );
  }
  review = store.active === null ? null : (reviews.get(store.active) ?? null);
  let activeRun: AgentRun | null = null;
  /** The AI settings of the task in progress. */
  let runConfig: LlmConfig | undefined;
  /** The task in progress; settles once everything about it is saved. */
  let driving: Promise<void> = Promise.resolve();
  let activeRequest: AgentRequest | null = null;
  let nextSteps: { id: string; text: string }[] = [];
  let acceptingSteps = false;
  const completedRuns = new Map<string, AgentRunState>();
  /** Edit tasks that stopped before they finished, by chat; each waits for Continue or Discard. */
  const unfinished = new Map<string, WaitingTask>();
  /** How the editor that asked a question shows its answer. */
  const replyFormats = new Map<string, ReplyFormatter>();
  const autoApply = useAutoApply();
  /** Parts where the creator's unsaved edits clash with the review that Apply was asked for. */
  let clash: {
    readonly review: NonNullable<typeof review>;
    readonly keys: readonly string[];
    readonly automatic: boolean;
  } | null = null;
  const reviewOutcomes = new Map<string, string>();
  let error = "";
  /** The first error that the last applied change left, for the model to repair. */
  let leftError = "";
  /** What the model must know when the last applied step met changes of the creator. */
  let hint = "";
  /** Plain sentences about parts of the game that cannot be read or are missing. */
  let notice: readonly string[] = [];
  /** What Discard left behind, until the next task or chat. */
  let discardNotice = "";
  let chatSaveError = "";
  let taskStoreFailed = false;
  let foundTasks: FoundTasks | undefined;
  let busy = false;
  let applying = false;
  let actionQueue: string[] | null = null;
  let actionChat: string | null = null;
  let appliedDuringRun:
    { resources: readonly string[]; documentId: string; commit: string | null }[] | null = null;
  const progress: string[] = [];
  const observers = new Set<() => void>();
  const knownChats = new Set(store.chats.map((chat) => chat.id));
  function syncTasks() {
    for (const chat of session.chats().chats)
      if (!knownChats.has(chat.id)) {
        store.chats.push(chat);
        knownChats.add(chat.id);
      }
  }
  const notify = () => {
    followGame();
    options.changed?.();
    for (const observer of observers) observer();
  };
  const id = () => `chat-${Date.now()}-${++sequence}`;
  // A closed session saved its chats first, and a tab that opens the game has them from there.
  const save = async () => {
    syncTasks();
    if (!session.closed) await session.saveChats(store);
    notify();
  };
  const flush = async () => {
    if (!session.closed) await session.flush();
  };
  const saveFailed = (cause: unknown) => {
    if (session.closed) return;
    chatSaveError = "Saving the conversation failed. Retry save.";
    progress.push(cause instanceof Error ? cause.message : String(cause));
  };
  function syntheticUserEntry(provider: string, text: string) {
    if (provider === "stub") return { role: "user", text };
    if (provider === "gemini") return { role: "user", parts: [{ text }] };
    return { role: "user", content: text };
  }
  function action(chat: AgentChat, decision: string, details: Record<string, unknown> = {}) {
    const snapshot = session.model.capture();
    const text = JSON.stringify({
      format: "monotio.agi.user-action",
      version: 1,
      decision,
      resultingRevision: {
        documentId: snapshot.documentId,
        revision: snapshot.revision,
        commit: session.history.capture().cursor,
      },
      ...details,
    });
    if (actionQueue !== null && busy && chat.id === actionChat) actionQueue.push(text);
    else chat.transcript.push(syntheticUserEntry(chat.provider, text));
  }
  function newChat(title = "New chat", background = false): AgentChat {
    if ((busy || applying) && !background)
      throw new Error("Finish the current task before starting a chat.");
    const config = options.config();
    const chat: AgentChat = {
      id: id(),
      title,
      provider: config.provider,
      model: config.model,
      transcript: [],
      messages: [],
      sessionId: crypto.randomUUID(),
      ...(background ? { background: true } : {}),
    };
    knownChats.add(chat.id);
    store.chats.push(chat);
    if (!background) {
      store.active = chat.id;
      review = null;
      error = "";
      discardNotice = "";
      notify();
    }
    void save()
      .then(flush)
      .catch((cause) => {
        saveFailed(cause);
        notify();
      });
    return chat;
  }
  const tasks =
    session.projectId === undefined
      ? undefined
      : options.tasks?.((failed) => {
          if (taskStoreFailed === failed) return;
          taskStoreFailed = failed;
          notify();
        });
  /** Save the chats now, so a reload finds the message that was just sent. */
  async function saveMessages(): Promise<void> {
    try {
      await save();
      await flush();
      chatSaveError = "";
    } catch (cause) {
      saveFailed(cause);
      notify();
    }
  }
  /** Leaving the game ends the task here and keeps its record for the next visit. */
  function leaveGame(keep = false): Promise<boolean> | undefined {
    activeRun?.setAside();
    return tasks?.close(driving, keep);
  }
  session.beforeHandOver?.(() => leaveGame(true));
  let closing = false;
  session.subscribe(() => {
    undone = undefined;
    if (session.closed) {
      if (closing) return;
      closing = true;
      void leaveGame();
    } else {
      syncTasks();
      tasks?.follow();
    }
    notify();
  });
  if (store.active === null) newChat();
  followGame();
  /** Show the tasks that an earlier page left, each in its own chat. */
  async function restoreTasks(from: TaskStore): Promise<void> {
    await session.ready;
    const found = await from.load();
    if (session.closed) return;
    syncTasks();
    for (const { taskId, record } of found.tasks) {
      const chat = store.chats.find((entry) =>
        entry.messages.some((message) => message.id === taskId && message.request),
      );
      const messages = chat?.messages.filter((entry) => entry.taskId === taskId) ?? [];
      const request = chat?.messages.find((entry) => entry.id === taskId)?.request;
      if (!chat || !request) {
        // This tab may have read the chats before the task began, so it is for a newer page.
        from.leave(taskId);
        continue;
      }
      // A saved reply that says what the task cost ended it; only the removal was cut short.
      if (messages.some((entry) => entry.role === "assistant" && entry.spend)) {
        void from.remove(taskId).catch(() => {});
        continue;
      }
      // A task that moved to a new chat left its conversation behind.
      const moved = chat.id !== record.chatId;
      unfinished.set(
        chat.id,
        storedTask(
          request,
          moved ? { ...record, transcript: null, decisions: chat.transcript.length } : record,
        ),
      );
      // The chat may have been saved before the record or after it. What the model has is in the
      // record's conversation; everything else goes out with the next request.
      chat.messages = chat.messages.map((message) =>
        message.taskId === taskId && message.delivery && message.delivery !== "cancelled"
          ? { ...message, delivery: record.received.includes(message.id) ? "received" : "queued" }
          : message,
      );
    }
    foundTasks = found;
    notify();
  }
  const restoring = tasks && restoreTasks(tasks).catch(() => {});
  function current(): AgentChat {
    return structuredClone(store.chats.find((chat) => chat.id === store.active)!);
  }
  let defaultImageGenerator: AgentImageGenerator | undefined;
  function resolveImageGenerator(runtime: AgentRuntimeDeps): AgentImageGenerator | undefined {
    if (runtime.imageGenerator) return runtime.imageGenerator;
    if (!hasConfiguredImageGenerator(readStoredAiSettings())) return undefined;
    defaultImageGenerator ??= createAgentImageGenerator({
      settings: readStoredAiSettings,
      run: () => activeRun,
    });
    return defaultImageGenerator;
  }

  function assertLive() {
    activeRun?.assertActive();
    if (session.closed) throw new Error("The project session was closed.");
  }
  async function approve(keys?: readonly string[], approval: ApproveOptions = {}) {
    const { automatic = false, taskRuntime } = approval;
    const approving = review;
    if (!automatic && isPaused()) await setAside();
    if (approving === null || applying || (!automatic && busy)) return;
    if (review !== approving) throw new Error(MOVED);
    applying = true;
    notify();
    try {
      await options.beforeApprove?.();
      const changes = approving
        .changes()
        .filter((change) => keys === undefined || keys.includes(change.key));
      if (changes.length === 0) throw new Error("Select a change to apply.");
      if (keys === undefined && approving.both.length)
        throw new Error("You and the Agent both changed a part. Pick a version of it first.");
      // An unsaved edit that cannot be combined with a change would have to wait for a choice.
      // Apply asks first, and an automatic Apply leaves the review pending with the reason.
      const clashing = approval.chooseAfterwards ? [] : (session.draftClashes?.(changes) ?? []);
      clash = clashing.length ? { review: approving, keys: clashing, automatic } : null;
      if (clash) return;
      const requireAutomaticTestReview = () => {
        if (!automatic) return;
        const current = session.model.capture();
        const latest = mergeAgentTestChanges(
          approving.proposal.base.documents(),
          current.documents(),
          changes,
          PROFILES[options.profileId],
        );
        const tests = latest.find((change) => change.key === "tests");
        const offeredTests = changes.find((change) => change.key === "tests");
        if (
          tests &&
          (gameTestsNeedCreatorReview(
            current.read("tests")?.content,
            tests.content,
            PROFILES[options.profileId],
          ) ||
            gameTestsNeedCreatorReview(
              approving.proposal.base.read("tests")?.content,
              offeredTests?.content,
              PROFILES[options.profileId],
            ))
        )
          throw new CreatorTestReviewRequired(
            "Existing test edits need creator review. Review the Tests changes, then choose Apply.",
          );
      };
      // Apply commits the comparison the creator saw. An Apply that carries none
      // (the chat banner, a preview of another resource, a reload) saw what the
      // Agent's own review implies: the touched names as they were in its base.
      const base = approving.proposal.base.documents();
      const profile = PROFILES[options.profileId];
      const asked = approving.offered ?? approving.proposal;
      const was = asked.base.documents();
      const expectedTests =
        approval.shownTests ?? agentTestReview(was, was, asked.changes(), profile)?.touched ?? {};
      // A touched name that already holds what Apply leaves is not overwritten, so it passes unseen.
      const requireShownTests = () => {
        if (automatic || !changes.some((change) => change.key === "tests")) return;
        const now = agentTestReview(base, session.model.capture().documents(), changes, profile);
        const touched = now?.touched ?? {};
        for (const name of new Set([...Object.keys(expectedTests), ...Object.keys(touched)]))
          if (
            !sameGameTestDefinition(expectedTests[name] ?? null, touched[name] ?? null) &&
            !sameGameTestDefinition(touched[name] ?? null, now?.committed[name] ?? null)
          )
            throw new AgentTestReviewChanged();
      };
      let ownedCommit: string | undefined;
      let ownedParent: string | undefined;
      let result: Awaited<ReturnType<ConversationSession["submit"]>> | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (approving.problem) throw new Error(approving.problem);
        if (!isGame(approving.proposal.base)) throw new Error(MOVED);
        try {
          requireAutomaticTestReview();
          requireShownTests();
        } catch (cause) {
          if (cause instanceof CreatorTestReviewRequired) return;
          throw cause;
        }
        const current = session.model.capture();
        const merged = mergeAgentTestChanges(
          approving.proposal.base.documents(),
          current.documents(),
          changes,
          PROFILES[options.profileId],
        );
        const proposal = session.model.propose(current, approving.proposal.label, merged);
        if (!proposal.changes().length) {
          result = {
            status: "unchanged",
            diagnostics: [],
            expected: null,
            current: null,
            patchGeneration: 0,
          };
          break;
        }
        const gameChanged = merged.some((change) => change.key !== "tests");
        let admittedRevision = current.lastAdmissibleBuild!.identity.revision;
        if (gameChanged) {
          // Validate the complete selected game; test failures remain document evidence.
          const ws = captureAgentWorkspace({
            documents: proposal.documents(),
            files: Object.fromEntries(current.lastAdmissibleBuild!.files()),
            profileId: options.profileId,
            baseDocuments: current.lastAdmissibleBuild!.documents(),
            baseProfileId: current.lastAdmissibleBuild!.identity.profileId,
            allowMissingRooms: session.allowMissingRooms,
          });
          ws.propose("Validate selection", []);
          const validatedState = ws.openToolState().state;
          validatedState.handoverBase = () =>
            handoverBaseOf(current, options.profileId, session.allowMissingRooms);
          const verdict = validateAgentGameHandover(validatedState);
          if (!verdict.success) throw new Error(verdict.error ?? "Handover rejected.");
          admittedRevision = computeResourceRevision(Object.fromEntries(validatedState.getFiles()));
        }
        const existingCommits = new Set(
          session.history.capture().commits.map((commit) => commit.id),
        );
        assertLive();
        try {
          result = await session.submit({
            proposal,
            beforeCommit: () => {
              assertLive();
              requireAutomaticTestReview();
              requireShownTests();
            },
            label: `AI: ${proposal.label}`,
            origin: "agent",
            author: "agent",
            chatId: approving.chatId,
            messageId: approving.messageId,
          });
        } catch (error) {
          if (error instanceof CreatorTestReviewRequired) return;
          if (attempt === 0 && error instanceof StaleProposalError) continue;
          throw error;
        }
        // A change that leaves errors is in the project all the same, so its message keeps Undo.
        if (!["committed", "unchanged", "restartRequired", "diagnostics"].includes(result.status))
          throw new Error("The changes could not be applied. Check Problems and revise them.");
        const own = session.history
          .capture()
          .commits.find(
            (commit) =>
              !existingCommits.has(commit.id) &&
              commit.chatId === approving.chatId &&
              commit.messageId === approving.messageId,
          );
        ownedCommit = own?.id;
        ownedParent = own?.parent ?? undefined;
        if (gameChanged && result.status !== "diagnostics")
          taskRuntime?.advanceRevision?.(
            current.lastAdmissibleBuild!.identity.revision,
            admittedRevision,
            result.status !== "restartRequired",
          );
        break;
      }
      if (!result) throw new Error("The project changed again. Choose Apply again.");
      const commit = ownedCommit;
      const chat = store.chats.find((chat) => chat.id === approving.chatId)!;
      chat.messages = chat.messages.map((message) =>
        message.id === approving.messageId
          ? {
              ...message,
              ...(commit && ownedParent ? { beforeCommit: ownedParent, commit } : {}),
              result: {
                kind: "changes",
                documentId: session.model.capture().documentId,
                resources: changes.map((change) => change.key),
                status: "applied",
              },
            }
          : message,
      );
      reviewOutcomes.set(approving.messageId, automatic ? "Applied automatically" : "Applied");
      hint = asked === approving.proposal ? "" : creatorChangesHint(asked, session.model.capture());
      action(chat, "approve", {
        resources: changes.map((change) => change.key),
        outcome: result.status,
        ...(hint ? { hint } : {}),
      });
      if (chat.id === actionChat && commit)
        appliedDuringRun?.push({
          resources: changes.map((change) => change.key),
          documentId: session.model.capture().documentId,
          commit,
        });
      closeReview(chat);
      leftError = result.diagnostics.find((entry) => entry.severity === "error")?.message ?? "";
      if (leftError) error = LEFT_ERRORS;
      notify();
      await save();
      return commit;
    } finally {
      applying = false;
      notify();
    }
  }
  /** The chat keeps what the task cost and which of its messages never reached the model. */
  function settleTask(
    chat: AgentChat,
    taskId: string,
    completed: AgentRunState,
    undelivered: readonly string[],
  ): void {
    completedRuns.set(chat.id, completed);
    const finalMessage = chat.messages.findLast(
      (message) => message.role === "assistant" && message.taskId === taskId,
    );
    chat.messages = chat.messages.map((message) => {
      if (undelivered.includes(message.id)) return { ...message, delivery: "cancelled" };
      if (message !== finalMessage) return message;
      return {
        ...message,
        spend: {
          amount: completed.reportedSpent,
          budget: completed.budget,
          priceKnown: completed.priceKnown,
          incomplete: completed.usageIncomplete,
        },
      };
    });
  }
  /** Remove a task's record before its work goes; a refusal says how to try again. */
  async function forgetTask(taskId: string): Promise<boolean> {
    try {
      await tasks?.remove(taskId);
      return true;
    } catch {
      error = "This browser could not remove the unfinished task. Press Discard again.";
      return false;
    }
  }
  /** A task that ends without a result takes its own unfinished review with it, never an earlier one. */
  function dropReviewOf(chat: AgentChat, taskId: string): void {
    const messageId = chat.pendingReview?.messageId;
    if (!chat.messages.some((entry) => entry.id === messageId && entry.taskId === taskId)) return;
    chat.messages = chat.messages.filter((entry) => entry.id !== messageId);
    closeReview(chat);
  }
  /**
   * End a task without its staged changes. The chat keeps what was said, the answers it already
   * got and the changes that were applied; `record` adds a line to the conversation.
   */
  function discardTask(
    chat: AgentChat,
    task: UnfinishedTask,
    outcome: TaskOutcome,
    cause: unknown,
    record: ((text: string) => void) | undefined,
  ): void {
    const taskId = task.request.id;
    if (cause instanceof AgentCancelledError && !activeRun?.aside && !session.closed)
      discardNotice = chat.messages.some((entry) => entry.taskId === taskId && entry.commit)
        ? "Discarded. Changes already applied stay in the game."
        : "Discarded. The game is unchanged.";
    record?.("The task was interrupted; outstanding tools were not executed.");
    dropReviewOf(chat, taskId);
    const inspectionAnswers = task.answers.filter((answer) => !answer.needsHandover);
    if (inspectionAnswers.length)
      chat.messages.push({
        id: id(),
        role: "assistant",
        taskId,
        text: inspectionAnswers.map((answer) => answer.text).join("\n\n"),
      });
    action(chat, "interruption", {
      outcome: cause instanceof LlmRefusalError ? "refused" : "interrupted",
      ...(cause instanceof ProviderRequestError ? { kind: cause.kind } : {}),
      // A refusal can quote the half answer, which must not go back to the model.
      error:
        cause instanceof LlmRefusalError
          ? "The model declined the request."
          : cause instanceof Error
            ? cause.message
            : String(cause),
      ...outcome,
    });
  }
  function drive(chat: AgentChat, start: TaskStart): Promise<void> {
    return (driving = work(chat, start));
  }
  async function work(chat: AgentChat, start: TaskStart): Promise<void> {
    if (session.closed) throw new Error("The project session was closed.");
    if (busy || applying) throw new Error("Wait for the current task to finish.");
    const { instruction, context, automatic = false, formatReply, turnContext = {}, from } = start;
    const readOnly = start.readOnly === true || options.readOnly === true;
    const profileId = from?.request.profileId ?? turnContext.profileId ?? options.profileId;
    if (!PROFILES[profileId]) throw new Error(`Unknown AGI profile: ${profileId}`);
    busy = true;
    error = "";
    discardNotice = "";
    progress.length = 0;
    let base = readOnly ? session.workingSnapshot() : session.model.capture();
    // Edits taken up again were never checked as a whole, so their own open references count
    // as new against the game's.
    let referenceFindings: ReadonlyMap<string, number> | undefined;
    function captureWorkspace(documents: Readonly<Record<string, ProjectContent>>) {
      return captureAgentWorkspace({
        ...(referenceFindings ? { referenceFindings } : {}),
        documents,
        files: Object.fromEntries(base.lastAdmissibleBuild!.files()),
        profileId,
        baseDocuments: base.lastAdmissibleBuild!.documents(),
        baseProfileId: base.lastAdmissibleBuild!.identity.profileId,
        allowMissingRooms: session.allowMissingRooms,
      });
    }
    let workspace = readOnly ? undefined : captureWorkspace(base.documents());
    if (from) referenceFindings = workspace?.referenceFindings;
    if (workspace) notice = describeWorkspaceDefects(workspace.defects);
    let staged: ReturnType<ReturnType<typeof captureAgentWorkspace>["openToolState"]> | undefined;
    let inspection: ReturnType<typeof createProjectInspection> | undefined;
    // What the task's tools remember between calls; every new tool state starts empty.
    const diagnostics = new Map<string, AgentToolResult>();
    const refusedViews = new Map<number, string>();
    function editWorkspace() {
      if (!workspace) throw new Error("Editing is unavailable during inspection.");
      return workspace;
    }
    let stagedNotes: string | undefined;
    let finishStatus = "";
    let finishLines: readonly string[] = [];
    // Why a turn with no change and no reply stopped: the first tool failure of
    // the latest batch that had one, unless a later finish passed, and whether
    // the agent withdrew its changes after that failure.
    let stopFailure: string | undefined;
    let withdrew = false;
    // Why a picture or view has no generated image, until a message has said it.
    const imageNotices = new Map<string, string>();
    function takeImageNotices(): string[] {
      const lines = [...new Set(imageNotices.values())];
      imageNotices.clear();
      return lines;
    }
    let scene: Awaited<ReturnType<typeof selectionScene>> = {};
    let selection = readOnly
      ? undefined
      : workspaceSelection(context, base.documents(), PROFILES[profileId]!, scene);
    function withStagedNotes(changes: readonly ProjectChange[]) {
      return stagedNotes === undefined
        ? changes
        : [
            ...changes.filter((change) => change.key !== "notes"),
            { key: "notes", content: stagedNotes },
          ];
    }
    function projectDriver() {
      if (readOnly)
        return createProjectAgentDriver({
          profileId,
          get diagnostics() {
            return inspection?.diagnostics ?? [];
          },
          documents: () => base.documents(),
        });
      const captured = editWorkspace();
      return createProjectAgentDriver({
        ...captured,
        propose(label, changes) {
          const replacesNotes = changes.some((change) => change.key === "notes");
          const coordinated = replacesNotes ? changes : withStagedNotes(changes);
          const proposal = staged
            ? staged.finish(label, coordinated)
            : captured.propose(label, coordinated);
          if (replacesNotes) stagedNotes = undefined;
          return proposal;
        },
      });
    }
    let driver = projectDriver();
    let selectionReview = "";
    /** Undo brings back what goes in: only tests, a version to pick and a doubtful result wait. */
    let forceReview = false;
    /** Continue found that the game or the creator had moved on; that holds until the task ends. */
    let reviewHeld = false;
    let stagedLabel: string | undefined;
    function withChanges(
      documents: Readonly<Record<string, ProjectContent>>,
      changes: readonly ProjectChange[],
    ) {
      const next = { ...documents };
      for (const { key, content } of changes) {
        if (content === null) delete next[key];
        else next[key] = content;
      }
      return next;
    }
    function stagedProposal() {
      const offered = driver.pending();
      const label = offered?.label ?? stagedLabel ?? chatTitle(instruction);
      const coordinated = withStagedNotes(offered?.changes() ?? []);
      const checked = staged
        ? staged.finish(label, coordinated)
        : from && editWorkspace().propose(label, coordinated);
      const changes = checked?.changes() ?? coordinated;
      const documents = withChanges(editWorkspace().documents(), changes);
      // A native edit can supersede the earlier proposal's title without
      // supplying a new one. Review and History must describe the same edit.
      const revised =
        !offered &&
        (awaitingFollowupAnswer || followupAnswers.length > 0) &&
        (changes.length > 0 || stagedNotes !== undefined);
      return session.model.propose(
        base,
        revised ? "Revised game edits" : label,
        diffProjectDocuments(base.documents(), documents),
      );
    }
    function hasHandoverDocuments(proposal: ProjectProposal) {
      if (persisted.some((entry) => entry.commit !== null)) return true;
      const current = session.model.capture();
      const changes = mergeAgentTestChanges(
        base.documents(),
        current.documents(),
        proposal.changes(),
        PROFILES[profileId]!,
      );
      return session.model.propose(current, "Handover", changes).changes().length > 0;
    }
    /** The game that the last tests to pass, or to be explained, ran on. */
    let tested: ProjectSnapshot | undefined;
    function handoverState(proposal: ProjectProposal) {
      const candidate = captureWorkspace(proposal.documents()).openToolState().state;
      candidate.readCommittedTests = () => session.model.capture().read("tests")?.content;
      candidate.finishTestsBase = proposal.base.read("tests")?.content ?? null;
      candidate.handoverBase = () =>
        handoverBaseOf(proposal.base, profileId, session.allowMissingRooms);
      return candidate;
    }
    function openWorkspace(documents: Readonly<Record<string, ProjectContent>>, label?: string) {
      const next = captureWorkspace(documents);
      const nextSelection = workspaceSelection(context, documents, PROFILES[profileId]!, scene);
      workspace = next;
      stagedLabel = label;
      staged = undefined;
      stagedNotes = undefined;
      selection = nextSelection;
      driver = projectDriver();
    }
    function stageChanges(
      label: string,
      candidate: ProjectProposal,
      changes: readonly ProjectChange[],
    ) {
      const documents = withChanges(candidate.documents(), changes);
      const captured = editWorkspace();
      captured.propose(label, diffProjectDocuments(captured.documents(), documents));
      openWorkspace(documents, label);
    }
    const config = options.config();
    runConfig = config;
    // A task keeps the budget it began with; a new one in AI settings counts for the next task.
    const allowance = from?.spend.allowance ?? config.budgetUsd;
    if (!automatic)
      beginProviderTask(allowance ?? DEFAULT_TASK_BUDGET_USD, from?.spend, start.addBudget);
    const run = new AgentRun(
      config.model,
      (state) => {
        storeSpend(state);
        notify();
      },
      allowance,
    );
    activeRun = run;
    run.hasNewMessage = () => nextSteps.length > 0;
    const request: AgentRequest = from?.request ?? {
      id: id(),
      mode: turnContext.mode ?? "create",
      capability: readOnly ? "inspect" : "edit",
      profileId,
      documentId: base.documentId,
      revision: base.revision,
      context,
    };
    activeRequest = request;
    if (formatReply) replyFormats.set(request.id, formatReply);
    nextSteps = chat.messages.flatMap(({ id, taskId, delivery, text }) =>
      taskId === request.id && delivery === "queued" ? [{ id, text }] : [],
    );
    acceptingSteps = true;
    if (!from) {
      chat.messages.push({
        id: request.id,
        request,
        role: "user",
        text: instruction,
        ...(context ? { context } : {}),
      });
      if (chat.title === "New chat") chat.title = chatTitle(instruction);
    }
    const stored = readOnly || automatic ? undefined : tasks;
    const sent = automatic ? undefined : saveMessages();
    const make = options.conversation ?? conversation;
    let provider: UnifiedConversation | undefined;
    let unreported: { toolCallId: string; result: AgentToolResult }[] = [];
    // The tools of the reply in progress, until every one of them has a result.
    let openCalls: LlmTurnResult["toolCalls"] = [];
    // Follow-ups on their way to the model, and the conversation without them.
    let sending: { ids: readonly string[]; before: unknown[] } | undefined;
    let storedEdits: readonly ProjectChange[] | undefined;
    /** What the record holds, and whether it was written for a pause. */
    let record = from && taskContent(chat.id, from);
    let recordWaits = false;
    /** The conversation that was refused goes out once more; a reply ends that. */
    let resent = false;
    let decisions = chat.transcript.length;
    let restored = from === undefined;
    actionQueue = [];
    actionChat = chat.id;
    const persisted: { resources: readonly string[]; documentId: string; commit: string | null }[] =
      [];
    appliedDuringRun = persisted;
    const touched = new Set<string>();
    const inspectedDocuments: Record<string, ProjectContent> = {};
    const inspectedDependencies: Record<string, ProjectContent> = {};
    const resourceSnapshots: Record<string, ReturnType<typeof writeProjectWorkspace>> = {};
    function flushActions() {
      for (const text of actionQueue ?? []) provider?.recordInterruption?.(text);
      actionQueue = [];
    }
    let awaitingFollowupAnswer = from?.awaitingAnswer ?? false;
    const followupAnswers = [...(from?.answers ?? [])];
    let followupAnswerStart = followupAnswers.length;
    let followupPhase: "none" | "reading" | "editing" | "finish rejected" = "none";
    let followupAnswerMark = 0;
    let hadFollowupFailure = false;
    function abandonFollowup() {
      if (followupPhase === "none") return;
      followupAnswers.length = Math.min(followupAnswers.length, followupAnswerMark);
      followupAnswerStart = Math.min(followupAnswerStart, followupAnswerMark);
      awaitingFollowupAnswer = true;
      followupPhase = "none";
      hadFollowupFailure = false;
    }
    function keepFollowupAnswer(turn: LlmTurnResult, batchFailed = false) {
      if (!awaitingFollowupAnswer && followupAnswerStart === followupAnswers.length) return;
      if (batchFailed) {
        followupAnswers.length = followupAnswerStart;
        awaitingFollowupAnswer = true;
        return;
      }
      if (turn.stopReason === "refusal" || turn.stopReason === "max_tokens") return;
      const answer = followupReply(turn);
      if (!answer) return;
      const needsHandover =
        !readOnly &&
        Boolean(validatedHandover || staged || stagedNotes !== undefined || driver.pending());
      followupAnswers[followupAnswerStart] = { text: answer, needsHandover };
      awaitingFollowupAnswer = false;
    }
    async function receiveNextSteps(textOnly = false) {
      assertLive();
      const receiving = nextSteps;
      nextSteps = [];
      if (receiving.length)
        sending = {
          ids: [...(sending?.ids ?? []), ...receiving.map((step) => step.id)],
          before: sending?.before ?? provider!.getTranscript(),
        };
      if (
        !textOnly &&
        !readOnly &&
        (followupPhase === "none" || (followupPhase === "reading" && validatedHandover))
      ) {
        followupPhase = "reading";
        followupAnswerMark = followupAnswers.length;
        hadFollowupFailure = false;
      }
      awaitingFollowupAnswer = true;
      followupAnswerStart = followupAnswers.length;
      const questions = receiving.map((step) => step.text);
      const instruction = textOnly
        ? "The task has finished. Use the conversation and final tool results to answer every outstanding creator follow-up directly. Give only the answer text. Mention any requested changes still needed."
        : `Follow-up for the current task. Keep this turn's original capabilities and context. Reconsider pending changes before handover. Give a direct written answer to every unanswered follow-up. When including the answer alongside tool calls, put it last and start it on a new line with "${FOLLOWUP_ANSWER}". Use that label only when you can answer all outstanding follow-ups. Keep progress updates separate.`;
      const response = await provider!.sendUserMessage(
        [instruction, ...questions].join("\n\n"),
        undefined,
        textOnly ? { textOnly: true } : undefined,
      );
      if (textOnly && response.toolCalls.length)
        provider!.appendToolResults(
          response.toolCalls.map((call) => ({
            toolCallId: call.id,
            result: {
              success: false,
              error: "The task finished. This request is for a written reply.",
            },
          })),
        );
      assertLive();
      markReceived();
      return response;
    }
    function markReceived() {
      const received = sending?.ids ?? [];
      sending = undefined;
      if (!received.length) return;
      chat.messages = chat.messages.map((message) =>
        received.includes(message.id) ? { ...message, delivery: "received" } : message,
      );
      notify();
    }
    /** The edits made so far, read back without the whole-game check. */
    function stagedEdits(): readonly ProjectChange[] {
      const coordinated = withStagedNotes(driver.pending()?.changes() ?? []);
      return diffProjectDocuments(
        base.documents(),
        withChanges(editWorkspace().documents(), staged?.changes(coordinated) ?? coordinated),
      );
    }
    function taskAt(
      transcript: unknown[] | null,
      changes: readonly ProjectChange[],
      requestFollows = false,
    ) {
      const before = base.documents();
      return {
        request,
        provider: chat.provider,
        model: chat.model,
        transcript,
        decisions,
        received: chat.messages.flatMap((message) =>
          message.taskId === request.id && message.delivery === "received" ? [message.id] : [],
        ),
        answers: [...followupAnswers],
        awaitingAnswer: awaitingFollowupAnswer,
        label: driver.pending()?.label ?? stagedLabel,
        changes: changes.map(({ key, content }): UnfinishedChange => ({
          key,
          before: before[key] ?? null,
          content,
        })),
        review: forceReview,
        spend: spendOf(run.snapshot(), requestFollows),
      } satisfies UnfinishedTask;
    }
    const spendOf = (state: AgentRunState, requestFollows: boolean): TaskSpend => ({
      amount: state.spent,
      budget: state.budget,
      allowance: state.allowance,
      priceKnown: state.priceKnown,
      // A page that closes during the next request never hears what it cost.
      incomplete: state.usageIncomplete || requestFollows,
    });
    function storeTask(task: UnfinishedTask, ready?: Promise<unknown>): Promise<void> {
      record = taskContent(chat.id, task);
      return stored?.save(request.id, record, ready) ?? Promise.resolve();
    }
    /** A pause can last for days, and the reply before it may be paid for and not used yet. */
    function storeSpend(state: AgentRunState): void {
      const waits = state.status === "paused";
      if (!stored || !record || waits === recordWaits || !(waits || state.status === "running"))
        return;
      recordWaits = waits;
      record = { ...record, spend: spendOf(state, !waits) };
      void stored.save(request.id, record);
    }
    /** Store the task after a finished step, when the conversation and the edits agree. */
    function storeStep(calls: LlmTurnResult["toolCalls"]): void {
      if (!stored) return;
      // Reading the edits back takes a while in a large game, so a step that only read the game
      // keeps the ones from before.
      let changes = storedEdits;
      if (!changes || calls.some((call) => !ASK_TOOLS.includes(call.name)))
        try {
          changes = storedEdits = stagedEdits();
        } catch {
          storedEdits = undefined;
          return; // The last record's conversation and edits still belong together.
        }
      void storeTask(taskAt(provider!.getTranscript(), changes, true));
    }
    /** Everything Continue needs, taken from a run that ends here. */
    function unfinishedTask(cause: unknown): UnfinishedTask {
      if (from && !restored) return from;
      const reported = new Set(unreported.map((entry) => entry.toolCallId));
      const results = [
        ...unreported,
        ...openCalls
          .filter((call) => !reported.has(call.id))
          .map((call) => ({
            toolCallId: call.id,
            result: {
              success: false,
              error: "Tool call was not executed: the task stopped before this step.",
            },
          })),
      ];
      unreported = [];
      openCalls = [];
      if (results.length) provider?.appendToolResults(results);
      // A reply that ended badly still read the follow-ups; a request without one did not.
      if (cause instanceof LlmResponseError) markReceived();
      const unread = sending?.before;
      const decided = actionQueue ?? [];
      actionQueue = [];
      for (const text of decided) provider?.recordInterruption?.(text);
      let transcript = unread
        ? [...unread, ...decided.map((text) => syntheticUserEntry(chat.provider, text))]
        : (provider?.getTranscript() ?? null);
      let changes: readonly ProjectChange[] = [];
      if (workspace)
        try {
          changes = stagedEdits();
        } catch {
          // The conversation would tell of edits that cannot be read back, so Continue starts
          // the request over from the ones that can.
          transcript = null;
          changes = diffProjectDocuments(
            base.documents(),
            withChanges(workspace.documents(), withStagedNotes([])),
          );
        }
      // Claude's client takes back a declined request. Without one reply to the task, its
      // conversation no longer holds what was asked, so another model gets the request anew.
      if (
        cause instanceof LlmRefusalError &&
        config.provider === "anthropic" &&
        replyCount(transcript) === replyCount(chat.transcript)
      )
        transcript = null;
      return taskAt(transcript, changes);
    }
    let handedOver = false;
    let validatedHandover:
      | {
          proposal: ProjectProposal;
          status: string;
          lines: readonly string[];
          selectionReview: string;
        }
      | undefined;
    let retainedHandover = false;
    function retainPreviousHandover() {
      if (!validatedHandover) return undefined;
      assertLive();
      acceptingSteps = false;
      retainedHandover = true;
      forceReview = true;
      finishStatus = validatedHandover.status;
      finishLines = validatedHandover.lines;
      selectionReview = validatedHandover.selectionReview;
      abandonFollowup();
      return validatedHandover.proposal;
    }
    function openNativeToolState(tool: string) {
      if (driver.pending()) {
        const proposal = stagedProposal();
        if (ASK_TOOLS.includes(tool)) return handoverState(proposal);
        openWorkspace(proposal.documents(), proposal.label);
      }
      staged ??= editWorkspace().openToolState();
      Object.assign(staged.state, { refusedViews });
      staged.state.readCommittedTests = () => session.model.capture().read("tests")?.content;
      staged.state.finishTestsBase = base.read("tests")?.content ?? null;
      staged.state.handoverBase = () => handoverBaseOf(base, profileId, session.allowMissingRooms);
      return staged.state;
    }
    let capturedRuntime: WorkspaceAgentRuntime = {};
    let failedSave: { cause: unknown } | undefined;
    let kept: WaitingTask | undefined;
    async function offer(proposal: ProjectProposal, text: string) {
      assertLive();
      const changes = proposal.changes();
      if (!changes.length) {
        dropReviewOf(chat, request.id);
        return false;
      }
      const current = session.model.capture();
      const actualChanges = mergeAgentTestChanges(
        base.documents(),
        current.documents(),
        changes,
        PROFILES[profileId]!,
      );
      const testsChange = actualChanges.find((change) => change.key === "tests");
      if (testsChange) {
        forceReview ||=
          gameTestsNeedCreatorReview(
            current.read("tests")?.content,
            testsChange.content,
            PROFILES[profileId]!,
          ) ||
          gameTestsNeedCreatorReview(
            base.read("tests")?.content,
            changes.find((change) => change.key === "tests")?.content,
            PROFILES[profileId]!,
          );
      }
      const messageId = id();
      chat.messages.push({
        id: messageId,
        role: "assistant",
        taskId: request.id,
        result: {
          kind: "changes",
          documentId: base.documentId,
          resources: changes.map((change) => change.key),
          status: "pending",
        },
        text: [
          withFinishReport(finishStatus, finishLines, text || proposal.label, "\n\n"),
          ...takeImageNotices(),
          selectionReview,
        ]
          .filter(Boolean)
          .join("\n\n"),
        ...(finishStatus || finishLines.length
          ? { testReport: finishReport(finishStatus, finishLines) }
          : {}),
      });
      const offeredBefore = reviews.get(chat.id);
      review = reviewOf(proposal, chat.id, messageId, { proposal, both: [] }, tested);
      chat.pendingReview = {
        label: proposal.label,
        messageId,
        baseRevision: base.revision,
        baseCommit: session.history.capture().cursor!,
        ...comparisonOf(proposal),
      };
      // The same changes offered again keep the question about the creator's unsaved edits.
      if (clash !== null && clash.review === offeredBefore)
        clash =
          JSON.stringify(offeredBefore.changes()) === JSON.stringify(review.changes())
            ? { ...clash, review }
            : null;
      reviews.set(chat.id, review);
      notify();
      assertLive();
      const joined = reviews.get(chat.id);
      // Where both changed one place the creator chooses between the versions in the review, and
      // what the task adds later waits there too.
      forceReview ||= !!joined?.both.length;
      const waits = forceReview || !joined || !!joined.problem;
      if ((autoApply.enabled.value || automatic) && !waits) {
        try {
          await approve(undefined, { automatic: true, taskRuntime: capturedRuntime });
        } catch (cause) {
          // It waits after all, for example because the creator changed its line just now.
          forceReview = true;
          error = cause instanceof Error ? cause.message : String(cause);
          notify();
          return true;
        }
        if (review) {
          forceReview = true;
          return true;
        }
        touched.clear();
        base = session.model.capture();
        openWorkspace(base.documents());
      }
      return true;
    }
    try {
      await run.run(async () => {
        // A crash during the first request must find the task, so the request waits for it. A
        // refused write shows its notice and holds nothing up. A question has nothing to store.
        if (stored && !from) await storeTask(taskAt(null, [], true), sent);
        let initial = chat.transcript;
        const otherModel = chat.provider !== config.provider || chat.model !== config.model;
        // The same conversation goes on where it stopped; another model, or a conversation that
        // cannot be sent again, gets the request once more with the staged parts in place.
        const goesOn = Boolean(from?.transcript) && !otherModel;
        if (from) {
          const restaged = restageChanges(from.changes, base.documents());
          if (restaged.staged.length)
            openWorkspace(restaged.documents, from.label ?? chatTitle(instruction));
          for (const key of restaged.staged) touched.add(key);
          const decided = chat.transcript.slice(from.decisions);
          reviewHeld = from.review || restaged.changedSince.length > 0 || decided.length > 0;
          forceReview = reviewHeld;
          resent = goesOn && start.refused === true;
          if (goesOn) {
            initial = [...from.transcript!, ...decided];
            // After Undo of the task's own step the game is as it was when the task began.
            const wentIn = chat.messages.some((said) => said.taskId === request.id && said.commit);
            if (wentIn || request.documentId !== base.documentId)
              initial.push(syntheticUserEntry(config.provider, READ_AGAIN));
          } else if (otherModel) {
            const earlier = { ...chat, transcript: from.transcript ?? chat.transcript };
            initial = [
              syntheticUserEntry(config.provider, `Task summary:\n${agentHandoffContext(earlier)}`),
            ];
          }
          restored = true;
        } else if (otherModel && (chat.transcript.length || chat.messages.length > 1)) {
          const old = make(config, [], run, []);
          old.setAvailableTools([]);
          const handoff = await old.sendUserMessage(`${HANDOFF}\n${agentHandoffContext(chat)}`);
          if (handoff.toolCalls.length || !handoff.text?.trim())
            throw new Error("The model handoff needs a summary. Retry the switch.");
          const archived = {
            ...structuredClone(chat),
            id: id(),
            archived: true,
            messages: structuredClone(chat.messages.slice(0, -1)),
          };
          store.chats.push(archived);
          knownChats.add(archived.id);
          chat.summary = handoff.text;
          initial = [syntheticUserEntry(config.provider, `Task summary:\n${chat.summary}`)];
        }
        chat.sessionId ??= crypto.randomUUID();
        const runtime = (turnContext.runtime ?? options.runtime)?.() ?? {};
        capturedRuntime = runtime;
        const { revision } = base.lastAdmissibleBuild!.identity;
        if (from) runtime.advanceRevision?.(revision, revision, true);
        const imageGenerator = readOnly ? undefined : resolveImageGenerator(runtime);
        // Every turn lists the same tools, in Play and in Create and with or without an image
        // key: Claude's reasoning and every provider's cache hold only for an unchanged list.
        // What this turn may use is allowedTools below.
        provider = make(config, initial, run, WORKSPACE_AGENT_TOOLS, chat.sessionId);
        if (readOnly) {
          const nativeFiles = await runtime.nativeFiles?.();
          assertLive();
          inspection = createProjectInspection({
            files: nativeFiles ?? Object.fromEntries(base.lastAdmissibleBuild!.files()),
            readCommittedTests: () => session.model.capture().read("tests")?.content,
            documents:
              !nativeFiles ||
              computeResourceRevision(nativeFiles) === base.lastAdmissibleBuild!.identity.revision
                ? base.lastAdmissibleBuild!.documents()
                : {},
            profileId,
            origin: nativeFiles ? "live" : "admitted",
          });
        }
        if (selection) {
          scene = await selectionScene(runtime.engine, selection.focus.room ?? 0);
          selection = workspaceSelection(context, base.documents(), PROFILES[profileId]!, scene);
        }
        const references = (await runtime.referenceArt?.([])) ?? runtime.references;
        const reference = references?.art.length ? await referenceManifest(references) : undefined;
        const sendReference =
          reference &&
          (references!.art.some((art) => art.attached) ||
            !JSON.stringify(initial).includes(JSON.stringify(reference.text).slice(1, -1)));
        const allowedTools = withImageGen(
          withReferences(
            readOnly ? ASK_TOOLS : WORKSPACE_AGENT_TOOLS.map((tool) => tool.name),
            references,
          ),
          Boolean(imageGenerator),
        );
        provider.setAvailableTools(allowedTools);
        // A saved conversation always belongs to the provider named beside it.
        if (otherModel) chat.transcript = initial;
        chat.provider = config.provider;
        chat.model = config.model;
        decisions = chat.transcript.length;
        const currentNotes = base.read("notes")?.content;
        const revised =
          review?.chatId === chat.id
            ? `\nPrevious changes for revision:\n${JSON.stringify(review.changes())}`
            : "";
        const resumed =
          from && !goesOn
            ? [
                "\nThis task was interrupted and starts again.",
                touched.size
                  ? ` Its staged changes are in place: ${[...touched].join(", ")}. Read them before editing and keep what is right.`
                  : "",
              ].join("")
            : "";
        const imageModelLabel = imageGenerator
          ? (configuredImageModelLabel(readStoredAiSettings()) ?? "configured image model")
          : null;
        const imageNote = imageGenerationPromptNote(imageModelLabel);
        const prompt = `${readOnly ? "Answer questions about this game using read-only tools and concise hints." : "You are the game's agent. Answer questions directly; edit when the user requests a change. Attached context identifies the current focus and does not restrict the resources you may inspect or change. Edit any resource through one coordinated change set. Read exact documents, retain existing ids and references, and use propose_changes for the final complete set. Whole-game tools stage edits. Call finish when the task is complete; repair a rejected handover before finishing. A successful finish ends the tool batch and hands the validated changes to the creator."}${imageNote ? ` ${imageNote}` : ""} While work remains, include concise progress notes with your next tool call. ${gameNotesBlock(typeof currentNotes === "string" ? currentNotes : "")}\nAttached context:\n${context}\n${sendReference ? reference.text : ""}${revised}${resumed}\nRequest:\n${[
          instruction,
          ...chat.messages.flatMap((message) =>
            message.taskId === request.id && message.delivery === "received" ? [message.text] : [],
          ),
        ].join("\n\n")}`;
        const llm = provider;
        // A reply cut short at the model's length limit waits for Continue, then goes on. A
        // finished review never waits behind it.
        async function reply(request: () => Promise<LlmTurnResult>): Promise<LlmTurnResult> {
          for (let next = request; ; next = () => llm.sendUserMessage(CONTINUE_TASK))
            try {
              return await next();
            } catch (cause) {
              if (cause instanceof RequestReplacedError) return reply(() => receiveNextSteps());
              if (!(cause instanceof LlmLengthError) || validatedHandover) throw cause;
              markReceived();
              run.pause(LENGTH_PAUSE.reason, LENGTH_PAUSE.kind);
              await run.checkpoint();
            }
        }
        let turn = await reply(() =>
          !goesOn
            ? llm.sendUserMessage(prompt, sendReference ? [reference.image] : undefined)
            : nextSteps.length
              ? receiveNextSteps()
              : endsWithReply(initial)
                ? llm.sendUserMessage(CONTINUE_TASK)
                : llm.complete(),
        );
        while (true) {
          resent = false;
          await run.checkpoint(false);
          if (session.closed) throw new Error("The project session was closed.");
          if (
            (turn.stopReason === "refusal" || turn.stopReason === "max_tokens") &&
            retainPreviousHandover()
          )
            break;
          for (const message of turn.assistantMessages ?? [])
            if (message.phase === "commentary" && message.text) progress.push(message.text);
          if (turn.text) {
            progress.push(
              turn.toolCalls.length === 0 && formatReply ? formatReply(turn.text).text : turn.text,
            );
            notify();
          }
          const results = unreported;
          openCalls = turn.toolCalls;
          const failed: string[] = [];
          let batchFailed = false;
          for (const call of turn.toolCalls) {
            if (handedOver) {
              results.push({
                toolCallId: call.id,
                result: {
                  success: false,
                  error: "Not executed: this turn ended at a successful finish.",
                },
              });
              continue;
            }
            const baseLabel =
              VOCABULARY_ACTIONS[call.name as keyof typeof VOCABULARY_ACTIONS]?.label ?? call.name;
            progress.push(formatToolProgressLabel(baseLabel, call.input));
            notify();
            await run.checkpoint(false);
            assertLive();
            let result: AgentToolResult;
            let input = call.input;
            let finishedProposal: ProjectProposal | undefined;
            let documentRead: Readonly<Record<string, ProjectContent>> | undefined;
            let nativeState: ReturnType<typeof openNativeToolState> | undefined;
            const followupMutating =
              followupPhase !== "none" && call.name !== "finish" && !ASK_TOOLS.includes(call.name);
            try {
              const definition = WORKSPACE_AGENT_TOOLS.find((tool) => tool.name === call.name);
              if (!definition || !allowedTools.includes(call.name))
                throw new Error("This tool is unavailable.");
              const prepared = prepareToolArguments(definition.parameters, call.input);
              if (prepared.problems) throw new Error(prepared.problems);
              input = prepared.args;
              const waiting = call.name === "finish" ? finishAfterFailures(failed) : undefined;
              if (waiting) throw new Error(waiting);
              if (call.name === "read_diagnostic") result = readDiagnostic(diagnostics, input);
              else if (readOnly && PROJECT_AGENT_TOOLS.some((tool) => tool.name === call.name)) {
                if (call.name === "read_document" && input["key"] === "world")
                  throw new Error(
                    "Creator intent is unavailable in Ask. Inspect game resources instead.",
                  );
                result = driver.execute(call.name, input);
                if (call.name === "read_document" || call.name === "read_project_context")
                  result = {
                    ...result,
                    details: {
                      ...result.details,
                      origin: {
                        kind: "draft",
                        documentId: base.documentId,
                        profileId,
                      },
                    },
                  };
              } else if (readOnly) {
                if (call.name === "read_edit_context") {
                  selection = workspaceSelection(
                    context,
                    base.documents(),
                    PROFILES[profileId]!,
                    scene,
                  );
                  if (selection) {
                    scene = await selectionScene(runtime.engine, selection.focus.room ?? 0);
                    selection = workspaceSelection(
                      context,
                      base.documents(),
                      PROFILES[profileId]!,
                      scene,
                    );
                  }
                }
                result = await inspection!.execute(call.name, input, {
                  ...runtime,
                  references,
                  allowedTools,
                  ...(selection ? { selection } : {}),
                });
                if (call.name === "read_edit_context")
                  result = {
                    ...result,
                    details: {
                      ...result.details,
                      origin: {
                        kind: "draft",
                        documentId: base.documentId,
                        profileId,
                      },
                    },
                  };
              } else if (call.name === "propose_names") {
                const candidate = stagedProposal();
                const changes = proposeNames({
                  documents: candidate.documents(),
                  profile: PROFILES[profileId]!,
                  names: input["names"] as Parameters<typeof proposeNames>[0]["names"],
                });
                stageChanges("Name game parts", candidate, changes);
                result = {
                  success: true,
                  message: "Names and their evidence staged.",
                  details: { names: input["names"] },
                };
              } else if (SELECTION_TOOL_NAMES.includes(call.name)) {
                const proposal = stagedProposal();
                nativeState = openNativeToolState(call.name);
                selection = workspaceSelection(
                  context,
                  proposal.documents(),
                  PROFILES[profileId]!,
                  scene,
                );
                result = await executeAgentToolAsync(nativeState, call.name, input, {
                  ...runtime,
                  references,
                  readOnly,
                  allowedTools,
                  selection,
                });
                if (result.success && call.name === "edit_selection" && selection?.candidate) {
                  const candidate = selection.candidate;
                  const key = `${candidate.kind}:${candidate.num}`;
                  const content =
                    candidate.draft.kind === "picture"
                      ? candidate.draft.source
                      : candidate.draft.payload;
                  stageChanges(candidate.summary, stagedProposal(), [{ key, content }]);
                  const effects = candidate.check.sideEffects;
                  if (effects?.cells)
                    selectionReview = `Also changes: ${effects.items.map((item) => item.label).join(", ")} (${effects.cells} cells).`;
                  touched.add(key);
                }
              } else if (call.name === "write_notes") {
                touched.add("notes");
                stagedNotes =
                  [
                    ...new Set(
                      String(input["text"])
                        .split("\n")
                        .map((line) => line.trim())
                        .filter(Boolean),
                    ),
                  ].join("\n") + "\n";
                result = {
                  success: true,
                  message: "Game notes staged. Include them with the changes.",
                };
              } else if (
                call.name === "trace_an_image" ||
                call.name === "make_cels_from_an_image"
              ) {
                const operations = await import("../../../src/creative/imageOperations.ts");
                assertLive();
                const candidate = stagedProposal();
                const documents = candidate.documents();
                const image = operations.readProjectImage(documents, String(input["image"]));
                const target = String(input["target"]);
                const changes =
                  call.name === "trace_an_image"
                    ? operations.traceImageChanges(
                        documents,
                        target,
                        image,
                        Number(input["opacity"]),
                      )
                    : operations.makeCelsChanges(
                        documents,
                        target,
                        image,
                        input["frames"] === null
                          ? operations.suggestImageCels(image)
                          : (input["frames"] as ImageCel[]),
                        PROFILES[profileId]!,
                        undefined,
                        undefined,
                        {
                          id: colourIdForProfile(PROFILES[profileId]!),
                          table: colourTableForProfile(PROFILES[profileId]!),
                        },
                      );
                stageChanges(candidate.label, candidate, changes);
                selection = undefined;
                result = { success: true, message: "Image changes staged." };
              } else if (PROJECT_AGENT_TOOLS.some((tool) => tool.name === call.name)) {
                result = driver.execute(
                  call.name,
                  input,
                  followupPhase !== "none" ||
                    staged ||
                    stagedNotes !== undefined ||
                    driver.pending()
                    ? () => {
                        let proposal: ProjectProposal | undefined;
                        try {
                          proposal = stagedProposal();
                        } catch (cause) {
                          if (followupPhase !== "none" || !(cause instanceof AgentCandidateError))
                            throw cause;
                        }
                        const capturedWorkspace = editWorkspace();
                        const documents = (documentRead = (
                          proposal ?? capturedWorkspace
                        ).documents());
                        const captured =
                          call.name === "read_project_context" && proposal
                            ? captureWorkspace(documents)
                            : capturedWorkspace;
                        const pending = proposal ?? driver.pending();
                        const keys = pending?.changes().map((change) => change.key);
                        return {
                          documents,
                          diagnostics: captured.diagnostics,
                          compilable: captured.compilable,
                          pendingProposal:
                            pending && keys?.length ? { label: pending.label, keys } : null,
                        };
                      }
                    : undefined,
                );
                if (result.success && call.name === "propose_changes")
                  for (const change of input["changes"] as ProjectChange[]) touched.add(change.key);
              } else if (call.name === "finish" || call.name === "run_game_tests") {
                const candidate = stagedProposal();
                const game = session.model.capture();
                const inGame = agentStepOnto(session, candidate, profileId).proposal;
                result =
                  call.name === "finish" && !hasHandoverDocuments(candidate)
                    ? { success: true, message: "Finished without document changes." }
                    : await executeAgentToolAsync(handoverState(inGame), call.name, input, {
                        ...runtime,
                        references,
                        readOnly,
                        allowedTools,
                      });
                if (call.name === "finish" && result.success)
                  [finishedProposal, tested] = [candidate, game];
              } else {
                nativeState = openNativeToolState(call.name);
                result = await executeAgentToolAsync(nativeState, call.name, input, {
                  ...runtime,
                  references,
                  imageGenerator,
                  readOnly,
                  allowedTools,
                });
              }
              if (
                call.name === "withdraw_changes" &&
                (result.success ||
                  staged ||
                  stagedLabel !== undefined ||
                  stagedNotes !== undefined ||
                  review?.chatId === chat.id)
              ) {
                openWorkspace(base.documents());
                validatedHandover = undefined;
                if (followupPhase !== "none") {
                  abandonFollowup();
                  // A response alongside a withdrawal may describe discarded edits.
                  turn = { toolCalls: turn.toolCalls };
                  followupPhase = "reading";
                  followupAnswerMark = followupAnswers.length;
                }
                finishStatus = "";
                finishLines = [];
                withdrew = true;
                selection = undefined;
                selectionReview = "";
                forceReview = reviewHeld;
                touched.clear();
                closeReview(chat);
                result = { success: true, message: "Discarded the task's pending changes." };
              }
              if (
                call.name === "propose_changes" &&
                result.success &&
                !validatedHandover &&
                !forceReview &&
                nextSteps.length === 0 &&
                !awaitingFollowupAnswer &&
                followupAnswers.length === 0 &&
                (autoApply.enabled.value || automatic)
              ) {
                acceptingSteps = false;
                notify();
                try {
                  const proposal = stagedProposal();
                  await offer(proposal, proposal.label);
                  // The task's next step holds what waits too.
                  if (review) openWorkspace(proposal.documents(), proposal.label);
                } finally {
                  acceptingSteps = true;
                  notify();
                }
                result = {
                  ...result,
                  message: review
                    ? (review.problem ?? "Changes ready for creator review.")
                    : `${hint} Changes applied as one History commit. Read current documents before further changes. ${leftError}`.trim(),
                };
              }
            } catch (cause) {
              if (cause instanceof AgentCancelledError) throw cause;
              result = {
                success: false,
                error: cause instanceof Error ? cause.message : String(cause),
              };
            }
            if (finishedProposal) {
              handedOver = true;
              acceptingSteps = nextSteps.length > 0;
              stopFailure = undefined;
              finishStatus = String(result.details?.["testsVerdict"] ?? "");
              finishLines = (result.details?.["testNotes"] as readonly string[] | undefined) ?? [];
              validatedHandover = {
                proposal: finishedProposal,
                status: finishStatus,
                lines: finishLines,
                selectionReview,
              };
              // Require manual review when an earlier mutating tool failed during a follow-up.
              if (hadFollowupFailure) forceReview = true;
              followupPhase = "none";
              hadFollowupFailure = false;
            } else if (followupPhase !== "none" && call.name === "finish") {
              followupPhase = "finish rejected";
            } else if (followupMutating && followupPhase !== "none") {
              if (followupPhase === "reading") followupPhase = "editing";
              if (!result.success) hadFollowupFailure = true;
            }
            if (IMAGE_GEN_TOOL_NAMES.includes(call.name)) {
              const target = `${call.name}:${String(input["room"] ?? input["num"])}`;
              const notice = result.details?.["imageNotice"];
              if (typeof notice === "string") imageNotices.set(target, notice);
              else if (result.success) imageNotices.delete(target);
            }
            if (!result.success) {
              // A red test run is evidence for the model, not why the turn stopped.
              const redTests =
                result.details?.["gameTestsFailed"] ||
                (call.name === "run_game_tests" && result.details?.["gameTests"]);
              if (!redTests && !batchFailed) {
                // The first line names the mistake; the rest tells the model how to repair it.
                stopFailure = result.error?.split("\n")[0];
                withdrew = false;
                batchFailed = true;
              }
              if (!result.details?.["gameTestsFailed"]) failed.push(call.name);
              progress.push(`${call.name} failed: ${result.error ?? "no details"}`);
              notify();
            }
            if (result.details?.["gameTests"] && result.message) {
              progress.push(result.message);
              notify();
            }
            const resourceKeys = inspectedResourceKeys(call.name, input, result);
            if (resourceKeys.length) {
              let documents: Readonly<Record<string, ProjectContent>>;
              let dependencies: Readonly<Record<string, ProjectContent>>;
              if (call.name === "read_document") {
                documents =
                  documentRead ?? (readOnly ? base.documents() : editWorkspace().documents());
                dependencies = resourceRenderingDependencies(documents, resourceKeys[0]!);
              } else {
                // Create tools inspect the task's native state, which can contain
                // unadmitted edits. Capture that same state before another tool runs.
                const native = readOnly
                  ? inspection!
                  : createProjectInspection({
                      files: Object.fromEntries(nativeState!.getFiles()),
                      documents: {},
                      readCommittedTests: () => session.model.capture().read("tests")?.content,
                      profileId,
                    });
                documents = native.documents(resourceKeys);
                dependencies = native.documents(["words", "inventory"]);
              }
              for (const key of resourceKeys) {
                const content = documents[key];
                if (content === undefined) continue;
                inspectedDocuments[key] = content;
                Object.assign(inspectedDependencies, dependencies);
                resourceSnapshots[key] = writeProjectWorkspace({ ...dependencies, [key]: content });
              }
            }
            run.recordTool(call.name, call.input, result, base.revision);
            results.push({ toolCallId: call.id, result: projectToolResult(result, diagnostics) });
          }
          keepFollowupAnswer(turn, batchFailed);
          if (results.length) provider.appendToolResults(results);
          unreported = [];
          openCalls = [];
          flushActions();
          if (turn.toolCalls.length) storeStep(turn.toolCalls);
          if (!nextSteps.length && (handedOver || !turn.toolCalls.length)) {
            acceptingSteps = false;
            break;
          }
          try {
            // A queued instruction can revise the proposal even when it
            // arrives during finish. Only an outstanding answer is text-only.
            if (nextSteps.length) {
              if (
                !readOnly &&
                (handedOver || staged || stagedNotes !== undefined || driver.pending())
              ) {
                try {
                  const proposal = handedOver ? validatedHandover!.proposal : stagedProposal();
                  openWorkspace(proposal.documents(), proposal.label);
                } catch (cause) {
                  // A follow-up can complete a native edit whose references are still missing.
                  if (!(cause instanceof AgentCandidateError)) throw cause;
                }
              }
              handedOver = false;
              turn = await reply(() => receiveNextSteps());
              continue;
            }
            turn = await reply(() => llm.complete());
          } catch (cause) {
            if (retainPreviousHandover()) break;
            throw cause;
          }
        }
        let handoverRejected = false;
        let candidate =
          retainedHandover || followupPhase === "none" || followupPhase === "reading"
            ? validatedHandover?.proposal
            : undefined;
        if (followupPhase === "finish rejected" || hadFollowupFailure) {
          candidate ??= retainPreviousHandover();
          if (hadFollowupFailure) forceReview = true;
        }
        let handoverPassed = candidate !== undefined;
        if (!readOnly && (!candidate || !isGame(tested))) {
          let verdict: AgentToolResult | undefined;
          try {
            candidate ??= stagedProposal();
            const step = agentStepOnto(session, candidate, profileId);
            const checked = step.both.length || step.problem ? candidate : step.proposal;
            tested = session.model.capture();
            if (hasHandoverDocuments(candidate))
              verdict = validateAgentHandover(handoverState(checked));
            if (verdict && !verdict.success && checked !== candidate) {
              const { success, error } = validateAgentHandover(handoverState(candidate));
              // What fails only beside the creator's changes waits for Apply and says so.
              forceReview ||= success;
              verdict = { ...verdict, success, error };
            }
          } catch (cause) {
            // Candidate construction can fail before the handover verdict. It is
            // still a visible authoring failure; provider and cancellation errors
            // are handled by the surrounding task boundary.
            verdict = {
              success: false,
              error: cause instanceof Error ? cause.message : String(cause),
            };
          }
          if (verdict?.success) {
            handoverPassed = true;
            finishStatus = String(verdict.details?.["testsVerdict"] ?? "");
            finishLines = (verdict.details?.["testNotes"] as readonly string[] | undefined) ?? [];
          } else if (verdict) {
            candidate = retainPreviousHandover();
            if (!candidate) {
              handoverRejected = true;
              abandonFollowup();
              error = verdict.error ?? "Handover rejected.";
              progress.push(error);
              dropReviewOf(chat, request.id);
              turn = {
                ...turn,
                text: [verdict.details?.["testsVerdict"], error].filter(Boolean).join("\n"),
              };
              notify();
            }
          }
        }
        if (handoverPassed && !retainedHandover && awaitingFollowupAnswer) {
          notify();
          try {
            await run.checkpoint();
            keepFollowupAnswer(await receiveNextSteps(true));
          } catch {
            // A failed reply leaves a review. Discard and project closure
            // still interrupt the task.
            assertLive();
          }
        }
        if (retainedHandover || followupAnswers.length || awaitingFollowupAnswer) {
          forceReview ||= awaitingFollowupAnswer;
          const text = retainedHandover
            ? [
                "The follow-up stopped before it finished.",
                candidate?.changes().length ? "Review the previous changes." : "",
              ]
                .filter(Boolean)
                .join(" ")
            : handoverRejected
              ? turn.text
              : "";
          turn = {
            ...turn,
            text: [
              ...new Set([...followupAnswers.map((answer) => answer.text), text].filter(Boolean)),
              ...(awaitingFollowupAnswer
                ? ["A follow-up is still unanswered. Send a new message to ask again."]
                : []),
            ].join("\n\n"),
          };
        }
        if (handoverRejected || !candidate || !(await offer(candidate, turn.text ?? ""))) {
          const stopped = !formatReply && !turn.text?.trim();
          if (stopped) {
            progress.push(
              `The model ended the turn with an empty reply${turn.stopReason ? ` (stop reason ${turn.stopReason})` : ""}${validatedHandover ? " after a passing finish with no changes" : ""}.`,
            );
            notify();
          }
          const reply = handoverRejected
            ? { text: turn.text! }
            : formatReply
              ? formatReply(turn.text ?? "")
              : {
                  text: stopped
                    ? stoppedNotice(readOnly, {
                        ...(turn.stopReason ? { stopReason: turn.stopReason } : {}),
                        ...(stopFailure ? { failure: stopFailure } : {}),
                        withdrew,
                        finished: validatedHandover !== undefined,
                      })
                    : turn.text!,
                };
          chat.messages.push({
            id: id(),
            role: "assistant",
            taskId: request.id,
            ...(!retainedHandover && !handoverRejected && Object.keys(inspectedDocuments).length
              ? {
                  result: {
                    kind: "resources" as const,
                    documentId: projectDocumentId(
                      { ...inspectedDependencies, ...inspectedDocuments },
                      sha256Hex,
                    ),
                    resources: Object.keys(inspectedDocuments),
                    resourceSnapshots,
                    profileId,
                  },
                }
              : {}),
            ...reply,
            text: [
              withFinishReport(finishStatus, finishLines, reply.text, "\n"),
              ...takeImageNotices(),
            ].join("\n\n"),
          });
        }
      }, from?.spend);
    } catch (failure) {
      const { cancelled, aside } = run;
      const cause: unknown =
        cancelled && !(failure instanceof AgentCancelledError)
          ? new AgentCancelledError()
          : failure;
      const task = unfinishedTask(cause);
      const desired = new Map(task.changes.map((change) => [change.key, change.content]));
      for (const key of desired.keys()) touched.add(key);
      const outcome = {
        discarded: [...touched].filter(
          (key) =>
            !persisted.some((effect) => effect.resources.includes(key)) ||
            !desired.has(key) ||
            !sameProjectContent(desired.get(key), session.model.capture().read(key)?.content),
        ),
        persisted,
      };
      // Only Discard drops the work of an edit task. Anything else that stops it, whatever the
      // reason, keeps the task for Continue. A discarded task may leave no trace in the chat, so
      // its record goes first: a page that closes in between must not bring the work back.
      const dropped =
        cancelled && !aside && (session.closed || !stored || (await forgetTask(request.id)));
      if (!readOnly && !automatic && !dropped) {
        const refused = refusedAsSent(cause);
        const pause: TaskPause =
          aside ??
          (cancelled
            ? { kind: "stopped", reason: STOPPED }
            : refused && (resent || cause.kind === "too-large")
              ? newChatPause(cause)
              : pauseAfter(cause, config.provider));
        kept = {
          task,
          pause,
          outcome,
          refused,
          turnContext,
          state: {
            ...run.snapshot(),
            status: "paused",
            reason: pause.reason,
            pause: pause.kind,
          },
        };
      } else {
        abandonFollowup();
        discardTask(chat, { ...task, answers: followupAnswers }, outcome, cause, (text) =>
          provider?.recordInterruption?.(text),
        );
        flushActions();
        error = cancelled ? "" : cause instanceof Error ? cause.message : String(cause);
      }
      throw cause;
    } finally {
      const undelivered = nextSteps.map((step) => step.id);
      nextSteps = [];
      acceptingSteps = false;
      if (kept) {
        // The chat keeps its messages; the conversation so far travels with the task.
        unfinished.set(chat.id, kept);
        void storeTask(kept.task);
      } else {
        unfinished.delete(chat.id);
        flushActions();
        if (provider) chat.transcript = provider.getTranscript();
        // Dispatched messages without a response stay queued in the saved
        // thread. With no active task, the panel shows delivery as unconfirmed.
        settleTask(chat, request.id, run.snapshot(), undelivered);
      }
      actionQueue = null;
      actionChat = null;
      appliedDuringRun = null;
      try {
        if (!session.closed) {
          await save();
          await session.flush();
          chatSaveError = "";
          if (!kept) await stored?.remove(request.id).catch(() => {});
        }
      } catch (cause) {
        if (!readOnly) failedSave = { cause };
        saveFailed(cause);
      } finally {
        activeRun = null;
        activeRequest = null;
        busy = false;
        notify();
      }
    }
    if (failedSave) throw failedSave.cause;
  }
  function activeChat(): AgentChat {
    return store.chats.find((chat) => chat.id === store.active)!;
  }
  const isPaused = () => activeRun?.snapshot().status === "paused";
  /**
   * Whether a paused edit task would go on with AI settings that are no longer the saved ones.
   * A question goes on as it began, unless its key was removed.
   */
  function settingsChanged(): boolean {
    if (!runConfig) return false;
    const now = options.config();
    if (activeRequest?.capability !== "edit")
      return !!runConfig.apiKey.trim() && !now.apiKey.trim();
    return (["provider", "model", "apiKey", "effort"] as const).some(
      (name) => now[name] !== runConfig![name],
    );
  }
  /**
   * End a paused run without ending its task: the task waits in its chat, and other chats,
   * reviews and settings are free. A question has no work to keep, so it ends.
   */
  async function setAside(): Promise<void> {
    if (!isPaused()) return;
    activeRun!.setAside();
    await driving.catch(() => {});
  }
  function unansweredQuestion(): AgentChat["messages"][number] | undefined {
    if (activeRun) return undefined;
    const { messages } = activeChat();
    const last = messages.findLast((message) => message.request);
    if (last?.request?.capability !== "inspect") return undefined;
    const answered = messages.some(
      (message) => message.role === "assistant" && message.taskId === last.id,
    );
    return answered ? undefined : last;
  }
  /**
   * The model takes a chat no longer. The task's request, its follow-ups and its edits go on in a
   * new chat; the conversation stays behind, and what it was about comes along as a summary.
   */
  function moveToNewChat(
    old: AgentChat,
    waiting: WaitingTask,
  ): { chat: AgentChat; waiting: WaitingTask } {
    const { task } = waiting;
    const taskId = task.request.id;
    const moves = (message: AgentChat["messages"][number]) =>
      message.id === taskId || (message.role === "user" && message.taskId === taskId);
    const chat = newChat();
    chat.messages = old.messages.filter(moves);
    chat.title = chatTitle(chat.messages[0]!.text);
    const decided = old.transcript.length > task.decisions;
    old.messages = old.messages.filter((message) => !moves(message));
    unfinished.delete(old.id);
    if (old.messages.length)
      chat.transcript = [
        syntheticUserEntry(chat.provider, `Task summary:\n${agentHandoffContext(old)}`),
      ];
    else {
      store.chats = store.chats.filter((entry) => entry !== old);
      reviews.delete(old.id);
    }
    const moved: WaitingTask = {
      ...waiting,
      refused: false,
      task: {
        ...task,
        provider: chat.provider,
        model: chat.model,
        transcript: null,
        decisions: chat.transcript.length,
        review: task.review || decided,
      },
    };
    unfinished.set(chat.id, moved);
    void saveMessages();
    void tasks?.save(taskId, taskContent(chat.id, moved.task));
    return { chat, waiting: moved };
  }
  /**
   * The model in use declined the task before its first reply. It would decline that request
   * again, so a different message is a task of its own.
   */
  function declinedAtOnce({ pause, task }: WaitingTask): boolean {
    const { provider, model } = options.config();
    return (
      pause.kind === "refused" &&
      !task.transcript &&
      !task.changes.length &&
      task.provider === provider &&
      task.model === model
    );
  }
  /** Start a task, or let a message join the one that waits in this chat. */
  async function begin(start: TaskStart): Promise<string> {
    if (restoring) await restoring;
    const joins = !start.readOnly && !start.formatReply;
    if (isPaused() && joins && !settingsChanged()) {
      steer(start.instruction);
      return "";
    }
    if (isPaused()) await setAside();
    let chat = activeChat();
    const waiting = unfinished.get(chat.id);
    if (!waiting || busy) await drive(chat, start);
    else if (!joins) {
      // A question changes nothing, so it leaves the task alone and gets a chat of its own.
      chat = newChat();
      await drive(chat, start);
    } else if (declinedAtOnce(waiting)) {
      await discardWaiting(chat, waiting);
      if (!unfinished.has(chat.id)) await drive(chat, start);
    } else {
      queueStep(chat, waiting.task.request.id, start.instruction);
      // At the budget the message waits too: only Continue spends more.
      if (waiting.pause.kind === "budget") await save();
      else await goOn(chat, waiting, start.turnContext);
    }
    return chat.messages.at(-1)?.text ?? "";
  }
  function goOn(
    chat: AgentChat,
    waiting: WaitingTask,
    turnContext: AgentTurnContext = {},
  ): Promise<void> {
    const { request } = waiting.task;
    return drive(chat, {
      instruction: chat.messages.find((message) => message.id === request.id)?.text ?? "",
      context: request.context,
      turnContext: waiting.turnContext ?? turnContext,
      from: waiting.task,
      refused: waiting.refused === true,
      addBudget: waiting.pause.kind === "budget",
    });
  }
  async function discardWaiting(chat: AgentChat, waiting: PausedTask): Promise<void> {
    if (busy || applying) throw new Error("Wait for the current task to finish.");
    const { task, outcome, state } = waiting;
    applying = true;
    error = "";
    try {
      if (!(await forgetTask(task.request.id))) return;
      unfinished.delete(chat.id);
      if (task.transcript)
        chat.transcript = [...task.transcript, ...chat.transcript.slice(task.decisions)];
      discardTask(chat, task, outcome, new AgentCancelledError(), (text) =>
        chat.transcript.push(syntheticUserEntry(chat.provider, text)),
      );
      settleTask(
        chat,
        task.request.id,
        { ...state, status: "idle", reason: "", pause: undefined },
        chat.messages.flatMap((message) =>
          message.taskId === task.request.id && message.delivery === "queued" ? [message.id] : [],
        ),
      );
      await save();
      await flush();
      chatSaveError = "";
    } catch (cause) {
      saveFailed(cause);
    } finally {
      applying = false;
      notify();
    }
  }
  let changedParts:
    | { readonly waiting: PausedTask; readonly revision: number; readonly keys: readonly string[] }
    | undefined;
  function steer(instruction: string): void {
    if (!acceptingSteps || !activeRequest || !activeRun || !actionChat)
      throw new Error("The task has finished. Send a new message.");
    const text = instruction.trim();
    if (!text) return;
    const chat = store.chats.find((entry) => entry.id === actionChat)!;
    nextSteps.push({ id: queueStep(chat, activeRequest.id, text), text });
    void saveMessages();
    notify();
    // A message lets a paused task go on. At the budget only Continue spends more.
    const { status, pause } = activeRun.snapshot();
    if (status === "paused" && pause !== "budget") activeRun.resume();
  }
  function queueStep(chat: AgentChat, taskId: string, text: string): string {
    const messageId = id();
    chat.messages.push({ id: messageId, role: "user", text, taskId, delivery: "queued" });
    return messageId;
  }
  /**
   * Messages whose change is no longer in the game, read from History so that every way to undo
   * counts, and whether Redo can bring it back: only while its parts still hold what they held
   * before it. A change whose way back was pruned counts as applied.
   */
  let undone: ReadonlyMap<string, boolean> | undefined;
  function undoneMessages(): ReadonlyMap<string, boolean> {
    if (undone) return undone;
    const { commits, cursor, future } = session.history.capture();
    const versions = new Map(commits.map((commit) => [commit.id, commit]));
    const version = (id: string | null | undefined) => (id ? versions.get(id) : undefined);
    const found = new Map<string, boolean>();
    for (const message of store.chats.flatMap((chat) => chat.messages)) {
      const own = version(message.commit);
      const before = version(message.beforeCommit);
      if (!own || !before || own === before) continue;
      const holds = (at: typeof own, side: typeof own) =>
        own.changed.every((key) => (at.documents[key] ?? null) === (side.documents[key] ?? null));
      // The latest version that holds either side of the change decides.
      let at = version(cursor);
      while (at?.parent && !holds(at, own) && !holds(at, before)) at = version(at.parent);
      if (at ? !holds(at, own) : future.includes(own.id))
        found.set(message.id, holds(version(cursor)!, before));
    }
    return (undone = found);
  }
  /** Take a message's change back, or bring it again, and leave later edits to other parts alone. */
  async function moveChange(messageId: string, direction: "undo" | "redo") {
    await setAside();
    await session.drafts().ready;
    const chat = store.chats.find((entry) => entry.messages.some(({ id }) => id === messageId));
    const message = chat?.messages.find(({ id }) => id === messageId);
    if (
      !chat ||
      !message?.commit ||
      !message.beforeCommit ||
      message.beforeCommit === message.commit
    )
      throw new Error("This message has no applied changes.");
    const { commits, cursor, future, blobs } = session.history.capture();
    const own = commits.find((commit) => commit.id === message.commit);
    const before = commits.find((commit) => commit.id === message.beforeCommit);
    if (!own || !before) throw new Error("This checkpoint has been pruned from History.");
    const [from, to] = direction === "undo" ? [own, before] : [before, own];
    const content = (side: typeof own, key: string) => {
      const hash = side.documents[key];
      return hash ? blobs[hash] : undefined;
    };
    const next = direction === "undo" ? cursor === own.id : future[0] === own.id;
    let result;
    // An edit that waits may be the later step, and this message is not about it.
    if (next && session.drafts().next(direction) === "version") result = await session[direction]();
    else {
      const snapshot = session.model.capture();
      const changes = own.changed.map((key) => {
        const now = snapshot.read(key)?.content;
        const expected = content(from, key);
        if (
          typeof now === "string" || typeof expected === "string"
            ? now !== expected
            : now?.toString() !== expected?.toString()
        ) {
          const names = projectLabelContext(snapshot.documents(), PROFILES[options.profileId]);
          throw new Error(
            `Later edits changed ${documentLabel(key, names)}. Open Project history to go back.`,
          );
        }
        return { key, content: content(to, key) ?? null };
      });
      const label = direction === "undo" ? "Undo message" : "Redo message";
      result = await session.submit({
        proposal: session.model.propose(snapshot, label, changes),
        label,
        author: "creator",
        origin: "history",
      });
    }
    // A change that leaves errors behind is made all the same, and Create lists them.
    if (result && undoneMessages().has(messageId) !== (direction === "undo")) {
      const problem = result.diagnostics.find((entry) => entry.severity === "error")?.message;
      throw new Error(
        problem
          ? `${problem} Open Project history to go back.`
          : "This change needs a fresh room. Return to the room and retry.",
      );
    }
    if (error === LEFT_ERRORS) error = "";
    action(chat, direction === "undo" ? "undo" : "restore", {
      messageId,
      checkpoint: to.id,
      outcome: result?.status ?? "unchanged",
    });
    await save();
  }
  return {
    current,
    get activeRequest() {
      const request =
        activeRequest ??
        (store.active === null ? undefined : unfinished.get(store.active)?.task.request);
      return request ? { ...request } : null;
    },
    get canSteer() {
      return acceptingSteps && activeRequest !== null && activeRun !== null;
    },
    steer,
    setAside,
    /** The game is going away: end the run now and keep its task. */
    leave() {
      activeRun?.setAside();
    },
    /** Chats with a task that waits. */
    get waitingChats(): ReadonlySet<string> {
      return new Set(unfinished.keys());
    },
    /** Parts of the waiting task that the game changed since the task read them. */
    get changedParts(): readonly string[] {
      const waiting = store.active === null ? undefined : unfinished.get(store.active);
      if (!waiting) return [];
      const now = session.model.capture();
      if (changedParts?.waiting !== waiting || changedParts.revision !== now.revision)
        changedParts = {
          waiting,
          revision: now.revision,
          keys: restageChanges(waiting.task.changes, now.documents()).changedSince,
        };
      return changedParts.keys;
    },
    reviewFor(messageId: string): PendingAgentReview | undefined {
      const chat = store.chats.find((entry) =>
        entry.messages.some((message) => message.id === messageId),
      );
      const message = chat?.messages.find((entry) => entry.id === messageId);
      if (chat?.pendingReview?.messageId === messageId)
        return { ...chat.pendingReview, ...comparisonOf(reviews.get(chat.id)!.proposal) };
      if (message?.review) return structuredClone(message.review);
      if (!message?.commit || !message.beforeCommit || message.beforeCommit === message.commit)
        return undefined;
      const history = session.history.capture();
      const before = history.commits.find((entry) => entry.id === message.beforeCommit);
      const after = history.commits.find((entry) => entry.id === message.commit);
      if (!before || !after) return undefined;
      const documents = (commit: typeof before) =>
        Object.fromEntries(
          Object.entries(commit.documents).flatMap(([key, hash]) =>
            hash ? [[key, history.blobs[hash]!]] : [],
          ),
        );
      return {
        label: after.label,
        messageId,
        baseRevision:
          chat?.messages.find((entry) => entry.request?.id === message.taskId)?.request?.revision ??
          0,
        baseDocumentId: projectDocumentId(documents(before), sha256Hex),
        baseCommit: before.id,
        base: writeProjectWorkspace(documents(before)),
        candidate: writeProjectWorkspace(documents(after)),
      };
    },
    /** A message and Continue wait for the pick. */
    requirePick(): void {
      if (review?.both.length) throw new PickFirst("Pick a version first.");
    },
    submit(request: AgentSubmission) {
      return begin({
        instruction: request.instruction,
        context: request.context ?? "",
        readOnly: request.mode === "play" || request.readOnly === true,
        formatReply: request.formatReply,
        turnContext: request,
      });
    },
    reviewOutcome(messageId: string): string | undefined {
      if (undoneMessages().has(messageId)) return "Undone";
      return (
        reviewOutcomes.get(messageId) ??
        (store.chats.some((chat) =>
          chat.messages.some(
            (message) =>
              message.id === messageId &&
              message.result?.kind === "changes" &&
              message.result.status === "rejected",
          ),
        )
          ? "Rejected"
          : undefined) ??
        (store.chats.some((chat) =>
          chat.messages.some((message) => message.id === messageId && message.commit),
        )
          ? "Applied"
          : undefined)
      );
    },
    newChat,
    chats: () => readAgentChats(store).chats,
    pending: () => review,
    /**
     * Parts whose unsaved edits clash with the pending review. Apply waits for the creator's
     * answer; `automatic` says an automatic Apply was held back for it.
     */
    clash: () => (clash !== null && clash.review === review ? clash : undefined),
    /** The creator keeps the review and the unsaved edits as they are. */
    dismissClash(): void {
      clash = null;
      notify();
    },
    get autoApprove() {
      return autoApply.enabled.value;
    },
    set autoApprove(value: boolean) {
      autoApply.setEnabled(value);
    },
    /** Whether the Agent works right now. A paused task leaves everything else free. */
    get busy() {
      return (busy && !isPaused()) || applying;
    },
    get error() {
      return error;
    },
    get notice() {
      return [
        ...(discardNotice ? [discardNotice] : []),
        ...(taskStoreFailed && (activeRun || unfinished.size)
          ? [
              "This browser could not store the unfinished task. Keep this tab open until it finishes.",
            ]
          : []),
        ...(foundTasks?.elsewhere ? ["The Agent is working on this game in another tab."] : []),
        ...(foundTasks?.problem === "newer"
          ? [
              "An unfinished task here was saved by a newer version of this app. Reload the page to update it.",
            ]
          : foundTasks?.problem === "damaged"
            ? ["An unfinished task here could not be read. Send the request again."]
            : []),
        ...notice,
      ];
    },
    get chatSaveError() {
      return chatSaveError;
    },
    async retryChatSave() {
      if (busy || applying) throw new Error("Wait for the current task to finish.");
      applying = true;
      notify();
      try {
        await save();
        await flush();
        chatSaveError = "";
      } catch (cause) {
        saveFailed(cause);
        throw new Error(chatSaveError, { cause });
      } finally {
        applying = false;
        notify();
      }
    },
    get progress() {
      return [...progress];
    },
    get task(): AgentRunState | null {
      if (activeRun) return activeRun.snapshot();
      if (store.active === null) return null;
      const waiting = unfinished.get(store.active);
      if (!waiting) return completedRuns.get(store.active) ?? null;
      // What one model declined, another may do.
      const declined = waiting.pause.kind === "refused";
      return declined && options.config().model !== waiting.task.model
        ? { ...waiting.state, pause: "stopped", reason: STOPPED }
        : waiting.state;
    },
    subscribe(observer: () => void) {
      observers.add(observer);
      return () => observers.delete(observer);
    },
    resume(chatId: string) {
      if (busy || applying) throw new Error("Finish the current task before resuming a chat.");
      if (!store.chats.some((chat) => chat.id === chatId)) throw new Error("Chat is missing.");
      store.active = chatId;
      review = reviews.get(chatId) ?? null;
      error = "";
      discardNotice = "";
      notify();
      void save().catch((cause) => {
        error = String(cause);
        notify();
      });
    },
    deleteChat(chatId: string) {
      if (busy || applying) throw new Error("Finish the current task before deleting a chat.");
      store.chats = store.chats.filter((chat) => chat.id !== chatId);
      const waiting = unfinished.get(chatId);
      unfinished.delete(chatId);
      const removed = waiting && tasks?.remove(waiting.task.request.id).catch(() => {});
      if (store.active === chatId) {
        store.active = store.chats.find((chat) => !chat.background)?.id ?? null;
        error = "";
        discardNotice = "";
      }
      if (store.active === null) newChat();
      reviews.delete(chatId);
      review = store.active === null ? null : (reviews.get(store.active) ?? null);
      notify();
      void Promise.resolve(removed)
        .then(save)
        .catch((cause) => {
          error = String(cause);
          notify();
        });
    },
    send(instruction: string, context = "", turnContext: AgentTurnContext = {}) {
      return begin({ instruction, context, turnContext });
    },
    ask(
      instruction: string,
      context = "",
      formatReply?: ReplyFormatter,
      turnContext: AgentTurnContext = {},
    ) {
      return begin({ instruction, context, readOnly: true, formatReply, turnContext });
    },
    async background(title: string, instruction: string) {
      const chat = newChat(title, true);
      const previous = review;
      try {
        await drive(chat, { instruction, context: "Background room task", automatic: true });
      } finally {
        review = previous;
        notify();
      }
    },
    approve,
    async reject() {
      if (isPaused()) await setAside();
      if (applying) return;
      if (review) {
        const chat = store.chats.find((chat) => chat.id === review!.chatId)!;
        reviewOutcomes.set(review.messageId, "Rejected");
        chat.messages = chat.messages.map((message) =>
          message.id === review!.messageId
            ? {
                ...message,
                ...(chat.pendingReview ? { review: structuredClone(chat.pendingReview) } : {}),
                result: {
                  kind: "changes",
                  documentId: chat.pendingReview!.baseDocumentId,
                  resources: review!.changes().map((change) => change.key),
                  status: "rejected",
                },
              }
            : message,
        );
        action(chat, "reject", {
          resources: review.changes().map((change) => change.key),
          outcome: "discarded",
        });
        closeReview(chat);
      }
      await save();
    },
    undoMessage(messageId: string) {
      return moveChange(messageId, "undo");
    },
    redoMessage(messageId: string) {
      return moveChange(messageId, "redo");
    },
    canRedo(messageId: string): boolean {
      return undoneMessages().get(messageId) === true;
    },
    stop() {
      activeRun?.stop();
    },
    /** Take the task up again: the same requests go on, from what it already spent. */
    async continue(turnContext?: AgentTurnContext): Promise<void> {
      if (isPaused() && settingsChanged()) await setAside();
      if (activeRun) {
        activeRun.resume();
        return;
      }
      const chat = activeChat();
      const waiting = unfinished.get(chat.id);
      if (!waiting) return;
      if (waiting.pause.kind === "new-chat") {
        const moved = moveToNewChat(chat, waiting);
        await goOn(moved.chat, moved.waiting, turnContext);
      } else await goOn(chat, waiting, turnContext);
    },
    /** The last question of this chat when nothing answered it, for Ask again. */
    get unanswered(): string | undefined {
      return unansweredQuestion()?.id;
    },
    /** Ask that question once more, in place of the one that got no answer. */
    async askAgain(turnContext: AgentTurnContext = {}): Promise<string> {
      const question = unansweredQuestion();
      if (!question) return "";
      const chat = activeChat();
      const ofQuestion = (message: AgentChat["messages"][number]) =>
        message.id === question.id || message.taskId === question.id;
      const instruction = chat.messages
        .filter((message) => ofQuestion(message) && message.role === "user")
        .map((message) => message.text)
        .join("\n\n");
      chat.messages = chat.messages.filter((message) => !ofQuestion(message));
      return begin({
        instruction,
        context: question.request!.context,
        readOnly: true,
        formatReply: replyFormats.get(question.id),
        turnContext: { ...turnContext, mode: question.request!.mode },
      });
    },
    /** Discard: the only way a task loses its work. */
    cancel(): Promise<void> | undefined {
      if (activeRun) {
        activeRun.cancel();
        return undefined;
      }
      const chat = activeChat();
      const waiting = unfinished.get(chat.id);
      return waiting && discardWaiting(chat, waiting);
    },
  };
}
