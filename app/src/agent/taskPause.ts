/**
 * Why a task waits for the person. The kind picks the buttons on its card and the reason is the
 * sentence it shows, the same in the Agent chat, during Create with AI and for a room.
 */
import {
  PROVIDER_LABEL,
  ProviderRequestError,
  providerFailureMessage,
  type ProviderFailureKind,
  type ProviderName,
} from "./providerFailure.ts";
import { LlmRefusalError, LlmResponseError } from "./llmShared.ts";

export type PauseKind =
  | ProviderFailureKind
  | "stopped"
  | "closed"
  | "budget"
  | "length"
  | "repeating"
  | "refused"
  | "new-chat";

export interface TaskPause {
  readonly kind: PauseKind;
  readonly reason: string;
}

/** A reply the model cut short at its own length limit; the work before it stands. */
export function reachedLengthLimit(error: unknown): boolean {
  return error instanceof LlmResponseError && /output limit/i.test(error.message);
}

export const STOPPED = "Stopped. Your work is kept.";
/** A page that closed, crashed or gave its game to another tab while the task worked. */
export const CLOSED_PAUSE: TaskPause = {
  kind: "closed",
  reason: "This stopped before it finished. Your work is kept.",
};
export const LENGTH_PAUSE: TaskPause = {
  kind: "length",
  reason: "The reply reached the model's length limit. Continue to let it finish.",
};

/** The provider takes this conversation no longer; the edits go on without it. */
export function newChatPause({ kind, provider }: ProviderRequestError): TaskPause {
  const why =
    kind === "too-large"
      ? "This conversation is too long for the model."
      : `${PROVIDER_LABEL[provider]} refused this request twice.`;
  return { kind: "new-chat", reason: `${why} Continue in a new chat to keep the work.` };
}

/**
 * The card for a request that failed. The provider's own words go to Developer activity. A room
 * and a new game have no message field, so their card never asks for a message.
 */
export function pauseAfter(error: unknown, provider: string, inChat = true): TaskPause {
  if (reachedLengthLimit(error)) return LENGTH_PAUSE;
  if (error instanceof LlmRefusalError)
    return {
      kind: "refused",
      reason: inChat
        ? "The model declined this request. Send a different message, or choose another model in AI settings."
        : "The model declined this request. Choose another model in AI settings.",
    };
  if (error instanceof ProviderRequestError) return { kind: error.kind, reason: error.message };
  return {
    kind: "general",
    reason: providerFailureMessage("general", provider as ProviderName),
  };
}
