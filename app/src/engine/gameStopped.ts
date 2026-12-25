import { numberedSlot } from "../../../src/logic/numberedLabels.ts";

/** What a game that met an error tells its person, in Create and on Home alike. */
export function gameStoppedText(message: string, title = "", at = ""): string {
  const missing = /^Error: (logic|picture|view|sound) resource (\d+) not in container$/.exec(
    message,
  );
  const reason = missing
    ? `${numberedSlot(missing[1]!, Number(missing[2]))} is missing`
    : message.replace(/^Error: /, "").replace(/\.$/, "");
  return `${title.trim() || "The game"} stopped${at}: ${reason}.`;
}
