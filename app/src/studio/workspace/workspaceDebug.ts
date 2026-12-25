import { numberedLabel } from "../../../../src/logic/numberedLabels.ts";
/** Source-aware debugging of the existing MAIN run. Loaded by an explicit debug action. */
import { computed, reactive, shallowRef } from "vue";
import { PROFILES } from "../../../../src/runtime/profile.ts";
import { logicValues, type LogicValue } from "./debugValues.ts";
import { captureProjectBuild } from "../../../../src/authoring/projectBuild.ts";
import { readBindingsDocument } from "../../../../src/authoring/projectDocuments.ts";
import { projectLogicReader } from "../../../../src/authoring/projectLogicText.ts";
import { readableBuild } from "../../../../src/authoring/readableBuild.ts";
import type { ProjectSnapshot } from "../../../../src/authoring/projectModel.ts";
import type {
  DebugBreakpointSpec,
  DebugBreakpointStatus,
} from "../../../../src/runtime/debugBreakpoints.ts";
import type { LogicDebugState } from "../../../../src/logic/lspTypes.ts";
import type { DebugValue } from "../../../../src/runtime/debugExpression.ts";
import type { ExecutionBoundary } from "../../../../src/runtime/engine.ts";
import type { ProfileId } from "../../../../src/runtime/profile.ts";
import type { createExecutionDebugLink } from "../../engine/executionDebugLink.ts";
import type { DebugResumeAction } from "../../worker/workerProtocol.ts";

