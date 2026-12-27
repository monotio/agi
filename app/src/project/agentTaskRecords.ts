/**
 * Agent tasks that have not finished, one record each beside the project, so a reload keeps
 * their work. The task's messages stay in its chat, and no Project file carries a record.
 */
import { checkProjectDocumentKey } from "../../../src/authoring/projectDocumentKey.ts";
import type { ProjectContent } from "../../../src/authoring/projectContent.ts";
import {
  historyLifetimeGuard,
  lifetimeHolds,
  storageError,
  liveLifetime,
  openDatabase,
  ProjectDeletedError,
  type HistoryLifetime,
} from "./gameBodyStorage.ts";

/** Above this a record is written without its transcript; the staged parts always stay. */
const MAX_TRANSCRIPT_CHARACTERS = 32 * 1024 * 1024;

export interface AgentTaskRecord {
  /** `agent-task/<game>/<task>`: the store's key. */
  readonly projectId: string;
  readonly format: "monotio.agi.agent-task";
  readonly version: 1;
  readonly savedAt: number;
  /** The game this task belongs to; a game removed and added again has another lifetime. */
  readonly lifetime: string;
  readonly chatId: string;
  readonly provider: string;
  readonly model: string;
  /** Entries of the chat's own transcript the task has seen. */
  readonly decisions: number;
  /** The conversation after the last finished step; null sends the request again. */
  readonly transcript: unknown[] | null;
  /** Ids of the follow-ups that conversation holds; the others are still to be sent. */
  readonly received: readonly string[];
  /** Follow-ups this task already answered. */
  readonly answers: readonly { readonly text: string; readonly needsHandover: boolean }[];
  /** A follow-up in that conversation still waits for its answer. */
  readonly awaitingAnswer: boolean;
  readonly label: string | null;
  /** Staged parts: what the game held when the task read it, and the Agent's version. */
  readonly changes: readonly {
    readonly key: string;
    readonly before: ProjectContent | null;
    readonly content: ProjectContent | null;
  }[];
  /** The result must wait for the creator. */
  readonly review: boolean;
  readonly spend: {
    readonly amount: number;
    readonly budget: number;
    readonly allowance: number;
    readonly priceKnown: boolean;
    readonly incomplete: boolean;
  };
}

/** The game a record is written under. Its identity changes when a built-in game becomes a remix. */
export interface TaskGame {
  readonly projectId: string;
  readonly lifetime: string;
}
export type AgentTaskContent = Omit<
  AgentTaskRecord,
  "projectId" | "format" | "version" | "savedAt" | "lifetime"
>;

/** `gameStorage` clears this prefix in the transaction that removes a game. */
const prefix = (projectId: string) => `agent-task/${projectId}/`;
export const agentTaskKey = (projectId: string, taskId: string): string =>
  `${prefix(projectId)}${taskId}`;

function visitTasks(
  store: IDBObjectStore,
  projectId: string,
  visit: (cursor: IDBCursorWithValue) => void,
): void {
  const from = prefix(projectId);
  const request = store.openCursor(IDBKeyRange.bound(from, `${from}\uffff`));
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) return;
    visit(cursor);
    cursor.continue();
  };
}

async function taskTransaction(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore, fail: (error: unknown) => void) => void,
): Promise<void> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("projects", mode);
    let failure: unknown;
    const fail = (error: unknown) => {
      failure ??= error;
      transaction.abort();
    };
    transaction.oncomplete = () => resolve();
    transaction.onabort = () =>
      reject(
        failure ??
          storageError(transaction.error) ??
          new DOMException("Project storage transaction aborted.", "AbortError"),
      );
    try {
      work(transaction.objectStore("projects"), fail);
    } catch (error) {
      fail(error);
    }
  });
}

/**
 * Write a task under its game, or refuse when the game was removed. `previous` is the key it was
 * saved under before the game became a remix: both change together, so a task never belongs to
 * two games. `newest` takes the transcript from the game's other tasks, which keep their work.
 */
