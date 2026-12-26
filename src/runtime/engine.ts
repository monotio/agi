/**
 * AGI interpreter core, clean-room from Peter Kelly's agi-re
 * behavioral specification: "Core Runtime State", "Logic Bytecode",
 * "Top-level cycle order".
 *
 * The engine owns game state and executes real logic bytecode. It knows
 * nothing about the DOM, Node, or rendering backends: all observable output
 * and player input flow through the EngineHost port. Headless tests use a
 * scripted host; the browser app uses a worker bridge host.
 *
 * Observable version differences come from the selected interpreter profile
 * (src/runtime/profile.ts): the engine reads profile fields and never compares
 * version strings.
 */

import { parseSentence } from "./parser.ts";
import { roomEntryProblem, type RoomEntryState } from "./roomEntry.ts";
import type { GameContainer } from "../types.ts";
import {
  createPictureSurface,
  SCREEN_HEIGHT,
  SCREEN_WIDTH,
  type PictureSurface,
} from "../types.ts";
import { renderPicture } from "../picture/renderer.ts";
import { SoundPlayback, type SoundOutput } from "../sound/sound.ts";
import { parseLogicResource, type LogicResource } from "../logic/resource.ts";
import { AUTHORED_SCRIPT_BUFFER_PAIRS, authoredScriptFloor } from "./authoredScriptBuffer.ts";
import { decodeInventoryFile } from "./inventoryFile.ts";
import { actionSpec, CONDITION_BY_CODE, GOTO, IF, NOT, OR } from "../logic/opcodes.ts";
import {
  parseView,
  selectViewCel,
  readViewCel,
  celForBlitting,
  captureViewState,
  drawCel,
  restoreViewState,
  type AgiView,
  type PackedViewState,
} from "../view/view.ts";
import { cgaRgbViewPayload, effectivePcDisplay, MONITOR_TYPE, type PcDisplay } from "./display.ts";
import {
  detectProfile,
  detectProfileDecision,
  interpreterTiming,
  type AmigaRegion,
  type AgiProfile,
  type ProfileDetectionKind,
  type ProfileId,
} from "./profile.ts";
import { TraceWindow } from "./trace.ts";
import { footprintAccepted, scanFootprint } from "./controlCheck.ts";
import { priorityForY } from "./priority.ts";
import { InputQueue } from "./inputQueue.ts";
import { AGI_KEY, NAV_KEYS, NAV_KEY_CODES, normalizeKeyWord } from "./keys.ts";
import { fnv1a32 } from "./hash.ts";
import { rngDraw } from "./rng.ts";
import { migrateRecordedReplayState } from "./recordingState.ts";
import { iigsShakeColour, shakePlan, type ShakeFrame } from "./shake.ts";
import {
  applyDissolve,
  dissolveOrder,
  dissolveRun,
  dissolveSteps,
  packDissolveFrame,
  unpackDissolveFrame,
} from "./dissolve.ts";
import {
  REPLAY_STATE_VERSION,
  type JoystickReplayState,
  type EngineReplayState,
  type ParkedContinuation,
  type SerializedSavedRect,
} from "./replayState.ts";
import {
  createSaveDialog,
  stepSaveDialog,
  type SaveDialog,
  type SaveDialogNeed,
  type SaveSlot,
  closeSaveDialogSurface,
  saveDialogPointerKey,
} from "./saveDialog.ts";
import {
  intuitionItemAt,
  intuitionMenuChrome,
  intuitionPulldown,
  intuitionTitleAt,
  intuitionTitles,
  type NativeMenuChrome,
} from "./nativeMenu.ts";
import {
  newScreenObject,
  packObjectState,
  motionParams,
  applyObjectRecord,
  MOTION_NORMAL,
  MOTION_MOVE_OBJ,
  MOTION_FOLLOW,
  MOTION_WANDER,
  MOTION_CLICK_MOVE,
  CYCLE_FORWARD,
  CYCLE_REVERSE,
  CYCLE_END_OF_LOOP,
  CYCLE_REVERSE_LOOP,
  type ScreenObject,
} from "./screenObject.ts";
import {
  decodeHostImage,
  decodeSave,
  encodeHostImage,
  encodeSave,
  newObjectRecord,
  block1CarriesGates,
  block1Layout,
  layoutStringTotal,
  newSaveState,
  resumeOffsetFor,
  signatureBlock,
  type LogicResumeRecord,
  type ReplayPair,
  type SaveObjectRecord,
} from "./persistence.ts";
import {
  OVERLAY_PICTURE,
  TEXT_COLS,
  TEXT_ROWS,
  TextSurface,
  attr,
  captureWindowErased,
  drawWindow,
  packPixelCover,
  placePrintWindow,
  printWindowLayout,
  stampWindow,
  stampWindowOverlayOnly,
  unpackPixelCover,
  windowLines,
  type GadgetFill,
  type GadgetLabel,
  type SavedRect,
  type WindowOverlay,
} from "./textSurface.ts";
import type {
  ExecutionCause,
  ExecutionObservation,
  ExecutionObserver,
  ExecutionPhaseKind,
  ExecutionStopInfo,
  ExecutionWaitKind,
} from "./executionObservation.ts";
import {
  analyzeAuxiliaryChanges,
  analyzeInventoryAppend,
  canonicalizeCandidateFiles,
  diffResources,
  itemRoomAfter,
  renumberedRooms,
  filesIdentical,
  imageLayout,
  inventoryInitials,
  openStagedContainer,
  PreviewBlock,
  PreviewUpdatePlan,
  sameViewStructure,
  stageDictionary,
  validateCandidateResource,
  type IssuedPreviewPlan,
  type PreviewUpdateCandidate,
  type PreviewUpdateResult,
  type PreviewUpdateStatus,
  type StagedPreviewUpdate,
} from "./previewAdmission.ts";
import { analyzePictureComposition, renderComposedPicture } from "./previewPictureComposition.ts";

export class UnimplementedOpcodeError extends Error {
  readonly code: number;
  readonly opcodeName: string;
  readonly logicNum: number;
  readonly position: number;

  constructor(code: number, name: string, logicNum: number, position: number) {
    super(`unimplemented opcode 0x${code.toString(16)} (${name}) at logic ${logicNum}:${position}`);
    this.name = "UnimplementedOpcodeError";
    this.code = code;
    this.opcodeName = name;
    this.logicNum = logicNum;
    this.position = position;
  }
}

/** Host port: everything the engine needs from its environment. */
export interface EngineHost {
  /** Modal message window; returns when acknowledged. */
  print(text: string): void;
  /** Non-modal text at a character position. */
  displayAt(row: number, col: number, text: string): void;
  /** Clear active on-screen text positioned by displayAt. */
  clearText?(): void;
  /** Clear specific rows fromRow to toRow (0x69 clear.lines / 0x9a clear.text.rect). */
  clearLines?(fromRow: number, toRow: number, color?: number): void;
  /** Toggle full text mode (0x6a text.screen / 0x6b graphics). */
  setTextMode?(active: boolean): void;
  /**
   * Block until a key is pressed. Used by have.key busy loops (see condition
   * 0x0d): a host whose keys arrive by message cannot deliver one while the
   * interpreter spins, so it throws HostWait and the key arrives by answer.
   */
  waitKey?(): number;
  /** Status line content (score etc.); empty string hides it. */
  statusLine(text: string): void;
  /**
   * Input phase: a completed input line entered by the player since the last
   * cycle, or null. The engine parses it when parser input is accepted.
   */
  takeInputLine(): string | null;
  /** Raw key events pending since last cycle (low byte values). */
  takeKeys(): number[];
  /** Ordered drain of host queues at an accepted room transition. */
  roomInputBoundary?(): void;
  /**
   * Left-button-down clicks pending since last cycle, as [x, y] in the
   * 320x200 screen's pixels. Profiles without click-to-walk ignore them
   * (docs/fidelity.md "Original click-to-walk").
   */
  takePointerClicks?(): readonly (readonly [number, number])[];
  /**
   * Current joystick/gamepad sample ({ x, y } in any consistent axis scale, or
   * x = 0 / y = 0 / null when no joystick is connected, plus button1/button2).
   */
  sampleJoystick?(): { x: number; y: number; button1?: boolean; button2?: boolean } | null;
  /**
   * Optional host preparation before a room transition changes any state.
   * The host may synchronously supply missing resources. False cancels the
   * transition; ordinary interpreters omit this hook entirely.
   */
  prepareRoom?(room: number, from: number): boolean;

  /** show.obj / show.obj.v: modal view preview; dismissal acks via ackPrint(). */
  showObj?(viewNum: number): void;
  /** show.pri.screen: modal priority-surface view; dismissal acks via ackPrint(). */
  showPriScreen?(): void;
  /** status: modal carried-inventory list; dismissal acks via ackPrint(). */
  statusScreen?(items: { num: number; name: string }[]): void;
  /**
   * get.num: blocking numeric prompt; the engine stores the low 8 bits. The
   * prompt is already drawn on the text surface at (row, col); the accepted
   * text is echoed there by the engine when the call returns.
   */
  promptNumber?(prompt: string, row?: number, col?: number): number;
  /** get.string: blocking text prompt; the engine truncates to maxLen. */
  promptString?(prompt: string, maxLen: number, row?: number, col?: number): string;
  /**
   * save.game: persist the real save-file image (31-byte description header
   * plus the profile's length-prefixed blocks) the engine just encoded.
   */
  saveGame?(bytes: Uint8Array, slot?: number): boolean | void;
  /** Available storage namespace; opts into the engine-owned 12-slot selector. */
  listSaveGames?(): SaveSlot[];
  /** Native text input adapter for the engine-drawn save description editor. */
  promptSaveDescription?:
    ((initial: string, maxLen: number, row: number, col: number) => string | null) | undefined;
  /**
   * restore.game: blocking; returns a save-file image, or null when the
   * player cancelled or no save exists.
   */
  restoreGame?(slot?: number): Uint8Array | null;
  /** log / show.mem: diagnostic text sink (LOGFILE semantics). */
  logText?(text: string): void;
  /** version: interpreter name/version, displayed modally. */
  versionString?(): string;
  /** Notification that a resource started; soundOutput owns its timed output. */
  playSound?(soundNum: number, payload: Uint8Array): void;
  /** Timed sound command; the backend synthesizes output without scheduling completion. */
  soundOutput?(output: SoundOutput): void;
  /** Grouped presentation of one heartbeat, including its final silence writes. */
  soundTickOutput?(outputs: readonly SoundOutput[], complete: boolean): void;
  /** Device selector for a new playback (default1, four channels). */
  soundDevice?(): number;
  /** Optional adapter override for v23 attenuation, read on every sound tick. */
  soundAttenuation?(): number;
  /**
   * The interpreter's RNG (docs/fidelity.md, "Original RNG"): the host's
   * next unsigned byte, 0–255. The host lane owns the 16-bit state — the
   * worker's runs the original `state*31821+1` step and records every
   * zero-state clock reseed onto the history tape so replay reproduces
   * the identical stream. A host that omits it gets the same state
   * machine driven by Math.random.
   */
  randomByte?(): number;
  /** stopSound: silences active audio playback. */
  stopSound?(): void;
  /** The interpreter accepted quit; the host may close its playing session. */
  quit?(): void;
}

/** Script buffer pairs of a game that never calls script.size (docs/fidelity.md F-timing-01). */
const DEFAULT_SCRIPT_BUFFER_PAIRS = 50;

/** Special variables (2.936 roles used by the engine core). */
const V_ROOM = 0;
const V_PREV_ROOM = 1;
const V_EDGE = 2;
const V_SCORE = 3;
const V_OBJ_HIT = 4;
const V_OBJ_EDGE = 5;
const V_EGO_DIR = 6;
/** Free heap in 256-byte pages; the engine has no heap ceiling (docs/fidelity.md, "Free memory in v8"). */
const V_FREE_PAGES = 8;
const AMPLE_FREE_PAGES = 255;
const V_WORDS = 9;
const V_EGO_VIEW = 16;
const V_KEY = 19;
const V_SELECTED_ITEM = 25;

/** Special flags. */
const F_INPUT_READY = 2;
const F_SAID_MATCHED = 4;
const F_NEW_ROOM = 5;
const F_RESTART = 6;
const F_SOUND_ENABLED = 9;
/** Recording gate: the replay sequence appends only while f7 is clear (spec). */
const F_REPLAY_OFF = 7;
const F_RESTORED = 12;
const F_NO_PROMPT_RESTART = 16;

/** Flag 20 gates direction loop selection for >4 loop views in the later v3 profiles. */
const F_DIR_LOOP_GATE = 20;

interface MenuItem {
  text: string;
  id: number;
  enabled: boolean;
}

interface MenuHeading {
  title: string;
  items: MenuItem[];
  enabled: boolean;
  /** Remembered current item for this heading (spec "Menu construction"). */
  current: number;
}

/** Session menu state carried by host checkpoints, separate from AGI save-file bytes. */
export interface EngineMenuState {
  headings: MenuHeading[];
  finalized: boolean;
  heading: number;
  requested: boolean;
}

type SavedWindow = SavedRect & { window?: WindowOverlay | undefined };

/**
 * The Amiga strip while it is open: the title whose pull-down shows, the
 * highlighted item, and whether the host keeps it open without the button
 * (touch and keyboard access; docs/fidelity.md "Original Amiga menu strip
 * and pull-downs").
 */
export interface NativeMenuState {
  heading: number | null;
  item: number | null;
  sticky: boolean;
}

type Modal = { serial: number } & (
  | { kind: "print"; saved: SavedWindow; remainingMs: number | null; pauseClock: boolean }
  | {
      kind: "inventory";
      saved: SavedRect;
      items: { num: number; name: string }[];
      slots: { row: number; col: number }[];
      selected: number;
      interactive: boolean;
    }
  | { kind: "menu"; saved: SavedRect; native?: NativeMenuState }
  | { kind: "showObj"; saved: SavedWindow; view: number }
  | { kind: "showPri" }
  | {
      kind: "shake";
      /** Steps still to show, the current one included. */
      steps: number;
      /** Index of the current step. */
      step: number;
      /** Time into a fixed-length step (PC EGA). */
      elapsedMs: number;
      /** IIgs colour table for the current step. */
      palette: number[] | null;
    }
  | {
      kind: "dissolve";
      /** Time into the dissolve. */
      elapsedMs: number;
      durationMs: number;
      /** Whether picture rows 0 and 1 are left out of the order. */
      skipRows: boolean;
      /** The screen the dissolve started from, 160x168 colours. */
      from: Uint8Array;
      /** Register states finished, as the presentation shows them. */
      steps: number;
    }
);

function serializeSavedRect(saved: SavedWindow, text?: TextSurface): SerializedSavedRect {
  const erased =
    saved.window !== undefined && text !== undefined
      ? captureWindowErased(text, saved.window)
      : saved.window?.erased;
  const window: WindowOverlay | undefined =
    saved.window !== undefined
      ? {
          geometry: saved.window.geometry,
          textTop: saved.window.textTop,
          textLeft: saved.window.textLeft,
          textRows: saved.window.textRows,
          textCols: saved.window.textCols,
          x0: saved.window.x0,
          y0: saved.window.y0,
          x1: saved.window.x1,
          y1: saved.window.y1,
          seq: saved.window.seq,
          ...(erased !== undefined && erased.length > 0 ? { erased: [...erased] } : {}),
          ...(saved.window.gadgets !== undefined
            ? { gadgets: saved.window.gadgets.map((g) => ({ ...g, label: { ...g.label } })) }
            : {}),
        }
      : undefined;
  return {
    written: Array.from(saved.written),
    top: saved.top,
    left: saved.left,
    bottom: saved.bottom,
    right: saved.right,
    cells: Array.from(saved.cells),
    ...(saved.pixelCover ? { pixelCover: packPixelCover(saved.pixelCover) } : {}),
    ...(window !== undefined ? { window } : {}),
  };
}

function deserializeSavedRect(saved: SerializedSavedRect): SavedWindow {
  return {
    written: Uint32Array.from(saved.written),
    top: saved.top,
    left: saved.left,
    bottom: saved.bottom,
    right: saved.right,
    cells: Uint8Array.from(saved.cells),
    ...(saved.pixelCover
      ? { pixelCover: unpackPixelCover(saved.pixelCover, saved.written.length) }
      : {}),
    ...(saved.window !== undefined
      ? {
          window: {
            ...saved.window,
            ...(saved.window.erased !== undefined ? { erased: [...saved.window.erased] } : {}),
          },
        }
      : {}),
  };
}

/** have.key polls per cycle before a keyless host receives a synthesized Enter. */
const HAVE_KEY_POLL_LIMIT = 1000;
/**
 * Backward jumps within one host tick after which a logic pass that has read a
 * clock variable (v11..v14) is parked until the next tick. Observed 3.002.107
 * data (a title screen's key-to-skip path) busy-waits inside one invocation
 * with `if (greaterv(v49, v11)) goto` after zeroing v11, relying on the
 * timer interrupt to advance v11 while bytecode runs. The spec makes timer
 * ticks asynchronous inputs and does not require delivery between individual
 * instructions ("Top-level cycle order"); parking the call stack, exactly as a
 * modal instruction does, lets the host's clock reach such a loop at the host
 * cadence. Ordinary bounded loops stay far below this count in one pass.
 */
const CLOCK_WAIT_JUMPS = 1000;
/**
 * Host time a parked clock busy-wait may accumulate before it is an error.
 * Games wait seconds; a loop that compares a clock variable with itself would
 * otherwise park forever and never reach the instruction budget.
 */
const CLOCK_WAIT_LIMIT_MS = 10 * 60 * 1000;
/**
 * Work one host tick may do before a pass hands the host its turn back and
 * goes on at the next tick (docs/fidelity.md, "A pass that never returns").
 * An instruction or a scanned condition is one unit; a room entry, draw.pic
 * and overlay.pic are PICTURE_WORK each, because their time goes into the
 * screen. Counted, never timed, so a replay pauses at the same instruction.
 *
 * Measured over the walkthroughs, the released recordings and 29 local games:
 * at most 10,763 instructions in one tick, 3 room entries, 12 pictures and 6
 * stacked calls, about 27,000 units together. Two nested counts to 256, about
 * 460,000 units, still finish in one tick.
 */
const PASS_WORK = 1_000_000;
/** Each later tick of a pass that already spent PASS_WORK: about a millisecond. */
const RESUMED_PASS_WORK = 20_000;
const PICTURE_WORK = 2_000;
/** Stacked calls above this only wait, so a LOGIC that calls itself stops growing. */
const CALL_DEPTH_LIMIT = 1_000;
/** Debugger yields of one pass (1,024 steps each) before its clock and sound run on. */
const UNENDING_YIELDS = 60;

/** Detached copies of the engine run without a player, a screen or a speaker. */
const SILENT_HOST: EngineHost = {
  print() {},
  displayAt() {},
  statusLine() {},
  takeInputLine: () => null,
  takeKeys: () => [],
};
/** Pairs the host-only shadow record keeps for autosaves of a blocked script buffer. */
const HOST_REPLAY_LIMIT = 4096;
/** Hash basis for a frame whose logic resource is absent from the container. */
const EMPTY_BYTES = new Uint8Array(0);
/**
 * Polls within one cycle after which have.key is treated as a busy loop and a
 * blocking host wait is used. A script that merely polls once per cycle stays
 * non-blocking, so ordinary graphics-mode play never freezes on a keypress.
 */
const HAVE_KEY_BUSY_POLLS = 16;
/** Inventory interaction flag (spec "Inventory selection"). */
const F_INV_SELECT = 13;
/** Menu request gate flag (spec "Menu interaction"). */
const F_MENU_ENABLED = 14;

/** Internal control-flow signal: new.room unwinds the current invocation. */
class RoomChange {
  readonly room: number;
  /** The boundary of the operation that threw, when an observer armed it. */
  cause?: ExecutionCause;

  constructor(room: number) {
    this.room = room;
  }
}

/**
 * Internal control-flow signal: restore and accepted restart abort the current
 * logic continuation (spec "Restore action outcomes", "Restart"). Unlike
 * RoomChange there is no destination to enter. Successful restore/restart
 * re-enter logic 0 inside the same cycle; quit and refused authoring stop it.
 */
class ContinuationAbort {
  readonly resumeLogic: boolean;
  /** The boundary of the operation that threw, when an observer armed it. */
  cause?: ExecutionCause;

  constructor(resumeLogic = false) {
    this.resumeLogic = resumeLogic;
  }
}

/**
 * Amiga restart/quit confirmations (docs/fidelity.md F-persistence-05): the
 * prompt and the two Intuition gadget labels every Amiga build 2.082..2.333
 * passes to WindowPrint, the accepting gadget first. `gap` is the blank
 * columns between the labels on the engine's gadget line.
 */
const AMIGA_CONFIRM_GADGETS: Record<
  "restart" | "quit",
  { prompt: string; accept: string; cancel: string; gap: number }
> = {
  restart: { prompt: "Restart the game?", accept: "Restart", cancel: "Cancel", gap: 4 },
  quit: { prompt: "Quit the game, or continue?", accept: "Quit", cancel: "Continue", gap: 15 },
};

/**
 * The Amiga confirmation window's text, also the IIgs restart prompt's.
 * WindowPrint adds three rows to the message when it has gadget labels and
 * draws the gadgets in that space; the engine's cell surface carries the
 * labels on the last of those rows, which the 12 px gadget boxes overlap most
 * (F-persistence-05).
 */
function amigaConfirmText(action: "restart" | "quit"): string {
  const g = AMIGA_CONFIRM_GADGETS[action];
  return `${g.prompt}\n\n\n${g.accept}${" ".repeat(g.gap)}${g.cancel}`;
}

/** Gadget height: the 8 px font plus 4 (F-persistence-05). */
const AMIGA_GADGET_HEIGHT = 12;

/** Gadget width: the label in the 8 px font plus 8 (F-persistence-05). */
function amigaGadgetWidth(label: string): number {
  return 8 * label.length + 8;
}

/**
 * The two gadgets of an Amiga confirmation window, from the window frame
 * (F-persistence-05-gadgets): 12 px high with their top 17 px above the
 * frame's bottom edge; the accepting gadget starts 10 px in from the frame's
 * left edge in pen 2, the declining one ends 10 px before its right edge in
 * pen 4. The label cells sit on the window's last text row.
 */
function amigaConfirmGadgets(
  win: WindowOverlay,
  action: "restart" | "quit",
): (GadgetFill & { answer: number })[] {
  const g = AMIGA_CONFIRM_GADGETS[action];
  const y0 = win.y1 - 5 - AMIGA_GADGET_HEIGHT;
  const y1 = y0 + AMIGA_GADGET_HEIGHT - 1;
  const row = win.textTop + win.textRows - 1;
  const labelY = { y0: 8 * row, y1: 8 * row + 7 };
  const acceptX0 = win.x0 + 10;
  const cancelX0 = win.x1 - 10 - amigaGadgetWidth(g.cancel);
  const cancelCol = win.textLeft + g.accept.length + g.gap;
  return [
    {
      x0: acceptX0,
      y0,
      x1: acceptX0 + amigaGadgetWidth(g.accept) - 1,
      y1,
      pen: 2,
      label: { x0: 8 * win.textLeft, x1: 8 * (win.textLeft + g.accept.length) - 1, ...labelY },
      answer: AGI_KEY.ENTER,
    },
    {
      x0: cancelX0,
      y0,
      x1: cancelX0 + amigaGadgetWidth(g.cancel) - 1,
      y1,
      pen: 4,
      label: { x0: 8 * cancelCol, x1: 8 * (cancelCol + g.cancel.length) - 1, ...labelY },
      answer: AGI_KEY.ESCAPE,
    },
  ];
}

/**
 * Internal control-flow signal: the host cannot answer an interaction
 * synchronously (the worker posts a request and its answer arrives as a later
 * message). runLogicStack catches it exactly like
 * a modal instruction — the active logic stack parks in `pendingLogic` and
 * the outstanding interaction parks in `pendingInteraction` — so the host's
 * event loop keeps serving application commands while the game waits. The
 * delivered answer resumes the suspended pass precisely where it stopped.
 */
export class HostWait {}

/**
 * A suspended host interaction awaiting an asynchronous answer. The kind
 * records how the answer is applied; `next` is the PC the suspended action
 * would have returned — the parked frame resumes there once the answer lands
 * (condition-level suspensions have none: their IF re-runs with replayed
 * operands).
 */
export type PendingInteraction =
  | {
      /** have.key suspended mid-condition: `condPc` bounds the replay region. */
      kind: "key";
      condPc: number;
    }
  | {
      /** get.string: the answer stores into a string slot and echoes. */
      kind: "getstring";
      next: number;
      slot: number;
      promptLen: number;
      maxLen: number;
      row: number;
      col: number;
    }
  | {
      /** get.num: the answer's low byte stores into the destination variable. */
      kind: "getnum";
      next: number;
      dest: number;
      promptLen: number;
    }
  | {
      /** save.game/restore.game with the engine selector mid-flight. */
      kind: "saveDialog";
      next: number;
      mode: "save" | "restore";
      dialog: SaveDialog;
    }
  | {
      /** Bare saveGame/restoreGame host call (no engine selector). */
      kind: "saveDirect" | "restore";
      next: number;
    }
  | {
      /** Restart/quit confirmation window awaiting its key. */
      kind: "confirm";
      next: number;
      action: "restart" | "quit";
      /** Serial of the window emitPrint pushed; closed on apply if still open. */
      modalSerial: number;
      /**
       * A v21 timed prompt: Enter or Esc accepts, other keys are dropped, and
       * the window's timeout accepts (F-persistence-prompt-modes).
       */
      timed?: true;
    }
  | {
      /** prepareRoom during newRoom — the room transition continues on apply. */
      kind: "room";
      room: number;
    }
  | {
      /** A failed restore parked behind its error window; the drained modal ends the game. */
      kind: "restoreError";
      error: unknown;
    };

type ClockConditionTerm =
  | { kind: "fixed"; value: boolean | undefined }
  | {
      kind: "clock";
      comparison: number;
      left: number;
      right: number;
      leftClock: number;
      rightClock: number;
      negate: boolean;
    };

interface ClockBranch {
  alternate: number;
  /** Where this pass actually went; the alternative counts as an exit only before rejoining it. */
  taken: number;
  result: boolean;
  clock: number[];
  clauses: ClockConditionTerm[][];
}

/** A session-local pre-execution occurrence, detached from mutable engine frames. */
export interface ExecutionBoundary {
  readonly sequence: number;
  readonly logic: number;
  readonly pc: number;
  readonly kind: "action" | "return" | "goto" | "if" | "predicate";
  /** Actual handler opcode; pc includes a condition's NOT source-map prefix. */
  readonly opcodePc: number;
  readonly frames: readonly {
    readonly invocationId: number;
    readonly logic: number;
    readonly pc: number;
    readonly callsite: number | null;
  }[];
}

/**
 * Which spans share one instruction allowance, selected at construction:
 *
 * - `"host-segment"` (compatibility Play, the default): the allowance renews
 *   at each genuine pass start and at every real host boundary — a suspended
 *   interaction's delivered answer, a drained modal window or a clock
 *   busy-wait's next poll. This is the measured legacy behavior.
 * - `"whole-pass"` (frozen Test): one allowance spans the whole pass,
 *   including every host wait; it renews only at a genuine pass start.
 *
 * Debugger stops and internal cooperative slices are never host boundaries
 * and never renew either policy; arming execution control does not select a
 * policy. The allowance magnitude stays `instructionBudget`.
 */
export type ExecutionBudgetPolicy = "host-segment" | "whole-pass";

interface ConditionCursor {
  pc: number;
  or: boolean;
  satisfied: boolean;
  negate: boolean;
  failed: boolean;
  /**
   * Scan position already billed to this pass — a term that suspended the
   * pass mid-IF keeps its pc across the wait, and resuming must not bill it
   * again. Session-local only; a serialized continuation's fresh cursor
   * re-bills from the replay boundary instead (see conditionReplayUntil).
   */
  chargedPc?: number;
}

/** Cooperative yields carry no AGI event, time advance or host answer. */
class ExecutionYield {}

/** The pass spent this tick's work allowance; it goes on at the next tick. */
class PassPause {}

/**
 * Session-local resumable pass position recorded when a debugger stop lands
 * between phases — the phase still owed work when the stop releases. `logic`
 * resumes the interpreter loop; `room`/`reset` run the transition or re-entry
 * tail first. Never serialized: a parked debugger pass cannot masquerade as a
 * checkpoint.
 */
type CycleCursor =
  | { phase: "input" | "pre-logic" | "logic" | "cycle-tail" | "motion" | "cycle-end" | "reset" }
  | { phase: "room"; room: number };

interface LogicFrame {
  logic: number;
  resource: LogicResource;
  pc: number;
  condition?: ConditionCursor;
  invocationId?: number;
  callsite?: number;
  boundary?: ExecutionBoundary;
  /** Clock conditions evaluated in this invocation and their untaken successors. */
  clockBranches?: Map<number, ClockBranch>;
  clockWrites?: Map<number, number[]>;
  clockWriteGeneration?: number;
  clockBackEdges?: Map<number, number>;
  clockFeasibility?: Map<number, { key: string; result: boolean }>;
}

/**
 * Replay-pair kinds (spec "Resource replay sequence"). Kind 5 opens a
 * four-pair transient-cel packet; every other kind is a single pair.
 */
const REPLAY_LOAD_LOGIC = 0;
const REPLAY_LOAD_VIEW = 1;
const REPLAY_LOAD_PICTURE = 2;
const REPLAY_LOAD_SOUND = 3;
const REPLAY_DRAW_PICTURE = 4;
const REPLAY_ADD_TO_PIC = 5;
const REPLAY_DISCARD_PICTURE = 6;
const REPLAY_DISCARD_VIEW = 7;
const REPLAY_OVERLAY_PICTURE = 8;
/** IIgs discard.sound: the recorder's type 9 (docs/fidelity.md "Apple IIgs sound discard"). */
const REPLAY_DISCARD_SOUND = 9;

export class Engine {
  readonly vars = new Uint8Array(256);
  readonly flags = new Uint8Array(256);
  /** String slots s0.. — six or twelve, per the selected profile. */
  readonly strings: string[];
  /** Selected interpreter profile: the single source of version-variant behavior. */
  readonly profile: AgiProfile;
  private sessionAmigaRegion: AmigaRegion = "ntsc";
  /**
   * The PC display adapter this session runs on, fixed at construction like
   * the hardware (src/runtime/display.ts). EGA unless the profile verifies CGA.
   */
  readonly pcDisplay: PcDisplay;
  /**
   * The original's monitor type: EGA 3, CGA RGB 1, composite 0. ResetAll and
   * the 2.903+ restore tail copy it into v26; toggle.monitor flips it on CGA
   * (docs/fidelity.md "PC fonts and display adapters").
   */
  private monitorType: number;
  /** add.to.pic pixels on the picture surface: CGA shows them with the cel table. */
  private readonly stampMask = new Uint8Array(SCREEN_WIDTH * SCREEN_HEIGHT);

  get amigaRegion(): AmigaRegion {
    return this.sessionAmigaRegion;
  }

  set amigaRegion(region: AmigaRegion) {
    if (region !== "ntsc" && region !== "pal") throw new Error("Amiga region must be ntsc or pal.");
    this.sessionAmigaRegion = this.profile.frameTiming === "amiga-vblank" ? region : "ntsc";
  }

  get timing() {
    return interpreterTiming(this.profile, this.amigaRegion);
  }
  /** How the edition was identified: an interpreter binary, the catalog, or neither. */
  readonly profileKind: ProfileDetectionKind;
  /** The interpreter build the identification named; null when unidentified. */
  readonly profileBuild: string | null;

  /**
   * The exact CONST versionMsg string action 0x8d (version) passes to
   * WindowPrint in the shipped interpreter binary (docs/fidelity.md
   * "Original script capacity and version handlers", F-OPCORE-07).
   */
  defaultVersionBanner(): string {
    const version = (this.profileBuild ?? this.profile.id).replace(/^(amiga|iigs)-/, "");
    return `Adventure Game Interpreter\n      Version ${version}${this.profile.versionEndsLine ? "\n" : ""}`;
  }
  readonly controllers = new Uint8Array(256);
  readonly surface: PictureSurface = createPictureSurface();

  /** Parsed word ids of the current input line (max 10); an unknown token holds group 0. */
  parsedWords: number[] = [];
  /** Normalized token text per parsed slot (incl. the unknown token); %w/word.to.string source. */
  parsedWordTexts: string[] = [];
  /** Raw text of the last parsed input line (host inspection). */
  lastInputLine = "";
  /**
   * Parser count (spec "Parser results"): retained identifiers, or the
   * unknown-token position. Internal state, distinct from v9, and what
   * said() gates on.
   */
  parserCount = 0;
  /** have.key polls without a key inside one cycle (busy-loop bound). */
  private haveKeyPolls = 0;
  /**
   * Clock busy-wait parking state for the current host tick. A clock read is
   * insufficient: its condition's alternative must leave the backward edge's
   * loop, rather than rejoin the same unrelated loop body.
   */
  private backwardJumps = 0;
  private clockReadLogic = -1;
  private clockReadPc = -1;
  private readonly conditionOutcomes = new Map<number, boolean>();
  /** Host milliseconds spent parked in the current clock busy-wait. */
  private clockWaitMs = 0;
  /** Current room number mirrors vars[0]. */
  horizon = 36;
  /** Priority bands are independent of the movement horizon and are not saved. */
  private priorityBase = 48;
  /** True until set.pri.base rebuilds the priority table; selects PriToY's form. */
  private defaultPriTable = true;

  private readonly logics = new Map<number, LogicResource>();
  private readonly pictures = new Set<number>();
  private readonly views = new Map<number, AgiView>();
  /**
   * First-load retention order per resource family (spec "Resource
   * lifecycle"): discarding a retained picture or view also discards every
   * resource loaded later in that same family.
   */
  private readonly pictureOrder: number[] = [];
  private readonly viewOrder: number[] = [];
  private readonly objects: ScreenObject[] = Array.from({ length: 256 }, newScreenObject);
  private readonly keymap = new Map<number, number>();

  private activation: { logic: number; messages: readonly (string | null)[] } | null = null;
  /** Exact call stack parked at a modal instruction, innermost frame last. */
  private pendingLogic: LogicFrame[] | null = null;
  /**
   * The parked pass is a clock busy-wait: its frames carry live clock-wait
   * bookkeeping that does not serialize, so it stays a non-snapshot point.
   */
  private parkedClockWait = false;
  /**
   * The parked pass spent its work allowance (PASS_WORK) without returning.
   * It waits like a clock busy-wait and goes on at the next tick.
   */
  private unendingPass = false;
  private passWork = PASS_WORK;
  private passYields = 0;
  /**
   * The outermost LOGIC that jumped back or changed rooms since a resumed pass
   * began this tick: Infinity until one does, -Infinity while nothing repeats
   * yet, because an ordinary first tick also counts, enters rooms and returns.
   */
  private repeatDepth = -Infinity;
  private repeatLogic = 0;
  /** This tick began the sound now playing, so nothing has waited for it yet. */
  private soundBegan = false;
  /**
   * The suspended host interaction that parked `pendingLogic`, or null. A
   * HostWait parks the bytecode pass here; `deliverHostAnswer` feeds the
   * bridge response back into `applyInteraction` and a later tick resumes
   * the stack exactly where it stopped.
   */
  private pendingInteraction: PendingInteraction | null = null;
  /** A host answer already delivered; the next suspended tick applies it. */
  private pendingAnswer: unknown;
  /**
   * Suspended-IF replay bound: on the resume of a have.key wait, condition
   * PCs below this in the active condition list return their recorded outcome
   * instead of re-evaluating, so the resumed pass sees identical operands.
   */
  private conditionReplayUntil = -1;
  private pictureShown = false;
  /** The host replay can rebuild the surface, including any retained display. */
  private hostScreenRecorded = true;
  /**
   * The Amiga/IIgs show.pic mode flag (`h117+0x12`, IIgs `$1608`): zero at
   * load and after draw.pic, so show.pic dissolves; overlay.pic sets it and
   * show.pic copies at once (docs/fidelity.md "Original picture dissolve").
   */
  private pictureRevealInstant = false;
  /** The screen before this pass's draw.pic, kept for the dissolve to start from. */
  private dissolveFrom: Uint8Array | null = null;
  /** A picture has reached the screen since boot; before that the screen is black. */
  private screenShown = false;
  /** restore.game's dissolve is running; logic 0 re-enters once it ends. */
  private restoreRevealOwed = false;
  private terminated = false;
  private statusEnabled = false;
  /** Cycle-entry status values survive a modal suspension of the logic stack. */
  private cycleStatusScore = 0;
  private cycleStatusSound = 0;
  private statusRefreshRequested = false;
  private inputAccepted = false;
  private scriptCapacity: number;
  /**
   * The host option `adoptDeclaredScriptSize`: replacement engines for the
   * same run carry it (docs/fidelity.md, "Authored script buffer on live
   * edits"). Never set for an original release.
   */
  readonly adoptsDeclaredScriptSize: boolean;
  /** Recorded History segments replay with their writer's rules; live takeover uses 1.2.6. */
  readonly replayBehavior: "1.2.5" | "1.2.6";
  /** Durable legacy project policy, independent of editable boot conventions. */
  readonly legacyRoomMemory: boolean;
  private maximumReplayPairs = 0;
  private menu: MenuHeading[] = [];
  private menuFinalized = false;
  private menuHeading = 0;
  private menuRequested = false;
  // The menu-interaction gate (action 0xb1) is a word that ships 1 in the
  // data image and is never re-initialized — not even by restart, whose
  // ResetAll clears only vars/flags/controllers/object records
  // (docs/fidelity.md "Original input, menu and modal handling", F-IN-04).
  private menuInteractionGate = 1;
  private blockRect: { left: number; top: number; right: number; bottom: number } | null = null;
  private textMode = false;
  private inputPrompt = "";
  /**
   * EraseCur ran for an open confirmation prompt; WriteCur follows when it
   * closes (F-persistence-02). Transient: every path that abandons or
   * replaces the interpreter state clears it.
   */
  private cursorErased = false;
  private textFg = 15;
  private textBg = 0;
  private displayBaseRow = 1;
  private inputRow = 22;
  private statusRow = 0;
  /** Engine-owned text surface (spec "Text geometry and surfaces"). */
  private text: TextSurface;
  private readonly trace = new TraceWindow();
  /**
   * Host-armed structured trace sink. Unlike the authentic on-screen overlay,
   * the listener receives a record per executed instruction without opening
   * the trace window or requiring flag 10.
   */
  private traceListener: ((record: TraceRecord) => void) | null = null;
  /**
   * Host observation of completed room transitions: reported in place from
   * completeNewRoom with the edge code still live. `restarted` marks the
   * first new.room after a restart() reset.
   */
  private roomTransitionListener:
    ((from: number, to: number, edge: number, restarted: boolean) => void) | null = null;
  private restartPending = false;
  private readonly tracedText = new TextSurface();
  /** Live input-line edit buffer and the most recently accepted line (echo.line). */
  private editLine = "";
  private acceptedLine = "";
  /**
   * Open modals, innermost last. Saved text windows replace each other
   * (spec: opening another saved window closes the current one); the
   * non-window modals (show.pri, inventory, menu) stay underneath a print.
   */
  private readonly modals: Modal[] = [];
  /** Instance counter stamped on each pushed modal: identity for story-pause beats. */
  private modalSerialCounter = 0;
  /** f15 output mode keeps a window visible without suspending execution. */
  private persistentWindow: SavedWindow | null = null;
  /** Menu selection carried into the next cycle's input phase as a mapped event. */
  private pendingController: number | null = null;
  /** Tracked key-release gate (action 0xad; spec "Tracked key release"). */
  private keyReleaseGate = 0;
  /**
   * Screen position of the last left click the Amiga 2.31x generation
   * latched — mouse.posn reports this, not a live pointer: the original
   * subscribes to no pointer-move messages (docs/fidelity.md "Original
   * click-to-walk").
   */
  pointerX = 0;
  pointerY = 0;
  /**
   * Click-move target nudge stored by the Amiga 2.31x action
   * adj.ego.move.to.x.y: two zero-extended operand bytes, added to every
   * later click's target and never cleared.
   */
  readonly clickMoveNudge: [number, number] = [0, 0];
  /**
   * Host click-to-walk target `[x, y]` on PC profiles (`clickMove === "none"`),
   * steered in normal player motion without mutating `ego.motionMode`,
   * `ego.paramBank`, `ego.stepSize`, or `directionCoupling`.
   */
  private pcWalkTarget: [number, number] | null = null;
  /** Joystick polling enabled (on at boot on Amiga via InitEvents -> InitJoy; calibrated by init.joy on PC/IIgs). */
  private joyEnabled = false;
  private joyObserved = false;
  /**
   * init.joy found no host sample on PC or IIgs. Browsers reveal a Gamepad
   * only after its first button press, so the first sample brings the stick
   * online at its nominal center (docs/fidelity.md F-IN-17).
   */
  private joyInitPending = false;
  private joyClockMs = 0;
  /** Modal serial of an active init.joy (0x8b) calibration prompt on PC or IIgs. */
  private joyCalibratingModalSerial: number | null = null;
  private joyXMin = -0.5;
  private joyXMax = 0.5;
  private joyYMin = -0.5;
  private joyYMax = 0.5;
  private lastJoyDir = 0;
  private readonly joyButtons: [
    { state: 0 | 1 | 2 | 3; deadline: number },
    { state: 0 | 1 | 2 | 3; deadline: number },
  ] = [
    { state: 0, deadline: 0 },
    { state: 0, deadline: 0 },
  ];
  /** Scratch arrays and cached composition for presentation and ego visibility. */
  private readonly scratchVisual = new Uint8Array(SCREEN_WIDTH * 168);
  private readonly scratchPriority = new Uint8Array(SCREEN_WIDTH * 168);
  private readonly scratchOwnership = new Uint16Array(SCREEN_WIDTH * 168);
  /** Logical pixels the show.obj preview cel wrote this composition. */
  private readonly scratchPreview = new Uint8Array(SCREEN_WIDTH * 168);
  private readonly cachedVisual = new Uint8Array(SCREEN_WIDTH * 168);
  private readonly cachedPriority = new Uint8Array(SCREEN_WIDTH * 168);
  private readonly cachedText = new Uint8Array(TEXT_COLS * TEXT_ROWS * 2);
  private readonly cachedWindowOverlay = new Uint8Array(TEXT_COLS * 8 * TEXT_ROWS * 8);
  private cachedWindowOverlayDirty = false;
  private cachedEgoVisible = false;
  private presentationDirty = true;
  private lastComposedTextDirty = -1;
  private lastComposedModal: Modal | null = null;
  private lastComposedTraceDirty = -1;
  private lastComposedTraceVisible = false;
  /** A gated release enqueued a movement value 0 for the next input phase. */
  private readonly inputQueue: InputQueue;
  /**
   * Saved bytecode resume offsets per logic (set.scan.start/reset.scan.start).
   * They are the source of save block 5 and are re-established by restore.
   */
  private readonly scanStart = new Map<number, number>();
  /**
   * Ordered resource replay sequence (spec "Resource replay sequence"): the
   * two-byte (kind, value) pairs restore replays to rebuild room resource and
   * display state, rather than re-running the room's logic.
   */
  private readonly replay: ReplayPair[] = [];
  /**
   * Every pair the recording gate lets through, including those f7 blocks
   * from the game's own sequence. Host autosaves of a game that blocks its
   * script buffer (the demo pack sets f7 for good) use it so a resume can
   * redraw the room; the game's save.game keeps writing the authentic
   * sequence.
   */
  private readonly hostReplay: ReplayPair[] = [];
  /** The shadow record hit HOST_REPLAY_LIMIT: an autosave could no longer rebuild the room. */
  private hostReplayOverflow = false;
  /** Saved active-pair count of the last push.script (spec "Replay checkpoints"). */
  private replayCheckpoint = 0;
  /** Internal recording gate; cleared around replay and view previews. */
  private replayRecording = true;
  /** Engine timing accumulator serialized as the save's timer tick count. */
  private timerTicks = 0;
  /** 2.001 ticks since the last UpdateClock (DS 0x1228, outside the save block). */
  private booterClockPhase = 0;
  private clockRemainderMs = 0;
  /** Most recently prepared picture number (save block 1). */
  private lastPicture = 0;
  /** Game/save signature area, set by set.game.id (spec "Save names and signatures"). */
  private signature = "";
  /** Last selected/entered save description; set.simple copies at most 31 bytes. */
  private saveDescription = "";
  private saveDialogMode: "save" | "restore" | null = null;
  /** The live selector while one is open, for its gadgets and clicks (synchronous hosts included). */
  private saveDialog: SaveDialog | null = null;
  /**
   * Object-0/global-direction coupling selector (save block 1): player.control
   * couples object 0 to the global direction byte, program.control decouples it.
   */
  private directionCoupling = 1;
  /** Host diagnostic only: monotonic eligible ego movement updates, never saved. */
  private egoMovementUpdates = 0;
  /** Decoded OBJECT metadata: block-3 payload, entry count and block-2 record count. */
  private inventoryMetaCache: {
    payload: Uint8Array;
    entryCount: number;
    objectRecords: number;
  } | null = null;
  /** In 2.001, count configured by action 0x8f (load-module 0x0284). */
  private maxDrawnObjectsCount: number | null = null;
  private readonly sounds = new Map<number, Uint8Array>();
  private soundPlayback: SoundPlayback | null = null;
  private playingSound: number | null = null;
  private soundDoneFlag: number | null = null;
  /** open.dialogue fixed input-width cap (spec: 36 chars), null when derived. */
  private inputWidthCap: number | null = null;
  /** Lazily decoded OBJECT-file inventory names (XOR "Avis Durgan"). */
  private itemNameCache: string[] | null = null;
  /**
   * Fallback RNG state for hosts without a `randomByte` lane — the same
   * 16-bit contract, reseeding from Math.random at zero (the BIOS clock
   * read's untracked stand-in; recorded sessions always run the host lane).
   */
  private rngState = 0;

  /**
   * The installed native image. `readonly` was relaxed for the preview
   * admission transaction, which swaps in a detached, fully staged container
   * — and only that staged container — inside `commitStagedPreview`.
   */
  private container: GameContainer;
  private readonly host: EngineHost;
  /**
   * The WORDS dictionary the parser reads, installed atomically with the
   * matching native candidate by the preview admission transaction.
   */
  private dictionary: ReadonlyMap<string, number> | undefined;
  private readonly instructionBudget: number;
  private remainingInstructions: number;
  /**
   * Allowance renewal policy (see ExecutionBudgetPolicy). Session-local,
   * never serialized, and never changed by installing an execution gate.
   */
  readonly executionBudgetPolicy: ExecutionBudgetPolicy;
  private executionGate: ((boundary: ExecutionBoundary) => boolean) | null = null;
  private executionObserver: ExecutionObserver | null = null;
  /**
   * The single execution-stop latch every stop kind shares: before-instruction
   * gate stops (which also carry `suppress`, the boundary occurrence to skip
   * once on resume), after-operation stops, phase stops and explicit pauses.
   * `stoppedExecution` is gone — all freeze guards consult this latch.
   */
  private stopLatch: { info: ExecutionStopInfo; suppress: number | null } | null = null;
  private stopSequence = 0;
  /**
   * The boundary of the in-flight operation, captured before dispatch when an
   * observer is armed, so a suspension or unwind thrown mid-operation can
   * still report its responsible instruction. Cleared by overwrite only.
   */
  private operationCause: ExecutionBoundary | null = null;
  /**
   * The next owed pass phase while stopped between operations — see
   * CycleCursor. Session-local; never serialized.
   */
  private cycleCursor: CycleCursor | null = null;
  /** Host room entry owes LOGIC 0 without another input phase. */
  private hostRoomEntryPending = false;
  /** A detached copy asked whether a room entry redraws; it never asks again. */
  private entryTrial = false;
  private resumedSequence: number | null = null;
  private executionSequence = 0;
  private invocationSequence = 0;
  private executionSlice = 1024;
  private yieldedExecution = false;
  /**
   * The pass parked because dispatch opened a modal window. The window's own
   * field may already be clear by the next entry (ackPrint ran between
   * polls), so the host-boundary classification keeps this marker — like
   * yieldedExecution, consumed and cleared on entry.
   */
  private parkedModalWait = false;
  private executionFault: unknown = null;
  private failedCommand: { error: unknown; logic: number; pc: number } | null = null;
  /**
   * Passes that ran their post-logic tail — the controlled-cycle completion
   * witness. Session-local and never serialized; it rises only at the end of
   * tickExecution, never at a debugger stop, cooperative yield, host
   * suspension, modal wait or aborted continuation.
   */
  private completedCycles = 0;
  /**
   * Accepted in-place restarts applied to this instance — the run-identity
   * witness a host holding per-run state (the worker's debugger epoch)
   * compares across a tick entry. restart() is the single funnel: the f16
   * bypass and the confirmed prompt both land here, a decline never does.
   * Session-local and never serialized; a fresh engine starts at zero.
   */
  private runResets = 0;
  /**
   * No state restored, no room entered by the host and no cycle begun since
   * construction. Session-local and never serialized.
   */
  private pristine = true;

  constructor(
    container: GameContainer,
    host: EngineHost,
    dictionary?: ReadonlyMap<string, number>,
    options?: {
      restarted?: boolean;
      amigaRegion?: AmigaRegion;
      pcDisplay?: PcDisplay;
      profile?: ProfileId | AgiProfile;
      instructionBudget?: number;
      executionBudgetPolicy?: ExecutionBudgetPolicy;
      /**
       * Host authoring: a live LOGIC 0 commit and a host resume raise the
       * script buffer to what LOGIC 0's script.size declares. A live legacy
       * edit removing the declaration preserves its 200-pair allocation.
       * Authored projects only, never an original release (docs/fidelity.md,
       * "Authored script buffer on live edits").
       */
      adoptDeclaredScriptSize?: boolean;
      replayBehavior?: "1.2.5" | "1.2.6";
      /** Project released cell erasures into History's text digest during scratch playback. */
      trackReleasedTextErasure?: boolean;
      /** Pre-1.2.5 authored allocation, independent of boot code and later declarations. */
      legacyRoomMemory?: boolean;
    },
  ) {
    this.container = container;
    this.host = host;
    this.dictionary = dictionary;
    this.text = new TextSurface(options?.trackReleasedTextErasure);
    this.adoptsDeclaredScriptSize = options?.adoptDeclaredScriptSize === true;
    this.replayBehavior = options?.replayBehavior ?? "1.2.6";
    this.legacyRoomMemory = options?.legacyRoomMemory === true;
    if (
      options?.instructionBudget !== undefined &&
      (!Number.isInteger(options.instructionBudget) || options.instructionBudget < 1)
    )
      throw new Error("instructionBudget must be a positive integer.");
    if (
      options?.executionBudgetPolicy !== undefined &&
      options.executionBudgetPolicy !== "host-segment" &&
      options.executionBudgetPolicy !== "whole-pass"
    )
      throw new Error(
        `executionBudgetPolicy must be "host-segment" or "whole-pass", got ${JSON.stringify(options.executionBudgetPolicy)}.`,
      );
    this.instructionBudget = options?.instructionBudget ?? Infinity;
    this.executionBudgetPolicy = options?.executionBudgetPolicy ?? "host-segment";
    this.remainingInstructions = this.instructionBudget;
    // The interpreter version is not in the resource data: an explicit profile
    // wins, otherwise detection reads the version string from an interpreter
    // binary shipped in the same folder, otherwise the catalog hash pair,
    // otherwise the container shape decides.
    const decision = detectProfileDecision(container.files, options?.profile);
    this.profile = decision.profile;
    this.amigaRegion = options?.amigaRegion ?? "ntsc";
    this.pcDisplay = effectivePcDisplay(this.profile, options?.pcDisplay);
    this.monitorType = MONITOR_TYPE[this.pcDisplay];
    this.profileKind = decision.kind;
    this.profileBuild = decision.build;
    this.inputQueue = new InputQueue(this.profile.keypadWordsNormalized);
    this.scriptCapacity = this.legacyRoomMemory
      ? AUTHORED_SCRIPT_BUFFER_PAIRS
      : DEFAULT_SCRIPT_BUFFER_PAIRS;
    // The table and its reserved records are one contiguous bank; only parse()
    // stops at the slot count (docs/fidelity.md, "Original string slot addressing").
    const bank = block1Layout(this.profile);
    this.strings = Array.from({ length: layoutStringTotal(bank) }, () => "");
    this.applyResetAllDefaults(true);
    // Original game-state startup defaults; hosts may apply sound preference.
    // docs/fidelity.md: Original save and restart audit.
    this.flags[F_SOUND_ENABLED] = 1;
    if (options?.restarted) {
      this.flags[F_RESTART] = 1;
    }
    // Initial object/inventory setup: item locations start where the game's
    // metadata puts them (spec "Objects and objects").
    this.initInventory();
  }

  /**
   * Runtime container patch (the authoring agent's growth primitive), for one
   * or several resources as a single transaction: the container takes every
   * payload or refuses the set, leaving all of them on their old bytes. Each
   * installed resource's cached parse is evicted — a loaded view re-parses in
   * place and its objects re-clamp (see `evictPatched`).
   */
  patchResources(
    resources: readonly {
      kind: "logic" | "picture" | "view" | "sound";
      num: number;
      payload: Uint8Array;
    }[],
  ): void {
    this.assertResourcePatchBoundary();
    this.container.putResources(resources);
    for (const { kind, num } of resources) this.evictPatched(kind, num);
    this.leaveChangedPass(resources);
  }

  private evictPatched(kind: "logic" | "picture" | "view" | "sound", num: number): void {
    if (kind === "logic") this.logics.delete(num);
    else if (kind === "picture") {
      this.pictures.delete(num);
      this.presentationDirty = true;
    } else if (kind === "view") {
      // Objects read parsed views straight from `views` every composite — a
      // loaded view left evicted renders nothing until a load.view. Re-parse
      // it in place and re-clamp its objects' loop/cel to the new geometry,
      // the same bounds set.view enforces.
      if (this.views.delete(num)) {
        // putResource validates size, not structure — a view that no longer
        // parses stays evicted, the same failure an unload produces.
        try {
          const view = this.loadView(num);
          for (const o of this.objects) {
            if (o.view !== num) continue;
            if (o.loop >= view.loops.length) o.loop = 0;
            const loop = view.loops[o.loop];
            if (loop && o.cel >= loop.cels.length) o.cel = 0;
            // Replacing loaded state binds packed orientation anew; size
            // reads themselves stay pure (docs/fidelity.md, F-VIEWS-01).
            if (this.profile.packedViewLoopHeader) selectViewCel(view, o.loop, o.cel);
            this.updateCelSize(o);
          }
        } catch {
          // Corrupt replacement: objects referencing it draw nothing.
        }
      }
      this.presentationDirty = true;
    } else this.sounds.delete(num);
    this.patchGen++;
    this.previewSerial++;
  }

  /** Replace game metadata while preserving the player's existing item locations. */
  patchAuxiliaryFiles(files: {
    words?: Uint8Array;
    objects?: Uint8Array;
    tests?: Uint8Array;
  }): void {
    this.assertResourcePatchBoundary();
    const dictionary = files.words ? stageDictionary(files.words) : null;
    const existingItems = this.inventoryMetadata().entryCount;
    if (files.words && dictionary !== null) {
      this.container.putFile("WORDS.TOK", files.words);
      this.dictionary = dictionary;
    }
    if (files.tests) this.container.putFile("TESTS.JSON", files.tests);
    if (files.objects) {
      this.container.putFile("OBJECT", files.objects);
      this.inventoryMetaCache = null;
      this.itemNameCache = null;
      const meta = this.inventoryMetadata();
      for (let item = existingItems; item < meta.entryCount; item++) {
        this.itemLocations[item] = meta.payload[item * 3 + 2] ?? 0;
      }
    }
    if (files.words || files.objects || files.tests) {
      this.patchGen++;
      this.previewSerial++;
    }
  }

  /**
   * Live container bytes (LOGDIR/PICDIR/VIEWDIR/SNDDIR/VOL.n/WORDS.TOK/OBJECT).
   * A save image is state, not resources: a host that persists a save of an
   * agent-authored game has to persist the patched container beside it, or the
   * restore replays room resources the stored container never received.
   */
  get containerFiles(): ReadonlyMap<string, Uint8Array> {
    return this.container.files;
  }

  /**
   * Counter of container patches applied so far. A host comparing it against
   * the value it last persisted knows whether `containerFiles` changed, which
   * is what makes a periodic snapshot affordable: the bytes travel only when
   * a patch really landed.
   */
  get patchGeneration(): number {
    return this.patchGen;
  }

  // ---------- same-Engine preview admission ----------

  /**
   * Prepare a detached, fully validated whole-image candidate for the
   * Play-preview lane: a complete replacement container image (directory,
   * volumes and WORDS.TOK/OBJECT/TESTS.JSON) plus every decoded consequence
   * it implies. Nothing here mutates live state — the canonical files are
   * copied, opened detached, diffed resource by resource, semantically
   * parsed the way their next live use would parse them, and the picture
   * background is rebuilt on a detached PictureSurface when a changed PIC
   * participates in the current composition.
   *
   * The returned plan is an opaque handle bound to this engine and to the
   * installed-image generation it was prepared against. Candidate problems
   * become a terminal verdict recorded in this engine's private issuer
   * record; they never throw and never write.
   *
   * `refit` keeps the running moment where the plain update asks for a restart:
   * screen objects take a changed cel's new size, items take new names and starting
   * rooms, parts nothing uses may go, and a picture with add.to.pic cels is
   * drawn again from its recorded draws.
   */
  preparePreviewUpdate(
    candidate: PreviewUpdateCandidate,
    options: { readonly refit?: boolean; readonly rooms?: ReadonlyMap<number, number> } = {},
  ): PreviewUpdatePlan {
    const plan = new PreviewUpdatePlan();
    const issued: IssuedPreviewPlan = {
      generation: this.previewSerial,
      consumed: false,
      terminal: null,
      staged: null,
    };
    this.previewPlans.set(plan, issued);
    try {
      issued.staged = this.stagePreviewUpdate(candidate, options.refit === true, options.rooms);
      if (issued.staged === null) {
        issued.terminal = { status: "unchanged", patchGeneration: this.patchGen };
      }
    } catch (error) {
      issued.terminal = {
        status: error instanceof PreviewBlock ? error.status : "refused",
        reason: error instanceof Error ? error.message : String(error),
        patchGeneration: this.patchGen,
      };
    }
    return plan;
  }

  /**
   * Commit a prepared preview plan synchronously into this same Engine.
   * Commit runs only at a naturally completed idle-cycle boundary: no parked
   * pass, cycle cursor, cooperative yield, suspended or queued host answer,
   * modal state, fault, termination, or debug stop/step authority — and no
   * `prepareRoom` park. A busy boundary defers without consuming the plan;
   * the staged candidate may retry at a later boundary. Any installed-image
   * change between prepare and commit makes the plan stale. Terminal
   * verdicts and a successful commit consume the plan exactly once.
   *
   * `admission.sourceAuthorityChanged` covers the one case the native
   * verdict cannot: the caller intends to install new source/binding
   * authority on top of a byte-identical image. Flagged, an "unchanged"
   * verdict is a real authority change and waits for the same idle
   * boundary instead of settling early; an exact no-change still reports
   * unchanged directly, and refused/restartRequired verdicts report
   * honestly regardless. `messageWaiting` also admits a print/key wait: the
   * parked frames keep their old instructions until the pass finishes, and
   * host snapshots wait for that boundary before using the new resources.
   * `anyWindow` admits every other window the player closes in the same way.
   */
  commitPreviewUpdate(
    plan: PreviewUpdatePlan,
    admission?: {
      readonly sourceAuthorityChanged?: boolean;
      readonly messageWaiting?: boolean;
      readonly anyWindow?: boolean;
    },
  ): PreviewUpdateResult {
    return this.commitPreparedPreview(plan, admission, false);
  }

  /** Explicit room-entry admission also accepts a message or have.key wait. */
  prepareRoomReentry(candidate: PreviewUpdateCandidate): PreviewUpdatePlan {
    return this.preparePreviewUpdate(candidate);
  }

  /** Whether this plan goes in where the game stands, now or once it waits for nothing. */
  previewKeepsMoment(plan: PreviewUpdatePlan): boolean {
    const issued = this.previewPlans.get(plan);
    if (!issued || issued.consumed || issued.generation !== this.previewSerial) return false;
    if (!issued.staged) return issued.terminal?.status === "unchanged";
    return this.previewDynamicBlock(issued.staged) === null;
  }

  /** Whether this plan goes in at this moment; a message or a key wait may stand open. */
  previewGoesInNow(plan: PreviewUpdatePlan): boolean {
    return this.updateBoundary(true) && this.previewKeepsMoment(plan);
  }

  /** Whether this plan needs room entry instead of an in-place commit, without consuming it. */
  previewNeedsRoomReentry(plan: PreviewUpdatePlan): boolean {
    const issued = this.previewPlans.get(plan);
    if (!issued || issued.consumed || issued.generation !== this.previewSerial || !issued.staged)
      return false;
    const block = this.previewDynamicBlock(issued.staged);
    return (
      block?.status === "restartRequired" && this.previewDynamicBlock(issued.staged, true) === null
    );
  }

  /** The host seals the previous timeline segment after validation, before the first write. */
  commitRoomReentry(plan: PreviewUpdatePlan, beforeEntry?: () => void): PreviewUpdateResult {
    return this.commitPreparedPreview(plan, undefined, true, beforeEntry);
  }

  private commitPreparedPreview(
    plan: PreviewUpdatePlan,
    admission: Parameters<Engine["commitPreviewUpdate"]>[1],
    roomReentry: boolean,
    beforeEntry?: () => void,
  ): PreviewUpdateResult {
    const result = (status: PreviewUpdateStatus, reason?: string): PreviewUpdateResult => ({
      status,
      ...(reason === undefined ? {} : { reason }),
      patchGeneration: this.patchGen,
    });
    // Issuer membership is the authority: only a handle registered by this
    // engine's own preparePreviewUpdate resolves to a record.
    const issued = this.previewPlans.get(plan);
    if (issued === undefined) {
      return result("refused", "preview plan was not issued by this engine");
    }
    if (issued.consumed) return result("refused", "preview plan is already consumed");
    const settle = (outcome: PreviewUpdateResult): PreviewUpdateResult => {
      issued.consumed = true;
      issued.staged = null;
      issued.terminal = null;
      return outcome;
    };
    const refuseUnbuilt = (): PreviewUpdateResult =>
      settle({
        ...result("refused", "The current room needs a LOGIC to re-enter."),
        unbuiltRoom: this.vars[V_ROOM]!,
      });
    if (this.previewSerial !== issued.generation) {
      return settle(
        result("refused", "preview plan is stale: the installed image changed after preparation"),
      );
    }
    if (issued.terminal !== null) {
      // An "unchanged" verdict is terminal for the container image, but a
      // flagged source-authority install rides on top of it and inherits
      // the same idle boundary — deferred without consuming the plan.
      if (
        issued.terminal.status === "unchanged" &&
        (admission?.sourceAuthorityChanged === true || roomReentry) &&
        !this.updateBoundary(roomReentry || admission?.messageWaiting === true)
      ) {
        return result("deferred");
      }
      if (issued.terminal.status === "unchanged" && roomReentry) {
        if (this.container.getResource("logic", this.vars[V_ROOM]!) === null)
          return refuseUnbuilt();
        beforeEntry?.();
        this.reenterRoom();
        return settle(result("committed"));
      }
      return settle({ ...issued.terminal, patchGeneration: this.patchGen });
    }
    if (
      !this.updateBoundary(roomReentry || admission?.messageWaiting === true) &&
      !(admission?.anyWindow === true && this.roomReentryWaiting(true))
    )
      return result("deferred");
    if (issued.staged === null) {
      return settle(result("refused", "preview plan carries no staged candidate"));
    }
    // A room entry still to run decides what the screen shows: a visual change
    // the screen cannot take now waits for it, and the host retries.
    if (this.hostRoomEntryPending && issued.staged.compositionBlocked !== null)
      return result("deferred");
    const blocked = this.previewDynamicBlock(issued.staged, roomReentry);
    if (blocked !== null)
      return settle({
        ...result(blocked.status, blocked.reason),
        ...(!roomReentry && this.previewDynamicBlock(issued.staged, true) === null
          ? { roomReentry: true as const }
          : {}),
      });
    if (roomReentry) {
      if (issued.staged.container.getResource("logic", this.vars[V_ROOM]!) === null)
        return refuseUnbuilt();
      beforeEntry?.();
    }
    if (!roomReentry && (this.roomReentryWaiting(true) || this.unendingPassWaiting()))
      this.messageUpdatePending = true;
    this.commitStagedPreview(issued.staged);
    this.leaveChangedPass(issued.staged.changed);
    if (roomReentry) this.reenterRoom();
    return settle(result("committed"));
  }

  /**
   * Synchronous preparation+commit for hosts that hold no plan across an
   * await point: the candidate is staged and committed (or refused) inside
   * one call, so the applied image is always the inspected one.
   */
  applyPreviewUpdate(candidate: PreviewUpdateCandidate): PreviewUpdateResult {
    return this.commitPreviewUpdate(this.preparePreviewUpdate(candidate));
  }

  /**
   * Stage the complete candidate detached. Returns null for a byte-identical
   * native image (the "unchanged" outcome); throws PreviewBlock for every
   * refusing verdict so no partially staged work can reach live state.
   */
  private stagePreviewUpdate(
    candidate: PreviewUpdateCandidate,
    refit: boolean,
    rooms?: ReadonlyMap<number, number>,
  ): StagedPreviewUpdate | null {
    if (candidate === null || typeof candidate !== "object" || candidate.files == null) {
      throw new PreviewBlock("refused", "preview candidate carries no file image");
    }
    const canonical = canonicalizeCandidateFiles(candidate.files);
    const installedLayout = imageLayout(this.container.files);
    const layout = imageLayout(canonical);
    if (layout.kind !== installedLayout.kind || layout.prefix !== installedLayout.prefix) {
      throw new PreviewBlock(
        "restartRequired",
        `preview candidate changes the container layout to ${layout.kind} '${layout.prefix}'`,
      );
    }
    if (candidate.profile !== undefined && candidate.profile !== this.profile.id) {
      throw new PreviewBlock(
        "restartRequired",
        `preview candidate targets profile '${candidate.profile}'`,
      );
    }
    if (detectProfile(canonical).id !== detectProfile(this.container.files).id) {
      throw new PreviewBlock(
        "restartRequired",
        "preview candidate files select a different interpreter profile",
      );
    }
    const staged = openStagedContainer(canonical, this.profile);
    if (filesIdentical(canonical, this.container.files)) return null;
    const aux = analyzeAuxiliaryChanges(this.container.files, canonical, layout);
    const { changes, removals } = diffResources(this.container, staged);
    const loaded = {
      logic: this.logics,
      picture: this.pictures,
      view: this.views,
      sound: this.sounds,
    };
    const missed =
      refit && removals.length > 0 && this.redraw(staged) !== null
        ? removals.find(({ kind, num }) => loaded[kind].has(num))
        : removals[0];
    if (missed !== undefined) {
      throw new PreviewBlock(
        "restartRequired",
        `preview candidate removes ${missed.kind} resource ${missed.num}`,
      );
    }
    const logicParses = new Map<number, { resource: LogicResource; codeChanged: boolean }>();
    const viewParses = new Map<number, AgiView>();
    const soundDevice = this.host.soundDevice?.() ?? 1;
    for (const change of changes) {
      const validated = validateCandidateResource(
        change.kind,
        change.num,
        change.newPayload,
        change.oldPayload,
        this.profile,
        soundDevice,
      );
      if (validated.logic !== undefined) logicParses.set(change.num, validated.logic);
      if (validated.view !== undefined) viewParses.set(change.num, validated.view);
    }
    const wordsTok = canonical.get("WORDS.TOK");
    const dictionary =
      aux.changedAux.has("WORDS.TOK") && wordsTok !== undefined ? stageDictionary(wordsTok) : null;
    let inventory: StagedPreviewUpdate["inventory"] = null;
    const objectsFile = canonical.get("OBJECT");
    if (aux.changedAux.has("OBJECT") && objectsFile !== undefined) {
      const meta = this.inventoryMetadata();
      inventory = analyzeInventoryAppend(
        {
          entryCount: meta.entryCount,
          objectRecords: meta.objectRecords,
          names: this.itemNames(),
          initials: inventoryInitials(
            meta.payload,
            meta.entryCount,
            this.profile.inventoryEntryBytes,
          ),
        },
        objectsFile,
        this.profile,
        this.maxDrawnObjectsCount,
        refit,
      );
    }
    const composition = analyzePictureComposition(this.hostReplay, this.hostReplayOverflow);
    const compositionAffected = changes.some(
      (change) => change.kind === "picture" && composition.ops.some((op) => op.num === change.num),
    );
    let surface: PictureSurface | null = null;
    let stampMask: Uint8Array | null = null;
    let compositionBlocked: string | null = null;
    const stampedViewChange = changes.find(
      (change) => change.kind === "view" && composition.stampedViews.includes(change.num),
    );
    if (
      !composition.complete &&
      changes.some((change) => change.kind === "picture" || change.kind === "view")
    ) {
      compositionBlocked =
        "Picture replay evidence is incomplete; restart applies these visual changes.";
    } else if (stampedViewChange !== undefined) {
      compositionBlocked = `view ${stampedViewChange.num} is baked into add.to.pic; restart applies this edit`;
    }
    if (compositionAffected && compositionBlocked === null) {
      if (composition.staticStamps) {
        compositionBlocked =
          "the changed picture is on screen and add.to.pic stamps cannot be rebuilt";
      } else {
        try {
          surface = renderComposedPicture(
            composition.ops,
            (num) => {
              const payload = staged.getResource("picture", num);
              if (payload === null) {
                throw new PreviewBlock(
                  "refused",
                  `picture ${num} needed for the live composition is absent`,
                );
              }
              return payload;
            },
            this.profile,
          );
        } catch (error) {
          if (error instanceof PreviewBlock) throw error;
          throw new PreviewBlock(
            "refused",
            `the picture composition could not be rebuilt: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
    if (refit && compositionBlocked !== null) {
      // The record is trusted for the new files when it makes today's screen from the old ones.
      const shown = this.redraw(this.container);
      const next = this.redraw(staged);
      const same = (a: Uint8Array, b: Uint8Array) => a.every((pixel, i) => pixel === b[i]);
      if (
        shown !== null &&
        next !== null &&
        same(shown.surface.visual, this.surface.visual) &&
        same(shown.surface.priority, this.surface.priority) &&
        same(shown.stampMask, this.stampMask)
      ) {
        ({ surface, stampMask } = next);
        compositionBlocked = null;
      }
    }
    return {
      refit,
      rooms: rooms ?? renumberedRooms(this.container, staged),
      container: staged,
      changed: changes,
      logicParses,
      viewParses,
      dictionary,
      inventory,
      composition,
      compositionAffected,
      surface,
      stampMask,
      compositionBlocked,
      declaredScriptSize:
        this.adoptsDeclaredScriptSize &&
        changes.some((change) => change.kind === "logic" && change.num === 0)
          ? authoredScriptFloor(
              staged.getResource("logic", 0),
              this.profile,
              this.legacyRoomMemory ? AUTHORED_SCRIPT_BUFFER_PAIRS : 0,
            )
          : null,
    };
  }

  /**
   * The strict idle-cycle boundary preview admission requires: stricter than
   * assertExecutionBoundary — no suspended host interaction, no queued
   * answer, no modal or persistent window, no selector or parked-modal wait,
   * no armed step/observer authority, and no `prepareRoom` park (any parked
   * pass defers regardless of its reason).
   */
  private previewBoundaryIdle(): boolean {
    return (
      !this.terminated &&
      this.executionFault === null &&
      this.stopLatch === null &&
      this.cycleCursor === null &&
      !this.yieldedExecution &&
      !this.executionArmed &&
      this.pendingLogic === null &&
      this.pendingInteraction === null &&
      this.pendingAnswer === undefined &&
      !this.parkedModalWait &&
      this.modal === null &&
      this.persistentWindow === null &&
      this.saveDialogMode === null &&
      this.resumedSequence === null
    );
  }

  /** Parked LOGIC frames retain their own parsed instructions until the pass finishes. */
  private messageUpdatePending = false;

  /** A host room change can discard a message or have.key pass after validation. */
  private roomReentryWaiting(anyWindow = false): boolean {
    return (
      !this.terminated &&
      this.executionFault === null &&
      this.stopLatch === null &&
      !this.yieldedExecution &&
      this.pendingLogic !== null &&
      this.pendingAnswer === undefined &&
      this.persistentWindow === null &&
      this.saveDialogMode === null &&
      this.resumedSequence === null &&
      (((anyWindow ? this.modal !== null : this.modal?.kind === "print") &&
        this.pendingInteraction === null) ||
        (this.modal === null && this.pendingInteraction?.kind === "key"))
    );
  }

  /** A pass that never returns reaches no other boundary, so it accepts every Update. */
  private updateBoundary(messageWaiting: boolean): boolean {
    return (
      this.previewBoundaryIdle() ||
      (!this.executionArmed && this.unendingPassWaiting()) ||
      (messageWaiting && this.roomReentryWaiting())
    );
  }

  private unendingPassWaiting(): boolean {
    return (
      this.unendingPass &&
      !this.terminated &&
      this.executionFault === null &&
      this.stopLatch === null &&
      this.pendingLogic !== null &&
      this.pendingInteraction === null &&
      this.modal === null &&
      this.saveDialogMode === null &&
      this.resumedSequence === null
    );
  }

  /**
   * A pass that never returns would keep running the instructions it holds.
   * Once one of its own LOGIC resources changes, the next tick starts a fresh
   * pass instead, in the same room and with the same variables.
   */
  private leaveChangedPass(
    changed: readonly { readonly kind: string; readonly num: number }[],
  ): void {
    const held = new Set(this.pendingLogic?.map((frame) => frame.logic));
    if (
      this.unendingPassWaiting() &&
      changed.some((change) => change.kind === "logic" && held.has(change.num))
    )
      this.leaveUnendingPass();
  }

  private leaveUnendingPass(): void {
    this.pendingLogic = null;
    this.parkedClockWait = false;
    this.unendingPass = false;
    this.conditionReplayUntil = -1;
    this.messageUpdatePending = false;
  }

  /** A detached engine that ran the room's recorded loads, draws and stamps on these files. */
  private redraw(container: GameContainer): Engine | null {
    if (this.hostReplayOverflow) return null;
    const copy = new Engine(container, SILENT_HOST, this.dictionary, {
      profile: this.profile,
      pcDisplay: this.pcDisplay,
      replayBehavior: this.replayBehavior,
      legacyRoomMemory: this.legacyRoomMemory,
    });
    copy.priorityBase = this.priorityBase;
    try {
      copy.replaySequence([], this.hostReplay, true);
      return copy;
    } catch {
      return null;
    }
  }

  /** Screen objects on a VIEW whose loops or cels changed take a cel it has, at its new size. */
  private refitObjects(num: number): void {
    const view = this.views.get(num)!;
    for (const o of this.objects) {
      if (!o.active || o.view !== num) continue;
      [o.loop, o.cel] = fittedCel(view, o);
      const cels = view.loops[o.loop]?.cels.length ?? 0;
      const cel = readViewCel(view, o.loop, o.cel);
      const resized = cel?.width !== o.width || cel.height !== o.height;
      if (this.profile.packedViewLoopHeader) selectViewCel(view, o.loop, o.cel);
      if (!resized && o.loopCount === view.loops.length && o.celCount === cels) continue;
      this.updateCelSize(o, resized);
      // The screen shows the new cel at once, so its next erase restores that rectangle.
      if (o.drawnWidth > 0) this.stampDrawn(o);
    }
  }

  /** Whether entering the room again on the staged files draws its whole picture. */
  private entryRedraws(staged: StagedPreviewUpdate): boolean {
    try {
      // Re-entry abandons the parked pass. Its old instructions and message
      // bytes need no autosave continuation, even after a keep-playing edit
      // made that continuation unsnapshotable. Keep the room's replay witness.
      if (this.hostReplayOverflow) return false;
      const image = encodeHostImage(
        this.serialize(true),
        this.hostReplay,
        undefined,
        null,
        this.amigaRegion,
      );
      const trial = new Engine(this.container, SILENT_HOST, this.dictionary, {
        profile: this.profile,
        amigaRegion: this.amigaRegion,
        pcDisplay: this.pcDisplay,
        adoptDeclaredScriptSize: this.adoptsDeclaredScriptSize,
        replayBehavior: this.replayBehavior,
        legacyRoomMemory: this.legacyRoomMemory,
      });
      // Never call the live prepareRoom hook from a speculative entry: it
      // may start authoring or write resources. An entry that needs a missing
      // room therefore fails this trial and asks for a restart.
      trial.entryTrial = true;
      trial.restoreImage(image);
      const entry = trial.prepareRoomReentry({ files: staged.container.files });
      if (trial.commitRoomReentry(entry).status !== "committed") return false;
      trial.tick();
      return analyzePictureComposition(trial.hostReplay, trial.hostReplayOverflow).complete;
    } catch {
      return false;
    }
  }

  /**
   * Dynamic checks that can only run against live state at commit time: the
   * picture evidence must still match what preparation fingerprinted, a
   * changed LOGIC with real instruction differences must not resume a parked
   * scan.start offset, a changed VIEW must preserve the live loop/cel
   * geometry of every loaded view and bound object, and genuinely new
   * OBJECT slots must not already carry meaningful live locations.
   */
  private previewDynamicBlock(
    staged: StagedPreviewUpdate,
    roomReentry = false,
  ): { readonly status: "refused" | "restartRequired"; readonly reason: string } | null {
    const composition = analyzePictureComposition(this.hostReplay, this.hostReplayOverflow);
    if (composition.fingerprint !== staged.composition.fingerprint) {
      return {
        status: "refused",
        reason: "picture replay evidence moved between preparation and commit",
      };
    }
    if (staged.compositionBlocked !== null && !roomReentry) {
      return { status: "restartRequired", reason: staged.compositionBlocked };
    }
    // Entering the room again shows these visual changes only if its entry
    // draws a whole picture; earlier drawing never proves the next entry's
    // branches, so a detached copy runs that entry on the staged files.
    if (staged.compositionBlocked !== null && !this.entryTrial && !this.entryRedraws(staged)) {
      return {
        status: "restartRequired",
        reason: "Entering the room again does not redraw it; restart applies these visual changes.",
      };
    }
    for (const change of staged.changed) {
      if (change.kind === "logic") {
        const entry = staged.logicParses.get(change.num);
        if (
          entry?.codeChanged === true &&
          (this.scanStart.get(change.num) ?? 0) !== 0 &&
          !(roomReentry && change.num !== 0 && change.num === this.vars[V_ROOM])
        ) {
          return {
            status: "restartRequired",
            reason: `logic ${change.num} holds a nonzero scan.start resume offset`,
          };
        }
      } else if (change.kind === "view" && this.views.has(change.num) && !roomReentry) {
        const stagedView = staged.viewParses.get(change.num);
        const loadedView = this.views.get(change.num);
        if (stagedView === undefined || loadedView === undefined) continue;
        if (!staged.refit && !sameViewStructure(stagedView, loadedView)) {
          return {
            status: "restartRequired",
            reason: `view ${change.num} changes its loop/cel layout while loaded`,
          };
        }
        for (let index = 0; index < this.objects.length; index++) {
          const object = this.objects[index]!;
          // Only animated screen objects hold a live cel binding; unanimated rows
          // carry view 0 by default and re-clamp on their next set.view.
          if (!object.active || object.view !== change.num) continue;
          const cel = readViewCel(stagedView, ...fittedCel(stagedView, object));
          const same = cel?.width === object.width && cel.height === object.height;
          const fits = cel && cel.width <= SCREEN_WIDTH && cel.height <= SCREEN_HEIGHT;
          if (!same && !(staged.refit && fits)) {
            return {
              status: "restartRequired",
              reason: `view ${change.num} changes the live geometry of object ${index}`,
            };
          }
        }
      }
    }
    if (staged.inventory !== null) {
      for (let i = 0; i < staged.inventory.initials.length; i++) {
        if (this.itemLocations[staged.inventory.firstNew + i] !== 0) {
          return {
            status: "restartRequired",
            reason: `new inventory slot ${staged.inventory.firstNew + i} already carries live state`,
          };
        }
      }
    }
    return null;
  }

  /**
   * The transaction's only writes: the staged container becomes installed,
   * decoded caches for already-loaded resources are replaced in place,
   * the staged WORDS dictionary and append-only OBJECT locations land, and
   * the detached background (when rebuilt) is copied onto the live surface.
   * Everything that could throw already ran during staging; this body only
   * assigns and copies.
   */
  private commitStagedPreview(staged: StagedPreviewUpdate): void {
    this.container = staged.container;
    for (const change of staged.changed) {
      if (change.kind === "logic") {
        const parsed = staged.logicParses.get(change.num);
        if (parsed !== undefined && this.logics.has(change.num)) {
          this.logics.set(change.num, parsed.resource);
        }
      } else if (change.kind === "view") {
        const parsed = staged.viewParses.get(change.num);
        if (parsed !== undefined && this.views.has(change.num)) {
          this.views.set(
            change.num,
            this.pcDisplay === "cga-rgb" ? this.parseLoadedView(change.newPayload) : parsed,
          );
          if (staged.refit) this.refitObjects(change.num);
          this.presentationDirty = true;
        }
      } else if (change.kind === "sound") {
        if (this.sounds.has(change.num)) this.sounds.set(change.num, change.newPayload);
      }
      // A picture has no decoded cache: the loaded set stays intact and the
      // next draw.pic/overlay.pic reads the new payload from the container.
    }
    if (staged.dictionary !== null) this.dictionary = staged.dictionary;
    if (staged.inventory !== null) {
      this.inventoryMetaCache = null;
      this.itemNameCache = null;
      for (let i = 0; i < staged.inventory.initials.length; i++) {
        this.itemLocations[staged.inventory.firstNew + i] = staged.inventory.initials[i]!;
      }
    }
    // What lies in a room keeps lying there under the room's new number.
    this.itemLocations.forEach((at, item) => {
      this.itemLocations[item] = itemRoomAfter(at, staged.rooms);
    });
    if (staged.surface !== null) {
      this.surface.visual.set(staged.surface.visual);
      // A recomposed picture carries no add.to.pic stamps (previewPictureComposition.ts).
      if (staged.stampMask !== null) this.stampMask.set(staged.stampMask);
      else this.stampMask.fill(0);
      this.surface.priority.set(staged.surface.priority);
      this.presentationDirty = true;
    }
    // Host authoring, not interpreter behavior: a live LOGIC 0 that declares a
    // bigger script buffer, or removes a legacy project's declaration,
    // raises the capacity word only, never the pair reset script.size
    // performs (docs/fidelity.md, "Authored script buffer on live edits").
    if (staged.declaredScriptSize !== null && staged.declaredScriptSize > this.scriptCapacity)
      this.scriptCapacity = staged.declaredScriptSize;
    this.patchGen++;
    this.previewSerial++;
  }

  /**
   * Host authoring under `adoptDeclaredScriptSize`: raise the capacity word
   * to `authoredScriptFloor` for the installed LOGIC 0 on host resume,
   * never lower it. The boot block already ran before this checkpoint.
   */
  private raiseToAuthoredScriptFloor(): void {
    if (!this.adoptsDeclaredScriptSize) return;
    this.scriptCapacity = Math.max(
      this.scriptCapacity,
      authoredScriptFloor(this.container.getResource("logic", 0), this.profile),
    );
  }

  // ---------- resource access ----------

  private loadLogic(num: number): LogicResource {
    const cached = this.logics.get(num);
    if (cached) return cached;
    const payload = this.container.getResource("logic", num);
    if (!payload) throw new Error(`logic resource ${num} not in container`);
    const parsed = parseLogicResource(payload);
    this.logics.set(num, parsed);
    return parsed;
  }

  // ---------- main cycle ----------

  /** Container patches applied so far; the host's change detector. */
  private patchGen = 0;
  /**
   * Monotonic native-image generation used to bind staged preview plans to
   * the bytes they were prepared against. Unlike `patchGen` it never moves
   * backward (restore paths assign patchGen from recorded state) and it
   * increments on every mutation path that can touch installed files.
   */
  private previewSerial = 0;
  /**
   * Issuer records for prepared preview plans, keyed by the opaque public
   * handle. Membership in this map is the only commit authority: a handle
   * this engine never issued — constructed, cloned, spread, Object.create'd
   * or another engine's — resolves to no record and is refused, and nothing
   * on the handle itself exposes the staged candidate, verdict, generation
   * or consumption kept here.
   */
  private readonly previewPlans = new WeakMap<PreviewUpdatePlan, IssuedPreviewPlan>();

  /**
   * Host acknowledged the open modal (Enter/Esc/click). For a print window
   * this restores the covered cells; for an interactive inventory it is the
   * cancel path (v25 = 0xff); for a menu it closes without selection. A
   * shake or a dissolve ignores the player's keys, so only a host override
   * ends it early.
   */
  ackPrint(): void {
    if (this.stopLatch !== null) return; // input is frozen while stopped
    if (!this.modal) return;
    if (this.modal.serial === this.joyCalibratingModalSerial) {
      this.modalKey(AGI_KEY.ENTER);
      return;
    }
    if (this.modal.kind === "inventory" && this.modal.interactive)
      this.vars[V_SELECTED_ITEM] = 0xff;
    this.closeModal();
  }

  // ---------- text surface (spec "Text geometry and surfaces") ----------

  /** 40x25 cells, [char, attr] pairs; char 0 = transparent (picture shows through). */
  /** The trace overlay shows only while no window or dialog owns the surface. */
  private get traceOverlayVisible(): boolean {
    return (
      this.trace.active &&
      this.modal === null &&
      this.saveDialogMode === null &&
      this.persistentWindow === null
    );
  }

  get textCells(): Uint8Array {
    return this.getPresentation().text;
  }

  private mergeTraceText(pixels?: Uint8Array): Uint8Array {
    const game = this.text.cells;
    // The trace overlay is a host surface and stays on top of everything.
    if (!this.traceOverlayVisible) return game;
    const cells = this.tracedText.cells;
    cells.set(game);
    const overlay = this.trace.surface.cells;
    for (let i = 0; i < cells.length; i += 2) {
      if (overlay[i] !== 0) {
        cells[i] = overlay[i]!;
        cells[i + 1] = overlay[i + 1]!;
        if (pixels) {
          const index = i / 2;
          const x = (index % TEXT_COLS) * 8;
          const y = Math.floor(index / TEXT_COLS) * 8;
          for (let row = y; row < y + 8; row++) {
            const left = row * TEXT_COLS * 8 + x;
            pixels.fill(0, left, left + 8);
          }
        }
      }
    }
    return cells;
  }

  /** Increments on every text-surface mutation. */
  get textDirty(): number {
    return this.text.dirty + this.trace.surface.dirty;
  }

  /** Text row where picture row 0 is presented (configure.screen display base). */
  get displayBase(): number {
    return this.displayBaseRow;
  }

  /** Alternate full-screen text mode (text.screen) active. */
  get textModeActive(): boolean {
    return this.textMode;
  }

  /** Kind of the open modal, or null when the interpreter is running. */
  get modalKind(): Modal["kind"] | "save" | "restore" | null {
    return this.saveDialogMode ?? this.modal?.kind ?? null;
  }

  /** A shake or picture dissolve holds the pass; the clock ends it, not the player. */
  get clockModalOpen(): boolean {
    const kind = this.modal?.kind;
    return kind === "shake" || kind === "dissolve";
  }

  /**
   * Explicit pause and save selectors freeze timer/pacing counters; ordinary
   * modals do not. The 2.001 booter's save selectors leave the pause word
   * alone (docs/fidelity.md "PC booter clock").
   */
  get timerPaused(): boolean {
    const modal = this.modal;
    return (
      (this.saveDialogMode !== null && this.profile.frameTiming !== "booter-int1c") ||
      (modal?.kind === "print" && modal.pauseClock) ||
      // MENUVERIFY sets the freeze flag and the timer returns before the
      // game clock and pacing while it is set (docs/fidelity.md "Original
      // native menu dispatch").
      (modal?.kind === "menu" && modal.native !== undefined)
    );
  }

  /**
   * Timer increments the pacing counter needs before it admits a logic pass:
   * v10 on PC and Amiga, v10 + 1 on the IIgs (`profile.pacingAdmission`).
   */
  get pacingDelay(): number {
    const delay = this.vars[10]!;
    return this.profile.pacingAdmission === "exceeds-v10" ? delay + 1 : delay;
  }

  /** Instance serial of the open modal: rises on every push, so back-to-back windows differ. */
  get modalSerial(): number {
    return this.modal?.serial ?? 0;
  }

  /**
   * A PC mouse click may close only the window visible when the press began, and only one that
   * shows something: a window that asks, such as an Inventory to choose from, stays open.
   */
  get pcDismissibleModalSerial(): number | null {
    const modal = this.modal;
    if (
      this.profile.presentation !== "pc" ||
      this.stopLatch !== null ||
      this.saveDialogMode !== null ||
      this.terminated ||
      this.executionFault !== null ||
      this.pendingInteraction !== null ||
      !modal ||
      !(modal.kind === "inventory"
        ? !modal.interactive
        : ["print", "showObj", "showPri"].includes(modal.kind)) ||
      modal.serial === this.joyCalibratingModalSerial
    )
      return null;
    return modal.serial;
  }

  /** Whether a modal window or persistent window is active. */
  get modalOpen(): boolean {
    return this.modalKind !== null || this.persistentWindow !== null;
  }

  private assertExecutionBoundary(): void {
    if (this.executionFault !== null) throw this.executionFault;
    if (
      this.stopLatch !== null ||
      (this.executionArmed &&
        (this.pendingLogic !== null || this.cycleCursor !== null || this.yieldedExecution))
    )
      throw new Error(
        "Cannot replace or bypass parked execution; finish the cycle or start a new engine.",
      );
  }

  /**
   * Boundary guard for resource/metadata patches. One armed-parked state still
   * admits them: a suspended `prepareRoom` hook whose answer cannot be
   * prepared without the room resources the patch delivers. The parked stack
   * is abandoned by `completeNewRoom` on accept or by the decline abort, so
   * no old PC resumes into replaced bytes. Every other park — latch, cursor,
   * yield, a delivered answer, or any non-room interaction — keeps the
   * unchanged boundary guard.
   */
  private assertResourcePatchBoundary(): void {
    if (
      this.executionFault === null &&
      this.stopLatch === null &&
      this.cycleCursor === null &&
      !this.yieldedExecution &&
      this.pendingInteraction?.kind === "room" &&
      this.pendingAnswer === undefined
    )
      return;
    this.assertExecutionBoundary();
  }

  /** A pass that never returns has no completed cycle: control may still come off it. */
  private assertControlBoundary(removing: boolean): void {
    if (
      (this.pendingLogic !== null && !(removing && this.unendingPassWaiting())) ||
      this.pendingInteraction !== null ||
      this.stopLatch !== null ||
      this.cycleCursor !== null ||
      this.executionFault !== null
    )
      throw new Error("Execution control can change only at a completed cycle boundary.");
  }

  /** Install control only between cycles; callbacks return true to stop before mutation. */
  setExecutionGate(gate: ((boundary: ExecutionBoundary) => boolean) | null): void {
    this.assertControlBoundary(gate === null);
    this.executionGate = gate;
  }

  /**
   * Install the after-operation observer — the same completed-cycle contract
   * as `setExecutionGate`. The callback receives a detached, frozen
   * ExecutionObservation after every actually completed operation or atomic
   * phase; returning true stops before the next one runs. It must be bounded
   * and observational: a throw faults the run rather than dropping the
   * requested stop.
   */
  setExecutionObserver(observer: ExecutionObserver | null): void {
    this.assertControlBoundary(observer === null);
    this.executionObserver = observer;
  }

  /**
   * The stopped pass's resume point, or null for a source-less stop. Kept
   * contract for gate consumers: identical for before-instruction stops. For
   * after-operation stops it reports the *next* boundary to execute — the
   * resume point — never the responsible PC (that lives on
   * `executionStopInfo.cause`).
   */
  get executionStop(): ExecutionBoundary | null {
    return this.stopLatch?.info.location ?? null;
  }

  /**
   * The latched stop record, authoritative for every stop kind: before-gate
   * stops, after-operation stops, phase stops and explicit pauses. `cause`
   * names what completed (or the wait overlaid); `location` is the detached
   * resume point when a logic stack is parked.
   */
  get executionStopInfo(): ExecutionStopInfo | null {
    return this.stopLatch?.info ?? null;
  }

  get executionYieldPending(): boolean {
    return this.yieldedExecution;
  }

  /** Execution control is armed: an installed gate or observer can stop or slice a pass. */
  get executionControlActive(): boolean {
    return this.executionArmed;
  }

  private get executionArmed(): boolean {
    return this.executionGate !== null || this.executionObserver !== null;
  }

  /**
   * Monotonic serial advanced only by a pass that reached its post-logic
   * tail — never by a stop, yield, suspension or abort. A host compares it
   * across a tick entry to learn whether that entry completed a real cycle.
   */
  get completedCycleSerial(): number {
    return this.completedCycles;
  }

  /**
   * True until this instance restores a state, enters a room for the host or
   * begins a cycle: the engine is still its game's cold start, the moment a
   * boot record without an image reproduces.
   */
  get coldStart(): boolean {
    return this.pristine;
  }

  /**
   * Accepted in-place restarts this instance has applied. The same Engine
   * object keeps serving after restart.game — this serial, not the
   * instance, is what names the current run.
   */
  get runResetSerial(): number {
    return this.runResets;
  }

  /**
   * Latch a debugger stop over whatever the engine is doing: an in-flight
   * host interaction keeps its wait kind, an open modal reports "modal", a
   * clock busy-wait "clock", and anything else — idle or a runnable parked
   * pass — reports "idle". No work is synthesized; the cause reports the
   * overlaid wait and `location` keeps the parked stack's resume point.
   * Idempotent while stopped.
   */
  pauseExecution(): void {
    if (this.executionFault !== null) throw this.executionFault;
    if (this.stopLatch !== null) return;
    const interaction = this.pendingInteraction;
    const wait: ExecutionWaitKind =
      interaction !== null
        ? interaction.kind
        : this.modal !== null
          ? "modal"
          : this.parkedClockWait
            ? "clock"
            : "idle";
    const parked = this.pendingLogic;
    let location: ExecutionBoundary | null = null;
    if (parked !== null) {
      location = this.resumeBoundary(parked);
      if (location !== null) parked[parked.length - 1]!.boundary = location;
    }
    this.latchStop({ type: "wait", wait }, location, null);
  }

  /**
   * Resume precisely the reported occurrence once, including a loop at the
   * same PC. For a before-gate stop the exact boundary occurrence is
   * suppressed once so it does not re-hit; after-operation, phase and wait
   * stops resume the parked stack or phase cursor without re-running the
   * completed operation.
   */
  resumeExecution(): void {
    if (this.executionFault !== null) throw this.executionFault;
    const latch = this.stopLatch;
    if (latch === null) throw new Error("Execution is not stopped.");
    this.stopLatch = null;
    if (latch.suppress !== null) this.resumedSequence = latch.suppress;
  }

  /** Latch a stop. `suppress` is the boundary occurrence a resumed gate skips once. */
  private latchStop(
    cause: ExecutionCause,
    location: ExecutionBoundary | null,
    suppress: number | null,
  ): void {
    this.stopLatch = {
      info: Object.freeze({
        stopId: ++this.stopSequence,
        cause: Object.freeze(cause),
        location,
        wait: this.currentWait(),
      }),
      suppress,
    };
  }

  /** The outstanding wait a stop overlays, or null when nothing is in flight. */
  private currentWait(): ExecutionWaitKind | null {
    if (this.pendingInteraction !== null) return this.pendingInteraction.kind;
    if (this.modal !== null) return "modal";
    if (this.parkedClockWait) return "clock";
    return null;
  }

  /**
   * Detached boundary for the operation that will run next on the parked
   * stack — the resume point, separate from the responsible cause boundary.
   * Allocates a sequence like every boundary occurrence; a mid-IF cursor
   * reports the next actually evaluated predicate term (or the enclosing
   * `if` when the list has run out), since structural bytes and
   * short-circuited terms are never encounters.
   */
  private resumeBoundary(frames: LogicFrame[]): ExecutionBoundary | null {
    const frame = frames[frames.length - 1];
    if (frame === undefined) return null;
    const code = frame.resource.code;
    const pc = frame.pc;
    if (frame.condition !== undefined && pc < code.length && code[pc] === IF) {
      // A parked mid-IF resumes inside its condition list: the next gate
      // encounter is the next actually evaluated predicate term — structural
      // bytes and short-circuited terms are not encounters — or the IF's own
      // resolution when the list has run out. Mirrors evalConditionList's
      // byte classification without evaluating anything.
      let cp = frame.condition.pc;
      let or = frame.condition.or;
      let satisfied = frame.condition.satisfied;
      let negate = frame.condition.negate;
      let failed = frame.condition.failed;
      while (cp < code.length) {
        const b = code[cp]!;
        const predicatePc = or && b === NOT ? cp + 1 : cp;
        if (b === IF) return this.captureBoundary(frames, pc, "if");
        if (!failed && b !== OR && (or ? !satisfied : b !== NOT))
          return this.captureBoundary(
            frames,
            or ? cp : negate ? cp - 1 : cp,
            "predicate",
            predicatePc,
          );
        if (failed) {
          cp = b === OR || b === NOT ? cp + 1 : this.skipCondition(code, cp);
          continue;
        }
        if (b === OR) {
          if (or) {
            or = false;
            if (!satisfied) failed = true;
          } else {
            or = true;
            satisfied = false;
          }
          cp++;
          continue;
        }
        if (!or && b === NOT) {
          negate = true;
          cp++;
          continue;
        }
        cp = this.skipCondition(code, predicatePc);
      }
      return this.captureBoundary(frames, pc, "if");
    }
    const kind: ExecutionBoundary["kind"] =
      pc >= code.length
        ? "return"
        : code[pc] === IF
          ? "if"
          : code[pc] === GOTO
            ? "goto"
            : code[pc] === 0
              ? "return"
              : "action";
    return this.captureBoundary(frames, pc, kind);
  }

  /**
   * The pre-dispatch occurrence boundary for the operation about to run, or
   * null when no observer is armed (the unarmed path never allocates one).
   */
  private observationBoundary(
    frames: LogicFrame[],
    pc: number,
    kind: ExecutionBoundary["kind"],
    opcodePc = pc,
  ): ExecutionBoundary | null {
    return this.executionObserver === null
      ? null
      : this.captureBoundary(frames, pc, kind, opcodePc);
  }

  /** One pre-dispatch occurrence snapshot: executing invocation and stack, detached and frozen. */
  private captureBoundary(
    frames: LogicFrame[],
    pc: number,
    kind: ExecutionBoundary["kind"],
    opcodePc = pc,
  ): ExecutionBoundary {
    const frame = frames[frames.length - 1]!;
    return Object.freeze({
      sequence: ++this.executionSequence,
      logic: frame.logic,
      pc,
      kind,
      opcodePc,
      frames: Object.freeze(
        frames.map((active) =>
          Object.freeze({
            invocationId: (active.invocationId ??= ++this.invocationSequence),
            logic: active.logic,
            pc: active === frame ? pc : active.pc,
            callsite: active.callsite ?? null,
          }),
        ),
      ),
    });
  }

  /**
   * Hand one completed operation or phase to the observer. Returns true when
   * the callback requested a stop. A throwing observer faults the run — the
   * stop request can never be silently dropped.
   */
  private emitObservation(
    cause: ExecutionCause,
    outcome: ExecutionObservation["outcome"],
    result?: boolean,
  ): boolean {
    const observer = this.executionObserver;
    if (observer === null) return false;
    const observation: ExecutionObservation = Object.freeze({
      // Emission order, not capture order: an enclosing boundary is
      // allocated before dispatch but reported after the operations it ran.
      sequence: ++this.executionSequence,
      cause: Object.freeze(cause),
      outcome,
      ...(result === undefined ? {} : { result }),
    });
    let stop: boolean | void;
    try {
      stop = observer(observation);
    } catch (error) {
      this.executionFault = error;
      throw error;
    }
    return stop === true;
  }

  /**
   * Report a completed (or suspended/unwound) instruction operation. `boundary`
   * was captured before dispatch, so calls attribute to the caller and returns
   * to the pre-pop callee. A requested stop latches with the post-operation
   * resume point — null after an unwind, whose stack is gone.
   */
  private observeOperation(
    frames: LogicFrame[],
    boundary: ExecutionBoundary | null,
    outcome: ExecutionObservation["outcome"],
    result?: boolean,
  ): boolean {
    if (boundary === null || this.executionObserver === null) return false;
    const cause: ExecutionCause = { type: "instruction", boundary };
    if (!this.emitObservation(cause, outcome, result)) return false;
    const location = outcome === "unwind" ? null : this.resumeBoundary(frames);
    // The parked frame's next gate encounter is exactly this resume point:
    // plant it so the re-encounter reuses the reported occurrence's identity.
    if (location !== null) frames[frames.length - 1]!.boundary = location;
    this.latchStop(cause, location, null);
    return true;
  }

  /**
   * Report a completed atomic phase with no responsible LOGIC instruction.
   * `resume` is the next owed pass phase, parked on the cursor only when the
   * observer actually stops — the tail accounting phase parks nothing.
   */
  private observePhase(phase: ExecutionPhaseKind, resume: CycleCursor | null): boolean {
    if (this.executionObserver === null) return false;
    const cause: ExecutionCause = { type: "phase", phase };
    if (!this.emitObservation(cause, "completed")) return false;
    this.cycleCursor = resume;
    this.latchStop(cause, null, null);
    return true;
  }

  /**
   * Report a delivered host answer's application — the pass's frames stay
   * parked and resume the suspended operation's continuation exactly once.
   */
  private observeHostAnswer(frames: LogicFrame[]): boolean {
    if (this.executionObserver === null) return false;
    const cause: ExecutionCause = { type: "phase", phase: "host-answer" };
    if (!this.emitObservation(cause, "completed")) return false;
    const location = this.resumeBoundary(frames);
    if (location !== null) frames[frames.length - 1]!.boundary = location;
    this.latchStop(cause, location, null);
    this.pendingLogic = frames;
    return true;
  }

  /**
   * Report an operation that threw HostWait: the responsible boundary was
   * captured before dispatch (the suspending action, or the have.key
   * predicate's handler byte), and the pass is parked waiting on the host.
   */
  private observeSuspension(frames: LogicFrame[]): void {
    const boundary = this.operationCause;
    if (boundary === null || this.executionObserver === null) return;
    const cause: ExecutionCause = { type: "instruction", boundary };
    if (this.emitObservation(cause, "awaiting-host")) {
      const location = this.resumeBoundary(frames);
      if (location !== null) frames[frames.length - 1]!.boundary = location;
      this.latchStop(cause, location, null);
    }
  }

  /**
   * Report an operation that abandoned the pass — new.room's unwind or a
   * session abort — and park the owed continuation phase on the cursor when
   * the observer stops. The cause is the pre-dispatch boundary carried on the
   * signal; with no live stack a phase cause reports the transition kind.
   */
  private operationUnwind(
    signal: RoomChange | ContinuationAbort,
    resume: CycleCursor | null,
    fallbackPhase: ExecutionPhaseKind,
  ): boolean {
    if (this.executionObserver === null) return false;
    const cause: ExecutionCause = signal.cause ?? { type: "phase", phase: fallbackPhase };
    if (!this.emitObservation(cause, "unwind")) return false;
    this.cycleCursor = resume;
    this.latchStop(cause, null, null);
    return true;
  }

  /** A message has suspended a cycle, including after its timeout expires. */
  get continuationPending(): boolean {
    return this.pendingLogic !== null;
  }

  /**
   * The LOGIC that keeps a pass from returning, or null while passes end. A
   * wait for a sound counts too: the host decides when to tell the player.
   */
  get repeatingLogic(): number | null {
    return this.unendingPassWaiting() ? this.repeatLogic : null;
  }

  /** The error that ended a LOGIC's pass, with the LOGIC and the byte of the command it met. */
  get logicFault(): Readonly<{ error: unknown; logic: number; pc: number }> | null {
    return this.failedCommand;
  }

  /** A sound plays on, so the pass may be waiting for its flag. */
  get soundContinues(): boolean {
    return this.playingSound !== null && !this.soundBegan;
  }

  /** A suspended interaction awaiting its host answer, or null. */
  get hostInteraction(): PendingInteraction | null {
    return this.pendingInteraction;
  }

  /** A suspended host interaction is parked (its request may be in flight). */
  get hostInteractionPending(): boolean {
    return this.pendingInteraction !== null;
  }

  /**
   * The suspended interaction's host request is still in flight. The
   * restore-error teardown parks without a request — its error window drains
   * through the ordinary modal path instead.
   */
  get awaitingHostAnswer(): boolean {
    return this.pendingInteraction !== null && this.pendingInteraction.kind !== "restoreError";
  }

  /**
   * The parked interaction is waiting for a single key press — a have.key
   * poll, a confirmation window, or the selector's key need. Host requests
   * (prompts, slots, restore, room authoring) report through
   * `awaitingHostAnswer` instead; the restore-error teardown waits on its
   * modal drain and reports neither.
   */
  get awaitingKey(): boolean {
    const p = this.pendingInteraction;
    if (p === null || this.pendingAnswer !== undefined) return false;
    if (p.kind === "key" || p.kind === "confirm") return true;
    return p.kind === "saveDialog" && p.dialog.need?.kind === "key";
  }

  /**
   * The suspended interaction can resume on the next tick: its answer has
   * landed, or it waits on the error window's ordinary modal drain.
   */
  get hostInteractionReady(): boolean {
    return (
      this.pendingInteraction !== null &&
      (this.pendingInteraction.kind === "restoreError" || this.pendingAnswer !== undefined)
    );
  }

  /**
   * Deliver the host's answer to the suspended interaction. Delivery does
   * not run the game — the next tick applies the answer and resumes the
   * parked logic stack.
   */
  deliverHostAnswer(answer: unknown): void {
    if (this.pendingInteraction === null) return;
    this.pendingAnswer = answer;
  }

  /**
   * Abandon the suspended interaction without a host answer. The parked logic
   * stack is dropped with it — the suspended instruction's continuation is
   * meaningless without its answer — so the next tick starts a fresh pass.
   * Surfaces the interaction owned are restored.
   */
  abortInteraction(): void {
    if (this.stopLatch !== null)
      throw new Error("Execution is stopped; resume before abandoning the interaction.");
    const roomWait = this.roomReentryWaiting();
    const pending = this.pendingInteraction;
    this.pendingInteraction = null;
    this.pendingAnswer = undefined;
    this.conditionReplayUntil = -1;
    if (pending?.kind === "saveDialog") {
      closeSaveDialogSurface(pending.dialog);
      this.saveDialogMode = null;
      this.saveDialog = null;
    }
    if (pending?.kind === "confirm") {
      if (this.modal?.serial === pending.modalSerial) this.closeModal();
    }
    if (pending !== null || roomWait) this.pendingLogic = null;
    if (roomWait) {
      while (this.modal !== null) this.closeModal();
      this.cycleCursor = null;
      this.restoreRevealOwed = false;
      this.parkedModalWait = false;
      this.parkedClockWait = false;
    }
    // An abandoned confirmation's erased cursor comes back with the row.
    if (this.cursorErased) {
      this.cursorErased = false;
      this.drawInputRow();
    }
  }

  /**
   * Call a host service that may not be able to answer synchronously. Only a
   * thrown HostWait arms the record — a synchronous answer or a real failure
   * leaves nothing suspended, so a re-entrant `autosaveImage` inside the host's
   * own callback still snapshots. `deliverHostAnswer` feeds the answer back
   * into `applyInteraction`.
   */
  private hostCall<T>(pending: PendingInteraction, call: () => T): T {
    try {
      const result = call();
      if (this.pendingInteraction === pending) this.pendingInteraction = null;
      return result;
    } catch (error) {
      if (error instanceof HostWait) this.pendingInteraction = pending;
      else if (this.pendingInteraction === pending) this.pendingInteraction = null;
      throw error;
    }
  }

  /**
   * Drive the selector machine until it finishes or needs the host. Each
   * need's service call goes through `hostCall`, so a host that cannot answer
   * suspends the bytecode pass at the current need; the delivered answer
   * resumes the drive from exactly that point.
   */
  private driveSaveDialog(
    pending: Extract<PendingInteraction, { kind: "saveDialog" }>,
    answer: unknown,
  ): void {
    for (;;) {
      const step = stepSaveDialog(pending.dialog, answer);
      if (step.done) {
        this.pendingInteraction = null;
        this.saveDialogMode = null;
        this.saveDialog = null;
        this.controllers.fill(0);
        if (pending.mode === "restore" && step.image !== null) this.beginRestore(step.image);
        return;
      }
      answer = this.serveDialogNeed(pending, step.need);
    }
  }

  /** Serve one selector need; returns its answer or suspends via HostWait. */
  private serveDialogNeed(
    pending: Extract<PendingInteraction, { kind: "saveDialog" }>,
    need: SaveDialogNeed,
  ): unknown {
    switch (need.kind) {
      case "key": {
        // Keys that arrived while the selector was suspended answer without
        // another host round trip.
        const queued = this.drainDialogKey();
        if (queued !== undefined) return queued;
        const wait = this.host.waitKey;
        // A synchronous answer crosses the same native GetKey normalization
        // as a queued or delivered answer (F-IN-04).
        if (wait)
          return this.hostCall(pending, () => {
            const answer = wait.call(this.host) ?? AGI_KEY.ESCAPE;
            return normalizeKeyWord(answer, this.profile.presentation);
          });
        return AGI_KEY.ESCAPE;
      }
      case "list": {
        const list = this.host.listSaveGames;
        // Storage errors surface as the selector's own failure screen;
        // HostWait is the suspension signal, not a failure.
        return this.hostCall(pending, () => {
          if (!list) return null;
          try {
            return list.call(this.host) ?? null;
          } catch (error) {
            if (error instanceof HostWait) throw error;
            return null;
          }
        });
      }
      case "describe": {
        const describe = this.host.promptSaveDescription;
        return this.hostCall(pending, () =>
          describe
            ? (describe.call(this.host, need.initial, need.maxLen, need.row, need.col) ?? null)
            : null,
        );
      }
      case "write": {
        this.saveDescription = need.description;
        const save = this.host.saveGame;
        const bytes = this.serialize();
        // void is the host's success reply; undefined can never serve as an
        // answer anyway — it is the suspended machine's "no answer" value.
        return this.hostCall(pending, () => {
          if (!save) return false;
          try {
            return save.call(this.host, bytes, need.slot) !== false;
          } catch (error) {
            if (error instanceof HostWait) throw error;
            return false;
          }
        });
      }
      case "read": {
        const read = this.host.restoreGame;
        return this.hostCall(pending, () => {
          if (!read) return null;
          try {
            return read.call(this.host, need.slot) ?? null;
          } catch (error) {
            if (error instanceof HostWait) throw error;
            return null;
          }
        });
      }
    }
  }

  /**
   * The selector's key read against a host with no blocking wait: a batch of
   * raw keys enqueues with its unread suffix preserved, then the first raw or
   * navigation event answers. Returns undefined when nothing is queued.
   */
  private drainDialogKey(): number | undefined {
    this.queueHostKeys(true);
    for (let event = this.inputQueue.dequeue(); event; event = this.inputQueue.dequeue()) {
      // The selector's wait uses the platform's GetKey normalization (F-IN-04).
      if (event.type === 1) return normalizeKeyWord(event.value, this.profile.presentation);
      if (event.type === 2 && event.value !== 0) {
        const navigationKey = NAV_KEY_CODES[event.value];
        if (navigationKey !== undefined) return navigationKey;
      }
    }
    return undefined;
  }

  /**
   * The selector finished: a restore applies its image through the ordinary
   * restore path; a save already recorded its description at write time.
   */
  private beginRestore(image: Uint8Array): void {
    try {
      this.applyRestore(image, null, true);
    } catch (error) {
      if (error instanceof ContinuationAbort) throw error;
      // Block-read/decode failure is fatal only after its error dialog. The
      // parked interaction waits for the window to drain through the ordinary
      // modal path, then applyInteraction ends the game.
      this.emitPrint("Unable to restore saved game.\nThe save file is invalid.", undefined, true);
      this.pendingInteraction = { kind: "restoreError", error };
    }
  }

  /**
   * Confirmation window's key wait, shared by the dispatch call and the
   * resumed application of a delivered answer: Enter accepts, Escape or a
   * null key declines, anything else keeps waiting.
   */
  private confirmWaitLoop(
    pending: Extract<PendingInteraction, { kind: "confirm" }>,
    first?: number,
  ): void {
    const wait = this.host.waitKey;
    let key = first;
    for (;;) {
      key ??= this.hostCall(pending, () =>
        wait
          ? (wait.call(this.host) ?? AGI_KEY.ESCAPE)
          : (this.host.takeKeys()[0] ?? AGI_KEY.ESCAPE),
      );
      // The host's answer is GetKey's return here: ButtonToChar normalizes
      // the keypad/joystick Enter/Escape words across all twenty builds
      // (docs/fidelity.md "Original input, menu and modal handling", F-IN-04).
      key = normalizeKeyWord(key, this.profile.presentation);
      const byte = key & 0xff;
      // The timed wait ends early on Enter or Esc only, and accepts either way.
      if (pending.timed) {
        if (byte === AGI_KEY.ENTER || byte === AGI_KEY.ESCAPE) {
          this.pendingInteraction = null;
          this.applyConfirm(pending, true);
          return;
        }
      } else if (byte === AGI_KEY.ENTER || byte === AGI_KEY.ESCAPE || key === 0) {
        this.pendingInteraction = null;
        this.applyConfirm(pending, byte === AGI_KEY.ENTER);
        return;
      }
      key = undefined;
    }
  }

  /** Apply a resolved restart/quit confirmation. */
  private applyConfirm(
    pending: Extract<PendingInteraction, { kind: "confirm" }>,
    accepted: boolean,
  ): void {
    // The window closes if it is still open; a key that drained through the
    // modal path while the request was in flight may have closed it already.
    if (this.modal?.serial === pending.modalSerial) this.closeModal();
    // The timed exit zeroes v21 on every build that has it.
    if (pending.timed) this.vars[21] = 0;
    if (!accepted) return;
    this.acceptSessionAction(pending.action);
  }

  /** The accepted restart or quit: restart in place, or end the game. */
  private acceptSessionAction(action: "restart" | "quit"): never {
    if (action === "restart") {
      this.restart();
    } else {
      this.stopSound();
      this.terminated = true;
      this.host.quit?.();
    }
    throw new ContinuationAbort(action === "restart");
  }

  /**
   * Apply the delivered answer to the suspended interaction, then let the
   * parked stack resume. Runs inside `tick`; a case that needs the host again
   * re-suspends through HostWait, and a restore failure re-parks for its
   * error window. `frames` is the parked stack, innermost frame last.
   */
  private applyInteraction(frames: LogicFrame[]): void {
    const pending = this.pendingInteraction;
    if (pending === null) return;
    const answer = this.pendingAnswer;
    this.pendingAnswer = undefined;
    switch (pending.kind) {
      case "key": {
        // Re-run the suspended condition list: PCs below the suspending
        // have.key replay their recorded outcomes; the delivered key itself
        // is enqueued so the resumed poll sees it exactly like a live one.
        this.pendingInteraction = null;
        this.conditionReplayUntil = pending.condPc;
        this.inputQueue.enqueueKey(Number(answer));
        break;
      }
      case "getstring": {
        const value = (typeof answer === "string" ? answer : "").slice(0, pending.maxLen);
        this.setString(pending.slot, value);
        this.text.write(pending.row, pending.col + pending.promptLen, value, this.textAttr());
        this.pendingInteraction = null;
        break;
      }
      case "getnum": {
        const value = Number(answer) & 0xff;
        this.vars[pending.dest] = value;
        this.text.write(this.inputRow, pending.promptLen, String(value), this.textAttr());
        this.drawInputRow();
        this.pendingInteraction = null;
        break;
      }
      case "saveDialog":
        // Delivered selector keys cross the same native GetKey normalization.
        this.driveSaveDialog(
          pending,
          pending.dialog.need?.kind === "key" && typeof answer === "number"
            ? normalizeKeyWord(answer, this.profile.presentation)
            : answer,
        );
        break;
      case "saveDirect":
        this.pendingInteraction = null;
        this.controllers.fill(0);
        break;
      case "restore": {
        this.pendingInteraction = null;
        this.controllers.fill(0);
        if (answer instanceof Uint8Array) this.beginRestore(answer);
        break;
      }
      case "confirm":
        this.confirmWaitLoop(pending, Number(answer));
        break;
      case "room": {
        this.pendingInteraction = null;
        this.completeNewRoom(pending.room, answer !== false);
        break;
      }
      case "restoreError": {
        // The error window drained; the failed restore ends the game.
        this.pendingInteraction = null;
        this.terminated = true;
        throw pending.error;
      }
    }
    // A completed instruction-level interaction advances the parked frame
    // past its action (the suspension left the PC on it). Condition-level
    // suspensions re-run their IF instead; a host-initiated suspension has
    // no parked frame to advance.
    if (this.pendingInteraction === null && "next" in pending && frames.length > 0) {
      frames[frames.length - 1]!.pc = pending.next;
    }
  }

  private get modal(): Modal | null {
    return this.modals[this.modals.length - 1] ?? null;
  }

  /** Close a saved text window on top before opening another one. */
  private closeWindowOnTop(): void {
    const top = this.modal;
    if (top && (top.kind === "print" || top.kind === "showObj")) this.closeModal();
    if (this.persistentWindow) {
      this.text.clearWindowOverlay();
      this.text.restore(this.persistentWindow);
      this.persistentWindow = null;
    }
  }

  /** Current unaccepted input-line text. */
  get inputEdit(): string {
    return this.editLine;
  }

  /** Whether a key taken from the host still waits for an input phase. */
  get rawKeyPending(): boolean {
    return this.inputQueue.holdsRawKey;
  }

  /** Whether the host should offer parser editing rather than raw key input. */
  get inputEnabled(): boolean {
    return this.inputAccepted;
  }

  /** Whether player direction input controls ego, independently of parser editing. */
  get movementControlEnabled(): boolean {
    return this.directionCoupling !== 0;
  }

  /** Due ego movement passes, excluding positioning suppression and zero step size. */
  get movementUpdateCount(): number {
    return this.egoMovementUpdates;
  }

  /** The text row for a text-surface read-back (debug/test helper). */
  /** The written row, trace overlay included, before screen objects hide anything. */
  textRow(row: number, releasedErasure = false): string {
    const trace = this.traceOverlayVisible ? this.trace.surface : undefined;
    return this.text.rowText(row, trace, releasedErasure);
  }

  /**
   * Whether the screen may hold text that releases up to 1.3.4 showed otherwise: they printed
   * the backslash of an escaped character (docs/fidelity.md, F-text-12).
   */
  get showsEscapedText(): boolean {
    return this.text.escaped;
  }

  /**
   * Read the engine as releases up to 1.3.4 showed it while an item window is open: two rows
   * below the picture's top row (docs/fidelity.md, F-VIEWS-13). Their recordings hold that text.
   */
  withReleasedItemWindow<T>(read: () => T): T {
    const modal = this.modal;
    if (modal?.kind !== "showObj") return read();
    const text = this.text;
    this.text = text.withWindowAt(modal.saved, this.displayBaseRow + 2);
    try {
      return read();
    } finally {
      this.text = text;
    }
  }

  /**
   * Replace the live edit buffer (a host that edits input in its own widget
   * mirrors it here so the input row shows what the player typed).
   */
  setEditLine(text: string): void {
    if (this.stopLatch !== null) return; // input is frozen while stopped
    this.editLine = text.slice(0, this.inputCapacity());
    this.drawInputRow();
  }

  /**
   * Tracked key release (spec): when the release gate is nonzero the release
   * enqueues a movement value 0, processed in the next input phase. A host
   * delaying delivery through a modal may supply eligibility captured at release.
   */
  releaseTrackedKey(eligible = this.keyReleaseGate !== 0): void {
    if (this.stopLatch !== null) return; // input is frozen while stopped
    if (eligible) {
      this.queueHostKeys(false);
      this.inputQueue.enqueue({ type: 2, value: 0 });
    }
  }

  /** Key-release event gate (action 0xad / 0xb5); nonzero enqueues release events. */
  get releaseGate(): number {
    return this.keyReleaseGate;
  }

  /** Current game signature set by set.game.id. */
  get gameSignature(): string {
    return this.signature;
  }

  /** Count configured by 2.001 action 0x8f (max.drawn.objects). */
  get maxDrawnObjects(): number | null {
    return this.maxDrawnObjectsCount;
  }

  /** Screen objects, for tests and hosts that inspect object state. */
  get screenObjects(): readonly ScreenObject[] {
    return this.objects;
  }

  /** Read a loaded view resource by number, or null if not loaded. */
  getView(num: number): AgiView | null {
    return this.views.get(num) ?? null;
  }

  /**
   * Writes reach the table and its reserved records; slots past that bank would
   * overwrite unrelated interpreter state in the original and are ignored here
   * (docs/fidelity.md, "Original string slot addressing").
   */
  private setString(slot: number, value: string): void {
    if (slot < this.strings.length) this.strings[slot] = value.slice(0, 39);
  }

  private inputCapacity(): number {
    // Line-editor character-acceptance cap from the binary disassembly
    // (docs/fidelity.md "Original input, menu and modal handling"). Excess keys
    // are silently rejected.
    switch (this.profile.inputLineEditCap) {
      case "early-35":
        // PC 2.001, 2.089 and 2.230 compare editLen against literal 0x23 (35)
        // directly; ResetAll leaves v24 at 0 on these builds (F-Parser-05).
        return 35;
      case "iigs-39":
        return Math.max(0, Math.min(this.vars[24]!, 39 - this.strings[0]!.length));
      case "prompt-40": {
        const base = TEXT_COLS - this.strings[0]!.length - (this.inputPrompt ? 1 : 0);
        return Math.max(0, Math.min(this.vars[24]!, base));
      }
      case "dialogue-36": {
        const base =
          (this.inputWidthCap ?? TEXT_COLS) - this.strings[0]!.length - (this.inputPrompt ? 1 : 0);
        return Math.max(0, Math.min(this.vars[24]!, base));
      }
    }
  }

  private textAttr(): number {
    return attr(this.textFg, this.textBg);
  }

  /** Host sound control refreshes status without overwriting an open modal. */
  setSoundEnabled(enabled: boolean): void {
    if (this.stopLatch !== null) return; // engine state is frozen while stopped
    const value = enabled ? 1 : 0;
    if (this.flags[F_SOUND_ENABLED] === value) return;
    this.flags[F_SOUND_ENABLED] = value;
    this.statusRefreshRequested = true;
    if (this.modalKind === null && this.pendingLogic === null) this.drawStatus();
  }

  /** Status line: score at column 1, sound state at column 30, black on white. */
  private drawStatus(): void {
    if (!this.statusEnabled || this.textMode) return;
    // The Amiga line is the screen title, which the interpreter hands to
    // Intuition and never draws into the play surface; the configured status
    // row is stored and never read (docs/fidelity.md "Amiga screen, font and
    // pointer"). The host reads it from `getPresentation().statusBar`.
    if (this.profile.presentation !== "amiga") {
      const a = attr(0, 15);
      this.text.fill(this.statusRow, 0, this.statusRow, TEXT_COLS - 1, 0x20, a);
      this.text.write(this.statusRow, 1, this.statusText(), a);
      this.text.write(this.statusRow, 30, this.soundText(), a);
    }
    this.statusRefreshRequested = false;
    this.host.statusLine(this.statusText());
  }

  /**
   * "Sound:%s" with space-padded "on " on every profile except 2.089, whose
   * data segment stores unpadded "on\0" (docs/fidelity.md "Original window
   * and status-line text").
   */
  private soundText(): string {
    return this.profile.statusLineFormat !== "early-2.089"
      ? `Sound:${this.flags[F_SOUND_ENABLED] !== 0 ? "on " : "off"}`
      : `Sound:${this.flags[F_SOUND_ENABLED] !== 0 ? "on" : "off"}`;
  }

  /**
   * The Amiga screen title while the status line shows, or null: the status
   * routine formats "Score:%d of %d  " at column 0 and "Sound:%s" at column
   * 26 of a 39-byte title (docs/fidelity.md "Amiga screen, font and
   * pointer").
   */
  statusBarText(): string | null {
    if (this.profile.presentation !== "amiga") return null;
    // Intuition's strip replaces the screen title while a menu is held.
    if (this.modal?.kind === "menu" && this.modal.native) return null;
    if (!this.statusEnabled || this.textMode || this.amigaStatusGated()) return null;
    return (this.statusText().padEnd(26) + this.soundText()).padEnd(39).slice(0, 39);
  }

  /**
   * Amiga 2.176 through 2.333 gate status.line.on/off and status-bar drawing on
   * a positive picture top ($f8a2 != 0); Amiga 2.082 has no picture-top gate.
   */
  private amigaStatusGated(): boolean {
    return this.profile.statusLineGate !== "unconditional" && this.displayBaseRow === 0;
  }

  /**
   * The Amiga status.line.off fills window pixels rows 0..10 with pen 0
   * after hiding the title (h82+0x590..0x5bc). The configured status row
   * is never touched.
   */
  private eraseAmigaTitleArea(): void {
    this.text.fillTitleBar();
  }

  private statusText(): string {
    // Supplemental variable contract: AGI specs §3.3 identifies v7 as maximum score.
    // https://www.agidev.com/articles/agispec/agispecs-3.html
    // docs/fidelity.md "Original window and status-line text".
    switch (this.profile.statusLineFormat) {
      case "booter-2.001":
        return `Score:${this.vars[V_SCORE]}  `;
      case "early-2.089":
        return `Score:${this.vars[V_SCORE]} of ${this.vars[7]}`;
      case "common":
        return `Score:${this.vars[V_SCORE]} of ${this.vars[7]}  `;
    }
  }

  /**
   * Input row, in the profile's `inputLineOrder`: the Amiga ShowInput prints
   * string 0, the typed text and then the cursor byte (docs/fidelity.md
   * "Amiga screen, font and pointer"); the other profiles keep the cursor
   * byte before the typed text (spec "Text geometry").
   */
  private drawInputRow(): void {
    if (this.textMode) return;
    if (!this.inputAccepted) {
      this.text.fill(this.inputRow, 0, this.inputRow, TEXT_COLS - 1, 0, 0);
      return;
    }
    const a = this.textAttr();
    this.text.fill(this.inputRow, 0, this.inputRow, TEXT_COLS - 1, 0x20, a);
    const cursor = this.cursorErased ? "" : this.inputPrompt;
    const line =
      this.profile.inputLineOrder === "prompt-edit-cursor"
        ? this.strings[0] + this.editLine + cursor
        : cursor + this.editLine;
    this.text.write(this.inputRow, 0, line, a);
  }

  private acceptLine(line: string): void {
    this.acceptedLine = line;
    this.editLine = "";
    this.parseInput(line);
    this.drawInputRow();
  }

  /**
   * have.key discards navigation/status events and preserves the unread
   * suffix. It applies no script mapping: a mapped key is raw here.
   */
  /** Apply a native keyboard switch before a host queues or delivers a key (F-IN-16). */
  consumePlatformKey(key: number): boolean {
    if (key !== 0xff00 || this.profile.presentation === "pc") return false;
    this.setSoundEnabled(this.flags[F_SOUND_ENABLED] === 0);
    return true;
  }

  private queueHostKeys(modal: boolean): void {
    for (const key of this.host.takeKeys()) {
      if (this.consumePlatformKey(key)) continue;
      if (key === 0xf500 && !this.profile.keypadStop) continue;
      if (modal) this.inputQueue.enqueueModalKey(key);
      else this.inputQueue.enqueueKey(key);
    }
  }

  private pollRawKey(): number | undefined {
    for (let event = this.inputQueue.dequeue(); event; event = this.inputQueue.dequeue()) {
      // GetKey normalizes the keypad/joystick button words across all twenty
      // builds via ButtonToChar (docs/fidelity.md "Original input, menu and
      // modal handling", F-IN-04).
      if (event.type === 1) return normalizeKeyWord(event.value, this.profile.presentation);
    }
    return undefined;
  }

  /** Raw key in the ordinary (non-modal) input phase. */
  private handleKey(key: number): void {
    if (key === 0x4600) {
      if (this.trace.active || this.flags[10] !== 0) this.trace.setActive(!this.trace.active);
      return;
    }
    // On Apple IIgs 1.014 (seg2+0x1638..0x165e), GetUserInput rewrites unmapped
    // type-1 words 0x0101 and 0x0201 to 0x000d (CR) before storing v19
    // and calling EditLine. Native sound switches are consumed before PostEvent.
    if (this.profile.presentation === "iigs") {
      if (key === 0x0101 || key === 0x0201) {
        key = AGI_KEY.ENTER;
      }
    }
    const byte = key & 0xff;
    // v19 receives the low byte of every type-1 event FIRST — before the
    // input-acceptance gate and before the line editor consumes Enter,
    // Backspace or printable bytes (docs/fidelity.md "Original input, menu and
    // modal handling").
    this.vars[V_KEY] = byte;
    if (this.inputAccepted && !this.textMode) {
      if (byte === AGI_KEY.ENTER && this.editLine.length > 0) {
        this.acceptLine(this.editLine);
        return;
      }
      if (byte === AGI_KEY.BACKSPACE) {
        this.editLine = this.editLine.slice(0, -1);
        this.drawInputRow();
        return;
      }
      if (byte >= 0x20 && byte <= 0x7e && this.editLine.length < this.inputCapacity()) {
        this.editLine += String.fromCharCode(byte);
        this.drawInputRow();
        return;
      }
    }
  }

  // ---------- modal windows ----------

  /** Key delivered while a modal is open (Enter/Esc/navigation per spec). */
  modalKey(key: number): void {
    if (this.stopLatch !== null) return; // input is frozen while stopped
    if (key === 0x4600) {
      this.handleKey(key);
      return;
    }
    const m = this.modal;
    if (!m) return;
    const rawKey = key & 0xffff;
    key = normalizeKeyWord(rawKey, this.profile.presentation);
    if (m.kind === "print" && m.serial === this.joyCalibratingModalSerial) {
      this.resolveJoyCalibrationModal(rawKey, key & 0xff);
      return;
    }
    const nav = NAV_KEYS[key];
    if (nav !== undefined) {
      this.modalNavigate(nav);
      return;
    }
    const byte = key & 0xff;
    switch (m.kind) {
      case "print":
      case "showObj":
      case "showPri":
        // ChkAcAb accepts CR (1) or ESC (0) only; every other key keeps
        // waiting — Space is not an acknowledgement key (docs/fidelity.md
        // "Original input, menu and modal handling").
        if (byte === AGI_KEY.ENTER || byte === AGI_KEY.ESCAPE) this.closeModal();
        return;
      case "inventory":
        if (!m.interactive) {
          // The acknowledgement-only list ends on a bare WaitEvent: ANY event
          // dismisses it, including zero-low-byte extended words
          // (docs/fidelity.md "Original input, menu and modal handling").
          this.closeModal();
          return;
        }
        if (byte === AGI_KEY.ENTER) {
          this.vars[V_SELECTED_ITEM] = m.items[m.selected]?.num ?? 0xff;
          this.closeModal();
        } else if (byte === AGI_KEY.ESCAPE) {
          this.vars[V_SELECTED_ITEM] = 0xff;
          this.closeModal();
        }
        return;
      case "menu":
        if (m.native) {
          if (byte === AGI_KEY.ENTER) this.nativeMenuSelect(m.native);
          else if (byte === AGI_KEY.ESCAPE) this.closeModal();
          return;
        }
        if (byte === AGI_KEY.ENTER) {
          const heading = this.menu[this.menuHeading]!;
          const item = heading.items[heading.current];
          if (item && item.enabled) {
            this.pendingController = item.id;
            this.closeModal();
          }
        } else if (byte === AGI_KEY.ESCAPE) {
          this.closeModal();
        }
        return;
    }
  }

  /** Type-2 navigation value (1..8) delivered while a modal is open. */
  modalNavigate(value: number): void {
    if (this.stopLatch !== null) return; // input is frozen while stopped
    const m = this.modal;
    if (!m) return;
    // A shake or dissolve reads no input: the press waits in the queue for the next pass.
    if (m.kind === "shake" || m.kind === "dissolve") {
      const word = NAV_KEY_CODES[value];
      if (word !== undefined) this.inputQueue.enqueueKey(word);
      return;
    }
    // The non-interactive inventory's bare WaitEvent ends on ANY event,
    // navigation included (docs/fidelity.md "Original input, menu and modal
    // handling", F-IN-01).
    if (m.kind === "inventory" && !m.interactive) {
      this.closeModal();
      return;
    }
    if (m.kind === "inventory" && m.interactive && m.items.length > 0) {
      const n = m.items.length;
      if (value === 1 || value === 7) m.selected = (m.selected - 1 + n) % n;
      else if (value === 5 || value === 3) m.selected = (m.selected + 1) % n;
      else if (value === 2 || value === 8) m.selected = 0;
      else if (value === 4 || value === 6) m.selected = n - 1;
      this.drawInventory(m);
      return;
    }
    if (m.kind === "menu") {
      if (m.native) this.nativeMenuNavigate(m.native, value);
      else this.menuNavigate(value);
    }
  }

  private closeModal(): void {
    const m = this.modals.pop();
    if (!m) return;
    if (m.serial === this.joyCalibratingModalSerial) this.joyCalibratingModalSerial = null;
    // A timed print zeroes v21 when its window closes, by timeout or key.
    // docs/fidelity.md: print-handler-output-modes
    if (
      m.kind === "print" &&
      m.remainingMs !== null &&
      this.profile.timedPrintClearsV21 &&
      // Release 1.2.5 kept v21 on these builds, and its recordings replay that way.
      !(this.replayBehavior === "1.2.5" && ["2.089", "2.230", "2.272"].includes(this.profile.id))
    )
      this.vars[21] = 0;
    if (m.kind === "print" || m.kind === "showObj") this.text.clearWindowOverlay();
    if (m.kind === "dissolve") this.presentationDirty = true;
    else if (m.kind !== "showPri" && m.kind !== "shake") this.text.restore(m.saved);
    if (m.kind === "print" && this.cursorErased) {
      this.cursorErased = false;
      this.drawInputRow();
    }
    if (m.kind === "menu") {
      this.menuRequested = false;
      this.drawStatus();
    }
  }

  /**
   * Modal message window (spec "Modal text"): closes any open window, saves
   * the covered cells, draws the bordered window, and pauses the interpreter
   * until acknowledged. `place` carries the print.at overrides.
   */
  private emitPrint(
    text: string,
    place?: { row?: number | undefined; col?: number | undefined; width?: number | undefined },
    forceAcknowledgement = false,
    pauseClock = false,
    timed = false,
  ): void {
    this.closeWindowOnTop();
    const width = place?.width ? place.width : 30;
    // windowLines applies the overlong-message recovery: more than 19
    // formatted lines substitutes "Message too verbose:" quoting the first
    // 20 characters (docs/fidelity.md "Original window and status-line text").
    const lines = windowLines(text, width, printWindowLayout(this.profile).maxLines);
    const win = placePrintWindow(
      lines,
      this.displayBaseRow,
      this.profile.windowFrameGeometry,
      place,
    );
    const saved: SavedWindow = this.text.save(
      win.textTop,
      win.textLeft,
      win.textTop + win.textRows - 1,
      win.textLeft + win.textCols - 1,
    );
    saved.window = win;
    stampWindow(this.text, win, lines, attr(0, 15));
    // Early PC print uses the same mode selection as its confirmations.
    // Amiga 2.082 ordinary print retains its separate f15 path.
    // docs/fidelity.md: Print handler output modes (F-text-print-modes-early).
    const modes =
      this.replayBehavior === "1.2.5"
        ? "timed-and-f15"
        : this.profile.presentation === "pc"
          ? this.profile.confirmPromptModes
          : "timed-and-f15";
    if (!forceAcknowledgement && modes === "timed-and-f15" && this.flags[15] !== 0) {
      // A print that opens a non-blocking window consumes f15 as it returns.
      // docs/fidelity.md: print-handler-output-modes
      if (this.profile.printConsumesF15) this.flags[15] = 0;
      this.persistentWindow = saved;
    } else {
      this.modals.push({
        serial: ++this.modalSerialCounter,
        kind: "print",
        saved,
        // WindowPrint's winTime: v21 half-seconds close the window, for a
        // blocking print and for version alike; the engine-owned
        // confirmations and the pause window wait without a timeout.
        remainingMs:
          (!forceAcknowledgement || timed) && modes !== "none" && this.vars[21] !== 0
            ? (this.vars[21]! * this.timing.gameSecondMs) / 2
            : null,
        pauseClock,
      });
    }
    this.host.print(text);
  }

  /** show.obj: description window plus the cel, drawn by getFrame while open. */
  private showObj(viewNum: number): void {
    this.closeWindowOnTop();
    // Temporary view preview actions disable recording around their internal
    // load/display/discard work (spec "Resource replay sequence").
    const recording = this.replayRecording;
    this.replayRecording = false;
    let view: AgiView;
    try {
      view = this.loadView(viewNum);
      if (this.profile.packedViewLoopHeader) selectViewCel(view, 0, 0);
    } finally {
      this.replayRecording = recording;
    }
    // The description goes through the same message box as print, so %v, %s
    // and %m expand (docs/fidelity.md, "Original show.obj description formatting").
    // On verified 2.936, when vdesc == 0, ShowObj computes viewPtr + 0 without
    // testing for a zero offset and formats the NUL-terminated bytes starting
    // at byte 0 of the view header (docs/fidelity.md, F-VIEWS-11).
    const maxLines = printWindowLayout(this.profile).maxLines;
    let rawDescription = view.description;
    if (rawDescription === undefined) {
      const raw = this.container.getResource("view", viewNum);
      if (raw) {
        const nul = raw.indexOf(0);
        const slice = nul < 0 ? raw : raw.subarray(0, nul);
        rawDescription = String.fromCharCode(...slice);
      } else {
        rawDescription = "";
      }
    }
    const lines = windowLines(this.expandMessage(rawDescription), 30, maxLines);
    const win = placePrintWindow(lines, this.displayBaseRow, this.profile.windowFrameGeometry);
    const saved: SavedWindow = this.text.save(
      win.textTop,
      win.textLeft,
      win.textTop + win.textRows - 1,
      win.textLeft + win.textCols - 1,
    );
    saved.window = win;
    stampWindow(this.text, win, lines, attr(0, 15));
    this.modals.push({ serial: ++this.modalSerialCounter, kind: "showObj", saved, view: viewNum });
    this.host.showObj?.(viewNum);
  }

  private showPriScreen(): void {
    // Verified on 2.936 and 3.002.086: show.pri.screen sets showPri=1, blits the
    // priority screen, waits on ChkAcAb, and restores the visual screen without
    // calling CloseWindow (docs/fidelity.md "Original picture drawing and fill",
    // F-picture-04).
    this.text.clearPictureTitleFill(this.displayBaseRow);
    this.modals.push({ serial: ++this.modalSerialCounter, kind: "showPri" });
    this.host.showPriScreen?.();
  }

  /**
   * Engine-owned confirmation window. A synchronous host resolves it inside
   * the call; a host whose wait suspends parks the interaction as a "confirm"
   * and the delivered key resolves it through applyInteraction.
   */
  private confirmSessionAction(action: "restart" | "quit", next: number): void {
    // Original restart/quit prompt wording; CancelLine runs only on the
    // accepted restart branch, so declining preserves editLine across all
    // profiles (docs/fidelity.md "Persistence verdicts",
    // F-persistence-02, F-persistence-05).
    const amiga = this.profile.windowFrameGeometry === "amiga";
    // The Amiga builds call EraseCur before the prompt and WriteCur
    // unconditionally after it closes (F-persistence-02), so the cursor
    // character leaves the input row while the window is up.
    if (this.profile.confirmCursor === "erased") {
      this.cursorErased = true;
      this.drawInputRow();
    }
    // The Apple IIgs restart passes the Amiga's prompt and labels to its own
    // dialog routine; its gadget geometry is unverified, so the labels are
    // plain text there (F-persistence-05).
    const iigs = this.replayBehavior !== "1.2.5" && this.profile.windowFrameGeometry === "iigs";
    // The prompt is the shared message routine: with f15 set it opens the
    // window, clears f15 and accepts at once, leaving the window open; with a
    // nonzero v21 it waits that many half-seconds for Enter or Esc and accepts
    // either way (docs/fidelity.md "Persistence verdicts",
    // F-persistence-prompt-modes).
    const modes = this.replayBehavior === "1.2.5" ? "none" : this.profile.confirmPromptModes;
    const persistent = modes === "timed-and-f15" && this.flags[15] !== 0;
    const timed = !persistent && modes !== "none" && this.vars[21] !== 0;
    this.emitPrint(
      action === "restart"
        ? amiga || iigs
          ? amigaConfirmText("restart")
          : "Press ENTER to restart\nthe game.\n\nPress ESC to continue\nthis game."
        : amiga
          ? amigaConfirmText("quit")
          : "Press ENTER to quit.\nPress ESC to keep playing.",
      undefined,
      !persistent,
      false,
      timed,
    );
    const shown = persistent
      ? this.persistentWindow
      : this.modal?.kind === "print"
        ? this.modal.saved
        : null;
    if (amiga && shown?.window) {
      // The gadget fills go into the window overlay, which every restamp
      // (restore, replay, checkpoint) redraws; the label cells carry front
      // pen 15 on their gadget's pen (F-persistence-05-gadgets).
      const win = shown.window;
      const g = AMIGA_CONFIRM_GADGETS[action];
      const row = win.textTop + win.textRows - 1;
      this.text.write(row, win.textLeft, g.accept, attr(15, 2));
      this.text.write(row, win.textLeft + g.accept.length + g.gap, g.cancel, attr(15, 4));
      win.gadgets = amigaConfirmGadgets(win, action).map(({ answer: _answer, ...fill }) => fill);
      stampWindowOverlayOnly(this.text, win, false);
    }
    if (persistent) {
      this.flags[15] = 0;
      this.acceptSessionAction(action);
    }
    const pending: PendingInteraction = {
      kind: "confirm",
      next,
      action,
      modalSerial: this.modal?.serial ?? 0,
      ...(timed ? { timed: true as const } : {}),
    };
    try {
      this.confirmWaitLoop(pending);
    } finally {
      // The window survives a suspension (the game waits visibly) but not a
      // synchronous resolution or a real failure.
      if (this.pendingInteraction === null) {
        if (this.modal?.serial === pending.modalSerial) this.closeModal();
      }
    }
  }

  /**
   * The gadget under screen pixel (x, y) of the parked Amiga confirmation,
   * as the answer its wait takes: Enter for the accepting gadget (Restart,
   * Quit), Escape for the declining one (Cancel, Continue), or null when no
   * confirmation waits, the profile's prompt has no gadgets, or the point
   * misses both. The boxes are the original WindowPrint's gadget rectangles
   * (docs/fidelity.md F-persistence-05, all six Amiga builds): 12 px high,
   * `8 * label length + 8` wide, their top 17 px above the window frame's
   * bottom edge, the first 10 px in from the frame's left edge and the
   * second ending 10 px before its right edge.
   */
  confirmGadgetAt(x: number, y: number): number | null {
    const pending = this.pendingInteraction;
    if (pending?.kind !== "confirm" || this.profile.windowFrameGeometry !== "amiga") return null;
    const modal = this.modal;
    if (modal?.kind !== "print" || modal.serial !== pending.modalSerial) return null;
    const win = modal.saved.window;
    if (win === undefined) return null;
    for (const g of amigaConfirmGadgets(win, pending.action)) {
      if (x >= g.x0 && x <= g.x1 && y >= g.y0 && y <= g.y1) return g.answer;
    }
    return null;
  }

  /**
   * Whether pixel (x, y) lies inside an unlabeled print/show.obj window's
   * clickable frame on Amiga (gadget_1 in AddWindowGadgets: h40+0x43a /
   * h57+0x4a6, [win.x0..win.x1] x [win.y0..win.y1]) or Apple IIgs 1.014
   * ($000e1f at seg3+0xe87..0xeb9: [$15f2..$15f6] x [$15f4..$15f8], where
   * $15f6 = win.x1 + 1 and $15f8 = win.y1 + 1).
   */
  private windowHitAt(win: WindowOverlay | undefined, x: number, y: number): boolean {
    if (win === undefined) return false;
    if (this.profile.windowFrameGeometry === "amiga") {
      return x >= win.x0 && x <= win.x1 && y >= win.y0 && y <= win.y1;
    }
    if (this.profile.windowFrameGeometry === "iigs") {
      return x >= win.x0 && x <= win.x1 + 1 && y >= win.y0 && y <= win.y1 + 1;
    }
    return false;
  }

  /**
   * The key word a left-button click at screen pixel (x, y) produces when a
   * modal window, persistent f15 window, confirmation dialog or text screen is
   * active on Amiga or Apple IIgs, or null when the click produces no key:
   * - Amiga confirmation dialog: Restart/Quit -> Enter, Cancel/Continue -> Esc.
   * - Unlabeled print or show.obj modal (or persistent f15 window): clicking
   *   inside the window frame returns Enter (0x0d); clicking outside returns null.
   * - Text screens return Enter on Amiga 2.082 and Apple IIgs 1.014; priority
   *   screens never do (F-IN-11).
   */
  pointerKeyAt(x: number, y: number): number | null {
    if (this.profile.clickMove === "none") return null;
    if (this.pendingInteraction?.kind === "confirm") return this.confirmGadgetAt(x, y);
    // The Amiga save dialog's gadgets: OK/Save/Restore post Enter, Cancel
    // posts Escape, and each slot line's invisible gadget posts its slot.
    if (this.saveDialog !== null) return saveDialogPointerKey(this.saveDialog, x, y);
    const modal = this.modal;
    if (modal !== null) {
      if (
        (modal.kind === "print" || modal.kind === "showObj") &&
        modal.serial !== this.joyCalibratingModalSerial
      ) {
        return this.windowHitAt(modal.saved.window, x, y) ? AGI_KEY.ENTER : null;
      }
      return null;
    }
    if (this.textMode) return this.profile.textScreenClickIsEnter ? AGI_KEY.ENTER : null;
    if (this.persistentWindow !== null && this.windowHitAt(this.persistentWindow.window, x, y)) {
      return AGI_KEY.ENTER;
    }
    return null;
  }

  /**
   * Where a recorded click lands now. A click made on the item window of a release up to 1.3.4,
   * where `withReleasedItemWindow` reads it, moves with the window.
   */
  recordedClick(x: number, y: number): [number, number] {
    const win = this.modal?.kind === "showObj" ? this.modal.saved.window : undefined;
    if (win === undefined || this.windowHitAt(win, x, y)) return [x, y];
    const moved = y + 8 * (win.textTop - this.displayBaseRow - 2);
    return [x, this.windowHitAt(win, x, moved) ? moved : y];
  }

  /**
   * Whether a host click on the play area can walk ego on a PC profile
   * (`clickMove === "none"`): no modal, text screen or persistent f15 window,
   * parser input accepted (`accept.input`), player movement control on, and ego
   * active and updating.
   */
  get pcClickWalkReady(): boolean {
    if (this.profile.clickMove !== "none") return false;
    if (this.textMode || this.modalKind !== null || this.persistentWindow !== null) return false;
    if (!this.inputAccepted || this.directionCoupling === 0) return false;
    const ego = this.objects[0]!;
    return ego.active && ego.update && !ego.earlierPartition;
  }

  /**
   * Whether a host click at screen pixel (x, y) can walk ego on a PC profile:
   * `pcClickWalkReady` and inside the 168-row play area starting at
   * `8 * displayBaseRow`.
   */
  pcClickWalkAllowedAt(x: number, y: number): boolean {
    if (!this.pcClickWalkReady) return false;
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= 320 || y >= 200) return false;
    const playTop = this.displayBaseRow * 8;
    return y >= playTop && y < playTop + 168;
  }

  private cancelPcWalk(stopHeading: boolean): void {
    if (this.pcWalkTarget === null) return;
    this.pcWalkTarget = null;
    if (stopHeading) {
      this.objects[0]!.direction = 0;
      this.vars[V_EGO_DIR] = 0;
    }
  }

  /**
   * Amiga IDCMP MENUUP (0xe9) right-button double-click (docs/fidelity.md
   * "Original click-to-walk"): posts type-1 word 0x0401 unless a text window
   * is open; text mode does not gate it. Engine modals count as open windows.
   */
  get pointerRightDoubleClickAllowed(): boolean {
    return (
      this.profile.presentation === "amiga" && this.modal === null && this.persistentWindow === null
    );
  }

  /**
   * Engine-level form of the right double-click, used by tests. The app does
   * not call it: PlayArea's `onAmigaRightButton` pairs the clicks and sends
   * key 0x0401 with `pointer: true`, and the worker (`onKey` in
   * app/src/worker/input.ts) admits it only while
   * `pointerRightDoubleClickAllowed` holds. Native right-button work (menus)
   * belongs on that path.
   */
  pointerRightDoubleClick(): boolean {
    return this.pointerRightDoubleClickAllowed && this.inputQueue.enqueueKey(0x0401);
  }

  /** Releasing browser input ownership stops the stick without firing a button action. */
  cancelJoystickInput(): void {
    if (this.lastJoyDir !== 0) {
      // GetKey discards direction events. Ownership cleanup must also stop
      // the current heading when the parked pass resumes without an input phase.
      this.vars[V_EGO_DIR] = 0;
      this.inputQueue.enqueue({ type: 2, value: 0 });
    }
    this.lastJoyDir = 0;
    this.joyButtons[0] = { state: 0, deadline: 0 };
    this.joyButtons[1] = { state: 0, deadline: 0 };
  }

  /**
   * Action 0x8b `init.joy`:
   * - Amiga (2.082 h108+0x0, 2.176..2.333 h145+0x0): digital joystick via
   *   gameport.device; opens no calibration window and enables polling.
   * - PC (2.001..3.002.149, e.g. 3.002.149 0x64be) and Apple IIgs 1.014
   *   (main+0x1cff): reads joystick axes; if disconnected (null or x==0 || y==0),
   *   disables joystick polling and returns without opening a window. Otherwise
   *   opens the platform's calibration prompt modal.
   */
  private joystickState(): JoystickReplayState | undefined {
    if (!this.joyObserved) return undefined;
    return {
      enabled: this.joyEnabled,
      clockMs: this.joyClockMs,
      thresholds: [this.joyXMin, this.joyXMax, this.joyYMin, this.joyYMax],
      direction: this.lastJoyDir,
      buttons: this.joyButtons.map((b) => ({ ...b })),
      ...(this.joyInitPending ? { pendingInit: true as const } : {}),
      calibration:
        this.joyCalibratingModalSerial === null
          ? null
          : this.modals.findIndex((m) => m.serial === this.joyCalibratingModalSerial),
    };
  }

  private restoreJoystickState(state: JoystickReplayState | undefined): void {
    this.joyObserved = state !== undefined;
    this.joyEnabled = state?.enabled ?? this.profile.presentation === "amiga";
    this.joyClockMs = state?.clockMs ?? 0;
    this.joyXMin = state?.thresholds[0] ?? -0.5;
    this.joyXMax = state?.thresholds[1] ?? 0.5;
    this.joyYMin = state?.thresholds[2] ?? -0.5;
    this.joyYMax = state?.thresholds[3] ?? 0.5;
    this.lastJoyDir = state?.direction ?? 0;
    this.joyInitPending = state?.pendingInit === true;
    this.joyButtons[0] = state ? { ...state.buttons[0]! } : { state: 0, deadline: 0 };
    this.joyButtons[1] = state ? { ...state.buttons[1]! } : { state: 0, deadline: 0 };
    this.joyCalibratingModalSerial =
      state?.calibration === null || state === undefined
        ? null
        : (this.modals[state.calibration]?.serial ?? null);
  }

  /** Poll the native input service independently of game-selected logic pacing. */
  pollJoystickInput(): void {
    const sample = this.host.sampleJoystick?.() ?? null;
    // Ownership loss must cancel held input even while a modal freezes time.
    if (sample === null) {
      if (this.joyObserved) this.cancelJoystickInput();
      return;
    }
    if (this.stopLatch !== null || this.timerPaused) return;
    this.pollJoystick(sample);
  }

  /** Poll while GetKey is parked and consume each generated raw event once. */
  pollJoystickKey(): number | undefined {
    if (this.stopLatch !== null) return undefined;
    this.pollJoystick();
    return this.pollRawKey();
  }

  private initJoy(): void {
    this.lastJoyDir = 0;
    this.joyButtons[0] = { state: 0, deadline: 0 };
    this.joyButtons[1] = { state: 0, deadline: 0 };
    if (this.profile.joystickCalibration === "none") {
      this.joyEnabled = true;
      return;
    }
    const sample = this.host.sampleJoystick?.() ?? null;
    // An unseen pad keeps native state from here so a checkpoint carries the
    // pending calibration.
    this.joyObserved = true;
    this.joyInitPending = sample === null;
    if (sample === null || sample.x === 0 || sample.y === 0) {
      this.joyEnabled = false;
      this.inputQueue.clear();
      return;
    }
    const prompt =
      this.profile.joystickCalibration === "fire-button"
        ? "If you have a joystick, please center it\nand press one of the buttons.\n\nOtherwise, press any key to continue."
        : "Please center your joystick.\n\nPress ENTER when it is\ncentered.\n\nPress ESC if you do not wish\nto use the joystick.";
    this.emitPrint(prompt, undefined, true);
    this.joyCalibratingModalSerial = this.modal?.serial ?? null;
  }

  private resolveJoyCalibrationModal(rawKey: number, byte: number): void {
    const isIIgs = this.profile.presentation === "iigs";
    if (isIIgs) {
      // The IIgs waits on its keyboard latch or either fire button; every
      // keyboard key accepts calibration (F-IN-17).
      const sample = this.host.sampleJoystick?.();
      if (sample === null || sample === undefined) return;
      this.calibrateJoystick(sample.x, sample.y);
      this.joyButtons[0].state = sample.button1 || sample.button2 ? 1 : 0;
      this.joyCalibratingModalSerial = null;
      this.closeModal();
      this.inputQueue.clear();
      return;
    }
    const byFireButton = this.profile.joystickCalibration === "fire-button";
    const fireWord = rawKey >= 0x0101 && rawKey <= 0x0401 && (rawKey & 0xff) === 1;
    if (byFireButton ? fireWord : byte === AGI_KEY.ENTER) {
      const sample = this.host.sampleJoystick?.();
      this.calibrateJoystick(
        sample && sample.x !== 0 ? sample.x : 100,
        sample && sample.y !== 0 ? sample.y : 100,
      );
      this.joyCalibratingModalSerial = null;
      this.closeModal();
      this.inputQueue.clear();
    } else if (byFireButton || byte === AGI_KEY.ESCAPE) {
      this.joyEnabled = false;
      this.joyCalibratingModalSerial = null;
      this.closeModal();
      this.inputQueue.clear();
    }
  }

  /** Accept a center: PC halves it, the IIgs uses its two shifts (F-IN-17). */
  private calibrateJoystick(cx: number, cy: number): void {
    if (this.profile.presentation === "iigs") {
      this.joyXMin = Math.trunc(cx / 4);
      this.joyXMax = cx + Math.trunc(cx / 2) + Math.trunc(cx / 4);
      this.joyYMin = Math.trunc(cy / 4);
      this.joyYMax = cy + Math.trunc(cy / 2) + Math.trunc(cy / 4);
    } else {
      this.joyXMin = cx - Math.trunc(cx / 2);
      this.joyXMax = Math.trunc((3 * cx) / 2);
      this.joyYMin = cy - Math.trunc(cy / 2);
      this.joyYMax = Math.trunc((3 * cy) / 2);
    }
    this.joyEnabled = true;
    this.joyInitPending = false;
  }

  private pollJoystick(sample = this.host.sampleJoystick?.() ?? null): void {
    if (sample === null) {
      if (this.joyObserved) this.cancelJoystickInput();
      return;
    }
    this.joyObserved = true;
    if (this.modal !== null && this.modal.serial === this.joyCalibratingModalSerial) {
      if (this.profile.joystickCalibration === "fire-button") {
        if (sample.button1 || sample.button2) this.inputQueue.enqueueModalKey(0x0101);
      } else {
        if (this.joyButtons[0].state === 1 && !sample.button1)
          this.inputQueue.enqueueModalKey(0x0101);
        if (this.joyButtons[1].state === 1 && !sample.button2)
          this.inputQueue.enqueueModalKey(0x0201);
        this.joyButtons[0].state = sample.button1 ? 1 : 0;
        this.joyButtons[1].state = sample.button2 ? 1 : 0;
      }
      return;
    }
    // Browser axes are normalized, so 128 is the stick's true center.
    if (this.joyInitPending) this.calibrateJoystick(128, 128);
    if (!this.joyEnabled) return;
    const isAmiga = this.profile.presentation === "amiga";
    const isIIgs = this.profile.presentation === "iigs";
    const dx = isAmiga
      ? sample.x < -0.5
        ? -1
        : sample.x > 0.5
          ? 1
          : 0
      : sample.x < this.joyXMin
        ? -1
        : sample.x > this.joyXMax
          ? 1
          : 0;
    const dy = isAmiga
      ? sample.y < -0.5
        ? -1
        : sample.y > 0.5
          ? 1
          : 0
      : sample.y < this.joyYMin
        ? -1
        : sample.y > this.joyYMax
          ? 1
          : 0;
    const dirTable = [8, 1, 2, 7, 0, 3, 6, 5, 4] as const;
    const dir = dirTable[(dy + 1) * 3 + (dx + 1)]!;
    if (dir !== this.lastJoyDir) {
      this.lastJoyDir = dir;
      this.inputQueue.enqueue({ type: 2, value: dir });
    }
    if (isIIgs) {
      const pressed = Boolean(sample.button1 || sample.button2);
      if (pressed && this.joyButtons[0].state === 0) {
        this.joyButtons[0].state = 1;
        this.inputQueue.enqueue({ type: 1, value: AGI_KEY.ENTER });
      } else if (!pressed && this.joyButtons[0].state !== 0) {
        this.joyButtons[0].state = 0;
      }
      return;
    }
    for (let i = 0 as 0 | 1; i < 2; i = (i + 1) as 0 | 1) {
      if (isAmiga && i === 1) break;
      const pressed = i === 0 ? Boolean(sample.button1) : Boolean(sample.button2);
      const singleWord = i === 0 ? 0x0101 : 0x0201;
      const doubleWord = isAmiga ? 0x0401 : i === 0 ? 0x0301 : 0x0401;
      const b = this.joyButtons[i];
      if (b.state === 0) {
        if (pressed) b.state = 1;
      } else if (b.state === 1) {
        if (!pressed) {
          if (this.flags[8] === 0) {
            b.state = 0;
            this.inputQueue.enqueue({ type: 1, value: singleWord });
          } else {
            b.state = 2;
            b.deadline =
              this.joyClockMs +
              // v15 counts timer increments: the interpreter's 20 Hz clock,
              // or BIOS 18.2 Hz ticks on the 2.001 booter (F-IN-17).
              this.vars[15]! * this.timing.timerIncrementMs;
          }
        }
      } else if (b.state === 2) {
        if (this.joyClockMs >= b.deadline) {
          b.state = 0;
          this.inputQueue.enqueue({ type: 1, value: singleWord });
        } else if (pressed) {
          b.state = 3;
        }
      } else if (b.state === 3) {
        if (!pressed) {
          b.state = 0;
          this.inputQueue.enqueue({ type: 1, value: doubleWord });
        }
      }
    }
  }

  /** The adapter supplies an available directory; the engine owns selection and text. */
  private selectSavedGame(mode: "save" | "restore", next: number): void {
    this.stopSound();
    this.saveDialogMode = mode;
    const pending: PendingInteraction = {
      kind: "saveDialog",
      next,
      mode,
      dialog: createSaveDialog(
        mode,
        this.text,
        this.signature,
        this.host.promptSaveDescription !== undefined,
        {
          platform: this.profile.presentation === "amiga" ? "amiga" : "pc",
          displayBase: this.displayBaseRow,
          gameId: this.signature,
          cursor: this.inputPrompt.charCodeAt(0) || 0x5f,
          signatureBlock: signatureBlock(this.profile),
        },
      ),
    };
    this.saveDialog = pending.dialog;
    try {
      this.driveSaveDialog(pending, undefined);
    } finally {
      // A suspended selector keeps its mode so its screen stays inspectable;
      // any other exit clears it.
      if (this.pendingInteraction !== pending) {
        this.saveDialogMode = null;
        this.saveDialog = null;
        this.controllers.fill(0);
      }
    }
  }

  /**
   * Inventory screen (spec "Inventory selection"): carried items in item
   * order, one centred column, or two columns when more than 21 items.
   */
  private openInventory(): void {
    this.closeWindowOnTop();
    const names = this.itemNames();
    const items: { num: number; name: string }[] = [];
    for (let i = 0; i < this.itemLocations.length; i++) {
      if (this.itemLocations[i] === 0xff) items.push({ num: i, name: names[i] ?? `item ${i}` });
    }
    const slots: { row: number; col: number }[] = [];
    const twoColumns = items.length > 21;
    const longest = items.reduce((m, it) => Math.max(m, it.name.length), 0);
    const singleCol = Math.floor((TEXT_COLS - longest) / 2);
    for (let i = 0; i < items.length; i++) {
      slots.push(
        twoColumns ? { row: 2 + (i % 21), col: i < 21 ? 1 : 21 } : { row: 2 + i, col: singleCol },
      );
    }
    const saved = this.text.save(0, 0, TEXT_ROWS - 1, TEXT_COLS - 1);
    const modal: Modal = {
      serial: ++this.modalSerialCounter,
      kind: "inventory",
      saved,
      items,
      slots,
      selected: 0,
      interactive: this.profile.inventorySelector && this.flags[F_INV_SELECT] !== 0,
    };
    this.modals.push(modal);
    this.drawInventory(modal);
    this.host.statusScreen?.(items);
  }

  private drawInventory(m: Modal & { kind: "inventory" }): void {
    const a = attr(0, 15);
    this.text.fill(0, 0, TEXT_ROWS - 1, TEXT_COLS - 1, 0x20, a);
    this.text.write(0, 11, "You are carrying:", a);
    if (m.items.length === 0) this.text.write(2, 16, "nothing", a);
    for (let i = 0; i < m.items.length; i++) {
      const slot = m.slots[i]!;
      if (slot.row > 22) continue;
      const highlight = m.interactive && i === m.selected;
      this.text.write(slot.row, slot.col, m.items[i]!.name, highlight ? attr(15, 0) : a);
    }
    if (m.interactive) this.text.write(24, 2, "Press ENTER to select, ESC to cancel", a);
    else this.text.write(24, 3, "Press a key to return to the game", a);
  }

  // ---------- menus (spec "Menu construction" / "Menu interaction") ----------

  readMenuState(): EngineMenuState {
    return {
      headings: this.menu.map((heading) => ({
        ...heading,
        items: heading.items.map((item) => ({ ...item })),
      })),
      finalized: this.menuFinalized,
      heading: this.menuHeading,
      requested: this.menuRequested,
    };
  }

  /** Restore host checkpoint data atomically; absent or malformed metadata leaves menus intact. */
  restoreMenuState(value: unknown): boolean {
    if (typeof value !== "object" || value === null) return false;
    const state = value as EngineMenuState;
    if (
      !Array.isArray(state.headings) ||
      typeof state.finalized !== "boolean" ||
      typeof state.requested !== "boolean" ||
      !Number.isInteger(state.heading) ||
      state.heading < 0 ||
      state.heading >= Math.max(1, state.headings.length) ||
      !state.headings.every(
        (heading) =>
          heading !== null &&
          typeof heading === "object" &&
          typeof heading.title === "string" &&
          typeof heading.enabled === "boolean" &&
          Array.isArray(heading.items) &&
          Number.isInteger(heading.current) &&
          heading.current >= 0 &&
          heading.current < Math.max(1, heading.items.length) &&
          heading.items.every(
            (item) =>
              item !== null &&
              typeof item === "object" &&
              typeof item.text === "string" &&
              typeof item.enabled === "boolean" &&
              Number.isInteger(item.id) &&
              item.id >= 0 &&
              item.id <= 255,
          ),
      )
    )
      return false;
    this.menu = state.headings.map((heading) => ({
      title: heading.title,
      enabled: heading.enabled,
      current: heading.current,
      items: heading.items.map((item) => ({ text: item.text, id: item.id, enabled: item.enabled })),
    }));
    this.menuFinalized = state.finalized;
    this.menuHeading = state.heading;
    this.menuRequested = state.requested;
    return true;
  }

  /**
   * submit.menu has no submitted guard: running it again puts the current
   * heading and every heading's current item back to the first (GR1
   * 0x960b..0x9618; docs/fidelity.md "Original menu across restart and
   * restore"). The heading list itself is fixed once submitted.
   */
  private finalizeMenu(): void {
    if (this.replayBehavior === "1.2.5" && this.menuFinalized) return;
    if (!this.menuFinalized) for (const h of this.menu) h.enabled = h.items.length > 0;
    this.menuFinalized = true;
    for (const h of this.menu) h.current = 0;
    this.menuHeading = Math.max(
      0,
      this.menu.findIndex((h) => h.enabled),
    );
  }

  /** Column of each heading on the menu bar: from column 1, one space apart. */
  private menuColumns(): number[] {
    const cols: number[] = [];
    let c = 1;
    for (const h of this.menu) {
      cols.push(c);
      c += h.title.length + 1;
    }
    return cols;
  }

  /** Open the modal menu at the input phase; false when there is no usable menu. */
  private openMenu(): boolean {
    if (!this.menuFinalized || !this.menu.some((h) => h.enabled)) return false;
    this.closeWindowOnTop();
    if (!this.menu[this.menuHeading]!.enabled)
      this.menuHeading = this.menu.findIndex((h) => h.enabled);
    this.modals.push({
      serial: ++this.modalSerialCounter,
      kind: "menu",
      saved: this.text.save(0, 0, TEXT_ROWS - 1, TEXT_COLS - 1),
    });
    this.drawMenu();
    return true;
  }

  private drawMenu(): void {
    const m = this.modal;
    if (!m || m.kind !== "menu") return;
    this.text.restore(m.saved);
    const bar = attr(0, 15);
    const cols = this.menuColumns();
    this.text.fill(0, 0, 0, TEXT_COLS - 1, 0x20, bar);
    this.menu.forEach((h, i) => {
      this.text.write(0, cols[i]!, h.title, i === this.menuHeading ? attr(15, 0) : bar);
    });
    const heading = this.menu[this.menuHeading]!;
    const width = heading.items.reduce((w, it) => Math.max(w, it.text.length), 1);
    let left = cols[this.menuHeading]! - 1;
    if (left + width + 1 > TEXT_COLS - 1) left = TEXT_COLS - 2 - width;
    const box = { top: 1, left, rows: heading.items.length + 2, cols: width + 2 };
    drawWindow(
      this.text,
      box,
      heading.items.map((it) => it.text),
      bar,
      bar,
    );
    heading.items.forEach((it, i) => {
      const a = i === heading.current ? attr(15, 0) : it.enabled ? bar : attr(8, 15);
      this.text.write(2 + i, left + 1, it.text.padEnd(width, " "), a);
    });
  }

  private menuNavigate(value: number): void {
    const heading = this.menu[this.menuHeading]!;
    const n = heading.items.length;
    switch (value) {
      case 1:
        if (n > 0) heading.current = (heading.current - 1 + n) % n;
        break;
      case 2:
        if (n > 0) heading.current = 0;
        break;
      case 4:
        if (n > 0) heading.current = n - 1;
        break;
      case 5:
        if (n > 0) heading.current = (heading.current + 1) % n;
        break;
      case 3:
        this.menuHeading = this.nextEnabledHeading(this.menuHeading, 1);
        break;
      case 7:
        this.menuHeading = this.nextEnabledHeading(this.menuHeading, -1);
        break;
      case 6:
        // Verified on 2.936: DoMenu End (value 6) loads menuBase->prev unconditionally (F-IN-15).
        this.menuHeading = this.profile.menuHomeEndUnconditional
          ? this.menu.length - 1
          : this.nextEnabledHeading(0, -1);
        break;
      case 8:
        // Verified on 2.936: DoMenu Home (value 8) loads menuBase unconditionally (F-IN-15).
        this.menuHeading = this.profile.menuHomeEndUnconditional
          ? 0
          : this.nextEnabledHeading(this.menu.length - 1, 1);
        break;
    }
    this.drawMenu();
  }

  /** Circular heading search skipping disabled headings; the current item stays remembered. */
  private nextEnabledHeading(from: number, step: number): number {
    const n = this.menu.length;
    for (let i = 1; i <= n; i++) {
      const idx = (from + step * i + n * i) % n;
      if (this.menu[idx]!.enabled) return idx;
    }
    return from;
  }

  // ---- Amiga native menu (docs/fidelity.md "Original native menu dispatch") ----

  /**
   * MENUHOT's verify: the strip opens when the interpreter has submitted a
   * menu, no dialog or picture transfer holds the inhibitor, the screen is
   * not in text mode and, on 2.176..2.333, f14 is set. The engine's parked
   * host waits count as the inhibitor too, so no menu opens over a request
   * in flight.
   */
  get nativeMenuAvailable(): boolean {
    if (this.profile.nativeMenu !== "intuition" || !this.menuFinalized) return false;
    if (this.terminated || this.stopLatch !== null || this.executionFault !== null) return false;
    if (this.modal !== null || this.pendingInteraction !== null) return false;
    if (this.saveDialogMode !== null || this.textMode) return false;
    if (this.profile.nativeMenuF14Gate && this.flags[14] === 0) return false;
    return true;
  }

  private get nativeMenuModal(): (Modal & { kind: "menu"; native: NativeMenuState }) | null {
    const m = this.modal;
    return m?.kind === "menu" && m.native
      ? (m as Modal & { kind: "menu"; native: NativeMenuState })
      : null;
  }

  /** The open strip as the host paints it, or undefined while no native menu is open. */
  private nativeMenuChrome(): NativeMenuChrome | undefined {
    const m = this.nativeMenuModal;
    if (!m) return undefined;
    return intuitionMenuChrome(this.menu, m.native.heading, m.native.item);
  }

  /**
   * The right button went down at screen pixel (x, y): open the strip with
   * the pull-down of the title under the pointer. A sticky open (host
   * access: a touch long-press or the Menu button) starts on the first
   * enabled heading and stays open until a tap or key ends it.
   */
  nativeMenuOpen(x: number, y: number, sticky = false): boolean {
    if (!this.nativeMenuAvailable) return false;
    let heading = intuitionTitleAt(intuitionTitles(this.menu), x, y);
    if (heading !== null && !this.menu[heading]!.enabled) heading = null;
    if (sticky && heading === null) {
      const first = this.menu.findIndex((h) => h.enabled);
      heading = first < 0 ? null : first;
    }
    this.modals.push({
      serial: ++this.modalSerialCounter,
      kind: "menu",
      saved: this.text.save(0, 0, TEXT_ROWS - 1, TEXT_COLS - 1),
      native: { heading, item: null, sticky },
    });
    this.presentationDirty = true;
    return true;
  }

  /** The pointer moved while the button is held; true when the highlight changed. */
  nativeMenuMove(x: number, y: number): boolean {
    const m = this.nativeMenuModal;
    if (!m) return false;
    const n = m.native;
    const title = intuitionTitleAt(intuitionTitles(this.menu), x, y);
    let heading = n.heading;
    let item: number | null;
    if (title !== null && this.menu[title]!.enabled) {
      heading = title;
      item = null;
    } else {
      item = heading === null ? null : intuitionItemAt(intuitionPulldown(this.menu, heading), x, y);
    }
    if (heading === n.heading && item === n.item) return false;
    n.heading = heading;
    n.item = item;
    this.presentationDirty = true;
    return true;
  }

  /**
   * The right button came up: the enabled item under the pointer is
   * selected, anything else cancels. A sticky menu ignores the release.
   */
  nativeMenuRelease(x: number, y: number): boolean {
    const m = this.nativeMenuModal;
    if (!m || m.native.sticky) return false;
    this.nativeMenuMove(x, y);
    if (m.native.item !== null) this.nativeMenuSelect(m.native);
    else this.closeModal();
    return true;
  }

  /** Host access: a tap on a sticky menu switches titles, selects an item or cancels. */
  nativeMenuTap(x: number, y: number): boolean {
    const m = this.nativeMenuModal;
    if (!m) return false;
    const title = intuitionTitleAt(intuitionTitles(this.menu), x, y);
    if (title !== null && this.menu[title]!.enabled) {
      m.native.heading = title;
      m.native.item = null;
      this.presentationDirty = true;
      return true;
    }
    const item =
      m.native.heading === null
        ? null
        : intuitionItemAt(intuitionPulldown(this.menu, m.native.heading), x, y);
    if (item !== null) {
      m.native.item = item;
      this.nativeMenuSelect(m.native);
    } else this.closeModal();
    return true;
  }

  /** One recorded strip event, as the worker, the history replay and the tape deliver it. */
  nativeMenuEvent(
    op: "open" | "move" | "release" | "tap" | "cancel",
    x: number,
    y: number,
    sticky = false,
  ): boolean {
    switch (op) {
      case "open":
        return this.nativeMenuOpen(x, y, sticky);
      case "move":
        return this.nativeMenuMove(x, y);
      case "release":
        return this.nativeMenuRelease(x, y);
      case "tap":
        return this.nativeMenuTap(x, y);
      case "cancel":
        return this.nativeMenuCancel();
    }
  }

  /** Close the strip without a selection (host access: Esc, or the game losing the pointer). */
  nativeMenuCancel(): boolean {
    if (!this.nativeMenuModal) return false;
    this.closeModal();
    return true;
  }

  /**
   * MENUPICK: the item's status byte is sign-extended and enqueued as a
   * type-3 event. Statuses 0..127 set their controller at the next input
   * phase; 128..255 write before the controller table on the original and
   * set nothing here (docs/fidelity.md "Original native menu dispatch").
   */
  private nativeMenuSelect(n: NativeMenuState): void {
    const item =
      n.heading === null || n.item === null ? undefined : this.menu[n.heading]?.items[n.item];
    if (!item || !item.enabled) return;
    if (item.id < 128) this.pendingController = item.id;
    this.closeModal();
  }

  /** Host access: arrow keys on a sticky menu move like the PC menu. */
  private nativeMenuNavigate(n: NativeMenuState, value: number): void {
    if (!n.sticky) return;
    const items = n.heading === null ? [] : this.menu[n.heading]!.items;
    const count = items.length;
    switch (value) {
      case 1:
        if (count > 0) n.item = n.item === null ? count - 1 : (n.item + count - 1) % count;
        break;
      case 5:
        if (count > 0) n.item = n.item === null ? 0 : (n.item + 1) % count;
        break;
      case 3:
      case 7: {
        const from = n.heading ?? (value === 3 ? this.menu.length - 1 : 0);
        n.heading = this.nextEnabledHeading(from, value === 3 ? 1 : -1);
        n.item = null;
        break;
      }
      default:
        return;
    }
    this.presentationDirty = true;
  }

  /**
   * Save-file image for save.game (spec "Save-file envelope"): the 31-byte
   * description header plus the selected profile's length-prefixed blocks.
   *
   * The blocks are game state, not an engine dump: block 1 the scalars,
   * signature, strings, key map and display state; block 2 the drawable-object
   * records; block 3 the game's runtime inventory payload carrying live item
   * locations; block 4 the resource replay sequence; block 5 the loaded-logic
   * resume records.
   *
   * `hostImage` writes the object records the way host
   * images (History, autosave, recordings, room launches) always have —
   * priority only when fixed, loop and cel counts from the loaded view — so
   * recorded host images and their fingerprints keep their bytes; the live
   * priority rides in the host envelope. Authentic saves copy the records as
   * the original does (docs/fidelity.md "Original save and restart audit").
   */
  serialize(hostImage = false): Uint8Array {
    const state = newSaveState(this.profile);
    state.description = this.saveDescription;
    for (let i = 0; i < this.signature.length && i < 7; i++) {
      state.signature[i] = this.signature.charCodeAt(i) & 0xff;
    }
    state.vars.set(this.vars);
    state.flags.set(this.flags);
    state.timerTicks = this.timerTicks;
    state.horizon = this.horizon;
    state.blockLeft = this.blockRect?.left ?? 0;
    state.blockTop = this.blockRect?.top ?? 0;
    state.blockRight = this.blockRect?.right ?? 0;
    state.blockBottom = this.blockRect?.bottom ?? 0;
    state.blockEnabled = this.blockRect ? 1 : 0;
    state.directionCoupling = this.directionCoupling;
    state.lastPicture = this.lastPicture;
    // The capacity word and the block-4 byte length must agree, so the image
    // never claims fewer slots than the pairs it holds.
    state.replayCapacity = Math.max(this.scriptCapacity, this.replay.length);
    state.replayActive = this.replay.length;
    state.replayCheckpoint = this.replayCheckpoint;
    let slot = 0;
    for (const [rawKey, status] of this.keymap) {
      const entry = state.keyMap[slot];
      if (!entry) break;
      entry.rawKey = rawKey;
      entry.status = status;
      slot++;
    }
    for (let i = 0; i < state.strings.length; i++) state.strings[i] = this.strings[i] ?? "";
    state.textFg = this.textFg;
    state.textBg = this.textBg;
    state.textAttr = attr(this.textFg, this.textBg);
    state.inputEnabled = this.inputAccepted ? 1 : 0;
    state.inputRow = this.inputRow;
    state.promptChar = this.inputPrompt.charCodeAt(0) || 0;
    state.statusEnabled = this.statusEnabled ? 1 : 0;
    state.statusRow = this.statusRow;
    state.displayBaseRow = this.displayBaseRow;
    state.displayBottomRow = this.displayBaseRow + 21;
    state.menuGate = this.menuInteractionGate;
    state.releaseGate = this.keyReleaseGate;

    const meta = this.inventoryMetadata();
    state.objects = [];
    for (let num = 0; num < meta.objectRecords; num++) {
      state.objects.push(this.objectRecord(num, hostImage));
    }
    state.inventory = Uint8Array.from(meta.payload);
    for (let item = 0; item < meta.entryCount; item++) {
      // The location byte rides at +2 of each entry on every profile — the
      // Amiga entries are four bytes wide (docs/fidelity.md).
      state.inventory[item * this.profile.inventoryEntryBytes + 2] = this.itemLocations[item]!;
    }
    state.replay = this.replay.map((pair) => ({ ...pair }));
    state.logicResume = [...this.logics.keys()].map((logic) => ({
      logic,
      offset: this.scanStart.get(logic) ?? 0,
    }));
    return encodeSave(state, this.profile);
  }

  /** Block-2 record for one drawable object. */
  private objectRecord(num: number, hostImage = false): SaveObjectRecord {
    const o = this.objects[num]!;
    const record = newObjectRecord();
    record.stepTime = o.stepTime;
    record.stepCount = o.stepCount;
    record.event = num; // normalized to the object's table index
    record.x = o.x;
    record.y = o.y;
    record.view = o.view;
    record.loop = o.loop;
    record.loopCount = hostImage ? (this.views.get(o.view)?.loops.length ?? 0) : o.loopCount;
    record.cel = o.cel;
    record.celCount = hostImage ? this.celCount(o) : o.celCount;
    record.prevX = o.prevX;
    record.prevY = o.prevY;
    record.width = o.width;
    record.height = o.height;
    record.stepSize = o.stepSize;
    record.cycleTime = o.cycleTime;
    record.cycleCount = o.cycleCount;
    record.direction = o.direction;
    record.motionMode = o.motionMode;
    record.cycleMode = o.cycleMode;
    // Block 2 copies the raw record: an unfixed object's byte holds its last
    // computed band priority (docs/fidelity.md "PC state and objects").
    record.priority = hostImage && !o.fixedPriority ? 0 : o.priority;
    record.state = packObjectState(o);
    record.motionParams = motionParams(o);
    return record;
  }

  /**
   * A recorder covers every runtime object, including ones outside save.game's allocation.
   * `leavePass` keeps the moment of a pass that never returns as an edit would leave it.
   */
  recordingImage(allowUndrawn = false, leavePass = false): Uint8Array | null {
    const snapshot = this.captureHostImage(allowUndrawn, leavePass);
    if (!snapshot) return null;
    const { image, screen, presentation, continuation } = decodeHostImage(snapshot);
    const state = decodeSave(image, this.profile);
    state.objects = this.objects.map((_, num) => this.objectRecord(num, true));
    return encodeHostImage(
      encodeSave(state, this.profile),
      screen ?? [],
      presentation ?? undefined,
      continuation,
      this.amigaRegion,
    );
  }

  /** Capture transient host-recording state at an autosave-safe boundary. */
  captureReplayState(allowUndrawn = false, leavePass = false): EngineReplayState {
    if (!this.captureHostImage(allowUndrawn, leavePass))
      throw new Error("Recording requires a resumable cycle boundary.");
    return this.replayState();
  }

  /** Entry clones abandon the current pass; its old instruction offsets never enter the clone. */
  captureRoomLaunchState(resetGlobalScanStart = false): {
    image: Uint8Array;
    replay: EngineReplayState;
  } {
    if (this.pendingInteraction !== null && this.pendingInteraction.kind !== "key")
      throw new Error("Finish the game's question, then launch this room");
    if (this.hostReplayOverflow) throw new Error("Choose From the beginning to launch this game");
    const state = decodeSave(this.serialize(true), this.profile);
    if (this.soundDoneFlag !== null) state.flags[this.soundDoneFlag] = 1;
    state.objects = this.objects.map((_, num) => this.objectRecord(num, true));
    state.replay = [];
    state.replayActive = state.replayCheckpoint = 0;
    state.logicResume = state.logicResume.filter(
      (entry) => entry.logic === 0 && !resetGlobalScanStart,
    );
    const replay = this.replayState(null);
    replay.sound = null;
    replay.terminated = false;
    delete replay.version;
    return {
      image: encodeHostImage(
        encodeSave(state, this.profile),
        [],
        undefined,
        undefined,
        this.amigaRegion,
      ),
      replay,
    };
  }

  private replayState(continuation = this.captureContinuation()): EngineReplayState {
    const joystick = this.joystickState();
    if (joystick && continuation === null) joystick.calibration = null;
    const sound =
      this.soundPlayback && this.playingSound !== null && this.soundDoneFlag !== null
        ? {
            num: this.playingSound,
            doneFlag: this.soundDoneFlag,
            playback: this.soundPlayback.snapshot(),
          }
        : null;
    return {
      // Only booter playback changed meaning. Compatible captures retain their
      // released representation, which is part of History fingerprints.
      ...(this.profile.sound === "booter-2.001" && sound !== null
        ? { version: REPLAY_STATE_VERSION }
        : {}),
      ...(this.amigaRegion === "pal" ? { amigaRegion: this.amigaRegion } : {}),
      ...(this.pcDisplay === "cga-rgb" ? { pcDisplay: "cga-rgb" as const } : {}),
      ...(this.monitorType === MONITOR_TYPE[this.pcDisplay]
        ? {}
        : { monitorType: this.monitorType }),
      ...(this.defaultPriTable ? {} : { priorityTableRebuilt: true as const }),
      ...(this.booterClockPhase === 0 ? {} : { booterClockPhase: this.booterClockPhase }),
      ...(this.profile.showPictureReveal === "instant"
        ? {}
        : { pictureRevealInstant: this.pictureRevealInstant }),
      ...(joystick ? { joystick } : {}),
      clockRemainderMs: this.clockRemainderMs,
      pictureShown: this.pictureShown,
      terminated: this.terminated,
      statusRefreshRequested: this.statusRefreshRequested,
      priorityBase: this.priorityBase,
      key: this.vars[V_KEY]!,
      egoHidden: this.flags[1]!,
      inputReady: this.flags[F_INPUT_READY]!,
      saidMatched: this.flags[F_SAID_MATCHED]!,
      controllers: [...this.controllers],
      parsedWords: [...this.parsedWords],
      parsedWordTexts: [...this.parsedWordTexts],
      parserCount: this.parserCount,
      lastInputLine: this.lastInputLine,
      editLine: this.editLine,
      acceptedLine: this.acceptedLine,
      inputWidthCap: this.inputWidthCap,
      pendingController: this.pendingController,
      inputQueue: this.inputQueue.snapshot(),
      menu: this.menu.map((m) => ({ ...m, items: m.items.map((item) => ({ ...item })) })),
      menuFinalized: this.menuFinalized,
      menuHeading: this.menuHeading,
      menuRequested: this.menuRequested,
      menuGate: this.menuInteractionGate,
      releaseGate: this.keyReleaseGate,
      // The shared parameter bank already rides the image's object records;
      // only the automatic-band priority lives outside them.
      objectExtras: this.objects.map(({ priority }) => ({ priority })),
      viewCache: this.viewCacheState(),
      gameSignature: this.signature,
      sound,
      patchGeneration: this.patchGen,
      continuation,
    };
  }

  /**
   * The view cache a host recording carries; on packed 2.230 also each
   * loaded view's loop orientation, which SetLoop alone changes
   * (docs/fidelity.md F-VIEWS-01).
   */
  private viewCacheState(): EngineReplayState["viewCache"] {
    const cache: EngineReplayState["viewCache"] = {
      loaded: [...this.views.keys()],
      order: [...this.viewOrder],
    };
    if (!this.profile.packedViewLoopHeader || this.views.size === 0) return cache;
    const loops: Record<string, PackedViewState> = {};
    for (const [num, view] of this.views) {
      const state = captureViewState(view);
      if (state) loops[String(num)] = state;
    }
    cache.loops = loops;
    return cache;
  }

  /** Restore host-only recording state after restoreImage; authentic save semantics stay unchanged. */
  restoreReplayState(value: unknown): void {
    this.assertExecutionBoundary();
    this.pristine = false;
    const state = migrateRecordedReplayState(value, this.profile, (num) =>
      this.container.getResource("sound", num),
    );
    const views = new Map<number, AgiView>();
    for (const num of state.viewCache.loaded) {
      const payload = this.container.getResource("view", num);
      if (!payload) throw new Error("Recorded view resource is missing.");
      views.set(num, this.parseLoadedView(payload));
    }
    let sound: SoundPlayback | null = null;
    if (state.sound) {
      const payload = this.container.getResource("sound", state.sound.num);
      if (!payload) throw new Error("Recorded sound resource is missing.");
      sound = new SoundPlayback(this.profile, payload, state.sound.playback.device);
      sound.restore(state.sound.playback);
    }
    this.amigaRegion = state.amigaRegion ?? "ntsc";
    // toggle.monitor flips only a CGA card between RGB and composite.
    this.monitorType =
      this.pcDisplay === "cga-rgb" && (state.monitorType === 0 || state.monitorType === 1)
        ? state.monitorType
        : MONITOR_TYPE[this.pcDisplay];
    this.clockRemainderMs = state.clockRemainderMs;
    this.pictureShown = state.pictureShown;
    this.terminated = state.terminated;
    this.statusRefreshRequested = state.statusRefreshRequested;
    this.priorityBase = state.priorityBase;
    this.defaultPriTable = state.priorityTableRebuilt !== true;
    this.booterClockPhase = state.booterClockPhase ?? 0;
    if (state.pictureRevealInstant !== undefined)
      this.pictureRevealInstant = state.pictureRevealInstant;
    this.restoreRevealOwed = false;
    this.dissolveFrom = null;
    this.vars[V_KEY] = state.key;
    this.flags[1] = state.egoHidden;
    this.flags[F_INPUT_READY] = state.inputReady;
    this.flags[F_SAID_MATCHED] = state.saidMatched;
    this.controllers.set(state.controllers);
    this.parsedWords = state.parsedWords;
    this.parsedWordTexts = state.parsedWordTexts;
    this.parserCount = state.parserCount;
    this.lastInputLine = state.lastInputLine;
    this.editLine = state.editLine;
    this.acceptedLine = state.acceptedLine;
    this.inputWidthCap = state.inputWidthCap;
    this.pendingController = state.pendingController;
    this.pendingInteraction = null;
    this.cursorErased = false;
    this.pendingAnswer = undefined;
    this.conditionReplayUntil = -1;
    this.saveDialogMode = null;
    this.saveDialog = null;
    this.inputQueue.clear();
    for (const event of state.inputQueue) this.inputQueue.enqueue(event);
    this.menu = state.menu;
    this.menuFinalized = state.menuFinalized;
    this.menuHeading = state.menuHeading;
    this.menuRequested = state.menuRequested;
    if (state.menuGate !== undefined) this.menuInteractionGate = state.menuGate;
    if (state.releaseGate !== undefined) this.keyReleaseGate = state.releaseGate;
    for (let i = 0; i < this.objects.length; i++)
      Object.assign(this.objects[i]!, state.objectExtras[i]!);
    // Authentic restore rebinds object references and may load a discarded view.
    // Harness restoration retains the recorded cache, including its discard order.
    this.views.clear();
    for (const [num, view] of views) this.views.set(num, view);
    this.viewOrder.splice(0, this.viewOrder.length, ...state.viewCache.order);
    // The fresh parses hold the file's packed orientation. Put the recorded
    // one back; a recording made before 1.2.6 rebinds each object's loop in
    // object order instead, which reproduces a single alias but not a longer
    // selection history (docs/fidelity.md F-VIEWS-01).
    if (this.profile.packedViewLoopHeader) {
      const loops = state.viewCache.loops;
      if (loops) {
        for (const [num, view] of views) {
          const recorded = loops[String(num)];
          if (recorded) restoreViewState(view, recorded);
        }
      } else {
        for (const o of this.objects) {
          const view = o.active ? views.get(o.view) : undefined;
          if (view) selectViewCel(view, o.loop, o.cel);
        }
      }
    }
    this.signature = state.gameSignature;
    this.soundPlayback = sound;
    this.playingSound = state.sound?.num ?? null;
    this.soundDoneFlag = state.sound?.doneFlag ?? null;
    // The patch counter is session state: the recorded stream folds the same
    // patches before this restore, so the count must land, not accumulate.
    this.patchGen = state.patchGeneration;
    // The recorded state had no parked pass: neither should the engine,
    // whatever a setup image's continuation applied before this ran.
    const continuation = state.continuation;
    if (continuation === null) {
      this.pendingLogic = null;
      this.parkedClockWait = false;
      this.unendingPass = false;
      this.modals.length = 0;
      this.persistentWindow = null;
      this.pendingInteraction = null;
      this.pendingAnswer = undefined;
      this.conditionReplayUntil = -1;
    } else this.restoreContinuation(continuation);
    this.restoreJoystickState(state.joystick);
    this.presentationDirty = true;
  }

  /**
   * The suspended pass, serialized for a host checkpoint, or null when the
   * engine is not parked at a serializable boundary. A pass parked behind a
   * live host request (a prompt, the selector, a confirmation, room
   * authoring) has no resumable record: its continuation is meaningless
   * without the answer only the host can produce.
   */
  private captureContinuation(): ParkedContinuation | null {
    // A latched stop or an armed parked pass can never masquerade as a
    // checkpoint: the caller refuses the capture and keeps the prior state.
    // serialize() — the synchronous save.game image — never reaches this.
    if (
      this.stopLatch !== null ||
      (this.executionArmed && (this.pendingLogic !== null || this.cycleCursor !== null))
    )
      throw new Error("Instruction debugging requires a completed cycle checkpoint.");
    if (this.pendingLogic === null) return null;
    if (this.parkedClockWait) return null;
    if (this.pendingInteraction !== null && this.pendingInteraction.kind !== "key") return null;
    return {
      frames: this.pendingLogic.map((frame) => ({
        logic: frame.logic,
        pc: frame.pc,
        // The byte hash, not an instance counter: a reloaded engine holding
        // the same files resumes the pass; a patched one cannot.
        hash: fnv1a32(this.container.getResource("logic", frame.logic) ?? EMPTY_BYTES),
      })),
      modals: this.modals.map((m) => {
        switch (m.kind) {
          case "print":
            return {
              kind: "print",
              saved: serializeSavedRect(m.saved, this.text),
              remainingMs: m.remainingMs,
              pauseClock: m.pauseClock,
            };
          case "inventory":
            return {
              kind: "inventory",
              saved: serializeSavedRect(m.saved),
              items: m.items.map((item) => ({ ...item })),
              slots: m.slots.map((slot) => ({ ...slot })),
              selected: m.selected,
              interactive: m.interactive,
            };
          case "menu":
            return {
              kind: "menu",
              saved: serializeSavedRect(m.saved),
              ...(m.native ? { native: { ...m.native } } : {}),
            };
          case "showObj":
            return { kind: "showObj", saved: serializeSavedRect(m.saved, this.text), view: m.view };
          case "showPri":
            return { kind: "showPri" };
          case "shake":
            return {
              kind: "shake",
              steps: m.steps,
              step: m.step,
              elapsedMs: m.elapsedMs,
              palette: m.palette === null ? null : [...m.palette],
            };
          case "dissolve":
            return {
              kind: "dissolve",
              elapsedMs: m.elapsedMs,
              durationMs: m.durationMs,
              skipRows: m.skipRows,
              from: packDissolveFrame(m.from),
            };
        }
      }),
      persistentWindow:
        this.persistentWindow === null
          ? null
          : serializeSavedRect(this.persistentWindow, this.text),
      keyWait:
        this.pendingInteraction?.kind === "key"
          ? {
              condPc: this.pendingInteraction.condPc,
              outcomes: Array.from(this.conditionOutcomes),
              haveKeyPolls: this.haveKeyPolls,
            }
          : null,
    };
  }

  /**
   * Rebuild a parked pass captured by `captureContinuation`. When the
   * container was patched after the snapshot, the parked pass points at
   * superseded bytecode: the windows it held open are peeled back — innermost
   * first — and the next tick starts a fresh pass on the new resources
   * instead of resuming stale code.
   */
  private restoreContinuation(continuation: ParkedContinuation, peel = true): void {
    // Self-clearing so a second application — restoreImage then
    // restoreReplayState on a recorded setup — rebuilds, not duplicates.
    this.pendingLogic = null;
    this.parkedClockWait = false;
    this.unendingPass = false;
    this.passWork = PASS_WORK;
    this.modals.length = 0;
    this.persistentWindow = null;
    this.pendingInteraction = null;
    this.pendingAnswer = undefined;
    this.conditionReplayUntil = -1;
    const stale = continuation.frames.some(
      (frame) =>
        fnv1a32(this.container.getResource("logic", frame.logic) ?? EMPTY_BYTES) !== frame.hash,
    );
    if (stale) {
      // The peel only makes sense when the snapshot's surface — window drawn
      // and all — was restored; preservePresentation replays repaint anyway.
      if (!peel) return;
      this.text.clearWindowOverlay();
      for (let i = continuation.modals.length - 1; i >= 0; i--) {
        const m = continuation.modals[i]!;
        if ("saved" in m) this.text.restore(deserializeSavedRect(m.saved));
      }
      if (continuation.persistentWindow !== null)
        this.text.restore(deserializeSavedRect(continuation.persistentWindow));
      return;
    }
    this.text.clearWindowOverlay();
    this.pendingLogic = continuation.frames.map((frame) => ({
      logic: frame.logic,
      resource: this.loadLogic(frame.logic),
      pc: frame.pc,
    }));
    for (const m of continuation.modals) {
      const serial = ++this.modalSerialCounter;
      switch (m.kind) {
        case "print": {
          const saved = deserializeSavedRect(m.saved);
          if (saved.window !== undefined) {
            stampWindowOverlayOnly(this.text, saved.window, true);
            delete saved.window.erased;
          }
          this.modals.push({
            serial,
            kind: "print",
            saved,
            remainingMs: m.remainingMs,
            pauseClock: m.pauseClock,
          });
          break;
        }
        case "inventory":
          this.modals.push({
            serial,
            kind: "inventory",
            saved: deserializeSavedRect(m.saved),
            items: m.items.map((item) => ({ ...item })),
            slots: m.slots.map((slot) => ({ ...slot })),
            selected: m.selected,
            interactive: m.interactive,
          });
          break;
        case "menu":
          this.modals.push({
            serial,
            kind: "menu",
            saved: deserializeSavedRect(m.saved),
            ...(m.native ? { native: { ...m.native } } : {}),
          });
          break;
        case "showObj": {
          const saved = deserializeSavedRect(m.saved);
          if (saved.window !== undefined) {
            stampWindowOverlayOnly(this.text, saved.window, true);
            delete saved.window.erased;
          }
          this.modals.push({
            serial,
            kind: "showObj",
            saved,
            view: m.view,
          });
          break;
        }
        case "showPri":
          this.modals.push({ serial, kind: "showPri" });
          break;
        case "shake":
          this.modals.push({
            serial,
            kind: "shake",
            steps: m.steps,
            step: m.step,
            elapsedMs: m.elapsedMs,
            palette: m.palette === null ? null : [...m.palette],
          });
          break;
        case "dissolve":
          this.modals.push({
            serial,
            kind: "dissolve",
            elapsedMs: m.elapsedMs,
            durationMs: m.durationMs,
            skipRows: m.skipRows,
            from: unpackDissolveFrame(m.from),
            steps: dissolveSteps(m.elapsedMs, m.durationMs),
          });
          break;
      }
    }
    if (continuation.persistentWindow === null) {
      this.persistentWindow = null;
    } else {
      const saved = deserializeSavedRect(continuation.persistentWindow);
      if (saved.window !== undefined) {
        stampWindowOverlayOnly(this.text, saved.window, true);
        delete saved.window.erased;
      }
      this.persistentWindow = saved;
    }
    if (continuation.keyWait !== null) {
      this.conditionOutcomes.clear();
      for (const [pc, outcome] of continuation.keyWait.outcomes)
        this.conditionOutcomes.set(pc, outcome);
      this.conditionReplayUntil = continuation.keyWait.condPc;
      this.haveKeyPolls = continuation.keyWait.haveKeyPolls;
      this.pendingInteraction = { kind: "key", condPc: continuation.keyWait.condPc };
      this.pendingAnswer = undefined;
    }
  }

  /**
   * Host-initiated save image for an autosave, or null when this cycle
   * boundary is not a safe one to snapshot.
   *
   * Wraps the authentic `save.game` image with the host's screen sequence,
   * text and draw ages, plus the suspended pass when the interpreter is
   * parked at a resumable boundary — an open window or a have.key wait — so
   * the checkpoint restores the identical instruction. Snapshots still need
   * a safe boundary:
   *
   * - A suspended host request (a prompt, the selector, a confirmation, room
   *   authoring) owns an answer only the host can produce; the snapshot is
   *   refused and retried on a later tick.
   * - Full-screen text mode owns the surface the same way.
   * - Before any room has drawn (boot, or the gap inside a room transition),
   *   the image would restore to a blank screen.
   *
   * The caller skips this tick and tries the next one.
   */
  autosaveImage(): Uint8Array | null {
    return this.captureHostImage(false);
  }

  /** Create can capture an undrawn return point without publishing Play progress. */
  private captureHostImage(allowUndrawn: boolean, leavePass = false): Uint8Array | null {
    const leaving = leavePass && this.unendingPassWaiting();
    if (this.hostRoomEntryPending) return null;
    if (this.messageUpdatePending && !leaving) return null;
    // Window and parked-pass state travels in the continuation record. A
    // boundary it cannot describe — a live host request, or surface-owning
    // state without a parked pass to resume — still refuses the snapshot.
    // A record arms only once its call threw HostWait, so a snapshot taken
    // re-entrantly from a synchronous host callback stays allowed.
    const continuation = this.captureContinuation();
    if (continuation === null) {
      if (this.pendingLogic !== null && !leaving) return null;
      if (this.pendingInteraction !== null) return null;
      if (this.modal !== null || this.persistentWindow !== null) return null;
    }
    if (this.textMode || !this.hostScreenRecorded) return null;
    // Nothing to resume before the first room has drawn. The shadow record
    // is the witness rather than the game's replay: a game that blocks the
    // script buffer (f7, the demo pack does) records no replay pairs at all,
    // and a resumed one has the sequence that rebuilt its screen but no
    // show.pic of its own yet.
    if (!allowUndrawn && this.hostReplay.length === 0 && !this.pictureShown) return null;
    // The host envelope wraps save.game's own image with the shadow record:
    // every load and draw since the room began, including the ones f7 kept out
    // of the game's sequence, so the resume rebuilds the room the game drew
    // while the game's replay and capacity come back untouched. A shadow that
    // overflowed cannot rebuild it.
    if (this.hostReplayOverflow) return null;
    return encodeHostImage(
      this.serialize(true),
      this.hostReplay,
      {
        ...(this.joystickState() ? { joystick: this.joystickState()! } : {}),
        ...(this.pcWalkTarget
          ? { pcWalkTarget: [this.pcWalkTarget[0], this.pcWalkTarget[1]] as [number, number] }
          : {}),
        cells: this.text.cells,
        written: this.text.written,
        seq: this.text.seq,
        pixelCover: this.text.pixelCover,
        ...(this.text.hasTitleFill && this.text.titleFill.some((s) => s !== 0)
          ? { titleFill: this.text.titleFill.slice() }
          : {}),
        draws: this.objects.map(({ drawSeq, drawnX, drawnY, drawnWidth, drawnHeight }) => ({
          drawSeq,
          drawnX,
          drawnY,
          drawnWidth,
          drawnHeight,
        })),
      },
      continuation,
      this.amigaRegion,
    );
  }

  /**
   * Host-driven restore, for resuming an autosave after a page reload. The
   * bytecode path (`applyRestore`) aborts the continuation of the logic that
   * issued restore.game; there is no activation on the stack when the HOST
   * restores, so the abort is caught here, exactly as `reenterRoom` catches
   * the unwind `newRoom` throws.
   *
   * Decode and validate the checkpoint before replacing the live game state.
   */
  restoreImage(bytes: Uint8Array, options: { preservePresentation?: boolean } = {}): void {
    this.assertExecutionBoundary();
    const { image, screen, presentation, continuation, amigaRegion } = decodeHostImage(bytes);
    // Run the same restore against disposable state and a silent host first.
    // This validates both packet grammar and referenced resources before the
    // live engine or host sees any mutation, without a second replay parser.
    const candidate = new Engine(this.container, SILENT_HOST, this.dictionary, {
      profile: this.profile,
      pcDisplay: this.pcDisplay,
      adoptDeclaredScriptSize: this.adoptsDeclaredScriptSize,
      replayBehavior: this.replayBehavior,
      legacyRoomMemory: this.legacyRoomMemory,
    });
    try {
      candidate.applyRestore(image, screen);
    } catch (e) {
      if (!(e instanceof ContinuationAbort)) throw e;
    }
    if (continuation) {
      // The candidate shares the container, so the byte hashes match the live
      // engine's view exactly; this exercises the same restore-or-peel
      // decision and validates every referenced logic resource before any
      // live mutation.
      candidate.restoreContinuation(continuation, !options.preservePresentation);
    }
    this.pristine = false;
    try {
      this.applyRestore(image, screen);
    } catch (e) {
      if (!(e instanceof ContinuationAbort)) throw e;
    }
    this.amigaRegion = amigaRegion ?? "ntsc";
    if (presentation) {
      this.textMode = false; // Host snapshots are taken only in graphics mode.
      this.text.cells.set(presentation.cells);
      this.text.written.set(presentation.written);
      this.text.seq = presentation.seq;
      this.text.restoreTitleFill(presentation.titleFill);
      this.text.restorePixelCover(presentation.pixelCover);
      for (let i = 0; i < this.objects.length; i++)
        Object.assign(this.objects[i]!, presentation.draws[i]!);
      // Parser edits are transient, as in an authentic restore; redraw the
      // engine-owned controls over the restored game captions.
      if (!options.preservePresentation) {
        this.drawStatus();
        this.drawInputRow();
      }
      this.host.setTextMode?.(false);
    }
    // The parked pass restores after presentation: a patch-mismatched
    // continuation peels its windows back onto the snapshot's surface.
    if (continuation) this.restoreContinuation(continuation, !options.preservePresentation);
    this.restoreJoystickState(presentation?.joystick);
    this.pcWalkTarget =
      this.profile.clickMove === "none" && presentation?.pcWalkTarget
        ? [presentation.pcWalkTarget[0], presentation.pcWalkTarget[1]]
        : null;
    this.restoreRevealOwed = false;
    this.screenShown = true;
    // Host authoring: the checkpoint's own boot block already ran, so the
    // installed LOGIC 0's script.size never runs again on this resume.
    this.raiseToAuthoredScriptFloor();
  }

  /**
   * Restore from a save-file image (spec "Restore action outcomes"): replace
   * game-visible state, reset transient caches and replay the recorded
   * resource sequence with recording disabled, rebind object views and refresh
   * presentation, then abort the current continuation. The room's logic is NOT
   * re-run: the screen comes from the replay sequence, not from room re-entry.
   * A host resume passes the autosave's screen sequence to rebuild from.
   * restore.game itself (`reveal`) ends in the Amiga/IIgs dissolve, from the
   * screen the restore found to the restored one.
   */
  applyRestore(
    image: Uint8Array,
    screen: readonly ReplayPair[] | null = null,
    reveal = false,
  ): never {
    const s = decodeSave(image, this.profile);
    const revealFrom =
      reveal && this.profile.showPictureReveal !== "instant" ? this.composedVisual() : null;
    this.saveDescription = s.description;
    // A confirmation the restore replaces took its erased cursor with it;
    // the input row redraws below with the cursor back.
    this.cursorErased = false;
    this.statusRefreshRequested = false;
    this.inputQueue.clear();
    this.pendingController = null;
    this.pendingLogic = null;
    // A suspended selector's covered cells come back before the image lands.
    if (this.pendingInteraction?.kind === "saveDialog") {
      const dialog = this.pendingInteraction.dialog;
      dialog.text.restore(dialog.saved);
    }
    this.pendingInteraction = null;
    this.pendingAnswer = undefined;
    this.pcWalkTarget = null;
    this.conditionReplayUntil = -1;
    this.saveDialogMode = null;
    this.saveDialog = null;
    this.stopSound();

    // 1. Scalar, signature, parser, object, inventory, replay, logic-resume,
    //    display and session state. The signature area belongs to the state
    //    block restore reads back wholesale, so a game that issues set.game.id
    //    only on its boot pass keeps its save namespace through a restore or a
    //    host resume (docs/fidelity.md, "Game signature across restore").
    const signatureEnd = s.signature.indexOf(0);
    this.signature = String.fromCharCode(
      ...s.signature.subarray(0, signatureEnd < 0 ? s.signature.length : signatureEnd),
    );
    this.vars.set(s.vars);
    this.flags.set(s.flags);
    this.timerTicks = s.timerTicks;
    this.clockRemainderMs = 0;
    this.horizon = s.horizon;
    this.blockRect = s.blockEnabled
      ? { left: s.blockLeft, top: s.blockTop, right: s.blockRight, bottom: s.blockBottom }
      : null;
    this.directionCoupling = s.directionCoupling;
    this.lastPicture = s.lastPicture;
    this.scriptCapacity =
      s.replayCapacity ||
      (this.legacyRoomMemory ? AUTHORED_SCRIPT_BUFFER_PAIRS : DEFAULT_SCRIPT_BUFFER_PAIRS);
    this.replayCheckpoint = s.replayCheckpoint;
    // Layouts without the gate words (3.002.086 and earlier, Amiga, IIgs)
    // leave the live gates alone: the original's block 1 does not reach them
    // (docs/fidelity.md "PC state and objects").
    const gates = this.replayBehavior === "1.2.5" || block1CarriesGates(this.profile);
    if (gates) this.menuInteractionGate = s.menuGate;
    this.keymap.clear();
    for (const entry of s.keyMap) {
      if (entry.rawKey !== 0 || entry.status !== 0) this.keymap.set(entry.rawKey, entry.status);
    }
    for (let i = 0; i < this.strings.length; i++) this.strings[i] = s.strings[i] ?? "";
    this.textFg = s.textFg;
    this.textBg = s.textBg;
    this.inputAccepted = s.inputEnabled !== 0;
    this.inputRow = s.inputRow;
    this.inputPrompt = s.promptChar === 0 ? "" : String.fromCharCode(s.promptChar);
    this.statusEnabled = s.statusEnabled !== 0;
    this.statusRow = s.statusRow;
    this.displayBaseRow = s.displayBaseRow;
    if (gates) this.keyReleaseGate = s.releaseGate;
    for (let num = 0; num < this.objects.length; num++) {
      const o = this.objects[num]!;
      applyObjectRecord(o, s.objects[num]);
      // A host image's record counts follow the loaded view, not the
      // binding; the view rebinding below refills them for every bound object.
      if (screen !== null) o.loopCount = o.celCount = 0;
      // Original restore rebuilds drawn followers with a fresh retry delay.
      // Host history carries an exact saved boundary instead (fidelity.md,
      // "Original save and restart audit").
      if (screen === null && o.update && o.active && o.motionMode === MOTION_FOLLOW)
        o.paramBank[2] = 255;
      // The rebuilt screen shows each object where the save left it, so that
      // is the rectangle its next erase restores, not where it stood before.
      this.stampDraw(o);
    }
    const entryCount = this.inventoryMetadata().entryCount;
    const itemStride = this.profile.inventoryEntryBytes;
    for (let item = 0; item < entryCount; item++) {
      this.itemLocations[item] = s.inventory[item * itemStride + 2] ?? 0;
    }
    this.replay.length = 0;
    for (const pair of s.replay.slice(0, s.replayActive)) this.replay.push({ ...pair });
    // The screen is rebuilt from the host's sequence when the image came with
    // one (every load and draw since the room began, f7 or not); the game's
    // own replay and capacity are the image's, untouched. Either way the
    // sequence that rebuilt the screen is the shadow the next autosave carries.
    const sequence = screen ?? this.replay;
    this.hostReplay.length = 0;
    for (const pair of sequence) this.hostReplay.push({ ...pair });
    this.hostReplayOverflow = false;
    this.parsedWords = [];
    this.parsedWordTexts = [];
    this.parserCount = 0;
    this.lastInputLine = "";
    // The reconstruction ends in CancelLine; the echo buffer lies outside the
    // save blocks and survives (docs/fidelity.md "Persistence verdicts",
    // F-persistence-03).
    this.editLine = "";
    if (this.replayBehavior === "1.2.5") this.acceptedLine = "";
    this.controllers.fill(0);
    // The authentic restore tail clears controllers explicitly, rewrites the
    // machine vars on builds whose RestoreGame does so (PC 2.903..3.002.149),
    // and sets f12; f2/f4 die at the next cycle top and v19 is never written
    // (docs/fidelity.md "Persistence verdicts", F-persistence-03). A
    // host restore — history or autosave replay — reproduces the recorded
    // state exactly instead.
    if (screen === null && this.profile.restoreRewritesMachineState) {
      this.vars[20] = 0;
      this.vars[26] = this.monitorType;
      if ((this.host.soundDevice?.() ?? 1) === 0) {
        this.vars[22] = 1;
      } else {
        this.vars[22] = 3;
        this.flags[11] = 1;
      }
    }

    // 2. Reset transient caches and replay the saved sequence.
    this.replaySequence(s.logicResume, sequence, screen !== null);
    if (screen === null) {
      // The reconstruction ends by showing the picture buffer. A host restore
      // keeps its own bookkeeping: an undrawn checkpoint stays undrawn.
      if (this.replayBehavior !== "1.2.5") this.pictureShown = true;
      this.flags[F_RESTORED] = 1;
      // The game's own restore.game ends in EnableAllItems; a host restore
      // reinstates the recorded menu afterwards.
      if (this.replayBehavior !== "1.2.5") this.enableAllMenuItems();
    }

    // 3. Rebind object views and refresh picture, objects, status and input.
    this.rebindObjectViews(screen !== null);
    this.presentationDirty = true;
    this.updateEgoVisibility();
    this.modals.length = 0;
    this.persistentWindow = null;
    if (!this.textMode) {
      this.text.clear();
      this.drawStatus();
      this.drawInputRow();
    }
    this.host.clearText?.();
    this.dissolveFrom = null;
    if (revealFrom !== null) this.startDissolve(revealFrom);

    // 4. Abort the current continuation and re-enter logic in this cycle.
    throw new ContinuationAbort(true);
  }

  /**
   * Execute the replay sequence (spec "Resource replay sequence"): stop sound,
   * reset room resource caches, disable recording, run the pairs in order,
   * then re-enable recording. Replayed operations therefore append no
   * duplicates. Kinds 6 and 7 use the ordinary ordered-discard rule, so a
   * later pair may load the same resource again and establish a new order.
   */
  private replaySequence(
    resume: readonly LogicResumeRecord[],
    pairs: readonly ReplayPair[],
    history: boolean,
  ): void {
    this.playingSound = null;
    this.soundDoneFlag = null;
    this.soundPlayback = null;
    this.sounds.clear();
    const globalLogic = this.logics.get(0);
    const globalScanStart = this.scanStart.get(0);
    this.logics.clear();
    this.pictures.clear();
    this.pictureOrder.length = 0;
    this.views.clear();
    this.viewOrder.length = 0;
    this.scanStart.clear();
    // Original cache reset retains the global logic head. Resume records
    // supply offsets only when a replay pair loads a logic (fidelity.md,
    // "Original save and restart audit").
    if (!history && globalLogic) {
      this.logics.set(0, globalLogic);
      if (globalScanStart !== undefined) this.scanStart.set(0, globalScanStart);
    }
    this.surface.reset();
    this.stampMask.fill(0);
    this.pictureShown = false;
    this.hostScreenRecorded = true;

    const recording = this.replayRecording;
    this.replayRecording = false;
    try {
      for (let i = 0; i < pairs.length; i++) {
        const pair = pairs[i]!;
        switch (pair.kind) {
          case REPLAY_LOAD_LOGIC:
            this.loadLogic(pair.value);
            this.scanStart.set(pair.value, resumeOffsetFor(resume, pair.value));
            break;
          case REPLAY_LOAD_VIEW:
            this.loadView(pair.value);
            break;
          case REPLAY_LOAD_PICTURE:
            this.loadPicture(pair.value);
            break;
          case REPLAY_LOAD_SOUND:
            this.loadSound(pair.value);
            break;
          case REPLAY_DRAW_PICTURE:
            this.drawPicture(pair.value);
            break;
          case REPLAY_DISCARD_PICTURE:
            this.discardPicture(pair.value);
            break;
          case REPLAY_DISCARD_VIEW:
            this.discardView(pair.value);
            break;
          case REPLAY_OVERLAY_PICTURE:
            this.overlayPicture(pair.value);
            break;
          case REPLAY_DISCARD_SOUND:
            this.discardSound(pair.value);
            break;
          case REPLAY_ADD_TO_PIC: {
            // A four-pair packet: (5,0) then (view, loop), (cel, left_x),
            // (baseline_y, packed_priority_control).
            const a = pairs[i + 1];
            const b = pairs[i + 2];
            const c = pairs[i + 3];
            if (!a || !b || !c) throw new RangeError("replay transient-cel packet is truncated");
            this.addToPic(
              a.kind,
              a.value,
              b.kind,
              b.value,
              c.kind,
              (c.value >> 4) & 0x0f,
              c.value & 0x0f,
            );
            i += 3;
            break;
          }
          default:
            throw new RangeError(`unknown replay pair kind ${pair.kind}`);
        }
      }
      // Host history restores an exact loaded set; an authentic save's
      // unmatched resume records do not issue extra resource loads.
      if (history && this.profile.saveBlocks >= 5) {
        this.logics.clear();
        this.scanStart.clear();
        for (const record of resume) {
          this.loadLogic(record.logic);
          this.scanStart.set(record.logic, record.offset);
        }
      }
    } finally {
      this.replayRecording = recording;
    }
  }

  /**
   * Rebuild every object's view references from the loaded view resource: the
   * saved view, loop and cel numbers are kept, and the loop/cel counts and cel
   * dimensions come from the resource (spec, block 2).
   */
  private rebindObjectViews(exactHistory: boolean): void {
    for (const o of this.objects) {
      if (!o.active && o.view === 0) continue;
      const view =
        this.views.get(o.view) ??
        (this.container.getResource("view", o.view) ? this.loadView(o.view) : null);
      if (!view) continue;
      if (o.loop >= view.loops.length) o.loop = 0;
      const loop = view.loops[o.loop];
      if (loop && o.cel >= loop.cels.length) o.cel = 0;
      // Restore rebinds the saved packed loop before presentation; this is
      // selection, separate from dimensions (docs/fidelity.md, F-VIEWS-01).
      if (this.profile.packedViewLoopHeader) selectViewCel(view, o.loop, o.cel);
      this.updateCelSize(o, !exactHistory);
    }
  }

  /**
   * The game's decoded inventory metadata: the runtime payload that becomes
   * save block 3, its three-byte entry count, and the drawable-object record
   * count block 2 uses (maximum object index plus one).
   */
  private inventoryMetadata(): { payload: Uint8Array; entryCount: number; objectRecords: number } {
    if (this.inventoryMetaCache) return this.inventoryMetaCache;
    const decoded = this.decodedInventoryFile();
    if (!decoded) {
      return (this.inventoryMetaCache = {
        payload: new Uint8Array(0),
        entryCount: 0,
        // Without metadata the profile's own record count applies.
        objectRecords: 21,
      });
    }
    const tableSize = decoded[0]! | (decoded[1]! << 8);
    const headerBytes = this.profile.inventoryHeaderBytes;
    const objectRecords =
      this.maxDrawnObjectsCount !== null
        ? this.maxDrawnObjectsCount
        : headerBytes >= 3
          ? decoded[2]! + 1
          : 21;
    return (this.inventoryMetaCache = {
      payload: decoded.subarray(headerBytes),
      entryCount: Math.floor(tableSize / this.profile.inventoryEntryBytes),
      objectRecords,
    });
  }

  /** The OBJECT metadata file, decoded per the profile's storage rule. */
  private decodedInventoryFile(): Uint8Array | null {
    const payload = this.container.files.get("OBJECT");
    if (!payload || payload.length < 3) return null;
    return decodeInventoryFile(payload, this.profile);
  }

  /** Initial inventory locations from the game metadata (boot and restart). */
  private initInventory(): void {
    this.itemLocations.fill(0);
    const meta = this.inventoryMetadata();
    const stride = this.profile.inventoryEntryBytes;
    for (let item = 0; item < meta.entryCount; item++) {
      this.itemLocations[item] = meta.payload[item * stride + 2] ?? 0;
    }
  }

  /** Advance the script-visible clock (v11..v14) from injected elapsed time. */
  advanceClock(milliseconds: number): void {
    if (!Number.isFinite(milliseconds) || milliseconds < 0)
      throw new RangeError("Elapsed game time must be finite and nonnegative.");
    if (
      this.terminated ||
      this.executionFault !== null ||
      this.timerPaused ||
      this.stopLatch !== null ||
      this.resumedSequence !== null ||
      this.yieldedExecution
    )
      return;
    if (this.joyObserved) this.joyClockMs += milliseconds;
    const modal = this.modal;
    if (modal !== null) {
      if (modal.kind === "print" && modal.remainingMs !== null) {
        modal.remainingMs -= milliseconds;
        if (modal.remainingMs <= 1e-7) {
          this.closeModal();
          // A timed restart or quit prompt accepts when its time runs out;
          // the next tick applies the answer (F-persistence-prompt-modes).
          // Expiry also replaces a delivered key the timed wait would drop.
          const pending = this.pendingInteraction;
          if (pending?.kind === "confirm" && pending.timed && pending.modalSerial === modal.serial)
            this.pendingAnswer = AGI_KEY.ENTER;
        }
      }
      if (modal.kind === "shake") this.advanceShake(milliseconds);
      if (modal.kind === "dissolve") this.advanceDissolve(modal, milliseconds);
      // Modal presentation suspends scripts, not timer counters. Explicit
      // pause and save selectors are handled by timerPaused above.
      // docs/fidelity.md: original-scheduler-and-modal-timing
    }
    // A suspended host interaction is a genuine wait, not a clock busy-loop.
    if (
      modal === null &&
      this.pendingLogic !== null &&
      this.pendingInteraction === null &&
      !this.unendingPass
    )
      this.clockWaitMs += milliseconds;
    if (this.profile.frameTiming === "booter-int1c") {
      this.advanceBooterClock(milliseconds);
      this.observePhase("clock", null);
      return;
    }
    const elapsed = this.clockRemainderMs + milliseconds;
    const secondMs = this.timing.gameSecondMs;
    let seconds = Math.floor((elapsed + 1e-7) / secondMs);
    this.clockRemainderMs = Math.max(0, elapsed - seconds * secondMs);
    while (seconds-- > 0) {
      this.vars[11] = this.vars[11]! + 1;
      if (this.vars[11]! >= 60) {
        this.vars[11] = 0;
        this.vars[12] = this.vars[12]! + 1;
      }
      if (this.vars[12]! >= 60) {
        this.vars[12] = 0;
        this.vars[13] = this.vars[13]! + 1;
      }
      if (this.vars[13]! >= 24) {
        this.vars[13] = 0;
        this.vars[14] = this.vars[14]! + 1;
      }
    }
    // One call is one clock phase: the elapsed advance completes, then a
    // requested stop latches before anything else can run.
    this.observePhase("clock", null);
  }

  /**
   * shake.screen (docs/fidelity.md "Original shake.screen and picture reveal"): the action parks
   * the pass on a shake modal that the clock ends; sound and the game clock
   * keep running and keys wait. An operand of 0 makes the original loop
   * 65,536 times (hours); the engine skips it as a divergence on unusual input.
   */
  private startShake(count: number): void {
    if (count === 0) return;
    const plan = shakePlan(this.profile);
    this.modals.push({
      serial: ++this.modalSerialCounter,
      kind: "shake",
      steps: count * plan.stepsPerUnit,
      step: 0,
      elapsedMs: 0,
      palette: plan.randomPalette ? this.shakePalette() : null,
    });
  }

  /** Sixteen IIgs colours from sixteen draws of the game RNG (shakeseg+0x003c). */
  private shakePalette(): number[] {
    return Array.from({ length: 16 }, () => iigsShakeColour(this.randomByte()));
  }

  /**
   * Advance the open shake by elapsed time. Tick-timed steps end where the
   * timer increments: `clockRemainderMs` still holds the phase before this
   * advance, so the crossings are counted from it.
   */
  private advanceShake(milliseconds: number): void {
    const m = this.modal;
    if (m?.kind !== "shake") return;
    const plan = shakePlan(this.profile);
    let ends: number;
    if (plan.stepMs !== null) {
      m.elapsedMs += milliseconds;
      ends = Math.floor((m.elapsedMs + 1e-7) / plan.stepMs);
      m.elapsedMs -= ends * plan.stepMs;
    } else {
      const tickMs = this.timing.timerIncrementMs;
      const phase = this.clockRemainderMs % tickMs;
      ends = Math.floor((phase + milliseconds + 1e-7) / tickMs);
    }
    while (ends-- > 0) {
      m.step++;
      if (m.step >= m.steps) {
        this.closeModal();
        return;
      }
      if (plan.randomPalette) m.palette = this.shakePalette();
    }
  }

  /**
   * Start the picture dissolve when the profile has one (docs/fidelity.md
   * "Original picture dissolve"): the pass parks on a modal that the clock
   * ends, like a shake. `from` is the screen it starts from; the presentation
   * shows it in every cell the register has not reached.
   */
  private startDissolve(from: Uint8Array | null): void {
    const run = dissolveRun(
      this.profile.showPictureReveal,
      { displayBaseRow: this.displayBaseRow, statusEnabled: this.statusEnabled },
      this.amigaRegion,
    );
    if (run === null) return;
    this.modals.push({
      serial: ++this.modalSerialCounter,
      kind: "dissolve",
      elapsedMs: 0,
      durationMs: run.durationMs,
      skipRows: run.skipRows,
      from: from ?? this.composedVisual(),
      steps: 0,
    });
  }

  /** What the screen shows now: the composed frame, or black before any picture. */
  private composedVisual(): Uint8Array {
    if (!this.screenShown) return new Uint8Array(SCREEN_WIDTH * 168);
    this.ensurePresentationCurrent();
    return this.cachedVisual.slice();
  }

  private advanceDissolve(m: Extract<Modal, { kind: "dissolve" }>, milliseconds: number): void {
    m.elapsedMs += milliseconds;
    const steps = dissolveSteps(m.elapsedMs, m.durationMs);
    if (steps !== m.steps) {
      m.steps = steps;
      this.presentationDirty = true;
    }
    if (m.elapsedMs >= m.durationMs - 1e-7) this.closeModal();
  }

  /** The open shake's display, or null when no shake is running. */
  get shakeFrame(): ShakeFrame | null {
    const m = this.modal;
    if (m?.kind !== "shake") return null;
    const [dx, dy] = shakePlan(this.profile).offsets[
      m.step % shakePlan(this.profile).offsets.length
    ]!;
    return { dx, dy, palette: m.palette };
  }

  /**
   * 2.001 TimerInt (docs/fidelity.md "PC booter clock"): every unpaused BIOS
   * tick advances the 32-bit tick count, and every 18th tick UpdateClock
   * rewrites v11..v14 from it as s = floor((ticks * 10 mod 2^32) / 182)
   * seconds, overwriting whatever the script stored there.
   */
  private advanceBooterClock(milliseconds: number): void {
    const tickMs = this.timing.timerIncrementMs;
    const elapsed = this.clockRemainderMs + milliseconds;
    let ticks = Math.floor((elapsed + 1e-7) / tickMs);
    this.clockRemainderMs = Math.max(0, elapsed - ticks * tickMs);
    while (ticks-- > 0) {
      this.timerTicks = (this.timerTicks + 1) >>> 0;
      if (++this.booterClockPhase < 18) continue;
      this.booterClockPhase = 0;
      const s = Math.floor(((this.timerTicks * 10) % 2 ** 32) / 182);
      this.vars[11] = s % 60;
      this.vars[12] = Math.floor(s / 60) % 60;
      this.vars[13] = Math.floor(s / 3600) % 24;
      this.vars[14] = Math.floor(s / 86400) & 0xff;
    }
  }

  /** Advance one independent sound heartbeat, including during modal waits. */
  soundTick(): void {
    if (
      this.stopLatch !== null ||
      this.resumedSequence !== null ||
      this.yieldedExecution ||
      this.executionFault !== null
    )
      return;
    if (!this.soundPlayback) return;
    const tick = this.soundPlayback.tick(
      this.flags[F_SOUND_ENABLED] !== 0,
      this.host.soundAttenuation?.() ?? this.vars[23]!,
    );
    if (this.host.soundTickOutput) {
      const outputs = tick.complete
        ? [...tick.outputs, ...this.soundPlayback.stop()]
        : tick.outputs;
      this.host.soundTickOutput(outputs, tick.complete);
      if (tick.complete) this.stopSound(false);
    } else {
      for (const output of tick.outputs) this.host.soundOutput?.(output);
      if (tick.complete) this.stopSound();
    }
    this.observePhase("sound", null);
  }

  private loadSound(num: number): void {
    if (this.sounds.has(num)) return;
    const payload = this.container.getResource("sound", num);
    if (!payload) throw new Error(`sound resource ${num} not in container`);
    this.sounds.set(num, payload);
  }

  /**
   * stop.sound state teardown, shared with pause (spec: pause stops sound);
   * the host also calls it before changing audio devices.
   */
  stopSound(present = true): void {
    if (this.stopLatch !== null) return; // sound state is frozen while stopped
    if (this.playingSound === null) return;
    const silence = this.soundPlayback?.stop() ?? [];
    if (present) for (const output of silence) this.host.soundOutput?.(output);
    if (this.soundDoneFlag !== null) this.flags[this.soundDoneFlag] = 1;
    this.playingSound = null;
    this.soundDoneFlag = null;
    this.soundPlayback = null;
    if (present) this.host.stopSound?.();
  }

  /**
   * add.to.pic: draw the selected loaded cel into the persistent picture
   * surface at (x, baseline y) with the given priority, then — classic
   * control/margin semantics — outline a control box in color `margin` when
   * margin is 0..3, bounded by the cel and baseline's priority band. The entry
   * points record a four-pair transient-cel packet so restore can reproduce the draw; replay
   * calls this one directly, with recording already disabled.
   */
  private addToPic(
    viewNum: number,
    loop: number,
    cel: number,
    x: number,
    y: number,
    priority: number,
    margin: number,
  ): void {
    const view = this.loadView(viewNum);
    if (this.profile.packedViewLoopHeader) selectViewCel(view, loop, cel);
    const c = celForBlitting(view, loop, cel);
    if (!c) throw new Error(`view ${viewNum} loop ${loop} cel ${cel} out of range`);
    // Verified on 2.936 and 3.002.086: AddToPic stores x/y into a scratch entry
    // with pri=15, IGNRHRZ and IGNROBJS and runs FindPosn before objinpic
    // (docs/fidelity.md, F-VIEWS-03). Verified on 2.440, 2.936 and 3.002.086:
    // AddToPic packs (margin << 4) | priority into a byte, auto-derives priority
    // when the low nibble is 0, and gates the control box on packed <= 0x3f
    // (docs/fidelity.md "Original add.to.pic control box", F-VIEWS-04, F-VIEWS-09).
    [x, y] = this.relocateAddToPic(x, y, c.width, c.height);
    let packed = (priority & 0xff) | ((margin & 0x0f) << 4);
    if ((packed & 0x0f) === 0 && this.profile.addToPicBandForZeroPriority) {
      packed |= priorityForY(y, this.priorityBase) & 0x0f;
    }
    drawCel(this.surface, c, x, y, {
      priority: packed & 0x0f,
      clipInPlaceAndMaskPriority: this.profile.originalCelBlitClippingAndPriorityMask,
      controlScanFallbackPriority: this.profile.presentation === "pc" ? null : 4,
      onPixel: (pixel) => {
        this.text.maskPicturePixel(pixel, this.displayBaseRow, this.text.seq);
        this.text.dropPicturePixelOverlay(pixel, this.displayBaseRow);
        this.stampMask[pixel] = 1;
      },
    });
    if (packed <= 0x3f && y >= 0 && y < SCREEN_HEIGHT) this.stampControlBox(x, y, c, packed >> 4);
    this.presentationDirty = true;
  }

  /**
   * FindPosn spiral for add.to.pic's scratch animation entry (pri=15,
   * IGNRHRZ, IGNROBJS: only screen bounds are tested; docs/fidelity.md,
   * F-VIEWS-03).
   */
  private relocateAddToPic(x: number, y: number, width: number, height: number): [number, number] {
    if (x >= 0 && x + width <= SCREEN_WIDTH && y >= height - 1 && y < SCREEN_HEIGHT) {
      return [x, y];
    }
    const originX = x;
    const originY = y;
    let leg = 1;
    let remaining = 1;
    let direction = 0;
    const deltas = [
      [-1, 0],
      [0, 1],
      [1, 0],
      [0, -1],
    ] as const;
    const radius =
      Math.max(
        Math.abs(originX),
        Math.abs(originX - 159),
        Math.abs(originY),
        Math.abs(originY - 167),
      ) + 1;
    const limit = (radius * 2 + 1) ** 2;
    for (let i = 0; i < limit; i++) {
      if (x >= 0 && x + width <= SCREEN_WIDTH && y >= height - 1 && y < SCREEN_HEIGHT) {
        return [x, y];
      }
      x += deltas[direction]![0];
      y += deltas[direction]![1];
      if (--remaining === 0) {
        direction = (direction + 1) % 4;
        if (direction === 0 || direction === 2) leg++;
        remaining = leg;
      }
    }
    return [originX, originY];
  }

  /**
   * A margin below four outlines a control box in the priority screen: the
   * baseline row, both side columns and a top row. The box is as tall as the
   * run of rows sharing the baseline's priority band, capped at the cel height
   * (docs/fidelity.md, "Original add.to.pic control box"). On PC builds, the
   * top-row 8086 `loop` sets CL = (width - 2) & 0xff and increments DI before
   * each write, wrapping CX for width <= 2 (F-VIEWS-12); 68000 Amiga (`bmi`)
   * and 65816 IIgs (`bmi`) skip the top inner span when width <= 2.
   */
  private stampControlBox(
    x: number,
    y: number,
    cel: { width: number; height: number },
    margin: number,
  ): void {
    const band = priorityForY(y, this.priorityBase);
    let rows = 1;
    while (rows <= y && priorityForY(y - rows, this.priorityBase) === band) rows++;
    rows = Math.min(rows, cel.height);
    const left = x;
    const right = x + cel.width - 1;
    const stamp = (px: number, py: number): void => {
      if (px >= 0 && px < SCREEN_WIDTH && py >= 0) {
        const pixel = py * SCREEN_WIDTH + px;
        this.surface.priority[pixel] = margin;
        this.text.dropPicturePixelOverlay(pixel, this.displayBaseRow);
      }
    };
    for (let px = left; px <= right; px++) stamp(px, y);
    for (let up = 1; up < rows; up++) {
      stamp(left, y - up);
      stamp(right, y - up);
    }
    if (rows > 1) {
      if (this.profile.presentation === "pc") {
        const cl = (cel.width - 2) & 0xff;
        const count = cl === 0 ? 0x10000 : cl;
        let di = ((y - rows + 1) * SCREEN_WIDTH + left) & 0xffff;
        for (let i = 0; i < count; i++) {
          di = (di + 1) & 0xffff;
          if (di < this.surface.priority.length) {
            this.surface.priority[di] = margin;
          }
        }
      } else {
        for (let px = left + 1; px < right; px++) stamp(px, y - rows + 1);
      }
    }
  }

  /**
   * Text and graphics share one screen in the interpreters. Erasing or
   * redrawing a cel restores the pixels saved when it was drawn, so text
   * written over the cel since then is gone; text older than the draw was
   * saved with the background and stays (hideTextUnderScreenObjects hides it
   * meanwhile). Mask newer text pixels in the saved rectangle. A
   * Mother Goose demonstration relies on this when it redraws its speech
   * bubble over stale words.
   */
  private restoreBehind(o: ScreenObject): void {
    // The rectangle the interpreter restores is the one it saved at the draw,
    // not where the object stands now: position and reposition move x/y
    // before the erase that follows them.
    const drawn = o.drawnWidth > 0;
    const x = drawn ? o.drawnX : o.x;
    const y = drawn ? o.drawnY : o.y;
    const width = drawn ? o.drawnWidth : o.width;
    const height = drawn ? o.drawnHeight : o.height;
    this.text.coverPicture(x, y - height + 1, x + width - 1, y, this.displayBaseRow, o.drawSeq);
  }

  /** Record what the cel covers from this draw on: text written later lies on top of it. */
  private stampDraw(o: ScreenObject): void {
    o.drawSeq = this.text.seq;
    this.stampDrawn(o);
  }

  private stampDrawn(o: ScreenObject): void {
    o.drawnX = o.x;
    o.drawnY = o.y;
    o.drawnWidth = o.width;
    o.drawnHeight = o.height;
  }

  /**
   * Only the final visible cel owns a picture pixel. It hides older text
   * and overlays for this frame; the underlying screen text keeps its age.
   */
  private hideTextUnderScreenObjects(ownership: Uint16Array): void {
    const windowOverlay = this.cachedWindowOverlay;
    const displayTopPx = this.displayBaseRow * 8 * (TEXT_COLS * 8);
    const count = Math.min(ownership.length, (windowOverlay.length - displayTopPx) / 2);
    for (let pixel = 0; pixel < count; pixel++) {
      const owner = ownership[pixel]!;
      if (owner === 0) continue;
      const drawSeq = this.objects[owner - 1]!.drawSeq;
      const row = this.displayBaseRow + (Math.floor(pixel / SCREEN_WIDTH) >> 3);
      const index = row * TEXT_COLS + ((pixel % SCREEN_WIDTH) >> 2);
      const hidesCell = this.text.cells[index * 2] !== 0 && this.text.written[index]! <= drawSeq;
      const oIdx = displayTopPx + pixel * 2;
      for (let out = oIdx; out <= oIdx + 1; out++) {
        const value = windowOverlay[out]!;
        if (value === OVERLAY_PICTURE || (value !== 0 && this.text.overlayStampAt(out) > drawSeq))
          continue;
        if (hidesCell) {
          windowOverlay[out] = OVERLAY_PICTURE;
          this.cachedWindowOverlayDirty = true;
        } else if (value !== 0) {
          windowOverlay[out] = 0;
        }
      }
    }
  }

  /**
   * Inventory item display names from the OBJECT metadata file (spec
   * "Inventory metadata file"): XOR "Avis Durgan", u16le table size, u8 max
   * object index, then (nameOffset u16le, location u8) entries with a
   * zero-terminated name pool. Empty when the game has no OBJECT file.
   */
  private itemNames(): readonly string[] {
    if (this.itemNameCache) return this.itemNameCache;
    const decoded = this.decodedInventoryFile();
    if (!decoded) return (this.itemNameCache = []);
    const tableSize = decoded[0]! | (decoded[1]! << 8);
    const base = this.profile.inventoryHeaderBytes; // runtime_inventory_data starts after the header
    const stride = this.profile.inventoryEntryBytes;
    const names: string[] = [];
    const decoder = new TextDecoder();
    for (
      let at = base;
      at + stride <= base + tableSize && at + stride <= decoded.length;
      at += stride
    ) {
      const rel = decoded[at]! | (decoded[at + 1]! << 8);
      let end = base + rel;
      while (end < decoded.length && decoded[end] !== 0) end++;
      names.push(decoder.decode(decoded.subarray(base + rel, end)));
    }
    return (this.itemNameCache = names);
  }

  /** One synchronous interpreter cycle (spec: top-level cycle order). */
  tick(): void {
    this.pristine = false;
    if (this.executionFault !== null) throw this.executionFault;
    try {
      this.tickExecution();
    } catch (error) {
      if (this.executionArmed) this.executionFault = error;
      throw error;
    }
  }

  private tickExecution(): void {
    if (this.stopLatch !== null) return;
    const cursor = this.cycleCursor;
    this.cycleCursor = null;
    // Classify a parked pass's origin before this entry clears the park
    // flags: a debugger resume is never a host boundary. What makes a host
    // boundary is a real host artifact — a suspended interaction's answer,
    // a modal window's park (the window itself may already be acknowledged)
    // or a clock busy-wait — which a debug pause overlaid does not erase.
    // Every other park handed control back to the host; a pure debugger
    // stop did not.
    const parkedOnHost =
      this.pendingLogic !== null &&
      !this.yieldedExecution &&
      (this.pendingInteraction !== null ||
        this.modal !== null ||
        this.parkedClockWait ||
        this.parkedModalWait);
    const unending = this.unendingPass && this.pendingLogic !== null;
    this.unendingPass = false;
    this.executionSlice = 1024;
    this.yieldedExecution = false;
    this.parkedModalWait = false;
    // The allowance renews at a genuine pass start and — under the
    // compatibility host-segment policy — at each real host boundary. A
    // whole-pass allowance spans every wait. A poll whose host answer is
    // still in flight renews nothing under either policy; the actual answer
    // landing is the boundary.
    const awaitingAnswer =
      this.pendingInteraction !== null &&
      this.pendingAnswer === undefined &&
      this.pendingInteraction.kind !== "restoreError";
    if (
      !awaitingAnswer &&
      ((this.pendingLogic === null && cursor === null) ||
        (this.executionBudgetPolicy === "host-segment" && parkedOnHost))
    ) {
      this.remainingInstructions = this.instructionBudget;
      this.backwardJumps = 0;
      this.clockReadLogic = -1;
      this.clockReadPc = -1;
    }
    // The work allowance belongs to the tick, not to the pass: Police Quest's
    // clock wait runs millions of instructions in one pass.
    if (!awaitingAnswer && ((this.pendingLogic === null && cursor === null) || parkedOnHost)) {
      this.passWork = unending ? RESUMED_PASS_WORK : PASS_WORK;
      if (!unending) this.passYields = 0;
      if (this.pendingLogic !== null && this.pendingLogic.length > CALL_DEPTH_LIMIT)
        this.passWork = 0;
    }
    this.repeatDepth = unending ? Infinity : -Infinity;
    this.soundBegan = false;
    if (this.terminated) return;
    // A suspended host interaction freezes the cycle until its answer lands;
    // the host's own event loop keeps serving application commands meanwhile.
    // The restore-error teardown is exempt: it waits on its error window,
    // which drains through the ordinary modal path below.
    if (awaitingAnswer) return;
    // A host-initiated room suspension (reenterRoom parked on prepareRoom)
    // has no logic stack and belongs to no cycle: complete the transition
    // exactly as the synchronous re-entry did, and let the next poll cycle.
    if (this.pendingLogic === null && this.pendingInteraction?.kind === "room") {
      try {
        this.applyInteraction([]);
      } catch (rc) {
        if (rc instanceof HostWait) return;
        if (rc instanceof ContinuationAbort) return;
        if (!(rc instanceof RoomChange)) throw rc;
        if (this.operationUnwind(rc, null, "room")) return;
        if (this.runRoomPhase(rc.room)) return;
      }
      return;
    }
    // A shake or dissolve blocks the interpreter without reading input; it
    // ends on the clock. A debugger cursor parked behind it waits too.
    if (this.modal?.kind === "shake" || this.modal?.kind === "dissolve") {
      this.cycleCursor = cursor;
      return;
    }
    // Modal windows pause the interpreter; keys drive the modal instead.
    if (this.modal) {
      // Modal Enter/Escape are raw controls, even when a script binds them.
      this.queueHostKeys(true);
      for (const [x, y] of this.host.takePointerClicks?.() ?? []) {
        const key = this.pointerKeyAt(x, y);
        if (key !== null) this.inputQueue.enqueueModalKey(key);
      }
      this.pollJoystick();
      while (this.modal) {
        const event = this.inputQueue.dequeue();
        if (!event) break;
        if (this.modal.kind === "inventory" && !this.modal.interactive) {
          // WaitEvent: any queued event dismisses the acknowledgement-only
          // list, controllers included (docs/fidelity.md "Original input,
          // menu and modal handling", F-IN-01).
          this.closeModal();
          continue;
        }
        if (event.type === 2) this.modalNavigate(event.value);
        else if (event.type === 1) this.modalKey(event.value);
      }
      if (this.pendingLogic === null && cursor === null) return;
      // A delivered host answer applies even while its own window is still
      // open — applyConfirm closes the confirm modal by serial. Any other
      // still-open modal keeps the interpreter paused; restoreError arrives
      // here with no answer and drains through the modal path instead.
      if (this.modal && this.pendingAnswer === undefined) return;
    }

    // The pass is a phase sequence; a debugger stop between phases parks the
    // owed remainder on the session-local cycle cursor and resumes here.
    // restore.game's dissolve ended: the restore's logic 0 re-entry is owed.
    let stage: CycleCursor["phase"] | "entry" =
      cursor?.phase ??
      (this.restoreRevealOwed
        ? "reset"
        : this.pendingLogic === null && !this.hostRoomEntryPending
          ? "entry"
          : "logic");
    this.hostRoomEntryPending = false;
    this.restoreRevealOwed = false;

    if (stage === "entry") {
      this.presentationDirty = true;
      // The timer tick accumulator serialized as the save's tick count.
      if (this.profile.frameTiming !== "booter-int1c")
        this.timerTicks = (this.timerTicks + 1) >>> 0;
      // 2. Clear transient mapped events, f2, f4.
      this.controllers.fill(0);
      this.flags[F_INPUT_READY] = 0;
      this.flags[F_SAID_MATCHED] = 0;
      if (this.observePhase("cycle-entry", { phase: "input" })) return;
      stage = "input";
    }

    if (stage === "input") {
      // 3. Input phase: clear v19/v9, consume pending input, then any
      // requested modal menu interaction.
      this.vars[V_KEY] = 0;
      this.vars[V_WORDS] = 0;
      this.vars[V_FREE_PAGES] = AMPLE_FREE_PAGES;
      this.haveKeyPolls = 0;
      if (this.pendingController !== null) {
        this.inputQueue.enqueue({ type: 3, value: this.pendingController });
        this.pendingController = null;
      }
      this.queueHostKeys(false);
      this.pollJoystick();
      // The original's message pump starts a click-move as the click arrives;
      // a direction event it queued alongside still cancels it below.
      for (const [x, y] of this.host.takePointerClicks?.() ?? []) this.pointerClick(x, y);
      for (let event = this.inputQueue.dequeue(); event; event = this.inputQueue.dequeue()) {
        if (event.type === 2) {
          this.vars[V_EGO_DIR] = this.vars[V_EGO_DIR] === event.value ? 0 : event.value;
          // The original's direction-event case forces ego's motion mode to
          // normal while the player controls movement on 2.272+, Amiga and
          // IIgs, while 2.001..2.230 omit the motionMode clear
          // (docs/fidelity.md "Original input, menu and modal handling", F-IN-01).
          if (this.directionCoupling !== 0) {
            this.pcWalkTarget = null;
            if (this.profile.inputLineEditCap !== "early-35")
              this.objects[0]!.motionMode = MOTION_NORMAL;
          }
        } else if (event.type === 3) this.controllers[event.value] = 1;
        else {
          // Script key mappings apply here, and only here (docs/fidelity.md,
          // "Script key mappings and have.key").
          const mapped = this.keymap.get(event.value);
          if (mapped !== undefined) this.controllers[mapped] = 1;
          else this.handleKey(event.value);
        }
      }
      const line = this.host.takeInputLine();
      if (line !== null && this.inputAccepted) this.acceptLine(line);
      let menuOpened = false;
      if (this.menuRequested) {
        // The v3 gate is tested at the head of DoMenu, and the gated exit
        // leaves the request word set: a gated request pends until allow.menu
        // re-enables it (docs/fidelity.md "Original input, menu and modal
        // handling", F-IN-04).
        if (this.profile.menuInteractionGate && this.menuInteractionGate === 0) {
          menuOpened = false;
        } else {
          this.menuRequested = false;
          menuOpened = this.openMenu();
        }
      }
      // An opened menu abandons the rest of this pass, so a stop here owes no
      // phase remainder — the modal wait keeps the pass parked, and the next
      // pass's input phase delivers the selection's controller exactly once.
      if (this.observePhase("input", menuOpened ? null : { phase: "pre-logic" })) return;
      if (menuOpened) return;
      stage = "pre-logic";
    }

    if (stage === "pre-logic") {
      // The ego↔v6 direction mirror runs before the autonomous-direction and
      // block pass on PC 2.411..3.002.149, Amiga 2.176..2.333, and IIgs 1.014,
      // and after that pass on PC 2.001..2.272 and Amiga 2.082
      // (docs/fidelity.md "Original input, menu and modal handling").
      if (this.profile.preLogicDirectionMirror) {
        if (this.directionCoupling === 0) this.vars[V_EGO_DIR] = this.objects[0]!.direction;
        else this.objects[0]!.direction = this.vars[V_EGO_DIR]!;
      }
      // Autonomous direction and rectangle transitions are visible to this
      // cycle's logic; they do not move the objects yet.
      for (const obj of this.objects) {
        if (!obj.active || !obj.update || obj.earlierPartition) continue;
        if (obj.stepCount !== 1) continue;
        this.updateMotion(obj);
        if (obj.direction !== 0 && obj.observeBlocks && this.blockRect) {
          const [dx, dy] = directionDelta(obj.direction);
          const rect = this.blockRect;
          const inside =
            obj.x > rect.left && obj.x < rect.right && obj.y > rect.top && obj.y < rect.bottom;
          const x = obj.x + dx * obj.stepSize;
          const y = obj.y + dy * obj.stepSize;
          const nextInside = x > rect.left && x < rect.right && y > rect.top && y < rect.bottom;
          if (inside !== nextInside) {
            obj.direction = 0;
            if (obj === this.objects[0]) this.vars[V_EGO_DIR] = 0;
          }
        }
      }
      if (!this.profile.preLogicDirectionMirror) {
        if (this.directionCoupling === 0) this.vars[V_EGO_DIR] = this.objects[0]!.direction;
        else this.objects[0]!.direction = this.vars[V_EGO_DIR]!;
      }
      this.cycleStatusScore = this.vars[V_SCORE]!;
      this.cycleStatusSound = this.flags[F_SOUND_ENABLED]!;
      if (this.observePhase("pre-logic", { phase: "logic" })) return;
      stage = "logic";
    }

    // A room/reset cursor resumes at its saved transition tail, then re-enters
    // logic; a tail/motion/cycle-end cursor skips the interpreter loop.
    if (stage === "room" || stage === "reset" || stage === "logic") {
      if (stage === "room" && cursor?.phase === "room" && this.runRoomPhase(cursor.room)) return;
      if (stage === "reset" && this.runResetPhase()) return;

      // 6. Execute logic 0 (with re-entry on restart-style requests).
      for (;;) {
        try {
          if (this.pendingLogic !== null) {
            const frames = this.pendingLogic;
            this.pendingLogic = null;
            const applied = this.pendingInteraction !== null;
            try {
              this.applyInteraction(frames);
            } catch (wait) {
              if (!(wait instanceof HostWait)) {
                if (
                  this.executionArmed &&
                  !(wait instanceof RoomChange) &&
                  !(wait instanceof ContinuationAbort)
                )
                  this.pendingLogic = frames;
                throw wait;
              }
              this.parkedClockWait = false;
              this.pendingLogic = frames;
              if (applied) {
                const cause: ExecutionCause = { type: "phase", phase: "host-answer" };
                if (this.emitObservation(cause, "awaiting-host"))
                  this.latchStop(cause, this.resumeBoundary(frames), null);
              }
              return;
            }
            if (applied && this.observeHostAnswer(frames)) return;
            if (this.pendingInteraction !== null) {
              // The applied answer parked the pass again — a restore's error
              // window, which drains through the modal path next tick.
              this.parkedClockWait = false;
              this.pendingLogic = frames;
              return;
            }
            this.runLogicStack(frames);
          } else {
            this.clockWaitMs = 0;
            this.runLogic(0);
          }
          // A stop may leave nothing parked — the emptied stack's owed tail
          // sits on the phase cursor.
          if (this.pendingLogic !== null || this.stopLatch !== null) return;
          break;
        } catch (rc) {
          if (rc instanceof RoomChange) {
            if (this.operationUnwind(rc, { phase: "room", room: rc.room }, "room")) return;
            if (this.runRoomPhase(rc.room)) return;
            continue; // next top-level pass begins with logic 0
          }
          if (rc instanceof ContinuationAbort) {
            if (!rc.resumeLogic) {
              this.operationUnwind(rc, null, "reset");
              return;
            }
            if (this.operationUnwind(rc, { phase: "reset" }, "reset")) return;
            // The original dissolves the restored picture before it re-enters
            // logic 0 (docs/fidelity.md "Original picture dissolve").
            // (The pass entry returned early while a dissolve was open; the
            // restore opened this one since.)
            if ((this.modal as Modal | null)?.kind === "dissolve") {
              this.restoreRevealOwed = true;
              return;
            }
            if (this.runResetPhase()) return;
            continue;
          }
          throw rc;
        }
      }
      stage = "cycle-tail";
    }

    if (stage === "cycle-tail") {
      // 8. Only score/sound changes redraw status; games can use the other cells.
      this.objects[0]!.direction = this.vars[V_EGO_DIR]!;
      if (
        this.statusEnabled &&
        (this.statusRefreshRequested ||
          this.vars[V_SCORE] !== this.cycleStatusScore ||
          this.flags[F_SOUND_ENABLED] !== this.cycleStatusSound)
      ) {
        if (!this.modal) this.drawStatus(); // a modal opened this cycle owns the surface
      }

      // 9. Clear object event bytes and cycle flags.
      this.vars[V_OBJ_HIT] = 0;
      this.vars[V_OBJ_EDGE] = 0;
      this.flags[F_NEW_ROOM] = 0;
      this.flags[F_RESTART] = 0;
      this.flags[F_RESTORED] = 0;
      if (this.observePhase("cycle-tail", { phase: "motion" })) return;
      stage = "motion";
    }

    if (stage === "motion") {
      // 10. Post-logic object update (movement + cycling).
      if (!this.textMode) {
        // An open text window never suspends this update.
        // docs/fidelity.md: window-update-gate
        this.updateObjects();
        this.presentationDirty = true;
        this.updateEgoVisibility();
      }
      // This pass's frame is on screen now; a later draw.pic captures it afresh.
      this.dissolveFrom = null;
      if (this.observePhase("motion", { phase: "cycle-end" })) return;
      stage = "cycle-end";
    }

    if (stage === "cycle-end") {
      // Every early return above — debugger stop, cooperative yield, host or
      // modal wait, termination, abort — skipped this point, so the serial
      // witnesses only a pass that truly ran its post-logic tail.
      this.completedCycles++;
      this.messageUpdatePending = false;
      this.observePhase("cycle-end", null);
    }
  }

  /**
   * The room-transition tail after new.room's unwind: edge placement and f5,
   * controller clear, text refresh — then the shared re-entry clears of v9,
   * v4, v5 and f2 (docs/fidelity.md, "Original new.room sequence"). Runs once
   * whether reached inline or from the parked cursor; returns true when the
   * phase observation stopped the pass (logic re-entry is owed next).
   */
  private runRoomPhase(room: number, entry?: RoomEntryState): boolean {
    this.passWork -= PICTURE_WORK;
    this.finishRoomChange(room);
    this.vars[V_OBJ_HIT] = 0;
    this.vars[V_OBJ_EDGE] = 0;
    this.vars[V_WORDS] = 0;
    this.flags[F_INPUT_READY] = 0;
    // agi-re "Top-level cycle order" refreshes remembered v3 only on reentry;
    // retain the pre-logic f9 comparison so sound changes still redraw at the tail.
    this.cycleStatusScore = this.vars[V_SCORE]!;
    if (entry !== undefined) this.applyRoomEntry(entry);
    return this.observePhase("room", { phase: "logic" });
  }

  /**
   * The accepted restart/restore re-entry tail: original main-loop zero
   * result resumes logic immediately without polling input or repeating
   * pre-logic motion. Its normal tail then clears f6/f12 (fidelity.md,
   * "Original save and restart audit").
   */
  private runResetPhase(): boolean {
    this.vars[V_OBJ_HIT] = 0;
    this.vars[V_OBJ_EDGE] = 0;
    this.vars[V_WORDS] = 0;
    this.flags[F_INPUT_READY] = 0;
    this.cycleStatusScore = this.vars[V_SCORE]!;
    return this.observePhase("reset", { phase: "logic" });
  }

  /**
   * Targeted motion on object 0 selects object-to-v6 coupling (program
   * control) until it completes, and completion or a border stop restores
   * v6-to-object coupling with v6 cleared. The spec's movement chapter is
   * silent on this; game scripts rely on it: a zero-distance move.obj on ego
   * is the idiom that hands control back after a scripted placement.
   * docs/fidelity.md: ego-direction-coupling
   */
  private startMoveObj(o: ScreenObject, x: number, y: number, step: number, flag: number): void {
    o.motionMode = MOTION_MOVE_OBJ;
    // The shared parameter bank takes the full four-byte write — a pending
    // cel-completion flag in the first byte is gone (docs/fidelity.md,
    // "Original motion and animation audit").
    o.paramBank = [x & 0xff, y & 0xff, o.stepSize & 0xff, flag & 0xff];
    if (step !== 0) o.stepSize = step;
    this.flags[flag] = 0;
    // move.obj selects the updating partition without start.update's redraw.
    o.earlierPartition = false;
    if (o === this.objects[0]) {
      this.directionCoupling = 0;
      this.pcWalkTarget = null;
    }
    if (!this.profile.targetMotionDeferred) this.updateMotion(o);
    if (o === this.objects[0]) this.vars[V_EGO_DIR] = o.direction;
  }

  /**
   * A left-button-down at screen pixel (x, y), per the profile's click rule
   * (docs/fidelity.md "Original click-to-walk"). The 2.31x generation sets
   * f19 and latches the position for mouse.posn even when a text window
   * then blocks the walk. The starter needs player control; it saves the
   * step size and aims ego's left edge half its width left of the click,
   * on the play area's rows. Targets are words: nothing clamps them.
   * The PC interpreters had no pointer; a click the host passes on a PC
   * profile inside the 168-row play area with `accept.input()` and an active,
   * updating ego sets `pcWalkTarget` so ego walks there in normal player
   * motion without mutating authentic PC `motionMode` or `paramBank` bytes
   * (README, "Click to walk"; the app sends one only when that setting is on).
   */
  private pointerClick(x: number, y: number): void {
    const key = this.pointerKeyAt(x, y);
    if (key !== null) {
      this.inputQueue.enqueueKey(key);
      return;
    }
    if (this.textMode) return;
    if (this.profile.clickMove === "none") {
      if (!this.pcClickWalkAllowedAt(x, y)) return;
      const ego = this.objects[0]!;
      this.pcWalkTarget = [
        ((x & 0xffff) >> 1) - Math.trunc(ego.width / 2),
        y - this.displayBaseRow * 8,
      ];
      return;
    }
    const rule = this.profile.clickMove;
    if (rule === "iigs" && y < 8) return;
    if (rule === "amiga-2.31x") {
      this.flags[19] = 1;
      this.pointerX = x & 0xffff;
      this.pointerY = y & 0xffff;
    }
    // An Amiga print window blocks walking; the IIgs f15 window does not
    // (docs/fidelity.md "Original click-to-walk").
    if (rule !== "iigs" && this.persistentWindow !== null) return;
    if (this.directionCoupling === 0) return;
    const ego = this.objects[0]!;
    const nudge = rule === "amiga-2.31x" ? this.clickMoveNudge : [0, 0];
    ego.motionMode = MOTION_CLICK_MOVE;
    ego.paramBank = [
      (((x & 0xffff) >> 1) - Math.trunc(ego.width / 2) + nudge[0]!) & 0xffff,
      (y - this.displayBaseRow * 8 + nudge[1]!) & 0xffff,
      ego.stepSize,
      ego.paramBank[3],
    ];
  }

  /**
   * One draw of the interpreter's RNG: the host lane's byte, or the
   * engine's own 16-bit state machine when the host supplies none.
   * docs/fidelity.md, "Original RNG".
   */
  private randomByte(): number {
    const supplied = this.host.randomByte?.();
    if (supplied !== undefined) return supplied & 0xff;
    const draw = rngDraw(this.rngState, () => Math.floor(Math.random() * 65536));
    this.rngState = draw.state;
    return draw.byte;
  }

  private updateObjects(): void {
    // The dispatcher skips movement entirely without an updating screen object;
    // border bytes and ego restrictions survive that case.
    // docs/fidelity.md: Original complete movement and follow audit.
    if (!this.objects.some((o) => o.active && o.update && !o.earlierPartition)) return;
    // Each executed movement pass clears the border bytes v2, v4 and v5.
    // docs/fidelity.md: border-variables-cleared
    this.vars[V_EDGE] = 0;
    this.vars[V_OBJ_HIT] = 0;
    this.vars[V_OBJ_EDGE] = 0;
    for (const obj of this.objects) {
      if (!obj.active || !obj.update || obj.earlierPartition) continue;
      // Every updating cel is erased and redrawn each pass, which repaints
      // whatever text was written over it since its last draw; the redraw at
      // the pass's end is what later erases restore.
      this.restoreBehind(obj);
      if (this.profile.directionLoopTiming === "every-pass" || obj.stepCount === 1)
        this.selectLoop(obj);
      this.updateCycle(obj);
    }
    // All cels (and therefore collision dimensions) change before the
    // movement dispatcher visits its first screen object. docs/fidelity.md:
    // Original complete movement and follow audit.
    const due: ScreenObject[] = [];
    for (const obj of this.objects) {
      if (!obj.active || !obj.update || obj.earlierPartition) continue;
      if (obj.stepCount === 0 || --obj.stepCount === 0) {
        obj.stepCount = obj.stepTime;
        if (obj === this.objects[0] && !obj.newlyPositioned && obj.stepSize > 0)
          this.egoMovementUpdates++;
        this.moveObject(obj, obj.newlyPositioned ? 0 : obj.stepSize);
        // Stationary compares against the committed saved pair, not the
        // pass-start position: reposition and cel clipping move x/y without
        // touching the pair, so such an object reads "moved" even when this
        // step lands back on its feet. docs/fidelity.md: Original
        // previous-position commit.
        obj.stationary = obj.x === obj.prevX && obj.y === obj.prevY;
        obj.newlyPositioned = false;
        due.push(obj);
      }
    }
    // The previous position is committed once the whole pass has moved, and
    // only for screen objects whose step countdown reloaded: later screen objects in the same
    // pass still test against the pre-move value, and the next pass's crossing
    // test sees the mover's own current baseline (docs/fidelity.md, "Original
    // previous-position commit").
    for (const obj of due) {
      obj.prevX = obj.x;
      obj.prevY = obj.y;
    }
    for (const obj of this.objects) {
      if (!obj.active || !obj.update || obj.earlierPartition) continue;
      this.stampDraw(obj);
    }
    // Ego's terrain restriction is a one-pass request, even when only
    // another screen object updated. Non-ego restrictions persist.
    this.objects[0]!.waterGate = null;
  }

  private updateMotion(obj: ScreenObject): void {
    if (
      obj === this.objects[0] &&
      obj.motionMode === MOTION_NORMAL &&
      this.pcWalkTarget !== null &&
      this.directionCoupling !== 0
    ) {
      const [targetX, targetY] = this.pcWalkTarget;
      const step = obj.stepSize;
      const dx = targetX - obj.x;
      const dy = targetY - obj.y;
      if ((dx === 0 && dy === 0) || (dx > -step && dx < step && dy > -step && dy < step)) {
        this.pcWalkTarget = null;
        obj.direction = 0;
        this.vars[V_EGO_DIR] = 0;
        return;
      }
      obj.direction = directionToward(dx, dy, step);
      this.vars[V_EGO_DIR] = obj.direction;
      return;
    }
    switch (obj.motionMode) {
      case MOTION_MOVE_OBJ: {
        const bank = obj.paramBank;
        const step = obj.stepSize;
        const dx = bank[0] - obj.x;
        const dy = bank[1] - obj.y;
        // Completion: both signed deltas strictly within (-step, +step).
        if (dx > -step && dx < step && dy > -step && dy < step) {
          obj.motionMode = MOTION_NORMAL;
          obj.direction = 0;
          obj.stepSize = bank[2];
          this.flags[bank[3]] = 1;
          this.releaseEgoMotion(obj);
          return;
        }
        obj.direction = directionToward(dx, dy, step);
        if (obj === this.objects[0]) this.vars[V_EGO_DIR] = obj.direction;
        return;
      }
      case MOTION_CLICK_MOVE: {
        // The Amiga and IIgs steer click-move through move.obj's routine;
        // arrival restores the step size saved at the click, sets no flag,
        // and hands ego back to the player. The target words are signed.
        const bank = obj.paramBank;
        const step = obj.stepSize;
        const dx = ((bank[0] << 16) >> 16) - obj.x;
        const dy = ((bank[1] << 16) >> 16) - obj.y;
        if (dx > -step && dx < step && dy > -step && dy < step) {
          obj.motionMode = MOTION_NORMAL;
          obj.direction = 0;
          obj.stepSize = bank[2];
          this.releaseEgoMotion(obj);
          return;
        }
        obj.direction = directionToward(dx, dy, step);
        if (obj === this.objects[0]) this.vars[V_EGO_DIR] = obj.direction;
        return;
      }
      case MOTION_FOLLOW: {
        const bank = obj.paramBank;
        const ego = this.objects[0]!;
        const dx = ego.x + Math.floor(ego.width / 2) - obj.x - Math.floor(obj.width / 2);
        const dy = ego.y - obj.y;
        const direct = directionToward(dx, dy, bank[0]);
        if (direct === 0) {
          obj.motionMode = MOTION_NORMAL;
          obj.direction = 0;
          this.flags[bank[1]] = 1;
          return;
        }
        if (bank[2] === 255) {
          bank[2] = 0;
          obj.direction = direct;
        } else if (obj.stationary) {
          // The blocked follow path retries the direction draw until
          // nonzero, then retries the distance draw until it reaches the
          // threshold — both on the same RNG (docs/fidelity.md, RNG).
          do {
            obj.direction = this.randomByte() % 9;
          } while (obj.direction === 0);
          const distance = Math.floor((Math.abs(dx) + Math.abs(dy)) / 2) + 1;
          if (distance <= obj.stepSize) bank[2] = obj.stepSize;
          else {
            do {
              bank[2] = this.randomByte() % distance;
            } while (bank[2] < obj.stepSize);
          }
        } else if (bank[2] !== 0) {
          if (this.profile.motionCounters === "word") {
            // Amiga/IIgs: a word subtraction, zeroed when it goes negative
            // (docs/fidelity.md "Original motion counter width").
            const remaining = (((bank[2] - obj.stepSize) & 0xffff) << 16) >> 16;
            bank[2] = remaining < 0 ? 0 : remaining;
          } else {
            // Original SUB/JGE compares signed operands, including overflow;
            // the wrapped result's sign alone is insufficient.
            // docs/fidelity.md: Original complete movement and follow audit.
            const signedDelay = (bank[2] << 24) >> 24;
            const signedStep = (obj.stepSize << 24) >> 24;
            bank[2] = signedDelay >= signedStep ? (bank[2] - obj.stepSize) & 0xff : 0;
          }
        } else obj.direction = direct;
        if (obj === this.objects[0]) this.vars[V_EGO_DIR] = obj.direction;
        return;
      }
      case MOTION_WANDER: {
        // Decrement first; only an exhausted count or a stationary object
        // draws a new direction, and the reroll keeps an already-valid count
        // — a `while`, not a do/while (docs/fidelity.md, wander countdown).
        // A PC byte count wraps an exhausted 0 to 255 and keeps it; an
        // Amiga/IIgs word goes to -1, below the signed 6, and rerolls
        // (docs/fidelity.md "Original motion counter width").
        const word = this.profile.motionCounters === "word";
        const previousCount = obj.paramBank[0];
        obj.paramBank[0] = (previousCount - 1) & (word ? 0xffff : 0xff);
        if (previousCount === 0 || obj.stationary) {
          obj.direction = this.randomByte() % 9;
          const count = (): number => (word ? (obj.paramBank[0] << 16) >> 16 : obj.paramBank[0]);
          while (count() < 6) obj.paramBank[0] = this.randomByte() % 51;
        }
        if (obj === this.objects[0]) this.vars[V_EGO_DIR] = obj.direction;
        return;
      }
    }
  }

  private moveObject(obj: ScreenObject, step: number): void {
    const [dx, dy] = directionDelta(obj.direction);
    let nx = obj.x + dx * step;
    let ny = obj.y + dy * step;

    // Original passes clamp X before Y: a vertical border wins corner
    // contact. docs/fidelity.md: Original complete movement and follow audit.
    let boundary = 0;
    if (nx < 0 || (nx === 0 && this.profile.clampExactZeroLeftBoundary)) {
      nx = 0;
      boundary = 4;
    } else if (nx > 160 - obj.width) {
      nx = 160 - obj.width;
      boundary = 2;
    }
    if (ny < obj.height - 1) {
      ny = obj.height - 1;
      boundary = 1;
    } else if (ny > 167) {
      ny = 167;
      boundary = 3;
    } else if (obj.observeHorizon && ny <= this.horizon) {
      ny = this.horizon + 1;
      boundary = 1;
    }

    if (this.collides(obj, nx, ny) || !this.footprintAccepts(obj, nx, ny)) {
      this.placeObject(obj);
      return;
    }

    obj.x = nx;
    obj.y = ny;
    if (!obj.fixedPriority) obj.priority = priorityForY(ny, this.priorityBase);
    if (boundary !== 0) {
      if (obj === this.objects[0]) {
        this.vars[V_EDGE] = boundary;
      } else {
        this.vars[V_OBJ_HIT] = this.objects.indexOf(obj);
        this.vars[V_OBJ_EDGE] = boundary;
      }
      if (obj.motionMode === MOTION_MOVE_OBJ) {
        obj.stepSize = obj.paramBank[2];
        this.flags[obj.paramBank[3]] = 1;
        obj.motionMode = MOTION_NORMAL;
        // Border completion preserves direction; object 0's v6 is cleared
        // by the control hand-back and couples on the next cycle.
        this.releaseEgoMotion(obj);
      }
    }
  }

  /** A completed or border-stopped targeted move of object 0 hands control back (see startMoveObj). */
  private releaseEgoMotion(obj: ScreenObject): void {
    if (obj !== this.objects[0]) return;
    this.vars[V_EGO_DIR] = 0;
    this.directionCoupling = 1;
  }

  /** First geometrically valid, collision-free footprint in the specified spiral. */
  private placeObject(obj: ScreenObject): void {
    // FindPosn raises an object observing the horizon to horizon + 1 before
    // starting the spiral (docs/fidelity.md, F-motion-12).
    if (obj.observeHorizon && obj.y <= this.horizon) {
      obj.y = this.horizon + 1;
    }
    let x = obj.x;
    let y = obj.y;
    const originX = x;
    const originY = y;
    let leg = 1;
    let remaining = 1;
    let direction = 0;
    const deltas = [
      [-1, 0],
      [0, 1],
      [1, 0],
      [0, -1],
    ] as const;
    // The furthest legal point is inside this square; an arbitrary origin must
    // not terminate before the spiral reaches the screen.
    const radius =
      Math.max(
        Math.abs(originX),
        Math.abs(originX - 159),
        Math.abs(originY),
        Math.abs(originY - 167),
      ) + 1;
    const limit = (radius * 2 + 1) ** 2;
    for (let i = 0; i < limit; i++) {
      if (
        x >= 0 &&
        x + obj.width <= SCREEN_WIDTH &&
        y >= obj.height - 1 &&
        y < SCREEN_HEIGHT &&
        (!obj.observeHorizon || y > this.horizon) &&
        !this.collides(obj, x, y) &&
        this.footprintAccepts(obj, x, y)
      ) {
        obj.x = x;
        obj.y = y;
        return;
      }
      x += deltas[direction]![0];
      y += deltas[direction]![1];
      if (--remaining === 0) {
        direction = (direction + 1) % 4;
        if (direction === 0 || direction === 2) leg++;
        remaining = leg;
      }
    }
    throw new Error("no acceptable position for object");
  }

  /**
   * Footprint control acceptance (src/runtime/controlCheck.ts): an accepted
   * scan sets ego's trigger flag (f3) when ANY cell is control 2 and its water
   * flag (f0) only when EVERY cell is control 3. The spec's "Footprint control
   * acceptance" states a final-cell rule for both classes; the shipped
   * interpreters and observed game data disagree. Priority 15 skips the scan,
   * accepts the footprint, and for object 0 clears both flags, as the same
   * routine does. docs/fidelity.md: footprint-class-flags
   */
  private footprintAccepts(obj: ScreenObject, nx: number, ny: number): boolean {
    if (!obj.fixedPriority) obj.priority = priorityForY(ny, this.priorityBase);
    if (obj.priority === 15) {
      if (obj === this.objects[0]) {
        this.flags[3] = 0;
        this.flags[0] = 0;
      }
      return true;
    }
    if (ny < 0 || ny > 167) return false;
    const controls = scanFootprint(this.surface.priority, nx, ny, obj.width);
    if (!footprintAccepted(controls, obj.observeBlocks, obj.waterGate)) return false;
    if (obj === this.objects[0]) {
      this.flags[3] = controls.signal ? 1 : 0;
      this.flags[0] = controls.water ? 1 : 0;
    }
    return true;
  }

  /** Object-object collision (spec): horizontal span overlap + baseline crossing. */
  private collides(obj: ScreenObject, nx: number, ny: number): boolean {
    if (!obj.observeObjects) return false;
    for (const other of this.objects) {
      if (other === obj || !other.active || !other.update || !other.observeObjects) continue;
      const overlap = !(nx + obj.width < other.x || nx > other.x + other.width);
      if (!overlap) continue;
      const equalBaseline = ny === other.y;
      const crossedDown = ny > other.y && obj.prevY < other.prevY;
      const crossedUp = ny < other.y && obj.prevY > other.prevY;
      if (equalBaseline || crossedDown || crossedUp) return true;
    }
    return false;
  }

  /**
   * Automatic direction-based loop selection (spec tables). Which loop counts
   * use the four-direction table is a profile variant: the early profiles and
   * 2.917 use it for exactly four loops, 2.936/3.002.086 for four or more, and
   * 3.002.102/3.002.149 for four or more only while f20 is set above four.
   */
  private selectLoop(obj: ScreenObject): void {
    if (obj.loopFixed || obj.direction === 0) return;
    const view = this.views.get(obj.view);
    if (!view) return;
    const loops = view.loops.length;
    const d = obj.direction;
    let target = obj.loop;
    if (loops === 2 || loops === 3) {
      if (d === 2 || d === 3 || d === 4) target = 0;
      else if (d === 6 || d === 7 || d === 8) target = 1;
    } else if (loops === 4 || (loops > 4 && this.fourLoopTableApplies())) {
      if (d === 1) target = 3;
      else if (d === 2 || d === 3 || d === 4) target = 0;
      else if (d === 5) target = 2;
      else if (d === 6 || d === 7 || d === 8) target = 1;
    }
    if (target !== obj.loop) this.setLoop(obj, target);
  }

  /**
   * View binding: the object keeps its current loop when the new view has
   * that many loops and otherwise takes loop 0, then selects the loop through
   * setLoop. The spec's "set.view" text reads "select its default loop and
   * cel"; the interpreters only fall back to the defaults when the kept
   * indices are out of range. docs/fidelity.md: view-loop-index-retention
   */
  private setView(obj: ScreenObject, view: number): void {
    obj.view = view;
    const loops = this.views.get(view)?.loops.length ?? 0;
    this.setLoop(obj, obj.loop < loops ? obj.loop : 0);
  }

  /**
   * Loop selection: set.loop, set.loop.v, set.view and the direction-driven
   * loop change all route here. The current cel survives when the new loop
   * has that many cels and otherwise becomes 0; SetCel then refreshes the
   * size. Manhunter's knife game (logic 118) depends on the survival: while
   * it waits for the barker's cel to cycle it re-selects loop 0 every cycle,
   * which a reset-to-0 would freeze forever.
   * docs/fidelity.md: view-loop-index-retention
   */
  private setLoop(obj: ScreenObject, loop: number): void {
    obj.loop = loop;
    // Packed 2.230 mutates the whole loop only at SetLoop, never during
    // dimension lookup or blitting (docs/fidelity.md, F-VIEWS-01).
    const view = this.views.get(obj.view);
    if (view && this.profile.packedViewLoopHeader) selectViewCel(view, loop, 0);
    if (obj.cel >= this.celCount(obj)) obj.cel = 0;
    this.updateCelSize(obj);
  }

  /** Whether a view with MORE than four loops receives direction-based selection. */
  private fourLoopTableApplies(): boolean {
    switch (this.profile.directionLoops) {
      case "four-or-more":
        return true;
      case "four-or-more-f20":
        return this.flags[F_DIR_LOOP_GATE] !== 0;
      default:
        return false;
    }
  }

  private updateCelSize(obj: ScreenObject, clipPosition = true): void {
    const view = this.views.get(obj.view);
    const cel = view && readViewCel(view, obj.loop, obj.cel);
    if (view) {
      obj.loopCount = view.loops.length;
      obj.celCount = view.loops[obj.loop]?.cels.length ?? 0;
    }
    if (cel) {
      obj.width = cel.width;
      obj.height = cel.height;
      // Binding a host checkpoint's dimensions is not a new cel selection.
      if (!clipPosition) return;
      // Original cel selection clips only right/top overflow and suppresses
      // the next due move. Horizon applies only after top overflow, not to
      // every selection. docs/fidelity.md: Original complete movement and follow audit.
      if (obj.x + obj.width > SCREEN_WIDTH) {
        obj.x = SCREEN_WIDTH - obj.width;
        obj.newlyPositioned = true;
      }
      if (obj.y < obj.height - 1) {
        obj.y = obj.height - 1;
        if (obj.observeHorizon && obj.y <= this.horizon) obj.y = this.horizon + 1;
        obj.newlyPositioned = true;
      }
    }
  }

  private updateCycle(obj: ScreenObject): void {
    // Unlike the movement countdown, animation zero is disabled.
    // docs/fidelity.md: Original complete movement and follow audit.
    if (!obj.cycling || obj.cycleCount === 0) return;
    if (--obj.cycleCount !== 0) return;
    obj.cycleCount = obj.cycleTime;
    if (obj.cycleDelay) {
      obj.cycleDelay = false;
      return;
    }
    const count = this.celCount(obj);
    switch (obj.cycleMode) {
      case CYCLE_FORWARD:
        obj.cel = (obj.cel + 1) % count;
        break;
      case CYCLE_REVERSE:
        obj.cel = (obj.cel - 1 + count) % count;
        break;
      case CYCLE_END_OF_LOOP:
        obj.cel = Math.min(count - 1, obj.cel + 1);
        if (obj.cel === count - 1) this.completeLoop(obj);
        break;
      case CYCLE_REVERSE_LOOP:
        obj.cel = Math.max(0, obj.cel - 1);
        if (obj.cel === 0) this.completeLoop(obj);
        break;
    }
    this.updateCelSize(obj);
  }

  private completeLoop(obj: ScreenObject): void {
    // The completion flag is the shared bank's first byte — whatever handler
    // wrote it last, including a later move.obj (docs/fidelity.md, motion
    // and animation audit). Reached only from the two completion modes.
    this.flags[obj.paramBank[0]] = 1;
    obj.cycling = false;
    obj.direction = 0;
    obj.cycleMode = CYCLE_FORWARD;
  }

  private finishRoomChange(room: number): void {
    // Spec room-switch sequence (already partly applied at the action site):
    // entry-boundary placement from v2, then clear it.
    const ego = this.objects[0]!;
    switch (this.vars[V_EDGE]) {
      case 1:
        ego.y = 167;
        break;
      case 2:
        ego.x = 0;
        break;
      case 3:
        ego.y = 37;
        break;
      case 4:
        ego.x = SCREEN_WIDTH - ego.width;
        break;
    }
    this.vars[V_EDGE] = 0;
    this.flags[F_NEW_ROOM] = 1;
    // The transition's tail clears the mapped controller array (core 0x189d);
    // the re-entry path then clears v9, v4, v5 and f2 — only v19 and f4 set
    // by the old room's last pass stay visible to the new room's first logic
    // pass (docs/fidelity.md, "Original new.room sequence").
    this.controllers.fill(0);
    // Spec room switch: refresh normal status/input display state.
    if (!this.textMode) {
      this.text.clear();
      this.persistentWindow = null;
      this.drawStatus();
      this.drawInputRow();
    }
    this.host.clearText?.();
    this.presentationDirty = true;
    void room;
  }

  /**
   * PriToY: the sort key MakeObjList gives a fixed-priority object
   * (docs/fidelity.md F-VIEWS-06). With the default table, the key is the
   * signed word (pri - 5) * 12 + 48, so fixed priority 0 gives -12 and sorts
   * first. After set.pri.base rebuilds the table, the scan starts at
   * `profile.priorityTableScanStart`: 168 reads the zero byte past the
   * 168-entry table and returns 168 for every pri > 0; 167 returns the lowest
   * row whose band is below pri. Fixed priority 0 returns -1; the 167-start
   * builds have no lower bound there and never return (a documented divergence
   * on unusual input).
   */
  private priToY(pri: number): number {
    if (this.defaultPriTable) return (pri - 5) * 12 + 48;
    if (pri === 0) return -1;
    let y = this.profile.priorityTableScanStart;
    while (y >= 0 && (y >= SCREEN_HEIGHT ? 0 : priorityForY(y, this.priorityBase)) >= pri) y--;
    return y;
  }

  /**
   * Composite the presentable frame into reusable scratch buffers and update
   * the cached presentation product.
   */
  private composePresentation(): void {
    this.scratchVisual.set(this.surface.visual);
    this.scratchPriority.set(this.surface.priority);
    this.scratchOwnership.fill(0);
    this.scratchPreview.fill(0);

    const frame: PictureSurface = {
      visual: this.scratchVisual,
      priority: this.scratchPriority,
      reset(): void {},
    };

    // Stable sorting retains object-number order for equal drawing keys.
    // Fixed priorities map through PriToY (default closed form before
    // set.pri.base, table scan after).
    // Entries carry the object number so the ownership channel records an
    // identity the host can match against readObjects(), not a sort position.
    const active = this.objects
      .map((o, num) => ({ o, num }))
      .filter(({ o }) => o.active)
      .sort((a, b) => {
        if (a.o.earlierPartition !== b.o.earlierPartition) return a.o.earlierPartition ? -1 : 1;
        if (a.o.earlierPartition && this.profile.earlierPartitionOrder === "object-number")
          return 0;
        const aKey = a.o.fixedPriority ? this.priToY(a.o.priority) : a.o.y;
        const bKey = b.o.fixedPriority ? this.priToY(b.o.priority) : b.o.y;
        return aKey - bKey;
      });

    const controlScanFallbackPriority = this.profile.presentation === "pc" ? null : 4;
    for (const { o, num } of active) {
      const view = this.views.get(o.view);
      const cel = view && celForBlitting(view, o.loop, o.cel);
      if (!cel) continue;
      const pri = o.fixedPriority ? o.priority : priorityForY(o.y, this.priorityBase);
      drawCel(frame, cel, o.x, o.y, {
        priority: pri,
        clipInPlaceAndMaskPriority: this.profile.originalCelBlitClippingAndPriorityMask,
        controlScanFallbackPriority,
        onPixel: (index: number) => {
          this.scratchOwnership[index] = num + 1;
        },
      });
    }

    this.cachedEgoVisible = this.scratchOwnership.includes(1);

    if (this.modal?.kind === "showObj") {
      // show.obj preview: the view's first cel, bottom centre of the picture.
      const view = this.views.get(this.modal.view);
      const cel = view && celForBlitting(view, 0, 0);
      if (cel)
        drawCel(frame, cel, Math.trunc((SCREEN_WIDTH - 1 - cel.width) / 2), SCREEN_HEIGHT - 1, {
          priority: 15,
          clipInPlaceAndMaskPriority: this.profile.originalCelBlitClippingAndPriorityMask,
          controlScanFallbackPriority,
          onPixel: (index: number) => {
            this.scratchPreview[index] = 1;
          },
        });
    }

    if (this.modal?.kind === "dissolve") {
      const m = this.modal;
      applyDissolve(
        this.scratchVisual,
        m.from,
        dissolveOrder(this.profile.showPictureReveal, m.skipRows),
        m.steps,
      );
    }

    if (this.modal?.kind === "showPri") {
      this.cachedVisual.set(this.scratchPriority);
      this.cachedPriority.set(this.scratchPriority);
    } else {
      this.cachedVisual.set(this.scratchVisual);
      this.cachedPriority.set(this.scratchPriority);
    }

    const hasOverlay = this.text.composeOverlay(this.cachedWindowOverlay);
    if (hasOverlay) {
      this.cachedWindowOverlayDirty = true;
    } else if (this.cachedWindowOverlayDirty) {
      this.cachedWindowOverlay.fill(0);
      this.cachedWindowOverlayDirty = false;
    }
    if (!this.textMode) this.hideTextUnderScreenObjects(this.scratchOwnership);
    this.cachedText.set(this.mergeTraceText(this.cachedWindowOverlay));
    this.lastComposedTextDirty = this.text.dirty;
    this.lastComposedModal = this.modal;
    this.lastComposedTraceDirty = this.trace.surface.dirty;
    this.lastComposedTraceVisible = this.traceOverlayVisible;
    this.presentationDirty = false;
  }

  private ensurePresentationCurrent(): void {
    const traceVisible = this.traceOverlayVisible;
    if (
      this.presentationDirty ||
      this.text.dirty !== this.lastComposedTextDirty ||
      this.modal !== this.lastComposedModal ||
      traceVisible !== this.lastComposedTraceVisible ||
      (traceVisible && this.trace.surface.dirty !== this.lastComposedTraceDirty)
    ) {
      this.composePresentation();
    }
  }

  /**
   * Composite the presentable frame: picture surface plus active objects
   * drawn in baseline order (classic painter's algorithm by priority).
   * Returns fresh copies — the worker transfers these to the renderer.
   */
  getFrame(): { visual: Uint8Array; priority: Uint8Array } {
    this.ensurePresentationCurrent();
    return {
      visual: this.cachedVisual.slice(),
      priority: this.cachedPriority.slice(),
    };
  }

  /**
   * Pixels and text from one completed composition; buffers may be
   * transferred by the host. `statusBar` is the Amiga screen title while
   * the status line shows (the host draws it as the title bar), and `gadgets`
   * lists an open confirmation window's gadgets with their labels, which
   * the Amiga host draws off the cell grid.
   */
  getPresentation(): {
    visual: Uint8Array;
    priority: Uint8Array;
    text: Uint8Array;
    windowOverlay: Uint8Array;
    statusBar: string | null;
    gadgets?: GadgetLabel[];
    /** The open Amiga menu strip and pull-down, drawn by the host over everything. */
    menu?: NativeMenuChrome;
  } {
    this.ensurePresentationCurrent();
    const gadgets = this.presentationGadgets();
    const menu = this.nativeMenuChrome();
    return {
      visual: this.cachedVisual.slice(),
      priority: this.cachedPriority.slice(),
      text: this.cachedText.slice(),
      windowOverlay: this.cachedWindowOverlay.slice(),
      statusBar: this.statusBarText(),
      ...(gadgets ? { gadgets } : {}),
      ...(menu ? { menu } : {}),
    };
  }

  /**
   * The open confirmation window's gadgets as the presentation draws them:
   * each fill with its label read back from the label cells, placed four
   * pixels in and two down from the fill's corner (F-persistence-05-gadgets).
   */
  private presentationGadgets(): GadgetLabel[] | undefined {
    const win =
      this.modal?.kind === "print"
        ? this.modal.saved.window
        : (this.saveDialog?.window ?? undefined);
    if (win?.gadgets === undefined) return undefined;
    return win.gadgets.map((g) => {
      const row = g.label.y0 >> 3;
      let text = "";
      for (let col = g.label.x0 >> 3; col <= g.label.x1 >> 3; col++)
        text += String.fromCharCode(this.text.charAt(row, col) || 0x20);
      return {
        x0: g.x0,
        y0: g.y0,
        x1: g.x1,
        y1: g.y1,
        pen: g.pen,
        text,
        textX: g.x0 + 4,
        textY: g.y0 + 2,
      };
    });
  }

  /**
   * Per-pixel owning screen object from the last composition: object number
   * + 1, or 0 for picture background. Fresh copy — the host may transfer it.
   */
  getOwnership(): Uint16Array {
    this.ensurePresentationCurrent();
    return this.scratchOwnership.slice();
  }

  /**
   * Per-pixel mask of the show.obj preview cel while that modal is open —
   * composition metadata so a host can render the preview as its own layer
   * instead of an unowned smear on band 15. Null in every other state.
   */
  getPreviewMask(): Uint8Array | null {
    this.ensurePresentationCurrent();
    return this.modal?.kind === "showObj" ? this.scratchPreview.slice() : null;
  }

  /**
   * Per-pixel cel provenance of the composed frame: 1 where a cel drew the
   * visible pixel (a screen object, an add.to.pic stamp or the show.obj
   * preview), 0 where the picture did. The CGA driver gives cels their own
   * colour table (docs/fidelity.md "PC fonts and display adapters"). Fresh
   * copy — the host may transfer it.
   */
  getCelPixels(): Uint8Array {
    this.ensurePresentationCurrent();
    const out = this.stampMask.slice();
    const ownership = this.scratchOwnership;
    for (let i = 0; i < out.length; i++) if (ownership[i] !== 0) out[i] = 1;
    if (this.modal?.kind === "showObj") {
      const preview = this.scratchPreview;
      for (let i = 0; i < out.length; i++) if (preview[i] !== 0) out[i] = 1;
    }
    return out;
  }

  /**
   * The picture surface alone — drawn picture plus baked add.to.pic views,
   * no screen objects. Debug hosts that explode the frame into priority
   * layers sample this for the wall bands so screen object pixels leave no holes.
   */
  getPictureSurface(): { visual: Uint8Array; priority: Uint8Array } {
    this.ensurePresentationCurrent();
    return { visual: this.surface.visual.slice(), priority: this.surface.priority.slice() };
  }

  /**
   * Arm or disarm the host trace sink. While armed, every executed action and
   * test instruction reports a TraceRecord — without opening the on-screen
   * trace overlay or requiring flag 10. Instruction-granularity reporting has
   * a real per-cycle cost; arm only while a debugger is listening.
   */
  setTraceListener(listener: ((record: TraceRecord) => void) | null): void {
    this.traceListener = listener;
  }

  /**
   * Arm the room-transition sink used by the host's world-map journal. Pure
   * observation: opcode execution is unchanged; the listener sees the edge
   * code at the transition, before finishRoomChange clears it.
   */
  setRoomTransitionListener(
    listener: ((from: number, to: number, edge: number, restarted: boolean) => void) | null,
  ): void {
    this.roomTransitionListener = listener;
  }

  /** f1 is engine state, updated when screen objects draw rather than when a host asks for pixels. */
  private updateEgoVisibility(): void {
    if (this.objects[0]!.active) {
      this.ensurePresentationCurrent();
      this.flags[1] = this.cachedEgoVisible ? 0 : 1;
    }
  }

  // ---------- parser ----------

  private parseInput(line: string): void {
    // Each parse starts a new input, even after said matched earlier in this cycle.
    this.flags[F_INPUT_READY] = 0;
    this.flags[F_SAID_MATCHED] = 0;
    this.lastInputLine = line;
    const parsed = parseSentence(
      line,
      this.dictionary,
      this.profile.parserStopsAtTenthWord,
      this.profile.parserDefaultsLoneAAndI,
      this.profile.parserStripsPunctuation,
    );
    this.parserCount = parsed.count;
    if (parsed.unknownPosition > 0) this.vars[V_WORDS] = parsed.unknownPosition;
    this.parsedWords = parsed.words;
    this.parsedWordTexts = parsed.texts;
    if (this.parserCount > 0) this.flags[F_INPUT_READY] = 1;
  }

  // ---------- logic execution ----------

  /**
   * Execute until return, stream end, or a modal instruction suspends the call
   * stack. Each call from outside a tick has its own work allowance.
   */
  execute(logicNum: number): void {
    this.passWork = PASS_WORK;
    this.runLogic(logicNum);
  }

  private runLogic(logicNum: number): void {
    this.assertExecutionBoundary();
    const resource = this.loadLogic(logicNum);
    this.runLogicStack([{ logic: logicNum, resource, pc: this.scanStart.get(logicNum) ?? 0 }]);
  }

  private runLogicStack(frames: LogicFrame[]): void {
    const caller = this.activation;
    try {
      while (frames.length > 0) {
        const frame = frames[frames.length - 1]!;
        const code = frame.resource.code;
        this.activation = { logic: frame.logic, messages: frame.resource.messages };
        if (frame.pc >= code.length) {
          // Stream end is an implicit return: the responsible frame is the
          // callee still on the stack, captured before the pop.
          const boundary = this.observationBoundary(frames, frame.pc, "return");
          this.operationCause = boundary;
          frames.pop();
          if (this.observeOperation(frames, boundary, "completed")) {
            // An emptied stack owes the post-logic tail, not a logic resume.
            if (frames.length === 0) this.cycleCursor = { phase: "cycle-tail" };
            else this.pendingLogic = frames;
            return;
          }
          continue;
        }
        const pc = frame.pc;
        const op = code[pc]!;
        let boundary: ExecutionBoundary | null = null;
        if (frame.condition === undefined) {
          this.checkPassWork();
          this.checkExecutionSlice();
          const kind: ExecutionBoundary["kind"] =
            op === IF ? "if" : op === GOTO ? "goto" : op === 0 ? "return" : "action";
          boundary = this.observationBoundary(frames, pc, kind);
          this.operationCause = boundary;
          if (this.gateExecution(frames, pc, kind)) {
            this.pendingLogic = frames;
            return;
          }
          this.consumeInstructionBudget();
          if (op !== IF) this.traceInstruction(code, pc);
        } else {
          // A resumed mid-IF: the IF-completion cause is captured lazily below.
          this.operationCause = null;
        }
        if (op === 0x00) {
          frames.pop();
          if (this.observeOperation(frames, boundary, "completed")) {
            if (frames.length === 0) this.cycleCursor = { phase: "cycle-tail" };
            else this.pendingLogic = frames;
            return;
          }
          continue;
        }
        if (op === GOTO) {
          const target = pc + 3 + readS16(code, pc + 1);
          if (target < 0) throw this.damagedLogic(pc);
          frame.pc = target;
          const writes = this.loopClockWrites(frame, target, pc);
          const clockWait =
            target <= pc &&
            ++this.backwardJumps >= CLOCK_WAIT_JUMPS &&
            Array.from(frame.clockBranches ?? []).some(
              ([condition, branch]) =>
                condition >= target &&
                condition < pc &&
                this.clockCanSelectAlternate(frame, condition, branch, writes) &&
                this.clockBranchExitsLoop(code, branch, target, pc),
            );
          // A skipped condition on the next iteration must not inherit an
          // earlier clock guard. Keep enclosing guards for nested loops.
          if (target <= pc) {
            this.noteRepeat(frames.length, frame.logic);
            frame.clockBackEdges ??= new Map();
            frame.clockBackEdges.set(pc, frame.clockWriteGeneration ?? 0);
            for (const condition of frame.clockBranches?.keys() ?? [])
              if (condition >= target && condition < pc) frame.clockBranches!.delete(condition);
          }
          if (clockWait) {
            // A clock busy-wait: resume at the loop head on the next host tick.
            if (this.clockWaitMs > CLOCK_WAIT_LIMIT_MS)
              throw new Error(
                `clock busy-wait in logic ${frame.logic} exceeded ${CLOCK_WAIT_LIMIT_MS / 1000} seconds of host time`,
              );
            if (this.observeOperation(frames, boundary, "completed")) {
              // The requested stop is itself the park; the resumed pass
              // re-polls the loop head under the ordinary slice guard.
              this.pendingLogic = frames;
              return;
            }
            this.parkedClockWait = true;
            this.pendingLogic = frames;
            return;
          }
          if (this.observeOperation(frames, boundary, "completed")) {
            this.pendingLogic = frames;
            return;
          }
          continue;
        }
        if (op === IF) {
          if (frame.condition === undefined) {
            this.clockReadPc = -1;
            if (this.conditionReplayUntil < 0) this.conditionOutcomes.clear();
            frame.condition = {
              pc: pc + 1,
              or: false,
              satisfied: false,
              negate: false,
              failed: false,
            };
          }
          const outcome = this.evalConditionList(code, frames);
          if (outcome === null) {
            this.pendingLogic = frames;
            return;
          }
          const { result, next } = outcome;
          delete frame.condition;
          this.conditionReplayUntil = -1;
          const body = next + 2;
          const end = body + readS16(code, next);
          if (this.clockReadLogic === frame.logic && this.clockReadPc > pc) {
            frame.clockBranches ??= new Map();
            frame.clockBranches.set(pc, {
              alternate: result ? end : body,
              taken: result ? body : end,
              result,
              clock: Array.from(this.vars.subarray(11, 15)),
              clauses: this.clockCondition(code, pc + 1),
            });
          } else frame.clockBranches?.delete(pc);
          frame.pc = result ? body : end;
          if (frame.pc < 0) throw this.damagedLogic(pc);
          // A pass resumed mid-list never captured the IF's own boundary.
          if (
            this.observeOperation(
              frames,
              boundary ?? this.observationBoundary(frames, pc, "if"),
              "completed",
            )
          ) {
            this.pendingLogic = frames;
            return;
          }
          continue;
        }
        if (op === 0x16 || op === 0x17) {
          if (pc + 1 >= code.length) throw this.damagedLogic(pc);
          const logic = op === 0x16 ? code[pc + 1]! : this.vars[code[pc + 1]!]!;
          const resource = this.loadLogic(logic);
          frame.pc = pc + 2;
          frames.push({
            logic,
            resource,
            pc: this.scanStart.get(logic) ?? 0,
            ...(this.executionArmed ? { callsite: pc } : {}),
          });
          if (frames.length > CALL_DEPTH_LIMIT) this.passWork = 0;
          if (this.observeOperation(frames, boundary, "completed")) {
            this.pendingLogic = frames;
            return;
          }
          continue;
        }
        const clockWrites = this.actionClockWrites(code, pc);
        if (clockWrites !== 0) {
          for (const active of frames) {
            // Ancestors are suspended just after their two-byte call action.
            const at = active === frame ? pc : active.pc - 2;
            active.clockWrites ??= new Map();
            const generations = active.clockWrites.get(at) ?? [0, 0, 0, 0];
            const generation = (active.clockWriteGeneration ?? 0) + 1;
            active.clockWriteGeneration = generation;
            for (let unit = 0; unit < 4; unit++)
              if (clockWrites & (1 << unit)) generations[unit] = generation;
            active.clockWrites.set(at, generations);
          }
        }
        try {
          frame.pc = this.dispatchAction(code, pc);
        } catch (error) {
          // A command cut off by the end of the LOGIC runs without the missing bytes, and the
          // pass ends after it. One that cannot do without them names the damage.
          if (error instanceof Error && this.cutShort(code, pc)) throw this.damagedLogic(pc);
          throw error;
        }
        if (this.observeOperation(frames, boundary, "completed")) {
          this.parkedClockWait = false;
          // The stop parks the pass — record the modal it just opened the
          // same way the uninterrupted park below does, since ackPrint may
          // clear the window itself before the next entry.
          this.parkedModalWait = this.modal !== null;
          this.pendingLogic = frames;
          return;
        }
        if (this.modal !== null) {
          this.parkedClockWait = false;
          this.parkedModalWait = true;
          this.pendingLogic = frames;
          return;
        }
      }
    } catch (wait) {
      // A host interaction that cannot answer synchronously suspends the pass:
      // the stack parks beside the pending interaction the throw armed. The
      // suspended operation reports its boundary, never a false completion.
      if (
        wait instanceof PassPause ||
        (wait instanceof ExecutionYield &&
          this.instructionBudget === Infinity &&
          ++this.passYields >= UNENDING_YIELDS)
      ) {
        if (!Number.isFinite(this.repeatDepth)) this.repeatLogic = frames.at(-1)!.logic;
        this.parkedClockWait = true;
        this.unendingPass = true;
        this.pendingLogic = frames;
        return;
      }
      if (wait instanceof HostWait || wait instanceof ExecutionYield) {
        this.parkedClockWait = false;
        this.pendingLogic = frames;
        this.yieldedExecution = wait instanceof ExecutionYield;
        if (wait instanceof HostWait) this.observeSuspension(frames);
        return;
      }
      // RoomChange/ContinuationAbort carry their responsible boundary to the
      // phase dispatcher, which reports the unwind beside the transition.
      if (
        (wait instanceof RoomChange || wait instanceof ContinuationAbort) &&
        wait.cause === undefined &&
        this.operationCause !== null
      )
        wait.cause = { type: "instruction", boundary: this.operationCause };
      if (!(wait instanceof RoomChange) && !(wait instanceof ContinuationAbort)) {
        const frame = frames.at(-1);
        if (frame) this.failedCommand = { error: wait, logic: frame.logic, pc: frame.pc };
        if (this.executionArmed) {
          this.executionFault = wait;
          this.pendingLogic = frames;
        }
      }
      throw wait;
    } finally {
      this.activation = caller;
    }
  }

  /** Snapshot the CNF condition without re-running said/have.key side effects. */
  private clockCondition(code: Uint8Array, from: number): ClockConditionTerm[][] {
    const clauses: ClockConditionTerm[][] = [];
    let group: ClockConditionTerm[] | null = null;
    let negate = false;
    for (let pc = from; code[pc] !== IF;) {
      const op = code[pc]!;
      if (op === NOT) {
        negate = true;
        pc++;
        continue;
      }
      if (op === OR) {
        if (group) clauses.push(group);
        group = group ? null : [];
        pc++;
        continue;
      }
      const first = code[pc + 1]!;
      const second = code[pc + 2]!;
      const leftClock = op >= 1 && op <= 6 && first >= 11 && first <= 14 ? first - 11 : -1;
      const rightClock =
        op >= 1 && op <= 6 && op % 2 === 0 && second >= 11 && second <= 14 ? second - 11 : -1;
      let term: ClockConditionTerm;
      if (leftClock >= 0 || rightClock >= 0) {
        term = {
          kind: "clock",
          comparison: (op - 1) >> 1,
          left: this.vars[first]!,
          right: op % 2 === 0 ? this.vars[second]! : second,
          leftClock,
          rightClock,
          negate,
        };
      } else {
        let value = this.conditionOutcomes.get(pc);
        if (value === undefined && op !== 0x0d && op !== 0x0e)
          value = this.evaluateCondition(code, pc).result;
        term = { kind: "fixed", value: value === undefined ? undefined : value !== negate };
      }
      if (group) group.push(term);
      else clauses.push([term]);
      negate = false;
      pc = this.skipCondition(code, pc);
    }
    return clauses;
  }

  /**
   * Sample coherent future clock states within the host-time ceiling. Treating
   * each comparison as independently flippable would accept tautologies such
   * as seconds<1 || seconds>0. Non-clock outcomes stay frozen, and skipped
   * side-effecting predicates remain unknown rather than being executed.
   */
  private clockCanSelectAlternate(
    frame: LogicFrame,
    condition: number,
    branch: ClockBranch,
    writes: number,
  ): boolean {
    const key = JSON.stringify([branch.result, branch.clock, branch.clauses, writes]);
    const cached = frame.clockFeasibility?.get(condition);
    if (cached?.key === key) return cached.result;
    const clock = branch.clock.slice();
    let possible = false;
    for (let seconds = 0; seconds < CLOCK_WAIT_LIMIT_MS / 1000; seconds++) {
      for (let unit = 0; unit < 4; unit++) {
        clock[unit] = (clock[unit]! + 1) & 255;
        if (unit === 3 || clock[unit] !== (unit < 2 ? 60 : 24)) break;
        clock[unit] = 0;
      }
      let result: boolean | undefined = true;
      for (const clause of branch.clauses) {
        let clauseResult: boolean | undefined = false;
        for (const term of clause) {
          let value: boolean | undefined;
          if (term.kind === "fixed") value = term.value;
          else {
            // A script reset of a lower unit also prevents its carry into
            // higher units. Unaffected units still advance together.
            const left =
              term.leftClock >= 0 && !(writes & ((1 << (term.leftClock + 1)) - 1))
                ? clock[term.leftClock]!
                : term.left;
            const right =
              term.rightClock >= 0 && !(writes & ((1 << (term.rightClock + 1)) - 1))
                ? clock[term.rightClock]!
                : term.right;
            value =
              (term.comparison === 0
                ? left === right
                : term.comparison === 1
                  ? left < right
                  : left > right) !== term.negate;
          }
          if (value === true) {
            clauseResult = true;
            break;
          }
          if (value === undefined) clauseResult = undefined;
        }
        if (clauseResult === false) {
          result = false;
          break;
        }
        if (clauseResult === undefined) result = undefined;
      }
      if (result !== undefined && result !== branch.result) {
        possible = true;
        break;
      }
    }
    frame.clockFeasibility ??= new Map();
    frame.clockFeasibility.set(condition, { key, result: possible });
    return possible;
  }

  /** Clock writes executed since this particular back edge's last iteration. */
  private loopClockWrites(frame: LogicFrame, start: number, backEdge: number): number {
    const after = frame.clockBackEdges?.get(backEdge) ?? 0;
    let mask = 0;
    for (const [pc, generations] of frame.clockWrites ?? []) {
      if (pc < start || pc >= backEdge) continue;
      for (let unit = 0; unit < 4; unit++) if (generations[unit]! > after) mask |= 1 << unit;
    }
    return mask;
  }

  /** Scalar destinations of AGI actions, including indirect assignment. */
  private actionClockWrites(code: Uint8Array, pc: number): number {
    const op = code[pc]!;
    const first = code[pc + 1]!;
    let destinations: number[];
    if ((op >= 1 && op <= 8) || op === 0x0a || (op >= 0xa5 && op <= 0xa8)) destinations = [first];
    else if (op === 0x09 || op === 0x0b) destinations = [this.vars[first]!];
    else if (op === 0x27) destinations = [code[pc + 2]!, code[pc + 3]!];
    else if ((op >= 0x31 && op <= 0x35) || op === 0x39 || op === 0x57 || op === 0x61 || op === 0x76)
      destinations = [code[pc + 2]!];
    else if (op === 0x45 || op === 0x82) destinations = [code[pc + 3]!];
    else return 0;
    let mask = 0;
    for (const destination of destinations)
      if (destination >= 11 && destination <= 14) mask |= 1 << (destination - 11);
    return mask;
  }

  /**
   * Can the untaken side of a clock branch leave this loop before it rejoins
   * the side that ran? Following the alternative distinguishes a controlling
   * condition from an incidental display/counter branch: a counted wait
   * (Police Quest logic 81 leaves only once enough clock changes were seen)
   * exits from inside its own body, while an incidental read merges back into
   * the common flow, whose later exits belong to the loop, not the clock.
   * Never execute conditions here: said/have.key have side effects.
   */
  private clockBranchExitsLoop(
    code: Uint8Array,
    branch: ClockBranch,
    start: number,
    backEdge: number,
  ): boolean {
    const common = this.loopFlow(code, branch.taken, start, backEdge);
    if (common === null) return false;
    const reached = this.loopFlow(code, branch.alternate, start, backEdge, common);
    return reached !== null && reached.has(-1);
  }

  /**
   * The instruction addresses reachable from `from` inside the loop without
   * crossing `stop`; -1 marks an exit from the loop. Null when the bytecode
   * cannot be followed.
   */
  private loopFlow(
    code: Uint8Array,
    from: number,
    start: number,
    backEdge: number,
    stop?: ReadonlySet<number>,
  ): Set<number> | null {
    const seen = new Set<number>();
    const pending = [from];
    while (pending.length > 0) {
      const pc = pending.pop()!;
      if (pc < start || pc > backEdge || code[pc] === 0x00) {
        seen.add(-1);
        continue;
      }
      if (pc === backEdge || seen.has(pc) || stop?.has(pc)) continue;
      seen.add(pc);
      const op = code[pc]!;
      if (op === GOTO) {
        pending.push(pc + 3 + readS16(code, pc + 1));
      } else if (op === IF) {
        let next = pc + 1;
        while (code[next] !== IF) {
          if (next >= code.length) return null;
          next =
            code[next] === NOT || code[next] === OR ? next + 1 : this.skipCondition(code, next);
        }
        const body = next + 3;
        pending.push(body, body + readS16(code, next + 1));
      } else {
        const spec = actionSpec(op, this.profile);
        if (!spec) return null;
        pending.push(pc + 1 + spec.operands.length);
      }
    }
    return seen;
  }

  /** Only before an instruction. An instruction budget is its own, stricter end. */
  private checkPassWork(): void {
    if (this.passWork-- <= 0 && this.instructionBudget === Infinity) throw new PassPause();
  }

  /** The outermost LOGIC wins; at one depth the lowest number, so the answer stays put. */
  private noteRepeat(depth: number, logic: number): void {
    if (depth > this.repeatDepth) return;
    if (depth === this.repeatDepth && logic >= this.repeatLogic) return;
    this.repeatDepth = depth;
    this.repeatLogic = logic;
  }

  private checkExecutionSlice(): void {
    if (this.executionArmed && this.executionSlice-- === 0) throw new ExecutionYield();
  }

  private gateExecution(
    frames: LogicFrame[],
    pc: number,
    kind: ExecutionBoundary["kind"],
    opcodePc = pc,
  ): boolean {
    if (this.executionGate === null) return false;
    const frame = frames[frames.length - 1]!;
    const boundary = frame.boundary ?? this.captureBoundary(frames, pc, kind, opcodePc);
    if (boundary.sequence === this.resumedSequence) {
      this.resumedSequence = null;
    } else if (this.executionGate(boundary)) {
      frame.boundary = boundary;
      this.latchStop({ type: "instruction", boundary }, boundary, boundary.sequence);
      return true;
    }
    delete frame.boundary;
    return false;
  }

  /** One retained cursor for normal, host-suspended and debugger-stepped IFs. */
  private evalConditionList(
    code: Uint8Array,
    frames: LogicFrame[],
  ): { result: boolean; next: number } | null {
    const cursor = frames[frames.length - 1]!.condition!;
    for (;;) {
      this.passWork--;
      this.checkExecutionSlice();
      const pc = cursor.pc;
      const b = code[pc]!;
      const predicatePc = cursor.or && b === NOT ? pc + 1 : pc;
      if (code[predicatePc] === undefined) throw this.damagedLogic(frames[frames.length - 1]!.pc);
      const evaluate =
        !cursor.failed && b !== IF && b !== OR && (cursor.or ? !cursor.satisfied : b !== NOT);
      const originPc = cursor.or ? pc : cursor.negate ? pc - 1 : pc;
      if (evaluate && this.gateExecution(frames, originPc, "predicate", predicatePc)) return null;
      // Bill each scanned item once per pass: a term that suspended the pass
      // resumes at its already-charged pc, and a serialized continuation
      // re-walks a completed prefix (pcs below the replay boundary) whose
      // outcomes are already recorded — neither is billed again. Skipped
      // terms, markers and fresh evaluations still count, keeping the scan
      // itself bounded.
      if (cursor.chargedPc !== pc && pc >= this.conditionReplayUntil) {
        this.consumeInstructionBudget();
        cursor.chargedPc = pc;
      }
      if (b === IF) {
        if (cursor.or) throw new Error("invalid condition byte 0xff in unterminated OR group");
        return { result: !cursor.failed, next: pc + 1 };
      }
      if (cursor.failed) {
        cursor.pc = b === OR || b === NOT ? pc + 1 : this.skipCondition(code, pc);
        continue;
      }
      if (b === OR) {
        if (cursor.or) {
          cursor.or = false;
          if (!cursor.satisfied) cursor.failed = true;
        } else {
          cursor.or = true;
          cursor.satisfied = false;
        }
        cursor.pc++;
        continue;
      }
      if (!cursor.or && b === NOT) {
        cursor.negate = true;
        cursor.pc++;
        continue;
      }
      if (cursor.or && cursor.satisfied) {
        cursor.pc = this.skipCondition(code, predicatePc);
        continue;
      }
      // The responsible term is captured before evaluation: a HostWait thrown
      // inside the handler still identifies it. Replayed prefix outcomes and
      // skipped terms emit nothing.
      const termBoundary = this.observationBoundary(frames, originPc, "predicate", predicatePc);
      this.operationCause = termBoundary;
      const { result, next, replayed } = this.evalOneCondition(code, predicatePc);
      cursor.pc = next;
      if (cursor.or) {
        if (result !== (b === NOT)) cursor.satisfied = true;
      } else {
        if (result === cursor.negate) cursor.failed = true;
        cursor.negate = false;
      }
      if (!replayed && this.observeOperation(frames, termBoundary, "completed", result))
        return null;
    }
  }

  private skipCondition(code: Uint8Array, pc: number): number {
    const b = code[pc]!;
    if (b === 0x0e) {
      const count = code[pc + 1]!;
      return pc + 2 + count * 2;
    }
    const spec = CONDITION_BY_CODE.get(b);
    if (!spec || b > this.profile.maxCondition)
      throw new Error(`invalid condition byte 0x${b.toString(16)} in skip`);
    return pc + 1 + spec.operands.length;
  }

  /** The code ends before the last operand of the action at `pc`. */
  private cutShort(code: Uint8Array, pc: number): boolean {
    const op = code[pc]!;
    const operands = actionSpec(op, this.profile)?.operands.length ?? 0;
    return op <= this.profile.maxAction && pc + 1 + operands > code.length;
  }

  /** The code jumps outside itself or ends where the interpreter needs another byte. */
  private damagedLogic(pc: number): Error {
    return new Error(`LOGIC ${this.activation?.logic ?? 0} is damaged at byte ${pc}`);
  }

  private consumeInstructionBudget(): void {
    if (--this.remainingInstructions < 0)
      throw new Error(
        `Playtest instruction budget exceeded in logic ${this.activation?.logic ?? 0}. Check for a loop that never returns.`,
      );
  }

  private evalOneCondition(
    code: Uint8Array,
    pc: number,
  ): { result: boolean; next: number; replayed: boolean } {
    // Resumed from a have.key suspension: conditions already evaluated replay
    // their recorded outcome (and stay out of the trace) rather than running
    // their side effects a second time.
    if (pc < this.conditionReplayUntil) {
      const recorded = this.conditionOutcomes.get(pc);
      if (recorded !== undefined)
        return { result: recorded, next: this.skipCondition(code, pc), replayed: true };
    }
    const outcome = this.evaluateCondition(code, pc);
    this.conditionOutcomes.set(pc, outcome.result);
    this.traceInstruction(code, pc, outcome.result);
    return { ...outcome, replayed: false };
  }

  private traceInstruction(code: Uint8Array, pc: number, result?: boolean): void {
    if (!this.trace.active && this.traceListener === null) return;
    const op = code[pc]!;
    const condition = result !== undefined;
    const spec = condition ? CONDITION_BY_CODE.get(op) : actionSpec(op, this.profile);
    // Trace dictionaries use messages 1..160 for actions, then the tests.
    const name =
      this.trace.logic === null
        ? undefined
        : this.loadLogic(this.trace.logic).messages[(condition ? 160 : 0) + op - 1];
    const argValues =
      condition && op === 14
        ? Array.from(
            { length: code[pc + 1]! },
            (_, i) => code[pc + 2 + i * 2]! | (code[pc + 3 + i * 2]! << 8),
          )
        : Array.from(code.subarray(pc + 1, pc + 1 + (spec?.operands.length ?? 0)));
    const logic = this.activation?.logic ?? 0;
    if (this.trace.active) {
      this.trace.append(
        `${logic}:${pc} ${name || op}(${argValues.join(",")})${condition ? ` ${result}` : ""}`,
      );
    }
    this.traceListener?.({
      logic,
      pc,
      op,
      args: argValues,
      ...(condition ? { result: result! } : {}),
      ...(name ? { name } : {}),
    });
  }

  private evaluateCondition(code: Uint8Array, pc: number): { result: boolean; next: number } {
    const b = code[pc]!;
    const o = (i: number) => code[pc + 1 + i]!;
    // Scalar comparisons against the clock variables mark this pass as a
    // possible clock busy-wait (see CLOCK_WAIT_JUMPS).
    if (b >= 0x01 && b <= 0x06) {
      const first = o(0);
      const second = (b & 1) === 0 ? o(1) : -1;
      if ((first >= 11 && first <= 14) || (second >= 11 && second <= 14)) {
        this.clockReadLogic = this.activation?.logic ?? -1;
        this.clockReadPc = pc;
      }
    }
    switch (b) {
      case 0x00:
        return { result: false, next: pc + 1 };
      case 0x01:
        return { result: this.vars[o(0)] === o(1), next: pc + 3 };
      case 0x02:
        return { result: this.vars[o(0)] === this.vars[o(1)], next: pc + 3 };
      case 0x03:
        return { result: this.vars[o(0)]! < o(1), next: pc + 3 };
      case 0x04:
        return { result: this.vars[o(0)]! < this.vars[o(1)]!, next: pc + 3 };
      case 0x05:
        return { result: this.vars[o(0)]! > o(1), next: pc + 3 };
      case 0x06:
        return { result: this.vars[o(0)]! > this.vars[o(1)]!, next: pc + 3 };
      case 0x07:
        return { result: this.flags[o(0)] !== 0, next: pc + 2 };
      case 0x08:
        return { result: this.flags[this.vars[o(0)]!] !== 0, next: pc + 2 };
      case 0x09:
        return { result: this.itemLocation(o(0)) === 0xff, next: pc + 2 };
      case 0x0a:
        return { result: this.itemLocation(o(0)) === this.vars[o(1)], next: pc + 3 };
      case 0x0b:
      case 0x10:
      case 0x11:
      case 0x12: {
        if (pc + 5 >= code.length) throw this.damagedLogic(pc);
        const obj = this.objects[o(0)]!;
        const [left, top, right, bottom] = [o(1), o(2), o(3), o(4)];
        if (!(top <= obj.y && obj.y <= bottom)) return { result: false, next: pc + 6 };
        const width = obj.width;
        const testX =
          b === 0x0b
            ? obj.x
            : b === 0x10
              ? -1
              : b === 0x11
                ? obj.x + Math.floor(width / 2)
                : obj.x + width - 1;
        const result =
          b === 0x10
            ? left <= obj.x && obj.x + width - 1 <= right
            : left <= testX && testX <= right;
        return { result, next: pc + 6 };
      }
      case 0x0c:
        return { result: this.controllers[o(0)] !== 0, next: pc + 2 };
      case 0x0d: {
        // have.key: bytecode may busy-loop on it (goto) inside one logic
        // invocation — help screens in text mode, "press any key" in graphics
        // mode. Keys pressed meanwhile are polled first. A host that offers a
        // blocking wait is used for such a loop in either mode, because a host
        // whose keys arrive by message can never deliver one while the
        // interpreter spins; the loop must first prove itself
        // (HAVE_KEY_BUSY_POLLS) so a once-per-cycle poll stays non-blocking
        // and the game keeps running. That holds in text mode too: the Space
        // Quest intro shows its captions on a text screen and polls have.key
        // once per cycle to let a key skip them. A host with no blocking wait
        // gets a synthesized Enter after a bounded number of polls so a
        // headless run never spins forever.
        if (this.vars[V_KEY] !== 0) return { result: true, next: pc + 1 };
        this.queueHostKeys(false);
        let pressed = this.pollRawKey();
        const blockingWait = this.host.waitKey;
        if (pressed === undefined) {
          if (blockingWait) {
            if (++this.haveKeyPolls > HAVE_KEY_BUSY_POLLS) {
              // A host that cannot answer synchronously suspends the whole
              // condition list; applyInteraction arms the replay bound at this
              // PC and enqueues the delivered key for the resumed poll.
              const delivered = this.hostCall({ kind: "key", condPc: pc }, () =>
                blockingWait.call(this.host),
              );
              this.inputQueue.enqueueKey(delivered ?? 0);
              pressed = this.pollRawKey();
            }
          } else if (++this.haveKeyPolls > HAVE_KEY_POLL_LIMIT) {
            pressed = AGI_KEY.ENTER;
          }
        }
        // The original writes v19's low byte only when nonzero and reports
        // false for extended (word) keycodes — F-keys and navigation codes
        // are consumed but never satisfy have.key.
        if (pressed !== undefined) {
          const low = pressed & 0xff;
          if (low !== 0) this.vars[V_KEY] = low;
          else pressed = 0;
        }
        return { result: pressed !== undefined && pressed !== 0, next: pc + 1 };
      }
      case 0x0e: {
        const count = code[pc + 1]!;
        const ids: number[] = [];
        for (let i = 0; i < count; i++)
          ids.push(code[pc + 2 + i * 2]! | (code[pc + 3 + i * 2]! << 8));
        return { result: this.evalSaid(ids), next: pc + 2 + count * 2 };
      }
      case 0x0f: {
        const a = this.normalizeString(this.strings[o(0)] ?? "");
        const b2 = this.normalizeString(this.strings[o(1)] ?? "");
        return { result: a === b2, next: pc + 3 };
      }
      case 0x13:
        // click.move.pending (Amiga 2.31x dispatch bound): the handler tests
        // ego's motion mode against the click-move mode. The IIgs 1.014 and
        // Amiga 2.082 evaluators' bounds admit 0x13 but their 19-entry
        // handler tables end at 0x12: the slot reads past the table
        // (docs/fidelity.md "Apple IIgs interpreter", "Amiga interpreter
        // profiles").
        if (this.profile.maxCondition < 0x13)
          throw new Error(`invalid condition byte 0x${b.toString(16)}`);
        if (this.profile.condition0x13 === "wild-dispatch")
          throw new Error(`condition 0x13 has no handler entry on ${this.profile.id}`);
        if (this.profile.condition0x13 === "constant-false") return { result: false, next: pc + 1 };
        return { result: this.objects[0]!.motionMode === MOTION_CLICK_MOVE, next: pc + 1 };
      default:
        throw new Error(`invalid condition byte 0x${b.toString(16)}`);
    }
  }

  private evalSaid(pattern: number[]): boolean {
    if (this.flags[F_INPUT_READY] === 0) return false;
    // Spec: said can run only when the parser count/error position is nonzero.
    if (this.parserCount === 0) return false;
    if (this.flags[F_SAID_MATCHED] !== 0) return false;
    let wi = 0;
    for (const p of pattern) {
      if (p === 0x270f && this.profile.wordSequenceTailTerminator) {
        this.flags[F_SAID_MATCHED] = 1;
        return true;
      }
      if (wi >= this.parsedWords.length) return false;
      if (p !== 0x0001 && p !== this.parsedWords[wi]) return false;
      wi++;
    }
    // Exact match: every retained identifier consumed, and no trailing
    // unknown token (the parser count then exceeds the identifier count).
    if (wi !== this.parsedWords.length || this.parserCount !== this.parsedWords.length)
      return false;
    this.flags[F_SAID_MATCHED] = 1;
    return true;
  }

  private normalizeString(s: string): string {
    return s.toLowerCase().replace(/[ \t.,;:'!-]/g, "");
  }

  // ---------- inventory (minimal: location bytes) ----------

  private readonly itemLocations = new Uint8Array(256);

  itemLocation(item: number): number {
    return this.itemLocations[item] ?? 0;
  }

  /** Host inventory writes use OBJECT identities; room 255 means carried (Objects and objects). */
  setItemLocation(item: number, room: number): void {
    if (
      !Number.isInteger(item) ||
      item < 0 ||
      item >= this.itemNames().length ||
      !Number.isInteger(room) ||
      room < 0 ||
      room > 255
    )
      throw new Error("Inventory location needs an OBJECT item and a room from 0 to 255.");
    this.assertExecutionBoundary();
    this.itemLocations[item] = room;
  }

  /**
   * display / display.v: text at a cell position with the current attribute.
   * CR and LF break to the next row, capped at row 24, and the character
   * after column 39 wraps the same way; both continue at the routine's start
   * column, which only a message window sets, so a display call resumes at
   * column 0. docs/fidelity.md: display-line-layout
   */
  private display(row: number, col: number, text: string): void {
    const a = this.textAttr();
    let r = row;
    let c = col;
    const lineBreak = (): void => {
      if (r < TEXT_ROWS - 1) r++;
      c = 0;
    };
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      if (ch === 0x0a || ch === 0x0d) {
        lineBreak();
        continue;
      }
      this.text.put(r, c, ch, a);
      if (++c > TEXT_COLS - 1) lineBreak();
    }
    this.host.displayAt(row, col, text);
  }

  // ---------- messages ----------

  private message(num: number): string {
    return this.expandMessage(this.rawMessage(num));
  }

  /**
   * Left-to-right formatting with a stack of inserts and their message contexts.
   * Shared output/work limits protect the host, including non-emitting cycles;
   * they are not the original's line-layout bound. Window wrapping stays separate.
   * See docs/fidelity.md, "Original message formatter".
   */
  private expandMessage(text: string): string {
    const frames = [{ text, offset: 0, logic: undefined as number | undefined }];
    const capacity = 20 * TEXT_COLS;
    let work = 16_384;
    let output = "";
    while (frames.length > 0 && output.length < capacity && work-- > 0) {
      const frame = frames[frames.length - 1]!;
      if (frame.offset >= frame.text.length) {
        frames.pop();
        continue;
      }
      const ch = frame.text.charAt(frame.offset++);
      if (ch === "\\" && this.profile.messageEscape && frame.offset < frame.text.length) {
        output += frame.text.charAt(frame.offset++);
        this.text.escaped = true;
        continue;
      }
      if (ch !== "%") {
        output += ch;
        continue;
      }
      const letter = frame.text.charAt(frame.offset++);
      // Unknown codes consume exactly one character after %, leaving digits literal.
      if (!"vsmgow".includes(letter) || letter === "") continue;
      const readNumber = (): number => {
        let value = 0;
        while (work > 0) {
          const digit = frame.text.charCodeAt(frame.offset) - 48;
          if (!(digit >= 0 && digit <= 9)) break;
          value = value * 10 + digit;
          frame.offset++;
          work--;
        }
        return value;
      };
      const n = readNumber();
      if (work <= 0) break;
      let inserted: string;
      let logic = frame.logic;
      switch (letter) {
        case "v": {
          let value = String(this.vars[n] ?? 0);
          if (frame.text.charAt(frame.offset) === "|") {
            frame.offset++;
            const width = readNumber();
            if (work <= 0) return output;
            value = value.padStart(Math.min(TEXT_COLS, width), "0");
          }
          output += value.slice(0, capacity - output.length);
          continue;
        }
        case "s":
          inserted = this.strings[n] ?? "";
          break;
        case "g":
          logic = 0;
          inserted = this.rawMessage(n, logic);
          break;
        case "m":
          inserted = this.rawMessage(n, logic);
          break;
        case "o":
          inserted = this.itemNames()[this.vars[n] ?? 0] ?? "";
          break;
        default: // w
          inserted = this.parsedWordTexts[n - 1] ?? "";
      }
      frames.push({ text: inserted, offset: 0, logic });
    }
    return output;
  }

  /** A logic's stored message text before formatting; logic 0 for %g. */
  private rawMessage(num: number, logic?: number): string {
    const messages =
      logic === undefined ? this.activation?.messages : this.loadLogic(logic).messages;
    if (!messages || num < 1 || num >= messages.length + 1) {
      throw new Error(
        `message ${num} out of range for ${logic === undefined ? "current logic" : `logic ${logic}`}`,
      );
    }
    return messages[num - 1] ?? "";
  }

  // ---------- action dispatch ----------

  private dispatchAction(code: Uint8Array, pc: number): number {
    const op = code[pc]!;
    const spec = actionSpec(op, this.profile);
    if (!spec) {
      throw new UnimplementedOpcodeError(op, "<not an action>", this.activation?.logic ?? -1, pc);
    }
    // Profile action range (spec "Main stream grammar"): bytes above the
    // profile's last action are not actions in that profile.
    if (op > this.profile.maxAction) {
      throw new UnimplementedOpcodeError(op, spec.name, this.activation?.logic ?? -1, pc);
    }
    const a = (i: number) => code[pc + 1 + i]!;
    const next = pc + 1 + spec.operands.length;
    const obj = (i: number) => this.objects[a(i)]!;

    switch (op) {
      // scalar state
      case 0x01:
        this.vars[a(0)] = Math.min(255, this.vars[a(0)]! + 1);
        return next;
      case 0x02:
        this.vars[a(0)] = Math.max(0, this.vars[a(0)]! - 1);
        return next;
      case 0x03:
        this.vars[a(0)] = a(1);
        return next;
      case 0x04:
        this.vars[a(0)] = this.vars[a(1)]!;
        return next;
      case 0x05:
        this.vars[a(0)] = (this.vars[a(0)]! + a(1)) & 0xff;
        return next;
      case 0x06:
        this.vars[a(0)] = (this.vars[a(0)]! + this.vars[a(1)]!) & 0xff;
        return next;
      case 0x07:
        this.vars[a(0)] = (this.vars[a(0)]! - a(1)) & 0xff;
        return next;
      case 0x08:
        this.vars[a(0)] = (this.vars[a(0)]! - this.vars[a(1)]!) & 0xff;
        return next;
      case 0x09:
        this.vars[this.vars[a(0)]!] = this.vars[a(1)]!;
        return next;
      case 0x0a:
        this.vars[a(0)] = this.vars[this.vars[a(1)]!]!;
        return next;
      case 0x0b:
        this.vars[this.vars[a(0)]!] = a(1);
        return next;

      // flags
      case 0x0c:
        this.flags[a(0)] = 1;
        return next;
      case 0x0d:
        this.flags[a(0)] = 0;
        return next;
      case 0x0e:
        this.flags[a(0)] = this.flags[a(0)]! ^ 1;
        return next;
      case 0x0f:
        this.flags[this.vars[a(0)]!] = 1;
        return next;
      case 0x10:
        this.flags[this.vars[a(0)]!] = 0;
        return next;
      case 0x11: {
        const f = this.vars[a(0)]!;
        this.flags[f] = this.flags[f]! ^ 1;
        return next;
      }

      // room and logic control
      // new.room / new.room.v never return: newRoom throws RoomChange.
      // new.room: the Gold Rush 3.002.149 build aliases immediate destinations
      // before the common room effects (spec); every other profile passes the
      // destination through unchanged. The variable form is never aliased.
      case 0x12:
        return this.newRoom(this.profile.roomAliases?.get(a(0)) ?? a(0));
      case 0x13:
        return this.newRoom(this.vars[a(0)]!);
      case 0x14:
        this.loadLogicRecorded(a(0));
        return next;
      case 0x15:
        this.loadLogicRecorded(this.vars[a(0)]!);
        return next;
      // 0x16 call and 0x17 call.v never arrive here: runLogicStack pushes their frame.

      // picture
      case 0x18: {
        const num = this.vars[a(0)]!;
        this.loadPicture(num);
        this.record(REPLAY_LOAD_PICTURE, num);
        return next;
      }
      case 0x19: {
        const num = this.vars[a(0)]!;
        // The screen keeps the old picture until show.pic; a dissolve starts from it.
        if (this.profile.showPictureReveal !== "instant" && this.dissolveFrom === null)
          this.dissolveFrom = this.composedVisual();
        this.passWork -= PICTURE_WORK;
        this.drawPicture(num);
        this.record(REPLAY_DRAW_PICTURE, num);
        return next;
      }
      case 0x1a: {
        this.pictureShown = true;
        if (this.profile.showPictureClearsF15) {
          this.flags[15] = 0;
          this.closeWindowOnTop();
        }
        const window = this.persistentWindow;
        const visibleWindow = window
          ? this.text.save(window.top, window.left, window.bottom, window.right)
          : null;
        const windowErased = window?.window
          ? captureWindowErased(this.text, window.window)
          : undefined;
        // Presenting the picture repaints its band; text there is gone.
        if (!this.textMode) {
          this.text.fill(this.displayBaseRow, 0, this.displayBaseRow + 20, TEXT_COLS - 1, 0, 0);
          this.text.clearPictureTitleFill(this.displayBaseRow);
        }
        if (visibleWindow) {
          this.text.restore(visibleWindow);
          if (window?.window) {
            stampWindowOverlayOnly(
              this.text,
              windowErased ? { ...window.window, erased: windowErased } : window.window,
              false,
            );
          }
        }
        if (!this.pictureRevealInstant) this.startDissolve(this.dissolveFrom);
        this.dissolveFrom = null;
        this.screenShown = true;
        return next;
      }
      case 0x1b: {
        const num = this.vars[a(0)]!;
        this.discardPicture(num);
        this.record(REPLAY_DISCARD_PICTURE, num);
        return next;
      }
      case 0x1c: {
        const num = this.vars[a(0)]!;
        this.passWork -= PICTURE_WORK;
        this.overlayPicture(num);
        this.record(REPLAY_OVERLAY_PICTURE, num);
        return next;
      }
      case 0x1d:
        this.showPriScreen();
        return next;
      case 0x1e:
        this.loadViewRecorded(a(0));
        return next;
      case 0x1f:
        this.loadViewRecorded(this.vars[a(0)]!);
        return next;
      case 0x20:
        this.discardViewRecorded(a(0));
        return next;

      // object setup
      case 0x21: {
        const o = obj(0);
        if (!o.update) {
          // animate.obj resets the state flags, not the object's scalar data.
          // Reusing a title screen object must not carry fixed priority or ignored
          // boundaries into an ordinary room screen object.
          o.active = false;
          o.update = true;
          o.earlierPartition = false;
          o.newlyPositioned = false;
          o.cycleDelay = false;
          o.stationary = false;
          o.cycling = true;
          o.fixedPriority = false;
          o.observeHorizon = true;
          o.observeBlocks = true;
          o.observeObjects = true;
          o.loopFixed = false;
          o.waterGate = null;
          o.direction = 0;
          o.motionMode = MOTION_NORMAL;
          o.cycleMode = CYCLE_FORWARD;
        }
        return next;
      }
      case 0x22:
        this.unanimateAll();
        return next;
      case 0x23: {
        const o = obj(0);
        if (o.active) return next;
        const view = this.views.get(o.view);
        if (!view || !readViewCel(view, o.loop, o.cel))
          throw new Error("draw requires a selected cel");
        this.placeObject(o);
        o.prevX = o.x;
        o.prevY = o.y;
        o.active = true;
        o.earlierPartition = false;
        // draw clears the pending end.of.loop/reverse.loop delay bit
        // (docs/fidelity.md flag table: "draw clears").
        o.cycleDelay = false;
        // The cel now covers whatever text lies under it (hideTextUnderScreenObjects);
        // text written from here on lies on top of it.
        this.stampDraw(o);
        this.presentationDirty = true;
        this.updateEgoVisibility();
        return next;
      }
      case 0x24: {
        const o = obj(0);
        if (o === this.objects[0]) this.cancelPcWalk(true);
        // Erasing restores the pixels saved when the cel was drawn: text
        // written since then is gone.
        if (o.active) this.restoreBehind(o);
        o.active = false;
        this.presentationDirty = true;
        this.updateEgoVisibility();
        return next;
      }
      // position and position.v write the coordinates and their saved pair;
      // the originals leave the newly-positioned bit to the reposition family.
      // 2.001 and 2.089 run the horizon/placement routine when the object is
      // DRAWN, then snapshot the saved pair from the possibly-adjusted
      // coordinates (docs/fidelity.md "Original position handlers", F-motion-02).
      case 0x25: {
        const o = obj(0);
        if (o === this.objects[0]) this.cancelPcWalk(true);
        o.x = a(1);
        o.y = a(2);
        if (this.profile.positionActionOrder === "place-when-drawn" && o.active)
          this.placeObject(o);
        o.prevX = o.x;
        o.prevY = o.y;
        return next;
      }
      case 0x26: {
        const o = obj(0);
        if (o === this.objects[0]) this.cancelPcWalk(true);
        o.x = this.vars[a(1)]!;
        o.y = this.vars[a(2)]!;
        if (this.profile.positionActionOrder === "place-when-drawn" && o.active)
          this.placeObject(o);
        o.prevX = o.x;
        o.prevY = o.y;
        return next;
      }
      case 0x27: {
        const o = obj(0);
        this.vars[a(1)] = o.x;
        this.vars[a(2)] = o.y;
        return next;
      }
      case 0x28: {
        // reposition: signed 8-bit deltas from variables; negative underflow
        // clamps to zero; the object is newly positioned and placement runs,
        // which also refreshes f0/f3 for ego (spec, action 0x28). Like
        // reposition.to, the previous-position snapshot is left alone.
        const o = obj(0);
        if (o === this.objects[0]) this.cancelPcWalk(true);
        const dx = (this.vars[a(1)]! << 24) >> 24;
        const dy = (this.vars[a(2)]! << 24) >> 24;
        o.x = Math.max(0, o.x + dx);
        o.y = Math.max(0, o.y + dy);
        o.newlyPositioned = true;
        this.placeObject(o);
        return next;
      }
      case 0x29:
        this.loadView(a(1));
        this.setView(obj(0), a(1));
        return next;
      case 0x2a: {
        const view = this.vars[a(1)]!;
        this.loadView(view);
        this.setView(obj(0), view);
        return next;
      }
      case 0x2b:
        this.setLoop(obj(0), a(1));
        return next;
      case 0x2c:
        this.setLoop(obj(0), this.vars[a(1)]!);
        return next;
      case 0x2d:
        obj(0).loopFixed = true;
        return next;
      case 0x2e:
        obj(0).loopFixed = false;
        return next;
      case 0x2f: {
        const o = obj(0);
        o.cel = a(1);
        o.cycleDelay = false;
        this.updateCelSize(o);
        return next;
      }
      case 0x30: {
        const o = obj(0);
        o.cel = this.vars[a(1)]!;
        o.cycleDelay = false;
        this.updateCelSize(o);
        return next;
      }
      case 0x31:
        this.vars[a(1)] = Math.max(0, this.celCount(obj(0)) - 1);
        return next;
      case 0x32:
        this.vars[a(1)] = obj(0).cel;
        return next;
      case 0x33:
        this.vars[a(1)] = obj(0).loop;
        return next;
      case 0x34:
        this.vars[a(1)] = obj(0).view;
        return next;
      case 0x35: {
        const view = this.views.get(obj(0).view);
        this.vars[a(1)] = view ? view.loops.length : 0;
        return next;
      }
      case 0x36:
        obj(0).fixedPriority = true;
        obj(0).priority = a(1);
        return next;
      case 0x37:
        obj(0).fixedPriority = true;
        obj(0).priority = this.vars[a(1)]!;
        return next;
      case 0x38:
        obj(0).fixedPriority = false;
        return next;
      case 0x39:
        this.vars[a(1)] = obj(0).priority;
        return next;
      case 0x3a: {
        const o = obj(0);
        if (o.active) {
          if (o === this.objects[0]) this.cancelPcWalk(true);
          o.earlierPartition = true;
        }
        return next;
      }
      case 0x3b:
        if (obj(0).active) obj(0).earlierPartition = false;
        return next;
      // Object behavior: force.update refreshes both object lists, including
      // stopped objects, without advancing motion/cycling. Restore every old
      // rectangle before stamping any new draw (docs/fidelity.md:
      // text-under-later-graphics); the operand does not restrict the refresh.
      case 0x3c:
        for (const o of this.objects) if (o.active) this.restoreBehind(o);
        for (const o of this.objects) if (o.active) this.stampDraw(o);
        this.updateEgoVisibility();
        return next;
      case 0x3d:
        obj(0).observeHorizon = false;
        return next;
      case 0x3e:
        obj(0).observeHorizon = true;
        return next;
      case 0x3f:
        this.horizon = a(0);
        return next;
      case 0x40:
      case 0x41: {
        // Independent restriction bits; only obj.on.anything clears them.
        // docs/fidelity.md: Original complete movement and follow audit.
        const o = obj(0);
        const gate = op === 0x40 ? "on" : "off";
        o.waterGate = o.waterGate === null || o.waterGate === gate ? gate : "both";
        return next;
      }
      case 0x42:
        obj(0).waterGate = null;
        return next; // obj.on.anything
      case 0x43:
        obj(0).observeObjects = false;
        return next;
      case 0x44:
        obj(0).observeObjects = true;
        return next;
      case 0x46:
        obj(0).cycling = false;
        return next;
      case 0x47:
        obj(0).cycling = true;
        return next;
      case 0x48:
        // normal.cycle also re-enables cycling; the cadence counters and the
        // update partition are untouched (docs/fidelity.md, motion audit).
        obj(0).cycleMode = CYCLE_FORWARD;
        obj(0).cycling = true;
        return next;
      case 0x49: {
        const o = obj(0);
        o.cycleMode = CYCLE_END_OF_LOOP;
        o.earlierPartition = false; // docs/fidelity.md: completion-animation-updates
        o.cycleDelay = true;
        o.paramBank[0] = a(1); // the completion flag shares the bank's first byte
        this.flags[a(1)] = 0;
        o.cycling = true;
        return next;
      }
      case 0x4a:
        obj(0).cycleMode = CYCLE_REVERSE;
        obj(0).cycling = true;
        return next;
      case 0x4b: {
        const o = obj(0);
        o.cycleMode = CYCLE_REVERSE_LOOP;
        o.earlierPartition = false;
        o.cycleDelay = true;
        o.paramBank[0] = a(1);
        this.flags[a(1)] = 0;
        o.cycling = true;
        return next;
      }
      case 0x51:
        this.startMoveObj(obj(0), a(1), a(2), a(3), a(4));
        return next;
      case 0x52:
        this.startMoveObj(obj(0), this.vars[a(1)]!, this.vars[a(2)]!, this.vars[a(3)]!, a(4));
        return next;
      case 0x53: {
        const o = obj(0);
        if (o === this.objects[0]) this.pcWalkTarget = null;
        o.motionMode = MOTION_FOLLOW;
        // The threshold captures max(request, current step size) at command
        // time; the retry byte starts at 255 and the fourth byte keeps
        // whatever was there (docs/fidelity.md, motion audit).
        o.paramBank[0] = Math.max(a(1), o.stepSize) & 0xff;
        o.paramBank[1] = a(2);
        o.paramBank[2] = 255;
        o.earlierPartition = false; // selects updating, like move.obj
        this.flags[a(2)] = 0;
        return next;
      }
      case 0x54: {
        const o = obj(0);
        o.motionMode = MOTION_WANDER;
        // The PC handler zeroes the countdown (the bank's first byte); the
        // Amiga and IIgs handlers leave the word as they found it.
        if (this.profile.motionCounters === "byte") o.paramBank[0] = 0;
        if (o === this.objects[0]) {
          this.directionCoupling = 0;
          this.pcWalkTarget = null;
        }
        return next;
      }
      case 0x4c: {
        const o = obj(0);
        o.cycleTime = this.vars[a(1)]!;
        o.cycleCount = o.cycleTime;
        return next;
      }
      case 0x4f:
        obj(0).stepSize = this.vars[a(1)]!;
        return next;
      case 0x50:
        obj(0).stepTime = this.vars[a(1)]!;
        obj(0).stepCount = this.vars[a(1)]!;
        return next;
      case 0x45: {
        const aObj = obj(0);
        const bObj = obj(1);
        if (!aObj.active || !bObj.active) {
          this.vars[a(2)] = 255;
        } else {
          const ax = aObj.x + Math.floor(aObj.width / 2);
          const bx = bObj.x + Math.floor(bObj.width / 2);
          const d = Math.abs(ax - bx) + Math.abs(aObj.y - bObj.y);
          const cap = this.profile.objectDistanceCap;
          this.vars[a(2)] = cap === null ? d & 0xff : Math.min(cap, d);
        }
        return next;
      }
      case 0x4d: {
        const o = obj(0);
        o.direction = 0;
        if (this.profile.movementClear === "later") o.motionMode = MOTION_NORMAL;
        if (o === this.objects[0]) {
          this.pcWalkTarget = null;
          this.vars[V_EGO_DIR] = 0;
          this.directionCoupling = 0;
        }
        return next;
      }
      case 0x4e: {
        const o = obj(0);
        if (this.profile.movementClear === "later") o.motionMode = MOTION_NORMAL;
        if (o === this.objects[0]) {
          this.pcWalkTarget = null;
          this.vars[V_EGO_DIR] = 0;
          this.directionCoupling = 1;
        }
        return next;
      }
      case 0x56: {
        const o = obj(0);
        o.direction = this.vars[a(1)]!;
        if (o === this.objects[0]) {
          this.pcWalkTarget = null;
          this.vars[V_EGO_DIR] = o.direction;
        }
        return next;
      }
      case 0x57:
        this.vars[a(1)] = obj(0).direction;
        return next;
      case 0x55: {
        const o = obj(0);
        if (o === this.objects[0]) this.cancelPcWalk(true);
        o.motionMode = MOTION_NORMAL;
        return next;
      }
      case 0x58:
        obj(0).observeBlocks = false;
        return next;
      case 0x59:
        obj(0).observeBlocks = true;
        return next;
      case 0x5a:
        this.blockRect = { left: a(0), top: a(1), right: a(2), bottom: a(3) };
        return next;
      case 0x5b:
        this.blockRect = null;
        return next;

      // inventory
      case 0x5c:
        this.itemLocations[a(0)] = 0xff;
        return next;
      case 0x5d:
        this.itemLocations[this.vars[a(0)]!] = 0xff;
        return next;
      case 0x5e:
        this.itemLocations[a(0)] = 0;
        return next;
      case 0x5f:
        this.itemLocations[a(0)] = this.vars[a(1)]!;
        return next;
      case 0x60:
        this.itemLocations[this.vars[a(0)]!] = this.vars[a(1)]!;
        return next;
      case 0x61:
        this.vars[a(1)] = this.itemLocations[this.vars[a(0)]!]!;
        return next;

      // transient views and inventory UI
      case 0x7a:
        this.addToPicRecorded(a(0), a(1), a(2), a(3), a(4), a(5), a(6));
        return next;
      case 0x7b: {
        this.addToPicRecorded(
          this.vars[a(0)]!,
          this.vars[a(1)]!,
          this.vars[a(2)]!,
          this.vars[a(3)]!,
          this.vars[a(4)]!,
          this.vars[a(5)]!,
          this.vars[a(6)]!,
        );
        return next;
      }
      case 0x7c:
        this.openInventory();
        return next;
      case 0x81:
        this.showObj(a(0));
        return next;
      case 0xa2:
        this.showObj(this.vars[a(0)]!);
        return next;

      // persistence and session control
      case 0x7d:
        // Save writes the real file image: header plus the profile's
        // length-prefixed blocks (spec "Save action outcomes"). A host that
        // cannot answer suspends the pass and applies through
        // applyInteraction when its answer lands.
        if (this.host.listSaveGames) this.selectSavedGame("save", next);
        else {
          const save = this.host.saveGame;
          if (save)
            this.hostCall({ kind: "saveDirect", next }, () =>
              save.call(this.host, this.serialize()),
            );
          this.controllers.fill(0);
        }
        return next;
      case 0x7e: {
        if (this.host.listSaveGames) {
          this.selectSavedGame("restore", next);
          return next;
        }
        const restore = this.host.restoreGame;
        const image = restore
          ? this.hostCall({ kind: "restore", next }, () => restore.call(this.host))
          : null;
        this.controllers.fill(0);
        // Cancel and file-open failure are recoverable and continue after the
        // restore action; a successful restore aborts the continuation
        // instead (spec "Restore action outcomes").
        if (image === null || image === undefined) return next;
        this.beginRestore(image);
        return next;
      }
      case 0x85: {
        // obj.status.v formats the record fields through the original's
        // shared message box — a modal that suspends the pass until a key
        // acknowledges it (docs/fidelity.md, "Original obj.status.v modal").
        const num = this.vars[a(0)]!;
        const o = this.objects[num]!;
        this.emitPrint(
          `Object ${num}:\nx: ${o.x}  xsize: ${o.width}\ny: ${o.y}  ysize: ${o.height}\npri: ${o.priority}\nstepsize: ${o.stepSize}`,
        );
        return next;
      }
      case 0x87: {
        // This allocator retains the container and reserves replay capacity;
        // the spec defines the diagnostic categories, not a DOS heap layout.
        const containerBytes = Array.from(this.container.files.values()).reduce(
          (sum, bytes) => sum + bytes.length,
          0,
        );
        const capacity = Math.max(this.scriptCapacity, this.maximumReplayPairs);
        const lines = [
          `heap size: ${containerBytes + capacity * 2}`,
          `current/max use: ${containerBytes + this.replay.length * 2}/${containerBytes + this.maximumReplayPairs * 2}`,
          `maximum script use: ${this.maximumReplayPairs * 2}`,
        ];
        if (this.profile.heapDiagnosticExtraLine)
          lines.push(`rm.0, etc.: ${this.container.getResource("logic", 0)?.length ?? 0}`);
        this.host.logText?.(lines.join("\n"));
        return next;
      }
      case 0x88: {
        // pause: stop sound, fixed pause message, wait for acknowledgement.
        this.stopSound();
        this.emitPrint("Game paused. Press ENTER to continue.", undefined, true, true);
        return next;
      }

      // Sound resource lifecycle; the host supplies independent sound ticks.
      case 0x62: {
        this.loadSound(a(0));
        this.record(REPLAY_LOAD_SOUND, a(0));
        return next;
      }
      case 0x63: {
        // StopSnd runs FIRST — setting the interrupted sound's done flag —
        // then the operands are read, the new done flag resets, and only then
        // can the lookup fault (all 20 shipped profiles: docs/fidelity.md,
        // "Sound verdicts").
        this.stopSound();
        this.flags[a(1)] = 0;
        const soundData = this.sounds.get(a(0));
        if (!soundData) throw new Error(`sound ${a(0)} is not loaded`);
        this.soundPlayback = new SoundPlayback(
          this.profile,
          soundData,
          this.host.soundDevice?.() ?? 1,
          (message) => this.host.logText?.(`Sound ${a(0)}: ${message}`),
        );
        this.playingSound = a(0);
        this.soundBegan = true;
        this.soundDoneFlag = a(1);
        this.host.playSound?.(a(0), soundData);
        return next;
      }
      case 0x64:
        this.stopSound();
        return next;

      // text and input
      case 0x65:
        this.emitPrint(this.message(a(0)));
        return next;
      case 0x66:
        this.emitPrint(this.message(this.vars[a(0)]!));
        return next;
      case 0x68:
        this.display(this.vars[a(0)]!, this.vars[a(1)]!, this.message(this.vars[a(2)]!));
        return next;
      case 0x69:
        // clear.lines: full-width rows, painted with the colour operand.
        this.text.fill(a(0), 0, a(1), TEXT_COLS - 1, 0x20, attr(this.textFg, a(2)));
        this.host.clearLines?.(a(0), a(1), a(2));
        return next;
      case 0x6a:
        // text.screen: fill the whole surface with the text attribute pair.
        this.textMode = true;
        this.text.fill(0, 0, TEXT_ROWS - 1, TEXT_COLS - 1, 0x20, this.textAttr());
        this.host.setTextMode?.(true);
        this.host.clearText?.();
        return next;
      case 0x6b:
        // graphics: back to the picture; redraw status/input areas.
        this.textMode = false;
        this.text.clear();
        this.drawStatus();
        this.drawInputRow();
        this.host.setTextMode?.(false);
        this.host.clearText?.();
        return next;
      case 0x6c:
        this.inputPrompt = this.message(a(0)).charAt(0);
        this.drawInputRow();
        return next;
      case 0x6d:
        this.textFg = a(0);
        this.textBg = a(1);
        return next;
      case 0x6e:
        this.startShake(a(0));
        return next;
      case 0x6f:
        if (this.displayBaseRow !== a(0)) this.presentationDirty = true;
        this.displayBaseRow = a(0);
        this.inputRow = a(1);
        this.statusRow = a(2);
        return next;
      case 0x67:
        this.display(a(0), a(1), this.message(a(2)));
        return next;
      case 0x70:
        if (this.amigaStatusGated()) return next;
        this.statusEnabled = true;
        this.drawStatus();
        return next;
      case 0x71:
        if (this.amigaStatusGated()) return next;
        if (this.profile.statusLineGate === "pic-top-and-enabled" && !this.statusEnabled)
          return next;
        this.statusEnabled = false;
        if (this.profile.presentation === "amiga") this.eraseAmigaTitleArea();
        else this.text.fill(this.statusRow, 0, this.statusRow, TEXT_COLS - 1, 0, 0);
        this.host.statusLine("");
        return next;
      case 0x72:
        this.setString(a(0), this.message(a(1)));
        return next;
      case 0x73: {
        // get.string: prompt drawn at (row, col) — or the input row when the
        // row is off the surface — then the host edit; accepted text stores
        // at most min(maxLen, 39) characters and is echoed. A host that cannot
        // answer synchronously suspends; applyInteraction completes the store.
        const prompt = this.message(a(1));
        const row = a(2) < TEXT_ROWS ? a(2) : this.inputRow;
        const col = a(2) < TEXT_ROWS ? a(3) : 0;
        const maxLen = Math.min(a(4), 39);
        this.text.write(row, col, prompt, this.textAttr());
        const ask = this.host.promptString;
        const value = ask
          ? this.hostCall(
              {
                kind: "getstring",
                next,
                slot: a(0),
                promptLen: prompt.length,
                maxLen,
                row,
                col,
              },
              () => ask.call(this.host, prompt, a(4), row, col) ?? "",
            ).slice(0, maxLen)
          : "";
        this.setString(a(0), value);
        this.text.write(row, col + prompt.length, value, this.textAttr());
        return next;
      }
      // parse: slot numbers outside the profile's range produce no parse (spec).
      case 0x75:
        if (a(0) < this.profile.stringSlots) this.parseInput(this.strings[a(0)]!);
        return next;
      case 0x76: {
        // get.num: prompt on the input row; the accepted number's low 8 bits
        // store into the destination variable (spec). No host prompt -> 0.
        const prompt = this.message(a(0));
        this.text.fill(this.inputRow, 0, this.inputRow, TEXT_COLS - 1, 0x20, this.textAttr());
        this.text.write(this.inputRow, 0, prompt, this.textAttr());
        const ask = this.host.promptNumber;
        const value = ask
          ? this.hostCall(
              { kind: "getnum", next, dest: a(1), promptLen: prompt.length },
              () => ask.call(this.host, prompt, this.inputRow, 0) ?? 0,
            ) & 0xff
          : 0;
        this.vars[a(1)] = value;
        this.text.write(this.inputRow, prompt.length, String(value), this.textAttr());
        this.drawInputRow();
        return next;
      }
      case 0x77:
        this.cancelPcWalk(true);
        this.inputAccepted = false;
        this.drawInputRow();
        return next;
      case 0x78:
        this.inputAccepted = true;
        this.drawInputRow();
        return next;
      case 0x79: {
        // set.key: the script key map holds profile.keyMapCapacity entries
        // (spec "Mapped keys": 39, or 49 in 3.002.149). Further mappings are
        // dropped; rebinding an existing key still works.
        const key = a(0) | (a(1) << 8);
        if (this.keymap.has(key) || this.keymap.size < this.profile.keyMapCapacity) {
          this.keymap.set(key, a(2));
        }
        return next;
      }
      case 0x74:
        // word.to.string indexes wordPtr 0-based across all 20 profiles
        // (docs/fidelity.md "Parser verdicts, second pass", F-Parser-09).
        this.setString(a(0), this.parsedWordTexts[a(1)] ?? "");
        return next;
      case 0x89:
        // echo.line returns immediately when input is disabled; when enabled,
        // it appends PREVLINE[editLen..] onto INLINE while under the edit cap
        // (docs/fidelity.md "Parser verdicts, second pass", F-Parser-13).
        if (this.inputAccepted) {
          const cap = this.inputCapacity();
          if (this.editLine.length < this.acceptedLine.length && this.editLine.length < cap) {
            this.editLine += this.acceptedLine.slice(this.editLine.length, cap);
          }
          this.drawInputRow();
        }
        return next;
      case 0x8a:
        this.editLine = "";
        this.drawInputRow();
        return next;
      case 0x8b:
        this.initJoy();
        return next;
      // toggle.monitor: on a PC CGA card outside room 0 the original flips the
      // monitor type between RGB (1) and composite (0); EGA and Hercules
      // ignore it and v26 keeps its value (docs/fidelity.md "PC fonts and
      // display adapters"). Amiga and IIgs keep their no-op.
      case 0x8c:
        if (
          this.profile.presentation === "pc" &&
          this.vars[0] !== 0 &&
          this.monitorType !== 3 &&
          this.monitorType !== 2
        ) {
          this.monitorType ^= 1;
          this.presentationDirty = true;
        }
        return next;
      case 0x8d: {
        // version: the handler pushes the CONST version string and calls
        // WindowPrint — a modal window, never a write to string slot 0
        // (docs/fidelity.md "Original script capacity and version handlers",
        // F-OPCORE-07). WindowPrint is the routine print calls, winTime
        // included: v21 times the window out.
        this.emitPrint(
          this.host.versionString?.call(this.host) ?? this.defaultVersionBanner(),
          undefined,
          true,
          false,
          true,
        );
        return next;
      }
      case 0x90:
        this.host.logText?.call(this.host, this.message(a(0)));
        return next;
      case 0x91:
        this.scanStart.set(this.activation?.logic ?? 0, next);
        return next;
      case 0x92:
        this.scanStart.delete(this.activation?.logic ?? 0);
        return next;
      case 0x93: {
        const o = obj(0);
        if (o === this.objects[0]) this.cancelPcWalk(true);
        o.x = a(1);
        o.y = a(2);
        o.newlyPositioned = true;
        this.placeObject(o);
        return next;
      }
      case 0x94: {
        const o = obj(0);
        if (o === this.objects[0]) this.cancelPcWalk(true);
        o.x = this.vars[a(1)]!;
        o.y = this.vars[a(2)]!;
        o.newlyPositioned = true;
        this.placeObject(o);
        return next;
      }
      case 0x99:
        this.discardViewRecorded(this.vars[a(0)]!);
        return next;
      case 0x95:
        if (this.trace.active) return next + 1;
        if (this.flags[10] !== 0) this.trace.setActive(true);
        return next;
      case 0x96:
        this.loadLogic(a(0));
        this.trace.configure(a(0), a(1), a(2));
        return next;
      // print.at / print.at.v: temporary row/column/width overrides for one window.
      case 0x97:
        this.emitPrint(this.message(a(0)), { row: a(1), col: a(2), width: a(3) });
        return next;
      case 0x98:
        this.emitPrint(this.message(this.vars[a(0)]!), { row: a(1), col: a(2), width: a(3) });
        return next;
      // clear.text.rect: inclusive cell rectangle painted with the attribute.
      case 0x9a:
        this.text.fill(a(0), a(1), a(2), a(3), 0x20, attr(this.textFg, a(4)));
        this.host.clearLines?.(a(0), a(2), a(4));
        return next;
      case 0x9b:
        return next; // set.upper.left: ignored bytes, no effect in promoted profiles

      // session/misc
      case 0x7f:
        return next;
      case 0x80: {
        // restart.game: f16 bypasses the confirmation prompt in every promoted
        // profile except 2.411, which always displays it (spec "Restart").
        this.stopSound();
        if (this.profile.restartPromptBypassedByF16 && this.flags[F_NO_PROMPT_RESTART] !== 0) {
          this.restart();
          throw new ContinuationAbort(true);
        }
        // A suspended confirmation resolves through applyInteraction, which
        // restarts on acceptance and continues at `next` on decline.
        this.confirmSessionAction("restart", next);
        return next;
      }
      case 0x82: {
        // random(n,m,v): the draw is consumed even when n==m; the span is a
        // 16-bit (m-n+1), the remainder is taken unsigned, and the stored
        // result is the low byte. Reversed bounds are not normalized —
        // a zero span is the original's divide error, surfaced as a fault
        // (docs/fidelity.md "Range mapping and consumers").
        const lo = a(0);
        const span = (a(1) - lo + 1) & 0xffff;
        const random = this.randomByte();
        if (span === 0)
          throw new Error(`random(${lo},${a(1)}) divides by a zero range — CPU divide error`);
        this.vars[a(2)] = (lo + (random % span)) & 0xff;
        return next;
      }
      // program.control: v6 follows ego. player.control: ego follows v6. The
      // selected coupling is save block 1's object-0/global-direction selector.
      case 0x83:
        this.cancelPcWalk(true);
        this.directionCoupling = 0;
        return next;
      case 0x84: {
        // Player coupling; the direction byte is left alone. The DOS and
        // Amiga 2.082 handlers end object 0's autonomous motion outright; the
        // later Amiga handlers (2.176 through 2.333) and Apple IIgs 1.014
        // return early when player control is already selected, so the motion
        // word clears only on the program→player transition (docs/fidelity.md,
        // "Original player.control handler").
        const wasProgramControl = this.directionCoupling === 0;
        this.directionCoupling = 1;
        if (this.profile.playerControlMotionClear === "always" || wasProgramControl)
          this.objects[0]!.motionMode = MOTION_NORMAL;
        return next;
      }
      case 0x86:
        // The original stops sound before reading the operand, so a declined
        // quit prompt still completes the playing sound's done flag
        // (docs/fidelity.md, "Original stop-sound call sites").
        this.stopSound();
        if (this.profile.exitAlwaysImmediate || a(0) === 1) {
          this.terminated = true;
          this.host.quit?.();
          throw new ContinuationAbort();
        }
        this.confirmSessionAction("quit", next);
        return next;
      case 0x8e: {
        // script.size stores the capacity, then resets the recorded pair
        // sequence and refreshes the object update lists (all 20 shipped
        // profiles: docs/fidelity.md, "Original script capacity and version
        // handlers", F-timing-02).
        this.scriptCapacity = a(0);
        this.replay.length = 0;
        this.replayCheckpoint = 0;
        for (const o of this.objects) if (o.active) this.restoreBehind(o);
        for (const o of this.objects) if (o.active) this.stampDraw(o);
        return next;
      }

      // menus
      // Menu construction exists only in the "full" profiles: 2.272 parses the
      // same bytecode and builds nothing (spec "Exit and menu actions").
      case 0x9c:
        if (this.profile.menuActions === "full" && !this.menuFinalized)
          this.menu.push({ title: this.message(a(0)), items: [], enabled: true, current: 0 });
        return next;
      case 0x9d:
        if (this.profile.menuActions === "full" && !this.menuFinalized && this.menu.length > 0) {
          this.menu[this.menu.length - 1]!.items.push({
            text: this.message(a(0)),
            id: a(1),
            enabled: true,
          });
        }
        return next;
      case 0x9e:
        if (this.profile.menuActions === "full") this.finalizeMenu();
        return next;
      case 0x9f:
        if (this.profile.menuActions === "full") this.setMenuItems(a(0), true);
        return next;
      case 0xa0:
        if (this.profile.menuActions === "full") this.setMenuItems(a(0), false);
        return next;
      case 0xa1:
        // menu.input: the v3 profiles add a separate menu-interaction gate set
        // by action 0xb1 (profile.menuInteractionGate); the v2 profiles gate on
        // f14 alone. On Amiga the slot is the stub routine (menuInputAction).
        // The request itself tests f14 only; the gate is consulted at menu-open
        // time with the request still pending (docs/fidelity.md "Original
        // input, menu and modal handling", F-IN-04).
        if (
          this.profile.menuInputAction === "effect" &&
          this.profile.menuActions === "full" &&
          this.flags[F_MENU_ENABLED] !== 0
        ) {
          this.menuRequested = true;
        }
        return next;
      case 0x8f: {
        if (this.profile.action0x8f === "max-drawn-objects") {
          // In 2.001, action 0x8f is max.drawn.objects(count): sets the capacity
          // of the animated/drawn object table (docs/fidelity.md "PC booter
          // action 0x8f (max.drawn.objects)"). In 2.089+, this was moved to the
          // third byte of the OBJECT header and 0x8f became set.game.id.
          const count = a(0);
          this.maxDrawnObjectsCount = count;
          if (this.inventoryMetaCache) {
            this.inventoryMetaCache.objectRecords = count;
          }
          return next;
        }
        // set.game.id (2.089+): copies up to seven message bytes into the runtime
        // signature, which names save files and validates restore candidates
        // (spec "Save names and signatures").
        const num = a(0);
        this.signature = this.message(num).slice(0, 7);
        return next;
      }
      // open.dialogue/close.dialogue: the fixed input-width override exists in
      // every profile except 3.002.149, where both actions do nothing (spec).
      case 0xa3:
        if (this.profile.inputWidthActions === "effect") this.inputWidthCap = 36;
        return next;
      case 0xa4:
        if (this.profile.inputWidthActions === "effect") this.inputWidthCap = null;
        return next;
      case 0xa9: {
        // close.window: restore an active text window if present and clear
        // the fixed input-width override even when no window is active.
        this.closeWindowOnTop();
        if (this.profile.closeWindowClearsInputWidth) this.inputWidthCap = null;
        return next;
      }
      // set.simple: copies the last selected/entered save description into a
      // string slot, using at most 31 bytes (spec "Save action outcomes").
      case 0xaa:
        this.setString(a(0), this.saveDescription.slice(0, 31));
        return next;
      // push.script/pop.script: replay-pair checkpoints (spec "Replay
      // checkpoints"). The checkpoint action saves the active pair count; the
      // rollback action restores it and moves the append position to the end
      // of the restored prefix, leaving later pairs outside the sequence. The
      // shadow record is the log of what was drawn and is not rolled back: a
      // cel added to the picture between the two stays on screen.
      case 0xab:
        this.replayCheckpoint = this.replay.length;
        return next;
      case 0xac:
        if (this.replayCheckpoint <= this.replay.length) this.replay.length = this.replayCheckpoint;
        return next;
      case 0xa5:
        this.vars[a(0)] = (this.vars[a(0)]! * a(1)) & 0xff;
        return next;
      case 0xa6:
        this.vars[a(0)] = (this.vars[a(0)]! * this.vars[a(1)]!) & 0xff;
        return next;
      case 0xa7:
        this.vars[a(0)] = Math.floor(this.vars[a(0)]! / a(1));
        return next;
      case 0xa8:
        this.vars[a(0)] = Math.floor(this.vars[a(0)]! / this.vars[a(1)]!);
        return next;
      case 0xad:
        // hold.key: the v2 and 3.002.086 profiles increment the release gate
        // modulo 256; 3.002.102 and 3.002.149 set it to one (spec "Tracked key
        // release"). 2.411/2.440 do not expose the action at all — their action
        // range rejects the byte before dispatch reaches here. On the Amiga
        // 2.31x executables the slot is the stub routine.
        if (this.profile.releaseGateAction === "noop") return next;
        this.keyReleaseGate =
          this.profile.releaseGateAction === "set" ? 1 : (this.keyReleaseGate + 1) & 0xff;
        return next;
      case 0xae:
        // set.pri.base: the Amiga 2.31x slot is the one-operand skip stub. On
        // the IIgs the slot is discard.sound (docs/fidelity.md "Apple IIgs
        // sound discard").
        if (this.profile.extraActions === "iigs") this.discardSoundRecorded(a(0));
        else if (this.profile.priorityBaseAction === "effect") {
          this.priorityBase = a(0);
          this.defaultPriTable = false;
        }
        return next;
      case 0xaf:
        // On the IIgs this slot is fade.sound: it arms the heartbeat
        // volume-fade watchdog on the playing sound (docs/fidelity.md
        // "Apple IIgs sound fade"). Elsewhere the slot has no effect.
        if (this.profile.extraActions === "iigs") this.soundPlayback?.armFade(a(0));
        return next;
      case 0xb0:
        // The IIgs slot is fade.sound.v — same watchdog, paced from
        // vars[operand] (docs/fidelity.md). The PC/Amiga slots are no-ops.
        if (this.profile.extraActions === "iigs") this.soundPlayback?.armFade(this.vars[a(0)]!);
        return next;
      case 0xb2:
      case 0xb3:
        return next; // Full-EGA profile no-ops, with profile-specific widths.
      case 0xb4:
        // mouse.posn: PC v3 profiles no-op it; the Amiga 2.31x handler writes
        // the latched click X divided by two and click Y, both unadjusted
        // for the play area, into its variable operands.
        if (this.profile.mousePosnAction === "write-pointer") {
          this.vars[a(0)] = (this.pointerX >> 1) & 0xff;
          this.vars[a(1)] = this.pointerY & 0xff;
        }
        return next;
      case 0xb1:
        // allow.menu: the Amiga 2.31x slot is the one-operand skip stub. On
        // the IIgs the dispatcher bound admits 0xb1 but the action table ends
        // at 0xb0: the slot reads the operand-count bytes that follow it,
        // which resolve to the middle of the interpreter's GS/OS quit
        // routine — executing the action terminates the interpreter
        // (docs/fidelity.md "Apple IIgs interpreter").
        if (this.profile.extraActions === "iigs") {
          this.terminated = true;
          this.host.quit?.();
          throw new ContinuationAbort();
        }
        if (this.profile.menuInteractionGate) this.menuInteractionGate = a(0);
        return next;
      case 0xb5:
        // release.key: the Amiga 2.31x slot is the stub routine.
        if (this.profile.releaseGateClearAction) this.keyReleaseGate = 0;
        return next;
      case 0xb6:
        // adj.ego.move.to.x.y (Amiga 2.31x): the handler zero-extends each
        // operand byte into the word the click starter adds to its target
        // (docs/fidelity.md "Original click-to-walk").
        this.clickMoveNudge[0] = a(0);
        this.clickMoveNudge[1] = a(1);
        return next;

      default:
        throw new UnimplementedOpcodeError(op, spec.name, this.activation?.logic ?? -1, pc);
    }
  }

  /**
   * Shared new.room sequence: the host's prepareRoom may suspend the pass
   * (room authoring crosses the bridge); the delivered answer resumes into
   * completeNewRoom, which performs the transition or the failure abort.
   */
  private newRoom(room: number): never {
    const prepare = this.host.prepareRoom;
    const prepared = prepare
      ? this.hostCall({ kind: "room", room }, () =>
          prepare.call(this.host, room, this.vars[V_ROOM]!),
        )
      : true;
    this.completeNewRoom(room, prepared !== false);
  }

  private completeNewRoom(room: number, prepared: boolean): never {
    if (!prepared) {
      // A failed authoring attempt must not discard the room, objects or
      // replay sequence. Stop at the edge and let the player try again.
      this.vars[V_EGO_DIR] = 0;
      this.vars[V_EDGE] = 0;
      this.cancelPcWalk(true);
      this.objects[0]!.direction = 0;
      this.emitPrint("That room is not available. Try again.");
      throw new ContinuationAbort();
    }
    if (this.activation !== null) this.noteRepeat(0, this.activation.logic);
    this.stopSound();
    // Room transition step 2: reset the resource replay sequence, so a room's
    // recorded resource/draw pairs describe that room alone (spec "Room
    // transition").
    this.replay.length = 0;
    this.hostReplay.length = 0;
    this.hostReplayOverflow = false;
    this.pendingLogic = null;
    this.replayCheckpoint = 0;
    this.vars[V_PREV_ROOM] = this.vars[V_ROOM]!;
    this.vars[V_ROOM] = room;
    const restarted = this.restartPending;
    this.restartPending = false;
    this.roomTransitionListener?.(this.vars[V_PREV_ROOM]!, room, this.vars[V_EDGE]!, restarted);
    this.vars[V_EGO_VIEW] = this.objects[0]!.view;
    this.horizon = 36;
    this.blockRect = null;
    // Room entry restores player.control, including after stop.motion(ego).
    // Peter Kelly: https://agistudio.sourceforge.net/help/new_room.html
    this.directionCoupling = 1;
    // The Amiga and IIgs room reset cancels a pending click-move and ego's
    // heading (docs/fidelity.md "Original click-to-walk").
    if (this.objects[0]!.motionMode === MOTION_CLICK_MOVE) {
      this.objects[0]!.motionMode = MOTION_NORMAL;
      this.vars[V_EGO_DIR] = 0;
    }
    this.cancelPcWalk(true);
    this.vars[V_OBJ_HIT] = 0;
    this.vars[V_OBJ_EDGE] = 0;
    this.parsedWords = [];
    this.parsedWordTexts = [];
    this.parserCount = 0;
    this.lastInputLine = "";
    this.pictures.clear();
    this.pictureOrder.length = 0;
    this.views.clear();
    this.viewOrder.length = 0;
    this.sounds.clear();
    for (const num of this.logics.keys()) if (num !== 0) this.logics.delete(num);
    for (const num of this.scanStart.keys()) if (num !== 0) this.scanStart.delete(num);
    // Verified on 2.936 and 3.002.149: the object loop writes flags &= ~0x41;
    // flags |= 0x10 so drawn and animated membership clear, every record
    // rejoins the updating partition, and newlyPositioned (0x0400) and
    // cycleDelay (0x1000) are preserved (docs/fidelity.md "Original new.room
    // sequence", F-motion-10).
    for (const o of this.objects) {
      o.stepSize = o.stepTime = o.stepCount = o.cycleTime = o.cycleCount = 1;
      o.earlierPartition = false;
    }
    this.unanimateAll();
    // The original's input-flush step drains the BIOS buffer and event queues.
    this.inputQueue.clear();
    this.loadLogic(room);
    this.host.roomInputBoundary?.();
    throw new RoomChange(room);
  }

  // ---------- helpers ----------

  private loadPicture(num: number): void {
    this.picturePayload(num); // validates presence
    // Loading an already loaded resource does not change its retention order.
    if (!this.pictures.has(num)) {
      this.pictures.add(num);
      this.pictureOrder.push(num);
    }
  }

  /**
   * Ordered discard (spec "Resource lifecycle"): removing a retained resource
   * also removes every resource loaded later in the same family. Discarding a
   * resource that is not retained has no effect.
   */
  private discardPicture(num: number): void {
    const at = this.pictureOrder.indexOf(num);
    if (at < 0) return;
    for (const later of this.pictureOrder.splice(at)) this.pictures.delete(later);
  }

  private discardView(num: number): void {
    const at = this.viewOrder.indexOf(num);
    if (at < 0) {
      this.views.delete(num);
      return;
    }
    for (const later of this.viewOrder.splice(at)) this.views.delete(later);
  }

  /** draw.pic: clear logical picture state, then decode the loaded picture. */
  private drawPicture(num: number): void {
    this.surface.reset();
    this.stampMask.fill(0);
    renderPicture(this.picturePayload(num), this.surface, { profile: this.profile });
    this.hostScreenRecorded = true;
    this.text.clearPictureTitleFill(this.displayBaseRow);
    this.pictureShown = false;
    this.pictureRevealInstant = false;
    this.lastPicture = num;
    this.presentationDirty = true;
  }

  /** overlay.pic: decode over the logical picture without clearing it first. */
  private overlayPicture(num: number): void {
    const stamp = this.text.hasTitleFill ? ++this.text.seq : 0;
    // Picture pixels drawn over a stamp show the picture colours again.
    // A priority-only write keeps the existing window/title behavior. Visual
    // writes alone replace pixels of the underlying text cells.
    const owner = this.stampMask.includes(1)
      ? {
          visual: new Int32Array(SCREEN_WIDTH * SCREEN_HEIGHT).fill(-1),
          priority: new Int32Array(SCREEN_WIDTH * SCREEN_HEIGHT).fill(-1),
        }
      : undefined;
    renderPicture(this.picturePayload(num), this.surface, {
      overlay: true,
      profile: this.profile,
      ...(owner ? { owner } : {}),
      onVisualWrite: (pixel) => this.text.maskPicturePixel(pixel, this.displayBaseRow),
      ...(this.text.hasOverlay || this.text.hasTitleFill
        ? {
            onCellWrite: (pixel: number) =>
              this.text.dropPicturePixelOverlay(pixel, this.displayBaseRow, stamp),
          }
        : {}),
    });
    if (owner)
      for (let i = 0; i < owner.visual.length; i++)
        if (owner.visual[i]! >= 0) this.stampMask[i] = 0;
    this.pictureRevealInstant = true;
    this.lastPicture = num;
    this.presentationDirty = true;
  }

  private loadLogicRecorded(num: number): void {
    this.loadLogic(num);
    this.record(REPLAY_LOAD_LOGIC, num);
  }

  private loadViewRecorded(num: number): void {
    this.loadView(num);
    this.record(REPLAY_LOAD_VIEW, num);
  }

  private discardViewRecorded(num: number): void {
    this.discardView(num);
    this.record(REPLAY_DISCARD_VIEW, num);
  }

  /**
   * IIgs discard.sound: the loaded-sound list is released from the named
   * sound on, like the view list; a sound that is not loaded is the
   * interpreter's error 9. A playing sound keeps playing.
   */
  private discardSound(num: number): void {
    if (!this.sounds.has(num)) throw new Error(`sound ${num} is not loaded`);
    let found = false;
    for (const loaded of [...this.sounds.keys()]) {
      if (loaded === num) found = true;
      if (found) this.sounds.delete(loaded);
    }
  }

  private discardSoundRecorded(num: number): void {
    this.discardSound(num);
    this.record(REPLAY_DISCARD_SOUND, num);
  }

  /**
   * add.to.pic, recorded as the spec's four-pair transient-cel packet: after
   * `(5,0)` the next three pairs carry (view, loop), (cel, left_x) and
   * (baseline_y, packed_priority_control), whose final byte holds the staged
   * priority/control nibbles.
   */
  private addToPicRecorded(
    viewNum: number,
    loop: number,
    cel: number,
    x: number,
    y: number,
    priority: number,
    margin: number,
  ): void {
    this.addToPic(viewNum, loop, cel, x, y, priority, margin);
    this.record(REPLAY_ADD_TO_PIC, 0);
    this.record(viewNum, loop);
    this.record(cel, x);
    this.record(y, ((priority & 0x0f) << 4) | (margin & 0x0f));
  }

  /**
   * Append one replay pair. Recording appends only while f7 is clear and the
   * internal recording gate is enabled (spec "Resource replay sequence").
   * Exceeding a configured capacity is an engine error; a game that never
   * configured one (capacity 0) records freely and the save writes the active
   * count as its capacity.
   */
  private record(kind: number, value: number): void {
    if (!this.replayRecording) return;
    if (this.hostReplay.length < HOST_REPLAY_LIMIT) this.hostReplay.push({ kind, value });
    else this.hostReplayOverflow = true;
    if (this.flags[F_REPLAY_OFF] !== 0) return;
    if (this.replay.length >= this.scriptCapacity) {
      throw new RangeError(
        `resource replay sequence exceeded its ${this.scriptCapacity}-pair capacity`,
      );
    }
    this.replay.push({ kind, value });
    this.maximumReplayPairs = Math.max(this.maximumReplayPairs, this.replay.length);
  }

  private picturePayload(num: number): Uint8Array {
    const payload = this.container.getResource("picture", num);
    if (!payload) throw new Error(`picture resource ${num} not in container`);
    return payload;
  }

  /**
   * A view as the interpreter holds it after loading. The CGA driver converts
   * each view as it loads (src/runtime/display.ts). The composite table that
   * applies after toggle.monitor arrives with the composite display, so a CGA
   * session keeps the RGB conversion.
   */
  private parseLoadedView(payload: Uint8Array): AgiView {
    return parseView(
      this.pcDisplay === "cga-rgb" ? cgaRgbViewPayload(payload) : payload,
      this.profile,
    );
  }

  private loadView(num: number): AgiView {
    const cached = this.views.get(num);
    if (cached) return cached;
    const payload = this.container.getResource("view", num);
    if (!payload) throw new Error(`view resource ${num} not in container`);
    const view = this.parseLoadedView(payload);
    this.views.set(num, view);
    if (!this.viewOrder.includes(num)) this.viewOrder.push(num);
    return view;
  }

  /** Cel count for an object's selected loop (1 when view missing). */
  private celCount(o: ScreenObject): number {
    const view = this.views.get(o.view);
    const loop = view?.loops[o.loop];
    return loop ? loop.cels.length : 1;
  }

  private setMenuItems(id: number, enabled: boolean): void {
    for (const heading of this.menu) {
      for (const item of heading.items) {
        if (item.id === id) item.enabled = enabled;
      }
    }
  }

  private unanimateAll(): void {
    this.cancelPcWalk(true);
    for (const o of this.objects) {
      o.active = false;
      o.update = false;
    }
  }

  /**
   * Accepted restart (spec "Restart"): stop sound and erase active input;
   * preserve the prior value of f9 across the reset; clear transient
   * allocation, resource, replay, object and parser state to startup-compatible
   * values; keep the menu and display state and enable every menu item;
   * rerun initial object/inventory setup; set f6;
   * and clear the engine's timing accumulators. The caller aborts the current
   * logic continuation.
   */
  private restart(): void {
    // The run-identity witness turns before the aborting continuation
    // unwinds: the reset-phase and re-entered logic observations already
    // belong to the new run.
    this.runResets++;
    // The restart writes no screen: what shows now stays until the
    // restarted game draws (docs/fidelity.md "Original restart state
    // boundary").
    if (this.replayBehavior !== "1.2.5") {
      while (this.modal) this.closeModal();
      this.keepShownScreen();
    }
    this.pendingLogic = null;
    this.pendingInteraction = null;
    this.cursorErased = false;
    this.pendingAnswer = undefined;
    this.conditionReplayUntil = -1;
    this.saveDialogMode = null;
    this.saveDialog = null;
    const soundEnabled = this.flags[F_SOUND_ENABLED]!;
    this.playingSound = null;
    this.soundDoneFlag = null;
    this.soundPlayback = null;
    this.sounds.clear();
    this.host.stopSound?.();

    // Amiga 2.310..2.333 put the maximum score back after ResetAll
    // (docs/fidelity.md "Original restart state boundary").
    const maxScore = this.vars[7]!;
    this.vars.fill(0);
    this.flags.fill(0);
    this.applyResetAllDefaults(false);
    if (this.replayBehavior !== "1.2.5" && this.profile.restartKeepsMaxScore)
      this.vars[7] = maxScore;
    this.controllers.fill(0);
    // The cache reset truncates the logic list after its head: logic 0 and
    // its scan start survive (docs/fidelity.md "Original restart state
    // boundary").
    const globalLogic = this.logics.get(0);
    const globalScanStart = this.scanStart.get(0);
    this.logics.clear();
    this.pictures.clear();
    this.pictureOrder.length = 0;
    this.views.clear();
    this.viewOrder.length = 0;
    this.scanStart.clear();
    if (this.replayBehavior !== "1.2.5" && globalLogic) {
      this.logics.set(0, globalLogic);
      if (globalScanStart !== undefined) this.scanStart.set(0, globalScanStart);
    }
    this.replay.length = 0;
    this.hostReplay.length = 0;
    this.hostReplayOverflow = false;
    // keepShownScreen also bakes screen objects into the surface. Neither the cleared
    // replay nor later resource loads can reconstruct those retained pixels.
    this.hostScreenRecorded = this.replayBehavior === "1.2.5";
    this.replayCheckpoint = 0;
    this.replayRecording = true;
    // The script capacity and its buffer stay as the game sized them.
    this.maximumReplayPairs = 0;
    if (this.replayBehavior === "1.2.5") {
      // History recorded these reset writes before the restart fidelity correction.
      // docs/fidelity.md: Original restart state boundary.
      this.scriptCapacity = this.legacyRoomMemory
        ? AUTHORED_SCRIPT_BUFFER_PAIRS
        : DEFAULT_SCRIPT_BUFFER_PAIRS;
      this.menu = [];
      this.menuFinalized = false;
      this.menuHeading = 0;
      this.menuRequested = false;
      this.modals.length = 0;
      this.persistentWindow = null;
      this.textMode = false;
      this.statusEnabled = false;
      this.editLine = "";
      this.acceptedLine = "";
      this.horizon = 36;
      this.priorityBase = 48;
      this.defaultPriTable = true;
      this.keyReleaseGate = 0;
      this.inputWidthCap = null;
      this.surface.reset();
      this.stampMask.fill(0);
      this.text.clear();
    }
    // The menu, its submitted state, its current heading and item and the
    // menu request survive; set.menu returns at once once submitted, so the
    // game's own menu code adds nothing (docs/fidelity.md "Original menu
    // across restart and restore").
    this.pendingController = null;
    this.parsedWords = [];
    this.parsedWordTexts = [];
    this.parserCount = 0;
    this.lastInputLine = "";
    this.pcWalkTarget = null;
    for (const o of this.objects) Object.assign(o, newScreenObject());
    this.maxDrawnObjectsCount = null;
    this.inventoryMetaCache = null;
    this.initInventory();
    // A persistent window stays open: the f16 bypass closes nothing, and
    // with f15 set the prompt window itself stays (F-persistence-prompt-modes).
    this.statusRefreshRequested = false;
    // Input acceptance survives: ResetAll clears only vars/flags/controllers/
    // object records, while the accepted restart branch runs CancelLine and
    // redraws the marker (docs/fidelity.md "Persistence verdicts",
    // F-persistence-01, F-persistence-02). Text mode, the status line, the
    // echo line, horizon, priority base, key-release gate and input width
    // are outside the restart's write set (docs/fidelity.md "Original
    // restart state boundary"); new.room sets the horizon itself.
    if (this.replayBehavior !== "1.2.5" && this.profile.restartCancelsLine) {
      // CancelLine erases the typed line on screen; WriteCur shows the cursor.
      this.editLine = "";
      if (!this.textMode) this.drawInputRow();
    }
    // ResetAll's middle section: player control, last picture, block enable.
    if (this.replayBehavior !== "1.2.5") this.directionCoupling = 1;
    this.blockRect = null;
    this.lastPicture = 0;
    this.inputQueue.clear();
    // Host bookkeeping: no checkpoint until the restarted game draws.
    this.pictureShown = false;
    // The status line stays on across restart and shows the reset score.
    this.drawStatus();
    this.presentationDirty = true;
    // The two timing accumulators.
    this.timerTicks = 0;
    this.clockRemainderMs = 0;
    this.haveKeyPolls = 0;

    this.flags[F_SOUND_ENABLED] = soundEnabled;
    this.flags[F_RESTART] = 1;
    this.restartPending = true;
    this.trace.setActive(false);
    if (this.trace.logic !== null) this.loadLogic(this.trace.logic);
    if (this.replayBehavior !== "1.2.5") this.enableAllMenuItems();
  }

  /**
   * Keep the shown frame across a restart. The interpreters blit cels into
   * the picture buffer, which the restart leaves alone; the engine composes
   * cels at presentation time, so the cels on screen become part of the
   * picture surface, counted as stamps like add.to.pic's (their CGA colours
   * stay the cel table's). Text and window pixels a cel was drawn over go
   * with it, as the composition hides them; text written later stays on top.
   * The priority plane is not rewritten: the restarted game draws a picture
   * before any depth test needs it.
   */
  private keepShownScreen(): void {
    this.ensurePresentationCurrent();
    const ownership = this.scratchOwnership;
    for (let pixel = 0; pixel < ownership.length; pixel++) {
      const owner = ownership[pixel]!;
      if (owner === 0) continue;
      this.surface.visual[pixel] = this.cachedVisual[pixel]!;
      this.stampMask[pixel] = 1;
      const drawSeq = this.objects[owner - 1]!.drawSeq;
      this.text.maskPicturePixel(pixel, this.displayBaseRow, drawSeq);
      this.text.dropPicturePixelOverlayUpTo(pixel, this.displayBaseRow, drawSeq);
    }
    this.presentationDirty = true;
  }

  /**
   * EnableAllItems, run by the accepted restart and the successful restore
   * tail: every item of every heading that has items is enabled, headings
   * untouched (docs/fidelity.md "Original menu across restart and restore").
   */
  private enableAllMenuItems(): void {
    if (this.profile.menuActions !== "full") return;
    for (const heading of this.menu) for (const item of heading.items) item.enabled = true;
  }

  /**
   * Apply the binary's ResetAll variable and flag writes shared by cold
   * startup (`cold`) and accepted restart (docs/fidelity.md "Persistence
   * verdicts", F-OPCORE-04-adjacent).
   */
  private applyResetAllDefaults(cold: boolean): void {
    const isAmiga = this.profile.windowFrameGeometry === "amiga";
    const isIIgs = this.profile.windowFrameGeometry === "iigs";
    if (cold || (this.replayBehavior === "1.2.5" && !this.restartPending)) {
      this.joyEnabled = isAmiga;
      this.joyInitPending = false;
      // The Amiga state-hunk load image initializes $f8a2 (displayBaseRow) to
      // 0, which also gates status.line.on/off until configure.screen sets a
      // nonzero picture top (docs/fidelity.md "Amiga screen, font and
      // pointer"). Restart keeps a configured top on every build
      // (docs/fidelity.md "Original restart state boundary").
    }
    if (
      (cold || this.replayBehavior === "1.2.5") &&
      printWindowLayout(this.profile).displayBase === 0
    )
      this.displayBaseRow = 0;
    this.joyCalibratingModalSerial = null;
    this.lastJoyDir = 0;
    this.vars[V_FREE_PAGES] = AMPLE_FREE_PAGES;
    this.vars[20] = isAmiga ? 5 : isIIgs ? 7 : 0;
    const voices = this.profile.startupSoundVoices;
    this.vars[22] = voices === "device" ? ((this.host.soundDevice?.() ?? 1) !== 0 ? 3 : 1) : voices;
    this.flags[11] = this.vars[22] === 3 ? 1 : 0;
    this.vars[24] = this.profile.inputLineEditCap === "early-35" ? 0 : isIIgs ? 40 : 41;
    const monitor = this.profile.startupMonitorType;
    this.vars[26] = monitor === "display" ? this.monitorType : monitor;
    this.flags[F_NEW_ROOM] = 1;
  }

  // ---------- host inspection (live patching / agent perception) ----------

  /**
   * Game-visible state of every ACTIVE screen object, as plain data.
   *
   * `screenObjects` hands out the live internal records; this returns a
   * detached snapshot safe to postMessage across a worker boundary and to
   * hand to the authoring agent as a tool result.
   */
  readObjects(): ScreenObjectState[] {
    const out: ScreenObjectState[] = [];
    for (let num = 0; num < this.objects.length; num++) {
      const o = this.objects[num]!;
      if (!o.active) continue;
      out.push({
        num,
        view: o.view,
        loop: o.loop,
        cel: o.cel,
        x: o.x,
        y: o.y,
        width: o.width,
        height: o.height,
        priority: o.priority,
        fixedPriority: o.fixedPriority,
        direction: o.direction,
        stepSize: o.stepSize,
        stepTime: o.stepTime,
        cycling: o.cycling,
        cycleMode: o.cycleMode,
        cycleTime: o.cycleTime,
        motionMode: o.motionMode,
        update: o.update,
        moveTarget:
          o.motionMode === MOTION_MOVE_OBJ ? { x: o.paramBank[0], y: o.paramBank[1] } : null,
        follow: o.motionMode === MOTION_FOLLOW ? { threshold: o.paramBank[0] } : null,
        stepCount: o.stepCount,
      });
    }
    return out;
  }

  /** A detached view of script-installed keys and their matching finalized menu items. */
  readControls(): GameControlBinding[] {
    const controls: GameControlBinding[] = [...this.keymap].map(([key, controller]) => ({
      key,
      controller,
      menuItems: this.menuFinalized
        ? this.menu.flatMap((heading) =>
            heading.items
              .filter((item) => item.id === controller)
              .map((item) => ({
                heading: heading.title,
                text: item.text,
                enabled: heading.enabled && item.enabled,
              })),
          )
        : [],
    }));
    // A mapped raw key becomes a controller before ordinary raw-key handling.
    // Advertise the trace shortcut only when that is the action it will perform.
    if (!this.keymap.has(0x4600) && (this.flags[10] !== 0 || this.trace.active))
      controls.push({
        key: 0x4600,
        controller: null,
        menuItems: [],
        label: this.trace.active ? "Hide trace" : "Show trace",
      });
    return controls;
  }

  /**
   * Scalar interpreter state as plain data: what the agent needs to reason
   * about a running game it may not have authored.
   */
  readState(): EngineStateReport {
    const ego = this.objects[0]!;
    return {
      profile: this.profile.id,
      room: this.vars[V_ROOM]!,
      previousRoom: this.vars[V_PREV_ROOM]!,
      egoX: ego.x,
      egoY: ego.y,
      egoDirection: this.vars[V_EGO_DIR]!,
      vars: Array.from(this.vars),
      flags: Array.from(this.flags),
      strings: [...this.strings],
      parsedWords: [...this.parsedWords],
      parsedWordTexts: [...this.parsedWordTexts],
      parserCount: this.parserCount,
      lastInputLine: this.lastInputLine,
      horizon: this.horizon,
      priorityBase: this.priorityBase,
      patchGeneration: this.patchGen,
      modalKind: this.modalKind,
      modalSerial: this.modalSerial,
      inputEnabled: this.inputAccepted,
      pictureShown: this.pictureShown,
      terminated: this.terminated,
      controls: this.readControls(),
      inventory: this.itemNames().map((name, num) => ({
        num,
        name,
        room: this.itemLocations[num]!,
      })),
    };
  }

  /**
   * Fast, allocation-minimal state snapshot for replay progress and observations.
   * Copies essential scalar coordinates and vars while omitting full inventory/string/flag
   * array allocations.
   */
  readLeanState(): EngineStateReport {
    const ego = this.objects[0]!;
    return {
      profile: this.profile.id,
      room: this.vars[V_ROOM]!,
      previousRoom: this.vars[V_PREV_ROOM]!,
      egoX: ego.x,
      egoY: ego.y,
      egoDirection: this.vars[V_EGO_DIR]!,
      vars: Array.from(this.vars),
      flags: [],
      strings: [],
      parsedWords: [],
      parsedWordTexts: [],
      parserCount: this.parserCount,
      lastInputLine: this.lastInputLine,
      horizon: this.horizon,
      priorityBase: this.priorityBase,
      patchGeneration: this.patchGen,
      modalKind: this.modalKind,
      modalSerial: this.modalSerial,
      inputEnabled: this.inputAccepted,
      pictureShown: this.pictureShown,
      terminated: this.terminated,
      inventory: [],
    };
  }

  /**
   * What the current room has in use: its own LOGIC and every loaded LOGIC,
   * PICTURE and VIEW, plus the pictures drawn into the screen and the VIEWs
   * stamped into it. Entry code has already run
   * on these, so a change to one shows only once the room is entered again.
   */
  roomResources(): { logic: number[]; picture: number[]; view: number[] } {
    const sorted = (nums: Iterable<number>) => [...new Set(nums)].sort((a, b) => a - b);
    const composition = analyzePictureComposition(this.hostReplay, this.hostReplayOverflow);
    return {
      logic: sorted([this.vars[V_ROOM]!, ...this.logics.keys()]),
      // A picture drawn or overlaid on screen stays there after it is discarded.
      picture: sorted([this.lastPicture, ...this.pictures, ...composition.ops.map((op) => op.num)]),
      // A VIEW stamped into the picture stays on screen after it is discarded.
      view: sorted([...this.views.keys(), ...composition.stampedViews]),
    };
  }

  /** A host re-entry set the room up; its entry pass runs on the next cycle. */
  get roomEntryPending(): boolean {
    return this.hostRoomEntryPending;
  }

  /**
   * Host-driven room re-entry, for live patching: after the harness patches
   * the current room's logic/picture/view it re-enters the room so the new
   * resources take effect, exactly as `new.room(v0)` from bytecode would.
   *
   * The RoomChange unwind that `newRoom` throws exists to abandon the
   * interpreter activation that issued it; there is no activation on the
   * stack when the HOST calls this, so it is caught here and the same
   * post-switch sequence tick() runs is applied directly.
   */
  reenterRoom(room: number = this.vars[V_ROOM]!, entry?: RoomEntryState): void {
    if (entry !== undefined) {
      const problem = roomEntryProblem(entry, this.itemNames().length);
      if (problem) throw new Error(problem);
    }
    if (
      !Number.isInteger(room) ||
      room < 0 ||
      room > 255 ||
      (entry !== undefined && !this.container.getResource("logic", room))
    )
      throw new Error(`Room ${room} needs a LOGIC to enter.`);
    // A deliberate host visit abandons the old pass before the new room runs.
    if (this.roomReentryWaiting()) this.abortInteraction();
    if (this.unendingPassWaiting()) this.leaveUnendingPass();
    this.assertExecutionBoundary();
    this.pristine = false;
    if (entry !== undefined) this.vars[V_EDGE] = entry.cameFrom?.edge ?? 0;
    try {
      this.newRoom(room);
    } catch (rc) {
      if (!(rc instanceof RoomChange)) throw rc;
    }
    this.runRoomPhase(room, entry);
    this.messageUpdatePending = false;
    this.hostRoomEntryPending = true;
    // The visit replaces a restore whose logic 0 re-entry still waited.
    this.restoreRevealOwed = false;
  }

  private applyRoomEntry(entry: RoomEntryState): void {
    // docs/fidelity.md: Changing rooms and Original new.room sequence.
    for (const [num, value] of Object.entries(entry.variables ?? {}))
      this.vars[Number(num)] = value;
    for (const [num, value] of Object.entries(entry.flags ?? {}))
      this.flags[Number(num)] = Number(value);
    for (const [num, value] of Object.entries(entry.items ?? {}))
      this.setItemLocation(Number(num), value);
    if (entry.cameFrom) this.vars[V_PREV_ROOM] = entry.cameFrom.room;
    if (entry.hero) {
      const ego = this.objects[0]!;
      ego.x = ego.prevX = entry.hero.x;
      ego.y = ego.prevY = entry.hero.y;
    }
  }
}

/** One executed instruction, reported to a host trace listener. */
export interface TraceRecord {
  logic: number;
  pc: number;
  op: number;
  args: number[];
  /** Test opcodes report their outcome; actions omit the field. */
  result?: boolean;
  /** Resolved opcode name when the game configured a trace dictionary. */
  name?: string;
}

/** One active screen object, detached from the interpreter's live record. */
export interface ScreenObjectState {
  num: number;
  view: number;
  loop: number;
  cel: number;
  x: number;
  y: number;
  width: number;
  height: number;
  priority: number;
  fixedPriority: boolean;
  direction: number;
  stepSize: number;
  stepTime: number;
  cycling: boolean;
  /** 0 forward, 1 reverse, 2 end.of.loop, 3 reverse.loop. */
  cycleMode: number;
  cycleTime: number;
  /** 0 normal, 1 move.obj, 2 follow.ego, 3 wander. */
  motionMode: number;
  update: boolean;
  /** move.obj destination while that motion is armed. */
  moveTarget?: { x: number; y: number } | null;
  /** follow.ego distance threshold while that motion is armed. */
  follow?: { threshold: number } | null;
  /** Steps taken in the current step-time window. */
  stepCount?: number;
}

/** Configured shortcuts are observable state; bindings do not guarantee a script will handle a key. */
export interface GameControlBinding {
  key: number;
  /** null for an interpreter service enabled by game state. */
  controller: number | null;
  label?: string;
  menuItems: { heading: string; text: string; enabled: boolean }[];
}

/** Scalar interpreter state, detached from the engine. */
export interface EngineStateReport {
  inputEnabled: boolean;
  pictureShown: boolean;
  terminated: boolean;
  profile: string;
  room: number;
  previousRoom: number;
  egoX: number;
  egoY: number;
  egoDirection: number;
  /** All 256 vars. */
  vars: number[];
  /** All 256 flags. */
  flags: number[];
  strings: string[];
  parsedWords: number[];
  parsedWordTexts: string[];
  parserCount: number;
  lastInputLine: string;
  horizon: number;
  /** Y at which baseline priority bands start (set.pri.base / default 48). */
  priorityBase: number;
  /** Container patch count — the "revision" of the resource set in play. */
  patchGeneration: number;
  modalKind: string | null;
  /** Instance serial of the open modal: a new window means a new beat. */
  modalSerial: number;
  /** Host input bindings: keys the game or interpreter service currently claims. */
  controls?: GameControlBinding[] | undefined;
  /** Current item locations, with 255 meaning carried. */
  inventory: { num: number; name: string; room: number }[];
}

/** The loop and cel a screen object shows on a changed VIEW: the first where its own is gone. */
function fittedCel(view: AgiView, o: Pick<ScreenObject, "loop" | "cel">): [number, number] {
  const loop = o.loop < view.loops.length ? o.loop : 0;
  return [loop, o.cel < (view.loops[loop]?.cels.length ?? 0) ? o.cel : 0];
}

function readS16(code: Uint8Array, at: number): number {
  const v = code[at]! | (code[at + 1]! << 8);
  return v >= 0x8000 ? v - 0x10000 : v;
}

function directionToward(dx: number, dy: number, band: number): number {
  const x = dx <= -band ? -1 : dx >= band ? 1 : 0;
  const y = dy <= -band ? -1 : dy >= band ? 1 : 0;
  if (x === 0) return y === 0 ? 0 : y < 0 ? 1 : 5;
  if (y === 0) return x < 0 ? 7 : 3;
  return x < 0 ? (y < 0 ? 8 : 6) : y < 0 ? 2 : 4;
}

function directionDelta(dir: number): [number, number] {
  switch (dir) {
    case 1:
      return [0, -1];
    case 2:
      return [1, -1];
    case 3:
      return [1, 0];
    case 4:
      return [1, 1];
    case 5:
      return [0, 1];
    case 6:
      return [-1, 1];
    case 7:
      return [-1, 0];
    case 8:
      return [-1, -1];
    default:
      return [0, 0];
  }
}
