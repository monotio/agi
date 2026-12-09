/**
 * Page-level coordinator for the optional WebKit `navigator.audioSession` API.
 *
 * Gameplay `AgiAudio` and Sound Studio's private `AgiAudio` share one owner so
 * `"playback"` is acquired only while at least one instance has eligible
 * running, unmuted, unpaused, audible output (including its scheduled tail),
 * and the prior `audioSession.type` is restored only when the last eligible
 * owner releases. Context creation on Home or while muted/paused/locked leaves
 * background music alone.
 */

export interface AudioSessionLike {
  type: string;
}

export interface AudioSessionCoordinator {
  readonly activeCount: number;
  acquire(owner: string): void;
  release(owner: string): void;
}

function browserAudioSession(): AudioSessionLike | null {
  if (typeof navigator === "undefined") return null;
  try {
    const session = (navigator as Navigator & { audioSession?: unknown }).audioSession;
    if (
      typeof session === "object" &&
      session !== null &&
      typeof (session as AudioSessionLike).type === "string"
    ) {
      return session as AudioSessionLike;
    }
  } catch {
    /* Restricted or throwing navigator.audioSession getters fail softly. */
  }
  return null;
}

export function createAudioSessionCoordinator(
  getSession: () => AudioSessionLike | null = browserAudioSession,
): AudioSessionCoordinator {
  const owners = new Set<string>();
  let priorType: string | null = null;

  return {
    get activeCount(): number {
      return owners.size;
    },
    acquire(owner: string): void {
      if (owners.has(owner)) return;
      if (owners.size > 0) {
        owners.add(owner);
        return;
      }
      try {
        const session = getSession();
        if (session) {
          const current = session.type;
          priorType = current;
          if (current !== "playback") session.type = "playback";
        }
      } catch {
        priorType = null;
        return;
      }
      owners.add(owner);
    },
    release(owner: string): void {
      if (!owners.delete(owner)) return;
      if (owners.size > 0) return;
      const restore = priorType;
      priorType = null;
      if (restore === null) return;
      try {
        const session = getSession();
        if (session && session.type !== restore) session.type = restore;
      } catch {
        /* Unsupported or restricted audioSession writes fail softly. */
      }
    },
  };
}

/** Shared page-level coordinator used by gameplay AgiAudio and Studio soundPreview. */
export const pageAudioSession: AudioSessionCoordinator = createAudioSessionCoordinator();
