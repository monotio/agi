<script setup lang="ts">
import UiInput from "../ui/UiInput.vue";
import { numberedLabel } from "../../../src/logic/numberedLabels.ts";
import { useProjectLabels } from "../shell/useProjectLabels.ts";
const labels = useProjectLabels();
import { computed, reactive, ref, watch } from "vue";
import UiButton from "../ui/UiButton.vue";
import UiBanner from "../ui/UiBanner.vue";
import UiDialog from "../ui/UiDialog.vue";
import UiIconButton from "../ui/UiIconButton.vue";
import { useEngineApi } from "../engine/engineContext.ts";
import { referenceUpload } from "./referenceUploadState.ts";
import { decodeReferenceFile } from "./referenceDecode.ts";
import { ROOM_REFERENCE_ASPECT, type DecodedImage, type StoredReference } from "./referenceArt.ts";
import type { SheetFacing } from "../../../src/view/characterSheet.ts";
import { viewFeedback } from "../../../src/agent/viewFeedback.ts";
import { DEFAULT_V2_PROFILE, PROFILES, type ProfileId } from "../../../src/runtime/profile.ts";
import { useOptionalPresentation } from "../play/usePresentation.ts";
import { bytesToBase64 } from "../project/bytes.ts";
import { useAiSettings } from "../settings/useAiSettings.ts";
import { useShell } from "../shell/useShell.ts";
import { useViewStudio } from "../world/useViewStudio.ts";

/**
 * Reference-art upload: attach a picture the player supplies — a room plate
 * the agent hand-encodes with write_picture, or a cel sheet that
 * converts to a staged VIEW the player keeps, repairs in the VIEW editor, or
 * revises. Raised from the chat bubble or the world map's room detail via
 * referenceUploadState.
 */
const engine = useEngineApi();
const { llmConfig } = useAiSettings();
const shell = useShell();
const views = useViewStudio();

const FACING_LABELS: Record<SheetFacing, string> = {
  right: "Facing right",
  left: "Facing left",
  down: "Facing down (front)",
  up: "Facing up (back)",
};
const FACINGS: readonly SheetFacing[] = ["right", "left", "down", "up"];

const kind = ref<"room" | "character">("room");
const target = ref(1);
const brief = ref("");
const busy = ref(false);
const error = ref("");
const roomFile = ref<File>();
const facingFiles = reactive<Record<SheetFacing, File | null>>({
  right: null,
  left: null,
  down: null,
  up: null,
});
const poses = ref(4);
const celHeight = ref(32);
const symmetric = ref(true);
const attached = ref<StoredReference>();
const sending = ref(false);
const existing = ref<StoredReference[]>([]);
const sendingId = ref("");

const characterViewNum = 0;

const suppliedFacings = computed(() => FACINGS.filter((f) => facingFiles[f] !== null));

const presentation = useOptionalPresentation();
/** The running game's profile, so the preview shows the colours the game shows. */
function gameProfile() {
  const id = presentation?.profileId.value;
  return id && Object.hasOwn(PROFILES, id) ? PROFILES[id as ProfileId] : DEFAULT_V2_PROFILE;
}
const stagedPreview = computed(() => {
  const staged = attached.value?.staged;
  if (!staged) return null;
  try {
    const preview = viewFeedback(
      new Uint8Array(
        atob(staged.payload)
          .split("")
          .map((c) => c.charCodeAt(0)),
      ),
      gameProfile(),
      staged.num,
    );
    return `data:image/png;base64,${bytesToBase64(preview.png)}`;
  } catch {
    return null;
  }
});

watch(
  () => referenceUpload.open,
  (open) => {
    if (!open) return;
    kind.value = "room";
    target.value = referenceUpload.room ?? engine.state.powerUp.room ?? 1;
    brief.value = "";
    error.value = "";
    attached.value = undefined;
    roomFile.value = undefined;
    for (const facing of FACINGS) facingFiles[facing] = null;
    void refreshExisting();
  },
);

async function refreshExisting(): Promise<void> {
  existing.value = await engine.listReferences().catch(() => []);
}

function pickRoomFile(ev: Event): void {
  roomFile.value = (ev.target as HTMLInputElement).files?.[0];
}

function pickFacingFile(facing: SheetFacing, ev: Event): void {
  facingFiles[facing] = (ev.target as HTMLInputElement).files?.[0] ?? null;
}

