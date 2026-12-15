import { test } from "node:test";
import assert from "node:assert/strict";
import { Engine, HostWait, type EngineHost } from "../src/runtime/engine.ts";
import { createContainer, openContainer } from "../src/container/container.ts";
import { assembleLogic } from "../src/logic/assembler.ts";
import {
  asReleasedHostImage,
  decodeHostImage,
  encodeHostImage,
  hostImageVersion,
} from "../src/runtime/persistence.ts";
import { validateEngineReplayState } from "../src/runtime/replayState.ts";
import { PROFILES } from "../src/runtime/profile.ts";
import { buildView } from "../src/view/view.ts";
import { OperationRecorder } from "../src/agent/recordedReplay.ts";
import { playtestRoom } from "../src/agent/playtest.ts";
import { buildObjectFile, createAgentSessionState } from "../src/agent/agentState.ts";

/**
 * Checkpoints at parked boundaries (docs/fidelity.md parked-host-waits). A
 * pass suspended behind a window or a have.key wait is a resumable state:
 * the host autosave serializes the parked continuation, and a restore
 * resumes the identical instruction instead of starting a fresh pass.
 * Prompts, the selector, confirmations and room authoring hold a live host
 * request — they stay non-snapshot points.
 */

/** Every interaction service suspends; keys arrive through a scripted queue. */
class SuspendingHost implements EngineHost {
  keys: number[] = [];

  print(): void {}
  displayAt(): void {}
  statusLine(): void {}
  takeInputLine(): string | null {
    return null;
  }
  takeKeys(): number[] {
    return this.keys.splice(0);
  }
  waitKey(): number {
    throw new HostWait();
  }
  promptString(): string {
    throw new HostWait();
  }
  promptNumber(): number {
    throw new HostWait();
  }
  listSaveGames(): { slot: number; bytes: Uint8Array }[] {
    throw new HostWait();
  }
  promptSaveDescription(): string | null {
    throw new HostWait();
  }
  saveGame(): boolean {
    throw new HostWait();
  }
  restoreGame(): Uint8Array | null {
    throw new HostWait();
  }
}

// Blue box outline (10,10)-(60,40), filled, plus a priority line at y=150.
const PICTURE_1 = new Uint8Array([
  0xf0, 0x01, 0xf6, 10, 10, 60, 10, 60, 40, 10, 40, 10, 10, 0xf8, 30, 20, 0xf1, 0xf2, 0x05, 0xf6, 0,
  150, 159, 150, 0xf3, 0xff,
]);

/**
 * A two-logic game: logic 0 enters room 1 once, logic 1 draws a picture on
 * the new-room flag so the autosave's snapshot guard has a room to resume —
 * then runs `body` every pass.
 */
function gameWith(body: string) {
  const container = createContainer();
  container.putResource("picture", 1, PICTURE_1);
  container.putResource(
    "logic",
    0,
    assembleLogic(
      `if (!isset(f200)) { set(f200); assignn(v0, 1); new.room.v(v0); } call.v(v0); return;`,
      { dictionary: new Map() },
    ).payload,
  );
  container.putResource(
    "logic",
    1,
    assembleLogic(
      `#message 1 "Hello"
       if (isset(f5)) { assignn(v50, 1); load.pic(v50); draw.pic(v50); show.pic(); }
       ${body}
       return;`,
      { dictionary: new Map() },
    ).payload,
  );
  return container;
}

