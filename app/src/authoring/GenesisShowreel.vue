<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, useTemplateRef, watch } from "vue";
import BootCard from "../ui/BootCard.vue";
import UiButton from "../ui/UiButton.vue";
import { EGA_PALETTE, celRgba } from "../render/palette.ts";
import { parseView, type ViewCel } from "../../../src/view/view.ts";
import { renderSoundPreview } from "../../../src/sound/preview.ts";
import { DEFAULT_V2_PROFILE } from "../../../src/runtime/profile.ts";
import { SCREEN_HEIGHT, SCREEN_WIDTH } from "../../../src/types.ts";
import type { GenesisShowreelState } from "./genesisShowreel.ts";
import {
  buildAmbientEgaStrokes,
  buildPictureDrawTape,
  type PictureDrawTape,
} from "./genesisShowreelTape.ts";

const {
  title,
  fallbackDescription,
  showreel,
  paused = false,
} = defineProps<{
  title: string;
  fallbackDescription: string;
  showreel: GenesisShowreelState | null;
  paused?: boolean;
}>();

const stageCanvas = useTemplateRef("stageCanvas");
const castCanvasEls = new Map<number, HTMLCanvasElement>();

function setCastCanvas(num: number, el: unknown): void {
  if (el instanceof HTMLCanvasElement) {
    castCanvasEls.set(num, el);
    const decoded = castViews.get(num);
    if (decoded) drawCastView(decoded);
  } else {
    castCanvasEls.delete(num);
  }
}

const reducedMotion = ref(false);
const activePictureNum = ref<number>();
const activePicturePhase = ref<"ambient" | "strokes" | "fills" | "priority" | "holding">("ambient");
const logicTypedText = ref("");
const playingSoundNum = ref<number>();
const soundError = ref("");

interface DecodedCastView {
  num: number;
  revision: number;
  cels: readonly ViewCel[];
  width: number;
  height: number;
  revealProgress: number;
  celIndex: number;
  celElapsedMs: number;
}

interface PicturePlayback {
  num: number;
  revision: number;
  tape: PictureDrawTape;
  phase: "strokes" | "fills" | "priority" | "holding";
  phaseElapsedMs: number;
  strokeCursor: number;
  fillCursor: number;
  drawnStep: number;
  rgba: Uint8ClampedArray;
}

const tapeCache = new Map<string, PictureDrawTape>();
const pictureQueue: { num: number; revision: number }[] = [];
const seenPictures = new Map<number, number>();
const castViews = new Map<number, DecodedCastView>();

let playback: PicturePlayback | null = null;
let idleCycleMs = 0;
let idleRotationIndex = 0;
let rafId: number | null = null;
let lastFrameTime = 0;

// Ambient Phase 0 vector drawing state
const ambientStrokes = buildAmbientEgaStrokes();
const ambientRgba = new Uint8ClampedArray(SCREEN_WIDTH * SCREEN_HEIGHT * 4);
let ambientElapsedMs = 0;

// LOGIC typewriter state
let logicTargetText = "";
let logicCharCursor = 0;
let logicCharAccumMs = 0;
let seenLogicKey = "";

// Opt-in SOUND preview state
let audioEl: HTMLAudioElement | null = null;
let audioObjectUrl: string | null = null;
let audioSoundKey = "";

const AMBIENT_CYCLE_MS = 6500;
const PRIORITY_SWEEP_MS = 680;
const IDLE_HOLD_MS = 9500;
const VIEW_REVEAL_MS = 1100;
const VIEW_CEL_MS = 160;
const LOGIC_CHARS_PER_SEC = 42;

const rooms = computed(() => showreel?.rooms ?? []);
const views = computed(() => showreel?.views ?? []);
const sounds = computed(() => showreel?.sounds ?? []);
const latestSound = computed(() => {
  const list = sounds.value;
  return list.length > 0 ? list[list.length - 1] : undefined;
});
const activePicture = computed(() => {
  const num = activePictureNum.value;
  if (num === undefined) return undefined;
  return showreel?.pictures.find((pic) => pic.num === num);
});
const paintedRoomSet = computed(
  () => new Set((showreel?.pictures ?? []).map((picture) => picture.num)),
);

