<script setup lang="ts">
import UiInput from "../ui/UiInput.vue";
import UiBanner from "../ui/UiBanner.vue";
/**
 * Create a game locally: the default way to start a new game without an AI
 * connection or a running worker. A title plus a selected manual seed is
 * committed straight to browser storage; `created` carries the durable project
 * identity so the parent can navigate and boot. A failed save keeps the
 * prepared candidate, so resubmitting with unchanged seed inputs retries the
 * same commit rather than minting another game. A landed save keeps it too:
 * resubmitting while the parent still navigates re-emits the stored project.
 */
import { defineAsyncComponent, onMounted, ref, useTemplateRef, watch } from "vue";
import { createNewGameChoice, NEW_GAME_CHOICES, type NewGameChoice } from "./newGameChoice.ts";
import UiButton from "../ui/UiButton.vue";
import UiChip from "../ui/UiChip.vue";
import UiField from "../ui/UiField.vue";
import UiIcon from "../ui/UiIcon.vue";
import aiThumbnail from "./ai-thumbnail.png";
import type { StarterKind } from "../../../src/authoring/starterProject.ts";
import type { ProjectId } from "../../../src/gameIdentity.ts";
import type { prepareLocalProject } from "../project/localProject.ts";

const {
  aiReady,
  aiUnavailable,
  aiValid,
  initialChoice = undefined,
  suggestedTitle = undefined,
} = defineProps<{
  aiReady: boolean;
  aiUnavailable: boolean;
  aiValid: boolean;
  initialChoice?: NewGameChoice | undefined;
  suggestedTitle?: string | undefined;
}>();
const emit = defineEmits<{
  created: [projectId: ProjectId, kind: StarterKind];
  ai: [title: string];
  choice: [value: NewGameChoice];
  /** A click or tap on a card. The arrow keys choose too, and keep the focus on the cards. */
  picked: [value: NewGameChoice];
  connect: [event: MouseEvent];
}>();
const TemplatePicture = defineAsyncComponent(() => import("./TemplatePicture.vue"));

const TITLE_MAX = 160;
type PreparedProject = ReturnType<typeof prepareLocalProject>;

const DEFAULT_TITLE = "My adventure";
const title = ref(DEFAULT_TITLE);
let autoTitle = DEFAULT_TITLE;
const choice = createNewGameChoice(initialChoice);
const { selected: kind, aiVisible } = choice;
watch(kind, (value) => {
  if (value) emit("choice", value);
});
watch(
  [() => suggestedTitle, aiVisible],
  ([suggested, isAi]) => {
    const trimmed = title.value.trim();
    const untouched = !trimmed || title.value === autoTitle;
    if (!untouched) return;
    const next = isAi && suggested ? suggested : DEFAULT_TITLE;
    title.value = next;
    autoTitle = next;
  },
  { immediate: true },
);
const saving = ref(false);
const titleError = ref("");
const error = ref("");
const warning = ref("");

const titleInput = useTemplateRef("titleInput");

/**
 * The candidate plus the inputs it was prepared from. `saved` marks a commit
 * that already landed: resubmitting the unchanged form re-emits its project
 * instead of minting another while the parent is still navigating to it.
 */
let prepared:
  { title: string; kind: StarterKind; candidate: PreparedProject; saved: boolean } | undefined;

watch(title, () => {
  titleError.value = "";
});

async function createGame(): Promise<void> {
  if (saving.value || !kind.value) return;
  const name = title.value.trim();
  if (!name) {
    titleError.value = "Enter a game title.";
    titleInput.value?.focus();
    return;
  }
  if (kind.value === "ai") {
    emit("ai", name);
    return;
  }
  saving.value = true;
  error.value = "";
  warning.value = "";
  try {
    if (!prepared || prepared.title !== name || prepared.kind !== kind.value) {
      // The seed compiler stays off the Play boot path: it loads on first
      // submit. A changed seed is safe to prepare again: only the initial
      // seed exists, no editable work yet.
      const { prepareLocalProject } = await import("../project/localProject.ts");
      prepared = {
        title: name,
        kind: kind.value,
        candidate: prepareLocalProject({ title: name, kind: kind.value }),
        saved: false,
      };
    }
    if (!prepared.saved) {
      const result = await prepared.candidate.save();
      prepared.saved = true;
      warning.value = result.warnings.includes("indexRepairPending")
        ? "Saved. The game list may be out of date until its index is repaired."
        : "";
    }
    emit("created", prepared.candidate.projectId, prepared.kind);
  } catch (reason) {
    const detail = String(reason)
      .replace(/^Error: /, "")
      .replace(/\.+$/, "");
    error.value = detail
      ? `Could not save the game: ${detail}. Try again.`
      : "Could not save the game. Try again.";
  } finally {
    saving.value = false;
  }
}

function focus(): void {
  titleInput.value?.focus();
}

function onChoiceKey(event: KeyboardEvent, value: NewGameChoice): void {
  const next = choice.key(value, event.key);
  if (!next) return;
  event.preventDefault();
  const group = (event.currentTarget as HTMLElement).parentElement;
  group?.querySelector<HTMLElement>(`[data-choice="${next}"]`)?.focus();
}
onMounted(focus);
defineExpose({ focus, select: choice.select });
</script>

