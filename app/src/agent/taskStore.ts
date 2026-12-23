/** Keeps a tab's unfinished tasks in browser storage, so a reload or a crash loses no work. */
import {
  agentTaskKey,
  removeAgentTask,
  writeAgentTask,
  type AgentTaskContent,
  type TaskGame,
} from "../project/agentTaskRecords.ts";
import { ProjectDeletedError } from "../project/gameBodyStorage.ts";
import { claimProjectSaveJournal } from "../project/projectSaveJournal.ts";

interface KeptTask {
  readonly lock: { release(): void };
  /** Where the record is, once it was written. */
  key?: string;
  /** The task as last handed over, and whether it still waits to be written. */
  content?: AgentTaskContent;
  waiting: boolean;
  removed: boolean;
  writing?: Promise<void>;
}

/** Another tab leaves a task alone while the tab that works on it holds this lock. */
const lockName = (taskId: string) => `monotio.agi.agent-task.${taskId}`;

export type TaskStore = ReturnType<typeof openTaskStore>;

/**
 * `game` names the game as it is now: a built-in game becomes a remix with its first change, and
 * its tasks move along. `failed` hears whether this tab's last write of a task was refused.
 */
export function openTaskStore(game: () => TaskGame, failed: (failed: boolean) => void) {
  const kept = new Map<string, KeptTask>();
  let closed = false;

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
        failed(false);
      } catch (error) {
        // A removed game keeps no tasks; anything else leaves the last good record in place.
        if (!(error instanceof ProjectDeletedError)) failed(true);
      }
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
    },
    /** Take every task along after its game became a remix. */
    follow(): void {
      if (closed) return;
      const { projectId } = game();
      for (const [taskId, task] of kept)
        if (task.key !== undefined && task.key !== agentTaskKey(projectId, taskId) && !task.removed)
          void begin(taskId, task);
    },
    /** The game closed in this tab: its tasks stay stored for whoever opens it next. */
    close(): void {
      if (closed) return;
      closed = true;
      for (const task of kept.values())
        void Promise.resolve(task.writing).finally(() => task.lock.release());
      kept.clear();
    },
  };
}