const counterChips = computed(() => {
  const c = showreel?.counts;
  if (!c) return [];
  const chips: { label: string; value: string }[] = [];
  if (c.pictures > 0) chips.push({ label: "PICTURE", value: String(c.pictures) });
  if (c.views > 0) chips.push({ label: "VIEW", value: String(c.views) });
  if (c.logics > 0) chips.push({ label: "LOGIC", value: String(c.logics) });
  if (c.sounds > 0) chips.push({ label: "SOUND", value: String(c.sounds) });
  if (c.words > 0) chips.push({ label: "WORDS", value: String(c.words) });
  if (c.objects > 0) chips.push({ label: "Objects", value: String(c.objects) });
  if (c.testsTotal > 0) chips.push({ label: "Tests", value: `${c.testsPassed}/${c.testsTotal}` });
  return chips;
});

const stageCaption = computed(() => {
  const pic = activePicture.value;
  if (!pic) return showreel?.activeTool?.label || "Preparing the stage…";
  const prefix = pic.source === "generated" ? "Painting" : "Drawing";
  if (activePicturePhase.value === "strokes") return `${prefix} ${pic.title} outlines…`;
  if (activePicturePhase.value === "fills") return `Filling ${pic.title} colours…`;
  if (activePicturePhase.value === "priority") return `Shaping ${pic.title} Priority…`;
  return pic.title;
});

function writeRgbaCell(rgba: Uint8ClampedArray, index: number, color: number): void {
  const [r, g, b] = EGA_PALETTE[color & 0x0f]!;
  const offset = index * 4;
  rgba[offset] = r;
  rgba[offset + 1] = g;
  rgba[offset + 2] = b;
  rgba[offset + 3] = 255;
}

function clearRgbaBlack(rgba: Uint8ClampedArray): void {
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 0;
    rgba[i + 1] = 0;
    rgba[i + 2] = 0;
    rgba[i + 3] = 255;
  }
}

function fillFinalVisual(rgba: Uint8ClampedArray, visual: Uint8Array): void {
  for (let i = 0; i < visual.length; i++) {
    writeRgbaCell(rgba, i, visual[i]!);
  }
}

function flushStageRgba(rgba: Uint8ClampedArray): void {
  const canvas = stageCanvas.value;
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const img = ctx.createImageData(SCREEN_WIDTH, SCREEN_HEIGHT);
  img.data.set(rgba);
  ctx.putImageData(img, 0, 0);
}

function drawLineIntoRgba(
  rgba: Uint8ClampedArray,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: number,
  fraction: number,
): void {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const steps = Math.max(Math.abs(dx), Math.abs(dy), 1);
  const limit = Math.max(0, Math.min(steps, Math.round(steps * fraction)));
  for (let s = 0; s <= limit; s++) {
    const x = Math.round(x0 + (dx * s) / steps);
    const y = Math.round(y0 + (dy * s) / steps);
    if (x >= 0 && x < SCREEN_WIDTH && y >= 0 && y < SCREEN_HEIGHT) {
      writeRgbaCell(rgba, y * SCREEN_WIDTH + x, color);
    }
  }
}

function renderAmbientFrame(elapsedMs: number): void {
  clearRgbaBlack(ambientRgba);
  const total = ambientStrokes.length;
  const progress = reducedMotion.value ? 1 : Math.min(1, elapsedMs / AMBIENT_CYCLE_MS);
  const exact = progress * total;
  for (let i = 0; i < total; i++) {
    if (i > exact) break;
    const stroke = ambientStrokes[i]!;
    const frac = Math.min(1, exact - i);
    drawLineIntoRgba(ambientRgba, stroke.x0, stroke.y0, stroke.x1, stroke.y1, stroke.color, frac);
  }
  // Twinkling EGA starfield in the upper sky
  const starCount = 18;
  for (let s = 0; s < starCount; s++) {
    const sx = (s * 37 + 11) % SCREEN_WIDTH;
    const sy = (s * 19 + 7) % 54;
    const twinkle = reducedMotion.value ? 1 : Math.sin(elapsedMs * 0.004 + s * 1.7);
    const color = twinkle > 0.35 ? 15 : twinkle > -0.2 ? 11 : 9;
    writeRgbaCell(ambientRgba, sy * SCREEN_WIDTH + sx, color);
  }
  flushStageRgba(ambientRgba);
}

