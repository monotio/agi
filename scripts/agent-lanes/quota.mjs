// Prints how much of each AI provider's allowance is used, as far as this computer can tell without
// calling a model. A lane that starts on a used-up allowance can spend paid credits.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

/**
 * @typedef {{ provider: string, window: string, used?: number, resets?: number | string,
 *   read?: string, note?: string | undefined }} Quota
 */

/** @returns {Quota[]} */
const none = (provider, note) => [{ provider, window: "-", note }];

/**
 * The reading that a Claude Code status line saves after each reply.
 * @returns {Quota[]}
 */
export function claudeQuota(home) {
  const file = path.join(home, ".claude/quota/claude.json");
  if (!existsSync(file)) return none("Claude", "no reading; see /usage in Claude Code");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  return Object.entries({ five_hour: "5 hours", seven_day: "week" })
    .filter(([key]) => saved[key])
    .map(([key, window]) => ({
      provider: "Claude",
      window,
      used: saved[key].used_percentage,
      resets: saved[key].resets_at * 1000,
      read: saved.readAt,
    }));
}

/**
 * Asks the signed-in Codex program for its limits; it calls no model for this. Null without an answer.
 * @returns {Promise<any>}
 */
export function askCodex(command = "codex") {
  return new Promise((resolve) => {
    const codex = spawn(command, ["app-server"], { stdio: ["pipe", "pipe", "ignore"] });
    const send = (message) => codex.stdin.write(`${JSON.stringify(message)}\n`);
    const finish = (limits) => {
      clearTimeout(late);
      resolve(limits);
      codex.kill();
    };
    const late = setTimeout(() => finish(null), 15_000);
    codex.on("error", () => finish(null));
    codex.on("exit", () => finish(null));
    codex.stdin.on("error", () => finish(null));
    createInterface({ input: codex.stdout }).on("line", (line) => {
      const { id, result } = JSON.parse(line);
      if (id === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "account/rateLimits/read" });
      }
      if (id === 2) finish(result?.rateLimits ?? null);
    });
    const clientInfo = { name: "lane-quota", version: "1" };
    send({ id: 1, method: "initialize", params: { clientInfo } });
  });
}

/**
 * What Codex itself answers, or else the last limits that its newest sessions wrote down. Only the
 * answer shows a week that was renewed early.
 * @returns {Quota[]}
 */
export function codexQuota(home, live = null) {
  const row = (minutes, used, resets, paid, source) => ({
    provider: "Codex (Sol, Astra)",
    window: minutes === 10080 ? "week" : `${minutes / 60} hours`,
    used,
    resets: resets * 1000,
    ...source,
    note: [source.note, paid ? "then it spends paid credits" : ""].filter(Boolean).join("; "),
  });
  if (live)
    return [live.primary, live.secondary]
      .filter(Boolean)
      .map((limit) =>
        row(
          limit.windowDurationMins,
          limit.usedPercent,
          limit.resetsAt,
          live.credits?.hasCredits,
          {},
        ),
      );
  const root = path.join(home, ".codex/sessions");
  const sessions = existsSync(root)
    ? readdirSync(root, { recursive: true })
        .filter((name) => /rollout-[^/]*\.jsonl$/u.test(name))
        .map((name) => path.join(root, name))
        .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
    : [];
  for (const file of sessions.slice(0, 5)) {
    const line = readFileSync(file, "utf8")
      .split("\n")
      .findLast((text) => text.includes('"rate_limits":{'));
    if (!line) continue;
    const { timestamp: read, payload } = JSON.parse(line);
    const { primary, secondary, credits } = payload.rate_limits;
    return [primary, secondary].filter(Boolean).map((limit) =>
      row(limit.window_minutes, limit.used_percent, limit.resets_at, credits?.has_credits, {
        read,
        note: "from the last session",
      }),
    );
  }
  return none("Codex (Sol, Astra)", "no reading yet");
}

/**
 * `agy -p /usage` answers with one line for each limit: models, limit, what is left, reset.
 * @returns {Quota[]}
 */
export function agyQuota(output) {
  const rows = output.split("\n").flatMap((line) => {
    const [models, limit, left, resets] = line.split("\t");
    const share = /^([\d.]+)%$/u.exec(left ?? "");
    if (!share) return [];
    const window = limit.startsWith("Weekly") ? "week" : "5 hours";
    return [{ provider: `agy ${models}`, window, used: 100 - Number(share[1]), resets }];
  });
  return rows.length ? rows : none("agy", "no reading");
}

const time = (value) =>
  value ? new Date(value).toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" }) : "";

/** @param {Quota} row */
export const quotaLine = ({ provider, window, used, resets, read, note }) => {
  const over = Boolean(read && resets) && new Date(resets ?? 0) < new Date();
  return [
    provider.padEnd(30),
    window.padEnd(8),
    (used === undefined || over ? "" : `${Math.round(used)}% used`).padEnd(10),
    over ? "renewed since the reading" : resets ? `resets ${time(resets)}` : "",
    read ? `read ${time(read)}` : "",
    note ?? "",
  ]
    .join("  ")
    .trimEnd();
};

function read(provider, reader) {
  try {
    return reader();
  } catch {
    return none(provider, "could not read it");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const usage = () =>
    execFileSync("agy", ["-p", "/usage", "--print-timeout", "30s"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 45_000,
    });
  const codex = await askCodex();
  const rows = [
    ...read("Claude", () => claudeQuota(homedir())),
    ...read("Codex (Sol, Astra)", () => codexQuota(homedir(), codex)),
    ...read("agy", () => agyQuota(usage())),
  ];
  console.log(rows.map(quotaLine).join("\n"));
}
