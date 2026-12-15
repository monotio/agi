import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const ROOT = resolve(import.meta.dirname, "..");

function findSingleQuotedGlobScripts(scripts: Record<string, string>): string[] {
  return Object.entries(scripts)
    .filter(([, command]) => /'[^']*[*?][^']*'/.test(command))
    .map(([name]) => name);
}

test("package test scripts avoid single-quoted globs that break Windows cmd.exe", () => {
  assert.deepEqual(
    findSingleQuotedGlobScripts({
      test: "node --import ./test/no-network.ts --test 'test/*.test.ts'",
      ok: 'node --import ./test/no-network.ts --test "test/*.test.ts"',
    }),
    ["test"],
  );

  for (const rel of ["package.json", "app/package.json"]) {
    const { scripts = {} } = JSON.parse(readFileSync(resolve(ROOT, rel), "utf8")) as {
      scripts?: Record<string, string>;
    };
    assert.deepEqual(
      findSingleQuotedGlobScripts(scripts),
      [],
      `${rel} must use double-quoted globs instead of single-quoted globs for Windows compatibility`,
    );
  }
});

test("scripts/e2e-webkit-linux.sh parses cleanly with bash -n and is wired in package.json", () => {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  assert.equal(pkg.scripts?.["e2e:webkit:linux"], "scripts/e2e-webkit-linux.sh");

  const result = spawnSync("bash", ["-n", resolve(ROOT, "scripts/e2e-webkit-linux.sh")], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("the Linux WebKit script mounts the app dependency cache separately", () => {
  const script = readFileSync(resolve(ROOT, "scripts/e2e-webkit-linux.sh"), "utf8");
  // npm ci cleans each workspace's node_modules as well as the root install.
  assert.match(script, /^\s*-v "\/work\/app\/node_modules"$/m);
});