function getPictureTape(num: number, revision: number, payload: Uint8Array): PictureDrawTape {
  const key = `${num}:${revision}`;
  const cached = tapeCache.get(key);
  if (cached) return cached;
  const tape = buildPictureDrawTape(payload, DEFAULT_V2_PROFILE);
  tapeCache.set(key, tape);
  if (tapeCache.size > 16) {
    const oldest = tapeCache.keys().next().value;
    if (oldest !== undefined) tapeCache.delete(oldest);
  }
  return tape;
}

function startPicturePlayback(num: number, revision: number): void {
  const picture = showreel?.pictures.find((item) => item.num === num);
  if (!picture) return;
  const tape = getPictureTape(num, revision, picture.payload);
  const rgba = new Uint8ClampedArray(SCREEN_WIDTH * SCREEN_HEIGHT * 4);
  activePictureNum.value = num;
  idleCycleMs = 0;

  if (reducedMotion.value || (tape.strokeCount === 0 && tape.fillCount === 0)) {
    fillFinalVisual(rgba, tape.finalVisual);
    playback = {
      num,
      revision,
      tape,
      phase: "holding",
      phaseElapsedMs: 0,
      strokeCursor: tape.strokeCount,
      fillCursor: tape.fillCount,
      drawnStep: tape.indices.length,
      rgba,
    };
    activePicturePhase.value = "holding";
    flushStageRgba(rgba);
    return;
  }

  // Start on authentic dark canvas before the vector pen sketches outlines.
  clearRgbaBlack(rgba);
  const initialPhase = tape.strokeCount > 0 ? "strokes" : "fills";
  playback = {
    num,
    revision,
    tape,
    phase: initialPhase,
    phaseElapsedMs: 0,
    strokeCursor: 0,
    fillCursor: 0,
    drawnStep: 0,
    rgba,
  };
  activePicturePhase.value = initialPhase;
  flushStageRgba(rgba);
}

