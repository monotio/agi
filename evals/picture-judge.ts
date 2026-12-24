/**
 * Five questions about the picture of every room, answered by a model of another company than the
 * one that made the game. It reports only: a person's eye decides whether it is right.
 *
 *   npm run eval:judge -- <game-folder|game.zip|picture-folder>... --out <dir> --live --max-usd 1
 *
 * --dry-run draws the pictures and says who would judge them, free. The company that made a game is
 * read from its folder or file name (openai-…, anthropic-…, gemini-…); --made-by says it for the
 * others, as in `--made-by person`. A picture folder has no game to describe the place, so it gets
 * four questions.
 * Every question gets its first answer before any gets a second, up to --answers (3): a cap that
 * runs out leaves all pictures with about as many. `judge.json` is written after every reply.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readGameZip } from "../app/src/archive/gameZip.ts";
import { drawRooms, findGames, readGame } from "./game-quality.ts";
import { measuredCommit } from "./lib/agent-snapshot.ts";
import { explore } from "./lib/game-walk.ts";
import { assertLiveRun, LiveRunRefused } from "./lib/live-guard.ts";
import { createProvider } from "./picture-fidelity.ts";

const SYSTEM = `You look at one picture from a 16-colour adventure game of the 1980s, as its player sees it, and answer one question about it. Judge only what the picture shows. Answer with JSON alone: {"says": "<one short sentence>", "verdict": "yes" | "no" | "cannot tell"}. Say "cannot tell" when you would have to guess.`;
const QUESTIONS: Record<string, string> = {
  hero: "Where is the hero, the person the player moves? yes: one figure is clearly the hero and stands out from what is behind it.",
  exits: "Where can the player leave? yes: the picture shows a way out, such as a door or a path.",
  things: "What can the player touch, take or use here? yes: the picture shows at least one thing.",
  drawing:
    "Is everything drawn where it belongs? yes: nothing floats, and nothing covers or cuts another thing wrongly.",
  place: "Does the picture show the place that the game describes in these words? yes: it does.",
};
const JUDGES = { anthropic: "claude-sonnet-5-6", openai: "gpt-6.2-sol" };

interface Picture {
  name: string;
  png: Uint8Array;
  /** What the game says about the place. */
  text?: string;
}

async function readPictures(path: string): Promise<Picture[]> {
  if (!statSync(path).isDirectory()) {
    const { files } = await readGameZip(new Uint8Array(readFileSync(path)));
    return drawRooms(basename(path, ".zip"), explore(new Map(Object.entries(files))));
  }
  const games = findGames(path);
  if (games.length)
    return games.flatMap((dir) => drawRooms(basename(dir, ".resources"), explore(readGame(dir))));
  const files = readdirSync(path).filter((file) => file.endsWith(".png"));
  return files.map((file) => ({ name: file.slice(0, -4), png: readFileSync(join(path, file)) }));
}

function readAnswer(reply: string): { says: string; verdict: string } {
  try {
    const { says, verdict } = JSON.parse(/\{[\s\S]*\}/.exec(reply)![0]);
    if (["yes", "no", "cannot tell"].includes(verdict)) return { says: String(says), verdict };
  } catch {
    // Not the JSON that was asked for: kept as it came, and no pass.
  }
  return { says: reply, verdict: "unreadable" };
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  const [string, boolean] = [{ type: "string" }, { type: "boolean" }] as const;
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      out: string,
      "max-usd": string,
      "made-by": string,
      answers: string,
      live: boolean,
      "dry-run": boolean,
    },
  });
  const out = values.out;
  if (!out || !positionals.length) throw new Error("Give a game or a picture folder, and --out.");
  const file = join(out, "judge.json");
  if (existsSync(file)) throw new LiveRunRefused(`Refusing to start: ${file} is an earlier run.`);
  const pictures = (await Promise.all(positionals.map(readPictures))).flat();
  const asked = pictures.flatMap(({ name, png, text }) => {
    const madeBy = /^(anthropic|openai|gemini)-/.exec(name)?.[1] ?? values["made-by"];
    if (!madeBy)
      throw new LiveRunRefused(`Refusing to start: --made-by must say who made ${name}.`);
    const judge: keyof typeof JUDGES = madeBy === "openai" ? "anthropic" : "openai";
    const ids = Object.keys(QUESTIONS).filter((id) => id !== "place" || text);
    const answers = () => [] as ReturnType<typeof readAnswer>[];
    return ids.map((id) => ({ name, png, madeBy, judge, id, text, answers: answers() }));
  });
  const rounds = Number(values.answers ?? 3);
  const plan = `${asked.length} questions about ${pictures.length} pictures, ${rounds} answers each`;
  mkdirSync(out, { recursive: true });
  for (const { name, png } of pictures) writeFileSync(join(out, `${name}.png`), png);
  if (values["dry-run"]) {
    for (const { name, judge, id } of asked) console.log(`${name} | ${id} | ${JUDGES[judge]}`);
    return console.log(`${plan}. Nothing was sent.`);
  }
  const budgetUsd = Number(values["max-usd"]);
  assertLiveRun({ live: !!values.live, budgetUsd, plan, offline: "--dry-run", cap: "--max-usd" });

  const provider = (name: keyof typeof JUDGES) =>
    Object.assign(createProvider(name, JUDGES[name], JUDGES[name], "low"), { longestReply: 4000 });
  const judges = { anthropic: provider("anthropic"), openai: provider("openai") };
  const spent = () => judges.anthropic.spentUsd + judges.openai.spentUsd;
  const commit = measuredCommit();
  let [replies, failures] = [0, 0];
  const save = () => {
    const scores = pictures.map(({ name }) => {
      const given = asked.filter((one) => one.name === name).flatMap(({ answers }) => answers);
      const passed = given.filter(({ verdict }) => verdict === "yes").length;
      // From 1 to 5, as a person rates.
      return { name, answers: given.length, score: 1 + (4 * passed) / Math.max(1, given.length) };
    });
    const questions = asked.map(({ png: _png, ...one }) => ({ ...one, judge: JUDGES[one.judge] }));
    const spentUsd = spent();
    writeFileSync(file, JSON.stringify({ commit, spentUsd, replies, scores, questions }, null, 1));
    return scores;
  };
  for (const one of Array.from({ length: rounds }, () => asked).flat()) {
    if (spent() >= budgetUsd) break;
    const text = QUESTIONS[one.id]! + (one.id === "place" ? `\n\n${one.text}` : "");
    // The words before a picture are its caption, and Claude refuses an empty one.
    const parts = [
      { type: "text", text: "The picture:" } as const,
      { type: "image", png: one.png } as const,
      { type: "text", text } as const,
    ];
    const judge = judges[one.judge];
    try {
      one.answers.push(readAnswer(await judge.complete(SYSTEM, parts, judge.model)));
      failures = 0;
    } catch (error) {
      // One reply may fail and leave an answer less. Two in a row will not pass by themselves.
      if (++failures === 2) throw error;
    } finally {
      replies++;
      save();
    }
  }
  console.table(save());
  console.log(`${replies} of ${rounds * asked.length} replies, $${spent().toFixed(4)} spent.`);
}

const entry = process.argv[1];
if (entry && realpathSync(entry) === fileURLToPath(import.meta.url))
  main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
