<script setup lang="ts">
import { numberedLabel } from "../../../src/logic/numberedLabels.ts";
/**
 * The top of the Home screen: the wordmark, two lines about the app and two
 * calls to action, beside a "Continue" card. The primary action continues the
 * game used last: one that was played, from its autosave, whose preview the
 * card shows, or one that was made here and never played, in Create. Without
 * either it plays the tutorial and the card shows the tutorial's opening screen.
 * When the last game ended by quitting, one line says so, with Play again and,
 * if it saved progress before the quit, Continue — which is the primary
 * action already when that game is the one the card shows.
 */
import {
  computed,
  defineAsyncComponent,
  onMounted,
  onUnmounted,
  ref,
  useTemplateRef,
  watch,
} from "vue";
import BootCard from "../ui/BootCard.vue";
import UiButton from "../ui/UiButton.vue";
import UiChip from "../ui/UiChip.vue";
import UiIcon from "../ui/UiIcon.vue";
import { useEngineApi } from "../engine/engineContext.ts";
import { useAiSettings } from "../settings/useAiSettings.ts";
import { useGameLibrary, type LibraryProgress } from "../library/useGameLibrary.ts";
import { useShellBridge } from "../shell/shellBridge.ts";
import { gameStorageKey, type InstalledGameDescriptor } from "../project/gameTypes.ts";
import type { CachedGameMeta } from "../project/gameStorage.ts";
import { installedProgressTarget, type ProgressTarget } from "../project/progressTarget.ts";
import { getKnownGameByRevision } from "../../../src/games/knownGames.ts";
import { firstRoomPicture, isOwnGame } from "./ownGame.ts";
import { catalogProjectId, useProjectRecovery } from "./projectRecovery.ts";
import { shelfTitle } from "./shelfIdentity.ts";
import { formatRelativeTime } from "./relativeTime.ts";
import { useLazyThumbnail } from "./useLazyThumbnail.ts";
import { useNow } from "./useNow.ts";

const { createOpen } = defineProps<{ createOpen: boolean }>();
const { state, resumeAudio, startOver } = useEngineApi();
const { llmConfig } = useAiSettings();
const {
  pendingAutosave,
  pendingProgressTarget,
  selectedTemplateId,
  savedGames,
  savedProgress,
  installedProgress,
  featuredCatalog,
  catalogEntries,
  catalogOpenings,
  catalogBusy,
  libraryActionBusy,
  importBusy,
  onResumeAutosave,
  onPlayLocalGame,
  onPlayLibraryGame,
  onStartLibraryGameOver,
  playCatalogGame,
} = useGameLibrary();
const bridge = useShellBridge();
const { isUnreadable, playGuarded } = useProjectRecovery();
const now = useNow();

/**
 * The last game played, when its proven pending offer is still current. The
 * offer's own target names the domain: a project locator resolves to the
 * saved entry of that id, an installed locator to the served folder whose
 * descriptor binds that exact address. A same-spelled entry from the other
 * domain lends nothing — no title, no preview.
 */
const last = computed(() => {
  const record = pendingAutosave.value;
  const target = pendingProgressTarget.value;
  if (!record || !target) return undefined;
  const saved =
    target.kind === "project"
      ? savedGames.value.find((game) => game.projectId === target.project)
      : undefined;
  const installed =
    target.kind === "installed"
      ? (state.installedGames ?? []).find(
          (game) =>
            game.revision !== undefined &&
            installedProgressTarget(game, game.revision)?.locator === target.locator,
        )
      : undefined;
  const older =
    target.kind === "project" && record.game.identity.revision !== target.identity.revision;
  return {
    record,
    older,
    usedAt: Math.max(record.savedAt, Date.parse(saved?.authoredAt ?? "") || 0),
    title:
      (saved ? shelfTitle(saved, catalogEntries.value) : undefined) ??
      installed?.title ??
      getKnownGameByRevision(record.game.identity.revision)?.title ??
      record.game.identity.project,
    screen:
      (older ? saved?.library?.preview : undefined) ?? record.preview ?? saved?.library?.preview,
  };
});

