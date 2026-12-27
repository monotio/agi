<script setup lang="ts">
import { ref } from "vue";
import UiBanner from "./UiBanner.vue";
import UiButton from "./UiButton.vue";
import UiChip from "./UiChip.vue";
import UiDialog from "./UiDialog.vue";
import UiDisclosure from "./UiDisclosure.vue";
import UiField from "./UiField.vue";
import UiIcon from "./UiIcon.vue";
import UiIconButton from "./UiIconButton.vue";
import UiInput from "./UiInput.vue";
import UiKbd from "./UiKbd.vue";
import UiPanel from "./UiPanel.vue";
import UiPopover from "./UiPopover.vue";
import UiSegmented from "./UiSegmented.vue";
import UiSelect from "./UiSelect.vue";
import UiSheet from "./UiSheet.vue";
import UiSwitch from "./UiSwitch.vue";
import UiTabs from "./UiTabs.vue";
import UiToast from "./UiToast.vue";
import UiZoom from "./UiZoom.vue";
import BootCard from "./BootCard.vue";
import BrandMark from "./BrandMark.vue";
import { componentPurpose } from "./componentPurpose.ts";
import { keyLabel } from "./keyLabel.ts";
import { ICONS, type IconName } from "./icons.ts";

/** Dev and test only (ui-gallery.html is not a build input): every primitive in every state. */
const purposes = Object.entries(
  import.meta.glob<string>(["./*.vue", "!./UiGallery.vue", "../studio/workspace/EditorFrame.vue"], {
    query: "?raw",
    import: "default",
    eager: true,
  }),
).map(([path, source]) => [path.replace(/^.*\/|\.vue$/g, ""), componentPurpose(source)] as const);
const lens = ref<"art" | "depth">("depth");
const dialogOpen = ref(false);
const title = ref("The Clearing");
const exitTo = ref("9");
const pressed = ref(true);
const sound = ref(true);
const crt = ref(false);
const provider = ref("anthropic");
const notes = ref("A quiet note about the room.");
const demoTab = ref<"screen" | "state" | "timeline">("screen");
const sheetOpen = ref(true);
const popoverOpen = ref(false);
const demoTabs = [
  { value: "screen", label: "screen" },
  { value: "state", label: "state" },
  { value: "timeline", label: "timeline" },
] as const;
const iconNames = Object.keys(ICONS) as IconName[];
const surfaces = ["surface-sunken", "surface-0", "surface-1", "surface-2", "surface-3"];
const inks = ["ink", "ink-2", "ink-3", "ink-disabled", "action", "ok", "warn", "danger"];
</script>

