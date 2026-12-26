import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test } from "node:test";
import {
  agyQuota,
  askCodex,
  claudeQuota,
  codexQuota,
  quotaLine,
} from "../scripts/agent-lanes/quota.mjs";
import { activeChild, formatElapsed, laneStatus } from "../scripts/agent-lanes/status.mjs";
import { DEADLINES } from "./deadlines.ts";

const scripts =
  process.env["AGI_TEST_LANE_SCRIPTS"] ??
  fileURLToPath(new URL("../scripts/agent-lanes/", import.meta.url));
const root = fileURLToPath(new URL("../", import.meta.url));

let sandbox = "";
let bin = "";
let repo = "";
let lanes = "";
let argv = "";
let hold = "";
let envCapture = "";

const env = (extra: Record<string, string> = {}) => ({
  ...process.env,
  PATH: `${bin}:${process.env["PATH"]}`,
  AGI_LANES_DIR: lanes,
  FAKE_ARGV_FILE: argv,
  FAKE_HOLD_FILE: hold,
  FAKE_ENV_FILE: envCapture,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  ...extra,
});

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", env: env() }).trim();
}

function runLane(args: string[], extra: Record<string, string> = {}): SpawnSyncReturns<string> {
  return spawnSync("sh", [join(scripts, "run-lane.sh"), ...args], {
    cwd: repo,
    encoding: "utf8",
    env: env(extra),
  });
}

function replyLane(args: string[], extra: Record<string, string> = {}): SpawnSyncReturns<string> {
  return spawnSync("sh", [join(scripts, "reply-lane.sh"), ...args], {
    cwd: repo,
    encoding: "utf8",
    env: env(extra),
  });
}

function stopLaneCli(args: string[], extra: Record<string, string> = {}): SpawnSyncReturns<string> {
  return spawnSync("node", [join(scripts, "stop.mjs"), ...args], {
    cwd: repo,
    encoding: "utf8",
    env: env(extra),
  });
}

const brief = () => join(repo, ".local", "agent-lanes", "briefs", "b.md");
const notes = () => join(repo, ".local", "agent-lanes");

// A fake agent CLI records its argv, then the directory it ran in. With a hold file it stays
// alive until the file is removed, with a deadline so a failed test cannot hang.
function fake(name: string): void {
  const file = join(bin, name);
  const devinListGuard =
    name === "devin"
      ? 'if [ "${1:-}" = "list" ]; then printf "%s\\n" "${FAKE_DEVIN_LIST:-[]}"; exit 0; fi'
      : "";
  writeFileSync(
    file,
    [
      "#!/bin/sh",
      devinListGuard,
      'for a in "$@"; do printf "%s\\n" "$a"; done > "$FAKE_ARGV_FILE"',
      'pwd -P >> "$FAKE_ARGV_FILE"',
      'if [ -n "${FAKE_ENV_FILE:-}" ]; then printf "ANTHROPIC_API_KEY=%s\\n" "${ANTHROPIC_API_KEY-UNSET}" > "$FAKE_ENV_FILE"; fi',
      'if [ -n "${FAKE_CHILD_PID_FILE:-}" ]; then sleep 60 & printf "%s\\n" "$!" > "$FAKE_CHILD_PID_FILE"; fi',
      'n=0; while [ -e "$FAKE_HOLD_FILE" ] && [ "$n" -lt 150 ]; do sleep 0.2; n=$((n+1)); done',
      'if [ -n "${FAKE_STDOUT:-}" ]; then printf "%s\\n" "$FAKE_STDOUT"; else printf "agent output\\n"; fi',
      'exit "${FAKE_EXIT:-0}"',
      "",
    ]
      .filter(Boolean)
      .join("\n"),
  );
  chmodSync(file, 0o755);
}

function fakeNpm(): void {
  writeFileSync(join(bin, "npm"), '#!/bin/sh\nprintf "%s:%s\\n" "$PWD" "$*" >> "$INSTALL_LOG"\n', {
    mode: 0o755,
  });
}

before(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "agi lanes ")));
  bin = join(sandbox, "bin");
  mkdirSync(bin);
  for (const name of ["codex", "claude", "devin", "agy", "omp"]) fake(name);
  argv = join(sandbox, "argv.txt");
  hold = join(sandbox, "hold");
  envCapture = join(sandbox, "env.txt");
});

after(() => rmSync(sandbox, { recursive: true, force: true }));

beforeEach(() => {
  repo = join(sandbox, "repo");
  lanes = join(sandbox, "lanes");
  rmSync(repo, { recursive: true, force: true });
  rmSync(lanes, { recursive: true, force: true });
  rmSync(argv, { force: true });
  rmSync(hold, { force: true });
  rmSync(envCapture, { force: true });
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git(
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "Initial",
  );
  mkdirSync(join(notes(), "briefs"), { recursive: true });
  writeFileSync(brief(), "Implement the assigned change.\n");
});

const prompt = () => `Read and follow the brief at ${brief()} exactly.`;
const readOnlyPrompt = (text: string) =>
  `${text}\nYou are a read-only reviewer. Return your report as your reply; the runner saves it as the lane's report file.`;
const recorded = () => readFileSync(argv, "utf8").split("\n").slice(0, -1);

