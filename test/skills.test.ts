import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { buildConsultation } from "../.claude/skills/ask-expert/scripts/extract-context.mjs";
import { checkSkills, syncSkills } from "../scripts/sync-skills.mjs";

const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

function git(repository: string, ...arguments_: string[]): string {
  return execFileSync("git", arguments_, { cwd: repository, encoding: "utf8" }).trim();
}

function createGitRepository() {
  const container = mkdtempSync(path.join(tmpdir(), "agi-extract-context-"));
  temporaryRoots.push(container);
  const repository = path.join(container, "repository");
  mkdirSync(repository);
  git(repository, "init", "--initial-branch=main");
  git(repository, "config", "user.email", "tests@example.invalid");
  git(repository, "config", "user.name", "Skill Tests");
  writeFileSync(path.join(repository, "README.md"), "# Fixture\n");
  git(repository, "add", "README.md");
  git(repository, "commit", "-m", "test: seed fixture");
  return { container, repository };
}

function writePlan(container: string, sections: unknown[], name = "plan.json"): string {
  const plan = path.join(container, name);
  writeFileSync(plan, `${JSON.stringify({ sections }, null, 2)}\n`);
  return plan;
}

function runBuild(options: {
  repository: string;
  plan: string;
  output: string;
  budgetBytes?: number;
  mode?: "create" | "append";
  allowIgnored?: boolean;
}) {
  const { repository, plan, output, budgetBytes = 100_000, mode = "create", ...rest } = options;
  return buildConsultation({
    cwd: repository,
    planPath: plan,
    output,
    budgetBytes,
    mode,
    ...rest,
  });
}

function createSkillsRepository(): string {
  const repository = mkdtempSync(path.join(tmpdir(), "agi-skills-"));
  temporaryRoots.push(repository);
  writeFileSync(path.join(repository, "package.json"), '{"name":"agi-is-here"}\n');
  mkdirSync(path.join(repository, ".claude", "skills"), { recursive: true });
  mkdirSync(path.join(repository, ".agents", "skills"), { recursive: true });
  return repository;
}

function writeSkill(repository: string, tree: string, relative: string, content: string): void {
  const destination = path.join(repository, tree, "skills", relative);
  mkdirSync(path.dirname(destination), { recursive: true });
  writeFileSync(destination, content);
}

