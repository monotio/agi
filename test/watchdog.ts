import { spawn } from "node:child_process";
import { once } from "node:events";
import { DEADLINES } from "./deadlines.ts";

/** What a watched child did, and which deadline killed it, if any. */
export interface WatchedRun {
  readonly code: number | null;
  readonly timedOut: "imports" | "work" | null;
  /** Whether the child wrote its `ready` line before exiting or timing out. */
  readonly ready: boolean;
  /** Standard output after the child's `ready` line. */
  readonly stdout: string;
  readonly stderr: string;
}

const READY_LINE = /(?:^|\n)ready\n/;

/**
 * Runs an ES module `script` in a child node and bounds the code under test by
 * `limitMs`. The script writes `ready\n` with `writeSync(1, "ready\n")` once
 * its static imports have loaded, and the clock starts there, so node startup
 * and type-stripping the module graph, which take seconds on a loaded machine,
 * don't count against the limit. Writing directly to fd 1 flushes the signal
 * synchronously across platforms before any tight CPU loop starts, whereas
 * `process.stdout.write` to a pipe is not guaranteed synchronous. A separate
 * process lets the limit interrupt a synchronous loop that would monopolize the
 * test's event loop. Startup itself uses the shared child-process hang deadline
 * (or `importsLimitMs` when specified), and a hang gets SIGKILL.
 */
export async function runWatched(
  script: string,
  options: { readonly cwd: URL; readonly limitMs: number; readonly importsLimitMs?: number },
): Promise<WatchedRun> {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "--eval", script],
    { cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  let stderr = "";
  let readyOffset = -1;
  let timedOut: WatchedRun["timedOut"] = null;
  const kill = (phase: "imports" | "work") => () => {
    timedOut = phase;
    child.kill("SIGKILL");
  };
  let timer = setTimeout(kill("imports"), options.importsLimitMs ?? DEADLINES.childProcess);
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
    if (readyOffset < 0 && timedOut === null) {
      const match = READY_LINE.exec(output);
      if (match !== null) {
        readyOffset = match.index + match[0].length;
        clearTimeout(timer);
        timer = setTimeout(kill("work"), options.limitMs);
      }
    }
  });
  let code: number | null;
  try {
    [code] = (await once(child, "close")) as [number | null];
  } finally {
    clearTimeout(timer);
  }
  return {
    code,
    timedOut,
    ready: readyOffset >= 0,
    stdout: readyOffset < 0 ? "" : output.slice(readyOffset),
    stderr,
  };
}