test("each preset starts its fixed command with the brief path as the prompt, in the worktree", () => {
  const codex = (model: string, effort: string) => [
    "exec",
    "-m",
    model,
    "-c",
    `model_reasoning_effort="${effort}"`,
    "-c",
    'service_tier="default"',
    "-c",
    "project_doc_max_bytes=65536",
    "--dangerously-bypass-approvals-and-sandbox",
    "--json",
    "-C",
    repo,
    prompt(),
    repo,
  ];
  const claude = (model: string, effort: string) => [
    "--print",
    prompt(),
    "--model",
    model,
    "--effort",
    effort,
    "--output-format",
    "json",
    "--dangerously-skip-permissions",
    "--strict-mcp-config",
    "--add-dir",
    join(repo, ".local"),
    "--add-dir",
    repo,
    repo,
  ];
  const agy = (model: string) => [
    "-p",
    prompt(),
    "--model",
    model,
    "--dangerously-skip-permissions",
    "--output-format",
    "json",
    "--add-dir",
    join(repo, ".local"),
    "--add-dir",
    repo,
    repo,
  ];
  const devin = (model: string) => [
    "-p",
    prompt(),
    "--model",
    model,
    "--permission-mode",
    "dangerous",
    "--respect-workspace-trust",
    "false",
    repo,
  ];
  const kimi = (name: string, thinking: string) => [
    "-p",
    "--model",
    "kimi-code/k3.1-pro",
    "--thinking",
    thinking,
    "--mode",
    "json",
    "--session-dir",
    join(notes(), "sessions", name),
    "--cwd",
    repo,
    "--add-dir",
    join(repo, ".local"),
    prompt(),
    repo,
  ];
  const cases: Record<string, string[]> = {
    "sol-low": codex("gpt-6.2-sol", "low"),
    "sol-medium": codex("gpt-6.2-sol", "medium"),
    "sol-high": codex("gpt-6.2-sol", "high"),
    "sol-xhigh": codex("gpt-6.2-sol", "xhigh"),
    "sol-max": codex("gpt-6.2-sol", "max"),
    "astra-high": codex("gpt-6.3-astra", "high"),
    "astra-xhigh": codex("gpt-6.3-astra", "xhigh"),
    "astra-max": codex("gpt-6.3-astra", "max"),
    "carbon-high": agy("gemini-4-carbon-high"),
    "neon-xhigh": agy("gemini-4-neon-xhigh"),
    "helium-low": agy("gemini-helium-low"),
    "opus-high": claude("claude-opus-5-6", "high"),
    "fable-xhigh": claude("claude-fable-5-2", "xhigh"),
    "agy-opus-high": agy("claude-opus-5-5-high"),
    "agy-sonnet-high": agy("claude-sonnet-5-5-high"),
    "swe21-high": devin("swe-2-1-high"),
    "swe21-xhigh": devin("swe-2-1-xhigh"),
    "swe21-max": devin("swe-2-1-max"),
    "kimi-high": kimi("lane-kimi-high", "high"),
    "kimi-max": kimi("lane-kimi-max", "max"),
  };
  for (const [preset, expected] of Object.entries(cases)) {
    const result = runLane(["--wait", `lane-${preset}`, preset, brief(), repo], {
      ANTHROPIC_API_KEY: "sk-test-should-unset-for-claude",
    });
    assert.equal(result.status, 0, `${preset}: ${result.stderr}`);
    assert.deepEqual(recorded(), expected, preset);
    const expectedKey =
      preset.startsWith("opus-") || preset.startsWith("fable-")
        ? "ANTHROPIC_API_KEY=UNSET\n"
        : "ANTHROPIC_API_KEY=sk-test-should-unset-for-claude\n";
    assert.equal(readFileSync(envCapture, "utf8"), expectedKey, preset);
    const log = readFileSync(join(notes(), "reports", `lane-${preset}.log`), "utf8");
    assert.equal(log, "agent output\n\nexit 0\n");
    assert.equal(readFileSync(join(notes(), "pids", `lane-${preset}.exit`), "utf8"), "0\n");
  }
});

test("an unknown preset and free-form commands are refused", () => {
  const result = runLane(["a", "gpt-9", brief(), repo]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown preset: gpt-9/);
  // Devin Ultrafast (-lightning) variants bill API spend, so only swe21-{high,xhigh,max} exist.
  assert.match(runLane(["a", "swe21-lightning", brief(), repo]).stderr, /Unknown preset/);
  assert.match(runLane(["a", "swe2-high", brief(), repo]).stderr, /Unknown preset/);
  const usage = runLane(["a", "sol-high"]);
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /Usage: npm run lane:run/);
  assert.equal(existsSync(argv), false);
});

test("restricted work and replies stay in the workspace and report blocked steps without prompting", () => {
  const start = ["--wait", "--restricted", "safe", "sol-high", brief(), repo];
  assert.equal(runLane(start.map((a) => (a === "sol-high" ? "neon-high" : a))).status, 1);
  assert.equal(runLane(["--read-only", ...start]).status, 1);
  assert.equal(existsSync(argv), false);
  const note = "Blocked: browser launch denied. Integrator must run the affected spec.";
  const stream = [
    JSON.stringify({ type: "thread.started", thread_id: "safe-thread" }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: note } }),
  ].join("\n");
  const result = runLane(start, { FAKE_STDOUT: stream });
  assert.equal(result.status, 0, result.stderr);
  const check = () => {
    assert.ok(recorded().includes('approval_policy="never"'));
    assert.ok(recorded().includes("--ignore-user-config"));
    assert.ok(recorded().includes("--ignore-rules"));
    assert.ok(!recorded().includes("--dangerously-bypass-approvals-and-sandbox"));
  };
  check();
  assert.equal(recorded()[recorded().indexOf("--sandbox") + 1], "workspace-write");
  assert.equal(readFileSync(join(notes(), "reports", "safe.md"), "utf8"), note + "\n");
  const resumed = replyLane(["--wait", "safe", "Run the unit tests."], { FAKE_STDOUT: stream });
  assert.equal(resumed.status, 0, resumed.stderr);
  check();
  assert.ok(recorded().includes('sandbox_mode="workspace-write"'));
  rmSync(join(notes(), "pids", "safe.read-only"));
  assert.equal(replyLane(["--wait", "safe", "Continue"]).status, 1);
});

