import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

const BUILD_SCRIPT = path.resolve(import.meta.dirname, "build.mjs");
const VERIFY_SCRIPT = path.resolve(import.meta.dirname, "verify.mjs");
const temporaryRoots = [];

afterEach(() => {
  for (const dir of temporaryRoots.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createBuiltFixture({
  questionCount = 5,
  sharedSuffix = "",
  questionsOverride,
  sectionTitle = "Alpha",
  alphaContent = "alpha v1\n",
  anglesOverride,
} = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "agi-expert-verify-"));
  temporaryRoots.push(root);

  const worktree = path.join(root, "repo");
  mkdirSync(worktree);
  git(worktree, "init", "--initial-branch=main");
  git(worktree, "config", "user.email", "tests@example.invalid");
  git(worktree, "config", "user.name", "Skill Tests");
  writeFileSync(path.join(worktree, "alpha.txt"), alphaContent);
  writeFileSync(path.join(worktree, "beta.txt"), "beta v1\n");
  git(worktree, "add", ".");
  git(worktree, "commit", "-m", "seed");
  const baseCommit = git(worktree, "rev-parse", "HEAD");

  writeFileSync(path.join(worktree, "beta.txt"), "beta v1\nbeta v2\n");
  git(worktree, "add", "beta.txt");
  git(worktree, "commit", "-m", "update beta");
  const headCommit = git(worktree, "rev-parse", "HEAD");

  const candidate = path.join(root, "release-1.3");
  const work = path.join(candidate, "work");
  mkdirSync(work, { recursive: true });

  const anglesSource =
    anglesOverride?.({ baseCommit, headCommit, sectionTitle }) ??
    `export const ANGLES = {
  1: {
    file: 'angle-one.md',
    title: 'First angle',
    sections: [{ title: ${JSON.stringify(sectionTitle)}, items: ['alpha.txt'] }],
  },
  2: {
    file: 'angle-two.md',
    title: 'Second angle',
    sections: [{ title: 'Beta', items: [{ kind: 'diff', base: '${baseCommit}', head: '${headCommit}', path: 'beta.txt' }] }],
  },
};
`;
  writeFileSync(path.join(work, "angles.mjs"), anglesSource);
  writeFileSync(path.join(work, "shared-framing.md"), `Shared at \`{{HEAD}}\`.${sharedSuffix}\n`);
  const questions =
    questionsOverride ??
    Array.from({ length: questionCount }, (_, i) => i + 1)
      .map((i) => `${i}. **Question ${i}:** Details?`)
      .join("\n");
  writeFileSync(path.join(work, "angle-1.md"), `## Angle 1\n\n### Questions\n\n${questions}\n`);
  writeFileSync(path.join(work, "angle-2.md"), `## Angle 2\n\n### Questions\n\n${questions}\n`);

  execFileSync(
    process.execPath,
    [BUILD_SCRIPT, "--candidate", candidate, "--worktree", worktree, "--commit", headCommit],
    { encoding: "utf8" },
  );

  return { worktree, candidate, baseCommit, headCommit };
}

test("verify.mjs prints --help and exits zero", () => {
  const output = execFileSync(process.execPath, [VERIFY_SCRIPT, "--help"], { encoding: "utf8" });
  assert.match(output, /--candidate/u);
  assert.match(output, /--worktree/u);
  assert.match(output, /--commit/u);
});

test("verify.mjs validates built files and writes verified-blocks.json and verification.txt", () => {
  const { worktree, candidate, headCommit } = createBuiltFixture();
  const stdout = execFileSync(
    process.execPath,
    [VERIFY_SCRIPT, "--candidate", candidate, "--worktree", worktree, "--commit", headCommit],
    { encoding: "utf8" },
  );

  assert.match(stdout, /angle-one\.md: \d+ bytes, 1 evidence blocks equal to git, 5 questions/u);
  assert.match(stdout, /angle-two\.md: \d+ bytes, 1 evidence blocks equal to git, 5 questions/u);
  assert.ok(existsSync(path.join(candidate, "work", "verified-blocks.json")));
  assert.ok(existsSync(path.join(candidate, "work", "verification.txt")));

  const manifest = JSON.parse(
    readFileSync(path.join(candidate, "work", "verified-blocks.json"), "utf8"),
  );
  assert.equal(manifest.length, 2);
});

test("verify.mjs rejects tampered evidence, vendor names, bad question counts, and budget overflow", () => {
  const tampered = createBuiltFixture();
  const onePath = path.join(tampered.candidate, "angle-one.md");
  writeFileSync(onePath, readFileSync(onePath, "utf8").replace("alpha v1", "tampered"));
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          VERIFY_SCRIPT,
          "--candidate",
          tampered.candidate,
          "--worktree",
          tampered.worktree,
          "--commit",
          tampered.headCommit,
        ],
        { encoding: "utf8", stdio: "pipe" },
      ),
    /differs from git/u,
  );

  const vendor = createBuiltFixture({ sharedSuffix: " Uses Stripe." });
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          VERIFY_SCRIPT,
          "--candidate",
          vendor.candidate,
          "--worktree",
          vendor.worktree,
          "--commit",
          vendor.headCommit,
        ],
        { encoding: "utf8", stdio: "pipe" },
      ),
    /vendor or model name/u,
  );

  const fewQuestions = createBuiltFixture({ questionCount: 4 });
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          VERIFY_SCRIPT,
          "--candidate",
          fewQuestions.candidate,
          "--worktree",
          fewQuestions.worktree,
          "--commit",
          fewQuestions.headCommit,
        ],
        { encoding: "utf8", stdio: "pipe" },
      ),
    /invalid question numbering/u,
  );

  const tightBudget = createBuiltFixture();
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          VERIFY_SCRIPT,
          "--candidate",
          tightBudget.candidate,
          "--worktree",
          tightBudget.worktree,
          "--commit",
          tightBudget.headCommit,
          "--budget-bytes",
          "50",
        ],
        { encoding: "utf8", stdio: "pipe" },
      ),
    /over budget/u,
  );
});