/** The newest game made here and never played, unless the last game played was used after it. */
const made = computed(() => {
  const game = savedGames.value.find((entry) => {
    const progress = savedProgress(entry.projectId);
    return (
      isOwnGame(entry) &&
      !isUnreadable(entry.projectId) &&
      progress.status === "ready" &&
      progress.autosave === null
    );
  });
  if (!game) return undefined;
  const editedAt = Date.parse(game.authoredAt);
  if (last.value && !(editedAt > last.value.usedAt)) return undefined;
  return { game, editedAt, title: shelfTitle(game, catalogEntries.value) };
});
const cardScreen = useTemplateRef("cardScreen");
const firstRoom = useLazyThumbnail(cardScreen, () =>
  made.value && !made.value.game.library?.preview ? firstRoomPicture(made.value.game) : undefined,
);

/**
 * The game that just quit, matched to its exact instance. A note carrying
 * the run's physical binding resolves by domain — a project locator to the
 * saved entry of that id, an installed locator to the served descriptor
 * whose own bound target is the same address — so a same-spelled entry in
 * the other domain never answers for it. A note with no binding resolves a
 * spelling only when exactly one domain claims it; a contested spelling is
 * nobody's.
 */
const ended = computed(() => {
  const note = state.gameEnded;
  if (!note) return undefined;
  const binding = note.progressTarget;
  let game: CachedGameMeta | undefined;
  let installed: InstalledGameDescriptor | undefined;
  if (binding?.kind === "project") {
    // Only the note's own incarnation may lend its card, title and
    // actions: a ready saved target bound to this exact locator and full
    // identity. A same-id body on another epoch or another revision — a
    // removed and recreated project — leaves the note informational.
    const candidate = savedGames.value.find((entry) => entry.projectId === binding.project);
    const progress = candidate === undefined ? undefined : savedProgress(candidate.projectId);
    if (
      progress?.status === "ready" &&
      progress.target.locator === binding.locator &&
      progress.target.identity.project === binding.identity.project &&
      progress.target.identity.revision === binding.identity.revision
    )
      game = candidate;
  } else if (binding?.kind === "installed") {
    installed = (state.installedGames ?? []).find(
      (entry) =>
        entry.revision !== undefined &&
        installedProgressTarget(entry, entry.revision)?.locator === binding.locator &&
        installedProgressTarget(entry, entry.revision)?.identity.revision ===
          binding.identity.revision,
    );
  } else {
    const saved = savedGames.value.find((entry) => entry.projectId === note.projectId);
    const local = (state.installedGames ?? []).find(
      (entry) => gameStorageKey({ installed: true, ...entry }) === note.projectId,
    );
    if (local === undefined) game = saved;
    else if (saved === undefined) installed = local;
  }
  const progress = game
    ? savedProgress(game.projectId)
    : installed !== undefined
      ? installedProgress(installed)
      : undefined;
  return {
    source: note,
    title: game ? shelfTitle(game, catalogEntries.value) : (installed?.title ?? note.title),
    game,
    installed,
    binding,
    playable: game !== undefined || installed !== undefined,
    saved: progress?.status === "ready" && progress.autosave !== null,
    continued:
      made.value === undefined &&
      binding !== undefined &&
      pendingProgressTarget.value?.locator === binding.locator,
  };
});

/**
 * Whether a live progress read still binds the quit note's own physical
 * target — exact locator plus full identity. A same-id body rebound to
 * another epoch, or the same epoch serving another revision, is a
 * different instance and answers false.
 */
function bindsNote(progress: LibraryProgress | undefined, binding: ProgressTarget): boolean {
  return (
    progress?.status === "ready" &&
    progress.target.locator === binding.locator &&
    progress.target.identity.project === binding.identity.project &&
    progress.target.identity.revision === binding.identity.revision
  );
}

/** The exact quit note owns its parked action until it leaves the surface. */
function ownsAction(note: { readonly source: object }): () => boolean {
  return () => ended.value?.source === note.source;
}

