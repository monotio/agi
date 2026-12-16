/** Optional game-owned presentation files are at most 64 KiB. */
export const MAX_AUXILIARY_BYTES = 65_536;

/** The largest game ZIP an import or a hosted download accepts. */
export const MAX_GAME_ZIP_BYTES = 128 * 1024 * 1024;

/** GAME.JSON must fit in fewer than 16 KiB of UTF-8. */
export function checkGameMetadataSize(bytes: number): void {
  if (bytes >= 16_384) throw new Error("GAME.JSON is too large.");
}
