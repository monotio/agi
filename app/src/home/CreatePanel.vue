<script setup lang="ts">
/** The new game page shares one name and one starting-point choice. */
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  useTemplateRef,
  watch,
} from "vue";
import UiIconButton from "../ui/UiIconButton.vue";
import UiButton from "../ui/UiButton.vue";
import AdventureOutline from "./AdventureOutline.vue";
import { BUILTIN_TEMPLATES, completeAdventureOutline } from "../library/gameTemplates.ts";
import { useAiSettings } from "../settings/useAiSettings.ts";
import { resolveImageSettings } from "../settings/aiSettings.ts";
import { useGameLibrary } from "../library/useGameLibrary.ts";
import { useShellBridge } from "../shell/shellBridge.ts";
import { useEngineApi } from "../engine/engineContext.ts";
import { useShell } from "../shell/useShell.ts";
import { gameHash } from "../shell/shellRoute.ts";
import type { NewGameChoice } from "./newGameChoice.ts";
import type { StarterKind } from "../../../src/authoring/starterProject.ts";
import { askToKeepFirstGame } from "../library/keepGames.ts";
import { openEmptyProject } from "./emptyProjectRoute.ts";
import type { ProjectId } from "../../../src/gameIdentity.ts";

const open = defineModel<boolean>("open", { required: true });
const LocalProjectForm = defineAsyncComponent(() => import("./LocalProjectForm.vue"));
const { aiConfigured, aiModelLabel, aiSettings, aiSettingsUnavailable, openAiSettings } =
  useAiSettings();
/** Without a key for its Images provider, the model draws every picture itself. */
const imagesReady = computed(() => {
  const { provider, profiles } = aiSettings.value;
  return (
    provider === "stub" ||
    profiles[resolveImageSettings(aiSettings.value).provider].apiKey.trim().length > 0
  );
});
const {
  selectedTemplateId,
  adventureDraft,
  onBootSelectedTemplate,
  prepareTemplate,
  refreshLibrary,
  onBootSavedGame,
  libraryActionError,
  libraryActionBusy,
  selectedProjectId,
  savedGames,
} = useGameLibrary();
const shell = useShell();
const engine = useEngineApi();
const bridge = useShellBridge();
const loadFailure = ref<{ projectId: ProjectId | null }>();
let opening = 0;
watch(
  open,
  (value) => {
    if (!value) {
      opening++;
      loadFailure.value = undefined;
    }
  },
  { flush: "sync" },
);
// The boot resolves while the game is still loading; the shell holds the
// Create switch until this project is the running one.
async function onLocalCreated(projectId: ProjectId, kind: StarterKind): Promise<void> {
  if (libraryActionBusy.value) return;
  const intent = ++opening;
  loadFailure.value = undefined;
  engine.setProjectMode("create");
  const retried = savedGames.value.some((game) => game.projectId === projectId);
  refreshLibrary(projectId);
  if (!retried) void askToKeepFirstGame(projectId, savedGames.value);
  if (kind === "blank") {
    await openEmptyProject(
      projectId,
      HASH,
      () => intent === opening && open.value && selectedProjectId.value === projectId,
    );
    return;
  }
  const accepted = await onBootSavedGame(false, undefined, undefined, () => intent === opening);
  if (intent !== opening || selectedProjectId.value !== projectId) return;
  if (accepted) shell.expectCreate(projectId);
  else if (libraryActionError.value || engine.state.error) loadFailure.value = { projectId };
}

function reloadCreation(): void {
  const failure = loadFailure.value;
  if (!failure) return;
  if (failure.projectId !== null)
    history.replaceState(null, "", gameHash("create", failure.projectId));
  location.reload();
}

function onChoice(value: NewGameChoice): void {
  opening++;
  loadFailure.value = undefined;
  if (value === "ai") chooseAi();
}

const panel = useTemplateRef("panel");
const form = useTemplateRef("form");
watch(
  form,
  (value) => {
    if (!open.value || !value) return;
    if (selectedTemplateId.value) value.select("ai");
    value.focus();
  },
  { flush: "post" },
);

const HASH = "#create-adventure";
let returnFocus: HTMLElement | null = null;

async function openCreateSection(updateHash = true): Promise<void> {
  if (open.value && !updateHash) return;
  if (!open.value)
    returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  open.value = true;
  if (updateHash && location.hash !== HASH) history.pushState(null, "", HASH);
  await nextTick();
  if (selectedTemplateId.value) form.value?.select("ai");
  if (form.value) form.value.focus();
  else panel.value?.focus({ preventScroll: true });
  panel.value?.scrollIntoView({
    behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    block: "start",
  });
}

async function closeCreateSection(): Promise<void> {
  open.value = false;
  if (location.hash === HASH)
    history.replaceState(null, "", `${location.pathname}${location.search}`);
  await nextTick();
  returnFocus?.focus({ preventScroll: true });
  returnFocus = null;
}