/** Play again starts over: a fresh boot, past any progress saved before the quit. */
function playAgain(): void {
  const note = ended.value;
  if (!note) return;
  const { game, installed, binding } = note;
  const isCurrent = ownsAction(note);
  if (game)
    void playGuarded(game.projectId, async () => {
      // The note's captured binding is re-proven at dispatch and again
      // after the audio wait, and the note itself must still be the one on
      // show: a stale or departed quit note can never clear or boot the
      // body recreated under the same id.
      if (!isCurrent()) return;
      if (binding !== undefined && !bindsNote(savedProgress(game.projectId), binding)) return;
      if (!note.saved) {
        if (binding !== undefined) await resumeAudio();
        if (!isCurrent()) return;
        if (binding !== undefined && !bindsNote(savedProgress(game.projectId), binding)) return;
        await onPlayLibraryGame(game, binding, isCurrent);
        return;
      }
      if (binding === undefined) {
        await onStartLibraryGameOver(game, isCurrent);
        return;
      }
      await resumeAudio();
      if (!isCurrent()) return;
      const progress = savedProgress(game.projectId);
      if (progress.status !== "ready" || !bindsNote(progress, binding)) return;
      await startOver(progress.target.locator, llmConfig());
    });
  else if (installed) {
    const progress = installedProgress(installed);
    if (note.saved && progress.status === "ready") {
      void (async () => {
        await resumeAudio();
        if (!isCurrent()) return;
        // The live descriptor for the binding's own folder — the card the
        // note captured may have been replaced while audio waited, and only
        // the descriptor serving now can answer the note's exact target.
        const current =
          binding?.kind === "installed"
            ? (state.installedGames ?? []).find((entry) => entry.folder === binding.folder)
            : installed;
        if (current === undefined) return;
        const live = installedProgress(current);
        if (live.status !== "ready") return;
        if (binding !== undefined && !bindsNote(live, binding)) return;
        await startOver(live.target.locator, llmConfig());
      })();
    } else void onPlayLocalGame(installed.folder ?? installed.hash, binding, isCurrent);
  }
}

function continueEnded(): void {
  const note = ended.value;
  if (!note) return;
  const { game, installed, binding } = note;
  const isCurrent = ownsAction(note);
  if (game)
    void playGuarded(game.projectId, async () => {
      // The binding travels into the play path itself: after every awaited
      // bind and audio wait the live body must still be the exact instance
      // this note proved — a rebound epoch or replaced revision refuses —
      // and the note itself must still be the one on show.
      if (!isCurrent()) return;
      if (binding !== undefined && !bindsNote(savedProgress(game.projectId), binding)) return;
      await onPlayLibraryGame(game, binding, isCurrent);
    });
  else if (installed) {
    if (!isCurrent()) return;
    if (binding !== undefined && !bindsNote(installedProgress(installed), binding)) return;
    void onPlayLocalGame(installed.folder ?? installed.hash, binding, isCurrent);
  }
}

const tutorialScreen = computed(
  () => catalogOpenings.value[featuredCatalog.id]?.preview ?? featuredCatalog.preview,
);

const WhatsNewDialog = defineAsyncComponent(() => import("./WhatsNewDialog.vue"));
const whatsNewMounted = ref(false);
const whatsNewOpen = ref(false);

function openWhatsNew(): void {
  whatsNewMounted.value = true;
  whatsNewOpen.value = true;
}

function syncWhatsNewHash(): void {
  if (location.hash === "#whats-new") openWhatsNew();
}

onMounted(() => {
  syncWhatsNewHash();
  window.addEventListener("hashchange", syncWhatsNewHash);
});

onUnmounted(() => {
  window.removeEventListener("hashchange", syncWhatsNewHash);
});

watch(whatsNewOpen, (isOpen) => {
  if (!isOpen && location.hash === "#whats-new") {
    history.replaceState(null, "", `${location.pathname}${location.search}`);
  }
});

/** What the primary action and its card offer. */
const offer = computed(() => {
  if (made.value) {
    const { game, title, editedAt } = made.value;
    return {
      title,
      verb: "Continue",
      meta: `Edited ${formatRelativeTime(editedAt, now.value)}`,
      screen: game.library?.preview ?? firstRoom.src.value,
      alt: `${title}, first room`,
    };
  }
  if (last.value) {
    const { title, older, record } = last.value;
    const room = numberedLabel("room", record.room);
    return {
      title,
      verb: older ? "Play" : "Continue",
      meta: `${room} · played ${formatRelativeTime(record.savedAt, now.value)}`,
      screen: last.value.screen,
      alt: `${title}, current screen in room ${record.room}`,
    };
  }
  return {
    title: featuredCatalog.title,
    verb: "Play",
    meta: featuredCatalog.description,
    screen: tutorialScreen.value,
    alt: `${featuredCatalog.title} opening room`,
  };
});

const primaryDisabled = computed(
  () =>
    libraryActionBusy.value ||
    importBusy.value ||
    (!made.value && !last.value && catalogBusy.value[featuredCatalog.id] === true),
);

