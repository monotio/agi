<script setup lang="ts">
import UiInput from "../../ui/UiInput.vue";
import { computed, watch } from "vue";
import type { AgiProfile } from "../../../../src/runtime/profile.ts";
import { parseSentence } from "../../../../src/runtime/parser.ts";
import AgiMessagePreview from "./AgiMessagePreview.vue";
import UiButton from "../../ui/UiButton.vue";
const {
  words,
  profile,
  reply = true,
  visual = undefined,
  disabled = false,
} = defineProps<{
  words: readonly (readonly [string, number])[];
  profile: AgiProfile;
  reply?: boolean;
  /** The picture of the room that answers, shown behind the reply. */
  visual?: Uint8Array | undefined;
  disabled?: boolean;
}>();
const command = defineModel<string>("command", { required: true });
const response = defineModel<string>("response", { default: "" });
const also = defineModel<readonly string[]>("also", { default: () => [] });
watch(command, () => {
  also.value = [];
});
/** Words for looking at a thing. A sentence that starts with their meaning offers another of them. */
const LOOKING = ["look", "examine", "inspect"];
const check = computed(() => {
  const dictionary = new Map(words);
  const primary = parseSentence(
    command.value,
    dictionary,
    profile.parserStopsAtTenthWord,
    profile.parserDefaultsLoneAAndI,
    profile.parserStripsPunctuation,
  );
  if (primary.unknownPosition || !primary.words.length)
    return { answers: [], misses: [], offer: "" };
  const kept = primary.tokens
    .filter((token) => token.status === "known")
    .map((token) => token.text);
  const looks = LOOKING.some((word) => dictionary.get(word) === primary.words[0]);
  const tail = looks ? kept.slice(1).join(" ") : "";
  const examples = [
    ...new Set([
      command.value,
      kept.join(" "),
      kept.at(-1)!,
      ...(tail ? [`examine ${tail}`, `inspect ${tail}`] : []),
      ...also.value,
    ]),
  ];
  const patterns = [
    primary,
    ...also.value.map((sentence) =>
      parseSentence(
        sentence,
        dictionary,
        profile.parserStopsAtTenthWord,
        profile.parserDefaultsLoneAAndI,
        profile.parserStripsPunctuation,
      ),
    ),
  ];
  const answers: string[] = [];
  const misses: string[] = [];
  for (const example of examples) {
    const parsed = parseSentence(
      example,
      dictionary,
      profile.parserStopsAtTenthWord,
      profile.parserDefaultsLoneAAndI,
      profile.parserStripsPunctuation,
    );
    const matches =
      !parsed.unknownPosition &&
      patterns.some(
        (pattern) =>
          !pattern.unknownPosition &&
          parsed.words.length === pattern.words.length &&
          parsed.words.every((id, index) => id === pattern.words[index]),
      );
    (matches ? answers : misses).push(example);
  }
  return {
    answers,
    misses,
    offer: misses.find((sentence) => /^(examine|inspect) /.test(sentence)) ?? "",
  };
});
</script>
<template>
  <label
    >When the player types…<UiInput
      size="sm"
      v-model="command"
      placeholder="look at sun"
      required
      :disabled
  /></label>
  <p
    v-if="check.answers.length"
    class="parser-check"
    data-testid="guided-parser-check"
    aria-live="polite"
  >
    Answers: {{ check.answers.join(", ")
    }}<template v-if="check.misses.length"> · Not: {{ check.misses.join(", ") }}</template>
  </p>
  <template v-if="reply">
    <label
      >The game says…<UiInput
        tag="textarea"
        size="sm"
        v-model="response"
        required
        maxlength="512"
        rows="2"
        :disabled
      />
    </label>
    <!-- After the reply, so Tab from the sentence lands where the reply is typed. -->
    <div v-if="check.offer">
      <UiButton
        size="sm"
        variant="ghost"
        :disabled
        :title="disabled ? 'Finish the current change, then add an answer' : undefined"
        @click="also = [...also, check.offer]"
        >Also answer {{ check.offer }}</UiButton
      >
    </div>
    <AgiMessagePreview v-if="response" :text="response" :profile :visual />
  </template>
</template>
<style scoped>
label {
  display: grid;
  gap: var(--space-2);
  margin: var(--space-3) 0;
  font-size: var(--text-sm);
  color: var(--ink-2);
}
textarea {
  resize: vertical;
}
.parser-check {
  margin: var(--space-2) 0;
  font-size: var(--text-xs);
  line-height: var(--leading);
  color: var(--ink-2);
}
</style>
