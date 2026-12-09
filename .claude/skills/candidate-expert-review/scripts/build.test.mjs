import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

const SCRIPT = path.resolve(import.meta.dirname, "build.mjs");
const temporaryRoots = [];

afterEach(() => {
  for (const dir of temporaryRoots.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "agi-expert-build-"));
  temporaryRoots.push(root);

  const worktree = path.join(root, "repo");
  mkdirSync(worktree);
  git(worktree, "init", "--initial-branch=main");
  git(worktree, "config", "user.email", "tests@example.invalid");
  git(worktree, "config", "user.name", "Skill Tests");
  writeFileSync(path.join(worktree, "alpha.txt"), "line 1\nline 2\nline 3\n");
  writeFileSync(path.join(worktree, "beta.txt"), "first\n");
  git(worktree, "add", ".");
  git(worktree, "commit", "-m", "seed");
  const baseCommit = git(worktree, "rev-parse", "HEAD");

  writeFileSync(path.join(worktree, "beta.txt"), "first\nsecond\n");
  git(worktree, "add", "beta.txt");
  git(worktree, "commit", "-m", "update beta");
  const headCommit = git(worktree, "rev-parse", "HEAD");

  const candidate = path.join(root, "release-1.3");
  const work = path.join(candidate, "work");
  mkdirSync(work, { recursive: true });

  writeFileSync(
    path.join(work, "angles.mjs"),
    `export const ANGLES = {
  1: {
    file: 'angle-one.md',
    title: 'First angle',
    sections: [
      { title: 'Alpha file', items: [['alpha.txt', [[1, 2]]]] },
    ],
  },
  2: {
    file: 'angle-two.md',
    title: 'Second angle',
    sections: [
      { title: 'Beta diff', items: [{ kind: 'diff', base: '${baseCommit}', head: '${headCommit}', path: 'beta.txt' }] },
    ],
  },
};
`,
  );
  writeFileSync(
    path.join(work, "shared-framing.md"),
    "Shared framing at `{{HEAD}}` (`{{HEAD_SHORT}}`).\n",
  );
  const questions = [1, 2, 3, 4, 5].map((i) => `${i}. **Question ${i}:** Details?`).join("\n");
  writeFileSync(path.join(work, "angle-1.md"), `## Angle 1\n\n### Questions\n\n${questions}\n`);
  writeFileSync(path.join(work, "angle-2.md"), `## Angle 2\n\n### Questions\n\n${questions}\n`);

  return { worktree, candidate, baseCommit, headCommit };
}

test("build.mjs prints --help and exits zero", () => {
  const output = execFileSync(process.execPath, [SCRIPT, "--help"], { encoding: "utf8" });
  assert.match(output, /--candidate/u);
  assert.match(output, /--worktree/u);
  assert.match(output, /--commit/u);
});

test("build.mjs assembles a two-angle fixture candidate with framing and extracted evidence", () => {
  const { worktree, candidate, headCommit } = createFixture();
  const stdout = execFileSync(
    process.execPath,
    [SCRIPT, "--candidate", candidate, "--worktree", worktree, "--commit", headCommit],
    { encoding: "utf8" },
  );

  assert.match(stdout, /angle-one\.md: framing \d+ bytes, total \d+ bytes/u);
  assert.match(stdout, /angle-two\.md: framing \d+ bytes, total \d+ bytes/u);

  const one = readFileSync(path.join(candidate, "angle-one.md"), "utf8");
  const two = readFileSync(path.join(candidate, "angle-two.md"), "utf8");
  assert.match(one, /^# Release 1\.3 outside-expert consultation · First angle/u);
  assert.ok(one.includes(`\`${headCommit}\` (\`${headCommit.slice(0, 12)}\`)`));
  assert.match(one, /### File: `alpha\.txt` \(lines 1-2\)\n\n```text\nline 1\nline 2\n```/u);
  assert.match(two, /^# Release 1\.3 outside-expert consultation · Second angle/u);
  assert.match(two, /### Diff: `beta\.txt`/u);
  assert.ok(existsSync(path.join(candidate, "work", "plan-1.json")));
  assert.ok(existsSync(path.join(candidate, "work", "framing-2.md")));
});

test("build.mjs rejects a dirty worktree or mismatched commit", () => {
  const { worktree, candidate, baseCommit, headCommit } = createFixture();
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [SCRIPT, "--candidate", candidate, "--worktree", worktree, "--commit", baseCommit],
        { encoding: "utf8", stdio: "pipe" },
      ),
    /does not match commit/u,
  );

  writeFileSync(path.join(worktree, "alpha.txt"), "modified\n");
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [SCRIPT, "--candidate", candidate, "--worktree", worktree, "--commit", headCommit],
        { encoding: "utf8", stdio: "pipe" },
      ),
    /is not clean/u,
  );
});

test("build.mjs preserves the previous good artifact when a rebuild fails", () => {
  const { worktree, candidate, headCommit } = createFixture();
  execFileSync(
    process.execPath,
    [SCRIPT, "--candidate", candidate, "--worktree", worktree, "--commit", headCommit],
    { encoding: "utf8" },
  );

  const onePath = path.join(candidate, "angle-one.md");
  const previousGood = readFileSync(onePath, "utf8");

  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          SCRIPT,
          "--candidate",
          candidate,
          "--worktree",
          worktree,
          "--commit",
          headCommit,
          "--budget-bytes",
          "50",
        ],
        { encoding: "utf8", stdio: "pipe" },
      ),
    /Failed on angle 1/u,
  );

  assert.equal(readFileSync(onePath, "utf8"), previousGood);
});
