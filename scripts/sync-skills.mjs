import { cpSync, lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SOURCE_RELATIVE = path.join(".claude", "skills");
const TARGET_RELATIVE = path.join(".agents", "skills");

function requireDirectory(directory, label) {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a real directory: ${directory}`);
  }
}

function resolveRepository(repositoryRoot, operation) {
  if (typeof repositoryRoot !== "string" || repositoryRoot.length === 0) {
    throw new Error("repository root must be a non-empty path");
  }

  const root = path.resolve(repositoryRoot);
  const manifestPath = path.join(root, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.name !== "agi-is-here") {
    throw new Error(`refusing to ${operation} outside the agi-is-here repository: ${root}`);
  }

  return root;
}

function collectEntries(directory, label, relative = "", entries = new Map()) {
  for (const name of readdirSync(directory).sort()) {
    const absolute = path.join(directory, name);
    const entryRelative = relative.length === 0 ? name : path.join(relative, name);
    const stat = lstatSync(absolute);

    if (stat.isSymbolicLink()) {
      throw new Error(`${label} contains a symbolic link: ${entryRelative}`);
    }

    if (stat.isDirectory()) {
      entries.set(entryRelative, { absolute, kind: "directory" });
      collectEntries(absolute, label, entryRelative, entries);
      continue;
    }

    if (stat.isFile()) {
      entries.set(entryRelative, { absolute, kind: "file" });
      continue;
    }

    throw new Error(`${label} contains an unsupported entry: ${entryRelative}`);
  }

  return entries;
}

export function checkSkills(repositoryRoot) {
  const root = resolveRepository(repositoryRoot, "check skills");
  const sourceParent = path.join(root, ".claude");
  const targetParent = path.join(root, ".agents");
  const source = path.join(root, SOURCE_RELATIVE);
  const target = path.join(root, TARGET_RELATIVE);
  requireDirectory(sourceParent, "skills source parent");
  requireDirectory(targetParent, "skills target parent");
  requireDirectory(source, "skills source");
  requireDirectory(target, "skills mirror");

  const sourceEntries = collectEntries(source, "skills source");
  const targetEntries = collectEntries(target, "skills mirror");
  const paths = [...new Set([...sourceEntries.keys(), ...targetEntries.keys()])].sort();

  for (const relative of paths) {
    const sourceEntry = sourceEntries.get(relative);
    const targetEntry = targetEntries.get(relative);

    if (!sourceEntry) {
      throw new Error(`skills mirror has an extra entry: ${relative}`);
    }
    if (!targetEntry) {
      throw new Error(`skills mirror is missing an entry: ${relative}`);
    }
    if (sourceEntry.kind !== targetEntry.kind) {
      throw new Error(
        `skills mirror entry type differs: ${relative} (source ${sourceEntry.kind}, mirror ${targetEntry.kind})`,
      );
    }
    if (
      sourceEntry.kind === "file" &&
      !readFileSync(sourceEntry.absolute).equals(readFileSync(targetEntry.absolute))
    ) {
      throw new Error(`skills mirror content differs: ${relative}`);
    }
  }

  console.log("Skills mirror matches .claude/skills -> .agents/skills");
}

export function syncSkills(repositoryRoot) {
  const root = resolveRepository(repositoryRoot, "sync");

  const sourceParent = path.join(root, ".claude");
  const targetParent = path.join(root, ".agents");
  const source = path.join(root, SOURCE_RELATIVE);
  const target = path.join(root, TARGET_RELATIVE);
  requireDirectory(sourceParent, "skills source parent");
  requireDirectory(targetParent, "skills target parent");
  requireDirectory(source, "skills source");

  rmSync(target, { recursive: true, force: true });
  cpSync(source, target, { recursive: true, errorOnExist: true });
  requireDirectory(target, "skills target");
  console.log("Mirrored .claude/skills -> .agents/skills");
}

if (import.meta.main) {
  const scriptPath = fileURLToPath(import.meta.url);
  const arguments_ = process.argv.slice(2);
  if (arguments_.length === 0) {
    syncSkills(path.resolve(path.dirname(scriptPath), ".."));
  } else if (arguments_.length === 1 && arguments_[0] === "--check") {
    checkSkills(path.resolve(path.dirname(scriptPath), ".."));
  } else {
    throw new Error("sync-skills accepts either no arguments or --check");
  }
}
