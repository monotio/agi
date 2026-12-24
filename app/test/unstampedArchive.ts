import { readZipEntries } from "../src/archive/gameZip.ts";
import { buildZip } from "../src/archive/zip.ts";

/** Reproduce the released omission in a production-written ZIP, keeping every other entry. */
export async function unstampedArchive(zip: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const entries = [];
  for (let [name, data] of await readZipEntries(zip)) {
    if (name === "GAME.JSON" || name === "PROJECT.JSON") {
      const metadata = JSON.parse(new TextDecoder().decode(data)) as Record<string, unknown>;
      delete metadata["authoringConventions"];
      data = new TextEncoder().encode(JSON.stringify(metadata));
    }
    entries.push({ name, data });
  }
  return buildZip(entries);
}
