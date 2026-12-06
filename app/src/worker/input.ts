/**
 * Player-input intake: queued keys, deferred walking movement, the parser
 * line buffer and the suspended key wait. Pure functions of the worker
 * context — importable under Node for unit tests.
 */
import { AGI_KEY, DIRECTION_KEYS, NAV_KEYS, isJoystickSample } from "../../../src/runtime/keys.ts";
import type { Inbound, WorkerContext } from "./context.ts";

/** A screen object's drawn box in 320x200 frame pixels; right and bottom are exclusive. */
export interface FrameBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * Frame pixels are taller than wide on the 4:3 screen (320x200 shown at
 * 4:3), so a row counts 1.2 columns when judging which way a tap points.
 */
const ROW_ASPECT = 1.2;

/**
 * The AGI direction (1 north … 8 northwest, clockwise) whose 45-degree
 * sector, centred on ego as the player sees it, holds the tap; 0 for a tap
 * on ego itself. Each sector spans ±22.5 degrees, so a tap that is mostly
 * sideways or mostly up/down reads as the plain arrow.
 */
export function tapDirection(ego: FrameBox, x: number, y: number): number {
  if (x >= ego.left && x < ego.right && y >= ego.top && y < ego.bottom) return 0;
  const dx = x - (ego.left + ego.right) / 2;
  const dy = (y - (ego.top + ego.bottom) / 2) * ROW_ASPECT;
  // Clockwise degrees from north: 0 north, 90 east, 180 south, 270 west.
  const degrees = (Math.atan2(dx, -dy) * 180) / Math.PI;
  const sector = Math.round(((degrees + 360) % 360) / 45) % 8;
  return sector + 1;
}

