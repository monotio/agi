#!/bin/sh
# Creates a lane worktree on branch lane/<name>; run-lane.sh runs an agent in it
# (docs/agent-lanes.md).
set -eu

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

copy_tree() {
  if [ "$(uname -s)" = Darwin ]; then
    cp -cR "$1" "$2" 2>/dev/null && return 0
    rm -rf "$2"
    cp -R "$1" "$2"
    return
  fi
  cp --reflink=auto -R "$1" "$2" 2>/dev/null && return 0
  rm -rf "$2"
  cp -R "$1" "$2"
}

copy_primary_node_modules() {
  [ -d "$root/node_modules" ] || return 1
  [ ! -L "$root/node_modules" ] || return 1
  [ -f "$root/node_modules/.package-lock.json" ] || return 1
  # An app with packages of its own needs an install. `ls` skips the caches that Vite keeps there.
  [ -z "$(ls "$root/app/node_modules" 2>/dev/null)" ] || return 1
  node - "$root" "$worktree" >/dev/null 2>&1 <<'NODE' || return 1
const assert = require("node:assert/strict");
const { existsSync, lstatSync, readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

try {
  const [sourceRoot, targetRoot] = process.argv.slice(2);
  // The project's own version and scripts say nothing about the installed packages.
  const packagesOf = (root, manifest) => {
    const { version, scripts, ...rest } = JSON.parse(readFileSync(join(root, manifest), "utf8"));
    for (const own of ["", "app"]) delete rest.packages?.[own]?.version;
    return rest;
  };
  for (const manifest of ["package.json", join("app", "package.json"), "package-lock.json"])
    assert.deepStrictEqual(packagesOf(sourceRoot, manifest), packagesOf(targetRoot, manifest));
  const lock = JSON.parse(readFileSync(join(targetRoot, "package-lock.json"), "utf8"));
  const hidden = JSON.parse(
    readFileSync(join(sourceRoot, "node_modules/.package-lock.json"), "utf8"),
  );
  const installedPackages = new Set();
  for (const path of Object.keys(lock.packages ?? {})) {
    if (path.includes("/node_modules/") && !path.startsWith("node_modules/")) {
      throw new Error(`${path} lives outside root node_modules`);
    }
  }
  for (const [path, installed] of Object.entries(hidden.packages ?? {})) {
    if (path.includes("/node_modules/") && !path.startsWith("node_modules/")) {
      throw new Error(`${path} lives outside root node_modules`);
    }
    if (!path.startsWith("node_modules/")) continue;
    const locked = lock.packages?.[path];
    if (!locked) throw new Error(`${path} is not in package-lock.json`);
    assert.deepStrictEqual(installed, locked);
    if (!existsSync(join(sourceRoot, path))) throw new Error(`${path} is missing on disk`);
    installedPackages.add(path);
  }
  const checkPackage = (path, lockPath) => {
    if (!installedPackages.has(lockPath)) throw new Error(`${lockPath} is extraneous`);
    if (lstatSync(path).isSymbolicLink()) return;
    const nested = join(path, "node_modules");
    if (existsSync(nested)) checkModules(nested, `${lockPath}/node_modules`);
  };
  const checkModules = (modulesDir, prefix) => {
    for (const entry of readdirSync(modulesDir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      if (!entry.name.startsWith("@")) {
        checkPackage(join(modulesDir, entry.name), `${prefix}/${entry.name}`);
        continue;
      }
      if (!entry.isDirectory()) throw new Error(`${prefix}/${entry.name} is not a scope`);
      const scope = join(modulesDir, entry.name);
      for (const scoped of readdirSync(scope, { withFileTypes: true })) {
        if (scoped.name.startsWith(".")) continue;
        checkPackage(join(scope, scoped.name), `${prefix}/${entry.name}/${scoped.name}`);
      }
    }
  };
  checkModules(join(sourceRoot, "node_modules"), "node_modules");
} catch {
  process.exit(1);
}
NODE
  (cd "$root" && npm ls --all --silent >/dev/null 2>&1) || return 1
  tmp=$worktree/.node_modules.copy
  [ ! -e "$tmp" ] && [ ! -L "$tmp" ] || return 1
  if ! copy_tree "$root/node_modules" "$tmp"; then
    rm -rf "$tmp"
    return 1
  fi
  mv "$tmp" "$worktree/node_modules"
  # ESLint names the checked files by their full path in the cache that came along.
  node - "$root" "$worktree" <<'NODE'
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const [from, to] = process.argv.slice(2);
const file = `${to}/node_modules/.cache/eslint.json`;
if (existsSync(file))
  writeFileSync(file, readFileSync(file, "utf8").replaceAll(`"${from}/`, `"${to}/`));
NODE
}

[ "$#" -ge 1 ] && [ "$#" -le 2 ] || fail 'Usage: new-lane.sh <name> [base]'
name=$1
case "$name" in
  '' | [!a-zA-Z0-9]* | *[!a-zA-Z0-9_-]*) fail 'Invalid lane name: use letters, digits, underscores or hyphens; start with a letter or digit.' ;;
esac

root=$(git rev-parse --show-toplevel)
cd "$root"
if [ "$#" -eq 2 ]; then
  base=$2
else
  base=$(git symbolic-ref --quiet --short HEAD) || fail 'Detached HEAD: supply an explicit base.'
fi
branch=lane/$name
git show-ref --verify --quiet "refs/heads/$branch" && fail "Lane branch already exists: $branch"
lanes=${AGI_LANES_DIR:-$HOME/repos/agi-wt}
mkdir -p "$lanes"
lanes=$(cd "$lanes" && pwd -P)
worktree=$lanes/$name
case "${AGI_LANE_REPO_DIR:-}" in
  "") ;;
  *[!a-zA-Z0-9_-]*) fail 'Invalid AGI_LANE_REPO_DIR.' ;;
  *) worktree=$worktree/$AGI_LANE_REPO_DIR ;;
esac
[ ! -e "$worktree" ] && [ ! -L "$worktree" ] || fail "Lane directory already exists: $worktree"
git worktree add -q -b "$branch" "$worktree" "$base"
cd "$worktree"
# Game fixtures stay out of git, so link the contributor's local ones into the lane.
git -C "$root" ls-files --others --ignored --exclude-standard --directory -- games | while IFS= read -r entry; do
  entry=${entry%/}
  case $entry in games/.*) continue ;; esac
  [ -e "$entry" ] || [ -L "$entry" ] || ln -s "$root/$entry" "$entry"
done
if copy_primary_node_modules; then
  printf '%s\n' 'node_modules copied from the matching primary install' >&2
else
  npm ci --prefer-offline >&2
fi
printf '%s\n' "$worktree"
