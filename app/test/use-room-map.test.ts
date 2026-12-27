import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { testProjectId, testRevision } from "./identity.ts";
import { computed, nextTick, reactive, watch } from "vue";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { AgentCandidateError } from "../../src/authoring/projectAgentCandidate.ts";
import {
  readProjectWorkspace,
  writeProjectWorkspace,
} from "../../src/authoring/projectWorkspace.ts";
import { saveAuthoredGame } from "../src/project/gameStorage.ts";
import { projectPlan } from "../../src/authoring/world.ts";
import { scanContainerExits } from "../../src/agent/roomMap.ts";
import { useRoomMap, type RoomMapDeps } from "../src/world/useRoomMap.ts";
import { openProjectSession } from "../src/project/projectSession.ts";
import type { ProjectId } from "../../src/gameIdentity.ts";
import { installSavedGameStorage, newSavedGame, storedGame } from "./savedGameSession.ts";
import { installedProgressLocator } from "../src/project/progressTarget.ts";
import { resolveProgressTarget } from "../src/project/progressBinding.ts";
import { roomPictureUse } from "../../src/agent/roomPictures.ts";
import { studioPictureSource } from "../src/world/studioSource.ts";
import type { AgentSession } from "../src/agent/agentSession.ts";
import type { EngineState, TextHook } from "../src/engine/useEngineTypes.ts";
import type { BootedGame, Frame } from "../src/project/gameTypes.ts";
import type { RoomTransitionNotice } from "../src/worker/workerProtocol.ts";

const records = installSavedGameStorage();

/** A step into a room, as the running game tells it. */
const visit = (to: number): RoomTransitionNotice => ({
  type: "roomTransition",
  seq: 1,
  from: 1,
  to,
  cause: "edge",
  edge: "right",
  cycle: 4,
  patchGeneration: 0,
  scoreDelta: 0,
  gained: [],
  lost: [],
});

/**
 * The composable's durable state, pause ownership and thumbnail binding —
 * everything but the pixels. `state` must be reactive for the phase and
 * journal watchers; the tests only touch the fields the map reads.
 */
function makeHarness(
  storage: Pick<Storage, "getItem" | "setItem"> = { getItem: () => null, setItem: () => {} },
  /** Rooms are read off the page: the answer comes when this runs it. */
  whenRead: (answer: (failed?: true) => void) => void = (answer) => answer(),
): {
  map: ReturnType<typeof useRoomMap>;
  game: BootedGame;
  state: EngineState;
  hook: TextHook;
  pauses: number;
  resumes: number;
  wtPauses: number;
  wtResumes: number;
  pauseAs(owner: string): void;
  notice(entry: Partial<RoomTransitionNotice> & { to: number }): void;
  frame(cycle: number, patchGeneration?: number): Frame;
  boot(files?: Record<string, Uint8Array>): Promise<void>;
} {
  let pauses = 0;
  let resumes = 0;
  let wtPauses = 0;
  let wtResumes = 0;
  let seq = 0;
  // The owner set mirrors useEngine's pause bookkeeping: the engine stays
  // paused while any owner holds it, whoever paused first.
  const owners = new Set<string>();
  // Only the fields the map reads; the rest of EngineState is irrelevant here.
  const state = reactive({
    phase: "idle",
    paused: false,
    powerUp: { open: false },
    roomJournal: [] as RoomTransitionNotice[],
    walkthrough: { active: false, status: "idle", tick: 0 },
    patchTick: 0,
    agentLog: [],
  }) as unknown as EngineState;
  const hook = reactive({ room: -1 }) as unknown as TextHook;
  const game: BootedGame = {
    installed: true,
    title: "Test Game",
    revision: testRevision("rev-1"),
    files: {},
    words: [],
    folder: "test-game",
  };
  const map = useRoomMap({
    startAnalysis: ({ logics, profile }, answer) => {
      let cancelled = false;
      whenRead((failed) => {
        if (cancelled) return;
        if (failed) answer({ phase: "failed", error: "Room paths could not be read." });
        else answer({ phase: "resolved", ...scanContainerExits(logics, profile, { main: true }) });
      });
      return () => {
        cancelled = true;
      };
    },
    state,
    hook,
    getBootedGame: () => game,
    getSession: () => null,
    getProjectSession: () => null,
    pauseEngine: (owner = "generic") => {
      pauses++;
      owners.add(owner);
      state.paused = owners.size > 0;
    },
    resumeEngine: (owner = "generic") => {
      resumes++;
      owners.delete(owner);
      state.paused = owners.size > 0;
    },
    pauseWalkthrough: () => {
      wtPauses++;
      if (state.walkthrough.status === "playing") state.walkthrough.status = "paused";
    },
    resumeWalkthrough: () => {
      wtResumes++;
      if (state.walkthrough.status === "paused") state.walkthrough.status = "playing";
    },
    storage,
  });
  return {
    map,
    game,
    state,
    hook,
    get pauses() {
      return pauses;
    },
    get resumes() {
      return resumes;
    },
    get wtPauses() {
      return wtPauses;
    },
    get wtResumes() {
      return wtResumes;
    },
    pauseAs(owner: string) {
      owners.add(owner);
      state.paused = true;
    },
    notice(entry) {
      state.roomJournal.push({
        type: "roomTransition",
        seq: ++seq,
        from: null,
        cause: "logic",
        cycle: 1,
        patchGeneration: 0,
        scoreDelta: 0,
        gained: [],
        lost: [],
        ...entry,
      });
    },
    frame(cycle, patchGeneration = 0) {
      return {
        visual: new Uint8Array(160 * 168),
        cycle,
        patchGeneration,
      } as Frame;
    },
    async boot(files) {
      if (files) (game as { files: Record<string, Uint8Array> }).files = files;
      state.phase = "running";
      await nextTick();
    },
  };
}

test("notices drain into a durable journal and observed graph nodes", async () => {
  const { map, notice, boot } = makeHarness();
  await boot();
  notice({ to: 0, cause: "boot", cycle: 1 });
  notice({ to: 2, from: 0, cause: "edge", edge: "right", cycle: 9, scoreDelta: 3 });
  await nextTick();
  assert.equal(map.journal.length, 2);
  const node = map.graph.value.nodes.find((n) => n.room === 2);
  assert.ok(node?.observed);
  const edge = map.graph.value.edges.find((e) => e.provenance === "observed");
  assert.deepEqual(
    { from: edge?.from, to: edge?.to, label: edge?.label },
    { from: 0, to: 2, label: "right" },
  );
});

test("the map pauses on open and resumes only a pause it owns", async () => {
  const { map, state, boot, pauseAs } = makeHarness();
  await boot();
  map.openMap();
  assert.equal(map.open.value, true);
  assert.equal(state.paused, true);
  map.closeMap();
  assert.equal(state.paused, false);

  // Another owner holds the pause: closing the map must not release it.
  pauseAs("powerUp");
  map.openMap();
  map.closeMap();
  assert.equal(state.paused, true);
});

test("a pause the remix bubble still holds is not released by the map", async () => {
  const { map, state, boot, pauseAs } = makeHarness();
  await boot();
  map.openMap();
  pauseAs("powerUp"); // the bubble took over while the map was open
  map.closeMap();
  assert.equal(state.paused, true);
});

test("frames bind to rooms only through the exact pending identity", async () => {
  const { map, notice, frame, boot } = makeHarness();
  await boot();
  notice({ to: 5, cause: "boot", cycle: 7, patchGeneration: 0 });
  await nextTick();
  map.observeFrame(frame(8, 0)); // wrong cycle: never "the next frame"
  assert.equal(map.thumbnailFor(5), null);
  map.observeFrame(frame(7, 0));
  const thumb = map.thumbnailFor(5);
  assert.equal(thumb?.kind, "observed");
  assert.equal(thumb?.pixels.length, 160 * 168);
});

test("a stale patch generation cannot repaint a room", async () => {
  const { map, notice, frame, boot } = makeHarness();
  await boot();
  notice({ to: 1, cause: "boot", cycle: 3, patchGeneration: 0 });
  notice({ to: 4, from: 1, cause: "edge", edge: "left", cycle: 5, patchGeneration: 2 });
  await nextTick();
  map.observeFrame(frame(3, 2)); // right cycle, wrong generation
  assert.equal(map.thumbnailFor(1), null);
  map.observeFrame(frame(5, 2));
  assert.equal(map.thumbnailFor(4)?.kind, "observed");
});

test("directional edges place rooms on the side they were reached from", async () => {
  const { map, notice, boot } = makeHarness();
  await boot();
  notice({ to: 1, cause: "boot", cycle: 1 });
  // KQ1 room 1: left edge → 2, right edge → 8, top edge → 16, bottom → 5.
  notice({ to: 2, from: 1, cause: "edge", edge: "left", cycle: 2 });
  notice({ to: 8, from: 1, cause: "edge", edge: "right", cycle: 3 });
  notice({ to: 16, from: 1, cause: "edge", edge: "top", cycle: 4 });
  notice({ to: 5, from: 1, cause: "edge", edge: "bottom", cycle: 5 });
  await nextTick();
  const home = map.positionFor(1);
  assert.ok(map.positionFor(2).x < home.x, "left-exit room must lie left");
  assert.ok(map.positionFor(8).x > home.x, "right-exit room must lie right");
  assert.ok(map.positionFor(16).y < home.y, "top-exit room must lie above");
  assert.ok(map.positionFor(5).y > home.y, "bottom-exit room must lie below");
});

