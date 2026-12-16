import { gameTestsNeedCreatorReview } from "../../../src/agent/gameTestReview.ts";
import { sameGameTestDefinition } from "../../../src/agent/gameTestComparison.ts";
import { finishReport, withFinishReport } from "../../../src/agent/finishReport.ts";
import {
  agentTestReview,
  mergeAgentTestChanges,
  type AgentTestReview,
  sameNonTestDocuments,
} from "../../../src/authoring/projectTestsMerge.ts";
import { inspectedResourceKeys, resourceRenderingDependencies } from "./agentResults.ts";
import { agentHandoffContext } from "./agentHandoff.ts";
import type { ProjectContent } from "../../../src/authoring/projectContent.ts";
import { beginProviderTask } from "./providerBudget.ts";
/** One task-chat adapter; ProjectSession remains the sole project writer. */
import {
  DEFAULT_TASK_BUDGET_USD,
  AgentCancelledError,
  AgentRun,
  type AgentRunState,
} from "./agentRun.ts";
import {
  configuredImageModelLabel,
  createAgentImageGenerator,
  hasConfiguredImageGenerator,
  readStoredAiSettings,
} from "./agentImageGenerator.ts";
import { imageGenerationPromptNote } from "../../../src/agent/prompt.ts";
import {
  createLlmConversation,
  LlmResponseError,
  LlmRefusalError,
  type LlmConfig,
  type LlmTurnResult,
  type UnifiedConversation,
} from "./llmClient.ts";
import { providerFailureDetail } from "./providerFailure.ts";
import { createProjectAgentDriver, PROJECT_AGENT_TOOLS } from "./projectAgentTools.ts";
import {
  ASK_TOOLS,
  finishAfterFailures,
  validateAgentHandover,
  validateAgentGameHandover,
  toolCatalogWithImageGen,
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
import { ProjectModel } from "../../../src/authoring/projectModel.ts";
import {
  diffProjectDocuments,
  projectDocumentId,
  sameProjectContent,
} from "../../../src/authoring/projectContent.ts";
import {
  readProjectWorkspace,
  writeProjectWorkspace,
} from "../../../src/authoring/projectWorkspace.ts";
import { sha256Hex } from "../../../src/crypto.ts";
import { ProjectDraft } from "../../../src/authoring/projectDraft.ts";
import { validateToolArguments } from "../../../src/agent/schemaValidate.ts";
import type { ProjectChange } from "../../../src/authoring/projectContent.ts";
import type { ImageCel } from "../../../src/creative/imageOperations.ts";
import { PROFILES } from "../../../src/runtime/profile.ts";
import { colourIdForProfile, colourTableForProfile } from "../../../src/runtime/colourTables.ts";
import { parseWordsTok } from "../../../src/logic/words.ts";
import { disassembleLogic } from "../../../src/logic/disassembler.ts";
import { disassemblePicture } from "../../../src/picture/source.ts";
import { createRevisionEdits } from "./revisionEdits.ts";
import type { ProjectProposal } from "../../../src/authoring/projectModel.ts";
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
  if (cause.finished && !readOnly) return `The agent finished without changing anything. ${next}`;
  return `The agent ended its turn without ${readOnly ? "an answer" : "a reply or a change"}. ${next}`;
}
const HANDOFF =
  "Summarize this task for a different model using the compaction summary pattern: objective, decisions, completed changes, unresolved work, resource identifiers, and next steps. Return only the summary. Preserve user constraints. Omit thinking blocks, credentials and protocol records.";
const FOLLOWUP_ANSWER = "Follow-up answer:";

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

interface FollowupRevision {
  readonly answerStart: number;
  phase: "reading" | "editing" | "finish rejected";
  readonly edits: ReturnType<typeof createRevisionEdits>;
}

const REPAIR_REVISION = "Repair or withdraw the failed revision before finishing.";