for (const capture of ["autosave", "recording", "authoring"] as const) {
  test(`${capture}: a post-restart load cannot authorize a checkpoint that loses the retained picture`, () => {
    const container = createContainer();
    container.putResource("picture", 1, PICTURE_1);
    container.putResource("picture", 2, Uint8Array.of(0xf0, 2, 0xf8, 0, 0, 0xff));
    container.putResource("view", 3, Uint8Array.of(0, 0, 1, 0, 0, 7, 0, 1, 3, 0, 1, 1, 0, 0x51, 0));
    container.putResource(
      "logic",
      0,
      assembleLogic(
        `
      if (isset(f6)) {
        load.view(3);
        print("A new adventure awaits");
        assignn(v50, 2); load.pic(v50); draw.pic(v50); show.pic();
        print("The replacement room");
        return;
      }
      if (equaln(v80, 1)) { set(f16); restart.game(); }
      if (!isset(f200)) {
        set(f200); assignn(v50, 1); load.pic(v50); draw.pic(v50); show.pic();
        load.view(3); animate.obj(o1); set.view(o1, 3); position(o1, 73, 91); draw(o1);
      }
      return;
    `,
        { dictionary: new Map() },
      ).payload,
    );
    const engineHost = new SuspendingHost();
    const engine = new Engine(container, engineHost, new Map());
    const imageOf = () =>
      capture === "autosave"
        ? engine.autosaveImage()
        : engine.recordingImage(capture === "authoring");
    const checkPixels = (image: Uint8Array) => {
      const fresh = new Engine(container, new SuspendingHost(), new Map());
      fresh.restoreImage(image, { preservePresentation: true });
      assert.deepEqual(
        fresh.getFrame().visual,
        engine.getFrame().visual,
        "all picture pixels survive",
      );
      assert.deepEqual(fresh.textCells, engine.textCells, "all text cells survive");
      if (capture !== "autosave") {
        fresh.restoreReplayState(engine.captureReplayState(capture === "authoring"));
        assert.deepEqual(
          fresh.getFrame().visual,
          engine.getFrame().visual,
          "recorded picture pixels survive",
        );
        assert.deepEqual(fresh.textCells, engine.textCells, "recorded text survives");
      }
    };
    engine.tick();
    engine.vars[80] = 1;
    engine.tick();
    assert.equal(engine.modalKind, "print");
    assert.equal(engine.getFrame().visual[20 * 160 + 30], 1, "the blue room remains visible");
    assert.equal(
      engine.getFrame().visual[91 * 160 + 73],
      5,
      "the old actor remains on the picture",
    );
    // Capturing the retained display is allowed only if it can be restored
    // exactly. Deferring until a replacement draw is also safe.
    const retained = imageOf();
    if (retained) checkPixels(retained);
    else assert.throws(() => engine.captureReplayState(capture === "authoring"), /resumable/);

    engineHost.keys.push(13);
    engine.tick();
    assert.equal(engine.modalKind, "print");
    assert.equal(engine.getFrame().visual[20 * 160 + 30], 2);
    const replacement = imageOf();
    assert.ok(replacement, "the first fully reconstructable replacement is capturable");
    checkPixels(replacement);
  });
}

test("autosave while a print window is up round-trips the window and the pass", () => {
  const container = gameWith(`increment(v60);\nprint(1);\nassignn(v101, 7);`);
  const engine = new Engine(container, new SuspendingHost(), new Map());
  engine.tick();
  assert.equal(engine.modalKind, "print", "the window is up");
  assert.equal(engine.continuationPending, true, "the pass is parked");
  const image = engine.autosaveImage();
  assert.notEqual(image, null, "a parked window snapshots");
  const surface = engine.textCells.slice();
  assert.equal(engine.vars[60], 1);
  assert.equal(engine.vars[101], 0, "the instruction after print has not run");

  const restored = new Engine(container, new SuspendingHost(), new Map());
  restored.restoreImage(image!);
  assert.equal(restored.modalKind, "print", "the parked window is restored");
  assert.equal(restored.continuationPending, true, "the pass is still parked");
  assert.equal(restored.vars[60], 1);
  assert.equal(restored.vars[101], 0, "the suspended instruction has not run yet");
  assert.deepEqual(restored.textCells, surface, "the window is drawn identically");

  const restoredHost = new SuspendingHost();
  const resumed = new Engine(container, restoredHost, new Map());
  resumed.restoreImage(image!);
  restoredHost.keys.push(13); // Enter acknowledges the window
  resumed.tick();
  assert.equal(resumed.modalKind, null, "Enter drained the restored window");
  assert.equal(resumed.vars[101], 7, "the parked pass resumed at its instruction");
  assert.equal(resumed.vars[60], 1, "nothing before the window re-ran");
});

