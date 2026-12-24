<script setup lang="ts">
import UiInput from "../../ui/UiInput.vue";
import UiDisclosure from "../../ui/UiDisclosure.vue";
import { ROOM_ACTION_LABELS as labels, type RoomActionKind } from "./guidedActions.ts";
import { roomEgoView, roomPictureNumber } from "../logic/guided/guidedPreview.ts";
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onWatcherCleanup,
  ref,
  useTemplateRef,
  watch,
} from "vue";
import { prepareWorkspaceAction, type WorkspaceAction } from "./workspaceGuided.ts";
import type { ProjectSnapshot } from "../../../../src/authoring/projectModel.ts";
import { PROFILES, type ProfileId } from "../../../../src/runtime/profile.ts";
import { parseWordsTok } from "../../../../src/logic/words.ts";
import { openViewDocument } from "../../../../src/view/viewDocument.ts";
import { openContainer } from "../../../../src/container/container.ts";
import {
  actionsNamed,
  initBlocks,
  isEgo,
  numRef,
  parseRoomSource,
} from "../../../../src/authoring/guidedSource.ts";
import { readBindingsDocument } from "../../../../src/authoring/projectDocuments.ts";
import { createPictureSurface } from "../../../../src/types.ts";
import { renderPicture } from "../../../../src/picture/renderer.ts";
import { compilePictureSource } from "../../../../src/picture/source.ts";
import { useGamePalette } from "../../render/useGamePalette.ts";
import { useEngineApi } from "../../engine/engineContext.ts";
import { useWorkspaceEditor } from "../../shell/workspaceEditor.ts";
import { guidedPlacement, type GuidedPlacement } from "../../play/guidedPlacement.ts";
import type { WorkspacePartGroup } from "../host/workspaceParts.ts";
import ViewThumbnail from "./ViewThumbnail.vue";
import SoundPicker, { type SoundChoice, type NamedSound } from "./SoundPicker.vue";
import SentenceFields from "./SentenceFields.vue";
import ActionMenu from "../../ui/ActionMenu.vue";
import UiButton from "../../ui/UiButton.vue";
import UiIcon from "../../ui/UiIcon.vue";
import UiIconButton from "../../ui/UiIconButton.vue";
import { openExplainer } from "../../ui/explain.ts";
const props = defineProps<{
  room: number;
  busy: boolean;
  initialCommand?: string;
  snapshot: ProjectSnapshot;
  profileId: ProfileId;
  groups: readonly WorkspacePartGroup[];
  thumbnails: Readonly<Record<string, string>>;
  views: Readonly<Record<string, Uint8Array>>;
  sounds: readonly NamedSound[];
  gameFiles?: ReadonlyMap<string, Uint8Array>;
  /** Add the next room, as Rooms + does, and answer its number. */
  newRoom?: () => Promise<number | undefined>;
}>();
const emit = defineEmits<{ add: [action: WorkspaceAction]; change: [] }>();
const kind = defineModel<WorkspaceAction["kind"] | undefined>("action");
const form = useTemplateRef("form");
const formHeight = ref<string>();
watch(
  form,
  (element) => {
    if (!element) return;
    const target = element;
    function fit(): void {
      if (!target.offsetParent) return;
      const { top, bottom } = target.getBoundingClientRect();
      // On a phone the row stands at the bottom and the form opens upward, below the tabs.
      if (bottom <= target.offsetParent.getBoundingClientRect().top) {
        const tabs = document.querySelector(".workspace-editor__header");
        formHeight.value = `${bottom - (tabs?.getBoundingClientRect().bottom ?? 0) - 8}px`;
        return;
      }
      const status = document.querySelector(".workspace-status");
      const floor = status
        ? Math.min(window.innerHeight, status.getBoundingClientRect().top)
        : window.innerHeight;
      formHeight.value = `${Math.max(0, floor - top - 8)}px`;
    }
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    const frame = element.closest(".workspace-editor");
    if (frame) observer.observe(frame);
    if (element.offsetParent) observer.observe(element.offsetParent);
    window.addEventListener("resize", fit);
    fit();
    onWatcherCleanup(() => {
      observer.disconnect();
      window.removeEventListener("resize", fit);
    });
  },
  { flush: "post" },
);
const command = ref(props.initialCommand ?? "");
watch(
  () => props.initialCommand,
  (value) => {
    command.value = value ?? "";
  },
);
const response = ref("");
const alsoCommands = ref<readonly string[]>([]);
const engine = useEngineApi();
const editor = useWorkspaceEditor();
const placing = ref(false);
const boxPicked = ref(false);
const arrival = ref<{ x: number; y: number }>();
const notice = ref("");
const soundChoice = ref<SoundChoice>({ sound: 1 });
const view = ref(0);
const sound = ref(1);
const destination = ref<number>();
const x = ref(80);
const y = ref(140);
const doorX = ref(80);
const doorY = ref(140);
const x2 = ref(100);
const y2 = ref(150);
const roomActionKind = computed<RoomActionKind | undefined>(() =>
  kind.value !== undefined && kind.value in labels ? (kind.value as RoomActionKind) : undefined,
);
const formVisible = computed(() => roomActionKind.value !== undefined && !placing.value);
watch(kind, (next) => {
  if (next !== undefined && next in labels) open(next as RoomActionKind);
});
watch(
  [formVisible, roomActionKind],
  ([visible]) => {
    if (!visible) return;
    function onOutsidePointerDown(event: PointerEvent): void {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (form.value?.contains(target)) return;
      if (
        target.closest(
          '[data-testid="room-actions-menu"], [role="menu"], .ui-explain__pop, dialog[open]',
        )
      )
        return;
      kind.value = undefined;
    }
    function onDocumentEscape(event: KeyboardEvent): void {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (openExplainer.value !== null || document.querySelector('dialog[open], [role="menu"]'))
        return;
      event.preventDefault();
      event.stopPropagation();
      kind.value = undefined;
    }
    document.addEventListener("pointerdown", onOutsidePointerDown, true);
    document.addEventListener("keydown", onDocumentEscape);
    onWatcherCleanup(() => {
      document.removeEventListener("pointerdown", onOutsidePointerDown, true);
      document.removeEventListener("keydown", onDocumentEscape);
    });
    void nextTick(() => {
      const root = form.value;
      if (!root || !formVisible.value) return;
      const fields = [
        ...root.querySelectorAll<HTMLElement>(
          'input:not([disabled]):not([type="hidden"]), textarea:not([disabled])',
        ),
      ].filter((element) => element.offsetParent !== null);
      const fallback = [
        ...root.querySelectorAll<HTMLElement>(
          'button:not([disabled]):not([data-testid="guided-close"])',
        ),
      ].filter((element) => element.offsetParent !== null);
      (fields[0] ?? fallback[0])?.focus();
    });
  },
  { flush: "post" },
);
const rooms = computed(
  () =>
    props.groups
      .find((group) => group.label === "ROOMS")
      ?.entries.filter((row) => !row.child && row.room !== props.room) ?? [],
);
const palette = useGamePalette();
const roomImages = computed(() => {
  const images = { ...props.thumbnails };
  const container = props.snapshot.lastAdmissibleBuild
    ? openContainer(props.snapshot.lastAdmissibleBuild.files(), {
        profile: PROFILES[props.profileId],
      })
    : undefined;
  const rows = props.groups.find((group) => group.label === "ROOMS")?.entries ?? [];
  for (const row of rows.filter((row) => !row.child)) {
    if (images[row.id]) continue;
    const picture = rows.find(
      (child) => child.room === row.room && child.key.startsWith("picture:"),
    );
    const payload = picture
      ? container?.getResource("picture", Number(picture.key.split(":")[1]))
      : undefined;
    const surface = createPictureSurface();
    if (payload) renderPicture(payload, surface, { profile: PROFILES[props.profileId] });
    else surface.visual.fill(0);
    const canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 168;
    const image = new ImageData(160, 168);
    for (let index = 0; index < surface.visual.length; index++) {
      const rgb = palette.value[surface.visual[index]! & 15]!;
      image.data.set([...rgb, 255], index * 4);
    }
    canvas.getContext("2d")!.putImageData(image, 0, 0);
    images[row.id] = canvas.toDataURL("image/png");
  }
  return images;
});
const viewChoices = computed(
  () => props.groups.find((group) => group.label === "VIEWS")?.entries ?? [],
);
const action = computed<WorkspaceAction | undefined>(() => {
  const room = props.room;
  switch (kind.value) {
    case "place-ego":
      return { kind: kind.value, room, view: view.value, x: x.value, y: y.value };
    case "response":
      return {
        kind: kind.value,
        room,
        command: command.value,
        response: response.value || "Your answer.",
        alsoCommands: alsoCommands.value,
      };
    case "door":
      return {
        kind: kind.value,
        room,
        destination: destination.value ?? 0,
        x1: doorX.value,
        y1: doorY.value,
        x2: x2.value,
        y2: y2.value,
        ...(arrival.value ? { arrival: arrival.value } : {}),
      };
    case "play-sound":
      return {
        kind: kind.value,
        room,
        sound: soundChoice.value.sound ?? sound.value,
        command: command.value,
        ...(soundChoice.value.preset ? { preset: soundChoice.value.preset } : {}),
      };
    default:
      return undefined;
  }
});
const prepared = computed(() => {
  if (!action.value) return undefined;
  try {
    return prepareWorkspaceAction(props.snapshot, props.profileId, action.value);
  } catch {
    return { ok: false as const, message: "Check Problems before adding this action." };
  }
});
const words = computed(() => {
  const value = prepared.value;
  const content =
    (value?.ok ? value.changes.find((change) => change.key === "words")?.content : undefined) ??
    props.snapshot.read("words")?.content;
  return typeof content === "string"
    ? (JSON.parse(content) as [string, number][])
    : content instanceof Uint8Array
      ? parseWordsTok(content).map(({ word, id }) => [word, id] as [string, number])
      : [];
});
const showPreview = computed(() =>
  kind.value === "place-ego" || kind.value === "door" || kind.value === "add-room"
    ? true
    : !!command.value && (kind.value === "play-sound" || !!response.value),
);
watch(soundChoice, (choice) => {
  if (choice.sound !== undefined) sound.value = choice.sound;
});
function open(next: WorkspaceAction["kind"]): void {
  x.value = doorX.value = 80;
  y.value = doorY.value = 140;
  x2.value = 100;
  y2.value = 150;
  destination.value = undefined;
  const source = props.snapshot.read(`logic:${props.room}`)?.content;
  const bindings = props.snapshot.read("bindings")?.content;
  const existing =
    typeof source === "string"
      ? roomEgoView(source, typeof bindings === "string" ? bindings : undefined)
      : null;
  view.value =
    existing ??
    Number(
      props.groups.find((group) => group.label === "VIEWS")?.entries[0]?.key.split(":")[1] ?? 0,
    );
  let currentSpot: { x: number; y: number } | undefined;
  if (next === "place-ego" && typeof source === "string") {
    currentSpot =
      existing === null
        ? undefined
        : literalEgoPosition(source, typeof bindings === "string" ? bindings : undefined);
    const spot = currentSpot ?? defaultEgoSpot(view.value);
    x.value = spot.x;
    y.value = spot.y;
    doorX.value = spot.x;
    doorY.value = spot.y;
  }
  guidedPlacement.value?.cancel();
  guidedPlacement.value = undefined;
  kind.value = next;
  notice.value = "";
  boxPicked.value = false;
  arrival.value = undefined;
  alsoCommands.value = [];
  // A door starts on the game: drag the box where the hero leaves.
  if (next === "door") place("box");
}
async function startHere(): Promise<void> {
  const state = await engine.readEngineState();
  if (!state || state.room !== props.room) {
    notice.value = "Visit this room in the game, then use the current spot.";
    return;
  }
  x.value = state.egoX;
  y.value = state.egoY;
  notice.value = "";
}
function place(target: "ego" | "box" | "arrival"): void {
  const wasFocused = editor.focus.value;
  const wasPlaytesting = editor.phonePlaytest.value;
  editor.focus.value = false;
  editor.phonePlaytest.value = true;
  editor.partsOpen.value = false;
  placing.value = true;
  let cel;
  try {
    const document = openViewDocument(
      props.views[`view:${view.value}`]!,
      PROFILES[props.profileId],
    );
    cel = (document.loops[2] ?? document.loops[0])?.cels[0];
  } catch {
    /* A position marker works before the first VIEW is drawn. */
  }
  function close(): void {
    placing.value = false;
    editor.focus.value = wasFocused;
    editor.phonePlaytest.value = wasPlaytesting;
  }
  guidedPlacement.value = {
    kind: target === "box" ? "box" : "ego",
    x: arrival.value?.x ?? x.value,
    y: arrival.value?.y ?? y.value,
    box: { x1: doorX.value, y1: doorY.value, x2: x2.value, y2: y2.value },
    cel,
    background:
      roomImages.value[target === "arrival" ? `room:${destination.value}` : `room:${props.room}`],
    label:
      target === "box"
        ? "Drag a box where the hero leaves"
        : target === "arrival"
          ? "Place the hero in the destination"
          : "Drag the hero to the start",
    done(value: GuidedPlacement) {
      if (target === "arrival") arrival.value = { x: value.x, y: value.y };
      else if (target === "ego") {
        x.value = value.x;
        y.value = value.y;
      } else {
        doorX.value = value.box.x1;
        doorY.value = value.box.y1;
        x2.value = value.box.x2;
        y2.value = value.box.y2;
        boxPicked.value = true;
      }
      close();
    },
    cancel: close,
  };
}
onBeforeUnmount(() => {
  if (placing.value) {
    guidedPlacement.value?.cancel();
    guidedPlacement.value = undefined;
  }
});
/** A Door's "New room": the added room becomes the destination. */
const addingRoom = ref(false);
async function pickNewRoom(): Promise<void> {
  if (addingRoom.value || !props.newRoom) return;
  addingRoom.value = true;
  try {
    const room = await props.newRoom();
    if (room !== undefined) {
      destination.value = room;
      arrival.value = undefined;
    }
  } finally {
    addingRoom.value = false;
  }
}
const existingEgoView = computed(() => {
  const source = props.snapshot.read(`logic:${props.room}`)?.content;
  const bindings = props.snapshot.read("bindings")?.content;
  return typeof source === "string"
    ? roomEgoView(source, typeof bindings === "string" ? bindings : undefined)
    : null;
});
const hasHero = computed(() => existingEgoView.value !== null);
const egoSubmitLabel = computed(() => (hasHero.value ? "Update hero" : "Place hero"));
function literalEgoPosition(
  source: string,
  bindingsText: string | undefined,
): { x: number; y: number } | undefined {
  try {
    const room = parseRoomSource(source, readBindingsDocument(bindingsText ?? "{}"));
    const entries = initBlocks(room.program);
    if (entries.length !== 1) return undefined;
    const positions = actionsNamed(entries[0]!.then, "position").filter((action) =>
      isEgo(action.args[0]),
    );
    if (positions.length !== 1) return undefined;
    const x = numRef(positions[0]!.args[1]);
    const y = numRef(positions[0]!.args[2]);
    return x === null || y === null ? undefined : { x, y };
  } catch {
    return undefined;
  }
}
function roomHorizon(source: string): number {
  const matches = [...source.matchAll(/\bset\.horizon\(\s*(\d{1,3})\s*\)/g)];
  return matches.length === 1 ? Number(matches[0]![1]) : 36;
}
function picturePriority(picture: number): Uint8Array | undefined {
  try {
    let payload: Uint8Array | undefined;
    const document = props.snapshot.read(`picture:${picture}`)?.content;
    if (document instanceof Uint8Array) payload = document;
    else if (typeof document === "string")
      payload = compilePictureSource(document, { profile: PROFILES[props.profileId] }).bytes;
    else if (props.snapshot.lastAdmissibleBuild)
      payload =
        openContainer(props.snapshot.lastAdmissibleBuild.files(), {
          profile: PROFILES[props.profileId],
        }).getResource("picture", picture) ?? undefined;
    if (!payload) return undefined;
    const surface = createPictureSurface();
    renderPicture(payload, surface, { profile: PROFILES[props.profileId] });
    return surface.priority;
  } catch {
    return undefined;
  }
}
function viewFootprint(viewNumber: number): { width: number; height: number } | undefined {
  try {
    const bytes = props.views[`view:${viewNumber}`];
    if (!bytes) return undefined;
    const document = openViewDocument(bytes, PROFILES[props.profileId]);
    let width = 0;
    let height = 0;
    for (const loop of document.loops)
      for (const cel of loop.cels) {
        width = Math.max(width, cel.width);
        height = Math.max(height, cel.height);
      }
    return width && height ? { width, height } : undefined;
  } catch {
    return undefined;
  }
}
/** A walkable starting spot near the room's ordinary center-bottom position. */
function defaultEgoSpot(viewNumber: number): { x: number; y: number } {
  const fallback = { x: 80, y: 140 };
  const foot = viewFootprint(viewNumber) ?? { width: 7, height: 24 };
  const source = props.snapshot.read(`logic:${props.room}`)?.content;
  const bindings = props.snapshot.read("bindings")?.content;
  if (typeof source !== "string") return fallback;
  const horizon = roomHorizon(source);
  const minY = Math.max(horizon + 1, foot.height - 1);
  if (minY > 167 || foot.width > 160) return fallback;
  const preferredY = Math.min(167, Math.max(minY, 140));
  const picture =
    typeof bindings === "string" || bindings === undefined
      ? roomPictureNumber(source, bindings)
      : null;
  const priority = picture === null ? undefined : picturePriority(picture);
  const centerX = Math.floor((160 - foot.width) / 2);
  if (!priority) return { x: centerX, y: preferredY };
  let best: { x: number; y: number; row: number; column: number } | undefined;
  for (let y = minY; y <= 167; y++) {
    for (let x = 0; x + foot.width <= 160; x++) {
      let open = true;
      for (let column = x; column < x + foot.width && open; column++) {
        const value = priority[y * 160 + column]!;
        if (value === 0 || value === 1) open = false;
      }
      if (!open) continue;
      const candidate = {
        x,
        y,
        row: Math.abs(y - preferredY),
        column: Math.abs(x - centerX),
      };
      if (
        !best ||
        candidate.row < best.row ||
        (candidate.row === best.row && candidate.column < best.column)
      )
        best = candidate;
    }
  }
  return best ? { x: best.x, y: best.y } : fallback;
}
watch(
  [x, y, view],
  () => {
    notice.value = "";
    if (kind.value === "place-ego") emit("change");
  },
  { flush: "sync" },
);
const doorReady = computed(
  () =>
    kind.value !== "door" ||
    (boxPicked.value &&
      typeof destination.value === "number" &&
      Number.isInteger(destination.value) &&
      destination.value >= 1 &&
      destination.value <= 254 &&
      destination.value !== props.room),
);
/** Validation answers after input: a door checks only once box and room are chosen. */
const inputComplete = computed(() =>
  kind.value === "door" ? boxPicked.value && destination.value !== undefined : showPreview.value,
);
const problem = computed(
  () =>
    notice.value ||
    (prepared.value && !prepared.value.ok && inputComplete.value ? prepared.value.message : ""),
);
function add(): void {
  if (!action.value || props.busy || !doorReady.value) return;
  if (prepared.value && !prepared.value.ok) {
    notice.value = prepared.value.message;
    return;
  }
  emit("add", action.value);
}
</script>
<template>
  <div class="workspace-guided">
    <ActionMenu
      label="Add"
      button-size="sm"
      variant="ghost"
      test-id="room-actions-menu"
      :disabled="busy"
    >
      <button
        v-for="(label, actionKind) in labels"
        :key="actionKind"
        type="button"
        role="menuitem"
        :data-testid="`room-action-${actionKind}`"
        :disabled="busy"
        @click="kind = actionKind as RoomActionKind"
      >
        {{ label }}
      </button>
    </ActionMenu>
    <form
      v-if="roomActionKind"
      v-show="!placing"
      ref="form"
      class="workspace-guided__form"
      :style="{ maxHeight: formHeight }"
      data-testid="workspace-guided-form"
      @submit.prevent="add"
      @keydown.esc.stop="kind = undefined"
    >
      <div class="workspace-guided__header">
        <strong>{{ labels[roomActionKind] }}</strong>
        <UiIconButton
          icon="x"
          size="sm"
          label="Close"
          data-testid="guided-close"
          @click="kind = undefined"
        />
      </div>
      <SentenceFields
        v-if="kind === 'response' || kind === 'play-sound'"
        v-model:command="command"
        v-model:response="response"
        v-model:also="alsoCommands"
        :words
        :profile="PROFILES[profileId]"
        :reply="kind === 'response'"
        :disabled="busy"
      />
      <template v-if="kind === 'place-ego'">
        <p>
          {{
            hasHero
              ? "Change where the hero starts or pick another VIEW."
              : "Put the hero in this room."
          }}
        </p>
        <UiButton
          v-if="hasHero"
          size="sm"
          :disabled="busy"
          data-testid="guided-use-current-spot"
          @click="startHere"
          >Use current spot</UiButton
        >
        <UiButton
          size="sm"
          variant="ghost"
          :disabled="busy"
          data-testid="guided-pick-spot"
          @click="place('ego')"
          >Pick spot in game</UiButton
        >
        <p>Starting at X {{ x }}, Y {{ y }}.</p>
        <div class="guided-choices" role="group" aria-label="Pick a VIEW">
          <button
            v-for="entry in viewChoices"
            :key="entry.key"
            type="button"
            :aria-pressed="view === Number(entry.key.split(':')[1])"
            :disabled="busy"
            @click="view = Number(entry.key.split(':')[1])"
          >
            <ViewThumbnail
              v-if="views[entry.key]"
              :bytes="views[entry.key]!"
              :profile="PROFILES[profileId]"
            />{{ entry.label }}
          </button>
        </div>
      </template>
      <SoundPicker
        v-if="kind === 'play-sound'"
        v-model="soundChoice"
        :sounds
        :game-files="gameFiles"
        :profile-id
        :disabled="busy"
      />
      <template v-if="kind === 'door'">
        <p>When the hero walks into this box, go to…</p>
        <UiButton size="sm" :disabled="busy" @click="place('box')">{{
          boxPicked ? "Draw the box again" : "Drag the box on the game"
        }}</UiButton>
        <div class="guided-choices" role="group" aria-label="Destination room">
          <button
            v-for="entry in rooms"
            :key="entry.id"
            type="button"
            :aria-pressed="destination === entry.room"
            :disabled="busy"
            @click="
              destination = entry.room!;
              arrival = undefined;
            "
          >
            <img v-if="roomImages[entry.id]" :src="roomImages[entry.id]" alt="" />{{ entry.label }}
          </button>
          <button
            v-if="newRoom"
            type="button"
            data-testid="door-new-room"
            :disabled="busy || addingRoom"
            @click="pickNewRoom"
          >
            <span class="guided-choices__new" aria-hidden="true"
              ><UiIcon name="plus" :size="16" /></span
            >New room
          </button>
        </div>
        <UiButton
          size="sm"
          variant="ghost"
          :disabled="busy || !rooms.some((row) => row.room === destination)"
          @click="place('arrival')"
          >and arrive here</UiButton
        >
        <p v-if="arrival">
          The hero arrives at your chosen spot.
          <UiButton size="sm" variant="ghost" @click="arrival = undefined"
            >Use the room’s start</UiButton
          >
        </p>
      </template>
      <UiDisclosure
        v-if="kind === 'door' || kind === 'place-ego' || kind === 'play-sound'"
        id="guided-exact-numbers"
        label="Exact numbers"
        variant="inline"
      >
        <label v-if="kind === 'place-ego'"
          >VIEW<UiInput size="sm" v-model="view" type="number" min="0" max="255"
        /></label>
        <label v-if="kind === 'play-sound'"
          >SOUND<UiInput
            size="sm"
            v-model="sound"
            type="number"
            min="0"
            max="255"
            @input="soundChoice = { sound }"
        /></label>
        <label v-if="kind === 'door'"
          >Destination ROOM<UiInput size="sm" v-model="destination" type="number" min="1" max="254"
        /></label>
        <template v-if="kind === 'place-ego'">
          <label>X<UiInput size="sm" v-model="x" type="number" min="0" max="159" /></label>
          <label>Y<UiInput size="sm" v-model="y" type="number" min="0" max="167" /></label>
        </template>
        <template v-if="kind === 'door'">
          <label
            >X<UiInput
              size="sm"
              v-model="doorX"
              type="number"
              min="0"
              max="159"
              @input="boxPicked = true"
          /></label>
          <label
            >Y<UiInput
              size="sm"
              v-model="doorY"
              type="number"
              min="0"
              max="167"
              @input="boxPicked = true"
          /></label>
        </template>
        <template v-if="kind === 'door'">
          <label
            >Right<UiInput
              size="sm"
              v-model="x2"
              type="number"
              min="0"
              max="159"
              @input="boxPicked = true"
          /></label>
          <label
            >Bottom<UiInput
              size="sm"
              v-model="y2"
              type="number"
              min="0"
              max="167"
              @input="boxPicked = true"
          /></label>
        </template>
        <label v-if="arrival"
          >Arrival X<UiInput size="sm" v-model="arrival.x" type="number" min="0" max="159"
        /></label>
        <label v-if="arrival"
          >Arrival Y<UiInput size="sm" v-model="arrival.y" type="number" min="0" max="167"
        /></label>
      </UiDisclosure>
      <template v-if="prepared">
        <UiDisclosure
          v-if="prepared.ok && showPreview"
          id="guided-generated-code"
          label="Show code"
          variant="inline"
          class="guided-code"
        >
          <pre data-testid="guided-code-preview">{{
            prepared.showCode.map((preview) => preview.text).join("\n")
          }}</pre>
        </UiDisclosure>
      </template>
      <p v-if="problem" role="status">{{ problem }}</p>
      <p v-if="kind === 'door' && destination === room" role="status">
        Choose another room for this door.
      </p>
      <UiButton
        size="sm"
        type="submit"
        :variant="kind === 'place-ego' ? 'primary' : 'secondary'"
        :disabled="busy || !doorReady"
        >{{ kind === "place-ego" ? egoSubmitLabel : "Add" }}</UiButton
      >
      <UiButton size="sm" variant="ghost" @click="kind = undefined">Cancel</UiButton>
    </form>
  </div>
