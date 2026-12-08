/**
 * Full screen for the shell root during Play (README "The games it plays").
 * Owning full screen on `.app-container` keeps the Agent drawer and native
 * dialogs inside the fullscreen top layer while hiding the top bar so the game
 * fills the monitor. Safari before 16.4 has only the webkit-prefixed calls;
 * iPhone Safari has no element full screen at all, so the play strip omits the
 * button there.
 */
export interface FullscreenDocument {
  fullscreenEnabled?: boolean;
  webkitFullscreenEnabled?: boolean;
  fullscreenElement?: Element | null;
  webkitFullscreenElement?: Element | null;
  exitFullscreen?: (() => Promise<void>) | undefined;
  webkitExitFullscreen?: (() => void) | undefined;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface FullscreenTarget {
  requestFullscreen?: (() => Promise<void>) | undefined;
  webkitRequestFullscreen?: (() => void) | undefined;
}

/** The change events, standard and webkit-prefixed. */
export const FULLSCREEN_CHANGE_EVENTS = ["fullscreenchange", "webkitfullscreenchange"] as const;
const FULLSCREEN_SETTLE_EVENTS = [
  ...FULLSCREEN_CHANGE_EVENTS,
  "fullscreenerror",
  "webkitfullscreenerror",
] as const;

export function fullscreenSupported(doc: FullscreenDocument): boolean {
  return doc.fullscreenEnabled === true || doc.webkitFullscreenEnabled === true;
}

export function isFullscreen(doc: FullscreenDocument, target: unknown): boolean {
  const current = doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
  return current !== null && current === target;
}

/** Leaves full screen when `target` owns it (or whenever any element is full screen if omitted). */
export async function exitFullscreen(doc: FullscreenDocument, target?: unknown): Promise<void> {
  if (target !== undefined) {
    if (!isFullscreen(doc, target)) return;
  } else if ((doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null) === null) {
    return;
  }
  if (doc.exitFullscreen) await doc.exitFullscreen();
  else doc.webkitExitFullscreen?.();
}

/** Enters full screen on `target`, or leaves it when `target` is already full screen. */
export async function toggleFullscreen(
  doc: FullscreenDocument,
  target: FullscreenTarget,
): Promise<void> {
  if (isFullscreen(doc, target)) {
    await exitFullscreen(doc, target);
    return;
  }
  if (target.requestFullscreen) await target.requestFullscreen();
  else target.webkitRequestFullscreen?.();
}

interface FullscreenControllerOptions {
  readonly doc: FullscreenDocument;
  readonly getTarget: () => FullscreenTarget | null | undefined;
  readonly isAllowed?: () => boolean;
  readonly onChange?: (active: boolean) => void;
}

interface FullscreenController {
  readonly supported: boolean;
  readonly active: boolean;
  mount(): void;
  dispose(): void;
  toggle(): Promise<void>;
  exit(): Promise<void>;
  reconcile(): Promise<void>;
}

/**
 * Shell-owned full-screen lifecycle: reconciles standard and webkit events,
 * swallows browser rejections, and exits immediately if play ends or unmounts
 * while a `requestFullscreen()` call is still in flight.
 */
export function createFullscreenController(
  options: FullscreenControllerOptions,
): FullscreenController {
  const { doc, getTarget, isAllowed = () => true, onChange } = options;
  const supported = fullscreenSupported(doc);
  let active = false;
  let mounted = false;
  let disposed = false;
  let entering = false;
  let cancelEnter = false;
  let ownedTarget: FullscreenTarget | null = null;
  let enterPromise: Promise<void> | null = null;
  let exitPromise: Promise<void> | null = null;
  let cancelPendingExitWait: (() => void) | null = null;

  function allowed(): boolean {
    return !disposed && isAllowed();
  }

  function setActive(next: boolean): void {
    if (active === next) return;
    active = next;
    onChange?.(next);
  }

  function observePrefixedSettlement(settledNow: () => boolean): {
    readonly wait: Promise<void>;
    readonly finishIfSettled: () => void;
    readonly cancel: () => void;
  } {
    if (!doc.addEventListener) {
      return {
        wait: Promise.resolve(),
        finishIfSettled: () => {},
        cancel: () => {},
      };
    }
    let done = false;
    let resolveWait!: () => void;
    const onSettle = () => {
      if (done) return;
      done = true;
      for (const name of FULLSCREEN_SETTLE_EVENTS) doc.removeEventListener?.(name, onSettle);
      resolveWait();
    };
    const wait = new Promise<void>((resolve) => {
      resolveWait = resolve;
    });
    for (const name of FULLSCREEN_SETTLE_EVENTS) doc.addEventListener(name, onSettle);
    return {
      wait,
      finishIfSettled: () => {
        if (settledNow()) onSettle();
      },
      cancel: onSettle,
    };
  }

  function exitIfActive(): Promise<void> {
    const target = getTarget() ?? ownedTarget;
    if (!target || !isFullscreen(doc, target)) {
      setActive(false);
      return Promise.resolve();
    }
    if (exitPromise) return exitPromise;
    const run = (async () => {
      const prefixedWait =
        !disposed && !doc.exitFullscreen && typeof doc.webkitExitFullscreen === "function"
          ? observePrefixedSettlement(() => !isFullscreen(doc, target))
          : null;
      if (prefixedWait) cancelPendingExitWait = prefixedWait.cancel;
      try {
        await exitFullscreen(doc, target);
        if (prefixedWait) {
          prefixedWait.finishIfSettled();
          await prefixedWait.wait;
        }
      } catch {
        prefixedWait?.cancel();
        // Browser refusal or already-exited document is non-fatal; real DOM state decides below.
      } finally {
        prefixedWait?.cancel();
        if (cancelPendingExitWait === prefixedWait?.cancel) cancelPendingExitWait = null;
        exitPromise = null;
        const currentTarget = getTarget() ?? ownedTarget;
        const stillActive = Boolean(currentTarget && isFullscreen(doc, currentTarget));
        if (!stillActive) ownedTarget = null;
        setActive(stillActive && allowed());
      }
    })();
    exitPromise = run;
    return run;
  }

  function sync(): void {
    const target = getTarget() ?? ownedTarget;
    const nowActive = Boolean(target && isFullscreen(doc, target));
    if (nowActive && target) ownedTarget = target;
    if (nowActive && (!allowed() || cancelEnter)) {
      cancelEnter = false;
      setActive(false);
      void exitIfActive();
      return;
    }
    if (!nowActive && !entering) ownedTarget = null;
    setActive(nowActive && allowed());
  }

  function mount(): void {
    if (mounted || disposed) return;
    mounted = true;
    for (const name of FULLSCREEN_CHANGE_EVENTS) doc.addEventListener?.(name, sync);
    sync();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    if (mounted) {
      mounted = false;
      for (const name of FULLSCREEN_CHANGE_EVENTS) doc.removeEventListener?.(name, sync);
    }
    cancelPendingExitWait?.();
    if (entering) cancelEnter = true;
    setActive(false);
    void exitIfActive();
  }

  function exit(): Promise<void> {
    if (entering) cancelEnter = true;
    return exitIfActive();
  }

  function reconcile(): Promise<void> {
    if (!allowed()) return exit();
    sync();
    return Promise.resolve();
  }

  function toggle(): Promise<void> {
    const target = getTarget() ?? ownedTarget;
    if (target && isFullscreen(doc, target)) return exit();
    if (!allowed()) return Promise.resolve();
    const requestTarget = getTarget();
    if (!requestTarget) return Promise.resolve();
    if (enterPromise) return enterPromise;
    entering = true;
    cancelEnter = false;
    ownedTarget = requestTarget;
    const run = (async () => {
      // Prefixed Safari (<16.4) returns void and delivers webkitfullscreenchange
      // or webkitfullscreenerror asynchronously; keep one-shot settlement active
      // even across dispose() so a late grant is exited and cleaned up.
      const prefixedWait =
        !requestTarget.requestFullscreen &&
        typeof requestTarget.webkitRequestFullscreen === "function"
          ? observePrefixedSettlement(() => isFullscreen(doc, requestTarget))
          : null;
      try {
        await toggleFullscreen(doc, requestTarget);
        if (prefixedWait) {
          prefixedWait.finishIfSettled();
          await prefixedWait.wait;
        }
      } catch {
        prefixedWait?.cancel();
        // Refused full-screen requests resolve quietly without unhandled rejections.
      } finally {
        prefixedWait?.cancel();
        entering = false;
        enterPromise = null;
        const shouldExit = cancelEnter || !allowed();
        cancelEnter = false;
        if (shouldExit) await exitIfActive();
        else sync();
      }
    })();
    enterPromise = run;
    return run;
  }

  return {
    supported,
    get active() {
      return active;
    },
    mount,
    dispose,
    toggle,
    exit,
    reconcile,
  };
}