function advancePicturePlayback(dtMs: number): void {
  if (!playback) {
    if (pictureQueue.length > 0) {
      const next = pictureQueue.shift()!;
      startPicturePlayback(next.num, next.revision);
      return;
    }
    ambientElapsedMs += dtMs;
    renderAmbientFrame(ambientElapsedMs);
    activePicturePhase.value = "ambient";
    return;
  }

  const pb = playback;
  const { tape } = pb;
  pb.phaseElapsedMs += dtMs;

  if (pb.phase === "strokes") {
    const targetStrokes =
      tape.strokeDurationMs <= 0
        ? tape.strokeCount
        : Math.min(
            tape.strokeCount,
            Math.floor((pb.phaseElapsedMs / tape.strokeDurationMs) * tape.strokeCount),
          );
    let lastPenIndex = -1;
    let i = pb.drawnStep;
    while (pb.strokeCursor < targetStrokes && i < tape.indices.length) {
      if (tape.kinds[i] === 0) {
        const idx = tape.indices[i]!;
        writeRgbaCell(pb.rgba, idx, tape.colors[i]!);
        pb.strokeCursor += 1;
        lastPenIndex = idx;
      }
      i += 1;
    }
    pb.drawnStep = i;
    const frame = pb.rgba.slice();
    // Glowing bright cyan pen cursor at the active drawing tip.
    if (lastPenIndex >= 0) {
      writeRgbaCell(frame, lastPenIndex, 11);
      if (lastPenIndex + 1 < SCREEN_WIDTH * SCREEN_HEIGHT)
        writeRgbaCell(frame, lastPenIndex + 1, 15);
    }
    flushStageRgba(frame);
    if (pb.strokeCursor >= tape.strokeCount) {
      if (tape.fillCount === 0) {
        fillFinalVisual(pb.rgba, tape.finalVisual);
        flushStageRgba(pb.rgba);
      }
      pb.phase = tape.fillCount > 0 ? "fills" : tape.hasPriority ? "priority" : "holding";
      pb.phaseElapsedMs = 0;
      pb.drawnStep = 0;
      activePicturePhase.value = pb.phase;
    }
    return;
  }

  if (pb.phase === "fills") {
    const targetFills =
      tape.fillDurationMs <= 0
        ? tape.fillCount
        : Math.min(
            tape.fillCount,
            Math.floor((pb.phaseElapsedMs / tape.fillDurationMs) * tape.fillCount),
          );
    let i = pb.drawnStep;
    while (pb.fillCursor < targetFills && i < tape.indices.length) {
      if (tape.kinds[i] === 1) {
        writeRgbaCell(pb.rgba, tape.indices[i]!, tape.colors[i]!);
        pb.fillCursor += 1;
      }
      i += 1;
    }
    pb.drawnStep = i;
    flushStageRgba(pb.rgba);
    if (pb.fillCursor >= tape.fillCount) {
      fillFinalVisual(pb.rgba, tape.finalVisual);
      flushStageRgba(pb.rgba);
      pb.phase = tape.hasPriority ? "priority" : "holding";
      pb.phaseElapsedMs = 0;
      activePicturePhase.value = pb.phase;
    }
    return;
  }

  if (pb.phase === "priority") {
    const t = Math.min(1, pb.phaseElapsedMs / PRIORITY_SWEEP_MS);
    const scanY = Math.floor(t * SCREEN_HEIGHT);
    const frame = pb.rgba.slice();
    const bandTop = Math.max(0, scanY - 8);
    for (let y = bandTop; y <= Math.min(SCREEN_HEIGHT - 1, scanY); y++) {
      for (let x = 0; x < SCREEN_WIDTH; x++) {
        const idx = y * SCREEN_WIDTH + x;
        const pri = tape.finalPriority[idx]!;
        if (pri !== 4) {
          const offset = idx * 4;
          const [pr, pg, pbColor] = EGA_PALETTE[pri & 0x0f]!;
          frame[offset] = Math.round(frame[offset]! * 0.45 + pr * 0.55);
          frame[offset + 1] = Math.round(frame[offset + 1]! * 0.45 + pg * 0.55);
          frame[offset + 2] = Math.round(frame[offset + 2]! * 0.45 + pbColor * 0.55);
        }
      }
    }
    if (scanY < SCREEN_HEIGHT) {
      for (let x = 0; x < SCREEN_WIDTH; x++) {
        writeRgbaCell(frame, scanY * SCREEN_WIDTH + x, 11);
      }
    }
    flushStageRgba(frame);
    if (t >= 1) {
      flushStageRgba(pb.rgba);
      pb.phase = "holding";
      pb.phaseElapsedMs = 0;
      activePicturePhase.value = "holding";
    }
    return;
  }

  // Holding phase: play next queued room promptly, or gently rotate after idle hold.
  if (pictureQueue.length > 0) {
    const next = pictureQueue.shift()!;
    startPicturePlayback(next.num, next.revision);
    return;
  }
  const pictures = showreel?.pictures ?? [];
  if (!reducedMotion.value && pictures.length > 1) {
    idleCycleMs += dtMs;
    if (idleCycleMs >= IDLE_HOLD_MS) {
      idleCycleMs = 0;
      idleRotationIndex = (idleRotationIndex + 1) % pictures.length;
      const next = pictures[idleRotationIndex]!;
      startPicturePlayback(next.num, next.revision);
    }
  }
}

