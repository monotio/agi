/** Keeps a tab's unfinished tasks in browser storage, so a reload or a crash loses no work. */
import {
  agentTaskKey,
  loadAgentTasks,
  removeAgentTask,
  writeAgentTask,
  type AgentTaskContent,
  type AgentTaskRecord,
  type TaskGame,
} from "../project/agentTaskRecords.ts";
import { ProjectDeletedError } from "../project/gameBodyStorage.ts";
import { claimProjectSaveJournal, withUnownedJournal } from "../project/projectSaveJournal.ts";

interface KeptTask {
  readonly lock: { release(): void };
  /** Where the record is, once it was written. */
  key?: string;
  /** The task as last handed over, and whether it still waits to be written. */
  content?: AgentTaskContent;
  waiting: boolean;
  removed: boolean;
  /** The last write was refused, so the record is older than the task. */
  refused?: boolean;
  writing?: Promise<void>;
}

/** Another tab leaves a task alone while the tab that works on it holds this lock. */
const lockName = (taskId: string) => `monotio.agi.agent-task.${taskId}`;

/** Games that are closing in this page and still finish their last write. */
const closing = new Set<Promise<boolean>>();

/** What earlier pages left behind for a game. */
export interface FoundTasks {
  /** Tasks whose page is gone; this tab holds them now. */
  readonly tasks: readonly { readonly taskId: string; readonly record: AgentTaskRecord }[];
  /** Another tab still works on a task of this game. */
  readonly elsewhere: boolean;
  /** A record this version cannot read; it stays as it is. */
  readonly problem?: "newer" | "damaged";
}

export type TaskStore = ReturnType<typeof openTaskStore>;

/**
 * `game` names the game as it is now: a built-in game becomes a remix with its first change, and
 * its tasks move along. `failed` hears whether any task of this tab is newer than its record.
 */
export function openTaskStore(game: () => TaskGame, failed: (failed: boolean) => void) {
  const kept = new Map<string, KeptTask>();
  let closed = false;

  function report(): void {
    failed([...kept.values()].some((task) => task.refused));
  }
  async function write(taskId: string, task: KeptTask, ready?: Promise<unknown>): Promise<void> {
    // The chat that holds the request is saved before the task that refers to it.
    await ready?.catch(() => {});
    while (task.waiting && !task.removed) {
      task.waiting = false;
      try {
        task.key = await writeAgentTask(game(), taskId, task.content!, {
          previous: task.key,
          newest: task.key === undefined,
        });
        task.refused = false;
      } catch (error) {
        // A removed game keeps no tasks; anything else leaves the last good record in place.
        if (!(error instanceof ProjectDeletedError)) task.refused = true;
      }
      report();
    }
  }
  function begin(taskId: string, task: KeptTask, ready?: Promise<unknown>): Promise<void> {
    task.waiting = true;
    task.writing ??= write(taskId, task, ready).finally(() => {
      delete task.writing;
    });
    return task.writing;
  }
  return {
    /** Store the task as it is now. One write runs at a time, and only the newest state waits. */
    save(taskId: string, content: AgentTaskContent, ready?: Promise<unknown>): Promise<void> {
      if (closed) return Promise.resolve();
      let task = kept.get(taskId);
      if (!task) {
        task = {
          lock: claimProjectSaveJournal(lockName(taskId)),
          waiting: false,
          removed: false,
        };
        kept.set(taskId, task);
      }
      task.content = content;
      return begin(taskId, task, ready);
    },
    /** Forget a task that finished or was discarded; resolves once no record can come back. */
    async remove(taskId: string): Promise<void> {
      const task = kept.get(taskId);
      if (!task) return;
      task.removed = true;
      await task.writing;
      try {
        if (task.key !== undefined) await removeAgentTask(task.key);
      } catch (error) {
        task.removed = false;
        throw error;
      }
      kept.delete(taskId);
      task.lock.release();
      report();
    },
    /** Let go of a task this tab cannot show; its record stays for a page that can. */
    leave(taskId: string): void {
      kept.get(taskId)?.lock.release();
      kept.delete(taskId);
    },
    /**
     * Take over the tasks of pages that are gone. Without Web Locks nothing says whether a page
     * still works on a task, so its record stays and is not offered.
     */
    async load(): Promise<FoundTasks> {
      await Promise.all(closing);
      const tasks: { taskId: string; record: AgentTaskRecord }[] = [];
      let elsewhere = false;
      let problem: "newer" | "damaged" | undefined;
      const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
      for (const { taskId, key } of await loadAgentTasks(game())) {
        if (closed) break;
        let free = false;
        await withUnownedJournal(lockName(taskId), async () => {
          free = true;
          // Read under the lock: the page that held it may have finished the task meanwhile.
          const found = (await loadAgentTasks(game())).find((task) => task.taskId === taskId);
          if (!found) return;
          if ("problem" in found) {
            problem = found.problem === "newer" ? "newer" : (problem ?? "damaged");
            return;
          }
          // The claim queues behind this check, so no other tab can take the task in between.
          const lock = claimProjectSaveJournal(lockName(taskId));
          kept.set(taskId, { lock, key, content: found.record, waiting: false, removed: false });
          tasks.push({ taskId, record: found.record });
        });
        if (locks && !free) elsewhere = true;
      }
      return { tasks, elsewhere, ...(problem ? { problem } : {}) };
    },
    /** Take every task along after its game became a remix. */
    follow(): void {
      if (closed) return;
      const { projectId } = game();
      for (const [taskId, task] of kept)
        if (task.key !== undefined && task.key !== agentTaskKey(projectId, taskId) && !task.removed)
          void begin(taskId, task);
    },
    /**
     * The game closed in this tab: once `last` is done, its tasks wait for whoever opens it next.
     * With `keep`, a task the browser still refuses keeps them all here, and the answer is false.
     */
    close(last: Promise<unknown> = Promise.resolve(), keep = false): Promise<boolean> {
      const ending = last
        .catch(() => {})
        .then(async () => {
          closed = true;
          await Promise.all(
            [...kept].map(([id, task]) => (task.refused ? begin(id, task) : task.writing)),
          );
          const stored = ![...kept.values()].some((task) => task.refused);
          if (keep && !stored) {
            closed = false;
            return false;
          }
          for (const task of kept.values()) task.lock.release();
          kept.clear();
          return stored;
        })
        .finally(() => closing.delete(ending));
      closing.add(ending);
      return ending;
    },
  };
}
