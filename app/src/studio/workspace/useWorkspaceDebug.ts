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
  const project = engine.currentGame()?.projectId;
  const storageKey = project ? `monotio_agi.workspaceBreakpoints.${project}` : undefined;
  let points: DebugBreakpointSpec[] = [];
  try {
    const saved = JSON.parse(storageKey ? (localStorage.getItem(storageKey) ?? "null") : "null");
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
      if (storageKey)
        localStorage.setItem(storageKey, JSON.stringify({ breakpoints: points, disabled }));
    } catch {
      /* Keep this session's breakpoints when storage is unavailable. */
    }
  }
  async function reveal(logic: number, line: number): Promise<void> {
    const key = `logic:${logic}`;
    if (!snapshot.value?.keys.includes(key)) return;
    if (editor.selected.value !== key) editor.open(key);
    await nextTick();
    logicEditors.get(key)?.navigate(line);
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
      waits: (logic) =>
        // An attached debugger ends the recording of a game test.
        engine.state.recording.active ||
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
    if (running !== undefined && logicEditors.get(key)?.displayedSource() !== running) {
      if (controller.stopped.value) {
        controller.state.error = "Show running source to set a breakpoint in this build.";
        editor.open("debug:breakpoints");
        return;
      }
      // The lines on screen reach the game with the next Update, and the breakpoints with them.
      await controller.runNext(controller.stop);
    }
    await controller.runNext(() => controller.toggle(logic, line, column));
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
    if (debug.value) await debug.value.run(() => debug.value!.setDisabled(disabled));
    else remember(points, disabled);
  };
  /** Without the debugger's files the game still updates; its breakpoints wait for a reload. */
  async function armRun(current: () => boolean): Promise<void> {
    if (loading) await loading.catch(() => {});
    if (retired || !current()) return;
    const breakpoints = debug.value?.state.breakpoints ?? points;
    if (!editor.breakpointsDisabled.value && breakpoints.some((point) => point.enabled)) {
      const controller = await loadQuietly(current);
      if (controller && !retired && current()) await controller.start();
    } else if (debug.value?.state.epoch) await debug.value.stop();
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
    [snapshot, editor.changeCount],
    ([current]) => {
      if (debug.value) debug.value.refresh();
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
  watch(input.creating, (creating) => {
    if (!creating) void debug.value?.stop().catch(() => {});
  });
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
  return { debug, logicEditors, reveal, toggleBreakpoint, armRun };
}
