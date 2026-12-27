<script setup lang="ts">
import { documentLabel, numberedLabel } from "../../../src/logic/numberedLabels.ts";
import { STALE_SAVE_MESSAGE } from "../project/projectTransaction.ts";
import { useProjectLabels } from "../shell/useProjectLabels.ts";
import UiIcon from "../ui/UiIcon.vue";
import {
  computed,
  defineAsyncComponent,
  h,
  nextTick,
  onBeforeUnmount,
  onWatcherCleanup,
  useTemplateRef,
  ref,
  shallowRef,
  watch,
} from "vue";
import PendingReferences from "../references/PendingReferences.vue";
import { pendingReferences, removePendingReference } from "../references/referenceUploadState.ts";
import AgentReply from "./AgentReply.ts";
import AdventureOutline from "../home/AdventureOutline.vue";
import AgentResult from "./AgentResult.vue";
import AgentReviewActions from "./AgentReviewActions.vue";
import { blankAgentOpen } from "./openAgent.ts";
import { keepDraft, takeDraft } from "./agentDraft.ts";
import {
  AgentTestReviewChanged,
  borrowWorkspaceAgent,
  PickFirst,
  type AgentTurnContext,
} from "./workspaceAgent.ts";
import { useReadingPosition } from "../shell/useReadingPosition.ts";
import { useEngineApi } from "../engine/engineContext.ts";
import { useWorkspaceEditor } from "../shell/workspaceEditor.ts";
import { useShellBridge } from "../shell/shellBridge.ts";
import { useShell } from "../shell/useShell.ts";
import { useAiSettings } from "../settings/useAiSettings.ts";
import { useAutoApply } from "../settings/autoApply.ts";
import { useOptionalCommands } from "../shell/commands/commandContext.ts";
import { VOCABULARY } from "../../../src/vocabulary.ts";
import { PROFILES } from "../../../src/runtime/profile.ts";
import { compileProjectDocuments } from "../../../src/authoring/projectDocuments.ts";
import { openContainer } from "../../../src/container/container.ts";
import { readProjectWorkspace } from "../../../src/authoring/projectWorkspace.ts";
import { diffProjectDocuments } from "../../../src/authoring/projectContent.ts";
import { sameProjectContent, type ProjectContent } from "../../../src/authoring/projectContent.ts";
import { compileCapturedResource, capturedResourceDocuments } from "./agentResultPreview.ts";
import { resourceRenderingDependencies } from "./agentResults.ts";
import { formatSpent } from "./reportedSpend.ts";
import { providerUsageUrl } from "../../../src/agent/modelEffort.ts";
import { resolveAgentTarget } from "./agentNavigation.ts";
import {
  approveCapturedReview,
  captureReviewOwner,
  type ReviewOwner,
} from "./agentRequestOwner.ts";
import { personWords, type AgentChat } from "../../../src/agent/chats.ts";
import { withoutReport } from "../../../src/agent/finishReport.ts";
import { withWholeSentence } from "./requestSentence.ts";
import UiChip from "../ui/UiChip.vue";
import UiButton from "../ui/UiButton.vue";
import UiSegmented from "../ui/UiSegmented.vue";
import UiIconButton from "../ui/UiIconButton.vue";
import UiKbd from "../ui/UiKbd.vue";
import { keyLabel } from "../ui/keyLabel.ts";
import UiSelect from "../ui/UiSelect.vue";
import UiSwitch from "../ui/UiSwitch.vue";
import AgentTaskControls from "../authoring/AgentTaskControls.vue";
import "./agentPanel.css";
import { ProviderRequestError, providerFailureDetail } from "./providerFailure.ts";
import { AgentCancelledError } from "./agentRun.ts";
import { LlmRefusalError } from "./llmShared.ts";
import { pauseActions, type PauseActions } from "./agentTaskPresentation.ts";
import { PROJECT_GIVEN_UP } from "../project/projectOwner.ts";
import type { ProjectSession } from "../project/projectSession.ts";
import type { ProfileId } from "../../../src/runtime/profile.ts";
/**
 * The drawer's panel. With no session prop it works on the running project's
 * session; the blank stage passes its own (home/emptyStageSession.ts).
 */