test("a parked have.key round-trips and resumes with the delivered key once", () => {
  const container = gameWith(`
    increment(v60);
    wait: if (!have.key()) { goto wait; }
    assignv(v100,v19);
    assignn(v101, 7);
  `);
  const engine = new Engine(container, new SuspendingHost(), new Map());
  engine.tick();
  assert.equal(engine.hostInteraction?.kind, "key");
  const image = engine.autosaveImage();
  assert.notEqual(image, null, "a parked key wait snapshots");

  const restored = new Engine(container, new SuspendingHost(), new Map());
  restored.restoreImage(image!);
  assert.equal(restored.hostInteraction?.kind, "key", "the wait restores armed");
  assert.equal(restored.awaitingKey, true);

  restored.deliverHostAnswer(0x62);
  restored.tick();
  assert.equal(restored.vars[100], 0x62, "the delivered key reached the resumed IF");
  assert.equal(restored.vars[60], 1, "the resumed pass did not re-run earlier actions");
  assert.equal(restored.vars[101], 7, "execution continued past the resumed IF");
});

test("a continuation keyed on changed logic bytes is dropped and the windows peel", () => {
  const container = gameWith(`
    increment(v60);
    if (equaln(v60, 2)) { print(1); }
    assignn(v101, 7);
  `);
  const engine = new Engine(container, new SuspendingHost(), new Map());
  engine.tick(); // room draws; v60 = 1, no window yet
  const preWindow = engine.textCells.slice();
  engine.tick(); // v60 = 2: the print parks the pass
  assert.equal(engine.modalKind, "print");
  const image = engine.autosaveImage()!;

  const restored = new Engine(container, new SuspendingHost(), new Map());
  // An authored patch between snapshot and resume supersedes the parked
  // pass's bytecode: the continuation drops, the windows peel back onto the
  // snapshot's surface, and the next tick starts a fresh pass. Logic 1 holds
  // the parked print frame, so its new bytes key the continuation stale.
  restored.patchResources([
    { kind: "logic", num: 1, payload: assembleLogic("return;", { dictionary: new Map() }).payload },
  ]);
  restored.restoreImage(image);
  assert.equal(restored.modalKind, null, "no phantom window survives the peel");
  assert.equal(restored.continuationPending, false, "no stale pass resumes");
  assert.deepEqual(
    restored.textCells.slice(),
    preWindow,
    "the cells under the former window match the pre-window surface",
  );
});

test("an unrelated logic patch keeps the continuation resumable across a reload", () => {
  const engine = new Engine(
    gameWith(`increment(v60);\nprint(1);\nassignn(v101, 7);`),
    new SuspendingHost(),
    new Map(),
  );
  // The patch generation moves, but no parked frame references logic 5.
  engine.patchResources([
    { kind: "logic", num: 5, payload: assembleLogic("return;", { dictionary: new Map() }).payload },
  ]);
  engine.tick();
  assert.equal(engine.modalKind, "print", "the window is up");
  const image = engine.autosaveImage()!;

  // A fresh engine boots from the same on-disk files: identical logic bytes,
  // so the parked pass is still the identical instruction to resume.
  const restoredHost = new SuspendingHost();
  const restored = new Engine(openContainer(engine.containerFiles), restoredHost, new Map());
  restored.restoreImage(image);
  assert.equal(restored.modalKind, "print", "the parked window survived the reload");
  assert.equal(restored.continuationPending, true, "the pass is still parked");

  restoredHost.keys.push(13);
  restored.tick();
  assert.equal(restored.vars[101], 7, "the parked pass resumed at its instruction");
  assert.equal(restored.vars[60], 1, "nothing before the window re-ran");
});

