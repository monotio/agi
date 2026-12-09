import { SOUND_LOOKAHEAD_SECONDS, type SoundTick, type SoundTiming } from "./soundTiming.ts";
/**
 * Web Audio presentation of the engine's sound command stream.
 * Resource timing, channel selection, envelopes and completion belong to the
 * profile-aware core scheduler. Analogue speaker response is approximate.
 */
import {
  AMIGA_2082_NOISE_BYTES,
  AMIGA_2082_TONE_SAMPLE,
  AMIGA_TONE_SAMPLE,
  PSG_BASE_FREQ,
  amigaNoisePcm,
  type IigsOutput,
  type SoundOutput,
} from "../../../src/sound/sound.ts";
import {
  PaulaClock,
  PAULA_CLOCKS,
  type AmigaRegion,
  PAULA_MIN_PERIOD,
  PAULA_HOLD_FRAMES,
  PAULA_LED_FILTER,
  paulaRcCoefficients,
  paulaCouplingCoefficients,
} from "./paula.ts";
import { IigsSynth, iigsSources, type IigsSources } from "./iigsSynth.ts";
import {
  PsgNoise,
  PsgNoiseClock,
  type NoiseChange,
  type PsgChip,
} from "../../../src/sound/psgNoise.ts";
import {
  createAudioContextMachineState,
  isAudioLocked,
  isAudioPaused,
  isAudioSessionEligible,
  normalizeAudioContextState,
  shouldSilenceMasterGain,
  stepAudioContextMachine,
  type AudioContextMachineEffect,
  type AudioContextMachineEvent,
  type AudioContextMachineState,
  type ObservedAudioContextState,
} from "./audioContextMachine.ts";
import type { PrewarmedAudioContext } from "./audioGesture.ts";
import { pageAudioSession, type AudioSessionCoordinator } from "./audioSession.ts";

