/**
 * Two perpendicular arrows pressed together walk the diagonal, as the
 * diagonal key does (Home, Page Up, Page Down, End). A first arrow waits
 * CHORD_WINDOW_MS for its partner, so a near-simultaneous pair sends only the
 * diagonal and pressing the same pair again stops the hero, like pressing the
 * diagonal key twice. An arrow pressed while a perpendicular one is still
 * held also sends the diagonal. Releases pass through unchanged.
 */

/** Shorter than one game cycle at normal speed (50 ms). */
export const CHORD_WINDOW_MS = 40;

const CHORDS: Record<string, number> = {
  "1+3": 2,
  "3+5": 4,
  "5+7": 6,
  "1+7": 8,
};

/** The AGI diagonal two cardinal directions make together, if they are perpendicular. */
export function chordDirection(a: number, b: number): number | undefined {
  return CHORDS[a < b ? `${a}+${b}` : `${b}+${a}`];
}

const isCardinal = (dir: number) => dir === 1 || dir === 3 || dir === 5 || dir === 7;

export interface ArrowChordDeps {
  send(dir: number): void;
  schedule(run: () => void, ms: number): unknown;
  cancel(handle: unknown): void;
}

export function createArrowChords(deps: ArrowChordDeps) {
  const held = new Map<string, number>();
  let pending: { key: string; dir: number; handle: unknown } | undefined;

  /** Send a waiting arrow now: another key is about to reach the game after it. */
  function flush(): void {
    if (!pending) return;
    const { dir, handle } = pending;
    pending = undefined;
    deps.cancel(handle);
    deps.send(dir);
  }

  /**
   * A new press of a movement key. `chords` is false while the setting is off
   * or something other than the hero takes arrows (a menu, the inventory);
   * the press then goes out at once, as before.
   */
  function press(key: string, dir: number, chords: boolean): void {
    if (held.has(key)) return;
    held.set(key, dir);
    if (!chords || !isCardinal(dir)) {
      flush();
      deps.send(dir);
      return;
    }
    if (pending) {
      const diagonal = chordDirection(pending.dir, dir);
      if (diagonal !== undefined) {
        deps.cancel(pending.handle);
        pending = undefined;
        deps.send(diagonal);
        return;
      }
      flush();
    }
    for (const [other, otherDir] of held) {
      if (other === key) continue;
      const diagonal = chordDirection(otherDir, dir);
      if (diagonal !== undefined) {
        deps.send(diagonal);
        return;
      }
    }
    pending = { key, dir, handle: deps.schedule(flush, CHORD_WINDOW_MS) };
  }

  /** Whether the key was held; a waiting press goes out before its release. */
  function release(key: string): boolean {
    if (!held.delete(key)) return false;
    if (pending?.key === key) flush();
    return true;
  }

  /** Forget every held key and drop a waiting press; whether any key was held. */
  function clear(): boolean {
    if (pending) deps.cancel(pending.handle);
    pending = undefined;
    const any = held.size > 0;
    held.clear();
    return any;
  }

  return { press, release, clear, flush };
}
