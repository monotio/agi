/** The three files Download… offers. */
export type DownloadKind = "project" | "game" | "source";

/** File systems allow 255 bytes; this leaves room for the ending and a "(1)". */
const MAX_TITLE_BYTES = 200;

/** Marks that reorder the text around them, and halves of a broken character. */
const HIDDEN = /[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]|\p{Cs}/gu;
const REFUSED = /[<>:"/\\|?*\s\p{Cc}]+/gu;
/** Windows takes a name for a device when this stands before its first dot. */
const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])\s*\.[\s.]*/i;

const trimmed = (name: string): string => name.replace(/^[ .]+|[ .]+$/g, "");

/** A download's file name: the game's own title, safe on Windows and macOS. */
export function downloadName(title: string, kind: DownloadKind): string {
  const safe = trimmed(title.normalize("NFC").replace(HIDDEN, "").replace(REFUSED, " ")).replace(
    DEVICE,
    "$1 ",
  );
  const encoder = new TextEncoder();
  let name = "";
  let bytes = 0;
  for (const character of safe) {
    bytes += encoder.encode(character).length;
    if (bytes > MAX_TITLE_BYTES) break;
    name += character;
  }
  return `${trimmed(name) || "Untitled"}-${kind}.zip`;
}