function onPrimary(): void {
  if (primaryDisabled.value) return;
  const record = last.value?.record;
  if (made.value) bridge.openLogicProject(made.value.game.projectId);
  else if (record) void playGuarded(record.game.identity.project, onResumeAutosave);
  else
    void playGuarded(catalogProjectId(featuredCatalog), () => playCatalogGame(featuredCatalog.id));
}
</script>

<template>
  <section class="intro" aria-labelledby="welcome-title">
    <div class="intro-copy">
      <!-- The wordmark in the interpreter's own font; the heading's text is
           for assistive tech and search, the boot card for the eye. -->
      <h1 id="welcome-title" class="intro-title">
        <BootCard class="intro-boot" /><span class="intro-title__text">AGI IS HERE.</span>
      </h1>
      <p class="intro-line">Play Sierra-style adventures and build your own.</p>
      <p class="intro-about">A free AGI editor in your browser. AI is optional.</p>
      <div class="intro-ctas">
        <UiButton
          variant="primary"
          icon="play"
          class="intro-cta"
          data-testid="intro-primary"
          :disabled="primaryDisabled"
          @click="onPrimary"
        >
          {{ made || last ? `${offer.verb} ${offer.title}` : "Play the tutorial" }}
        </UiButton>
        <UiButton
          icon="sparkles"
          class="intro-cta"
          data-testid="create-adventure-toggle"
          aria-controls="create-adventure"
          :aria-expanded="createOpen"
          @click="
            selectedTemplateId = '';
            bridge.openCreateSection();
          "
        >
          Make a new game
        </UiButton>
      </div>
      <div class="intro-release-row">
        <button
          type="button"
          class="intro-release"
          data-testid="whats-new-trigger"
          @click="openWhatsNew"
        >
          <UiChip tone="action" dot>New in 1.3.5</UiChip>
          <span class="intro-release__summary">
            A guide to your first game, and more room to edit
          </span>
          <UiIcon name="chevron-right" :size="15" />
        </button>
      </div>
      <WhatsNewDialog v-if="whatsNewMounted" v-model:open="whatsNewOpen" />
      <p v-if="ended" class="intro-ended" role="status" data-testid="game-ended">
        <span
          ><strong>{{ ended.title }}</strong> · The game ended.</span
        >
        <template v-if="ended.playable">
          <UiButton
            size="sm"
            variant="ghost"
            data-testid="game-ended-play-again"
            :disabled="libraryActionBusy || importBusy"
            @click="playAgain"
          >
            Play again
          </UiButton>
          <UiButton
            v-if="ended.saved && !ended.continued"
            size="sm"
            variant="ghost"
            data-testid="game-ended-continue"
            :disabled="libraryActionBusy || importBusy"
            @click="continueEnded"
          >
            Continue
          </UiButton>
        </template>
      </p>
    </div>

    <figure class="continue" data-testid="home-continue">
      <button
        ref="cardScreen"
        type="button"
        class="continue-screen"
        :class="{ 'continue-screen--playable': !primaryDisabled }"
        :disabled="primaryDisabled"
        :aria-label="`Open ${offer.title}`"
        @click="onPrimary"
      >
        <img v-if="offer.screen" :src="offer.screen" :alt="offer.alt" />
        <div v-else class="continue-empty" aria-hidden="true"></div>
        <span v-if="!primaryDisabled" class="continue-pill" aria-hidden="true">
          <UiIcon name="play" :size="16" />{{ offer.verb }}
        </span>
      </button>
      <figcaption class="continue-meta">
        <div class="continue-text">
          <strong>{{ offer.title }}</strong>
          <span>{{ offer.meta }}</span>
        </div>
        <template v-if="!made">
          <UiChip v-if="last" tone="ok" dot>Autosaved</UiChip>
          <UiChip v-else>Tutorial</UiChip>
        </template>
      </figcaption>
    </figure>
  </section>
</template>