test("--read-only runs Codex in read-only sandbox, saves the final reply to reports/<name>.md, and refuses other presets", () => {
  const rejected = runLane(["--wait", "--read-only", "bad-ro", "neon-high", brief(), repo]);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Read-only mode is supported for Codex presets/);
  assert.equal(existsSync(argv), false);

  const codexStream = [
    JSON.stringify({ type: "thread.started", thread_id: "thr-ro-1" }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "Verdict: ready.\nNo blockers found." },
    }),
  ].join("\n");
  const ok = runLane(["--wait", "--read-only", "rev", "astra-high", brief(), repo], {
    FAKE_STDOUT: codexStream,
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(recorded(), [
    "exec",
    "-m",
    "gpt-6.3-astra",
    "-c",
    'model_reasoning_effort="high"',
    "-c",
    'service_tier="default"',
    "-c",
    "project_doc_max_bytes=65536",
    "--sandbox",
    "read-only",
    "-c",
    'approval_policy="never"',
    "--ignore-user-config",
    "--ignore-rules",
    "--json",
    "-C",
    repo,
    ...readOnlyPrompt(prompt()).split("\n"),
    repo,
  ]);
  assert.equal(
    readFileSync(join(notes(), "reports", "rev.md"), "utf8"),
    "Verdict: ready.\nNo blockers found.\n",
  );
  assert.equal(readFileSync(join(notes(), "pids", "rev.session"), "utf8"), "thr-ro-1\n");

  const rerunStream = [
    JSON.stringify({ type: "thread.started", thread_id: "thr-ro-2" }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "Verdict: rerun report." },
    }),
  ].join("\n");
  const rerun = runLane(["--wait", "--rerun", "--read-only", "rev", "astra-high", brief(), repo], {
    FAKE_STDOUT: rerunStream,
  });
  assert.equal(rerun.status, 0, rerun.stderr);
  const reports = readdirSync(join(notes(), "reports")).sort();
  assert.equal(reports.filter((file) => file.endsWith(".md")).length, 2, reports.join());
  assert.equal(
    readFileSync(join(notes(), "reports", "rev.md"), "utf8"),
    "Verdict: rerun report.\n",
  );
});

test("lane:reply resumes recorded sessions across CLIs, logs to inbox, and refuses running or sessionless lanes", () => {
  // 1. Codex read-only session capture + resume updates reports/<name>.md.
  const firstStream = [
    JSON.stringify({ type: "thread.started", thread_id: "thr-123" }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "First pass." },
    }),
  ].join("\n");
  assert.equal(
    runLane(["--wait", "--read-only", "review", "astra-high", brief(), repo], {
      FAKE_STDOUT: firstStream,
    }).status,
    0,
  );
  const secondStream = [
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "Second pass." },
    }),
  ].join("\n");
  const resumed = replyLane(["--wait", "review", "Check failure paths too."], {
    FAKE_STDOUT: secondStream,
  });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(recorded(), [
    "exec",
    "resume",
    "-m",
    "gpt-6.3-astra",
    "-c",
    'model_reasoning_effort="high"',
    "-c",
    'service_tier="default"',
    "-c",
    "project_doc_max_bytes=65536",
    "-c",
    'sandbox_mode="read-only"',
    "-c",
    'approval_policy="never"',
    "--ignore-user-config",
    "--ignore-rules",
    "--json",
    "thr-123",
    ...readOnlyPrompt("Check failure paths too.").split("\n"),
    repo,
  ]);
  assert.equal(readFileSync(join(notes(), "reports", "review.md"), "utf8"), "Second pass.\n");
  const sent = readFileSync(join(notes(), "inbox", "review.sent.md"), "utf8");
  assert.match(
    sent,
    /## \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z — Run 2\n\nCheck failure paths too\./,
  );

  // 2. Non-Codex session capture & resume (Claude, agy, Kimi, Devin).
  const cases = [
    {
      name: "cl",
      preset: "opus-high",
      stdout: JSON.stringify({ type: "result", session_id: "cls-9", result: "done" }),
      flag: "--resume",
      id: "cls-9",
    },
    {
      name: "ag",
      preset: "neon-high",
      stdout: JSON.stringify({ conversation_id: "conv-7", response: "done" }),
      flag: "--conversation",
      id: "conv-7",
    },
    {
      name: "km",
      preset: "kimi-high",
      stdout: JSON.stringify({ type: "session", id: "km-5" }),
      flag: "--resume",
      id: "km-5",
    },
    {
      name: "dv",
      preset: "swe21-high",
      stdout: "markdown summary",
      devinList: () =>
        JSON.stringify([
          {
            id: "dv-4",
            working_directory: repo,
            last_activity_at: Math.floor(Date.now() / 1000) + 3600,
          },
        ]),
      flag: "--resume",
      id: "dv-4",
    },
  ];
  for (const c of cases) {
    const start = runLane(["--wait", c.name, c.preset, brief(), repo], {
      FAKE_STDOUT: c.stdout,
      ...(c.devinList ? { FAKE_DEVIN_LIST: c.devinList() } : {}),
    });
    assert.equal(start.status, 0, `${c.name}: ${start.stderr}`);
    assert.equal(readFileSync(join(notes(), "pids", `${c.name}.session`), "utf8"), `${c.id}\n`);
    const follow = replyLane(["--wait", c.name, "Follow-up"], { FAKE_STDOUT: c.stdout });
    assert.equal(follow.status, 0, `${c.name} reply: ${follow.stderr}`);
    const args = recorded();
    const flagIdx = args.indexOf(c.flag);
    assert.ok(flagIdx >= 0 && args[flagIdx + 1] === c.id, `${c.name}: ${args.join(" ")}`);
  }

  // 3. Refuses sessionless and running lanes.
  assert.equal(runLane(["--wait", "nosess", "sol-high", brief(), repo]).status, 0);
  const noSessReply = replyLane(["--wait", "nosess", "Hello"]);
  assert.equal(noSessReply.status, 1);
  assert.match(noSessReply.stderr, /no session id recorded/);

  writeFileSync(hold, "");
  assert.equal(runLane(["busy", "sol-high", brief(), repo]).status, 0);
  try {
    const busyReply = replyLane(["--wait", "busy", "Hello"]);
    assert.equal(busyReply.status, 1);
    assert.match(busyReply.stderr, /Lane pid still exists/);
  } finally {
    rmSync(hold);
  }
});