test("prompts, selectors and confirmations remain non-snapshot points", () => {
  const stringPrompt = new Engine(
    gameWith(`#message 2 "Name?"\nget.string(s1, 2, 0, 0, 10);`),
    new SuspendingHost(),
    new Map(),
  );
  stringPrompt.tick();
  assert.equal(stringPrompt.hostInteraction?.kind, "getstring");
  assert.equal(stringPrompt.autosaveImage(), null);

  const selector = new Engine(gameWith(`save.game();`), new SuspendingHost(), new Map());
  selector.tick();
  assert.equal(selector.hostInteraction?.kind, "saveDialog");
  assert.equal(selector.autosaveImage(), null);

  const confirm = new Engine(gameWith(`quit(0);`), new SuspendingHost(), new Map());
  confirm.tick();
  assert.equal(confirm.hostInteraction?.kind, "confirm");
  assert.equal(confirm.autosaveImage(), null);
});

test("a recording started on a parked key wait replays the delivered key", () => {
  const state = createAgentSessionState();
  state.objectPayload = buildObjectFile([], state.profile, 20);
  state.container.putResource("picture", 1, PICTURE_1);
  state.container.putResource(
    "logic",
    0,
    assembleLogic(`if (!isset(f200)) { set(f200); new.room(1); } call(1); return;`, {
      dictionary: new Map(),
    }).payload,
  );
  state.container.putResource(
    "logic",
    1,
    assembleLogic(
      `if (isset(f5)) { assignn(v50, 1); load.pic(v50); draw.pic(v50); show.pic(); }
       increment(v60);
       wait: if (!have.key()) { goto wait; }
       assignv(v100,v19);
       assignn(v101, 7);
       return;`,
      { dictionary: new Map() },
    ).payload,
  );
  const tape = new OperationRecorder();
  const host = new (class extends SuspendingHost {
    // Host calls record into the open tick exactly as the worker's host does.
    override takeKeys(): number[] {
      const batch = this.keys.splice(0);
      tape.host(["keys", batch]);
      return batch;
    }
    override takeInputLine(): string | null {
      tape.host(["line", null]);
      return null;
    }
  })();
  const engine = new Engine(openContainer(state.getFiles()), host);
  engine.tick();
  assert.equal(engine.awaitingKey, true, "parked on the key wait");

  // The worker's record-start pair captures the armed wait; the arriving key
  // then records its delivery inside the tick it resumes.
  const image = engine.recordingImage()!;
  const initial = engine.captureReplayState();
  tape.run("tick", () => {
    tape.host(["waitKey", 0x62]);
    engine.deliverHostAnswer(0x62);
    engine.tick();
  });

  const result = playtestRoom(
    state,
    {
      room: 1,
      steps: [],
      expect: {
        vars: [
          { id: 100, value: 0x62 },
          { id: 101, value: 7 },
          { id: 60, value: 1 },
        ],
      },
    },
    { setupImage: image, replay: { state: initial, operations: tape.operations } },
  );
  assert.equal(result.success, true, result.error ?? result.message ?? "");
});

test("a malformed continuation is rejected without mutating the engine", () => {
  const engine = new Engine(gameWith(`increment(v60);`), new SuspendingHost(), new Map());
  engine.tick();
  const state = JSON.parse(JSON.stringify(engine.captureReplayState())) as Record<string, unknown>;
  const before = engine.serialize();

  state["continuation"] = {
    frames: [{ logic: 0, pc: 70000, hash: 0 }],
    modals: [],
    persistentWindow: null,
    keyWait: null,
  };
  assert.throws(() => engine.restoreReplayState(state), /Replay state/);

  state["continuation"] = {
    frames: [],
    modals: [{ kind: "bogus" }],
    persistentWindow: null,
    keyWait: null,
  };
  assert.throws(() => engine.restoreReplayState(state), /Replay state/);
  assert.deepEqual(engine.serialize(), before, "rejection left the state untouched");
});

