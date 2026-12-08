// Stops a lane's whole process tree. Signalling only the recorded pid kills the wrapper and
// leaves the agent running and spending as an orphan.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { laneNotesDir, laneState, processIdentity, readLaneFile } from "./status.mjs";

const graceMs = 10_000;
const killMs = 5_000;
const pollMs = 100;

function processTable() {
  const rows = execFileSync(
    "ps",
    ["-ax", "-o", "pid=", "-o", "ppid=", "-o", "stat=", "-o", "lstart=", "-o", "comm="],
    {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  return rows.split("\n").flatMap((row) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+ \S+\s+\d+ \S+ \d+)\s+(.*)$/u.exec(row);
    if (!match || match[3].startsWith("Z")) return [];
    const [, pid, ppid, , start, command] = match;
    return [{ pid: Number(pid), ppid: Number(ppid), start, command }];
  });
}

function sendSignal(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH" && error.code !== "EPERM") throw error;
  }
}

async function stopTree(rootPid, grace) {
  const tracked = new Map();
  // Children before parents so a parent outlives the children it may have to reap.
  const sweep = () => {
    const table = processTable();
    const live = new Map(table.map((row) => [row.pid, row]));
    const same = (row) => tracked.get(row.pid)?.start === row.start;
    if (!tracked.size && live.has(rootPid)) tracked.set(rootPid, live.get(rootPid));
    for (let grown = true; grown;) {
      grown = false;
      for (const row of table) {
        const parent = live.get(row.ppid);
        if (!tracked.has(row.pid) && parent && same(parent)) {
          tracked.set(row.pid, row);
          grown = true;
        }
      }
    }
    return [...tracked.values()].filter((t) => live.get(t.pid)?.start === t.start).reverse();
  };
  const signalUntilGone = async (signal, deadlineMs) => {
    const deadline = Date.now() + deadlineMs;
    for (;;) {
      const targets = sweep();
      for (const target of targets) {
        if (target.signal !== signal) {
          target.signal = signal;
          sendSignal(target.pid, signal);
        }
      }
      if (!targets.length || Date.now() >= deadline) return targets;
      await sleep(pollMs);
    }
  };
  const survivedTerm = await signalUntilGone("SIGTERM", grace);
  const survivors = survivedTerm.length ? await signalUntilGone("SIGKILL", killMs) : [];
  const stillThere = new Set(survivors.map((target) => target.pid));
  return {
    stopped: [...tracked.values()].filter((target) => !stillThere.has(target.pid)),
    survivors,
  };
}

export async function stopLane({ notes, name, grace = graceMs }) {
  const record = (suffix) => readLaneFile(path.join(notes, "pids", `${name}.${suffix}`));
  const pid = Number(record("pid")) || undefined;
  const identity = record("identity");
  const exitText = record("exit");
  const exit = exitText && /^\d+$/u.test(exitText) ? Number(exitText) : undefined;
  if (!identity && pid && !Number.isInteger(exit) && processIdentity(pid)) {
    return {
      status: 1,
      lines: [`Lane ${name} has no recorded identity; pid ${pid} exists and was left alone.`],
    };
  }
  const state = laneState({ pid, identity, exit });
  if (state !== "running") {
    const reused = state === "stale" && pid && processIdentity(pid);
    return {
      status: 0,
      lines: [
        `Lane ${name} is not running: ${state}.${reused ? ` Pid ${pid} now belongs to another process and was left alone.` : ""}`,
      ],
    };
  }
  const { stopped, survivors } = await stopTree(pid, grace);
  return {
    status: survivors.length ? 1 : 0,
    lines: [
      `Lane ${name}: stopped ${stopped.length} of ${stopped.length + survivors.length} processes.`,
      ...stopped.map((t) => `stopped pid ${t.pid} (${t.command}) with ${t.signal}`),
      ...survivors.map((t) => `STILL RUNNING pid ${t.pid} (${t.command}) after ${t.signal}`),
    ],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const usage = `Usage: npm run lane:stop -- <name>
Stops a running lane's whole process tree and prints what it stopped.`;
  const [name, ...extra] = process.argv.slice(2);
  if ((name === "--help" || name === "-h") && !extra.length) {
    console.log(usage);
  } else if (!name || extra.length) {
    console.error(usage);
    process.exitCode = 2;
  } else if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(name)) {
    console.error(`Invalid lane name: ${name}`);
    process.exitCode = 2;
  } else {
    try {
      const notes = laneNotesDir();
      const grace = Number(process.env["AGI_LANE_STOP_GRACE_MS"]) || graceMs;
      const { status, lines } = await stopLane({ notes, name, grace });
      console.log(lines.join("\n"));
      process.exitCode = status;
    } catch (error) {
      console.error(`Lane stop failed for ${name}: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
