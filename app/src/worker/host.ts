/**
 * The EngineHost the interpreter sees. Every callback reads the context
 * directly or reaches another module through ctx.fns.
 */
import { openContainer } from "../../../src/container/container.ts";
import { HostWait, type EngineHost } from "../../../src/runtime/engine.ts";
import { rngDraw, takeSequenceWord } from "../../../src/runtime/rng.ts";
import { bytesToBase64 } from "../project/bytes.ts";
import { WORKER_SOUND_STREAM_NAMESPACE } from "../audio/soundTiming.ts";
import type { WorkerContext } from "./context.ts";

let workerSoundStreamHighWater = -1;

function allocateWorkerSoundStreamGeneration(): number {
  return ++workerSoundStreamHighWater;
}

export function createEngineHost(ctx: WorkerContext): EngineHost {
  let stream = allocateWorkerSoundStreamGeneration();
  let soundTick = 0;
  function clearInput(): void {
    const input = ctx.run.input;
    input.keyQueue.length = 0;
    input.deferredMovement.length = 0;
    input.inputBuffer.length = 0;
    input.deferredInput.length = 0;
    input.clickQueue.length = 0;
    if (input.sentence !== null) {
      input.sentence = null;
      ctx.fns.applyTraceChannel();
    }
  }

  const host: EngineHost = {
    randomByte() {
      // Live and replay share the interpreter's 16-bit RNG
      // (docs/fidelity.md, "Original RNG"): the recorded state in the
      // segment's boot (or an anchor's rng) reproduces the identical
      // sequence offline. A draw entering at zero reads the clock — an
      // external input — so live sessions record each reseed onto the
      // tape and history replays drain them back in draw order.
      const replay = ctx.replay.replay;
      const draw = rngDraw(ctx.run.rng.word, () => {
        if (replay === null) {
          // The port supplies the modern clock/entropy stand-in; only a
          // zero-state draw reads it. See docs/fidelity.md, "Host RNG policy".
          const policy = ctx.run.rng.policy;
          const word =
            (policy.kind === "sequence"
              ? takeSequenceWord(policy)
              : (ctx.ports.seedWord?.() ?? Math.floor(ctx.ports.now()))) & 0xffff;
          ctx.fns.historyRecord({ kind: "reseed", value: word });
          return word;
        }
        const recorded = ctx.replay.reseeds[ctx.replay.reseedCursor];
        if (recorded !== undefined) {
          ctx.replay.reseedCursor++;
          if (ctx.run.rng.policy.kind === "sequence") takeSequenceWord(ctx.run.rng.policy);
          return recorded;
        }
        if (ctx.replay.historyReplay)
          throw new Error(
            "Recorded reseed lane exhausted: replay drew a clock word missing from the recording.",
          );
        // A walkthrough replay has no recorded lane; the tick-derived
        // word keeps the scratch session deterministic.
        return ctx.run.rng.policy.kind === "sequence"
          ? takeSequenceWord(ctx.run.rng.policy)
          : replay.tick & 0xffff;
      });
      ctx.run.rng.word = draw.state;
      ctx.run.recording.recording?.tape.host(["random", draw.byte]);
      return draw.byte;
    },
    print(text) {
      if (ctx.run.recording.recording && ctx.run.recording.recording.printed.length < 16)
        ctx.run.recording.recording.printed.push(text.slice(0, 400));
      ctx.ports.presentation({ type: "print", text });
    },
    /**
     * The text surface is composited into every posted frame, so per-call
     * display/clear/text-mode mirrors are not shipped — they would only
     * duplicate bytes the next frame already carries.
     */
    displayAt() {},
    /**
     * Key wait for have.key busy loops, selectors and confirmations. Queued
     * keys answer synchronously; otherwise the engine suspends on the thrown
     * HostWait and the next key message delivers the answer — the worker keeps
     * serving application messages meanwhile.
     */
    waitKey() {
      const buffered = ctx.run.input.keyQueue.shift();
      if (buffered !== undefined) {
        ctx.run.recording.recording?.tape.host(["waitKey", buffered]);
        return buffered;
      }
      ctx.fns.setKeyWaiting(true);
      if (ctx.replay.replay) ctx.fns.postReplay("waitkey");
      throw new HostWait();
    },
    statusLine(text) {
      ctx.ports.presentation({ type: "status", text });
    },
    takeInputLine() {
      const line = ctx.run.input.inputBuffer.shift() ?? null;
      ctx.run.recording.recording?.tape.host(["line", line]);
      if (
        line !== null &&
        ctx.run.input.observeSentences &&
        ctx.run.projectAdmission &&
        ctx.run.engine?.inputEnabled &&
        !ctx.replay.replay
      ) {
        ctx.run.input.sentence = {
          engine: ctx.run.engine,
          text: line,
          room: ctx.run.engine.vars[0]!,
          matched: false,
          unknown: "",
          parsed: false,
        };
        ctx.fns.applyTraceChannel();
      }
      return line;
    },
    takeKeys() {
      const keys = ctx.run.input.keyQueue.splice(0);
      ctx.run.recording.recording?.tape.host(["keys", keys.slice()]);
      return keys;
    },
    restoreInputBoundary() {
      const input = ctx.run.input;
      const clear =
        ctx.replay.replay === null || (ctx.replay.historyReplay && ctx.replay.restoreClearsInput);
      if (clear) return clearInput();
      // Earlier histories drained only a batch containing deferred parser edits.
      if (input.deferredInput.length) {
        input.deferredInput.length = 0;
        input.inputBuffer.length = 0;
        input.keyQueue.length = 0;
      }
    },
    roomInputBoundary: clearInput,
    takePointerClicks() {
      const clicks = ctx.run.input.clickQueue.splice(0);
      // Recorded only when non-empty, so pre-click tapes stay byte-identical.
      if (clicks.length > 0)
        ctx.run.recording.recording?.tape.host([
          "clicks",
          clicks.map(([x, y]): [number, number] => [x, y]),
        ]);
      return clicks;
    },
    sampleJoystick() {
      const sample = ctx.run.input.joystick;
      if (ctx.run.input.joystickObserved)
        ctx.run.recording.recording?.tape.host([
          "joystick",
          sample === null ? null : { ...sample },
        ]);
      return sample;
    },
    prepareRoom(room, from) {
      if (!ctx.boot.authorRooms || !ctx.run.engine) return true;
      const container = openContainer(ctx.run.engine.containerFiles, {
        profile: ctx.run.engine.profile,
      });
      if (container.getResource("logic", room)) return true;
      // The agent's answer lands in deliverHostResponse, which applies the
      // patch and delivers true/false to the suspended new.room.
      return ctx.fns.postHostRequest("room", {
        room,
        from,
        edge: ctx.run.engine.vars[2],
        state: ctx.run.engine.readState(),
        objects: ctx.run.engine.readObjects(),
      });
    },
    /** 0x81/0xa2 show.obj: modal view popup (engine pauses on the open modal). */
    showObj(viewNum) {
      ctx.ports.presentation({ type: "showObj", viewNum });
    },
    // show.pri.screen and status (inventory) report through frame.modal; the
    // exploded view needs show.obj's view number, so that notice stays.
    /** 0x76 get.num: a host-request prompt; the engine suspends until answered. */
    promptNumber(prompt, row, col) {
      return ctx.fns.postHostRequest("getnum", { prompt, row, col });
    },
    /** 0x73 get.string: a host-request prompt; the engine suspends until answered. */
    promptString(prompt, maxLen, row, col) {
      return ctx.fns.postHostRequest("getstring", { prompt, maxLen, row, col });
    },
    /**
     * 0x7d save.game: the selector's directory listing is a host request; the
     * response's base64 images decode on delivery.
     */
    listSaveGames() {
      return ctx.fns.postHostRequest("saveList", {});
    },
    get promptSaveDescription() {
      // Walkthrough replays drive the save dialog with recorded key presses,
      // so the engine's own in-dialog editor must run: a DOM prompt can never
      // be answered by a recorded key, only by an explicit answer action. A
      // history replay keeps the live path — its stream carries the answer.
      if (ctx.replay.replay && !ctx.replay.historyReplay) return undefined;
      return (initial: string, maxLen: number, row: number, col: number) =>
        ctx.fns.postHostRequest("saveDescription", { initial, maxLen, row, col });
    },
    saveGame(bytes, slot = 1) {
      // The main thread owns localStorage; the image travels as base64.
      return ctx.fns.postHostRequest("saveWrite", {
        slot,
        image: bytesToBase64(bytes),
        amigaRegion: ctx.run.engine?.amigaRegion ?? "ntsc",
      });
    },
    /** 0x7e restore.game: the save lookup is a host request; null = cancelled. */
    restoreGame(slot = 1) {
      return ctx.fns.postHostRequest("restore", { slot });
    },
    /** 0x90 log / 0x87 show.mem: debug log stream. */
    logText(text) {
      ctx.ports.presentation({ type: "log", text });
    },
    /** 0x8d version: modal WindowPrint banner (docs/fidelity.md F-OPCORE-07). */
    versionString() {
      const value = ctx.run.engine
        ? ctx.run.engine.defaultVersionBanner()
        : "Adventure Game Interpreter\n      Version 2.936";
      ctx.run.recording.recording?.tape.host(["version", value]);
      return value;
    },
    quit() {
      ctx.fns.historyEnd("quit");
      ctx.fns.stopTimers();
      // A replay (a walkthrough, the history timeline) plays a recording to
      // its last frame; only a live game's quit sends the player Home.
      if (!ctx.replay.replay) ctx.ports.presentation({ type: "quit" });
    },
    /** Playback state only; the engine emits scheduled audio commands separately. */
    playSound(soundNum) {
      stream = allocateWorkerSoundStreamGeneration();
      soundTick = 0;
      ctx.ports.presentation({ type: "sound", soundNum });
    },
    soundDevice() {
      ctx.run.recording.recording?.tape.host(["soundDevice", ctx.boot.selectedSoundDevice]);
      return ctx.boot.selectedSoundDevice;
    },
    soundTickOutput(outputs, complete) {
      ctx.ports.presentation({
        type: "soundTick",
        stream: { namespace: WORKER_SOUND_STREAM_NAMESPACE, generation: stream },
        tick: soundTick++,
        ...(ctx.run.engine?.profile.frameTiming === "amiga-vblank"
          ? { amigaRegion: ctx.run.engine.amigaRegion, hz: ctx.run.engine.timing.soundHz }
          : {}),
        outputs,
        complete,
      });
    },
    soundOutput(output) {
      ctx.ports.presentation({ type: "soundOutput", output });
    },
    /** 0x64 stop.sound: silence playback on the main thread. */
    stopSound() {
      stream = allocateWorkerSoundStreamGeneration();
      soundTick = 0;
      ctx.ports.presentation({ type: "stopSound" });
    },
  };
  return new Proxy(host, {
    get(target, key) {
      if (key === "prepareRoom" && !ctx.boot.authorRooms) return undefined;
      return Reflect.get(target, key);
    },
  });
}
