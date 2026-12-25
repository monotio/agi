<script setup lang="ts">
/**
 * The game stands still: in a room nobody has made yet, or, in Create, at an error. In Play
 * the ways out are the last save point and, where that leads here again, a
 * fresh start. In Create it is the room's Launch, as the top bar runs it, until
 * the person chooses Play: then Play's own two ways out lead there.
 */
import { computed, ref } from "vue";
import { numberedSlot } from "../../../src/logic/numberedLabels.ts";
import UiButton from "../ui/UiButton.vue";
import UiToast from "../ui/UiToast.vue";
import { useEngineApi } from "../engine/engineContext.ts";
import { gameStorageKey } from "../project/gameTypes.ts";
import { useAiSettings } from "../settings/useAiSettings.ts";
import { useShell } from "../shell/useShell.ts";
import { useWorkspaceEditor } from "../shell/workspaceEditor.ts";

const engine = useEngineApi();
const { state } = engine;
const { llmConfig } = useAiSettings();
const shell = useShell();
const editor = useWorkspaceEditor();
const creating = computed(() => shell.mode.value === "create");
const room = computed(() => state.returnRoom ?? engine.gameStop.value?.unbuiltRoom ?? null);
/** What the game met, and where in its LOGIC. */
const fault = computed(() => {
  const stop = engine.gameStop.value;
  if (!stop?.fault || !creating.value || room.value !== null) return null;
  const { logic } = stop.fault;
  const line = editor.stoppedLine.value;
  const missing = /^Error: (logic|picture|view|sound) resource (\d+) not in container$/.exec(
    stop.message,
  );
  const reason = missing
    ? `${numberedSlot(missing[1]!, Number(missing[2]))} is missing`
    : stop.message.replace(/^Error: /, "").replace(/\.$/, "");
  const at =
    logic === undefined
      ? ""
      : ` at ${numberedSlot("logic", logic)}${line === undefined ? "" : `, line ${line}`}`;
  return { logic, line, text: `The game stopped${at}: ${reason}.` };
});
const leaving = ref(false);
async function startOver(): Promise<void> {
  const game = engine.currentGame();
  if (!game) return;
  await engine.resumeAudio();
  await engine.startOver(game.progressTarget?.locator ?? gameStorageKey(game), llmConfig());
}
async function leave(way: () => Promise<unknown>): Promise<void> {
  leaving.value = true;
  try {
    await editor.flush.value?.();
    await way();
    shell.setMode("play");
  } catch (error) {
    state.entryProblem = error instanceof Error ? error.message : String(error);
  } finally {
    leaving.value = false;
  }
}
/** A game that stopped before its first room has no room to start. */
function restart(): void {
  if (editor.actionRoom.value === undefined) void editor.startFromBeginning();
  else void editor.update.value?.();
}
</script>

<template>
  <UiToast
    v-if="!state.historyView.active && (room !== null || fault)"
    tone="warn"
    :data-testid="fault ? 'game-stopped-note' : 'unbuilt-room-note'"
  >
    <span v-if="fault">{{ fault.text }}</span>
    <span v-else>{{ creating ? `Room ${room}` : "This room" }} isn't built yet.</span>
    <UiButton
      v-if="fault?.logic !== undefined"
      size="sm"
      @click="editor.openLine(`logic:${fault.logic}`, fault.line ?? 1)"
      >Go to error</UiButton
    >
    <template v-if="!creating || state.returnRoom !== null">
      <UiButton size="sm" :disabled="leaving" @click="leave(engine.reloadFromStorage)"
        >Go back</UiButton
      >
      <UiButton size="sm" :disabled="leaving" @click="leave(startOver)">Start over</UiButton>
    </template>
    <UiButton
      v-else-if="!editor.readOnly.value"
      size="sm"
      :disabled="editor.busy.value"
      @click="restart"
      >{{ editor.changeCount.value > 0 ? "Update and restart" : "Restart" }}</UiButton
    >
  </UiToast>
</template>
