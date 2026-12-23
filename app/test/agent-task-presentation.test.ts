import assert from "node:assert/strict";
import test from "node:test";
import { taskResumeLabel, taskSpendLabel } from "../src/agent/agentTaskPresentation.ts";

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

test("a task that failed offers Try again, and a paused one Continue", () => {
  for (const pause of ["stopped", "closed", "budget", "length", "repeating"] as const)
    assert.equal(taskResumeLabel({ pause }), "Continue");
  for (const pause of ["cut-off", "offline", "key", "general"] as const)
    assert.equal(taskResumeLabel({ pause }), "Try again");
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
