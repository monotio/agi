import { test } from "node:test";
import assert from "node:assert/strict";
import { formatSpent } from "../src/agent/reportedSpend.ts";
import { imageReportedSpend } from "../src/studio/creative/imageSpend.ts";

test("spent copy uses cents, small amounts, unknown prices and lower bounds", () => {
  const exact = { amount: 0.07, priceKnown: true, incomplete: false, budget: 5 };
  assert.equal(formatSpent(exact), "$0.07 of $5 spent");
  assert.equal(formatSpent({ ...exact, amount: 0.009 }), "less than $0.01 of $5 spent");
  assert.equal(formatSpent({ ...exact, amount: 0 }), "$0.00 of $5 spent");
  assert.equal(formatSpent({ ...exact, priceKnown: false }), "Spent: see your usage");
  assert.equal(
    formatSpent({ ...exact, incomplete: true }),
    "Spent at least $0.07; see your usage for the total",
  );
});

test("image spend prices only reported text, image input and output tokens", () => {
  // 2,000 × $5/M + 3,000 × $8/M + 1,200 × $30/M = $0.07.
  const usage = { inputTextTokens: 2000, inputImageTokens: 3000, outputTokens: 1200 };
  assert.deepEqual(imageReportedSpend("gpt-image-2.5-sunburst", usage), {
    amount: 0.07,
    priceKnown: true,
    incomplete: false,
  });
  assert.equal(imageReportedSpend("gpt-image-2", usage).amount, 0.07);
  assert.equal(
    imageReportedSpend("gpt-image-2", {
      inputTextTokens: 2000,
      inputImageTokens: 3000,
      outputImageTokens: 1200,
    }).amount,
    0.07,
  );
  // OpenAI bills total outputTokens at $30/M even when outputImageTokens is smaller.
  assert.equal(
    imageReportedSpend("gpt-image-2", {
      inputTextTokens: 2000,
      inputImageTokens: 3000,
      outputTokens: 1500,
      outputImageTokens: 1200,
    }).amount,
    0.079,
  );
});

test("unknown image prices and missing image usage never invent spend", () => {
  assert.equal(
    formatSpent(imageReportedSpend("unknown", { outputTokens: 1200 })),
    "Spent: see your usage",
  );
  assert.equal(
    formatSpent(imageReportedSpend("gpt-image-2.5-sunburst")),
    "Spent at least $0.00; see your usage for the total",
  );
  assert.equal(imageReportedSpend("gpt-image-2", { totalTokens: 9999 }).amount, 0);
});

test("partial completed image usage contributes a measured lower bound", () => {
  const spend = imageReportedSpend("gpt-image-2", { outputImageTokens: 1200 });
  // The returned 1,200 output image tokens cost $30/M; input usage was absent.
  assert.equal(spend.amount, 0.036);
  assert.equal(spend.incomplete, true);
});

test("lower bounds round down to cents and identify reported fractions of a cent", () => {
  assert.equal(
    formatSpent({ amount: 0.018, priceKnown: true, incomplete: true }),
    "Spent at least $0.01; see your usage for the total",
  );
  assert.equal(
    formatSpent({ amount: 0.009, priceKnown: true, incomplete: true }),
    "Spent at least $0.00 (less than $0.01 reported); see your usage for the total",
  );
});

test("cached image input is charged once at the cached rate", () => {
  // 2,000 text × $5/M + 2,000 fresh images × $8/M + 1,000 cached × $2/M
  // + 1,200 output × $30/M = $0.064.
  for (const model of [
    "gpt-image-2",
    "gpt-image-2.5-sunburst",
    "gpt-image-2.5-flare",
    "gpt-image-2.6-sunburst",
    "gpt-image-2.6-flare",
  ])
    assert.deepEqual(
      imageReportedSpend(model, {
        inputTextTokens: 2000,
        inputImageTokens: 3000,
        inputCachedTokens: 1000,
        outputTokens: 1200,
      }),
      { amount: 0.064, priceKnown: true, incomplete: false },
    );
});

test("a finished message without reported usage says so instead of waiting", () => {
  // The compact label is written once, when the task ends; nothing updates it later.
  assert.equal(
    formatSpent({ amount: 0, priceKnown: true, incomplete: true }, "compact"),
    "Usage not reported",
  );
  assert.equal(
    formatSpent({ amount: 0.018, priceKnown: true, incomplete: true, budget: 5 }, "compact"),
    "$0.01+ / $5 spent",
  );
});

test("Gemini image spend prices input, text/thinking output, and image output separately", () => {
  // Nano Banana 3: 2,000 input * $1.50/M + 1,000 text/thinking * $7.50/M + 1,120 image * $30/M
  // = $0.003 + $0.0075 + $0.0336 = $0.0441.
  const nb3 = imageReportedSpend("gemini-nano-banana-3", {
    inputTextTokens: 1000,
    inputImageTokens: 1000,
    outputTextTokens: 1000,
    outputImageTokens: 1120,
  });
  assert.equal(nb3.priceKnown, true);
  assert.equal(nb3.incomplete, false);
  assert.ok(Math.abs(nb3.amount - 0.0441) < 1e-12, `expected 0.0441, got ${nb3.amount}`);
  // Nano Banana 3 2K image only: 1,680 * $30/M = $0.0504.
  const nb3TwoK = imageReportedSpend("gemini-nano-banana-3", {
    inputTextTokens: 0,
    inputImageTokens: 0,
    outputTextTokens: 0,
    outputImageTokens: 1680,
  });
  assert.ok(Math.abs(nb3TwoK.amount - 0.0504) < 1e-12, `expected 0.0504, got ${nb3TwoK.amount}`);
  // Nano Banana 2: 2,000 input * $0.50/M + 1,000 text * $3/M + 1,000 image * $60/M
  // = $0.001 + $0.003 + $0.060 = $0.064.
  assert.deepEqual(
    imageReportedSpend("gemini-3.1-flash-image", {
      inputTextTokens: 1000,
      inputImageTokens: 1000,
      outputTextTokens: 1000,
      outputImageTokens: 1000,
    }),
    { amount: 0.064, priceKnown: true, incomplete: false },
  );
  // Nano Banana Pro: 1,000 input * $2/M + 1,000 text * $12/M + 1,000 image * $120/M
  // = $0.002 + $0.012 + $0.120 = $0.134.
  assert.deepEqual(
    imageReportedSpend("gemini-3-pro-image", {
      inputTextTokens: 1000,
      inputImageTokens: 0,
      outputTextTokens: 1000,
      outputImageTokens: 1000,
    }),
    { amount: 0.134, priceKnown: true, incomplete: false },
  );
  // Missing image output token count stays incomplete even when text tokens were reported.
  const partial = imageReportedSpend("gemini-3.1-flash-image", {
    inputTextTokens: 1000,
    inputImageTokens: 0,
    outputTextTokens: 1000,
  });
  assert.equal(partial.incomplete, true);
  assert.equal(partial.amount, 0.0035);
});
