#!/usr/bin/env node
// `npm run gate`: everything a commit needs before it is pushed. The stages run side by
// side, each into its own log, and the performance suites run last, one at a time. The result
// goes into .local/gate/<commit>.json, and the last line says passed or names the first
// failing test and its log. Every run starts afresh. docs/testing.md explains the options.
import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { describeRework } from "./rework.mjs";
import { limitWorkers } from "./turn.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
process.chdir(root);
const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

/**
 * The surroundings of a browser stage. The port also names the folder for its screenshots and
 * traces, which every Playwright run empties first, so each stage has its own.
 */
const browserEnv = (offset) => ({
  AGI_E2E_PORT: String(Number(process.env["AGI_E2E_PORT"] ?? 5201) + offset),
  AGI_DEPLOY_URL: undefined,
});

/** A Playwright run against this checkout. */
const browser = (script, offset, workers, args = "") => ({
  command: `npm --prefix app run ${script} -- --workers=${workers} ${args}`,
  env: browserEnv(offset),
});

/**
 * The stages in starting order. `size` is how many of the run's workers a stage keeps busy;
 * it starts once that many are free and the stages in `after` have passed. The shares let the
 * two long browser suites end together. A stage that takes every worker runs alone.
 */
export function gateStages(workers) {
  const share = (part) => Math.max(1, Math.round(workers * part));
  const suite = share(1 / 4);
  const stages = [];
  const add = (name, size, stage) => stages.push({ name, size, after: [], ...stage });
  const checks = scripts.check.split(" ").filter((word) => word in scripts);
  const addCheck = (name) => {
    if (/^test(:walkthroughs|:app)?$/.test(name))
      add(name, suite, { command: limitWorkers(scripts[name], suite) });
    else add(name, 1, { command: `npm run --silent ${name}` });
  };
  const chromium = share(3 / 8);
  addCheck("test:walkthroughs");
  add("webkit", suite, {
    command: `npm run e2e:webkit:linux -- --workers=${suite}`,
    env: browserEnv(3),
  });
  add(
    "chromium",
    chromium,
    browser("e2e", 0, chromium, "--grep '^(?!.*history-bench[.]spec[.]ts)'"),
  );
  for (const name of checks) if (name !== "test:walkthroughs") addCheck(name);
  add("build", 1, { command: "npm --prefix app run build && npm run check:bundle" });
  add("production", 1, {
    ...browser("e2e:production", 1, 1, "--browser=all --project=chromium --project=webkit"),
    after: ["build"],
  });
  const tapes = share(1 / 8);
  add("walkthroughs-browser", tapes, browser("e2e:walkthrough-full", 2, tapes));
  add("performance", workers, browser("e2e:perf", 4, 1));
  add("performance-production", workers, {
    ...browser("e2e:production:perf", 5, 1),
    after: ["build"],
  });
  add("storage", workers, browser("e2e", 6, 1, "e2e/history-bench.spec.ts"));
  return stages;
}

/** The line that says best what went wrong: the first failing test, or else the first error. */
export function firstFailure(log) {
  const lines = stripVTControlCharacters(log)
    .split("\n")
    .filter((line) => line.trim() && !line.startsWith("[WebServer]"));
  const at = [/^\s+\d+:\d+\s+error\s/, /^✖ /, /^\s+1\) /, /error TS\d+/, /\berror\b/i, /^\[warn\] /]
    .map((pattern) => lines.findIndex((line) => pattern.test(line)))
    .find((index) => index >= 0);
  const line = lines[at ?? lines.length - 1]?.trim() ?? "no output";
  // A unit test names its place on the next line, and ESLint names the file above.
  const place = line.startsWith("✖ ")
    ? /^\s+location: (.+)/.exec(lines[at + 1] ?? "")?.[1]
    : /^\d+:\d+\s+error/.test(line) && lines.slice(0, at).findLast((above) => /^\S/.test(above));
  return (place ? `${line} (${place})` : line).slice(0, 300);
}

/**
 * Runs every stage in order as room allows, and gives each one's outcome. `start` runs a
 * stage and settles with whether it passed. A stage whose `after` failed is not run.
 *
 * @template {{ name: string, size: number, after: string[] }} Stage
 * @param {Stage[]} stages
 * @param {number} workers
 * @param {(stage: Stage) => Promise<boolean>} start
 * @returns {Promise<Map<string, boolean>>}
 */
export async function runStages(stages, workers, start) {
  const waiting = [...stages];
  const passed = new Map();
  const running = new Map();
  let free = workers;
  while (waiting.length || running.size) {
    for (const stage of [...waiting]) {
      if (stage.after.some((name) => passed.get(name) === false)) {
        passed.set(stage.name, false);
      } else {
        const size = Math.min(stage.size, workers);
        if (size > free || !stage.after.every((name) => passed.get(name))) continue;
        free -= size;
        const run = start(stage).then((ok) => {
          free += size;
          passed.set(stage.name, ok);
          running.delete(stage.name);
        });
        running.set(stage.name, run);
      }
      waiting.splice(waiting.indexOf(stage), 1);
    }
    if (running.size) await Promise.race(running.values());
    else if (waiting.length) throw new Error(`Stage ${waiting[0].name} waits for a missing one.`);
  }
  return passed;
}

