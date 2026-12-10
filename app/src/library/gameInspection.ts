import { Engine, type EngineHost } from "../../../src/runtime/engine.ts";
import { openContainer } from "../../../src/container/container.ts";
import { compositeFrame } from "../render/composite.ts";
import { loadAppearance } from "../render/appearance.ts";
import {
  detectProfileDecision,
  type ProfileDetectionKind,
  type ProfileId,
} from "../../../src/runtime/profile.ts";

export interface GameInspection {
  status: "ready" | "needs-input";
  message: string;
  /** The detected profile — what the game runs under without an override. */
  profile: string;
  kind: ProfileDetectionKind;
  build: string | undefined;
  rgba: Uint8ClampedArray<ArrayBuffer>;
  rows: string[];
}

/** The opening inspection input — no authoring, persistence, audio or network capability. */
export interface GameInspectionInput {
  files: Record<string, Uint8Array>;
  words: [string, number][];
  /** Effective room-memory contract; private project context stays in the host. */
  legacyRoomMemory?: boolean | undefined;
  /** The library entry's override; the opening runs under it. */
  profile?: ProfileId | undefined;
}

/** The one-shot inspection command a dedicated engine worker answers. */
export interface PreviewWorkerInbound extends GameInspectionInput {
  type: "inspectGame";
}
export type PreviewWorkerOutbound =
  | { type: "gameInspection"; result: GameInspection }
  | { type: "gameInspectionError"; error: string };

class PreviewInput extends Error {}

/** A disposable interpreter, with no authoring, persistence, audio or network capabilities. */
export async function inspectGame(game: GameInspectionInput): Promise<GameInspection> {
  const stop = (): never => {
    throw new PreviewInput();
  };
  const host: EngineHost = {
    print() {},
    displayAt() {},
    statusLine() {},
    takeInputLine: () => null,
    takeKeys: () => [],
    waitKey: stop,
    promptNumber: stop,
    promptString: stop,
    saveGame: stop,
    restoreGame: stop,
    quit: stop,
    randomByte: () => 123,
  };
  const files = new Map(Object.entries(game.files));
  // Inspection reads game state, so the default EGA display is enough.
  const engine = new Engine(
    openContainer(files, game.profile ? { profile: game.profile } : {}),
    host,
    new Map(game.words),
    {
      instructionBudget: 100_000,
      legacyRoomMemory: game.legacyRoomMemory === true,
      ...(game.profile ? { profile: game.profile } : {}),
    },
  );
  const detected = game.profile ? detectProfileDecision(files).profile : engine.profile;
  let needsInput = false;
  let visible = false;
  try {
    for (let tick = 0; tick < 120; tick++) {
      engine.tick();
      const state = engine.readState();
      visible = state.pictureShown || engine.textCells.some((b, i) => i % 2 === 0 && b > 32);
      // An Amiga/IIgs picture dissolve ends on the clock; the opening is the picture after it.
      if (engine.modalKind && !engine.clockModalOpen) {
        needsInput = true;
        break;
      }
      if (tick >= 3 && visible && !engine.clockModalOpen) break;
      engine.advanceClock(50);
    }
  } catch (error) {
    if (!(error instanceof PreviewInput)) throw error;
    needsInput = true;
  }
  if (!visible) needsInput = true;
  const presentation = engine.getPresentation();
  const rgba = new Uint8ClampedArray(320 * 200 * 4);
  compositeFrame(
    {
      visual: presentation.visual,
      text: presentation.text,
      windowOverlay: presentation.windowOverlay,
      picRow: engine.displayBase,
      appearance: await loadAppearance(engine.profile.id, engine.containerFiles),
      statusBar: presentation.statusBar,
      gadgets: presentation.gadgets,
    },
    rgba,
  );
  return {
    status: needsInput ? "needs-input" : "ready",
    message: needsInput ? "Opening checked. Play to continue." : "Opening checked.",
    profile: detected.id,
    kind: engine.profileKind,
    build: engine.profileBuild ?? undefined,
    rgba,
    rows: Array.from({ length: 25 }, (_, row) => engine.textRow(row)),
  };
}
