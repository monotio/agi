/**
 * The picture judge asks another company's model one question at a time, counts only a clear yes,
 * and never goes on past its cap. The replies are made up; the real provider clients read them, and
 * nothing leaves the computer.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { buildZip } from "../../app/src/archive/zip.ts";
import { createStarterProject } from "../../src/authoring/starterProject.ts";
import { providerSse } from "../../test/provider-stream.ts";
import { main } from "../picture-judge.ts";

interface Result {
  spentUsd: number;
  replies: number;
  scores: { name: string; answers: number; score: number }[];
  questions: { name: string; id: string; judge: string; text?: string; answers: unknown[] }[];
}
interface Asked {
  model: string;
  body: string;
}

const FAILS = new Response('{"error":{"message":"no"}}', { status: 400 });

/** Judge `paths` with made-up replies; `answer` gives the nth reply's text, or a failure. */
async function judge(
  t: TestContext,
  dir: string,
  args: readonly string[],
  answer: (n: number, asked: Asked) => string | Response,
) {
  const keys = { OPENAI_API_KEY: "sk-test-placeholder", ANTHROPIC_API_KEY: "sk-ant-placeholder" };
  const saved = { ...process.env };
  Object.assign(process.env, keys);
  t.after(() => {
    for (const key of Object.keys(keys)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  const file = join(dir, "out", "judge.json");
  const result = () => JSON.parse(readFileSync(file, "utf8")) as Result;
  const asked: Asked[] = [];
  /** How many replies the file held when each request went out. */
  const kept: number[] = [];
  t.mock.method(console, "table", () => {});
  t.mock.method(console, "log", () => {});
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const body = String(init.body);
    const { model } = JSON.parse(body) as { model: string };
    asked.push({ model, body });
    kept.push(existsSync(file) ? result().replies : 0);
    const text = answer(asked.length, asked.at(-1)!);
    if (text instanceof Response) return text.clone();
    const n = asked.length;
    // 10,000 tokens out: $0.10 at the price of both judges.
    const reply = model.startsWith("claude")
      ? providerSse("anthropic", {
          id: `m${n}`,
          type: "message",
          role: "assistant",
          model,
          content: [{ type: "text", text }],
          usage: { input_tokens: 0, output_tokens: 10_000 },
        })
      : providerSse("openai", {
          id: `r${n}`,
          model,
          output: [
            {
              type: "message",
              id: `o${n}`,
              role: "assistant",
              status: "completed",
              phase: text === "" ? "commentary" : "final_answer",
              content: [{ type: "output_text", text: text || "Looking.", annotations: [] }],
            },
          ],
          usage: { input_tokens: 0, output_tokens: 10_000, total_tokens: 10_000 },
        });
    return new Response(reply, { headers: { "content-type": "text/event-stream" } });
  });
  let error = "";
  await main([...args, "--out", join(dir, "out"), "--live"]).catch((caught: Error) => {
    error = caught.message;
  });
  return { asked, kept, error, result };
}

/** A folder with one picture made by each company. */
function twoPictures(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "agi-judge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "pictures"));
  // The smallest whole PNG: the clients send its bytes and nobody here looks at them.
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  for (const name of ["anthropic-a", "openai-b"])
    writeFileSync(join(dir, "pictures", `${name}.png`), png);
  return dir;
}

const verdict = (says: string) => JSON.stringify({ says: "It is so.", verdict: says });

test("the judge asks the other company's model one question at a time", async (t) => {
  const dir = twoPictures(t);
  const run = await judge(
    t,
    dir,
    [join(dir, "pictures"), "--max-usd", "10", "--answers", "2"],
    // The answers about Claude's picture are clear; the others are a guess or no answer at all.
    (n, { model }) =>
      model === "gpt-6.2-sol" ? verdict("yes") : n % 2 ? verdict("cannot tell") : "Nice picture!",
  );
  assert.equal(run.error, "");
  assert.equal(run.asked.length, 16, "four questions, two pictures, two answers");
  for (const { model, body } of run.asked) {
    assert.equal(body.match(/\? yes: /g)?.length, 1, "one question in a request");
    assert.match(body, /iVBORw0KGgo/, "the picture goes with it");
    assert.doesNotMatch(body, /"text":""/, "Claude refuses an empty text");
    assert.match(body, /"max_(output_)?tokens":4000\b/);
    assert.ok(["claude-sonnet-5-6", "gpt-6.2-sol"].includes(model));
  }
  const { questions, scores } = run.result();
  for (const { name, judge: by } of questions)
    assert.equal(by, name.startsWith("openai") ? "claude-sonnet-5-6" : "gpt-6.2-sol");
  assert.deepEqual(scores, [
    { name: "anthropic-a", answers: 8, score: 5 },
    { name: "openai-b", answers: 8, score: 1 },
  ]);
});

test("the judge stops at its cap with about as many answers for every picture", async (t) => {
  const dir = twoPictures(t);
  const args = [join(dir, "pictures"), "--max-usd", "1.15"];
  const run = await judge(t, dir, args, () => verdict("yes"));
  // Twelve replies of $0.10: the twelfth crosses the cap and is used, and no thirteenth is asked for.
  assert.equal(run.asked.length, 12);
  const { spentUsd, scores, replies } = run.result();
  assert.equal(spentUsd.toFixed(2), "1.20");
  assert.equal(replies, 12);
  assert.deepEqual(
    scores.map(({ answers }) => answers),
    [8, 4],
  );
  assert.deepEqual(run.kept, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], "written after every reply");
});

