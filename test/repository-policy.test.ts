import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (/^rc\d+.*-(?:plan|backlog)\.md$/.test(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (/\.(?:ts|vue|mjs|md|yml|yaml|json)$/.test(entry.name)) yield path;
  }
}

test("source and documentation do not reference local release plans", () => {
  const paths = ["AGENTS.md", "README.md", "CONTRIBUTING.md"];
  for (const root of [
    ".ast-grep",
    "src",
    "app/src",
    "test",
    "app/test",
    "app/e2e",
    "scripts",
    "docs",
  ])
    paths.push(...sourceFiles(root));
  const references = paths.filter((path) =>
    /\brc\d+(?:-[a-z]+)*-(?:plan|backlog)\.md\b/i.test(readFileSync(path, "utf8")),
  );
  assert.deepEqual(references, [], "Committed sources must explain their contracts directly.");
});

test("lockfiles say which Linux C library each native package needs", () => {
  // Without the field, npm installs the glibc and musl builds side by side.
  // The @libsql packages publish no such field. Sharp and libvips name theirs
  // after the platform alone, without a -gnu or -musl ending.
  const unmarked = ["package-lock.json", "evals/package-lock.json"].flatMap((lockfile) => {
    const { packages } = JSON.parse(readFileSync(lockfile, "utf8")) as {
      packages: Record<string, { libc?: string[] }>;
    };
    return Object.entries(packages)
      .filter(
        ([path, { libc }]) =>
          /linux.*-(?:gnu|musl)$|@img\/sharp(?:-libvips)?-linux/.test(path) &&
          !path.includes("@libsql/") &&
          libc === undefined,
      )
      .map(([path]) => `${lockfile}: ${path}`);
  });
  assert.deepEqual(unmarked, [], "npm 10 drops `libc`; restore it from the package registry.");
});
