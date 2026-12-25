/** Workspace adapter; source mapping and debugger panels load on first activity. */
import { nextTick, onBeforeUnmount, shallowRef, watch, type ShallowRef } from "vue";
import type { ProjectSnapshot } from "../../../../src/authoring/projectModel.ts";
import type { ProfileId } from "../../../../src/runtime/profile.ts";
import type { EngineApi } from "../../engine/engineContext.ts";
import type { createWorkspaceEditor } from "../../shell/workspaceEditor.ts";
import type { DebugBreakpointSpec } from "../../../../src/runtime/debugBreakpoints.ts";
import type { createWorkspaceDebug, WorkspaceDebug } from "./workspaceDebug.ts";
export interface LogicEditorHandle {
  cursor(): { lineNumber: number; column: number } | null | undefined;
  displayedSource(): string | undefined;
  navigate(line: number): void;
}
export function useWorkspaceDebug(input: {
  creating(): boolean;
  engine: EngineApi;
  editor: ReturnType<typeof createWorkspaceEditor>;
  snapshot: ShallowRef<ProjectSnapshot | undefined>;
  profile(): ProfileId;
}) {
  const { engine, editor, snapshot } = input;
  const debug = shallowRef<WorkspaceDebug>();
  const logicEditors = new Map<string, LogicEditorHandle>();
  let loading:
    | Promise<{
        createWorkspaceDebug: typeof createWorkspaceDebug;
        link: Awaited<ReturnType<EngineApi["loadExecutionDebug"]>>;
      }>
    | undefined;
  let retired = false;
  let project: string | undefined = engine.currentGame()?.projectId;
  const storageKey = () => `monotio_agi.workspaceBreakpoints.${project}`;
  let points: DebugBreakpointSpec[] = [];
  try {
    const saved = JSON.parse((project && localStorage.getItem(storageKey())) || "null");
    if (Array.isArray(saved?.breakpoints))
      points = saved.breakpoints.filter(
        (point: DebugBreakpointSpec) =>
          typeof point.id === "string" &&
          Number.isInteger(point.logic) &&
          point.logic >= 0 &&
          point.logic <= 255 &&
          Number.isInteger(point.line) &&
          point.line > 0 &&
          point.mode === "statement" &&
          typeof point.enabled === "boolean",
      );
    editor.breakpointsDisabled.value = saved?.disabled === true;
  } catch {
    /* Keep this session's breakpoints when storage is unavailable. */
  }
  function remember(breakpoints: readonly DebugBreakpointSpec[], disabled: boolean): void {
    points = breakpoints.map((point) => ({ ...point }));
    editor.breakpointsDisabled.value = disabled;
    try {
      if (project)
        localStorage.setItem(storageKey(), JSON.stringify({ breakpoints: points, disabled }));
    } catch {
      /* Keep this session's breakpoints when storage is unavailable. */
    }
  }
  // An open catalog game becomes the person's own copy; its breakpoints go along.
  watch(
    () => engine.state.copyCreated?.projectId,
    (copy) => {
      if (!copy) return;
      project = copy;
      remember(points, editor.breakpointsDisabled.value);
    },
  );
  async function reveal(logic: number, line: number): Promise<void> {
    const key = `logic:${logic}`;
    if (!snapshot.value?.keys.includes(key)) return;
    if (editor.selected.value !== key) editor.open(key);
    await nextTick();
    logicEditors.get(key)?.navigate(line);
  }
  function gameState(): "taken" | "updating" | "behind" | undefined {
    if (engine.state.recording.active || engine.state.historyView.active) return "taken";
    if (editor.busy.value) return "updating";
    return engine.getProjectSession()?.pendingRestart ? "behind" : undefined;
  }
  async function load(current?: () => boolean): Promise<WorkspaceDebug | undefined> {
    const owner = engine.getProjectSession();
    loading ??= import("./workspaceDebug.ts").then(async ({ createWorkspaceDebug }) => ({
      createWorkspaceDebug,
      link: await engine.loadExecutionDebug(),
    }));
    const { createWorkspaceDebug, link } = await loading;
    if (retired || engine.getProjectSession() !== owner || owner?.closed || current?.() === false)
      return undefined;
    return (debug.value ??= createWorkspaceDebug({
      link,
      breakpoints: points,
      disabled: editor.breakpointsDisabled.value,
      remember,
      snapshot: () => snapshot.value,
      profile: input.profile,
      game: gameState,
      waits: (logic) =>
        !!engine
          .getProjectSession()
          ?.drafts()
          .changes()
          .some(
            ({ key, content }) =>
              key === `logic:${logic}` && content !== snapshot.value?.read(key)?.content,
          ),
      current: () => !retired && input.creating(),
      reveal: (at) => {
        void reveal(at.logic, at.line);
      },
      stopped: () => {
        editor.open("debug:variables");
      },
    }));
  }
  /** For what goes on without the debugger; the app's own notice says that a part is missing. */
  function loadQuietly(current?: () => boolean): Promise<WorkspaceDebug | undefined> {
    return load(current).catch(() => undefined);
  }
  async function toggleBreakpoint(key: string, line: number, column?: number): Promise<void> {
    const controller = await load();
    if (!controller) return;
    const logic = Number(key.slice(6));
    const running = controller.state.epoch ? controller.runningSource(logic) : undefined;
    const exact = running !== undefined && logicEditors.get(key)?.displayedSource() === running;
    if (running !== undefined && !exact && controller.stopped.value) {
      controller.state.error = "Show running source to set a breakpoint in this build.";
      editor.open("debug:breakpoints");
      return;
    }
    await controller.toggle(logic, line, column, exact);
  }
  editor.debugCommand.value = async (action) => {
    if (!input.creating()) return;
    const key = editor.selected.value;
    const cursor = key ? logicEditors.get(key)?.cursor() : undefined;
    if (action === "breakpoint") {
      if (key?.startsWith("logic:") && cursor)
        await toggleBreakpoint(key, cursor.lineNumber, cursor.column);
      return;
    }
    const controller = await load();
    if (!controller || !input.creating()) return;
    await controller.run(async () => {
      if (action === "start") await controller.resume("continue");
      else if (action === "stop") await controller.stop();
      else await controller.resume(action);
    });
  };
  editor.disableBreakpoints.value = async (disabled) => {
    if (debug.value) await debug.value.setDisabled(disabled);
    else remember(points, disabled);
  };
  /** A breakpoint may stop the game. */
  const breakpoints = () =>
    !editor.breakpointsDisabled.value && points.some((point) => point.enabled);
  /** Without the debugger's files the game still updates; its breakpoints wait for a reload. */
  async function armRun(current: () => boolean): Promise<void> {
    if (loading) await loading.catch(() => {});
    if (retired || !current()) return;
    const controller = debug.value ?? (breakpoints() ? await loadQuietly(current) : undefined);
    if (controller && !retired && current()) await controller.start();
  }
  watch(
    () => debug.value?.status.value ?? "",
    (status) => {
      editor.debugStatus.value = status;
    },
  );
  watch(
    () => debug.value?.state.epoch ?? 0,
    (epoch) => {
      editor.debugging.value = epoch > 0;
    },
  );
  // On reload the workspace can mount before its project session is attached.
  // Start loading saved breakpoints with that session as their owner.
  // An edit that goes away counts too: a breakpoint may wait for it.
  watch(
    [snapshot, input.creating, editor.changeCount, gameState, debug],
    ([current, creating], [before, created]) => {
      if (debug.value) debug.value.refresh(current !== before || creating !== created);
      else if (current && points.length && engine.currentGame()?.projectId === project)
        void loadQuietly();
    },
    { immediate: true },
  );
  watch(
    () => debug.value?.state.error,
    (error) => {
      if (error) editor.open("problems");
    },
  );
  // An Update that starts a room says that it stopped before its LOGIC is the text on screen.
  let located: unknown;
  watch(
    [engine.gameStop, editor.busy, snapshot],
    async ([stop, busy]) => {
      if (stop !== located) editor.stoppedLine.value = undefined;
      const { logic, pc } = stop?.fault ?? {};
      const image = snapshot.value?.lastAdmissibleBuild;
      if (stop === located || busy || logic === undefined || pc === undefined || !image) return;
      located = stop;
      try {
        const { imageLine } = await import("./workspaceDebug.ts");
        if (engine.gameStop.value === stop)
          editor.stoppedLine.value = imageLine(image, input.profile(), logic, pc);
      } catch {
        /* The notice names the LOGIC alone. */
      }
    },
    { immediate: true },
  );
  watch(
    editor.selected,
    (key) => {
      if (key === "problems" || key?.startsWith("debug:")) void loadQuietly();
    },
    { immediate: true },
  );
  onBeforeUnmount(() => {
    retired = true;
    debug.value?.dispose();
    editor.debugCommand.value = undefined;
    editor.disableBreakpoints.value = undefined;
    editor.breakpointsDisabled.value = false;
    editor.debugging.value = false;
    editor.debugStatus.value = "";
  });
  return { debug, logicEditors, reveal, toggleBreakpoint, breakpoints, armRun };
}