test("2.411 persistent window partially erased by view restores identical border pixels before show.pic closes it", () => {
  const container = createContainer();
  container.putResource("picture", 1, PICTURE_1);
  // 1x1 opaque cel (color 2, transparent 15) so position(o1, 72, 76) covers 320x200 pixels
  // (144, 84) and (145, 84) on the red top border bar of print("Hi").
  const viewPayload = new Uint8Array([0, 0, 1, 0, 0, 7, 0, 1, 3, 0, 1, 1, 0x0f, 0x21, 0x00]);
  container.putResource("view", 1, viewPayload);
  container.putResource(
    "logic",
    0,
    assembleLogic(
      `if (!isset(f200)) { set(f200); assignn(v0, 1); new.room.v(v0); } call.v(v0); return;`,
      { dictionary: new Map() },
    ).payload,
  );
  container.putResource(
    "logic",
    1,
    assembleLogic(
      `#message 2 "Hi"
       if (isset(f5)) {
         assignn(v50, 1); load.pic(v50); draw.pic(v50); show.pic();
         load.view(1); animate.obj(o1); set.view(o1, 1); position(o1, 72, 76); draw(o1);
         set(f15); print(2);
         erase(o1);
         wait: if (!have.key()) { goto wait; }
         show.pic();
         assignn(v102, 9);
       }
       return;`,
      { dictionary: new Map() },
    ).payload,
  );

  // Uninterrupted run: park on have.key, then deliver key and run show.pic().
  const liveHost = new SuspendingHost();
  const live = new Engine(container, liveHost, new Map(), { profile: "2.411" });
  live.tick();
  assert.equal(live.awaitingKey, true);
  assert.equal(live.getPresentation().windowOverlay[84 * 320 + 144], 0);
  assert.equal(live.getPresentation().windowOverlay[84 * 320 + 145], 0);
  assert.equal(live.getPresentation().windowOverlay[84 * 320 + 146], 5);
  const checkpointImage = live.autosaveImage()!;
  assert.notEqual(checkpointImage, null);
  const recordingImage = live.recordingImage()!;
  assert.notEqual(recordingImage, null);
  const checkpointReplay = JSON.parse(JSON.stringify(live.captureReplayState()));

  live.deliverHostAnswer(0x20);
  live.tick();
  assert.equal(live.vars[102], 9);

  // Restored from host autosave checkpoint, then resumed into show.pic().
  const fromAutosave = new Engine(container, new SuspendingHost(), new Map(), { profile: "2.411" });
  fromAutosave.restoreImage(checkpointImage);
  assert.equal(fromAutosave.getPresentation().windowOverlay[84 * 320 + 144], 0);
  assert.equal(fromAutosave.getPresentation().windowOverlay[84 * 320 + 145], 0);
  assert.equal(fromAutosave.getPresentation().windowOverlay[84 * 320 + 146], 5);
  fromAutosave.deliverHostAnswer(0x20);
  fromAutosave.tick();
  assert.equal(fromAutosave.vars[102], 9);
  // 2.411 supports persistent print; show.pic then closes the entire window
  // (docs/fidelity.md "Print handler output modes"). Both the erased
  // (144, 84) and adjacent red border (146, 84) are transparent afterwards.
  const liveOverlay = live.getPresentation().windowOverlay;
  const autoOverlay = fromAutosave.getPresentation().windowOverlay;
  assert.equal(liveOverlay[84 * 320 + 144], 0);
  assert.equal(liveOverlay[84 * 320 + 146], 0);
  assert.equal(autoOverlay[84 * 320 + 144], 0);
  assert.equal(autoOverlay[84 * 320 + 146], 0);
  assert.deepEqual(
    fromAutosave.getFrame().visual,
    live.getFrame().visual,
    "autosave checkpoint + show.pic visual frame matches uninterrupted execution",
  );
  assert.deepEqual(
    autoOverlay,
    liveOverlay,
    "autosave checkpoint + show.pic text overlay matches uninterrupted execution",
  );

  // Restored from recording image + replay state, then resumed into show.pic().
  const fromReplay = new Engine(container, new SuspendingHost(), new Map(), { profile: "2.411" });
  fromReplay.restoreImage(recordingImage);
  fromReplay.restoreReplayState(checkpointReplay);
  assert.equal(fromReplay.getPresentation().windowOverlay[84 * 320 + 144], 0);
  assert.equal(fromReplay.getPresentation().windowOverlay[84 * 320 + 145], 0);
  assert.equal(fromReplay.getPresentation().windowOverlay[84 * 320 + 146], 5);
  fromReplay.deliverHostAnswer(0x20);
  fromReplay.tick();
  assert.equal(fromReplay.vars[102], 9);
  const replayOverlay = fromReplay.getPresentation().windowOverlay;
  assert.equal(replayOverlay[84 * 320 + 144], 0);
  assert.equal(replayOverlay[84 * 320 + 146], 0);
  assert.deepEqual(
    fromReplay.getFrame().visual,
    live.getFrame().visual,
    "replay state restore + show.pic visual frame matches uninterrupted execution",
  );
  assert.deepEqual(
    replayOverlay,
    liveOverlay,
    "replay state restore + show.pic text overlay matches uninterrupted execution",
  );
});

