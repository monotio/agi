/**
 * An edit task that stopped before it finished. It holds what Continue needs and nothing the
 * chat already saves: the task's messages stay in its chat.
 */
import type { AgentRequest } from "../../../src/agent/chats.ts";
import { sameProjectContent, type ProjectContent } from "../../../src/authoring/projectContent.ts";
import type { AgentTaskContent } from "../project/agentTaskRecords.ts";
import type { AgentRunState, TaskSpend } from "./agentRun.ts";
import type { TaskPause } from "./taskPause.ts";

/** One staged part: what the game held when the task read it, and the Agent's version. */
export interface UnfinishedChange {
  readonly key: string;
  readonly before: ProjectContent | null;
  readonly content: ProjectContent | null;
}

export interface UnfinishedTask {
  readonly request: AgentRequest;
  readonly provider: string;
  readonly model: string;
  /**
   * The conversation up to the last finished step. Null when it cannot be sent again: Continue
   * then repeats the request and names the staged parts.
   */
  readonly transcript: unknown[] | null;
  /** Entries of the chat's own transcript the task has seen; later ones are decisions made since. */
  readonly decisions: number;
  /** Follow-up questions this task already answered. */
  readonly answers: readonly { readonly text: string; readonly needsHandover: boolean }[];
  /** A follow-up reached the model and still waits for its answer. */
  readonly awaitingAnswer: boolean;
  readonly label: string | undefined;
  readonly changes: readonly UnfinishedChange[];
  /** The result must wait for the creator, whatever the approval mode. */
  readonly review: boolean;
  readonly spend: TaskSpend;
}

/** The stored form. The request is in the chat, and so is a follow-up that waits for its answer. */
export function taskContent(chatId: string, task: UnfinishedTask): AgentTaskContent {
  const { request: _saved, awaitingAnswer: _derived, label, ...rest } = task;
  return { chatId, ...rest, label: label ?? null };
}

/** What a stopped task reports when it is discarded: the parts it drops and the ones it applied. */
export interface TaskOutcome {
  readonly discarded: readonly string[];
  readonly persisted: readonly {
    readonly resources: readonly string[];
    readonly documentId: string;
    readonly commit: string | null;
  }[];
}

/** An unfinished task as its card shows it. */
export interface PausedTask {
  readonly task: UnfinishedTask;
  readonly pause: TaskPause;
  readonly state: AgentRunState;
  readonly outcome: TaskOutcome;
}

/**
 * The staged parts over the game as it is now, without merging: a part that already equals the
 * Agent's version needs nothing, and a part that changed since the task read it is named, so the
 * creator sees both versions in a review.
 */
export function restageChanges(
  changes: readonly UnfinishedChange[],
  documents: Readonly<Record<string, ProjectContent>>,
): { documents: Record<string, ProjectContent>; staged: string[]; changedSince: string[] } {
  const next = { ...documents };
  const staged: string[] = [];
  const changedSince: string[] = [];
  for (const { key, before, content } of changes) {
    const now = documents[key];
    if (sameProjectContent(now, content)) continue;
    if (!sameProjectContent(now, before)) changedSince.push(key);
    staged.push(key);
    if (content === null) delete next[key];
    else next[key] = content;
  }
  return { documents: next, staged, changedSince };
}

/** Whether a conversation ends with the model's words, so it needs a message before it goes on. */
export function endsWithReply(transcript: readonly unknown[]): boolean {
  const last = transcript.at(-1) as { role?: unknown; type?: unknown } | undefined;
  if (last === undefined) return true;
  return last.role !== "user" && last.type !== "function_call_output";
}