test("a room placed before its labeled edge arrives re-places on the named side", async () => {
  const { map, notice, boot } = makeHarness();
  await boot();
  notice({ to: 1, cause: "boot", cycle: 1 });
  notice({ to: 2, from: 1, cause: "logic", cycle: 2 });
  await nextTick();
  // No direction evidence yet: the fallback anchors room 2 right of room 1.
  const p1 = map.positionFor(1);
  assert.ok(map.positionFor(2).x > p1.x);
  // The observed edge lands later: left edge of room 1 → room 2 is LEFT.
  notice({ to: 2, from: 1, cause: "edge", edge: "left", cycle: 3 });
  await nextTick();
  await nextTick(); // the graph watcher invalidates auto positions
  // Positions derive in node order, as the component's positions computed does.
  for (const n of map.graph.value.nodes) map.positionFor(n.room);
  assert.ok(map.positionFor(2).x < p1.x);
});

test("a long walk without sides winds round the middle instead of making one long row", async (t) => {
  const walk = [201, 202, 203, 204, 205, 206, 207, 208, 209];
  const { map } = await planHarness(
    t,
    Object.fromEntries(
      walk.map((room, i) => [
        room,
        { title: `Cave ${room}`, exits: walk[i + 1] ? { tunnel: walk[i + 1]! } : {} },
      ]),
    ),
  );
  map.showTab(true);
  const at = walk.map((room) => map.positionFor(room));
  for (const axis of ["x", "y"] as const)
    assert.ok(new Set(at.map((place) => place[axis])).size <= 4, axis);
  assert.equal(new Set(at.map(({ x, y }) => `${x},${y}`)).size, walk.length);
});

test("the start of the game in LOGIC 0 draws no way back to the first room", async () => {
  const game = createContainer();
  for (const [room, source] of [
    [0, "if(!isset(f200)){set(f200);assignn(v0,1);new.room.v(v0);}call.v(v0);return;"],
    [1, "new.room(2);return;"],
    [2, "new.room(3);return;"],
    [3, "return;"],
  ] as const)
    game.putResource("logic", room, assembleLogic(source, { dictionary: new Map() }).payload);
  const { map, boot } = makeHarness();
  await boot(Object.fromEntries(game.files));
  map.showTab(true);
  assert.deepEqual(
    map.drawn.value.edges.map(({ from, to }) => `${from}-${to}`),
    ["1-2", "2-3"],
  );
});

test("rooms that no exit reaches stand in rows under the others", async (t) => {
  const { map } = await planHarness(t, {
    201: { title: "Hall", exits: { east: 202 } },
    202: { title: "Porch" },
    ...Object.fromEntries([203, 204, 205, 206, 207, 208].map((n) => [n, { title: `Lone ${n}` }])),
  });
  map.showTab(true);
  const at = (room: number) => map.positionFor(room);
  assert.equal(at(202).y, at(201).y);
  assert.ok(at(202).x > at(201).x);
  const row = [203, 204, 205, 206, 207].map((room) => at(room));
  assert.equal(new Set(row.map(({ y }) => y)).size, 1);
  assert.ok(row[0]!.y > at(201).y);
  assert.ok(at(208).y > row[0]!.y);
});

test("a room keeps its place when rooms and exits are added", async (t) => {
  const { map, plan } = await planHarness(t, {
    201: { title: "Hall", exits: { east: 202, door: 203 } },
    202: { title: "Porch", exits: { south: 204 } },
    203: { title: "Closet" },
    204: { title: "Garden" },
  });
  map.showTab(true);
  await nextTick();
  const rooms = [201, 202, 203, 204];
  const before = rooms.map((room) => map.positionFor(room));
  const added = await map.addPlannedRoom(204, "Shed", "", "west");
  await map.addPlannedExit(204, "path", 201);
  await nextTick();
  assert.equal(plan()["204"]!.exits["west"], added);
  assert.deepEqual(
    rooms.map((room) => map.positionFor(room)),
    before,
  );
  assert.ok(map.positionFor(added!).x < map.positionFor(204).x);
});

test("a drag shows where the room goes, also for one that was moved before", async () => {
  const { map, boot } = makeHarness();
  await boot();
  map.moveNode(3, 100, 200);
  map.previewNode(3, 300, 400);
  assert.deepEqual(map.positionFor(3), { x: 300, y: 400 });
  map.moveNode(3, 310, 410);
  assert.deepEqual(map.positionFor(3), { x: 310, y: 410 });
});

test("layout moves persist; a write failure surfaces as unsaved", async () => {
  const values = new Map<string, string>();
  let writes = true;
  const storage = {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (!writes) throw new DOMException("quota", "QuotaExceededError");
      values.set(k, v);
    },
  };
  const { map, boot } = makeHarness(storage);
  await boot();
  map.moveNode(3, 100, 200);
  assert.deepEqual(map.positionFor(3), { x: 100, y: 200 });
  assert.equal(map.unsaved.value, false);
  writes = false;
  map.moveNode(3, 110, 210);
  assert.equal(map.unsaved.value, true);
  writes = true;
  map.retrySave();
  assert.equal(map.unsaved.value, false);
});

test("a Playing note that browser storage does not take counts as unsaved until it does", async () => {
  let full = false;
  let stored: string | null = null;
  const { map, boot } = makeHarness({
    getItem: () => stored,
    setItem(_key, value) {
      if (full) throw new DOMException("Full storage", "QuotaExceededError");
      stored = value;
    },
  });
  await boot();
  map.setNote(2, "Bring rope");
  assert.equal(map.unsavedText.value, undefined);
  full = true;
  map.moveNode(2, 40, 40);
  assert.equal(map.unsavedText.value, undefined, "where a room stands is no work to ask about");
  map.setNote(2, "Bring rope and a lamp");
  assert.equal(map.unsavedText.value, 2);
  full = false;
  map.retrySave();
  assert.equal(map.unsavedText.value, undefined);
});

test("journal survives a reload through storage", async () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => values.set(k, v),
  };
  const first = makeHarness(storage);
  await first.boot();
  first.notice({ to: 0, cause: "boot", cycle: 1 });
  first.notice({ to: 2, from: 0, cause: "edge", edge: "right", cycle: 4 });
  await nextTick();

  const second = makeHarness(storage);
  await second.boot();
  assert.equal(second.map.journal.length, 2);
  assert.equal(second.map.journal[1]?.to, 2);
  // A reloaded journal starts a new session: old entries keep theirs.
  assert.equal(second.map.journal[0]?.session, 1);
});

test("a map that another page had is read again, and never stored over that page's notes", async () => {
  const stored = new Map<string, string>();
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  };
  const [older, newer] = [makeHarness(storage), makeHarness(storage)];
  await older.boot();
  older.map.setNote(1, "A gate");
  older.map.handOver();
  await newer.boot();
  assert.equal(newer.map.noteFor(1), "A gate");
  newer.map.setNote(1, "A locked gate");
  const kept = [...stored];
  older.map.setNote(2, "typed too late");
  assert.deepEqual([...stored], kept);
  newer.map.handOver();
  // Taken back, the older page boots the same game again.
  older.state.phase = "loading";
  await nextTick();
  await older.boot();
  assert.equal(older.map.noteFor(1), "A locked gate");
  assert.equal(older.map.noteFor(2), "");
});

test("unloading the game releases the map without leaking into the next", async () => {
  const { map, state, notice, boot } = makeHarness();
  await boot();
  notice({ to: 0, cause: "boot", cycle: 1 });
  await nextTick();
  state.phase = "idle";
  await nextTick();
  assert.equal(map.open.value, false);
  assert.equal(map.journal.length, 0);
  assert.equal(map.graph.value.nodes.length, 0);
});

test("the map pauses the walkthrough driver and resumes only a pause it owns", async () => {
  const h = makeHarness();
  const { map, state } = h;
  await h.boot();
  state.walkthrough.active = true;
  state.walkthrough.status = "playing";

  map.openMap();
  assert.equal(h.wtPauses, 1);
  assert.equal(state.walkthrough.status, "paused");
  map.closeMap();
  assert.equal(h.wtResumes, 1);
  assert.equal(state.walkthrough.status, "playing");

  // Already paused by the player: the map must not release it on close.
  state.walkthrough.status = "paused";
  map.openMap();
  map.closeMap();
  assert.equal(h.wtPauses, 1);
  assert.equal(state.walkthrough.status, "paused");
});

test("current room follows the live position, not the journal's last entry", async () => {
  const { map, state, hook, notice, boot } = makeHarness();
  await boot();
  notice({ to: 1, cause: "boot", cycle: 1 });
  await nextTick();
  // A replay seek moved the engine to room 8 with no journal entry: the
  // durable record says 1, the live hook says 8 — the marker shows 8.
  hook.room = 8;
  assert.equal(map.currentRoom.value, 8);
  // After eject the journal's last entry is the only known position.
  state.phase = "idle";
  await nextTick();
  assert.equal(map.currentRoom.value, null);
});

