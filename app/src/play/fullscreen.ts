/**
 * Full screen for the play area (README "The games it plays"). Safari before
 * 16.4 has only the webkit-prefixed calls; iPhone Safari has no element full
 * screen at all, so the play strip leaves the button out there.
 */
export interface FullscreenDocument {
  fullscreenEnabled?: boolean;
  webkitFullscreenEnabled?: boolean;
  fullscreenElement?: Element | null;
  webkitFullscreenElement?: Element | null;
  exitFullscreen?: () => Promise<void>;
  webkitExitFullscreen?: () => void;
}

export interface FullscreenTarget {
  requestFullscreen?: () => Promise<void>;
  webkitRequestFullscreen?: () => void;
}

/** The change events, standard and webkit-prefixed. */
export const FULLSCREEN_CHANGE_EVENTS = ["fullscreenchange", "webkitfullscreenchange"] as const;

export function fullscreenSupported(doc: FullscreenDocument): boolean {
  return doc.fullscreenEnabled === true || doc.webkitFullscreenEnabled === true;
}

export function isFullscreen(doc: FullscreenDocument, target: unknown): boolean {
  const current = doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
  return current !== null && current === target;
}

/** Enters full screen on `target`, or leaves it when `target` is already full screen. */
export async function toggleFullscreen(
  doc: FullscreenDocument,
  target: FullscreenTarget,
): Promise<void> {
  if (isFullscreen(doc, target)) {
    if (doc.exitFullscreen) await doc.exitFullscreen();
    else doc.webkitExitFullscreen?.();
    return;
  }
  if (target.requestFullscreen) await target.requestFullscreen();
  else target.webkitRequestFullscreen?.();
}
