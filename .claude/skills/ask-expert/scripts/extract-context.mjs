#!/usr/bin/env node

import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const ITEM_KINDS = new Set(["file", "diff", "staged-diff", "commit"]);
const SHA_PATTERN = /^[0-9a-f]{40,64}$/u;

const LANGUAGES = {
  ".cs": "csharp",
  ".css": "css",
  ".html": "html",
  ".js": "javascript",
  ".json": "json",
  ".md": "markdown",
  ".mjs": "javascript",
  ".py": "python",
  ".scss": "scss",
  ".sh": "bash",
  ".sql": "sql",
  ".ts": "typescript",
  ".tsx": "tsx",
  ".vue": "vue",
  ".xml": "xml",
  ".yaml": "yaml",
  ".yml": "yaml",
};

function assertPlainObject(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
}

function assertKnownKeys(value, keys, label) {
  for (const key of Object.keys(value)) {
    if (!keys.has(key)) {
      throw new Error(`${label} has an unknown field: ${key}`);
    }
  }
}

function requireNonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function requireSafePathText(value, label) {
  const result = requireNonEmptyString(value, label);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/u.test(result)) {
    throw new Error(`${label} contains a control character`);
  }
  return result;
}

function decodeUtf8(bytes, label) {
  let text;
  try {
    text = UTF8_DECODER.decode(bytes);
  } catch {
    throw new Error(`${label} is not valid UTF-8 text`);
  }
  if (text.includes("\0")) {
    throw new Error(`${label} contains binary NUL bytes`);
  }
  return text;
}

function runGit(root, arguments_, maxBuffer) {
  const output = execFileSync("git", arguments_, {
    cwd: root,
    maxBuffer,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return decodeUtf8(output, `git ${arguments_[0] ?? "command"} output`);
}

function findGitRoot(cwd, maxBuffer) {
  try {
    return runGit(cwd, ["rev-parse", "--show-toplevel"], maxBuffer).trim();
  } catch {
    throw new Error(`working directory is not inside a git repository: ${cwd}`);
  }
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}

function toRepositoryPath(root, absolute) {
  return path.relative(root, absolute).split(path.sep).join("/");
}

function resolveSourcePath(root, suppliedPath, outputPath) {
  const pathText = requireSafePathText(suppliedPath, "item path");
  const lexical = path.isAbsolute(pathText) ? path.resolve(pathText) : path.resolve(root, pathText);
  if (!isInside(root, lexical)) {
    throw new Error(`source path leaves the repository: ${pathText}`);
  }
  if (!existsSync(lexical)) {
    throw new Error(`source file does not exist: ${pathText}`);
  }
  const entry = lstatSync(lexical);
  if (entry.isSymbolicLink()) {
    const target = realpathSync(lexical);
    if (!isInside(root, target)) {
      throw new Error(`source symlink leaves the repository: ${pathText}`);
    }
  }
  const absolute = realpathSync(lexical);
  if (!isInside(root, absolute)) {
    throw new Error(`source path leaves the repository: ${pathText}`);
  }
  if (!statSync(absolute).isFile()) {
    throw new Error(`source path is not a regular file: ${pathText}`);
  }
  const relative = toRepositoryPath(root, absolute);
  if (relative === ".git" || relative.startsWith(".git/")) {
    throw new Error(`source path is git-internal state: ${pathText}`);
  }
  if (outputPath && absolute === outputPath) {
    throw new Error(`the output artifact cannot also be a source: ${pathText}`);
  }
  return { absolute, relative };
}

function resolveDiffPath(root, suppliedPath) {
  const pathText = requireSafePathText(suppliedPath, "diff path");
  const absolute = path.isAbsolute(pathText)
    ? path.resolve(pathText)
    : path.resolve(root, pathText);
  if (!isInside(root, absolute)) {
    throw new Error(`diff path leaves the repository: ${pathText}`);
  }
  const relative = toRepositoryPath(root, absolute);
  if (relative === ".git" || relative.startsWith(".git/")) {
    throw new Error(`diff path is git-internal state: ${pathText}`);
  }
  return relative;
}

function isIgnored(root, relative, maxBuffer) {
  try {
    execFileSync("git", ["check-ignore", "--quiet", "--", relative], {
      cwd: root,
      maxBuffer,
      stdio: "ignore",
    });
    return true;
  } catch (error) {
    if (error.status === 1) {
      return false;
    }
    throw new Error(`could not determine ignore status for ${relative}`, { cause: error });
  }
}

function resolveCommit(root, ref, maxBuffer) {
  const refText = requireNonEmptyString(ref, "git ref");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000\r\n]/u.test(refText)) {
    throw new Error("git ref contains a control character");
  }
  let sha;
  try {
    sha = runGit(
      root,
      ["rev-parse", "--verify", "--end-of-options", `${refText}^{commit}`],
      maxBuffer,
    ).trim();
  } catch {
    throw new Error(`git ref does not resolve to a commit: ${refText}`);
  }
  if (!SHA_PATTERN.test(sha)) {
    throw new Error(`git returned an invalid commit id for ref: ${refText}`);
  }
  return sha;
}

