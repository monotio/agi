import {
  validateRecordedReplay,
  type RecordedReplay,
  type RecordedHostCall,
} from "./recordedReplay.ts";
/** Bounded, detached execution of authored resources using the real interpreter. */
import { openContainer } from "../container/container.ts";
import { parseWordsTok } from "../logic/words.ts";
import { Engine, HostWait, type EngineHost } from "../runtime/engine.ts";
import type { PcDisplay } from "../runtime/display.ts";
import { AGI_KEY, type JoystickSample } from "../runtime/keys.ts";
import { parseView } from "../view/view.ts";
import {
  FRAME_WIDTH,
  frameToPng,
  framesToContactSheet,
  textRows,
  type AgentFrame,
} from "./frames.ts";
import {
  DIRECTION_SYNONYMS,
  DIRECTION_KEYS,
  randomSource,
  validateObjectAssertion,
  validateUntilPredicate,
  validateVarAssertion,
  type UntilPredicate,
} from "./gameTestSteps.ts";
import { renderNavigationSnapshot, validateTarget, type Target } from "./navigation.ts";
import {
  NavigationController,
  type NavigationGoal,
  type NavigationOutcome,
} from "./navigationController.ts";
import { resourceSetHint } from "./authoringState.ts";
import type { AgentSessionState, AgentToolResult } from "./agentState.ts";
import { colourTableForProfile } from "../runtime/colourTables.ts";

/** A failure the Tests panel can describe without parsing Agent prose. */
export interface PlaytestFailure {
  readonly kind:
    | "room"
    | "item"
    | "flag"
    | "var"
    | "printed"
    | "text"
    | "score"
    | "object"
    | "reachable"
    | "until"
    | "navigation"
    | "setup"
    | "step"
    | "simulation";
  readonly id: number | null;
  readonly expected: unknown;
  readonly observed: unknown;
  /** Null for setup failures and expectations checked after the whole scenario. */
  readonly stepIndex: number | null;
}

const DEFAULT_CYCLES = 600;
/** The most logic cycles one scenario may run: a playtest's cycleBudget or a step's ticks. */
const MAX_SCENARIO_CYCLES = 60000;
/**
 * Genesis boots get this many cycles, plus GENESIS_CYCLES_PER_ACK for every
 * dismissed message or key, up to MAX_SCENARIO_CYCLES: a long intro passes,
 * and one that never reaches a playable scene ends in warnings.
 */
const GENESIS_CYCLES = 120;
const GENESIS_CYCLES_PER_ACK = 30;

// Keep masked cells distinct from spaces so an assertion cannot match across a gap.
const OCCLUDED_CELL = "\0";

function isTextCellOccluded(overlay: Uint8Array, row: number, col: number): boolean {
  const top = row * 8 * FRAME_WIDTH + col * 8;
  for (let y = 0; y < 8; y++) {
    const start = top + y * FRAME_WIDTH;
    for (let x = 0; x < 8; x++) {
      // Both picture holes and painted window pixels replace the cell's pixel.
      if (overlay[start + x] !== 0) return true;
    }
  }
  return false;
}

function playtestTextRows(frame: AgentFrame & { windowOverlay: Uint8Array }): string[] {
  return textRows(frame).map((line, row) =>
    line.replace(/./g, (char: string, col: number) =>
      isTextCellOccluded(frame.windowOverlay, row, col) ? OCCLUDED_CELL : char,
    ),
  );
}

function transcribeText(rows: string[]): string[] {
  const transcript = rows.map((row) => row.replaceAll(OCCLUDED_CELL, " ").trimEnd());
  while (transcript[transcript.length - 1] === "") transcript.pop();
  return transcript;
}

const DIRECTION_DELTAS: Readonly<Record<number, readonly [number, number]>> = {
  1: [0, -1],
  2: [1, -1],
  3: [1, 0],
  4: [1, 1],
  5: [0, 1],
  6: [-1, 1],
  7: [-1, 0],
  8: [-1, -1],
};
/** Every non-null condition of a wait-until predicate must hold. */
function untilMet(engine: Engine, until: UntilPredicate): boolean {
  if (until.room !== null && engine.vars[0] !== until.room) return false;
  if (until.flag !== null && (engine.flags[until.flag.id] !== 0) !== until.flag.value) return false;
  if (until.var !== null) {
    const value = engine.vars[until.var.id]!;
    if (until.var.value !== null) {
      if (value !== until.var.value) return false;
    } else {
      if (until.var.min !== null && value < until.var.min) return false;
      if (until.var.max !== null && value > until.var.max) return false;
    }
  }
  return true;
}

/** A compact readout of a wait-until predicate for failure messages. */
function describeUntil(until: UntilPredicate): string {
  const parts: string[] = [];
  if (until.room !== null) parts.push(`room ${until.room}`);
  if (until.flag !== null) parts.push(`f${until.flag.id}=${until.flag.value}`);
  if (until.var !== null)
    parts.push(
      until.var.value !== null
        ? `v${until.var.id}=${until.var.value}`
        : `v${until.var.id} in ${until.var.min ?? 0}..${until.var.max ?? 255}`,
    );
  return parts.join(", ");
}

class SimulationStop extends Error {
  readonly status: "needs_host" | "needs_authoring" | "needs_input";
  constructor(message: string, status: "needs_host" | "needs_authoring" | "needs_input") {
    super(message);
    this.status = status;
  }
}

interface CapturedCheckpoint {
  frame: AgentFrame;
  stepIndex: number;
  tick: number;
  estimatedGameTimeMs: number | null;
  room: number;
  objects: {
    num: number;
    view: number;
    loop: number;
    cel: number;
    x: number;
    y: number;
    width: number;
    height: number;
    priority: number;
  }[];
}

export class Simulation {
  readonly engine: Engine;
  /** Every printed message, for expect.printed; details report the latest 32. */
  readonly messages: string[] = [];
  readonly missingRooms: number[] = [];
  /** Answers queued by answer steps for the game's get.string prompts. */
  readonly answers: string[] = [];
  readonly steps: Record<string, unknown>[] = [];
  readonly checkpoints: CapturedCheckpoint[] = [];
  readonly actionHistory: string[] = [];
  cycles = 0;
  readonly cycleBudget: number;
  estimatedGameTimeMs: number | null = 0;
  line: string | null = null;
  keys: number[] = [];
  /** Keys the simulation pressed for a blocking wait; only genesis boots allow that. */
  keyPresses = 0;
  private recordedCalls: RecordedHostCall[] | null = null;
  private recordedKeyResume: number | undefined;
  navigationFailureTarget: Target | null = null;
  private queuedDirection: number | null = null;

  get pendingNavigationDirection(): number | null {
    return this.queuedDirection;
  }

  /** Queue the same toggle key a player would press, including a pending stop. */
  directionInput(direction: number): void {
    const current = this.queuedDirection ?? this.engine.vars[6]!;
    if (direction === current) return;
    this.keys.push(DIRECTION_KEYS[direction || current]!);
    this.queuedDirection = direction;
  }
  /** Evidence origin of the run: boot, recorded replay, or a restored live checkpoint. */
  originKind: "boot" | "recorded" | "candidate" = "boot";
  /** Cache hint of the staged resource set this simulation ran against. */
  readonly resourceSet: string;

