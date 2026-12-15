import { computeResourceRevision } from "../../../src/authoring/resourceRevision.ts";
import type { RecoveryBase } from "../../../src/authoring/projectRecoveryCodec.ts";
import { detectProfile } from "../../../src/runtime/profile.ts";
import { authoringFingerprint } from "./gameStorage.ts";
import type { CachedGameData } from "./gameTypes.ts";

/** Match the exact playable bytes and kept editor content under the effective interpreter. */
export function recoveryBaseOf(
  data: Pick<CachedGameData, "files" | "authoringState" | "workspace" | "library">,
): RecoveryBase {
  return {
    revision: computeResourceRevision(data.files),
    authoring: authoringFingerprint(data.authoringState, data.workspace),
    profileId: detectProfile(new Map(Object.entries(data.files)), data.library?.profile).id,
  };
}
