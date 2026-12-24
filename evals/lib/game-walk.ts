/**
 * A scripted player for a finished game: walking keys and typed lines on the real engine. It can
 * go back to an earlier moment, so it finds out what a room allows without knowing the solution.
 * It goes where the rules look for the hero, and types every sentence the rules accept or only
 * those a person could guess.
 */
import { NavigationController } from "../../src/agent/navigationController.ts";
import type { Target } from "../../src/agent/navigationTarget.ts";
import { openContainer } from "../../src/container/container.ts";
import { inspectLogicResource } from "../../src/logic/disassembler.ts";
import { parseWordsTok } from "../../src/logic/words.ts";
import { Engine } from "../../src/runtime/engine.ts";
import { DIRECTION_KEYS } from "../../src/runtime/keys.ts";
import { DEFAULT_V2_PROFILE } from "../../src/runtime/profile.ts";

/** Words people try in any adventure game, whatever its texts say. */
const COMMON_WORDS =
  "look examine read take get drop open close push pull move use give show talk speak ask enter climb go walk swim eat drink wear light help yes no hello north south east west up down in out n s e w".split(
    " ",
  );
/** Sentences for the program and not for the story. */
const PROGRAM = /^(save|restore|restart|quit|load|resume|bye)\b/;
/** How a game says that it is over. */
const THE_END = /\bthe end\s*([.!]|$)|\byou('ve| have)? (won|win)\b|\bcongratulations\b/im;
const ENTER = 13;
const area = (x0: number, y0: number, x1: number, y1: number): Target => ({ x0, y0, x1, y1 });

export class Player {
  readonly container: ReturnType<typeof openContainer>;
  readonly engine: Engine;
  readonly words = new Map<number, string[]>();
  /** Sound numbers the game has started. */
  readonly heard = new Set<number>();
  /** Every word a message or caption has shown. */
  readonly shown = new Set<string>();
  /** Messages since the last action. */
  printed: string[] = [];
  /** The room the game asked for and does not have. */
  unmade: number | null = null;
  ticks = 0;
  private line: string | null = null;
  private keys: number[] = [];
  private seed = 1;

  constructor(files: ReadonlyMap<string, Uint8Array>) {
    this.container = openContainer(new Map(files));
    const entries = parseWordsTok(files.get("WORDS.TOK")!);
    for (const { word, id } of entries) this.words.set(id, [...(this.words.get(id) ?? []), word]);
    const show = (text: string) =>
      text
        .toLowerCase()
        .match(/[a-z']+/g)
        ?.forEach((word) => this.shown.add(word));
    this.engine = new Engine(
      this.container,
      {
        print: (text) => {
          this.printed.push(text);
          show(text);
        },
        displayAt: (_row, _col, text) => show(text),
        statusLine: () => {},
        takeInputLine: () => {
          const line = this.line;
          this.line = null;
          return line;
        },
        takeKeys: () => this.keys.splice(0),
        waitKey: () => ENTER,
        promptString: () => "Sam",
        promptNumber: () => 1,
        randomByte: () => (this.seed = (this.seed * 31821 + 1) & 0xffff) >> 8,
        playSound: (num) => this.heard.add(num),
        prepareRoom: (room) => {
          if (this.container.getResource("logic", room)) return true;
          this.unmade = room;
          return false;
        },
      },
      new Map(entries.map(({ word, id }) => [word, id])),
      { profile: DEFAULT_V2_PROFILE },
    );
  }

  tick(): void {
    this.ticks++;
    for (let beat = 0; beat < 3 * Math.max(1, this.engine.vars[10]!); beat++) {
      this.engine.advanceClock(1000 / this.engine.timing.soundHz);
      this.engine.soundTick();
    }
    this.engine.tick();
  }

  /**
   * Read every message away, and press Enter now and then while the game holds the controls. False
   * when it never gives them back: a death or an ending.
   */
  settle(calmTicks = 2, limit = 400): boolean {
    for (let i = 1, calm = 0; i <= limit; i++) {
      const { engine } = this;
      if (i % 20 === 0 && calm === 0) this.keys.push(ENTER);
      if (engine.modalKind === "menu") engine.modalKey(27);
      else if (engine.modalKind) engine.ackPrint();
      this.tick();
      const free = !engine.modalKind && engine.inputEnabled && engine.movementControlEnabled;
      calm = free ? calm + 1 : 0;
      if (calm >= calmTicks) return true;
    }
    return false;
  }

  /** Type a line and read the reply. */
  say(line: string): { free: boolean; reply: string } {
    this.printed = [];
    this.line = line;
    this.tick();
    return { free: this.settle(), reply: this.printed.join("\n") };
  }

  press(): boolean {
    this.printed = [];
    this.keys.push(ENTER);
    this.tick();
    return true;
  }

  /** Walk to a place in this room; false when no route leads there. */
  walk(target: Target): boolean {
    this.printed = [];
    const goal = { kind: "position", target, planned: true } as const;
    const budgets = { hostPolls: 400, logicCycles: 400, replans: 3 };
    const controller = new NavigationController(this.engine, goal, { budgets });
    for (;;) {
      const { key, outcome } = controller.next({ hostPolls: this.ticks, logicCycles: this.ticks });
      if (key !== null) this.keys.push(key);
      this.tick();
      if (outcome) return outcome.status === "reached";
    }
  }

  /** Keep walking one way, as a player does to leave through a border. */
  hold(direction: number): void {
    if (this.engine.vars[6] !== direction) this.keys.push(DIRECTION_KEYS[direction]!);
    for (let i = 0; i < 24 && !this.engine.modalKind; i++) this.tick();
  }

  /** Null in the middle of something that cannot be repeated from here. */
  remember() {
    const image = this.engine.recordingImage();
    return image && { image, replay: this.engine.captureReplayState(), seed: this.seed };
  }

  goBack({ image, replay, seed }: NonNullable<ReturnType<Player["remember"]>>): void {
    this.engine.restoreImage(image);
    this.engine.restoreReplayState(structuredClone(replay));
    this.seed = seed;
    this.unmade = null;
    this.line = null;
    this.keys = [];
  }

  carried(): number[] {
    const { inventory } = this.engine.readState();
    return inventory.filter(({ room }) => room === 255).map(({ num }) => num);
  }
}

/** The sentences the running rules accept in one room, and where they look for the hero. */
function roomRules(player: Player, room: number) {
  const sentences = new Map<string, readonly number[]>();
  const places: Target[] = [];
  const nearObjects = new Set<number>();
  let takesKey = false;
  const logics = new Set([0, room]);
  for (const num of logics) {
    const payload = player.container.getResource("logic", num);
    if (!payload) continue;
    const { predicates, instructions } = inspectLogicResource(payload);
    for (const { name, args } of predicates) {
      if (name === "said") sentences.set(args.join(), args);
      if (name === "have.key") takesKey = true;
      const [who, x0 = 0, y0 = 0, x1 = 0, y1 = 0] = args;
      if (/posn$|^obj\.in\.box$/.test(name) && who === 0 && x0 <= x1 && y0 <= y1)
        places.push(area(x0, y0, Math.min(x1, 159), Math.min(y1, 167)));
    }
    for (const { name, args = [] } of instructions) {
      if (name === "call") logics.add(args[0]!);
      if (name === "distance") for (const object of args.slice(0, 2)) nearObjects.add(object);
      // Coordinates a rule compares itself name no box, so try six parts of the room.
      if (name === "get.posn" && args[0] === 0 && num === room)
        for (const x of [0, 53, 106])
          for (const y of [84, 126]) places.push(area(x, y, x + 53, y + 41));
    }
  }
  for (const { num, x, y, width } of player.engine.readObjects())
    if (num > 0 && nearObjects.has(num))
      places.push(area(Math.max(0, x - 12), y - 6, Math.min(159, x + width + 4), y));
  return { sentences: [...sentences.values()], places, takesKey };
}

/** One way to type a rule's word list, or null when a player could not know one of its words. */
function typed(player: Player, ids: readonly number[], guessable: ReadonlySet<string> | null) {
  const line: string[] = [];
  for (const id of ids) {
    if (id === 9999) break; // the rest of the line is free
    const anyWord = [...player.words].find(([group]) => group > 1)![1];
    const group = id === 1 ? anyWord : (player.words.get(id) ?? []);
    const word = guessable && id !== 1 ? group.find((w) => guessable.has(w)) : group[0];
    if (word === undefined) return null;
    line.push(word);
  }
  const sentence = line.join(" ");
  return sentence === "" || PROGRAM.test(sentence) ? null : sentence;
}

export type Scene = NonNullable<ReturnType<Player["remember"]>> & {
  readonly room: number;
  readonly score: number;
  /** The points the game counts to. */
  readonly most: number;
  readonly items: readonly number[];
  /** The way here from the start, for a person to repeat. */
  readonly path: readonly string[];
};
/** The scene further into the game first. */
const ahead = (a: Scene, b: Scene) => b.score - a.score || b.items.length - a.items.length;

/**
 * Try everything from the start. A scene is followed only when it shows something new for its
 * score and belongings (a room, a flag, a variable), so the work grows with the game and not with
 * its combinations. With `guess` the player types only common words and words the game has shown
 * so far, and goes back to earlier scenes with each new word.
 */
export function explore(
  files: ReadonlyMap<string, Uint8Array>,
  { guess = false, ticks = 60_000 }: { guess?: boolean; ticks?: number } = {},
) {
  const player = new Player(files);
  const { engine } = player;
  if (guess) for (const word of COMMON_WORDS) player.shown.add(word);
  /** The first scene in each room. */
  const rooms = new Map<number, Scene>();
  /** "from>to" for every crossing, also into rooms the game does not have yet. */
  const exits = new Set<string>();
  const unmade = new Set<number>();
  /** The way to the end: all the points, or a message that says so. */
  let end = null as { room: number; path: readonly string[] } | null;
  let points = 0;
  const stuck: (readonly string[])[] = [];
  const faults = new Set<string>();
  const known = new Set<string>();
  /** Flags and variables that change while nobody does anything. */
  const restless = new Set<string>();

  const flags = () =>
    [...engine.flags.keys()]
      .filter((id) => id > 15 && engine.flags[id])
      .map((id) => `f${id}`)
      .filter((flag) => !restless.has(flag));
  const standing = () => ({
    vars: engine.vars.slice(),
    facts: [...flags(), ...player.carried(), engine.vars[3]].join(),
  });
  /** The current moment as a scene when it shows something new. */
  const file = (path: readonly string[], changed: readonly string[]): Scene | null => {
    const [room, score, items] = [engine.vars[0]!, engine.vars[3]!, player.carried()];
    const base = `${room}|${score}|${items.join()}|`;
    const news = ["", ...flags(), ...changed].map((fact) => base + fact);
    if (news.every((fact) => known.has(fact))) return null;
    for (const fact of news) known.add(fact);
    const moment = player.remember();
    const most = engine.vars[7]!;
    const scene = moment && { ...moment, room, score, most, items, path };
    if (scene && !rooms.has(room)) rooms.set(room, scene);
    return scene;
  };

  let queue: Scene[] = [];
  /** The sentences typed in each scene. */
  const tried = new Map<Scene, ReadonlySet<string>>();
  player.tick();
  // A title may run on for a while without taking a key.
  const first = player.settle(2, 3000) ? file([], []) : null;
  if (!first) throw new Error("the game gives the player no control");
  queue.push(first);

  const expand = (scene: Scene): void => {
    player.goBack(scene);
    const rules = roomRules(player, scene.room);
    const again = tried.get(scene) ?? new Set();
    const lines = rules.sentences
      .flatMap((ids) => typed(player, ids, guess ? player.shown : null) ?? [])
      .filter((line) => !again.has(line));
    if (tried.has(scene) && lines.length === 0) return;
    tried.set(scene, new Set([...again, ...lines]));
    /** Do one thing; what the engine cannot run is a fault of the game. */
    const attempt = (what: string, act: () => boolean): boolean => {
      try {
        return act();
      } catch (error) {
        faults.add(`room ${scene.room}, ${what}: ${(error as Error).message}`);
        return false;
      }
    };
    attempt("waiting", () => {
      const idle = { vars: engine.vars.slice(), flags: flags() };
      for (let i = 0; i < 40; i++) player.tick();
      for (const id of engine.vars.keys())
        if (engine.vars[id] !== idle.vars[id]) restless.add(`v${id}`);
      for (const flag of flags()) if (!idle.flags.includes(flag)) restless.add(flag);
      return true;
    });
    const places: { at: string; target?: Target; leave?: number; press?: boolean }[] = [
      { at: "" },
      ...(rules.takesKey ? [{ at: "press Enter", press: true }] : []),
      ...rules.places.map((target) => ({ at: `walk to ${Object.values(target).join()}`, target })),
      { at: "leave up", target: area(0, engine.horizon + 1, 159, engine.horizon + 4), leave: 1 },
      { at: "leave right", target: area(146, 0, 159, 167), leave: 3 },
      { at: "leave down", target: area(0, 164, 159, 167), leave: 5 },
      { at: "leave left", target: area(0, 0, 3, 167), leave: 7 },
    ];
    /** Something can still happen here: a way out, or any change at all. */
    let alive = false;
    /** After an action: file what it led to. True when the player must go back. */
    const consequence = (did: string[], from: ReturnType<typeof standing>, free: boolean) => {
      const path = [...scene.path, ...did.filter(Boolean)];
      const room = player.unmade ?? engine.vars[0]!;
      if (room !== scene.room) exits.add(`${scene.room}>${room}`);
      if (player.unmade !== null) unmade.add(player.unmade);
      const score = engine.vars[3]!;
      points = Math.max(points, score);
      const most = engine.vars[7]!;
      const over = (most > 0 && score >= most) || THE_END.test(player.printed.join("\n"));
      // Walking moves counters of its own, so only a sentence can change a variable that counts.
      const changed = [...(did.length > 1 && room === scene.room ? engine.vars.keys() : [])]
        .filter((id) => id > 25 && engine.vars[id] !== from.vars[id] && !restless.has(`v${id}`))
        .map((id) => `v${id}=${engine.vars[id]}`);
      const moved = room !== scene.room || changed.length > 0 || standing().facts !== from.facts;
      alive ||= moved;
      if (player.unmade !== null) return true;
      const next = free || !rooms.has(room) ? file(path, changed) : null;
      if (over) end ??= { room, path };
      else if (next && free) queue.push(next);
      return moved || !free;
    };
    const replies = new Set<string>();
    for (const { at, target, leave, press } of places) {
      if (player.ticks > ticks) return;
      player.goBack(scene);
      const arrived = attempt(at, () => {
        if (!target && !press) return true;
        const from = standing();
        const there = target ? player.walk(target) : player.press();
        if (there && leave && engine.vars[0] === scene.room) player.hold(leave);
        return !consequence([at], from, player.settle()) && there && !leave;
      });
      const spot = arrived ? player.remember() : null;
      for (const line of spot ? lines : []) {
        const same = attempt(`say ${line}`, () => {
          const from = standing();
          let { free, reply } = player.say(line);
          // A new answer gets time to play out: an animation, a sound, a door.
          if (free && !replies.has(line + reply)) free = player.settle(24);
          replies.add(line + reply);
          return !consequence([at, `say ${line}`], from, free);
        });
        if (!same) player.goBack(spot!);
      }
    }
    // A game of one room has no way out to find.
    if (!alive && exits.size > 0) stuck.push(scene.path);
  };
  let words = -1;
  while (queue.length > 0 && player.ticks < ticks) {
    expand(queue.sort(ahead).shift()!);
    if (queue.length > 0 || !guess || player.shown.size === words) continue;
    words = player.shown.size;
    queue = [...tried.keys()];
  }
  const finished = player.ticks <= ticks;
  return { player, rooms, exits, unmade, end, points, stuck, faults, finished };
}