</template>

<style scoped>
.workspace-guided__form {
  width: min(340px, calc(100vw - var(--space-6)));
  max-height: calc(100dvh - 160px);
  box-sizing: border-box;
  overflow: auto;
  border-radius: var(--radius-lg);
}
.workspace-guided__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}
.workspace-guided__form p {
  font-size: var(--text-sm);
  color: var(--ink-2);
}
.guided-choices {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-2);
  margin: var(--space-3) 0;
}
.guided-choices button {
  display: grid;
  justify-items: center;
  gap: var(--space-2);
  padding: var(--space-2);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  background: var(--surface-1);
  color: var(--ink);
  font: inherit;
  font-size: var(--text-xs);
  cursor: pointer;
}
.guided-choices button[aria-pressed="true"] {
  border-color: var(--action);
  background: var(--action-soft);
}
.guided-choices img {
  width: 100%;
  aspect-ratio: 40 / 21;
  image-rendering: pixelated;
}
.guided-choices__new {
  display: grid;
  place-items: center;
  width: 100%;
  aspect-ratio: 40 / 21;
  border: 1px dashed var(--hairline-strong);
  border-radius: var(--radius-sm);
  color: var(--ink-2);
}
.guided-code {
  margin: var(--space-3) 0;
}
pre {
  overflow: auto;
  max-height: 160px;
  font: var(--text-xs) var(--font-mono);
  color: var(--ink);
}
</style>