const props = defineProps<{
  focusRequest: { readonly origin: Element | null } | undefined;
  session?: ProjectSession | null | undefined;
  profileId?: ProfileId | undefined;
}>();
const emit = defineEmits<{ close: [] }>();
const labels = useProjectLabels();
const engine = useEngineApi();
const editor = useWorkspaceEditor();
const settings = useAiSettings();
const { enabled: autoApply, setEnabled: setAutoApply } = useAutoApply();
const bridge = useShellBridge();
const shell = useShell();
const creating = computed(() => props.session !== undefined || shell.mode.value === "create");
// Review rendering stays lazy so Studio never joins the Play boot graph.
const loadResourceReview = () => import("./AgentResourceReview.vue");
const AgentResourceReview = defineAsyncComponent({
  loader: loadResourceReview,
  errorComponent: () =>
    h(
      "p",
      { class: "agent-panel__preview-missing", "data-testid": "agent-preview-missing" },
      "Preview unavailable. Reopen the result to try again.",
    ),
  onError: (_error, retry, fail, attempts) => (attempts <= 2 ? retry() : fail()),
});
watch(
  settings.provider,
  (provider) => {
    if (provider === "openai") void import("openai").catch(() => {});
    else if (provider === "anthropic") void import("@anthropic-ai/sdk").catch(() => {});
  },
  { immediate: true },
);
const agent = shallowRef<ReturnType<typeof borrowWorkspaceAgent>>();
const tick = ref(0);
/** The game that the unsent message belongs to. */
let draftProject = engine.getBootedGame()?.projectId;
const draft = takeDraft(draftProject);
const { input, readOnly, taskContext, formatReply, contexts } = draft;
const composer = useTemplateRef("composer");
const comparison = useTemplateRef("comparison");
let consumedFocusRequest: typeof props.focusRequest;
watch(
  [() => props.focusRequest, agent, composer],
  async ([request, ready, element]) => {
    if (!request || request === consumedFocusRequest || !ready || !element) return;
    consumedFocusRequest = request;
    // The parent drawer's v-show update finishes after this child's post watcher.
    await nextTick();
    if (request !== props.focusRequest) return;
    const origin = request.origin;
    const focused = document.activeElement;
    // Hiding or disabling the opener can return browser focus to the body.
    const openerUnavailable =
      origin &&
      (!origin.isConnected ||
        origin.matches(":disabled") ||
        !origin.getClientRects().length ||
        getComputedStyle(origin).visibility !== "visible");
    if (
      !element.disabled &&
      element.getClientRects().length &&
      (focused === origin || (focused === document.body && openerUnavailable)) &&
      !document.querySelector("dialog[open]")
    )
      element.focus();
  },
  { flush: "post" },
);
watch(
  editor.agentPrefill,
  async (prefill) => {
    if (!prefill) return;
    input.value = prefill.text;
    readOnly.value = prefill.readOnly;
    taskContext.value = prefill.context ?? "";
    formatReply.value = prefill.formatReply;
    editor.agentPrefill.value = null;
    await nextTick();
    composer.value?.focus();
  },
  { immediate: true },
);
const error = ref("");
/** The buttons that can help with a request that failed. */
const errorOffers = shallowRef<PauseActions>();
const chatList = ref(false);
const settingsOpen = ref(false);
const addContext = ref(false);
const pendingContext = ref("");
function appendSelectedContext(): void {
  const value = pendingContext.value;
  pendingContext.value = "";
  addContext.value = false;
  if (value && !contexts.value.includes(value)) contexts.value.push(value);
}
const selected = computed(() => review.value?.changes().map((change) => change.key) ?? []);
const SIDE_NAMES = ["My version", "The Agent's version"] as const;
const VERSIONS = SIDE_NAMES.map((name) => ({ value: name, label: name }));
/** The creator's picks for parts that both changed, each by the two versions that it was made between. */
const picks = ref<Record<string, string>>({});
function versionsOf(key: string): string {
  const { base, documents } = review.value!.proposal;
  return JSON.stringify([review.value!.messageId, key, base.documents()[key], documents()[key]]);
}
/** Apply waits for all of them. */
const undecided = computed(() => review.value?.both.some((key) => !picks.value[versionsOf(key)]));
const resultMessageId = ref<string>();
const resultResource = ref<string>();
const resultMessage = computed(() =>
  current.value?.messages.find((it) => it.id === resultMessageId.value && it.result),
);
const resultProfile = computed(() => {
  const message = resultMessage.value;
  const captured = message?.result?.kind === "resources" ? message.result.profileId : undefined;
  const request = current.value?.messages.find(
    (entry) => entry.request?.id === message?.taskId,
  )?.request;
  return PROFILES[captured ?? request?.profileId ?? profile.value.id]!;
});
/** The review that waits, while the preview shows it. */
const resultPending = computed(() =>
  review.value?.messageId === resultMessageId.value ? review.value : undefined,
);
const inspection = computed(() =>
  resultMessage.value?.result?.kind === "resources" ? resultMessage.value.result : undefined,
);
const resultReview = computed(() => {
  void tick.value;
  return resultMessageId.value ? agent.value?.reviewFor(resultMessageId.value) : undefined;
});
const resultReviewReply = computed(() => {
  const message = resultMessage.value;
  const proposal = resultReview.value;
  if (!message || !proposal) return "";
  const reply = withoutReport(message.text, message.testReport);
  return [reply, `AI: ${reply}`].includes(proposal.label) ? "" : wholeSentence(message, reply);
});
/** The words of a message, with the request behind it no longer cut short. */
function wholeSentence({ taskId }: { taskId?: string }, text: string): string {
  const asked = current.value?.messages.find((entry) => entry.request?.id === taskId);
  return withWholeSentence(text, asked?.text);
}
function openResult(message: AgentChat["messages"][number], resource?: string): void {
  resultMessageId.value = message.id;
  resultResource.value = resource;
}
/** Apply of a change that holds a choice opens it, and the keyboard goes there. */
async function choose() {
  resultMessageId.value = review.value?.messageId;
  await nextTick();
  comparison.value?.querySelector<HTMLElement>("[role=radio]")?.focus();
}
/** A pending review compares the tests as Apply would commit them now, against the creator's current ones. */
const liveTests = computed(() => {
  void tick.value;
  const live = review.value;
  if (!live || live.messageId !== resultMessageId.value) return undefined;
  try {
    return live.tests();
  } catch {
    return undefined;
  }
});
const resultDocuments = computed(() => {
  const stored = resultReview.value;
  const inspected = inspection.value;
  const live = liveTests.value;
  const withTests = (
    documents: Readonly<Record<string, ProjectContent>>,
    tests: ProjectContent | null | undefined,
  ): Readonly<Record<string, ProjectContent>> => {
    if (live === undefined) return documents;
    const { tests: _stored, ...rest } = documents;
    return tests === null || tests === undefined ? rest : { ...rest, tests };
  };
  return {
    before: stored ? withTests(readProjectWorkspace(stored.base), live?.before) : {},
    after: stored
      ? withTests(readProjectWorkspace(stored.candidate), live?.after)
      : inspected?.snapshot
        ? readProjectWorkspace(inspected.snapshot)
        : Object.fromEntries(
            inspected?.resources.map((key) => [
              key,
              capturedResourceDocuments(inspected, key)[key]!,
            ]) ?? [],
          ),
  };
});
const isolatedResultImages = computed(() => {
  const { before, after } = resultDocuments.value;
  const images: Record<
    string,
    {
      before: ReturnType<typeof compileCapturedResource>;
      after: ReturnType<typeof compileCapturedResource>;
    }
  > = {};
  if (!resultImages.value)
    for (const key of inspection.value?.resources ?? Object.keys(after))
      images[key] = {
        before: compileCapturedResource(before, key, resultProfile.value),
        after: compileCapturedResource(
          inspection.value ? capturedResourceDocuments(inspection.value, key) : after,
          key,
          resultProfile.value,
        ),
      };
  return images;
});
const resultImages = computed(() => {
  const stored = resultReview.value;
  const inspected = inspection.value;
  if (
    (!stored && !inspected?.snapshot && !inspected?.resourceSnapshots) ||
    inspected?.resourceSnapshots
  )
    return null;
  const session = props.session ?? engine.getProjectSession();
  const image = session?.capture().snapshot.lastAdmissibleBuild;
  const files = image ? Object.fromEntries(image.files()) : engine.getBootedGame()?.files;
  if (!files) return null;
  const beforeDocuments = stored ? readProjectWorkspace(stored.base) : {};
  const afterDocuments = readProjectWorkspace(stored ? stored.candidate : inspected!.snapshot!);
  try {
    const beforeImageDocuments = stored
      ? readProjectWorkspace(stored.baseImage ?? stored.base)
      : afterDocuments;
    const selectedProfile = resultProfile.value;
    return {
      beforeDocuments,
      afterDocuments,
      before: openContainer(
        compileProjectDocuments({
          files,
          profileId: selectedProfile.id,
          documents: beforeImageDocuments,
        }).files(),
        { profile: selectedProfile },
      ),
      after: openContainer(
        compileProjectDocuments({
          files,
          profileId: selectedProfile.id,
          documents: afterDocuments,
        }).files(),
        { profile: selectedProfile },
      ),
    };
  } catch {
    return null;
  }
});
const resultChanges = computed(() => {
  const stored = resultReview.value;
  if (stored) {
    const live = liveTests.value;
    return diffProjectDocuments(
      readProjectWorkspace(stored.base),
      readProjectWorkspace(stored.candidate),
    ).map((change) =>
      change.key === "tests" && live ? { key: "tests", content: live.after } : change,
    );
  }
  const inspected = inspection.value;
  if (!inspected) return [];
  return inspected.resources.map((key) => ({
    key,
    content: capturedResourceDocuments(inspected, key)[key] ?? null,
  }));
});
const resultEarlier = computed(() => {
  void tick.value;
  void engine.state.patchTick;
  const message = resultMessage.value;
  if (inspection.value?.snapshot || inspection.value?.resourceSnapshots) {
    const session = props.session ?? engine.getProjectSession();
    const currentDocuments = session?.capture().snapshot.documents() ?? {};
    const files =
      session?.capture().snapshot.lastAdmissibleBuild?.files() ??
      new Map(Object.entries(engine.getBootedGame()?.files ?? {}));
    const currentImage = openContainer(files, { profile: resultProfile.value });
    const result = inspection.value;
    return result.resources.some((resource) => {
      const capturedDocuments = capturedResourceDocuments(result, resource);
      return Object.entries(capturedDocuments).some(([key, content]) => {
        if (key === "images")
          return (
            (resource === "images" || resource.startsWith("picture:")) &&
            !sameProjectContent(
              resourceRenderingDependencies(capturedDocuments, resource)["images"] ?? content,
              resourceRenderingDependencies(currentDocuments, resource)["images"] ??
                currentDocuments["images"],
            )
          );
        if (typeof content === "string" && currentDocuments[key] !== undefined)
          return !sameProjectContent(content, currentDocuments[key]);
        const [kind, number] = key.split(":");
        if (kind === "logic" || kind === "picture" || kind === "view" || kind === "sound") {
          const captured =
            content instanceof Uint8Array
              ? content
              : (resultImages.value?.after ?? isolatedResultImages.value[key]?.after)?.getResource(
                  kind,
                  Number(number),
                );
          return (
            captured !== undefined &&
            !sameProjectContent(captured, currentImage.getResource(kind, Number(number)))
          );
        }
        if (key === "words" || key === "inventory")
          return !sameProjectContent(
            content instanceof Uint8Array
              ? content
              : resultImages.value?.after.files.get(key === "words" ? "WORDS.TOK" : "OBJECT"),
            currentImage.files.get(key === "words" ? "WORDS.TOK" : "OBJECT"),
          );
        if (
          key === "tests" &&
          content instanceof Uint8Array &&
          typeof currentDocuments[key] === "string"
        )
          return !sameProjectContent(content, new TextEncoder().encode(currentDocuments[key]));
        return (
          currentDocuments[key] !== undefined && !sameProjectContent(content, currentDocuments[key])
        );
      });
    });
  }
  const documentId =
    message?.result?.kind === "changes" && message.result.status === "pending"
      ? resultReview.value?.baseDocumentId
      : message?.result && "documentId" in message.result
        ? message.result.documentId
        : undefined;
  return (
    documentId !== undefined &&
    documentId !== (props.session ?? engine.getProjectSession())?.capture().snapshot.documentId
  );
});
async function openResource(
  message: AgentChat["messages"][number],
  resource: string,
  currentVersion = false,
  location?: { loop: number; cel: number },
): Promise<void> {
  const session = props.session ?? engine.getProjectSession();
  const projectId = engine.getBootedGame()?.projectId;
  if (!session || !projectId) return;
  if (
    !currentVersion &&
    message.result?.kind === "resources" &&
    (message.result.snapshot || message.result.resourceSnapshots)
  ) {
    openResult(message, resource);
    return;
  }
  const documentId =
    !currentVersion && message.result && "documentId" in message.result
      ? message.result.documentId
      : session.capture().snapshot.documentId;
  const target = {
    projectId,
    documentId,
    messageId: message.id,
    ...(message.taskId ? { taskId: message.taskId } : {}),
    resource,
    ...location,
  };
  const resolved = resolveAgentTarget(target, {
    projectId,
    documentId: session.capture().snapshot.documentId,
  });
  if (resolved.kind === "earlier") {
    openResult(message, resource);
    return;
  }
  const owner = agent.value;
  const openedResult = resultMessageId.value;
  await action(async () => {
    await editor.openAgentTarget(target);
    if (
      retired ||
      agent.value !== owner ||
      (props.session ?? engine.getProjectSession()) !== session
    )
      throw new Error("The game changed. Reopen the result to navigate.");
    shell.setMode("create");
    if (resultMessageId.value === openedResult) resultMessageId.value = undefined;
    if (window.matchMedia("(max-width: 600px)").matches) close();
  });
}
let off: (() => void) | undefined;
let retired = false;
let attaching = false;
let attachedSession: ProjectSession | null | undefined;
let attachedGame: ReturnType<typeof engine.getBootedGame>;
let previousChat: string | undefined;
async function attach() {
  if (props.session === undefined && engine.state.phase !== "running") return;
  const session = props.session ?? engine.getProjectSession();
  const openedGame = engine.getBootedGame();
  const openedTransition = engine.state.conversationTransitioning;
  const attachingDraft = input.value;
  if (retired || attaching || agent.value || (props.session === null && !session)) return;
  attaching = true;
  off?.();
  try {
    const attached = props.session
      ? borrowWorkspaceAgent({
          session: props.session,
          profileId: props.profileId ?? "2.936",
          config: settings.llmConfig,
          beforeApprove: async () => {
            await editor.flush.value?.();
          },
        })
      : await engine.getConversationAgent();
    const acquiredSession = props.session ?? engine.getProjectSession();
    const acquiredGame = engine.getBootedGame();
    try {
      await acquiredSession?.flush();
    } catch {
      // The owner retains the failed conversation save and its retry action.
    }
    if (
      !attached ||
      retired ||
      (props.session ?? engine.getProjectSession()) !== acquiredSession ||
      engine.getBootedGame() !== acquiredGame
    )
      return;
    agent.value = attached;
    if (
      previousChat !== undefined &&
      attached.current()?.id !== previousChat &&
      input.value === attachingDraft
    ) {
      input.value = "";
      contexts.value = [];
      resultMessageId.value = undefined;
    }
    attachedSession = acquiredSession;
    attachedGame = engine.getBootedGame();
    draftProject = attachedGame?.projectId;
    off = attached.subscribe(() => {
      tick.value++;
    });
    tick.value++;
  } catch (cause) {
    if (!retired) showFailure(cause);
  } finally {
    attaching = false;
    if (
      !retired &&
      !agent.value &&
      ((props.session ?? engine.getProjectSession()) !== session ||
        engine.getBootedGame() !== openedGame ||
        engine.state.conversationTransitioning !== openedTransition)
    )
      void attach();
  }
}
watch(
  () => [
    engine.state.phase,
    engine.state.patchTick,
    engine.state.conversationTransitioning,
    props.session,
    settings.aiConfigured.value,
  ],
  () => {
    const session = props.session ?? engine.getProjectSession();
    if (agent.value && (session !== attachedSession || engine.getBootedGame() !== attachedGame)) {
      previousChat = agent.value.current()?.id;
      off?.();
      agent.value = undefined;
    }
    if (!agent.value) attach();
  },
  { immediate: true },
);
settings.stopWithoutKey(
  () => agent.value?.task,
  () => agent.value?.stop(),
);
watch(
  () => editor.selected.value,
  (key) => {
    if (key && !contexts.value.includes(key)) contexts.value.push(key);
  },
  { immediate: true },
);
const task = computed(() => {
  void tick.value;
  return agent.value?.task ?? null;
});
const review = computed(() => {
  void tick.value;
  return autoApply.value && task.value?.status === "running" ? null : agent.value?.pending();
});
/** The message that says its change waits, unless the open review says so itself. */
const waitingMessageId = computed(() => {
  const id = review.value?.messageId;
  return id === resultMessageId.value ? undefined : id;
});
watch(review, (value, before) => {
  settings.changeWaits.value = !!value;
  // The same step on a later game leaves the panel as the creator has it.
  if (value && (!before || value.offered !== before.offered)) {
    resultMessageId.value = value.messageId;
    resultResource.value = undefined;
  }
});
const current = computed(() => {
  void tick.value;
  return agent.value?.current();
});
/** Older versions stored what the app said to the model while it built a game. */
const visibleMessages = computed(() =>
  current.value?.messages.flatMap((message) => {
    const text =
      message.role === "user" ? personWords(message.text) : wholeSentence(message, message.text);
    return text === message.text ? [message] : text ? [{ ...message, text }] : [];
  }),
);
const feed = useTemplateRef("feed");
const { following, readPosition, jumpToLatest, followLatest } = useReadingPosition(feed);
const feedContent = useTemplateRef("feedContent");
watch(
  feedContent,
  (element) => {
    if (!element) return;
    const observer = new ResizeObserver(followLatest);
    observer.observe(element);
    onWatcherCleanup(() => observer.disconnect());
  },
  { flush: "post" },
);

