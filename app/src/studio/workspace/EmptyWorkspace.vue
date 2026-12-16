<script setup lang="ts">
/**
 * A stored game with no start-up LOGIC yet. It cannot run, so Create shows
 * its frame around an empty game screen: the same bar, parts list, game
 * area and editor side as a game with rooms, with the first steps inside
 * the screen.
 */
import "./workspace.css";
import { frameTask } from "../../ui/frameTask.ts";
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef } from "vue";
import {
  emptyStageBootFailure,
  emptyStageSession,
  openPlayableProject,
} from "../../home/emptyStageSession.ts";
import { useOpenAgent } from "../../agent/openAgent.ts";
import { emptyWorkspaceChanges } from "./emptyWorkspace.ts";
import { useGameLibrary } from "../../library/useGameLibrary.ts";
import { useEngineApi } from "../../engine/engineContext.ts";
import { useShellBridge } from "../../shell/shellBridge.ts";
import { useShell } from "../../shell/useShell.ts";
import { useCreateWorkspace } from "../../shell/useCreateWorkspace.ts";
import { useWorkspaceEditor } from "../../shell/workspaceEditor.ts";
import PlayBar from "../../shell/PlayBar.vue";
import PartsList from "./PartsList.vue";
import { workspaceParts } from "../host/workspaceParts.ts";
import UiButton from "../../ui/UiButton.vue";
import { emptyProject } from "../../home/emptyProjectRoute.ts";
import type { CachedGameData } from "../../project/gameTypes.ts";
import { gameHash } from "../../shell/shellRoute.ts";
import { sameProjectContent } from "../../../../src/authoring/projectContent.ts";
import {
  prepareStateBinding,
  type StateBindingError,
  type StateBindingInput,
} from "./stateBindings.ts";
const { project } = defineProps<{ project: CachedGameData }>();
const engine = useEngineApi();
const shell = useShell();
const bridge = useShellBridge();
const library = useGameLibrary();
const bootFailed = computed(() => emptyStageBootFailure.value === project);
const editor = useWorkspaceEditor();
const workspace = useCreateWorkspace();
const groups = workspaceParts({ keys: [], rooms: [], currentRoom: null });
const busy = ref(false);
const error = ref("");
let active = true;
const openAgent = useOpenAgent();
/** The tab each section's + lands on once the first room exists. */
const OPEN_TAB: Record<string, string> = {
  "GAME STATE": "state",
  "SHARED LOGIC": "logic:0",
  PICTURES: "picture:1",
  OBJECTS: "inventory",
  WORDS: "words",
};
async function start(
  action: "room" | "boilerplate",
  openKey?: string,
  named?: StateBindingInput,
): Promise<StateBindingError | undefined> {
  if (busy.value) return { field: "name", message: "Wait for the game to finish opening." };
  busy.value = true;
  error.value = "";
  try {
    const session = await emptyStageSession(project);
    if (!session || !active) throw new Error("Open the game to continue editing.");
    const drafts = named && session.drafts();
    if (drafts) await drafts.ready;
    if (!active || session.closed) throw new Error("Open the game to continue editing.");
    const readBindings = () => session.workingSnapshot().read("bindings")?.content;
    const existing = named ? readBindings() : undefined;
    const changes = [...emptyWorkspaceChanges(action)];
    let namedBindings: string | undefined;
    if (named) {
      const prepared = prepareStateBinding(existing, named);
      if ("error" in prepared) return prepared.error;
      namedBindings = prepared.content;
      const index = changes.findIndex((change) => change.key === "bindings");
      changes[index] = { key: "bindings", content: namedBindings };
    }
    const openTab = openKey ?? (action === "room" ? "picture:1" : undefined);
    if (openTab) {
      localStorage.setItem(
        `monotio_agi.workspaceTabs.${project.projectId}`,
        JSON.stringify({ tabs: [openTab], selected: openTab }),
      );
    }
    if (action === "room")
      localStorage.setItem(`monotio_agi.workspaceRename.${project.projectId}`, "1");
    const result = await session.submit({
      proposal: session.model.propose(session.model.capture(), "Added a room", changes),
      label: action === "room" ? "Added a room" : "Used Boilerplate",
      origin: "template",
      author: "creator",
      ...(named && {
        beforeCommit() {
          if (!active || session.closed || !sameProjectContent(readBindings(), existing))
            throw new Error("The bindings changed. Try adding the name again.");
        },
      }),
    });
    if (result.status !== "committed")
      throw new Error("The first room could not build. Retry to add it.");
    if (
      drafts &&
      namedBindings !== undefined &&
      drafts
        .changes()
        .some(({ key, content }) => key === "bindings" && sameProjectContent(content, existing))
    ) {
      drafts.stageTransaction([{ key: "bindings", content: namedBindings }]);
      await drafts.flush();
    }
    await session.flush();
    if (session.saveStatus().state !== "saved") throw new Error(session.saveStatus().message);
    if (!active || session.closed) return;
    await openPlayableProject({ engine, library, shell, projectId: project.projectId });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    if (named) return { field: "name", message };
    error.value = message;
  } finally {
    busy.value = false;
  }
}
const stage = useTemplateRef("stage");
onMounted(() => {
  if (!document.activeElement || document.activeElement === document.body) {
    stage.value?.focus({ preventScroll: true });
  }
});
onBeforeUnmount(() => {
  active = false;
});
function goHome(): void {
  emptyProject.value = null;
  history.pushState(null, "", location.pathname + location.search);
}
function reloadProject(): void {
  history.replaceState(null, "", gameHash("create", project.projectId));
  location.reload();
}
/** Persist the shared split once, after the splitter settles. */
const resizeFrame = frameTask();
const draftSplit = ref<number>();
let endResize: (() => void) | undefined;
onBeforeUnmount(() => {
  endResize?.();
  resizeFrame.cancel();
});
function resize(event: PointerEvent): void {
  endResize?.();
  const target = event.currentTarget as HTMLElement;
  const host = target.parentElement!;
  const area = host.getBoundingClientRect();
  const left = host.querySelector(".parts-list")?.getBoundingClientRect().width ?? 0;
  const right = parseFloat(getComputedStyle(host).paddingRight) || 0;
  const usableWidth = Math.max(1, area.width - left - right);
  target.setPointerCapture(event.pointerId);
  let value = editor.effectiveSplit.value;
  const move = (e: PointerEvent) => {
    value = Math.max(
      25,
      Math.min(
        75,
        editor.stackedLayout.value
          ? (100 * (e.clientY - area.top)) / area.height
          : (100 * (e.clientX - area.left - left)) / usableWidth,
      ),
    );
    resizeFrame.schedule(() => {
      draftSplit.value = value;
    });
  };
  const stop = (event?: PointerEvent) => {
    if (event?.type === "pointerup") move(event);
    resizeFrame.cancel();
    editor.resize(value);
    draftSplit.value = undefined;
    target.removeEventListener("pointermove", move);
    target.removeEventListener("pointerup", stop);
    target.removeEventListener("pointercancel", stop);
    target.removeEventListener("lostpointercapture", stop);
    endResize = undefined;
  };
  endResize = stop;
  target.addEventListener("pointermove", move);
  target.addEventListener("pointerup", stop);
  target.addEventListener("pointercancel", stop);
  target.addEventListener("lostpointercapture", stop);
}
</script>

