import { test } from "node:test";
import assert from "node:assert/strict";
import { createContainer } from "../src/container/container.ts";
import { assembleLogic } from "../src/logic/assembler.ts";
import { Engine, type EngineHost } from "../src/runtime/engine.ts";
import {
  SAVE_DESCRIPTION_BYTES,
  decodeHostImage,
  decodeSave,
  encodeHostImage,
  encodeSave,
} from "../src/runtime/persistence.ts";
import type { AgiProfile } from "../src/runtime/profile.ts";

/**
 * A save image with each object record's priority and loop and cel counts
 * zeroed. Host images keep their released record convention for those three
 * bytes (priority only when fixed, counts from the loaded view) while
 * save.game copies the raw records (docs/fidelity.md "Original save and
 * restart audit"); every other byte is the same encoder's.
 */
function withoutRecordCounts(image: Uint8Array, profile: AgiProfile): number[] {
  const state = decodeSave(image, profile);
  for (const record of state.objects) record.priority = record.loopCount = record.celCount = 0;
  return Array.from(encodeSave(state, profile));
}

/**
 * The host-initiated autosave image.
 *
 * Two claims are worth a test and neither is provable from the app: the save
 * image inside an autosave is the SAME bytes save.game writes, apart from the
 * object records' host convention for priority and counts (a different
 * encoder would restore into a subtly different game), and the snapshot is refused at
 * the moments where the save file cannot describe what the player is looking
 * at — an open message window, full-screen text mode, and the gap before a
 * room has drawn anything.
 */

const DICT = new Map([
  ["look", 100],
  ["save", 101],
]);

class RecordingHost implements EngineHost {
  prints: string[] = [];
  /** Images save.game handed over, in order. */
  saved: Uint8Array[] = [];
  inputQueue: (string | null)[] = [];
  keys: number[] = [];
  /** Set post-construction; see saveGame below. */
  engine?: Engine;
  /** The autosave image taken at the instant save.game handed its own over. */
  snapshotAtSave: Uint8Array | null = null;

  print(text: string): void {
    this.prints.push(text);
  }
  displayAt(): void {}
  statusLine(): void {}
  takeInputLine(): string | null {
    return this.inputQueue.shift() ?? null;
  }
  takeKeys(): number[] {
    return this.keys.splice(0);
  }
  saveGame(bytes: Uint8Array): void {
    this.saved.push(bytes.slice());
    // Same instant, same interpreter state: the only difference between the
    // two images can be the encoder that produced them.
    this.snapshotAtSave = this.engine?.autosaveImage() ?? null;
  }
}

// Blue box outline (10,10)-(60,40), filled, plus a priority line at y=150.
const PICTURE_1 = new Uint8Array([
  0xf0, 0x01, 0xf6, 10, 10, 60, 10, 60, 40, 10, 40, 10, 10, 0xf8, 30, 20, 0xf1, 0xf2, 0x05, 0xf6, 0,
  150, 159, 150, 0xf3, 0xff,
]);

const LOGIC_0 = `
if (!isset(f200)) {
  set(f200);
  assignn(v0, 1);
  new.room.v(v0);
}
call.v(v0);
return;
`;

const LOGIC_1 = `
#message 1 "You are in room one."
#message 2 "A simple room with four walls."
if (isset(f5)) {
  assignn(v50, 1);
  load.pic(v50);
  draw.pic(v50);
  show.pic();
  set.horizon(40);
  animate.obj(o0);
  set.view(o0, 0);
  position(o0, 80, 120);
  draw(o0);
  accept.input();
}
if (said("look")) { print(2); }
if (said("save")) { save.game(); }
return;
`;

function buildGame() {
  const container = createContainer();
  container.putResource("logic", 0, assembleLogic(LOGIC_0, { dictionary: DICT }).payload);
  container.putResource("logic", 1, assembleLogic(LOGIC_1, { dictionary: DICT }).payload);
  container.putResource("picture", 1, PICTURE_1);
  // Minimal valid view: 1 loop, 1 cel, 1x1 pixel of colour 5.
  container.putResource(
    "view",
    0,
    new Uint8Array([0, 0, 1, 0, 0, 7, 0, 1, 3, 0, 1, 1, 0, 0x51, 0]),
  );
  return container;
}

