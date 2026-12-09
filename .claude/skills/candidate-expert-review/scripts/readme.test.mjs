import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

const BUILD_SCRIPT = path.resolve(import.meta.dirname, "build.mjs");
const VERIFY_SCRIPT = path.resolve(import.meta.dirname, "verify.mjs");
const README_SCRIPT = path.resolve(import.meta.dirname, "readme.mjs");
const temporaryRoots = [];

afterEach(() => {
  for (const dir of temporaryRoots.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createVerifiedFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "agi-expert-readme-"));
  temporaryRoots.push(root);

  const worktree = path.join(root, "repo");
  mkdirSync(worktree);
  git(worktree, "init", "--initial-branch=main");
  git(worktree, "config", "user.email", "tests@example.invalid");
  git(worktree, "config", "user.name", "Skill Tests");
  writeFileSync(path.join(worktree, "alpha.txt"), "alpha v1\n");
  writeFileSync(path.join(worktree, "beta.txt"), "beta v1\n");
  git(worktree, "add", ".");
  git(worktree, "commit", "-m", "seed");
  const commit = git(worktree, "rev-parse", "HEAD");

  const candidate = path.join(root, "release-1.3");
  const work = path.join(candidate, "work");
  mkdirSync(work, { recursive: true });
  mkdirSync(path.join(candidate, "captures"), { recursive: true });
  writeFileSync(path.join(candidate, "captures", "01.png"), "png");

  writeFileSync(
    path.join(work, "angles.mjs"),
    `export const ANGLES = {
  1: { file: 'angle-one.md', title: 'First angle', sections: [{ title: 'Alpha', items: ['alpha.txt'] }] },
  2: { file: 'angle-two.md', title: 'Second angle', sections: [{ title: 'Beta', items: ['beta.txt'] }] },
};
`,
  );
  writeFileSync(path.join(work, "shared-framing.md"), "Shared at `{{HEAD_SHORT}}`.\n");
  const questions = (prefix) =>
    [1, 2, 3, 4, 5].map((i) => `${i}. **${prefix} ${i}:** Details?`).join("\n");
  writeFileSync(
    path.join(work, "angle-1.md"),
    `## Angle 1\n\n### Questions\n\n${questions("First")}\n`,
  );
  writeFileSync(
    path.join(work, "angle-2.md"),
    `## Angle 2\n\n### Questions\n\n${questions("Second")}\n`,
  );

  execFileSync(
    process.execPath,
    [BUILD_SCRIPT, "--candidate", candidate, "--worktree", worktree, "--commit", commit],
    { encoding: "utf8" },
  );
  execFileSync(
    process.execPath,
    [VERIFY_SCRIPT, "--candidate", candidate, "--worktree", worktree, "--commit", commit],
    { encoding: "utf8" },
  );

  return { worktree, candidate, commit };
}

test("readme.mjs prints --help and exits zero", () => {
  const output = execFileSync(process.execPath, [README_SCRIPT, "--help"], { encoding: "utf8" });
  assert.match(output, /--candidate/u);
  assert.match(output, /--worktree/u);
  assert.match(output, /--commit/u);
});

test("readme.mjs writes README.md with the file table, byte counts, captures and questions", () => {
  const { worktree, candidate, commit } = createVerifiedFixture();
  const stdout = execFileSync(
    process.execPath,
    [README_SCRIPT, "--candidate", candidate, "--worktree", worktree, "--commit", commit],
    { encoding: "utf8" },
  );

  assert.match(stdout, /^README\.md: \d+ bytes/u);
  const readme = readFileSync(path.join(candidate, "README.md"), "utf8");
  const oneSize = statSync(path.join(candidate, "angle-one.md")).size.toLocaleString("en-US");
  const twoSize = statSync(path.join(candidate, "angle-two.md")).size.toLocaleString("en-US");

  assert.match(readme, /^# Release 1\.3 outside-expert consultations/u);
  assert.ok(readme.includes(`| [angle-one.md](angle-one.md) | ${oneSize} | 1 | 5 |`));
  assert.ok(readme.includes(`| [angle-two.md](angle-two.md) | ${twoSize} | 1 | 5 |`));
  assert.ok(readme.includes(commit.slice(0, 12)));
  assert.match(readme, /1 UI captures sit in \[captures\/\]\(captures\/\)/u);
  assert.match(readme, /1\. \*\*First 1:\*\* Details\?/u);
  assert.match(readme, /5\. \*\*Second 5:\*\* Details\?/u);

  // Re-running verify.mjs checks the generated README.md for vendor names and secrets.
  execFileSync(
    process.execPath,
    [VERIFY_SCRIPT, "--candidate", candidate, "--worktree", worktree, "--commit", commit],
    { encoding: "utf8" },
  );
});

test("readme.mjs includes plain numbered questions in README.md", () => {
  const root = mkdtempSync(path.join(tmpdir(), "agi-expert-readme-plain-"));
  temporaryRoots.push(root);

  const worktree = path.join(root, "repo");
  mkdirSync(worktree);
  git(worktree, "init", "--initial-branch=main");
  git(worktree, "config", "user.email", "tests@example.invalid");
  git(worktree, "config", "user.name", "Skill Tests");
  writeFileSync(path.join(worktree, "alpha.txt"), "alpha v1\n");
  git(worktree, "add", ".");
  git(worktree, "commit", "-m", "seed");
  const commit = git(worktree, "rev-parse", "HEAD");

  const candidate = path.join(root, "release-1.3");
  const work = path.join(candidate, "work");
  mkdirSync(work, { recursive: true });
  writeFileSync(
    path.join(work, "angles.mjs"),
    `export const ANGLES = {
  1: { file: 'angle-one.md', title: 'First angle', sections: [{ title: 'Alpha', items: ['alpha.txt'] }] },
};
`,
  );
  writeFileSync(path.join(work, "shared-framing.md"), "Shared at `{{HEAD_SHORT}}`.\n");
  const plainQuestions = [1, 2, 3, 4, 5].map((i) => `${i}. Plain question ${i}?`).join("\n");
  writeFileSync(
    path.join(work, "angle-1.md"),
    `## Angle 1\n\n### Questions\n\n${plainQuestions}\n`,
  );

  execFileSync(
    process.execPath,
    [BUILD_SCRIPT, "--candidate", candidate, "--worktree", worktree, "--commit", commit],
    { encoding: "utf8" },
  );
  execFileSync(
    process.execPath,
    [VERIFY_SCRIPT, "--candidate", candidate, "--worktree", worktree, "--commit", commit],
    { encoding: "utf8" },
  );
  execFileSync(
    process.execPath,
    [README_SCRIPT, "--candidate", candidate, "--worktree", worktree, "--commit", commit],
    { encoding: "utf8" },
  );

  const readme = readFileSync(path.join(candidate, "README.md"), "utf8");
  assert.ok(readme.includes("| [angle-one.md](angle-one.md) |"));
  assert.ok(readme.includes("| 1 | 5 |"));
  assert.match(readme, /1\. Plain question 1\?/u);
  assert.match(readme, /5\. Plain question 5\?/u);
});