test("2.411 add.to.pic clears window-border overlay only on painted pixels, keeping adjacent (146,84) red", () => {
  const container = createContainer();
  container.putResource("picture", 1, PICTURE_1);
  // 1x1 opaque cel (color 2, transparent 15).
  const viewPayload = new Uint8Array([0, 0, 1, 0, 0, 7, 0, 1, 3, 0, 1, 1, 0x0f, 0x21, 0x00]);
  container.putResource("view", 1, viewPayload);
  container.putResource(
    "logic",
    0,
    assembleLogic(
      `if (!isset(f200)) { set(f200); assignn(v0, 1); new.room.v(v0); } call.v(v0); return;`,
      { dictionary: new Map() },
    ).payload,
  );
  container.putResource(
    "logic",
    1,
    assembleLogic(
      `#message 2 "Hi"
       if (isset(f5)) {
         assignn(v50, 1); load.pic(v50); draw.pic(v50); show.pic();
         load.view(1);
         set(f15); print(2);
         add.to.pic(1, 0, 0, 72, 76, 15, 4);
       }
       return;`,
      { dictionary: new Map() },
    ).payload,
  );

  const engine = new Engine(container, new SuspendingHost(), new Map(), { profile: "2.411" });
  engine.tick();
  const overlay = engine.getPresentation().windowOverlay;
  // Picture pixel (72, 76) covers 320x200 screen pixels (144, 84) and (145, 84) only.
  // Adjacent border pixel (146, 84) in the same 8x8 text cell must remain red (5 = EGA 4 + 1).
  assert.equal(overlay[84 * 320 + 144], 0);
  assert.equal(overlay[84 * 320 + 145], 0);
  assert.equal(overlay[84 * 320 + 146], 5);
});

