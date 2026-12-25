<script setup lang="ts">
/**
 * Release highlights dialog, lazily loaded from HomeIntro.vue so the Home
 * startup path stays unaffected. Shows a release's points, with a real
 * screenshot where there is one, direct in-app actions, contributor thanks
 * and a link to GitHub release notes.
 */
import { computed, ref } from "vue";
import UiButton from "../ui/UiButton.vue";
import UiChip from "../ui/UiChip.vue";
import UiDialog from "../ui/UiDialog.vue";
import UiIcon from "../ui/UiIcon.vue";
import { useAiSettings } from "../settings/useAiSettings.ts";
import { useShellBridge } from "../shell/shellBridge.ts";
import { RELEASE_HIGHLIGHTS, type ReleaseActionKind } from "./whatsNewContent.ts";

const open = defineModel<boolean>("open", { required: true });
const bridge = useShellBridge();
const { openAiSettings } = useAiSettings();

const selectedVersion = ref<string>(RELEASE_HIGHLIGHTS[0]!.version);
const currentRelease = computed(
  () =>
    RELEASE_HIGHLIGHTS.find((entry) => entry.version === selectedVersion.value) ??
    RELEASE_HIGHLIGHTS[0]!,
);

const baseUrl = import.meta.env.BASE_URL;

function imageSrc(relativePath: string): string {
  return `${baseUrl}${relativePath}`;
}

function runAction(kind: ReleaseActionKind): void {
  open.value = false;
  if (kind === "create") {
    bridge.openCreateSection();
  } else if (kind === "ai-settings") {
    void openAiSettings(null, "header");
  }
}
</script>

<template>
  <UiDialog
    v-model:open="open"
    title="What's new"
    description="Highlights for players and creators."
    size="lg"
    close-testid="whats-new-close"
    data-testid="whats-new-dialog"
  >
    <div class="whats-new">
      <nav v-if="RELEASE_HIGHLIGHTS.length > 1" class="whats-new__versions" aria-label="Releases">
        <button
          v-for="entry in RELEASE_HIGHLIGHTS"
          :key="entry.version"
          type="button"
          class="whats-new__version"
          :aria-current="entry.version === currentRelease.version ? 'true' : undefined"
          :data-testid="`whats-new-version-${entry.version}`"
          @click="selectedVersion = entry.version"
        >
          {{ entry.title }}
        </button>
      </nav>

      <header class="whats-new__hero">
        <div class="whats-new__meta">
          <UiChip tone="action" dot>{{ currentRelease.tag }}</UiChip>
          <span class="whats-new__date">{{ currentRelease.date }}</span>
        </div>
        <p class="whats-new__intro">{{ currentRelease.intro }}</p>
      </header>

      <section
        v-if="currentRelease.spotlight"
        class="whats-new__spotlight"
        aria-labelledby="whats-new-spotlight-heading"
        data-testid="whats-new-spotlight"
      >
        <h3 id="whats-new-spotlight-heading">{{ currentRelease.spotlight.title }}</h3>
        <p>{{ currentRelease.spotlight.body }}</p>
        <div class="whats-new__spotlight-actions">
          <UiButton
            variant="primary"
            size="sm"
            data-testid="whats-new-spotlight-action"
            @click="runAction(currentRelease.spotlight.action.kind)"
          >
            {{ currentRelease.spotlight.action.label }}
          </UiButton>
          <a
            :href="currentRelease.spotlight.linkUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="whats-new__github"
            data-testid="whats-new-spotlight-link"
          >
            <span>{{ currentRelease.spotlight.linkLabel }}</span>
            <UiIcon name="external-link" :size="14" />
          </a>
        </div>
      </section>

      <ol class="whats-new__list">
        <li
          v-for="item in currentRelease.items"
          :key="item.id"
          class="whats-new__card"
          :data-testid="`whats-new-item-${item.id}`"
        >
          <figure v-if="item.image" class="whats-new__figure">
            <img :src="imageSrc(item.image)" :alt="item.alt" loading="lazy" decoding="async" />
          </figure>
          <div class="whats-new__copy">
            <h3>{{ item.title }}</h3>
            <p>{{ item.body }}</p>
            <div v-if="item.action" class="whats-new__actions">
              <UiButton
                size="sm"
                :data-testid="`whats-new-action-${item.id}`"
                @click="runAction(item.action.kind)"
              >
                {{ item.action.label }}
              </UiButton>
            </div>
          </div>
        </li>
      </ol>

      <section
        v-if="currentRelease.contributors?.length"
        class="whats-new__thanks"
        aria-labelledby="whats-new-thanks-heading"
        data-testid="whats-new-thanks"
      >
        <h3 id="whats-new-thanks-heading">Community thanks</h3>
        <p v-for="person in currentRelease.contributors" :key="person.handle">
          <a :href="person.url" target="_blank" rel="noopener noreferrer">{{ person.handle }}</a>
          · {{ person.summary }}
        </p>
      </section>

      <footer class="whats-new__footer">
        <a
          :href="currentRelease.releaseUrl"
          target="_blank"
          rel="noopener noreferrer"
          class="whats-new__github"
          data-testid="whats-new-github-link"
        >
          <span>Read full release notes on GitHub</span>
          <UiIcon name="external-link" :size="14" />
        </a>
        <UiButton variant="primary" data-testid="whats-new-done" @click="open = false">
          Done
        </UiButton>
      </footer>
    </div>
  </UiDialog>
