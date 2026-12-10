/**
 * Ambient globals for the app shell.
 *
 * The engine mirrors its test/debug hooks onto the window every frame; the
 * Playwright specs read them (app/e2e/engineProbe.ts). Declaring them here is
 * what lets useEngine.ts publish them without an `any` cast.
 */
import type { AgentLogEntry, EngineState, TextHook } from "../engine/useEngine.ts";
import type { ReplayDriver } from "../walkthrough/replay.ts";
import type { AgiAudio } from "../audio/AgiAudio.ts";
import type { Frame } from "../project/gameTypes.ts";
import type { ProjectSession } from "../project/projectSession.ts";
import type { WorkerQueryFn } from "../worker/workerProtocol.ts";

declare global {
  interface Window {
    /** Latest engine frame state. */
    __AGI_TEXT__?: TextHook;
    /** Agent bridge trace. */
    __AGI_TRACE__?: AgentLogEntry[];
    /** Present only in Vite test mode with an explicit replay seed. */
    __AGI_REPLAY__?: ReplayDriver;
    /** Live engine reactive state for inspection in tests. */
    __AGI_STATE__?: EngineState;
    /** Live audio presentation instance for inspection in tests. */
    __AGI_AUDIO__?: AgiAudio;
    /** The latest presented frame (both screen planes), for sampling in tests. */
    __AGI_FRAME__?: () => Frame | null;
    __AGI_PROJECT__?: {
      getSession(): ProjectSession | null;
      getWorker(): Worker | null;
      query: WorkerQueryFn;
    };
    /**
     * The open PICTURE editor draft: its compiled PIC bytes and annotated source,
     * and the room's logic draft (annotated source) when the Walk view edits it.
     */
    __AGI_STUDIO__?: { bytes(): Uint8Array; source(): string; logic?: () => string };
    /** The open VIEW editor draft: its encoded VIEW bytes. */
    __AGI_VIEW__?: { bytes(): Uint8Array };
    /** Vite test mode: how long a timed notice stays up; unset keeps it until closed. */
    __AGI_NOTICE_MS__?: number;
  }
}