type Build = ReturnType<typeof captureProjectBuild>;
export function runningPosition(
  build: Build | null,
  logic: number,
  pc: number,
  kind?: string,
): { logic: number; line: number } | null {
  const entry = build?.logics.find((row) => row.num === logic);
  if (entry?.authored === undefined || entry.authoredStart === undefined) return null;
  const candidates = entry.sourceMap?.entries.filter((row) => pc >= row.pc && pc < row.endPc) ?? [];
  const chosen =
    candidates.find((row) => row.pc === pc && row.kind === kind) ??
    candidates.find((row) => row.pc === pc) ??
    candidates.sort((a, b) => a.endPc - a.pc - (b.endPc - b.pc))[0];
  if (!chosen || chosen.start < entry.authoredStart) return null;
  return {
    logic,
    line: entry.authored.slice(0, chosen.start - entry.authoredStart).split("\n").length,
  };
}
type Image = NonNullable<ProjectSnapshot["lastAdmissibleBuild"]>;
function readBuild(
  image: Image,
  profileId: ProfileId,
  sources: Record<string, string>,
  bindings: ReturnType<typeof readBindingsDocument>,
): Build {
  const files = Object.fromEntries(image.files());
  return readableBuild(captureProjectBuild({ files, profileId, sources, bindings }));
}
function imageText(image: Image) {
  const documents = image.documents();
  return {
    documents,
    bindings:
      typeof documents["bindings"] === "string" ? readBindingsDocument(documents["bindings"]) : {},
    sources: Object.fromEntries(
      Object.entries(documents)
        .filter(([key, text]) => key.startsWith("logic:") && typeof text === "string")
        .map(([key, text]) => [key.slice(6), text as string]),
    ),
  };
}
/** The line of the updated game's LOGIC that holds the command at this byte. */
export function imageLine(
  image: Image,
  profile: ProfileId,
  logic: number,
  pc: number,
): number | undefined {
  const { sources, bindings } = imageText(image);
  return runningPosition(readBuild(image, profile, sources, bindings), logic, pc)?.line;
}
/** The line a breakpoint on a line without a statement of its own belongs to. */
function statementLine(build: Build | null, logic: number, line: number): number | undefined {
  const entry = build?.logics.find((row) => row.num === logic);
  if (entry?.authored === undefined || entry.authoredStart === undefined) return undefined;
  const lines = entry.authored.split("\n");
  const from = entry.authoredStart + lines.slice(0, line - 1).join("\n").length;
  const to = from + (lines[line - 1]?.length ?? 0) + 1;
  const rows = entry.sourceMap?.entries ?? [];
  // A test on a line of its own belongs to its if, and the rest of a long call to the call.
  const inside = rows.find(({ kind, start, end }) =>
    kind === "predicate"
      ? start >= from && start <= to
      : kind === "action" && start < from && end > to,
  );
  const starts = rows
    .filter(({ kind }) => kind !== "predicate" && kind !== "generated-jump")
    .filter((row) => !inside || row.statementId === inside.statementId)
    .map(({ start }) => start);
  if (!starts.length) return undefined;
  // The next line that runs, or the last one when nothing runs below.
  const below = starts.filter((start) => inside || start >= from);
  const start = below.length ? Math.min(...below) : Math.max(...starts);
  return entry.authored.slice(0, start - entry.authoredStart).split("\n").length;
}
export function createWorkspaceDebug(input: {
  link: ReturnType<typeof createExecutionDebugLink>;
  snapshot(): ProjectSnapshot | undefined;
  profile(): ProfileId;
  reveal(position: { logic: number; line: number }): void;
  stopped(): void;
  current?(): boolean;
  /** This LOGIC has an edit that is not in the game yet. */
  waits?(logic: number): boolean;
  /**
   * "taken": a game test recording or History has the game, and attaching would disturb it.
   * "updating": an Update is on its way. "behind": the page's changes need a restart first.
   */
  game?(): "taken" | "updating" | "behind" | undefined;
  breakpoints?: readonly DebugBreakpointSpec[];
  disabled?: boolean;
  remember?(breakpoints: readonly DebugBreakpointSpec[], disabled: boolean): void;
}) {
  const state = reactive({
    epoch: 0,
    busy: false,
    stepping: false,
    error: "",
    breakpoints: [...(input.breakpoints ?? [])] as DebugBreakpointSpec[],
    breakpointsDisabled: input.disabled ?? false,
    statuses: [] as DebugBreakpointStatus[],
    watches: [] as { id: number; expression: string; value: string }[],
  });
  const build = shallowRef<Build | null>(null);
  const bindings = shallowRef<ReturnType<typeof readBindingsDocument>>({});
  const sources = shallowRef<Record<string, string>>({});
  const logicText = shallowRef<(key: string) => string | undefined>(() => undefined);
  const usedValues = computed((): LogicValue[] => {
    const stop = input.link.stopped.value;
    if (stop?.buildId !== build.value?.identity.buildId) return [];
    const logic = stop?.location?.logic;
    if (logic === undefined) return [];
    try {
      const source = sources.value[String(logic)] ?? logicText.value(`logic:${logic}`);
      return source === undefined ? [] : logicValues(source, bindings.value);
    } catch {
      // A LOGIC with unreadable parts still runs and stops; its list stays empty.
      return [];
    }
  });
  let revision = 0;
  let watchSerial = 0;
  /** The build that the game reported, until the page has it too. */
  let pending: { buildId: string; sources?: Record<string, string> } | undefined;
  /** An Update and restart takes every breakpoint along; Stop lets go of the game. */
  let phase: "following" | "arming" | "released" = "following";
  /** The breakpoints whose lines are lines of the running build, also below a newer text. */
  const held = new WeakSet<DebugBreakpointSpec>();
  const position = computed(() => {
    const location = input.link.stopped.value?.location;
    return location && build.value?.identity.buildId === input.link.stopped.value?.buildId
      ? runningPosition(build.value, location.logic, location.pc, location.kind)
      : null;
  });
  const status = computed(() => {
    if (!input.link.stopped.value) return "";
    const at = position.value;
    const location = input.link.stopped.value.location;
    return at
      ? `Paused at ${numberedLabel("logic", at.logic, { bindings: bindings.value }, "row")}, line ${at.line}`
      : location
        ? `Paused at ${numberedLabel("logic", location.logic, { bindings: bindings.value }, "row")}, byte ${location.pc}`
        : "Paused";
  });
  function capture(override?: Record<string, string>): void {
    const image = input.snapshot()?.lastAdmissibleBuild;
    if (!image) throw new Error("Build the project before debugging.");
    const text = imageText(image);
    bindings.value = text.bindings;
    sources.value = override ?? text.sources;
    logicText.value = projectLogicReader(text.documents, PROFILES[input.profile()]).text;
    build.value = readBuild(image, input.profile(), sources.value, bindings.value);
    pending = undefined;
  }
  /** The text that the running LOGIC came from, or reads back as. */
  function runningSource(logic: number): string | undefined {
    return build.value?.logics.find((row) => row.num === logic)?.authored;
  }
  /** After an Update the page reads the build that the game runs, as soon as it has it. */
  function adopt(): void {
    if (!pending || input.snapshot()?.lastAdmissibleBuild?.identity.buildId !== pending.buildId)
      return;
    capture(pending.sources);
    const at = position.value;
    if (at) input.reveal(at);
  }
  async function configure(): Promise<void> {
    const sent = ready();
    const arming = phase === "arming";
    const reply = await input.link.query("debugConfigure", {
      epoch: state.epoch,
      revision: ++revision,
      breakpoints: sent.map((point) => ({
        ...point,
        enabled: point.enabled && !state.breakpointsDisabled,
      })),
    });
    state.statuses = [...reply.breakpoints];
    if (!arming) for (const point of sent) held.add(point);
    if (settle()) dirty = true;
  }
  /**
   * Each dot stands where the game stops, also when nothing runs at the cursor. The game knows
   * nothing yet about the lines of a LOGIC whose edit waits, so its dots stay.
   */
  function settle(): boolean {
    const placed = new Map<string, DebugBreakpointSpec>();
    let changed = false;
    for (const point of state.breakpoints) {
      const { column, ...place } = point;
      const binding = state.statuses.find((row) => row.id === point.id)?.binding;
      const reason = binding?.bound === false && !newer(point.logic) ? binding.reason : "";
      let line = point.line;
      if (reason === "non-executable-line")
        line = statementLine(build.value, point.logic, line) ?? line;
      if (line === point.line && (column === undefined || reason !== "no-statement-at-position")) {
        placed.set(point.id, point);
        continue;
      }
      changed = true;
      const id = `${point.logic}:${line}`;
      if (!placed.has(id)) placed.set(id, { ...place, id, line });
    }
    if (!changed) return false;
    state.breakpoints = [...placed.values()];
    input.remember?.(state.breakpoints, state.breakpointsDisabled);
    return true;
  }
  async function attach(): Promise<void> {
    capture();
    const values = Object.fromEntries(
      Object.entries(bindings.value).filter(([, binding]) =>
        ["variable", "flag", "string"].includes(binding.kind),
      ),
    );
    const reply = await input.link.query("debugAttach", {
      sources: sources.value,
      sourceBindings: bindings.value,
      bindings: values,
    });
    state.epoch = reply.epoch;
    dirty = true;
  }
  async function resume(action: DebugResumeAction): Promise<void> {
    const stop = input.link.stopped.value;
    if (!stop) return;
    const wasStepping = state.stepping;
    state.stepping = action !== "continue";
    try {
      await input.link.query("debugResume", { epoch: state.epoch, stopId: stop.stopId, action });
    } catch (error) {
      state.stepping = wasStepping;
      throw error;
    }
    // The last breakpoint may have gone while the game was paused.
    if (action === "continue" && !wanted()) await sync();
  }
  /** Holds until the next Update, restart or changed breakpoint. */
  async function stop(): Promise<void> {
    phase = "released";
    await sync();
  }
  /** The screen shows a newer text of this LOGIC than the game runs. */
  function newer(logic: number): boolean {
    const running = state.epoch ? runningSource(logic) : undefined;
    const shown = input.snapshot()?.read(`logic:${logic}`)?.content;
    return !!input.waits?.(logic) || (!!running && shown !== undefined && shown !== running);
  }
  /** A breakpoint on a line that the game does not have starts with the Update that brings it. */
  function ready(): DebugBreakpointSpec[] {
    return state.breakpoints.filter(
      (point) => phase === "arming" || held.has(point) || !newer(point.logic),
    );
  }
  const here = () => input.current?.() !== false && phase !== "released";
  const wanted = () => here() && !state.breakpointsDisabled && ready().some((row) => row.enabled);
  let dirty = false;
  let syncing: Promise<void> | undefined;
  /** Brings the running game to the breakpoints on the screen, whatever it had before. */
  function sync(): Promise<void> {
    dirty = true;
    return (syncing ??= bring());
  }
  async function bring(): Promise<void> {
    // `syncing` holds this loop before it can end.
    await Promise.resolve();
    let refused: unknown;
    while (dirty) {
      dirty = false;
      refused = undefined;
      try {
        adopt();
        if (state.epoch) {
          if (here()) await configure();
          const paused = here() && (!!input.link.stopped.value || state.stepping);
          // Without the debugger, play is recorded in History again.
          if (!wanted() && (!paused || phase === "arming"))
            await input.link.query("debugDetach", { epoch: state.epoch });
        } else if (wanted() && input.game?.() !== "taken") await attach();
      } catch (error) {
        // The game may have changed underneath. The page hears of that, and asks again.
        refused = error;
      }
    }
    syncing = undefined;
    if (refused) throw refused;
    state.error = "";
  }
  function report(error: unknown): void {
    state.error = error instanceof Error ? error.message : String(error);
  }
  /** During an Update, or before a restart that the page asks for, the game cannot agree yet. */
  function reportRefusal(error: unknown): void {
    if (!input.game?.()) report(error);
  }
  /** The dots change at once, and the game follows them. */
  async function change(): Promise<void> {
    input.remember?.(state.breakpoints, state.breakpointsDisabled);
    state.error = "";
    if (phase === "released") phase = "following";
    await sync().catch(reportRefusal);
  }
  /** `running`: the line was chosen in the text that the game runs. */
  async function toggle(logic: number, line: number, column?: number, running = false) {
    const id = `${logic}:${line}`;
    const previous = state.breakpoints;
    state.breakpoints = previous.some((row) => row.id === id)
      ? previous.filter((row) => row.id !== id)
      : [
          ...previous,
          {
            id,
            logic,
            line,
            ...(column === undefined ? {} : { column }),
            mode: "statement",
            enabled: true,
          },
        ];
    const added = state.breakpoints.find((row) => row.id === id);
    if (added && running) held.add(added);
    await change();
  }
  function valueText(value: DebugValue | undefined): string {
    return value === undefined ? "" : String(value);
  }
  async function evaluateWatches(): Promise<void> {
    const stop = input.link.stopped.value;
    if (!stop) return;
    for (const watch of state.watches) {
      try {
        const reply = await input.link.query("debugEvaluate", {
          epoch: state.epoch,
          stopId: stop.stopId,
          expression: watch.expression,
        });
        if (input.link.stopped.value?.stopId !== stop.stopId) return;
        watch.value = reply.ok ? valueText(reply.value) : (reply.error ?? "Check the expression.");
      } catch (error) {
        watch.value = String(error instanceof Error ? error.message : error);
      }
    }
  }
  const unsubscribe = input.link.subscribe((event) => {
    if (event.type === "debugDetached") {
      state.epoch = 0;
      state.stepping = false;
      return;
    }
    if (event.type === "debugSessionReset") {
      state.stepping = false;
      state.epoch = event.epoch;
      state.statuses = [...event.breakpoints];
      pending = event.buildId === build.value?.identity.buildId ? undefined : event;
      if (phase === "arming") for (const point of state.breakpoints) held.add(point);
      void sync().catch(() => {});
    }
    if (event.type === "debugStopped") {
      state.stepping = false;
      // A value write re-announces the stop: refresh values, keep the open view.
      if (!event.reasons.length || !event.reasons.every((reason) => reason.kind === "mutated")) {
        input.stopped();
        const at = position.value;
        if (at) input.reveal(at);
      }
      void evaluateWatches();
    }
  });
  /** Drops the operation while another goes on: a held F10 must not pile up steps. */
  async function run(operation: () => Promise<void>): Promise<void> {
    if (state.busy) return;
    state.busy = true;
    state.error = "";
    try {
      await operation();
    } catch (error) {
      report(error);
    } finally {
      state.busy = false;
    }
  }
  return {
    state,
    position,
    status,
    runningSource,
    bindings,
    usedValues,
    stopped: input.link.stopped,
    /** The page or its game changed; `updated`: a new text, or Create opened again. */
    refresh(updated = true): void {
      if (phase === "arming" ? input.game?.() !== "updating" : updated) phase = "following";
      void sync().catch(reportRefusal);
    },
    /** The run that an Update starts has every breakpoint from its first instruction. */
    async start(): Promise<void> {
      phase = "arming";
      // The Update goes on without them; `refresh` tells why when it is over.
      await sync().catch(() => {});
    },
    resume,
    stop,
    toggle,
    async setDisabled(disabled: boolean): Promise<void> {
      state.breakpointsDisabled = disabled;
      await change();
    },
    run,
    framePosition(frame: ExecutionBoundary["frames"][number]) {
      return runningPosition(build.value, frame.logic, frame.pc);
    },
    logicState(
      logic: number,
      source: string,
    ): (LogicDebugState & { epoch: number; stopId: number }) | undefined {
      const stop = input.link.stopped.value;
      if (
        !stop ||
        stop.epoch !== state.epoch ||
        stop.buildId !== build.value?.identity.buildId ||
        source !== runningSource(logic)
      )
        return undefined;
      const lines = [stop.location, stop.previousLocation].flatMap((location) => {
        if (!location || location.logic !== logic) return [];
        const at = runningPosition(build.value, logic, location.pc, location.kind);
        return at ? [at.line - 1] : [];
      });
      return {
        epoch: stop.epoch,
        stopId: stop.stopId,
        vars: stop.state.vars,
        flags: stop.state.flags,
        lines,
      };
    },
    async setValue(kind: "variable" | "flag", slot: number, value: number): Promise<void> {
      const stop = input.link.stopped.value;
      if (!stop) return;
      await input.link.query("debugSetValues", {
        epoch: state.epoch,
        stopId: stop.stopId,
        ...(kind === "variable" ? { vars: [[slot, value]] } : { flags: [[slot, value]] }),
      });
    },
    removeWatch(id: number): void {
      state.watches = state.watches.filter((row) => row.id !== id);
    },
    async addWatch(expression: string): Promise<void> {
      if (!expression.trim()) return;
      state.watches.push({
        id: ++watchSerial,
        expression: expression.trim(),
        value: "Pause to inspect.",
      });
      await evaluateWatches();
    },
    dispose() {
      unsubscribe();
      void stop().catch(() => {});
    },
  };
}
export type WorkspaceDebug = ReturnType<typeof createWorkspaceDebug>;