/** Block lengths of a save image, in order; also proves the framing is whole. */
function blockLengths(image: Uint8Array, count: number): number[] {
  const lengths: number[] = [];
  let at = SAVE_DESCRIPTION_BYTES;
  for (let i = 0; i < count; i++) {
    lengths.push(image[at]! | (image[at + 1]! << 8));
    at += 2 + lengths[i]!;
  }
  assert.equal(at, image.length, "the blocks account for every byte of the file");
  return lengths;
}

test("an autosave carries the save image byte-identical to what save.game writes", () => {
  const host = new RecordingHost();
  const engine = new Engine(buildGame(), host, DICT);
  engine.tick(); // boot into room 1

  assert.ok(engine.autosaveImage(), "room 1 has drawn, so this boundary is snapshottable");

  // The game saves, and the host takes an autosave from inside save.game's own
  // callback: one interpreter state, two code paths. A cycle boundary would
  // not do — the timer tick and the object update move between cycles, so the
  // images would differ for reasons that say nothing about the encoder.
  host.engine = engine;
  host.inputQueue.push("save");
  engine.tick();
  assert.equal(host.saved.length, 1, "save.game ran once");
  assert.ok(host.snapshotAtSave, "the autosave was taken");
  // The host envelope wraps the authentic image with the screen sequence the
  // resume rebuilds the room from; the image itself is what save.game wrote,
  // apart from the object records' host convention.
  const { image: autosave, screen } = decodeHostImage(host.snapshotAtSave);
  assert.deepEqual(
    withoutRecordCounts(autosave, engine.profile),
    withoutRecordCounts(host.saved[0]!, engine.profile),
    "same bytes",
  );
  assert.ok(screen && screen.length > 0, "the screen sequence rides along");

  // Hand-checked envelope (spec "Save-file envelope", profile 2.936): a
  // 31-byte zero-filled description header (the game never called set.simple),
  // then five u16le length-prefixed blocks. Block 1 is the profile's fixed
  // 0x05e1 partition; block 2 is one 0x2b-byte record per drawable object,
  // and with no OBJECT metadata file the profile's own count of 21 applies.
  assert.deepEqual(
    Array.from(autosave.subarray(0, SAVE_DESCRIPTION_BYTES)),
    new Array(SAVE_DESCRIPTION_BYTES).fill(0),
  );
  assert.equal(engine.profile.saveBlocks, 5);
  const lengths = blockLengths(autosave, 5);
  assert.equal(lengths[0], 0x05e1, "block 1");
  assert.equal(lengths[1], 21 * 0x2b, "block 2: 21 object records");
  assert.equal(lengths[2], 0, "block 3: this container ships no OBJECT metadata");
});

test("an autosave serializes a parked message window and the pass behind it", () => {
  const host = new RecordingHost();
  const engine = new Engine(buildGame(), host, DICT);
  engine.tick(); // boot into room 1
  assert.ok(engine.autosaveImage(), "snapshottable while the interpreter runs");

  host.inputQueue.push("look");
  engine.tick();
  assert.equal(engine.modalKind, "print", "the window is up and the world is paused");
  const image = engine.autosaveImage();
  assert.ok(image, "the parked window is a snapshot point");

  const fresh = new Engine(buildGame(), new RecordingHost(), DICT);
  fresh.restoreImage(image);
  assert.equal(fresh.modalKind, "print", "the window comes back with the image");
  fresh.ackPrint();
  assert.equal(fresh.modalKind, null);
  // The pass is still parked at the instruction after print: that boundary
  // serializes too, and the next tick finishes it.
  assert.ok(fresh.autosaveImage());
  fresh.tick();
  assert.ok(fresh.autosaveImage());
});

test("an autosave is refused before any room has drawn", () => {
  const host = new RecordingHost();
  const engine = new Engine(buildGame(), host, DICT);
  // Nothing has run: the replay sequence is empty, so an image taken here
  // would restore onto a blank screen.
  assert.equal(engine.autosaveImage(), null);
  engine.tick();
  assert.ok(engine.autosaveImage());
});

test("restoreImage replays an autosave into a fresh engine without unwinding", () => {
  const host = new RecordingHost();
  const engine = new Engine(buildGame(), host, DICT);
  engine.tick();
  engine.tick();
  const image = engine.autosaveImage()!;
  const beforeVars = Array.from(engine.vars);
  const beforeVisual = Array.from(engine.surface.visual);

  const freshHost = new RecordingHost();
  const fresh = new Engine(buildGame(), freshHost, DICT);
  assert.equal(new Set(fresh.surface.visual).size, 1, "the fresh surface is blank");

  // The host path returns normally where the bytecode path unwinds.
  fresh.restoreImage(image);

  assert.deepEqual(Array.from(fresh.vars), beforeVars, "v0..v255");
  assert.deepEqual(Array.from(fresh.surface.visual), beforeVisual, "the replayed screen");
  // ...and the restored game keeps cycling.
  fresh.tick();
  assert.equal(fresh.vars[0], 1);
});