/** Back out of the hash (browser Back) closes the panel too. */
function onHashChange(): void {
  if (open.value && location.hash !== HASH) open.value = false;
}
/** In one column the box for one's own idea stands under its card, on the screen and in the page. */
const narrowQuery = matchMedia("(max-width: 760px)");
const narrow = ref(narrowQuery.matches);
function onWidthChange(): void {
  narrow.value = narrowQuery.matches;
}
onMounted(() => {
  narrowQuery.addEventListener("change", onWidthChange);
  window.addEventListener("hashchange", onHashChange);
  // A game that AI could not finish comes back to its filled-in form.
  if (engine.state.phase === "error" && engine.state.genesisStarter) open.value = true;
});
onBeforeUnmount(() => window.removeEventListener("hashchange", onHashChange));
onBeforeUnmount(() => narrowQuery.removeEventListener("change", onWidthChange));

bridge.openCreateSection = (updateHash) => void openCreateSection(updateHash);
bridge.createButtonEl = () =>
  panel.value?.querySelector<HTMLButtonElement>('[data-testid="boot-game"]');

function chooseAi(): void {
  selectedTemplateId.value ||= "custom";
}
/** The cursor would open a phone's keyboard, so there the box comes into sight and waits for a tap. */
async function onPicked(value: NewGameChoice): Promise<void> {
  await nextTick();
  if (value !== "ai" || selectedTemplateId.value !== "custom") return;
  outlineInput.value?.scrollIntoView({ block: "nearest" });
  if (!matchMedia("(pointer: coarse)").matches) outlineInput.value?.focus();
}
watch(selectedTemplateId, (id) => {
  if (id) form.value?.select("ai");
});
const IDEA_EXAMPLE =
  "For example: I am the night guard at a museum where the exhibits come alive. A tiny dinosaur has stolen my keys.";
const editingOutline = ref(false);
watch(selectedTemplateId, () => {
  opening++;
  editingOutline.value = false;
});
const outlineInput = useTemplateRef("outlineInput");
const outlinePreview = useTemplateRef("outlinePreview");
async function toggleOutline(): Promise<void> {
  await prepareTemplate(selectedTemplateId.value);
  editingOutline.value = !editingOutline.value;
  await nextTick();
  if (editingOutline.value) outlineInput.value?.focus();
  else outlinePreview.value?.querySelector<HTMLElement>("article")?.focus();
}

async function chooseOwnIdea(): Promise<void> {
  selectedTemplateId.value = "custom";
  await nextTick();
  outlineInput.value?.scrollIntoView({ block: "nearest" });
  outlineInput.value?.focus();
}

