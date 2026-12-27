<script setup lang="ts">
/**
 * Takes the place of a part's editor while the game and an unsaved edit both hold a version
 * of the part. The creator sees both and keeps one; every other part stays editable.
 */
import {
  computed,
  defineAsyncComponent,
  onBeforeUnmount,
  onMounted,
  ref,
  useTemplateRef,
} from "vue";
import type { ProjectContent } from "../../../../src/authoring/projectContent.ts";
import type { AgiProfile } from "../../../../src/runtime/profile.ts";
import { compileCapturedResource, reviewText } from "../../agent/agentResultPreview.ts";
import UiButton from "../../ui/UiButton.vue";

const props = defineProps<{
  documentKey: string;
  /** The part's name as the workspace shows it. */
  label: string;
  /** The game's version; `undefined` when the game no longer has the part. */
  game: ProjectContent | undefined;
  /** The creator's unsaved edit; `null` when the edit deletes the part. */
  edit: ProjectContent | null;
  /** The game changed the part after the edit. False when only a difference is known. */
  changed: boolean;
  /** Names of other parts whose unsaved edits were made together with this one. */
  editedWith: readonly string[];
  documents: Readonly<Record<string, ProjectContent>>;
  profile: AgiProfile;
  /** Why a choice cannot be made right now, or empty when it can. */
  paused: string;
}>();
defineEmits<{ choose: [version: "edit" | "game"] }>();

const SIDES = ["The game's version", "My edit"] as const;
const LINES = "Lines marked − are the game's version. Lines marked + are your edit.";
const CodeDiff = defineAsyncComponent(() => import("../logic/AgentCodeDiff.vue"));
const ResourceReview = defineAsyncComponent(() => import("../../agent/AgentResourceReview.vue"));

const editDocuments = computed(() => {
  const documents = { ...props.documents };
  if (props.edit === null) delete documents[props.documentKey];
  else documents[props.documentKey] = props.edit;
  return documents;
});
const gameText = computed(() =>
  reviewText(props.documentKey, props.game, props.documents, props.profile),
);
const editText = computed(() =>
  reviewText(props.documentKey, props.edit, editDocuments.value, props.profile),
);
const gameImage = computed(() =>
  compileCapturedResource(props.documents, props.documentKey, props.profile),
);
const editImage = computed(() =>
  compileCapturedResource(editDocuments.value, props.documentKey, props.profile),
);
/** PICTURE, VIEW and SOUND, and the word and object tables, use their own previews. */
const previewed = computed(
  () =>
    /^(?:picture|view|sound):/.test(props.documentKey) ||
    props.documentKey === "words" ||
    props.documentKey === "inventory" ||
    (gameText.value === undefined && editText.value === undefined),
);
/** Words and Objects show their changed entries as lines. */
const listed = computed(
  () =>
    (props.documentKey === "words" || props.documentKey === "inventory") &&
    props.game !== undefined &&
    props.edit !== null,
);
const happened = computed(() => {
  const together = props.editedWith.length
    ? ` You edited it together with ${new Intl.ListFormat("en", { type: "conjunction" }).format(props.editedWith)}.`
    : "";
  if (props.game === undefined)
    return props.changed
      ? `The game deleted ${props.label} after your unsaved edit. Keep my edit brings it back with your edit.${together}`
      : `Your unsaved edit has ${props.label}, and the game has none. Keep my edit adds it to the game.${together}`;
  if (props.edit === null)
    return props.changed
      ? `You deleted ${props.label}, and the game changed it after that. Keep my edit deletes it.${together}`
      : `Your unsaved edit deletes ${props.label}, and the game still has it. Keep my edit deletes it.${together}`;
  return props.changed
    ? `${props.label} changed in the game after your unsaved edit. Choose the version to keep.${together}`
    : `${props.label} has two versions: the game's and your unsaved edit. Choose the version to keep.${together}`;
});

const versions = useTemplateRef("versions");
const columns = ref(true);
let observer: ResizeObserver | undefined;
onMounted(() => {
  if (!versions.value || typeof ResizeObserver === "undefined") return;
  observer = new ResizeObserver(([entry]) => {
    if (entry) columns.value = entry.contentRect.width >= 560;
  });
  observer.observe(versions.value);
});
onBeforeUnmount(() => observer?.disconnect());
</script>
<template>
  <section
    class="waiting-choice"
    data-testid="waiting-edit-choice"
    :aria-label="`Two versions of ${label}`"
  >
    <header class="waiting-choice__header">
      <p data-testid="waiting-edit-happened">{{ happened }}</p>
      <div class="waiting-choice__actions">
        <UiButton
          variant="primary"
          size="sm"
          :disabled="!!paused"
          :title="paused"
          data-testid="waiting-edit-keep"
          @click="$emit('choose', 'edit')"
          >Keep my edit</UiButton
        >
        <UiButton
          size="sm"
          :disabled="!!paused"
          :title="paused"
          data-testid="waiting-edit-game"
          @click="$emit('choose', 'game')"
          >Use the game's version</UiButton
        >
      </div>
    </header>
    <div ref="versions" class="waiting-choice__versions">
      <template v-if="previewed">
        <p v-if="listed" class="waiting-choice__legend">{{ LINES }}</p>
        <Suspense>
          <ResourceReview
            :document-key="documentKey"
            :before="game"
            :before-documents="documents"
            :after-documents="editDocuments"
            :after="edit"
            :before-image="gameImage"
            :after-image="editImage"
            :profile="profile"
            :side-names="SIDES"
            captioned
          />
        </Suspense>
      </template>
      <template v-else-if="gameText !== undefined && editText !== undefined">
        <div v-if="columns" class="waiting-choice__sides" aria-hidden="true">
          <span>{{ SIDES[0] }}</span><span>{{ SIDES[1] }}</span>
        </div>
        <p v-else class="waiting-choice__legend">{{ LINES }}</p>
        <CodeDiff
          class="waiting-choice__diff"
          :before="gameText"
          :after="editText"
          :side-by-side="columns"
        />
      </template>
      <template v-else>
        <p class="waiting-choice__legend">
          {{ gameText === undefined ? "Your edit:" : "The game's version:" }}
        </p>
        <pre class="waiting-choice__only" data-testid="waiting-edit-only">{{
          gameText ?? editText
        }}</pre>
      </template>
    </div>
  </section>
</template>
<style scoped>
.waiting-choice {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
}
.waiting-choice__header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2) var(--space-3);
  padding: var(--space-2) var(--space-3);
  border-bottom: 1px solid var(--hairline);
  font-size: var(--text-sm);
}
.waiting-choice__header p {
  flex: 1 1 18rem;
  margin: 0;
}
.waiting-choice__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.waiting-choice__versions {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  overflow: auto;
  padding: var(--space-2) var(--space-3);
}
.waiting-choice__sides {
  display: grid;
  grid-template-columns: 1fr 1fr;
  color: var(--ink-2);
  font-size: var(--text-xs);
  margin-bottom: var(--space-1);
}
.waiting-choice__legend {
  margin: 0 0 var(--space-2);
  color: var(--ink-2);
  font-size: var(--text-xs);
}
.waiting-choice .waiting-choice__diff {
  flex: 1;
  height: auto;
  min-height: 12rem;
}
.waiting-choice__only {
  flex: 1;
  margin: 0;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: var(--text-xs);
}
</style>