<template>
  <main class="gallery">
    <h1 class="wordmark">UI GALLERY</h1>

    <section>
      <h2>Shared components</h2>
      <p v-for="[name, purpose] in purposes" :key="name" class="note">
        <code>{{ name }}</code> {{ purpose }}
      </p>
    </section>

    <section>
      <h2>Buttons</h2>
      <div class="row">
        <UiButton variant="primary">Save changes</UiButton>
        <UiButton variant="primary" icon="play">Play here</UiButton>
        <UiButton>Secondary</UiButton>
        <UiButton icon="map">World map</UiButton>
        <UiButton variant="ghost" icon="undo" :shortcut="keyLabel('Mod+Z')">Undo</UiButton>
        <UiButton variant="danger" icon="trash">Delete</UiButton>
        <UiButton variant="primary" disabled>Disabled</UiButton>
        <UiButton disabled>Disabled</UiButton>
      </div>
      <div class="row">
        <UiButton variant="primary" size="sm">Small primary</UiButton>
        <UiButton size="sm" trailing-icon="chevron-down">Game</UiButton>
        <UiButton variant="ghost" size="sm" icon="sparkles">Agent</UiButton>
      </div>
      <div class="row">
        <UiIconButton
          icon="select"
          label="Select"
          shortcut="V"
          :pressed="pressed"
          @click="pressed = !pressed"
        />
        <UiIconButton icon="line" label="Line" shortcut="L" :pressed="false" />
        <UiIconButton icon="fill" label="Fill" shortcut="F" :pressed="false" />
        <UiIconButton icon="undo" label="Undo" />
        <UiIconButton icon="redo" label="Redo" disabled />
        <UiIconButton icon="x" label="Close" size="sm" />
      </div>
    </section>

    <section>
      <h2>Density</h2>
      <p class="note">
        Comfortable controls are 40px high and use <code>--text-md</code>. Compact controls are 32px
        high and use <code>--text-sm</code>. Comfortable is the default; compact is for dense tools
        such as inspectors and editors.
      </p>
      <div class="row">
        <span class="density-label">Comfortable</span>
        <UiButton size="md">Save changes</UiButton>
        <UiSelect v-model="provider" size="md" aria-label="Comfortable density example">
          <option value="openai">OpenAI</option>
          <option value="anthropic">Anthropic</option>
        </UiSelect>
        <UiInput v-model="title" size="md" class="density-input" aria-label="Comfortable input" />
      </div>
      <div class="row">
        <span class="density-label">Compact</span>
        <UiButton size="sm">Save changes</UiButton>
        <UiSelect v-model="provider" size="sm" aria-label="Compact density example">
          <option value="openai">OpenAI</option>
          <option value="anthropic">Anthropic</option>
        </UiSelect>
        <UiInput v-model="title" size="sm" class="density-input" aria-label="Compact input" />
      </div>
    </section>

    <section>
      <h2>Inputs and banners</h2>
      <div class="input-grid">
        <UiInput v-model="title" aria-label="Room name" />
        <UiInput v-model="title" size="sm" aria-label="Room name compact" />
        <UiInput v-model="notes" tag="textarea" rows="3" aria-label="Room notes" />
        <UiInput model-value="Disabled" disabled aria-label="Disabled input" />
      </div>
      <div class="banner-grid">
        <UiBanner tone="info">The room art is ready to trace.</UiBanner>
        <UiBanner tone="ok">The test passed.</UiBanner>
        <UiBanner tone="warn">
          The picture has not been walk-tested.
          <template #action><UiButton size="sm">Walk test</UiButton></template>
        </UiBanner>
        <UiBanner tone="danger" :icon="null">The picture could not be saved.</UiBanner>
      </div>
    </section>

    <section>
      <h2>Tabs, sheet, popover, disclosure</h2>
      <div class="row">
        <UiTabs v-model="demoTab" label="Demo sections" :tabs="demoTabs" />
        <UiTabs v-model="demoTab" label="Demo sections compact" size="sm" :tabs="demoTabs" />
      </div>
      <div class="row overlay-row">
        <div class="sheet-stage">
          <UiSheet
            v-model:open="sheetOpen"
            title="Demo sheet"
            edge="right"
            density="compact"
            header-testid="demo-sheet-head"
          >
            <div class="sheet-copy">
              <p>A sheet keeps its header visible while this body scrolls.</p>
              <p>Escape closes it and focus returns to its opener.</p>
            </div>
          </UiSheet>
          <div v-if="!sheetOpen" class="sheet-closed">
            <UiButton size="sm" @click="sheetOpen = true">Open sheet</UiButton>
          </div>
        </div>
        <div class="popover-anchor">
          <UiButton @click="popoverOpen = !popoverOpen">Toggle popover</UiButton>
          <UiPopover v-model:open="popoverOpen">
            <div class="popover-copy">
              <p>A popover closes with Escape or an outside click.</p>
              <UiButton size="sm" @click="popoverOpen = false">Got it</UiButton>
            </div>
          </UiPopover>
        </div>
      </div>
      <UiDisclosure
        id="gallery-panel"
        test-id="gallery-panel"
        label="Panel disclosure"
        hint="Expert details"
      >
        <p class="disclosure-copy">A full-width fold for quiet detail in a panel.</p>
      </UiDisclosure>
      <UiDisclosure
        id="gallery-inline"
        test-id="gallery-inline"
        label="Inline disclosure"
        variant="inline"
      >
        <p class="disclosure-copy">A compact fold inside dense content.</p>
      </UiDisclosure>
    </section>

    <section>
      <h2>Segmented, chips, keys</h2>
      <div class="row">
        <UiSegmented
          v-model="lens"
          label="Lens"
          :options="[
            { value: 'art', label: 'Visual', shortcut: '1' },
            { value: 'depth', label: 'Priority', shortcut: '2' },
          ]"
        />
        <UiSegmented
          v-model="lens"
          label="Lens (small)"
          size="sm"
          :options="[
            { value: 'art', label: 'Visual' },
            { value: 'depth', label: 'Priority', disabled: true },
          ]"
        />
      </div>
      <div class="row">
        <UiChip>room 1 · PIC 1</UiChip>
        <UiChip tone="action">pri 10</UiChip>
        <UiChip tone="ok" dot>Compiles exactly</UiChip>
        <UiChip tone="warn" dot>Not walk-tested</UiChip>
        <UiChip tone="danger" dot>Stale</UiChip>
        <span
          >Press <UiKbd>{{ keyLabel("Mod") }}</UiKbd> <UiKbd>K</UiKbd> for commands</span
        >
        <UiZoom :zoom="1.25" fitted />
      </div>
    </section>

    <section>
      <h2>Brand</h2>
      <div class="row">
        <BootCard />
        <span class="lockup">MONOTIO <span>/ AGI</span><BrandMark /></span>
      </div>
    </section>

    <section>
      <h2>Switches, selects, toasts</h2>
      <div class="row">
        <UiSwitch v-model="sound" class="switch-row"
          >Sound<small>Linked to the game</small></UiSwitch
        >
        <UiSwitch v-model="crt" class="switch-row">Display<small>CRT glass</small></UiSwitch>
        <UiSwitch v-model="crt" size="sm" disabled>Disabled</UiSwitch>
      </div>
      <div class="row">
        <UiSelect v-model="provider" aria-label="Provider">
          <option value="openai">OpenAI</option>
          <option value="anthropic">Anthropic</option>
        </UiSelect>
        <UiSelect v-model="provider" size="sm" aria-label="Provider (small)">
          <option value="openai">OpenAI</option>
          <option value="anthropic">Anthropic</option>
        </UiSelect>
        <UiSelect v-model="provider" disabled aria-label="Provider (disabled)">
          <option value="anthropic">Anthropic</option>
        </UiSelect>
      </div>
      <div class="row">
        <UiToast dismissible>Play here could not place the player.</UiToast>
        <UiToast tone="warn" dismissible>
          This game changed in another tab.
          <UiButton size="sm">Reload game</UiButton>
        </UiToast>
      </div>
    </section>

    <section class="split">
      <UiPanel title="Items" flush>
        <template #actions><UiIconButton icon="plus" label="Add object" size="sm" /></template>
        <ul class="list">
          <li>Walls &amp; beams</li>
          <li class="selected">Bench priority</li>
          <li>Floor edge</li>
        </ul>
        <template #footer>The visual plane is locked in the Priority lens.</template>
      </UiPanel>
      <UiPanel title="Room">
        <div class="stack">
          <UiField v-slot="{ id, describedBy }" label="Name" hint="Shown on the map.">
            <UiInput :id v-model="title" :aria-describedby="describedBy" />
          </UiField>
          <UiField
            v-slot="{ id, describedBy, invalid }"
            label="Exit to"
            error="Room 9 does not exist."
          >
            <UiInput :id v-model="exitTo" :aria-describedby="describedBy" :aria-invalid="invalid" />
          </UiField>
          <UiButton variant="primary" @click="dialogOpen = true">Open dialog</UiButton>
        </div>
      </UiPanel>
    </section>

    <section>
      <h2>Tokens</h2>
      <div class="row">
        <div
          v-for="name in surfaces"
          :key="name"
          class="swatch"
          :style="{ background: `var(--${name})` }"
        >
          {{ name }}
        </div>
      </div>
      <div class="row">
        <span
          v-for="name in inks"
          :key="name"
          class="ink"
          :style="name === 'ink-disabled' ? undefined : { color: `var(--${name})` }"
        >
          <span v-if="name === 'ink-disabled'" aria-hidden="true" class="disabled-ink-swatch" />
          {{ name }}
        </span>
      </div>
      <div class="row">
        <i
          v-for="index in 16"
          :key="index"
          class="agi"
          :style="{ background: `var(--agi-${index - 1})` }"
        ></i>
      </div>
      <p class="type">
        <span style="font-size: var(--text-2xs)">2xs</span>
        <span style="font-size: var(--text-xs)">xs</span>
        <span style="font-size: var(--text-sm)">sm</span>
        <span style="font-size: var(--text-md)">md</span>
        <span style="font-size: var(--text-lg)">lg</span>
        <span style="font-size: var(--text-xl)">xl</span>
        <span style="font-size: var(--text-2xl)">2xl</span>
      </p>
    </section>

    <section>
      <h2>Icons ({{ iconNames.length }})</h2>
      <div class="icons">
        <figure v-for="name in iconNames" :key="name">
          <UiIcon :name />
          <figcaption>{{ name }}</figcaption>
        </figure>
      </div>
    </section>

    <UiDialog
      v-model:open="dialogOpen"
      title="Start fresh?"
      description="Stored data from an older build can't be read."
    >
      <p>
        This removes the unreadable copy of Adventure Department from this browser. Exported files
        are not affected.
      </p>
      <template #footer>
        <UiButton variant="ghost" @click="dialogOpen = false">Cancel</UiButton>
        <UiButton variant="danger" @click="dialogOpen = false">Start fresh</UiButton>
      </template>
    </UiDialog>
  </main>
