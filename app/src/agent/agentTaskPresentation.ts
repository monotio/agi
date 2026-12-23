import { formatDollars, formatSpent } from "./reportedSpend.ts";
import type { AgentRunState } from "./agentRun.ts";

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

/** After a failure the same request is sent again; any other pause simply goes on. */
export function taskResumeLabel(task: Pick<AgentRunState, "pause">): "Continue" | "Try again" {
  switch (task.pause) {
    case undefined:
    case "stopped":
    case "closed":
    case "budget":
    case "length":
    case "repeating":
      return "Continue";
    default:
      return "Try again";
  }
}