watch([() => current.value?.messages, review], followLatest, { deep: true, flush: "post" });
watch(
  () => current.value?.id,
  () => jumpToLatest(),
  { flush: "post" },
);
const chats = computed(() => {
  void tick.value;
  return agent.value?.chats() ?? [];
});
const busy = computed(() => {
  void tick.value;
  return agent.value?.busy ?? false;
});
const recoveryError = computed(
  () =>
    engine.state.projectRemoved ||
    (engine.state.staleTab ? STALE_SAVE_MESSAGE : engine.state.powerUp.error),
);
const canSend = computed(() => {
  void tick.value;
  return (
    !!agent.value &&
    !engine.state.conversationTransitioning &&
    (!busy.value || (agent.value.canSteer && !readOnly.value && !formatReply.value))
  );
});
const progress = computed(() => {
  void tick.value;
  return agent.value?.progress ?? [];
});
watch(
  () => task.value?.status === "running",
  (running) => (settings.chatRunning.value = running),
);
const unanswered = computed(() => {
  void tick.value;
  return agent.value?.unanswered;
});
const taskControlsVisible = computed(
  () =>
    !!task.value &&
    (busy.value || task.value.status === "paused" || !!error.value || !!agent.value?.error),
);
const taskRequestId = computed(() => {
  void tick.value;
  return (
    agent.value?.activeRequest?.id ??
    current.value?.messages.findLast((message) => message.request)?.request?.id
  );
});
const roomName = computed(() => {
  if (engine.state.phase !== "running") return null;
  const room = engine.roomMap.currentRoom.value ?? 0;
  return numberedLabel("room", room, labels.value);
});
/** Requests that fit the open game, for a chat that has nothing in it yet. */
const examples = computed(() => {
  if (!agent.value || !settings.aiConfigured.value || busy.value || task.value) return [];
  if (visibleMessages.value?.length) return [];
  const room = roomName.value;
  const offered = !room
    ? [
        "Build the first room: a beach with a lighthouse.",
        "Draw a hero with a red hat.",
        "Plan a small mystery in three rooms.",
      ]
    : creating.value && !editor.readOnly.value
      ? [
          `Make it night in ${room}.`,
          `Add a key to ${room} that the player can pick up.`,
          "Give the hero a red hat.",
        ]
      : [`What can I do in ${room}?`, "Where can I go from here?", "Give me a small hint."];
  // An example takes the place of another one, and never of the creator's own words.
  return !input.value.trim() || offered.includes(input.value) ? offered : [];
});
function useExample(example: string): void {
  input.value = example;
  composer.value?.focus();
}
/** The selection the agent is looking at; × dismisses it until it changes. */
const dismissedChip = ref<string>();
const chip = computed(() => {
  const context = editor.agentContext.value;
  return context && context.label !== dismissedChip.value ? context : null;
});
/** On the map the creator looks at the selected room. */
function contextPart(key: string): string {
  return key === "map" ? `room:${engine.roomMap.selected.value ?? 0}` : key;
}
function contextName(key: string): string {
  return documentLabel(contextPart(key), labels.value);
}
const runningProfile = computed(
  () =>
    props.profileId ??
    (engine.state.phase === "running" ? engine.roomMap.resources.value.profile?.id : undefined) ??
    "2.936",
);
const profile = computed(() => PROFILES[runningProfile.value]!);
/** Parts of the waiting task that somebody changed since; its result then waits for a review. */
const changedParts = computed(() => {
  void tick.value;
  const names = (agent.value?.changedParts ?? []).map((key) => documentLabel(key, labels.value));
  return names.length
    ? `${new Intl.ListFormat("en").format(names)} changed since this task started. The result will wait for your review.`
    : "";
});
/**
 * The player sees the plain sentence; the provider's own text goes to Activity. A task that
 * waits says why on its own card, so nothing is repeated here.
 */
