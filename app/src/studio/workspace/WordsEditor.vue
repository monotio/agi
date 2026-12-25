<script setup lang="ts">
import UiSelect from "../../ui/UiSelect.vue";
import UiInput from "../../ui/UiInput.vue";
import { useProjectLabels } from "../../shell/useProjectLabels.ts";
import { roomPictures } from "../../shell/roomPictures.ts";
import { numberedLabel, numberedSlot } from "../../../../src/logic/numberedLabels.ts";
import UiIcon from "../../ui/UiIcon.vue";
import { computed, nextTick, ref, useTemplateRef, watch } from "vue";
import { VOCABULARY, WORDS_EDITOR_COPY } from "../../../../src/vocabulary.ts";
import { parseSentence } from "../../../../src/runtime/parser.ts";
import { buildWordsTok } from "../../../../src/logic/words.ts";
import type { AgiProfile } from "../../../../src/runtime/profile.ts";
import type { ProjectContent } from "../../../../src/authoring/projectContent.ts";
import type { PlayerSentence } from "../../project/playerSentences.ts";
import { useEngineApi } from "../../engine/engineContext.ts";
import UiButton from "../../ui/UiButton.vue";
import UiDisclosure from "../../ui/UiDisclosure.vue";
import UiExplain from "../../ui/UiExplain.vue";
import { wordGroups, nextWordGroup } from "./wordGroups.ts";
import {
  meaningUses,
  formatMeaningUses,
  sentenceOutcomes,
  type WordRows,
} from "./wordsAnalysis.ts";
import { wordsTaskReply, wordsTaskRequest, type WordsTask } from "./wordsPrompts.ts";
import { useOpenAgent } from "../../agent/openAgent.ts";
import type { ProjectSnapshot } from "../../../../src/authoring/projectModel.ts";
import { prepareWorkspaceAction, type WorkspaceAction } from "./workspaceGuided.ts";
import EditorFrame from "./EditorFrame.vue";
import SentenceFields from "./SentenceFields.vue";
const props = defineProps<{
  readOnly?: boolean;
  source: string;
  documents: Readonly<Record<string, ProjectContent>>;
  room: number;
  active: boolean;
  profile: AgiProfile;
  snapshot: ProjectSnapshot;
  location?: { row?: number; serial: number } | undefined;
}>();
const emit = defineEmits<{
  edit: [source: string];
  move: [move: { from: number; to: number; word?: string }];
  remove: [word: string];
  openLogic: [logic: number, line: number];
  response: [room: number, command: string];
  guided: [action: WorkspaceAction];
}>();
watch(
  () => props.location,
  async (location) => {
    if (location?.row === undefined) return;
    await nextTick();
    find.value = "";
    await nextTick();
    const entry = entries.value[location.row];
    if (entry) {
      const row = document.querySelector<HTMLElement>(`[data-word-group="${entry[1]}"]`);
      row?.scrollIntoView({ block: "center" });
      row?.querySelector<HTMLButtonElement>("button")?.focus();
    }
  },
  { immediate: true },
);
const labels = useProjectLabels();
const engine = useEngineApi();
void engine.loadPlayerSentences();
const copy = WORDS_EDITOR_COPY;
const adding = ref<number>();
const more = ref(false);
const openAgent = useOpenAgent();