</template>

<style scoped>
.whats-new {
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
}

.whats-new__versions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.whats-new__version {
  padding: var(--space-1) var(--space-3);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-pill);
  background: var(--surface-2);
  color: var(--ink-2);
  font: var(--weight-medium) var(--text-xs) / 1.4 var(--font-sans);
  cursor: pointer;
}

.whats-new__version[aria-current="true"] {
  border-color: var(--action-line);
  color: var(--action);
}

.whats-new__hero {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.whats-new__meta {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.whats-new__date {
  color: var(--ink-3);
  font-size: var(--text-xs);
}

.whats-new__intro {
  margin: 0;
  color: var(--ink-2);
  font-size: var(--text-md);
  line-height: var(--leading);
}

.whats-new__spotlight {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4) var(--space-5);
  border: 1px solid var(--action-line);
  border-radius: var(--radius-lg);
  background: var(--surface-2);
}

.whats-new__spotlight h3 {
  margin: 0;
  color: var(--ink);
  font-size: var(--text-md);
  font-weight: var(--weight-semibold);
}

.whats-new__spotlight p {
  margin: 0;
  color: var(--ink-2);
  font-size: var(--text-sm);
  line-height: var(--leading);
}

.whats-new__spotlight-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-4);
}

.whats-new__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
  margin: 0;
  padding: 0;
  list-style: none;
}

.whats-new__card {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
  gap: var(--space-5);
  align-items: center;
  padding: var(--space-4);
  border: 1px solid var(--hairline);
  border-radius: var(--radius-lg);
  background: var(--surface-2);
}

.whats-new__figure {
  margin: 0;
  overflow: hidden;
  border: 1px solid var(--hairline);
  border-radius: var(--radius-md);
  background: var(--agi-0);
}

.whats-new__figure img {
  display: block;
  width: 100%;
  max-height: 360px;
  height: auto;
  object-fit: contain;
}

.whats-new__copy {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
}

.whats-new__copy:only-child {
  grid-column: 1 / -1;
}

.whats-new__copy h3 {
  margin: 0;
  color: var(--ink);
  font-size: var(--text-md);
  font-weight: var(--weight-semibold);
  line-height: 1.3;
}

.whats-new__copy p {
  margin: 0;
  color: var(--ink-2);
  font-size: var(--text-sm);
  line-height: var(--leading);
}

.whats-new__actions {
  margin-top: var(--space-1);
}

.whats-new__thanks {
  padding: var(--space-4);
  border: 1px solid var(--action-line);
  border-radius: var(--radius-lg);
  background: var(--surface-2);
}

.whats-new__thanks h3 {
  margin: 0 0 var(--space-2);
  color: var(--ink);
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
}

.whats-new__thanks p {
  margin: 0;
  color: var(--ink-2);
  font-size: var(--text-sm);
  line-height: var(--leading);
}

.whats-new__thanks a,
.whats-new__github {
  color: var(--action);
  text-decoration: none;
}

.whats-new__thanks a:hover,
.whats-new__github:hover {
  color: var(--action-hover);
  text-decoration: underline;
}

.whats-new__footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding-top: var(--space-2);
  border-top: 1px solid var(--hairline);
}

.whats-new__github {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
}

@media (max-width: 720px) {
  .whats-new__card {
    grid-template-columns: minmax(0, 1fr);
    gap: var(--space-3);
    padding: var(--space-3);
  }
}
</style>
