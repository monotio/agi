/**
 * One page at a time has a project open, so two pages never save over each other. A page that opens
 * a project asks the page that has it to save and close it, then waits for that page's Web Lock.
 * That page may answer that it keeps the project, and then the project does not open elsewhere.
 * The browser frees the lock when a page closes or crashes. Where the lock or the answer is
 * missing, the project opens anyway and the checks on each save keep the pages apart.
 */
import type { ProjectId } from "../../../src/gameIdentity.ts";

/** How long an opening page waits for one that does not answer, such as a page that hangs. */
const ANSWER_MS = 3_000;
/** Of pages that open at the same moment, one can miss the first question. */
const ASK_AGAIN_MS = 500;

export const PROJECT_OPEN_ELSEWHERE =
  "This game is open in another tab. Close that tab, then try again.";
/** What the Agent answers in a tab that gave its project up, where the notice has Take back. */
export const PROJECT_GIVEN_UP = "This game is open in another tab. Press Take back to go on here.";

const lockName = (projectId: ProjectId): string => `monotio_agi.edit.${projectId}`;
const webLocks = (): LockManager | undefined =>
  typeof navigator === "undefined" ? undefined : navigator.locks;

/** The project did not open, because the page that has it keeps it. */
export class ProjectKeptError extends Error {
  constructor() {
    super(PROJECT_OPEN_ELSEWHERE);
  }
}

/**
 * Save the project and close it in this page, or answer "kept" and change nothing. The other page
 * waits until this settles.
 */
type HandOver = (projectId: ProjectId) => Promise<"kept" | void>;

interface Hold {
  handOver: HandOver;
  /** Settles when this page has the project, or when no other page answered in time. */
  readonly ready: Promise<void>;
  release(): void;
}
const holds = new Map<ProjectId, Hold>();

function hold(locks: LockManager, projectId: ProjectId, handOver: HandOver): Hold {
  const name = lockName(projectId);
  let opened = false;
  let open = (): void => {};
  let refuse = (): void => {};
  let release = (): void => {};
  const ready = new Promise<void>((resolve, reject) => {
    open = () => {
      opened = true;
      clearInterval(asking);
      resolve();
    };
    refuse = () => reject(new ProjectKeptError());
  });
  const released = new Promise<void>((resolve) => (release = resolve));
  const waiting = new AbortController();
  const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(name) : undefined;
  // Node keeps a process alive while a channel is open; a page never exits.
  (channel as { unref?: () => void } | undefined)?.unref?.();
  const held: Hold = {
    handOver,
    ready,
    release() {
      clearInterval(asking);
      channel?.close();
      if (holds.get(projectId) === held) holds.delete(projectId);
      waiting.abort();
      release();
    },
  };
  // Answer all waiting pages together. Closing this page can still release the lock during a save.
  let answering = false;
  async function giveUp(): Promise<void> {
    if (!opened || answering || holds.get(projectId) !== held) return;
    answering = true;
    const answer = held.handOver;
    let kept = true;
    try {
      kept = (await answer(projectId)) === "kept";
    } catch (error) {
      console.error("Project handover failed:", error);
    }
    answering = false;
    if (holds.get(projectId) !== held) return;
    if (kept || held.handOver !== answer) channel?.postMessage("kept");
    else held.release();
  }
  const ask = () => channel?.postMessage("open");
  const asking = setInterval(ask, ASK_AGAIN_MS);
  const timer = setTimeout(open, ANSWER_MS);
  channel?.addEventListener("message", ({ data }) => {
    if (data === "open") void giveUp();
    else if (!opened) {
      clearTimeout(timer);
      refuse();
      held.release();
    }
  });
  void locks
    .request(name, { signal: waiting.signal }, async () => {
      clearTimeout(timer);
      open();
      // A page that asked before this one had the lock is waiting for it, unheard.
      if ((await locks.query()).pending?.some((lock) => lock.name === name)) void giveUp();
      await released;
    })
    .catch(open);
  ask();
  return held;
}

/** The projects one part of the app has open in this page, and how it closes them. */
export function createProjectOwner(handOver: HandOver) {
  return {
    /**
     * Have `projectId` before reading it: the page that has it saves and closes it first. Rejects
     * with ProjectKeptError when that page keeps it.
     */
    async take(projectId: ProjectId): Promise<void> {
      const locks = webLocks();
      if (!locks) return;
      let held = holds.get(projectId);
      if (held) held.handOver = handOver;
      else holds.set(projectId, (held = hold(locks, projectId, handOver)));
      await held.ready;
    },
    /** A waiting page may have taken the project while this one read it from storage. */
    canFinishOpening: (id: ProjectId) => !webLocks() || holds.get(id)?.handOver === handOver,
    /** Let go of every project but `projectId`, which is the one still open. */
    keepOnly(projectId?: ProjectId): void {
      for (const [id, held] of holds)
        if (held.handOver === handOver && id !== projectId) held.release();
    },
  };
}

/** Change a stored project from outside its editor; refused while another page has it open. */
export async function whileClosedElsewhere<T>(
  projectId: ProjectId,
  change: () => Promise<T>,
): Promise<T> {
  const locks = webLocks();
  if (!locks || holds.has(projectId)) return change();
  return locks.request(lockName(projectId), { ifAvailable: true }, (lock) => {
    if (!lock) throw new Error(PROJECT_OPEN_ELSEWHERE);
    return change();
  });
}