test("journal eviction never erases discovered rooms or walked edges", async () => {
  const { map, notice, boot } = makeHarness();
  await boot();
  notice({ to: 1, cause: "boot", cycle: 1 });
  notice({ to: 2, from: 1, cause: "edge", edge: "right", cycle: 2 });
  // Push the detailed journal past its 4096-entry cap with later re-entries.
  for (let i = 0; i < 4100; i++) notice({ to: 2, from: 2, cause: "edge", edge: "top", cycle: i });
  await nextTick();
  assert.equal(map.journal.length, 4096);
  const rooms = map.graph.value.nodes.map((n) => n.room);
  // Room 1's detail is evicted but the visit fact survives.
  assert.ok(rooms.includes(1));
  assert.ok(rooms.includes(2));
  const node = map.graph.value.nodes.find((n) => n.room === 1);
  assert.equal(node?.observed, true);
  const edge = map.graph.value.edges.find(
    (e) => e.from === 1 && e.to === 2 && e.provenance === "observed",
  );
  assert.ok(edge);
});

test("discovery retains every distinct edge the room domain allows", async () => {
  const { map, notice, boot } = makeHarness();
  await boot();
  notice({ to: 0, cause: "boot", cycle: 0 });
  const sides = ["top", "right", "bottom", "left"] as const;
  // 1,280 distinct directed transitions — past the old 1,024 cap — then
  // enough repeats of one hop to evict the detailed journal entirely.
  for (let i = 0; i < 1280; i++)
    notice({
      to: i % 256,
      from: Math.floor(i / 5) % 256,
      cause: "edge",
      edge: sides[i % 4]!,
      cycle: i + 1,
    });
  for (let i = 0; i < 4100; i++)
    notice({ to: 0, from: 0, cause: "edge", edge: "top", cycle: 2000 + i });
  await nextTick();
  assert.equal(map.journal.length, 4096);
  const observed = map.graph.value.edges.filter((e) => e.provenance === "observed");
  // Every distinct transition survived; the 0->0/top eviction entries merge
  // into the identical key already produced at i=0.
  assert.equal(observed.length, 1280);
  // A late, arbitrary member of the distinct set is still present
  // (i=511 → from=102, to=255, label "left").
  assert.ok(observed.some((e) => e.from === 102 && e.to === 255 && e.label === "left"));
});

test("thumbnail reads are pure — no render, no version churn", async () => {
  const game = createContainer();
  game.putResource("picture", 1, Uint8Array.of(0xf0, 3, 0xf8, 0, 0, 0xff));
  game.putResource(
    "logic",
    1,
    // v0 is selfRoom → the scan attributes picture 1 to room 1.
    assembleLogic("load.pic(v0);draw.pic(v0);return;", { dictionary: new Map() }).payload,
  );
  const { map, notice, boot } = makeHarness();
  await boot(Object.fromEntries(game.files));
  map.openMap();
  notice({ to: 1, cause: "boot", cycle: 1 });
  await nextTick();
  await nextTick(); // the map activity prepares static thumbs off-read
  const first = map.thumbnailFor(1);
  assert.equal(first?.kind, "static");
  const settled = map.thumbVersion.value;
  for (let i = 0; i < 3; i++) assert.equal(map.thumbnailFor(1), first);
  assert.equal(map.thumbVersion.value, settled);
});

test("rooms keep their small picture until the one after an Update is drawn", async () => {
  const files = (pictures: Record<number, number>) => {
    const game = createContainer();
    for (const [num, color] of Object.entries(pictures))
      game.putResource("picture", Number(num), Uint8Array.of(0xf0, color, 0xf8, 0, 0, 0xff));
    for (const room of [1, 2, 3])
      game.putResource(
        "logic",
        room,
        assembleLogic("load.pic(v0);draw.pic(v0);return;", { dictionary: new Map() }).payload,
      );
    return Object.fromEntries(game.files);
  };
  let read: (failed?: true) => void = () => {};
  const { map, state, boot } = makeHarness(undefined, (answer) => (read = answer));
  await boot(files({ 1: 3, 2: 3, 3: 3 }));
  map.showTab(true);
  const colors = () => [1, 2, 3].map((room) => map.thumbnailFor(room)?.pixels[0]);
  void map.graph.value;
  read();
  await nextTick();
  assert.deepEqual(colors(), [3, 3, 3]);

  await boot(files({ 1: 3, 2: 4 }));
  state.patchTick++;
  map.projectImageAdmitted(1);
  await nextTick();
  assert.deepEqual(colors(), [3, 3, 3], "nothing disappears while the rooms are read");
  read();
  await nextTick();
  assert.deepEqual(colors(), [3, 4, undefined]);

  await boot(files({ 2: 5 }));
  state.patchTick++;
  map.projectImageAdmitted(2);
  await nextTick();
  assert.deepEqual(colors(), [3, 4, undefined]);
  read(true);
  await nextTick();
  assert.deepEqual(colors(), [undefined, undefined, undefined], "nor do old ones stay after it");
});

test("the ways between rooms stay while a change to the game is read", async () => {
  const files = (target: number) => {
    const game = createContainer();
    for (const [room, source] of [
      [1, `new.room(${target});return;`],
      [2, "return;"],
      [3, "return;"],
    ] as const)
      game.putResource("logic", room, assembleLogic(source, { dictionary: new Map() }).payload);
    return Object.fromEntries(game.files);
  };
  let read: (failed?: true) => void = () => {};
  const { map, state, boot } = makeHarness(undefined, (answer) => (read = answer));
  await boot(files(2));
  map.showTab(true);
  const ways = () => map.graph.value.edges.map(({ from, to }) => `${from}-${to}`);
  assert.deepEqual(ways(), []);
  read();
  assert.deepEqual(ways(), ["1-2"]);
  await boot(files(3));
  state.patchTick++;
  await nextTick();
  assert.deepEqual(ways(), ["1-2"], "nothing disappears while the rooms are read");
  read();
  assert.deepEqual(ways(), ["1-3"]);
});

test("an Update draws the PICTUREs again that it changed, and no other", async () => {
  const files = (color: number) => {
    const game = createContainer();
    for (const [room, visual] of [
      [1, 3],
      [2, color],
    ] as const) {
      game.putResource("picture", room, Uint8Array.of(0xf0, visual, 0xf8, 0, 0, 0xff));
      game.putResource(
        "logic",
        room,
        assembleLogic("load.pic(v0);draw.pic(v0);return;", { dictionary: new Map() }).payload,
      );
    }
    return Object.fromEntries(game.files);
  };
  const { map, state, boot } = makeHarness();
  await boot(files(3));
  map.showTab(true);
  await nextTick();
  const [one, two] = [map.thumbnailFor(1), map.thumbnailFor(2)];
  assert.ok(one && two);
  await boot(files(4));
  state.patchTick++;
  map.projectImageAdmitted(1);
  await nextTick();
  assert.equal(map.thumbnailFor(1), one);
  assert.equal(map.thumbnailFor(2)?.pixels[0], 4);
});

test("rooms report the pictures they draw and Studio reads their stored bytes", async () => {
  const game = createContainer();
  const pic5 = Uint8Array.of(0xf0, 3, 0xf8, 0, 0, 0xff);
  game.putResource("picture", 5, pic5);
  const dictionary = new Map<string, number>();
  // Rooms 1 and 2 both draw PIC 5; room 3 draws a runtime choice. No room
  // number is a picture number here.
  game.putResource(
    "logic",
    1,
    assembleLogic("assignn(v9,5);draw.pic(v9);return;", { dictionary }).payload,
  );
  game.putResource(
    "logic",
    2,
    assembleLogic("assignn(v9,5);draw.pic(v9);return;", { dictionary }).payload,
  );
  game.putResource(
    "logic",
    3,
    assembleLogic("random(1,9,v9);draw.pic(v9);return;", { dictionary }).payload,
  );
  const { map, boot } = makeHarness();
  await boot(Object.fromEntries(game.files));
  const scan = map.resources.value;
  const pictures = { scans: scan.scans, shared: scan.shared, pictures: scan.picture };
  assert.deepEqual(roomPictureUse(1, pictures).pictures, [
    { picture: 5, exists: true, sharedWith: [2] },
  ]);
  assert.equal(roomPictureUse(3, pictures).runtime, true);
  assert.deepEqual(roomPictureUse(3, pictures).pictures, []);
  const source = studioPictureSource(scan, 5, undefined);
  assert.deepEqual([...(source?.bytes ?? [])], [...pic5]);
  // No authoring session: nothing to trust beyond the bytes.
  assert.equal(source?.authoredSource, undefined);
  assert.ok(source?.profile);
  assert.equal(studioPictureSource(scan, 1, undefined), null);
});

/** Two rooms and two PICTUREs, each directory naming one more record in a volume the game lacks. */
function gameWithMissingRecords(): Record<string, Uint8Array> {
  const game = createContainer();
  const dictionary = new Map<string, number>();
  for (const room of [1, 9]) {
    game.putResource("picture", room, Uint8Array.of(0xf0, 3, 0xf8, 0, 0, 0xff));
    const source = "load.pic(v0);draw.pic(v0);show.pic();return;";
    game.putResource("logic", room, assembleLogic(source, { dictionary }).payload);
  }
  const files = Object.fromEntries(game.files);
  for (const [directory, num] of [
    ["LOGDIR", 5],
    ["PICDIR", 4],
  ] as const) {
    const bytes = files[directory]!.slice();
    bytes.set([0x90, 0, 0], num * 3);
    files[directory] = bytes;
  }
  return files;
}