async function onAttach(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  attached.value = undefined;
  try {
    if (kind.value === "room") {
      const file = roomFile.value;
      if (!file) throw new Error("Choose an image file first.");
      const decoded = await decodeReferenceFile(file);
      attached.value = await engine.attachRoomReference(decoded, target.value, brief.value.trim());
      void refreshExisting();
    } else {
      const sheets: { decoded: DecodedImage; facing: SheetFacing }[] = [];
      for (const facing of suppliedFacings.value)
        sheets.push({ decoded: await decodeReferenceFile(facingFiles[facing]!), facing });
      if (sheets.length === 0) throw new Error("Choose at least one facing's pose row.");
      attached.value = await engine.attachCharacterReference(
        sheets,
        {
          poses: poses.value,
          celHeight: celHeight.value,
          symmetric: symmetric.value,
        },
        characterViewNum,
        brief.value.trim(),
      );
      void refreshExisting();
    }
  } catch (e) {
    error.value = String(e instanceof Error ? e.message : e);
  } finally {
    busy.value = false;
  }
}

/**
 * Open the staged changes in Create for repairs. Edits use the workspace save pipeline.
 */
async function onOpenInStudio(): Promise<void> {
  const reference = attached.value;
  if (!reference?.staged) return;
  shell.setMode("create");
  if (shell.mode.value !== "create") return;
  try {
    await views.openStaged(reference);
    referenceUpload.open = false;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  }
}

/** Revise / send: the note plus this reference's images reach the agent. */
async function onSendToAgent(): Promise<void> {
  const id = attached.value?.id;
  if (!id || sending.value) return;
  sending.value = true;
  error.value = "";
  try {
    if (engine.state.powerUp.busy || engine.state.powerUp.mode === "room")
      throw new Error("Wait for the current agent turn before sending a reference.");
    if (!engine.state.powerUp.open) await engine.openPowerUp(llmConfig());
    if (engine.state.powerUp.needsConfig)
      throw new Error("Connect your model before sending a reference.");
    engine.state.powerUp.mode = "remix";
    const note =
      brief.value.trim() ||
      (attached.value?.kind === "character"
        ? "Use the attached sheet for the hero's VIEW."
        : "Use the attached reference for this room.");
    await engine.submitPowerUp(note, [id]);
    referenceUpload.open = false;
  } catch (e) {
    error.value = String(e instanceof Error ? e.message : e);
  } finally {
    sending.value = false;
  }
}

/** Re-send a stored reference to the agent, or drop it from the project. */
async function onSendExisting(reference: StoredReference): Promise<void> {
  if (sendingId.value) return;
  sendingId.value = reference.id;
  error.value = "";
  try {
    if (engine.state.powerUp.busy || engine.state.powerUp.mode === "room")
      throw new Error("Wait for the current agent turn before sending a reference.");
    if (!engine.state.powerUp.open) await engine.openPowerUp(llmConfig());
    if (engine.state.powerUp.needsConfig)
      throw new Error("Connect your model before sending a reference.");
    engine.state.powerUp.mode = "remix";
    await engine.submitPowerUp(
      reference.brief ||
        `Look at the attached reference for ${
          reference.kind === "room" ? `room ${reference.target}` : `view ${reference.target}`
        } again.`,
      [reference.id],
    );
    referenceUpload.open = false;
  } catch (e) {
    error.value = String(e instanceof Error ? e.message : e);
  } finally {
    sendingId.value = "";
  }
}

async function onDetachExisting(reference: StoredReference): Promise<void> {
  try {
    await engine.detachReference(reference.id);
    if (attached.value?.id === reference.id) attached.value = undefined;
    await refreshExisting();
  } catch (e) {
    error.value = String(e instanceof Error ? e.message : e);
  }
}

/**
 * Reopen a stored staged changes: the attach view's preview and
 * Send controls work on `attached`, so reopening is selecting the stored
 * record — its staged spec is validated storage, not a rebuild.
 */
function onReopenStaged(reference: StoredReference): void {
  attached.value = reference;
  kind.value = reference.kind;
  target.value = reference.kind === "room" ? reference.target : target.value;
  error.value = "";
}
</script>