<style scoped>
.intro {
  display: grid;
  grid-template-columns: minmax(0, 1.2fr) minmax(0, 0.9fr);
  gap: var(--space-7);
  align-items: center;
  padding: var(--space-2) 0 0;
}
.intro-title {
  margin: 0 0 var(--space-4);
  line-height: 0;
}
/* Visually hidden, still the heading's accessible name. */
.intro-title__text {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.intro-line {
  max-width: 34rem;
  margin: 0 0 var(--space-1);
  color: var(--ink-2);
  font-size: var(--text-lg);
  line-height: var(--leading);
}
.intro-about {
  margin: 0 0 var(--space-5);
  color: var(--ink-3);
  font-size: var(--text-sm);
  line-height: var(--leading);
}
.intro-line a {
  color: inherit;
  text-decoration-color: var(--hairline-strong);
  text-underline-offset: 3px;
}
.intro-line a:hover {
  color: var(--action-hover);
  text-decoration-color: currentColor;
}
.intro-ctas {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
}
/* A long game title wraps inside the button rather than widening the page. */
.intro-cta {
  max-width: 100%;
  white-space: normal;
  text-align: left;
}
.intro-release-row {
  margin-top: var(--space-3);
}
.intro-release {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  max-width: 100%;
  padding: var(--space-1) var(--space-3) var(--space-1) var(--space-1);
  border: 1px solid var(--hairline);
  border-radius: var(--radius-pill);
  background: var(--surface-1);
  color: var(--ink-2);
  font: var(--weight-medium) var(--text-xs) / 1.4 var(--font-sans);
  text-align: left;
  cursor: pointer;
  transition:
    border-color var(--t-fast),
    color var(--t-fast),
    background var(--t-fast);
}
.intro-release:hover {
  border-color: var(--action-line);
  background: var(--surface-2);
  color: var(--ink);
}
.intro-release__summary {
  min-width: 0;
}
.intro-ended {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2) var(--space-3);
  margin: var(--space-5) 0 0;
  color: var(--ink-2);
  font-size: var(--text-sm);
}
.intro-ended strong {
  color: var(--ink);
  font-weight: var(--weight-semibold);
}
.continue {
  min-width: 0;
  width: 100%;
  max-width: 420px;
  justify-self: end;
  margin: 0;
  overflow: hidden;
  border: 1px solid var(--hairline);
  border-radius: var(--radius-lg);
  background: var(--surface-1);
  transition: border-color var(--duration-fast) var(--ease-out);
}
.continue:hover {
  border-color: var(--hairline-strong);
}
.continue-screen {
  position: relative;
  display: block;
  width: 100%;
  padding: 0;
  border: 0;
  overflow: hidden;
  aspect-ratio: 8 / 5;
  background: var(--agi-0);
  font: inherit;
  text-align: left;
}
.continue-screen:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: -2px;
}
.continue-screen--playable {
  cursor: pointer;
}
.continue-screen--playable::after {
  position: absolute;
  inset: 0;
  background: var(--scrim);
  content: "";
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--duration-fast) var(--ease-out);
}
.continue-pill {
  position: absolute;
  z-index: 1;
  top: 50%;
  left: 50%;
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-5) var(--space-2) var(--space-4);
  border: 1px solid var(--action-line);
  border-radius: var(--radius-pill);
  color: var(--action);
  background: var(--surface-overlay);
  box-shadow: var(--shadow-pop);
  font: var(--weight-semibold) var(--text-sm) / var(--leading-tight) var(--font-sans);
  white-space: nowrap;
  opacity: 0;
  pointer-events: none;
  transform: translate(-50%, -50%) scale(0.96);
  transition:
    opacity var(--duration-fast) var(--ease-out),
    transform var(--duration-fast) var(--ease-out);
}
.continue-screen--playable:is(:hover, :focus-visible) .continue-pill {
  opacity: 1;
  transform: translate(-50%, -50%);
}
.continue-screen--playable:is(:hover, :focus-visible)::after {
  opacity: 0.5;
}
.continue-screen img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  image-rendering: pixelated;
}
.continue-empty {
  height: 100%;
  background: linear-gradient(145deg, var(--surface-2), var(--surface-sunken));
}
.continue-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-4);
}
.continue-text {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: var(--space-0);
}
.continue-text strong {
  color: var(--ink);
  font-size: var(--text-md);
  font-weight: var(--weight-semibold);
}
.continue-text span {
  color: var(--ink-3);
  font-size: var(--text-xs);
}
@media (max-width: 860px) {
  .intro {
    grid-template-columns: minmax(0, 1fr);
    gap: var(--space-6);
    padding: var(--space-3) 0 0;
  }
  .continue {
    max-width: none;
    justify-self: stretch;
  }
}
@media (max-width: 560px) {
  .intro-release {
    border-radius: var(--radius-lg);
    padding: var(--space-2) var(--space-3);
  }
}
</style>
