#!/usr/bin/env node

// Writes README.md from the verified artifacts: byte counts, commits, questions, and pre-send notes.
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_BUDGET_BYTES,
  deriveCandidateTitle,
  loadAngles,
  parseCliArgs,
  parsePositiveInt,
  parseQuestions,
  resolveCandidateLayout,
  resolveWorktreeAndCommit,
} from "./common.mjs";

const USAGE = `Usage:
  readme.mjs --candidate DIR --worktree DIR --commit REF [--budget-bytes N] [--title TEXT]

Writes README.md in the candidate directory from work/verified-blocks.json and
work/framing-<n>.md with each consultation file's byte count, evidence block count, and
questions. Run verify.mjs first so verified-blocks.json is present.
`;

function formatInt(n) {
  return n.toLocaleString("en-US");
}

function commitsOf(file, verified, commit) {
  const items = verified.filter((v) => v.artifact === file);
  const extras = new Set();
  for (const it of items) {
    if (!it.commit || it.commit === commit) continue;
    const parts = it.commit.split("..");
    const headRef = parts.length === 2 ? parts[1] : it.commit;
    if (headRef !== commit && !headRef.startsWith(commit)) {
      extras.add(`\`${headRef.slice(0, 12)}\``);
    }
  }
  const base = `\`${commit.slice(0, 12)}\``;
  return extras.size ? `${base} + ${[...extras].join(", ")}` : base;
}

export async function writeReadme({
  candidate,
  worktree,
  commit,
  budgetBytes = DEFAULT_BUDGET_BYTES,
  title,
}) {
  const { commit: resolvedCommit } = resolveWorktreeAndCommit(worktree, commit);
  const { candidateDir, workDir, anglesPath } = resolveCandidateLayout(candidate);
  const anglesModule = await loadAngles(anglesPath);
  const { ANGLES } = anglesModule;
  const candidateTitle = deriveCandidateTitle(candidateDir, anglesModule, title);

  const verifiedPath = path.join(workDir, "verified-blocks.json");
  if (!existsSync(verifiedPath)) {
    throw new Error(`missing verified-blocks.json in ${workDir}; run verify.mjs first`);
  }
  const verified = JSON.parse(readFileSync(verifiedPath, "utf8"));

  const capturesDir = path.join(candidateDir, "captures");
  const captureCount = existsSync(capturesDir)
    ? readdirSync(capturesDir).filter((f) => f.endsWith(".png")).length
    : 0;

  const baseCommit =
    typeof anglesModule.BASE === "string" && anglesModule.BASE
      ? anglesModule.BASE
      : typeof anglesModule.PROD === "string" && anglesModule.PROD
        ? anglesModule.PROD
        : null;

  const candidateLine = baseCommit
    ? `- **Candidate commit:** \`${resolvedCommit}\` (diff base \`${baseCommit}\`).`
    : `- **Candidate commit:** \`${resolvedCommit}\`.`;

  let md = `# ${candidateTitle} outside-expert consultations

Prepared locally for the maintainer to send as one submission. Nothing here has been sent to any outside service. Each Markdown file is self-contained: the same shared framing at the top, followed by its angle, numbered questions, and primary repository evidence extracted deterministically from git within a ${formatInt(budgetBytes)} UTF-8 byte budget per file.

${candidateLine}

| File | Bytes | Evidence blocks | Questions | Read at commit(s) | Angle |
| --- | ---: | ---: | ---: | --- | --- |
`;

  const angleEntries = Object.entries(ANGLES);
  const angleQuestions = [];

  for (const [k, a] of angleEntries) {
    const framing = readFileSync(path.join(workDir, `framing-${k}.md`), "utf8");
    const qs = parseQuestions(framing);
    const bCount = verified.filter((v) => v.artifact === a.file).length;
    const size = statSync(path.join(candidateDir, a.file)).size;
    md += `| [${a.file}](${a.file}) | ${formatInt(size)} | ${bCount} | ${qs.length} | ${commitsOf(a.file, verified, resolvedCommit)} | ${k}. ${a.title} |\n`;
    angleQuestions.push({ key: k, angle: a, qs });
  }

  if (captureCount > 0) {
    md += `\n${captureCount} UI captures sit in [captures/](captures/); attach \`captures/\` when sending to a multimodal reader.\n`;
  }

  for (const { key, angle, qs } of angleQuestions) {
    md += `\n## ${key}. ${angle.title} (\`${angle.file}\`)\n\n`;
    for (const q of qs) {
      md += `${q.number}. ${q.text}\n`;
    }
  }

  md += `
## Before sending

- **Vendor and model names:** Framing, angle prose, questions and this README avoid external vendor names and model codenames. Extracted \`File\` and \`Diff\` blocks keep repository source, schemas, templates and docs verbatim.
- **Privacy and secrets:** Inspect every angle file and any captures in \`captures/\` before sending so no personal paths, local game assets, credentials or secret patterns leave the repository.

## Verification

\`verify.mjs\` checked each consultation file against \`${resolvedCommit}\`: valid UTF-8 within ${formatInt(budgetBytes)} bytes, identical shared framing at the top, every \`File\` and \`Diff\` block byte-for-byte equal to git at its named commit (\`work/verified-blocks.json\` records SHA-256 digests), intact Markdown code fences, five to eight sequentially numbered questions, zero vendor or model names in prose, zero secret patterns, and zero personal filesystem paths. Summary output sits in \`work/verification.txt\`.

## When answers return

Treat every outside expert reply as a set of leads. Verify each claim in code, configuration and tests, and record actionable items in \`ledger.md\` alongside these files as described in \`.claude/skills/candidate-expert-review/SKILL.md\`.
`;

  const readmePath = path.join(candidateDir, "README.md");
  writeFileSync(readmePath, md);
  return { readmePath, bytes: Buffer.byteLength(md, "utf8") };
}

async function main() {
  const { help, values } = parseCliArgs(process.argv.slice(2), USAGE, {
    "budget-bytes": { type: "string" },
    title: { type: "string" },
  });
  if (help) return;

  const budgetBytes =
    values["budget-bytes"] === undefined
      ? DEFAULT_BUDGET_BYTES
      : parsePositiveInt(values["budget-bytes"], "--budget-bytes");

  const result = await writeReadme({
    candidate: values.candidate,
    worktree: values.worktree,
    commit: values.commit,
    budgetBytes,
    title: values.title,
  });
  console.log(`README.md: ${result.bytes} bytes`);
}

const modulePath = fileURLToPath(import.meta.url);
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(modulePath)) {
  main().catch((error) => {
    process.stderr.write(`readme: ${error.message}\n`);
    process.exitCode = 1;
  });
}
