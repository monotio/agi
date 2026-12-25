import type { Engine } from "../../../src/runtime/engine.ts";
import { filesIdentical } from "../../../src/runtime/previewAdmission.ts";
import { rngDraw } from "../../../src/runtime/rng.ts";
import { roomResourcesChanged } from "./roomChange.ts";
import { detachedEngine, enterFrom } from "./roomLaunch.ts";

/** A room that has not arrived after ten seconds of hidden play tells nothing. */
const ARRIVAL_POLLS = 200;
const POLL_MS = 50;
/** A wait nobody notices, and longer than any original game's room took on a desktop computer. */
const LIMIT_MS = 500;

/** The room asks a question, leads on or takes too long: nobody can tell how it starts. */
const UNSURE = new Error("Nobody can tell how this room starts.");

function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (a instanceof Uint8Array && b instanceof Uint8Array)
    return a.length === b.length && a.every((byte, index) => byte === b[index]);
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => same(a[key as keyof typeof a], b[key as keyof typeof b]))
  );
}

/** Enter the running game's room, take the new files before or after its first cycle, and tell all. */
function arrive(
  running: Engine,
  files: ReadonlyMap<string, Uint8Array>,
  soundDevice: number,
  random: number,
  updated: "before" | "after",
  late: () => boolean,
): unknown {
  // Windows and sounds pass by; the state afterwards no longer names them.
  const passed: unknown[] = [];
  const unsure = (): never => {
    throw UNSURE;
  };
  const engine = detachedEngine(running, running.containerFiles, running.profile, {
    print() {},
    displayAt() {},
    statusLine() {},
    takeInputLine: () => null,
    takeKeys: () => [],
    playSound: (num, bytes) => void passed.push(num, bytes),
    soundDevice: () => soundDevice,
    randomByte() {
      const draw = rngDraw(random, () => 1);
      random = draw.state;
      return draw.byte;
    },
    waitKey: unsure,
    promptNumber: unsure,
    promptString: unsure,
    saveGame: unsure,
    restoreGame: unsure,
    quit: unsure,
  });
  const update = () => {
    const plan = engine.preparePreviewUpdate({ files }, { refit: true });
    if (engine.commitPreviewUpdate(plan).status !== "committed") unsure();
  };
  const cycle = () => {
    const end = engine.completedCycleSerial + 1;
    for (let polls = 0; engine.completedCycleSerial < end; polls++) {
      if (polls === ARRIVAL_POLLS || engine.vars[0] !== running.vars[0]) unsure();
      // One pass that never returns takes as long as many that do.
      if (engine.repeatingLogic !== null || late()) unsure();
      engine.advanceClock(POLL_MS);
      for (let tick = 0; tick < 3; tick++) engine.soundTick();
      const window = engine.modalKind;
      if (window !== null) {
        const { text, windowOverlay, visual } = engine.getPresentation();
        passed.push(window, text, windowOverlay, window === "showObj" ? visual : null);
        if (window !== "shake" && window !== "dissolve") engine.ackPrint();
      }
      engine.tick();
    }
  };
  enterFrom(running, engine);
  if (updated === "before") update();
  cycle();
  if (updated === "after") update();
  cycle();
  if (engine.vars[0] !== running.vars[0]) unsure();
  return {
    passed,
    image: engine.recordingImage(true),
    state: engine.captureReplayState(true),
    shown: engine.getPresentation(),
    cels: engine.getCelPixels(),
  };
}

/**
 * How the running game's room starts on the new files. When it starts the same, the game can take
 * them where it stands and the player misses nothing. Two hidden copies enter the room: one takes
 * the files before its first cycle, the other after it. Both then run a cycle on the new files, so
 * ordinary cycles do the same in both and what differs is what arriving shows, plays or sets. A
 * room that asks a question, leads on or takes too long leaves it unsure; one that stops with an
 * error is broken.
 */
export function compareRoomStart(
  running: Engine,
  files: ReadonlyMap<string, Uint8Array>,
  soundDevice: number,
  /** The random state a restart would start from, so chance falls the same way. */
  random: number,
  now: () => number,
): "same" | "different" | "unsure" | "broken" {
  if (filesIdentical(running.containerFiles, files)) return "same";
  // In a later pass that never returns, the old files would never arrive again; the room has.
  if (running.repeatingLogic !== null && !running.flags[5]) return "same";
  const end = now() + LIMIT_MS;
  const late = () => now() > end;
  try {
    const before = arrive(running, files, soundDevice, random, "before", late);
    const after = arrive(running, files, soundDevice, random, "after", late);
    return same(before, after) ? "same" : "different";
  } catch (cause) {
    return cause === UNSURE ? "unsure" : "broken";
  }
}

/**
 * Whether the running game's room starts again for the new files. When nobody can tell how it
 * starts, only a change to a part it has in use restarts it.
 */
export function roomStartsAgain(
  start: ReturnType<typeof compareRoomStart>,
  running: Engine,
  files: ReadonlyMap<string, Uint8Array>,
): boolean {
  return (
    start === "different" ||
    (start !== "same" && roomResourcesChanged(running, running.containerFiles, files))
  );
}
