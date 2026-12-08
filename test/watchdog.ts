import { spawn } from "node:child_process";
import { once } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { DEADLINES } from "./deadlines.ts";

/** What a watched child did, and which deadline killed it, if any. */
export interface WatchedRun {
  readonly code: number | null;
  readonly timedOut: "imports" | "work" | null;
  /** Whether the child wrote its `ready` line before exiting or timing out. */
  readonly ready: boolean;
  /** Whether stdout and stderr together exceeded `maxOutputBytes`. */
  readonly outputLimitExceeded: boolean;
  /** Standard output after the child's `ready` line. */
  readonly stdout: string;
  readonly stderr: string;
}

const READY_LINE = /(?:^|\n)ready\n/;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const STDIO_DRAIN_MS = 250;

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
 * (or `importsLimitMs` when specified), buffered stdout and stderr are capped
 * at `maxOutputBytes` (1 MiB by default), and a hang or overflow gets SIGKILL.
 */
export async function runWatched(
  script: string,
  options: {
    readonly cwd: URL;
    readonly limitMs: number;
    readonly importsLimitMs?: number;
    readonly maxOutputBytes?: number;
  },
): Promise<WatchedRun> {
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "--eval", script],
    { cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"] },
  );
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  let output = "";
  let stderr = "";
  let bufferedBytes = 0;
  let readyOffset = -1;
  let exited = false;
  let exitCode: number | null = null;
  let timedOut: WatchedRun["timedOut"] = null;
  let outputLimitExceeded = false;
  const kill = (phase: "imports" | "work") => () => {
    timedOut = phase;
    child.kill("SIGKILL");
  };
  let timer = setTimeout(kill("imports"), options.importsLimitMs ?? DEADLINES.childProcess);
  let drainTimer: ReturnType<typeof setTimeout> | null = null;

  child.once("exit", (code) => {
    exited = true;
    exitCode = code;
    clearTimeout(timer);
    // Allow already-buffered pipe data to flush, then close pipes any descendant still holds open.
    drainTimer = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
    }, STDIO_DRAIN_MS);
  });

  const append = (stream: "stdout" | "stderr", chunk: Buffer) => {
    if (outputLimitExceeded) return;
    const remaining = maxOutputBytes - bufferedBytes;
    const overflow = chunk.length > remaining;
    const slice = overflow ? chunk.subarray(0, remaining) : chunk;
    bufferedBytes += slice.length;
    if (stream === "stdout") {
      output += stdoutDecoder.write(slice);
      if (readyOffset < 0 && timedOut === null) {
        const match = READY_LINE.exec(output);
        if (match !== null) {
          readyOffset = match.index + match[0].length;
          if (!exited && !overflow) {
            clearTimeout(timer);
            timer = setTimeout(kill("work"), options.limitMs);
          }
        }
      }
    } else {
      stderr += stderrDecoder.write(slice);
    }
    if (overflow) {
      outputLimitExceeded = true;
      clearTimeout(timer);
      if (!exited) child.kill("SIGKILL");
    }
  };

  child.stderr.on("data", (chunk: Buffer) => append("stderr", chunk));
  child.stdout.on("data", (chunk: Buffer) => append("stdout", chunk));

  let closeCode: number | null;
  try {
    [closeCode] = (await once(child, "close")) as [number | null];
  } finally {
    clearTimeout(timer);
    if (drainTimer !== null) clearTimeout(drainTimer);
  }
  if (!outputLimitExceeded) {
    output += stdoutDecoder.end();
    stderr += stderrDecoder.end();
  }
  return {
    code: exited ? exitCode : closeCode,
    timedOut,
    ready: readyOffset >= 0,
    outputLimitExceeded,
    stdout: readyOffset < 0 ? "" : output.slice(readyOffset),
    stderr,
  };
}