function drawCastView(entry: DecodedCastView): void {
  const canvas = castCanvasEls.get(entry.num);
  if (!canvas || entry.cels.length === 0) return;
  const cel = entry.cels[entry.celIndex % entry.cels.length]!;
  if (canvas.width !== entry.width || canvas.height !== entry.height) {
    canvas.width = entry.width;
    canvas.height = entry.height;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const celBuf = new Uint8ClampedArray(cel.width * cel.height * 4);
  celRgba({ pixels: cel.pixels, transparent: cel.transparentColor }, celBuf);
  const revealRows = reducedMotion.value
    ? cel.height
    : Math.max(1, Math.ceil(cel.height * entry.revealProgress));
  if (revealRows < cel.height) {
    celBuf.fill(0, revealRows * cel.width * 4);
  }
  const img = new ImageData(celBuf, cel.width, cel.height);
  const dx = Math.floor((entry.width - cel.width) / 2);
  const dy = entry.height - cel.height;
  ctx.putImageData(img, dx, dy);
}

function advanceCastViews(dtMs: number): void {
  for (const entry of castViews.values()) {
    let dirty = false;
    if (entry.revealProgress < 1) {
      entry.revealProgress = reducedMotion.value
        ? 1
        : Math.min(1, entry.revealProgress + dtMs / VIEW_REVEAL_MS);
      dirty = true;
    } else if (!reducedMotion.value && entry.cels.length > 1) {
      entry.celElapsedMs += dtMs;
      if (entry.celElapsedMs >= VIEW_CEL_MS) {
        entry.celElapsedMs %= VIEW_CEL_MS;
        entry.celIndex = (entry.celIndex + 1) % entry.cels.length;
        dirty = true;
      }
    }
    if (dirty) drawCastView(entry);
  }
}

function advanceLogicTicker(dtMs: number): void {
  if (logicCharCursor >= logicTargetText.length) return;
  if (reducedMotion.value) {
    logicCharCursor = logicTargetText.length;
    logicTypedText.value = logicTargetText;
    return;
  }
  logicCharAccumMs += dtMs;
  const chars = Math.floor((logicCharAccumMs / 1000) * LOGIC_CHARS_PER_SEC);
  if (chars > 0) {
    logicCharAccumMs -= (chars / LOGIC_CHARS_PER_SEC) * 1000;
    logicCharCursor = Math.min(logicTargetText.length, logicCharCursor + chars);
    logicTypedText.value = logicTargetText.slice(0, logicCharCursor);
  }
}

function syncShowreelSnapshots(): void {
  const s = showreel;
  if (!s) return;

  for (const pic of s.pictures) {
    const prev = seenPictures.get(pic.num);
    if (prev !== pic.revision) {
      seenPictures.set(pic.num, pic.revision);
      if (!pictureQueue.some((q) => q.num === pic.num && q.revision === pic.revision)) {
        pictureQueue.push({ num: pic.num, revision: pic.revision });
      }
    }
  }

  for (const v of s.views) {
    const existing = castViews.get(v.num);
    if (!existing || existing.revision !== v.revision) {
      try {
        const parsed = parseView(v.payload, DEFAULT_V2_PROFILE);
        const loop = parsed.loops.find((l) => l.cels.length > 0);
        if (loop && loop.cels.length > 0) {
          const width = Math.max(...loop.cels.map((c) => c.width));
          const height = Math.max(...loop.cels.map((c) => c.height));
          const decoded: DecodedCastView = {
            num: v.num,
            revision: v.revision,
            cels: loop.cels,
            width,
            height,
            revealProgress: reducedMotion.value ? 1 : 0,
            celIndex: 0,
            celElapsedMs: 0,
          };
          castViews.set(v.num, decoded);
          drawCastView(decoded);
        }
      } catch {
        // Ignore malformed preview payloads during authoring.
      }
    }
  }

  if (s.latestLogic) {
    const key = `${s.latestLogic.num}:${s.latestLogic.revision}`;
    if (key !== seenLogicKey) {
      seenLogicKey = key;
      logicTargetText = `// LOGIC ${s.latestLogic.num}\n${s.latestLogic.lines.join("\n")}`;
      if (reducedMotion.value) {
        logicCharCursor = logicTargetText.length;
        logicTypedText.value = logicTargetText;
      } else {
        logicCharCursor = 0;
        logicCharAccumMs = 0;
        logicTypedText.value = "";
      }
    }
  }
}

function focusRoom(roomNum: number): void {
  const pic = showreel?.pictures.find((item) => item.num === roomNum);
  if (!pic) return;
  startPicturePlayback(pic.num, pic.revision);
}

function stopSoundPreview(): void {
  if (audioEl) {
    audioEl.pause();
    audioEl.src = "";
    audioEl = null;
  }
  if (audioObjectUrl) {
    URL.revokeObjectURL(audioObjectUrl);
    audioObjectUrl = null;
  }
  audioSoundKey = "";
  playingSoundNum.value = undefined;
}

function toggleSoundPreview(): void {
  soundError.value = "";
  if (playingSoundNum.value !== undefined) {
    stopSoundPreview();
    return;
  }
  const target = latestSound.value;
  if (!target) return;
  stopSoundPreview();
  const key = `${target.num}:${target.revision}`;
  try {
    const preview = renderSoundPreview(target.payload, DEFAULT_V2_PROFILE, {
      device: "tandy",
      durationSeconds: 20,
    });
    const url = URL.createObjectURL(new Blob([preview.wav.slice()], { type: "audio/wav" }));
    const audio = new Audio(url);
    audio.loop = true;
    audioObjectUrl = url;
    audioEl = audio;
    audioSoundKey = key;
    playingSoundNum.value = target.num;
    void audio.play().catch(() => {
      if (audioSoundKey === key) {
        stopSoundPreview();
        soundError.value = "Sound preview could not start in this browser.";
      }
    });
  } catch {
    soundError.value = "Sound preview is unavailable for this track.";
  }
}

function tick(now: number): void {
  rafId = requestAnimationFrame(tick);
  if (document.hidden || paused) {
    lastFrameTime = now;
    return;
  }
  const dt = lastFrameTime === 0 ? 16 : Math.min(50, Math.max(0, now - lastFrameTime));
  lastFrameTime = now;
  advancePicturePlayback(dt);
  advanceCastViews(dt);
  advanceLogicTicker(dt);
}

function resetShowreelPlayback(): void {
  stopSoundPreview();
  seenPictures.clear();
  tapeCache.clear();
  castViews.clear();
  pictureQueue.length = 0;
  playback = null;
  idleCycleMs = 0;
  idleRotationIndex = 0;
  ambientElapsedMs = 0;
  seenLogicKey = "";
  logicTargetText = "";
  logicCharCursor = 0;
  logicCharAccumMs = 0;
  logicTypedText.value = "";
  activePictureNum.value = undefined;
  activePicturePhase.value = "ambient";
  if (stageCanvas.value) renderAmbientFrame(0);
}

watch(
  () => showreel,
  () => {
    resetShowreelPlayback();
    syncShowreelSnapshots();
  },
);

watch(
  () => showreel?.seq ?? 0,
  () => syncShowreelSnapshots(),
  { immediate: true },
);

onMounted(() => {
  reducedMotion.value = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  syncShowreelSnapshots();
  if (!playback) renderAmbientFrame(0);
  lastFrameTime = 0;
  rafId = requestAnimationFrame(tick);
});

onUnmounted(() => {
  if (rafId !== null) cancelAnimationFrame(rafId);
  rafId = null;
  stopSoundPreview();
  castCanvasEls.clear();
  castViews.clear();
  tapeCache.clear();
  pictureQueue.length = 0;
});
</script>

<template>
  <div class="showreel" data-testid="genesis-showreel">
    <canvas
      ref="stageCanvas"
      class="showreel-canvas"
      :width="SCREEN_WIDTH"
      :height="SCREEN_HEIGHT"
      aria-hidden="true"
      data-testid="genesis-stage-canvas"
    />
    <div class="showreel-scanlines" aria-hidden="true" />
    <div class="showreel-scrim" aria-hidden="true" />

    <div class="showreel-top">
      <span class="stage-badge" data-testid="genesis-stage-caption">{{ stageCaption }}</span>
      <pre
        v-if="logicTypedText"
        class="logic-ticker"
        aria-hidden="true"
        data-testid="genesis-logic-ticker"
        >{{ logicTypedText }}</pre>
    </div>

    <div class="showreel-center">
      <div class="showreel-card">
        <BootCard bare class="showreel-boot" />
        <h2 class="showreel-title">{{ title }}</h2>

        <div
          v-if="rooms.length > 0"
          class="room-pills"
          role="group"
          aria-label="Planned rooms"
          data-testid="genesis-room-pills"
        >
          <button
            v-for="room in rooms"
            :key="room.num"
            type="button"
            class="room-pill"
            :class="[
              `stage-${room.stage}`,
              { active: activePictureNum === room.num, clickable: paintedRoomSet.has(room.num) },
            ]"
            :disabled="!paintedRoomSet.has(room.num)"
            :data-testid="`genesis-room-pill-${room.num}`"
            @click="focusRoom(room.num)"
          >
            <span class="room-dot" aria-hidden="true" />
            <span class="room-num">{{ room.num }}.</span>
            <span class="room-name">{{ room.title }}</span>
          </button>
        </div>
        <p v-else class="showreel-desc">{{ fallbackDescription }}</p>

        <div v-if="counterChips.length > 0" class="resource-strip" data-testid="genesis-counts">
          <span v-for="chip in counterChips" :key="chip.label" class="resource-chip">
            <span class="resource-chip-label">{{ chip.label }}</span>
            <span class="resource-chip-val">{{ chip.value }}</span>
          </span>
        </div>

        <p v-if="showreel?.latestNote" class="showreel-note" data-testid="genesis-latest-note">
          {{ showreel.latestNote }}
        </p>

        <div class="showreel-controls">
          <slot />
        </div>
      </div>
    </div>

    <div v-if="views.length > 0 || latestSound" class="showreel-dock" data-testid="genesis-dock">
      <div v-if="views.length > 0" class="cast-strip" aria-label="Built VIEWs">
        <div
          v-for="v in views"
          :key="v.num"
          class="cast-tile"
          :data-testid="`genesis-cast-view-${v.num}`"
        >
          <canvas
            :ref="(el) => setCastCanvas(v.num, el)"
            class="cast-canvas"
            width="16"
            height="28"
            aria-hidden="true"
          />
          <span class="cast-label">V{{ v.num }}</span>
        </div>
      </div>

      <div v-if="latestSound || playingSoundNum !== undefined" class="sound-pill">
        <UiButton size="sm" data-testid="genesis-sound-toggle" @click="toggleSoundPreview">
          <span v-if="playingSoundNum !== undefined" class="eq-bars" aria-hidden="true">
            <span class="eq-bar" />
            <span class="eq-bar" />
            <span class="eq-bar" />
            <span class="eq-bar" />
          </span>
          {{
            playingSoundNum !== undefined
              ? `Mute SOUND ${playingSoundNum}`
              : `Hear SOUND ${latestSound!.num}`
          }}
        </UiButton>
        <span v-if="soundError" class="sound-error" role="status">{{ soundError }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.showreel {
  position: relative;
  width: 100%;
  min-height: inherit;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  background: var(--agi-0);
  overflow: hidden;
  isolation: isolate;
}

.showreel-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  image-rendering: pixelated;
  image-rendering: crisp-edges;
  opacity: 0.9;
  z-index: 0;
}