test("a record in a missing volume costs that record only", async () => {
  const { map, boot } = makeHarness();
  await boot(gameWithMissingRecords());
  map.showTab(true);
  const scan = map.resources.value;
  assert.equal(scan.profile?.id, "2.936", "the game's profile is known");
  assert.deepEqual([...scan.logic], [1, 9], "LOGICs after the missing one are still found");
  assert.deepEqual([...scan.picture], [1, 9], "so are PICTUREs");
  assert.deepEqual(
    [...scan.scans].filter(([, room]) => room.pictures.length > 0).map(([room]) => room),
    [1, 9],
    "and the rooms they belong to",
  );
  assert.notEqual(map.analysisStatus.value, "failed");
});

test("a game whose container cannot be read keeps the profile it was detected with", async () => {
  const { map, boot } = makeHarness();
  const files = gameWithMissingRecords();
  // Two spellings of one directory: the container refuses to choose.
  files["logdir"] = files["LOGDIR"]!;
  await boot(files);
  map.showTab(true);
  assert.equal(map.resources.value.profile?.id, "2.936");
  assert.equal(map.resources.value.logic.size, 0);
  assert.equal(map.analysisStatus.value, "failed", "the empty scan is never taken for an answer");
});

// ---- the map as the plan surface --------------------------------------------

type Rooms = Record<
  string,
  { title: string; description?: string; exits?: Record<string, number> }
>;

const COMMITTED = {
  status: "committed" as const,
  expected: null,
  current: null,
  patchGeneration: 1,
};

/** The map of a saved game that is open in Create, with a plan of `rooms`. */
async function planHarness(
  t: TestContext,
  rooms: Rooms,
  opts: {
    projectId?: ProjectId;
    buildRoomFromMap?: RoomMapDeps["buildRoomFromMap"];
    /** LOGICs of the running game. */
    logics?: Record<number, string>;
    /** What the running game does with a change to its resources. */
    admit?: () => Promise<Omit<typeof COMMITTED, "status"> & { status: "committed" | "refused" }>;
  } = {},
) {
  const projectId = opts.projectId ?? (await newSavedGame("Plan"));
  const { data, lifetime } = await storedGame(projectId);
  // Only the fields the map reads; the rest of EngineState is irrelevant here.
  const state = reactive({
    phase: "idle",
    paused: false,
    powerUp: { open: false },
    roomJournal: [] as RoomTransitionNotice[],
    walkthrough: { active: false, status: "idle", tick: 0 },
    patchTick: 0,
    agentLog: [],
  }) as unknown as EngineState;
  const project = openProjectSession({
    data,
    lifetime,
    admission: { runToken: crypto.randomUUID(), admit: opts.admit ?? (async () => COMMITTED) },
    publish: () => void state.patchTick++,
  });
  t.after(() => project.dispose());
  await project.drafts().ready;
  let closed = false;
  const container = createContainer();
  for (const [room, source] of Object.entries(opts.logics ?? {}))
    container.putResource(
      "logic",
      Number(room),
      assembleLogic(source, { dictionary: new Map() }).payload,
    );
  const game: BootedGame = {
    installed: false,
    projectId,
    historyLifetime: lifetime,
    title: "Plan",
    revision: testRevision("rev-1"),
    files: opts.logics ? Object.fromEntries(container.files) : {},
    words: [],
  };
  const map = useRoomMap({
    startAnalysis: ({ logics, profile }, answer) => {
      answer({ phase: "resolved", ...scanContainerExits(logics, profile, { main: true }) });
      return () => {};
    },
    state,
    hook: reactive({ room: -1 }) as unknown as TextHook,
    getBootedGame: () => game,
    getSession: () => ({ getMessages: () => [] }) as unknown as AgentSession,
    getProjectSession: () => (closed ? null : project),
    pauseEngine: () => {
      state.paused = true;
    },
    resumeEngine: () => {
      state.paused = false;
    },
    pauseWalkthrough: () => {},
    resumeWalkthrough: () => {},
    buildRoomFromMap: opts.buildRoomFromMap,
  });
  const plan = (snapshot = project.model.capture()) => projectPlan(snapshot).rooms;
  /** A plan edit that comes from somewhere else: the Agent, a form or another map. */
  const elsewhere = (edit: (rooms: ReturnType<typeof plan>) => void) =>
    project.editPlan("Elsewhere", (current) => {
      const world = projectPlan(current);
      edit(world.rooms);
      return JSON.stringify(world);
    });
  if (!opts.projectId)
    await elsewhere((planned) => {
      for (const room of Object.keys(planned)) delete planned[room];
      for (const [room, { title, description = "", exits = {} }] of Object.entries(rooms))
        planned[room] = { title, description, exits };
    });
  state.phase = "running";
  await nextTick();
  return {
    map,
    state,
    game,
    project,
    plan,
    elsewhere,
    close() {
      closed = true;
      project.dispose();
    },
    async stored() {
      await project.flush();
      return JSON.parse(
        String(readProjectWorkspace((await storedGame(projectId)).data.workspace!)["world"]),
      ).rooms as ReturnType<typeof plan>;
    },
  };
}

/** Browser storage has no space until the returned function runs. */
function fillStorage(t: TestContext): () => void {
  records.set = () => {
    throw new DOMException("Full storage", "QuotaExceededError");
  };
  const free = () => void Reflect.deleteProperty(records, "set");
  t.after(free);
  return free;
}

test("Play shows no plan and changes none", async (t) => {
  const { map, plan } = await planHarness(t, {
    1: { title: "Hall", exits: { east: 200 } },
    200: { title: "Vault" },
  });
  map.openMap();
  assert.equal(map.experience.value, "play");
  assert.equal(map.canPlan.value, false);
  assert.equal(
    map.graph.value.nodes.find((n) => n.room === 200),
    undefined,
  );
  assert.ok(!map.graph.value.edges.some((e) => e.provenance === "planned"));
  assert.equal(map.plannedEntry(200), null);
  assert.equal(await map.addPlannedExit(200, "west", 1), false);
  assert.match(map.planError.value, /Edit the plan from the map in Create/);
  assert.deepEqual(plan()["200"]!.exits, {});
  await map.buildPlannedRoom(200);
  assert.equal(map.buildingRoom.value, undefined);
});

test("Create shows the plan, and Play none again", async (t) => {
  const { map } = await planHarness(t, {
    1: { title: "Hall", exits: { east: 200 } },
    200: { title: "Vault" },
  });
  map.showTab(true);
  assert.equal(map.canPlan.value, true);
  assert.equal(map.plannedEntry(200)?.title, "Vault");
  assert.ok(map.graph.value.nodes.find((n) => n.room === 200)?.planned);
  assert.ok(
    map.graph.value.edges.some((e) => e.provenance === "planned" && e.from === 1 && e.to === 200),
  );
  map.showTab(false);
  map.openMap();
  assert.equal(map.canPlan.value, false);
});

test("a game without an open project offers no plan edits, even asked as creator", async () => {
  const { map, boot } = makeHarness();
  await boot();
  map.showTab(true);
  assert.equal(map.canPlan.value, false, "nothing to edit");
  assert.equal(map.plannedEntry(1), null);
});

test("the open map shows every change to the project's plan, Undo and Redo too", async (t) => {
  const { map, project, elsewhere } = await planHarness(t, { 1: { title: "Hall" } });
  map.showTab(true);
  const title = computed(() => map.plannedEntry(1)?.title);
  const planned = computed(() => map.graph.value.nodes.some((n) => n.room === 200 && n.planned));
  assert.deepEqual([title.value, planned.value], ["Hall", false]);
  await elsewhere((rooms) => {
    rooms["1"]!.title = "Parlor";
    rooms["200"] = { title: "Vault", description: "", exits: {} };
  });
  assert.deepEqual([title.value, planned.value], ["Parlor", true]);
  await project.undo();
  assert.deepEqual([title.value, planned.value], ["Hall", false]);
  await project.redo();
  assert.deepEqual([title.value, planned.value], ["Parlor", true]);
});

test("a map edit is one step in the project, saved with it, and Undo takes it back", async (t) => {
  const { map, project, plan, stored } = await planHarness(t, { 1: { title: "Hall" } });
  map.showTab(true);
  const steps = () => project.history.capture().commits.length;
  const before = steps();
  const edit = map.beginPlanEdit(1)!;
  edit.title.draft = " Parlor ";
  await map.commitPlanField(edit, "title");
  assert.equal((await stored())["1"]!.title, "Parlor");
  assert.equal(edit.title.draft, "Parlor");
  await map.commitPlanField(edit, "title");
  edit.title.draft = " ";
  await map.commitPlanField(edit, "title");
  assert.equal(edit.title.draft, "Parlor", "a room keeps its name when the field is emptied");
  assert.equal(await map.removePlannedExit(1, "none", 2), true);
  assert.equal(steps(), before + 1, "what changes nothing is no step");
  await project.undo();
  assert.equal(plan()["1"]!.title, "Hall");
});

