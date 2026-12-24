#!/usr/bin/env node
// `npm run turn -- <command>` runs a heavy command when this computer has room for it, so many
// checkouts can build and test at once. `npm run turn` alone shows who runs and who waits.
// Everybody shares one folder of tickets in the user's cache directory. A ticket lasts as long
// as its process, so a killed command never blocks the others. docs/agent-lanes.md has the rules.
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** What a command can use: workers, the cores each keeps busy, and the minutes it needs at most on
 * a busy computer. A short check has a core of its own kind. The first match counts. */
const COSTS = [
  { match: /\bgate\b/, kind: "long", workers: 16, cores: 1, minutes: 60 },
  { match: /\bperf\b/, kind: "alone", workers: 1, cores: 2, minutes: 10 },
  { match: /playwright|\be2e\b(?!\/)/, kind: "long", workers: 2, cores: 2, minutes: 15 },
  {
    match: /typecheck|tsc|lint|knip|prettier|format|build/,
    kind: "short",
    workers: 1,
    cores: 1,
    minutes: 5,
  },
  { match: /\btest\b/, kind: "long", workers: 8, cores: 1, minutes: 10 },
  { match: /^/, kind: "long", workers: 1, cores: 2, minutes: 10 },
];

/** What `command` costs. The names of test files say nothing about that. */
export const costOf = (command) => {
  const names = command.replace(/\S+\.(?:test|spec)\.\S+/g, "");
  return COSTS.find(({ match }) => match.test(names));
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
 * @param {{ cores: number, tight: boolean }} machine its cores, and whether memory is short
 * @returns {Record<string, number>} the workers of each ticket that starts
 */
export function nextTurns(tickets, machine, now = Date.now()) {
  const use = (kind) =>
    running.reduce((sum, t) => sum + (t.kind === kind ? t.workers * t.cores : 0), 0);
  // A late command runs on, but it keeps nobody waiting.
  const current = tickets.filter((ticket) => !isLate(ticket, now));
  const running = current.filter(({ started }) => started);
  if (running.some(({ kind }) => kind === "alone")) return {};
  const starts = {};
  const start = (ticket, room) => {
    const { id, most, fixed, cores } = ticket;
    const workers = fixed ? most : Math.min(most, Math.max(1, Math.floor(room / cores)));
    starts[id] = workers;
    running.push({ ...ticket, workers, started: now });
  };
  // Release work starts at once, and leaves the others a quarter of the cores.
  const quarter = Math.max(2, machine.cores >> 2);
  const release = current.filter(({ kind }) => kind === "release");
  for (const ticket of inOrder(release)) start(ticket, machine.cores - quarter);
  const total = release.length ? quarter : machine.cores;
  /** When somebody who waits could start, if the others keep to their minutes. */
  let next = Infinity;
  let aloneWaits = false;
  for (const ticket of inOrder(current).filter(({ kind }) => kind !== "release")) {
    const { id, kind, most, fixed, cores, minutes } = ticket;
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
    const needs = Math.min(limit, cores * (fixed ? most : Math.ceil(most / 2)));
    if (room >= needs && !(running.length && machine.tight)) start(ticket, room);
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

/** Everybody's tickets, without those that nobody renews or whose processes are gone. */
function readTickets() {
  const names = fs.readdirSync(folder).filter((name) => name.endsWith(".json"));
  return names.flatMap((name) => {
    const file = path.join(folder, name);
    try {
      const ticket = JSON.parse(fs.readFileSync(file, "utf8"));
      const fresh = Date.now() - fs.statSync(file).mtimeMs < (ticket.started ? 10 : 1) * MINUTE;
      if (fresh && (alive(ticket.pid) || alive(ticket.child))) return [ticket];
      fs.rmSync(file, { force: true });
    } catch {
      // Its owner removed it a moment ago.
    }
    return [];
  });
}

function memoryIsTight() {
  try {
    if (process.platform === "darwin") {
      const level = ["-n", "kern.memorystatus_vm_pressure_level"];
      return Number(execFileSync("/usr/sbin/sysctl", level, { encoding: "utf8" })) > 1;
    }
    const info = fs.readFileSync("/proc/meminfo", "utf8");
    const size = (name) => Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(info)?.[1]);
    return size("MemAvailable") < size("MemTotal") / 10;
  } catch {
    return false;
  }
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
    // Memory is read only when a core is free.
    const machine = {
      cores: os.cpus().length,
      get tight() {
        return memoryIsTight();
      },
    };
    const workers = nextTurns(tickets, machine)[ticket.id];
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

/** The command line, with its unit tests limited to `workers`. */
function commandLine(words, workers) {
  const [name, ...rest] = words.slice(1).filter((word) => !/^(run|--silent|--)$/.test(word));
  const scripts =
    fs.existsSync("package.json") && JSON.parse(fs.readFileSync("package.json")).scripts;
  const suite = words[0] === "npm" && scripts?.[name];
  if (suite && suite.includes("--test ")) return [limitWorkers(suite, workers), ...rest].join(" ");
  return words.flatMap((word) =>
    word === "--test" ? [word, `--test-concurrency=${workers}`] : [word],
  );
}

/** Runs the command in a process group of its own, so that a signal stops all it started. */
function run(line, env = process.env) {
  const windows = process.platform === "win32";
  const [command, ...args] = [line].flat();
  const shell = windows || typeof line === "string";
  const child = spawn(command, args, { stdio: "inherit", env, shell, detached: !windows });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(signal, () => (windows ? child.kill(signal) : process.kill(-child.pid, signal)));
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
  const release = own.includes("--release");
  const minutes = Number(/--minutes=([\d.]+)/.exec(own.join(" "))?.[1]);
  const command = words.join(" ");
  // A hosted runner has nobody to share with, and a command inside a turn has its place already.
  if (command && (process.env["CI"] || process.env["AGI_TURN"])) return void run(words);
  const cost = costOf(command);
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
  process.once("exit", () => fs.rmSync(fileOf(ticket), { force: true }));
  const leave = () => process.exit(130);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, leave);
  let late = "";
  try {
    fs.mkdirSync(folder, { recursive: true });
    if (!command) return console.log(describe(readTickets()));
    late = await takeTurn(ticket);
  } catch (error) {
    console.error(`No queue here, so the command starts at once: ${error.message}`);
    ticket.workers = 1;
  }
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.off(signal, leave);
  if (ticket.started)
    console.error(`Started after ${since(ticket.queued)}, workers: ${ticket.workers}.${late}`);
  const workers = String(ticket.workers);
  const env = { ...process.env, AGI_TURN: "1", AGI_WORKERS: workers };
  ticket.child = run(fixed ? words : commandLine(words, workers), env);
  const renew = () => {
    try {
      writeTicket(ticket);
    } catch {
      // The command matters more than its ticket.
    }
  };
  renew();
  setInterval(renew, MINUTE).unref();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