.showreel-scanlines {
  position: absolute;
  inset: 0;
  background: repeating-linear-gradient(
    to bottom,
    transparent 0,
    transparent var(--space-0),
    var(--scrim) var(--space-0),
    var(--scrim) var(--space-1)
  );
  opacity: 0.25;
  pointer-events: none;
  z-index: 1;
}

.showreel-scrim {
  position: absolute;
  inset: 0;
  background: radial-gradient(circle at center, transparent 15%, var(--scrim) 100%);
  pointer-events: none;
  z-index: 2;
}

.showreel-top {
  position: relative;
  z-index: 3;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-4) var(--space-5) 0;
  pointer-events: none;
}

.stage-badge {
  display: inline-flex;
  align-items: center;
  padding: var(--space-1) var(--space-3);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-pill);
  background: var(--surface-overlay);
  color: var(--action);
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  letter-spacing: var(--tracking-caps);
  text-transform: uppercase;
}

.logic-ticker {
  margin: 0;
  max-width: 44%;
  max-height: 132px;
  overflow: hidden;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  background: var(--surface-overlay);
  color: var(--ink-3);
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  line-height: var(--leading-tight);
  white-space: pre-wrap;
  text-align: left;
  opacity: 0.85;
}

.showreel-center {
  position: relative;
  z-index: 3;
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-4) var(--space-5);
}

