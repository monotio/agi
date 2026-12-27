/** The editable project session behind Create: drafts, overlays, validation and commits. */
import { compilePictureSource } from "../../../../src/picture/source.ts";
import { openContainer } from "../../../../src/container/container.ts";
import {
  readMusicDocument,
  readBindingsDocument,
  readWordsDocument,
} from "../../../../src/authoring/projectDocuments.ts";
import type { ProjectChange, ProjectContent } from "../../../../src/authoring/projectContent.ts";
import {
  StaleProposalError,
  type ProjectSnapshot,
} from "../../../../src/authoring/projectModel.ts";
import type { AuthoringState } from "../../../../src/authoring/authoringState.ts";
import { renameRoomTitle } from "../../../../src/authoring/world.ts";
import {
  prepareProjectEdit,
  type ProjectEditDiagnostic,
  type ProjectValidationPolicy,
} from "../../../../src/authoring/projectEdit.ts";
import type { ProjectHistoryState } from "../../../../src/authoring/projectHistoryData.ts";
import type { ProjectSession } from "../../project/projectSession.ts";
import { soundProjectChanges } from "../sound/soundEdits.ts";
import { parseWordsTok } from "../../../../src/logic/words.ts";
import { documentLabel } from "../../../../src/logic/numberedLabels.ts";
import { readInventoryObjects } from "../../../../src/authoring/inventory.ts";
import { movesObjects } from "./itemRoomOptions.ts";
import { derivedLogicSource } from "../logic/logicWorkspace.ts";
import { createWorkspacePending } from "./workspacePending.ts";
import { createWorkspaceHistorySummary } from "./workspaceHistorySummary.ts";
import type { BindingKind } from "../../../../src/agent/authoringState.ts";
import type { AgiProfile } from "../../../../src/runtime/profile.ts";
import {
  readWorldLaunches,
  type Launch,
  type WorldLaunches,
} from "../../../../src/authoring/launches.ts";
import {
  copyWorldLaunches,
  mergeWorldLaunches,
  rebaseWorldDraft,
} from "../../project/projectWorld.ts";
import type { EngineApi } from "../../engine/engineContext.ts";
import type { RuntimePauseLease } from "../../engine/runtimePauseLease.ts";
import type { createWorkspaceEditor } from "../../shell/workspaceEditor.ts";
import type { Palette } from "../../render/useGamePalette.ts";
import {
  computed,
  onScopeDispose,
  ref,
  shallowReactive,
  shallowRef,
  watch,
  type ComputedRef,
} from "vue";

/** Late-bound collaborators the session needs only after the workspace finishes composing. */
export interface WorkspaceSessionHooks {
  runSelectedLaunch?: (
    entry: { room: number; beginning: boolean; fromMyGame: boolean; state?: Launch } | undefined,
    current: () => boolean,
  ) => Promise<void>;
  breakpoints?: () => boolean;
  armRun?: (current: () => boolean) => Promise<void>;
  revealProblem?: (problem: ProjectEditDiagnostic) => void;
  showStep?: (direction: "undo" | "redo", before: Record<string, ProjectContent>) => void;
  debugStopped?: () => boolean;
}

interface WorkspaceConnection {
  readonly owner: ProjectSession;
  readonly pendingWorldEdits: Set<WorldEdit>;
  /** Undo and Redo pressed while an Update or another step ran, in the order pressed. */
  readonly waitingSteps: WaitingStep[];
  /** The running Update or step that the waiting steps follow. */
  stepHost: symbol | undefined;
  finishRenumber?: () => Promise<void>;
}

interface WaitingStep {
  readonly direction: "undo" | "redo";
  readonly done: () => void;
}

interface WorldEdit {
  readonly launches: WorldLaunches | undefined;
  readonly done: Promise<void>;
}

