import assert from "node:assert/strict";
import { createStarterProject } from "../../src/authoring/starterProject.ts";
import { openContainer } from "../../src/container/container.ts";
import type { ResourceRevision } from "../../src/gameIdentity.ts";
import { Engine } from "../../src/runtime/engine.ts";
import type { ProfileId } from "../../src/runtime/profile.ts";
import { gameRevision } from "../src/project/gameMetadata.ts";

const HOST = {
  print() {},
  displayAt() {},
  statusLine() {},
  takeInputLine: () => null,
  takeKeys: () => [],
};

export interface StarterRig {
  readonly files: Record<string, Uint8Array>;
  readonly words: Map<string, number>;
  readonly profileId: ProfileId;
  readonly revision: ResourceRevision;
}

/** A detached native Starter build plus the revision its bytes hash to. */
export async function starterRig(): Promise<StarterRig> {
  const starter = createStarterProject("starter");
  const files = Object.fromEntries(starter.files());
  return {
    files,
    words: new Map(starter.sources.words),
    profileId: starter.profileId,
    revision: await gameRevision(files),
  };
}

/** A real Engine checkpoint image: the starter's first resumable room. */
export function starterCheckpoint(rig: StarterRig): { image: Uint8Array; room: number } {
  const engine = new Engine(
    openContainer(new Map(Object.entries(rig.files)), { profile: rig.profileId }),
    HOST,
    rig.words,
    { profile: rig.profileId },
  );
  for (let i = 0; i < 8 && !engine.autosaveImage(); i++) engine.tick();
  const image = engine.autosaveImage();
  assert.ok(image, "the starter draws a resumable room");
  return { image, room: engine.readState().room };
}