test("a host image restore keeps the recorded machine vars; only the authentic restore rewrites them per profile", () => {
  // Player-visible rule: replaying a recorded session must reproduce the
  // recorded state exactly — the restore tail's native machine rewrites
  // (v20 = 0, v26 = 3, v22 = 1 on 1-voice or v22 = 3 + f11 = 1 on 3-voice,
  // then f12) belong to the original's save-file restore on PC 2.903..3.002.149
  // only (kq3 2.936 0x2651-0x267b, gr1 3.002.149 0x28e3-0x290d; docs/fidelity.md
  // F-persistence-03), never to a history/autosave restore and never on earlier
  // PC (2.001..2.440), Amiga (2.082..2.333), or IIgs (1.014) builds whose
  // RestoreGame leaves the saved v20/v22/v26/f11 intact.
  const engine = new Engine(buildGame(), new RecordingHost(), DICT);
  engine.tick();
  engine.vars[20] = 7;
  engine.vars[22] = 7;
  engine.vars[26] = 8;
  engine.flags[11] = 0;
  engine.flags[12] = 0;

  const history = new Engine(buildGame(), new RecordingHost(), DICT);
  history.restoreImage(engine.autosaveImage()!);
  assert.equal(history.vars[20], 7, "history restore keeps the recorded v20");
  assert.equal(history.vars[22], 7, "history restore keeps the recorded v22");
  assert.equal(history.vars[26], 8, "history restore keeps the recorded v26");
  assert.equal(history.flags[11], 0, "history restore keeps the recorded f11");
  assert.equal(history.flags[12], 0, "history restore does not set the restored flag");

  for (const profile of ["2.936", "3.002.149"] as const) {
    const src = new Engine(buildGame(), new RecordingHost(), DICT, { profile });
    src.tick();
    src.vars[20] = 7;
    src.vars[22] = 7;
    src.vars[26] = 8;
    src.flags[11] = 0;
    const saveBytes = src.serialize();

    const authentic3Voice = new Engine(buildGame(), new RecordingHost(), DICT, { profile });
    authentic3Voice.restoreImage(saveBytes);
    assert.equal(authentic3Voice.vars[20], 0, `${profile}: authentic restore rewrites v20 to 0`);
    assert.equal(authentic3Voice.vars[22], 3, `${profile}: authentic restore rewrites v22 to 3`);
    assert.equal(authentic3Voice.vars[26], 3, `${profile}: authentic restore rewrites v26 to 3`);
    assert.equal(authentic3Voice.flags[11], 1, `${profile}: authentic 3-voice restore sets f11`);
    assert.equal(authentic3Voice.flags[12], 1, `${profile}: authentic restore sets f12`);

    const host1Voice = new RecordingHost();
    (host1Voice as EngineHost).soundDevice = () => 0;
    src.flags[11] = 1;
    const saveBytesWithF11 = src.serialize();
    const authentic1Voice = new Engine(buildGame(), host1Voice, DICT, { profile });
    authentic1Voice.restoreImage(saveBytesWithF11);
    assert.equal(authentic1Voice.vars[20], 0, `${profile} (1-voice): rewrites v20 to 0`);
    assert.equal(authentic1Voice.vars[22], 1, `${profile} (1-voice): rewrites v22 to 1`);
    assert.equal(authentic1Voice.vars[26], 3, `${profile} (1-voice): rewrites v26 to 3`);
    assert.equal(
      authentic1Voice.flags[11],
      1,
      `${profile} (1-voice): does not clear f11 from the save file`,
    );
  }

  for (const profile of ["2.089", "2.440", "amiga-2.316", "iigs-1.014"] as const) {
    const src = new Engine(buildGame(), new RecordingHost(), DICT, { profile });
    src.tick();
    src.vars[20] = 7;
    src.vars[22] = 9;
    src.vars[26] = 8;
    src.flags[11] = 0;
    const dst = new Engine(buildGame(), new RecordingHost(), DICT, { profile });
    dst.restoreImage(src.serialize());
    assert.equal(dst.vars[20], 7, `${profile}: RestoreGame preserves saved v20`);
    assert.equal(dst.vars[22], 9, `${profile}: RestoreGame preserves saved v22`);
    assert.equal(dst.vars[26], 8, `${profile}: RestoreGame preserves saved v26`);
    assert.equal(dst.flags[11], 0, `${profile}: RestoreGame preserves saved f11`);
    assert.equal(dst.flags[12], 1, `${profile}: RestoreGame still sets f12`);
  }
});

