<script setup lang="ts">
/** The existing Create shell's adapter; commands and choosers stay host-independent. */
import { VOCABULARY } from "../../../../src/vocabulary.ts";
import { nextTick, onMounted, onScopeDispose, shallowRef, ref, watch } from "vue";
import { useEngineApi } from "../../engine/engineContext.ts";
import { useShell } from "../useShell.ts";
import { useCreateWorkspace } from "../useCreateWorkspace.ts";
import { useShellBridge } from "../shellBridge.ts";
import { useWorkspaceEditor } from "../workspaceEditor.ts";
import { openExplainer } from "../../ui/explain.ts";
import CommandPalette from "./CommandPalette.vue";
import QuickOpen from "./QuickOpen.vue";
import { emptyCommandContext } from "./commandContext.ts";
import type { CommandContext, CommandRegistry } from "./commandRegistry.ts";
import { launchAction, launchName } from "../launchAction.ts";
import { registerDefaultCommands } from "./defaultCommands.ts";
import { useFocusZones, type FocusZone } from "./useFocusZones.ts";

const props = defineProps<{ registry: CommandRegistry }>();
const emit = defineEmits<{ "focus-game": []; "zone-change": [] }>();
const workspace = useCreateWorkspace();
const shell = useShell();
const editor = useWorkspaceEditor();
const bridge = useShellBridge();
const engine = useEngineApi();
const palette = ref(false);
const quickOpen = ref(false);
const origin = shallowRef<CommandContext>(emptyCommandContext());

const SELECTORS: Record<FocusZone, string> = {
  parts: '.parts-list, .create-dock--left, [data-testid="world-panel"]',
  editor: '[data-testid="workspace-editor"]',
  game: ".play-area",
  panel:
    '[data-testid="workspace-problems"], [data-testid="dock-panel-activity"], [data-testid="dock-panel-inspect"]',
  agent: ".agent-host",
};
function roots(): ReadonlyMap<FocusZone, HTMLElement> {
  const zones = new Map<FocusZone, HTMLElement>();
  for (const [name, selector] of Object.entries(SELECTORS)) {
    const root = [...document.querySelectorAll<HTMLElement>(selector)].find(
      (element) => element.getClientRects().length > 0 && !element.closest("[inert]"),
    );
    if (root) zones.set(name as FocusZone, root);
  }
  return zones;
}
const zones = useFocusZones(roots);
watch(zones.active, () => emit("zone-change"));

function context(): CommandContext {
  const target = document.activeElement;
  const zone = zones.zoneFor(target);
  const textInputFocus =
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target.matches("input, textarea, select, [role='textbox']") ||
      !!target.closest(".monaco-editor"));
  return {
    agentFocus: zone === "agent",
    editorFocus: zone === "editor",
    gameFocus: zone === "game",
    textInputFocus,
    dialogOpen: !!document.querySelector("dialog[open]"),
    debugging: editor.debugging.value,
    debugPaused: !!editor.debugStatus.value,
    runLabel: launchAction({
      pending: editor.changeCount.value > 0,
      launch: editor.selectedLaunch.value,
      launchName: launchName(editor.selectedLaunch.value, editor.launchChoices.value),
      room: editor.actionRoomName.value,
      here: engine.roomMap.currentRoom.value === editor.actionRoom.value,
    }).label,
  };
}
function blocksGame(event: KeyboardEvent): boolean {
  return (
    event.defaultPrevented ||
    context().dialogOpen ||
    zones.zoneFor(document.activeElement) !== "game"
  );
}
function focusGame(): void {
  if (zones.focus("game")) emit("focus-game");
}
function showChooser(mode: "palette" | "parts"): void {
  origin.value = context();
  palette.value = mode === "palette";
  quickOpen.value = mode === "parts";
}
async function play(): Promise<void> {
  await editor.update.value?.();
}
let agentOrigin: HTMLElement | null = null;
function returnFromAgent(): void {
  if (agentOrigin?.isConnected && agentOrigin.getClientRects().length) agentOrigin.focus();
  else if (!zones.focus("editor")) focusGame();
}
editor.returnFromAgent.value = returnFromAgent;
function agent(): void {
  if (engine.state.powerUp.open) {
    engine.closePowerUp();
    void nextTick().then(returnFromAgent);
    return;
  }
  if (
    document.activeElement instanceof HTMLElement &&
    zones.zoneFor(document.activeElement) !== "agent"
  )
    agentOrigin = document.activeElement;
  workspace.showPanel("agent");
  shell.openRemix();
  void nextTick().then(() => {
    document.querySelector<HTMLElement>(".agent-host textarea, .agent-host input")?.focus();
  });
}
const offDefaults = registerDefaultCommands(props.registry, {
  run: () => (editor.debugStatus.value ? editor.debugCommand.value?.("start") : play()),
  stop: () => editor.debugCommand.value?.("stop"),
  breakpoint: () => editor.debugCommand.value?.("breakpoint"),
  stepOver: () => editor.debugCommand.value?.("over"),
  stepInto: () => editor.debugCommand.value?.("into"),
  stepOut: () => editor.debugCommand.value?.("out"),
  quickOpen: () => showChooser("parts"),
  palette: () => showChooser("palette"),
  parts: workspace.toggleParts,
  panel: () => {
    if (editor.selected.value === "problems") editor.close("problems");
    else editor.open("problems");
  },
  undo: () => editor.step("undo"),
  redo: () => editor.step("redo"),
  agent,
  play,
  focusGame,
  nextZone: () => zones.cycle(),
  previousZone: () => zones.cycle(-1),
});
const offUpdateRestart = props.registry.register({
  id: "game.update-restart",
  title: "Update and restart room",
  category: "Game",
  keys: [{ key: "Mod+Shift+Enter", textInput: true, game: true }],
  when: (c) => !c.dialogOpen,
  run: () => editor.update.value?.(true),
});
const offMap = props.registry.register({
  id: "map.open",
  title: "Open map",
  category: "Game",
  when: (c) => !c.dialogOpen,
  run: () => engine.roomMap.openMap({ experience: "create" }),
});
const offHelp = props.registry.register({
  id: "help.shortcuts",
  title: "Keyboard shortcuts",
  category: "Help",
  when: (c) => !c.dialogOpen,
  run: () => bridge.openHelp("shortcuts"),
});
const offHistory = props.registry.register({
  id: "workspace.history",
  title: "History",
  category: "Workspace",
  when: (c) => !c.dialogOpen,
  run: () => {
    editor.history.value = !editor.history.value;
  },
});
const offLayout = props.registry.register({
  id: "workspace.layout",
  title: "Toggle side-by-side",
  category: "Workspace",
  when: (c) => !c.dialogOpen && !editor.narrowFrame.value && !editor.phoneFrame.value,
  run: () =>
    editor.setSplitAxis(editor.splitAxis.value === "horizontal" ? "vertical" : "horizontal"),
});
const offDetails = props.registry.register({
  id: "game.details",
  title: "Game details",
  category: "Game",
  when: (c) => !c.dialogOpen && editor.openGameDetails.value !== undefined,
  run: () => editor.openGameDetails.value?.(),
});
// Local popovers and nested dialogs keep Escape; the chooser is the only surface this adapter dismisses.
const offEscape = props.registry.register({
  id: "overlay.close",
  title: "Close popover",
  keys: [{ key: "Escape", textInput: true, game: true }],
  when: () =>
    (palette.value || quickOpen.value) &&
    openExplainer.value === null &&
    document.activeElement?.closest("dialog")?.classList.contains("keyboard-chooser") === true,
  run: () => {
    palette.value = false;
    quickOpen.value = false;
  },
});

