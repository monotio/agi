/**
 * Presentation state: the canvases, the GPU stage, the composed frame buffers
 * and the inspector dock's view state (debug open, view mode, split wipe).
 * App.vue creates it so the engine's frame callback can present before
 * PlayArea exists; PlayArea injects it and binds the canvas elements.
 */
import { inject, provide, ref, shallowRef } from "vue";
import type { InjectionKey } from "vue";
import type { AgiStage } from "../three/AgiStage.ts";
import {
  FRAME_HEIGHT,
  FRAME_WIDTH,
  compositeFrame,
  type ScreenViewMode,
} from "../render/composite.ts";
import {
  PC_APPEARANCE,
  appearanceForProfile,
  loadAppearance,
  type Appearance,
} from "../render/appearance.ts";
import type { PcDisplay } from "../../../src/runtime/display.ts";
import type { DebugViewMode } from "../inspector/debugView.ts";
import type { Frame } from "../engine/useEngine.ts";
import {
  GLYPH_CURSOR,
  OVERLAY_PICTURE,
  TEXT_COLS,
  TEXT_ROWS,
} from "../../../src/runtime/textSurface.ts";
import type { PromptState } from "./usePromptController.ts";

/** Replacing an answer cell also removes its old picture coverage. */
function promptPreview(frame: Frame, prompt: PromptState, answer: string) {
  const start = prompt.col + prompt.prompt.length;
  const end = Math.min(TEXT_COLS, start + prompt.maxLen + 1);
  if (prompt.row < 0 || prompt.row >= TEXT_ROWS || start < 0 || start >= end) return frame;
  const text = frame.text.slice();
  const windowOverlay = frame.windowOverlay?.slice();
  const rowOffset = prompt.row * TEXT_COLS;
  const attr = text[(rowOffset + prompt.col) * 2 + 1] || 0x0f;
  for (let col = start; col < end; col++) {
    const i = col - start;
    const cell = (rowOffset + col) * 2;
    text[cell] =
      i < answer.length ? answer.charCodeAt(i) : i === answer.length ? GLYPH_CURSOR : 0x20;
    text[cell + 1] = attr;
  }
  if (windowOverlay) {
    for (let y = prompt.row * 8; y < (prompt.row + 1) * 8; y++) {
      for (let px = y * FRAME_WIDTH + start * 8; px < y * FRAME_WIDTH + end * 8; px++) {
        if (windowOverlay[px] === OVERLAY_PICTURE) windowOverlay[px] = 0;
      }
    }
  }
  return { text, windowOverlay };
}