async function onAiCreated(title: string): Promise<void> {
  const intent = ++opening;
  const templateId = selectedTemplateId.value;
  loadFailure.value = undefined;
  try {
    await prepareTemplate(templateId);
    if (intent !== opening) return;
    const draft = adventureDraft.value;
    const { brief, frontmatter } = draft;
    draft.title = title;
    draft.brief = completeAdventureOutline(brief, title).trim();
    draft.frontmatter = "";
    let accepted = false;
    try {
      accepted = await onBootSelectedTemplate(() => intent === opening);
    } finally {
      // The form keeps what was typed. The name stays with it until a game carries it.
      Object.assign(draft, { brief, frontmatter });
      if (accepted)
        draft.title = BUILTIN_TEMPLATES.find(({ id }) => id === templateId)?.title ?? "";
    }
    if (intent !== opening) return;
    const { currentGame } = engine;
    const projectId = currentGame()?.projectId;
    if (accepted && projectId) shell.expectCreate(projectId);
  } catch {
    if (intent === opening) loadFailure.value = { projectId: null };
  }
}
</script>
<template>
  <dialog
    id="create-adventure"
    ref="panel"
    class="create-pane"
    data-testid="create-adventure-disclosure"
    tabindex="-1"
    :open
    aria-labelledby="create-title"
    @keydown.esc.stop="closeCreateSection"
  >
    <header class="create-head">
      <h1 id="create-title">Make a new game</h1>
      <UiIconButton
        icon="x"
        label="Close"
        data-testid="create-adventure-close"
        @click="closeCreateSection"
      />
    </header>
    <LocalProjectForm
      v-if="open"
      ref="form"
      :initial-choice="selectedTemplateId ? 'ai' : undefined"
      :suggested-title="adventureDraft.title || undefined"
      :ai-ready="aiConfigured"
      :ai-unavailable="aiSettingsUnavailable"
      :ai-valid="Boolean(adventureDraft.brief.trim())"
      @created="onLocalCreated"
      @ai="onAiCreated"
      @choice="onChoice"
      @picked="onPicked"
      @connect="openAiSettings($event, 'create')"
    >
      <template #ai>
        <div class="ai-pick">
          <div class="ai-list" role="group" aria-label="Adventure">
            <button
              type="button"
              :aria-pressed="selectedTemplateId === 'custom'"
              data-testid="template-custom"
              @click="chooseOwnIdea"
            >
              <strong>Your own idea</strong
              ><span>One or two lines are enough. AI plans the rest.</span>
            </button>
            <div id="own-idea-place" />
            <button
              v-for="template in BUILTIN_TEMPLATES"
              :key="template.id"
              type="button"
              :aria-pressed="selectedTemplateId === template.id"
              :data-testid="`template-${template.id}`"
              @click="selectedTemplateId = template.id"
            >
              <strong>{{ template.title }}</strong><span>{{ template.description }}</span>
            </button>
          </div>
          <Teleport
            defer
            to="#own-idea-place"
            :disabled="!narrow || selectedTemplateId !== 'custom'"
          >
            <div class="ai-brief">
              <div class="ai-brief-h">
                <span class="outline-label">{{
                  selectedTemplateId === "custom" ? "Your idea" : "Outline"
                }}</span>
                <UiButton v-if="selectedTemplateId !== 'custom'" size="sm" @click="toggleOutline">
                  {{ editingOutline ? "View outline" : "Edit as text" }}
                </UiButton>
              </div>
              <div v-if="selectedTemplateId !== 'custom' && !editingOutline" ref="outlinePreview">
                <AdventureOutline :source="adventureDraft.brief" />
              </div>
              <textarea
                v-else
                id="adventure-brief"
                ref="outlineInput"
                v-model="adventureDraft.brief"
                :aria-label="selectedTemplateId === 'custom' ? 'Your idea' : 'Adventure outline'"
                :placeholder="selectedTemplateId === 'custom' ? IDEA_EXAMPLE : undefined"
                spellcheck="false"
                data-testid="custom-adventure-input"
              />
            </div>
          </Teleport>
        </div>
      </template>
      <template v-if="!imagesReady" #ai-note>
        <span class="note" data-testid="create-ai-images"
          >{{ aiModelLabel }} draws the pictures. For AI-painted pictures, add an image key.</span
        >
        <UiButton
          size="sm"
          :disabled="aiSettingsUnavailable"
          @click="openAiSettings($event, 'create')"
          >AI settings</UiButton
        >
      </template>
    </LocalProjectForm>
    <p v-if="loadFailure" class="create-error" role="alert" data-testid="local-create-open-error">
      {{
        loadFailure.projectId
          ? "Game saved. Reload to open it."
          : "Game loading failed. Reload to try again."
      }}
      <UiButton size="sm" @click="reloadCreation">Reload</UiButton>
    </p>
  </dialog>
</template>

<style scoped>
.create-pane {
  position: static;
  width: min(960px, 100%);
  box-sizing: border-box;
  margin: 0 auto;
  padding: var(--space-4) 0 var(--space-6);
  border: 0;
  color: var(--ink);
  background: transparent;
  font-family: var(--font-sans);
}
.create-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
  margin-bottom: var(--space-4);
}
.create-head h1 {
  margin: 0;
  font-size: var(--text-2xl);
  line-height: var(--leading-tight);
  text-wrap: balance;
}
.create-error {
  color: var(--danger);
  font-size: var(--text-sm);
}
.ai-pick {
  display: grid;
  grid-template-columns: minmax(0, 300px) minmax(0, 1fr);
  gap: var(--space-4);
}
.ai-list {
  display: grid;
  gap: var(--space-2);
  align-content: start;
}
#own-idea-place {
  display: contents;
}
.ai-list button {
  color: var(--ink);
  font: inherit;
  text-align: left;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius);
  border: 1px solid var(--hairline);
  background: var(--surface-1);
  display: grid;
  gap: var(--space-0);
  cursor: pointer;
}
.ai-list button span {
  color: var(--ink-2);
  font-size: var(--text-xs);
}
.ai-list button[aria-pressed="true"] {
  border-color: var(--action);
  box-shadow: 0 0 0 1px var(--action);
}
.ai-brief {
  display: grid;
  gap: var(--space-2);
  align-content: start;
}
.ai-brief-h {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
}
.outline-label {
  color: var(--ink-2);
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
}
.ai-brief textarea {
  box-sizing: border-box;
  width: 100%;
  min-height: clamp(180px, 24dvh, 220px);
  resize: vertical;
  padding: var(--space-3) var(--space-4);
  border-radius: var(--radius);
  border: 1px solid var(--hairline-strong);
  background: var(--surface-0);
  color: var(--ink);
  font: var(--text-sm) / 1.6 var(--font-mono);
}
@media (max-width: 760px) {
  .ai-pick {
    grid-template-columns: minmax(0, 1fr);
  }
  /* Scrolled to, the box shows its label and clears the button row, which wraps on a phone. */
  .ai-brief textarea {
    scroll-margin: var(--space-7) 0 160px;
  }
}
</style>
