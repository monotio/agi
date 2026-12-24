import type { AgiAudio, AudioMode } from "./AgiAudio.ts";
import type { SoundTick } from "./soundTiming.ts";
import { PROFILES, type ProfileId } from "../../../src/runtime/profile.ts";

/** The output hardware a profile's interpreter drives. */
export type SoundFamily = "pc" | "amiga" | "iigs";

/** Both Amiga driver generations play through Paula; the IIgs through its own path. */
export function soundFamily(profile: string | null): SoundFamily {
  const sound = profile === null ? undefined : PROFILES[profile as ProfileId]?.sound;
  if (sound === "amiga" || sound === "amiga-2.082") return "amiga";
  if (sound === "iigs") return "iigs";
  return "pc";
}

/** The next PC chip in the settings cycle; only the PC families take a device choice. */
export function nextAudioMode(mode: AudioMode): AudioMode {
  return mode === "tandy" ? "pc-speaker" : "tandy";
}

/**
 * The sound-chip label: the fixed family on Amiga and IIgs editions, the
 * PC preference otherwise. The IIgs path renders triangle oscillators, not
 * the Ensoniq wavetables (docs/fidelity.md, "Apple IIgs interpreter").
 */
export function soundChipLabel(family: SoundFamily, mode: AudioMode): string {
  if (family === "amiga") return "Amiga Paula";
  if (family === "iigs") return "Apple IIgs Ensoniq";
  return mode === "tandy" ? "Tandy 4-Voice" : "PC Speaker";
}

/** Deliver a worker heartbeat intact so every voice uses the same context time. */
export function deliverSoundTick(audio: AgiAudio, tick: SoundTick): void {
  audio.outputTick(tick);
}
