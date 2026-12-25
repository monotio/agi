import { formatDollars, formatSpent } from "./reportedSpend.ts";
import type { AgentRunState } from "./agentRun.ts";
import type { PauseKind } from "./taskPause.ts";

export function taskSpendLabel(
  task: Pick<
    AgentRunState,
    "spent" | "budget" | "priceKnown" | "usageIncomplete" | "requests" | "status"
  >,
): string {
  const budget = formatDollars(task.budget);
  if (task.requests === 0 && task.spent === 0) return `${budget} budget`;
  if (!task.priceKnown) return `${budget} budget · usage unavailable`;
  if ((task.usageIncomplete || task.status === "running") && task.spent === 0)
    return `${budget} budget · usage pending`;
  return formatSpent(
    {
      amount: task.spent,
      budget: task.budget,
      priceKnown: task.priceKnown,
      incomplete: task.usageIncomplete,
    },
    "compact",
  );
}

export interface PauseActions {
  /** Sends the same request again after a failure; any other pause simply goes on. */
  readonly resume: "Continue" | "Try again" | "Continue in new chat" | null;
  readonly settings: boolean;
  readonly activity: boolean;
}

/**
 * The buttons a paused task offers beside Discard: only the ones that can help. While a new game
 * is made its card is the only way to AI settings, so it always has them.
 */
export function pauseActions(pause: PauseKind | undefined, newGame = false): PauseActions {
  switch (pause) {
    case undefined:
    case "stopped":
    case "closed":
    case "budget":
    case "length":
    case "repeating":
      return { resume: "Continue", settings: newGame, activity: false };
    case "new-chat":
      return { resume: "Continue in new chat", settings: false, activity: false };
    case "refused":
      return { resume: null, settings: true, activity: false };
    case "key":
    case "permission":
    case "model":
      return { resume: "Try again", settings: true, activity: false };
    default:
      return { resume: "Try again", settings: newGame, activity: pause === "general" };
  }
}