test("restoreImage reinstates the game signature from block 1", () => {
  const engine = new Engine(buildGame(), new RecordingHost(), DICT);
  engine.tick();
  const unsigned = engine.autosaveImage()!;
  const { image, screen, presentation, continuation } = decodeHostImage(unsigned);
  // The signature area is the first seven block-1 bytes (spec "Save names and
  // signatures"): file offset 31 (description) + 2 (block length) = 33.
  assert.deepEqual(Array.from(image.subarray(33, 40)), [0, 0, 0, 0, 0, 0, 0]);
  const signed = image.slice();
  signed.set([0x53, 0x51, 0x32], 33); // "SQ2", then four NULs
  const fresh = new Engine(buildGame(), new RecordingHost(), DICT);
  fresh.restoreImage(
    encodeHostImage(signed, screen ?? [], presentation ?? undefined, continuation),
  );
  assert.equal(fresh.gameSignature, "SQ2");
  assert.deepEqual(
    Array.from(fresh.serialize().subarray(33, 40)),
    [0x53, 0x51, 0x32, 0, 0, 0, 0],
    "the next save carries it",
  );
  // The block replaces the area wholesale, as restore.game's block read does:
  // an unsigned image leaves an unsigned game.
  fresh.restoreImage(unsigned);
  assert.equal(fresh.gameSignature, "");
});

test("a game that blocks the script buffer still autosaves once a picture has drawn", () => {
  // The demo pack sets f7 before its first room, so its replay sequence stays
  // empty for the whole session; the shown picture is what makes the image
  // resumable, and the restore re-enters the room to load its resources.
  const host = new RecordingHost();
  const container = buildGame();
  container.putResource(
    "logic",
    0,
    assembleLogic(`set(f7);\n${LOGIC_0}`, { dictionary: DICT }).payload,
  );
  const engine = new Engine(container, host, DICT);
  assert.equal(engine.autosaveImage(), null, "nothing has drawn yet");
  engine.tick();
  const image = engine.autosaveImage();
  assert.ok(image, "the shown picture makes the state resumable");
  const fresh = new Engine(buildGame(), new RecordingHost(), DICT);
  fresh.restoreImage(image);
  fresh.tick();
  assert.equal(fresh.vars[0], 1);
  assert.equal(fresh.screenObjects[0]!.active, true, "the room's view is back on screen");
  // The game's own sequence is empty, so the host image carried the engine's
  // shadow record: the restore reloaded and redrew the picture instead of
  // leaving the reset surface.
  const before = engine.getFrame().visual;
  const after = fresh.getFrame().visual;
  assert.ok(
    before.some((color) => color !== 15),
    "the saved scene is not the blank surface",
  );
  assert.deepEqual(
    Array.from(after),
    Array.from(before),
    "the restored picture matches the saved one",
  );
});

test("a script buffer blocked only around draw.pic still autosaves the whole scene", () => {
  // The game's own sequence has load.pic but not draw.pic, so replaying it
  // alone would restore a blank surface; the host image carries the shadow
  // record with both.
  const host = new RecordingHost();
  const container = buildGame();
  container.putResource(
    "logic",
    1,
    assembleLogic(LOGIC_1.replace("draw.pic(v50);", "set(f7); draw.pic(v50); reset(f7);"), {
      dictionary: DICT,
    }).payload,
  );
  const engine = new Engine(container, host, DICT);
  engine.tick();
  const image = engine.autosaveImage();
  assert.ok(image);
  const fresh = new Engine(buildGame(), new RecordingHost(), DICT);
  fresh.restoreImage(image);
  fresh.tick();
  assert.deepEqual(Array.from(fresh.getFrame().visual), Array.from(engine.getFrame().visual));
});