test("Add a room takes a number that is free when its turn comes, and tells it once it is in", async (t) => {
  const { map, state, project, plan, elsewhere } = await planHarness(t, { 1: { title: "Hall" } });
  const built = [...project.model.capture().keys]
    .flatMap((key) => /^(?:logic|picture):(\d+)$/.exec(key)?.[1] ?? [])
    .map(Number);
  const free = [...Array(256).keys()].filter((room) => room > 1 && !built.includes(room));
  // The player was in the first free room, an unsaved LOGIC has the second and the Agent takes the third.
  const [visited, typed, agents, first, second] = free as [number, number, number, number, number];
  state.roomJournal.push(visit(visited));
  await nextTick();
  project.drafts().stage([{ key: `logic:${typed}`, content: "return;\n" }]);
  map.showTab(true);
  const added = await Promise.all([
    elsewhere((rooms) => {
      rooms[agents] = { title: "The Agent's", description: "", exits: {} };
    }),
    map.addPlannedRoom(1, "Tower", "A tall tower.", "up").then((room) => {
      assert.equal(plan()[room!]?.title, "Tower", "the number is told when the room is there");
      return room;
    }),
    map.addPlannedRoom(1, "Cellar", "", ""),
    map.addPlannedRoom(1, "Shed", "", ""),
  ]);
  assert.deepEqual(added.slice(1, 3), [first, second]);
  const { exits } = plan()["1"]!;
  assert.deepEqual(exits, { up: first, passage: second, "passage 2": added[3] });
  assert.equal(plan()[agents]!.title, "The Agent's");
});

test("a text that another change took stays as typed until the creator chooses", async (t) => {
  const { map, plan, elsewhere } = await planHarness(t, {
    1: { title: "Hall" },
    2: { title: "Vault", description: "The loot." },
  });
  map.showTab(true);
  const edit = map.beginPlanEdit(2)!;
  edit.brief.draft = "Guarded by a troll.";
  // The Agent's change goes in first, while the map still shows the text as it was.
  const theirs = elsewhere((rooms) => {
    rooms["2"] = { title: "Treasury", description: "Agent rewrite.", exits: {} };
  });
  const mine = map.commitPlanField(edit, "brief");
  await Promise.all([theirs, mine]);
  assert.equal(plan()["2"]!.description, "Agent rewrite.", "nothing is overwritten");
  assert.equal(edit.brief.draft, "Guarded by a troll.", "nothing typed is lost");
  assert.equal(edit.brief.conflict, "Agent rewrite.");
  map.syncPlanEdit(edit);
  assert.equal(edit.title.draft, "Treasury", "a text that nobody typed in follows the plan");

  // The typed text waits also when another room was picked meanwhile.
  map.beginPlanEdit(1);
  const again = map.beginPlanEdit(2)!;
  assert.equal(again.brief.draft, "Guarded by a troll.");
  assert.equal(again.brief.conflict, "Agent rewrite.");
  await map.resolvePlanField(again, "brief", "mine");
  assert.equal(plan()["2"]!.description, "Guarded by a troll.");
  assert.equal(again.brief.conflict, null);

  again.brief.draft = "A quiet cellar.";
  await elsewhere((rooms) => void (rooms["2"]!.description = "Agent twice."));
  map.syncPlanEdit(again);
  assert.equal(again.brief.conflict, "Agent twice.");
  await map.resolvePlanField(again, "brief", "plan");
  assert.equal(again.brief.draft, "Agent twice.");
  assert.equal(plan()["2"]!.description, "Agent twice.");
});

test("a change to another text of the room is no clash", async (t) => {
  const { map, plan, elsewhere } = await planHarness(t, { 2: { title: "Vault" } });
  map.showTab(true);
  const edit = map.beginPlanEdit(2)!;
  edit.title.draft = "Crypt";
  await elsewhere((rooms) => void (rooms["2"]!.description = "Agent rewrite."));
  await map.commitPlanField(edit, "title");
  assert.equal(edit.title.conflict, null);
  assert.deepEqual(plan()["2"], { title: "Crypt", description: "Agent rewrite.", exits: {} });
});

test("text typed while the one before is on its way stays, and goes in after it", async (t) => {
  const { map, plan } = await planHarness(t, { 2: { title: "Vault" } });
  map.showTab(true);
  const edit = map.beginPlanEdit(2)!;
  edit.brief.draft = "A troll";
  const first = map.commitPlanField(edit, "brief");
  edit.brief.draft = "A troll sleeps here.";
  await first;
  map.syncPlanEdit(edit);
  assert.equal(edit.brief.draft, "A troll sleeps here.");
  assert.equal(edit.brief.conflict, null);
  await map.commitPlanField(edit, "brief");
  assert.equal(plan()["2"]!.description, "A troll sleeps here.");
});

test("a text that is changed and changed back while another change waits ends as it was typed last", async (t) => {
  const { map, plan, elsewhere } = await planHarness(t, {
    2: { title: "Vault", description: "Dark." },
  });
  map.showTab(true);
  const edit = map.beginPlanEdit(2)!;
  // The card follows the plan while its own changes are still on their way.
  t.after(
    watch(
      () => map.plannedEntry(2),
      () => map.syncPlanEdit(edit),
      { flush: "sync" },
    ),
  );
  const waiting = elsewhere((rooms) => void (rooms["2"]!.exits["up"] = 2));
  const writes: Promise<void>[] = [];
  for (const typed of ["Lit by torches.", "Dark."]) {
    edit.brief.draft = typed;
    writes.push(map.commitPlanField(edit, "brief"));
  }
  await Promise.all([waiting, ...writes]);
  assert.equal(plan()["2"]!.description, "Dark.");
  assert.deepEqual([edit.brief.draft, edit.brief.conflict], ["Dark.", null]);
});

test("a typed text that the project does not have counts as unsaved until the creator settles it", async (t) => {
  const { map, plan, elsewhere } = await planHarness(t, {
    2: { title: "Vault", description: "Dark." },
  });
  map.showTab(true);
  assert.equal(map.unsavedText.value, undefined);
  const edit = map.beginPlanEdit(2)!;
  edit.brief.draft = "Lit by torches.";
  assert.equal(map.unsavedText.value, 2);
  await elsewhere((rooms) => void (rooms["2"]!.description = "Flooded."));
  await map.commitPlanField(edit, "brief");
  map.showTab(false);
  assert.equal(map.unsavedText.value, 2, "a clash that nobody settled waits, map open or not");
  await map.resolvePlanField(edit, "brief", "mine");
  assert.equal(map.unsavedText.value, undefined);
  // An emptied name is no change, and a text of a room that is gone has no place to go.
  edit.title.draft = " ";
  assert.equal(map.unsavedText.value, undefined);
  edit.brief.draft = "Sealed.";
  await elsewhere((rooms) => void delete rooms["2"]);
  assert.equal(plan()["2"], undefined);
  assert.equal(map.unsavedText.value, undefined);
});

test("a text that was typed for a room of the game counts as unsaved in Play too", async (t) => {
  // LOGIC leads to room 210, which nobody planned or made. Play does not show it.
  const { map } = await planHarness(
    t,
    { 1: { title: "Hall" } },
    {
      logics: { 1: "new.room(210); return;" },
      admit: async () => ({ ...COMMITTED, status: "refused" }),
    },
  );
  map.showTab(true);
  await nextTick();
  const edit = map.beginPlanEdit(210)!;
  edit.brief.draft = "x".repeat(4001);
  await map.commitPlanField(edit, "brief");
  assert.notEqual(map.planError.value, "");
  assert.equal(map.unsavedText.value, 210);
  map.showTab(false);
  map.openMap();
  await nextTick();
  assert.ok(!map.graph.value.nodes.some(({ room }) => room === 210));
  assert.equal(map.unsavedText.value, 210, "leaving the game still asks");
});

test("a new room never gets the text that was typed for a deleted room with its number", async (t) => {
  const { map, plan, elsewhere } = await planHarness(t, { 1: { title: "Hall" } });
  map.showTab(true);
  const castle = (await map.addPlannedRoom(null, "Castle", "Old.", ""))!;
  await nextTick();
  const edit = map.beginPlanEdit(castle)!;
  edit.brief.draft = "Typed for the castle.";
  await elsewhere((rooms) => void (rooms[castle]!.description = "The Agent's."));
  await map.commitPlanField(edit, "brief");
  assert.equal(edit.brief.conflict, "The Agent's.");
  assert.equal(await map.removePlannedRoom(castle), true);
  await nextTick();
  assert.equal(map.unsavedText.value, undefined);
  assert.equal(await map.addPlannedRoom(null, "Cavern", "Dark.", ""), castle);
  await nextTick();
  // The deleted room's card goes only now, and gives its texts back.
  await map.commitPlanField(edit, "brief");
  assert.equal(plan()[castle]!.description, "Dark.");
  assert.equal(map.beginPlanEdit(castle)!.brief.draft, "Dark.");
});

