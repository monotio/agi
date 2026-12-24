import type { ProjectId } from "../../../src/gameIdentity.ts";
import type { CachedGameMeta } from "../project/gameTypes.ts";

/**
 * Ask the browser to keep this site's storage, once: when the game just saved
 * is the only one a person made or added. Built-in games come from the site
 * and never count. The library itself is the memory, so a refused request is
 * not repeated for the next game. Some browsers show a prompt, so callers
 * never wait for this.
 */
export async function askToKeepFirstGame(
  saved: ProjectId,
  games: readonly CachedGameMeta[],
): Promise<void> {
  const own = games.filter((game) => game.library?.source !== "catalog");
  if (own.length !== 1 || own[0]!.projectId !== saved) return;
  try {
    if (!(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch {
    // The API is missing or refused; the game is saved either way.
  }
}
