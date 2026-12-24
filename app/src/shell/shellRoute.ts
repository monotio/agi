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

/** What each step in the browser's history keeps. */
interface Step {
  /** The steps this visit has put after its first address. */
  stepsAdded: number;
  /** The game this step showed until it was left; Forward opens it again. */
  leftGame?: string;
}

/**
 * Safari stops the files a page still fetches as soon as the page is reloaded, so a game that is
 * opening fails while the page goes. The page that follows needs the history as it is: a step or an
 * address written now would give it one step too many. Safari on iPhone sends no `beforeunload`, so
 * this does not reach it there.
 */
let pageGoes = false;
export function pageLeaves(): void {
  pageGoes = true;
}
/** The page is used or shown again: they chose not to leave, or Back returned to it. */
export const PAGE_STAYS_EVENTS = ["pointerdown", "keydown", "pageshow"] as const;
export function pageStays(): void {
  pageGoes = false;
}

function stepsAdded(): number {
  return (history.state as Step | null)?.stepsAdded ?? 0;
}

/** Take a game or a form out of the address; the step stays, and remembers `leftGame` if given. */
export function clearRoute(leftGame?: string): void {
  if (pageGoes) return;
  const step: Step = { stepsAdded: stepsAdded(), ...(leftGame && { leftGame }) };
  history.replaceState(step, "", `${location.pathname}${location.search}`);
}

/** A new step: Back returns to the address before it. */
export function pushRoute(hash: string): void {
  if (pageGoes) return;
  const step: Step = { stepsAdded: stepsAdded() + 1 };
  history.pushState(step, "", hash);
}

/**
 * Name the open game. Home is one Back away: the first address becomes Home with the game one step
 * after it, and any later step, such as the form for a new game, becomes the game's own.
 */
export function showRoute(hash: string): void {
  if (pageGoes || location.hash === hash) return;
  if (stepsAdded() > 0 || isGameRoute(location.hash) || location.hash.startsWith("#watch/")) {
    history.replaceState(history.state, "", hash);
    return;
  }
  clearRoute();
  pushRoute(hash);
}

let goingHome = false;

/**
 * Home again after a game: back over every step, so the next Back leaves the site. The browser gets
 * there a moment later, so the address stops naming the game at once: a reload stays at Home.
 */
export function leaveRoute(): void {
  if (pageGoes) return;
  goingHome = stepsAdded() > 0;
  clearRoute(goingHome && isGameRoute(location.hash) ? location.hash : undefined);
  if (goingHome) history.go(-stepsAdded());
}

/**
 * The browser has moved. True after `leaveRoute`: this is Home, also where a link opened the game.
 * Forward to a game that was left puts it in the address again.
 */
export function arriveRoute(): boolean {
  pageStays();
  const cameHome = goingHome;
  goingHome = false;
  const leftGame = (history.state as Step | null)?.leftGame;
  if (cameHome) clearRoute();
  else if (leftGame) history.replaceState({ stepsAdded: stepsAdded() }, "", leftGame);
  return cameHome;
}
