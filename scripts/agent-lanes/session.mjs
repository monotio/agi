// Read only CLI envelope metadata, never tool output or model-authored content.
import { spawn, spawnSync } from "node:child_process";
import { realpathSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export function sessionId(preset, line) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    if (/^(?:sol|astra)-/u.test(preset)) {
      return /^session id: ([a-zA-Z0-9-]+)\s*$/u.exec(line)?.[1];
    }
    return undefined;
  }
  if (!event || typeof event !== "object") return undefined;
  let id;
  if (/^(?:sol|astra)-/u.test(preset) && event.type === "thread.started") id = event.thread_id;
  else if (/^(?:opus|fable)-/u.test(preset) && event.type === "result") id = event.session_id;
  else if (/^(?:carbon-|neon-|hydrogen-|agy-)/u.test(preset)) id = event.conversation_id;
  else if (preset.startsWith("kimi-") && event.type === "session") id = event.id;
  return typeof id === "string" && /^[a-zA-Z0-9-]+$/u.test(id) ? id : undefined;
}

// Devin prints Markdown, so its session comes from `devin list --format json` in the lane's
// worktree after the run: the newest session there that this run touched.
export function devinSessionId(listJson, cwd, since) {
  let sessions;
  try {
    sessions = JSON.parse(listJson);
  } catch {
    return undefined;
  }
  if (!Array.isArray(sessions)) return undefined;
  const here = canonical(cwd);
  return sessions
    .filter(
      (session) =>
        typeof session?.id === "string" &&
        /^[a-zA-Z0-9-]+$/u.test(session.id) &&
        typeof session.last_activity_at === "number" &&
        session.last_activity_at >= since &&
        (typeof session.working_directory !== "string" ||
          canonical(session.working_directory) === here),
    )
    .sort((a, b) => b.last_activity_at - a.last_activity_at)[0]?.id;
}

function canonical(directory) {
  try {
    return realpathSync(directory);
  } catch {
    return path.resolve(directory);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [preset, target, command, ...args] = process.argv.slice(2);
  const since = Math.floor(Date.now() / 1000) - 1;
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "inherit"] });
  child.stdout.pipe(process.stdout);
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => child.kill(signal));
  }
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let recorded = false;
  lines.on("line", (line) => {
    const id = sessionId(preset, line);
    if (id && !recorded) {
      writeFileSync(target, `${id}\n`, { mode: 0o600 });
      recorded = true;
    }
  });
  child.on("error", (error) => {
    console.error(error.message);
    process.exitCode = 127;
  });
  child.on("close", (code, signal) => {
    if (!recorded && preset.startsWith("swe2")) {
      const listed = spawnSync(command, ["list", "--format", "json"], { encoding: "utf8" });
      const id = devinSessionId(listed.stdout ?? "", process.cwd(), since);
      if (id) writeFileSync(target, `${id}\n`, { mode: 0o600 });
    }
    process.exitCode = code ?? (signal ? 128 + constants.signals[signal] : 1);
  });
}