  recordAction(actionStr: string): void {
    if (this.actionHistory.length >= 32) this.actionHistory.shift();
    this.actionHistory.push(actionStr);
  }
  constructor(
    state: AgentSessionState,
    cycleBudget = DEFAULT_CYCLES,
    instructionBudget = 50000,
    options: { pressKeys?: boolean; rngVersion?: 1 | 2; pcDisplay?: PcDisplay | undefined } = {},
  ) {
    this.cycleBudget = cycleBudget;
    this.resourceSet = resourceSetHint(state);
    const container = openContainer(state.getFiles(), {
      kind: state.profile.container,
      profile: state.profile,
    });
    const words = container.files.get("WORDS.TOK");
    const dictionary = new Map(words ? parseWordsTok(words).map(({ word, id }) => [word, id]) : []);
    const randomByte = randomSource(123456789, options.rngVersion ?? 2);
    const unsupported = (name: string): never => {
      throw new SimulationStop(
        `Simulation requires host service ${name}; no external action was performed.`,
        "needs_host",
      );
    };
    const host: EngineHost = {
      print: (text) => {
        this.messages.push(text);
      },
      displayAt: () => {},
      statusLine: () => {},
      takeInputLine: () => {
        if (this.recordedCalls) return this.recordedValue("line") as string | null;
        const line = this.line;
        this.line = null;
        if (line !== null) {
          // The Engine polls even with input disabled, then checks this gate
          // immediately before accepting the returned line.
          const step = this.steps.at(-1);
          if (step?.["action"] === "command") step["commandAccepted"] = this.engine.inputEnabled;
        }
        return line;
      },
      takeKeys: () => {
        if (this.recordedCalls) return this.recordedValue("keys") as number[];
        const keys = this.keys;
        this.keys = [];
        return keys;
      },
      takePointerClicks: () => {
        // Optional call: absent when the recorded tick had no clicks, so an
        // unmatched next call must not be consumed (contrast recordedValue).
        if (!this.recordedCalls) return [];
        while (this.recordedCalls[0]?.[0] === "clock")
          this.advanceRecordedClock(this.recordedCalls.shift()![1] as number);
        if (this.recordedCalls[0]?.[0] !== "clicks") return [];
        const clicks = this.recordedCalls.shift()![1] as [number, number][];
        return clicks.map(([x, y]) => this.engine.recordedClick(x, y));
      },
      sampleJoystick: () => {
        while (this.recordedCalls?.[0]?.[0] === "clock")
          this.advanceRecordedClock(this.recordedCalls.shift()![1] as number);
        if (this.recordedCalls?.[0]?.[0] !== "joystick") return null;
        return this.recordedCalls.shift()![1] as JoystickSample | null;
      },
      prepareRoom: (room) => {
        if (!container.getResource("logic", room)) {
          this.missingRooms.push(room);
          throw new SimulationStop(
            `Room ${room} has not been authored. The transition was reached, but entering that room was not tested.`,
            "needs_authoring",
          );
        }
        return true;
      },
      versionString: () =>
        this.recordedCalls
          ? (this.recordedValue("version") as string)
          : this.engine.defaultVersionBanner(),
      randomByte: () =>
        this.recordedCalls ? (this.recordedValue("random") as number) : randomByte(),
      soundDevice: () => (this.recordedCalls ? (this.recordedValue("soundDevice") as number) : 1),
      waitKey: () => {
        if (this.recordedCalls) {
          const answer = this.recordedValue("waitKey") as number;
          if (this.recordedCalls[0]?.[0] === "keyResume") {
            this.recordedCalls.shift();
            this.recordedKeyResume = answer;
            throw new HostWait();
          }
          return answer;
        }
        if (!options.pressKeys) return unsupported("waitKey");
        this.keyPresses += 1;
        return 13;
      },
      promptNumber: () => {
        if (this.recordedCalls) return this.recordedValue("number") as number;
        const answer = this.answers.shift();
        if (answer === undefined) return unsupported("get.num");
        const value = Number.parseInt(answer, 10);
        return Number.isFinite(value) ? value : 0;
      },
      promptString: () => {
        if (this.recordedCalls) return this.recordedValue("string") as string;
        const answer = this.answers.shift();
        if (answer === undefined)
          throw new SimulationStop(
            "Simulation requires host service get.string; no answer step supplied one and no external action was performed.",
            "needs_host",
          );
        return answer;
      },
      saveGame: () => unsupported("save.game"),
      restoreGame: () => unsupported("restore.game"),
      quit: () => unsupported("quit"),
    };
    this.engine = new Engine(container, host, dictionary, {
      profile: state.profile,
      ...(options.pcDisplay === undefined ? {} : { pcDisplay: options.pcDisplay }),
      instructionBudget,
    });
  }
  private drainJoystickWait(consumeKey = true): number | undefined {
    let generated: number | undefined;
    for (;;) {
      if (this.recordedCalls?.[0]?.[0] === "clock")
        this.advanceRecordedClock(this.recordedCalls.shift()![1] as number);
      else if (this.recordedCalls?.[0]?.[0] === "soundEnabled")
        this.engine.setSoundEnabled(this.recordedCalls.shift()![1] !== 0);
      else if (this.recordedCalls?.[0]?.[0] === "joystick") {
        const remaining = this.recordedCalls.length;
        if (consumeKey) {
          const key = this.engine.pollJoystickKey();
          if (key !== undefined) generated = key;
        } else this.engine.pollJoystickInput();
        if (this.recordedCalls.length >= remaining)
          throw new Error("Recorded joystick wait did not consume its sample.");
      } else break;
    }
    return generated;
  }

