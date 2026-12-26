<script setup lang="ts">
import UiInput from "../../ui/UiInput.vue";
import UiDisclosure from "../../ui/UiDisclosure.vue";
import { ROOM_ACTION_LABELS as labels, type RoomActionKind } from "./guidedActions.ts";
import { roomEgoView } from "../logic/guided/guidedPreview.ts";
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  onWatcherCleanup,
  ref,
  useTemplateRef,
  watch,
} from "vue";
import { prepareWorkspaceAction, undrawnThing, type WorkspaceAction } from "./workspaceGuided.ts";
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
import { roomWithoutEgo } from "../../../../src/authoring/guidedProject.ts";
import { readBindingsDocument } from "../../../../src/authoring/projectDocuments.ts";
import type { ViewDocumentCel } from "../../../../src/view/viewDocument.ts";
import { createPictureSurface, type PictureSurface } from "../../../../src/types.ts";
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
  /** A part as its editor shows it: an untouched LOGIC of an imported game reads as text too. */
  text: (key: string) => string | undefined;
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
/** The thing to pick up: without a VIEW it gets a new one to draw. */
const itemName = ref("");
const itemView = ref<number>();
/** What the creator typed instead of the suggested answer. */
const itemReply = ref<string>();
const itemSpot = ref<{ x: number; y: number }>();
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
watch(kind, () => {
  if (roomActionKind.value) open(roomActionKind.value);
});
// Answer it and the menu on the game open a room with its form already chosen.
onMounted(() => {
  if (roomActionKind.value) open(roomActionKind.value);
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
        ...root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
          'input:not([disabled]):not([type="hidden"]), textarea:not([disabled])',
        ),
      ].filter((element) => element.offsetParent !== null);
      const fallback = [
        ...root.querySelectorAll<HTMLElement>(
          'button:not([disabled]):not([data-testid="guided-close"])',
        ),
      ].filter((element) => element.offsetParent !== null);
      (fields.find((field) => !field.value) ?? fields[0] ?? fallback[0])?.focus();
    });
  },
  { flush: "post", immediate: true },
);
const rooms = computed(
  () =>
    props.groups
      .find((group) => group.label === "ROOMS")
      ?.entries.filter((row) => !row.child && row.room !== props.room) ?? [],
);
const palette = useGamePalette();
/** A room's picture as the game draws it, with the hero standing in it when given. */
function drawRoom(
  surface: PictureSurface | undefined,
  hero?: { x: number; y: number; cel: ViewDocumentCel | undefined },
): string {
  const canvas = document.createElement("canvas");
  canvas.width = 160;
  canvas.height = 168;
  const image = new ImageData(160, 168);
  const put = (x: number, y: number, color: number) =>
    image.data.set([...palette.value[color & 15]!, 255], (y * 160 + x) * 4);
  for (let index = 0; index < 160 * 168; index++)
    put(index % 160, Math.floor(index / 160), surface?.visual[index] ?? 0);
  hero?.cel?.pixels.forEach((color, index) => {
    const x = hero.x + (index % hero.cel!.width);
    const y = hero.y - hero.cel!.height + 1 + Math.floor(index / hero.cel!.width);
    if (color !== hero.cel!.transparent && x < 160 && y >= 0) put(x, y, color);
  });
  canvas.getContext("2d")!.putImageData(image, 0, 0);
  return canvas.toDataURL("image/png");
}
const roomPicture = computed(() => roomSurface(props.room));
const roomImages = computed(() => {
  const images = { ...props.thumbnails };
  const rows = props.groups.find((group) => group.label === "ROOMS")?.entries ?? [];
  for (const row of rows.filter((row) => !row.child))
    images[row.id] ??= drawRoom(roomSurface(row.room));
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
        ...(arrivalSent.value ? { arrival: arrivalSent.value } : {}),
      };
    case "add-item":
      return {
        kind: kind.value,
        room,
        name: itemName.value,
        ...(itemView.value === undefined ? {} : { view: itemView.value }),
        ...lies.value,
        response: itemReply.value ?? itemSays.value,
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
    : kind.value === "add-item"
      ? !!itemName.value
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
  const existing = existingEgoView.value;
  view.value =
    existing ??
    Number(
      props.groups.find((group) => group.label === "VIEWS")?.entries[0]?.key.split(":")[1] ?? 0,
    );
  if (next === "place-ego" && props.text(`logic:${props.room}`) !== undefined) {
    const spot =
      (existing === null ? undefined : egoPosition(props.room)) ?? freeSpot(props.room, view.value);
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
  itemSpot.value = undefined;
  if (next === "add-item" && props.initialCommand) itemName.value = props.initialCommand;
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
function place(target: "ego" | "box" | "arrival" | "item"): void {
  const wasFocused = editor.focus.value;
  const wasPlaytesting = editor.phonePlaytest.value;
  editor.focus.value = false;
  editor.phonePlaytest.value = true;
  editor.partsOpen.value = false;
  placing.value = true;
  const spot = target === "arrival" ? standsAt.value : target === "item" ? lies.value : undefined;
  function close(): void {
    placing.value = false;
    editor.focus.value = wasFocused;
    editor.phonePlaytest.value = wasPlaytesting;
  }
  guidedPlacement.value = {
    kind: target === "box" ? "box" : "ego",
    x: spot?.x ?? x.value,
    y: spot?.y ?? y.value,
    box: { x1: doorX.value, y1: doorY.value, x2: x2.value, y2: y2.value },
    // A position marker works before the first VIEW is drawn.
    cel: target === "item" ? itemCel.value : egoCel.value,
    background:
      roomImages.value[target === "arrival" ? `room:${destination.value}` : `room:${props.room}`],
    label:
      target === "box"
        ? "Drag a box where the hero leaves"
        : target === "arrival"
          ? "Place the hero in the destination"
          : target === "item"
            ? "Drag the thing to its place"
            : "Drag the hero to the start",
    done(value: GuidedPlacement) {
      if (target === "arrival") {
        arrival.value = { x: value.x, y: value.y };
        arrival.value = standsAt.value;
      } else if (target === "item") itemSpot.value = { x: value.x, y: value.y };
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
  const source = props.text(`logic:${props.room}`);
  return source === undefined ? null : roomEgoView(source, props.text("bindings"));
});
function celOf(viewNumber: number | undefined): ViewDocumentCel | undefined {
  try {
    const document = openViewDocument(
      viewNumber === undefined ? undrawnThing() : props.views[`view:${viewNumber}`]!,
      PROFILES[props.profileId],
    );
    return (document.loops[2] ?? document.loops[0])?.cels[0];
  } catch {
    return undefined;
  }
}
const egoCel = computed(() => celOf(view.value));
const itemCel = computed(() => celOf(itemView.value));
const itemSays = computed(() => `You take the ${itemName.value.trim().toLowerCase() || "key"}.`);
/** Where the thing lies: the spot dragged, or a free one beside the middle of the room. */
const lies = computed(() => itemSpot.value ?? freeSpot(props.room, itemView.value, 110));
/** The VIEW the open form is choosing. */
const pickedView = computed({
  get: () => (kind.value === "add-item" ? itemView.value : view.value),
  set: (picked) => {
    if (kind.value === "add-item") itemView.value = picked;
    else view.value = picked!;
  },
});
const hasHero = computed(() => existingEgoView.value !== null);
const egoSubmitLabel = computed(() => (hasHero.value ? "Update hero" : "Place hero"));
/** Where a room's own LOGIC starts the hero, when it says so in plain numbers. */
function egoPosition(room: number): { x: number; y: number } | undefined {
  try {
    const { program } = parseRoomSource(
      props.text(`logic:${room}`)!,
      readBindingsDocument(props.text("bindings") ?? "{}"),
    );
    const entries = initBlocks(program);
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
/** The game as it was last updated, for the parts no draft holds. */
const container = computed(() => {
  const build = props.snapshot.lastAdmissibleBuild;
  return build ? openContainer(build.files(), { profile: PROFILES[props.profileId] }) : undefined;
});
/** The picture the parts list has for a room. */
function roomSurface(room: number | undefined): PictureSurface | undefined {
  const picture = props.groups
    .find((group) => group.label === "ROOMS")
    ?.entries.find((row) => row.room === room && row.key.startsWith("picture:"));
  return picture && pictureSurface(Number(picture.key.split(":")[1]));
}
function pictureSurface(picture: number): PictureSurface | undefined {
  try {
    const document = props.snapshot.read(`picture:${picture}`)?.content;
    const payload =
      typeof document === "string"
        ? compilePictureSource(document, { profile: PROFILES[props.profileId] }).bytes
        : (document ?? container.value?.getResource("picture", picture));
    if (!payload) return undefined;
    const surface = createPictureSurface();
    renderPicture(payload, surface, { profile: PROFILES[props.profileId] });
    return surface;
  } catch {
    return undefined;
  }
}
function viewFootprint(
  viewNumber: number | undefined,
): { width: number; height: number } | undefined {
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
/** A walkable spot near a room's ordinary center-bottom position. */
function freeSpot(
  room: number,
  viewNumber: number | undefined,
  preferredX?: number,
): { x: number; y: number } {
  const fallback = { x: 80, y: 140 };
  const foot = viewFootprint(viewNumber) ?? { width: 8, height: 24 };
  const source = props.text(`logic:${room}`);
  if (source === undefined) return fallback;
  const horizon = roomHorizon(source);
  const minY = Math.max(horizon + 1, foot.height - 1);
  if (minY > 167 || foot.width > 160) return fallback;
  const preferredY = Math.min(167, Math.max(minY, 140));
  const priority = roomSurface(room)?.priority;
  const centerX = preferredX ?? Math.floor((160 - foot.width) / 2);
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
    if (kind.value === "place-ego") emit("change");
  },
  { flush: "sync" },
);
/** The LOGIC of the room behind the door, once a room of this game is chosen. */
const behindDoor = computed(() =>
  kind.value === "door" && rooms.value.some((row) => row.room === destination.value)
    ? props.text(`logic:${destination.value}`)
    : undefined,
);
/** The room behind the door has nobody in it: the door brings the hero. */
const newEgo = computed(
  () =>
    behindDoor.value !== undefined &&
    viewChoices.value.length > 0 &&
    roomWithoutEgo(behindDoor.value, props.text("bindings"), PROFILES[props.profileId]),
);
/** Where the hero stands behind the door: the spot dragged, the room's own start or a free one. */
const arrivalSpot = computed(() =>
  behindDoor.value === undefined
    ? undefined
    : (arrival.value ??
      egoPosition(destination.value!) ??
      (newEgo.value ? freeSpot(destination.value!, view.value, 80) : undefined)),
);
const arrivalSent = computed(() =>
  newEgo.value ? { ...arrivalSpot.value!, view: view.value } : arrival.value,
);
/** The hero dragged onto a door of that room comes in beside it. */
const standsAt = computed(
  () => (prepared.value?.ok ? prepared.value.arrival : undefined) ?? arrivalSpot.value,
);
function roomImage(room: number, spot?: { x: number; y: number }, cel?: ViewDocumentCel): string {
  return drawRoom(roomSurface(room), spot && { ...spot, cel });
}
const arrivalImage = computed(() =>
  behindDoor.value === undefined ? "" : roomImage(destination.value!, standsAt.value, egoCel.value),
);
const itemImage = computed(() => roomImage(props.room, lies.value, itemCel.value));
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
// An answer to the last try is about what the fields said then.
watch(action, () => (notice.value = ""));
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
        :visual="roomPicture?.visual"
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
      </template>
      <template v-if="kind === 'add-item'">
        <label
          >What is it called?<UiInput
            size="sm"
            v-model="itemName"
            placeholder="key"
            required
            maxlength="40"
            :disabled="busy"
        /></label>
        <label
          >When the player types “get {{ itemName.trim().toLowerCase() || "key" }}”, the game
          says…<UiInput
            size="sm"
            :model-value="itemReply ?? (itemName.trim() && itemSays)"
            :placeholder="itemSays"
            required
            maxlength="512"
            :disabled="busy"
            @update:model-value="itemReply = String($event)"
        /></label>
      </template>
      <div
        v-if="kind === 'place-ego' || kind === 'add-item'"
        class="guided-choices"
        role="group"
        aria-label="Pick a VIEW"
      >
        <button
          v-if="kind === 'add-item'"
          type="button"
          :aria-pressed="pickedView === undefined"
          :disabled="busy"
          @click="pickedView = undefined"
        >
          <span class="guided-choices__new" aria-hidden="true"
            ><UiIcon name="plus" :size="16" /></span
          >New drawing
        </button>
        <button
          v-for="entry in viewChoices"
          :key="entry.key"
          type="button"
          :aria-pressed="pickedView === Number(entry.key.split(':')[1])"
          :disabled="busy"
          @click="pickedView = Number(entry.key.split(':')[1])"
        >
          <ViewThumbnail
            v-if="views[entry.key]"
            :bytes="views[entry.key]!"
            :profile="PROFILES[profileId]"
          />{{ entry.label }}
        </button>
      </div>
      <div v-if="kind === 'add-item'" class="guided-choices">
        <button type="button" :disabled="busy" @click="place('item')">
          <img :src="itemImage" alt="" />Move it
        </button>
      </div>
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
        <div v-if="behindDoor !== undefined" class="guided-choices">
          <button type="button" :disabled="busy" title="Move the hero" @click="place('arrival')">
            <img :src="arrivalImage" alt="" />{{
              arrivalSpot ? "Hero arrives here" : "Choose where the hero arrives"
            }}
          </button>
          <UiButton
            v-if="arrival && !newEgo"
            size="sm"
            variant="ghost"
            :disabled="busy"
            @click="arrival = undefined"
            >Use the room’s start</UiButton
          >
        </div>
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
        <template v-if="arrivalSpot">
          <label v-for="axis in ['x', 'y'] as const" :key="axis"
            >Arrival {{ axis.toUpperCase()
            }}<UiInput
              size="sm"
              type="number"
              min="0"
              :max="axis === 'x' ? 159 : 167"
              :model-value="arrivalSpot[axis]"
              @update:model-value="arrival = { ...arrivalSpot, [axis]: Number($event) }"
          /></label>
        </template>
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
      <div class="guided-submit">
        <p v-if="problem" role="status">{{ problem }}</p>
        <p v-else-if="kind === 'response' && prepared?.ok && prepared.note" role="status">
          {{ prepared.note }}
        </p>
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
      </div>
    </form>
  </div>
</template>

<style scoped>
.workspace-guided__form {
  width: min(340px, calc(100vw - var(--space-6)));
  max-height: calc(100dvh - 160px);
  box-sizing: border-box;
  overflow: auto;
  padding-bottom: 0;
  /* A field reached with Tab stops above the buttons. */
  scroll-padding-bottom: calc(var(--control-h-touch) + var(--space-5));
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
/* The fields scroll behind the answer and the buttons, which stay at the form's bottom edge. */
.guided-submit {
  position: sticky;
  bottom: 0;
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin: var(--space-3) calc(-1 * var(--space-5)) 0;
  padding: var(--space-3) var(--space-5);
  border-top: 1px solid var(--hairline);
  background: var(--surface-2);
}
.guided-submit p {
  flex-basis: 100%;
  margin: 0;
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