test("verify.mjs builds and verifies diff defaults: omitted head with path, and repository-wide diff", () => {
  const pathLimited = createBuiltFixture({
    anglesOverride: ({ baseCommit }) => `export const ANGLES = {
  1: {
    file: 'angle-one.md',
    title: 'Path diff',
    sections: [{ title: 'Beta', items: [{ kind: 'diff', base: '${baseCommit}', path: 'beta.txt' }] }],
  },
};
`,
  });
  const pathOut = execFileSync(
    process.execPath,
    [
      VERIFY_SCRIPT,
      "--candidate",
      pathLimited.candidate,
      "--worktree",
      pathLimited.worktree,
      "--commit",
      pathLimited.headCommit,
    ],
    { encoding: "utf8" },
  );
  assert.match(pathOut, /angle-one\.md: \d+ bytes, 1 evidence blocks equal to git/u);

  const repoWide = createBuiltFixture({
    anglesOverride: ({ baseCommit }) => `export const ANGLES = {
  1: {
    file: 'angle-one.md',
    title: 'Repo diff',
    sections: [{ title: 'Whole candidate', items: [{ kind: 'diff', base: '${baseCommit}' }] }],
  },
};
`,
  });
  const repoOut = execFileSync(
    process.execPath,
    [
      VERIFY_SCRIPT,
      "--candidate",
      repoWide.candidate,
      "--worktree",
      repoWide.worktree,
      "--commit",
      repoWide.headCommit,
    ],
    { encoding: "utf8" },
  );
  assert.match(repoOut, /angle-one\.md: \d+ bytes, 1 evidence blocks equal to git/u);
});

test("verify.mjs rejects cloud account identifiers and personal paths without printing them", () => {
  const identifier = "12345678-1234-1234-1234-123456789abc";
  for (const evidence of [
    `/subscriptions/${identifier}/resourceGroups/example`,
    `subscription: "${identifier}"`,
    `"tenantId": "${identifier}"`,
    `AZURE_TENANT_ID=${identifier}`,
  ]) {
    const { candidate, worktree, headCommit } = createBuiltFixture({
      alphaContent: `${evidence}\n`,
    });
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [VERIFY_SCRIPT, "--candidate", candidate, "--worktree", worktree, "--commit", headCommit],
          { encoding: "utf8", stdio: "pipe" },
        ),
      (error) => {
        assert.match(error.stderr, /angle-one\.md: cloud account identifier at line \d+, col \d+/u);
        assert.ok(!error.stderr.includes(identifier));
        return true;
      },
    );
  }

  const personalPath = ["", "Users", "exampleperson", "repos", "project"].join("/");
  const withPath = createBuiltFixture({ alphaContent: `${personalPath}\n` });
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          VERIFY_SCRIPT,
          "--candidate",
          withPath.candidate,
          "--worktree",
          withPath.worktree,
          "--commit",
          withPath.headCommit,
        ],
        { encoding: "utf8", stdio: "pipe" },
      ),
    (error) => {
      assert.match(error.stderr, /angle-one\.md: personal filesystem path at line \d+, col \d+/u);
      assert.ok(!error.stderr.includes("exampleperson"));
      return true;
    },
  );
});