  private recordedValue(kind: RecordedHostCall[0]): unknown {
    while (this.recordedCalls?.[0]?.[0] === "clock") {
      const call = this.recordedCalls.shift()!;
      this.advanceRecordedClock(call[1] as number);
    }
    const generated = this.drainJoystickWait(kind === "waitKey");
    const call = this.recordedCalls?.shift();
    if (generated !== undefined && call?.[1] !== generated)
      throw new Error("Recorded joystick wait key diverged.");
    if (!call || call[0] !== kind)
      throw new Error(
        `Recorded replay diverged: expected host ${call?.[0] ?? "end of tick"}, received ${kind}.`,
      );
    return call[1];
  }
  private advanceRecordedClock(ticks: number): void {
    for (let i = 0; i < ticks; i++) {
      this.engine.advanceClock(1000 / this.engine.timing.soundHz);
      this.engine.soundTick();
    }
    if (this.estimatedGameTimeMs !== null)
      this.estimatedGameTimeMs += (ticks * 1000) / this.engine.timing.soundHz;
  }
  replay(recording: RecordedReplay): void {
    this.engine.restoreReplayState(recording.state);
    for (const operation of recording.operations) {
      switch (operation[0]) {
        case "clock":
          this.advanceRecordedClock(operation[1]);
          break;
        case "edit":
          this.engine.setEditLine(operation[1]);
          break;
        case "soundEnabled":
          this.engine.setSoundEnabled(operation[1] !== 0);
          break;
        case "navigate":
          this.engine.modalNavigate(operation[1]);
          break;
        case "menu":
          this.engine.nativeMenuEvent(
            operation[1][0] as "open" | "move" | "release" | "tap" | "cancel",
            operation[1][1],
            operation[1][2],
            operation[1][3] !== 0,
          );
          break;
        case "ack":
          this.engine.ackPrint();
          break;
        case "release":
        case "joystick":
        case "tick":
          if (operation[0] === "tick" && ++this.cycles > this.cycleBudget)
            throw new Error(`Simulation cycle limit (${this.cycleBudget}) exceeded.`);
          this.recordedCalls = operation[1].slice();
          // A key wait restored with the setup's continuation is armed, not
          // called: its recorded answer was taken at delivery time, so feed
          // the parked interaction before the tick that consumed it.
          if (operation[0] === "tick" && this.engine.awaitingKey) {
            const generated = this.drainJoystickWait();
            if (this.recordedCalls[0]?.[0] === "waitKey") {
              const answer = this.recordedCalls.shift()![1];
              if (generated !== undefined && generated !== answer)
                throw new Error("Recorded joystick wait key diverged.");
              if ((this.recordedCalls[0] as RecordedHostCall | undefined)?.[0] === "keyResume")
                this.recordedCalls.shift();
              this.engine.deliverHostAnswer(answer);
            }
          }
          if (operation[0] === "tick") this.engine.tick();
          else if (operation[0] === "joystick") this.engine.pollJoystickInput();
          else this.engine.releaseTrackedKey(true);
          while (this.recordedKeyResume !== undefined) {
            const answer = this.recordedKeyResume;
            this.recordedKeyResume = undefined;
            this.engine.deliverHostAnswer(answer);
            this.engine.tick();
          }
          if (this.recordedCalls.length)
            throw new Error(
              `Recorded replay diverged: ${this.recordedCalls.length} unconsumed host calls.`,
            );
          this.recordedCalls = null;
          break;
      }
    }
  }
  tick(): void {
    if (++this.cycles > this.cycleBudget)
      throw new Error(
        `Simulation cycle limit (${this.cycleBudget}) exceeded. Increase cycleBudget for a longer sequence.`,
      );
    // Each requested tick is a logic cycle. Positive v10 waits that many profile
    // timer increments; zero is host-rate-dependent, so it has no wall-time claim.
    const delay = this.engine.vars[10]!;
    if (delay === 0) this.estimatedGameTimeMs = null;
    else if (this.estimatedGameTimeMs !== null)
      this.estimatedGameTimeMs += delay * this.engine.timing.timerIncrementMs;
    for (let i = 0; i < 3 * Math.max(1, delay); i++) {
      this.engine.advanceClock(1000 / this.engine.timing.soundHz);
      this.engine.soundTick();
    }
    this.engine.tick();
    this.queuedDirection = null;
  }
  captureCheckpoint(stepIndex: number, tick: number): void {
    const raw = this.engine.getFrame();
    this.checkpoints.push({
      frame: {
        visual: raw.visual.slice(),
        priority: raw.priority.slice(),
        cycle: this.cycles,
        picRow: this.engine.displayBase,
        text: this.engine.textCells.slice(),
      },
      stepIndex,
      tick,
      estimatedGameTimeMs: this.estimatedGameTimeMs,
      room: this.engine.vars[0]!,
      objects: this.engine
        .readObjects()
        .map(({ num, view, loop, cel, x, y, width, height, priority }) => ({
          num,
          view,
          loop,
          cel,
          x,
          y,
          width,
          height,
          priority,
        })),
    });
  }
  result(
    success: boolean,
    status: string,
    error?: string,
    extra: Record<string, unknown> = {},
  ): AgentToolResult {
    const engine = this.engine;
    const state = engine.readState();
    const frame = {
      ...engine.getPresentation(),
      cycle: this.cycles,
      picRow: engine.displayBase,
    };
    const checkpointSheet = this.checkpoints.length
      ? framesToContactSheet(
          this.checkpoints.map(({ frame: checkpoint }) => checkpoint),
          "visual",
          colourTableForProfile(this.engine.profile),
        )
      : null;
    const checkpoints = this.checkpoints.map((checkpoint, tile) => ({
      tile,
      row: Math.floor(tile / checkpointSheet!.grid.cols),
      col: tile % checkpointSheet!.grid.cols,
      stepIndex: checkpoint.stepIndex,
      tick: checkpoint.tick,
      cycle: checkpoint.frame.cycle,
      estimatedGameTimeMs: checkpoint.estimatedGameTimeMs,
      room: checkpoint.room,
      objects: checkpoint.objects,
    }));
    const images = [
      {
        png: frameToPng(frame, "visual", colourTableForProfile(this.engine.profile)),
        caption: `Isolated simulation, room ${state.room}, cycle ${this.cycles}. Picture and views at authentic geometry; game text is transcribed separately.`,
      },
    ];
    if (checkpointSheet)
      images.push({
        png: checkpointSheet.png,
        caption: `${this.checkpoints.length} requested intermediate composed frame${this.checkpoints.length === 1 ? "" : "s"} in row-major order (${checkpointSheet.grid.cols} columns by ${checkpointSheet.grid.rows} rows). Tile timing and object state are listed in details.checkpoints.`,
      });
    if (!success && this.navigationFailureTarget) {
      try {
        const navState = {
          engine,
          state: () => ({
            room: engine.vars[0]!,
            x: engine.screenObjects[0]!.x,
            y: engine.screenObjects[0]!.y,
          }),
        };
        const snapshot = renderNavigationSnapshot(
          navState,
          this.navigationFailureTarget,
          undefined,
          colourTableForProfile(this.engine.profile),
        );
        images.push({
          png: snapshot.png,
          caption:
            "Navigation diagnostic: left=visual, right=EGA priority/control plane (red=barrier, white=conditional barrier, magenta=trigger, cyan=water, orange=objects, blue=ego baseline, green=target, yellow=candidate path; grid every 10 pixels).",
        });
      } catch {
        // Fall back gracefully if snapshot generation cannot run
      }
    }
    const navigation = this.steps
      .slice()
      .reverse()
      .find((step) => step["navigation"] != null)?.["navigation"] as NavigationOutcome | undefined;
    return {
      success,
      ...(error
        ? { error }
        : {
            message:
              status === "passed"
                ? extra["genesisValidated"]
                  ? "Boot reached a shown, interactive room with a valid ego spawn."
                  : "Executed the supplied actions; all supplied outcome assertions passed."
                : status === "reached_planned_room"
                  ? `The exit to room ${String(extra["plannedRoom"])} fires. That room is planned and is built when the player first arrives, so the steps and expectations after the transition were not run.`
                  : "Spawn footprint checked. Add steps and expect to verify an interaction or exit.",
          }),
      details: {
        simulation: status,
        origin: { kind: this.originKind, resourceSet: this.resourceSet },
        cycles: this.cycles,
        estimatedGameTimeMs: this.estimatedGameTimeMs,
        timing: `Ticks are logic cycles. Timing begins at boot; playtest_room restarts the estimate at the action sequence after room setup. Positive v10 uses ${this.engine.timing.timerIncrementMs} ms increments; v10=0 is host-rate-dependent and has no elapsed-time claim.`,
        missingRooms: this.missingRooms,
        steps: this.steps,
        ...(navigation === undefined
          ? {}
          : {
              navigation: {
                status: navigation.status,
                room: navigation.room,
                x: navigation.x,
                y: navigation.y,
                inputEnabled: navigation.inputEnabled,
                movementControlEnabled: navigation.movementControlEnabled,
                counters: navigation.counters,
              },
            }),
        state: {
          profile: state.profile,
          room: state.room,
          previousRoom: state.previousRoom,
          egoX: state.egoX,
          egoY: state.egoY,
          modalKind: state.modalKind,
          inventory: state.inventory,
          inputEnabled: state.inputEnabled,
          movementControlEnabled: engine.movementControlEnabled,
          pictureShown: state.pictureShown,
          activeFlags: state.flags.flatMap((value, id) => (value ? [id] : [])),
          nonzeroVariables: state.vars.flatMap((value, id) => (value ? [{ id, value }] : [])),
          lastInputLine: state.lastInputLine,
          parsedWords: state.parsedWordTexts,
        },
        objects: engine.readObjects(),
        messages: this.messages.slice(-32).map((message) => message.slice(0, 1000)),
        ...(this.messages.length > 32 ? { messagesPrinted: this.messages.length } : {}),
        text: transcribeText(playtestTextRows(frame)).filter((row) => row.trim()),
        checkpoints,
        recentActions: this.actionHistory.slice(-5),
        ...extra,
      },
      images,
    };
  }
}