test("lane:stop terminates a running lane's whole process tree and leaves non-running lanes alone", () => {
  const childPidFile = join(sandbox, "child.pid");
  writeFileSync(hold, "");
  assert.equal(
    runLane(["tree", "sol-high", brief(), repo], { FAKE_CHILD_PID_FILE: childPidFile }).status,
    0,
  );
  for (let i = 0; i < 100 && !existsSync(childPidFile); i++) spawnSync("sleep", ["0.05"]);
  const wrapperPid = Number(readFileSync(join(notes(), "pids", "tree.pid"), "utf8"));
  const childPid = Number(readFileSync(childPidFile, "utf8"));
  process.kill(wrapperPid, 0);
  process.kill(childPid, 0);

  const stopped = stopLaneCli(["tree"], { AGI_LANE_STOP_GRACE_MS: "2000" });
  assert.equal(stopped.status, 0, stopped.stderr || stopped.stdout);
  assert.match(stopped.stdout, /Lane tree: stopped \d+ of \d+ processes\./);
  assert.throws(() => process.kill(wrapperPid, 0));
  assert.throws(() => process.kill(childPid, 0));
  rmSync(hold);

  // Stopping an already-exited or missing lane exits 0 cleanly.
  assert.equal(runLane(["--wait", "finished", "sol-high", brief(), repo]).status, 0);
  const idle = stopLaneCli(["finished"]);
  assert.equal(idle.status, 0);
  assert.match(idle.stdout, /Lane finished is not running: exited 0\./);

  // A pid with no recorded identity is refused rather than killed blindly.
  writeFileSync(join(notes(), "pids", "unverified.pid"), `${process.pid}\n`);
  const unverified = stopLaneCli(["unverified"]);
  assert.equal(unverified.status, 1);
  assert.match(unverified.stdout, /no recorded identity.*left alone/);
});

test("a brief outside .local is refused", () => {
  const outside = join(sandbox, "outside.md");
  writeFileSync(outside, "brief\n");
  const result = runLane(["a", "sol-high", outside, repo]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Brief must be under/);
  writeFileSync(join(repo, "tracked.md"), "brief\n");
  assert.match(
    runLane(["a", "sol-high", join(repo, "tracked.md"), repo]).stderr,
    /Brief must be under/,
  );
  assert.equal(existsSync(argv), false);
});

test("an explicit worktree is accepted on any branch, the main checkout included, and a default lane worktree needs lane/<name>", () => {
  assert.equal(git("branch", "--show-current"), "main");
  assert.equal(runLane(["--wait", "main-lane", "sol-high", brief(), repo]).status, 0);
  assert.equal(recorded().at(-1), repo);
  // Without a worktree argument the lane must live in <lanes>/<name> on lane/<name>.
  mkdirSync(lanes);
  assert.match(runLane(["other", "sol-high", brief()]).stderr, /Worktree directory missing/);
  git("worktree", "add", "-q", "-b", "wrong", join(lanes, "other"));
  assert.match(runLane(["other", "sol-high", brief()]).stderr, /Expected branch lane\/other/);
  git("worktree", "add", "-q", "-b", "lane/fine", join(lanes, "fine"));
  assert.equal(runLane(["--wait", "fine", "sol-high", brief()]).status, 0);
  assert.equal(recorded().at(-1), join(lanes, "fine"));
});

