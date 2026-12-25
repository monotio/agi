#!/usr/bin/env node
// `npm run rework [base]` names product files that keep being fixed on this branch: three or
// more commits each rewrote lines that another commit of the same branch had written. That
// is the moment to question the design. The gate prints it; it never fails a run.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const FIXES = 3;
/** Fewer rewritten lines than this are a rename or a comment more often than a fix. */
const LINES = 3;

/** @returns {{ file: string, commits: string[] }[]} most reworked first, commits oldest first */
export function reworkedFiles(base, { cwd = process.cwd(), paths = ["src", "app/src"] } = {}) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 2 ** 28 });
  const branch = git("rev-list", "--reverse", "--parents", `${base}..HEAD`)
    .trim()
    .split("\n")
    .map((line) => line.split(" "));
  const own = new Set(branch.map(([commit]) => commit));
  const found = {};
  for (const [commit, parent, merged] of branch) {
    // The branch's first commit has only released lines to rewrite, and a merge writes none.
    if (merged || !own.has(parent)) continue;
    const ranges = {};
    let file = "";
    const diff = git(
      "diff",
      "-U0",
      "--no-renames",
      "--diff-filter=M",
      parent,
      commit,
      "--",
      ...paths,
    );
    for (const line of diff.split("\n")) {
      if (line.startsWith("--- a/")) file = line.slice("--- a/".length);
      const removed = /^@@ -(\d+)(?:,(\d+))? /.exec(line);
      if (removed && removed[2] !== "0")
        (ranges[file] ??= []).push(`-L${removed[1]},+${removed[2] ?? 1}`);
    }
    for (const [path, lines] of Object.entries(ranges)) {
      const blame = git("blame", "-s", "--abbrev=40", ...lines, `${base}..${parent}`, "--", path);
      const rewritten = blame.split("\n").filter((line) => own.has(line.slice(0, 40)));
      if (rewritten.length >= LINES) (found[path] ??= []).push(commit);
    }
  }
  return Object.entries(found)
    .filter(([, commits]) => commits.length >= FIXES)
    .map(([file, commits]) => ({ file, commits }))
    .sort((a, b) => b.commits.length - a.commits.length);
}

/** The warning for the branch checked out here, or nothing to say. */
export function describeRework(base) {
  const git = (...args) =>
    execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const start = (base ? [base] : ["origin/main", "main"])
    .map((ref) => {
      try {
        return git("merge-base", "HEAD", ref);
      } catch {
        return undefined;
      }
    })
    .find(Boolean);
  if (!start) return "Repeated fixes were not counted: this checkout has no main branch.";
  const files = reworkedFiles(start);
  if (files.length === 0) return "";
  const lines = files.map(({ file, commits }) => {
    const last = git("log", "-1", "--format=%h %s", commits.at(-1));
    return `  ${file}: ${commits.length} times, last in ${last}`;
  });
  return [
    "Fixed again and again on this branch. Question the design before the next fix:",
    ...lines,
  ].join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  console.log(
    describeRework(process.argv[2]) || "No product file keeps being fixed on this branch.",
  );
