#!/usr/bin/env node

// Verifies each built consultation: valid UTF-8 within budget, identical shared framing first,
// every evidence block byte-equal to git at its named commit, fences intact, 5-8 questions,
// zero vendor/model names in our own prose, and no secret patterns, cloud IDs, or personal paths.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_BUDGET_BYTES,
  assertCleanWorktreeAtCommit,
  loadAngles,
  normalizeItem,
  parseCliArgs,
  parsePositiveInt,
  parseQuestions,
  readSharedFraming,
  resolveCandidateLayout,
  resolveWorktreeAndCommit,
  runGit,
} from "./common.mjs";

const USAGE = `Usage:
  verify.mjs --candidate DIR --worktree DIR --commit REF [--budget-bytes N]

Checks each built consultation file (and README.md when present) against git at the named
commit: UTF-8 encoding, byte budget, shared framing, verbatim evidence blocks, code fences,
question numbering (5-8), vendor/model names, secret patterns, cloud account identifiers, and
personal filesystem paths.
`;

const VENDOR_OR_MODEL_RE =
  /\b(Claude|Anthropic|OpenAI|GPT|Gemini|Kimi|Codex|Opus|Sonnet|Haiku|Astra|Sol|Fable|Neon|Carbon|Hydrogen|Devin|SWE|Terra|Luna|Azure|Microsoft|Google|Entra|Stripe)\b/gu;

const SECRET_RE =
  /-----BEGIN |AccountKey=|SharedAccessSignature|api[_-]?key\s*[:=]\s*['"][A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|AQ\.[A-Za-z0-9_-]{30,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|password\s*[:=]\s*['"][^'"$]{6,}/giu;

