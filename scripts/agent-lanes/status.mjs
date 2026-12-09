// Lists each lane's pid, state (running, exited N, stale), last log line and active child.
// Process identity is start time plus executable, never argv, which can hold credentials.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function processIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return undefined;
  try {
    return (
      execFileSync("ps", ["-p", String(pid), "-o", "lstart=", "-o", "comm="], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, LC_ALL: "C" },
      }).trim() || undefined
    );
  } catch {
    return undefined;
  }
}

function parseElapsedSeconds(etime) {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/u.exec(String(etime).trim());
  if (!match) return 0;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3] ?? 0);
  const seconds = Number(match[4] ?? 0);
  return ((days * 24 + hours) * 60 + minutes) * 60 + seconds;
}

export function formatElapsed(etime) {
  const text = String(etime).trim();
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/u.exec(text);
  if (!match) return text || "0s";
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3] ?? 0);
  const seconds = Number(match[4] ?? 0);
  const pad = (n) => String(n).padStart(2, "0");
  if (days > 0) return `${days}d${pad(hours)}h${pad(minutes)}m${pad(seconds)}s`;
  if (hours > 0) return `${hours}h${pad(minutes)}m${pad(seconds)}s`;
  if (minutes > 0) return `${minutes}m${pad(seconds)}s`;
  return `${seconds}s`;
}

function readProcessTable() {
  try {
    const rows = execFileSync(
      "ps",
      ["-ax", "-o", "pid=", "-o", "ppid=", "-o", "stat=", "-o", "etime=", "-o", "args="],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, LC_ALL: "C" },
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    return rows.split("\n").flatMap((row) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/u.exec(row);
      if (!match || match[3].startsWith("Z")) return [];
      const [, pid, ppid, stat, etime, command] = match;
      return [{ pid: Number(pid), ppid: Number(ppid), stat, etime, command }];
    });
  } catch {
    return [];
  }
}

export function activeChild(rootPid, table) {
  if (!Number.isSafeInteger(rootPid) || rootPid < 1 || !Array.isArray(table)) return "idle";
  const childrenByParent = new Map();
  for (const row of table) {
    if (!row || String(row.stat ?? "").startsWith("Z")) continue;
    const list = childrenByParent.get(row.ppid);
    if (list) list.push(row);
    else childrenByParent.set(row.ppid, [row]);
  }
  const visited = new Set([rootPid]);
  const queue = [{ pid: rootPid, depth: 0 }];
  const descendants = [];
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    const children = childrenByParent.get(current.pid) ?? [];
    for (const child of children) {
      if (visited.has(child.pid)) continue;
      visited.add(child.pid);
      const entry = { row: child, depth: current.depth + 1 };
      descendants.push(entry);
      queue.push({ pid: child.pid, depth: entry.depth });
    }
  }
  if (!descendants.length) return "idle";
  const leaves = descendants.filter((entry) => {
    const children = childrenByParent.get(entry.row.pid) ?? [];
    return children.length === 0;
  });
  const candidates = leaves.length ? leaves : descendants;
  candidates.sort(
    (a, b) =>
      b.depth - a.depth ||
      parseElapsedSeconds(b.row.etime) - parseElapsedSeconds(a.row.etime) ||
      a.row.pid - b.row.pid,
  );
  const best = candidates[0].row;
  const clean = String(best.command ?? "")
    .replace(/\s+/gu, " ")
    .trim();
  const cmd = clean.length > 120 ? `${clean.slice(0, 117)}...` : clean || "(unknown)";
  return `child: ${cmd} (${formatElapsed(best.etime)})`;
}

export function laneState({ pid, identity, exit }, inspect = processIdentity) {
  if (Number.isInteger(exit)) return `exited ${exit}`;
  if (!Number.isSafeInteger(pid) || pid < 1) return "stale";
  const current = inspect(pid);
  if (!current) return "stale";
  return !identity || current === identity ? "running" : "stale";
}

export function laneNotesDir() {
  if (process.env["AGI_LANE_NOTES_DIR"]) return path.resolve(process.env["AGI_LANE_NOTES_DIR"]);
  const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    encoding: "utf8",
  }).trim();
  return path.join(path.dirname(common), ".local/agent-lanes");
}

export const readLaneFile = (file) =>
  existsSync(file) ? readFileSync(file, "utf8").trim() : undefined;

export function laneStatus({ notes, inspect = processIdentity, readTable = readProcessTable }) {
  const reports = path.join(notes, "reports");
  const pids = path.join(notes, "pids");
  const names = new Set(
    [reports, pids].flatMap((dir) =>
      existsSync(dir)
        ? readdirSync(dir).flatMap(
            (file) => /^([A-Za-z0-9][\w-]*)\.(?:log|pid)$/u.exec(file)?.[1] ?? [],
          )
        : [],
    ),
  );
  let table;
  const getTable = () => {
    if (table === undefined) {
      try {
        table = readTable();
      } catch {
        table = [];
      }
    }
    return table;
  };
  return [...names].sort().flatMap((name) => {
    // Archived runs are named <name>.<timestamp>.log and never match the pattern above.
    const pid = Number(readLaneFile(path.join(pids, `${name}.pid`))) || undefined;
    const exitText = readLaneFile(path.join(pids, `${name}.exit`));
    const exit = exitText !== undefined && /^\d+$/u.test(exitText) ? Number(exitText) : undefined;
    const state = laneState(
      { pid, identity: readLaneFile(path.join(pids, `${name}.identity`)), exit },
      inspect,
    );
    const text = (readLaneFile(path.join(reports, `${name}.log`)) ?? "")
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "");
    const lastLine =
      text
        .split(/\r?\n/u)
        .filter((line) => line.trim() && !/^exit \d+$/u.test(line.trim()))
        .at(-1)
        ?.trim()
        .slice(0, 200) ?? "(no log output)";
    const child = state === "running" ? activeChild(pid, getTable()) : undefined;
    return [{ name, pid, state, lastLine, child }];
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const notes = laneNotesDir();
    const rows = laneStatus({ notes });
    console.log(
      rows.length
        ? rows
            .map(
              (r) =>
                `${r.name}\tpid ${r.pid ?? "-"}\t${r.state}\t${r.lastLine}${r.child ? `\t${r.child}` : ""}`,
            )
            .join("\n")
        : "No lanes found.",
    );
  } catch {
    console.error("Lane status unavailable; check the repository and notes paths.");
    process.exitCode = 1;
  }
}
