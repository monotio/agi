import { loadAuthoredGame, type CachedGameMeta } from "../project/gameStorage.ts";
import type { ThumbnailSource } from "./useLazyThumbnail.ts";

/** Made or remixed in this app, here or in the browser its Project file came from. */
export function isOwnGame(game: CachedGameMeta): boolean {
  const source = game.library?.source;
  return !source || source === "authored" || source === "remix";
}

/** The game's first room, drawn from its stored files. */
export function firstRoomPicture(game: CachedGameMeta): ThumbnailSource {
  return {
    key: `${game.projectId}@${game.library?.revision ?? game.authoredAt}`,
    async render() {
      const data = await loadAuthoredGame(game.projectId);
      if (!data) throw new Error("This game is missing from your library.");
      const { previewGame } = await import("../library/gamePreview.ts");
      return (await previewGame(data, data.library?.profile, "stored")).preview;
    },
  };
}
