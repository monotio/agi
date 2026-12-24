import type { ProjectId } from "../../../src/gameIdentity.ts";
import type { CachedGameMeta } from "../project/gameTypes.ts";

const ASKED = "monotio_agi.askedToKeep";

/** Whether the browser was asked before, in this tab or another. */
function asked(): boolean {
  try {
    return localStorage.getItem(ASKED) !== null;
  } catch {
    return false;
  }
}

/** Remembered before the question, so a tab closed on it does not repeat it. */
function remember(): boolean {
  try {
    localStorage.setItem(ASKED, "yes");
    return true;
  } catch {
    return false;
  }
}

async function ask(): Promise<void> {
  try {
    if (!(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch {
    // The API is missing or refused; the games are stored either way.
  }
}

/** Built-in games come from the site and never count. */
const isOwn = (game: CachedGameMeta): boolean => game.library?.source !== "catalog";

/**
 * Ask the browser to keep this site's storage, once: when the game just saved
 * is the only one a person made or added. A refusal is an answer. Some
 * browsers show a prompt, so callers never wait for this.
 */
export async function askToKeepFirstGame(
  saved: ProjectId,
  games: readonly CachedGameMeta[],
): Promise<void> {
  const own = games.filter(isOwn);
  if (own.length !== 1 || own[0]!.projectId !== saved || asked()) return;
  remember();
  await ask();
}

/**
 * The same question for a person whose games are older than it, put when they
 * open one. Storage that cannot remember it would ask at every visit, so
 * there it is not put.
 */
export async function askToKeepOwnGames(
  opened: ProjectId,
  games: readonly CachedGameMeta[],
): Promise<void> {
  const game = games.find((entry) => entry.projectId === opened);
  if (!game || !isOwn(game) || asked() || !remember()) return;
  await ask();
}