function normalizeRanges(value, label) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${label} must be a non-empty array of [start, end] pairs`);
  }
  return value.map((range, index) => {
    if (
      !Array.isArray(range) ||
      range.length !== 2 ||
      !Number.isSafeInteger(range[0]) ||
      !Number.isSafeInteger(range[1]) ||
      range[0] < 1 ||
      range[1] < range[0]
    ) {
      throw new Error(`${label}[${index}] must be an inclusive [start, end] line pair`);
    }
    return { start: range[0], end: range[1] };
  });
}

function extractRanges(text, ranges, relative) {
  const lines = text.split("\n");
  const pieces = [];
  for (const range of ranges) {
    if (range.start > lines.length || range.end > lines.length) {
      throw new Error(
        `line range ${range.start}-${range.end} exceeds ${relative} (${lines.length} lines)`,
      );
    }
    pieces.push(lines.slice(range.start - 1, range.end).join("\n"));
  }
  return pieces.join("\n\n");
}

function languageFor(relative) {
  const ext = path.extname(relative).toLowerCase();
  return Object.hasOwn(LANGUAGES, ext) ? LANGUAGES[ext] : "text";
}

function fenceFor(text) {
  let longest = 0;
  for (const match of text.matchAll(/`+/gu)) {
    longest = Math.max(longest, match[0].length);
  }
  return "`".repeat(Math.max(3, longest + 1));
}

