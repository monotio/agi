/**
 * Tiny zero-dependency browser adapter for synchronous gesture-based Web Audio
 * unlock before the lazily-loaded `AgiAudio` module arrives.
 *
 * Creates the AudioContext and fires `ctx.resume()` synchronously inside the
 * user gesture stack without awaiting anything or touching `navigator.audioSession`.
 * When `AgiAudio` loads, it adopts the staged context and registers itself so
 * later Home gestures unlock the live instance instead of creating a second one.
 */

export interface PrewarmedAudioContext {
  readonly context: AudioContext;
  /** Resolves to true when the staged resume fulfilled, false when rejected; null if already settled. */
  readonly pendingResume: Promise<boolean> | null;
}

export interface AudioGestureAdapter {
  /** Synchronously unlock audio inside a trusted user gesture. Never throws or awaits. */
  unlock(): boolean;
  /** Hand off the staged context to AgiAudio once it loads, clearing the staged slot. */
  take(): PrewarmedAudioContext | null;
  /** Register the live AgiAudio gesture unlocker; returns a detach callback for teardown. */
  attach(unlocker: () => void): () => void;
}

interface PendingResumeEntry {
  settled: boolean;
  readonly promise: Promise<boolean>;
}

export function createBrowserAudioContext(): AudioContext | null {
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

export function createAudioGestureAdapter(
  createContext: () => AudioContext | null = createBrowserAudioContext,
): AudioGestureAdapter {
  let staged: AudioContext | null = null;
  let pending: PendingResumeEntry | null = null;
  let attached: (() => void) | null = null;

  return {
    unlock(): boolean {
      if (attached !== null) {
        try {
          attached();
          return true;
        } catch {
          return false;
        }
      }
      if (staged !== null && staged.state === "closed") {
        staged = null;
        pending = null;
      }
      if (staged === null) {
        try {
          staged = createContext();
        } catch {
          staged = null;
        }
        if (staged === null) return false;
      }
      const state = staged.state as string;
      if (state === "running") {
        pending = null;
        return true;
      }
      if (
        (state === "suspended" || state === "interrupted") &&
        typeof staged.resume === "function"
      ) {
        let raw: Promise<void>;
        try {
          raw = Promise.resolve(staged.resume());
        } catch {
          raw = Promise.reject(new Error("AudioContext.resume threw"));
        }
        const entry: PendingResumeEntry = {
          settled: false,
          promise: raw.then(
            () => {
              entry.settled = true;
              if (pending === entry) pending = null;
              return true;
            },
            () => {
              entry.settled = true;
              if (pending === entry) pending = null;
              return false;
            },
          ),
        };
        pending = entry;
      }
      return true;
    },

    take(): PrewarmedAudioContext | null {
      const context = staged;
      const entry = pending;
      staged = null;
      pending = null;
      if (context === null || context.state === "closed") return null;
      return {
        context,
        pendingResume: entry !== null && !entry.settled ? entry.promise : null,
      };
    },

    attach(unlocker: () => void): () => void {
      attached = unlocker;
      return () => {
        if (attached === unlocker) attached = null;
      };
    },
  };
}

/** Gameplay gesture-unlock adapter shared between Home/engine gestures and lazy AgiAudio boot. */
export const gameplayAudioGesture: AudioGestureAdapter = createAudioGestureAdapter();
