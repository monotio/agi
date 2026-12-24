/**
 * What a finished game offers a player, measured by the engine. Offline and free.
 *
 *   npm run eval:quality -- <game-folder>... [--out <dir>] [--ticks N]
 *
 * A folder may hold one game or many, such as a benchmark's `runs/`. Two scripted players
 * explore each game (lib/game-walk.ts): one types every sentence the rules accept, so what it
 * cannot reach nobody can; the other types only common words and words the game has shown.
 * --out keeps a picture of every room and `quality.json`, with the way to every find.
 * The numbers find faults. They do not say whether a game is fun.
 */
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { frameToPng } from "../src/agent/frames.ts";
import { BASE_TEMPLATE_DEATH_TRACKS } from "../src/agent/baseTemplate.ts";
import { scanStaticExits } from "../src/agent/roomMap.ts";
import { buildSound } from "../src/agent/soundBuilder.ts";
import { canonicalResourceName } from "../src/container/playableFiles.ts";
import { decodeLogicInsns } from "../src/logic/disassembler.ts";
import { priorityForY } from "../src/runtime/priority.ts";
import { walkableMask } from "../src/runtime/walkable.ts";
import { forEachPaintedPixel } from "../src/view/view.ts";
import { COMMON_WORDS, explore, type Player, type Scene } from "./lib/game-walk.ts";

export type GameFiles = ReadonlyMap<string, Uint8Array>;

const ARTICLE = /^(an?|the|your|his|her)$/;
const NAME_ENDS =
  /^(an?|the|your|his|her|and|or|of|in|on|at|to|by|with|from|for|is|are|was|has|that|which|who|as|but|into|under|over|behind|beside|near)$/;
