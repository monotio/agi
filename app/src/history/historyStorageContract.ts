import type { HistoryBoot } from "../../../src/agent/history.ts";

/**
 * The stored tape is in a format this version cannot extend. Permanent:
 * the record is never rewritten, so no retry can land — only a new
 * timeline beside it (`startNewTimeline`). `stored` says which side of
 * this release wrote it: a version or interpreter this app does not know
 * is "newer"; any other layout (the pre-1.0 whole-tape record) is "older".
 *
 * The type and lease cadence live outside historyStorage.ts so callers can
 * recognize a permanent refusal and pace writer renewals before the tape
 * implementation loads.
 */
export class UnextendableHistoryError extends Error {
  readonly stored: "older" | "newer";
  constructor(message: string, stored: "older" | "newer") {
    super(message);
    this.name = "UnextendableHistoryError";
    this.stored = stored;
  }
}

/** Paused writers renew independently of batches; crashed writers expire. */
export const HISTORY_WRITER_RENEW_MS = 30_000;
export const HISTORY_WRITER_LEASE_MS = 120_000;

/**
 * A boot that starts the game from its beginning: it continues no earlier
 * segment and restores no checkpoint. After an earlier segment of the same
 * tape, that may be a Start over, a Play with no checkpoint to resume or a
 * reload that could not resume one: the boot records no cause.
 */
export function startsFresh(boot: Pick<HistoryBoot, "resumedFrom" | "image">): boolean {
  return boot.resumedFrom === undefined && boot.image === undefined;
}