test("an autosave is refused once the shadow record has overflowed", () => {
  // f7 keeps the game's sequence empty while the room churns through loads
  // and discards; past the shadow's limit an image could not rebuild the room
  // faithfully, so none is taken.
  const host = new RecordingHost();
  const container = buildGame();
  container.putResource(
    "logic",
    0,
    assembleLogic(`set(f7);\n${LOGIC_0}`, { dictionary: DICT }).payload,
  );
  container.putResource(
    "logic",
    1,
    assembleLogic(
      `${LOGIC_1.replace("return;", "")}
       assignn(v60, 0);
       churn: load.view(0); discard.view(0); increment(v60);
       if (!equaln(v60, 255)) { goto churn; }
       return;`,
      { dictionary: DICT },
    ).payload,
  );
  const engine = new Engine(container, host, DICT);
  engine.tick();
  assert.ok(engine.autosaveImage(), "well within the shadow's capacity");
  for (let i = 0; i < 9; i++) engine.tick();
  assert.equal(engine.autosaveImage(), null, "overflowed: refused rather than incomplete");
});

test("a host resume keeps the game's own replay and capacity apart from the screen it rebuilt", () => {
  // f7 keeps the game's sequence empty while the shadow records the room's
  // loads and draws. After the resume, save.game must still write the game's
  // sequence and capacity: pairs f7 excluded would otherwise fill the script
  // buffer the game sized for its own recording.
  const host = new RecordingHost();
  const container = buildGame();
  container.putResource(
    "logic",
    0,
    assembleLogic(`set(f7);\n${LOGIC_0}`, { dictionary: DICT }).payload,
  );
  const engine = new Engine(container, host, DICT);
  engine.tick();
  const authentic = engine.serialize();
  const saved = decodeSave(authentic, engine.profile);
  assert.equal(saved.replayActive, 0, "f7 kept the game's own sequence empty");
  assert.equal(saved.replayCapacity, 50, "the default script buffer");
  const autosave = engine.autosaveImage();
  assert.ok(autosave);
  const { image, screen } = decodeHostImage(autosave);
  assert.deepEqual(
    withoutRecordCounts(image, engine.profile),
    withoutRecordCounts(authentic, engine.profile),
    "the envelope carries save.game's image",
  );
  // load.pic(1) and draw.pic(1), the pairs f7 kept out of the game's sequence
  // (kinds 2 and 4, spec "Resource replay sequence").
  assert.deepEqual(
    screen,
    [
      { kind: 2, value: 1 },
      { kind: 4, value: 1 },
    ],
    "the screen sequence holds what f7 excluded",
  );

  const fresh = new Engine(buildGame(), new RecordingHost(), DICT);
  fresh.restoreImage(autosave);
  assert.deepEqual(
    Array.from(fresh.getFrame().visual),
    Array.from(engine.getFrame().visual),
    "the screen is rebuilt from the sequence",
  );
  const resumed = decodeSave(fresh.serialize(), fresh.profile);
  assert.equal(resumed.replayActive, 0, "save.game after the resume writes the game's sequence");
  assert.equal(resumed.replayCapacity, 50, "...at the game's capacity");
  // The next autosave still rebuilds the room: the sequence became the shadow.
  const again = decodeHostImage(fresh.autosaveImage()!);
  assert.deepEqual(again.screen, screen);
  assert.deepEqual(
    withoutRecordCounts(again.image, fresh.profile),
    withoutRecordCounts(fresh.serialize(), fresh.profile),
  );

  // A bare save image (an autosave stored before the envelope) still restores,
  // with the game's own sequence as the only screen there is.
  const bare = new Engine(buildGame(), new RecordingHost(), DICT);
  assert.deepEqual(decodeHostImage(authentic), { image: authentic, screen: null });
  bare.restoreImage(authentic);
  assert.deepEqual(Array.from(bare.vars), Array.from(engine.vars));
  // A truncated envelope is refused whole rather than restored in part.
  assert.throws(
    () => decodeHostImage(autosave.subarray(0, autosave.length - 1)),
    /presentation|pair/,
  );
  assert.throws(() => decodeHostImage(autosave.subarray(0, 37)), /image length/);
});