.showreel-card {
  width: min(520px, 100%);
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: var(--space-3);
  padding: var(--space-6) var(--space-6);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-lg);
  background: var(--surface-overlay);
  box-shadow: var(--shadow-stage);
}

.showreel-boot {
  --boot-px: 2.5;
  margin: 0 auto var(--space-1);
}

.showreel-title {
  margin: 0;
  color: var(--ink);
  font-size: var(--text-xl);
  font-weight: var(--weight-bold);
  letter-spacing: var(--tracking-caps);
}

.showreel-desc {
  margin: 0;
  color: var(--ink-2);
  font-size: var(--text-sm);
  line-height: var(--leading);
}

.room-pills {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: var(--space-2);
  max-width: 100%;
}

.room-pill {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  padding: var(--space-1) var(--space-3);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-pill);
  background: var(--surface-1);
  color: var(--ink-2);
  font-family: var(--font-sans);
  font-size: var(--text-xs);
  line-height: var(--leading-tight);
  cursor: default;
  transition:
    border-color var(--duration-fast) var(--ease-out),
    color var(--duration-fast) var(--ease-out),
    background-color var(--duration-fast) var(--ease-out);
}

.room-pill.clickable {
  cursor: pointer;
}

.room-pill.clickable:hover,
.room-pill.active {
  border-color: var(--action-line);
  background: var(--action-soft);
  color: var(--ink);
}

