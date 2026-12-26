#!/usr/bin/env node
// `npm run turn -- <command>` runs a heavy command when this computer has room for it, so many
// checkouts can build and test at once. `npm run turn` alone shows who runs and who waits.
// Everybody shares one folder of tickets in the user's cache directory. A ticket lasts as long
// as its process, so a killed command never blocks the others. docs/agent-lanes.md has the rules.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const CORES = os.availableParallelism();
/** What a command can use, by the name of its script or program: workers, the cores each keeps
 * busy, and the minutes it needs at most on a busy computer. The first match counts. */
const COSTS = [
  { match: /^(?:gate|check)(?:\.mjs)?$/, kind: "long", workers: CORES, cores: 1, minutes: 60 },
  { match: /\bperf\b/, kind: "alone", workers: 1, cores: 2, minutes: 10 },
  { match: /playwright|\be2e\b/, kind: "long", workers: 2, cores: 2, minutes: 15 },
  {
    match: /typecheck|tsc|lint|knip|prettier|format|build/,
    kind: "short",
    workers: 1,
    cores: 1,
    minutes: 5,
  },
  { match: /\btest\b/, kind: "long", workers: 8, cores: 1, minutes: 10 },
];
const OTHER = { kind: "long", workers: 1, cores: 2, minutes: 10 };

/** The place of the npm script or program that `words` start: `e2e` in `npm --prefix app run e2e`. */
function nameAt(words) {
  if (!/^(?:node|npm|npx)$/.test(path.basename(words[0] ?? ""))) return 0;
  const isName = (word, at) =>
    at > 0 && !/^(?:-.*|run)$/.test(word) && !/^--(?:prefix|import)$/.test(words[at - 1]);
  const at = words.findIndex(isName);
  const suite = words.indexOf("--test");
  return suite > 0 && (at < 0 || suite < at) ? suite : at;
}

/** What the command of these `words` costs. */
export const costOf = (words) => {
  const name = path.basename(words[nameAt(words)] ?? "");
  return COSTS.find(({ match }) => match.test(name)) ?? OTHER;
};

/** A unit suite's command line with a limit on its workers. Node reads options before files. */
export const limitWorkers = (script, workers) =>
  script.replace("--test ", `--test --test-concurrency=${workers} `);

/** Everybody who waits, the next one first. */
const inOrder = (tickets) =>
  tickets
    .filter(({ started }) => !started)
    .sort((a, b) => a.queued - b.queued || (a.id < b.id ? -1 : 1));

const endOf = ({ started, minutes }) => started + minutes * MINUTE;
/** Whether a command has run longer than it said. It may be stuck, or its agent is thinking. */
const isLate = (ticket, now = Date.now()) => ticket.started > 0 && now >= endOf(ticket);

/**
 * Who starts now, and with how many workers. Who came first goes first. Others may pass only when
 * that delays nobody: on the core that suites never get, or when they end in time.
 *
 * @typedef {{ id: string, kind: "release" | "short" | "long" | "alone", most: number,
 *   fixed?: boolean, cores: number, minutes: number, queued: number, started?: number,
 *   workers?: number }} Ticket
 * @param {Ticket[]} tickets everybody who runs or waits
 * @param {number} cores the computer's cores
 * @returns {Record<string, number>} the workers of each ticket that starts
 */
export function nextTurns(tickets, cores, now = Date.now()) {
  const use = (kind) =>
    running.reduce((sum, t) => sum + (t.kind === kind ? t.workers * t.cores : 0), 0);
  // A late command runs on, but it keeps nobody waiting.
  const current = tickets.filter((ticket) => !isLate(ticket, now));
  const running = current.filter(({ started }) => started);
  if (running.some(({ kind }) => kind === "alone")) return {};
  const starts = {};
  const start = (ticket, room) => {
    const { id, most, fixed } = ticket;
    const workers = fixed ? most : Math.min(most, Math.max(1, Math.floor(room / ticket.cores)));
    starts[id] = workers;
    running.push({ ...ticket, workers, started: now });
  };
  // Release work starts at once, and leaves the others, if there are any, a quarter of the cores.
  const quarter = Math.max(2, cores >> 2);
  const release = current.filter(({ kind }) => kind === "release");
  for (const ticket of inOrder(release))
    start(ticket, current.length > 1 ? cores - quarter : cores);
  const total = release.length ? quarter : cores;
  /** When somebody who waits could start, if the others keep to their minutes. */
  let next = Infinity;
  let aloneWaits = false;
  for (const ticket of inOrder(current).filter(({ kind }) => kind !== "release")) {
    const { id, kind, most, fixed, minutes } = ticket;
    const ends = running.map(endOf);
    if (kind === "alone") {
      if (!running.length) return { [id]: most };
      aloneWaits = true;
      next = Math.min(next, Math.max(...ends));
      continue;
    }
    const inTime = now + minutes * MINUTE <= next;
    const free = inTime ? total - use("short") - use("long") : 0;
    // One core never goes to a long command, so a short check waits only for other short ones.
    const limit = kind === "short" ? total : total - 1;
    const spare = aloneWaits && !inTime ? 0 : 1 - use("short");
    const room = kind === "short" ? Math.max(free, spare) : Math.min(free, limit - use("long"));
    // Half of the workers will do. With one worker, a suite would hold its place four times as long.
    const needs = Math.min(limit, ticket.cores * (fixed ? most : Math.ceil(most / 2)));
    if (room >= needs) start(ticket, room);
    else if (kind === "long") next = Math.min(next, ...ends);
  }
  return starts;
}