test("pop.script forgets pairs for the game's replay only; the autosave still shows what was drawn", () => {
  // A cel added to the picture between push.script and pop.script stays on
  // screen although the game's own sequence forgets it (spec "Replay
  // checkpoints"); the shadow is the log of what was drawn, so the resume
  // shows the cel.
  const host = new RecordingHost();
  const container = buildGame();
  container.putResource(
    "logic",
    1,
    assembleLogic(
      LOGIC_1.replace(
        "accept.input();",
        "accept.input(); push.script(); add.to.pic(0, 0, 0, 100, 60, 4, 0); pop.script();",
      ),
      { dictionary: DICT },
    ).payload,
  );
  const engine = new Engine(container, host, DICT);
  engine.tick();
  const autosave = engine.autosaveImage();
  assert.ok(autosave);
  const { image, screen } = decodeHostImage(autosave);
  const saved = decodeSave(image, engine.profile);
  assert.ok(
    !saved.replay.slice(0, saved.replayActive).some((pair) => pair.kind === 5),
    "the game's sequence forgot the add.to.pic",
  );
  assert.ok(
    screen?.some((pair) => pair.kind === 5),
    "the screen sequence kept it",
  );
  const fresh = new Engine(buildGame(), new RecordingHost(), DICT);
  fresh.restoreImage(autosave);
  assert.deepEqual(Array.from(fresh.getFrame().visual), Array.from(engine.getFrame().visual));
});

test("a bare save described with the envelope's words is still a save", () => {
  const host = new RecordingHost();
  const engine = new Engine(buildGame(), host, DICT);
  engine.tick();
  const image = engine.serialize();
  // The description is the first 31 bytes, zero-terminated typed text.
  const named = image.slice();
  for (let i = 0; i < 16; i++) named[i] = "MONOTIO AUTOSAVE".charCodeAt(i);
  assert.deepEqual(decodeHostImage(named), { image: named, screen: null });
  const fresh = new Engine(buildGame(), new RecordingHost(), DICT);
  fresh.restoreImage(named);
  assert.deepEqual(Array.from(fresh.vars), Array.from(engine.vars));
  // Framing reaches beyond the description into the first block length.
  const envelope = encodeHostImage(image, [{ kind: 2, value: 1 }]);
  assert.deepEqual([...envelope.subarray(31, 33)], [0xff, 0xff]);
  assert.equal(envelope[33], 2);
  assert.deepEqual(decodeHostImage(envelope), { image, screen: [{ kind: 2, value: 1 }] });
});

for (const blocked of [false, true]) {
  test(`pop.script preserves painted autosave pixels with f7 ${blocked}`, () => {
    const container = buildGame();
    container.putResource(
      "logic",
      1,
      assembleLogic(
        LOGIC_1.replace(
          "show.pic();",
          `
        show.pic();
        ${blocked ? "set(f7);" : ""}
        push.script();
        add.to.pic(0, 0, 0, 100, 100, 15, 0);
        pop.script();
        ${blocked ? "reset(f7);" : ""}
      `,
        ),
        { dictionary: DICT },
      ).payload,
    );
    const engine = new Engine(container, new RecordingHost(), DICT);
    engine.tick();
    assert.equal(
      engine.surface.visual[100 * 160 + 100],
      5,
      "the cel remains painted after pop.script",
    );
    const original = decodeSave(engine.serialize(), engine.profile);
    assert.deepEqual(
      original.replay.slice(0, original.replayActive),
      [
        { kind: 2, value: 1 },
        { kind: 4, value: 1 },
      ],
      "the game rolled back its recording",
    );
    const fresh = new Engine(container, new RecordingHost(), DICT);
    fresh.restoreImage(engine.autosaveImage()!);
    assert.equal(
      fresh.surface.visual[100 * 160 + 100],
      5,
      "host resume preserves the painted pixel",
    );
    assert.deepEqual(fresh.surface.visual, engine.surface.visual);
    const resumed = decodeSave(fresh.serialize(), fresh.profile);
    assert.deepEqual(resumed.replay, original.replay);
    assert.equal(resumed.replayCheckpoint, original.replayCheckpoint);
    assert.equal(resumed.replayCapacity, original.replayCapacity);
    const second = new Engine(container, new RecordingHost(), DICT);
    second.restoreImage(fresh.autosaveImage()!);
    assert.deepEqual(
      second.surface.visual,
      engine.surface.visual,
      "a second resume keeps the screen",
    );
  });
}

test("bare save descriptions cannot collide with host autosave framing", () => {
  const engine = new Engine(buildGame(), new RecordingHost(), DICT);
  engine.tick();
  for (const description of [
    "MONOTIO AUTOSAVE",
    "MONOTIO AUTOSAVE extra",
    "\xffMONOTIO AUTOSAVE",
    "",
    "x".repeat(30),
  ]) {
    const image = engine.serialize();
    image.fill(0, 0, SAVE_DESCRIPTION_BYTES);
    for (let i = 0; i < description.length; i++) image[i] = description.charCodeAt(i);
    assert.deepEqual(decodeHostImage(image), { image, screen: null });
    const fresh = new Engine(buildGame(), new RecordingHost(), DICT);
    fresh.restoreImage(image);
    assert.equal(decodeSave(fresh.serialize(), fresh.profile).description, description);
  }
});