<template>
  <UiDialog
    v-model:open="referenceUpload.open"
    title="Reference art"
    class="reference-upload"
    data-testid="reference-upload"
    @click.stop
    @pointerdown.stop
  >
    <div v-if="!attached" class="reference-upload-body">
      <div class="reference-kind" role="group" aria-label="Reference kind">
        <button
          type="button"
          data-testid="reference-kind-room"
          :aria-pressed="kind === 'room'"
          @click="kind = 'room'"
        >
          Room
        </button>
        <button
          type="button"
          data-testid="reference-kind-character"
          :aria-pressed="kind === 'character'"
          @click="kind = 'character'"
        >
          Character
        </button>
      </div>

      <template v-if="kind === 'room'">
        <p class="reference-hint">
          Use an image to guide the room’s art and layout. A
          {{ ROOM_REFERENCE_ASPECT.toFixed(2) }}:1 image fits best; the agent sets the floor and
          exits.
        </p>
        <label>
          Room number
          <UiInput
            size="sm"
            v-model="target"
            type="number"
            min="1"
            max="255"
            data-testid="reference-room-num"
          />
        </label>
        <label>
          Image
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp"
            data-testid="reference-room-file"
            @change="pickRoomFile"
          />
        </label>
      </template>

      <template v-else>
        <p class="reference-hint">
          Use one row of 4–6 poses per direction, with the feet aligned. Use transparency or one
          background colour. Missing directions reuse the opposite row; symmetric designs may mirror
          it. Creates player {{ numberedLabel("view", characterViewNum, labels, "option") }} for
          review.
        </p>
        <label v-for="facing in FACINGS" :key="facing" class="reference-facing">
          {{ FACING_LABELS[facing] }}
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp"
            :data-testid="`reference-facing-${facing}`"
            @change="pickFacingFile(facing, $event)"
          />
        </label>
        <div class="reference-manifest">
          <label>
            Poses per row
            <UiInput
              size="sm"
              v-model="poses"
              type="number"
              min="4"
              max="6"
              data-testid="reference-poses"
            />
          </label>
          <label>
            Cel height
            <UiInput
              size="sm"
              v-model="celHeight"
              type="number"
              min="8"
              max="168"
              data-testid="reference-cel-height"
            />
          </label>
          <label class="reference-symmetric">
            <input v-model="symmetric" type="checkbox" data-testid="reference-symmetric" />
            Symmetric design (missing left/right may mirror)
          </label>
        </div>
      </template>

      <label>
        Brief for the agent
        <UiInput
          tag="textarea"
          size="sm"
          v-model="brief"
          rows="2"
          placeholder="What should the agent take from this reference?"
          data-testid="reference-brief"
        ></UiInput>
      </label>

      <footer class="reference-upload-foot">
        <UiButton
          variant="primary"
          data-testid="reference-attach"
          :disabled="busy"
          @click="onAttach"
        >
          {{ busy ? "Converting…" : kind === "character" ? "Convert & stage" : "Attach" }}
        </UiButton>
      </footer>

      <section v-if="existing.length" class="reference-existing" data-testid="reference-existing">
        <h3>Attached to this project</h3>
        <ul>
          <li v-for="reference in existing" :key="reference.id" class="reference-existing-row">
            <img
              class="reference-thumb"
              :src="`data:${reference.images[0]?.mime ?? 'image/png'};base64,${reference.images[0]?.png ?? ''}`"
              alt=""
            />
            <span class="reference-existing-label">
              {{
                numberedLabel(
                  reference.kind === "room" ? "room" : "view",
                  reference.target,
                  labels,
                  "option",
                )
              }}
              <template v-if="reference.brief"> — {{ reference.brief }}</template>
            </span>
            <UiButton
              v-if="reference.staged"
              :data-testid="`reference-staged-${reference.id}`"
              @click="onReopenStaged(reference)"
            >
              Review draft
            </UiButton>
            <UiButton
              :data-testid="`reference-send-${reference.id}`"
              :disabled="sendingId !== ''"
              @click="onSendExisting(reference)"
            >
              {{ sendingId === reference.id ? "Sending…" : "Use in edit" }}
            </UiButton>
            <UiIconButton
              icon="x"
              :label="`Remove reference ${reference.id}`"
              :data-testid="`reference-remove-${reference.id}`"
              @click="onDetachExisting(reference)"
            />
          </li>
        </ul>
      </section>
    </div>

    <div v-else class="reference-upload-body" data-testid="reference-staged">
      <template v-if="attached.staged">
        <p class="reference-hint">
          Staged as {{ numberedLabel("view", attached.staged.num, labels, "option") }}. Check the
          contact sheet for silhouettes, mirrored facings and the shared baseline.
        </p>
        <img
          v-if="stagedPreview"
          class="reference-preview"
          :src="stagedPreview"
          alt="Staged view contact sheet"
          data-testid="reference-preview"
        />
        <ul v-if="attached.staged.substitutions.length" class="reference-notes">
          <li v-for="(note, i) in attached.staged.substitutions" :key="`s${i}`">{{ note }}</li>
        </ul>
        <ul v-if="attached.staged.warnings.length" class="reference-warnings">
          <li v-for="(note, i) in attached.staged.warnings" :key="`w${i}`">{{ note }}</li>
        </ul>
        <footer class="reference-upload-foot">
          <UiButton
            icon="pencil"
            data-testid="reference-open-view"
            :disabled="busy || sending"
            @click="onOpenInStudio"
          >
            Open VIEW editor
          </UiButton>
          <UiButton data-testid="reference-send" :disabled="busy || sending" @click="onSendToAgent">
            {{ sending ? "Sending…" : "Use in edit" }}
          </UiButton>
        </footer>
      </template>
      <template v-else>
        <p class="reference-hint" data-testid="reference-attached">
          Included with your next agent message.
        </p>
        <footer class="reference-upload-foot">
          <UiButton
            variant="primary"
            data-testid="reference-send"
            :disabled="sending"
            @click="onSendToAgent"
          >
            {{ sending ? "Sending…" : "Use in edit" }}
          </UiButton>
        </footer>
      </template>
    </div>

    <UiBanner v-if="error" tone="danger" class="dialog-error" data-testid="reference-error">
      {{ error }}
    </UiBanner>
  </UiDialog>