function inlineCode(text) {
  let longest = 0;
  for (const match of text.matchAll(/`+/gu)) {
    longest = Math.max(longest, match[0].length);
  }
  if (longest === 0) {
    return `\`${text}\``;
  }
  const fence = "`".repeat(longest + 1);
  return `${fence} ${text} ${fence}`;
}

function codeBlock(label, language, text) {
  const fence = fenceFor(text);
  return `### ${label}\n\n${fence}${language}\n${text}\n${fence}\n`;
}

function validatePlan(plan) {
  assertPlainObject(plan, "plan");
  assertKnownKeys(plan, new Set(["sections"]), "plan");
  if (!Array.isArray(plan.sections) || plan.sections.length === 0) {
    throw new Error("plan.sections must be a non-empty array");
  }
  for (const [sectionIndex, section] of plan.sections.entries()) {
    const sectionLabel = `plan.sections[${sectionIndex}]`;
    assertPlainObject(section, sectionLabel);
    assertKnownKeys(section, new Set(["title", "items"]), sectionLabel);
    requireSafePathText(section.title, `${sectionLabel}.title`);
    if (!Array.isArray(section.items) || section.items.length === 0) {
      throw new Error(`${sectionLabel}.items must be a non-empty array`);
    }
    for (const [itemIndex, item] of section.items.entries()) {
      const itemLabel = `${sectionLabel}.items[${itemIndex}]`;
      assertPlainObject(item, itemLabel);
      if (!ITEM_KINDS.has(item.kind)) {
        throw new Error(`${itemLabel}.kind must be file, diff, staged-diff, or commit`);
      }
      if (item.kind === "file") {
        assertKnownKeys(item, new Set(["kind", "path", "ranges"]), itemLabel);
        requireSafePathText(item.path, `${itemLabel}.path`);
        if (item.ranges !== undefined) {
          normalizeRanges(item.ranges, `${itemLabel}.ranges`);
        }
      } else if (item.kind === "diff") {
        assertKnownKeys(item, new Set(["kind", "base", "head", "path"]), itemLabel);
        requireNonEmptyString(item.base, `${itemLabel}.base`);
        if (item.head !== undefined) {
          requireNonEmptyString(item.head, `${itemLabel}.head`);
        }
        if (item.path !== undefined) {
          requireSafePathText(item.path, `${itemLabel}.path`);
        }
      } else if (item.kind === "staged-diff") {
        assertKnownKeys(item, new Set(["kind", "path"]), itemLabel);
        if (item.path !== undefined) {
          requireSafePathText(item.path, `${itemLabel}.path`);
        }
      } else {
        assertKnownKeys(item, new Set(["kind", "ref"]), itemLabel);
        requireNonEmptyString(item.ref, `${itemLabel}.ref`);
      }
    }
  }
}

function resolveOptionalDiffPath(root, value) {
  if (value === undefined) {
    return undefined;
  }
  return resolveDiffPath(root, value);
}

function renderItem(item, context) {
  const { root, outputPath, allowIgnored, maxBuffer, budgetBytes } = context;
  if (item.kind === "file") {
    const source = resolveSourcePath(root, item.path, outputPath);
    if (!allowIgnored && isIgnored(root, source.relative, maxBuffer)) {
      throw new Error(`ignored source requires --allow-ignored: ${source.relative}`);
    }
    const stats = statSync(source.absolute);
    if (item.ranges === undefined && stats.size > budgetBytes) {
      throw new Error(`source file exceeds the complete artifact budget: ${source.relative}`);
    }
    let text = decodeUtf8(readFileSync(source.absolute), source.relative);
    let suffix = "";
    if (item.ranges !== undefined) {
      const ranges = normalizeRanges(item.ranges, `ranges for ${source.relative}`);
      text = extractRanges(text, ranges, source.relative);
      suffix = ` (lines ${ranges.map(({ start, end }) => `${start}-${end}`).join(", ")})`;
    }
    return codeBlock(
      `File: ${inlineCode(source.relative)}${suffix}`,
      languageFor(source.relative),
      text,
    );
  }

  if (item.kind === "diff") {
    const base = resolveCommit(root, item.base, maxBuffer);
    const head = item.head === undefined ? undefined : resolveCommit(root, item.head, maxBuffer);
    const relative = resolveOptionalDiffPath(root, item.path);
    const arguments_ = ["-c", "color.ui=false", "diff", "--no-ext-diff", "--no-textconv"];
    arguments_.push(head === undefined ? base : `${base}..${head}`);
    if (relative !== undefined) {
      arguments_.push("--", relative);
    }
    const text = runGit(root, arguments_, maxBuffer) || "(empty diff)";
    const scope = relative === undefined ? "repository" : relative;
    const range =
      head === undefined
        ? `${base.slice(0, 12)}..working-tree`
        : `${base.slice(0, 12)}..${head.slice(0, 12)}`;
    return codeBlock(`Diff: ${inlineCode(scope)} (${range})`, "diff", text);
  }

  if (item.kind === "staged-diff") {
    const relative = resolveOptionalDiffPath(root, item.path);
    const arguments_ = [
      "-c",
      "color.ui=false",
      "diff",
      "--cached",
      "--no-ext-diff",
      "--no-textconv",
    ];
    if (relative !== undefined) {
      arguments_.push("--", relative);
    }
    const text = runGit(root, arguments_, maxBuffer) || "(empty staged diff)";
    return codeBlock(`Staged diff: ${inlineCode(relative ?? "repository")}`, "diff", text);
  }

  const sha = resolveCommit(root, item.ref, maxBuffer);
  const text = runGit(
    root,
    [
      "-c",
      "color.ui=false",
      "show",
      "--format=fuller",
      "--patch",
      "--no-ext-diff",
      "--no-textconv",
      sha,
    ],
    maxBuffer,
  );
  return codeBlock(`Commit: ${inlineCode(sha)}`, "text", text);
}

function resolveOutputPath(output) {
  const supplied = requireSafePathText(output, "output path");
  const lexical = path.resolve(supplied);
  const parent = path.dirname(lexical);
  if (!existsSync(parent) || !statSync(parent).isDirectory()) {
    throw new Error(`output parent must be an existing directory: ${parent}`);
  }
  const realParent = realpathSync(parent);
  return path.join(realParent, path.basename(lexical));
}

function inspectOutput(outputPath, mode, root) {
  const relative = path.relative(root, outputPath).split(path.sep).join("/");
  if (isInside(root, outputPath) && (relative === ".git" || relative.startsWith(".git/"))) {
    throw new Error("output path cannot be inside .git");
  }
  const exists = existsSync(outputPath);
  if (mode === "create" && exists) {
    throw new Error(`create mode requires an absent output: ${outputPath}`);
  }
  if (mode === "append" && !exists) {
    throw new Error(`append mode requires an existing output: ${outputPath}`);
  }
  if (exists) {
    const entry = lstatSync(outputPath);
    if (entry.isSymbolicLink() || !entry.isFile()) {
      throw new Error(`output must be a regular non-symlink file: ${outputPath}`);
    }
  }
}

function writeAtomically(outputPath, bytes, mode) {
  const parent = path.dirname(outputPath);
  const temporaryDirectory = mkdtempSync(path.join(parent, ".consultation-"));
  const temporaryPath = path.join(temporaryDirectory, "artifact.md");
  try {
    writeFileSync(temporaryPath, bytes, { flag: "wx", mode: 0o600 });
    if (mode === "create") {
      linkSync(temporaryPath, outputPath);
      unlinkSync(temporaryPath);
    } else {
      const existingMode = statSync(outputPath).mode & 0o777;
      chmodSync(temporaryPath, existingMode);
      renameSync(temporaryPath, outputPath);
    }
  } finally {
    rmSync(temporaryDirectory, { force: true, recursive: true });
  }
}

export function buildConsultation({
  cwd = process.cwd(),
  planPath,
  output,
  budgetBytes,
  mode,
  allowIgnored = false,
}) {
  if (!Number.isSafeInteger(budgetBytes) || budgetBytes < 1) {
    throw new Error("budgetBytes must be a positive safe integer");
  }
  if (mode !== "create" && mode !== "append") {
    throw new Error("mode must be create or append");
  }
  const maxBuffer = Math.max(1024 * 1024, budgetBytes + 64 * 1024);
  const root = realpathSync(findGitRoot(path.resolve(cwd), maxBuffer));
  const outputPath = resolveOutputPath(output);
  inspectOutput(outputPath, mode, root);

  const planAbsolute = path.resolve(planPath);
  const plan = JSON.parse(decodeUtf8(readFileSync(planAbsolute), `plan ${planAbsolute}`));
  validatePlan(plan);

  const existing = mode === "append" ? readFileSync(outputPath) : Buffer.alloc(0);
  if (existing.length > budgetBytes) {
    throw new Error(`existing artifact exceeds the ${budgetBytes}-byte budget`);
  }
  if (existing.length > 0) {
    decodeUtf8(existing, `existing artifact ${outputPath}`);
  }

  const sections = [];
  for (const section of plan.sections) {
    const items = section.items.map((item) =>
      renderItem(item, { root, outputPath, allowIgnored, maxBuffer, budgetBytes }),
    );
    sections.push(`## ${section.title.trim()}\n\n${items.join("\n")}`);
  }
  const generated = sections.join("\n");
  const separator =
    existing.length === 0
      ? ""
      : existing.toString("utf8").endsWith("\n\n")
        ? ""
        : existing.toString("utf8").endsWith("\n")
          ? "\n"
          : "\n\n";
  const finalBytes = Buffer.concat([existing, Buffer.from(separator + generated, "utf8")]);
  if (finalBytes.length > budgetBytes) {
    throw new Error(
      `consultation would use ${finalBytes.length} bytes, exceeding the ${budgetBytes}-byte budget`,
    );
  }

  writeAtomically(outputPath, finalBytes, mode);
  return { outputPath, bytes: finalBytes.length, budgetBytes, repositoryRoot: root };
}

function showHelp() {
  process.stdout.write(
    `Usage:\n  extract-context.mjs --plan FILE --output FILE --budget-bytes N --mode create|append [--allow-ignored]\n`,
  );
}

function main() {
  const parsed = parseArgs({
    allowPositionals: false,
    options: {
      plan: { type: "string" },
      output: { type: "string" },
      "budget-bytes": { type: "string" },
      mode: { type: "string" },
      "allow-ignored": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (parsed.values.help) {
    showHelp();
    return;
  }
  const planPath = requireNonEmptyString(parsed.values.plan, "--plan");
  const output = requireNonEmptyString(parsed.values.output, "--output");
  const budgetText = requireNonEmptyString(parsed.values["budget-bytes"], "--budget-bytes");
  if (!/^[1-9]\d*$/u.test(budgetText)) {
    throw new Error("--budget-bytes must be a positive integer");
  }
  const result = buildConsultation({
    planPath,
    output,
    budgetBytes: Number(budgetText),
    mode: parsed.values.mode,
    allowIgnored: parsed.values["allow-ignored"] ?? false,
  });
  process.stderr.write(
    `Consultation context: ${result.bytes}/${result.budgetBytes} bytes -> ${result.outputPath}\n`,
  );
}

const modulePath = fileURLToPath(import.meta.url);
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(modulePath)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`extract-context: ${error.message}\n`);
    process.exitCode = 1;
  }
}
