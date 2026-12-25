import assert from "node:assert/strict";
import test from "node:test";
import { pauseActions, taskSpendLabel } from "../src/agent/agentTaskPresentation.ts";
import type { PauseKind } from "../src/agent/taskPause.ts";

test("task spend separates reported charges from a budget and missing usage", () => {
  assert.equal(
    taskSpendLabel({
      spent: 0,
      budget: 5,
      priceKnown: true,
      usageIncomplete: false,
      requests: 1,
      status: "running",
    }),
    "$5 budget · usage pending",
  );
  assert.equal(
    taskSpendLabel({
      spent: 2,
      budget: 5,
      priceKnown: true,
      usageIncomplete: false,
      requests: 1,
      status: "idle",
    }),
    "$2 / $5 spent",
  );
  assert.equal(
    taskSpendLabel({
      spent: 0,
      budget: 5,
      priceKnown: true,
      usageIncomplete: true,
      requests: 1,
      status: "idle",
    }),
    "$5 budget · usage pending",
  );
  assert.equal(
    taskSpendLabel({
      spent: 0.019,
      budget: 5,
      priceKnown: true,
      usageIncomplete: true,
      requests: 1,
      status: "idle",
    }),
    "$0.01+ / $5 spent",
  );
  assert.equal(
    taskSpendLabel({
      spent: 0,
      budget: 5,
      priceKnown: false,
      usageIncomplete: true,
      requests: 0,
      status: "idle",
    }),
    "$5 budget",
  );
  assert.equal(
    taskSpendLabel({
      spent: 0,
      budget: 5,
      priceKnown: false,
      usageIncomplete: true,
      requests: 1,
      status: "idle",
    }),
    "$5 budget · usage unavailable",
  );
});

test("a paused card offers only the buttons that can help", () => {
  const buttons = (pause: PauseKind, newGame = false) => {
    const { resume, settings, activity } = pauseActions(pause, newGame);
    return [settings && "AI settings", activity && "Open Developer activity", resume].filter(
      Boolean,
    );
  };
  for (const pause of ["stopped", "closed", "budget", "length", "repeating"] as const)
    assert.deepEqual(buttons(pause), ["Continue"]);
  for (const pause of [
    "billing",
    "rate-limit",
    "unavailable",
    "offline",
    "timeout",
    "cut-off",
  ] as const)
    assert.deepEqual(buttons(pause), ["Try again"]);
  for (const pause of ["key", "permission", "model"] as const)
    assert.deepEqual(buttons(pause), ["AI settings", "Try again"]);
  assert.deepEqual(buttons("refused"), ["AI settings"]);
  assert.deepEqual(buttons("new-chat"), ["Continue in new chat"]);
  assert.deepEqual(buttons("general"), ["Open Developer activity", "Try again"]);
  // The card of a new game is its maker's only way to AI settings.
  for (const pause of ["stopped", "budget"] as const)
    assert.deepEqual(buttons(pause, true), ["AI settings", "Continue"]);
  assert.deepEqual(buttons("billing", true), ["AI settings", "Try again"]);
});

test("a task taken up again shows what it already spent before its next request", () => {
  assert.equal(
    taskSpendLabel({
      spent: 0.6,
      budget: 1,
      priceKnown: true,
      usageIncomplete: false,
      requests: 0,
      status: "paused",
    }),
    "$0.60 / $1 spent",
  );
});