const roomName = computed(() => numberedLabel("room", props.room, labels.value));
const entries = computed<WordRows>(() => {
  try {
    return JSON.parse(props.source) as WordRows;
  } catch {
    return [];
  }
});
const uses = computed(() => meaningUses(entries.value, props.documents, props.profile));
/** The words whose many uses are listed line by line. */
const usesOpen = ref<number[]>([]);
function toggleUses(id: number): void {
  usesOpen.value = usesOpen.value.includes(id)
    ? usesOpen.value.filter((open) => open !== id)
    : [...usesOpen.value, id];
}
const empty = ref<number[]>([]);
const drafts = ref<Record<string, string>>({});
const find = ref("");
const sentence = ref("");
watch(sentence, () => {
  more.value = false;
});
/** Why the word in the open field was refused. */
const error = ref("");
watch([drafts, sentence, adding], () => (error.value = ""), { deep: true, flush: "sync" });
const groups = computed(() => {
  const rows = wordGroups(entries.value).map((group) => {
    const head =
      uses.value[String(group.id)]
        ?.flatMap((use) => use.words)
        .find((word) => group.words.includes(word)) ?? group.words[0];
    return {
      ...group,
      usage: formatMeaningUses(uses.value[String(group.id)] ?? [], labels.value),
      words: head ? [head, ...group.words.filter((word) => word !== head)] : group.words,
    };
  });
  for (const id of [0, ...empty.value])
    if (!rows.some((row) => row.id === id))
      rows.push({ id, words: [], usage: formatMeaningUses([], labels.value) });
  return rows.sort(
    (a, b) =>
      (uses.value[String(b.id)]?.length ?? 0) - (uses.value[String(a.id)]?.length ?? 0) ||
      a.id - b.id,
  );
});
const meaningOptions = computed(() => [...groups.value].sort((a, b) => a.id - b.id));
const meanings = computed(() =>
  groups.value.filter(
    (group) =>
      ![0, 1, 9999].includes(group.id) &&
      (!find.value ||
        String(group.id).includes(find.value) ||
        group.words.some((word) => word.includes(find.value.toLowerCase()))),
  ),
);
const skipped = computed(() => groups.value.find((group) => group.id === 0)!);
const parsed = computed(() =>
  parseSentence(
    sentence.value,
    new Map(entries.value),
    props.profile.parserStopsAtTenthWord,
    props.profile.parserDefaultsLoneAAndI,
    props.profile.parserStripsPunctuation,
  ),
);
const outcomes = computed(() =>
  sentenceOutcomes(sentence.value, entries.value, props.documents, props.room, props.profile),
);
const tried = computed(() => engine.playerSentences.value);
const unknown = computed(
  () => parsed.value.tokens.find((token) => token.status === "new")?.text ?? "",
);
const moving = ref<{ from: number; word: string; to: number; merge: boolean }>();
const moveForm = useTemplateRef("moveForm");
watch(moving, async (value) => {
  if (!value) return;
  await nextTick();
  moveForm.value?.scrollIntoView({ block: "nearest" });
});
const teaching = ref<{ word: string; room: number; row?: number }>();
const teachCommand = ref("");
const teachResponse = ref("");
const teachAlso = ref<readonly string[]>([]);
const teachMeaning = ref("new");
const sameMeaning = ref("");
const teachPreviewOpen = ref(true);
const teachAction = computed<WorkspaceAction | undefined>(() =>
  teaching.value
    ? {
        kind: "response",
        room: teaching.value.room,
        command: teachCommand.value,
        response: teachResponse.value || "Your answer.",
        alsoCommands: teachAlso.value,
        teach: {
          word: teaching.value.word,
          ...(teachMeaning.value === "same" ? { sameAs: Number(sameMeaning.value) } : {}),
        },
      }
    : undefined,
);
const teachPreview = computed(() => {
  if (!teachAction.value) return undefined;
  try {
    return prepareWorkspaceAction(props.snapshot, props.profile.id, teachAction.value);
  } catch {
    return { ok: false as const, message: "Check Problems before adding this answer." };
  }
});
const teachWords = computed(() => {
  const prepared = teachPreview.value;
  const words = prepared?.ok
    ? prepared.changes.find((change) => change.key === "words")?.content
    : undefined;
  return typeof words === "string" ? (JSON.parse(words) as WordRows) : entries.value;
});
watch(entries, (words) => {
  if (teaching.value && words.some(([word]) => word === teaching.value!.word))
    teaching.value = undefined;
});
function label(id: number | undefined): string {
  return id === undefined ? "" : numberedLabel("word", id, { words: entries.value });
}
function write(next: WordRows): boolean {
  if (props.readOnly) return false;
  try {
    buildWordsTok(next.map(([word, id]) => ({ word, id })));
    error.value = "";
    emit("edit", JSON.stringify(next));
    return true;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
    return false;
  }
}
function addWord(id: number, value?: string): boolean {
  if (props.readOnly) return false;
  const word = (value ?? drafts.value[String(id)] ?? "")
    .trim()
    .replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  if (!word) return false;
  if (entries.value.some(([entry]) => entry === word)) {
    error.value = `“${word}” already has a meaning. Choose Move to… to change it.`;
    return false;
  }
  if (!write([...entries.value, [word, id]])) return false;
  drafts.value[String(id)] = "";
  return true;
}
function blurAdd(id: number): void {
  if (adding.value !== id) return;
  const draft = (drafts.value[String(id)] ?? "").trim();
  if (draft) {
    if (!addWord(id)) return;
  } else {
    drafts.value[String(id)] = "";
  }
  adding.value = undefined;
}
function wordKey(event: KeyboardEvent, id: number, words: readonly string[]): void {
  if (props.readOnly) return;
  if (event.key === "Enter") {
    event.preventDefault();
    addWord(id);
  } else if (event.key === "Backspace" && !drafts.value[String(id)] && words.length) {
    event.preventDefault();
    emit("remove", words.at(-1)!);
  }
}
async function addMeaning(word?: string): Promise<void> {
  if (props.readOnly) return;
  const id = nextWordGroup([...entries.value, ...empty.value.map((group) => ["", group] as const)]);
  empty.value.push(id);
  adding.value = id;
  find.value = "";
  if (word) addWord(id, word);
  await nextTick();
  document.querySelector<HTMLInputElement>(`[data-word-group="${id}"] input`)?.focus();
}
async function openAdd(id: number): Promise<void> {
  if (props.readOnly) return;
  adding.value = id;
  await nextTick();
  document.querySelector<HTMLInputElement>(`[data-word-group="${id}"] .add-word`)?.focus();
}
function drop(event: DragEvent, to: number): void {
  if (props.readOnly) return;
  const value = event.dataTransfer?.getData("application/x-agi-word");
  if (!value) return;
  try {
    const data = JSON.parse(value) as { from: number; word: string };
    if (data.from !== to) moving.value = { ...data, to, merge: true };
  } catch {
    /* Ignore unrelated drags. */
  }
}
function drag(event: DragEvent, from: number, word: string): void {
  if (props.readOnly) return;
  event.dataTransfer?.setData("application/x-agi-word", JSON.stringify({ from, word }));
}
function move(): void {
  if (props.readOnly) return;
  const value = moving.value;
  if (!value || value.from === value.to) return;
  emit("move", { from: value.from, to: value.to, ...(value.merge ? {} : { word: value.word }) });
  moving.value = undefined;
}
function teach(word: string, entry?: PlayerSentence): void {
  if (props.readOnly) return;
  teaching.value = {
    word,
    room: entry?.room ?? props.room,
    ...(entry ? { row: tried.value.indexOf(entry) } : {}),
  };
  teachCommand.value = entry?.text ?? sentence.value;
  teachMeaning.value = "new";
  sameMeaning.value = "";
  teachResponse.value = "";
  teachAlso.value = [];
  teachPreviewOpen.value = true;
}
function addAnswer(): void {
  if (!props.readOnly && teachAction.value && teachPreview.value?.ok)
    emit("guided", teachAction.value);
}
/** One-click prompts open the agent drawer with a prepared request. */
function askAgent(value: Exclude<WordsTask, { kind: "review" }>): void {
  if (props.readOnly) return;
  const task =
    value.kind === "suggest"
      ? value
      : {
          ...value,
          roomName: roomName.value,
          pictures: roomPictures(props.room, engine.roomMap.resources.value.scans, props.documents),
        };
  const request = wordsTaskRequest(task, props.documents);
  openAgent(request.text, {
    context: request.context,
    readOnly: true,
    formatReply: (reply) => wordsTaskReply(reply, task),
  });
}
function typeInGame(): void {
  engine.sendInput(sentence.value);
}
function dismissPopovers(event: KeyboardEvent): void {
  if (!moving.value && !teaching.value && adding.value === undefined && !more.value) return;
  event.stopPropagation();
  adding.value = undefined;
  more.value = false;
  moving.value = undefined;
  teaching.value = undefined;
}
</script>
<template>
  <EditorFrame
    v-model:filter="find"
    data-testid="workspace-words-editor"
    :filter-label="VOCABULARY.findWord.label"
    :filter-help="VOCABULARY.findWord.help"
    @keydown.esc="dismissPopovers"
  >
    <template #actions>
      <UiButton
        size="sm"
        icon="sparkles"
        :disabled="readOnly"
        :title="readOnly ? 'Editing is paused in this tab' : VOCABULARY.predictCommands.help"
        @click="askAgent({ kind: 'predict', room })"
        >{{ VOCABULARY.predictCommands.label }}</UiButton
      >
      <UiButton
        size="sm"
        icon="plus"
        @click="addMeaning()"
        :disabled="readOnly"
        :title="readOnly ? 'Editing is paused in this tab' : undefined"
        >{{ VOCABULARY.meaningButton.label }}</UiButton
      >
    </template>
    <form
      v-if="moving"
      ref="moveForm"
      class="words-choice"
      @submit.prevent="move"
      aria-label="Move to…"
    >
      <strong>{{ VOCABULARY.moveWord.label }} {{ moving.word }}</strong>
      <UiSelect
        size="sm"
        v-model="moving.to"
        :disabled="readOnly"
        :title="readOnly ? 'Editing is paused in this tab' : undefined"
        aria-label="Destination meaning"
      >
        <option
          v-for="group in meaningOptions.filter(
            (row) => row.id !== moving!.from && ![1, 9999].includes(row.id),
          )"
          :key="group.id"
          :value="group.id"
        >
          {{ numberedLabel("word", group.id, { words: entries }, "option") }}
        </option>
      </UiSelect>
      <label
        ><input
          v-model="moving.merge"
          :disabled="readOnly"
          :title="readOnly ? 'Editing is paused in this tab' : undefined"
          type="checkbox"
        />Merge the whole meaning</label
      >
      <p>LOGIC references keep the surviving meaning.</p>
      <UiButton
        type="submit"
        size="sm"
        :disabled="readOnly"
        :title="readOnly ? 'Editing is paused in this tab' : undefined"
        >{{ moving.merge ? "Merge" : "Move" }}</UiButton><UiButton
        size="sm"
        variant="ghost"
        @click="moving = undefined"
        >Cancel</UiButton
      >
    </form>
    <div class="words-body">
      <section :aria-label="VOCABULARY.trySentence.label">
        <div class="words-section">
          <h3>{{ VOCABULARY.trySentence.label }}</h3>
        </div>
        <div class="sentence-tester">
          <div class="sentence-input">
            <span>&gt;</span
            ><UiInput
              size="sm"
              v-model="sentence"
              aria-label="A sentence a player might type"
              @keydown.enter.prevent="typeInGame"
            /><UiButton
              size="sm"
              :disabled="!sentence || !active"
              :title="
                sentence ? VOCABULARY.typeSentence.help : 'Type a sentence to try it in the game'
              "
              @click="typeInGame"
              >{{ VOCABULARY.typeSentence.label }}</UiButton
            >
          </div>
          <div class="sentence-parse" aria-live="polite" data-testid="sentence-parse">
            <span
              v-for="(token, index) in parsed.tokens"
              :key="index"
              class="sentence-token"
              :class="token.status"
              ><b>{{ token.text }}</b
              ><small>{{
                token.status === "known"
                  ? `= ${numberedLabel("word", token.id!, { name: label(token.id) }, "option")}`
                  : token.status === "new"
                    ? VOCABULARY.newWord.label
                    : token.status === "skipped"
                      ? VOCABULARY.skippedWord.label
                      : VOCABULARY.unreadWord.label
              }}</small></span
            >
          </div>
          <div
            v-if="sentence"
            class="sentence-verdict"
            aria-live="polite"
            data-testid="sentence-outcome"
          >
            <template v-if="unknown">
              <p>
                {{ copy.unknown.replace("{word}", unknown) }}
              </p>
              <p v-if="error && adding === undefined" class="word-refused" role="alert">
                {{ error }}
              </p>
              <div class="words-actions">
                <UiButton
                  size="sm"
                  variant="primary"
                  @click="teach(unknown)"
                  :disabled="readOnly"
                  :title="readOnly ? 'Editing is paused in this tab' : undefined"
                  >{{ copy.teach.replace("{word}", unknown) }}</UiButton
                >
                <div class="tester-more">
                  <UiButton
                    size="sm"
                    variant="ghost"
                    trailing-icon="chevron-down"
                    :aria-expanded="more"
                    @click="more = !more"
                    >{{ copy.more }}</UiButton
                  >
                  <div v-if="more" class="tester-menu">
                    <UiButton
                      size="sm"
                      variant="ghost"
                      @click="
                        addMeaning(unknown);
                        more = false;
                      "
                      :disabled="readOnly"
                      :title="readOnly ? 'Editing is paused in this tab' : undefined"
                      >{{ copy.newMeaning }}</UiButton
                    >
                    <UiButton
                      size="sm"
                      variant="ghost"
                      @click="
                        addWord(0, unknown);
                        more = false;
                      "
                      :disabled="readOnly"
                      :title="readOnly ? 'Editing is paused in this tab' : undefined"
                      >{{ copy.skip }}</UiButton
                    >
                  </div>
                </div>
              </div>
            </template>
            <template v-if="outcomes.length">
              <div v-for="(outcome, index) in outcomes" :key="index">
                <button class="words-link" @click="emit('openLogic', outcome.logic, outcome.line)">
                  {{ numberedLabel("logic", outcome.logic, labels, "row") }} · line
                  {{ outcome.line }}
                </button>
                <p>
                  Answers<span v-if="outcome.message"> “{{ outcome.message }}”</span
                  ><span v-if="outcome.conditional"> when the game's state allows it</span>
                </p>
              </div>
            </template>
            <template v-else-if="!unknown"
              ><p>{{ VOCABULARY.noResponse.label }}</p>
              <UiButton
                size="sm"
                @click="!readOnly && emit('response', room, sentence)"
                :disabled="readOnly"
                :title="readOnly ? 'Editing is paused in this tab' : undefined"
                >{{ VOCABULARY.addResponse.label }}</UiButton
              ></template
            >
          </div>
          <Teleport
            v-if="teaching"
            :disabled="teaching.row === undefined"
            :to="teaching.row === undefined ? 'body' : `#teach-row-${teaching.row}`"
          >
            <form
              class="teach-form"
              :aria-label="`Teach ${teaching.word}`"
              @submit.prevent="addAnswer"
            >
              <h4>What is {{ teaching.word }}?</h4>
              <div class="teach-meaning">
                <label
                  ><input v-model="teachMeaning" value="new" type="radio" :disabled="readOnly" /> A
                  new thing</label
                >
                <label
                  ><input v-model="teachMeaning" value="same" type="radio" :disabled="readOnly" />
                  Same as…</label
                >
                <UiSelect
                  size="sm"
                  v-if="teachMeaning === 'same'"
                  v-model="sameMeaning"
                  aria-label="Same meaning"
                  :disabled="readOnly"
                  required
                >
                  <option value="" disabled>Pick a meaning</option>
                  <option
                    v-for="group in meaningOptions.filter((row) => ![0, 1, 9999].includes(row.id))"
                    :key="group.id"
                    :value="String(group.id)"
                  >
                    {{ numberedLabel("word", group.id, { words: entries }, "option") }}
                  </option>
                </UiSelect>
              </div>
              <SentenceFields
                v-model:command="teachCommand"
                v-model:response="teachResponse"
                v-model:also="teachAlso"
                :words="teachWords"
                :profile
                :disabled="readOnly"
              />
              <UiDisclosure
                v-if="teachResponse && teachPreview?.ok"
                id="teach-logic-preview"
                v-model:open="teachPreviewOpen"
                label="LOGIC to add"
                variant="inline"
                test-id="teach-logic-preview"
                class="guided-code"
              >
                <pre data-testid="guided-code-preview">{{
                  teachPreview.showCode.map((preview) => preview.text).join("\n")
                }}</pre>
              </UiDisclosure>
              <p v-else-if="teachResponse && teachPreview && !teachPreview.ok" role="status">
                {{ teachPreview.message }}
              </p>
              <UiButton
                size="sm"
                type="submit"
                :disabled="readOnly || !teachPreview?.ok"
                :title="
                  readOnly
                    ? 'Editing is paused in this tab'
                    : teachPreview && !teachPreview.ok
                      ? teachPreview.message
                      : undefined
                "
                >Add</UiButton
              >
              <UiButton size="sm" variant="ghost" @click="teaching = undefined">Cancel</UiButton>
            </form>
          </Teleport>
        </div>
      </section>
      <section :aria-label="VOCABULARY.playersTried.label">
        <template v-if="tried.length">
          <div class="words-section">
            <h3>{{ VOCABULARY.playersTried.label }}</h3>
            <small>{{ VOCABULARY.playtests.label }}</small>
          </div>
          <div class="tried-list">
            <div
              v-for="(entry, index) in tried"
              :key="`${entry.room}:${entry.text}`"
              class="tried-row"
              data-testid="player-sentence"
            >
              <div>
                <code>{{ entry.text }}</code><small>
                  ×{{ entry.count }} · {{ numberedLabel("room", entry.room, labels) }}</small
                >
                <p class="words-note">
                  {{
                    entry.unknown ? `“${entry.unknown}” is a new word` : VOCABULARY.noResponse.label
                  }}
                </p>
              </div>
              <div class="words-actions">
                <UiButton
                  v-if="entry.unknown"
                  size="sm"
                  @click="teach(entry.unknown, entry)"
                  :disabled="readOnly"
                  :title="readOnly ? 'Editing is paused in this tab' : undefined"
                  >{{ copy.teach.replace("{word}", entry.unknown) }}</UiButton><UiButton
                  v-else
                  size="sm"
                  @click="!readOnly && emit('response', entry.room, entry.text)"
                  :disabled="readOnly"
                  :title="readOnly ? 'Editing is paused in this tab' : undefined"
                  >{{ VOCABULARY.addResponse.label }}</UiButton
                ><button
                  class="chip-remove"
                  :aria-label="`Dismiss ${entry.text}`"
                  @click="!readOnly && engine.resolvePlayerSentence(entry)"
                  :disabled="readOnly"
                  :title="readOnly ? 'Editing is paused in this tab' : undefined"
                >
                  <UiIcon name="x" :size="16" />
                </button>
              </div>
              <div :id="`teach-row-${index}`" class="tried-teach"></div>
            </div>
          </div>
        </template>
        <p v-else class="words-note words-tried-empty">
          <strong>{{ VOCABULARY.playersTried.label }}:</strong> Sentences the game missed appear
          here after playtests.
        </p>
      </section>
      <section :aria-label="VOCABULARY.meanings.label">
        <div class="words-section">
          <h3>
            <UiExplain
              term="words-meanings"
              :name="VOCABULARY.meanings.label"
              :says="VOCABULARY.meanings.help"
              technical="Stored as a word group in WORDS.TOK."
              >{{ VOCABULARY.meanings.label }}</UiExplain
            >
          </h3>
          <small>{{ meanings.length }}</small><small class="words-order">{{
            VOCABULARY.orderWords.label
          }}</small>
        </div>
        <div
          v-for="group in meanings"
          :key="group.id"
          class="meaning-row"
          :data-word-group="group.id"
          @dragover.prevent
          @drop.prevent="drop($event, group.id)"
        >
          <div class="meaning-chips">
            <span class="word-id">{{ numberedSlot("word", group.id) }}</span>
            <span
              v-for="(word, index) in group.words"
              :key="word"
              class="word"
              :draggable="!readOnly"
              @dragstart="drag($event, group.id, word)"
              ><span
                class="word-chip"
                :class="{ head: index === 0 }"
                tabindex="-1"
                @keydown.delete.prevent="!readOnly && emit('remove', word)"
                >{{ word }}</span
              ><button
                class="chip-move"
                :aria-label="`${VOCABULARY.moveWord.label} ${word}`"
                @click="
                  moving = {
                    from: group.id,
                    word,
                    to:
                      groups.find((row) => row.id !== group.id && ![1, 9999].includes(row.id))
                        ?.id ?? 0,
                    merge: false,
                  }
                "
                :disabled="readOnly"
                :title="readOnly ? 'Editing is paused in this tab' : undefined"
              >
                <UiIcon name="external-link" :size="16" /></button
              ><button
                class="chip-remove"
                :aria-label="`Remove ${word}`"
                @click="!readOnly && emit('remove', word)"
                :disabled="readOnly"
                :title="readOnly ? 'Editing is paused in this tab' : undefined"
              >
                <UiIcon name="x" :size="16" /></button
            ></span>
            <button
              v-if="adding !== group.id"
              class="word-chip row-action"
              :aria-label="VOCABULARY.addWord.label"
              @click="openAdd(group.id)"
              :disabled="readOnly"
              :title="readOnly ? 'Editing is paused in this tab' : undefined"
            >
              +
            </button>
            <UiInput
              size="sm"
              v-if="adding === group.id"
              v-model="drafts[String(group.id)]"
              :disabled="readOnly"
              :title="readOnly ? 'Editing is paused in this tab' : undefined"
              class="add-word row-action"
              :aria-label="`${VOCABULARY.addWord.label}: ${group.words.join(', ') || VOCABULARY.wordGroup.label}`"
              :placeholder="VOCABULARY.addWord.label"
              @keydown="wordKey($event, group.id, group.words)"
              @blur="blurAdd(group.id)"
            />
            <span v-if="error && adding === group.id" class="word-refused" role="alert">{{
              error
            }}</span>
            <button
              class="words-link suggest row-action"
              :disabled="readOnly"
              :title="readOnly ? 'Editing is paused in this tab' : VOCABULARY.suggestWords.help"
              @click="askAgent({ kind: 'suggest', group: group.id, words: group.words })"
            >
              <UiIcon name="sparkles" :size="16" /> {{ VOCABULARY.suggestWords.label }}
            </button>
          </div>
          <div class="meaning-uses">
            <template v-if="group.usage.locations.length">
              <button
                v-if="group.usage.folded"
                class="words-link"
                :aria-expanded="usesOpen.includes(group.id)"
                @click="toggleUses(group.id)"
              >
                <UiIcon
                  :name="usesOpen.includes(group.id) ? 'chevron-down' : 'chevron-right'"
                  :size="14"
                />
                {{ group.usage.count }}</button
              ><span v-else>{{ group.usage.count }}</span>
              <span
                v-for="use in group.usage.folded && !usesOpen.includes(group.id)
                  ? []
                  : group.usage.locations"
                :key="use.logic"
              >
                · {{ use.label }}
                <template v-for="(line, index) in use.lines" :key="line"
                  ><span v-if="index">, </span
                  ><a
                    class="words-link"
                    :href="`#logic-${use.logic}-line-${line}`"
                    :aria-label="`${numberedLabel('logic', use.logic, labels, 'row')} line ${line}`"
                    @click.prevent="emit('openLogic', use.logic, line)"
                    >{{ line }}</a
                  ></template
                >
              </span> </template
            ><template v-else
              ><small>{{ VOCABULARY.readyResponse.label }}</small
              ><UiButton
                size="sm"
                @click="!readOnly && emit('response', room, group.words[0] ?? '')"
                :disabled="readOnly"
                :title="readOnly ? 'Editing is paused in this tab' : undefined"
                >{{ VOCABULARY.addResponse.label }}</UiButton
              ></template
            >
          </div>
        </div>
      </section>
      <section
        class="skipped-words"
        aria-label="Skipped words"
        data-word-group="0"
        @dragover.prevent
        @drop.prevent="drop($event, 0)"
      >
        <div class="meaning-chips">
          <span class="word-id">0</span><strong>{{ VOCABULARY.skippedWords.label }}</strong
          ><span
            v-for="word in skipped.words"
            :key="word"
            class="word"
            :draggable="!readOnly"
            @dragstart="drag($event, 0, word)"
            ><span
              class="word-chip"
              tabindex="-1"
              @keydown.delete.prevent="!readOnly && emit('remove', word)"
              >{{ word }}</span
            ><button
              class="chip-move"
              :aria-label="`${VOCABULARY.moveWord.label} ${word}`"
              @click="moving = { from: 0, word, to: meanings[0]?.id ?? 2, merge: false }"
              :disabled="readOnly"
              :title="readOnly ? 'Editing is paused in this tab' : undefined"
            >
              <UiIcon name="external-link" :size="16" /></button
            ><button
              class="chip-remove"
              :aria-label="`Remove ${word}`"
              @click="!readOnly && emit('remove', word)"
              :disabled="readOnly"
              :title="readOnly ? 'Editing is paused in this tab' : undefined"
            >
              <UiIcon name="x" :size="16" /></button></span
          ><button
            v-if="adding !== 0"
            class="word-chip row-action"
            :aria-label="VOCABULARY.addWord.label"
            @click="openAdd(0)"
            :disabled="readOnly"
            :title="readOnly ? 'Editing is paused in this tab' : undefined"
          >
            +</button
          ><UiInput
            size="sm"
            v-if="adding === 0"
            v-model="drafts['0']"
            :disabled="readOnly"
            :title="readOnly ? 'Editing is paused in this tab' : undefined"
            class="add-word row-action"
            :aria-label="`${VOCABULARY.addWord.label}: Skipped`"
            :placeholder="VOCABULARY.addWord.label"
            @keydown="wordKey($event, 0, skipped.words)"
            @blur="blurAdd(0)"
          /><span v-if="error && adding === 0" class="word-refused" role="alert">{{ error }}</span>
        </div>
        <p class="words-note">{{ VOCABULARY.skippedWords.help }}</p>
      </section>
      <footer class="reserved-words">
        <span v-for="id in [1, 9999]" :key="id"
          ><span class="word-id">{{ id }}</span
          ><UiExplain
            :term="`reserved-word-${id}`"
            :name="id === 1 ? VOCABULARY.anyWord.label : VOCABULARY.restOfLine.label"
            :says="id === 1 ? VOCABULARY.anyWord.help : VOCABULARY.restOfLine.help"
            :technical="`Reserved WORDS.TOK group ${id}.`"
            >{{ id === 1 ? "anyword" : "rest of line" }}</UiExplain
          ></span
        >
      </footer>
    </div>
  </EditorFrame>
