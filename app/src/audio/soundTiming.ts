import type { SoundOutput } from "../../../src/sound/sound.ts";

/** The authoritative host instance behind a sound stream. */
export interface SoundStreamNamespace {
  readonly namespace: string;
  readonly epoch?: number;
}

/** One monotonic sound generation within its host instance. */
export interface SoundStreamId extends SoundStreamNamespace {
  readonly generation: number;
}

/** The gameplay worker's shared stream namespace; the worker link owns its epochs. */
export const WORKER_SOUND_STREAM_NAMESPACE = "worker";

/** Presentation identity and position; independent of saved interpreter state. */
export interface SoundTiming {
  readonly stream: SoundStreamId;
  readonly tick: number;
  readonly hz?: number;
  readonly amigaRegion?: "ntsc" | "pal";
}

/** Every register write from one authoritative sound heartbeat. */
export interface SoundTick extends SoundTiming {
  readonly outputs: readonly SoundOutput[];
  readonly complete: boolean;
}

const SOUND_TICK_SECONDS = 1 / 60;
/** A small delivery cushion, shared by every voice and register in a tick. */
export const SOUND_LOOKAHEAD_SECONDS = 2 * SOUND_TICK_SECONDS;