class CreatorTestReviewRequired extends Error {}
export interface AgentReview {
  readonly proposal: ProjectProposal;
  readonly chatId: string;
  readonly messageId: string;
  changes(): ReturnType<ProjectProposal["changes"]>;
  stale(): boolean;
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
export interface WorkspaceAgentRuntime extends AgentRuntimeDeps {
  /** Authorize only the revision produced by this task's own admission. */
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
  | "flush"
  | "history"
  | "model"
  | "restore"
  | "saveChats"
  | "submit"
  | "subscribe"
  | "undo"
  | "workingSnapshot"
>;
interface Options {
  readonly session: ConversationSession;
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
/** Offline authoring uses real validation and admission, with a deterministic resource edit. */
function stubConversation(initial: unknown[]): UnifiedConversation {
  const transcript = [...initial];
  let step = 0;
  let prompt = "";
  let context: Record<string, unknown> = {};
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
        if (entry.result.details?.["documents"]) context = entry.result.details;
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
        const docs = context["documents"] as { key: string }[] | undefined;
        const picture = docs?.find((d) => d.key.startsWith("picture:"))?.key;
        const room = /Current room (\d+)/.exec(prompt)?.[1];
        const logic =
          docs?.find((d) => d.key === `logic:${room}`)?.key ??
          docs?.find((d) => d.key.startsWith("logic:") && d.key !== "logic:0")?.key;
        if (!picture || !logic) return { text: "The project is ready for a task.", toolCalls: [] };
        return {
          toolCalls: [
            {
              id: "logic",
              name: "read_document",
              input: { key: logic, offset: null, limit: null },
            },
            {
              id: "picture",
              name: "read_document",
              input: { key: picture, offset: null, limit: null },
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
              ? Uint8Array.from(atob(String(r.details!["base64"])), (char) => char.charCodeAt(0))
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
  const agent = createWorkspaceAgent(options);
  owned.set(options.session, { agent, options });
  return agent;
}
export function createWorkspaceAgent(options: Options) {
  const session = options.session;
  const store = session.chats();
  let review: AgentReview | null = null;
  const reviews = new Map<string, AgentReview>();
  function reviewOf(
    proposal: ProjectProposal,
    chatId: string,
    messageId: string,
    stale: () => boolean,
  ): AgentReview {
    return {
      proposal,
      chatId,
      messageId,
      changes: () => proposal.changes(),
      stale,
      tests: () =>
        agentTestReview(
          proposal.base.documents(),
          session.model.capture().documents(),
          proposal.changes(),
          PROFILES[options.profileId],
        ),
    };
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
      reviewOf(
        proposal,
        chat.id,
        pending.messageId,
        () =>
          invalidBase ||
          base.documentId !== pending.baseDocumentId ||
          !sameNonTestDocuments(base.documents(), session.model.capture().documents()),
      ),
    );
  }
  review = store.active === null ? null : (reviews.get(store.active) ?? null);
  let activeRun: AgentRun | null = null;
  let activeRequest: AgentRequest | null = null;
  let nextSteps: { id: string; text: string }[] = [];
  let acceptingSteps = false;
  const completedRuns = new Map<string, AgentRunState>();
  let autoApprove = false;
  const reviewOutcomes = new Map<string, string>();
  let error = "";
  /** Plain sentences about parts of the game that cannot be read or are missing. */
  let notice: readonly string[] = [];
  let chatSaveError = "";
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
    options.changed?.();
    for (const observer of observers) observer();
  };
  const id = () => `chat-${Date.now()}-${++sequence}`;
  const save = async () => {
    syncTasks();
    await session.saveChats(store);
    notify();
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
      notify();
    }
    void save()
      .then(() => session.flush())
      .catch((cause) => {
        chatSaveError = "Saving the conversation failed. Retry save.";
        progress.push(cause instanceof Error ? cause.message : String(cause));
        notify();
      });
    return chat;
  }
  session.subscribe(() => {
    if (session.closed) activeRun?.cancel();
    else syncTasks();
    notify();
  });
  if (store.active === null) newChat();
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
    if (approving === null || applying) return;
    applying = true;
    notify();
    try {
      await options.beforeApprove?.();
      if (approving.stale())
        throw new Error(
          "The project changed while the agent worked. Send a follow-up to revise these changes.",
        );
      const changes = approving
        .changes()
        .filter((change) => keys === undefined || keys.includes(change.key));
      if (changes.length === 0) throw new Error("Select a change to approve.");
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
      const expectedTests =
        approval.shownTests ?? agentTestReview(base, base, changes, profile)?.touched ?? {};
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
        if (approving.stale())
          throw new Error(
            "The project changed while the agent worked. Send a follow-up to revise these changes.",
          );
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
            draft: new ProjectDraft(proposal.documents()),
            files: Object.fromEntries(current.lastAdmissibleBuild!.files()),
            profileId: options.profileId,
            baseDocuments: current.lastAdmissibleBuild!.documents(),
            baseProfileId: current.lastAdmissibleBuild!.identity.profileId,
            allowMissingRooms: session.allowMissingRooms,
          });
          ws.propose("Validate selection", []);
          const validatedState = ws.openToolState().state;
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
          if (
            attempt === 0 &&
            error instanceof Error &&
            error.message === "Project changes are stale."
          )
            continue;
          throw error;
        }
        if (!["committed", "unchanged", "restartRequired"].includes(result.status))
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
        if (gameChanged)
          taskRuntime?.advanceRevision?.(
            current.lastAdmissibleBuild!.identity.revision,
            admittedRevision,
            result.status !== "restartRequired",
          );
        break;
      }
      if (!result) throw new Error("The project changed again. Retry approval.");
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
      action(chat, "approve", {
        resources: changes.map((change) => change.key),
        outcome: result.status,
      });
      if (chat.id === actionChat && commit)
        appliedDuringRun?.push({
          resources: changes.map((change) => change.key),
          documentId: session.model.capture().documentId,
          commit,
        });
      delete chat.pendingReview;
      reviews.delete(approving.chatId);
      if (review === approving) review = null;
      notify();
      await save();
      return commit;
    } finally {
      applying = false;
      notify();
    }
  }
  async function drive(
    chat: AgentChat,
    instruction: string,
    context: string,
    readOnly = false,
    automatic = false,
    formatReply?: ReplyFormatter,
    turnContext: AgentTurnContext = {},
  ) {
    if (session.closed) throw new Error("The project session was closed.");
    if (busy || applying) throw new Error("Wait for the current task to finish.");
    readOnly ||= options.readOnly === true;
    const profileId = turnContext.profileId ?? options.profileId;
    if (!PROFILES[profileId]) throw new Error(`Unknown AGI profile: ${profileId}`);
    busy = true;
    error = "";
    progress.length = 0;
    let base = readOnly ? session.workingSnapshot() : session.model.capture();
    function captureWorkspace(documents: Readonly<Record<string, ProjectContent>>) {
      return captureAgentWorkspace({
        draft: new ProjectDraft(documents),
        files: Object.fromEntries(base.lastAdmissibleBuild!.files()),
        profileId,
        baseDocuments: base.lastAdmissibleBuild!.documents(),
        baseProfileId: base.lastAdmissibleBuild!.identity.profileId,
        allowMissingRooms: session.allowMissingRooms,
      });
    }
    let workspace = readOnly ? undefined : captureWorkspace(base.documents());
    if (workspace) notice = describeWorkspaceDefects(workspace.defects);
    let staged: ReturnType<ReturnType<typeof captureAgentWorkspace>["openToolState"]> | undefined;
    let inspection: ReturnType<typeof createProjectInspection> | undefined;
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
          base,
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
    let forceReview = false;
    let stagedLabel: string | undefined;
    function stagedProposal() {
      const offered = driver.pending();
      const label = offered?.label ?? stagedLabel ?? chatTitle(instruction);
      const coordinated = withStagedNotes(offered?.changes() ?? []);
      const changes = staged?.finish(label, coordinated).changes() ?? coordinated;
      const documents = { ...editWorkspace().documents() };
      for (const { key, content } of changes) {
        if (content === null) delete documents[key];
        else documents[key] = content;
      }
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
    function handoverState(proposal: ProjectProposal) {
      const candidate = captureWorkspace(proposal.documents()).openToolState().state;
      candidate.readCommittedTests = () => session.model.capture().read("tests")?.content;
      candidate.finishTestsBase = base.read("tests")?.content ?? null;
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
      const documents = { ...candidate.documents() };
      for (const { key, content } of changes) {
        if (content === null) delete documents[key];
        else documents[key] = content;
      }
      const captured = editWorkspace();
      captured.propose(label, diffProjectDocuments(captured.documents(), documents));
      openWorkspace(documents, label);
    }
    const config = options.config();
    if (!automatic) beginProviderTask(config.budgetUsd ?? DEFAULT_TASK_BUDGET_USD);
    const run = new AgentRun(config.model, () => notify(), config.budgetUsd);
    activeRun = run;
    const userId = id();
    const request: AgentRequest = {
      id: userId,
      mode: turnContext.mode ?? "create",
      capability: readOnly ? "inspect" : "edit",
      profileId,
      documentId: base.documentId,
      revision: base.revision,
      context,
    };
    activeRequest = request;
    nextSteps = [];
    acceptingSteps = true;
    chat.messages.push({
      id: userId,
      request,
      role: "user",
      text: instruction,
      ...(context ? { context } : {}),
    });
    if (chat.title === "New chat") chat.title = chatTitle(instruction);
    const make = options.conversation ?? conversation;
    let provider: UnifiedConversation | undefined;
    let unreported: { toolCallId: string; result: AgentToolResult }[] = [];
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
    let awaitingFollowupAnswer = false;
    let followupAnswerStart = 0;
    let followupQuestions: readonly string[] = [];
    const followupReads = new Map<string, ProjectContent | undefined>();
    let followupAnswers: {
      text: string;
      questions: readonly string[];
      changes?: readonly ProjectChange[] | undefined;
      reads: readonly (readonly [string, ProjectContent | undefined])[];
      needsHandover: boolean;
    }[] = [];
    let revision: FollowupRevision | undefined;
    function abandonRevision() {
      if (!revision) return;
      followupAnswers.length = Math.min(followupAnswers.length, revision.answerStart);
      followupAnswerStart = Math.min(followupAnswerStart, revision.answerStart);
      followupReads.clear();
      awaitingFollowupAnswer = true;
      revision = undefined;
    }
    function checkRevision(proposal: ProjectProposal) {
      if (revision?.edits.hasRejections && !revision.edits.permitsFinish(proposal.documents()))
        throw new Error(REPAIR_REVISION);
    }
    function revisionProposal() {
      try {
        return stagedProposal();
      } catch {
        // An invalid working candidate cannot establish a repair.
        return undefined;
      }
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
      const changes = readOnly ? undefined : revisionProposal()?.changes();
      const written = new Set(changes?.map(({ key }) => key));
      followupAnswers[followupAnswerStart] = {
        text: answer,
        questions: followupQuestions,
        changes,
        reads: [...followupReads].filter(([key]) => !written.has(key)),
        needsHandover: !readOnly && (!changes || changes.length > 0),
      };
      awaitingFollowupAnswer = false;
    }
    async function receiveNextSteps(textOnly = false, refresh: readonly string[] = []) {
      assertLive();
      const receiving = nextSteps;
      nextSteps = [];
      // Answers stay provisional until the candidate they describe is handed over.
      // A completed inspection can keep its answer when another follow-up starts.
      if (
        !textOnly &&
        !readOnly &&
        (!revision || (revision.phase === "reading" && validatedHandover))
      )
        revision = {
          answerStart: followupAnswers.length,
          phase: "reading",
          edits: createRevisionEdits(profileId),
        };
      awaitingFollowupAnswer = true;
      followupAnswerStart = followupAnswers.length;
      followupReads.clear();
      const questions = receiving.map((step) => step.text);
      followupQuestions = textOnly ? [...refresh, ...followupQuestions, ...questions] : questions;
      const instruction = textOnly
        ? "The task has finished. Use the conversation and final tool results to answer every outstanding creator follow-up directly. Give only the answer text. Mention any requested changes still needed."
        : `Follow-up for the current task. Keep this turn's original capabilities and context. Reconsider pending changes before handover. Give a direct written answer to every unanswered follow-up. When including the answer alongside tool calls, put it last and start it on a new line with "${FOLLOWUP_ANSWER}". Use that label only when you can answer all outstanding follow-ups. Keep progress updates separate.`;
      const response = await provider!.sendUserMessage(
        [
          instruction,
          ...(refresh.length
            ? ["Refresh these earlier answers using the final tool results.", ...new Set(refresh)]
            : []),
          ...questions,
        ].join("\n\n"),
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
      if (receiving.length) {
        chat.messages = chat.messages.map((message) =>
          receiving.some((step) => step.id === message.id)
            ? { ...message, delivery: "received" }
            : message,
        );
        notify();
      }
      return response;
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
      abandonRevision();
      return validatedHandover.proposal;
    }
    function openNativeToolState(tool: string) {
      if (driver.pending() && tool !== "read_diagnostic") {
        const proposal = stagedProposal();
        if (ASK_TOOLS.includes(tool)) return handoverState(proposal);
        openWorkspace(proposal.documents(), proposal.label);
      }
      staged ??= editWorkspace().openToolState();
      staged.state.readCommittedTests = () => session.model.capture().read("tests")?.content;
      staged.state.finishTestsBase = base.read("tests")?.content ?? null;
      return staged.state;
    }
    let capturedRuntime: WorkspaceAgentRuntime = {};
    let failedSave: { cause: unknown } | undefined;
    async function offer(proposal: ProjectProposal, text: string) {
      assertLive();
      const changes = proposal.changes();
      if (!changes.length) return false;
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
          selectionReview,
        ]
          .filter(Boolean)
          .join("\n\n"),
        ...(finishStatus || finishLines.length
          ? { testReport: finishReport(finishStatus, finishLines) }
          : {}),
      });
      const capturedCommit = session.history.capture().cursor!;
      chat.pendingReview = {
        label: proposal.label,
        messageId,
        baseRevision: base.revision,
        baseDocumentId: base.documentId,
        baseCommit: capturedCommit,
        base: writeProjectWorkspace(base.documents()),
        baseImage: writeProjectWorkspace(base.lastAdmissibleBuild!.documents()),
        candidate: writeProjectWorkspace(proposal.documents()),
      };
      review = reviewOf(
        proposal,
        chat.id,
        messageId,
        () => !sameNonTestDocuments(base.documents(), session.model.capture().documents()),
      );
      reviews.set(chat.id, review);
      notify();
      assertLive();
      if ((autoApprove || automatic) && !forceReview && !review.stale()) {
        try {
          await approve(undefined, { automatic: true, taskRuntime: capturedRuntime });
        } catch (cause) {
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
        let initial = chat.transcript;
        if (
          (chat.transcript.length || chat.messages.length > 1) &&
          (chat.provider !== config.provider || chat.model !== config.model)
        ) {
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
        const imageGenerator = readOnly ? undefined : resolveImageGenerator(runtime);
        const sessionCatalog = toolCatalogWithImageGen(
          WORKSPACE_AGENT_TOOLS,
          Boolean(imageGenerator),
        );
        provider = make(config, initial, run, sessionCatalog, chat.sessionId);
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
            readOnly ? ASK_TOOLS : sessionCatalog.map((tool) => tool.name),
            references,
          ),
          Boolean(imageGenerator),
        );
        provider.setAvailableTools(allowedTools);
        chat.provider = config.provider;
        chat.model = config.model;
        const currentNotes = base.read("notes")?.content;
        const revised =
          review?.chatId === chat.id
            ? `\nPrevious changes for revision:\n${JSON.stringify(review.changes())}`
            : "";
        const imageModelLabel = imageGenerator
          ? (configuredImageModelLabel(readStoredAiSettings()) ?? "configured image model")
          : null;
        const imageNote = imageGenerationPromptNote(imageModelLabel);
        const prompt = `${readOnly ? "Answer questions about this game using read-only tools and concise hints." : "You are the game's agent. Answer questions directly; edit when the user requests a change. Attached context identifies the current focus and does not restrict the resources you may inspect or change. Edit any resource through one coordinated change set. Read exact documents, retain existing ids and references, and use propose_changes for the final complete set. Whole-game tools stage edits. Call finish when the task is complete; repair a rejected handover before finishing. A successful finish ends the tool batch and hands the validated changes to the creator. Include concise progress notes with your next tool call while work remains. Finish testReasons give each red test, and each existing test you changed or deleted, a reason. Never weaken or delete a test on your own to make it pass: fix the game, or leave it red and say why. When the creator asks to change or delete a test, make that change; review shows it on its own line and the creator's Apply approves it."}${imageNote ? ` ${imageNote}` : ""} Write concise progress notes between tools. Game notes:\n${typeof currentNotes === "string" ? currentNotes : ""}\nAttached context:\n${context}\n${sendReference ? reference.text : ""}${revised}\nRequest:\n${instruction}`;
        let turn = await provider.sendUserMessage(
          prompt,
          sendReference ? [reference.image] : undefined,
        );
        while (true) {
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
            let finishedProposal: ProjectProposal | undefined;
            let documentRead: Readonly<Record<string, ProjectContent>> | undefined;
            let nativeState: ReturnType<typeof openNativeToolState> | undefined;
            const editing =
              call.name !== "finish" && !ASK_TOOLS.includes(call.name) ? revision : undefined;
            const recordEdit = editing?.edits.begin(call.name, call.input, () =>
              revisionProposal()?.documents(),
            );
            try {
              const definition = WORKSPACE_AGENT_TOOLS.find((tool) => tool.name === call.name);
              if (!definition || !allowedTools.includes(call.name))
                throw new Error("This tool is unavailable.");
              const problems = validateToolArguments(definition.parameters, call.input);
              if (problems.length) throw new Error(problems.join(" "));
              const waiting = call.name === "finish" ? finishAfterFailures(failed) : undefined;
              if (waiting) throw new Error(waiting);
              if (readOnly && PROJECT_AGENT_TOOLS.some((tool) => tool.name === call.name)) {
                if (call.name === "read_document" && call.input["key"] === "world")
                  throw new Error(
                    "Creator intent is unavailable in Ask. Inspect game resources instead.",
                  );
                result = driver.execute(call.name, call.input);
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
                result = await inspection!.execute(call.name, call.input, {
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
                  names: call.input["names"] as Parameters<typeof proposeNames>[0]["names"],
                });
                stageChanges("Name game parts", candidate, changes);
                forceReview = true;
                result = {
                  success: true,
                  message: "Names and their evidence are ready for review.",
                  details: { names: call.input["names"] },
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
                result = await executeAgentToolAsync(nativeState, call.name, call.input, {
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
                  if (
                    candidate.ops.some((op) => op.type === "deleteItem" || op.type === "deleteCel")
                  )
                    forceReview = true;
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
                      String(call.input["text"])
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
                const image = operations.readProjectImage(documents, String(call.input["image"]));
                const target = String(call.input["target"]);
                const changes =
                  call.name === "trace_an_image"
                    ? operations.traceImageChanges(
                        documents,
                        target,
                        image,
                        Number(call.input["opacity"]),
                      )
                    : operations.makeCelsChanges(
                        documents,
                        target,
                        image,
                        call.input["frames"] === null
                          ? operations.suggestImageCels(image)
                          : (call.input["frames"] as ImageCel[]),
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
                result = { success: true, message: "Image changes staged for review." };
              } else if (PROJECT_AGENT_TOOLS.some((tool) => tool.name === call.name)) {
                result = driver.execute(
                  call.name,
                  call.input,
                  revision || staged || stagedNotes !== undefined || driver.pending()
                    ? () => {
                        let proposal: ProjectProposal | undefined;
                        try {
                          proposal = stagedProposal();
                        } catch (cause) {
                          if (revision || !(cause instanceof AgentCandidateError)) throw cause;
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
                  for (const change of call.input["changes"] as ProjectChange[])
                    touched.add(change.key);
              } else if (call.name === "finish" || call.name === "run_game_tests") {
                const candidate = stagedProposal();
                if (call.name === "finish") checkRevision(candidate);
                result =
                  call.name === "finish" && !hasHandoverDocuments(candidate)
                    ? { success: true, message: "Finished without document changes." }
                    : await executeAgentToolAsync(handoverState(candidate), call.name, call.input, {
                        ...runtime,
                        references,
                        readOnly,
                        allowedTools,
                      });
                if (call.name === "finish" && result.success) finishedProposal = candidate;
              } else {
                nativeState = openNativeToolState(call.name);
                result = await executeAgentToolAsync(nativeState, call.name, call.input, {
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
                if (revision) {
                  abandonRevision();
                  // A response alongside a withdrawal may describe discarded edits.
                  turn = { toolCalls: turn.toolCalls };
                  revision = {
                    answerStart: followupAnswers.length,
                    phase: "reading",
                    edits: createRevisionEdits(profileId),
                  };
                }
                finishStatus = "";
                finishLines = [];
                withdrew = true;
                selection = undefined;
                selectionReview = "";
                forceReview = false;
                touched.clear();
                delete chat.pendingReview;
                reviews.delete(chat.id);
                if (review?.chatId === chat.id) review = null;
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
                (autoApprove || automatic)
              ) {
                acceptingSteps = false;
                notify();
                try {
                  await offer(stagedProposal(), String(call.input["label"]));
                } finally {
                  acceptingSteps = true;
                  notify();
                }
                result = {
                  ...result,
                  message: review?.stale()
                    ? "Proposal retained for review: the project changed during this task."
                    : review
                      ? "Changes ready for creator review."
                      : "Changes applied as one History commit. Read current documents before further changes.",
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
              revision = undefined;
            } else if (revision && call.name === "finish") {
              revision.phase = "finish rejected";
            } else if (editing && editing === revision) {
              if (editing.phase === "reading") editing.phase = "editing";
              recordEdit?.(result);
            }
            if (!result.success) {
              // A red test run is evidence for the model, not why the turn stopped.
              const redTests =
                result.details?.["gameTestsFailed"] ||
                (call.name === "run_game_tests" && result.details?.["gameTests"]);
              if (!redTests && !batchFailed) {
                stopFailure = result.error;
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
            const resourceKeys = inspectedResourceKeys(call.name, call.input, result);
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
              if (!readOnly && followupQuestions.length) {
                // Native reads use the authored representation when the working proposal verifies it.
                const readDocuments =
                  call.name === "read_document"
                    ? documents
                    : (revisionProposal()?.documents() ?? documents);
                for (const key of resourceKeys) followupReads.set(key, readDocuments[key]);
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
            results.push({ toolCallId: call.id, result });
          }
          keepFollowupAnswer(turn, batchFailed);
          if (results.length) provider.appendToolResults(results);
          unreported = [];
          flushActions();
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
              turn = await receiveNextSteps();
              continue;
            }
            turn = await provider.complete();
          } catch (cause) {
            if (retainPreviousHandover()) break;
            if (cause instanceof LlmResponseError && /output limit/i.test(cause.message)) {
              run.pause(cause.message);
              await run.checkpoint();
              turn = await provider.sendUserMessage(
                "Continue the task from successful tool results.",
              );
            } else throw cause;
          }
        }
        let handoverRejected = false;
        let candidate =
          retainedHandover || !revision || revision.phase === "reading"
            ? validatedHandover?.proposal
            : undefined;
        if (revision && (revision.phase === "finish rejected" || revision.edits.hasRejections))
          candidate ??= retainPreviousHandover();
        let handoverPassed = candidate !== undefined;
        if (!readOnly && !candidate) {
          let verdict: AgentToolResult | undefined;
          try {
            candidate = stagedProposal();
            checkRevision(candidate);
            if (hasHandoverDocuments(candidate))
              verdict = validateAgentHandover(handoverState(candidate));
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
              abandonRevision();
              error = verdict.error ?? "Handover rejected.";
              progress.push(error);
              delete chat.pendingReview;
              reviews.delete(chat.id);
              if (review?.chatId === chat.id) review = null;
              turn = {
                ...turn,
                text: [verdict.details?.["testsVerdict"], error].filter(Boolean).join("\n"),
              };
              notify();
            }
          }
        }
        const refresh: string[] = [];
        if (candidate && followupAnswers.length) {
          const documents = candidate.documents();
          const changeCount = candidate.changes().length;
          followupAnswers = followupAnswers.filter(
            ({ changes, reads, needsHandover, questions }, index) => {
              const current =
                reads.every(([key, content]) => sameProjectContent(content, documents[key])) &&
                (changes
                  ? (index !== followupAnswerStart || changes.length === changeCount) &&
                    changes.every(({ key, content }) => sameProjectContent(content, documents[key]))
                  : !needsHandover);
              if (!current) {
                awaitingFollowupAnswer = true;
                refresh.push(...questions);
              }
              return current;
            },
          );
        }
        if (handoverPassed && !retainedHandover && awaitingFollowupAnswer) {
          notify();
          try {
            await run.checkpoint();
            keepFollowupAnswer(await receiveNextSteps(true, refresh));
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
            text: withFinishReport(finishStatus, finishLines, reply.text, "\n"),
          });
        }
      });
    } catch (cause) {
      abandonRevision();
      const desired = new Map<string, ProjectContent | null>();
      if (workspace) {
        let changes: readonly ProjectChange[];
        try {
          changes = stagedProposal().changes();
        } catch {
          // Tool results retain validation failures when the staged changes cannot compile.
          changes = diffProjectDocuments(base.documents(), workspace.documents());
        }
        for (const change of changes) {
          touched.add(change.key);
          desired.set(change.key, change.content);
        }
      }
      if (stagedNotes !== undefined) desired.set("notes", stagedNotes);
      const discarded = [...touched].filter(
        (key) =>
          !persisted.some((effect) => effect.resources.includes(key)) ||
          !desired.has(key) ||
          !sameProjectContent(desired.get(key), session.model.capture().read(key)?.content),
      );
      if (unreported.length) provider?.appendToolResults(unreported);
      provider?.recordInterruption?.(
        "The task was interrupted; outstanding tools were not executed.",
      );
      if (!readOnly && chat.pendingReview) {
        const { messageId } = chat.pendingReview;
        chat.messages = chat.messages.filter(
          (message) => message.id !== messageId || message.taskId !== request.id,
        );
        delete chat.pendingReview;
      }
      const inspectionAnswers = followupAnswers.filter((answer) => !answer.needsHandover);
      if (inspectionAnswers.length)
        chat.messages.push({
          id: id(),
          role: "assistant",
          taskId: request.id,
          text: inspectionAnswers.map((answer) => answer.text).join("\n\n"),
        });
      action(chat, "interruption", {
        outcome: cause instanceof LlmRefusalError ? "refused" : "interrupted",
        error: providerFailureDetail(cause),
        discarded,
        persisted,
      });
      flushActions();
      if (!readOnly) {
        reviews.delete(chat.id);
        if (review?.chatId === chat.id) review = null;
      }
      error = cause instanceof Error ? cause.message : String(cause);
      throw cause;
    } finally {
      flushActions();
      actionQueue = null;
      actionChat = null;
      appliedDuringRun = null;
      if (provider) chat.transcript = provider.getTranscript();
      const completed = run.snapshot();
      completedRuns.set(chat.id, completed);
      const finalMessage = chat.messages.findLast(
        (message) => message.role === "assistant" && message.taskId === request.id,
      );
      if (finalMessage)
        chat.messages = chat.messages.map((message) =>
          message === finalMessage
            ? {
                ...message,
                spend: {
                  amount: completed.reportedSpent,
                  budget: completed.budget,
                  priceKnown: completed.priceKnown,
                  incomplete: completed.usageIncomplete,
                },
              }
            : message,
        );
      acceptingSteps = false;
      // Dispatched messages without a response stay queued in the saved
      // thread. With no active task, the panel shows delivery as unconfirmed.
      const undelivered = nextSteps;
      nextSteps = [];
      chat.messages = chat.messages.map((message) =>
        undelivered.some((step) => step.id === message.id)
          ? { ...message, delivery: "cancelled" }
          : message,
      );
      try {
        await save();
        await session.flush();
        chatSaveError = "";
      } catch (cause) {
        if (!readOnly) failedSave = { cause };
        chatSaveError = "Saving the conversation failed. Retry save.";
        progress.push(cause instanceof Error ? cause.message : String(cause));
      } finally {
        activeRun = null;
        activeRequest = null;
        busy = false;
        notify();
      }
    }
    if (failedSave) throw failedSave.cause;
  }
  async function checkpoint(messageId: string, mode: "undo" | "restore") {
    const message = store.chats
      .flatMap((chat) => chat.messages)
      .find((message) => message.id === messageId);
    if (!message?.commit || !message.beforeCommit || message.beforeCommit === message.commit)
      throw new Error("This message has no applied changes.");
    const chat = store.chats.find((entry) => entry.messages.includes(message))!;
    async function recordDecision(result: unknown) {
      const status =
        result && typeof result === "object" && "status" in result ? result.status : "unchanged";
      action(chat, mode, { messageId, checkpoint: message!.beforeCommit, outcome: status });
      await save();
      return result;
    }
    if (mode === "restore") return recordDecision(await session.restore(message.beforeCommit));
    const history = session.history.capture();
    if (history.cursor === message.commit) return recordDecision(await session.undo());
    const commit = history.commits.find((commit) => commit.id === message.commit)!;
    const parent = history.commits.find((entry) => entry.id === message.beforeCommit);
    if (!commit || !parent) throw new Error("This checkpoint has been pruned from History.");
    const snapshot = session.model.capture();
    const changes = commit.changed.map((key) => {
      const now = snapshot.read(key)?.content;
      const hash = commit.documents[key];
      const after = hash ? history.blobs[hash] : undefined;
      if (
        typeof now === "string" || typeof after === "string"
          ? now !== after
          : now?.toString() !== after?.toString()
      )
        throw new Error(`Later edits changed ${key}. Use Restore to before this.`);
      const before = parent.documents[key];
      return { key, content: before ? history.blobs[before]! : null };
    });
    return recordDecision(
      await session.submit({
        proposal: session.model.propose(snapshot, "Undo message", changes),
        label: "Undo message",
        author: "creator",
        origin: "history",
      }),
    );
  }
  return {
    current,
    get activeRequest() {
      return activeRequest ? { ...activeRequest } : null;
    },
    get canSteer() {
      return acceptingSteps && activeRequest !== null && activeRun !== null;
    },
    steer(instruction: string) {
      if (!acceptingSteps || !activeRequest || !activeRun || !actionChat)
        throw new Error("The task has finished. Send a new message.");
      const text = instruction.trim();
      if (!text) return;
      const messageId = id();
      const chat = store.chats.find((entry) => entry.id === actionChat)!;
      chat.messages.push({
        id: messageId,
        role: "user",
        text,
        taskId: activeRequest.id,
        delivery: "queued",
      });
      nextSteps.push({ id: messageId, text });
      notify();
    },
    reviewFor(messageId: string): PendingAgentReview | undefined {
      const chat = store.chats.find((entry) =>
        entry.messages.some((message) => message.id === messageId),
      );
      const message = chat?.messages.find((entry) => entry.id === messageId);
      if (chat?.pendingReview?.messageId === messageId) return structuredClone(chat.pendingReview);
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
    async submit(request: AgentSubmission) {
      const chat = store.chats.find((chat) => chat.id === store.active)!;
      await drive(
        chat,
        request.instruction,
        request.context ?? "",
        request.mode === "play" || request.readOnly === true,
        false,
        request.formatReply,
        request,
      );
      return chat.messages.at(-1)?.text ?? "";
    },
    reviewOutcome(messageId: string): string | undefined {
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
    get autoApprove() {
      return autoApprove;
    },
    set autoApprove(value: boolean) {
      autoApprove = value;
      notify();
    },
    get busy() {
      return busy || applying;
    },
    get error() {
      return error;
    },
    get notice() {
      return notice;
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
        await session.flush();
        chatSaveError = "";
      } catch (cause) {
        chatSaveError = "Saving the conversation failed. Retry save.";
        progress.push(String(cause));
        throw new Error(chatSaveError, { cause });
      } finally {
        applying = false;
        notify();
      }
    },
    get progress() {
      return [...progress];
    },
    get task() {
      return (
        activeRun?.snapshot() ??
        (store.active === null ? null : (completedRuns.get(store.active) ?? null))
      );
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
      notify();
      void save().catch((cause) => {
        error = String(cause);
        notify();
      });
    },
    deleteChat(chatId: string) {
      if (busy || applying) throw new Error("Finish the current task before deleting a chat.");
      store.chats = store.chats.filter((chat) => chat.id !== chatId);
      if (store.active === chatId) {
        store.active = store.chats.find((chat) => !chat.background)?.id ?? null;
        error = "";
      }
      if (store.active === null) newChat();
      reviews.delete(chatId);
      review = store.active === null ? null : (reviews.get(store.active) ?? null);
      notify();
      void save().catch((cause) => {
        error = String(cause);
        notify();
      });
    },
    send(instruction: string, context = "", turnContext: AgentTurnContext = {}) {
      return drive(
        store.chats.find((chat) => chat.id === store.active)!,
        instruction,
        context,
        false,
        false,
        undefined,
        turnContext,
      );
    },
    async ask(
      instruction: string,
      context = "",
      formatReply?: ReplyFormatter,
      turnContext: AgentTurnContext = {},
    ) {
      const chat = store.chats.find((chat) => chat.id === store.active)!;
      await drive(chat, instruction, context, true, false, formatReply, turnContext);
      return chat.messages.at(-1)?.text ?? "";
    },
    async background(title: string, instruction: string) {
      const chat = newChat(title, true);
      const previous = review;
      try {
        await drive(chat, instruction, "Background room task", false, true);
      } finally {
        review = previous;
        notify();
      }
    },
    approve,
    async reject() {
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
        delete chat.pendingReview;
        reviews.delete(review.chatId);
      }
      review = null;
      await save();
    },
    undoMessage(messageId: string) {
      return checkpoint(messageId, "undo");
    },
    restoreBefore(messageId: string) {
      return checkpoint(messageId, "restore");
    },
    stop() {
      activeRun?.stop();
    },
    continue(requests?: number) {
      activeRun?.resume(requests);
    },
    cancel() {
      activeRun?.cancel();
    },
  };
}