test("a lane cannot be relaunched while its previous run lives, and other lanes may share its worktree", () => {
  // The recorded incident: a detached agent kept working after its runner returned, so a
  // relaunch would have put two copies of one lane side by side. Different lanes in one
  // worktree are the orchestrator's choice (read-only probes, for example).
  writeFileSync(hold, "");
  const first = runLane(["first", "sol-high", brief(), repo]);
  assert.equal(first.status, 0, first.stderr);
  const pid = Number(readFileSync(join(notes(), "pids", "first.pid"), "utf8"));
  process.kill(pid, 0);
  const relaunch = runLane(["--rerun", "first", "sol-high", brief(), repo]);
  assert.equal(relaunch.status, 1);
  assert.match(relaunch.stderr, /Lane pid still exists/);
  assert.equal(
    runLane(["--wait", "second", "astra-high", brief(), repo], {
      FAKE_HOLD_FILE: join(sandbox, "no-hold"),
    }).status,
    0,
  );
  rmSync(hold);
  for (let i = 0; i < 100 && !existsSync(join(notes(), "pids", "first.exit")); i++) {
    spawnSync("sleep", ["0.1"]);
  }
  assert.equal(runLane(["--wait", "--rerun", "first", "sol-high", brief(), repo]).status, 0);
});

test("--rerun archives the stopped run's log, pid, identity, exit and worktree files", () => {
  assert.equal(runLane(["--wait", "again", "sol-high", brief(), repo]).status, 0);
  const refused = runLane(["--wait", "again", "sol-high", brief(), repo]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Lane log already exists/);
  const failing = runLane(["--wait", "--rerun", "again", "sol-high", brief(), repo], {
    FAKE_EXIT: "7",
  });
  assert.equal(failing.status, 7);
  const reports = readdirSync(join(notes(), "reports")).sort();
  assert.equal(reports.length, 2, reports.join());
  const archived = reports.find((file) => file !== "again.log");
  assert.match(archived ?? "", /^again\.\d{8}T\d{6}Z\.log$/);
  assert.equal(
    readFileSync(join(notes(), "reports", archived ?? ""), "utf8"),
    "agent output\n\nexit 0\n",
  );
  assert.equal(
    readFileSync(join(notes(), "reports", "again.log"), "utf8"),
    "agent output\n\nexit 7\n",
  );
  const pids = readdirSync(join(notes(), "pids"));
  for (const kind of ["pid", "identity", "exit", "worktree"]) {
    assert.equal(
      pids.filter((file) => file.endsWith(`.${kind}`)).length,
      2,
      `${kind}: ${pids.join()}`,
    );
  }
  assert.equal(readFileSync(join(notes(), "pids", "again.exit"), "utf8"), "7\n");
});