</template>

<style scoped>
/* The dialog chrome (background, border, shadow, font) comes from UiDialog;
   only the panel's geometry is kept. */
.reference-upload {
  width: min(520px, calc(100vw - var(--space-8)));
  max-height: calc(100dvh - var(--space-8));
  box-sizing: border-box;
  text-align: left;
}

.reference-upload-body {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.reference-kind {
  display: flex;
  padding: var(--space-0);
  background: var(--surface-0);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-lg);
  align-self: flex-start;
}

.reference-kind button {
  min-height: var(--control-h-touch);
  border: 0;
  border-radius: var(--radius);
  background: transparent;
  color: var(--ink-2);
  padding: var(--space-2) var(--space-4);
  font: inherit;
  cursor: pointer;
}

.reference-kind button[aria-pressed="true"] {
  background: var(--action-soft);
  color: var(--action);
}

.reference-hint {
  color: var(--ink-2);
  font-size: var(--text-xs);
  margin: 0;
}

.reference-upload label {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font-size: var(--text-xs);
  color: var(--ink-2);
}

.reference-upload input[type="file"] {
  font-size: var(--text-xs);
  color: var(--ink-2);
}

.reference-manifest {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3) var(--space-5);
  align-items: end;
}

.reference-manifest label {
  flex: 0 1 auto;
}

.reference-manifest input[type="number"] {
  width: 72px;
}

.reference-symmetric {
  flex-direction: row !important;
  align-items: center;
  gap: var(--space-3) !important;
}

.reference-preview {
  align-self: center;
  max-width: 100%;
  image-rendering: pixelated;
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-sm);
}

.reference-notes {
  margin: 0;
  padding-left: var(--space-6);
  color: var(--ink-2);
  font-size: var(--text-xs);
}

.reference-warnings {
  margin: 0;
  padding-left: var(--space-6);
  color: var(--warn);
  font-size: var(--text-xs);
}

.reference-upload-foot {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-3);
  margin-top: var(--space-1);
}

.reference-existing {
  border-top: 1px solid var(--hairline);
  padding-top: var(--space-3);
}

.reference-existing h3 {
  font-size: var(--text-xs);
  color: var(--action);
  margin: 0 0 var(--space-3);
}

.reference-existing ul {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.reference-existing-row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.reference-thumb {
  width: 40px;
  height: 28px;
  object-fit: contain;
  background: var(--surface-sunken);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-sm);
  image-rendering: pixelated;
}

.reference-existing-label {
  flex: 1;
  font-size: var(--text-xs);
  color: var(--ink-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dialog-error {
  margin: var(--space-3) 0 0;
}
</style>