<template>
  <form class="local-create" data-testid="local-create-form" @submit.prevent="createGame">
    <UiField
      v-slot="{ id, describedBy, invalid }"
      label="Name"
      class="namefield"
      :error="titleError || undefined"
    >
      <UiInput
        size="sm"
        :id
        ref="titleInput"
        v-model="title"
        :aria-describedby="describedBy"
        :aria-invalid="invalid || undefined"
        :maxlength="TITLE_MAX"
        :disabled="saving"
        required
        autocomplete="off"
        data-testid="local-create-title"
      />
    </UiField>
    <div class="templates" role="radiogroup" aria-label="Starting point">
      <button
        v-for="option in NEW_GAME_CHOICES"
        :key="option.value"
        type="button"
        role="radio"
        class="tpl"
        :aria-checked="kind === option.value"
        :tabindex="kind === option.value || (!kind && option.value === 'starter') ? 0 : -1"
        :disabled="saving"
        :data-choice="option.value"
        :data-testid="`local-create-kind-${option.value}`"
        @click="
          choice.select(option.value);
          emit('picked', option.value);
        "
        @keydown="onChoiceKey($event, option.value)"
      >
        <TemplatePicture v-if="option.value !== 'ai'" :kind="option.value" />
        <span v-else class="ai-art">
          <img
            :src="aiThumbnail"
            alt=""
            title="Knight's Trial, drawn by Claude Opus 5.5"
            width="320"
            height="168"
          />
          <UiIcon name="sparkles" :size="16" class="ai-mark" />
          <UiChip v-if="!aiReady" class="ai-need">Needs an AI key</UiChip>
        </span>
        <span class="tpl-b"
          ><strong>{{ option.title }}</strong
          ><span>{{ option.description }}</span></span
        >
      </button>
    </div>
    <slot v-if="aiVisible" name="ai" />
    <p
      v-if="warning"
      class="local-create__warning"
      role="status"
      data-testid="local-create-warning"
    >
      {{ warning }}
    </p>
    <UiBanner
      v-if="error"
      tone="danger"
      class="local-create__error"
      data-testid="local-create-error"
    >
      {{ error }}
    </UiBanner>
    <div v-if="kind" class="start-row" :class="{ 'start-row--ai': aiVisible }">
      <UiButton
        type="submit"
        variant="primary"
        :disabled="saving || (aiVisible && (!aiReady || !aiValid))"
        :data-testid="aiVisible ? 'boot-game' : 'local-create-submit'"
      >
        {{ saving ? "Creating…" : aiVisible ? "Create with AI" : "Start building" }}
      </UiButton>
      <template v-if="aiVisible && !aiReady">
        <span class="note" data-testid="create-ai-connect"
          >Needs an AI key. Connect one in Settings.</span
        >
        <UiButton
          :disabled="aiUnavailable"
          data-testid="connect-create-ai"
          @click="emit('connect', $event)"
          >Connect</UiButton
        >
      </template>
      <slot v-else-if="aiVisible" name="ai-note" />
    </div>
  </form>
</template>

<style scoped>
.local-create {
  display: grid;
  gap: var(--space-4);
}
.namefield {
  max-width: 420px;
}
.namefield input {
  font-weight: var(--weight-medium);
}
.templates {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--space-3);
}
.tpl {
  padding: 0;
  align-content: start;
  text-align: left;
  border-radius: var(--radius-lg);
  background: var(--surface-1);
  border: 1px solid var(--hairline);
  color: var(--ink);
  font: inherit;
  overflow: hidden;
  display: grid;
  cursor: pointer;
  transition:
    border-color var(--duration) var(--ease-out),
    transform var(--duration) var(--ease-out);
}
.tpl:hover {
  border-color: var(--hairline-strong);
  transform: translateY(-2px);
}
.tpl[aria-checked="true"] {
  border-color: var(--action);
  box-shadow: 0 0 0 1px var(--action);
}
.tpl-b {
  padding: var(--space-3) var(--space-4);
  display: grid;
  gap: var(--space-0);
}
.tpl-b strong {
  font-size: var(--text-md);
}
.tpl-b span {
  color: var(--ink-2);
  font-size: var(--text-sm);
}
/* A frame from a game that Create with AI made: app/test/home-thumbnails.test.ts names it. */
.ai-art {
  position: relative;
  aspect-ratio: 320 / 168;
}
.ai-art img {
  display: block;
  width: 100%;
  height: 100%;
  image-rendering: pixelated;
}
.ai-mark {
  position: absolute;
  left: var(--space-3);
  bottom: var(--space-3);
  padding: var(--space-1);
  color: var(--action);
  background: var(--surface-overlay);
  border: 1px solid var(--hairline);
  border-radius: var(--radius-sm);
}
.ai-need {
  position: absolute;
  top: var(--space-2);
  right: var(--space-2);
  background: var(--surface-overlay);
}
.start-row {
  display: flex;
  gap: var(--space-4);
  align-items: center;
}
/* The briefs run past a small screen, so the button waits at its bottom edge. */
.start-row--ai {
  position: sticky;
  bottom: 0;
  padding: var(--space-3) 0;
  border-top: 1px solid var(--hairline);
  background: var(--surface-0);
}
/* An open keyboard leaves about half a phone's height, and all of it goes to the writing. */
@media (max-width: 760px) and (max-height: 600px), (max-height: 480px) {
  .start-row--ai {
    position: static;
  }
}
.start-row :slotted(.note),
.note {
  color: var(--ink-2);
  font-size: var(--text-sm);
}
.local-create__warning {
  margin: 0;
  color: var(--warn);
  font-size: var(--text-sm);
}
.local-create__error {
  margin: 0;
}
@media (max-width: 760px) {
  .templates {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .start-row {
    flex-wrap: wrap;
  }
}
</style>