</template>

<style scoped>
.gallery {
  box-sizing: border-box;
  width: min(1120px, 100%);
  margin: 0 auto;
  padding: var(--space-8) var(--space-5);
  color: var(--ink);
  font: var(--text-md) / var(--leading) var(--font-sans);
}
.wordmark {
  margin: 0 0 var(--space-7);
  font: var(--weight-bold) var(--text-2xl) var(--font-mono);
  letter-spacing: 0.04em;
}
section {
  margin-bottom: var(--space-8);
}

.note {
  max-width: 680px;
  margin: 0 0 var(--space-4);
  color: var(--ink-2);
}
.note code {
  font-family: var(--font-mono);
}
.density-label {
  width: 92px;
  color: var(--ink-3);
  font: var(--weight-semibold) var(--text-sm) var(--font-sans);
}
.density-input {
  max-width: 220px;
}
.input-grid,
.banner-grid {
  display: grid;
  gap: var(--space-3);
  max-width: 620px;
  margin-bottom: var(--space-4);
}
.input-grid {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.overlay-row {
  align-items: stretch;
}
.sheet-stage {
  position: relative;
  width: min(560px, 100%);
  height: 220px;
  overflow: hidden;
  border: 1px dashed var(--hairline-strong);
  border-radius: var(--radius-lg);
  background: var(--surface-0);
}
.sheet-copy {
  display: grid;
  gap: var(--space-2);
  padding: var(--space-4);
  color: var(--ink-2);
  font-size: var(--text-sm);
}
.sheet-copy p,
.popover-copy p,
.disclosure-copy {
  margin: 0;
}
.sheet-closed {
  display: grid;
  height: 100%;
  place-items: center;
}
.popover-anchor {
  position: relative;
  align-self: flex-start;
}
.popover-copy {
  display: grid;
  justify-items: start;
  gap: var(--space-3);
  width: 240px;
  padding: var(--space-4);
}
.disclosure-copy {
  padding: var(--space-2) var(--space-5) var(--space-4);
  color: var(--ink-2);
  font-size: var(--text-sm);
}

.lockup {
  font: var(--weight-bold) var(--text-md) var(--font-mono);
  letter-spacing: 0.12em;
}
.lockup > span {
  color: var(--ink-3);
}
.switch-row {
  width: 260px;
}
h2 {
  margin: 0 0 var(--space-4);
  color: var(--ink-3);
  font: var(--weight-bold) var(--text-2xs) var(--font-sans);
  letter-spacing: var(--tracking-caps);
  text-transform: uppercase;
}
.row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
  margin-bottom: var(--space-4);
}
.split {
  display: grid;
  grid-template-columns: 260px 1fr;
  border: 1px solid var(--hairline);
  border-radius: var(--radius-lg);
  overflow: hidden;
}
.split > :first-child {
  border-right: 1px solid var(--hairline);
}
.list {
  margin: 0;
  padding: 0;
  list-style: none;
}
.list li {
  padding: var(--space-2) var(--space-5);
  color: var(--ink-2);
}
.list li.selected {
  color: var(--ink);
  background: var(--action-soft);
  box-shadow: inset 2px 0 var(--action);
}
.stack {
  display: grid;
  gap: var(--space-5);
  max-width: 360px;
}
.swatch {
  display: grid;
  place-items: end start;
  width: 120px;
  height: 64px;
  padding: var(--space-2);
  box-sizing: border-box;
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  color: var(--ink-3);
  font: var(--text-2xs) var(--font-mono);
}
.ink {
  font: var(--weight-semibold) var(--text-sm) var(--font-mono);
}
.disabled-ink-swatch {
  display: inline-block;
  width: var(--space-4);
  height: var(--space-4);
  border-radius: var(--radius-sm);
  background: var(--ink-disabled);
  vertical-align: middle;
}
.agi {
  width: 24px;
  height: 24px;
  border-radius: var(--radius-sm);
  box-shadow: inset 0 0 0 1px var(--hairline-strong);
}
.type span {
  margin-right: var(--space-4);
}
.icons {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(96px, 1fr));
  gap: var(--space-3);
}
.icons figure {
  display: grid;
  justify-items: center;
  gap: var(--space-2);
  margin: 0;
  padding: var(--space-4) var(--space-1);
  border-radius: var(--radius);
  color: var(--ink-2);
  background: var(--surface-1);
}
.icons figcaption {
  color: var(--ink-3);
  font: var(--text-2xs) var(--font-mono);
}
</style>