test("a nonblocking window resumes with holes in its frame and in the caption it covers", () => {
  const container = gameWith(`
    if (isset(f5)) {
      configure.screen(0, 23, 24);
      display(4, 5, "AB");
      load.view(1); add.to.pic(1, 0, 0, 20, 32, 15, 4);
      set(f15); print.at("Hi", 4, 5, 6);
      add.to.pic(1, 0, 0, 20, 28, 15, 4);
      add.to.pic(1, 0, 0, 22, 32, 15, 4);
    }
    if (isset(f33)) { close.window(); increment(v60); }`);
  container.putResource(
    "view",
    1,
    buildView({ loops: [{ cels: [{ width: 1, height: 1, pixels: [3] }] }] }),
  );
  let canSaveWhilePrinting: boolean | undefined;
  const host = Object.assign(new SuspendingHost(), {
    print() {
      canSaveWhilePrinting = original.autosaveImage() !== null;
    },
  });
  const original = new Engine(container, host, new Map());
  original.tick();
  assert.equal(canSaveWhilePrinting, false, "printing a window mid-pass is not a checkpoint");
  assert.equal(original.continuationPending, false);
  assert.equal(original.modalOpen, true);
  const row = (engine: Engine, y: number, x: number, width: number) => {
    const at = y * 320 + x;
    return [...engine.getPresentation().windowOverlay.subarray(at, at + width)];
  };
  assert.deepEqual(row(original, 28, 40, 4), [0, 0, 5, 5]);
  assert.deepEqual(row(original, 32, 40, 8), [0, 0, 0, 0, 255, 255, 0, 0]);

  const image = original.autosaveImage();
  assert.ok(image, "a persistent window can be saved between logic passes");
  assert.equal(asReleasedHostImage(image), null);
  const { image: save, screen, presentation, continuation } = decodeHostImage(image);
  assert.ok(continuation?.persistentWindow);
  const withoutStack = encodeHostImage(save, screen!, presentation, {
    ...continuation,
    keyWait: { condPc: 0, outcomes: [], haveKeyPolls: 0 },
  });
  assert.throws(() => decodeHostImage(withoutStack), /key wait requires a logic frame/);
  const futureWindow = structuredClone(continuation);
  futureWindow.persistentWindow!.window!.seq = presentation!.seq + 1;
  assert.throws(
    () => original.restoreImage(encodeHostImage(save, screen!, presentation, futureWindow)),
    /persistent window stamp exceeds its sequence/,
  );
  assert.deepEqual(original.autosaveImage(), image, "a malformed image leaves the game intact");
  const resumed = new Engine(container, new SuspendingHost(), new Map());
  resumed.restoreImage(image);
  assert.equal(resumed.continuationPending, false);
  assert.equal(resumed.modalOpen, true);
  assert.equal(resumed.textRow(4).slice(5, 7), "Hi");
  assert.deepEqual(row(resumed, 28, 40, 4), [0, 0, 5, 5]);
  assert.deepEqual(row(resumed, 32, 40, 8), [0, 0, 0, 0, 255, 255, 0, 0]);

  const recording = original.recordingImage();
  assert.ok(recording);
  resumed.restoreImage(recording, { preservePresentation: true });
  resumed.restoreReplayState(original.captureReplayState());
  assert.deepEqual(resumed.recordingImage(), recording);
  resumed.flags[33] = 1;
  resumed.tick();
  assert.equal(resumed.vars[60], 1, "the next tick starts a fresh logic pass");
  assert.equal(resumed.modalOpen, false);
  assert.equal(resumed.textRow(4).slice(5, 7), "AB");
  assert.deepEqual(row(resumed, 32, 40, 8), [255, 255, 0, 0, 0, 0, 0, 0]);
});

test("a nonblocking window can cover the parser row across reload", () => {
  const container = gameWith(`
    if (isset(f5)) {
      configure.screen(0, 4, 0);
      accept.input();
      set(f15); print.at("Hi", 4, 5, 6);
    }`);
  const host = new SuspendingHost();
  const original = new Engine(container, host, new Map());
  const resumed = new Engine(container, new SuspendingHost(), new Map());
  original.tick();
  const before = original.getPresentation();
  assert.equal(original.textRow(4).slice(5, 7), "Hi");
  resumed.restoreImage(original.autosaveImage()!);
  assert.equal(resumed.textRow(4).slice(5, 7), "Hi");
  assert.deepEqual(resumed.getPresentation().windowOverlay, before.windowOverlay);

  host.keys.push(0x61);
  original.tick();
  assert.equal(original.inputEdit, "a");
  resumed.restoreImage(original.autosaveImage()!);
  assert.equal(resumed.inputEdit, "");
  assert.equal(resumed.textRow(4).includes("a"), false, "reload clears the pending parser edit");
});

