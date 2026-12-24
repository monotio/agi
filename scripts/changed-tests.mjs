#!/usr/bin/env node
// `npm run test:changed -- <base>` runs the unit tests that the changes since <base> can reach:
// each test that imports a changed file, directly or through others. A test that reads files or
// starts programs has inputs that its imports do not show, so it always runs. The walkthroughs
// and everything left out here run in `npm run gate`.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";

const IMPORT = /(?:\bfrom|\bimport|\bnew URL\()\s*\(?\s*["'](\.[^"'?]+)/g;
const HIDDEN_INPUT =
  /\b(?:read(?:File|dir)\w*|existsSync|statSync|createReadStream|spawn\w*|exec(?:File)?Sync|execFile|fork)\b|\bimport\(\s*[^\s"']/;
const isTest = (file) => /^(?:app\/)?test\/(?!walkthroughs-)[^/]+\.test\.ts$/.test(file);
/** Helpers that read nothing but the games in games/. */
const READS_GAMES = /^(?:games\/.+|test\/(?:fixtures|game-fixture|speedrun\/\w+)\.ts)$/;
const isProduct = (file) => /^(?:app\/)?src\//.test(file);

/**
 * @param {Record<string, string>} sources the text of every module, by its path
 * @param {readonly string[]} changed the paths of the changed files, deleted ones included
 * @returns {string[]} the test files to run
 */
export function reachedTests(sources, changed) {
  const imports = new Map();
  // The files that are a reason to run each test that reaches them.
  const reasons = new Set(changed);
  const games = changed.some((file) => file.startsWith("games/"));
  for (const [file, text] of Object.entries(sources)) {
    const folder = posix.dirname(file);
    imports.set(
      file,
      [...text.matchAll(IMPORT)].map(([, to]) => posix.join(folder, to)),
    );
    if (isProduct(file) || (READS_GAMES.test(file) && !games)) continue;
    if (HIDDEN_INPUT.test(text)) reasons.add(file);
  }
  return Object.keys(sources).filter((test) => {
    if (!isTest(test)) return false;
    // A set visits what is added while it is walked.
    const reached = new Set([test]);
    for (const file of reached) for (const next of imports.get(file) ?? []) reached.add(next);
    return !reached.isDisjointFrom(reasons);
  });
}

function main() {
  const [base, ...options] = process.argv.slice(2);
  if (!base) throw new Error("Usage: npm run test:changed -- <base commit or branch>");
  const git = (...args) =>
    execFileSync("git", args, { encoding: "utf8" }).split("\0").filter(Boolean);
  const start = execFileSync("git", ["merge-base", base, "HEAD"], { encoding: "utf8" }).trim();
  const untracked = git("ls-files", "--others", "--exclude-standard", "-z");
  const changed = [...git("diff", "--name-only", "--no-renames", "-z", start), ...untracked];
  const modules = [...git("ls-files", "-z"), ...untracked].filter(
    (file) => /\.(?:ts|mjs|js|vue)$/.test(file) && existsSync(file),
  );
  const sources = Object.fromEntries(modules.map((file) => [file, readFileSync(file, "utf8")]));
  const tests = reachedTests(sources, changed);
  const all = modules.filter(isTest).length;
  console.log(
    `${tests.length} of ${all} test files can notice the ${changed.length} files changed since ` +
      `${start.slice(0, 12)}. The other ${all - tests.length} did not run.`,
  );
  if (!tests.length) return;
  const { status } = spawnSync(
    process.execPath,
    [
      ...["--import", "./test/no-network.ts", "--test", "--experimental-strip-types"],
      ...["--test-reporter=./scripts/test-reporter.mjs", ...options],
      ...[`--test-concurrency=${process.env["AGI_WORKERS"] ?? 4}`, ...tests],
    ],
    { stdio: "inherit" },
  );
  process.exitCode = status ?? 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