test("a room of the game keeps what is typed for it when Undo takes its entry out of the plan", async (t) => {
  const { map, project, plan } = await planHarness(
    t,
    { 2: { title: "Vault" } },
    {
      logics: {
        1: "if (isset(f5)) { assignn(v60, 1); load.pic(v60); draw.pic(v60); show.pic(); } return;",
      },
    },
  );
  map.showTab(true);
  await nextTick();
  const edit = map.beginPlanEdit(1)!;
  edit.brief.draft = "A quiet hall.";
  await map.commitPlanField(edit, "brief");
  assert.equal(plan()["1"]!.description, "A quiet hall.");
  await project.undo();
  await nextTick();
  // The card is still on screen, and its field follows Undo.
  map.syncPlanEdit(edit);
  assert.equal(plan()["1"], undefined);
  assert.equal(edit.brief.draft, "");
  edit.brief.draft = "A loud hall.";
  await map.commitPlanField(edit, "brief");
  assert.equal(plan()["1"]!.description, "A loud hall.");
});

test("a built room that the hero never saw keeps what is typed for it after a look at Play's map", async (t) => {
  const { map, project, plan, elsewhere } = await planHarness(t, { 1: { title: "Hall" } });
  await project.submit({
    proposal: project.model.propose(project.model.capture(), "Vault", [
      { key: "logic:2", content: "return;" },
    ]),
    label: "Vault",
    origin: "logic",
    author: "creator",
  });
  map.showTab(true);
  await nextTick();
  const edit = map.beginPlanEdit(2)!;
  edit.title.draft = "Vault";
  await map.commitPlanField(edit, "title");
  edit.brief.draft = "Gold and dust.";
  await elsewhere((rooms) => void (rooms["2"]!.description = "The Agent's."));
  await map.commitPlanField(edit, "brief");
  assert.equal(map.unsavedText.value, 2);
  map.showTab(false);
  map.openMap();
  map.closeMap();
  for (let step = 0; step < 2; step++) {
    await project.undo();
    await nextTick();
  }
  assert.equal(plan()["2"], undefined);
  map.showTab(true);
  await nextTick();
  assert.equal(map.beginPlanEdit(2)!.brief.draft, "Gold and dust.");
  assert.equal(map.unsavedText.value, 2);
});

test("a Playing note that is on its way is not added a second time", async (t) => {
  const { map, project, plan } = await planHarness(t, { 2: { title: "Vault" } });
  map.showTab(true);
  map.setNote(2, "Try the lamp here");
  const steps = () => project.history.capture().commits.length;
  const before = steps();
  await Promise.all([map.addNoteToRoom(2), map.addNoteToRoom(2)]);
  assert.equal(plan()["2"]!.description, "Try the lamp here");
  assert.equal(steps(), before + 1);
  map.setNote(2, "Again");
  assert.equal(await map.addNoteToRoom(2), true, "the next note goes in as usual");
});

test("a new room never takes the number of a room that LOGIC leads to", async (t) => {
  const { map, project, plan } = await planHarness(
    t,
    { 1: { title: "Hall" } },
    { logics: { 1: "new.room(2); return;" } },
  );
  map.showTab(true);
  await nextTick();
  assert.equal(project.model.capture().read("logic:2"), undefined, "nobody made room 2 yet");
  const tower = (await map.addPlannedRoom(2, "Tower", "", "up"))!;
  assert.notEqual(tower, 2);
  assert.deepEqual(plan()["2"], {
    title: "Room 2",
    titleIsDefault: true,
    description: "",
    exits: { up: tower },
  });
  assert.equal(plan()[tower]!.title, "Tower");
});

test("a room keeps the name from its PICTURE when the plan gets its entry", async (t) => {
  const { map, project, plan } = await planHarness(
    t,
    { 2: { title: "Cellar" } },
    {
      logics: {
        1: "if (isset(f5)) { assignn(v60, 1); load.pic(v60); draw.pic(v60); show.pic(); } return;",
      },
    },
  );
  await project.submit({
    proposal: project.model.propose(project.model.capture(), "Picture", [
      { key: "picture:1", content: "# Meadow: a cottage and a tree.\nvis 1\nfill 0,0\nend\n" },
    ]),
    label: "Picture",
    origin: "picture",
    author: "creator",
  });
  map.showTab(true);
  await nextTick();
  assert.equal(await map.addPlannedExit(2, "up", 1), true);
  assert.equal(plan()["1"]!.title, "Meadow");
  assert.equal(plan()["1"]!.titleIsDefault, true, "nobody typed it, so the field stays empty");
  assert.equal(map.beginPlanEdit(1)!.title.draft, "");
});

test("a Playing note is added to What happens here as one step, and is empty then", async (t) => {
  let status: "committed" | "refused" = "committed";
  const { map, project, plan } = await planHarness(
    t,
    { 2: { title: "Vault", description: "Dark." }, 3: { title: "Attic" } },
    { admit: async () => ({ ...COMMITTED, status }) },
  );
  map.showTab(true);
  map.setNote(2, "Try the lamp here");
  map.setNote(3, "Dusty");
  const edit = map.beginPlanEdit(2)!;
  const steps = () => project.history.capture().commits.length;
  const before = steps();
  assert.equal(await map.addNoteToRoom(2), true);
  assert.equal(plan()["2"]!.description, "Dark.\nTry the lamp here");
  assert.equal(steps(), before + 1);
  assert.equal(map.noteFor(2), "");
  map.syncPlanEdit(edit);
  assert.equal(edit.brief.draft, "Dark.\nTry the lamp here");
  await map.addNoteToRoom(3);
  assert.equal(plan()["3"]!.description, "Dusty", "no empty line before the first text");

  await project.submit({
    proposal: project.model.propose(project.model.capture(), "Door", [
      { key: "logic:1", content: "new.room(250); return;" },
    ]),
    label: "Door",
    origin: "logic",
    author: "creator",
  });
  await project.setRoomGeneration(true);
  status = "refused";
  map.setNote(2, "Ask the guard");
  assert.equal(await map.addNoteToRoom(2), false);
  assert.equal(map.noteFor(2), "Ask the guard", "a note stays until it is in the project");
});

test("a room that the game has without a plan is edited like any other", async (t) => {
  const { map, state, plan } = await planHarness(t, { 1: { title: "Hall" } });
  state.roomJournal.push(visit(210), visit(211));
  await nextTick();
  map.showTab(true);
  assert.equal(map.beginPlanEdit(212), null, "a room that is nowhere has no texts");
  const edit = map.beginPlanEdit(210)!;
  assert.deepEqual([edit.title.draft, edit.brief.draft], ["", ""]);
  assert.equal(plan()["210"], undefined, "looking changes nothing");
  edit.brief.draft = "A storm.";
  edit.title.draft = "Harbor";
  assert.equal(map.unsavedText.value, 210);
  // The text goes in first and gives the room its entry, whose name is only the number.
  await Promise.all([map.commitPlanField(edit, "brief"), map.commitPlanField(edit, "title")]);
  assert.deepEqual(plan()["210"], { title: "Harbor", description: "A storm.", exits: {} });
  assert.equal(edit.title.conflict, null);
  assert.equal(map.unsavedText.value, undefined);
  assert.equal(await map.addPlannedExit(1, "east", 211), true);
  assert.equal(plan()["211"]!.titleIsDefault, true);
  assert.equal(map.beginPlanEdit(211)!.title.draft, "");
});

test("an exit that leads to another room by now is not removed", async (t) => {
  const { map, plan, elsewhere } = await planHarness(t, {
    1: { title: "Hall", exits: { north: 2 } },
    2: { title: "Vault" },
    3: { title: "Attic" },
  });
  map.showTab(true);
  const theirs = elsewhere((rooms) => void (rooms["1"]!.exits["north"] = 3));
  const mine = map.removePlannedExit(1, "north", 2);
  await theirs;
  assert.equal(await mine, false);
  assert.deepEqual(plan()["1"]!.exits, { north: 3 });
  assert.equal(map.planError.value, "Exit “north” leads to room 3 now. It is still there.");
  assert.equal(await map.removePlannedExit(1, "north", 3), true);
  assert.deepEqual(plan()["1"]!.exits, {});
});

test("a room that is being built stays in the plan, and no other room gets its number", async (t) => {
  const built = Promise.withResolvers<void>();
  const { map, plan, elsewhere } = await planHarness(
    t,
    { 1: { title: "Hall", exits: { east: 200 } }, 200: { title: "Castle" } },
    { buildRoomFromMap: () => built.promise },
  );
  map.showTab(true);
  const castle = (await map.addPlannedRoom(null, "Castle", "", ""))!;
  const building = map.buildPlannedRoom(castle);
  assert.equal(await map.removePlannedRoom(castle), false);
  assert.equal(
    map.planError.value,
    `Room ${castle} is being built. Stop that first, then delete the room.`,
  );
  assert.equal(plan()[castle]?.title, "Castle");
  // Undo or the Agent can still take it out of the plan.
  await elsewhere((rooms) => void delete rooms[castle]);
  const cavern = await map.addPlannedRoom(null, "Cavern", "", "");
  assert.notEqual(cavern, castle);
  built.resolve();
  await building;
  assert.equal(await map.addPlannedRoom(null, "Cellar", "", ""), castle);
});

