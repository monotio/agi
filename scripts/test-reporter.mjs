// The unit suites' output (`npm test`, `test:app`, `test:skills`, `eval:replay`):
// each failing test with its place and error, then one closing line. A fresh clone
// skips about 200 tests for want of game files, so that line says why it is normal.
// Add `--test-reporter=spec` to a `node --test` command to see every test.
import { relative } from "node:path";
import { inspect } from "node:util";

/** Output a test file printed, kept for the case that one of its tests fails. */
const PRINTED_MAX = 4000;

/** The error with its stack in this repository, and the values a custom message leaves out. */
function reason(error) {
  const cause = error?.cause ?? error;
  if (!(cause instanceof Error)) return typeof cause === "string" ? cause : inspect(cause);
  const stack = String(cause.stack ?? cause)
    .split("\n")
    .filter((line) => !/^\s+at .*\bnode:/.test(line))
    .join("\n");
  if (cause.code !== "ERR_ASSERTION" || cause.generatedMessage) return stack;
  return `${stack}\nexpected: ${inspect(cause.expected)}\nactual: ${inspect(cause.actual)}`;
}

const indent = (text) => text.trimEnd().replace(/^(?=.)/gm, "  ");

/** @param {AsyncIterable<{ type: string, data: any }>} source */
export default async function* report(source) {
  const printed = new Map();
  const failedFiles = new Set();
  const otherSkips = new Set();
  let failed = 0;
  // Counted here, because Node leaves a skipped group of tests out of its total.
  let skipped = 0;
  let missingGames = 0;
  for await (const { type, data } of source) {
    if (type === "test:stdout" || type === "test:stderr")
      printed.set(data.file, ((printed.get(data.file) ?? "") + data.message).slice(-PRINTED_MAX));
    if (type === "test:pass" && typeof data.skip === "string") {
      skipped++;
      if (/^Place (?:your own|the) /.test(data.skip)) missingGames++;
      else otherSkips.add(data.skip);
    }
    // A parent whose subtests failed adds nothing to their own lines.
    if (
      type === "test:fail" &&
      data.todo === undefined &&
      data.details.error?.failureType !== "subtestsFailed"
    ) {
      failed++;
      failedFiles.add(data.file);
      const file = data.file ? relative(process.cwd(), data.file) : "unknown";
      yield `✖ ${data.name}\n  location: ${file}:${data.line ?? 1}:${data.column ?? 1}\n${indent(reason(data.details.error))}\n\n`;
    }
    if (type === "test:summary" && data.file === undefined) {
      for (const file of failedFiles)
        if (printed.has(file))
          yield `Printed by ${relative(process.cwd(), file)}:\n${indent(printed.get(file))}\n\n`;
      yield `Tests: ${data.counts.passed} passed, ${failed} failed, ${skipped} skipped in ${Math.round(data.duration_ms / 1000)} s.`;
      if (missingGames)
        yield ` Skipped for want of your own game files in games/: ${missingGames}, which is normal without them (docs/testing.md#optional-fixtures).`;
      yield otherSkips.size ? ` Other skips: ${[...otherSkips].join("; ")}.\n` : "\n";
    }
  }
}
