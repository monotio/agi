#!/usr/bin/env node

// Builds one or all consultations: title + shared framing + angle text, then primary evidence
// appended by ask-expert's extract-context helper.
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { buildConsultation } from "../../ask-expert/scripts/extract-context.mjs";
import {
  DEFAULT_BUDGET_BYTES,
  applyTemplate,
  assertCleanWorktreeAtCommit,
  deriveCandidateTitle,
  loadAngles,
  normalizeItem,
  parseCliArgs,
  parsePositiveInt,
  readSharedFraming,
  resolveCandidateLayout,
  resolveWorktreeAndCommit,
} from "./common.mjs";

const USAGE = `Usage:
  build.mjs --candidate DIR --worktree DIR --commit REF [--angle KEY|all] [--budget-bytes N] [--title TEXT]

Assembles each angle's consultation file from work/angles.mjs, work/shared-framing.md,
and work/angle-<n>.md, then appends primary repository evidence within the byte budget.
`;

export async function buildCandidate({
  candidate,
  worktree,
  commit,
  angle = "all",
  budgetBytes = DEFAULT_BUDGET_BYTES,
  title,
}) {
  const { worktree: resolvedWorktree, commit: resolvedCommit } = resolveWorktreeAndCommit(
    worktree,
    commit,
  );
  assertCleanWorktreeAtCommit(resolvedWorktree, resolvedCommit);
  const { candidateDir, workDir, anglesPath } = resolveCandidateLayout(candidate);
  const anglesModule = await loadAngles(anglesPath);
  const { ANGLES, renderTemplate } = anglesModule;
  const candidateTitle = deriveCandidateTitle(candidateDir, anglesModule, title);

  const keys = angle === "all" ? Object.keys(ANGLES) : [angle];
  const shared = readSharedFraming(workDir, resolvedCommit, renderTemplate);
  const results = [];

  for (const n of keys) {
    const entry = ANGLES[n];
    if (!entry) {
      throw new Error(`unknown angle: ${n}`);
    }
    const text = applyTemplate(
      readFileSync(path.join(workDir, `angle-${n}.md`), "utf8"),
      resolvedCommit,
      renderTemplate,
    );
    if (/\{\{/u.test(text) || /\{\{/u.test(shared)) {
      throw new Error(`unfilled placeholder in angle-${n}.md or shared-framing.md`);
    }

    const framing = `# ${candidateTitle} outside-expert consultation · ${entry.title}\n\n${shared.trim()}\n\n${text.trim()}\n`;
    writeFileSync(path.join(workDir, `framing-${n}.md`), framing);

    const target = path.join(candidateDir, entry.file);
    const plan = {
      sections: entry.sections.map((section) => ({
        title: section.title,
        items: section.items.map((raw) =>
          normalizeItem(raw, { commit: resolvedCommit, worktree: resolvedWorktree }),
        ),
      })),
    };
    const planPath = path.join(workDir, `plan-${n}.json`);
    writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);

    const tempDir = mkdtempSync(path.join(path.dirname(target), ".build-"));
    const tempTarget = path.join(tempDir, path.basename(entry.file));
    try {
      writeFileSync(tempTarget, framing);
      try {
        buildConsultation({
          cwd: resolvedWorktree,
          planPath,
          output: tempTarget,
          budgetBytes,
          mode: "append",
        });
      } catch (error) {
        throw new Error(`Failed on angle ${n} (${entry.file}): ${error.message}`, { cause: error });
      }
      renameSync(tempTarget, target);
    } finally {
      rmSync(tempDir, { force: true, recursive: true });
    }

    const framingBytes = Buffer.byteLength(framing, "utf8");
    const totalBytes = statSync(target).size;
    results.push({ angle: n, file: entry.file, framingBytes, totalBytes });
  }

  return results;
}

async function main() {
  const { help, values } = parseCliArgs(process.argv.slice(2), USAGE, {
    angle: { type: "string" },
    "budget-bytes": { type: "string" },
    title: { type: "string" },
  });
  if (help) return;

  const budgetBytes =
    values["budget-bytes"] === undefined
      ? DEFAULT_BUDGET_BYTES
      : parsePositiveInt(values["budget-bytes"], "--budget-bytes");

  const results = await buildCandidate({
    candidate: values.candidate,
    worktree: values.worktree,
    commit: values.commit,
    angle: values.angle ?? "all",
    budgetBytes,
    title: values.title,
  });

  for (const row of results) {
    console.log(`${row.file}: framing ${row.framingBytes} bytes, total ${row.totalBytes} bytes`);
  }
}

const modulePath = fileURLToPath(import.meta.url);
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(modulePath)) {
  main().catch((error) => {
    process.stderr.write(`build: ${error.message}\n`);
    process.exitCode = 1;
  });
}
