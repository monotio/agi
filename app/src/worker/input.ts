/**
 * Player-input intake: queued keys, deferred walking movement, the parser
 * line buffer and the suspended key wait. Pure functions of the worker
 * context — importable under Node for unit tests.
 */
import { AGI_KEY, DIRECTION_KEYS, NAV_KEYS, isJoystickSample } from "../../../src/runtime/keys.ts";
import { MAX_PARSER_INPUT_LENGTH } from "../../../src/runtime/replayState.ts";
import type { Inbound, WorkerContext } from "./context.ts";

/** Bind the engine's eligible modal serial to this live run across engine replacements. */
export function pcModalClickToken(ctx: WorkerContext): string | null {
  const serial = ctx.run.engine?.pcDismissibleModalSerial;
  return serial === undefined || serial === null ? null : `${ctx.run.generation}:${serial}`;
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

  /**
   * Whether a submitted command, or a key the line editor may read, is still
   * unread. The game reads both once per cycle, while an edit replaces the line
   * at once, so typing that follows waits: the Enter before it must neither
   * submit it nor clear it. Movement keys never reach the line.
   */
  function inputUnread(): boolean {
    return (
      ctx.run.input.inputBuffer.length > 0 ||
      ctx.run.input.keyQueue.some((key) => NAV_KEYS[key] === undefined) ||
      ctx.run.engine?.rawKeyPending === true
    );
  }

  /**
   * Whether the game reads no command until a key answers it: an open window or key wait.
   * A key for it cannot wait behind typing. The clock alone ends a shake or a dissolve.
   */
  function awaitsAnswer(): boolean {
    const engine = ctx.run.engine;
    return (
      engine !== null &&
      (engine.awaitingKey || (engine.modalKind !== null && !engine.clockModalOpen))
    );
  }

  /**
   * Queue typing behind unread input, or behind typing that already waits.
   * A replay never waits: its recording holds each edit where it was entered.
   */
  function waitsForGame(msg: Inbound<"key" | "edit" | "input">): boolean {
    const { waitingTyping } = ctx.run.input;
    if (ctx.replay.replay !== null) return false;
    if (waitingTyping.length === 0 && (msg.type !== "edit" || !inputUnread())) return false;
    waitingTyping.push(msg);
    return true;
  }

  /** Enter the waiting typing in order, up to an edit that follows unread input. */
  function releaseTyping(): void {
    while (ctx.run.owner.active && !ctx.fns.debugStoppedHeld()) {
      // Read again each time: a released key can enter a room, which filters the list.
      const { waitingTyping } = ctx.run.input;
      if (waitingTyping[0]?.type === "edit" && inputUnread()) return;
      const msg = waitingTyping.shift();
      if (msg === undefined) return;
      if (msg.type === "edit") enterEdit(msg);
      else if (msg.type === "input") enterLine(msg);
      else enterKey(Number(msg.code) & 0xffff);
    }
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
    if (ctx.run.engine?.consumePlatformKey(key)) {
      ctx.fns.historyRecord({ kind: "key", code: key });
      ctx.run.recording.recording?.tape.recordSound(ctx.run.engine.flags[9] !== 0);
      ctx.fns.postFrame();
      return;
    }
    if (!awaitsAnswer() && NAV_KEYS[key] === undefined && waitsForGame(msg)) return;
    enterKey(key);
  }

  function enterKey(key: number): void {
    ctx.fns.historyRecord({ kind: "key", code: key });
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
   * A pointer click is engine input only while the interpreter could consume
   * it — an open modal, a parked key wait or a suspended host answer owns the
   * screen. On PC profiles the app sends one only when Click to walk is on
   * (README); the engine walks it as the Amiga does. Accepted clicks record
   * like any boundary and queue for the next input-phase drain.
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
    if (engine.modalKind !== null || engine.textModeActive) {
      if (engine.pointerKeyAt(x, y) === null) return;
    }
    if (engine.profile.clickMove === "none" && !engine.pcClickWalkAllowedAt(x, y)) return;
    ctx.fns.historyRecord({ kind: "click", x, y });
    ctx.run.input.clickQueue.push([x, y]);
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
    if (!waitsForGame(msg)) enterLine(msg);
  }

  function enterLine(msg: Inbound<"input">): void {
    const raw = String(msg.text);
    const text = ctx.replay.replay === null ? raw.slice(0, MAX_PARSER_INPUT_LENGTH) : raw;
    ctx.fns.historyRecord({ kind: "input", text });
    ctx.run.input.inputBuffer.push(text);
  }

  function onEdit(msg: Inbound<"edit">): void {
    if (!ctx.run.engine || !ctx.run.owner.active || ctx.fns.debugStoppedHeld()) return;
    if (!waitsForGame(msg)) enterEdit(msg);
  }

  function enterEdit(msg: Inbound<"edit">): void {
    if (!ctx.run.engine) return;
    const raw = String(msg.text);
    const text = ctx.replay.replay === null ? raw.slice(0, MAX_PARSER_INPUT_LENGTH) : raw;
    ctx.run.recording.recording?.tape.record(["edit", text]);
    ctx.fns.historyRecord({ kind: "edit", text });
    ctx.run.engine.setEditLine(text);
    // The browser already owns this draft; keep its mirror aligned even if the
    // AGI row is narrower.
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

  function onPcModalClick(msg: Inbound<"pcModalClick">): void {
    const engine = ctx.run.engine;
    if (
      !engine ||
      !ctx.run.owner.active ||
      !ctx.run.cycle.initialLogicStarted ||
      ctx.run.cycle.paused ||
      ctx.replay.replay !== null ||
      ctx.run.hostRequests.hostRequestOutstanding !== null ||
      ctx.fns.debugStoppedHeld()
    )
      return;
    const token = pcModalClickToken(ctx);
    if (token === null || token !== msg.token) return;
    ctx.run.recording.recording?.tape.record(["ack"]);
    ctx.fns.historyRecord({ kind: "dismiss" });
    engine.ackPrint();
    ctx.fns.postFrame();
  }

  return {
    setKeyWaiting,
    flushDeferredMovement,
    deliverQueuedKey,
    onKey,
    onDirection,
    onClick,
    onMenu,
    onJoystick,
    pollJoystickInput,
    onInput,
    onEdit,
    releaseTyping,
    onDismissPrint,
    onPcModalClick,
  };
}