export function createInput(ctx: WorkerContext) {
  function setKeyWaiting(waiting: boolean): void {
    if (waiting === ctx.run.input.keyWaiting) return;
    ctx.run.input.keyWaiting = waiting;
    ctx.ports.presentation({ type: "waitingForKey", waiting });
  }

  function flushDeferredMovement(): void {
    if (
      !ctx.run.engine ||
      !ctx.run.owner.active ||
      ctx.run.engine.modalKind !== null ||
      ctx.run.engine.continuationPending ||
      ctx.fns.debugStoppedHeld()
    )
      return;
    for (const key of ctx.run.input.deferredMovement.splice(0)) {
      if (key === 0) {
        if (ctx.run.recording.recording)
          ctx.run.recording.recording.tape.run("release", () =>
            ctx.run.engine!.releaseTrackedKey(true),
          );
        else ctx.run.engine.releaseTrackedKey(true);
      } else ctx.run.input.keyQueue.push(key);
    }
    // Keys flushed while an interaction is parked still feed its key wait.
    deliverQueuedKey();
  }

  /**
   * A queued key answers a parked key wait: no host request was ever posted
   * for it, so the arriving key is its answer — applied at this message
   * boundary exactly like a host answer. Replay mode has no timer to pick it
   * up later.
   */
  function deliverQueuedKey(): void {
    // Keys queued before the stop keep their acceptance: they wait in the
    // queue and deliver when the resumed pass asks again.
    if (!ctx.run.owner.active || !ctx.run.engine?.awaitingKey || ctx.fns.debugStoppedHeld()) return;
    const queued = ctx.run.input.keyQueue.shift();
    if (queued === undefined) return;
    setKeyWaiting(false);
    if (ctx.run.recording.recording) {
      // The answer and the resumed pass belong to one recorded operation —
      // the same shape a live suspension produces. Recording the delivery
      // inside the tick run keeps it in the list: outside a run, tape.host
      // drops calls, and a recording that started on this wait would lose it.
      // runTickEntry counts the pass's controlled completion at this entry.
      ctx.fns.runTickEntry(() =>
        ctx.run.recording.recording!.tape.run("tick", () => {
          ctx.run.recording.recording!.tape.host(["waitKey", queued]);
          ctx.run.recording.recording!.tape.host(["keyResume", 1]);
          ctx.run.engine!.deliverHostAnswer(queued);
          ctx.run.engine!.tick();
        }),
      );
      if (ctx.run.engine.awaitingHostAnswer) ctx.run.recording.recording.tape.holdTick();
    } else {
      ctx.run.engine.deliverHostAnswer(queued);
      if (ctx.run.engine.hostInteractionReady) ctx.fns.tickEngine();
    }
    // A seek only needs the revision bump and blocking flag — skip the
    // full state serialization until playback is live again.
    if (ctx.replay.replay && !ctx.run.engine.awaitingHostAnswer)
      ctx.fns.postReplay(null, !ctx.replay.isSeeking);
  }

  function onKey(msg: Inbound<"key">): void {
    if (!ctx.run.owner.active) return;
    if (
      ctx.replay.replay &&
      typeof msg.sessionId === "number" &&
      msg.sessionId !== 0 &&
      msg.sessionId !== ctx.replay.currentSessionId
    ) {
      return;
    }
    // An explicit debugger stop rejects new gameplay input outright — typing
    // does not accumulate. (A step parked at a genuine host input is not
    // stopped: the latch is clear and keys flow normally.)
    if (ctx.fns.debugStoppedHeld()) return;
    flushDeferredMovement();
    const key = Number(msg.code) & 0xffff;
    if (msg.pointer && (key !== 0x0401 || !ctx.run.engine?.pointerRightDoubleClickAllowed)) return;
    ctx.fns.historyRecord({ kind: "key", code: key });
    if (ctx.run.engine?.consumePlatformKey(key)) {
      ctx.run.recording.recording?.tape.recordSound(ctx.run.engine.flags[9] !== 0);
      ctx.fns.postFrame();
      return;
    }
    // A parked key wait answers from the queue directly — any key,
    // including a navigation key that would otherwise defer.
    const keyWaitParked = ctx.run.engine?.awaitingKey === true;
    if (
      !keyWaitParked &&
      ctx.run.input.deferredMovement.length > 0 &&
      ctx.run.engine?.modalKind === null &&
      NAV_KEYS[key] !== undefined
    ) {
      if (ctx.run.input.deferredMovement.length < 19) ctx.run.input.deferredMovement.push(key);
    } else ctx.run.input.keyQueue.push(key);
    deliverQueuedKey();
  }

  function onDirection(msg: Inbound<"direction">): void {
    if (!ctx.run.engine || !ctx.run.owner.active) return;
    if (
      ctx.replay.replay &&
      typeof msg.sessionId === "number" &&
      msg.sessionId !== 0 &&
      msg.sessionId !== ctx.replay.currentSessionId
    ) {
      return;
    }
    const dir = Number(msg.dir) & 0xff;
    if (dir === 0) {
      // A release for a direction accepted before the stop is cleanup, not
      // new input: queue it for delivery when the latch releases.
      if (ctx.fns.debugStoppedHeld()) {
        if (ctx.run.input.deferredMovement.length < 19) ctx.run.input.deferredMovement.push(0);
        return;
      }
      // The main thread captures the gate even while save/restore blocks us.
      // In replay the tape's ordering is exact, so the engine's own gate is
      // truth; the mirrored holdToMove goes stale while frames are
      // suppressed during seeking.
      const eligible = ctx.replay.replay
        ? ctx.run.engine.releaseGate !== 0
        : typeof msg.releaseEligible === "boolean"
          ? msg.releaseEligible
          : ctx.run.engine.releaseGate !== 0;
      if (eligible && ctx.run.input.deferredMovement.length < 19)
        ctx.run.input.deferredMovement.push(0);
      if (eligible) {
        ctx.fns.historyRecord({ kind: "release" });
      }
      flushDeferredMovement();
      return;
    }
    // New directional presses are rejected while the latch holds the run.
    if (ctx.fns.debugStoppedHeld()) return;
    const dirKey = DIRECTION_KEYS[dir];
    if (ctx.run.engine.modalKind !== null) {
      // Arrows steer the open modal (inventory selection, menu) instead of
      // ego; the direction key word replays the same navigation.
      if (dirKey !== undefined) {
        ctx.fns.historyRecord({ kind: "key", code: dirKey });
      }
      ctx.run.recording.recording?.tape.record(["navigate", dir]);
      ctx.run.engine.modalNavigate(dir);
      ctx.fns.postFrame();
      return;
    }
    flushDeferredMovement();
    if (dirKey !== undefined) {
      // Hold-to-move games keep the heading until the release; tap games
      // toggle it with the key word itself, exactly as the runner replays.
      if (ctx.run.engine.releaseGate !== 0) {
        ctx.fns.historyRecord({ kind: "direction", dir });
      } else {
        ctx.fns.historyRecord({ kind: "key", code: dirKey });
      }
      if (ctx.run.input.deferredMovement.length > 0 && !ctx.run.engine.awaitingKey) {
        if (ctx.run.input.deferredMovement.length < 19) ctx.run.input.deferredMovement.push(dirKey);
      } else ctx.run.input.keyQueue.push(dirKey);
      deliverQueuedKey();
    }
  }

  /**
   * A pointer click is engine input only on click-to-walk profiles, and only
   * while the interpreter could consume it — an open modal, a parked key wait
   * or a suspended host answer owns the screen. Accepted clicks record like
   * any boundary and queue for the next input-phase drain.
   */
  function onClick(msg: Inbound<"click">): void {
    const engine = ctx.run.engine;
    if (engine === null || !ctx.run.owner.active) return;
    if (
      ctx.replay.replay &&
      typeof msg.sessionId === "number" &&
      msg.sessionId !== 0 &&
      msg.sessionId !== ctx.replay.currentSessionId
    ) {
      return;
    }
    const x = Number(msg.x);
    const y = Number(msg.y);
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x > 319 || y < 0 || y > 199)
      return;
    if (ctx.fns.debugStoppedHeld()) return;
    // The Amiga confirmation's gadgets (Restart / Cancel, Quit / Continue)
    // are selectable: a click on one answers the parked wait with that
    // gadget's choice, recorded as the click so a replay selects it again.
    // The engine lays out the gadgets; a click beside them is dropped.
    if (engine.hostInteraction?.kind === "confirm" && engine.awaitingHostAnswer) {
      const answer = engine.confirmGadgetAt(x, y);
      if (answer === null) return;
      ctx.fns.historyRecord({ kind: "click", x, y });
      ctx.run.input.keyQueue.unshift(answer);
      deliverQueuedKey();
      return;
    }
    if (engine.awaitingKey) {
      const answer = engine.pointerKeyAt(x, y);
      if (answer === null) return;
      ctx.fns.historyRecord({ kind: "click", x, y });
      ctx.run.input.keyQueue.unshift(answer);
      deliverQueuedKey();
      return;
    }
    // The Amiga describe window waits on the host's description prompt; a
    // click on its Cancel gadget withdraws that prompt and cancels the save,
    // as the gadget does on the original.
    if (
      engine.hostInteraction?.kind === "saveDialog" &&
      engine.hostInteraction.dialog.need?.kind === "describe" &&
      engine.awaitingHostAnswer
    ) {
      if (engine.pointerKeyAt(x, y) !== AGI_KEY.ESCAPE) return;
      ctx.fns.historyRecord({ kind: "click", x, y });
      setKeyWaiting(false);
      ctx.fns.abandonHostRequest();
      engine.deliverHostAnswer(null);
      ctx.fns.tickEngine();
      ctx.fns.postFrame();
      return;
    }
    if (engine.awaitingHostAnswer) return;
    if (engine.modalKind !== null || engine.textModeActive || engine.profile.clickMove === "none") {
      if (engine.pointerKeyAt(x, y) === null) return;
    }
    ctx.fns.historyRecord({ kind: "click", x, y });
    ctx.run.input.clickQueue.push([x, y]);
  }

  /**
   * Tap-to-walk on profiles without click-to-walk (README, "On a phone, a
   * tap on the picture"): a tap presses the arrow pointing from ego toward
   * it, through the same path as the touch pad's arrow, so the same arrow
   * again stops ego exactly as on the original. It never positions ego. The
   * tap is dropped while anything else owns input — an open window, a key
   * wait, a host answer, text mode, a game holding ego's movement — and on
   * hold-to-move games, where a tap has no matching release. Only the
   * pressed arrow is recorded, so replays need no new history cause.
   */
  function onTapWalk(msg: Inbound<"tapWalk">): void {
    const engine = ctx.run.engine;
    if (engine === null || !ctx.run.owner.active) return;
    if (
      ctx.replay.replay &&
      typeof msg.sessionId === "number" &&
      msg.sessionId !== 0 &&
      msg.sessionId !== ctx.replay.currentSessionId
    ) {
      return;
    }
    const x = Number(msg.x);
    const y = Number(msg.y);
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x > 319 || y < 0 || y > 199)
      return;
    if (ctx.fns.debugStoppedHeld()) return;
    if (
      engine.profile.clickMove !== "none" ||
      engine.awaitingHostAnswer ||
      engine.awaitingKey ||
      engine.modalKind !== null ||
      engine.textModeActive ||
      !engine.movementControlEnabled ||
      engine.releaseGate !== 0
    )
      return;
    const ego = engine.screenObjects[0];
    if (ego === undefined || !ego.active) return;
    const baseRow = engine.displayBase * 8;
    const dir = tapDirection(
      {
        left: ego.x * 2,
        right: (ego.x + ego.width) * 2,
        top: ego.y - ego.height + 1 + baseRow,
        bottom: ego.y + 1 + baseRow,
      },
      x,
      y,
    );
    if (dir === 0) return;
    onDirection({ type: "direction", dir });
  }

  /**
   * The Amiga menu strip (docs/fidelity.md "Original native menu
   * dispatch"): the engine decides whether the strip may open and what a
   * pointer position means; only events that changed something are
   * recorded, so a replay reproduces the same opens, highlights and the
   * released item exactly. A stale open after the gate closed is ignored.
   */
  function onMenu(msg: Inbound<"menu">): void {
    const engine = ctx.run.engine;
    if (engine === null || !ctx.run.owner.active) return;
    if (
      ctx.replay.replay &&
      typeof msg.sessionId === "number" &&
      msg.sessionId !== 0 &&
      msg.sessionId !== ctx.replay.currentSessionId
    ) {
      return;
    }
    if (ctx.fns.debugStoppedHeld()) return;
    const x = Number(msg.x);
    const y = Number(msg.y);
    const sticky = msg.sticky === true;
    const op = msg.op;
    if (!["open", "move", "release", "tap", "cancel"].includes(op)) return;
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < -1 || x > 319 || y < -1 || y > 199)
      return;
    if (!engine.nativeMenuEvent(op, x, y, sticky)) return;
    ctx.fns.historyRecord({ kind: "menu", op, x, y, sticky });
    ctx.run.recording.recording?.tape.record(["menu", [op, x, y, sticky ? 1 : 0]]);
    ctx.fns.postFrame();
  }

  function onJoystick(msg: Inbound<"joystick">): void {
    const engine = ctx.run.engine;
    if (!engine) return;
    if (ctx.replay.replay && !ctx.replay.historyReplay) return;
    if (
      msg.sample !== null &&
      (!ctx.run.owner.active ||
        ctx.fns.debugStoppedHeld() ||
        !isJoystickSample(msg.sample) ||
        ctx.run.cycle.paused)
    )
      return;
    const sample = msg.sample;
    const native =
      sample === null
        ? null
        : engine.profile.presentation === "amiga"
          ? { ...sample }
          : {
              ...sample,
              x: Math.round(128 + 127 * sample.x),
              y: Math.round(128 + 127 * sample.y),
            };
    if (JSON.stringify(native) === JSON.stringify(ctx.run.input.joystick)) return;
    ctx.fns.historyRecord({ kind: "joystick", sample });
    ctx.run.input.joystick = native;
    if (sample !== null) ctx.run.input.joystickObserved = true;
    else if (ctx.run.recording.recording)
      ctx.run.recording.recording.tape.run("joystick", () => engine.pollJoystickInput());
    else engine.pollJoystickInput();
  }

  function pollJoystickInput(): void {
    const engine = ctx.run.engine;
    if (
      !engine ||
      !ctx.run.input.joystickObserved ||
      (engine.awaitingHostAnswer && !engine.awaitingKey)
    )
      return;
    const tape = ctx.run.recording.recording?.tape;
    if (!engine.awaitingKey) {
      if (tape) tape.run("joystick", () => engine.pollJoystickInput());
      else engine.pollJoystickInput();
      return;
    }
    const poll = () => {
      const key = engine.pollJoystickKey();
      if (key !== undefined) {
        ctx.run.input.keyQueue.push(key);
        deliverQueuedKey();
      }
    };
    if (tape) {
      tape.run("tick", poll);
      if (engine.awaitingHostAnswer) tape.holdTick();
    } else poll();
  }

  function onInput(msg: Inbound<"input">): void {
    if (!ctx.run.owner.active || ctx.fns.debugStoppedHeld()) return;
    const text = String(msg.text);
    ctx.fns.historyRecord({ kind: "input", text });
    ctx.run.input.inputBuffer.push(text);
  }

  function onEdit(msg: Inbound<"edit">): void {
    if (!ctx.run.engine || !ctx.run.owner.active || ctx.fns.debugStoppedHeld()) return;
    // Live mirror of the host's input widget onto the engine's input row.
    ctx.fns.historyRecord({ kind: "edit", text: String(msg.text) });
    ctx.run.recording.recording?.tape.record(["edit", String(msg.text)]);
    ctx.run.engine.setEditLine(String(msg.text));
    // Host typing is already in the input widget. Publish only edits made by game logic.
    ctx.run.presentation.lastInputEdit = ctx.run.engine.inputEdit;
    ctx.fns.postFrame();
  }

  /**
   * A tap on the open modal. With its screen position, a tap on one of the
   * Amiga confirmation's gadgets selects that gadget like a click; any other
   * tap acknowledges the window, answering a confirmation with its cancel key.
   */
  function onDismissPrint(msg?: Inbound<"dismissPrint">): void {
    if (!ctx.run.engine || !ctx.run.owner.active || ctx.fns.debugStoppedHeld()) return;
    if (
      msg !== undefined &&
      typeof msg.x === "number" &&
      typeof msg.y === "number" &&
      ctx.run.engine.hostInteraction?.kind === "confirm" &&
      ctx.run.engine.awaitingHostAnswer &&
      ctx.run.engine.confirmGadgetAt(msg.x, msg.y) !== null
    ) {
      onClick({ type: "click", x: msg.x, y: msg.y });
      return;
    }
    ctx.run.recording.recording?.tape.record(["ack"]);
    ctx.fns.historyRecord({ kind: "dismiss" });
    const pending = ctx.run.engine.hostInteraction;
    // A click on the suspended selector or confirmation answers with its
    // cancel key; a request still in flight resolves into a dropped answer.
    if (pending !== null && ctx.run.engine.awaitingHostAnswer) {
      if (pending.kind === "saveDialog" || pending.kind === "confirm") {
        setKeyWaiting(false);
        ctx.fns.abandonHostRequest();
        ctx.run.engine.deliverHostAnswer(AGI_KEY.ESCAPE);
      }
    }
    ctx.run.engine.ackPrint();
    ctx.fns.postFrame();
  }

  return {
    setKeyWaiting,
    flushDeferredMovement,
    deliverQueuedKey,
    onKey,
    onDirection,
    onClick,
    onTapWalk,
    onMenu,
    onJoystick,
    pollJoystickInput,
    onInput,
    onEdit,
    onDismissPrint,
  };
}
