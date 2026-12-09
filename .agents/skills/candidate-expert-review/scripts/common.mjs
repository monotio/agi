import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const DEFAULT_BUDGET_BYTES = 200_000;
const GIT_MAX_BUFFER = 1 << 28;

export function runGit(worktree, args) {
  return execFileSync("git", ["-C", worktree, ...args], {
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function requireOption(value, flag) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${flag} is required`);
  }
  return value.trim();
}

export function parsePositiveInt(value, flag) {
  const text = requireOption(value, flag);
  if (!/^[1-9]\d*$/u.test(text)) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return Number(text);
}

export function parseCliArgs(argv, usage, extraOptions = {}) {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      candidate: { type: "string" },
      worktree: { type: "string" },
      commit: { type: "string" },
      help: { type: "boolean", short: "h" },
      ...extraOptions,
    },
  });
  if (parsed.values.help) {
    process.stdout.write(usage);
    return { help: true, values: parsed.values };
  }
  return {
    help: false,
    values: {
      ...parsed.values,
      candidate: requireOption(parsed.values.candidate, "--candidate"),
      worktree: requireOption(parsed.values.worktree, "--worktree"),
      commit: requireOption(parsed.values.commit, "--commit"),
    },
  };
}

export function resolveWorktreeAndCommit(worktreeArg, commitArg) {
  const worktree = path.resolve(requireOption(worktreeArg, "--worktree"));
  if (!existsSync(worktree) || !statSync(worktree).isDirectory()) {
    throw new Error(`worktree is not a directory: ${worktree}`);
  }
  const commitInput = requireOption(commitArg, "--commit");
  const commit = runGit(worktree, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${commitInput}^{commit}`,
  ]).trim();
  return { worktree, commit };
}

export function assertCleanWorktreeAtCommit(worktree, commit) {
  const head = runGit(worktree, ["rev-parse", "HEAD"]).trim();
  if (head !== commit) {
    throw new Error(`worktree HEAD in ${worktree} (${head}) does not match commit ${commit}`);
  }
  if (runGit(worktree, ["status", "--porcelain"]).trim() !== "") {
    throw new Error(`worktree ${worktree} is not clean`);
  }
}

export function resolveCandidateLayout(candidateArg) {
  const candidateDir = path.resolve(requireOption(candidateArg, "--candidate"));
  const workDir = path.join(candidateDir, "work");
  const anglesPath = path.join(workDir, "angles.mjs");
  if (!existsSync(anglesPath)) {
    throw new Error(`missing angles definition: ${anglesPath}`);
  }
  return { candidateDir, workDir, anglesPath };
}

export async function loadAngles(anglesPath) {
  const mod = await import(pathToFileURL(anglesPath).href);
  if (!mod.ANGLES || typeof mod.ANGLES !== "object" || Object.keys(mod.ANGLES).length === 0) {
    throw new Error(`angles.mjs must export a non-empty ANGLES object: ${anglesPath}`);
  }
  return mod;
}

export function deriveCandidateTitle(candidateDir, anglesModule, explicitTitle) {
  if (typeof explicitTitle === "string" && explicitTitle.trim().length > 0) {
    return explicitTitle.trim();
  }
  if (typeof anglesModule.CANDIDATE_TITLE === "string" && anglesModule.CANDIDATE_TITLE.trim()) {
    return anglesModule.CANDIDATE_TITLE.trim();
  }
  if (typeof anglesModule.TITLE === "string" && anglesModule.TITLE.trim()) {
    return anglesModule.TITLE.trim();
  }
  const base = path.basename(candidateDir);
  const releaseMatch = /^release-(\d+(?:\.\d+)*)$/iu.exec(base);
  if (releaseMatch) {
    return `Release ${releaseMatch[1]}`;
  }
  const rcMatch = /^rc-(\d+(?:\.\d+)*)$/iu.exec(base);
  if (rcMatch) {
    return `RC ${rcMatch[1]}`;
  }
  const omnibusMatch = /^o(\d+)$/iu.exec(base);
  return omnibusMatch ? `Omnibus ${omnibusMatch[1]}` : base;
}

export function applyTemplate(text, commit, customRender) {
  const withCommit = text
    .replaceAll("{{HEAD}}", commit)
    .replaceAll("{{HEAD_SHORT}}", commit.slice(0, 12));
  return typeof customRender === "function" ? customRender(withCommit) : withCommit;
}

export function readSharedFraming(workDir, commit, customRender) {
  const sharedPath = path.join(workDir, "shared-framing.md");
  return applyTemplate(readFileSync(sharedPath, "utf8"), commit, customRender);
}

export function normalizeDiffPath(worktree, rawPath) {
  if (rawPath === undefined || rawPath === null) {
    return undefined;
  }
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new Error("diff path must be a non-empty string");
  }
  const absolute = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(worktree, rawPath);
  const relative = path.relative(worktree, absolute).split(path.sep).join("/");
  if (relative.startsWith("../") || relative === ".." || path.isAbsolute(relative)) {
    throw new Error(`diff path leaves the repository: ${rawPath}`);
  }
  if (relative === ".git" || relative.startsWith(".git/")) {
    throw new Error(`diff path is git-internal state: ${rawPath}`);
  }
  return relative === "" ? undefined : relative;
}

export function normalizeItem(raw, { commit, worktree } = {}) {
  if (typeof raw === "string") {
    return { kind: "file", path: raw };
  }
  if (Array.isArray(raw)) {
    return { kind: "file", path: raw[0], ranges: raw[1] };
  }
  if (raw && typeof raw === "object" && raw.kind === "diff") {
    const headInput = raw.head === undefined || raw.head === null ? commit : raw.head;
    const head =
      worktree && typeof headInput === "string" && headInput.trim().length > 0
        ? runGit(worktree, [
            "rev-parse",
            "--verify",
            "--end-of-options",
            `${headInput.trim()}^{commit}`,
          ]).trim()
        : headInput;
    const normalized = {
      kind: "diff",
      base: raw.base,
      head,
    };
    const diffPath = worktree ? normalizeDiffPath(worktree, raw.path) : (raw.path ?? undefined);
    if (diffPath !== undefined) {
      normalized.path = diffPath;
    }
    return normalized;
  }
  return raw;
}

export function extractQuestionSection(framingText) {
  const matches = [...framingText.matchAll(/^### Questions[ \t]*$/gmu)];
  if (matches.length === 0) {
    return "";
  }
  return framingText.slice(matches[matches.length - 1].index);
}

export function parseQuestions(framingText) {
  const section = extractQuestionSection(framingText);
  return [...section.matchAll(/^(\d+)\.[ \t]+(\S.*)$/gmu)].map((match) => ({
    number: Number(match[1]),
    text: match[2],
  }));
}
