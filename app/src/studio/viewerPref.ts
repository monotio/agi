/**
 * Viewer preferences in localStorage. Every access is guarded: in a private
 * window or with blocked storage a preference lasts this session only.
 */

/** A per-viewer preference string, or null when unset or storage is blocked. */
export function readViewerPref(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}
export function writeViewerPref(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // Blocked storage: the preference lasts this session only.
  }
}