for (const version of [0, 3, 4, 255]) {
  test(`host autosave version ${version} is rejected without rewriting bytes or engine state`, () => {
    const engine = new Engine(buildGame(), new RecordingHost(), DICT);
    engine.tick();
    const image = engine.autosaveImage()!;
    image[33] = version;
    const before = image.slice();
    const state = engine.serialize();
    assert.throws(
      () => engine.restoreImage(image),
      new RegExp(`unsupported host autosave version ${version}`),
    );
    assert.deepEqual(image, before);
    assert.deepEqual(engine.serialize(), state);
  });
}

test("host autosave stamps version 2, migrates version 1 without window, and rejects window in version 1", () => {
  const engine = new Engine(buildGame(), new RecordingHost(), DICT);
  engine.tick();
  const v2Image = engine.autosaveImage()!;
  assert.equal(v2Image[33], 2);

  // Released version 1 image (without saved.window) still decodes and restores under the new reader.
  const v1Image = v2Image.slice();
  v1Image[33] = 1;
  const fresh = new Engine(buildGame(), new RecordingHost(), DICT);
  fresh.restoreImage(v1Image);
  assert.deepEqual(fresh.surface.visual, engine.surface.visual);

  // Version 2 admits a continuation carrying saved.window; version 1 rejects it.
  const withWindow = encodeHostImage(engine.serialize(), [], undefined, {
    frames: [],
    modals: [],
    persistentWindow: {
      written: new Array<number>(30).fill(1),
      top: 9,
      left: 5,
      bottom: 11,
      right: 14,
      cells: new Array<number>(60).fill(0x20),
      window: {
        geometry: "pc",
        textTop: 10,
        textLeft: 6,
        textRows: 1,
        textCols: 8,
        x0: 40,
        y0: 72,
        x1: 120,
        y1: 96,
        seq: 1,
      },
    },
    keyWait: null,
  });
  assert.equal(withWindow[33], 2);
  assert.ok(decodeHostImage(withWindow).continuation?.persistentWindow?.window);
  const v1Smuggled = withWindow.slice();
  v1Smuggled[33] = 1;
  const beforeSmuggled = v1Smuggled.slice();
  assert.throws(
    () => decodeHostImage(v1Smuggled),
    /\.window requires recording version 3 or host image version 2/,
  );
  assert.deepEqual(v1Smuggled, beforeSmuggled);
});

test("host autosaves require the current continuation framing", () => {
  const envelope = encodeHostImage(new Uint8Array([1, 2]), []);
  envelope[33] = 1;
  assert.throws(
    () => decodeHostImage(envelope.subarray(0, envelope.length - 4)),
    /presentation length/,
  );
});

test("host resume preserves captions and their ordering against stopped views", () => {
  const container = buildGame();
  container.putResource(
    "logic",
    1,
    assembleLogic(
      LOGIC_1.replace(
        "draw(o0);",
        `
    configure.screen(0, 23, 24);
    position(o0, 20, 100);
    display(12, 5, "AB");
    draw(o0); stop.update(o0);
    animate.obj(o1); set.view(o1, 0); position(o1, 40, 100);
    draw(o1); stop.update(o1);
    display(12, 10, "XY");
    display(6, 2, "A caption written once.");
  `,
      ).replace(
        "return;",
        `
    if (isset(f100)) { reset(f100); erase(o0); erase(o1); }
    return;
  `,
      ),
      { dictionary: DICT },
    ).payload,
  );
  const engine = new Engine(container, new RecordingHost(), DICT);
  engine.tick();
  const mask = (e: Engine, x: number) =>
    Array.from(e.getPresentation().windowOverlay.subarray(100 * 320 + x, 100 * 320 + x + 3));
  assert.deepEqual(mask(engine, 40), [255, 255, 0], "the first view hides two older text pixels");
  assert.deepEqual(mask(engine, 80), [0, 0, 0], "newer text is visible over the second view");
  const fresh = new Engine(container, new RecordingHost(), DICT);
  fresh.restoreImage(engine.autosaveImage()!);
  assert.equal(fresh.textRow(6).slice(2, 25), "A caption written once.");
  assert.deepEqual(fresh.getPresentation(), engine.getPresentation());
  const again = new Engine(container, new RecordingHost(), DICT);
  again.restoreImage(fresh.autosaveImage()!);
  assert.deepEqual(
    again.getPresentation(),
    engine.getPresentation(),
    "a second resume keeps text and draw ages",
  );
  for (const e of [engine, fresh, again]) {
    e.flags[100] = 1;
    e.tick();
  }
  assert.deepEqual(mask(engine, 40), [0, 0, 0], "erase reveals the older A");
  assert.deepEqual(
    mask(engine, 80),
    [255, 255, 0],
    "erase drops the newer X pixels inside the old rectangle",
  );
  assert.deepEqual(fresh.getPresentation(), engine.getPresentation());
  assert.deepEqual(again.getPresentation(), engine.getPresentation());
});