test("a reply that the client asks for by itself counts against the judge's cap", async (t) => {
  const dir = twoPictures(t);
  const args = [join(dir, "pictures"), "--max-usd", "0.35"];
  // GPT looks at the picture three times before its first answer.
  const run = await judge(t, dir, args, (n) => (n < 4 ? "" : verdict("yes")));
  assert.equal(run.asked.length, 4);
  assert.equal(run.result().spentUsd.toFixed(2), "0.40");
});

test("one failed reply leaves an answer less, and two in a row stop the judge", async (t) => {
  const dir = twoPictures(t);
  const args = [join(dir, "pictures"), "--max-usd", "10"];
  const run = await judge(t, dir, args, (n) => ([2, 4, 5].includes(n) ? FAILS : verdict("yes")));
  assert.equal(run.asked.length, 5);
  assert.notEqual(run.error, "");
  assert.deepEqual(run.result().scores[0], { name: "anthropic-a", answers: 2, score: 5 });
});

test("a finished game is drawn from its folder or its ZIP and judged by its own words", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agi-judge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = [...createStarterProject("starter").files()];
  mkdirSync(join(dir, "openai-folder"));
  for (const [name, bytes] of files) writeFileSync(join(dir, "openai-folder", name), bytes);
  const zip = buildZip(files.map(([name, data]) => ({ name, data })));
  writeFileSync(join(dir, "gemini-zip.zip"), zip);
  const games = [join(dir, "openai-folder"), join(dir, "gemini-zip.zip")];
  const run = await judge(t, dir, [...games, "--max-usd", "10", "--answers", "1"], () =>
    verdict("yes"),
  );
  assert.equal(run.error, "");
  assert.equal(run.asked.length, 10);
  assert.deepEqual(
    [...new Set(run.asked.map(({ model }) => model))],
    ["claude-sonnet-5-6", "gpt-6.2-sol"],
  );
  const { questions } = run.result();
  const places = questions.filter(({ id }) => id === "place");
  assert.deepEqual(
    places.map(({ name }) => name),
    ["openai-folder-room-1", "gemini-zip-room-1"],
  );
  for (const { text } of places) assert.match(text!, /sunny clearing/);
  assert.equal(run.asked.filter(({ body }) => body.includes("sunny clearing")).length, 2);
  const drawn = places.map(({ name }) => readFileSync(join(dir, "out", `${name}.png`)));
  assert.equal(drawn[0]!.readUInt32BE(16), 320, "as wide as the game shows it");
  assert.deepEqual(drawn[0], drawn[1]);
});

test("the judge does not guess who made a game, and never writes over an earlier run", async (t) => {
  const dir = twoPictures(t);
  writeFileSync(join(dir, "pictures", "tutorial.png"), "");
  const args = [join(dir, "pictures"), "--max-usd", "1"];
  const unknown = await judge(t, dir, args, () => verdict("yes"));
  assert.match(unknown.error, /--made-by must say who made tutorial/);
  mkdirSync(join(dir, "out"), { recursive: true });
  writeFileSync(join(dir, "out", "judge.json"), "{}");
  await assert.rejects(main([...args, "--out", join(dir, "out"), "--live"]), /is an earlier run/);
  assert.equal(unknown.asked.length, 0);
});