/** Timer hooks for scheduled tail release; tests inject a controlled clock. */
export interface AudioTimer {
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const DEFAULT_AUDIO_TIMER: AudioTimer = {
  setTimeout: (cb, ms) => {
    const handle = globalThis.setTimeout(cb, ms);
    if (typeof handle === "object" && handle !== null && "unref" in handle)
      (handle as { unref: () => void }).unref();
    return handle;
  },
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Consecutive wakes with zero running-clock progress before releasing a stalled tail. */
const MAX_STALLED_TAIL_WAKES = 2;

let audioInstanceSerial = 0;

interface ParsedStreamGeneration {
  readonly namespace: string;
  readonly generation: number;
}

interface ParsedNamespaceEpoch {
  readonly prefix: string;
  readonly epoch: number;
}

function parseStreamGeneration(stream: string): ParsedStreamGeneration | null {
  const sep = stream.lastIndexOf(":");
  if (sep <= 0 || sep === stream.length - 1) return null;
  const suffix = stream.slice(sep + 1);
  if (!/^\d+$/.test(suffix)) return null;
  const generation = Number(suffix);
  if (!Number.isSafeInteger(generation)) return null;
  return { namespace: stream.slice(0, sep), generation };
}

function parseNamespaceEpoch(namespace: string): ParsedNamespaceEpoch | null {
  const sep = namespace.lastIndexOf("-");
  if (sep <= 0 || sep === namespace.length - 1) return null;
  const suffix = namespace.slice(sep + 1);
  if (!/^\d+$/.test(suffix)) return null;
  const epoch = Number(suffix);
  if (!Number.isSafeInteger(epoch)) return null;
  return { prefix: namespace.slice(0, sep), epoch };
}

function createDefaultBrowserAudioContext(): AudioContext | null {
  const scope = globalThis as typeof globalThis & {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  const AudioCtx = scope.AudioContext ?? scope.webkitAudioContext;
  if (typeof AudioCtx !== "function") return null;
  try {
    return new AudioCtx();
  } catch {
    return null;
  }
}

/**
 * The player's PC sound-chip preference, which is also the `soundDevice`
 * operand. Amiga and IIgs editions render by event kind whatever the
 * preference; see `soundFamily` in useAudioController.ts.
 */
export type AudioMode = "tandy" | "pc-speaker";

/** Keep the DAC level flat through each shift interval during resampling. */
const PSG_HOLD_FRAMES = 32;

const EMPTY_IIGS_BANK: IigsSources["bank"] = {
  programs: [],
  defaultInstrument: {
    envelope: Array.from({ length: 8 }, () => ({ breakpoint: 0, increment: 0 })),
    releaseSegment: 0,
    priorityIncrement: 0,
    pitchBendRange: 0,
    vibratoDepth: 0,
    vibratoSpeed: 0,
    a: [],
    b: [],
  },
};

export class AgiAudio {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private mode: AudioMode = "tandy";
  private volume: number = 0.5;
  private machine: AudioContextMachineState;
  private readonly audioSession: AudioSessionCoordinator;
  private readonly sessionOwner: string;
  private readonly timer: AudioTimer;
  private playing = false;
  private hadAudibleRender = false;
  private scheduledUntil = 0;
  private tailReleaseTimer: unknown = null;
  private tailLastTime = -1;
  private tailStalledWakes = 0;
  private family: SoundOutput["kind"] | "paula-2.082" | null = null;
  private channelGains: GainNode[] = [];
  private oscillators: OscillatorNode[] = [];
  private noiseClock: PsgNoiseClock | null = null;
  private noiseSource: AudioBufferSourceNode | null = null;
  private noiseChip: PsgChip = "ncr8496";
  private readonly noiseBuffers: Partial<
    Record<PsgChip, Partial<Record<"white" | "periodic", { buffer: AudioBuffer; loop: number }>>>
  > = {};
  private readonly divisors = [0, 0, 0];
  private latchedRegister = 0;
  private paulaSources: AudioBufferSourceNode[] = [];
  private paulaBuffers: AudioBuffer[] = [];
  private paulaPendingStops: (AudioBufferSourceNode | undefined)[] = [];
  private paulaClocks: PaulaClock[] = [];
  private amigaRegion: AmigaRegion = "ntsc";
  private readonly dormantPaula = new WeakSet<object>();
  private paulaPeriods: (number | null)[] = [];
  /** The game's DOC RAM and instrument bank, when its files carry them. */
  private iigsSources: IigsSources | null = null;
  private iigsSynth: IigsSynth | null = null;
  private iigsVolume: GainNode | null = null;
  /** Fallback voices without the bank: one triangle per sounding note. */
  private iigsFallback = new Map<
    number,
    { osc: OscillatorNode; gain: GainNode; channel: number }
  >();
  /** Active IIgs voices (voice -> { channel, volume }) for audible session gating. */
  private readonly iigsActiveVoices = new Map<number, { channel: number; volume: number }>();
  private iigsSystemVolumeLevel = 15;
  private readonly contextFactory: (() => AudioContext | null) | undefined;
  private readonly onSoundLockChange: ((locked: boolean) => void) | undefined;
  private reportedLock: boolean;
  private activeNodes: { stop?: (when?: number) => void; disconnect: () => void }[] = [];
  /**
   * The most recent gain an event programmed per rendered lane; kept even
   * while a lane gate silences it so ungating restores that exact value.
   */
  private laneProgrammed: number[] = [];
  /**
   * Per-lane presentation gates; absent or true means audible. They survive
   * stop() like mute and volume: they are presentation preference, never
   * event state.
   */
  private laneAudible: (boolean | undefined)[] = [];
  private stateListener: (() => void) | null = null;
  private timing: {
    stream: string;
    tick: number;
    at: number;
    anchorTick: number;
    anchorTime: number;
  } | null = null;
  /** Authoritative host namespace for monotonic `${namespace}:${generation}` streams. */
  private activeStreamNamespace: string | null = null;
  /** Highest retired generation in `activeStreamNamespace` (-1 before any retirement). */
  private retiredStreamGeneration = -1;
  /** True initially and after stop() so a replacement host namespace can be adopted. */
  private acceptingNewNamespace = true;
  /** Explicitly bound host namespace; while set, no other namespace may claim the renderer. */
  private boundStreamNamespace: string | null = null;
  /** Previous host namespace fenced out on opaque namespace handoffs. */
  private lastRetiredNamespace: string | null = null;
  /** Monotonic host-epoch watermark for `${prefix}-${epoch}` namespaces. */
  private activeEpochPrefix: string | null = null;
  private activeHostEpoch = -1;
  private minNextHostEpoch = 0;
  /** Most recently retired un-namespaced stream identifier (standalone/test callers). */
  private lastRetiredOpaqueStream: string | null = null;
  private readonly retiredGraphs = new Set<typeof this.activeNodes>();
  private readonly sourceStops = new WeakMap<object, number>();

  constructor(options?: {
    mode?: AudioMode;
    amigaRegion?: AmigaRegion;
    volume?: number;
    muted?: boolean;
    paused?: boolean;
    contextFactory?: () => AudioContext | null;
    prewarmed?: PrewarmedAudioContext | null;
    audioSession?: AudioSessionCoordinator;
    timer?: AudioTimer;
    /** Called whenever observable isLocked changes. */
    onSoundLockChange?: (locked: boolean) => void;
  }) {
    this.contextFactory = options?.contextFactory;
    this.audioSession = options?.audioSession ?? pageAudioSession;
    this.sessionOwner = `agi-audio-${++audioInstanceSerial}`;
    this.timer = options?.timer ?? DEFAULT_AUDIO_TIMER;
    this.onSoundLockChange = options?.onSoundLockChange;
    this.amigaRegion = options?.amigaRegion ?? "ntsc";
    if (options?.mode) this.mode = options.mode;
    if (options?.volume !== undefined) this.volume = Math.max(0, Math.min(1, options.volume));
    this.machine = createAudioContextMachineState({
      muted: options?.muted ?? false,
      pausedAmbient: options?.paused ?? false,
    });
    this.reportedLock = isAudioLocked(this.machine);
    if (options?.prewarmed && options.prewarmed.context.state !== "closed") {
      this.attachContext(options.prewarmed.context, options.prewarmed.pendingResume, false);
    }
  }

  /** Change the colour clock on active voices, keeping DMA and game state. */
  setAmigaRegion(region: AmigaRegion): void {
    if (region === this.amigaRegion) return;
    this.amigaRegion = region;
    const ctx = this.ctx;
    if (!ctx) return;
    for (const [channel, clock] of this.paulaClocks.entries()) {
      clock.setRegion(region, ctx.currentTime);
      const period = this.paulaPeriods[channel];
      if (period === null || period === undefined) continue;
      const effectivePeriod = period === 0 ? 65536 : Math.max(PAULA_MIN_PERIOD, period);
      this.paulaSources[channel]!.playbackRate.setValueAtTime(
        ((PAULA_CLOCKS[region] / effectivePeriod) * PAULA_HOLD_FRAMES) / ctx.sampleRate,
        ctx.currentTime,
      );
    }
  }

  get isMuted(): boolean {
    return this.machine.muted;
  }

  get currentVolume(): number {
    return this.volume;
  }

  get currentMode(): AudioMode {
    return this.mode;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  /** Any pause channel held: the ambient flag or a named owner. */
  get isPaused(): boolean {
    return isAudioPaused(this.machine);
  }

  /** True when audio is requested and blocked ("suspended" or "interrupted") while unmuted and unpaused. */
  get isLocked(): boolean {
    this.syncObservedContextState();
    return isAudioLocked(this.machine);
  }

  /** Last observed AudioContext state, or "uninitialized" / "closed". */
  get contextState(): ObservedAudioContextState {
    this.syncObservedContextState();
    return this.machine.contextState;
  }

  /** True after close(): no output, context or pause request is served again. */
  get closed(): boolean {
    return this.machine.closed;
  }

  /**
   * A presentation gate on one rendered lane (0..3). The event stream still
   * programs every register while gated — tone-2 divisors keep driving the
   * noise rate, attenuation commands keep landing in laneProgrammed — so an
   * ungated lane resumes at the profile's current volume instead of a stale
   * or fabricated one. Only the rendered gain is touched.
   */
  setLaneAudible(lane: number, audible: boolean): void {
    if (!Number.isInteger(lane) || lane < 0 || lane > 3) return;
    this.laneAudible[lane] = audible;
    const gain = this.channelGains[lane];
    if (gain && this.ctx)
      gain.gain.setValueAtTime(
        audible ? (this.laneProgrammed[lane] ?? 0) : 0,
        this.ctx.currentTime,
      );
    if (this.playing && this.family !== null && this.family !== "iigs") {
      if (this.hasAudibleLane()) {
        this.hadAudibleRender = true;
        this.markOutputActive(this.ctx?.currentTime ?? 0);
      } else {
        this.clearTailReleaseTimer();
        this.dispatch({ type: "setOutputActive", active: false });
      }
    }
  }

  /** One lane's rendered gain: the event's value, or 0 while the lane is gated. */
  private setLaneGain(lane: number, value: number, at: number): void {
    this.laneProgrammed[lane] = value;
    const gain = this.channelGains[lane];
    if (gain) gain.gain.setValueAtTime(this.laneAudible[lane] === false ? 0 : value, at);
  }

  setMode(mode: AudioMode): void {
    this.mode = mode;
    if (this.isPlaying) {
      this.stop();
    }
  }

  setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(1, vol));
    this.applyMasterGain();
    this.syncAudioSession();
  }

  setMuted(mute: boolean): void {
    this.dispatch({ type: "setMuted", muted: mute });
  }

  toggleMute(): boolean {
    this.setMuted(!this.isMuted);
    return this.isMuted;
  }

  /**
   * Synchronously attempt to create/unlock the AudioContext inside a trusted
   * user gesture. A pause owner outranks the unlock; never throws or awaits.
   */
  unlockFromGesture(): void {
    if (this.machine.closed || this.machine.muted) return;
    this.syncObservedContextState();
    if (isAudioPaused(this.machine)) return;
    if (!this.ctx) {
      this.initContext(true);
      return;
    }
    this.dispatch({ type: "requestUnlock", trustedGesture: true });
  }

  /**
   * Resumes AudioContext on user gesture to comply with browser autoplay policies.
   * Non-blocking: initiates unlock synchronously and resolves immediately so
   * callers never deadlock on a pending, rejected, or unavailable AudioContext.
   */
  async resume(): Promise<void> {
    this.unlockFromGesture();
  }

  private initContext(fromGesture = false): AudioContext | null {
    if (this.machine.closed) return null;
    if (this.ctx) return this.ctx;
    let created: AudioContext | null;
    try {
      created = this.contextFactory ? this.contextFactory() : createDefaultBrowserAudioContext();
    } catch {
      created = null;
    }
    if (!created) return null;
    this.attachContext(created, null, fromGesture);
    return this.ctx;
  }

  private attachContext(
    ctx: AudioContext,
    pendingResume: Promise<boolean> | null,
    fromGesture: boolean,
  ): void {
    this.ctx = ctx;
    this.masterGain = ctx.createGain();
    this.masterGain.connect(ctx.destination);
    // The context can reach "running" or "interrupted" on its own — WebKit
    // auto-resumes a context created suspended or ends an OS interruption — so
    // state transitions flow back into the state machine on every statechange.
    if (typeof ctx.addEventListener === "function") {
      this.stateListener = () => this.onContextStateChange(ctx);
      ctx.addEventListener("statechange", this.stateListener);
    }
    const observed = normalizeAudioContextState(ctx.state);
    const adoptPending =
      pendingResume !== null && (observed === "suspended" || observed === "interrupted");
    this.dispatch({
      type: "contextAttached",
      contextState: observed,
      pendingGestureResume: adoptPending,
      fromGesture,
    });
    if (adoptPending && this.machine.pending === "resuming") {
      const opId = this.machine.pendingId;
      void pendingResume.then((ok) => this.onOperationSettled(ctx, opId, ok));
    }
  }

  /**
   * The ambient pause channel (the local overlay/walkthrough holds). A named
   * owner set through setPauseOwner keeps the freeze after this releases.
   */
  setPaused(paused: boolean): void {
    this.syncObservedContextState();
    const wasPaused = isAudioPaused(this.machine);
    this.dispatch({ type: "setPaused", paused });
    this.reconcileTailTimerAfterPauseChange(wasPaused);
  }

  /**
   * An identified pause owner: the worker's authoring suspension holds
   * "worker"; the debugger's run-identified control is the next one. The
   * context stays frozen until every owner and the ambient channel release.
   */
  setPauseOwner(owner: string, paused: boolean): void {
    this.syncObservedContextState();
    const wasPaused = isAudioPaused(this.machine);
    this.dispatch({ type: "setPauseOwner", owner, paused });
    this.reconcileTailTimerAfterPauseChange(wasPaused);
  }

  private reconcileTailTimerAfterPauseChange(wasPaused: boolean): void {
    const nowPaused = isAudioPaused(this.machine);
    if (!wasPaused && nowPaused) {
      this.clearTailReleaseTimer();
    } else if (wasPaused && !nowPaused && !this.playing && this.machine.outputActive) {
      this.scheduleTailRelease();
    }
  }

  private applyMasterGain(silent = shouldSilenceMasterGain(this.machine)): void {
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setValueAtTime(silent ? 0 : this.volume, this.ctx.currentTime);
    }
  }

  private isOfflineContext(): boolean {
    return typeof OfflineAudioContext !== "undefined" && this.ctx instanceof OfflineAudioContext;
  }

  private syncObservedContextState(): void {
    const ctx = this.ctx;
    if (!ctx || this.machine.closed) return;
    const live = normalizeAudioContextState(ctx.state);
    if (live !== this.machine.contextState) {
      this.dispatch({ type: "stateChanged", contextState: live });
    }
  }

  private onContextStateChange(ctx: AudioContext): void {
    if (this.ctx !== ctx) return;
    this.dispatch({
      type: "stateChanged",
      contextState: normalizeAudioContextState(ctx.state),
    });
  }

  private onOperationSettled(ctx: AudioContext, opId: number, ok: boolean): void {
    if (this.ctx !== ctx) return;
    this.dispatch({
      type: "operationSettled",
      opId,
      ok,
      contextState: normalizeAudioContextState(ctx.state),
    });
  }

  private dispatch(event: AudioContextMachineEvent): void {
    const previousContextState = this.machine.contextState;
    const step = stepAudioContextMachine(this.machine, event);
    this.machine = step.state;
    for (const effect of step.effects) this.applyEffect(effect);
    this.reconcileTailTimerAfterContextChange(previousContextState);
    this.reportSoundLock();
  }

  private reportSoundLock(): void {
    const locked = isAudioLocked(this.machine);
    if (locked === this.reportedLock) return;
    this.reportedLock = locked;
    this.onSoundLockChange?.(locked);
  }

  private reconcileTailTimerAfterContextChange(previous: ObservedAudioContextState): void {
    const current = this.machine.contextState;
    if (previous === current) return;
    if (current !== "running") {
      this.clearTailReleaseTimer();
    } else if (!this.playing && this.machine.outputActive && !isAudioPaused(this.machine)) {
      this.scheduleTailRelease();
    }
  }

  private syncAudioSession(eligible = isAudioSessionEligible(this.machine)): void {
    const audible = eligible && this.volume > 0;
    if (this.isOfflineContext()) {
      if (!audible) this.audioSession.release(this.sessionOwner);
      return;
    }
    if (audible) this.audioSession.acquire(this.sessionOwner);
    else this.audioSession.release(this.sessionOwner);
  }

  private applyEffect(effect: AudioContextMachineEffect): void {
    if (effect.type === "syncGain") {
      this.applyMasterGain(effect.silent);
      return;
    }
    if (effect.type === "syncAudioSession") {
      this.syncAudioSession(effect.eligible);
      return;
    }
    const ctx = this.ctx;
    if (!ctx) return;
    if (effect.type === "suspend") {
      if (typeof ctx.suspend !== "function") {
        this.onOperationSettled(ctx, effect.opId, false);
        return;
      }
      let outcome: Promise<void>;
      try {
        outcome = Promise.resolve(ctx.suspend());
      } catch (error) {
        outcome = Promise.reject(error);
      }
      void outcome.then(
        () => this.onOperationSettled(ctx, effect.opId, true),
        () => this.onOperationSettled(ctx, effect.opId, false),
      );
      return;
    }
    if (typeof ctx.resume !== "function") {
      this.onOperationSettled(ctx, effect.opId, false);
      return;
    }
    let outcome: Promise<void>;
    try {
      outcome = Promise.resolve(ctx.resume());
    } catch (error) {
      outcome = Promise.reject(error);
    }
    void outcome.then(
      () => this.onOperationSettled(ctx, effect.opId, true),
      () => this.onOperationSettled(ctx, effect.opId, false),
    );
  }

  private clearTailReleaseTimer(): void {
    if (this.tailReleaseTimer !== null) {
      this.timer.clearTimeout(this.tailReleaseTimer);
      this.tailReleaseTimer = null;
    }
    this.tailLastTime = -1;
    this.tailStalledWakes = 0;
  }

  private markOutputActive(at: number): void {
    this.clearTailReleaseTimer();
    if (at > this.scheduledUntil) this.scheduledUntil = at;
    this.dispatch({ type: "setOutputActive", active: true });
  }

  private scheduleTailRelease(stalledWakes = 0): void {
    this.clearTailReleaseTimer();
    if (this.machine.closed || isAudioPaused(this.machine)) return;
    const ctx = this.ctx;
    const now = ctx?.currentTime ?? 0;
    const remaining = ctx ? this.scheduledUntil - now : 0;
    if (remaining <= 0) {
      this.scheduledUntil = 0;
      this.hadAudibleRender = false;
      this.dispatch({ type: "setOutputActive", active: false });
      return;
    }
    if (this.machine.contextState !== "running") return;
    this.tailLastTime = now;
    this.tailStalledWakes = stalledWakes;
    const delayMs = Math.max(1, Math.ceil(remaining * 1000));
    this.tailReleaseTimer = this.timer.setTimeout(() => this.onTailReleaseTimer(), delayMs);
  }

  private onTailReleaseTimer(): void {
    const previousTime = this.tailLastTime;
    const stalledWakes = this.tailStalledWakes;
    this.tailReleaseTimer = null;
    this.tailLastTime = -1;
    this.tailStalledWakes = 0;
    if (this.machine.closed || this.playing || isAudioPaused(this.machine)) return;
    this.syncObservedContextState();
    const ctx = this.ctx;
    if (!ctx || this.machine.contextState === "closed") {
      this.scheduledUntil = 0;
      this.hadAudibleRender = false;
      this.dispatch({ type: "setOutputActive", active: false });
      return;
    }
    const now = ctx.currentTime;
    if (now < this.scheduledUntil) {
      // Preserve an unplayed scheduled tail while interrupted or suspended, and
      // reschedule whenever the wall clock ran ahead of a running audio clock.
      if (this.machine.contextState !== "running") return;
      if (now > previousTime) {
        this.scheduleTailRelease(0);
        return;
      }
      if (stalledWakes < MAX_STALLED_TAIL_WAKES) {
        this.scheduleTailRelease(stalledWakes + 1);
        return;
      }
    }
    this.scheduledUntil = 0;
    this.hadAudibleRender = false;
    this.dispatch({ type: "setOutputActive", active: false });
  }

  private hasAudibleLane(): boolean {
    const count = this.family === "speaker" ? 1 : 4;
    for (let lane = 0; lane < count; lane++) {
      if (this.laneAudible[lane] !== false && (this.laneProgrammed[lane] ?? 0) > 0) return true;
    }
    return false;
  }

  private hasAudibleIigsVoice(): boolean {
    if (this.iigsSystemVolumeLevel <= 0) return false;
    for (const voice of this.iigsActiveVoices.values()) {
      if (voice.volume > 0) return true;
    }
    return false;
  }

  private hasAudibleOutput(event: SoundOutput): boolean {
    if (event.kind === "iigs") return this.hasAudibleIigsVoice();
    return this.hasAudibleLane();
  }

  private recordRenderedAudibility(event: SoundOutput, at: number): void {
    if (this.hasAudibleOutput(event)) {
      this.hadAudibleRender = true;
      this.markOutputActive(at);
      return;
    }
    if (!this.hadAudibleRender) return;
    const now = this.ctx?.currentTime ?? 0;
    if (at > this.scheduledUntil) this.scheduledUntil = at;
    if (this.scheduledUntil <= now) {
      this.scheduledUntil = 0;
      this.hadAudibleRender = false;
      this.clearTailReleaseTimer();
      this.dispatch({ type: "setOutputActive", active: false });
    }
  }

  /** Explicitly bind the renderer to one authoritative host stream namespace. */
  bindStreamNamespace(namespace: string): void {
    this.stop();
    this.boundStreamNamespace = namespace;
    this.activeStreamNamespace = namespace;
    this.retiredStreamGeneration = -1;
    this.acceptingNewNamespace = false;
    this.lastRetiredNamespace = null;
  }

  private isStreamRetired(stream: string): boolean {
    const parsed = parseStreamGeneration(stream);
    if (parsed === null) {
      if (this.boundStreamNamespace !== null) return true;
      return stream === this.lastRetiredOpaqueStream;
    }
    if (this.boundStreamNamespace !== null) {
      if (parsed.namespace !== this.boundStreamNamespace) return true;
      return parsed.generation <= this.retiredStreamGeneration;
    }
    if (this.activeStreamNamespace === null) return false;
    if (parsed.namespace === this.activeStreamNamespace)
      return parsed.generation <= this.retiredStreamGeneration;
    if (!this.acceptingNewNamespace) return true;
    if (parsed.namespace === this.lastRetiredNamespace) return true;
    const nsEpoch = parseNamespaceEpoch(parsed.namespace);
    if (
      nsEpoch !== null &&
      nsEpoch.prefix === this.activeEpochPrefix &&
      nsEpoch.epoch < this.minNextHostEpoch
    )
      return true;
    return false;
  }

  private acceptStream(stream: string): void {
    const parsed = parseStreamGeneration(stream);
    if (parsed === null) return;
    if (this.activeStreamNamespace !== parsed.namespace) {
      if (this.activeStreamNamespace !== null)
        this.lastRetiredNamespace = this.activeStreamNamespace;
      this.activeStreamNamespace = parsed.namespace;
      this.retiredStreamGeneration = parsed.generation - 1;
      const nsEpoch = parseNamespaceEpoch(parsed.namespace);
      if (nsEpoch !== null) {
        if (this.activeEpochPrefix === nsEpoch.prefix) {
          if (nsEpoch.epoch > this.activeHostEpoch) this.activeHostEpoch = nsEpoch.epoch;
        } else {
          this.activeEpochPrefix = nsEpoch.prefix;
          this.activeHostEpoch = nsEpoch.epoch;
          this.minNextHostEpoch = nsEpoch.epoch;
        }
      } else {
        this.activeEpochPrefix = null;
        this.activeHostEpoch = -1;
        this.minNextHostEpoch = 0;
      }
    } else if (parsed.generation - 1 > this.retiredStreamGeneration) {
      this.retiredStreamGeneration = parsed.generation - 1;
    }
    this.acceptingNewNamespace = false;
  }

  private retireStream(stream: string): void {
    const parsed = parseStreamGeneration(stream);
    if (parsed === null) {
      this.lastRetiredOpaqueStream = stream;
      return;
    }
    if (
      this.activeStreamNamespace === parsed.namespace &&
      parsed.generation > this.retiredStreamGeneration
    ) {
      this.retiredStreamGeneration = parsed.generation;
    }
  }

  /** Apply a whole heartbeat at one context time, including natural completion. */
  outputTick(packet: SoundTick): void {
    if (this.machine.closed || this.isStreamRetired(packet.stream)) return;
    if (packet.amigaRegion !== undefined) this.setAmigaRegion(packet.amigaRegion);
    const at = this.tickTime(packet);
    if (at === null) return;
    for (const event of packet.outputs) this.render(event, at);
    if (packet.complete) {
      this.retireStream(packet.stream);
      this.timing = null;
      if (this.hadAudibleRender && at > this.scheduledUntil) this.scheduledUntil = at;
      // The chip's DAC and analogue capacitors survive a SOUND terminator.
      if (this.family !== "paula" && this.family !== "paula-2.082" && this.family !== "psg")
        this.releaseGraph(at);
      else this.playing = false;
      this.scheduleTailRelease();
    }
  }

  /** Immediate register writes, or explicitly identified logical ticks. */
  output(event: SoundOutput, timing?: SoundTiming): void {
    if (this.machine.closed) return;
    const at = timing ? this.tickTime(timing) : (this.initContext()?.currentTime ?? null);
    if (at !== null) this.render(event, at);
  }

  private tickTime(position: SoundTiming): number | null {
    if (
      !Number.isSafeInteger(position.tick) ||
      position.tick < 0 ||
      this.isStreamRetired(position.stream)
    )
      return null;
    const ctx = this.initContext();
    if (!ctx) return null;
    if (this.timing?.stream !== position.stream) {
      if (this.timing) {
        this.retireStream(this.timing.stream);
        this.releaseGraph(ctx.currentTime);
      }
      this.acceptStream(position.stream);
      this.timing = {
        stream: position.stream,
        tick: position.tick,
        at: ctx.currentTime + SOUND_LOOKAHEAD_SECONDS,
        anchorTick: position.tick,
        anchorTime: ctx.currentTime + SOUND_LOOKAHEAD_SECONDS,
      };
    }
    const clock = this.timing;
    if (position.tick < clock.tick) return null;
    if (position.tick === clock.tick) return clock.at;
    let at = clock.anchorTime + (position.tick - clock.anchorTick) / (position.hz ?? 60);
    // A late batch gets one new anchor, then keeps its real tick distances.
    // Same-tick writes reuse clock.at even if delivery crosses a render quantum.
    if (at < ctx.currentTime) {
      clock.anchorTick = position.tick;
      clock.anchorTime = ctx.currentTime + SOUND_LOOKAHEAD_SECONDS;
      at = clock.anchorTime;
    }
    clock.tick = position.tick;
    clock.at = at;
    return at;
  }

  private render(event: SoundOutput, at: number): void {
    if (this.machine.closed) return;
    // The two Amiga drivers loop different buffers; a source's buffer
    // cannot be reassigned, so a driver change rebuilds the voices.
    const family = event.kind === "paula" && event.driver === "2.082" ? "paula-2.082" : event.kind;
    if (this.family !== family) {
      if (this.family !== null) this.releaseGraph(at);
      this.family = family;
    }
    const ctx = this.initContext();
    if (!ctx) return;
    this.syncObservedContextState();
    // A held pause keeps a fresh or suspended context frozen; without one
    // this attempts non-gesture unlock once without spamming rejections.
    this.dispatch({ type: "requestUnlock", trustedGesture: false });
    this.playing = true;
    this.applySoundEvent(ctx, event, at);
    this.recordRenderedAudibility(event, at);
  }

  private applySoundEvent(ctx: AudioContext, event: SoundOutput, at: number): void {
    const maxFreq = (ctx.sampleRate || 48000) / 2;
    if (event.kind === "iigs") {
      if (!this.iigsVolume) {
        this.iigsVolume = ctx.createGain();
        this.iigsVolume.connect(this.masterGain!);
        this.activeNodes.push(this.iigsVolume);
      }
      if (event.event === "system-volume") {
        this.iigsSystemVolumeLevel = event.volume >> 4;
        // ROM 01 FF:420a..4216 writes the upper nibble to the system DAC.
        this.iigsVolume.gain.setValueAtTime(this.iigsSystemVolumeLevel / 15, at);
        return;
      }
      if (event.event === "all-off") {
        this.iigsActiveVoices.clear();
        this.iigsSynth?.output(event, at);
        this.iigsFallbackOutput(ctx, event, maxFreq, at);
        return;
      }
      if (event.event === "note-off") {
        this.iigsActiveVoices.delete(event.voice);
      } else if (event.event === "note-on") {
        this.iigsActiveVoices.set(event.voice, {
          channel: event.channel,
          volume: event.volume,
        });
      } else if (event.event === "sample") {
        this.iigsActiveVoices.set(event.voice, { channel: -1, volume: 127 });
      } else if (event.event === "volume") {
        for (const voice of this.iigsActiveVoices.values()) {
          if (voice.channel === event.channel) voice.volume = event.volume;
        }
      }
      if (this.iigsSources || event.event === "sample") {
        this.iigsSynth ??= new IigsSynth(
          ctx,
          this.iigsVolume,
          this.iigsSources ?? { doc: new Uint8Array(0x10000), bank: EMPTY_IIGS_BANK },
        );
        this.iigsSynth.output(event, at);
      } else this.iigsFallbackOutput(ctx, event, maxFreq, at);
      return;
    }
    if (event.kind === "paula") {
      if (!this.paulaSources.length) this.createPaulaChannels(ctx, event.driver === "2.082");
      const channel = event.channel & 3;
      const clock = this.paulaClocks[channel]!;
      let source = this.paulaSources[channel]!;
      if (event.period === null) {
        const held = clock.disable(at);
        if (held) {
          this.stopSource(source, held.at);
          this.paulaPendingStops[channel] = source;
          const retired = source;
          retired.onended = () => {
            retired.disconnect();
            this.activeNodes = this.activeNodes.filter((node) => node !== retired);
          };
          const buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
          const waveform = this.paulaBuffers[channel]!;
          const byte =
            held.byte === null
              ? null
              : ((held.byte % (waveform.length / PAULA_HOLD_FRAMES)) +
                  waveform.length / PAULA_HOLD_FRAMES) %
                (waveform.length / PAULA_HOLD_FRAMES);
          buffer.getChannelData(0)[0] =
            byte === null ? 0 : waveform.getChannelData(0)[byte * PAULA_HOLD_FRAMES]!;
          const hold = ctx.createBufferSource();
          hold.buffer = buffer;
          hold.loop = true;
          hold.connect(this.channelGains[channel]!);
          hold.start(held.at);
          this.paulaSources[channel] = hold;
          this.activeNodes.push(hold);
        }
        this.paulaPeriods[channel] = null;
        // Null period describes a DMACON clear, not an AUDxVOL write.
        // docs/fidelity.md, "Paula onset and A500 output".
        return;
      }
      const position = clock.write(event.period, at);
      const previous = this.paulaPeriods[channel];
      if (position.restart || previous !== event.period) {
        const pending = this.paulaPendingStops[channel];
        if (pending) {
          this.stopSource(pending, position.at);
          this.paulaPendingStops[channel] = undefined;
        }
        if (previous !== undefined) {
          this.stopSource(source, position.at);
          const replaced = source;
          replaced.onended = () => {
            replaced.disconnect();
            this.activeNodes = this.activeNodes.filter((node) => node !== replaced);
          };
          source = ctx.createBufferSource();
          source.buffer = this.paulaBuffers[channel]!;
          source.loop = true;
          source.connect(this.channelGains[channel]!);
          this.paulaSources[channel] = source;
          this.activeNodes.push(source);
        }
        // A constant rate set before start avoids playbackRate's k-rate
        // transition at a render quantum. Reload at a byte boundary and keep
        // DMA phase, as documented in "Paula onset and A500 output".
        const period = event.period === 0 ? 65536 : Math.max(PAULA_MIN_PERIOD, event.period);
        source.playbackRate.setValueAtTime(
          ((PAULA_CLOCKS[this.amigaRegion] / period) * PAULA_HOLD_FRAMES) / ctx.sampleRate,
          ctx.currentTime,
        );
        this.dormantPaula.delete(source);
        source.start(
          position.at,
          ((position.byte * PAULA_HOLD_FRAMES) % source.buffer!.length) / ctx.sampleRate,
        );
        this.paulaPeriods[channel] = event.period;
      }
      // PER zero counts 65536 clocks; VOL still scales the held DAC byte.
      this.setLaneGain(channel, (Math.min(64, event.volume) / 64) * 0.4, at);
      return;
    }
    if (!this.channelGains.length) this.createChannels(ctx, event.kind === "speaker" ? 1 : 4);
    if (event.kind === "speaker") {
      const divisor = event.divisor;
      const rawFreq = divisor === null ? 0 : 1193180 / (divisor || 65536);
      this.oscillators[0]!.frequency.setValueAtTime(Math.min(maxFreq, rawFreq), at);
      this.setLaneGain(0, divisor === null ? 0 : 0.4, at);
      return;
    }
    if (event.chip !== undefined && event.chip !== this.noiseChip) {
      this.noiseChip = event.chip;
      if (this.noiseSource) this.stopSource(this.noiseSource, at);
      this.noiseClock = new PsgNoiseClock(this.noiseChip, at);
      this.noiseClock.tone2(this.divisors[2]!, at);
      this.noiseSource = null;
      this.scheduleNoise({ at, index: 0 });
    }
    for (const raw of event.bytes) {
      const byte = raw & 255;
      const latch = (byte & 0x80) !== 0;
      if (latch) this.latchedRegister = (byte >> 4) & 7;
      const register = this.latchedRegister;
      const channel = register >> 1;
      if (register & 1) {
        // Attenuation registers are latch-only; data bytes are ignored (docs/fidelity.md: SN76489 attenuation latching and rest notes).
        if (!latch) continue;
        const attenuation = byte & 15;
        this.setLaneGain(
          channel,
          attenuation === 15 ? 0 : Math.pow(10, -attenuation / 10) * 0.25,
          at,
        );
      } else if (channel < 3) {
        this.divisors[channel] = latch
          ? (this.divisors[channel]! & 0x3f0) | (byte & 15)
          : (this.divisors[channel]! & 15) | ((byte & 63) << 4);
        const divisor = this.divisors[channel]!;
        const rawFreq = divisor ? PSG_BASE_FREQ / divisor : 0;
        this.oscillators[channel]!.frequency.setValueAtTime(Math.min(maxFreq, rawFreq), at);
        if (channel === 2) {
          const change = this.noiseClock!.tone2(divisor, at);
          if (change) this.scheduleNoise(change);
        }
      } else {
        // Noise control register is latch-only (docs/fidelity.md: SN76489 attenuation latching and rest notes).
        if (!latch) continue;
        const change = this.noiseClock!.write(byte & 7, at);
        if (change) this.scheduleNoise(change);
      }
    }
  }

  /** Finish after register clears, retaining Paula's DAC and the PSG's running counters. */
  finishSound(): void {
    if (this.family !== "paula" && this.family !== "paula-2.082" && this.family !== "psg") {
      this.stop();
      return;
    }
    // A restart can send stopSound without final register writes. Keep the
    // PSG counter running, but cancel pending gains so the old cue stays quiet.
    if (this.family === "psg" && this.ctx) {
      for (const [lane, gain] of this.channelGains.entries()) {
        gain.gain.cancelScheduledValues(this.ctx.currentTime);
        this.setLaneGain(lane, 0, this.ctx.currentTime);
      }
    }
    if (this.timing) this.retireStream(this.timing.stream);
    this.timing = null;
    this.playing = false;
    if (this.family === "psg") {
      this.clearTailReleaseTimer();
      this.scheduledUntil = 0;
      this.hadAudibleRender = false;
      this.dispatch({ type: "setOutputActive", active: false });
    } else {
      this.scheduleTailRelease();
    }
  }

  stop(): void {
    if (this.timing) this.retireStream(this.timing.stream);
    this.timing = null;
    if (this.boundStreamNamespace === null) {
      this.acceptingNewNamespace = true;
      if (this.activeEpochPrefix !== null && this.activeHostEpoch >= 0) {
        this.minNextHostEpoch = Math.max(this.minNextHostEpoch, this.activeHostEpoch + 1);
      }
    }
    this.clearTailReleaseTimer();
    this.scheduledUntil = 0;
    this.hadAudibleRender = false;
    this.releaseGraph();
    for (const graph of this.retiredGraphs) {
      for (const node of graph) {
        try {
          node.stop?.();
        } catch {
          /* Already ended. */
        }
        node.disconnect();
      }
    }
    this.retiredGraphs.clear();
    this.dispatch({ type: "setOutputActive", active: false });
  }

  /** Detach the register state now; let scheduled voices finish at their tick. */
  private releaseGraph(at?: number): void {
    const graph = this.activeNodes;
    const scheduled = at !== undefined && this.ctx !== null && at > this.ctx.currentTime;
    for (const node of graph) {
      this.stopSource(node, at);
      if (!scheduled) node.disconnect();
    }
    const detach = (): void => {
      for (const node of graph) node.disconnect();
      this.retiredGraphs.delete(graph);
      if (
        !this.playing &&
        this.retiredGraphs.size === 0 &&
        (!this.ctx || this.ctx.currentTime >= this.scheduledUntil)
      ) {
        this.clearTailReleaseTimer();
        this.scheduledUntil = 0;
        this.hadAudibleRender = false;
        this.dispatch({ type: "setOutputActive", active: false });
      }
    };
    if (scheduled && graph.length > 0) {
      this.retiredGraphs.add(graph);
      // The last sounding source owns cleanup; an earlier note-off cannot
      // disconnect the other voices while they still have scheduled audio.
      const sources = graph.filter((node) => node.stop && !this.dormantPaula.has(node));
      sources.sort((a, b) => (this.sourceStops.get(b) ?? 0) - (this.sourceStops.get(a) ?? 0));
      const source = sources[0] as AudioScheduledSourceNode | undefined;
      if (source) source.onended = detach;
    }
    this.activeNodes = [];
    this.channelGains = [];
    this.oscillators = [];
    this.noiseClock = null;
    this.noiseSource = null;
    this.paulaSources = [];
    this.paulaBuffers = [];
    this.paulaPendingStops = [];
    this.paulaClocks = [];
    this.paulaPeriods = [];
    this.iigsSynth?.dispose(at ?? this.ctx?.currentTime ?? 0, detach);
    this.iigsSynth = null;
    this.iigsVolume = null;
    this.iigsFallback.clear();
    this.iigsActiveVoices.clear();
    this.iigsSystemVolumeLevel = 15;
    this.divisors.fill(0);
    this.latchedRegister = 0;
    // Fresh channels have no programmed volume; the lane gates themselves
    // are presentation preference and stay.
    this.laneProgrammed = [];
    this.playing = false;
    this.family = null;
  }

  private stopSource(node: (typeof this.activeNodes)[number], at?: number): void {
    if (!node.stop) return;
    const previous = this.sourceStops.get(node);
    if (at !== undefined && previous !== undefined && previous <= at) return;
    this.sourceStops.set(node, at ?? this.ctx?.currentTime ?? 0);
    try {
      node.stop(at);
    } catch {
      /* A source can already have ended. */
    }
  }

  /**
   * Dispose this instance only: stop its nodes, disconnect its gains, drop
   * the state-change listener and close the context it created. A suspend or
   * resume still in flight is swallowed by the settle handler — with ctx
   * released it can neither resurrect output nor reject unhandled. The
   * gameplay instance is another AgiAudio and is untouched.
   */
  async close(): Promise<void> {
    if (this.machine.closed) return;
    this.stop();
    this.dispatch({ type: "close" });
    const ctx = this.ctx;
    try {
      this.masterGain?.disconnect();
    } catch {
      /* The channel graph is already down. */
    }
    this.ctx = null;
    this.masterGain = null;
    if (ctx && this.stateListener && typeof ctx.removeEventListener === "function")
      ctx.removeEventListener("statechange", this.stateListener);
    this.stateListener = null;
    if (ctx && ctx.state !== "closed" && typeof ctx.close === "function") {
      try {
        await ctx.close();
      } catch {
        /* A closed or replaced context settles on its own. */
      }
    }
  }

  /** Short attack/release on a parameter; falls back to a step in test doubles. */
  private ramp(param: AudioParam, target: number, seconds: number): void {
    const now = this.ctx!.currentTime;
    param.setValueAtTime(param.value, now);
    if (typeof param.linearRampToValueAtTime === "function")
      param.linearRampToValueAtTime(target, now + seconds);
    else param.setValueAtTime(target, now);
  }

  /**
   * The IIgs rendition for a game whose files lack SIERRASTANDARD or the
   * SYS16 bank (a data-only copy): a triangle per note, no samples.
   */
  private iigsFallbackOutput(
    ctx: AudioContext,
    event: IigsOutput,
    maxFreq: number,
    at: number,
  ): void {
    if (event.event === "all-off") {
      for (const voice of this.iigsFallback.values()) this.stopSource(voice.osc, at);
      this.iigsFallback.clear();
    } else if (event.event === "note-off") {
      const voice = this.iigsFallback.get(event.voice);
      if (voice) this.stopSource(voice.osc, at);
      this.iigsFallback.delete(event.voice);
    } else if (event.event === "volume") {
      for (const voice of this.iigsFallback.values())
        if (voice.channel === event.channel)
          voice.gain.gain.setValueAtTime((event.volume / 127) * 0.3, at);
    } else if (event.event === "note-on") {
      const gain = ctx.createGain();
      gain.gain.setValueAtTime((event.volume / 127) * 0.3, at);
      gain.connect(this.iigsVolume!);
      const osc = ctx.createOscillator();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(Math.min(maxFreq, 440 * 2 ** ((event.note - 69) / 12)), at);
      osc.connect(gain);
      osc.start(at);
      this.activeNodes.push(osc, gain);
      const previous = this.iigsFallback.get(event.voice);
      if (previous) this.stopSource(previous.osc, at);
      this.iigsFallback.set(event.voice, { osc, gain, channel: event.channel });
    }
  }

  /** Read the IIgs wave RAM and instrument bank from a game's files at boot. */
  useGameFiles(files: Readonly<Record<string, Uint8Array>>): void {
    this.iigsSynth?.stop();
    this.iigsSynth = null;
    this.iigsSources = iigsSources(files);
  }

  /** Whether IIgs sound renders the game's own instruments. */
  get iigsInstruments(): boolean {
    return this.iigsSources !== null;
  }

  private createChannels(ctx: AudioContext, count: number): void {
    for (let channel = 0; channel < count; channel++) {
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0, ctx.currentTime);
      gain.connect(this.masterGain!);
      this.channelGains.push(gain);
      this.activeNodes.push(gain);
      if (channel < 3) {
        const oscillator = ctx.createOscillator();
        oscillator.type = "square";
        oscillator.connect(gain);
        oscillator.start();
        this.oscillators.push(oscillator);
        this.activeNodes.push(oscillator);
      } else {
        this.noiseClock = new PsgNoiseClock(this.noiseChip, ctx.currentTime);
        this.scheduleNoise({ at: ctx.currentTime, index: 0 });
      }
    }
  }

