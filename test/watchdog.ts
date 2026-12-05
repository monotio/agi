import { spawn } from "node:child_process";
import { once } from "node:events";
import { DEADLINES } from "./deadlines.ts";

/** What a watched child did, and which deadline killed it, if any. */
export interface WatchedRun {
  readonly code: number | null;
  readonly timedOut: "imports" | "work" | null;
  /** Standard output after the child's `ready` line. */
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs an ES module `script` in a child node and bounds the code under test by
 * `limitMs`. The script prints `ready\n` once its static imports have loaded,
 * and the clock starts there, so node startup and type-stripping the module
 * graph, which take seconds on a loaded machine, don't count against the
 * limit. A separate process lets the limit interrupt a synchronous loop that
 * would monopolize the test's event loop. Startup itself has the shared
 * child-process hang deadline. Stdout to a pipe is synchronous on Linux, so
 * `ready` is out before any loop that follows it, and a hang gets SIGKILL.
 */
export async function runWatched(
  script: string,
  options: { readonly cwd: URL; readonly limitMs: number },
): Promise<WatchedRun> {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "--eval", script],
    { cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  let stderr = "";
  let ready = -1;
  let timedOut: WatchedRun["timedOut"] = null;
  const kill = (phase: "imports" | "work") => () => {
    timedOut = phase;
    child.kill("SIGKILL");
  };
  let timer = setTimeout(kill("imports"), DEADLINES.childProcess);
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
    if (ready < 0 && output.includes("ready\n")) {
      ready = output.indexOf("ready\n") + "ready\n".length;
      clearTimeout(timer);
      timer = setTimeout(kill("work"), options.limitMs);
    }
  });
  const [code] = (await once(child, "close")) as [number | null];
  clearTimeout(timer);
  return { code, timedOut, stdout: ready < 0 ? "" : output.slice(ready), stderr };
}