test("a plan edit goes in while the game stands still, and after an Update that waits for the game", async (t) => {
  const game = Promise.withResolvers<typeof COMMITTED>();
  let asked = 0;
  const { map, project, plan } = await planHarness(
    t,
    { 1: { title: "Hall" } },
    {
      admit: () => {
        asked++;
        return game.promise;
      },
    },
  );
  map.showTab(true);
  // At a breakpoint or on a message the game answers nothing.
  const tower = await map.addPlannedRoom(1, "Tower", "", "up");
  assert.equal(asked, 0, "the plan is no part of the running game");
  const update = project.submit({
    proposal: project.model.propose(project.model.capture(), "Mine", [
      { key: "logic:240", content: "return;\n" },
    ]),
    label: "Mine",
    origin: "logic",
    author: "creator",
  });
  const cellar = map.addPlannedRoom(1, "Cellar", "", "down");
  game.resolve(COMMITTED);
  await update;
  const down = await cellar;
  assert.deepEqual(plan()["1"]!.exits, { up: tower, down });
  assert.equal(project.model.capture().read("logic:240")?.content, "return;\n");
});

test("a map edit that storage refuses stays in the project, which says so and tries again", async (t) => {
  const { map, project, stored } = await planHarness(t, { 1: { title: "Hall" } });
  await project.flush();
  map.showTab(true);
  const free = fillStorage(t);
  const room = await map.addPlannedRoom(1, "Tower", "", "up");
  await assert.rejects(project.flush(), /Could not save\. Retry/);
  assert.equal(project.saveStatus().state, "failed");
  assert.equal(project.saveStatus().message, "Could not save. Retry");
  assert.equal(map.plannedEntry(room!)?.title, "Tower", "the map shows what the project has");
  assert.equal(map.planError.value, "", "the map has no second notice");
  free();
  await project.retry();
  assert.equal((await stored())[room!]!.title, "Tower");
});

test("a Playing note stays until storage has the room's text, and is not added twice", async (t) => {
  const { map, project, plan } = await planHarness(t, { 2: { title: "Cellar" } });
  map.showTab(true);
  await project.flush();
  map.setNote(2, "Try the lamp here");
  const free = fillStorage(t);
  await map.addNoteToRoom(2);
  assert.equal(plan()["2"]!.description, "Try the lamp here");
  assert.equal(map.noteFor(2), "Try the lamp here", "nothing else has it after a reload");
  free();
  await project.retry();
  await map.addNoteToRoom(2);
  assert.equal(plan()["2"]!.description, "Try the lamp here");
  assert.equal(map.noteFor(2), "");
});

test("a text stays in its field when the project refuses the edit, and the map says that it is not saved", async (t) => {
  let status: "committed" | "refused" = "refused";
  const { map, project, plan } = await planHarness(
    t,
    { 1: { title: "Hall" } },
    { admit: async () => ({ ...COMMITTED, status }) },
  );
  // With AI rooms on, the next change makes this LOGIC playable, so the game is asked again.
  await project.submit({
    proposal: project.model.propose(project.model.capture(), "Door", [
      { key: "logic:1", content: "new.room(250); return;" },
    ]),
    label: "Door",
    origin: "logic",
    author: "creator",
  });
  await project.setRoomGeneration(true);
  map.showTab(true);
  const edit = map.beginPlanEdit(1)!;
  edit.title.draft = "Parlor";
  await map.commitPlanField(edit, "title");
  assert.equal(map.planError.value, "This change was not saved. Try again.");
  assert.equal(plan()["1"]!.title, "Hall");
  map.showTab(false);
  map.showTab(true);
  const again = map.beginPlanEdit(1)!;
  assert.deepEqual([again.title.draft, again.title.conflict], ["Parlor", null]);
  status = "committed";
  await map.commitPlanField(again, "title");
  assert.equal(map.planError.value, "");
  assert.equal(plan()["1"]!.title, "Parlor");
});

test("a page that closes before its map edit is saved finds the edit again", async (t) => {
  const first = await planHarness(t, { 1: { title: "Hall" } });
  await first.project.flush();
  first.map.showTab(true);
  const free = fillStorage(t);
  const room = await first.map.addPlannedRoom(1, "Tower", "", "up");
  assert.equal(first.project.saveStatus().state, "pending");
  first.project.dispose();
  free();
  const again = await planHarness(t, {}, { projectId: first.game.projectId! });
  again.map.showTab(true);
  assert.equal(again.map.plannedEntry(room!)?.title, "Tower");
  assert.equal((await again.stored())["1"]!.exits["up"], room);
});

test("a map edit never writes over the plan that another tab saved", async (t) => {
  const { map, project, game } = await planHarness(t, { 1: { title: "Hall" } });
  await project.flush();
  const { data } = await storedGame(game.projectId!);
  const theirs = writeProjectWorkspace({
    ...readProjectWorkspace(data.workspace!),
    world: JSON.stringify({ rooms: { 1: { title: "Theirs", description: "", exits: {} } } }),
  });
  assert.equal(
    await saveAuthoredGame(game.projectId!, {
      ...data,
      projectHistory: undefined,
      workspace: theirs,
    }),
    true,
  );
  map.showTab(true);
  await map.addPlannedRoom(1, "Cellar", "", "down");
  await assert.rejects(project.flush(), /Changed in another tab/);
  assert.equal(project.saveStatus().state, "conflict");
  assert.deepEqual((await storedGame(game.projectId!)).data.workspace, theirs);
  // This tab is behind now, and the next edit says why beside the room.
  assert.equal(await map.addPlannedExit(1, "back", 1), false);
  assert.match(map.planError.value, /Changed in another tab/);
});

test("a built room and a visited room cannot be removed from the plan", async (t) => {
  const { map, state, project, plan } = await planHarness(t, {
    1: { title: "Hall", exits: { up: 200, down: 201 } },
    200: { title: "Vault" },
    201: { title: "Cellar" },
  });
  assert.ok(project.model.capture().read("logic:1"));
  state.roomJournal.push(visit(200));
  await nextTick();
  map.showTab(true);
  assert.equal(await map.removePlannedRoom(1), false);
  assert.match(map.planError.value, /already built/);
  assert.equal(await map.removePlannedRoom(200), false);
  assert.match(map.planError.value, /keeps visited rooms/);
  assert.equal(await map.removePlannedRoom(201), true);
  assert.equal(map.planError.value, "");
  assert.deepEqual(plan()["1"]!.exits, { up: 200 });
});

test("Build this room names the room to come from, and says only the sentence when it fails", async (t) => {
  const builds: unknown[] = [];
  const { map } = await planHarness(
    t,
    { 2: { title: "Landing", exits: { north: 200 } }, 200: { title: "Vault" } },
    {
      buildRoomFromMap: async (room, here) => {
        builds.push([room, here]);
        if (builds.length === 2) throw new AgentCandidateError("The room does not fit.", []);
      },
    },
  );
  map.showTab(true);
  map.selected.value = 200;
  await map.buildPlannedRoom(200);
  assert.deepEqual(builds, [[200, -1]]);
  assert.equal(map.planError.value, "");
  await map.buildPlannedRoom(200);
  assert.equal(map.planError.value, "The room does not fit.");
  assert.equal(map.buildingRoom.value, undefined);
});

const VAULT: Rooms = { 1: { title: "Hall" }, 200: { title: "Vault" } };

test("a build that fails says so where the creator is", async (t) => {
  const builds: PromiseWithResolvers<void>[] = [];
  const { map, state } = await planHarness(t, VAULT, {
    buildRoomFromMap: () => {
      const build = Promise.withResolvers<void>();
      builds.push(build);
      return build.promise;
    },
  });
  const fail = async (meanwhile: () => void) => {
    const building = map.buildPlannedRoom(200);
    await nextTick();
    assert.equal(map.buildingRoom.value, 200);
    meanwhile();
    builds.at(-1)!.reject(new Error("The running game could not load the room."));
    await building;
    assert.equal(map.buildingRoom.value, undefined);
  };
  map.showTab(true);
  map.selected.value = 200;
  await fail(() => {});
  assert.equal(map.planError.value, "The running game could not load the room.");
  await fail(() => (map.selected.value = 1));
  assert.equal(
    map.planError.value,
    "Room 200 was not built. The running game could not load the room.",
  );
  assert.equal(state.powerUp.open, false, "the map says it");
  map.selected.value = 200;
  assert.equal(map.planError.value, "", "and no longer once another room shows");

  // Another tab covers the map, so the Agent says it.
  await fail(() => map.showTab(false));
  assert.equal(state.powerUp.open, true);
  assert.equal(state.powerUp.busy, false);
  assert.match(state.powerUp.error, /could not load the room/);
});

test("a build that waits for the player is told from one that goes on", async (t) => {
  const build = Promise.withResolvers<void>();
  const { map, state } = await planHarness(t, VAULT, { buildRoomFromMap: () => build.promise });
  map.showTab(true);
  const building = map.buildPlannedRoom(200);
  assert.equal(map.buildWaits.value, false);
  state.agentTask = { status: "paused" } as EngineState["agentTask"];
  assert.equal(map.buildWaits.value, true);
  // Continue, and the finished room cannot be saved: it waits for Retry.
  state.agentTask = { status: "idle" } as EngineState["agentTask"];
  assert.equal(map.buildWaits.value, false);
  state.roomGeneration = { room: 200, busy: false, error: "Not saved." };
  assert.equal(map.buildWaits.value, true);
  state.roomGeneration = null;
  build.resolve();
  await building;
  assert.equal(map.buildWaits.value, false);
});