export async function writeAgentTask(
  game: TaskGame,
  taskId: string,
  content: AgentTaskContent,
  { previous, newest = false }: { previous?: string | undefined; newest?: boolean } = {},
): Promise<string> {
  const key = agentTaskKey(game.projectId, taskId);
  const tooLong =
    content.transcript !== null &&
    JSON.stringify(content.transcript).length > MAX_TRANSCRIPT_CHARACTERS;
  const record = (transcript: unknown[] | null): AgentTaskRecord => ({
    ...content,
    projectId: key,
    format: "monotio.agi.agent-task",
    version: 1,
    savedAt: Date.now(),
    lifetime: game.lifetime,
    transcript,
  });
  const write = (row: AgentTaskRecord) =>
    taskTransaction("readwrite", (store, fail) => {
      const guard = historyLifetimeGuard(game.projectId, game.lifetime);
      const receipt = store.get(guard.key);
      receipt.onsuccess = () => {
        try {
          guard.check(receipt.result);
        } catch (error) {
          fail(error);
          return;
        }
        if (previous !== undefined && previous !== key) store.delete(previous);
        store.put(row);
        if (newest)
          visitTasks(store, game.projectId, (cursor) => {
            const other = cursor.value as Partial<AgentTaskRecord>;
            if (cursor.key === key || other.version !== 1 || !other.transcript) return;
            store.put({ ...other, transcript: null });
          });
      };
    });
  const full = record(tooLong ? null : content.transcript);
  try {
    await write(full);
  } catch (error) {
    // A full store may still have room for the work itself.
    if (full.transcript === null || error instanceof ProjectDeletedError) throw error;
    await write(record(null));
  }
  return key;
}

export async function removeAgentTask(key: string): Promise<void> {
  await taskTransaction("readwrite", (store) => {
    store.delete(key);
  });
}

export type StoredAgentTask =
  | { readonly taskId: string; readonly key: string; readonly record: AgentTaskRecord }
  | { readonly taskId: string; readonly key: string; readonly problem: "newer" | "damaged" };

/** The tasks saved for this game. Tasks of a removed game that had the same id are deleted. */
export async function loadAgentTasks(game: TaskGame): Promise<StoredAgentTask[]> {
  const found: StoredAgentTask[] = [];
  await taskTransaction("readwrite", (store) => {
    const receipt = store.get(`lifetime/${game.projectId}`);
    receipt.onsuccess = () => {
      const live = liveLifetime(receipt.result as HistoryLifetime | undefined);
      visitTasks(store, game.projectId, (cursor) => {
        const key = String(cursor.key);
        const taskId = key.slice(prefix(game.projectId).length);
        const read = readAgentTask(cursor.value);
        if (typeof read !== "string" && !lifetimeHolds(read.lifetime, live)) cursor.delete();
        else if (typeof read === "string") found.push({ taskId, key, problem: read });
        else found.push({ taskId, key, record: read });
      });
    };
  });
  return found;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isContent = (value: unknown): value is ProjectContent | null =>
  value === null || typeof value === "string" || value instanceof Uint8Array;

/** A newer or damaged record is reported and left as it is. Unknown extra fields are ignored. */
export function readAgentTask(raw: unknown): AgentTaskRecord | "newer" | "damaged" {
  if (!isRecord(raw) || raw["format"] !== "monotio.agi.agent-task") return "damaged";
  if (typeof raw["version"] === "number" && raw["version"] > 1) return "newer";
  const { spend, changes, answers, received, transcript } = raw;
  const text = (key: string) => typeof raw[key] === "string";
  const amount = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0;
  if (
    raw["version"] !== 1 ||
    !["projectId", "lifetime", "chatId", "provider", "model"].every(text) ||
    !amount(raw["savedAt"]) ||
    !Number.isSafeInteger(raw["decisions"]) ||
    Number(raw["decisions"]) < 0 ||
    typeof raw["review"] !== "boolean" ||
    typeof raw["awaitingAnswer"] !== "boolean" ||
    !(raw["label"] === null || text("label")) ||
    !isRecord(spend) ||
    !amount(spend["amount"]) ||
    !amount(spend["budget"]) ||
    !amount(spend["allowance"]) ||
    !spend["allowance"] ||
    typeof spend["priceKnown"] !== "boolean" ||
    typeof spend["incomplete"] !== "boolean" ||
    !Array.isArray(received) ||
    !received.every((id) => typeof id === "string") ||
    !Array.isArray(answers) ||
    !answers.every(
      (answer: unknown) =>
        isRecord(answer) &&
        typeof answer["text"] === "string" &&
        typeof answer["needsHandover"] === "boolean",
    ) ||
    !Array.isArray(changes) ||
    !changes.every(
      (change: unknown) =>
        isRecord(change) &&
        typeof change["key"] === "string" &&
        isContent(change["before"]) &&
        isContent(change["content"]),
    )
  )
    return "damaged";
  const record = raw as unknown as AgentTaskRecord;
  try {
    for (const { key } of record.changes) checkProjectDocumentKey(key);
  } catch {
    return "damaged";
  }
  // The work is what matters: a transcript that cannot be sent only costs a fresh start.
  return Array.isArray(transcript) ? record : { ...record, transcript: null };
}
