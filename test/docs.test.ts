import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { GLOSSARY } from "../src/vocabulary.ts";

const ROOT = resolve(import.meta.dirname, "..");

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return markdownFiles(path);
    return entry.name.endsWith(".md") ? [path] : [];
  });
}

test("LOGIC command reference matches the shared command vocabulary", () => {
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "scripts/generate-logic-reference.ts", "--check"],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("the LOGIC cookbook holds the recipes and notes the agent reads", () => {
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "scripts/generate-logic-cookbook.ts", "--check"],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("public documentation local links resolve", () => {
  const files = [
    ...markdownFiles(join(ROOT, "docs")),
    ...markdownFiles(join(ROOT, ".github")),
    ...markdownFiles(join(ROOT, ".claude", "skills")),
    ...[
      "README.md",
      "AGENTS.md",
      "CLAUDE.md",
      "CONTRIBUTING.md",
      "SECURITY.md",
      "CODE_OF_CONDUCT.md",
      "SUPPORT.md",
      "CHANGELOG.md",
      "games/README.md",
      "evals/README.md",
    ].map((path) => join(ROOT, path)),
  ];
  const broken: string[] = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8").replace(/```[\s\S]*?```/g, "");
    const links = [
      ...source.matchAll(/!?\[[^\]\n]*\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g),
      ...source.matchAll(/(?:src|href)="([^"]+)"/g),
      ...source.matchAll(/^\[[^\]]+\]:\s+(\S+)/gm),
    ];
    for (const match of links) {
      const href = match[1]!;
      if (/^(?:[a-z]+:|\/\/)/i.test(href)) continue;
      const [path, fragment] = href.split("#");
      const target = path ? resolve(dirname(file), decodeURIComponent(path)) : file;
      if (!existsSync(target)) {
        broken.push(`${file}: ${href}`);
        continue;
      }
      if (fragment && target.endsWith(".md")) {
        const headings = readFileSync(target, "utf8").matchAll(/^#{1,6}\s+(.+)$/gm);
        const ids = [...headings].map((heading) =>
          heading[1]!
            .toLowerCase()
            .replace(/[^\p{L}\p{N}_\-\s]/gu, "")
            .replace(/\s/g, "-"),
        );
        if (!ids.includes(decodeURIComponent(fragment))) broken.push(`${file}: ${href}`);
      }
    }
  }
  assert.deepEqual(broken, []);
});

test("the changelog dates every release, starting with the package version", () => {
  const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
  const { version } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    version: string;
  };
  const headings = [...changelog.matchAll(/^## \[([^\]]+)\] - (.+)$/gm)];
  // docs/hosting.md: a release pull request dates its entry on the day it opens.
  assert.equal(headings[0]?.[1], version, "the newest entry names the package version");
  for (const [, release, date] of headings)
    assert.match(date!, /^\d{4}-\d{2}-\d{2}$/, `${release} carries a release date`);
});

test("Terminology table matches every glossary entry exactly", () => {
  const source = readFileSync(join(ROOT, "docs", "architecture.md"), "utf8");
  const section = source.split("### Terminology\n")[1]?.split("\n### ")[0];
  assert.ok(section, "docs/architecture.md has a Terminology section");
  const rows = section
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .slice(2)
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );
  assert.deepEqual(
    rows,
    Object.values(GLOSSARY).map((entry) => [
      entry.concept,
      entry.plain,
      entry.technical,
      entry.code,
    ]),
  );
});