test("PATH loses node_modules/.bin so the lane runs the operator's own agent CLI", () => {
  const shadow = join(sandbox, "node_modules", ".bin");
  mkdirSync(shadow, { recursive: true });
  writeFileSync(join(shadow, "codex"), '#!/bin/sh\necho shadow > "$FAKE_ARGV_FILE"\n', {
    mode: 0o755,
  });
  const result = runLane(["--wait", "path", "sol-high", brief(), repo], {
    PATH: `${shadow}:${bin}:${process.env["PATH"]}`,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(recorded()[0], "exec");
});

test("lane:status shows pid, state and last log line for running, exited and stale lanes", () => {
  assert.equal(runLane(["--wait", "done", "swe21-high", brief(), join(sandbox)]).status, 0);
  writeFileSync(hold, "");
  assert.equal(runLane(["running", "sol-high", brief(), repo]).status, 0);
  // A lane whose process vanished without an exit file.
  const reports = join(notes(), "reports");
  const pids = join(notes(), "pids");
  writeFileSync(join(reports, "gone.log"), "Working on it\n");
  writeFileSync(join(pids, "gone.pid"), "999999\n");
  writeFileSync(join(pids, "gone.identity"), "Thu Jan  1 00:00:00 1970 codex\n");
  const livePid = readFileSync(join(pids, "running.pid"), "utf8").trim();
  try {
    const output = execFileSync("node", [join(scripts, "status.mjs")], {
      cwd: repo,
      encoding: "utf8",
      env: env(),
    });
    const rows = Object.fromEntries(
      output
        .trim()
        .split("\n")
        .map((line) => {
          const [name = "", pid = "", state = "", last = ""] = line.split("\t");
          return [name, { pid, state, last }];
        }),
    );
    assert.deepEqual(rows["running"], {
      pid: `pid ${livePid}`,
      state: "running",
      last: "(no log output)",
    });
    assert.deepEqual(rows["done"]?.state, "exited 0");
    assert.equal(rows["done"]?.last, "agent output");
    assert.deepEqual(rows["gone"], { pid: "pid 999999", state: "stale", last: "Working on it" });
  } finally {
    rmSync(hold);
  }
});

test("lane:status reports deepest active leaf child command and elapsed time, or idle", () => {
  assert.equal(formatElapsed("00:05"), "5s");
  assert.equal(formatElapsed("00:00"), "0s");
  assert.equal(formatElapsed("24:16"), "24m16s");
  assert.equal(formatElapsed("01:02:03"), "1h02m03s");
  assert.equal(formatElapsed("2-03:04:05"), "2d03h04m05s");

  const table = [
    { pid: 100, ppid: 1, stat: "S", etime: "30:00", command: "sh -c lane-agent" },
    { pid: 101, ppid: 100, stat: "S", etime: "29:59", command: "node session.mjs" },
    { pid: 102, ppid: 101, stat: "S", etime: "29:58", command: "agy -p brief" },
    { pid: 103, ppid: 102, stat: "S", etime: "24:20", command: "sh -c npm test" },
    { pid: 104, ppid: 103, stat: "R", etime: "24:16", command: "node --test test/foo.test.ts" },
    { pid: 105, ppid: 103, stat: "S", etime: "00:08", command: "node --test test/bar.test.ts" },
    { pid: 106, ppid: 104, stat: "Z", etime: "00:01", command: "<defunct>" },
    { pid: 200, ppid: 1, stat: "S", etime: "05:00", command: "sh -c lone-lane" },
  ];
  // Picks deepest non-zombie leaf (depth 4), breaking ties by longest elapsed time.
  assert.equal(activeChild(100, table), "child: node --test test/foo.test.ts (24m16s)");
  // A running lane with no non-zombie descendants reports idle.
  assert.equal(activeChild(200, table), "idle");

  // laneStatus stays resilient if reading the process table throws.
  const pids = join(notes(), "pids");
  mkdirSync(pids, { recursive: true });
  writeFileSync(join(pids, "live.pid"), "100\n");
  const rows = laneStatus({
    notes: notes(),
    inspect: () => "Mon Jan  1 00:00:00 2026 sh",
    readTable: () => {
      throw new Error("ps unavailable");
    },
  });
  assert.equal(rows[0]?.state, "running");
  assert.equal(rows[0]?.child, "idle");

  // Live CLI check: a running lane with a spawned sleep 60 child surfaces it in column 5.
  const childPidFile = join(sandbox, "status-child.pid");
  writeFileSync(hold, "");
  assert.equal(
    runLane(["with-child", "sol-high", brief(), repo], { FAKE_CHILD_PID_FILE: childPidFile })
      .status,
    0,
  );
  try {
    for (let i = 0; i < 100 && !existsSync(childPidFile); i++) spawnSync("sleep", ["0.05"]);
    const output = execFileSync("node", [join(scripts, "status.mjs")], {
      cwd: repo,
      encoding: "utf8",
      env: env(),
    });
    const line = output
      .trim()
      .split("\n")
      .find((row) => row.startsWith("with-child\t"));
    assert.ok(line, output);
    const cols = line.split("\t");
    assert.equal(cols.length, 5, line);
    assert.equal(cols[2], "running");
    assert.match(cols[4] ?? "", /^child: sleep 60 \(\d+(?:s|m\d{2}s)\)$/);
  } finally {
    rmSync(hold);
    stopLaneCli(["with-child"], { AGI_LANE_STOP_GRACE_MS: "2000" });
  }
});

test("a managed lane can nest its checkout under the lane name", () => {
  fakeNpm();
  const options = (folder: string) => ({
    cwd: repo,
    encoding: "utf8" as const,
    env: env({ INSTALL_LOG: join(sandbox, "installs.txt"), AGI_LANE_REPO_DIR: folder }),
  });
  const script = join(scripts, "new-lane.sh");
  assert.throws(() => execFileSync(script, ["outside"], options("../outside")));
  const path = execFileSync(script, ["nested"], options("agi")).trim();
  assert.equal(path, join(lanes, "nested", "agi"));
  assert.equal(
    runLane(["--wait", "--restricted", "nested", "sol-high", brief()], {
      AGI_LANE_REPO_DIR: "agi",
    }).status,
    0,
  );
});

test("new-lane.sh still creates an isolated branch with the local game fixtures and one install", () => {
  mkdirSync(join(repo, "games", "local-fixture"), { recursive: true });
  writeFileSync(join(repo, ".gitignore"), "games/*\n!games/README.md\n.local\n");
  writeFileSync(join(repo, "games", "README.md"), "Fixtures\n");
  writeFileSync(join(repo, "games", "local-fixture", "WORDS.TOK"), "words\n");
  git("add", ".gitignore", "games/README.md");
  git(
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-q",
    "-m",
    "Ignore fixtures",
  );
  const installs = join(sandbox, "installs.txt");
  rmSync(installs, { force: true });
  fakeNpm();
  const run = (...args: string[]) =>
    execFileSync(join(scripts, "new-lane.sh"), args, {
      cwd: repo,
      encoding: "utf8",
      env: env({ INSTALL_LOG: installs }),
    });
  const worktree = join(lanes, "example");
  assert.equal(run("example").trim(), worktree);
  assert.equal(
    execFileSync("git", ["branch", "--show-current"], { cwd: worktree, encoding: "utf8" }).trim(),
    "lane/example",
  );
  assert.equal(readFileSync(installs, "utf8"), `${worktree}:ci --prefer-offline\n`);
  assert.equal(
    realpathSync(join(worktree, "games", "local-fixture")),
    join(repo, "games", "local-fixture"),
  );
  assert.throws(() => run("example"), /branch already exists/);
  assert.throws(() => run("../escape"), /Invalid lane name/);
});

test("new-lane.sh copies a matching primary node_modules install", () => {
  const dependency = (version: string) => ({
    version,
    resolved: "https://example.invalid/left-pad.tgz",
    integrity: "sha512-left-pad",
  });
  const packageLock = (version: string) =>
    `${JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "root", version: "0.0.0" },
        "node_modules/left-pad": dependency(version),
      },
    })}\n`;
  mkdirSync(join(repo, "app"));
  writeFileSync(join(repo, "package.json"), '{"name":"root","private":true}\n');
  writeFileSync(join(repo, "app", "package.json"), '{"name":"app","private":true}\n');
  writeFileSync(join(repo, "package-lock.json"), packageLock("1.0.0"));
  git("add", "package.json", "app/package.json", "package-lock.json");
  git(
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-q",
    "-m",
    "Add packages",
  );
  // The primary checkout may be on another branch: its version and scripts do not matter.
  writeFileSync(
    join(repo, "package.json"),
    '{"name":"root","private":true,"version":"9.0.0","scripts":{"new":"node -v"}}\n',
  );
  mkdirSync(join(repo, "node_modules", "left-pad"), { recursive: true });
  writeFileSync(join(repo, "node_modules", "left-pad", "index.js"), "fast\n");
  writeFileSync(
    join(repo, "node_modules", ".package-lock.json"),
    `${JSON.stringify({
      lockfileVersion: 3,
      packages: { "node_modules/left-pad": dependency("1.0.0") },
    })}\n`,
  );
  const cache = join("node_modules", ".cache", "eslint.json");
  mkdirSync(join(repo, "node_modules", ".cache"));
  writeFileSync(join(repo, cache), JSON.stringify([join(repo, "src", "a.ts"), "clean"]));
  // The dev server keeps its own cache here; it is no package.
  mkdirSync(join(repo, "app", "node_modules", ".vite"), { recursive: true });
  const installs = join(sandbox, "installs.txt");
  rmSync(installs, { force: true });
  fakeNpm();
  const run = (...args: string[]) =>
    execFileSync(join(scripts, "new-lane.sh"), args, {
      cwd: repo,
      encoding: "utf8",
      env: env({ INSTALL_LOG: installs }),
    });
  const copied = join(lanes, "copied");
  assert.equal(run("copied").trim(), copied);
  assert.equal(
    readFileSync(join(copied, "node_modules", "left-pad", "index.js"), "utf8"),
    "fast\n",
  );
  assert.equal(readFileSync(installs, "utf8"), `${repo}:ls --all --silent\n`);
  // A lane starts with the lint results of the files it has in common with the primary checkout.
  assert.deepEqual(JSON.parse(readFileSync(join(copied, cache), "utf8")), [
    join(copied, "src", "a.ts"),
    "clean",
  ]);

  mkdirSync(join(repo, "node_modules", "extraneous"));
  writeFileSync(
    join(repo, "node_modules", "extraneous", "package.json"),
    '{"name":"extraneous"}\n',
  );
  const extraneous = join(lanes, "extraneous");
  assert.equal(run("extraneous").trim(), extraneous);
  assert.equal(
    readFileSync(installs, "utf8"),
    `${repo}:ls --all --silent\n${extraneous}:ci --prefer-offline\n`,
  );
  assert.equal(existsSync(join(extraneous, "node_modules", "left-pad", "index.js")), false);
  rmSync(join(repo, "node_modules", "extraneous"), { recursive: true, force: true });

  writeFileSync(join(repo, "package-lock.json"), packageLock("1.0.1"));
  const mismatched = join(lanes, "mismatched");
  assert.equal(run("mismatched").trim(), mismatched);
  assert.equal(
    readFileSync(installs, "utf8"),
    `${repo}:ls --all --silent\n${extraneous}:ci --prefer-offline\n${mismatched}:ci --prefer-offline\n`,
  );
  assert.equal(existsSync(join(mismatched, "node_modules", "left-pad", "index.js")), false);

  // Restore matching lockfile, then add workspace-local app/node_modules: copy
  // shortcut must decline and fall back to npm ci rather than omitting app deps.
  writeFileSync(join(repo, "package-lock.json"), packageLock("1.0.0"));
  mkdirSync(join(repo, "app", "node_modules", "left-pad"), { recursive: true });
  writeFileSync(join(repo, "app", "node_modules", "left-pad", "index.js"), "v2\n");
  const workspaceLocal = join(lanes, "workspace-local");
  assert.equal(run("workspace-local").trim(), workspaceLocal);
  assert.equal(
    readFileSync(installs, "utf8"),
    `${repo}:ls --all --silent\n${extraneous}:ci --prefer-offline\n${mismatched}:ci --prefer-offline\n${workspaceLocal}:ci --prefer-offline\n`,
  );
  assert.equal(existsSync(join(workspaceLocal, "node_modules", "left-pad", "index.js")), false);
  rmSync(join(repo, "app", "node_modules"), { recursive: true, force: true });
});

test("the lane guide and CLAUDE.md describe presets, with no free-form agent command", () => {
  const docs = readFileSync(join(root, "docs", "agent-lanes.md"), "utf8");
  const claude = readFileSync(join(root, "CLAUDE.md"), "utf8");
  for (const text of [docs, claude]) assert.doesNotMatch(text, /AGI_AGENT_CMD/);
  for (const heading of ["Model roster", "Escalation ladder", "Standard brief", "Every lane"]) {
    assert.match(docs, new RegExp(`^#+ ${heading}`, "m"), heading);
  }
  for (const preset of [
    "sol-high",
    "astra-high",
    "carbon-high",
    "neon-high",
    "helium-high",
    "swe21-high",
    "kimi-high",
  ]) {
    assert.ok(docs.includes(`\`${preset}\``), preset);
  }
  assert.match(docs, /pgrep -fl devin/);
});

test("simultaneous launches of one lane name admit exactly one agent", async () => {
  // Pause both old runners after their live/log checks. With atomic admission
  // only the winner reaches this bounded barrier.
  const barrier = join(sandbox, "barrier");
  mkdirSync(barrier);
  const systemGrep = execFileSync("which", ["grep"], { encoding: "utf8" }).trim();
  const grep = join(bin, "grep");
  writeFileSync(
    grep,
    `#!/bin/sh
  touch "${barrier}/$$"
  n=0
  while [ "$(ls "${barrier}" | wc -l)" -lt 2 ] && [ "$n" -lt 20 ]; do sleep 0.05; n=$((n+1)); done
  exec "${systemGrep}" "$@"
`,
  );
  chmodSync(grep, 0o755);
  const launch = (rerun: boolean) =>
    new Promise<number | null>((resolve, reject) => {
      const child = spawn(
        "sh",
        [
          join(scripts, "run-lane.sh"),
          "--wait",
          ...(rerun ? ["--rerun"] : []),
          "race",
          "sol-high",
          brief(),
          repo,
        ],
        {
          cwd: repo,
          env: env(),
          stdio: "ignore",
          timeout: DEADLINES.childProcess,
        },
      );
      child.on("error", reject);
      child.on("exit", resolve);
    });
  try {
    const lock = join(notes(), "pids", "race.launch");
    for (const rerun of [false, true]) {
      for (const file of readdirSync(barrier)) rmSync(join(barrier, file));
      assert.deepEqual((await Promise.all([launch(rerun), launch(rerun)])).sort(), [0, 1]);
      assert.equal(
        readFileSync(join(notes(), "reports", "race.log"), "utf8"),
        "agent output\n\nexit 0\n",
      );
      assert.equal(existsSync(lock), false, "startup releases its claim after publishing metadata");
    }
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), "2147483647\n");
    const stale = runLane(["--rerun", "race", "sol-high", brief(), repo]);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /Stale lane launch claim/);
  } finally {
    rmSync(grep);
  }
});

