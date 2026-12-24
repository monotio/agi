/**
 * The URL names a running game and the mode it is shown in:
 * `#play/<target>` or `#create/<target>`, where the target is the installed
 * edition's folder, hash or alias, or the library project ID. The hash is the
 * source of truth for "a game is running", so a reload of either route boots
 * straight back into the autosave. Walkthroughs keep their own `#watch/` form.
 */
export type ShellMode = "play" | "create";

const PREFIXES: Record<ShellMode, string> = { play: "#play/", create: "#create/" };

/** The mode and target key a hash names, or null when it names no running game. */
export function parseGameHash(hash: string): { mode: ShellMode; key: string } | null {
  for (const mode of ["play", "create"] as const) {
    const prefix = PREFIXES[mode];
    if (!hash.startsWith(prefix)) continue;
    try {
      const key = decodeURIComponent(hash.slice(prefix.length));
      return key ? { mode, key } : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Any `#play/` or `#create/` hash, readable or not: the menu clears them all. */
export function isGameRoute(hash: string): boolean {
  return Object.values(PREFIXES).some((prefix) => hash.startsWith(prefix));
}

export function gameHash(mode: ShellMode, key: string): string {
  return `${PREFIXES[mode]}${encodeURIComponent(key)}`;
}

/** The steps this visit has put after its first address; each step keeps its own count. */
function stepsAdded(): number {
  return (history.state as { stepsAdded?: number } | null)?.stepsAdded ?? 0;
}

/** Take a game or a form out of the address; the step stays. */
export function clearRoute(): void {
  history.replaceState(history.state, "", `${location.pathname}${location.search}`);
}

/** A new step: Back returns to the address before it. */
export function pushRoute(hash: string): void {
  history.pushState({ stepsAdded: stepsAdded() + 1 }, "", hash);
}

/**
 * Name the open game. Home is one Back away: the first address becomes Home with the game one step
 * after it, and any later step, such as the form for a new game, becomes the game's own.
 */
export function showRoute(hash: string): void {
  if (location.hash === hash) return;
  if (stepsAdded() > 0 || isGameRoute(location.hash) || location.hash.startsWith("#watch/")) {
    history.replaceState(history.state, "", hash);
    return;
  }
  clearRoute();
  pushRoute(hash);
}

let goingHome = false;

/**
 * Home again after a game: back over every step, so the next Back leaves the site. The game keeps
 * its own steps, and Forward opens it again.
 */
export function leaveRoute(): void {
  goingHome = stepsAdded() > 0;
  if (!goingHome || !isGameRoute(location.hash)) clearRoute();
  if (goingHome) history.go(-stepsAdded());
}

/** The browser has moved. After `leaveRoute` this is Home, also where a link opened the game. */
export function arriveRoute(): void {
  if (goingHome) clearRoute();
  goingHome = false;
}