  /** Web Audio resamples the held DAC bits, including the reset's transient prefix. */
  private scheduleNoise(change: NoiseChange): void {
    const ctx = this.ctx!;
    const clock = this.noiseClock!;
    const mode = clock.white ? "white" : "periodic";
    const buffers = (this.noiseBuffers[this.noiseChip] ??= {});
    let waveform = buffers[mode];
    if (!waveform) {
      const noise = new PsgNoise(this.noiseChip);
      noise.write(clock.white ? 4 : 0);
      const { samples, loop } = noise.waveform();
      const buffer = ctx.createBuffer(1, samples.length * PSG_HOLD_FRAMES, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = samples[Math.floor(i / PSG_HOLD_FRAMES)]!;
      waveform = buffers[mode] = { buffer, loop: loop * PSG_HOLD_FRAMES };
    }
    const previous = this.noiseSource;
    if (previous) {
      this.stopSource(previous, change.at);
      previous.onended = () => {
        previous.disconnect();
        this.activeNodes = this.activeNodes.filter((node) => node !== previous);
      };
    }
    const source = ctx.createBufferSource();
    source.buffer = waveform.buffer;
    source.loop = true;
    source.loopStart = waveform.loop / ctx.sampleRate;
    source.loopEnd = waveform.buffer.length / ctx.sampleRate;
    source.playbackRate.setValueAtTime(
      (clock.shiftHz * PSG_HOLD_FRAMES) / ctx.sampleRate,
      ctx.currentTime,
    );
    source.connect(this.channelGains[3]!);
    const frame = change.index * PSG_HOLD_FRAMES;
    const index =
      frame < waveform.buffer.length
        ? frame
        : waveform.loop + ((frame - waveform.loop) % (waveform.buffer.length - waveform.loop));
    source.start(change.at, index / ctx.sampleRate);
    this.noiseSource = source;
    this.activeNodes.push(source);
  }

  /**
   * One looping buffer source per Paula voice through a per-voice gain, the
   * buffer fixed by the voice as in the drivers: voices 0..2 play the tone
   * sample, voice 3 the LFSR PCM — 8 and 4,096 bytes on 2.176+, 4 and 1,024
   * on 2.082 (docs/fidelity.md, "Original Amiga sound player").
   */
  private createPaulaChannels(ctx: AudioContext, early: boolean): void {
    const sample = early ? AMIGA_2082_TONE_SAMPLE : AMIGA_TONE_SAMPLE;
    const tone = ctx.createBuffer(1, sample.length * PAULA_HOLD_FRAMES, ctx.sampleRate);
    const toneData = tone.getChannelData(0);
    for (let i = 0; i < toneData.length; i++)
      toneData[i] = sample[Math.floor(i / PAULA_HOLD_FRAMES)]! / 128;
    const noisePcm = early ? amigaNoisePcm(AMIGA_2082_NOISE_BYTES) : amigaNoisePcm();
    const noise = ctx.createBuffer(1, noisePcm.length * PAULA_HOLD_FRAMES, ctx.sampleRate);
    const noiseData = noise.getChannelData(0);
    for (let i = 0; i < noiseData.length; i++)
      noiseData[i] = noisePcm[Math.floor(i / PAULA_HOLD_FRAMES)]! / 128;
    const coefficients = paulaRcCoefficients(ctx.sampleRate);
    const stereo = ctx.createChannelMerger(2);
    const rc = ctx.createIIRFilter(coefficients.feedforward, coefficients.feedback);
    const coupling = paulaCouplingCoefficients(ctx.sampleRate);
    const ac = ctx.createIIRFilter(coupling.feedforward, coupling.feedback);
    const led = ctx.createBiquadFilter();
    led.type = "lowpass";
    led.frequency.setValueAtTime(PAULA_LED_FILTER.frequency, ctx.currentTime);
    // Web Audio lowpass Q is in dB; the circuit's Q is dimensionless.
    led.Q.setValueAtTime(20 * Math.log10(PAULA_LED_FILTER.q), ctx.currentTime);
    stereo.connect(rc);
    rc.connect(led);
    led.connect(ac);
    ac.connect(this.masterGain!);
    this.activeNodes.push(stereo, rc, led, ac);
    for (let channel = 0; channel < 4; channel++) {
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0, ctx.currentTime);
      gain.connect(stereo, 0, channel === 0 || channel === 3 ? 0 : 1);
      this.channelGains.push(gain);
      this.activeNodes.push(gain);
      const source = ctx.createBufferSource();
      source.buffer = channel === 3 ? noise : tone;
      this.paulaBuffers.push(source.buffer);
      source.loop = true;
      source.connect(gain);
      this.dormantPaula.add(source);
      this.paulaClocks.push(new PaulaClock(this.amigaRegion));
      this.paulaSources.push(source);
      this.activeNodes.push(source);
    }
  }
}