test("the quota overview shows what each provider has used, and says when it cannot tell", () => {
  const later = Date.now() / 1000 + 86_400;
  const home = mkdtempSync(join(tmpdir(), "agi-quota-"));
  try {
    assert.match(claudeQuota(home).map(quotaLine).join(), /Claude .*no reading/);
    assert.match(codexQuota(home).map(quotaLine).join(), /Codex .*no reading yet/);
    assert.match(agyQuota("Not logged in").map(quotaLine).join(), /agy .*no reading/);

    mkdirSync(join(home, ".claude/quota"), { recursive: true });
    writeFileSync(
      join(home, ".claude/quota/claude.json"),
      JSON.stringify({
        readAt: "2030-01-01",
        seven_day: { used_percentage: 87, resets_at: later },
      }),
    );
    assert.match(claudeQuota(home).map(quotaLine).join(), /^Claude +week +87% used/);

    const day = join(home, ".codex/sessions/2030/01/01");
    mkdirSync(day, { recursive: true });
    const limits = (used_percent: number, resets_at = later) =>
      JSON.stringify({
        timestamp: "2030-01-01T09:00:00Z",
        payload: {
          rate_limits: {
            primary: { used_percent, window_minutes: 10080, resets_at },
            secondary: null,
            credits: { has_credits: true },
          },
        },
      });
    writeFileSync(
      join(day, "rollout-a.jsonl"),
      `${limits(40)}\n${limits(100)}\n{"last":"reply"}\n`,
    );
    // A session that just started has no limits yet; the one before it still answers.
    writeFileSync(join(day, "rollout-b.jsonl"), '{"type":"session"}\n');
    const codex = codexQuota(home).map(quotaLine);
    assert.equal(codex.length, 1);
    assert.match(codex[0]!, /week +100% used .*last session.*spends paid credits/);

    // A week that is over by now says so; its old figure would hold back lanes for nothing.
    writeFileSync(join(day, "rollout-c.jsonl"), `${limits(100, 9)}\n`);
    const over = codexQuota(home).map(quotaLine).join();
    assert.match(over, /renewed since the reading/);
    assert.doesNotMatch(over, /100% used/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  const agy = agyQuota(
    "Gemini Models\tWeekly Limit Remaining\t88%\t2030-01-01T09:00:00Z\nGemini Models\tFive Hour Limit Remaining\t97.5%\t",
  );
  assert.deepEqual(
    agy.map(({ window, used }) => [window, used]),
    [
      ["week", 12],
      ["5 hours", 2.5],
    ],
  );
});

test("the quota overview takes Codex's own answer, also when a week was renewed early", async () => {
  const home = mkdtempSync(join(tmpdir(), "agi-quota-live-"));
  const program = (name: string, answer: string) => {
    const file = join(home, name);
    writeFileSync(
      file,
      `#!${process.execPath}\nconst say = (m) => console.log(JSON.stringify(m));\nrequire("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {\n  const { id, method } = JSON.parse(line);\n  if (method === "initialize") say({ id, result: {} });\n  if (method === "account/rateLimits/read") ${answer};\n});\n`,
      { mode: 0o755 },
    );
    return file;
  };
  try {
    const answer = {
      rateLimits: {
        primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: Date.now() / 1000 + 9_000 },
        secondary: null,
        credits: { hasCredits: true },
      },
    };
    const live = await askCodex(program("codex", `say({ id, result: ${JSON.stringify(answer)} })`));
    const lines = codexQuota(home, live).map(quotaLine);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /week +0% used/);
    assert.doesNotMatch(lines[0]!, /last session/);

    // Without an answer the overview falls back on the last session.
    assert.equal(await askCodex(program("refuses", "say({ id, error: { message: 'no' } })")), null);
    assert.equal(await askCodex(program("leaves", "process.exit(0)")), null);
    assert.equal(await askCodex(join(home, "missing")), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