<template>
  <section
    ref="stage"
    class="empty-project"
    tabindex="-1"
    aria-label="Create"
    data-testid="empty-project-stage"
  >
    <PlayBar
      :blank="project.title"
      :settings-open="false"
      @exit="goHome"
      @agent="openAgent()"
      @help-guide="bridge.openHelp()"
      @keyboard-shortcuts="bridge.openHelp('shortcuts')"
      @settings="bridge.openSettings"
    />
    <div
      class="shell-body shell-body--workspace shell-body--create"
      :class="{
        'shell-body--stacked': editor.stackedLayout.value,
        'shell-body--no-editor': editor.phoneFrame.value,
        'shell-body--fold-left': !editor.phoneFrame.value && workspace.collapsed.left,
      }"
      :style="{
        '--workspace-game': `minmax(var(--workspace-game-min), ${draftSplit ?? editor.effectiveSplit.value}fr)`,
        '--workspace-edit': `minmax(var(--workspace-edit-min), ${100 - (draftSplit ?? editor.effectiveSplit.value)}fr)`,
      }"
    >
      <PartsList
        v-show="editor.phoneFrame.value || !workspace.collapsed.left || editor.partsOpen.value"
        :class="{ 'parts-list--open': editor.partsOpen.value }"
        :groups="groups"
        :selected="undefined"
        :thumbnails="{}"
        @open="(key) => start('room', key)"
        @add="(label) => start('room', OPEN_TAB[label])"
        :name-state="(input) => start('room', 'state', input)"
      />
      <div class="play-area">
        <div class="stage">
          <div class="screen">
            <div class="empty-start">
              <p role="status">{{ bootFailed ? "Game saved" : "Nothing to play yet." }}</p>
              <div v-if="!bootFailed" class="empty-actions">
                <UiButton
                  variant="primary"
                  :disabled="busy"
                  data-testid="empty-add-room"
                  @click="start('room')"
                  >Add a room</UiButton
                ><UiButton
                  :disabled="busy"
                  data-testid="empty-boilerplate"
                  @click="start('boilerplate')"
                  >Use Boilerplate</UiButton
                >
              </div>
              <p v-if="error" role="alert">{{ error }}</p>
              <p v-else-if="bootFailed" role="alert">
                Reload to open it.
                <UiButton size="sm" @click="reloadProject">Reload</UiButton>
              </p>
            </div>
          </div>
        </div>
        <div class="workspace-game-bar"></div>
      </div>
      <template v-if="!editor.phoneFrame.value">
        <div
          class="workspace-splitter"
          role="separator"
          :aria-label="editor.stackedLayout.value ? 'Editor height' : 'Editor width'"
          :aria-orientation="editor.stackedLayout.value ? 'horizontal' : 'vertical'"
          tabindex="0"
          :aria-valuenow="Math.round(editor.effectiveSplit.value)"
          aria-valuemin="25"
          aria-valuemax="75"
          @pointerdown="resize"
          @keydown.left.prevent="editor.resize(editor.effectiveSplit.value - 2)"
          @keydown.right.prevent="editor.resize(editor.effectiveSplit.value + 2)"
          @keydown.up.prevent="editor.resize(editor.effectiveSplit.value - 2)"
          @keydown.down.prevent="editor.resize(editor.effectiveSplit.value + 2)"
        ></div>
        <section class="workspace-editor" aria-label="Editor">
          <header class="workspace-editor__header"></header>
          <div class="workspace-editor__surface"></div>
          <footer class="workspace-status"></footer>
        </section>
      </template>
    </div>
  </section>