/** Things a text names: up to three words after an article. */
function namesIn(text: string): string[][] {
  return text.split(/[^a-z' -]+/).flatMap((phrase) => {
    const words = phrase.match(/[a-z'-]+/g) ?? [];
    return words.flatMap((word, at) => {
      const name = ARTICLE.test(word) ? words.slice(at + 1, at + 4) : [];
      const end = name.findIndex((next) => NAME_ENDS.test(next));
      return name.length > 0 && end !== 0 ? [name.slice(0, end < 0 ? undefined : end)] : [];
    });
  });
}

/** How many things the room's text names, and which of them LOOK says nothing about. */
function namedThings(player: Player, scene: Scene) {
  player.goBack(scene);
  const known = new Set([...player.words.values()].flat());
  const text = `${scene.text}\n${player.say("look").reply}`.toLowerCase();
  const ask = (word: string) => {
    player.goBack(scene);
    try {
      return player.say(`look ${word}`).reply;
    } catch {
      return ""; // counted as a fault by the walk
    }
  };
  // What the game answers to nonsense is not an answer.
  const nothing = new Set([
    "",
    ...COMMON_WORDS.filter((w) => known.has(w))
      .slice(1, 9)
      .map(ask),
  ]);
  const things = new Map<string, boolean>();
  for (const name of namesIn(text))
    things.set(
      name.join(" "),
      name.some((word) => known.has(word) && !nothing.has(ask(word))),
    );
  return things;
}

/** The hero against the scenery, over every place in the room it can walk to from here. */
function heroInScene(player: Player, scene: Scene) {
  player.goBack(scene);
  const { engine } = player;
  const ego = engine.screenObjects[0]!;
  const view = engine.getView(ego.view);
  if (!ego.active || !view) return null;
  const mask = walkableMask({
    priority: engine.surface.priority,
    egoWidth: ego.width,
    egoHeight: ego.height,
    observeBlocks: ego.observeBlocks,
    waterGate: ego.waterGate,
    horizon: ego.observeHorizon ? engine.horizon : null,
  });
  const reach = [ego.y * 160 + ego.x];
  mask[reach[0]!] = 0;
  for (const at of reach)
    for (const next of [at % 160 ? at - 1 : -1, at % 160 < 159 ? at + 1 : -1, at - 160, at + 160])
      if (mask[next]) {
        mask[next] = 0;
        reach.push(next);
      }
  let [lost, covered] = [0, 0];
  const cels = view.loops.slice(0, 4).flatMap((loop) => loop.cels[0] ?? []);
  const places = reach.filter((at) => at % 4 === 0 && Math.floor(at / 160) % 3 === 0);
  for (const at of places) {
    const y = Math.floor(at / 160);
    let [opaque, painted, same] = [0, 0, 0];
    for (const cel of cels) {
      opaque += cel.pixels.reduce((n, color) => n + Number(color !== cel.transparentColor), 0);
      const priority = ego.fixedPriority ? ego.priority : priorityForY(y);
      forEachPaintedPixel(engine.surface, cel, at % 160, y, priority, (cell, color) => {
        painted++;
        if (engine.surface.visual[cell] === color) same++;
      });
    }
    if (same * 2 > painted) lost++;
    if (painted < opaque * 0.85) covered++;
  }
  return {
    /** Share of the places where most of the hero has the colour behind it. */
    lost: lost / Math.max(1, places.length),
    /** Share of the places where scenery covers part of the hero. */
    behind: covered / Math.max(1, places.length),
  };
}

export function measureGame(files: GameFiles, ticks?: number) {
  const limit = ticks === undefined ? {} : { ticks };
  const all = explore(files, limit);
  const guess = explore(files, { ...limit, guess: true });
  const walks = [all, guess];
  const { player } = all;
  const rooms = new Map([...guess.rooms, ...all.rooms]);
  const exits = [...new Set(walks.flatMap((walk) => [...walk.exits]))].map((exit) =>
    exit.split(">").map(Number),
  );
  const unmade = new Set(walks.flatMap((walk) => [...walk.unmade]));
  const end = all.end ?? guess.end;
  const leadsBack = (from: number, to: number) => {
    const seen = new Set([from]);
    for (const room of seen) for (const [a, b] of exits) if (a === room) seen.add(b!);
    return seen.has(to);
  };
  let [made, awarded] = [0, 0];
  const most = Math.max(0, ...[...rooms.values()].map((scene) => scene.most));
  for (let num = 1; num < 256; num++) {
    const logic = player.container.getResource("logic", num);
    if (!logic) continue;
    if (scanStaticExits(logic, undefined, num).roomEvidence) made++;
    for (const { name, args } of decodeLogicInsns(logic))
      if (name === "addn" && args![0] === 3) awarded += args![1]!;
  }
  const things: Record<string, boolean> = {};
  const heroes: Record<number, ReturnType<typeof heroInScene>> = {};
  for (const [room, scene] of rooms) {
    heroes[room] = heroInScene(player, scene);
    // The story is over there, so nobody looks around.
    if (room === end?.room) continue;
    for (const [name, answered] of namedThings(player, scene))
      things[`${room}: ${name}`] = answered;
  }
  const drawn = Object.values(heroes).filter((hero) => hero !== null);
  const sting = Buffer.from(buildSound(BASE_TEMPLATE_DEATH_TRACKS));
  const heard = new Set(walks.flatMap((walk) => [...walk.player.heard]));
  return {
    /** False when the allowance ran out before the player had tried everything. */
    complete: walks.every((walk) => walk.finished),
    end,
    points: Math.max(...walks.map((walk) => walk.points)),
    /** What the game counts to, or what its rules add up to when it does not say. */
    goal: unmade.size === 0 && most > 0 ? most : awarded,
    faults: [...new Set(walks.flatMap((walk) => [...walk.faults]))],
    made,
    reached: rooms.size,
    unmade: [...unmade],
    /** Crossings that no route undoes. The room where the game ends needs none. */
    oneWay: exits.filter(
      ([from, to]) => rooms.has(to!) && to !== end?.room && !leadsBack(to!, from!),
    ),
    stuck: all.stuck,
    guess: { end: guess.end !== null, points: guess.points, rooms: guess.rooms.size },
    things,
    heroes,
    lost: Math.max(0, ...drawn.map((hero) => hero.lost)),
    behind: drawn.filter((hero) => hero.behind > 0).length,
    /** Sounds the player heard, without the template's own death sound. */
    sounds: [...heard].filter((num) => !sting.equals(player.container.getResource("sound", num)!))
      .length,
    rooms,
    player,
  };
}

export type GameQuality = ReturnType<typeof measureGame>;

/** Each measure as a table cell; an asterisk marks what a person should look at. */
export function qualityRow(q: GameQuality): Record<string, string> {
  const mark = (text: string | number, fine: boolean) => `${text}${fine ? "" : " *"}`;
  const answers = Object.values(q.things);
  const answered = answers.filter(Boolean).length;
  // Rooms that are not built yet may hold the ending and the other points.
  const opening = q.unmade.length > 0;
  const { guess } = q;
  return {
    end: q.end ? "found" : opening ? "not built" : mark(q.complete ? "none" : "not found", false),
    points: mark(`${q.points}/${q.goal}`, opening || q.points >= q.goal),
    "by guessing": mark(
      `${guess.points}/${q.points} points, ${guess.rooms}/${q.reached} rooms${q.end && !guess.end ? ", no end" : ""}`,
      guess.points >= q.points && guess.rooms >= q.reached && (guess.end || !q.end),
    ),
    rooms: mark(`${q.reached}/${q.made}`, q.reached >= q.made),
    "one way": mark(q.oneWay.length, q.oneWay.length === 0),
    stuck: mark(q.stuck.length, q.stuck.length === 0),
    faults: mark(q.faults.length, q.faults.length === 0),
    "things answered": mark(`${answered}/${answers.length}`, answered * 3 >= answers.length),
    "hero lost": mark(`${Math.round(q.lost * 100)}%`, q.lost < 0.1),
    "walk behind": mark(`${q.behind}/${q.reached}`, q.behind > 0),
    sounds: mark(q.sounds, q.sounds > 0),
    searched: q.complete ? "all" : "part",
  };
}

/** The games in a folder: itself, or any folder inside it with a LOGDIR and words. */
function findGames(dir: string): string[] {
  const names = readdirSync(dir);
  if (names.some((name) => /^words\.tok$/i.test(name))) return [dir];
  return names
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isDirectory())
    .flatMap(findGames)
    .sort();
}

export function readGame(dir: string): GameFiles {
  const names = readdirSync(dir).filter((name) => statSync(join(dir, name)).isFile());
  return new Map(
    names.map((name) => [
      canonicalResourceName(name),
      new Uint8Array(readFileSync(join(dir, name))),
    ]),
  );
}

function main(): void {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: "string" }, ticks: { type: "string" } },
  });
  if (positionals.length === 0) {
    console.error("usage: npm run eval:quality -- <game-folder>... [--out <dir>] [--ticks N]");
    process.exit(2);
  }
  const report: Record<string, unknown> = {};
  for (const dir of positionals.flatMap((path) => findGames(resolve(path)))) {
    const name = basename(dir).replace(/\.resources$/, "");
    let quality: GameQuality;
    try {
      quality = measureGame(readGame(dir), values.ticks ? Number(values.ticks) : undefined);
    } catch (error) {
      console.log(`| ${name} | does not start: ${(error as Error).message} |`);
      continue;
    }
    const row = qualityRow(quality);
    if (Object.keys(report).length === 0)
      console.log(
        `| game | ${Object.keys(row).join(" | ")} |\n|${" --- |".repeat(Object.keys(row).length + 1)}`,
      );
    console.log(`| ${name} | ${Object.values(row).join(" | ")} |`);
    const { rooms, player, ...facts } = quality;
    report[name] = facts;
    if (!values.out) continue;
    mkdirSync(values.out, { recursive: true });
    for (const [room, scene] of rooms) {
      player.goBack(scene);
      const { engine } = player;
      const frame = { ...engine.getPresentation(), cycle: 0, picRow: engine.displayBase };
      writeFileSync(join(values.out, `${name}-room-${room}.png`), frameToPng(frame, "visual"));
    }
    writeFileSync(join(values.out, "quality.json"), JSON.stringify(report, null, 1));
  }
}

const entry = process.argv[1];
if (entry && realpathSync(entry) === fileURLToPath(import.meta.url)) main();