test("verify.mjs omits matched secrets and vendor names from errors and checks section titles", () => {
  const syntheticSecret = "sk-syntheticSecretValue1234567890abcdef";
  const secretConsultation = createBuiltFixture({ alphaContent: `${syntheticSecret}\n` });
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          VERIFY_SCRIPT,
          "--candidate",
          secretConsultation.candidate,
          "--worktree",
          secretConsultation.worktree,
          "--commit",
          secretConsultation.headCommit,
        ],
        { encoding: "utf8", stdio: "pipe" },
      ),
    (error) => {
      const output = `${error.message}\n${error.stderr ?? ""}`;
      assert.match(output, /angle-one\.md: secret pattern matched at line \d+, col \d+/u);
      assert.ok(!output.includes(syntheticSecret), "secret leaked into error output");
      return true;
    },
  );

  const readmeSecret = createBuiltFixture();
  writeFileSync(
    path.join(readmeSecret.candidate, "README.md"),
    `# Notes\n\napi_key = "${syntheticSecret}"\n`,
  );
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          VERIFY_SCRIPT,
          "--candidate",
          readmeSecret.candidate,
          "--worktree",
          readmeSecret.worktree,
          "--commit",
          readmeSecret.headCommit,
        ],
        { encoding: "utf8", stdio: "pipe" },
      ),
    (error) => {
      const output = `${error.message}\n${error.stderr ?? ""}`;
      assert.match(output, /README\.md: secret pattern matched at line 3, col 1/u);
      assert.ok(!output.includes(syntheticSecret), "secret leaked into README error output");
      return true;
    },
  );

  const vendorTitle = createBuiltFixture({ sectionTitle: "Stripe integration" });
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          VERIFY_SCRIPT,
          "--candidate",
          vendorTitle.candidate,
          "--worktree",
          vendorTitle.worktree,
          "--commit",
          vendorTitle.headCommit,
        ],
        { encoding: "utf8", stdio: "pipe" },
      ),
    (error) => {
      const output = `${error.message}\n${error.stderr ?? ""}`;
      assert.match(
        output,
        /angle-one\.md: vendor or model name in our prose at line \d+, col \d+/u,
      );
      assert.ok(!output.includes("Stripe"), "vendor name leaked into error output");
      return true;
    },
  );

  const vendorReadme = createBuiltFixture();
  writeFileSync(path.join(vendorReadme.candidate, "README.md"), "# Notes\n\nUses Stripe.\n");
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          VERIFY_SCRIPT,
          "--candidate",
          vendorReadme.candidate,
          "--worktree",
          vendorReadme.worktree,
          "--commit",
          vendorReadme.headCommit,
        ],
        { encoding: "utf8", stdio: "pipe" },
      ),
    (error) => {
      const output = `${error.message}\n${error.stderr ?? ""}`;
      assert.match(output, /README\.md: vendor or model name in our prose at line 3, col 6/u);
      assert.ok(!output.includes("Stripe"), "vendor name leaked into README error output");
      return true;
    },
  );
});

test("verify.mjs accepts plain numbered questions and counts extra plain or multi-digit questions", () => {
  const plainQuestions = [1, 2, 3, 4, 5].map((i) => `${i}. Plain question ${i}?`).join("\n");
  const plainValid = createBuiltFixture({ questionsOverride: plainQuestions });
  const stdout = execFileSync(
    process.execPath,
    [
      VERIFY_SCRIPT,
      "--candidate",
      plainValid.candidate,
      "--worktree",
      plainValid.worktree,
      "--commit",
      plainValid.headCommit,
    ],
    { encoding: "utf8" },
  );
  assert.match(stdout, /angle-one\.md: \d+ bytes, 1 evidence blocks equal to git, 5 questions/u);

  const mixedQuestions = [
    ...[1, 2, 3, 4, 5].map((i) => `${i}. **Question ${i}:** Details?`),
    "6. Extra plain question?",
  ].join("\n");
  const mixedValid = createBuiltFixture({ questionsOverride: mixedQuestions });
  const mixedOut = execFileSync(
    process.execPath,
    [
      VERIFY_SCRIPT,
      "--candidate",
      mixedValid.candidate,
      "--worktree",
      mixedValid.worktree,
      "--commit",
      mixedValid.headCommit,
    ],
    { encoding: "utf8" },
  );
  assert.match(mixedOut, /angle-one\.md: \d+ bytes, 1 evidence blocks equal to git, 6 questions/u);

  const extraPlainAfterEight = [
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => `${i}. **Question ${i}:** Details?`),
    "9. Anything else noticed?",
  ].join("\n");
  const tooMany = createBuiltFixture({ questionsOverride: extraPlainAfterEight });
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          VERIFY_SCRIPT,
          "--candidate",
          tooMany.candidate,
          "--worktree",
          tooMany.worktree,
          "--commit",
          tooMany.headCommit,
        ],
        { encoding: "utf8", stdio: "pipe" },
      ),
    /invalid question numbering/u,
  );

  const multiDigit = [
    ...[1, 2, 3, 4, 5].map((i) => `${i}. **Question ${i}:** Details?`),
    "10. Extra multi-digit question?",
  ].join("\n");
  const badNumber = createBuiltFixture({ questionsOverride: multiDigit });
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          VERIFY_SCRIPT,
          "--candidate",
          badNumber.candidate,
          "--worktree",
          badNumber.worktree,
          "--commit",
          badNumber.headCommit,
        ],
        { encoding: "utf8", stdio: "pipe" },
      ),
    /invalid question numbering/u,
  );
});
