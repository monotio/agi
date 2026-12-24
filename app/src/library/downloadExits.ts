import { createStarterProject } from "../../../src/authoring/starterProject.ts";
import { openContainer } from "../../../src/container/container.ts";
import { assembleLogic } from "../../../src/logic/assembler.ts";
import { detectProfile, type ProfileId } from "../../../src/runtime/profile.ts";
import { inspectUnbuiltExitsInFiles, type UnbuiltRoomExitScan } from "../world/unbuiltExits.ts";

/**
 * The unbuilt exits a download names. LOGIC 0 of a new project enters rooms
 * through the current-room variable, which the scan cannot follow, but it only
 * ever starts room 1 or runs the room being played. While it is unchanged and
 * room 1 exists, the scan answers for the creator's own code alone.
 */
export function inspectDownloadExits(
  files: Readonly<Record<string, Uint8Array>>,
  profile?: ProfileId,
): UnbuiltRoomExitScan {
  const scan = inspectUnbuiltExitsInFiles(files, profile);
  if (scan.status === "complete") return scan;
  const fileMap = new Map(Object.entries(files));
  const game = openContainer(fileMap, { profile: detectProfile(fileMap, profile) });
  const starting = openContainer(createStarterProject("starter").files()).getResource("logic", 0)!;
  const current = game.getResource("logic", 0);
  if (
    current === null ||
    current.length !== starting.length ||
    current.some((byte, index) => byte !== starting[index]) ||
    game.getResource("logic", 1) === null
  )
    return scan;
  game.putResource("logic", 0, assembleLogic("return;", { dictionary: new Map() }).payload);
  return inspectUnbuiltExitsInFiles(Object.fromEntries(game.files), profile);
}