export function createPresentation() {
  const testMode = import.meta.env?.MODE === "test";

  const canvasEl = ref<HTMLCanvasElement>();
  const gpuCanvasEl = ref<HTMLCanvasElement>();
  // Empty until a GPU stage exists, so the 2d fallback canvas stays visible when
  // WebGPU/WebGL init fails or has not finished yet.
  const gpuBackend = ref<string>();
  let stage: AgiStage | null = null;
  let crtAmount = 1;
  const lastFrame = shallowRef<Frame | null>(null);
  /** The running profile's colours, font and layout on the running display. */
  let appearance: Appearance = PC_APPEARANCE;
  /**
   * The profile's own look as a ref, for Studio previews that repaint when a
   * lazy platform look arrives. Studio shows the game's colours on every display.
   */
  const look = shallowRef<Appearance>(PC_APPEARANCE);
  /** The PC display the running engine reports on its frames. */
  let display: PcDisplay = "ega";
  let profileFiles: ReadonlyMap<string, Uint8Array> | null = null;
  /** The running game's profile id, null before one loads. */
  const profileId = shallowRef<string | null>(null);
  /** Composed 320x200 RGBA frame shared by the probe canvas and the GPU stage. */
  const composed = new Uint8ClampedArray(FRAME_WIDTH * FRAME_HEIGHT * 4);
  /** Text-only composite feeding the exploded view's front plane. */
  const composedText = new Uint8ClampedArray(FRAME_WIDTH * FRAME_HEIGHT * 4);

  /** AGI Inspector: open state, view mode, and the latest frame for the dock. */
  const debugOpen = ref(false);
  const debugViewMode = ref<DebugViewMode>("visual");
  /** Visual/priority wipe position for the dock's Split mode (0..1 of frame width). */
  const splitAt = ref(0.5);
  const debugFrame = shallowRef<Frame | null>(null);

  let cachedImageData: ImageData | null = null;
  const composedPic = new Uint8ClampedArray(FRAME_WIDTH * FRAME_HEIGHT * 4);
  let pendingPresentationFrame: Frame | null = null;
  let presentationRaf: number | null = null;
  let promptEdit: { prompt: PromptState; answer: string } | null = null;

  /**
   * Present one engine frame: compose picture band + text cells into the
   * 320x200 frame, draw it on the 2D probe canvas (Playwright pixel probe and
   * no-GPU fallback) and upload it to the GPU stage when one exists.
   */
  function renderFrameNow(frame: Frame): void {
    if ((frame.display ?? "ega") !== display) {
      display = frame.display ?? "ega";
      resolveLook();
    }
    const mode = debugViewMode.value;
    // Explode composites normally — its GPU layers sample this texture and mask
    // against the priority buffer. With no stage it falls back to the flat
    // priority view (canvas2d has no layers).
    const compositeMode: ScreenViewMode =
      mode === "explode" ? (stage ? "visual" : "priority") : mode;
    // Explode needs the text surface as its own texture: baked into the frame
    // it would smear across every priority band a dialog happens to cover.
    const exploded = mode === "explode" && stage !== null;
    const { text, windowOverlay } = promptEdit
      ? promptPreview(frame, promptEdit.prompt, promptEdit.answer)
      : frame;
    const look = {
      appearance: shakeAppearance ?? appearance,
      statusBar: frame.statusBar,
      gadgets: frame.gadgets,
      menu: frame.menu,
    };
    compositeFrame(
      {
        visual: frame.visual,
        priority: frame.priority,
        text,
        windowOverlay,
        picRow: frame.picRow,
        celPixels: frame.cel,
        ...look,
      },
      composed,
      compositeMode,
      splitAt.value,
      exploded ? "skip" : "compose",
    );
    if (exploded) {
      compositeFrame(
        {
          visual: frame.visual,
          priority: frame.priority,
          text,
          windowOverlay,
          picRow: frame.picRow,
          ...look,
        },
        composedText,
        "visual",
        0.5,
        "only",
      );
      stage!.setTextLayer(composedText);
      stage!.setPriority(frame.priority, frame.picRow);
      // Exploded band layers sample the picture surface, not the composed
      // frame — otherwise a view would punch a hole in its own wall. They
      // keep the game's colours during an IIgs shake; the debug view needs no
      // flash.
      const picVisual = frame.picVisual ?? frame.visual;
      const picPriority = frame.picPriority ?? frame.priority;
      compositeFrame(
        {
          visual: picVisual,
          priority: picPriority,
          text: frame.text,
          picRow: frame.picRow,
          appearance,
        },
        composedPic,
        "visual",
        0.5,
        "skip",
      );
      stage!.setPictureData(composedPic, picPriority);
      // An absent channel means unknown, not "as last frame": clear the mask
      // so view layers and picking never use stale ownership.
      stage!.setOwnershipData(frame.ownership ?? null);
      // Same contract for the show.obj preview: an absent mask means closed.
      stage!.setPreviewMask(frame.preview ?? null);
    }
    if (!stage || testMode) {
      const ctx = canvasEl.value?.getContext("2d");
      if (ctx) {
        cachedImageData ??= ctx.createImageData(FRAME_WIDTH, FRAME_HEIGHT);
        cachedImageData.data.set(composed);
        ctx.putImageData(cachedImageData, 0, 0);
      }
    }
    if (stage) {
      stage.render(composed, true);
    }
  }

  function present(frame: Frame, immediate = false): void {
    lastFrame.value = frame;
    debugFrame.value = frame;
    if (immediate || typeof requestAnimationFrame === "undefined") {
      if (presentationRaf !== null) {
        cancelAnimationFrame(presentationRaf);
        presentationRaf = null;
      }
      pendingPresentationFrame = null;
      renderFrameNow(frame);
      return;
    }
    pendingPresentationFrame = frame;
    if (presentationRaf === null) {
      presentationRaf = requestAnimationFrame(() => {
        presentationRaf = null;
        const targetFrame = pendingPresentationFrame;
        pendingPresentationFrame = null;
        if (targetFrame) {
          renderFrameNow(targetFrame);
        }
      });
    }
  }

  let shakeAppearance: Appearance | null = null;
  /**
   * The IIgs shake.screen replaces colour table 0 with sixteen 12-bit $0RGB
   * colours each tick (src/runtime/shake.ts); null restores the game's palette.
   */
  function setPaletteOverride(palette: readonly number[] | null): void {
    shakeAppearance =
      palette === null
        ? null
        : {
            ...appearance,
            palette: palette.map((c) => [
              ((c >> 8) & 15) * 17,
              ((c >> 4) & 15) * 17,
              (c & 15) * 17,
            ]),
          };
    repaint();
  }

  /** Re-composite the last frame after a dock view change. */
  function repaint(): void {
    if (lastFrame.value) renderFrameNow(lastFrame.value);
  }

  let profileRequest = 0;
  /**
   * Take the look of the current profile and display as far as it is loaded;
   * when a lazy look arrives, repaint the last frame at once, paused or not.
   * A later profile or display change cancels the earlier request.
   */
  function resolveLook(): void {
    const request = ++profileRequest;
    const id = profileId.value;
    const files = profileFiles;
    const wanted = display;
    appearance = appearanceForProfile(id, files, wanted);
    look.value = appearanceForProfile(id, files);
    void Promise.all([loadAppearance(id, files, wanted), loadAppearance(id, files)])
      .then(([next, own]) => {
        if (request !== profileRequest) return;
        look.value = own;
        if (next === appearance) return;
        appearance = next;
        repaint();
      })
      .catch(() => {
        // A failed chunk keeps the fallback look; the boot itself reports the
        // failure, and the next resolveLook retries the dropped import.
      });
  }

  /**
   * Select this game's look immediately; repaint when a lazy platform look
   * finishes loading. `pcDisplay` is the display the boot asks for, so its look
   * loads with the game; frames then report the display the engine runs.
   */
  function setProfile(
    id: string | null,
    files?: ReadonlyMap<string, Uint8Array> | null,
    pcDisplay: PcDisplay = "ega",
  ): void {
    profileId.value = id;
    profileFiles = files ?? null;
    display = pcDisplay;
    resolveLook();
  }

  /** Echo the answer on the CRT while the engine waits for the prompt. */
  function presentPrompt(prompt: PromptState | null, answer = ""): void {
    if (prompt === null && promptEdit === null) return;
    promptEdit = prompt === null ? null : { prompt, answer };
    repaint();
  }

  function setCrtAmount(amount: number): void {
    crtAmount = amount;
    if (stage) stage.crtAmount = amount;
  }

  let attention = { focused: false, standby: false };
  /** Light the glass while the game has the keyboard; dim it in standby. */
  function setAttention(focused: boolean, standby: boolean): void {
    attention = { focused, standby };
    stage?.setAttention(focused, standby);
  }

  function setExplodedMode(on: boolean): void {
    stage?.setExplodedMode(on);
  }

  /** Exploded-view projection for the inspector overlay (null while flat). */
  function debugProject(band: number, x: number, y: number) {
    return stage?.projectBandPoint(band, x, y) ?? null;
  }
  function debugPick3d(nx: number, ny: number) {
    return stage?.pickAt(nx, ny) ?? null;
  }

  /** Pointer parallax over the exploded priority layers. */
  function onScreenPointerMove(ev: PointerEvent): void {
    if (!stage?.explodedMode) return;
    const el = ev.currentTarget as HTMLElement;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    stage.setPointer(
      ((ev.clientX - r.left) / r.width) * 2 - 1,
      ((ev.clientY - r.top) / r.height) * 2 - 1,
    );
  }

  /** Bumped whenever the stage is released, so a creation still in flight drops its result. */
  let stageGeneration = 0;

  /** Dispose the stage and show the flat canvas until another stage exists. */
  function releaseStage(): void {
    stageGeneration++;
    stage?.dispose();
    stage = null;
    gpuBackend.value = undefined;
  }

  /**
   * Create the GPU stage once the canvas is mounted. Each game screen mounts
   * its own canvas, so the previous screen's stage is released first: a page
   * holds one GPU context however many games the player opens.
   */
  async function initStage(amount: number): Promise<void> {
    crtAmount = amount;
    releaseStage();
    // A still room sends one frame, which can arrive before this screen's
    // canvas mounted. Draw it now, so the flat picture shows the room without
    // a GPU stage and while one starts.
    repaint();
    // Test mode only: Playwright's Chromium and desktop WebKit runs ask for the
    // flat picture unless a test is about the stage itself (e2e/test.ts `gpuStage`).
    if (
      testMode &&
      (globalThis as { __AGI_SKIP_GPU_STAGE__?: boolean }).__AGI_SKIP_GPU_STAGE__ === true
    )
      return;
    const canvas = gpuCanvasEl.value;
    if (!canvas) return;
    const generation = stageGeneration;
    const current = () => generation === stageGeneration && gpuCanvasEl.value === canvas;
    const { AgiStage } = await import("../three/AgiStage.ts");
    if (!current()) return;
    const created = await AgiStage.create(canvas);
    if (!current()) {
      created?.dispose();
      return;
    }
    if (!created) return;
    stage = created;
    // A lost GPU context or device leaves the player the flat picture.
    created.onLost = () => {
      if (stage !== created) return;
      releaseStage();
      if (debugViewMode.value === "explode") debugViewMode.value = "visual";
      repaint();
    };
    gpuBackend.value = created.backend;
    created.crtAmount = crtAmount;
    created.setAttention(attention.focused, attention.standby);
    created.setExplodedMode(debugViewMode.value === "explode");
    if (lastFrame.value) present(lastFrame.value);
  }

  function dispose(): void {
    if (presentationRaf !== null && typeof cancelAnimationFrame !== "undefined") {
      cancelAnimationFrame(presentationRaf);
      presentationRaf = null;
    }
    releaseStage();
  }

  /**
   * The game screen unmounted: its GPU stage goes with it. The picture stays,
   * because the screen remounts for the same game when an opening is refused.
   */
  function closeScreen(): void {
    dispose();
  }

  /**
   * A new engine replaced the game, or the game was left: its picture goes
   * with it, so the next screen shows only frames its own game sends.
   */
  function forgetFrame(): void {
    if (presentationRaf !== null && typeof cancelAnimationFrame !== "undefined")
      cancelAnimationFrame(presentationRaf);
    presentationRaf = null;
    pendingPresentationFrame = null;
    promptEdit = null;
    lastFrame.value = null;
  }

  return {
    get crtAmount(): number {
      return stage?.crtAmount ?? 0;
    },
    get appearance(): Appearance {
      return appearance;
    },
    setPaletteOverride,
    look,
    profileId,
    testMode,
    canvasEl,
    gpuCanvasEl,
    gpuBackend,
    lastFrame,
    debugFrame,
    debugOpen,
    debugViewMode,
    splitAt,
    present,
    repaint,
    setProfile,
    presentPrompt,
    setCrtAmount,
    setAttention,
    setExplodedMode,
    debugProject,
    debugPick3d,
    onScreenPointerMove,
    initStage,
    closeScreen,
    forgetFrame,
    dispose,
  };
}

export type Presentation = ReturnType<typeof createPresentation>;

const presentationKey: InjectionKey<Presentation> = Symbol("agi-presentation");

export function providePresentation(presentation: Presentation): void {
  provide(presentationKey, presentation);
}

/** The presentation when App.vue provides one; Studio harnesses mount without it. */
export function useOptionalPresentation(): Presentation | undefined {
  return inject(presentationKey, undefined);
}

export function usePresentation(): Presentation {
  const presentation = inject(presentationKey);
  if (!presentation) throw new Error("usePresentation: App.vue did not provide presentation");
  return presentation;
}