</template>
<style scoped>
.teach-form {
  padding: var(--space-3);
  margin-top: var(--space-3);
  border: 1px solid var(--action-line);
  border-radius: var(--radius);
  background: var(--surface-2);
}
.teach-form h4 {
  margin: 0 0 var(--space-2);
}
.teach-meaning {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
  font-size: var(--text-sm);
}
.teach-meaning label {
  display: flex;
  gap: var(--space-1);
  align-items: center;
}
.guided-code {
  margin: var(--space-3) 0;
}
.teach-form pre {
  overflow: auto;
  font: var(--text-xs) var(--font-mono);
  max-height: 160px;
}
.words-body {
  display: grid;
  color: var(--ink-2);
  gap: var(--space-6);
}
.words-section {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
}
h3 {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--ink);
}
small,
.words-note {
  font-size: var(--text-xs);
  color: var(--ink-3);
}
p {
  margin: var(--space-2) 0;
  font-size: var(--text-sm);
}
.words-section small:last-child,
.words-order {
  margin-left: auto;
}
.sentence-tester {
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-lg);
  background: var(--surface-1);
}
.sentence-input {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-3);
  border-bottom: 1px solid var(--hairline);
}
.sentence-input input {
  flex: 1;
  min-width: 100px;
}
.sentence-parse {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  padding: var(--space-3);
}
.sentence-parse:empty {
  padding: 0;
}
.sentence-token {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius);
  font-size: var(--text-sm);
}
.sentence-token.known {
  border-color: var(--action);
}
.sentence-token.new {
  border-color: var(--warn);
}
.sentence-token.new small {
  color: var(--warn);
}
.sentence-token.skipped,
.sentence-token.unread {
  opacity: 0.65;
}
.sentence-verdict {
  border-top: 1px solid var(--hairline);
  padding: var(--space-3);
}
.meaning-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-3);
  margin-bottom: var(--space-2);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  background: var(--surface-1);
}
.meaning-row:hover {
  border-color: var(--hairline-strong);
}
.meaning-chips,
.meaning-uses,
.words-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.meaning-chips {
  position: relative;
  flex: 1;
}
.meaning-uses {
  gap: var(--space-1);
  font-size: var(--text-xs);
  color: var(--ink-3);
}
.word-id {
  color: var(--ink-3);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  min-width: var(--space-6);
}
.word {
  display: inline-flex;
  align-items: center;
}
.word-chip {
  font-family: var(--font-mono);
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-pill);
  box-sizing: border-box;
  height: var(--space-7);
  padding: 0 var(--space-3);
  font-size: var(--text-sm);
  background: var(--surface-3);
  color: var(--ink-2);
}
.word-chip.head {
  color: var(--action);
  background: var(--action-soft);
  border-color: var(--action-line);
  font-weight: 600;
}
.chip-remove,
.chip-move {
  border: 0;
  background: transparent;
  color: var(--ink-3);
  cursor: pointer;
  padding: 0 var(--space-1);
  font: inherit;
}
/* The selected word; Delete removes it. */
.word > .word-chip:focus {
  outline: 2px solid var(--action);
  outline-offset: 1px;
}
.word > button {
  width: var(--space-7);
  height: var(--space-7);
}
.words-link {
  border: 0;
  background: transparent;
  color: var(--action);
  padding: 0;
  font: inherit;
  font-size: var(--text-xs);
  cursor: pointer;
  text-align: left;
}
.words-link:hover {
  text-decoration: underline;
}
input.add-word {
  width: 8rem;
  min-width: 0;
}
/* A word's buttons and a row's actions keep their place and fade in, so pointing moves nothing. */
.word > button,
.row-action {
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--duration-fast) var(--ease-out);
}
.word:hover > button,
.word:focus-within > button,
.meaning-row:hover .row-action,
.meaning-row:focus-within .row-action,
.skipped-words:hover .row-action,
.skipped-words:focus-within .row-action {
  opacity: 1;
  pointer-events: auto;
}
/* Without a pointer to hover, a word's buttons always show, at a finger's size. */
@media (hover: none) {
  .word > button {
    width: var(--control-h-sm);
    height: var(--control-h-sm);
    opacity: 1;
    pointer-events: auto;
  }
}
.tester-more {
  position: relative;
}
.tester-menu {
  position: absolute;
  top: 100%;
  right: 0;
  z-index: 1;
  display: grid;
  padding: var(--space-1);
  background: var(--surface-2);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius);
  box-shadow: var(--shadow-pop);
}
.words-tried-empty {
  margin: 0;
}
.words-tried-empty strong {
  color: var(--ink-2);
  font-weight: var(--weight-medium);
}
.tried-list {
  background: var(--surface-1);
  border: 1px solid var(--hairline);
  border-radius: var(--radius-lg);
  padding: var(--space-3);
}
.tried-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-2);
  padding: var(--space-2) 0;
  border-bottom: 1px solid var(--hairline);
}
.tried-row:last-child {
  border: 0;
}
code {
  font: var(--text-sm) var(--font-mono);
  color: var(--ink);
}
.words-choice {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-3);
  margin-bottom: var(--space-4);
  background: var(--surface-2);
}
.words-choice label {
  font-size: var(--text-xs);
}
.words-choice p {
  width: 100%;
}
.word-refused {
  color: var(--warn);
  font-size: var(--text-xs);
}
.reserved-words {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-5);
  color: var(--ink-3);
  font-size: var(--text-xs);
}
.reserved-words > span {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
</style>

<style scoped>
.tried-row {
  flex-wrap: wrap;
}
.tried-teach {
  flex-basis: 100%;
}
</style>