export function useWorkspaceSession(input: {
  engine: EngineApi;
  editor: ReturnType<typeof createWorkspaceEditor>;
  profile: () => AgiProfile;
  palette: ComputedRef<Palette>;
  updateHooks: WorkspaceSessionHooks;
}) {
  const { engine, editor, updateHooks } = input;
  const profile = computed(input.profile);
  const gamePalette = input.palette;
  const imagePanel = ref<string>();
  const imageGenerate = ref(false);
  const traceUnderlays = shallowRef<
    Record<string, { pixels: Uint8Array; opacity: number; behindArt: boolean } | null>
  >({});
  let imageRefresh = 0;
  const roomGeneration = ref(false);
  const snapshot = shallowRef<ProjectSnapshot>();
  const languageSnapshot = shallowRef<ProjectSnapshot>();
  let languageInputs: readonly (ProjectContent | undefined)[] = [];
  const languageBase = computed(() =>
    ["words", "inventory", "bindings"].map((key) => snapshot.value?.read(key)?.content),
  );

  const historyState = shallowRef<ProjectHistoryState>();
  const historySummary = createWorkspaceHistorySummary();
  const optimistic = shallowRef<Record<string, ProjectContent>>({});
  let offDrafts: (() => void) | undefined;
  let draftKeys = "";
  let draftError = "";
  const draftMembership = shallowRef<readonly string[]>([]);
  const deletedParts = shallowRef<readonly string[]>([]);
  const groupMetadata = shallowRef<{
    world: ProjectContent | undefined;
    bindings: ProjectContent | undefined;
  }>({ world: undefined, bindings: undefined });
  const editorEpoch = ref(0);
  const sessionRef = shallowRef<ProjectSession | null>(null);
  let session: ProjectSession | null = null;
  const connection = shallowRef<WorkspaceConnection>();
  const pendingLaunches = computed(
    () =>
      [...(getConnection()?.pendingWorldEdits ?? [])].findLast((edit) => edit.launches)?.launches,
  );
  /**
   * The project and its unsaved edits have loaded. Text typed sooner would start from the game's
   * own version and take the place of the unsaved one.
   */
  const sessionOpen = ref(false);
  const madeRoomArt: Record<string, string> = {};
  const coordinatedChanges = new Map<string, readonly ProjectChange[]>();
  const pendingNative: Record<string, { content: ProjectContent; bytes: Uint8Array }> = {};
  const nativeCache = new Map<string, Uint8Array>();
  const derivedText = new Map<
    string,
    {
      value: ProjectContent;
      version: number;
      wordsVersion: number;
      words: string | undefined;
      text: string;
    }
  >();
  let unsubscribe: (() => void) | undefined;
  let retired = false;
  const writeConflict = ref(false);
  /** Parts whose unsaved edit waits because the game changed the same part. */
  const waitingEdits = shallowRef<readonly string[]>([]);
  /** Text parts whose unsaved edit was combined with a change the game made. */
  const combinedEdits = shallowRef<readonly string[]>([]);
  /** Waiting parts for which the app only knows that the two versions differ. */
  const unknownEdits = shallowRef<readonly string[]>([]);
  /** Parts with another version of their edit that a closed tab left in this browser. */
  const closedTabEdits = shallowRef<readonly string[]>([]);
  /** Documents merged with the game's where the creator's version of an entry stayed. */
  const overlappingEdits = shallowRef<readonly string[]>([]);
  const editingPaused = computed(() => writeConflict.value || engine.state.otherTab);
  watch(
    editingPaused,
    (paused) => {
      editor.readOnly.value = paused;
    },
    { flush: "sync" },
  );

  function isMountedConnection(
    active: WorkspaceConnection | undefined,
  ): active is WorkspaceConnection {
    return (
      !retired &&
      active !== undefined &&
      active === connection.value &&
      engine.getProjectSession() === active.owner
    );
  }
  function ownsConnection(active: WorkspaceConnection | undefined): active is WorkspaceConnection {
    return isMountedConnection(active) && !active.owner.closed;
  }
  function hasMountedWriteConflict(active: WorkspaceConnection | undefined): boolean {
    return isMountedConnection(active) && active.owner.saveStatus().state === "conflict";
  }
  function getConnection(): WorkspaceConnection | undefined {
    return ownsConnection(connection.value) ? connection.value : undefined;
  }
  function requireConnection(
    active: WorkspaceConnection | undefined,
  ): asserts active is WorkspaceConnection {
    if (!ownsConnection(active))
      throw new Error("The game changed. Try again in the current game.");
  }
  async function runSelectedLaunch(
    active: WorkspaceConnection,
    entry: Parameters<NonNullable<WorkspaceSessionHooks["runSelectedLaunch"]>>[0],
  ): Promise<void> {
    requireConnection(active);
    if (editingPaused.value) return;
    if (!updateHooks.runSelectedLaunch)
      throw new Error("The room launcher is still opening. Try again.");
    await updateHooks.runSelectedLaunch(
      entry,
      () => ownsConnection(active) && !editingPaused.value,
    );
  }
  function refresh(): void {
    const ticket = ++imageRefresh;
    const owner = session;
    if (retired || !owner || engine.getProjectSession() !== owner) return;
    const active = connection.value;
    if (owner.closed) {
      busyActions.clear();
      hostingSteps.value = false;
      active?.pendingWorldEdits.clear();
    }
    const capture = owner.capture();
    roomGeneration.value = owner.allowMissingRooms;
    snapshot.value = capture.snapshot;
    if (owner.workingSnapshot().keys.includes("images")) {
      void import("../../../../src/creative/imageOperations.ts").then(({ imageTraceUnderlay }) => {
        if (ticket !== imageRefresh || !ownsConnection(active)) return;
        const documents = owner.workingSnapshot().documents();
        void import("../creative/tracePresentation.ts").then(({ presentTrace }) => {
          if (ticket !== imageRefresh || !ownsConnection(active)) return;
          traceUnderlays.value = Object.fromEntries(
            capture.snapshot.keys
              .filter((key) => key.startsWith("picture:"))
              .map((key) => [
                key,
                presentTrace(owner, key, imageTraceUnderlay(documents, key, gamePalette.value)),
              ]),
          );
        });
      });
    } else if (Object.keys(traceUnderlays.value).length) traceUnderlays.value = {};
    const draftStatus = owner.drafts().status();
    const savingWorld = !!active?.pendingWorldEdits.size;
    writeConflict.value = capture.save.state === "conflict" || draftStatus.conflict;
    editor.readOnly.value = editingPaused.value;
    editor.pendingChanges.value =
      savingWorld ||
      owner.pendingChanges ||
      editor.busy.value ||
      draftStatus.pending ||
      !!draftStatus.error;
    if (writeConflict.value) editor.error.value = "";
    historyState.value = capture.history;
    historySummary.update(capture.history);
    editor.pendingAdmission.value = capture.pendingAdmission;
    editor.save.value =
      capture.save.state === "saved"
        ? draftStatus.error
          ? "Could not save. Retry"
          : savingWorld
            ? "Saving…"
            : draftStatus.pending || draftStatus.busy
              ? "Draft saving…"
              : editor.changeCount.value
                ? "Draft saved"
                : "Saved"
        : capture.save.state === "pending" || capture.save.state === "saving"
          ? "Saving…"
          : capture.save.message;
    const navigation = historySummary.read(draftStatus);
    editor.canUndo.value = navigation.canUndo;
    editor.canRedo.value = navigation.canRedo;
  }
  function clearSessionCaches(): void {
    coordinatedChanges.clear();
    drawnLogic.clear();
    nativeCache.clear();
    derivedText.clear();
    for (const key of Object.keys(pendingNative)) delete pendingNative[key];
    for (const key of Object.keys(madeRoomArt)) delete madeRoomArt[key];
  }
  function attach(): void {
    const next = engine.getProjectSession();
    if (next !== session) {
      unsubscribe?.();
      unsubscribe = undefined;
      offDrafts?.();
      offDrafts = undefined;
      clearSessionCaches();
      if (session) {
        editor.error.value = "";
        buildErrorLocation.value = undefined;
      }
      session = next;
      const active: WorkspaceConnection | undefined = next
        ? {
            owner: next,
            pendingWorldEdits: shallowReactive(new Set<WorldEdit>()),
            waitingSteps: [],
            stepHost: undefined,
          }
        : undefined;
      connection.value = active;
      editor.update.value = active && updateGame;
      busyActions.clear();
      hostingSteps.value = false;
      sessionOpen.value = next?.drafts().isReady() ?? false;
      historySummary.update(undefined);
      optimistic.value = {};
      deletedParts.value = [];
      groupMetadata.value = { world: undefined, bindings: undefined };
      draftKeys = "";
      draftMembership.value = [];
      waitingEdits.value = overlappingEdits.value = unknownEdits.value = [];
      combinedEdits.value = [];
      draftError = "";
      sessionRef.value = next;
      if (active) {
        const { owner } = active;
        unsubscribe = owner.subscribe(refresh);
        const drafts = owner.drafts();
        offDrafts = owner.subscribeDrafts(() => {
          if (ownsConnection(active)) draftChanged();
        });
        void drafts.ready
          .then(() => {
            if (!ownsConnection(active)) return;
            sessionOpen.value = true;
            draftChanged(true);
          })
          .catch((cause: unknown) => {
            if (!ownsConnection(active)) return;
            editor.error.value = cause instanceof Error ? cause.message : String(cause);
            editor.readOnly.value = writeConflict.value = true;
            // Editing is paused from here. Nothing is left to wait for.
            sessionOpen.value = true;
          });
      }
    }
    refresh();
  }
  watch(gamePalette, () => refresh());
  function content(key: string): ProjectContent | undefined {
    return deletedParts.value.includes(key)
      ? undefined
      : (optimistic.value[key] ?? snapshot.value?.read(key)?.content);
  }

  const container = computed(() => {
    const build = snapshot.value?.lastAdmissibleBuild;
    return (
      build &&
      openContainer(new Map(build.files()), { profile: engine.roomMap.resources.value.profile! })
    );
  });

  const revision = computed(() => snapshot.value?.lastAdmissibleBuild?.identity.revision);
  const files = computed(
    () => snapshot.value?.lastAdmissibleBuild?.files() ?? new Map<string, Uint8Array>(),
  );

  function stagedRequest(key: string) {
    return editor.studioRequests.value[key]?.staged;
  }
  /** LOGIC texts written by a drag in a PICTURE. Undo of the drag stays in the drawing. */
  const drawnLogic = new Set<ProjectContent>();
  function editRoom(
    pictureKey: string,
    room: number,
    source: string,
    bindings: Readonly<Record<string, { kind: BindingKind; num: number }>>,
    pictureSource: string | undefined,
  ): void {
    const key = pictureSource === undefined ? `logic:${room}` : pictureKey;
    const value = pictureSource ?? source;
    const changes: ProjectChange[] = [{ key: `logic:${room}`, content: source }];
    drawnLogic.add(source);
    if (pictureSource !== undefined) changes.push({ key, content: pictureSource });
    if (Object.keys(bindings).length) {
      const current = text("bindings");
      changes.push({
        key: "bindings",
        content: JSON.stringify({ ...(current ? readBindingsDocument(current) : {}), ...bindings }),
      });
    }
    // LOGIC that waits for the creator's choice takes no edit: the art moves, and its doors stay.
    if (pictureSource === undefined || !waitingEdits.value.includes(`logic:${room}`))
      coordinatedChanges.set(`${key}\0${value}`, changes);
    edit(key, value);
    // The other parts belong to this edit only: the same text later must not bring them back.
    coordinatedChanges.delete(`${key}\0${value}`);
  }
  function editView(key: string, bytes: Uint8Array): void {
    const staged = stagedRequest(key);
    if (staged && staged.baseRevision !== revision.value) {
      editor.error.value = "The game changed since this sheet was staged. Attach the sheet again.";
      return;
    }
    edit(key, bytes);
    if (staged) {
      const request = editor.studioRequests.value[key];
      if (request)
        editor.studioRequests.value = {
          ...editor.studioRequests.value,
          [key]: { ...request, staged: undefined },
        };
    }
  }

  const placementPreviews = ref<
    Record<
      string,
      {
        room: number;
        logic: number;
        object: number;
        startX: number;
        startY: number;
        x: number;
        y: number;
        command: string;
      }
    >
  >({});

  function native(key: string): Uint8Array | undefined {
    const [kind, num] = key.split(":");
    if (kind !== "picture" && kind !== "view" && kind !== "sound") return undefined;
    const pending = optimistic.value[key];
    if (pending instanceof Uint8Array) return pending;
    if (typeof pending === "string" && kind === "picture") {
      const cached = pendingNative[key];
      if (cached?.content === pending) return cached.bytes;
      try {
        const bytes = compilePictureSource(pending, { profile: profile.value }).bytes;
        pendingNative[key] = { content: pending, bytes };
        return bytes;
      } catch {
        /* The editor keeps the last rendered picture beside invalid source. */
      }
    }
    const bytes = container.value?.getResource(kind, Number(num)) ?? undefined;
    const prior = nativeCache.get(key);
    if (
      bytes &&
      prior &&
      bytes.length === prior.length &&
      bytes.every((byte, index) => byte === prior[index])
    )
      return prior;
    if (bytes) nativeCache.set(key, bytes);
    return bytes;
  }

  const soundTempos = new WeakMap<Uint8Array, number>();
  function editorChanges(
    key: string,
    value: ProjectContent,
    music = content("music"),
  ): readonly ProjectChange[] {
    if (typeof value === "string") {
      const coordinated = coordinatedChanges.get(`${key}\0${value}`);
      if (coordinated) return coordinated;
    }
    const tempo = value instanceof Uint8Array ? soundTempos.get(value) : undefined;
    if (key.startsWith("sound:") && value instanceof Uint8Array && tempo !== undefined) {
      return soundProjectChanges(key, value, tempo, typeof music === "string" ? music : undefined);
    }
    return [{ key, content: value }];
  }

  const imageBusy = ref(false);
  const busyActions = shallowReactive(new Set<symbol>());
  const actionBusy = computed(
    () => busyActions.size > 0 || (connection.value !== undefined && !sessionOpen.value),
  );
  /** An Update or a history step of this connection is running and takes presses of Undo. */
  const hostingSteps = ref(false);
  /**
   * Marks an action as running until the returned function is called. An Update or a history
   * step hosts the Undo and Redo pressed while it runs: when it ends well the first of them
   * runs and hosts the rest, and when it fails they end with it, so a press never undoes
   * something other than what the creator was watching.
   */
  function beginAction(
    active: WorkspaceConnection,
    hostsSteps = false,
  ): (failed?: boolean) => void {
    const token = Symbol();
    busyActions.add(token);
    if (hostsSteps) {
      active.stepHost = token;
      hostingSteps.value = true;
    }
    return (failed = false) => {
      const current = ownsConnection(active);
      if (current) busyActions.delete(token);
      if (active.stepHost !== token) return;
      active.stepHost = undefined;
      if (current) hostingSteps.value = false;
      const next =
        current && !failed && !busyActions.size ? active.waitingSteps.shift() : undefined;
      if (next) void runStep(active, next.direction).then(next.done);
      else for (const step of active.waitingSteps.splice(0)) step.done();
    };
  }
  function changedPartKeys(changes: readonly ProjectChange[], fallback = true): string[] {
    const parts = new Set<string>();
    for (const change of changes) {
      if (
        /^(logic|picture|view|sound):/.test(change.key) ||
        ["words", "inventory", "notes"].includes(change.key)
      )
        parts.add(change.key);
      else if (change.key === "images" && typeof change.content === "string") {
        const before = JSON.parse(
          String(snapshot.value?.read("images")?.content ?? '{"traces":{}}'),
        ) as { traces?: Record<string, unknown> };
        const after = JSON.parse(change.content) as { traces?: Record<string, unknown> };
        for (const key of new Set([
          ...Object.keys(before.traces ?? {}),
          ...Object.keys(after.traces ?? {}),
        ]))
          if (JSON.stringify(before.traces?.[key]) !== JSON.stringify(after.traces?.[key]))
            parts.add(key);
      } else if (change.key === "bindings" && typeof change.content === "string") {
        try {
          const before = readBindingsDocument(
            String(snapshot.value?.read("bindings")?.content ?? "{}"),
          );
          const after = readBindingsDocument(change.content);
          for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
            if (JSON.stringify(before[name]) === JSON.stringify(after[name])) continue;
            const binding = after[name] ?? before[name];
            if (binding && ["logic", "picture", "view", "sound"].includes(binding.kind))
              parts.add(`${binding.kind}:${binding.num}`);
          }
        } catch {
          parts.add(change.key);
        }
      } else if (change.key === "world" && typeof change.content === "string") {
        const before = JSON.parse(
          String(snapshot.value?.read("world")?.content ?? '{"rooms":{}}'),
        ) as { rooms?: Record<string, unknown> };
        const after = JSON.parse(change.content) as { rooms?: Record<string, unknown> };
        for (const room of new Set([
          ...Object.keys(before.rooms ?? {}),
          ...Object.keys(after.rooms ?? {}),
        ]))
          if (JSON.stringify(before.rooms?.[room]) !== JSON.stringify(after.rooms?.[room]))
            parts.add(`logic:${room}`);
      }
    }
    if (fallback && !parts.size && changes.length) parts.add(changes[0]!.key);
    return [...parts];
  }
  const pendingParts = createWorkspacePending((change) => changedPartKeys([change], false));
  watch(
    [actionBusy, imageBusy, hostingSteps, editingPaused],
    ([action, image, hosting, paused]) => {
      editor.busy.value = action || image;
      // The same conditions under which `stepHistory` lets a press wait.
      editor.stepsWait.value = action && hosting && !image && !paused;
    },
    { flush: "sync" },
  );
  function draftChanged(force = false): void {
    const active = getConnection();
    if (!active) return;
    const { owner } = active;
    const drafts = owner.drafts();
    const changes = pendingParts.changes(snapshot.value, drafts.changes());
    const deleted = changes.filter((change) => change.content === null).map((change) => change.key);
    if (
      deleted.length !== deletedParts.value.length ||
      deleted.some((key, index) => key !== deletedParts.value[index])
    )
      deletedParts.value = deleted;
    const next: Record<string, ProjectContent> = {};
    for (const { key, content: value } of changes) if (value !== null) next[key] = value;
    const metadata = { world: next["world"], bindings: next["bindings"] };
    if (
      metadata.world !== groupMetadata.value.world ||
      metadata.bindings !== groupMetadata.value.bindings
    )
      groupMetadata.value = metadata;
    const keys = [...Object.keys(next), ...deletedParts.value.map((key) => `deleted:${key}`)]
      .sort()
      .join("\0");
    const membershipChanged = keys !== draftKeys;
    const parts = pendingParts.parts(snapshot.value, changes);
    // A part whose edit waits is listed and marked like any part with an unsaved edit.
    const listed = [...new Set([...parts, ...drafts.status().waiting])];
    if (listed.slice().sort().join("\0") !== draftMembership.value.slice().sort().join("\0"))
      draftMembership.value = listed;
    const contentChanged = changes.some(
      ({ key, content }) => content !== null && optimistic.value[key] !== content,
    );
    if (force || membershipChanged || contentChanged) {
      optimistic.value = next;
      draftKeys = keys;
    } else Object.assign(optimistic.value, next);
    const state = drafts.status();
    const navigation = historySummary.read(state);
    editor.canUndo.value = navigation.canUndo;
    editor.canRedo.value = navigation.canRedo;
    if (!state.error && editor.error.value === draftError) editor.error.value = "";
    draftError = state.error;
    if (state.waiting.join("\0") !== waitingEdits.value.join("\0"))
      waitingEdits.value = state.waiting;
    if (state.combined.join("\0") !== combinedEdits.value.join("\0"))
      combinedEdits.value = state.combined;
    if (state.unknown.join("\0") !== unknownEdits.value.join("\0"))
      unknownEdits.value = state.unknown;
    const left = drafts.leftovers().map(({ key }) => key);
    if (left.join("\0") !== closedTabEdits.value.join("\0")) closedTabEdits.value = left;
    if (state.overlapping.join("\0") !== overlappingEdits.value.join("\0"))
      overlappingEdits.value = state.overlapping;
    // A waiting edit is unsaved work too: it counts, so Discard stays within reach.
    const pendingCount = new Set([...parts, ...state.waiting]).size;
    editor.changeCount.value = pendingCount;
    const context = ["words", "inventory", "bindings"].map(
      (key, index) => next[key] ?? languageBase.value[index],
    );
    if (
      membershipChanged ||
      languageSnapshot.value?.revision !== snapshot.value?.revision ||
      context.some((value, index) => value !== languageInputs[index])
    ) {
      languageInputs = context;
      languageSnapshot.value = owner.workingSnapshot();
    }
    editor.pendingChanges.value =
      active.pendingWorldEdits.size > 0 ||
      state.pending ||
      state.busy ||
      !!state.error ||
      owner.pendingChanges;
    const gameSave = owner.saveStatus();
    editor.save.value =
      gameSave.state !== "saved"
        ? gameSave.state === "pending" || gameSave.state === "saving"
          ? "Saving…"
          : gameSave.message
        : state.error
          ? "Could not save. Retry"
          : active.pendingWorldEdits.size
            ? "Saving…"
            : state.pending || state.busy
              ? "Draft saving…"
              : pendingCount
                ? "Draft saved"
                : "Saved";
    if (state.error) {
      editor.error.value = state.error;
      if (state.conflict) {
        editor.readOnly.value = writeConflict.value = true;
      }
    }
  }
  /** Commit every staged draft byte before a validating or navigating action reads the project. */
  async function flushWriteBuffers(
    active = connection.value,
    pending = [...(active?.pendingWorldEdits ?? [])],
  ): Promise<void> {
    requireConnection(active);
    const { owner } = active;
    while (pending.length) {
      await Promise.all(pending.map((edit) => edit.done));
      requireConnection(active);
      pending = [...active.pendingWorldEdits];
    }
    await owner.drafts().flush();
    requireConnection(active);
    if (active.finishRenumber) await active.finishRenumber();
    else await owner.flush();
    requireConnection(active);
    draftChanged();
  }

  async function stepHistory(direction: "undo" | "redo"): Promise<void> {
    const active = getConnection();
    if (!active || imageBusy.value || editingPaused.value) return;
    if (actionBusy.value) {
      if (active.stepHost === undefined) return;
      return new Promise((done) => active.waitingSteps.push({ direction, done }));
    }
    return runStep(active, direction);
  }
  async function runStep(active: WorkspaceConnection, direction: "undo" | "redo"): Promise<void> {
    const { owner } = active;
    const finish = beginAction(active, true);
    let failed = true;
    try {
      if (editingPaused.value) return;
      editor.updatedParts.value = 0;
      editor.updateResult.value = "";
      editor.save.value = "Saving…";
      editor.error.value = "";
      if (active.pendingWorldEdits.size) {
        await flushWriteBuffers(active);
        requireConnection(active);
        if (editingPaused.value) return;
      }
      const before = workingDocuments.value;
      // The step always lands. Problems lists what was already wrong in the version it returns to.
      await (direction === "undo" ? owner.undo(editor.selected.value) : owner.redo());
      failed = false;
      if (ownsConnection(active)) updateHooks.showStep?.(direction, before);
    } catch (cause) {
      failed = true;
      if (ownsConnection(active) && !writeConflict.value)
        editor.error.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      finish(failed);
    }
  }
  editor.historyStep.value = stepHistory;

  const buildErrorLocation = ref<{ problem: ProjectEditDiagnostic; message: string }>();
  /** The refusal to enter a room without LOGIC; only another start helps. */
  const missingRoomMessage = ref("");
  const missingRoomNotice = computed(
    () => !!editor.error.value && missingRoomMessage.value === editor.error.value,
  );
  const buildErrorNotice = computed(() => buildErrorLocation.value?.message === editor.error.value);
  const restartMessage = ref("");
  const restartNotice = computed(
    () => !!editor.error.value && restartMessage.value === editor.error.value,
  );
  function refuseBuild(problem: ProjectEditDiagnostic): void {
    const document = problem.document;
    const message = `${document.replace(":", " ").toUpperCase()} has errors. Fix them to update the game.`;
    buildErrorLocation.value = { problem, message };
    editor.error.value = message;
  }
  function goToBuildError(): void {
    const location = buildErrorLocation.value;
    if (!location) return;
    updateHooks.revealProblem?.(location.problem);
  }

  /** Keep edits made after the proposal, including edits to a newly forked game. */
  function prepareUpdateSave(active: WorkspaceConnection, move?: { from: string; to: string }) {
    const { owner } = active;
    const source = owner.drafts();
    const version = source.editVersion();
    // An edit that waits for the creator's choice is no part of this Update and keeps its record.
    const applied = source.changes().map(({ key }) => key);
    return async () => {
      requireConnection(active);
      await owner.flush();
      requireConnection(active);
      const current = owner.drafts();
      // A number change takes every edit it carried; the store keeps a waiting edit out of it.
      if (move !== undefined) await current.clear(version, move);
      else if (current === source) await current.clear(version, undefined, applied);
      // An ordinary Update starts a fresh draft history in the remix.
      else if (source.editVersion() === version) await current.clear(0, undefined, applied);
    };
  }
  /** A failed write leaves the accepted move's cleanup available to the next flush. */
  async function saveRenumber(active: WorkspaceConnection, complete: () => Promise<void>) {
    requireConnection(active);
    let saving: Promise<void> | undefined;
    active.finishRenumber = () =>
      (saving ??= complete()
        .then(() => {
          delete active.finishRenumber;
        })
        .finally(() => {
          saving = undefined;
        }));
    await saveWorkspace();
  }
  /** What became of the running game; `waiting` says that it waited at a message or for a key. */
  const updateNote = (
    owner: ProjectSession,
    result: Awaited<ReturnType<ProjectSession["update"]>>,
    room: string,
    waiting: boolean,
  ): string =>
    "restarted" in result && result.restarted
      ? `Updated · ${room} restarted`
      : owner.capture().pendingAdmission
        ? "Updated · applies when the game resumes"
        : waiting
          ? "Updated · applies after this message"
          : "Updated · kept your place";
  /**
   * Put the waiting edits in the game. The room it is in starts again only when they change how it
   * starts; `restartRoom`, another room or another Launch always starts one.
   */
  async function updateGame(restartRoom = false, launchOverride?: "beginning"): Promise<void> {
    const active = getConnection();
    if (!active || actionBusy.value || imageBusy.value || editingPaused.value) return;
    const { owner } = active;
    const pendingWorldEdits = [...active.pendingWorldEdits];
    const firstError = diagnostics.value.find(
      (entry) =>
        entry.severity === "error" && (entry.code !== "launch-input" || !pendingLaunches.value),
    );
    if (editor.problemCount.value && firstError) {
      refuseBuild(firstError);
      return;
    }
    buildErrorLocation.value = undefined;
    // A start from the beginning needs no room.
    const room = editor.actionRoom.value ?? (launchOverride ? 0 : undefined);
    const roomName = editor.actionRoomName.value;
    const launchId = editor.selectedLaunch.value;
    const beginning =
      editor.actionBeginning.value || launchOverride === "beginning" || launchId === "beginning";
    const fromMyGame = !beginning && launchId === "my-game";
    const elsewhere =
      beginning ||
      launchId !== "carry" ||
      (room !== undefined && room !== engine.roomMap.currentRoom.value);
    const finish = beginAction(active, true);
    let failed = true;
    let again = false;
    let pause: RuntimePauseLease | undefined;
    try {
      await flushWriteBuffers(active, pendingWorldEdits);
      requireConnection(active);
      const starts =
        restartRoom ||
        elsewhere ||
        !(
          owner.pendingRestart ||
          pendingParts.changes(snapshot.value, owner.drafts().changes()).length
        );
      // The new LOGIC gets its breakpoints first, and the old one must not stop at them.
      const arms = starts || updateHooks.breakpoints?.() === true;
      if (arms) {
        pause = await engine.acquireRuntimePauseLease("debugLaunch");
        requireConnection(active);
      }
      if (editingPaused.value) return;
      let state: Launch | undefined;
      if (room !== undefined && !beginning && !fromMyGame && launchId !== "carry") {
        const source = owner.workingSnapshot().read("world")?.content;
        const world = JSON.parse(String(source ?? "{}")) as { launches?: unknown };
        state = readWorldLaunches(world.launches ?? {})[room]?.entries.find(
          (entry) => entry.id === launchId,
        );
        if (!state)
          throw new Error("The selected Launch was removed. Choose a Launch and try again.");
      }
      const launch =
        room === undefined
          ? undefined
          : { room, ...(state ? { state } : {}), beginning, fromMyGame };
      if (arms && updateHooks.armRun) {
        await updateHooks.armRun(() => ownsConnection(active) && !editingPaused.value);
        requireConnection(active);
        if (editingPaused.value) return;
      }
      const changes = pendingParts.changes(snapshot.value, owner.drafts().changes());
      if (!changes.length && !owner.pendingRestart) {
        if (starts) {
          await runSelectedLaunch(active, launch);
          requireConnection(active);
        }
        editor.phonePlaytest.value = !(updateHooks.debugStopped?.() ?? false);
        failed = false;
        return;
      }
      // The note about the Update before this one would otherwise show while this one saves.
      editor.updateResult.value = "";
      const updatedParts = pendingParts.parts(snapshot.value, changes).length;
      const waiting = engine.state.modal !== null || engine.state.waitingForKey;
      const objects = snapshot.value?.read("inventory")?.content;
      const saveUpdate = prepareUpdateSave(active);
      const result = await owner.update(changes, starts, launch);
      requireConnection(active);
      if (!["committed", "unchanged", "draft"].includes(result.status)) {
        // A change that needs a fresh room is no problem in the game: Problems has no row for it.
        const errors = result.diagnostics.filter((entry) => entry.severity === "error");
        if (errors.length) editor.problemCount.value = errors.length;
        const [first] = errors;
        const reason = "reason" in result && typeof result.reason === "string" ? result.reason : "";
        // The notice stands above an open part; on a phone the list of parts would cover it.
        const changed = changes.find(({ content }) => content !== null);
        if (!first && !editor.selected.value && changed) {
          editor.open(changed.key);
          editor.partsOpen.value = false;
        }
        if (first) refuseBuild(first);
        else if (result.status === "refused" && reason) {
          if (result.unbuiltRoom !== undefined) missingRoomMessage.value = reason;
          editor.error.value = reason;
        } else
          editor.error.value = restartMessage.value = reason
            ? `${reason.replace(/[.]+$/, "")}. Choose Update and restart.`
            : "The game needs a fresh room. Choose Update and restart.";
        return;
      }
      await saveUpdate();
      requireConnection(active);
      if (fromMyGame) {
        await runSelectedLaunch(active, launch);
        requireConnection(active);
      }
      editor.updatedParts.value = updatedParts;
      editor.updateResult.value = !updatedParts
        ? ""
        : beginning
          ? "Updated · started from beginning"
          : movesObjects(
                profile.value,
                objects,
                changes.find(({ key }) => key === "inventory")?.content,
              )
            ? "Restart from the beginning to see it"
            : fromMyGame
              ? "Updated · returned to my game"
              : updateNote(owner, result, roomName, waiting);
      editor.problemCount.value = 0;
      editor.error.value = "";
      placementPreviews.value = {};
      editor.phonePlaytest.value = !(updateHooks.debugStopped?.() ?? false);

      refresh();
      draftChanged(true);
      failed = false;
    } catch (cause) {
      failed = true;
      // The Agent changed the same part meanwhile, so the edit follows that change first.
      again = cause instanceof StaleProposalError && ownsConnection(active);
      if (!again && ownsConnection(active) && !writeConflict.value)
        editor.error.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      try {
        pause?.release();
      } catch (cause) {
        failed = true;
        if (ownsConnection(active) && !editor.error.value)
          editor.error.value = cause instanceof Error ? cause.message : String(cause);
      } finally {
        finish(failed);
      }
    }
    if (again) await updateGame(restartRoom, launchOverride);
  }
  /** Discard the edits as one step that Undo brings back, or for good once the creator is `sure`. */
  async function discardDrafts(active: WorkspaceConnection, sure = true): Promise<void> {
    const finish = beginAction(active);
    try {
      if (sure) await active.owner.drafts().clear();
      else if (!(await active.owner.discardDrafts())) {
        editor.discardAsked.value = true;
        return;
      }
      requireConnection(active);
      editor.updatedParts.value = 0;
      editor.updateResult.value = sure ? "" : "Changes discarded";
      clearDraftOverlay();
      coordinatedChanges.clear();
      placementPreviews.value = {};
      editorEpoch.value++;
      editor.problemCount.value = 0;
      editor.error.value = "";
      draftChanged(true);
      // Discarding a closed tab's edit ends the pause it caused.
      refresh();
    } finally {
      finish();
    }
  }
  async function discardChanges(sure = false): Promise<void> {
    const active = getConnection();
    if (!active || editor.busy.value) return;
    try {
      await discardDrafts(active, sure);
    } catch (cause) {
      if (ownsConnection(active)) throw cause;
    }
  }
  watch(snapshot, () => draftChanged());
  editor.discardDrafts.value = discardChanges;
  async function saveWorkspace(retry = false): Promise<void> {
    if (!connection.value && !retired) {
      if (!engine.getProjectSession()) return;
      // The engine can publish the first owner before the workspace watcher runs.
      attach();
    }
    const active = connection.value;
    if (hasMountedWriteConflict(active)) return;
    // Another tab opened the game: this one saved everything then.
    if (isMountedConnection(active) && active.owner.closed) return;
    requireConnection(active);
    try {
      await flushWriteBuffers(active);
      requireConnection(active);
      if (retry) {
        editor.error.value = "";
        refresh();
      }
    } catch (cause) {
      if (hasMountedWriteConflict(active)) return;
      if (ownsConnection(active)) {
        editor.error.value = cause instanceof Error ? cause.message : String(cause);
        editor.save.value = "Could not save. Retry";
      }
      throw cause;
    }
  }
  const discardCallback = async () => {
    const active = connection.value;
    if (!active && !retired && !engine.getProjectSession()) return;
    if (hasMountedWriteConflict(active)) return;
    requireConnection(active);
    try {
      await discardDrafts(active);
      requireConnection(active);
    } catch (cause) {
      if (hasMountedWriteConflict(active)) return;
      throw cause;
    }
    active.owner.discard();
  };
  const flushWorkspace = () => saveWorkspace();
  const retryCallback = () => saveWorkspace(true);
  editor.flush.value = flushWorkspace;
  editor.discard.value = discardCallback;
  editor.retry.value = retryCallback;
  async function retrySave(): Promise<void> {
    try {
      await editor.retry.value?.();
    } catch {
      /* The save notice keeps the cause and Retry. */
    }
  }
  function stageWorld(
    active: WorkspaceConnection,
    update: (current: ProjectContent | undefined) => ProjectContent | null | undefined,
    launches?: WorldLaunches,
  ): void {
    const { owner, pendingWorldEdits } = active;
    const previous = [...pendingWorldEdits].at(-1);
    editor.error.value = "";
    buildErrorLocation.value = undefined;
    const done = (async () => {
      // Each edit can proceed after a refusal. Actions waiting for these writes still see it.
      await previous?.done.catch(() => {});
      if (!sessionOpen.value) await owner.drafts().ready;
      requireConnection(active);
      if (editingPaused.value)
        throw new Error("Editing is paused. Try again when editing resumes.");
      const current = owner.workingSnapshot().read("world")?.content;
      const content = update(current);
      if (content !== undefined && content !== current)
        await owner.stage([{ key: "world", content }]);
    })();
    const edit = { launches, done };
    pendingWorldEdits.add(edit);
    editor.updatedParts.value = 0;
    draftChanged();
    const settle = (error: string) => {
      pendingWorldEdits.delete(edit);
      if (!ownsConnection(active)) return;
      refresh();
      if (error && !writeConflict.value && (!launches || !pendingLaunches.value))
        editor.error.value = error;
    };
    void done.then(
      () => settle(""),
      (cause: unknown) => settle(cause instanceof Error ? cause.message : String(cause)),
    );
  }
  function editLaunches(launches: WorldLaunches): void {
    const active = getConnection();
    if (!active || editingPaused.value || actionBusy.value) return;
    const next = readWorldLaunches(launches);
    if (JSON.stringify(next) === JSON.stringify(pendingLaunches.value)) return;
    const prior = pendingLaunches.value
      ? JSON.stringify({ launches: pendingLaunches.value })
      : active.owner.workingSnapshot().read("world")?.content;
    const edited = JSON.stringify(Object.keys(next).length ? { launches: next } : {});
    stageWorld(
      active,
      (current) => {
        const content = mergeWorldLaunches(prior, current, edited);
        if (content !== (current ?? "{}")) return content;
      },
      next,
    );
  }
  /** A name entered while an Update saves stays in the draft, as typed text does. */
  function renameRoom(room: number, title: string): void {
    const active = getConnection();
    if (!active || editingPaused.value) return;
    stageWorld(active, (current) => {
      const world: AuthoringState["world"] =
        typeof current === "string" ? JSON.parse(current) : { rooms: {}, facts: {}, quests: {} };
      const entry = world.rooms?.[room];
      if (entry?.title === title && entry.titleIsDefault === undefined) return;
      return JSON.stringify(renameRoomTitle({ ...world, rooms: world.rooms ?? {} }, room, title));
    });
  }
  /** Keep one version of a part whose unsaved edit waited beside the game's. */
  function chooseWaitingEdit(key: string, version: "edit" | "game"): void {
    const active = getConnection();
    if (!active || editingPaused.value || actionBusy.value) return;
    try {
      active.owner.drafts().choose(key, version);
      editor.error.value = "";
      editor.updatedParts.value = 0;
      draftChanged(true);
    } catch (cause) {
      editor.error.value = cause instanceof Error ? cause.message : String(cause);
    }
  }
  /** Set a combined text apart again: the creator's own text then waits beside the game's. */
  function separateCombinedEdit(key: string): void {
    const active = getConnection();
    if (!active || editingPaused.value || actionBusy.value) return;
    try {
      active.owner.drafts().separate(key);
      editor.error.value = "";
      draftChanged(true);
    } catch (cause) {
      editor.error.value = cause instanceof Error ? cause.message : String(cause);
    }
  }
  /** Stage one edit, or typing that may join the last. One that reaches a waiting part is refused. */
  function stageEdits(
    owner: ProjectSession,
    changes: readonly ProjectChange[],
    typed = false,
  ): boolean {
    const drafts = owner.drafts();
    try {
      if (typed) drafts.stage(changes);
      else drafts.stageTransaction(changes);
      return true;
    } catch (cause) {
      const waiting = drafts.status().waiting;
      if (!changes.some(({ key }) => waiting.includes(key))) throw cause;
      editor.error.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    }
  }
  function edit(key: string, value: ProjectContent, typed = false): void {
    const active = getConnection();
    if (!active || editingPaused.value || !sessionOpen.value) return;
    const { owner } = active;
    const before = content(key);
    if (typeof before === "string" && before === value) return;
    if (
      before instanceof Uint8Array &&
      value instanceof Uint8Array &&
      before.length === value.length &&
      before.every((byte, index) => value[index] === byte)
    )
      return;
    if (key === "world") {
      if (actionBusy.value) return;
      stageWorld(active, (current) => {
        if (current === before) return value;
        const rebased = rebaseWorldDraft(before, current, value);
        if (typeof rebased !== "string") return rebased;
        try {
          // Keep the latest Launches unless the text edit changes them.
          const edited = copyWorldLaunches(rebased, value);
          return edited === copyWorldLaunches(rebased, String(before ?? "{}")) ? rebased : edited;
        } catch {
          return rebased;
        }
      });
      return;
    }
    editor.error.value = "";
    buildErrorLocation.value = undefined;
    const changes = editorChanges(key, value);
    if (!stageEdits(owner, changes, typed)) return;
    const next = { ...optimistic.value };
    for (const change of changes) if (change.content !== null) next[change.key] = change.content;
    optimistic.value = next;
    editor.updatedParts.value = 0;
    draftChanged(!key.startsWith("logic:") && key !== "notes");
  }
  function endTyping(): void {
    getConnection()?.owner.drafts().endTyping();
  }
  function editSound(key: string, bytes: Uint8Array, tempo: number): void {
    const active = getConnection();
    if (!active || editingPaused.value || !sessionOpen.value) return;
    soundTempos.set(bytes, tempo);
    if (soundTempo(key) === tempo) edit(key, bytes);
    else {
      editor.error.value = "";
      if (stageEdits(active.owner, editorChanges(key, bytes))) draftChanged(true);
    }
  }
  function soundTempo(key: string): number {
    const draft = optimistic.value[key];
    const pending = draft instanceof Uint8Array ? soundTempos.get(draft) : undefined;
    if (pending !== undefined) return pending;
    const music = content("music");
    if (typeof music !== "string") return 120;
    try {
      return readMusicDocument(music)[key.split(":")[1]!]?.tempo ?? 120;
    } catch {
      return 120;
    }
  }
  function soundBytes(key: string): Uint8Array {
    const value = content(key);
    return value instanceof Uint8Array ? value : native(key)!;
  }
  function text(key: string): string | undefined {
    if (deletedParts.value.includes(key)) return undefined;
    const version = snapshot.value?.version(key) ?? 0;
    const cached = derivedText.get(key);
    if (
      optimistic.value[key] === undefined &&
      cached?.version === version &&
      cached.wordsVersion === snapshot.value?.version("words")
    )
      return cached.text;
    const value = content(key);
    if (typeof value === "string") return value;
    if (!(value instanceof Uint8Array)) return undefined;
    if (key === "words")
      return JSON.stringify(parseWordsTok(value).map(({ word, id }) => [word, id]));
    if (key === "inventory") return JSON.stringify(readInventoryObjects(value, profile.value));
    if (key.startsWith("logic:")) {
      const source = text("words");
      let words: [string, number][] = [];
      try {
        words = source ? readWordsDocument(source).map(({ word, id }) => [word, id]) : [];
      } catch {
        /* Invalid WORDS remains editable beside a native LOGIC preview. */
      }
      const cached = derivedText.get(key);
      if (cached?.value === value && cached.words === source) return cached.text;
      const derived = derivedLogicSource(value, profile.value.id, words).source;
      derivedText.set(key, {
        value,
        version,
        wordsVersion: snapshot.value?.version("words") ?? 0,
        words: source,
        text: derived,
      });
      return derived;
    }
    return undefined;
  }

  function workingSnapshot(): ProjectSnapshot | undefined {
    if (session) return session.workingSnapshot();
    const base = snapshot.value;
    if (!base) return undefined;
    const documents = { ...base.documents(), ...optimistic.value };
    return {
      ...base,
      keys: Object.keys(documents),
      read(key) {
        const value = documents[key];
        return value === undefined
          ? undefined
          : { key, version: base.version(key), content: value };
      },
      documents: () => documents,
    };
  }
  const diagnosticPolicy = computed<ProjectValidationPolicy>((previous) => {
    const room = editor.actionRoom.value;
    const id = editor.selectedLaunch.value;
    const launch =
      room !== undefined && editor.launchChoices.value.some((entry) => entry.id === id)
        ? { room, id }
        : undefined;
    const allowMissingRooms = roomGeneration.value;
    if (
      previous &&
      previous.allowMissingRooms === allowMissingRooms &&
      previous.launch?.room === launch?.room &&
      previous.launch?.id === launch?.id
    )
      return previous;
    return { allowMissingRooms, launch };
  });
  const diagnostics = computed(() => {
    void snapshot.value;
    void optimistic.value;
    if (!session) return [];
    return prepareProjectEdit({
      model: session.model,
      proposal: session.model.propose(
        session.model.capture(),
        "Check working image",
        pendingParts.changes(snapshot.value, session.drafts().changes()),
      ),
      profileId: profile.value.id,
      policy: diagnosticPolicy.value,
    }).diagnostics;
  });
  watch(
    diagnostics,
    (entries) => {
      editor.problemCount.value = entries.length;
    },
    { immediate: true },
  );
  const acceptedDocuments = computed(() => snapshot.value?.documents() ?? {});
  const workingDocuments = computed(() => {
    const documents = { ...acceptedDocuments.value, ...optimistic.value };
    for (const key of deletedParts.value) delete documents[key];
    return documents;
  });
  // Table editors need renderable rows; damaged JSON is repaired as source text.
  const textTables = computed(() => {
    const keys: string[] = [];
    for (const key of ["words", "inventory"]) {
      const source = text(key);
      if (source === undefined) continue;
      try {
        if (key === "words") readWordsDocument(source);
        else {
          const rows: unknown = JSON.parse(source);
          if (
            !Array.isArray(rows) ||
            rows.some(
              (row: unknown) =>
                !row ||
                typeof row !== "object" ||
                Array.isArray(row) ||
                typeof (row as Record<string, unknown>)["name"] !== "string" ||
                ((row as Record<string, unknown>)["startingRoom"] !== undefined &&
                  typeof (row as Record<string, unknown>)["startingRoom"] !== "number"),
            )
          )
            keys.push(key);
        }
      } catch {
        keys.push(key);
      }
    }
    return keys;
  });

  async function historyAction(
    action: (owner: ProjectSession) => Promise<unknown>,
  ): Promise<boolean> {
    const active = getConnection();
    if (!active || editingPaused.value) return false;
    const { owner } = active;
    const finish = beginAction(active);
    let applied = false;
    try {
      await flushWriteBuffers(active);
      requireConnection(active);
      if (editingPaused.value) return false;
      await action(owner);
      requireConnection(active);
      applied = true;
      await owner.flush();
      requireConnection(active);
      editor.error.value = "";
    } catch (cause) {
      if (ownsConnection(active))
        editor.error.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      finish();
      if (ownsConnection(active)) refresh();
    }
    return ownsConnection(active) && applied;
  }

  /** Drop the optimistic draft overlay after the durable draft store itself was cleared. */
  function clearDraftOverlay(): void {
    optimistic.value = {};
    draftKeys = "";
  }

  /** Native bytes and derived LOGIC text keyed by resource id are invalid after renumbering. */
  function clearNativeTextCaches(): void {
    nativeCache.clear();
    derivedText.clear();
  }

  async function restoreVersion(id: string): Promise<boolean> {
    return historyAction((owner) => owner.restore(id));
  }

  async function nameVersion(name: string, editing?: string): Promise<boolean> {
    if (!name.trim()) return false;
    return historyAction((owner) =>
      editing === undefined ? owner.tag(name.trim()) : owner.renameTag(editing, name.trim()),
    );
  }

  async function clearVersionName(name: string): Promise<boolean> {
    return historyAction((owner) => owner.renameTag(name, null));
  }

  function warnBeforeUnload(event: BeforeUnloadEvent): void {
    event.preventDefault();
    event.returnValue = "";
  }
  watch(
    () => editor.pendingChanges.value,
    (unsaved) => {
      if (typeof window === "undefined") return;
      if (unsaved) window.addEventListener("beforeunload", warnBeforeUnload);
      else window.removeEventListener("beforeunload", warnBeforeUnload);
    },
    { immediate: true, flush: "sync" },
  );
  function flushHidden(): void {
    if (!writeConflict.value) void flushWorkspace().catch(() => {});
  }
  function visibilityChanged(): void {
    if (document.visibilityState === "hidden") flushHidden();
  }
  if (typeof window !== "undefined") window.addEventListener("pagehide", flushHidden);
  if (typeof document !== "undefined")
    document.addEventListener("visibilitychange", visibilityChanged);

  const unsavedEditsCallback = () => {
    const buffers: Record<string, ProjectContent> = {
      ...(session?.saveStatus().state === "saved" ? {} : snapshot.value?.documents()),
      ...optimistic.value,
    };
    // A deleted part has no text to hold, so the download names it.
    const deleted = deletedParts.value.map((key) => `${documentLabel(key)}, deleted in this tab`);
    // An edit that waits is the creator's own text, kept apart from the game's part.
    for (const { key, content } of session?.drafts().waiting() ?? [])
      if (content !== null) buffers[key] = content;
      else deleted.push(`${documentLabel(key)}, deleted in this tab and waiting for your choice`);
    for (const [key, value] of Object.entries(buffers))
      if (key.startsWith("sound:"))
        for (const change of editorChanges(key, value, buffers["music"]))
          buffers[change.key] = change.content!;
    // A closed tab's other version of an edit travels beside the one this page shows.
    const versions: Record<string, number> = {};
    for (const { key, content } of session?.drafts().leftovers() ?? []) {
      if (content === null) {
        deleted.push(`${documentLabel(key)}, deleted in a tab that is now closed`);
        continue;
      }
      const version = (versions[key] = (versions[key] ?? 0) + 1);
      buffers[`${key}-from-closed-tab${version > 1 ? `-${version}` : ""}`] = content;
    }
    if (deleted.length > 0)
      buffers["deleted-parts"] = [
        "These parts were deleted in unsaved edits. The game still has them until you update it.",
        "",
        ...deleted,
        "",
      ].join("\n");
    return buffers;
  };
  editor.unsavedEdits.value = unsavedEditsCallback;

  watch(() => [engine.state.phase, engine.state.patchTick, engine.state.status], attach, {
    immediate: true,
  });

  onScopeDispose(() => {
    retired = true;
    connection.value = undefined;
    busyActions.clear();
    offDrafts?.();
    clearSessionCaches();
    unsubscribe?.();
    if (!editor.update.value || editor.update.value === updateGame) {
      editor.update.value = undefined;
      editor.busy.value = false;
    }
    if (editor.discardDrafts.value === discardChanges) editor.discardDrafts.value = undefined;
    if (editor.historyStep.value === stepHistory) editor.historyStep.value = undefined;
    editor.changeCount.value = 0;
    if (editor.unsavedEdits.value === unsavedEditsCallback) editor.unsavedEdits.value = undefined;
    editor.pendingChanges.value = false;
    if (editor.flush.value === flushWorkspace) editor.flush.value = undefined;
    if (editor.discard.value === discardCallback) editor.discard.value = undefined;
    if (editor.retry.value === retryCallback) editor.retry.value = undefined;
    if (typeof window !== "undefined") {
      window.removeEventListener("beforeunload", warnBeforeUnload);
      window.removeEventListener("pagehide", flushHidden);
    }
    if (typeof document !== "undefined")
      document.removeEventListener("visibilitychange", visibilityChanged);
  });

  return {
    session: sessionRef,
    getConnection,
    ownsConnection,
    beginAction,
    snapshot,
    languageSnapshot,
    historyState,
    optimistic,
    draftMembership,
    deletedParts,
    groupMetadata,
    pendingLaunches,
    editorEpoch,
    sessionOpen,
    writeConflict,
    waitingEdits,
    unknownEdits,
    closedTabEdits,
    combinedEdits,
    overlappingEdits,
    chooseWaitingEdit,
    separateCombinedEdit,
    editingPaused,
    actionBusy,
    imageBusy,
    imagePanel,
    imageGenerate,
    traceUnderlays,
    madeRoomArt,
    placementPreviews,
    buildErrorLocation,
    missingRoomNotice,
    missingRoomMessage,
    buildErrorNotice,
    restartNotice,
    container,
    revision,
    files,
    workingDocuments,
    textTables,
    diagnostics,
    roomGeneration,
    content,
    native,
    text,
    soundBytes,
    soundTempo,
    stagedRequest,
    edit,
    editLaunches,
    renameRoom,
    editRoom,
    editView,
    editSound,
    endTyping,
    refresh,
    draftChanged,
    flushWriteBuffers,
    flushWorkspace,
    retrySave,
    goToBuildError,
    workingSnapshot,
    drawnLogic,
    restoreVersion,
    nameVersion,
    clearVersionName,
    clearNativeTextCaches,
    prepareUpdateSave,
    saveRenumber,
    updateNote,
  };
}
