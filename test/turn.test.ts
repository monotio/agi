import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { costOf, nextTurns } from "../scripts/turn.mjs";
import { DEADLINES } from "./deadlines.ts";

const NOW = 100 * 60_000;
const minutesAgo = (minutes: number) => NOW - minutes * 60_000;
/** The cores of two computers. */
const large = 16;
const small = 4;

type Ticket = Parameters<typeof nextTurns>[0][number];

const ticket = (id: string, kind: Ticket["kind"], rest: Partial<Ticket> = {}): Ticket => ({
  id,
  kind,
  most: 1,
  cores: 1,
  minutes: 10,
  queued: minutesAgo(1),
  ...rest,
});
/** A command that started a minute ago and has nine minutes left. */
const running = (id: string, kind: Ticket["kind"], workers: number, rest: Partial<Ticket> = {}) =>
  ticket(id, kind, { started: minutesAgo(1), most: workers, workers, ...rest });

test("a short check starts beside long suites, which wait for each other", () => {
  const waiting = [
    ticket("suite", "long", { queued: minutesAgo(5) }),
    ticket("lint", "short", { queued: minutesAgo(0) }),
  ];
  assert.deepEqual(nextTurns([running("a", "long", 3), ...waiting], small, NOW), { lint: 1 });
  // A command that insists on its number of workers takes no more than the others' share.
  assert.deepEqual(nextTurns([running("a", "long", 9), ...waiting], small, NOW), { lint: 1 });
});

test("release work starts at once, and lanes keep a quarter of the cores", () => {
  const lanes = [running("a", "long", 3), running("b", "short", 1)];
  const gate = ticket("gate", "release", { most: 16, queued: minutesAgo(0) });
  const waiting = [
    ticket("suite", "long", { most: 4, queued: minutesAgo(5) }),
    ticket("lint", "short", { queued: minutesAgo(3) }),
    ticket("types", "short", { queued: minutesAgo(2) }),
  ];
  assert.deepEqual(nextTurns([...lanes, gate, ...waiting], large, NOW), { gate: 12 });
  assert.deepEqual(nextTurns([running("gate", "release", 12), ...waiting], large, NOW), {
    suite: 3,
    lint: 1,
  });
  // Somebody who works alone has all of them, also beside a command that is long overdue.
  assert.deepEqual(nextTurns([gate], large, NOW), { gate: 16 });
  const late = running("late", "long", 4, { minutes: 0.5 });
  assert.deepEqual(nextTurns([gate, late], large, NOW), { gate: 16 });
});

test("who came first goes first, and a short check passes only on the core that suites never get", () => {
  const suite = ticket("suite", "long", { queued: minutesAgo(3) });
  const lint = ticket("lint", "short", { queued: minutesAgo(2) });
  const full = [running("a", "long", 2), running("b", "short", 1)];
  assert.deepEqual(nextTurns([...full, lint, suite], small, NOW), { suite: 1 });
  assert.deepEqual(nextTurns([running("a", "long", 3), lint, suite], small, NOW), { lint: 1 });
});

test("a command that runs alone waits for what runs, and nothing joins it", () => {
  const perf = ticket("perf", "alone", { queued: minutesAgo(5) });
  const others = [
    ticket("suite", "long", { queued: minutesAgo(4) }),
    ticket("lint", "short", { queued: minutesAgo(3) }),
  ];
  const last = running("last", "long", 1);
  // Room for all of them, but each would keep it waiting.
  assert.deepEqual(nextTurns([last, perf, ...others], large, NOW), {});
  assert.deepEqual(nextTurns([perf, ...others], large, NOW), { perf: 1 });
  const alone = running("perf", "alone", 1);
  const gate = ticket("gate", "release", { most: 16 });
  assert.deepEqual(nextTurns([alone, gate, ...others], large, NOW), {});
  // Who came before it goes before it.
  const early = ticket("early", "long", { minutes: 5, queued: minutesAgo(6) });
  assert.deepEqual(nextTurns([perf, early, ...others], large, NOW), { early: 1 });
});

test("others pass whoever waits only when they end before it could start", () => {
  const nineLeft = running("last", "long", 3);
  const inTime = ticket("in time", "short", { minutes: 9, queued: minutesAgo(1) });
  const tooLong = ticket("too long", "short", { minutes: 9.1, queued: minutesAgo(2) });
  const perf = ticket("perf", "alone", { queued: minutesAgo(3) });
  const twoLeft = running("next to last", "long", 1, { minutes: 3 });
  assert.deepEqual(nextTurns([twoLeft, nineLeft, perf, tooLong, inTime], large, NOW), {
    "in time": 1,
  });
  const wide = ticket("wide", "long", { most: 14, fixed: true, queued: minutesAgo(3) });
  const long = { ...inTime, kind: "long" as const };
  assert.deepEqual(nextTurns([nineLeft, wide, long], large, NOW), { "in time": 1 });
  assert.deepEqual(nextTurns([nineLeft, wide, { ...long, minutes: 9.1 }], large, NOW), {});
});

