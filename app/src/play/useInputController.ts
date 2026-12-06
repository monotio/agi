import type { JoystickSample } from "../../../src/runtime/keys.ts";
import type { WorkerInbound } from "../worker/workerProtocol.ts";

/** An Amiga menu strip event: the button down, the pointer moving, the button up, a tap or a cancel. */
export type MenuOp = Extract<WorkerInbound, { type: "menu" }>["op"];

export type LogAgentFn = (
  kind: "request" | "response" | "error" | "log" | "telemetry" | "input",
  detail: string,
  data?: unknown,
) => void;

export interface InputControllerOptions {
  readonly getWorker: () => Worker | null;
  readonly isSeeking: () => boolean;
  readonly isHoldToMove: () => boolean;
  readonly logAgent: LogAgentFn;
  readonly getActiveWalkthroughSession: () => number;
}

export interface InputController {
  sendInput(text: string): void;
  sendEdit(text: string): void;
  sendDirection(dir: number, sessionId?: number): void;
  sendKey(code: number, sessionId?: number, pointer?: boolean): void;
  sendJoystick(sample: JoystickSample | null): void;
  sendClick(x: number, y: number, sessionId?: number): void;
  /** A touch tap on the picture of a game without click-to-walk: walk toward it. */
  sendTapWalk(x: number, y: number): void;
  /** An Amiga menu strip event at a screen pixel; a sticky open is the touch/keyboard access. */
  sendMenu(op: MenuOp, x: number, y: number, sticky?: boolean): void;
}

/** Composable managing engine input text, direction, and key queuing. */
export function useInputController(options: InputControllerOptions): InputController {
  function sendInput(text: string): void {
    if (!options.isSeeking()) {
      options.logAgent("input", text);
    }
    options.getWorker()?.postMessage({ type: "input", text } satisfies WorkerInbound);
  }

  /** Mirror the host input widget's live text onto the engine's input row. */
  function sendEdit(text: string): void {
    options.getWorker()?.postMessage({ type: "edit", text } satisfies WorkerInbound);
  }

  function sendDirection(dir: number, sessionId?: number): void {
    const activeSession = options.getActiveWalkthroughSession();
    const session = sessionId ?? (activeSession > 0 ? activeSession : 0);
    options.getWorker()?.postMessage({
      type: "direction",
      dir,
      releaseEligible: options.isHoldToMove(),
      ...(session > 0 ? { sessionId: session } : {}),
    } satisfies WorkerInbound);
  }

  function sendKey(code: number, sessionId?: number, pointer = false): void {
    const worker = options.getWorker();
    if (!worker) return;
    const activeSession = options.getActiveWalkthroughSession();
    const session = sessionId ?? (activeSession > 0 ? activeSession : 0);
    worker.postMessage({
      type: "key",
      code,
      ...(pointer ? { pointer: true } : {}),
      ...(session > 0 ? { sessionId: session } : {}),
    } satisfies WorkerInbound);
  }

  function sendClick(x: number, y: number, sessionId?: number): void {
    const worker = options.getWorker();
    if (!worker) return;
    const activeSession = options.getActiveWalkthroughSession();
    const session = sessionId ?? (activeSession > 0 ? activeSession : 0);
    worker.postMessage({
      type: "click",
      x,
      y,
      ...(session > 0 ? { sessionId: session } : {}),
    } satisfies WorkerInbound);
  }

  function sendTapWalk(x: number, y: number): void {
    const worker = options.getWorker();
    if (!worker) return;
    worker.postMessage({ type: "tapWalk", x, y } satisfies WorkerInbound);
  }

  function sendMenu(op: MenuOp, x: number, y: number, sticky = false): void {
    const worker = options.getWorker();
    if (!worker) return;
    const activeSession = options.getActiveWalkthroughSession();
    const session = activeSession > 0 ? activeSession : 0;
    worker.postMessage({
      type: "menu",
      op,
      x,
      y,
      ...(sticky ? { sticky: true } : {}),
      ...(session > 0 ? { sessionId: session } : {}),
    } satisfies WorkerInbound);
  }

  function sendJoystick(sample: JoystickSample | null): void {
    options.getWorker()?.postMessage({ type: "joystick", sample } satisfies WorkerInbound);
  }

  return {
    sendJoystick,
    sendInput,
    sendEdit,
    sendDirection,
    sendKey,
    sendClick,
    sendTapWalk,
    sendMenu,
  };
}