/**
 * What the run is about: the commit, and when each file that differs from it was last written.
 * A change to either during the run would make the result meaningless.
 */
function inputs() {
  const files = [
    ["diff", "--name-only", "HEAD", "-z"],
    ["ls-files", "--others", "--exclude-standard", "-z"],
  ].flatMap((args) => git(...args).split("\0"));
  return {
    commit: git("rev-parse", "HEAD"),
    uncommitted: Object.fromEntries(
      files
        .filter(Boolean)
        .map((file) => [file, lstatSync(file, { throwIfNoEntry: false })?.mtime ?? "deleted"]),
    ),
  };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { workers: { type: "string" } },
  });
  // `npm run turn` says how many workers there is room for. Without it, leave a busy computer
  // its other work, and keep enough for the largest shares.
  const spare = Math.max(4, availableParallelism() - Math.floor(loadavg()[0]));
  const workers = Number(values.workers ?? process.env["AGI_WORKERS"] ?? spare);
  if (!Number.isInteger(workers) || workers < 1) throw new Error("--workers takes a whole number.");
  const all = gateStages(workers);
  const unknown = positionals.filter((name) => !all.some((stage) => stage.name === name));
  if (unknown.length)
    throw new Error(
      `No stage ${unknown.join(", ")}. Stages: ${all.map(({ name }) => name).join(", ")}.`,
    );
  const stages = positionals.length
    ? all
        .filter(({ name }) => positionals.includes(name))
        .map((stage) => ({
          ...stage,
          after: stage.after.filter((name) => positionals.includes(name)),
        }))
    : all;

  // Results kept by earlier runs save lanes time. The gate checks every file afresh.
  for (const kept of ["tsc", "knip", "eslint.json", "prettier.json"])
    rmSync(`node_modules/.cache/${kept}`, { recursive: true, force: true });
  const before = inputs();
  const id = before.commit.slice(0, 12);
  const folder = `.local/gate/${id}`;
  rmSync(folder, { recursive: true, force: true });
  rmSync(`${folder}.json`, { force: true });
  mkdirSync(folder, { recursive: true });
  console.log(`Gate for ${id} with ${workers} workers. Logs: ${folder}/`);
  const tested = Object.keys(before.uncommitted).length
    ? `${id} with files that are not committed`
    : id;

  const groups = new Set();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.once(signal, () => {
      for (const pid of groups) process.kill(-pid, "SIGTERM");
      console.log(`Gate stopped for ${id}.`);
      process.exit(1);
    });

  const began = performance.now();
  const minutes = (since) => `${((performance.now() - since) / 60_000).toFixed(1)} min`;
  const results = [];
  const outcomes = await runStages(stages, workers, (stage) => {
    const log = `${folder}/${stage.name.replaceAll(":", "-")}.log`;
    const output = openSync(log, "w");
    const started = performance.now();
    return new Promise((done) => {
      const child = spawn(stage.command, {
        shell: true,
        detached: true,
        stdio: ["ignore", output, output],
        env: { ...process.env, ...stage.env },
      });
      groups.add(child.pid);
      child.once("exit", (code) => {
        groups.delete(child.pid);
        closeSync(output);
        const failure = code === 0 ? undefined : firstFailure(readFileSync(log, "utf8"));
        results.push({
          stage: stage.name,
          passed: code === 0,
          time: minutes(started),
          failure,
          log,
        });
        console.log(`${code === 0 ? "passed" : "FAILED"} ${stage.name} (${minutes(started)})`);
        if (failure) console.log(`  ${failure}`);
        done(code === 0);
      });
    });
  });

  const changed = JSON.stringify(inputs()) !== JSON.stringify(before);
  const notRun = [...outcomes.keys()].filter((name) => !results.some((r) => r.stage === name));
  const failed = results.find((result) => !result.passed);
  const verdict = failed || changed ? "failed" : positionals.length ? "partial" : "passed";
  writeFileSync(
    `${folder}.json`,
    `${JSON.stringify({ ...before, verdict, changed, workers, time: minutes(began), results, notRun }, null, 2)}\n`,
  );
  const rework = describeRework();
  if (rework) console.log(rework);
  const last = failed
    ? `Gate failed for ${tested}: ${failed.stage}: ${failed.failure} Log: ${failed.log}`
    : changed
      ? `Gate failed for ${tested}: files changed during the run. Run it again.`
      : positionals.length
        ? `Passed for ${tested}: ${positionals.join(", ")}. The rest of the gate was not run.`
        : `Gate passed in ${minutes(began)} for ${tested}. Result: ${folder}.json`;
  console.log(last);
  process.exitCode = verdict === "failed" ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  await main().catch((error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