test("a command that takes longer than it said runs on, and keeps nobody waiting", () => {
  const thinking = running("browser", "long", 3, { started: minutesAgo(70), minutes: 15 });
  const perf = ticket("perf", "alone", { queued: minutesAgo(5) });
  assert.deepEqual(nextTurns([thinking, perf], small, NOW), { perf: 1 });
  assert.deepEqual(nextTurns([thinking, ticket("suite", "long", { most: 4 })], small, NOW), {
    suite: 3,
  });
});

test("a command's cost follows from its script or program, whatever its arguments are called", () => {
  const cost = (command: string) => costOf(command.split(" "));
  const suite = cost("npm test");
  for (const command of [
    "node --import ./test/no-network.ts --test test/gate.test.ts test/format.test.ts",
    "npm run test:changed -- lane/gate",
    "npm run --silent test:changed -- fix/perf",
  ])
    assert.deepEqual(cost(command), suite, command);
  const short = cost("npm run typecheck:app");
  assert.equal(short.kind, "short");
  assert.deepEqual(cost("npx eslint scripts/gate.mjs"), short);
  assert.deepEqual(cost("./node_modules/.bin/prettier --check app/e2e"), short);
  assert.deepEqual(cost("npm run check"), cost("node scripts/gate.mjs"));
  assert.notDeepEqual(cost("npm run check"), cost("npm run check:dependencies"));
  assert.equal(cost("npm --prefix app run e2e:perf").kind, "alone");
  const browser = cost("npx playwright test");
  assert.deepEqual(cost("npm --prefix app run e2e -- e2e/lint.spec.ts"), browser);
});

test("together the commands use as many cores as the computer has", () => {
  const checks = Array.from({ length: 20 }, (_, index) => ticket(`check ${index}`, "short"));
  assert.equal(Object.keys(nextTurns(checks, large, NOW)).length, 16);
  assert.equal(Object.keys(nextTurns([running("a", "long", 10), ...checks], large, NOW)).length, 6);
});

test("a suite takes the workers there is room for, and a chosen number is kept", () => {
  assert.deepEqual(nextTurns([ticket("suite", "long", { most: 8 })], small, NOW), { suite: 3 });
  assert.deepEqual(nextTurns([ticket("suite", "long", { most: 8 })], large, NOW), { suite: 8 });
  assert.deepEqual(
    nextTurns(
      [ticket("browser", "long", { most: 2, cores: 2 }), ticket("lint", "short")],
      small,
      NOW,
    ),
    { browser: 1, lint: 1 },
  );
  assert.deepEqual(
    nextTurns([{ ...ticket("six", "long", { most: 6 }), fixed: true }], small, NOW),
    {
      six: 6,
    },
  );
});

test("a suite waits for half of its workers, and others leave it the cores it waits for", () => {
  const waiting = [
    ticket("suite", "long", { most: 4, queued: minutesAgo(30) }),
    ticket("small", "long", { queued: minutesAgo(20) }),
    ticket("lint", "short", { queued: minutesAgo(3) }),
    ticket("types", "short", { queued: minutesAgo(2) }),
  ];
  assert.deepEqual(nextTurns([running("a", "long", 2), ...waiting], small, NOW), { lint: 1 });
  assert.deepEqual(nextTurns([running("a", "long", 1), ...waiting], small, NOW), {
    suite: 2,
    lint: 1,
  });
});

/** What a command that runs alone says when others may have joined it. */
const COMPANY = /^Other commands may have run beside this one\. Do not trust its times\.$/m;

