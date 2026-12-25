<script setup lang="ts">
import { computed } from "vue";
import { useWorkspaceEditor } from "./workspaceEditor.ts";
import { useEngineApi } from "../engine/engineContext.ts";
import ActionMenu from "../ui/ActionMenu.vue";
import UiButton from "../ui/UiButton.vue";
import UiDialog from "../ui/UiDialog.vue";
import UiIcon from "../ui/UiIcon.vue";
import { launchAction, launchName } from "./launchAction.ts";
const editor = useWorkspaceEditor();
const engine = useEngineApi();
const discardOpen = editor.discardAsked;
const selectedName = computed(() =>
  launchName(editor.selectedLaunch.value, editor.launchChoices.value),
);
const actionFor = (pending: boolean) =>
  launchAction({
    pending,
    beginning: editor.actionBeginning.value,
    launch: editor.selectedLaunch.value,
    launchName: selectedName.value,
    room: editor.actionRoomName.value,
    here: engine.roomMap.currentRoom.value === editor.actionRoom.value,
  });
const action = computed(() => actionFor(editor.changeCount.value > 0));
/** The words of the other state, which the button keeps room for. */
const other = computed(() => {
  const { text, launch } = actionFor(!editor.changeCount.value);
  return launch ? `${text} · ${launch}` : text;
});
async function discardChanges(sure = false): Promise<void> {
  try {
    await editor.discardDrafts.value?.(sure);
    if (sure) discardOpen.value = false;
  } catch (cause) {
    editor.error.value = cause instanceof Error ? cause.message : String(cause);
  }
}
</script>
<template>
  <div class="workspace-action">
    <UiButton
      size="sm"
      :variant="action.icon === 'update' ? 'primary' : 'secondary'"
      data-testid="workspace-update"
      :disabled="
        editor.busy.value || editor.readOnly.value || editor.actionRoom.value === undefined
      "
      :aria-label="action.label"
      :title="`${action.label} (F5 / ⌘↵ / Ctrl+Enter)`"
      @click="editor.update.value?.()"
      ><span class="workspace-action__label" :class="{ 'is-update': action.icon === 'update' }"
        ><UiIcon :name="action.icon" :size="14" :stroke-width="2.5" /><span
          class="workspace-action__room"
          :data-other="other"
          >{{ action.text
          }}<span v-if="action.launch" class="workspace-action__launch">
            · {{ action.launch }}</span
          ></span
        ></span
      ></UiButton
    >

    <ActionMenu
      label="Launch options"
      test-id="workspace-update-menu"
      icon-only
      size="sm"
      :disabled="
        editor.busy.value || editor.readOnly.value || editor.actionRoom.value === undefined
      "
    >
      <button
        v-for="choice in [
          { id: 'carry', name: 'Carry over' },
          { id: 'my-game', name: 'From my game' },
          { id: 'beginning', name: 'From the beginning' },
          ...editor.launchChoices.value,
        ]"
        :key="choice.id"
        type="button"
        role="menuitem"
        :aria-label="choice.name"
        :aria-current="editor.selectedLaunch.value === choice.id ? 'true' : undefined"
        @click="editor.selectLaunch.value?.(choice.id)"
      >
        <span aria-hidden="true">{{ editor.selectedLaunch.value === choice.id ? "✓" : "" }}</span>{{
          choice.name
        }}
      </button>
      <div role="separator" />
      <button
        type="button"
        role="menuitemcheckbox"
        :aria-checked="editor.breakpointsDisabled.value"
        @click="editor.disableBreakpoints.value?.(!editor.breakpointsDisabled.value)"
      >
        <span aria-hidden="true">{{ editor.breakpointsDisabled.value ? "✓" : "" }}</span>
        Disable breakpoints
      </button>
      <button type="button" role="menuitem" @click="editor.requestLaunchEditor('new')">
        New launch…
      </button>
      <button type="button" role="menuitem" @click="editor.requestLaunchEditor('edit')">
        Edit launches…
      </button>
      <template v-if="editor.changeCount.value">
        <div role="separator" />
        <button type="button" role="menuitem" @click="editor.update.value?.(true)">
          Update and restart room
        </button>
        <button type="button" role="menuitem" @click="discardChanges()">Discard changes</button>
      </template>
    </ActionMenu>
    <UiDialog
      v-model:open="discardOpen"
      title="Discard changes?"
      description="Your parts return to the game's last update."
    >
      <template #footer
        ><UiButton variant="ghost" @click="discardOpen = false">Cancel</UiButton
        ><UiButton :disabled="editor.busy.value" @click="discardChanges(true)"
          >Discard changes</UiButton
        ></template
      >
    </UiDialog>
  </div>
</template>
<style scoped>
.workspace-action {
  display: inline-flex;
  flex-shrink: 0;
  gap: 2px;
}
.workspace-action__label {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  min-width: 0;
  max-width: 360px;
}
@media (max-width: 1360px) {
  .workspace-action__label {
    max-width: 240px;
  }
}
@media (max-width: 1120px) {
  .workspace-action__label {
    max-width: 170px;
  }
}
.workspace-action__room {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.workspace-action__launch {
  font-weight: var(--weight-medium);
}
/* Update and the room's name take turns, so the width holds for both. */
.workspace-action__room::after {
  content: attr(data-other);
  display: block;
  height: 0;
  overflow: hidden;
  visibility: hidden;
}
/* On a phone a long name gives way to the game's own. */
@media (max-width: 600px), (max-width: 959px) and (max-height: 440px) {
  .workspace-action > button {
    padding-inline: var(--space-3);
  }
  .workspace-action__label {
    max-width: clamp(14px, 100vw - 306px, 104px);
  }
  .workspace-action__room::after {
    content: none;
  }
  .workspace-action :deep(.action-menu__trigger) {
    width: var(--control-h-sm);
  }
}
/* The word Update is never cut: without room for both, its icon goes, then the word. */
@media (min-width: 352px) and (max-width: 371px) {
  .is-update > :first-child {
    display: none;
  }
}
@media (max-width: 351px) {
  .is-update > .workspace-action__room {
    display: none;
  }
}
</style>