test("show.pic preserves a persistent window and the holes in its saved text across a checkpoint", () => {
  const container = createContainer();
  container.putResource("picture", 0, Uint8Array.of(0xff));
  container.putResource(
    "view",
    1,
    buildView({ loops: [{ cels: [{ width: 1, height: 1, pixels: [3] }] }] }),
  );
  container.putResource(
    "logic",
    0,
    assembleLogic(
      `
      configure.screen(0, 23, 24);
      load.pic(v0); draw.pic(v0); overlay.pic(v0); show.pic();
      display(4, 5, "AB");
      load.view(1); add.to.pic(1, 0, 0, 20, 32, 15, 4);
      set(f15); print.at("Hi", 4, 5, 6);
      add.to.pic(1, 0, 0, 22, 32, 15, 4);
      overlay.pic(v0); show.pic();
      wait: if (!have.key()) { goto wait; }
      reset(f15); print.at("Continue", 19, 1, 15); return;`,
      { dictionary: new Map(), profile: PROFILES["amiga-2.082"] },
    ).payload,
  );
  const host = new SuspendingHost();
  const engine = new Engine(container, host, undefined, { profile: "amiga-2.082" });
  engine.tick();
  assert.equal(engine.awaitingKey, true);
  const image = engine.autosaveImage();
  assert.ok(image);
  assert.equal(hostImageVersion(image), 2);
  assert.equal(asReleasedHostImage(image), null);
  const at = 32 * 320 + 40;
  const pixels = (source: Engine) =>
    Array.from(source.getPresentation().windowOverlay.subarray(at, at + 8));
  assert.deepEqual(
    pixels(engine),
    [0, 0, 0, 0, 255, 255, 0, 0],
    "the visible window retains its own hole",
  );
  const replay = validateEngineReplayState(engine.captureReplayState());
  const resumedHost = new SuspendingHost();
  const resumed = new Engine(container, resumedHost, undefined, { profile: "amiga-2.082" });
  resumed.restoreImage(image, { preservePresentation: true });
  resumed.restoreReplayState(replay);
  assert.deepEqual(resumed.getPresentation(), engine.getPresentation());
  assert.deepEqual(resumed.autosaveImage(), image, "a resumed checkpoint keeps its fingerprint");
  engine.deliverHostAnswer(13);
  resumed.deliverHostAnswer(13);
  engine.tick();
  resumed.tick();
  assert.equal(resumed.textRow(4).slice(5, 7), "AB");
  assert.deepEqual(
    pixels(resumed),
    [255, 255, 0, 0, 0, 0, 0, 0],
    "closing restores the saved caption's own hole",
  );
  assert.deepEqual(resumed.getPresentation(), engine.getPresentation());
  const decoded = decodeHostImage(image);
  assert.ok(decoded.continuation?.persistentWindow?.pixelCover);
  const malformedRect = structuredClone(replay);
  malformedRect.continuation!.persistentWindow!.pixelCover = "ffffffff";
  assert.throws(() => validateEngineReplayState(malformedRect), /pixel cover dimensions/);
  const invalidStamp = structuredClone(decoded.continuation);
  invalidStamp.persistentWindow!.written[0] = decoded.presentation!.seq + 1;
  const invalidContinuation = encodeHostImage(
    decoded.image,
    decoded.screen!,
    decoded.presentation,
    invalidStamp,
  );
  assert.throws(
    () => decodeHostImage(invalidContinuation),
    /saved text stamp exceeds its sequence/,
  );
  const masksOnly = encodeHostImage(decoded.image, decoded.screen!, decoded.presentation);
  assert.equal(asReleasedHostImage(masksOnly), null, "active coverage alone requires host v2");
  const noMasks = encodeHostImage(decoded.image, decoded.screen!, {
    ...decoded.presentation!,
    pixelCover: new Uint32Array(1000),
  });
  assert.ok(asReleasedHostImage(noMasks));
  for (const invalid of [[1, 999], [1, 1001], [1, 0], [0x100000000, 1000], [0, 1000], "1"]) {
    const metadata = new TextEncoder().encode(JSON.stringify({ pixelCover: invalid }));
    const malformed = new Uint8Array(noMasks.length + metadata.length);
    malformed.set(noMasks);
    malformed.set(metadata, noMasks.length);
    assert.throws(() => decodeHostImage(malformed), /pixel cover/);
  }
});