const caches =
  process.platform === "darwin"
    ? path.join(os.homedir(), "Library/Caches")
    : (process.env["XDG_CACHE_HOME"] ?? path.join(os.homedir(), ".cache"));
const folder = process.env["AGI_TURNS_DIR"] ?? path.join(caches, "agi-turns");
const fileOf = ({ id }) => path.join(folder, `${id}.json`);

function writeTicket(ticket) {
  fs.mkdirSync(folder, { recursive: true });
  const next = `${fileOf(ticket)}.next`;
  fs.writeFileSync(next, JSON.stringify(ticket));
  fs.renameSync(next, fileOf(ticket));
}

function alive(pid) {
  try {
    return Boolean(pid) && process.kill(pid, 0);
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** Everybody's tickets, without those whose processes are gone. Who waits renews theirs. A command
 * that runs keeps its ticket while the computer sleeps, and once it is late it holds up nobody. */
function readTickets() {
  if (!fs.existsSync(folder)) return [];
  const names = fs.readdirSync(folder).filter((name) => name.endsWith(".json"));
  return names.flatMap((name) => {
    const file = path.join(folder, name);
    try {
      const ticket = JSON.parse(fs.readFileSync(file, "utf8"));
      const fresh = ticket.started || Date.now() - fs.statSync(file).mtimeMs < MINUTE;
      if (fresh && (alive(ticket.pid) || alive(ticket.child))) return [ticket];
      fs.rmSync(file, { force: true });
    } catch {
      // Its owner removed it a moment ago.
    }
    return [];
  });
}

const since = (time) => {
  const seconds = Math.round((Date.now() - time) / SECOND);
  return seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
};

function describeOne(ticket) {
  const { where, command, kind, workers, minutes, started, queued } = ticket;
  const facts = [
    kind,
    workers && `workers: ${workers}`,
    isLate(ticket) && `expected: ${minutes} min`,
  ];
  return `  ${since(started ?? queued)}  ${where}  ${facts.filter(Boolean).join(", ")}  ${command.slice(0, 100)}`;
}

/** The commands that run longer than they said, for whoever waits or starts beside them. */
const describeLate = (tickets) =>
  tickets
    .filter((ticket) => isLate(ticket))
    .map((ticket) => `\nStill running:${describeOne(ticket)}`);

function describe(tickets) {
  const running = tickets.filter(({ started }) => started).map(describeOne);
  const waiting = inOrder(tickets).map(describeOne);
  return [`Running: ${running.length}`, ...running, `Waiting: ${waiting.length}`, ...waiting].join(
    "\n",
  );
}

/** Waits until `ticket` may start, and marks it as started. Returns who is late by then. */
async function takeTurn(ticket) {
  for (let told = 0; ;) {
    writeTicket(ticket);
    await sleep(told ? SECOND : SECOND / 4);
    const tickets = readTickets();
    const workers = nextTurns(tickets, CORES)[ticket.id];
    if (workers) {
      writeTicket(Object.assign(ticket, { workers, started: Date.now() }));
      return describeLate(tickets).join("");
    }
    if (Date.now() - told < 5 * MINUTE) continue;
    told = Date.now();
    const waiting = inOrder(tickets);
    const before = waiting.findIndex(({ id }) => id === ticket.id);
    const run = tickets.length - waiting.length;
    console.error(
      `Waiting for a turn: ${run} run and ${before} wait before this. \`npm run turn\` lists them.${describeLate(tickets).join("")}`,
    );
  }
}

const WINDOWS = process.platform === "win32";
/** Writes a word for the shell, as npm does. */
function quote(word) {
  if (/^[\w@+=:,./-]+$/.test(word)) return word;
  if (!WINDOWS) return `'${word.replaceAll("'", "'\\''")}'`;
  return `"${word.replaceAll('"', '\\"')}"`.replace(/[ !%^&()<>|"]/g, "^$&");
}

/** The command, with its unit tests limited to `workers`: words, or a line for the shell. */
function limited(words, workers) {
  const at = nameAt(words);
  // With `--prefix` the script belongs to another package.
  const here =
    words[0] === "npm" && words.slice(1, at).every((word) => /^(run|--silent)$/.test(word));
  const scripts =
    here && fs.existsSync("package.json") && JSON.parse(fs.readFileSync("package.json")).scripts;
  const suite = scripts?.[words[at]];
  if (suite && suite.includes("--test ")) {
    // npm keeps the options before `--` to itself.
    const rest = words.slice(at + 1);
    const dash = [...rest, "--"].indexOf("--");
    const names = rest.slice(0, dash).filter((word) => !word.startsWith("-"));
    const args = [...names, ...rest.slice(dash + 1)].map(quote);
    return [limitWorkers(suite, workers), ...args].join(" ");
  }
  return words.flatMap((word) =>
    word === "--test" ? [word, `--test-concurrency=${workers}`] : [word],
  );
}

/** Runs the command in a process group of its own, so that a signal stops all it started. */
function run(line, env = process.env) {
  const shell = WINDOWS || typeof line === "string";
  const [command, ...args] = Array.isArray(line) && shell ? line.map(quote) : [line].flat();
  const child = spawn(command, args, { stdio: "inherit", env, shell, detached: !WINDOWS });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(signal, () => (WINDOWS ? child.kill(signal) : process.kill(-child.pid, signal)));
  child.once("error", (error) => {
    console.error(error.message);
    process.exit(127);
  });
  child.once("exit", (code, signal) => process.exit(code ?? 128 + os.constants.signals[signal]));
  return child.pid;
}

async function main() {
  const words = process.argv.slice(2);
  const own = [];
  while (words[0]?.startsWith("--")) own.push(words.shift());
  const unknown = own.find((option) => !/^--(?:release|alone|minutes=[\d.]+)$/.test(option));
  if (unknown) {
    console.error(`Unknown option ${unknown}. Use --release, --alone or --minutes=30.`);
    process.exit(2);
  }
  const release = own.includes("--release");
  const minutes = Number(/--minutes=([\d.]+)/.exec(own.join(" "))?.[1]);
  const command = words.join(" ");
  if (!command) return console.log(describe(readTickets()));
  // A hosted runner has nobody to share with, and a command inside a turn has its place already.
  if (process.env["CI"] || process.env["AGI_TURN"]) return void run(words);
  const cost = costOf(words);
  const fixed = Number(/--(?:workers|test-concurrency)[= ](\d+)/.exec(command)?.[1]);
  const ticket = {
    id: `${Date.now()}-${process.pid}`,
    pid: process.pid,
    where: path.basename(process.cwd()),
    command,
    kind: release ? "release" : own.includes("--alone") ? "alone" : cost.kind,
    queued: Date.now(),
    most: fixed || cost.workers,
    fixed: fixed > 0,
    cores: cost.cores,
    minutes: minutes || cost.minutes,
  };
  process.once("exit", () => {
    if (ticket.kind === "alone" && (isLate(ticket) || !fs.existsSync(fileOf(ticket))))
      console.error("Other commands may have run beside this one. Do not trust its times.");
    // Without a queue there is no ticket, and `force` hides only a missing file.
    if (fs.existsSync(fileOf(ticket))) fs.rmSync(fileOf(ticket), { force: true });
  });
  const leave = () => process.exit(130);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, leave);
  let late = "";
  try {
    late = await takeTurn(ticket);
  } catch (error) {
    console.error(`No queue here, so the command starts at once: ${error.message}`);
  }
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.off(signal, leave);
  const env = { ...process.env, AGI_TURN: "1" };
  if (!ticket.started) return void run(words, env);
  console.error(`Started after ${since(ticket.queued)}, workers: ${ticket.workers}.${late}`);
  env["AGI_WORKERS"] = String(ticket.workers);
  ticket.child = run(fixed ? words : limited(words, ticket.workers), env);
  try {
    writeTicket(ticket);
  } catch {
    // The command matters more than its ticket.
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