function integer(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
    throw new Error(`${label} must be an integer from ${min} to ${max}.`);
  return value;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (value == null || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${label} must be an object.`);
  return value as Record<string, unknown>;
}

/** Validate the screen object's entire AGI baseline, dimensions, horizon and object overlaps. */
function footprint(engine: Engine, x: number, y: number): string[] {
  const ego = engine.screenObjects[0]!;
  const issues: string[] = [];
  if (!ego.active || ego.width < 1 || ego.height < 1)
    return ["Room initialization did not draw an ego with a valid cel."];
  if (x < 0 || x + ego.width > 160 || y < ego.height - 1 || y >= 168)
    issues.push(`Ego ${ego.width}x${ego.height} at (${x},${y}) extends outside the picture.`);
  if (ego.observeHorizon && y <= engine.horizon)
    issues.push(`Baseline y=${y} must be below horizon ${engine.horizon}.`);
  if (!(ego.fixedPriority && ego.priority === 15)) {
    let allWater = true;
    for (let dx = 0; dx < ego.width; dx++) {
      const priority = engine.surface.priority[y * 160 + x + dx];
      if (priority !== 3) allWater = false;
      if (priority === 0 || (priority === 1 && ego.observeBlocks)) {
        issues.push(`Ego baseline intersects barrier priority ${priority} at (${x + dx},${y}).`);
        break;
      }
    }
    if (ego.waterGate === "both")
      issues.push("Ego simultaneously requires water and land, so no baseline is acceptable.");
    if (ego.waterGate === "on" && !allWater)
      issues.push("Ego requires water across its entire baseline.");
    if (ego.waterGate === "off" && allWater)
      issues.push("Ego requires land, but its entire baseline is water.");
  }
  if (ego.observeObjects) {
    for (let i = 1; i < engine.screenObjects.length; i++) {
      const other = engine.screenObjects[i]!;
      if (
        other.active &&
        other.update &&
        other.observeObjects &&
        y === other.y &&
        !(x + ego.width < other.x || x > other.x + other.width)
      )
        issues.push(`Ego baseline overlaps object ${i} at (${other.x},${other.y}).`);
    }
  }
  return issues;
}

interface ControlSpan {
  value: number;
  x0: number;
  x1: number;
}

/** Exact scene controls under a proposed screen object baseline, grouped into horizontal spans. */
function baselineProbe(engine: Engine, x: number, y: number) {
  const ego = engine.screenObjects[0]!;
  const values = new Set<number>();
  const blockingControls: ControlSpan[] = [];
  for (let offset = 0; offset < ego.width; offset++) {
    const at = x + offset;
    if (at < 0 || at >= 160 || y < 0 || y >= 168) continue;
    const value = engine.surface.priority[y * 160 + at]! & 0x0f;
    values.add(value);
    const blocking = value === 0 || (value === 1 && ego.observeBlocks);
    const previous = blockingControls[blockingControls.length - 1];
    if (blocking && previous?.value === value && previous.x1 === at - 1) previous.x1 = at;
    else if (blocking) blockingControls.push({ value, x0: at, x1: at });
  }
  return {
    x0: x,
    x1: x + ego.width - 1,
    y,
    values: [...values].sort((a, b) => a - b),
    blockingControls,
  };
}

/** Current rendered priority over ego's logical bounding box; flag f1 is the exact engine verdict. */
function occlusionProbe(engine: Engine) {
  const ego = engine.screenObjects[0]!;
  let actorBoxCells = 0;
  let sceneCellsAboveActorPriority = 0;
  const top = ego.y - ego.height + 1;
  for (let y = Math.max(0, top); y <= Math.min(167, ego.y); y++) {
    for (let x = Math.max(0, ego.x); x <= Math.min(159, ego.x + ego.width - 1); x++) {
      actorBoxCells++;
      let comparison = engine.surface.priority[y * 160 + x]! & 0x0f;
      // drawCel resolves controls 0..2 to the first ordinary priority below.
      if (comparison <= 2) {
        comparison = 0;
        for (let belowY = y + 1; belowY < 168; belowY++) {
          const below = engine.surface.priority[belowY * 160 + x]! & 0x0f;
          if (below > 2) {
            comparison = below;
            break;
          }
        }
      }
      if (comparison > ego.priority) sceneCellsAboveActorPriority++;
    }
  }
  return {
    actorPriority: ego.priority,
    actorBoxCells,
    sceneCellsAboveActorPriority,
    completelyOccluded: engine.flags[1] !== 0,
  };
}

/** Bootstrap normally, then explicitly enter the requested room in the detached game. */
export function playtestRoom(
  state: AgentSessionState,
  args: Record<string, unknown>,
  options: {
    rngVersion?: 1 | 2;
    setupImage?: Uint8Array;
    replay?: RecordedReplay;
    /**
     * Flags and variables written after boot, before the room is entered, so
     * the room's entry logic sees them; the room is always re-entered. Host
     * setup like the direct entry itself, not evidence a player gets there.
     */
    preset?: {
      flags?: readonly { id: number; value: boolean }[];
      vars?: readonly { id: number; value: number }[];
    };
  } = {},
): AgentToolResult {
  let simulation: Simulation | undefined;
  let failingStepIndex: number | null = null;
  let stepFailure: PlaytestFailure | undefined;
  try {
    const room = integer(args["room"], "room", 1, 255);
    const setupImage = options.setupImage;
    const recording = options.replay ? validateRecordedReplay(options.replay) : null;
    if (recording && !setupImage) throw new Error("Recorded replay requires its setup image.");
    const preset = options.preset;
    if (preset && setupImage) throw new Error("A preset applies to a boot, not a setup image.");
    const presetFlags = (preset?.flags ?? []).map(({ id, value }, index) => {
      if (typeof value !== "boolean")
        throw new Error(`preset.flags[${index}].value must be boolean.`);
      return { id: integer(id, `preset.flags[${index}].id`, 0, 255), value };
    });
    const presetVars = (preset?.vars ?? []).map(({ id, value }, index) => ({
      id: integer(id, `preset.vars[${index}].id`, 0, 255),
      value: integer(value, `preset.vars[${index}].value`, 0, 255),
    }));
    const steps = args["steps"] ?? [];
    if (!Array.isArray(steps) || steps.length > 256)
      throw new Error("steps must contain at most 256 actions.");
    // walkTo and wait-until poll toward a goal, so their default budget is
    // generous; every other step acts once per default tick.
    const stepTicks = (action: Record<string, unknown>, index: number): number => {
      if (action["action"] === "answer") {
        if (action["ticks"] != null)
          throw new Error(
            `steps[${index}]: answer queues a reply without advancing time; ticks must be null.`,
          );
        return 0;
      }
      return action["ticks"] == null
        ? action["action"] === "walkTo" ||
          action["action"] === "walkPath" ||
          action["action"] === "walkWaypoints" ||
          (["wait", "move", "direction"].includes(String(action["action"])) &&
            action["until"] != null)
          ? 600
          : 1
        : integer(action["ticks"], `steps[${index}].ticks`, 1, MAX_SCENARIO_CYCLES);
    };
    const captureTicksByStep: number[][] = [];
    let totalCaptureTicks = 0;
    for (let index = 0; index < steps.length; index++) {
      failingStepIndex = index;
      const step = steps[index];
      if (!step || typeof step !== "object" || Array.isArray(step))
        throw new Error(`steps[${index}] must be an action object.`);
      const action = step as Record<string, unknown>;
      const ticks = stepTicks(action, index);
      const requested = action["captureTicks"];
      if (requested == null) {
        captureTicksByStep.push([]);
        continue;
      }
      if (!Array.isArray(requested))
        throw new Error(`steps[${index}].captureTicks must be an array or null.`);
      if (requested.length > 9)
        throw new Error(`steps[${index}].captureTicks must contain at most 9 ticks.`);
      const validated: number[] = [];
      for (let captureIndex = 0; captureIndex < requested.length; captureIndex++) {
        const tick = integer(
          requested[captureIndex],
          `steps[${index}].captureTicks[${captureIndex}]`,
          1,
          MAX_SCENARIO_CYCLES,
        );
        if (tick > ticks) {
          const needed = Math.max(...requested.filter((item) => Number.isInteger(item)));
          throw new Error(
            `steps[${index}].captureTicks[${captureIndex}] is tick ${tick}, but this step runs ${ticks} tick${ticks === 1 ? "" : "s"}; set ticks to at least ${needed}.`,
          );
        }
        if (validated.length && tick <= validated[validated.length - 1]!)
          throw new Error(`steps[${index}].captureTicks must be strictly increasing.`);
        validated.push(tick);
      }
      totalCaptureTicks += validated.length;
      if (totalCaptureTicks > 9)
        throw new Error("captureTicks may request at most 9 checkpoints across the scenario.");
      captureTicksByStep.push(validated);
    }
    simulation = new Simulation(
      state,
      args["cycleBudget"] == null
        ? DEFAULT_CYCLES
        : integer(args["cycleBudget"], "cycleBudget", 1, MAX_SCENARIO_CYCLES),
      args["instructionBudget"] == null
        ? 50000
        : integer(args["instructionBudget"], "instructionBudget", 1, 1000000),
      {
        rngVersion: options.rngVersion ?? 2,
        ...(recording?.state.pcDisplay === undefined
          ? {}
          : { pcDisplay: recording.state.pcDisplay }),
      },
    );
    if (recording) simulation.originKind = "recorded";
    else if (setupImage) simulation.originKind = "candidate";
    failingStepIndex = null;
    const engine = simulation.engine;
    let enteredDirectly = false;
    if (setupImage) {
      // A recorded test replays from the interpreter state at record-start:
      // the engine under test is built from the CURRENT staged resources and
      // the image only supplies interpreter state — the interpreter's own
      // save/restore contract (restoreImage validates the image against a
      // disposable engine of the same container before applying it). No boot
      // cycle, no room re-entry and no footprint gate: the restored position
      // is historical, not an authored spawn.
      engine.restoreImage(setupImage, { preservePresentation: Boolean(recording) });
    } else {
      simulation.tick();
      for (const { id, value } of presetFlags) engine.flags[id] = value ? 1 : 0;
      for (const { id, value } of presetVars) engine.vars[id] = value;
      if (engine.vars[0] !== room || preset) {
        // This is explicit room setup, not evidence that a player can reach it.
        for (let i = 0; engine.modalKind && i < 8; i++) engine.ackPrint();
        if (engine.modalKind)
          throw new Error("Room setup is blocked by more than eight stacked modals.");
        engine.reenterRoom(room);
        simulation.tick();
        enteredDirectly = true;
      }
      if (engine.vars[0] !== room)
        throw new Error(
          `Requested room ${room} immediately transitions to room ${engine.vars[0]}.`,
        );
    }
    if (recording) simulation.replay(recording);
    const ego = engine.screenObjects[0]!;
    const x = args["spawnX"] == null ? ego.x : integer(args["spawnX"], "spawnX", 0, 159);
    const y = args["spawnY"] == null ? ego.y : integer(args["spawnY"], "spawnY", 0, 167);
    const problems = setupImage ? [] : footprint(engine, x, y);
    const spawn = {
      room,
      spawnX: x,
      spawnY: y,
      spawnWidth: ego.width,
      spawnHeight: ego.height,
      spawnClear: problems.length === 0,
      enteredDirectly,
      restored: Boolean(setupImage),
    };
    if (problems.length)
      return simulation.result(false, "spawn_blocked", problems.join(" "), {
        ...spawn,
        failingStepIndex: null,
        failures: [
          {
            kind: "setup",
            id: 0,
            expected: { room, x, y, clear: true },
            observed: { room: engine.vars[0], x, y, clear: false, problems },
            stepIndex: null,
          } satisfies PlaytestFailure,
        ],
      });
    if (args["spawnX"] != null || args["spawnY"] != null) {
      ego.x = ego.prevX = x;
      ego.y = ego.prevY = y;
    }
    if (steps.length) simulation.estimatedGameTimeMs = engine.vars[10] === 0 ? null : 0;
    for (let index = 0; index < steps.length; index++) {
      failingStepIndex = index;
      const step = steps[index] as Record<string, unknown>;
      if (!step || typeof step !== "object" || Array.isArray(step))
        throw new Error(`steps[${index}] must be an action object.`);
      const ticks = stepTicks(step, index);
      const captureTicks = captureTicksByStep[index]!;
      const action = step["action"];
      let moveDirection: number | null = null;
      let walkTarget: { x: number; y: number } | null = null;
      let walkTargetRect: Target | null = null;
      let walkWaypointsList: { x: number; y: number }[] | null = null;
      let navigationGoal: NavigationGoal | null = null;
      let until: UntilPredicate | null = null;
      if (
        (engine.modalKind || engine.continuationPending) &&
        action !== "enter" &&
        action !== "key" &&
        action !== "wait" &&
        action !== "walkTo" &&
        action !== "walkWaypoints" &&
        action !== "walkPath"
      ) {
        while (engine.modalKind) engine.ackPrint();
        if (engine.continuationPending) simulation.tick();
      }
      if (action === "enter") {
        simulation.keys.push(AGI_KEY.ENTER);
        simulation.recordAction("enter");
      } else if (action === "key") {
        const code = integer(step["key"], `steps[${index}].key`, 0, 65535);
        simulation.keys.push(code);
        simulation.recordAction(`key(${code})`);
      } else if (action === "command") {
        if (
          typeof step["command"] !== "string" ||
          !step["command"].trim() ||
          step["command"].length > 80
        )
          throw new Error(`steps[${index}].command must be nonempty and at most 80 characters.`);
        simulation.line = step["command"];
        simulation.recordAction(`command("${step["command"]}")`);
      } else if (action === "move" || action === "direction") {
        const raw = step["direction"];
        let dir: number | undefined;
        if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 8) {
          dir = raw;
        } else if (typeof raw === "string") {
          dir = DIRECTION_SYNONYMS[raw.trim().toLowerCase()];
        }
        if (dir === undefined) {
          throw new Error(
            `steps[${index}].direction must name a compass direction or an integer from 0 to 8.`,
          );
        }
        moveDirection = dir;
        simulation.directionInput(dir);
        // Walking a direction until something happens: "right until room 2".
        if (step["until"] != null)
          until = validateUntilPredicate(step["until"], `steps[${index}].until`);
        simulation.recordAction(
          until ? `direction(${dir}, ${describeUntil(until)})` : `direction(${dir})`,
        );
      } else if (action === "walkTo") {
        walkTarget = {
          x: integer(step["x"], `steps[${index}].x`, 0, 159),
          y: integer(step["y"], `steps[${index}].y`, 0, 167),
        };
        simulation.recordAction(`walkTo(${walkTarget.x},${walkTarget.y})`);
        navigationGoal = {
          kind: "position",
          target: { x0: walkTarget.x, x1: walkTarget.x, y0: walkTarget.y, y1: walkTarget.y },
          planned: true,
        };
      } else if (action === "walkWaypoints") {
        const rawWps = step["waypoints"];
        if (!Array.isArray(rawWps) || !rawWps.length)
          throw new Error(`steps[${index}].waypoints must be a non-empty array of coordinates.`);
        walkWaypointsList = rawWps.map((p, i) => {
          if (Array.isArray(p) && p.length === 2) {
            return {
              x: integer(p[0], `steps[${index}].waypoints[${i}][0]`, 0, 159),
              y: integer(p[1], `steps[${index}].waypoints[${i}][1]`, 0, 167),
            };
          }
          const pt = object(p, `steps[${index}].waypoints[${i}]`);
          return {
            x: integer(pt["x"], `steps[${index}].waypoints[${i}].x`, 0, 159),
            y: integer(pt["y"], `steps[${index}].waypoints[${i}].y`, 0, 167),
          };
        });
        simulation.recordAction(`walkWaypoints(${walkWaypointsList.length} pts)`);
        navigationGoal = { kind: "waypoints", points: walkWaypointsList };
      } else if (action === "walkPath") {
        const rawTarget = object(step["target"], `steps[${index}].target`);
        walkTargetRect = {
          x0: integer(rawTarget["x0"], `steps[${index}].target.x0`, 0, 159),
          y0: integer(rawTarget["y0"], `steps[${index}].target.y0`, 0, 167),
          x1: integer(rawTarget["x1"], `steps[${index}].target.x1`, 0, 159),
          y1: integer(rawTarget["y1"], `steps[${index}].target.y1`, 0, 167),
        };
        validateTarget(walkTargetRect);
        simulation.recordAction(
          `walkPath(${walkTargetRect.x0}..${walkTargetRect.x1},${walkTargetRect.y0}..${walkTargetRect.y1})`,
        );
        navigationGoal = { kind: "position", target: walkTargetRect, planned: true };
      } else if (action === "answer") {
        if (
          typeof step["answer"] !== "string" ||
          !step["answer"].trim() ||
          step["answer"].length > 80
        )
          throw new Error(`steps[${index}].answer must be nonempty and at most 80 characters.`);
        simulation.answers.push(step["answer"]);
        simulation.recordAction(`answer("${step["answer"]}")`);
      } else if (action === "wait") {
        if (step["until"] != null)
          until = validateUntilPredicate(step["until"], `steps[${index}].until`);
        simulation.recordAction(until ? `wait(${describeUntil(until)})` : `wait(${ticks}t)`);
      } else
        throw new Error(
          `steps[${index}].action must be command, move, enter, wait, key, direction, walkTo, walkWaypoints, walkPath or answer.`,
        );
      const observed: Record<string, unknown> = {
        index,
        action,
        ticks,
        roomBefore: engine.vars[0],
        xBefore: engine.screenObjects[0]!.x,
        yBefore: engine.screenObjects[0]!.y,
      };
      if (action === "command") {
        observed["command"] = step["command"];
        observed["commandAccepted"] = false;
      }
      if (action === "move" || action === "direction") observed["direction"] = step["direction"];
      if (action === "key") observed["key"] = step["key"];
      if (walkTarget !== null) observed["walkTo"] = walkTarget;
      if (walkWaypointsList !== null && action === "walkWaypoints")
        observed["walkWaypoints"] = walkWaypointsList;
      if (walkTargetRect !== null) observed["walkPath"] = walkTargetRect;
      if (action === "answer") observed["answer"] = step["answer"];
      if (until !== null) observed["until"] = until;
      simulation.steps.push(observed);
      const active = engine.readObjects();
      const observations = active.slice(0, 8).map((object) => ({
        num: object.num,
        view: object.view,
        cycleTime: object.cycleTime,
        cycleDelay: engine.vars[10],
        millisecondsPerCel:
          engine.vars[10]! > 0
            ? engine.timing.timerIncrementMs * engine.vars[10]! * Math.max(1, object.cycleTime)
            : null,
        celBefore: object.cel,
        celAfter: object.cel,
        celChanges: 0,
        xBefore: object.x,
        yBefore: object.y,
        xAfter: object.x,
        yAfter: object.y,
      }));
      observed["objects"] = observations;
      observed["observedObjects"] = observations.length;
      observed["totalObjects"] = active.length;
      observed["completedTicks"] = 0;
      const estimatedStart = simulation.estimatedGameTimeMs;
      let positionChanges = 0;
      let previousEgoX = engine.screenObjects[0]!.x;
      let previousEgoY = engine.screenObjects[0]!.y;
      const navigation =
        navigationGoal === null
          ? null
          : new NavigationController(engine, navigationGoal, {
              ...(simulation.pendingNavigationDirection === null
                ? {}
                : { pendingDirection: simulation.pendingNavigationDirection }),
              budgets: {
                hostPolls: Math.min(ticks, simulation.cycleBudget - simulation.cycles),
                logicCycles: Math.min(ticks, simulation.cycleBudget - simulation.cycles),
                movementUpdates: ticks,
              },
            });
      let navigationOutcome: NavigationOutcome | null = null;
      for (let cycle = 0; cycle < ticks; cycle++) {
        if (until !== null && untilMet(engine, until)) break;
        if (action === "wait") {
          if (engine.modalKind && !engine.clockModalOpen)
            throw new SimulationStop(
              `steps[${index}]: the ${engine.modalKind} modal pauses animation. Add an enter action before waiting to observe animation. Completed ${cycle} of ${ticks} requested cycles.`,
              "needs_input",
            );
        }
        if (navigation) {
          const decision = navigation.next({
            hostPolls: simulation.cycles,
            logicCycles: simulation.cycles,
          });
          if (decision.direction !== null) simulation.directionInput(decision.direction);
          navigationOutcome = decision.outcome;
          if (navigationOutcome !== null) break;
        }
        simulation.tick();
        observed["completedTicks"] = cycle + 1;
        const currentEgo = engine.screenObjects[0]!;
        if (currentEgo.x !== previousEgoX || currentEgo.y !== previousEgoY) positionChanges++;
        previousEgoX = currentEgo.x;
        previousEgoY = currentEgo.y;
        for (const observation of observations) {
          const object = engine.screenObjects[observation.num]!;
          if (object.cel !== observation.celAfter) observation.celChanges++;
          observation.celAfter = object.cel;
          observation.xAfter = object.x;
          observation.yAfter = object.y;
        }
        if (captureTicks.includes(cycle + 1)) simulation.captureCheckpoint(index, cycle + 1);
      }
      if (navigation) {
        if (navigationOutcome === null) {
          const decision = navigation.next({
            hostPolls: simulation.cycles,
            logicCycles: simulation.cycles,
          });
          if (decision.direction !== null) simulation.directionInput(decision.direction);
          navigationOutcome = decision.outcome;
        }
        observed["navigation"] = navigationOutcome;
        const reached = navigationOutcome?.status === "reached";
        if (walkTarget) observed["walkTo"] = { ...walkTarget, reached };
        if (walkTargetRect) observed["walkPath"] = { target: walkTargetRect, reached };
        if (walkWaypointsList)
          observed["walkWaypoints"] = {
            totalWaypoints: walkWaypointsList.length,
            completedWaypoints: navigation.completedWaypoints,
            reached,
          };
        if (!reached) {
          const point = walkTarget ?? walkWaypointsList?.[navigation.completedWaypoints];
          simulation.navigationFailureTarget =
            walkTargetRect ??
            (point
              ? {
                  x0: point.x,
                  x1: point.x,
                  y0: point.y,
                  y1: point.y,
                }
              : null);
          stepFailure = {
            kind: "navigation",
            id: 0,
            expected: navigationGoal,
            observed: navigationOutcome ?? null,
            stepIndex: index,
          };
          const message = `steps[${index}]: ${String(action)} did not reach its goal: ${navigationOutcome?.status ?? "budget_exhausted"} (${navigationOutcome?.reason ?? "action budget exhausted"}).`;
          if (navigationOutcome?.status === "needs_input")
            throw new SimulationStop(message, "needs_input");
          throw new Error(message);
        }
      }
      if (until !== null && !untilMet(engine, until)) {
        stepFailure = {
          kind: "until",
          id: null,
          expected: until,
          observed: {
            room: engine.vars[0],
            flag: until.flag === null ? null : engine.flags[until.flag.id] !== 0,
            var: until.var === null ? null : engine.vars[until.var.id],
          },
          stepIndex: index,
        };
        throw new Error(
          `steps[${index}]: ${action} did not satisfy ${describeUntil(until)} within ${ticks} cycles.`,
        );
      }
      Object.assign(observed, {
        roomAfter: engine.vars[0],
        xAfter: engine.screenObjects[0]!.x,
        yAfter: engine.screenObjects[0]!.y,
        modal: engine.modalKind,
        egoCompletelyOccluded: engine.flags[1] !== 0,
        estimatedDurationMs:
          estimatedStart === null || simulation.estimatedGameTimeMs === null
            ? null
            : simulation.estimatedGameTimeMs - estimatedStart,
        occlusion: occlusionProbe(engine),
      });
      if (moveDirection !== null) {
        const xBefore = observed["xBefore"] as number;
        const yBefore = observed["yBefore"] as number;
        const xAfter = engine.screenObjects[0]!.x;
        const yAfter = engine.screenObjects[0]!.y;
        const roomChanged = engine.vars[0] !== observed["roomBefore"];
        const finalDirection = engine.screenObjects[0]!.direction;
        const finalDelta = DIRECTION_DELTAS[finalDirection];
        const probe =
          !roomChanged && finalDelta
            ? baselineProbe(
                engine,
                xAfter + finalDelta[0] * engine.screenObjects[0]!.stepSize,
                yAfter + finalDelta[1] * engine.screenObjects[0]!.stepSize,
              )
            : null;
        const firstBlock = probe?.blockingControls[0];
        const distance = Math.max(Math.abs(xAfter - xBefore), Math.abs(yAfter - yBefore));
        const issue = firstBlock
          ? `${positionChanges === 0 ? `No movement in ${ticks} cycles` : `Moved ${distance} pixel${distance === 1 ? "" : "s"}, then stopped`}; the next baseline intersects ${firstBlock.value === 0 ? "barrier" : "conditional barrier"} priority ${firstBlock.value} at x${firstBlock.x0}${firstBlock.x1 === firstBlock.x0 ? "" : `-${firstBlock.x1}`}.`
          : null;
        observed["movement"] = {
          moved: positionChanges > 0 || roomChanged,
          deltaX: xAfter - xBefore,
          deltaY: yAfter - yBefore,
          positionChanges,
          finalDirection,
          blockedAtEnd: firstBlock !== undefined,
          attemptedBaseline: probe
            ? { x0: probe.x0, x1: probe.x1, y: probe.y, values: probe.values }
            : null,
          blockingControls: probe?.blockingControls ?? [],
          issue,
        };
      }
      if (moveDirection !== null) {
        engine.vars[6] = 0;
        engine.screenObjects[0]!.direction = 0;
      }
      if (action === "command" && observed["commandAccepted"] !== true)
        throw new Error(`steps[${index}]: the game did not accept the supplied command.`);
    }
    failingStepIndex = null;
    if (simulation.answers.length)
      throw new Error("Unused answer steps remain: the game never requested those replies.");
    const expected = args["expect"];
    const failures: string[] = [];
    const structuredFailures: PlaytestFailure[] = [];
    const failure = (
      kind: PlaytestFailure["kind"],
      id: number | null,
      expected: unknown,
      observed: unknown,
    ) => {
      structuredFailures.push({ kind, id, expected, observed, stepIndex: null });
    };
    const nextSteps: string[] = [];
    if (expected != null) {
      if (typeof expected !== "object" || Array.isArray(expected))
        throw new Error("expect must be an assertion object.");
      const assertions = expected as Record<string, unknown>;
      if (assertions["room"] != null) {
        const wanted = integer(assertions["room"], "expect.room", 0, 255);
        if (engine.vars[0] !== wanted) {
          const lastMove = simulation.steps[simulation.steps.length - 1]?.["movement"] as
            Record<string, unknown> | undefined;
          if (lastMove?.["blockedAtEnd"] && lastMove["attemptedBaseline"]) {
            const b = lastMove["attemptedBaseline"] as { x0: number; y: number; x1: number };
            simulation.navigationFailureTarget = { x0: b.x0, y0: b.y, x1: b.x1, y1: b.y };
          }
          failure("room", null, wanted, engine.vars[0]);
          failures.push(`Expected room ${wanted}; observed room ${engine.vars[0]}.`);
          nextSteps.push(
            "Use read_room to inspect the exit logic and priority/control plane. For edge exits, check ego boundary variable v2, horizon, footprint and blocking pixels; for portals, check the position condition that should call new.room. Replay the actual movement after repair.",
          );
        }
      }
      if (assertions["carriedItems"] != null) {
        if (!Array.isArray(assertions["carriedItems"]) || assertions["carriedItems"].length > 256)
          throw new Error("expect.carriedItems must be an array of at most 256 item IDs.");
        const inventory = engine.readState().inventory;
        for (const value of assertions["carriedItems"]) {
          const id = integer(value, "expect.carriedItems entry", 0, 255);
          const item = inventory.find((item) => item.num === id);
          if (item?.room !== 255) {
            failure("item", id, 255, item?.room ?? null);
            nextSteps.push(
              `Inspect item ${id} with read_room and its interaction logic: get places it in carried inventory (room 255); has tests possession. Check said words, object location and puzzle preconditions before changing the outcome.`,
            );
            failures.push(
              `Expected item ${id} carried; observed ${item ? `room ${item.room}` : "missing item"}.`,
            );
          }
        }
      }
      if (assertions["flags"] != null) {
        if (!Array.isArray(assertions["flags"]) || assertions["flags"].length > 256)
          throw new Error("expect.flags must be an array of at most 256 assertions.");
        for (const value of assertions["flags"]) {
          if (!value || typeof value !== "object")
            throw new Error("Each flag assertion needs id and boolean value.");
          const id = integer(value.id, "expect.flags id", 0, 255);
          if (typeof value.value !== "boolean")
            throw new Error("expect.flags value must be boolean.");
          const actual = engine.flags[id] !== 0;
          if (actual !== value.value) {
            failure("flag", id, value.value, actual);
            failures.push(`Expected flag ${id}=${value.value}; observed ${actual}.`);
            nextSteps.push(
              `Inspect the set/reset paths for f${id}, their input and inventory preconditions, and whether room-entry code resets it each cycle. Use read_plan to check the binding's purpose and read_command_reference for condition semantics. Replay the triggering action instead of forcing the expected flag.`,
            );
          }
        }
      }
    }
    if (expected != null) {
      const assertions = expected as Record<string, unknown>;
      if (assertions["vars"] != null) {
        if (!Array.isArray(assertions["vars"]) || assertions["vars"].length > 256)
          throw new Error("expect.vars must be an array of at most 256 assertions.");
        for (const value of assertions["vars"]) {
          const variable = validateVarAssertion(value, "expect.vars entry");
          const observed = engine.vars[variable.id]!;
          const holds =
            variable.value !== null
              ? observed === variable.value
              : (variable.min === null || observed >= variable.min) &&
                (variable.max === null || observed <= variable.max);
          if (!holds) {
            failure(
              "var",
              variable.id,
              variable.value ?? { min: variable.min ?? 0, max: variable.max ?? 255 },
              observed,
            );
            failures.push(
              variable.value !== null
                ? `Expected v${variable.id}=${variable.value}; observed ${observed}.`
                : `Expected v${variable.id} in ${variable.min ?? 0}..${variable.max ?? 255}; observed ${observed}.`,
            );
            nextSteps.push(
              `Inspect every assignment to v${variable.id} on the path the steps take; a counter that is reset on room entry or decremented each cycle reads differently from the value the logic stored last.`,
            );
          }
        }
      }
      if (assertions["printed"] != null) {
        if (typeof assertions["printed"] !== "string" || assertions["printed"].length > 200)
          throw new Error("expect.printed must be text of at most 200 characters.");
        // Line breaks and runs of spaces count as one space, as the recorder
        // stores a printed message, so a window laid out with \n still matches.
        const flat = (text: string) => text.replace(/\s+/g, " ");
        const wanted = flat(assertions["printed"]);
        if (!simulation.messages.some((message) => flat(message).includes(wanted))) {
          failure("printed", null, wanted, simulation.messages.slice(-32));
          failures.push(
            `Expected a printed message containing ${JSON.stringify(wanted)}; none did.`,
          );
          nextSteps.push(
            "Compare the printed messages in details.messages with the said() handler or event that should print this text; check the words are registered and the handler's conditions hold on this path.",
          );
        }
      }
      if (assertions["text"] != null) {
        if (typeof assertions["text"] !== "string" || assertions["text"].length > 200)
          throw new Error("expect.text must be text of at most 200 characters.");
        const wanted = assertions["text"];
        const rows = playtestTextRows({
          ...engine.getPresentation(),
          cycle: simulation.cycles,
          picRow: engine.displayBase,
        });
        if (!rows.some((row) => row.split(OCCLUDED_CELL).some((run) => run.includes(wanted)))) {
          failure("text", null, wanted, transcribeText(rows));
          failures.push(`Expected visible text containing ${JSON.stringify(wanted)}; none shown.`);
          nextSteps.push(
            "Compare details.text with the display call that should show it. Actors and picture updates can cover pixels within a text cell, and an open window pauses the room.",
          );
        }
      }
      if (assertions["score"] != null) {
        const wanted = integer(assertions["score"], "expect.score", 0, 255);
        if (engine.vars[3] !== wanted) {
          failure("score", 3, wanted, engine.vars[3]);
          failures.push(`Expected score ${wanted}; observed ${engine.vars[3]}.`);
          nextSteps.push(
            "Inspect every addn/subn to v3 on the path the steps take; the score changes in the logic that awards it, not at the assertion.",
          );
        }
      }
      if (assertions["object"] != null) {
        const spec = validateObjectAssertion(assertions["object"], "expect.object");
        const target = engine.screenObjects[spec.num]!;
        const misses: string[] = [];
        if (spec.active !== null && target.active !== spec.active)
          misses.push(`active=${spec.active}; observed ${target.active}`);
        if (spec.view !== null && target.view !== spec.view)
          misses.push(`view ${spec.view}; observed ${target.view}`);
        if (spec.x0 !== null && target.x < spec.x0)
          misses.push(`x >= ${spec.x0}; observed ${target.x}`);
        if (spec.x1 !== null && target.x > spec.x1)
          misses.push(`x <= ${spec.x1}; observed ${target.x}`);
        if (spec.y0 !== null && target.y < spec.y0)
          misses.push(`y >= ${spec.y0}; observed ${target.y}`);
        if (spec.y1 !== null && target.y > spec.y1)
          misses.push(`y <= ${spec.y1}; observed ${target.y}`);
        if (misses.length) {
          failure("object", spec.num, spec, {
            active: target.active,
            view: target.view,
            x: target.x,
            y: target.y,
          });
          failures.push(`Expected object ${spec.num} ${misses.join(", ")}.`);
          nextSteps.push(
            `Inspect object ${spec.num} with read_room and the logic that draws, positions or moves it; check the view is loaded and the motion reaches the asserted box on this path.`,
          );
        }
      }
      if (assertions["reachable"] != null) {
        const target = assertions["reachable"] as Record<string, unknown>;
        const reachX = integer(target["x"], "expect.reachable.x", 0, 159);
        const reachY = integer(target["y"], "expect.reachable.y", 0, 167);
        const navigation = new NavigationController(
          engine,
          {
            kind: "position",
            target: { x0: reachX, x1: reachX, y0: reachY, y1: reachY },
            planned: true,
          },
          {
            ...(simulation.pendingNavigationDirection === null
              ? {}
              : { pendingDirection: simulation.pendingNavigationDirection }),
            budgets: {
              hostPolls: Math.min(600, simulation.cycleBudget - simulation.cycles),
              logicCycles: Math.min(600, simulation.cycleBudget - simulation.cycles),
            },
          },
        );
        let outcome: NavigationOutcome | null = null;
        while (outcome === null) {
          const decision = navigation.next({
            hostPolls: simulation.cycles,
            logicCycles: simulation.cycles,
          });
          if (decision.direction !== null) simulation.directionInput(decision.direction);
          outcome = decision.outcome;
          if (outcome === null) simulation.tick();
        }
        const reached = outcome.status === "reached";
        if (!reached) {
          simulation.navigationFailureTarget = {
            x0: reachX,
            y0: reachY,
            x1: reachX,
            y1: reachY,
          };
          const walker = engine.screenObjects[0]!;
          failure(
            "reachable",
            0,
            { x: reachX, y: reachY },
            { x: walker.x, y: walker.y, status: outcome.status },
          );
          failures.push(
            `Expected (${reachX},${reachY}) reachable on foot; ego stopped at (${walker.x},${walker.y}).`,
          );
          nextSteps.push(
            "Walk the route in the composed frame: read the priority and control lines between ego and the target with read_room and check the walkTo observation for where progress stopped.",
          );
        }
      }
    }
    if (failures.length)
      return simulation.result(false, "failed", failures.join(" "), {
        ...spawn,
        nextSteps,
        failures: structuredFailures,
        failingStepIndex: null,
      });
    const warnings = roomWarnings(simulation.engine, state);
    return simulation.result(
      true,
      steps.length || recording ? "passed" : "not_requested",
      undefined,
      warnings.length ? { ...spawn, warnings } : spawn,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = error instanceof SimulationStop ? error.status : "failed";
    // A growing world builds a planned room when the player first arrives, so
    // reaching its exit proves the exit works; only an unplanned room is a gap.
    const reached = simulation?.missingRooms.at(-1);
    if (
      simulation &&
      status === "needs_authoring" &&
      reached !== undefined &&
      Object.hasOwn(state.authoring.world.rooms, String(reached))
    )
      return simulation.result(true, "reached_planned_room", undefined, {
        plannedRoom: reached,
        pendingAnswers: simulation.answers.length,
      });
    const details = {
      failures: [
        stepFailure ??
          ({
            kind: failingStepIndex === null ? "simulation" : "step",
            id: null,
            expected: null,
            observed: message,
            stepIndex: failingStepIndex,
          } satisfies PlaytestFailure),
      ],
      failingStepIndex,
    };
    return simulation
      ? simulation.result(false, status, message, details)
      : { success: false, error: message, details };
  }
}

