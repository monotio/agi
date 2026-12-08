// Saves the final reply as the report for a read-only lane.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function logRuns(log, preset) {
  const runs = [];
  // Devin writes Markdown, so only the terminal footer separates one run's output from the next.
  const boundary = preset?.startsWith("swe2")
    ? /(?:^|(?<=\n))exit (\d+)[ \t]*\r?\n?$/gu
    : /^exit (\d+)[ \t]*\r?$|^run interrupted\r?$/gmu;
  let offset = 0;
  for (const marker of log.matchAll(boundary)) {
    runs.push({
      closed: true,
      text: log.slice(offset, marker.index),
      exit: marker[1] === undefined ? undefined : Number(marker[1]),
    });
    offset = marker.index + marker[0].length;
  }
  if (log.slice(offset).trim()) runs.push({ closed: false, text: log.slice(offset) });
  return runs;
}

export function finalReply(log, preset = "sol-high") {
  // Devin prints a plain-text response. The other runners wrap the reply in a JSON envelope.
  if (preset.startsWith("swe2")) return log.trim() || undefined;
  let reply;
  for (const line of log.split("\n")) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!event || typeof event !== "object") continue;
    if (/^(?:sol|astra)-/u.test(preset)) {
      if (event.type === "item.completed" && event.item?.type === "agent_message")
        reply = event.item.text;
    } else if (/^(?:opus|fable)-/u.test(preset)) {
      if (event.type === "result") reply = event.result;
    } else if (/^(?:carbon|neon|hydrogen|agy)-/u.test(preset)) {
      if (typeof event.conversation_id === "string") reply = event.response;
    } else if (preset.startsWith("kimi-") && event.type === "agent_end") {
      reply = Array.isArray(event.messages)
        ? event.messages
            .flatMap((message) =>
              message?.role === "assistant" && Array.isArray(message.content)
                ? message.content
                : [],
            )
            .findLast(
              (part) => part?.type === "text" && typeof part.text === "string" && part.text.trim(),
            )?.text
        : undefined;
    }
  }
  return typeof reply === "string" && reply.trim() ? reply.trimEnd() : undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [logFile, reportFile, preset] = process.argv.slice(2);
  if (logFile && reportFile && existsSync(logFile)) {
    const latestRun = logRuns(readFileSync(logFile, "utf8"), preset).at(-1);
    const reply = finalReply(latestRun?.text ?? "", preset);
    if (reply) writeFileSync(reportFile, `${reply}\n`);
  }
}
