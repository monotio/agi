/**
 * Hang deadlines for unit tests and evals, shared by kind of work. A deadline
 * catches a hang; it does not measure speed, so each one leaves room for a
 * loaded machine running `npm run check`'s suites side by side. Watchdogs that
 * bound the code under test itself keep their own limits beside the test.
 */
export const DEADLINES = {
  /** An in-process condition polled between event-loop turns. */
  poll: 10_000,
  /** One child process: node startup, type-stripping or loading its tool, and its work. */
  childProcess: 120_000,
  /** A test that runs one child process, outliving the child's deadline so its output is reported. */
  childProcessTest: 180_000,
} as const;
