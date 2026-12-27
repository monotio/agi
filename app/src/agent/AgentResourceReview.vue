<script setup lang="ts">
import { documentLabel } from "../../../src/logic/numberedLabels.ts";
import { projectLabelContext } from "../shell/projectLabelContext.ts";
import { bytesToBase64 } from "../../../src/crypto.ts";
import { launchRemovalMessages } from "../../../src/authoring/projectRemoval.ts";
import { readWorldLaunches } from "../../../src/authoring/launches.ts";
import { computed, defineAsyncComponent, ref, watchEffect } from "vue";
import { createPictureSurface } from "../../../src/types.ts";
import type { GameContainer } from "../../../src/types.ts";
import type { ProjectContent } from "../../../src/authoring/projectContent.ts";
import type { AgiProfile } from "../../../src/runtime/profile.ts";
import { renderPicture } from "../../../src/picture/renderer.ts";
import { encodePngRgba } from "../../../src/creative/composite.ts";
import { imageReviewTargets, pictureReviewPixels } from "./workspaceImageReview.ts";
import { colourTableForProfile } from "../../../src/runtime/colourTables.ts";
import { useEngineApi } from "../engine/engineContext.ts";
import { renderSoundPreview } from "../../../src/sound/preview.ts";
import {
  gameTestActionCount,
  gameTestReviewChanges,
  readGameTestReviewSide,
} from "../../../src/agent/gameTestReview.ts";
import { readInventoryObjects } from "../../../src/authoring/inventory.ts";
import { parseWordsTok } from "../../../src/logic/words.ts";
import { compileCapturedResource, reviewText } from "./agentResultPreview.ts";
import AgentViewReview from "./AgentViewReview.vue";
import { readViewReviewSide } from "./viewReview.ts";
const props = defineProps<{
  documentKey: string;
  before: ProjectContent | undefined;
  beforeDocuments: Readonly<Record<string, ProjectContent>>;
  afterDocuments: Readonly<Record<string, ProjectContent>>;
  after: ProjectContent | null;
  beforeImage: GameContainer | undefined;
  afterImage: GameContainer | undefined;
  profile: AgiProfile;
  navigation?: boolean;
  inspection?: boolean;
  /** What the two sides are called; "Before" and "After" when omitted. */
  sideNames?: readonly [before: string, after: string];
  /** The page around the review already says whose the two sides are. */
  captioned?: boolean;
}>();
defineEmits<{ open: [target: { resource: string; loop: number; cel: number }] }>();
const engine = useEngineApi();
const sideName = (index: number) => props.sideNames?.[index] ?? (index ? "After" : "Before");
const launchChanges = computed(() => {
  if (props.after !== null || !props.documentKey.startsWith("logic:")) return [];
  const worldText = props.beforeDocuments["world"];
  if (typeof worldText !== "string") return [];
  const world = JSON.parse(worldText) as { launches?: unknown };
  return launchRemovalMessages(
    world.launches === undefined ? undefined : readWorldLaunches(world.launches),
    new Set([props.documentKey]),
    projectLabelContext(props.beforeDocuments, props.profile),
  );
});
const CodeDiff = defineAsyncComponent(() => import("../studio/logic/AgentCodeDiff.vue"));
const SoundPreview = defineAsyncComponent(() => import("../authoring/SoundPreview.vue"));
/** The side that deleted the part: words say so, in place of an empty picture. */
const deleted = computed(() =>
  props.after === null ? 1 : props.sideNames && props.before === undefined ? 0 : undefined,
);
const sides = computed(() =>
  [
    { image: props.beforeImage, index: 0 },
    { image: props.afterImage, index: 1 },
  ].filter(({ index }) => index !== (props.inspection ? 0 : deleted.value)),
);
function dataUrl(bytes: Uint8Array, mime: string): string {
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}
const targets = computed(() =>
  props.documentKey === "images"
    ? imageReviewTargets(props.beforeDocuments, props.afterDocuments)
    : [props.documentKey],
);
const images = computed(() =>
  targets.value.flatMap((target) => {
    const [kind, num] = target.split(":");
    if (kind !== "picture") return [];
    return sides.value
      .filter(({ image }) => image !== undefined)
      .map(({ image, index }) => {
        const label = `${documentLabel(target, projectLabelContext(index ? props.afterDocuments : props.beforeDocuments, props.profile))} ${sideName(index)}`;
        const bytes = image?.getResource(kind, Number(num));
        const surface = createPictureSurface();
        if (bytes) renderPicture(bytes, surface, { profile: props.profile });
        const png = encodePngRgba(
          320,
          168,
          pictureReviewPixels(
            surface.visual,
            index ? props.afterDocuments : props.beforeDocuments,
            target,
            colourTableForProfile(props.profile),
          ),
        );
        return {
          label,
          caption: props.inspection ? "Preview" : sideName(index),
          url: dataUrl(png, "image/png"),
        };
      });
  }),
);
function readView(
  resource: string,
  content: ProjectContent | null | undefined,
  image?: GameContainer,
) {
  const num = Number(resource.split(":")[1]);
  return readViewReviewSide(() => {
    if (content === null || content instanceof Uint8Array) return content;
    const bytes = image?.getResource("view", num);
    if (bytes || content === undefined) return bytes ?? null;
    return compileCapturedResource({ [resource]: content }, resource, props.profile)?.getResource(
      "view",
      num,
    );
  }, props.profile);
}
const views = computed(() =>
  targets.value
    .filter((target) => target.startsWith("view:"))
    .map((resource) => {
      const bundled = props.documentKey === "images";
      return {
        resource,
        label: bundled
          ? documentLabel(resource, projectLabelContext(props.afterDocuments, props.profile))
          : undefined,
        before: props.inspection
          ? undefined
          : readView(
              resource,
              bundled ? props.beforeDocuments[resource] : props.before,
              props.beforeImage,
            ),
        after: readView(
          resource,
          bundled ? props.afterDocuments[resource] : props.after,
          props.afterImage,
        ),
      };
    }),
);
const editorSession = computed(() => {
  void engine.state.patchTick;
  return props.navigation && views.value.length ? engine.getProjectSession() : undefined;
});
const draftTick = ref(0);
watchEffect((cleanup) => {
  const session = editorSession.value;
  if (session) cleanup(session.subscribeDrafts(() => draftTick.value++));
});
const currentViews = computed(() => {
  void draftTick.value;
  void engine.state.patchTick;
  const current = editorSession.value?.workingSnapshot();
  if (!current) return {};
  return Object.fromEntries(
    views.value.map(({ resource }) => [
      resource,
      readView(resource, current.read(resource)?.content),
    ]),
  );
});
const sounds = computed(() => {
  if (!props.documentKey.startsWith("sound:")) return [];
  return sides.value
    .filter(({ image }) => image !== undefined)
    .map(({ image, index }) => {
      const bytes = image?.getResource("sound", Number(props.documentKey.split(":")[1]));
      return {
        caption: `${documentLabel(props.documentKey, projectLabelContext(index ? props.afterDocuments : props.beforeDocuments, props.profile))}${props.inspection ? "" : ` ${sideName(index)}`}`,
        url: bytes ? dataUrl(renderSoundPreview(bytes, props.profile).wav, "audio/wav") : "",
      };
    });
});
// A LOGIC kept as compiled bytes reads as the editor shows it, on both sides.
const beforeText = computed(() =>
  reviewText(props.documentKey, props.before, props.beforeDocuments, props.profile),
);
const afterText = computed(() =>
  reviewText(props.documentKey, props.after, props.afterDocuments, props.profile),
);
const source = computed(() => (props.inspection ? afterText.value : undefined));
const testChanges = computed(() => {
  if (props.documentKey !== "tests" || props.inspection) return [];
  try {
    return gameTestReviewChanges(props.before, props.after, props.profile);
  } catch {
    return [];
  }
});
const tests = computed(() => {
  if (props.documentKey !== "tests") return [];
  return sides.value.map(({ index }) => {
    const content = index ? props.after : props.before;
    const label = props.inspection ? "Tests" : sideName(index);
    return { label, ...readGameTestReviewSide(content, props.profile) };
  });
});
function entries(content: ProjectContent | null | undefined): string[] {
  if (content === null || content === undefined) return [];
  if (typeof content === "string") {
    try {
      const value: unknown = JSON.parse(content);
      if (Array.isArray(value)) return value.map((entry) => JSON.stringify(entry));
    } catch {
      /* Source diff remains available. */
    }
    return content.split("\n");
  }
  if (props.documentKey === "words")
    return parseWordsTok(content).map(({ word, id }) => JSON.stringify([word, id]));
  if (props.documentKey === "inventory")
    return readInventoryObjects(content, props.profile).map((entry) => JSON.stringify(entry));
  return [`${content.byteLength} bytes`];
}
const beforeBytes = computed(() => (props.before instanceof Uint8Array ? props.before.length : 0));
const afterBytes = computed(() => (props.after instanceof Uint8Array ? props.after.length : 0));
const added = computed(() =>
  entries(props.after).filter((entry) => !entries(props.before).includes(entry)),
);
const removed = computed(() =>
  entries(props.before).filter((entry) => !entries(props.after).includes(entry)),
);
</script>
<template>
  <p v-for="message in launchChanges" :key="message" data-testid="launch-removal-change">
    {{ message }}
  </p>
  <template v-if="!captioned">
    <p v-if="deleted !== undefined">{{ deleted ? "The Agent" : "You" }} deleted this.</p>
    <p v-else-if="sideNames && !images.length && !views.length && !sounds.length">
      Lines marked − are your version. Lines marked + are the Agent's.
    </p>
  </template>
  <template v-if="images.length || views.length">
    <div v-if="images.length" class="agent-art-review" data-testid="agent-art-review">
      <figure v-for="image in images" :key="image.label">
        <figcaption>{{ image.caption }}</figcaption>
        <img v-if="image.url" :src="image.url" :alt="`${documentKey} ${image.label}`" /><span v-else
          >Empty</span
        >
      </figure>
    </div>
    <AgentViewReview
      v-for="view in views"
      :key="view.resource"
      v-bind="view"
      :profile="profile"
      :navigation="navigation"
      :side-names="sideNames"
      :current="currentViews[view.resource]"
      @open="$emit('open', $event)"
    />
  </template>
  <SoundPreview
    v-else-if="sounds.length"
    :audio="sounds.filter((sound) => sound.url)"
    class="agent-sound-review"
  />
  <div
    v-else-if="props.documentKey === 'tests'"
    class="agent-tests-review"
    data-testid="agent-tests-review"
  >
    <template v-for="change in testChanges" :key="change.line">
      <p data-testid="agent-test-change">{{ change.line }}</p>
      <table v-if="change.rows.length" data-testid="agent-test-change-detail">
        <thead>
          <tr>
            <th></th>
            <th>{{ sideName(0) }}</th>
            <th>{{ sideName(1) }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in change.rows" :key="row.label">
            <th scope="row">{{ row.label }}</th>
            <td>{{ row.before }}</td>
            <td>{{ row.after }}</td>
          </tr>
        </tbody>
      </table>
    </template>
    <section v-for="side in tests" :key="side.label">
      <h4>{{ side.label }}</h4>
      <p v-if="side.cause" data-testid="agent-tests-cause">{{ side.cause }}</p>
      <table v-else-if="side.tests.length">
        <thead>
          <tr>
            <th>Test</th>
            <th>Room</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="test in side.tests" :key="test.name">
            <td>{{ test.name }}</td>
            <td>{{ test.room }}</td>
            <td>{{ gameTestActionCount(test) }}</td>
          </tr>
        </tbody>
      </table>
      <p v-else>Empty</p>
    </section>
  </div>
  <div
    v-else-if="documentKey === 'words' || documentKey === 'inventory'"
    class="agent-entry-review"
  >
    <pre v-for="entry in removed" :key="`removed-${entry}`" class="agent-entry-review__removed">
− {{ entry }}</pre>
    <pre v-for="entry in added" :key="`added-${entry}`" class="agent-entry-review__added">
+ {{ entry }}</pre>
  </div>
  <pre v-else-if="source !== undefined" class="agent-source-preview">{{ source }}</pre>
  <CodeDiff
    v-else-if="beforeText !== undefined || afterText !== undefined"
    :before="beforeText ?? ''"
    :after="afterText ?? ''"
  />
  <p v-else>{{ beforeBytes }} → {{ afterBytes }} bytes</p>
</template>
<style scoped>
.agent-art-review {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-3);
}
.agent-art-review figure {
  margin: 0;
  min-width: 0;
}
.agent-art-review img {
  width: 100%;
  image-rendering: pixelated;
}
.agent-art-review figcaption {
  color: var(--ink-2);
  font-size: var(--text-xs);
  margin-bottom: var(--space-2);
}
.agent-entry-review pre {
  white-space: pre-wrap;
  font-size: var(--text-xs);
}
.agent-entry-review__added {
  color: var(--ok);
}
.agent-entry-review__removed {
  color: var(--danger);
}
.agent-sound-review audio {
  width: 100%;
}
.agent-tests-review table {
  width: 100%;
  font-size: var(--text-xs);
  border-collapse: collapse;
}
.agent-tests-review th,
.agent-tests-review td {
  padding: var(--space-2);
  border-bottom: 1px solid var(--hairline);
  text-align: left;
  vertical-align: top;
  overflow-wrap: anywhere;
}
.agent-source-preview {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: var(--text-xs);
}
</style>