</template>

<style scoped>
.empty-project {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: var(--layout-height, 100dvh);
}
.empty-project:focus:not(:focus-visible) {
  outline: none;
}
.empty-project:focus-visible {
  outline: var(--focus-ring);
  outline-offset: -2px;
}
.empty-project > .shell-body {
  display: grid;
  flex: 1;
  min-height: 0;
}
/* The game screen's place and size, as PlayArea.vue fits it; nothing runs on it. */
.play-area {
  flex: 1;
  min-width: 0;
  min-height: 0;
}
.stage {
  container-type: size;
  position: relative;
  display: grid;
  place-items: center;
  flex: 1 1 0;
  width: 100%;
  min-height: 0;
  box-sizing: border-box;
}
.screen {
  display: grid;
  place-items: center;
  width: min(100cqw, 100cqh * var(--game-ratio));
  aspect-ratio: var(--game-aspect);
  box-sizing: border-box;
  padding: var(--space-4);
  overflow: auto;
  background: var(--agi-0);
  box-shadow: 0 0 0 1px var(--hairline);
  color: var(--ink-2);
  text-align: center;
  font: var(--text-sm) / var(--leading) var(--font-sans);
}
.empty-start p {
  margin: 0 0 var(--space-4);
}
.empty-start p[role="alert"] {
  margin: var(--space-4) 0 0;
  color: var(--warn);
}
.empty-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: var(--space-3);
}
/* Phones hold the screen at the top with a gutter, as a phone game shows it. */
@media (max-width: 600px) {
  .stage {
    align-items: start;
    padding: var(--space-3) var(--space-5) 0;
  }
}
/* The bar under the screen keeps its height with nothing in it yet. */
.workspace-game-bar {
  min-height: 35px;
  box-sizing: border-box;
}
</style>