for (const screen of [
  [{ kind: 255, value: 0 }],
  [{ kind: 5, value: 0 }],
  [{ kind: 2, value: 255 }],
]) {
  test(`invalid host replay ${JSON.stringify(screen)} leaves the running engine untouched`, () => {
    const source = new Engine(buildGame(), new RecordingHost(), DICT);
    source.tick();
    source.vars[90] = 123;
    const host = new RecordingHost();
    const engine = new Engine(buildGame(), host, DICT);
    engine.tick();
    engine.vars[90] = 9;
    const before = engine.serialize();
    const pixels = engine.getFrame().visual.slice();
    const text = engine.textCells.slice();
    const malformed = encodeHostImage(source.serialize(), screen);
    assert.throws(() => engine.restoreImage(malformed), /replay|picture resource/);
    assert.deepEqual(engine.serialize(), before);
    assert.deepEqual(engine.getFrame().visual, pixels);
    assert.deepEqual(engine.textCells, text);
  });
}

test("malformed host presentation is rejected without touching bytes or the running screen", () => {
  const engine = new Engine(buildGame(), new RecordingHost(), DICT);
  engine.tick();
  const original = engine.autosaveImage()!;
  const presentation = decodeHostImage(original).presentation;
  assert.ok(presentation, "host snapshots carry a validated presentation");
  const header = new DataView(original.buffer, original.byteOffset, original.byteLength);
  const pairCountAt = 38 + header.getUint32(34, true);
  const markerAt = pairCountAt + 2 + header.getUint16(pairCountAt, true) * 2;
  const textAt = markerAt + 1;
  const drawsAt = textAt + 8 + 1000 * 6;
  const before = engine.serialize();
  const pixels = engine.getFrame().visual.slice();
  const text = engine.textCells.slice();
  for (const corrupt of [
    (view: DataView) => view.setUint8(markerAt, 2),
    (view: DataView) => view.setFloat64(textAt, NaN, true),
    (view: DataView) => view.setUint32(textAt + 8 + 2000, presentation.seq + 1, true),
    (view: DataView) => view.setFloat64(drawsAt, presentation.seq + 1, true),
    (view: DataView) => view.setInt32(drawsAt + 16, 256, true),
  ]) {
    const bytes = original.slice();
    corrupt(new DataView(bytes.buffer));
    const untouched = bytes.slice();
    assert.throws(() => engine.restoreImage(bytes), /host autosave/);
    assert.deepEqual(bytes, untouched);
    assert.deepEqual(engine.serialize(), before);
    assert.deepEqual(engine.getFrame().visual, pixels);
    assert.deepEqual(engine.textCells, text);
  }
});

test("released autosave convention: unfixed priority is zero, counts come from the loaded view, and replay carries live priority", () => {
  // Host image bytes participate in released History fingerprints. Authentic
  // saves carry raw records; this convention must keep its separate meaning.
  const engine = new Engine(buildGame(), new RecordingHost(), DICT);
  engine.tick();
  engine.tick();
  // Default bands: baseline 120 gives 5 + floor((120 - 48) * 10 / 120) = 11.
  assert.equal(engine.screenObjects[0]!.priority, 11);
  const snapshot = engine.autosaveImage();
  assert.ok(snapshot);
  const record = decodeSave(decodeHostImage(snapshot).image, engine.profile).objects[0]!;
  assert.deepEqual(
    { priority: record.priority, loopCount: record.loopCount, celCount: record.celCount },
    { priority: 0, loopCount: 1, celCount: 1 },
    "the released host record convention: the loaded view has one loop with one cel",
  );
  assert.equal(
    engine.captureReplayState().objectExtras[0]!.priority,
    11,
    "the computed priority rides in objectExtras",
  );
});