test("a unit suite gets its arguments as they were written", async () => {
  const folder = mkdtempSync(join(tmpdir(), "agi-turns-"));
  try {
    // The script prints what it gets, in the place of a suite.
    const scripts = { test: "node show.mjs --test files" };
    writeFileSync(join(folder, "package.json"), JSON.stringify({ scripts }));
    writeFileSync(join(folder, "show.mjs"), "console.log(JSON.stringify(process.argv.slice(2)));");
    const { CI: _ci, AGI_TURN: _turn, AGI_WORKERS: _workers, ...env } = process.env;
    const pattern = ["--test-name-pattern", "the door | it's a $KEY", "run", ""];
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("../scripts/turn.mjs", import.meta.url)),
        ...["npm", "run", "--silent", "test", "--", ...pattern],
      ],
      {
        cwd: folder,
        env: { ...env, AGI_TURNS_DIR: join(folder, "turns") },
        timeout: DEADLINES.childProcess,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    let printed = "";
    child.stdout.on("data", (data) => (printed += data));
    assert.equal(await new Promise((resolve) => child.once("close", resolve)), 0);
    const [, limit, files, ...rest] = JSON.parse(printed) as string[];
    assert.match(limit!, /^--test-concurrency=\d$/);
    assert.deepEqual([files, ...rest], ["files", ...pattern]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a killed command leaves the queue, and the next one runs", async () => {
  const folder = mkdtempSync(join(tmpdir(), "agi-turns-"));
  const { CI: _ci, AGI_TURN: _turn, AGI_WORKERS: _workers, ...env } = process.env;
  let turns = folder;
  const started: ReturnType<typeof spawn>[] = [];
  const turn = (...words: string[]) => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../scripts/turn.mjs", import.meta.url)), ...words],
      { env: { ...env, AGI_TURNS_DIR: turns }, timeout: DEADLINES.childProcess },
    );
    started.push(child);
    let printed = "";
    child.stdout.on("data", (data) => (printed += data));
    child.stderr.on("data", (data) => (printed += data));
    const ended = new Promise<number | null>((resolve) => child.once("close", resolve));
    const says = async (text: string) => {
      const deadline = Date.now() + DEADLINES.poll;
      while (!printed.includes(text)) {
        assert.ok(Date.now() < deadline, `expected ${text} in:\n${printed}`);
        // wall-clock: reason: another process prints when its turn comes, and sends no event.
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    return { child, ended, says, printed: () => printed };
  };
  const node = (code: string) => ["node", "-e", code];
  try {
    // Late from its first moment, so that the list can say so.
    const first = turn(
      "--minutes=0.00001",
      ...node("console.log('up', process.pid); setInterval(() => {}, 1000)"),
    );
    await first.says("up ");
    // A laptop that slept: a command that runs keeps its ticket, one that waited has left.
    const long = new Date(Date.now() - 60 * 60_000);
    utimesSync(join(folder, readdirSync(folder)[0]!), long, long);
    const gone = { ...ticket("gone", "long"), pid: process.pid, where: "", command: "" };
    writeFileSync(join(folder, "gone.json"), JSON.stringify(gone));
    utimesSync(join(folder, "gone.json"), long, long);
    const list = turn();
    assert.equal(await list.ended, 0);
    assert.match(
      list.printed(),
      /^Running: 1\n.*expected: 0.00001 min.*setInterval.*\nWaiting: 0$/m,
    );
    const beside = turn("--alone", process.execPath, "scripts/turn.mjs");
    assert.equal(await beside.ended, 0);
    assert.match(beside.printed(), /^Started after.*\nStill running:.*setInterval/m);
    assert.match(beside.printed(), / alone, workers: 1 /);
    assert.doesNotMatch(beside.printed(), COMPANY);
    const slow = turn("--alone", "--minutes=0.001", ...node("setTimeout(() => {}, 200)"));
    assert.equal(await slow.ended, 0);
    assert.match(slow.printed(), COMPANY);
    // Not even its own clean-up runs, and the command it started goes too.
    first.child.kill("SIGKILL");
    process.kill(Number(/up (\d+)/.exec(first.printed())![1]), "SIGKILL");
    await first.ended;

    const inner = "console.log('workers', process.env.AGI_WORKERS); process.exit(3)";
    const second = turn("--release", process.execPath, "scripts/turn.mjs", ...node(inner));
    assert.equal(await second.ended, 3, "the command's own exit code");
    assert.match(second.printed(), /workers \d+/);
    assert.equal(second.printed().split("Started after").length, 2, "one turn for both");
    assert.deepEqual(readdirSync(folder), []);

    const clear = "fs.rmSync(process.env.AGI_TURNS_DIR, { recursive: true })";
    const cleared = turn("--alone", ...node(clear));
    assert.equal(await cleared.ended, 0);
    assert.match(cleared.printed(), COMPANY);

    // A folder that cannot be made holds up nobody, and takes no workers away.
    turns = join(process.execPath, "turns");
    const third = turn(...node("console.log(process.env.AGI_WORKERS); process.exit(4)"));
    assert.equal(await third.ended, 4);
    assert.match(
      third.printed(),
      /^No queue here, so the command starts at once: [^\n]+\nundefined\n$/,
    );

    const misspelled = turn("--alnoe", ...node("console.log('ran')"));
    assert.equal(await misspelled.ended, 2);
    assert.match(misspelled.printed(), /^Unknown option --alnoe\./);
  } finally {
    for (const child of started) child.kill();
    rmSync(folder, { recursive: true, force: true });
  }
});