const CLOUD_ACCOUNT_ID_RE =
  /(?:\/(?:subscriptions|tenants)\/|\b(?:azure[_-])?(?:subscription|tenant)(?:[ _-]?id)?["'`]?\s*(?:[:=]|\s)\s*["'`]?)\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/giu;

const PERSONAL_PATH_RE =
  /(?:\/(?:Users|home)\/[A-Za-z0-9._-]+\/|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\)/gu;

function positionAt(text, offset) {
  const prefix = text.slice(0, offset);
  const lineStart = prefix.lastIndexOf("\n");
  const line = prefix.split("\n").length;
  const col = lineStart === -1 ? offset + 1 : offset - lineStart;
  return `line ${line}, col ${col}`;
}

function findMatchPositions(fullText, slices, pattern) {
  const positions = [];
  for (const { text, baseOffset = 0 } of slices) {
    for (const match of text.matchAll(pattern)) {
      positions.push(positionAt(fullText, baseOffset + match.index));
    }
  }
  return positions;
}

function assertNoMatches(fileLabel, fullText, slices, pattern, reason) {
  const positions = findMatchPositions(fullText, slices, pattern);
  if (positions.length > 0) {
    throw new Error(`${fileLabel}: ${reason} at ${positions.join("; ")}`);
  }
}

export async function verifyCandidate({
  candidate,
  worktree,
  commit,
  budgetBytes = DEFAULT_BUDGET_BYTES,
}) {
  const { worktree: resolvedWorktree, commit: resolvedCommit } = resolveWorktreeAndCommit(
    worktree,
    commit,
  );
  assertCleanWorktreeAtCommit(resolvedWorktree, resolvedCommit);
  const { candidateDir, workDir, anglesPath } = resolveCandidateLayout(candidate);
  const { ANGLES, renderTemplate } = await loadAngles(anglesPath);
  const git = (...args) => runGit(resolvedWorktree, args);

  const shared = readSharedFraming(workDir, resolvedCommit, renderTemplate).trim();
  const out = [];
  const manifest = [];

  for (const [n, angle] of Object.entries(ANGLES)) {
    const artifactPath = path.join(candidateDir, angle.file);
    const bytes = readFileSync(artifactPath);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (bytes.length > budgetBytes) {
      throw new Error(`${angle.file} over budget: ${bytes.length}`);
    }

    const framing = readFileSync(path.join(workDir, `framing-${n}.md`), "utf8");
    if (!framing.includes(shared)) {
      throw new Error(`${angle.file} missing exact shared framing`);
    }
    if (!text.startsWith(`${framing}\n`)) {
      throw new Error(`${angle.file} does not start with its framing`);
    }

    let rest = text.slice(framing.length + 1);
    let blocks = 0;
    const take = (prefix, what) => {
      if (!rest.startsWith(prefix)) {
        throw new Error(
          `${angle.file}: expected ${what}: ${JSON.stringify(prefix.slice(0, 90))} got ${JSON.stringify(rest.slice(0, 90))}`,
        );
      }
      rest = rest.slice(prefix.length);
    };

    const authoredTitleSlices = [];
    angle.sections.forEach((section, si) => {
      if (si) take("\n", "blank before section");
      const trimmedTitle = section.title.trim();
      const sectionOffset = text.length - rest.length;
      authoredTitleSlices.push({
        text: trimmedTitle,
        baseOffset: sectionOffset + 3,
      });
      take(`## ${trimmedTitle}\n\n`, "section title");
      section.items.forEach((raw, ii) => {
        if (ii) take("\n", "blank before item");
        const item = normalizeItem(raw, { commit: resolvedCommit, worktree: resolvedWorktree });
        let source;
        let header;
        let commitLabel;

        if (item.kind === "file") {
          source = git("show", `${resolvedCommit}:${item.path}`).replace(/^\uFEFF/u, "");
          header = `### File: \`${item.path}\``;
          commitLabel = resolvedCommit;
          if (item.ranges) {
            const lines = source.split("\n");
            for (const [a, b] of item.ranges) {
              if (a < 1 || b < a || b > lines.length) {
                throw new Error(`${item.path} range ${a}-${b} outside 1-${lines.length}`);
              }
            }
            source = item.ranges.map(([a, b]) => lines.slice(a - 1, b).join("\n")).join("\n\n");
            header += ` (lines ${item.ranges.map(([a, b]) => `${a}-${b}`).join(", ")})`;
          }
        } else if (item.kind === "diff") {
          const base = git(
            "rev-parse",
            "--verify",
            "--end-of-options",
            `${item.base}^{commit}`,
          ).trim();
          const head = git(
            "rev-parse",
            "--verify",
            "--end-of-options",
            `${item.head}^{commit}`,
          ).trim();
          const diffArgs = [
            "-c",
            "color.ui=false",
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            `${base}..${head}`,
          ];
          if (item.path !== undefined) {
            diffArgs.push("--", item.path);
          }
          source = git(...diffArgs);
          const scope = item.path ?? "repository";
          if (!source.trim()) {
            throw new Error(`empty diff ${scope}`);
          }
          header = `### Diff: \`${scope}\` (${base.slice(0, 12)}..${head.slice(0, 12)})`;
          commitLabel = `${item.base}..${item.head}`;
        } else {
          throw new Error(`${angle.file}: unsupported item kind ${item.kind}`);
        }

        take(`${header}\n\n`, "item header");
        const open = rest.match(/^(`{3,})[a-z]*\n/u);
        if (!open) {
          throw new Error(`${angle.file}: no fence for ${item.path ?? "repository"}`);
        }
        const fence = open[1];
        if (new RegExp(`^ {0,3}${fence}\`*[ \\t]*$`, "mu").test(source)) {
          throw new Error(`${item.path ?? "repository"}: fence appears in source`);
        }
        rest = rest.slice(open[0].length);
        const body = `${source.replace(/\n$/u, "")}\n${fence}\n`;
        const alt = `${source}\n${fence}\n`;
        if (rest.startsWith(alt)) {
          rest = rest.slice(alt.length);
        } else if (rest.startsWith(body)) {
          rest = rest.slice(body.length);
        } else {
          throw new Error(`${angle.file}: block for ${item.path ?? "repository"} differs from git`);
        }
        blocks++;
        manifest.push({
          artifact: angle.file,
          kind: item.kind,
          path: item.path,
          ranges: item.ranges,
          commit: commitLabel,
          sha256: createHash("sha256").update(source).digest("hex"),
        });
      });
    });

    if (rest !== "") {
      throw new Error(`${angle.file}: ${rest.length} unaccounted bytes after the evidence`);
    }

    const qs = parseQuestions(framing);
    const sequential = qs.every((q, index) => q.number === index + 1);
    if (qs.length < 5 || qs.length > 8 || !sequential) {
      throw new Error(`${angle.file}: invalid question numbering ${qs.map((q) => q.number)}`);
    }

    assertNoMatches(
      angle.file,
      text,
      [{ text: framing, baseOffset: 0 }, ...authoredTitleSlices],
      VENDOR_OR_MODEL_RE,
      "vendor or model name in our prose",
    );
    assertNoMatches(angle.file, text, [{ text }], SECRET_RE, "secret pattern matched");
    assertNoMatches(angle.file, text, [{ text }], CLOUD_ACCOUNT_ID_RE, "cloud account identifier");
    assertNoMatches(angle.file, text, [{ text }], PERSONAL_PATH_RE, "personal filesystem path");

    const mails = [
      ...new Set(text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu) ?? []),
    ];
    out.push(
      `${angle.file}: ${bytes.length} bytes, ${blocks} evidence blocks equal to git, ${qs.length} questions, vendor or model names in our prose: none, secret patterns: 0, personal paths: 0, e-mail-shaped strings: ${mails.join(", ") || "none"}`,
    );
  }

  const readmePath = path.join(candidateDir, "README.md");
  if (existsSync(readmePath)) {
    const readme = readFileSync(readmePath, "utf8");
    assertNoMatches(
      "README.md",
      readme,
      [{ text: readme }],
      VENDOR_OR_MODEL_RE,
      "vendor or model name in our prose",
    );
    assertNoMatches("README.md", readme, [{ text: readme }], SECRET_RE, "secret pattern matched");
    assertNoMatches(
      "README.md",
      readme,
      [{ text: readme }],
      CLOUD_ACCOUNT_ID_RE,
      "cloud account identifier",
    );
    assertNoMatches(
      "README.md",
      readme,
      [{ text: readme }],
      PERSONAL_PATH_RE,
      "personal filesystem path",
    );
  }

  writeFileSync(
    path.join(workDir, "verified-blocks.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  writeFileSync(path.join(workDir, "verification.txt"), `${out.join("\n")}\n`);

  return { lines: out, manifest };
}

async function main() {
  const { help, values } = parseCliArgs(process.argv.slice(2), USAGE, {
    "budget-bytes": { type: "string" },
  });
  if (help) return;

  const budgetBytes =
    values["budget-bytes"] === undefined
      ? DEFAULT_BUDGET_BYTES
      : parsePositiveInt(values["budget-bytes"], "--budget-bytes");

  const result = await verifyCandidate({
    candidate: values.candidate,
    worktree: values.worktree,
    commit: values.commit,
    budgetBytes,
  });
  console.log(result.lines.join("\n"));
}

const modulePath = fileURLToPath(import.meta.url);
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(modulePath)) {
  main().catch((error) => {
    process.stderr.write(`verify: ${error.message}\n`);
    process.exitCode = 1;
  });
}
