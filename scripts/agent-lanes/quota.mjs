// Prints how much of each AI provider's allowance is used, as far as this computer can tell without
// calling a model. A lane that starts on a used-up allowance can spend paid credits.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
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
 * The last limits that the newest Codex sessions wrote down.
 * @returns {Quota[]}
 */
export function codexQuota(home) {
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
    const paid = credits?.has_credits ? "then it spends paid credits" : undefined;
    return [primary, secondary].filter(Boolean).map((limit) => ({
      provider: "Codex (Sol, Astra)",
      window: limit.window_minutes === 10080 ? "week" : `${limit.window_minutes / 60} hours`,
      used: limit.used_percent,
      resets: limit.resets_at * 1000,
      read,
      note: paid,
    }));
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
export const quotaLine = ({ provider, window, used, resets, read, note }) =>
  [
    provider.padEnd(30),
    window.padEnd(8),
    (used === undefined ? "" : `${Math.round(used)}% used`).padEnd(10),
    resets ? `resets ${time(resets)}` : "",
    read ? `read ${time(read)}` : "",
    note ?? "",
  ]
    .join("  ")
    .trimEnd();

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
  const rows = [
    ...read("Claude", () => claudeQuota(homedir())),
    ...read("Codex (Sol, Astra)", () => codexQuota(homedir())),
    ...read("agy", () => agyQuota(usage())),
  ];
  console.log(rows.map(quotaLine).join("\n"));
}