/**
 * What makes a room play unlike an AGI room even though it runs: a zero
 * horizon lets ego walk up into the sky, and a one-cel view slides ego
 * instead of walking it. Reported, not failed: a cutscene may want either.
 */
function roomWarnings(engine: Engine, state: AgentSessionState): string[] {
  const ego = engine.screenObjects[0];
  if (!ego?.active) return [];
  const warnings: string[] = [];
  if (engine.horizon === 0)
    warnings.push(
      "The horizon is 0, so ego can walk to the top of the picture, sky included. AGI's default is 36; set.horizon to the line where the ground ends.",
    );
  try {
    const payload = state.container.getResource("view", ego.view);
    const loops = payload ? parseView(payload, state.profile).loops : [];
    if (loops.length && loops.every((loop) => loop.cels.length <= 1))
      warnings.push(
        `Ego's view ${ego.view} has one cel per loop, so ego slides instead of walking; give each direction a walk cycle of two or more cels.`,
      );
  } catch {
    // A view the engine could draw but this parse rejects is reported elsewhere.
  }
  return warnings;
}

function textVisible(engine: Engine): boolean {
  return engine.textCells.some((byte, index) => index % 2 === 0 && byte > 32);
}

/**
 * Execute the actual boot driver; resource names alone cannot establish a playable start.
 *
 * Only real defects fail: a missing resource, a black screen, or an ego that spawns
 * in unwalkable space. Messages and key waits are dismissed the way a player would.
 * An opening that has not enabled the parser or animated ego within the budget still
 * passes, with warnings in the result, so title cards, intros and ego-less scenes are
 * reported to the model rather than blocked.
 */