test("a built room that waits to be saved is no failed build", async (t) => {
  const save = Promise.withResolvers<void>();
  const { map, state, game } = await planHarness(t, VAULT, {
    buildRoomFromMap: () => save.promise,
  });
  map.showTab(true);
  const building = map.buildPlannedRoom(200);
  map.showTab(false);
  const container = createContainer();
  container.putResource("logic", 200, assembleLogic("return;", { dictionary: new Map() }).payload);
  Object.assign(game, { files: Object.fromEntries(container.files), revision: "with-room-2" });
  save.reject(new Error("Could not save. Retry"));
  await building;
  // The game's own bar says it, with Retry.
  assert.equal(state.powerUp.open, false);

  // On the map the room says it, until the map comes back.
  map.showTab(true);
  await map.buildPlannedRoom(200);
  assert.match(map.planError.value, /Could not save/);
  map.showTab(false);
  map.showTab(true);
  assert.equal(map.planError.value, "");
});

test("edge notes persist through the sidecar", async () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => values.set(k, v),
  };
  const first = makeHarness(storage);
  await first.boot();
  first.map.setExitNote(1, 2, "east", "the bridge is out at night");
  first.map.setNote(2, "moody vault");

  const second = makeHarness(storage);
  await second.boot();
  assert.deepEqual(second.map.exitNotes(1), [
    { to: 2, label: "east", note: "the bridge is out at night" },
  ]);
  assert.equal(second.map.noteFor(2), "moody vault");
});

test("a live map export is detached and structured-cloneable", async () => {
  const { map, notice, boot } = makeHarness();
  await boot();
  notice({ to: 1, cause: "boot", gained: [3], lost: [4] });
  notice({ from: 1, to: 2, cause: "logic", history: { segment: "s-map", seq: 2, tick: 8 } });
  await nextTick();
  map.moveNode(2, 100, 200);
  map.setNote(2, "The silver door");
  const snapshot = map.storedSidecar(installedProgressLocator("test-game", testRevision("rev-1"))!);
  assert.deepEqual(structuredClone(snapshot), snapshot);
  assert.equal(snapshot.journal.at(-1)?.to, 2);
  assert.deepEqual(snapshot.layout["2"], { x: 100, y: 200 });
});

test("editing an exported map cannot change the live journal or layout", async () => {
  const { map, notice, boot } = makeHarness();
  await boot();
  notice({ to: 1, cause: "boot", gained: [3], lost: [4] });
  notice({ from: 1, to: 2, cause: "logic", history: { segment: "s-map", seq: 2, tick: 8 } });
  await nextTick();
  map.moveNode(2, 100, 200);
  const snapshot = map.exportSidecar();
  (snapshot.journal[0]!.gained as number[])[0] = 99;
  snapshot.journal[1]!.history!.tick = 999;
  snapshot.layout["2"]!.x = 999;
  (snapshot.discovered.edges[0]! as { count: number }).count = 999;
  const live = map.exportSidecar();
  assert.deepEqual(live.journal[0]!.gained, [3]);
  assert.equal(live.journal[1]!.history!.tick, 8);
  assert.equal(live.layout["2"]!.x, 100);
  assert.equal(live.discovered.edges[0]!.count, 1);
});

for (const [way, wake] of Object.entries({
  "gives the game up": ({ map }) => map.handOver(),
  "closes its game": async ({ state }) => {
    state.phase = "idle";
    await nextTick();
  },
  "takes a room visit that waited": async ({ map, notice }) => {
    notice({ to: 2 });
    await nextTick();
    assert.equal(map.unsaved.value, true, "the map says that this tab's part is not saved");
  },
  "tries a refused write again": ({ retry }) => retry(),
} satisfies Record<string, (older: ReturnType<typeof makeHarness> & { retry(): void }) => unknown>))
  test(`the map that a newer tab wrote stays when the older tab wakes and ${way}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const stored = new Map<string, string>();
    let full = false;
    const storage = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (full) throw new Error("quota");
        stored.set(key, value);
      },
    };
    const [older, newer] = [makeHarness(storage), makeHarness(storage)];
    await older.boot();
    older.map.setNote(1, "Old gate");
    full = way.includes("refused");
    if (full) older.map.setNote(1, "Older gate");
    full = false;

    // The older tab slept past the handoff wait; the newer tab opens and writes.
    await newer.boot();
    newer.map.setNote(1, "New locked gate");
    newer.map.setNote(2, "Cellar stairs");
    newer.map.setExitNote(1, 2, "east", "Watch for the guard");
    newer.map.moveNode(2, 300, 400);

    await wake({ ...older, retry: () => t.mock.timers.tick(4000) });

    const fresh = makeHarness(storage);
    await fresh.boot();
    assert.equal(fresh.map.noteFor(1), "New locked gate");
    assert.equal(fresh.map.noteFor(2), "Cellar stairs");
    assert.equal(fresh.map.exitNotes(1)[0]?.note, "Watch for the guard");
    assert.deepEqual(fresh.map.positionFor(2), { x: 300, y: 400 });
  });

test("the map goes on in the creator's copy of a ready-made game", async () => {
  const stored = new Map<string, string>();
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  };
  const first = makeHarness(storage);
  await first.boot();
  first.map.setNote(1, "Gate");
  const copy = {
    installed: false,
    projectId: testProjectId("own-copy"),
    historyLifetime: "initial",
    // Saves stay with the ready-made game until the changed game runs.
    retainedProgressTarget: { target: resolveProgressTarget(first.game), lifetime: undefined },
  };
  Object.assign(first.game, copy);
  first.map.followCopy();
  first.map.setNote(2, "My cellar");
  first.map.moveNode(2, 300, 400);
  delete first.game.retainedProgressTarget;
  first.map.setNote(3, "My attic");

  const again = makeHarness(storage);
  Object.assign(again.game, copy, { retainedProgressTarget: undefined });
  await again.boot();
  assert.deepEqual([1, 2, 3].map(again.map.noteFor), ["Gate", "My cellar", "My attic"]);
  assert.deepEqual(again.map.positionFor(2), { x: 300, y: 400 });
  const original = makeHarness(storage);
  await original.boot();
  assert.deepEqual(
    [1, 2, 3].map(original.map.noteFor),
    ["Gate", "", ""],
    "the original keeps its own",
  );
});

test("a tab that is alone still stores its last visit when it gives the game up", async () => {
  const stored = new Map<string, string>();
  let writesAllowed = true;
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (!writesAllowed) throw new DOMException("quota", "QuotaExceededError");
      stored.set(key, value);
    },
  };
  const tab = makeHarness(storage);
  await tab.boot();
  tab.notice({ to: 1, cause: "boot", cycle: 1 });
  await nextTick();
  // A visit whose write failed earlier still lands when handOver flushes.
  writesAllowed = false;
  tab.notice({ to: 2, from: 1, cause: "edge", edge: "right", cycle: 2 });
  await nextTick();
  assert.equal(tab.map.unsaved.value, true);
  writesAllowed = true;
  tab.map.handOver();
  tab.state.phase = "idle";
  await nextTick();

  const reopened = makeHarness(storage);
  await reopened.boot();
  assert.equal(reopened.map.journal.at(-1)?.to, 2);

  // A pending visit not yet drained before unload also lands when alone.
  reopened.notice({ to: 3, from: 2, cause: "edge", edge: "right", cycle: 3 });
  reopened.state.phase = "idle";
  await nextTick();

  const afterUnload = makeHarness(storage);
  await afterUnload.boot();
  assert.equal(afterUnload.map.journal.at(-1)?.to, 3);
});

test("handOver skips writing when reading storage fails", async () => {
  const stored = new Map<string, string>();
  let failReads = false;
  let writes = 0;
  const storage = {
    getItem: (key: string) => {
      if (failReads) throw new Error("Storage read failed");
      return stored.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      writes++;
      stored.set(key, value);
    },
  };
  const tab = makeHarness(storage);
  await tab.boot();
  tab.map.setNote(1, "Keep");
  const writesBefore = writes;
  failReads = true;
  tab.map.handOver();
  assert.equal(writes, writesBefore);
});

test("a map edit refused after its game closed says nothing in the next game", async (t) => {
  const game = Promise.withResolvers<typeof COMMITTED>();
  const { map, state, project, close } = await planHarness(t, VAULT, { admit: () => game.promise });
  map.showTab(true);
  void project.submit({
    proposal: project.model.propose(project.model.capture(), "Mine", [
      { key: "logic:240", content: "return;\n" },
    ]),
    label: "Mine",
    origin: "logic",
    author: "creator",
  });
  const edit = map.addPlannedRoom(1, "Tower", "", "up");
  close();
  state.phase = "idle";
  await nextTick();
  state.phase = "running";
  await nextTick();
  game.resolve(COMMITTED);
  assert.equal(await edit, undefined);
  assert.equal(map.planError.value, "");
});