test("extract-context extracts UTF-8 ranges from repo root and protects nested fences", () => {
  const { container, repository } = createGitRepository();
  const nested = path.join(repository, "src", "nested");
  mkdirSync(nested, { recursive: true });
  writeFileSync(
    path.join(repository, "src", "example.md"),
    ["first — café", "```typescript", "const answer = 42;", "```", "last"].join("\n"),
  );
  const plan = writePlan(container, [
    {
      title: "Selected evidence",
      items: [{ kind: "file", path: "src/example.md", ranges: [[1, 4]] }],
    },
  ]);
  const output = path.join(container, "consultation.md");

  const result = buildConsultation({
    cwd: nested,
    planPath: plan,
    output,
    budgetBytes: 20_000,
    mode: "create",
  });
  const artifact = readFileSync(output, "utf8");

  assert.equal(result.bytes, Buffer.byteLength(artifact, "utf8"));
  assert.match(artifact, /File: `src\/example\.md` \(lines 1-4\)/u);
  assert.match(artifact, /````markdown\nfirst — café\n```typescript/u);
  assert.doesNotMatch(artifact, new RegExp(repository.replaceAll("\\", "\\\\"), "u"));
});

test("extract-context enforces create/append modes and preserves existing prefix", () => {
  const { container, repository } = createGitRepository();
  const plan = writePlan(container, [
    { title: "Repository context", items: [{ kind: "file", path: "README.md" }] },
  ]);
  const output = path.join(container, "consultation.md");

  runBuild({ repository, plan, output });
  const created = readFileSync(output);
  assert.throws(
    () => runBuild({ repository, plan, output }),
    /create mode requires an absent output/u,
  );

  runBuild({ repository, plan, output, mode: "append" });
  const appended = readFileSync(output);
  assert.deepEqual(appended.subarray(0, created.length), created);
  assert.ok(appended.length > created.length);

  const missing = path.join(container, "missing.md");
  assert.throws(
    () => runBuild({ repository, plan, output: missing, mode: "append" }),
    /append mode requires an existing output/u,
  );

  const realParent = path.join(container, "real-output");
  const linkedParent = path.join(container, "linked-output");
  mkdirSync(realParent);
  symlinkSync(realParent, linkedParent);
  const linkedOutput = path.join(linkedParent, "consultation.md");
  runBuild({ repository, plan, output: linkedOutput });
  assert.equal(existsSync(path.join(realParent, "consultation.md")), true);
});

test("extract-context counts UTF-8 bytes and leaves destinations unchanged on budget overflow", () => {
  const { container, repository } = createGitRepository();
  writeFileSync(path.join(repository, "unicode.txt"), "multibyte-é—✓ ".repeat(20));
  const plan = writePlan(container, [
    { title: "Unicode", items: [{ kind: "file", path: "unicode.txt" }] },
  ]);
  const output = path.join(container, "existing.md");
  const original = Buffer.from("untouched-prefix\n", "utf8");
  writeFileSync(output, original);

  assert.throws(
    () => runBuild({ repository, plan, output, budgetBytes: original.length + 10, mode: "append" }),
    /exceeding the .*byte budget|exceeds the complete artifact budget/u,
  );
  assert.deepEqual(readFileSync(output), original);

  const absent = path.join(container, "absent.md");
  assert.throws(
    () => runBuild({ repository, plan, output: absent, budgetBytes: 10 }),
    /exceeds the complete artifact budget|exceeding the .*byte budget/u,
  );
  assert.equal(existsSync(absent), false);
});

test("extract-context rejects repository escapes, self-inclusion, and symlink escapes", () => {
  const { container, repository } = createGitRepository();
  const outside = path.join(container, "outside.txt");
  writeFileSync(outside, "outside\n");
  symlinkSync(outside, path.join(repository, "outside-link.txt"));
  const output = path.join(container, "consultation.md");

  for (const [name, source] of [
    ["traversal.json", "../outside.txt"],
    ["absolute.json", outside],
    ["symlink.json", "outside-link.txt"],
  ] as const) {
    const plan = writePlan(
      container,
      [{ title: "Escape", items: [{ kind: "file", path: source }] }],
      name,
    );
    assert.throws(
      () => runBuild({ repository, plan, output }),
      /source (path|symlink) leaves the repository/u,
    );
    assert.equal(existsSync(output), false);
  }

  const selfOutput = path.join(repository, "consultation.md");
  writeFileSync(selfOutput, "# Framing\n");
  const selfPlan = writePlan(container, [
    { title: "Self", items: [{ kind: "file", path: "consultation.md" }] },
  ]);
  assert.throws(
    () => runBuild({ repository, plan: selfPlan, output: selfOutput, mode: "append" }),
    /output artifact cannot also be a source/u,
  );
  assert.equal(readFileSync(selfOutput, "utf8"), "# Framing\n");

  const outputTarget = path.join(container, "output-target.md");
  const outputLink = path.join(container, "output-link.md");
  writeFileSync(outputTarget, "# Target\n");
  symlinkSync(outputTarget, outputLink);
  const ordinaryPlan = writePlan(
    container,
    [{ title: "Ordinary", items: [{ kind: "file", path: "README.md" }] }],
    "ordinary-plan.json",
  );
  assert.throws(
    () =>
      runBuild({
        repository,
        plan: ordinaryPlan,
        output: outputLink,
        mode: "append",
      }),
    /output must be a regular non-symlink file/u,
  );
  assert.equal(readFileSync(outputTarget, "utf8"), "# Target\n");
});

test("extract-context requires explicit opt-in for ignored text and rejects binary input", () => {
  const { container, repository } = createGitRepository();
  writeFileSync(path.join(repository, ".gitignore"), "private.txt\nbinary.dat\n");
  writeFileSync(path.join(repository, "private.txt"), "deliberate local context\n");
  writeFileSync(path.join(repository, "binary.dat"), Buffer.from([0xff, 0xfe, 0x00, 0x01]));
  const ignoredPlan = writePlan(container, [
    { title: "Ignored", items: [{ kind: "file", path: "private.txt" }] },
  ]);
  const ignoredOutput = path.join(container, "ignored.md");

  assert.throws(
    () => runBuild({ repository, plan: ignoredPlan, output: ignoredOutput }),
    /ignored source requires --allow-ignored/u,
  );
  runBuild({
    repository,
    plan: ignoredPlan,
    output: ignoredOutput,
    allowIgnored: true,
  });
  assert.match(readFileSync(ignoredOutput, "utf8"), /deliberate local context/u);

  const binaryPlan = writePlan(
    container,
    [{ title: "Binary", items: [{ kind: "file", path: "binary.dat" }] }],
    "binary-plan.json",
  );
  const binaryOutput = path.join(container, "binary.md");
  assert.throws(
    () =>
      runBuild({
        repository,
        plan: binaryPlan,
        output: binaryOutput,
        allowIgnored: true,
      }),
    /is not valid UTF-8 text|contains binary NUL bytes/u,
  );
  assert.equal(existsSync(binaryOutput), false);
});

test("extract-context passes filenames and refs as data and renders diffs and commits", () => {
  const { container, repository } = createGitRepository();
  const marker = path.join(repository, "executed");
  const literalName = "$(touch executed).``.txt";
  writeFileSync(path.join(repository, literalName), "literal filename\n");
  const literalPlan = writePlan(container, [
    { title: "Literal", items: [{ kind: "file", path: literalName }] },
  ]);
  const literalOutput = path.join(container, "literal.md");

  runBuild({ repository, plan: literalPlan, output: literalOutput });
  assert.equal(existsSync(marker), false);
  assert.match(readFileSync(literalOutput, "utf8"), /literal filename/u);
  assert.match(readFileSync(literalOutput, "utf8"), /``` \$\(touch executed\)\.``\.txt ```/u);

  const invalidRefPlan = writePlan(
    container,
    [{ title: "Ref", items: [{ kind: "commit", ref: "--help" }] }],
    "invalid-ref.json",
  );
  const invalidRefOutput = path.join(container, "invalid-ref.md");
  assert.throws(
    () => runBuild({ repository, plan: invalidRefPlan, output: invalidRefOutput }),
    /git ref does not resolve to a commit/u,
  );
  assert.equal(existsSync(invalidRefOutput), false);

  writeFileSync(path.join(repository, "README.md"), "# Changed fixture\n");
  const gitPlan = writePlan(
    container,
    [
      {
        title: "Git evidence",
        items: [
          { kind: "diff", base: "HEAD", path: "README.md" },
          { kind: "commit", ref: "HEAD" },
        ],
      },
    ],
    "git-plan.json",
  );
  const gitOutput = path.join(container, "git.md");
  runBuild({ repository, plan: gitPlan, output: gitOutput });
  const artifact = readFileSync(gitOutput, "utf8");
  assert.match(artifact, /Diff: `README\.md` \([0-9a-f]{12}\.\.working-tree\)/u);
  assert.match(artifact, /\+# Changed fixture/u);
  assert.match(artifact, /Commit: `[0-9a-f]{40}`/u);
});

test("sync-skills mirrors .claude/skills to .agents/skills and catches drift or symlinks", () => {
  const repository = createSkillsRepository();
  for (const tree of [".claude", ".agents"]) {
    writeSkill(repository, tree, "ask-expert/SKILL.md", "# Ask Expert\n");
    mkdirSync(path.join(repository, tree, "skills", "empty"), { recursive: true });
  }
  assert.doesNotThrow(() => checkSkills(repository));

  writeSkill(repository, ".agents", "ask-expert/SKILL.md", "# Stale\n");
  assert.throws(
    () => checkSkills(repository),
    /skills mirror content differs: ask-expert[/\\]SKILL\.md/u,
  );

  writeSkill(repository, ".agents", "obsolete/SKILL.md", "# Obsolete\n");
  syncSkills(repository);
  assert.doesNotThrow(() => checkSkills(repository));

  symlinkSync("SKILL.md", path.join(repository, ".claude", "skills", "ask-expert", "ALIAS.md"));
  assert.throws(
    () => checkSkills(repository),
    /skills source contains a symbolic link: ask-expert[/\\]ALIAS\.md/u,
  );
});