.room-dot {
  width: var(--space-2);
  height: var(--space-2);
  border-radius: var(--radius-pill);
  background: var(--ink-disabled);
  flex-shrink: 0;
}

.room-pill.stage-picture .room-dot {
  background: var(--action);
}

.room-pill.stage-logic .room-dot {
  background: var(--agi-11);
}

.room-pill.stage-tested .room-dot {
  background: var(--ok);
}

.room-pill.stage-tested {
  border-color: var(--ok-line);
}

.room-num {
  font-family: var(--font-mono);
  color: var(--ink-3);
}

.resource-strip {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: var(--space-2);
}

.resource-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  padding: var(--space-0) var(--space-2);
  border: 1px solid var(--hairline);
  border-radius: var(--radius-sm);
  background: var(--surface-0);
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  font-variant-numeric: tabular-nums;
}

.resource-chip-label {
  color: var(--ink-3);
}

.resource-chip-val {
  color: var(--ink);
  font-weight: var(--weight-semibold);
}

.showreel-note {
  margin: 0;
  max-width: 44ch;
  color: var(--ink-2);
  font-size: var(--text-xs);
  line-height: var(--leading);
}

.showreel-controls {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: var(--space-2);
}

.showreel-dock {
  position: relative;
  z-index: 3;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: var(--space-4);
  padding: var(--space-2) var(--space-5) var(--space-4);
  flex-wrap: wrap;
}

.cast-strip {
  display: flex;
  align-items: flex-end;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.cast-tile {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-0);
  padding: var(--space-1) var(--space-2);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius);
  background: var(--surface-overlay);
}

.cast-canvas {
  width: auto;
  height: var(--space-9);
  max-width: 72px;
  image-rendering: pixelated;
  image-rendering: crisp-edges;
}

.cast-label {
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  color: var(--ink-3);
}

.sound-pill {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-left: auto;
}

.sound-error {
  color: var(--ink-2);
  font-size: var(--text-2xs);
}

.eq-bars {
  display: inline-flex;
  align-items: flex-end;
  gap: var(--space-0);
  height: var(--space-4);
  margin-right: var(--space-1);
}

.eq-bar {
  width: var(--space-0);
  height: 100%;
  background: var(--action);
  animation: eq-bounce 0.8s ease-in-out infinite alternate;
}

.eq-bar:nth-child(2) {
  animation-delay: 0.15s;
}

.eq-bar:nth-child(3) {
  animation-delay: 0.3s;
}

.eq-bar:nth-child(4) {
  animation-delay: 0.45s;
}

@keyframes eq-bounce {
  0% {
    transform: scaleY(0.25);
  }
  100% {
    transform: scaleY(1);
  }
}

@media (max-width: 700px) {
  .logic-ticker {
    display: none;
  }
  .showreel-top {
    padding: var(--space-3) var(--space-3) 0;
  }
  .showreel-center {
    padding: var(--space-3);
  }
  .showreel-card {
    padding: var(--space-4);
  }
  .showreel-dock {
    padding: var(--space-2) var(--space-3) var(--space-3);
  }
}

@media (prefers-reduced-motion: reduce) {
  .eq-bar {
    animation: none;
  }
}
</style>