function showFailure(cause: unknown) {
  if (cause instanceof AgentCancelledError) return; // Discard has its own notice.
  const pickFirst = cause instanceof PickFirst;
  if (pickFirst) void choose();
  const waiting = agent.value?.task?.status === "paused" && !openElsewhere() && !pickFirst;
  error.value = waiting ? "" : cause instanceof Error ? cause.message : String(cause);
  errorOffers.value =
    cause instanceof ProviderRequestError
      ? pauseActions(cause.kind)
      : cause instanceof LlmRefusalError
        ? pauseActions("refused")
        : undefined;
  if (waiting || cause instanceof ProviderRequestError)
    engine.logAgent("error", providerFailureDetail(cause));
}
/** Another tab that opened the game has its chats and tasks too. */
const openElsewhere = () => (props.session ?? engine.getProjectSession())?.closed === true;
async function action(work: () => unknown) {
  error.value = "";
  errorOffers.value = undefined;
  try {
    await work();
    tick.value++;
  } catch (cause) {
    showFailure(cause);
  }
}
function assertOpen(): void {
  if (!openElsewhere()) return;
  // The blank stage has no Take back.
  throw new Error(
    props.session
      ? "This game is open in another tab. Open it here again to continue."
      : PROJECT_GIVEN_UP,
  );
}
/** Save the edits in progress and hand the Agent the game as it runs now. */
async function openTurn(
  referenceIds: readonly string[] = [],
  profileId = runningProfile.value,
): Promise<AgentTurnContext> {
  assertOpen();
  agent.value?.requirePick();
  const owner = agent.value;
  const session = props.session ?? engine.getProjectSession();
  const game = engine.getBootedGame();
  const assertSame = () => {
    if (
      retired ||
      agent.value !== owner ||
      (props.session ?? engine.getProjectSession()) !== session ||
      engine.getBootedGame() !== game
    )
      throw new Error("The game changed. Send the request again.");
  };
  await editor.flush.value?.();
  assertSame();
  const runtime = await engine.getAgentRuntime();
  assertSame();
  return {
    profileId,
    runtime: () => ({
      ...runtime,
      referenceArt: async () => runtime.referenceArt?.(referenceIds),
    }),
  };
}
/** A paused task waits in its chat, so the panel can open another one or change this one. */
async function withoutTask(work: (owner: NonNullable<typeof agent.value>) => unknown) {
  const owner = agent.value;
  if (!owner) return;
  await owner.setAside();
  if (agent.value === owner) await work(owner);
}
async function send() {
  if (!input.value.trim() || !canSend.value || !agent.value) return;
  const request = input.value;
  const owner = agent.value;
  const session = props.session ?? engine.getProjectSession();
  if (busy.value) {
    try {
      await owner.steer(request);
      if (input.value === request) input.value = "";
    } catch (cause) {
      showFailure(cause);
    }
    return;
  }
  const mode = creating.value ? "create" : "play";
  const sentReferenceIds = pendingReferences
    .filter((reference) => reference.project === engine.getBootedGame()?.projectId)
    .map((reference) => reference.id);
  const inspect = readOnly.value;
  const scoped = taskContext.value;
  const replyFormatter = formatReply.value;
  const submittedProfile = runningProfile.value;
  const context = [
    scoped,
    ...(engine.state.phase === "running"
      ? [`Current room ${engine.roomMap.currentRoom.value ?? 0}`]
      : []),
    ...contexts.value.map(contextPart),
    ...(chip.value ? [`Selection: ${chip.value.label}\n${chip.value.text}`] : []),
    ...(contexts.value.includes("Current problems")
      ? (session
          ?.capture()
          .diagnostics.map((entry) => `${entry.document ?? "Project"}: ${entry.message}`) ?? [])
      : []),
  ].join("\n");
  await action(async () => {
    const turnContext = await openTurn(sentReferenceIds, submittedProfile);
    // A message that joins a waiting task leaves new art attached for the next request.
    const joins = owner.task?.status === "paused" && !inspect && !replyFormatter;
    if (input.value === request) {
      input.value = "";
      if (formatReply.value === replyFormatter) formatReply.value = undefined;
      if (taskContext.value === scoped) taskContext.value = "";
      if (readOnly.value === inspect) readOnly.value = false;
    }
    try {
      await owner.submit({
        instruction: request,
        context,
        mode,
        readOnly: inspect,
        ...(replyFormatter ? { formatReply: replyFormatter } : {}),
        ...turnContext,
      });
    } catch (cause) {
      // A waiting task keeps the art it was sent with.
      if (owner.task?.status === "paused" && !joins)
        for (const id of sentReferenceIds) removePendingReference(id);
      throw cause;
    }
    if (!joins) for (const id of sentReferenceIds) removePendingReference(id);
  });
}
function currentReviewOwner(): ReviewOwner | undefined {
  const owner = agent.value;
  if (!owner || retired) return undefined;
  return captureReviewOwner(
    owner,
    props.session ?? engine.getProjectSession(),
    engine.getBootedGame(),
    creating.value && !editor.readOnly.value,
  );
}
const reviewActionsVisible = computed(
  () =>
    Boolean(review.value) &&
    (!resultMessageId.value || review.value?.messageId === resultMessage.value?.id),
);
const canManualApprove = computed(
  () =>
    creating.value &&
    !editor.readOnly.value &&
    !busy.value &&
    reviewActionsVisible.value &&
    selected.value.length > 0 &&
    !undecided.value &&
    !review.value?.problem,
);
/** Parts whose unsaved edits clash with the pending review, once Apply was asked for. */
const reviewClash = computed(() => {
  void tick.value;
  return agent.value?.clash();
});
const clashNames = computed(() =>
  (reviewClash.value?.keys ?? []).map((key) => documentLabel(key, labels.value)),
);
function cancelClash(): void {
  agent.value?.dismissClash();
  tick.value++;
}
/** `chooseAfterwards` is the creator's answer to the clash question. */
async function approve(chooseAfterwards = false) {
  if (!canManualApprove.value) return;
  const captured = currentReviewOwner();
  if (!captured?.writable || !captured.review) return;
  const keys = selected.value.filter((key) => picks.value[versionsOf(key)] !== SIDE_NAMES[0]);
  if (!keys.length) return reject();
  // Apply carries the Tests comparison on screen at the click. The chat banner
  // and a preview of another resource show none, so they carry none.
  const pending = agent.value?.pending();
  const testsOnScreen =
    pending?.messageId === resultMessageId.value &&
    (resultResource.value === undefined || resultResource.value === "tests");
  const shownTests = testsOnScreen ? liveTests.value?.touched : undefined;
  await action(async () => {
    try {
      await approveCapturedReview(
        captured,
        currentReviewOwner,
        async () => {
          await editor.flush.value?.();
        },
        shownTests,
        chooseAfterwards,
        keys,
      );
    } catch (cause) {
      // The refused comparison opens, so the next Apply carries what it shows.
      if (cause instanceof AgentTestReviewChanged && pending) {
        resultMessageId.value = pending.messageId;
        resultResource.value = undefined;
      }
      throw cause;
    }
    // A clash is asked about in the review that is on screen.
    if (agent.value === captured.owner && !agent.value.clash()) resultMessageId.value = undefined;
  });
}
async function reject() {
  if (!creating.value || editor.readOnly.value) return;
  await action(() => agent.value?.reject());
  resultMessageId.value = undefined;
}
function close() {
  engine.closePowerUp();
  emit("close");
  void nextTick().then(() => editor.returnFromAgent.value?.());
}
// However the Agent closes in Play (its ×, the bar's Resume, a finished map
// build), the game takes the keyboard back.
watch(
  () => (props.session !== undefined ? blankAgentOpen.value : engine.state.powerUp.open),
  (open, wasOpen) => {
    if (wasOpen && !open) {
      settingsOpen.value = false;
      chatList.value = false;
      if (!creating.value) void nextTick().then(() => bridge.focusGameInput());
    }
  },
);
function showRoom(room: number): void {
  const show = editor.showRoom.value;
  if (show) void action(() => show(room));
}
function useCommand(command: string): void {
  close();
  bridge.fillGameInput(command);
}
function newChat() {
  void action(() => withoutTask((owner) => owner.newChat()));
  chatList.value = false;
}
function toggleChatList(): void {
  chatList.value = !chatList.value;
  if (chatList.value) settingsOpen.value = false;
}
function toggleSettings(): void {
  settingsOpen.value = !settingsOpen.value;
  if (settingsOpen.value) chatList.value = false;
}
function runModEnter(): void {
  if (input.value.trim()) {
    void send();
    return;
  }
  if (canManualApprove.value) void approve();
  else void send();
}
// Esc belongs to the panel only while focus is inside it: the game, the
// editors and their popups keep their own Esc.
function onEscapeKey(event: KeyboardEvent) {
  if (document.querySelector("dialog[open]")) return;
  event.preventDefault();
  event.stopPropagation();
  if (resultMessageId.value) {
    resultMessageId.value = undefined;
    return;
  }
  if (settingsOpen.value) {
    settingsOpen.value = false;
    return;
  }
  if (chatList.value) {
    chatList.value = false;
    return;
  }
  close();
}
function keys(event: KeyboardEvent) {
  if (event.repeat || event.isComposing) return;
  if (event.key === "Escape") {
    onEscapeKey(event);
    return;
  }
  if (!(event.metaKey || event.ctrlKey)) return;
  if (event.key === "Enter") {
    event.preventDefault();
    event.stopPropagation();
    runModEnter();
  }
  if (event.key.toLowerCase() === "n") {
    event.preventDefault();
    event.stopPropagation();
    newChat();
  }
}
bridge.agentInputEl = () => composer.value;
const commands = useOptionalCommands();
const offApprove = commands?.register({
  id: "agent.approve",
  title: "Apply changes",
  keys: [{ key: "Mod+Enter", textInput: true }],
  when: (context) =>
    context.agentFocus === true &&
    !context.dialogOpen &&
    canManualApprove.value &&
    !input.value.trim(),
  run: () => {
    if (canManualApprove.value) void approve();
  },
});
const offSend = commands?.register({
  id: "agent.send",
  title: "Send message",
  keys: [{ key: "Mod+Enter", textInput: true }],
  when: (context) =>
    context.agentFocus === true &&
    !context.dialogOpen &&
    (!canManualApprove.value || Boolean(input.value.trim())),
  run: () => {
    void send();
  },
});
const offNewChat = commands?.register({
  id: "agent.newChat",
  title: "New chat",
  keys: [{ key: "Mod+N", textInput: true }],
  when: (context) => context.agentFocus === true && !context.dialogOpen,
  run: newChat,
});
onBeforeUnmount(() => {
  retired = true;
  settings.chatRunning.value = settings.changeWaits.value = false;
  keepDraft(draftProject, draft);
  off?.();
  offApprove?.();
  offSend?.();
  offNewChat?.();
});
</script>
<template>
  <section
    class="agent-panel"
    data-testid="workspace-agent-panel"
    aria-label="Agent"
    @keydown="keys"
  >
    <header class="agent-panel__header">
      <h2
        :title="
          creating
            ? 'Ask questions or describe changes to your game.'
            : 'Ask questions or get hints about this game.'
        "
      >
        Agent
      </h2>
      <button
        type="button"
        class="agent-panel__status"
        data-testid="agent-header-status"
        :title="settings.aiModelLabel.value"
        @click="toggleSettings"
      >
        <span class="agent-panel__status-model">{{ settings.aiModelLabel.value }}</span>
      </button>
      <UiIconButton
        icon="history"
        label="Chats"
        size="sm"
        :aria-expanded="chatList"
        @click="toggleChatList"
      /><UiIconButton
        icon="settings"
        label="Agent settings"
        size="sm"
        :aria-expanded="settingsOpen"
        @click="toggleSettings"
      />
      <UiIconButton
        icon="x"
        label="Close"
        shortcut="Esc"
        size="sm"
        data-testid="agent-panel-close"
        @click="close"
      />
    </header>
    <div v-if="settingsOpen" class="agent-panel__mode">
      <UiSwitch
        v-if="creating"
        :model-value="autoApply"
        size="sm"
        data-testid="agent-auto-approve"
        @update:model-value="setAutoApply"
      >
        {{ VOCABULARY.autoApprove.label }}<small>{{ VOCABULARY.autoApprove.help }}</small>
      </UiSwitch>
      <button
        @click="settings.openAiSettings($event, 'agent')"
        class="agent-panel__model"
        :title="settings.aiModelLabel.value"
      >
        {{ settings.aiModelLabel.value }}
      </button>
      <UiButton
        v-if="creating && engine.state.phase === 'running'"
        size="sm"
        variant="ghost"
        data-testid="btn-record-test"
        :disabled="busy || engine.state.recording.active || engine.state.recording.starting"
        title="Record a playtest"
        @click="
          close();
          bridge.startPlaytest();
        "
        >Playtest</UiButton
      >
      <a
        :href="task?.usageUrl ?? providerUsageUrl(current?.provider)"
        target="_blank"
        rel="noopener"
        >Provider usage</a
      >
    </div>
    <nav v-if="chatList" class="agent-panel__chats" aria-label="Chats">
      <UiButton size="sm" variant="secondary" block :disabled="busy" @click="newChat"
        >New chat</UiButton
      >
      <div
        v-for="chat in chats"
        :key="chat.id"
        class="agent-panel__chat-row"
        :class="{ 'agent-panel__chat-row--active': chat.id === current?.id }"
      >
        <button
          :disabled="busy"
          :aria-current="chat.id === current?.id ? 'true' : undefined"
          @click="
            action(() => withoutTask((owner) => owner.resume(chat.id)));
            chatList = false;
          "
        >
          {{ chat.title === "New chat" ? "Untitled chat" : chat.title
          }}<span v-if="agent?.waitingChats.has(chat.id)"> · Paused</span
          ><span v-if="chat.background"> · Background</span
          ><span v-if="chat.archived"> · Archived</span></button
        ><UiIconButton
          icon="x"
          size="sm"
          :disabled="busy"
          :label="`Delete ${chat.title}`"
          @click="
            action(() => {
              assertOpen();
              return withoutTask((owner) => owner.deleteChat(chat.id));
            })
          "
        />
      </div>
    </nav>
    <AgentReviewActions
      v-if="review && !resultMessageId"
      :creating
      :disabled="editor.readOnly.value || busy || !selected.length"
      :stale="!!review.problem"
      :show-shortcut="canManualApprove && !input.trim()"
      :clash="clashNames"
      :held-back="reviewClash?.automatic ?? false"
      @apply="undecided ? choose() : approve()"
      @apply-and-choose="approve(true)"
      @cancel="cancelClash"
      @reject="reject"
      @create="shell.setMode('create')"
    />
    <section v-if="examples.length" class="agent-panel__examples" data-testid="agent-examples">
      <h3>Try one of these</h3>
      <button v-for="example in examples" :key="example" type="button" @click="useExample(example)">
        {{ example }}
      </button>
    </section>
    <div
      ref="feed"
      class="agent-panel__feed"
      data-testid="agent-conversation"
      role="log"
      aria-label="Conversation"
      aria-live="polite"
      @scroll.passive="readPosition"
    >
      <div ref="feedContent" class="agent-panel__messages">
        <article
          v-for="message in visibleMessages"
          :key="message.id"
          class="agent-panel__message"
          :class="{ 'agent-panel__message--user': message.role === 'user' }"
        >
          <strong class="agent-panel__role">{{ message.role === "user" ? "You" : "Agent" }}</strong>
          <AgentReply v-if="message.role === 'assistant'" :text="message.text" />
          <!-- The outline that Create with AI sends reads as it did in the form. -->
          <AdventureOutline v-else-if="message.text.startsWith('# ')" :source="message.text" />
          <p v-else>{{ message.text }}</p>
          <p v-if="message.delivery" class="agent-panel__receipt" data-testid="agent-delivery">
            {{
              message.delivery === "queued"
                ? (busy || task?.status === "paused") && message.taskId === taskRequestId
                  ? "Waiting for a response"
                  : "Delivery unconfirmed"
                : message.delivery === "received"
                  ? "Received"
                  : "Not sent"
            }}
          </p>
          <details v-if="message.context" class="agent-panel__task-context">
            <summary>Request details</summary>
            <pre>{{ message.context }}</pre>
          </details>
          <div v-if="message.id === unanswered" class="agent-panel__checkpoints">
            <UiButton
              size="sm"
              variant="secondary"
              data-testid="agent-ask-again"
              @click="action(async () => agent?.askAgain(await openTurn()))"
              >Ask again</UiButton
            >
          </div>
          <div
            v-if="
              agent?.reviewOutcome(message.id) ||
              message.id === waitingMessageId ||
              (message.spend &&
                (!taskControlsVisible || !message.taskId || message.taskId !== taskRequestId))
            "
            class="agent-panel__meta"
          >
            <UiChip
              v-if="agent?.reviewOutcome(message.id)"
              :tone="
                message.commit && agent.reviewOutcome(message.id) !== 'Undone' ? 'ok' : 'neutral'
              "
              data-testid="agent-review-outcome"
              >{{ agent.reviewOutcome(message.id) }}</UiChip
            >
            <UiChip
              v-else-if="message.id === waitingMessageId"
              tone="warn"
              data-testid="agent-review-waiting"
              >Not applied yet</UiChip
            >
            <span
              v-if="
                message.spend &&
                (!taskControlsVisible || !message.taskId || message.taskId !== taskRequestId)
              "
              class="agent-panel__spend"
              data-testid="agent-spent"
              >{{ formatSpent(message.spend, "compact") }}</span
            >
          </div>
          <AgentResult
            v-if="message.result"
            :result="message.result"
            :show-rooms="creating && editor.showRoom.value !== undefined"
            @room="showRoom"
            @command="useCommand"
            @resource="openResult(message, $event)"
            @review="openResult(message)"
          />
          <div
            v-if="message.commit && message.beforeCommit !== message.commit && creating"
            class="agent-panel__checkpoints"
          >
            <UiButton
              v-if="agent?.reviewOutcome(message.id) !== 'Undone'"
              size="sm"
              variant="secondary"
              :disabled="busy || editor.readOnly.value"
              @click="action(() => agent?.undoMessage(message.id))"
              >Undo this</UiButton
            >
            <UiButton
              v-else-if="agent.canRedo(message.id)"
              size="sm"
              variant="secondary"
              data-testid="agent-redo"
              :disabled="busy || editor.readOnly.value"
              @click="action(() => agent?.redoMessage(message.id))"
              >Redo</UiButton
            >
          </div>
        </article>
      </div>
    </div>
    <section
      v-if="resultMessage"
      ref="comparison"
      class="agent-panel__result"
      data-testid="agent-result-preview"
      aria-label="Agent result"
    >
      <header>
        <UiButton size="sm" variant="ghost" @click="resultMessageId = undefined"
          >Back to chat</UiButton
        >
        <UiChip v-if="resultEarlier" data-testid="agent-earlier-version">Earlier version</UiChip>
        <UiChip
          v-if="review?.messageId === resultMessage.id"
          tone="warn"
          data-testid="agent-review-waiting"
          >Not applied yet</UiChip
        >
        <AgentReviewActions
          v-if="review?.messageId === resultMessage.id"
          :creating
          :disabled="editor.readOnly.value || busy || !selected.length"
          :stale="undecided || !!review.problem"
          :show-shortcut="canManualApprove && !input.trim()"
          :clash="clashNames"
          :held-back="reviewClash?.automatic ?? false"
          @apply="approve()"
          @apply-and-choose="approve(true)"
          @cancel="cancelClash"
          @reject="reject"
          @create="shell.setMode('create')"
        />
      </header>
      <div class="agent-panel__result-content">
        <h3>{{ resultReview ? wholeSentence(resultMessage, resultReview.label) : "Result" }}</h3>
        <AgentReply
          v-if="resultMessage.testReport"
          :text="resultMessage.testReport"
          data-testid="agent-review-tests"
        />
        <AgentReply v-if="resultReviewReply" :text="resultReviewReply" />
        <p v-if="resultPending?.problem" role="alert" data-testid="agent-conflict">
          {{ resultPending.problem }}
        </p>
        <div
          v-if="resultReview || inspection?.snapshot || inspection?.resourceSnapshots"
          class="agent-panel__review"
          :data-testid="resultReview ? 'agent-review' : 'agent-resource-preview'"
        >
          <article
            v-for="change in resultChanges.filter(
              (change) => !resultResource || change.key === resultResource,
            )"
            :key="change.key"
            class="agent-panel__resource"
          >
            <header>
              <h4>{{ documentLabel(change.key, labels) }}</h4>
              <UiIconButton
                v-if="change.content !== null && (props.session || engine.getProjectSession())"
                icon="folder-open"
                size="sm"
                :label="`Open ${documentLabel(change.key, labels)}`"
                @click="openResource(resultMessage, change.key, true)"
              />
            </header>
            <template v-if="resultPending?.both.includes(change.key)">
              <p>You and the Agent both changed this. Which version do you want?</p>
              <UiSegmented
                v-model="picks[versionsOf(change.key)]!"
                size="sm"
                block
                :label="`Version of ${documentLabel(change.key, labels)}`"
                :options="VERSIONS"
              />
            </template>
            <Suspense>
              <AgentResourceReview
                v-bind="resultPending?.both.includes(change.key) ? { sideNames: SIDE_NAMES } : {}"
                :document-key="change.key"
                :before="resultDocuments.before[change.key]"
                :before-documents="resultDocuments.before"
                :after-documents="
                  inspection
                    ? capturedResourceDocuments(inspection, change.key)
                    : resultDocuments.after
                "
                :after="change.content"
                :before-image="resultImages?.before ?? isolatedResultImages[change.key]?.before"
                :after-image="resultImages?.after ?? isolatedResultImages[change.key]?.after"
                :profile="resultProfile"
                :inspection="!!inspection"
                :navigation="!!(props.session || engine.getProjectSession())"
                @open="openResource(resultMessage, $event.resource, true, $event)"
              />
              <template #fallback
                ><p role="status" data-testid="agent-review-loading">
                  Preparing the preview…
                </p></template
              >
            </Suspense>
          </article>
        </div>
        <p v-else>Preview unavailable for this result.</p>
      </div>
    </section>
    <UiButton
      v-if="!following"
      size="sm"
      variant="ghost"
      class="agent-panel__jump"
      data-testid="agent-jump-latest"
      @click="jumpToLatest"
      >Jump to latest</UiButton
    >
    <p v-if="!settings.aiConfigured.value" class="agent-panel__intro agent-panel__setup">
      Connect your AI provider in Settings to start a task.
      <UiButton
        size="sm"
        variant="primary"
        data-testid="agent-open-ai-settings"
        @click="settings.openAiSettings($event, 'agent')"
        >Connect AI</UiButton
      >
    </p>
    <div v-if="error || agent?.error || recoveryError" class="agent-panel__error-box">
      <p class="agent-panel__error" data-testid="agent-error" role="alert">
        {{ recoveryError || error || agent?.error }}
      </p>
      <UiButton
        v-if="errorOffers?.settings"
        size="sm"
        variant="ghost"
        class="agent-panel__error-action"
        data-testid="agent-error-settings"
        @click="settings.openAiSettings($event, 'agent')"
        >AI settings</UiButton
      >
      <UiButton
        v-if="errorOffers?.activity"
        size="sm"
        variant="ghost"
        class="agent-panel__error-action"
        data-testid="agent-error-activity"
        @click="bridge.openDeveloperActivity()"
        >Open Developer activity</UiButton
      >
    </div>
    <p
      v-if="agent?.notice.length"
      class="agent-panel__notice"
      data-testid="agent-notice"
      role="status"
    >
      {{ agent.notice.join(" ") }}
    </p>
    <UiButton
      v-if="engine.state.staleTab || engine.state.powerUp.offerReload"
      data-testid="agent-reload"
      @click="engine.reloadFromStorage()"
      >Reload game</UiButton
    >
    <div v-if="agent?.chatSaveError" class="agent-panel__error" role="status">
      <p>{{ agent.chatSaveError }}</p>
      <details v-if="progress.at(-1)">
        <summary>Details</summary>
        <p>{{ progress.at(-1) }}</p>
      </details>
      <UiButton
        size="sm"
        :disabled="busy"
        data-testid="agent-retry-save"
        @click="action(() => agent?.retryChatSave())"
        >Retry save</UiButton
      >
    </div>
    <AgentTaskControls
      v-if="task && taskControlsVisible"
      :task="task"
      :notes="progress"
      :detail="changedParts"
      @stop="agent?.stop()"
      @resume="action(async () => agent?.continue(await openTurn()))"
      @discard="
        action(() => {
          assertOpen();
          return agent?.cancel();
        })
      "
      @settings="settings.openAiSettings($event, 'agent')"
      @activity="bridge.openDeveloperActivity()"
    />
    <form class="agent-panel__composer" @submit.prevent="send">
      <PendingReferences
        :busy
        :project="engine.getBootedGame()?.projectId"
        :room="engine.state.phase === 'running' ? (engine.roomMap.currentRoom.value ?? 0) : 0"
        :allow-attach="creating && !readOnly"
      />
      <div class="agent-panel__context">
        <span v-if="!creating || readOnly" data-testid="agent-read-only">Read only</span>
        <span v-if="roomName" data-testid="agent-current-room">{{ roomName }}</span><span
          v-if="chip"
          class="agent-panel__context-selection"
          data-testid="agent-context-chip"
          >{{ chip.label
          }}<button
            type="button"
            aria-label="Remove context"
            title="Remove context"
            @click="dismissedChip = chip.label"
          >
            <UiIcon name="x" :size="16" /></button></span
        ><button
          v-for="context in contexts"
          :key="context"
          type="button"
          @click="contexts = contexts.filter((entry) => entry !== context)"
        >
          {{ contextName(context) }} <UiIcon name="x" :size="16" /></button
        ><button type="button" @click="addContext = !addContext">+ Add context</button>
      </div>
      <UiSelect
        v-if="addContext"
        v-model="pendingContext"
        size="sm"
        block
        class="agent-panel__context-picker"
        aria-label="Add context"
        @change="appendSelectedContext"
      >
        <option value="">Choose a part</option>
        <option v-for="part in editor.parts.value" :key="part.id" :value="part.id">
          {{ part.title }}
        </option>
        <option value="Current problems">Current problems</option>
      </UiSelect>
      <textarea
        ref="composer"
        v-model="input"
        aria-label="Agent message"
        :placeholder="creating ? 'Ask or describe a change…' : 'Ask about this game…'"
        data-testid="agent-message"
        :rows="review ? 1 : 3"
        :disabled="!agent && !engine.state.conversationTransitioning"
      ></textarea>
      <div class="agent-panel__composer-footer">
        <UiButton
          type="submit"
          size="sm"
          variant="primary"
          :disabled="!canSend || !input.trim() || !settings.aiConfigured.value"
          data-testid="agent-send"
          >{{ busy ? "Send next step" : "Send" }}</UiButton><UiKbd
          v-if="!canManualApprove || Boolean(input.trim())"
          >{{ keyLabel("Mod+Enter") }}</UiKbd
        >
      </div>
    </form>
  </section>
</template>