// Browsers keep Mod+W to close the tab; closing an editor uses ×, Delete on a focused tab, or the command palette.
const offClose = props.registry.register({
  id: "editor.close",
  title: VOCABULARY.closeEditor.label,
  when: (c) => !c.dialogOpen && editor.selected.value !== undefined,
  run: () => {
    if (editor.selected.value) editor.close(editor.selected.value);
  },
});
const offFocus = props.registry.register({
  id: "editor.focus",
  title: "Focus",
  keys: [{ key: "Mod+K Z", textInput: true, game: true }],
  when: (c) => !c.dialogOpen && editor.selected.value !== undefined,
  run: editor.toggleFocus,
});
/**
 * Quick open takes the keyboard to the part it opens: left in the game, Tab would stay there.
 * PICTURE and VIEW take it themselves, once they show.
 */
const provideParts = () => [
  ...editor.parts.value.map((part) => ({
    ...part,
    run: () => {
      part.run?.();
      if (!editor.studioFocusFor(part.id)) void nextTick().then(() => zones.focus("editor"));
    },
  })),
  {
    id: "map.open",
    title: "Open map",
    run: () => props.registry.execute("map.open"),
  },
];
let offDispatcher: (() => void) | undefined;
const onFocus = (event: FocusEvent): void => {
  const target = event.target instanceof Node ? event.target : null;
  if (target instanceof HTMLElement && zones.zoneFor(target) === "editor") agentOrigin = target;
  zones.track(target);
};
/** Create saves by itself, so the browser's Save page window would only offer the wrong file. */
function keepPageWindowClosed(event: KeyboardEvent): void {
  if (
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === "s"
  )
    event.preventDefault();
}
onMounted(() => {
  offDispatcher = props.registry.mount(window);
  // After every other handler: a game may answer Ctrl+S itself.
  window.addEventListener("keydown", keepPageWindowClosed);
  document.addEventListener("focusin", onFocus);
  zones.track(document.activeElement);
});
onScopeDispose(() => {
  offDispatcher?.();
  document.removeEventListener("focusin", onFocus);
  window.removeEventListener("keydown", keepPageWindowClosed);
  offDefaults();
  offUpdateRestart();
  offHelp();
  offHistory();
  offLayout();
  offDetails();
  offMap();
  offFocus();
  offClose();
  offEscape();
  zones.dispose();
  if (editor.returnFromAgent.value === returnFromAgent) editor.returnFromAgent.value = undefined;
});
defineExpose({ context, blocksGame });
</script>

<template>
  <CommandPalette v-if="palette" v-model:open="palette" :registry="registry" :context="origin" />
  <QuickOpen
    v-if="quickOpen"
    v-model:open="quickOpen"
    :registry="registry"
    :context="origin"
    :provider="provideParts"
  />
  <span class="focus-zone-announcement" role="status" aria-live="polite" aria-atomic="true">{{
    zones.announcement.value
  }}</span>
</template>

<style scoped>
:global([data-focus-zone-active]:is(:focus-visible, :has(:focus-visible))) {
  outline: 2px solid var(--focus);
  outline-offset: -2px;
}
.focus-zone-announcement {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
  border: 0;
}
</style>