export function validateGenesis(state: AgentSessionState): AgentToolResult {
  let simulation: Simulation | undefined;
  try {
    const files = state.getFiles();
    if (!state.container.getResource("logic", 0) || !files.has("WORDS.TOK"))
      throw new Error(
        "Cannot finish genesis: missing required initial resources: boot logic 0 or WORDS.TOK.",
      );
    simulation = new Simulation(state, MAX_SCENARIO_CYCLES, 50000, { pressKeys: true });
    const engine = simulation.engine;
    const warnings: string[] = [];
    let dismissed = 0;
    let budget = GENESIS_CYCLES;
    let seen = false;
    for (let i = 0; i < budget; i++) {
      simulation.tick();
      const current = engine.readState();
      seen ||= current.pictureShown || textVisible(engine);
      if (current.pictureShown && current.inputEnabled) {
        if (engine.screenObjects[0]!.active) {
          const issues = footprint(engine, current.egoX, current.egoY);
          if (issues.length)
            throw new Error(
              `Booted room ${current.room} has an invalid ego spawn: ${issues.join(" ")}`,
            );
          warnings.push(...roomWarnings(engine, state));
        } else {
          warnings.push(
            `Room ${current.room} accepts input without an active ego (object 0), so players can type but not walk. That suits a text or cutscene opening; otherwise animate.obj, position and draw object 0 before accept.input().`,
          );
        }
        return simulation.result(true, "passed", undefined, {
          genesisValidated: true,
          acknowledgements: dismissed + simulation.keyPresses,
          ...(warnings.length ? { warnings } : {}),
        });
      }
      if (engine.modalKind) {
        engine.ackPrint();
        dismissed += 1;
        budget = Math.min(MAX_SCENARIO_CYCLES, budget + GENESIS_CYCLES_PER_ACK);
      }
    }
    if (!seen)
      throw new Error(
        `Boot showed nothing within ${budget} cycles: no picture and no text. Draw the first room (load.pic, draw.pic, show.pic) or display text before waiting.`,
      );
    const final = engine.readState();
    warnings.push(
      final.pictureShown
        ? `The parser was not enabled within ${budget} cycles: the opening shows a picture but never calls accept.input(). Fine for a title card or intro that advances on a key; otherwise players cannot act.`
        : final.inputEnabled
          ? `No picture was shown within ${budget} cycles although the parser is on. Fine for a text adventure; otherwise draw the first room with load.pic, draw.pic and show.pic.`
          : `Only text was shown within ${budget} cycles: no picture, and the parser is off. Fine for a text intro; otherwise draw the first room and call accept.input().`,
    );
    return simulation.result(true, "passed", undefined, {
      genesisValidated: true,
      acknowledgements: dismissed + simulation.keyPresses,
      warnings,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = error instanceof SimulationStop ? error.status : "failed";
    return simulation
      ? simulation.result(false, status, message)
      : { success: false, error: message };
  }
}
