import { installIndexedDbFixture } from "./indexedDbFixture.ts";
installIndexedDbFixture();
import { openProjectSession } from "../src/project/projectSession.ts";
import { requireProjectId } from "../../src/gameIdentity.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ProjectModel,
  StaleProposalError,
  type ProjectProposal,
  type ProjectSnapshot,
} from "../../src/authoring/projectModel.ts";
import type { ProjectChange } from "../../src/authoring/projectContent.ts";
import { captureAgentWorkspace } from "../../src/authoring/projectAgentCandidate.ts";
import { createStarterProject } from "../../src/authoring/starterProject.ts";
import {
  readProjectDocuments,
  compileProjectDocuments,
} from "../../src/authoring/projectDocuments.ts";
import { projectDictionary } from "../../src/authoring/projectLogicText.ts";
import { openContainer } from "../../src/container/container.ts";
import { disassembleLogic } from "../../src/logic/disassembler.ts";
import { sha256Hex } from "../../src/crypto.ts";
import { parseGameTests } from "../../src/agent/gameTestFormat.ts";
import { executeAgentTool } from "../../src/agent/tools.ts";
import { submitAgentState, validateAgentState } from "../src/agent/projectTurn.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";

const document = (tests: readonly unknown[]) =>
  JSON.stringify({ format: "monotio.agi.tests.v2", tests });
const entry = (name: string, room = 1) => ({ name, room, steps: [] });
function fixture(
  extra: Record<string, string> = {},
  tests: readonly unknown[] = [entry("Echo"), entry("Change")],
  damaged: { readonly view?: Uint8Array; readonly logic?: Uint8Array } = {},
) {
  const starter = openContainer(createStarterProject("starter").files());
  if (damaged.view) starter.putResource("view", 9, damaged.view);
  if (damaged.logic) starter.putResource("logic", 10, damaged.logic);
  const files = Object.fromEntries(starter.files);
  const documents = {
    ...readProjectDocuments({ files, profileId: "2.936" }).documents,
    tests: document(tests),
    ...extra,
  };
  const build = compileProjectDocuments({ files, documents, profileId: "2.936" });
  const model = new ProjectModel({ documents, build, digest: sha256Hex });
  const base = model.capture();
  const state = captureAgentWorkspace({
    documents: base.documents(),
    files,
    profileId: "2.936",
  }).openToolState().state;
  const apply = (proposal: ProjectProposal) => model.apply(model.issueApplication(proposal));
  const save = (tests: readonly unknown[]) =>
    apply(
      model.propose(model.capture(), "Creator tests", [{ key: "tests", content: document(tests) }]),
    );
  const session = {
    model,
    allowMissingRooms: true,
    submit: async ({ proposal }: { proposal: ProjectProposal }) => {
      apply(proposal);
      return { status: "committed", diagnostics: [] };
    },
  } as unknown as ProjectSession;
  return { model, base, state, session, apply, save };
}

/** A project session with its real queue, history and admission; the game takes every change. */
function openRealSession(id: string, base: ProjectSnapshot): ProjectSession {
  return openProjectSession({
    data: {
      projectId: requireProjectId(id),
      title: "Tests",
      authoredAt: "",
      files: Object.fromEntries(base.lastAdmissibleBuild!.files()),
      words: [],
      workspace: writeProjectWorkspace(base.documents()),
      roomGeneration: true,
    },
    lifetime: "test",
    admission: {
      runToken: "test",
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 0,
      }),
    },
    write: async (request) => ({
      commitId: request.commitId,
      workspaceId: request.workspaceId,
      candidateHash: "a",
      documents: request.documents,
      saved: {
        ...request.expected!,
        generation: request.expected!.generation + 1,
        buildId: request.buildId,
      },
    }),
  });
}

for (const retry of [false, true])
  test(`Tests merge by name: background Agent ${retry ? "retries stale proposals over the latest names" : "preserves creator edits during its turn"}`, async () => {
    const f = fixture();
    executeAgentTool(f.state, "write_game_tests", {
      mode: "replace",
      names: null,
      tests: [entry("Echo"), entry("Change"), entry("Added")],
    });
    f.save([entry("Echo", 3), entry("Change", 4), entry("Creator")]);
    let attempts = 0;
    f.session.submit = async ({ proposal }) => {
      if (retry && attempts++ === 0) {
        f.save([entry("Echo", 5), entry("Change", 6), entry("Creator"), entry("During queue")]);
        throw new StaleProposalError("Project changes are stale.");
      }
      f.apply(proposal);
      return { status: "committed", diagnostics: [] };
    };
    await submitAgentState({
      session: f.session,
      base: f.base,
      state: f.state,
      profileId: "2.936",
      label: "Tests",
    });
    const tests = JSON.parse(String(f.model.capture().read("tests")!.content)).tests;
    assert.deepEqual(
      tests.map((test: { name: string; room: number }) => [test.name, test.room]),
      retry
        ? [
            ["Echo", 5],
            ["Change", 6],
            ["Creator", 1],
            ["During queue", 1],
            ["Added", 1],
          ]
        : [
            ["Echo", 3],
            ["Change", 4],
            ["Creator", 1],
            ["Added", 1],
          ],
    );
  });

test("a game change made meanwhile refuses every Agent result that is not a finished room", async () => {
  const f = fixture();
  executeAgentTool(f.state, "write_game_tests", {
    mode: "replace",
    names: null,
    tests: [entry("Added")],
  });
  f.apply(
    f.model.propose(f.model.capture(), "Game edit", [
      { key: "notes", content: "Creator game note" },
    ]),
  );
  await assert.rejects(
    submitAgentState({
      session: f.session,
      base: f.base,
      state: f.state,
      profileId: "2.936",
      label: "Tests",
    }),
    /project changed/,
  );
});

const AT_MAP = { atDoor: false };
const DRAW = "vis 3\nfill 0,0\nend\n";
const enter = (text: string) =>
  `if (isset(f5)) {\n  load.pic(v0);\n  draw.pic(v0);\n  show.pic();\n  print("${text}");\n}\nreturn;\n`;
/** The world as the map and the Agent write it. */
const world = (rooms: Record<string, unknown>, rest: Record<string, unknown> = {}) =>
  JSON.stringify({ rooms, facts: {}, quests: {}, ...rest });

/** A project with a finished room 2 that waits to go in, and what the creator does meanwhile. */
function finishedRoom(
  id: string,
  extra: Record<string, string> = {},
  tests: readonly unknown[] = [],
  damaged: { readonly view?: Uint8Array; readonly logic?: Uint8Array } = {},
) {
  const f = fixture(
    {
      world: world({ 1: { title: "Meadow", description: "Green.", exits: {} } }),
      "logic:9": "return;\n",
      ...extra,
    },
    tests,
    damaged,
  );
  const session = openRealSession(id, f.base);
  const base = session.model.capture();
  const tool = (name: string, args: Record<string, unknown>) => {
    const result = executeAgentTool(f.state, name, args);
    assert.equal(result.success, true, JSON.stringify(result));
  };
  tool("write_picture", { room: 2, source: DRAW });
  tool("write_logic", { room: 2, source: enter("The hall.") });
  const plan = { num: 2, title: "Hall", description: "A long hall.", exits: [] };
  tool("update_plan", { rooms: [plan], facts: [], quests: [] });
  const read = (key: string) => session.model.capture().read(key)?.content;
  return {
    session,
    tool,
    read,
    /** A LOGIC as the game runs it, with every flag and variable by its number. */
    running: (logic: number) => {
      const files = session.model.capture().lastAdmissibleBuild!.files();
      const payload = openContainer(files).getResource("logic", logic)!;
      return disassembleLogic(payload, { dictionary: new Map() });
    },
    rooms: () =>
      (JSON.parse(String(read("world"))) as { rooms: Record<string, { description: string }> })
        .rooms,
    creator: (...changes: ProjectChange[]) =>
      session.submit({
        proposal: session.model.propose(session.model.capture(), "Creator", changes),
        label: "Creator",
        author: "creator",
        origin: "guided",
      }),
    land: async (
      how: { atDoor: boolean; checkOnly?: boolean } = AT_MAP,
      changes: readonly ProjectChange[] = validateAgentState(base, f.state, "2.936", true),
    ) => {
      const room = { changes, ...how };
      return submitAgentState({
        session,
        base,
        state: f.state,
        profileId: "2.936",
        label: "Hall",
        room,
      });
    },
  };
}

test("a finished room goes in beside a change to another part, and Undo takes back the room alone", async () => {
  const { session, creator, land, read, rooms } = finishedRoom("room-beside");
  try {
    await session.ready;
    const plan = JSON.parse(String(read("world"))) as { rooms: Record<string, unknown> };
    const launches = [{ id: "start", name: "Start", room: 1 }];
    await creator(
      { key: "logic:3", content: enter("The creator's own room.") },
      { key: "picture:3", content: DRAW },
      {
        key: "world",
        content: world(
          { ...plan.rooms, 1: { title: "Meadow", description: "Blue.", exits: {} } },
          { launches },
        ),
      },
    );
    assert.equal((await land())?.status, "committed");
    assert.match(String(read("logic:2")), /The hall\./);
    assert.match(String(read("logic:3")), /creator's own room/);
    assert.equal(rooms()["1"]!.description, "Blue.", "the plan keeps the creator's text");
    assert.equal(rooms()["2"]!.description, "A long hall.", "the plan has the room's text too");
    assert.deepEqual(JSON.parse(String(read("world"))).launches, launches);
    await session.undo();
    assert.equal(read("logic:2"), undefined);
    assert.equal(rooms()["2"], undefined);
    assert.match(String(read("logic:3")), /creator's own room/);
    assert.equal(rooms()["1"]!.description, "Blue.");
  } finally {
    session.dispose();
  }
});

/** A stored Launch without a scene of its own. */
const launches = (room: number, id: string, name: string) => ({
  [room]: { entries: [{ id, name }] },
});
for (const [what, mine] of [
  ["changed the plan", world({ 1: { title: "Meadow", description: "Blue.", exits: {} } })],
  [
    "added a Launch to another room",
    world(
      { 1: { title: "Meadow", description: "Green.", exits: {} } },
      { launches: launches(1, "mine", "At the gate") },
    ),
  ],
  [
    "planned the same room",
    world({
      1: { title: "Meadow", description: "Green.", exits: {} },
      2: { title: "Hall", description: "A long hall.", exits: {} },
    }),
  ],
  [
    "has a damaged list",
    world(
      { 1: { title: "Meadow", description: "Green.", exits: {} } },
      { launches: { "01": { entries: "lost" } } },
    ),
  ],
] as const)
  test(`a finished room keeps the Launch that it brings when the creator ${what} meanwhile`, async () => {
    const f = finishedRoom(`room-launch-${what.replaceAll(" ", "-")}`);
    const saved = () => JSON.parse(String(f.read("world"))) as { launches?: object };
    try {
      await f.session.ready;
      const flags = [{ id: 70, value: true }];
      f.tool("configure_launch", { room: 2, action: "create", id: null, name: "Late", flags });
      await f.creator({ key: "world", content: mine });
      const before = saved();
      assert.equal((await f.land())?.status, "committed");
      assert.deepEqual(saved().launches, {
        ...before.launches,
        2: { entries: [{ id: "launch-1", name: "Late", flags: { 70: true } }] },
      });
      assert.equal(f.rooms()["1"]!.description, JSON.parse(mine).rooms[1].description);
      await f.session.undo();
      assert.deepEqual(saved(), before, "Undo takes back the room's Launch alone");
    } finally {
      f.session.dispose();
    }
  });

for (const [what, before, mine, change] of [
  ["each added one", [], [{ id: "mine", name: "Mine" }], { action: "create", id: "late" }],
  [
    "it opens with a Launch that the creator removed",
    [{ id: "gate", name: "Late" }],
    [],
    { action: "update", id: "gate", selected: true },
  ],
] as const)
  test(`a finished room waits when both changed the Launches of one room: ${what}`, async () => {
    const plan = (entries: readonly { id: string; name: string }[]) =>
      world(
        { 1: { title: "Meadow", description: "Green.", exits: {} } },
        entries.length ? { launches: { 1: { entries } } } : {},
      );
    const f = finishedRoom(`room-launch-both-${change.action}`, { world: plan(before) });
    try {
      await f.session.ready;
      f.tool("configure_launch", { room: 1, name: "Late", ...change });
      await f.creator({ key: "world", content: plan(mine) });
      const { documentId } = f.session.model.capture();
      await assert.rejects(f.land(), {
        message:
          "You and the room both changed World. Your version stays. Undo it and Retry, or discard.",
      });
      assert.equal(f.session.model.capture().documentId, documentId, "nothing of the room went in");
      await f.session.undo();
      assert.equal((await f.land())?.status, "committed");
      assert.match(String(f.read("world")), /"name":"Late"/);
    } finally {
      f.session.dispose();
    }
  });

test("a finished room goes in when both described the same room, and the creator's words stay", async () => {
  const f = finishedRoom("room-both-described");
  try {
    await f.session.ready;
    const plan = { num: 1, title: "Meadow", description: "The room's words.", exits: [] };
    f.tool("update_plan", { rooms: [plan], facts: [], quests: [] });
    await f.creator({
      key: "world",
      content: world({ 1: { title: "Meadow", description: "My words.", exits: {} } }),
    });
    assert.equal((await f.land())?.status, "committed");
    assert.equal(f.rooms()["1"]!.description, "My words.");
    assert.equal(f.rooms()["2"]!.description, "A long hall.");
  } finally {
    f.session.dispose();
  }
});

test("a finished room leaves a plan that already holds it as the creator wrote it", async () => {
  const f = finishedRoom("room-planned-already");
  try {
    await f.session.ready;
    // The creator planned the same hall, and a cellar.
    const mine = world({
      1: { title: "Meadow", description: "Green.", exits: {} },
      2: { title: "Hall", description: "A long hall.", exits: {} },
      3: { title: "Cellar", description: "Dark.", exits: {} },
    });
    await f.creator({ key: "world", content: mine });
    assert.equal((await f.land())?.status, "committed");
    assert.equal(f.read("world"), mine);
  } finally {
    f.session.dispose();
  }
});

test("a finished room waits over a plan that cannot be read, so it is never missing on the map", async () => {
  const f = finishedRoom("room-damaged-plan");
  try {
    await f.session.ready;
    await f.creator({ key: "world", content: "[]" });
    await assert.rejects(f.land(), /^Error: You and the room both changed World\./);
    assert.equal(f.read("logic:2"), undefined, "nothing of the room went in");
  } finally {
    f.session.dispose();
  }
});

test("a finished room waits when the creator changed the same part, and goes in once that change is undone", async () => {
  const { session, creator, land, read } = finishedRoom("room-same-part");
  try {
    await session.ready;
    // The creator made a room of their own with the same number.
    await creator({ key: "logic:2", content: enter("Mine.") }, { key: "picture:2", content: DRAW });
    const before = session.model.capture().documentId;
    await assert.rejects(
      land(),
      /^Error: You and the room both changed LOGIC 2\. Your version stays\. Undo it and Retry, or discard\.$/,
    );
    assert.equal(session.model.capture().documentId, before, "nothing of the room went in");
    // Another part changed between two tries.
    await session.undo();
    await creator({ key: "notes", content: "A note." });
    assert.equal((await land())?.status, "committed");
    assert.match(String(read("logic:2")), /The hall\./);
    assert.equal(read("notes"), "A note.");
  } finally {
    session.dispose();
  }
});

for (const [line, mine] of [
  ["another line", 'print("One");\nprint("Two");\nprint("My three");\nreturn;\n'],
  ["the same line", 'print("My one");\nprint("Two");\nprint("Three");\nreturn;\n'],
] as const)
  test(`a finished room that changed a LOGIC where the creator changed ${line} ${line === "another line" ? "goes in with both" : "waits"}`, async () => {
    const f = finishedRoom(`room-line-${line.length}`, {
      "logic:9": 'print("One");\nprint("Two");\nprint("Three");\nreturn;\n',
    });
    try {
      await f.session.ready;
      const source = 'print("The room\'s one");\nprint("Two");\nprint("Three");\nreturn;\n';
      f.tool("write_logic", { room: 9, source });
      await f.creator({ key: "logic:9", content: mine });
      if (line === "the same line") {
        await assert.rejects(f.land(), /^Error: You and the room both changed LOGIC 9\./);
        assert.deepEqual([f.read("logic:9"), f.read("logic:2")], [mine, undefined]);
        return;
      }
      assert.equal((await f.land())?.status, "committed");
      assert.equal(f.read("logic:9"), mine.replace("One", "The room's one"));
      assert.match(String(f.read("logic:2")), /The hall\./);
    } finally {
      f.session.dispose();
    }
  });

const bindings = (names: Record<string, readonly [kind: string, num: number]>) =>
  JSON.stringify(
    Object.fromEntries(Object.entries(names).map(([name, [kind, num]]) => [name, { kind, num }])),
  );
for (const who of ["room", "creator"] as const)
  test(`a finished room waits when the ${who} deleted Game state and the other side added a name to it`, async () => {
    const names = { door: ["flag", 60] } as const;
    const f = finishedRoom(`room-names-gone-${who}`, { bindings: bindings(names) });
    const added = bindings({ ...names, lamp: ["flag", 61] });
    const [theirs, mine] = who === "room" ? [null, added] : [added, null];
    try {
      await f.session.ready;
      await f.creator({ key: "bindings", content: mine });
      const { documentId } = f.session.model.capture();
      await assert.rejects(f.land(AT_MAP, [{ key: "bindings", content: theirs }]), {
        message:
          "You and the room both changed Game state. Your version stays. Undo it and Retry, or discard.",
      });
      assert.equal(f.session.model.capture().documentId, documentId, "the creator's version stays");
    } finally {
      f.session.dispose();
    }
  });
const reserve = (name: string, kind: string, id: number) => ({ bindings: null, name, kind, id });
const bothUse = (what: string) => ({
  message: `You and the room both use ${what}. Your version stays. Undo it and Retry, or discard.`,
});
const KINDS = {
  flag: { letter: "f", field: "flags", value: true, set: (it: string) => `set(${it});\n` },
  variable: {
    letter: "v",
    field: "vars",
    value: 1,
    set: (it: string) => `assignn(${it}, 1);\n`,
  },
} as const;

for (const kind of ["flag", "variable"] as const)
  for (const creator of ["its number", "a new name", "an older name"] as const)
    test(`a finished room takes another ${kind} when the creator started to use the same one by ${creator}`, async () => {
      const { letter, field, value, set } = KINDS[kind];
      const f = finishedRoom(`room-${kind}-${creator.replaceAll(" ", "-")}`, {
        bindings: bindings({ old_lamp: [kind, 50] }),
      });
      try {
        await f.session.ready;
        f.tool("reserve_name", reserve("hall_seen", kind, 60));
        f.tool("write_logic", { room: 2, source: set("hall_seen") + enter("The hall.") });
        const seen = { ...entry("Hall seen", 2), expect: { [field]: [{ id: 60, value }] } };
        f.tool("write_game_tests", { mode: "merge", names: null, tests: [seen] });
        await f.creator(
          creator === "its number"
            ? { key: "logic:9", content: set(`${letter}60`) + "return;\n" }
            : {
                key: "bindings",
                content: bindings(
                  creator === "a new name"
                    ? { old_lamp: [kind, 50], lamp_lit: [kind, 60] }
                    : { old_lamp: [kind, 60] },
                ),
              },
        );
        const names = () =>
          JSON.parse(String(f.read("bindings"))) as Record<string, { num: number }>;
        const mine = names();
        assert.equal((await f.land())?.status, "committed");
        const { hall_seen: room, ...others } = names();
        assert.deepEqual(others, mine, "the creator's names keep their numbers");
        assert.ok(room!.num >= 32 && ![50, 60].includes(room!.num));
        const source = f.running(2);
        assert.match(
          source,
          new RegExp(`\\b${letter}${room!.num}\\b`),
          "the game uses the new one",
        );
        assert.doesNotMatch(source, new RegExp(`\\b${letter}60\\b`));
        const { tests } = JSON.parse(String(f.read("tests"))) as { tests: { expect: unknown }[] };
        assert.match(JSON.stringify(tests[0]!.expect), new RegExp(`"id":${room!.num}\\b`));
      } finally {
        f.session.dispose();
      }
    });

for (const [why, source, atDoor] of [
  ["its LOGIC has the number itself", "set(f60);\n", false],
  ["its LOGIC has both the name and the number", "set(hall_seen);\nreset(f60);\n", false],
  ["its LOGIC finds flags by a number", "assignn(v90, 60);\nset.v(v90);\nset(hall_seen);\n", false],
  ["the game has its LOGIC already", "set(hall_seen);\n", true],
] as const)
  test(`a finished room waits when the creator started to use the same flag and ${why}`, async () => {
    const f = finishedRoom(`room-waits-${why.replaceAll(" ", "-").toLowerCase()}`);
    try {
      await f.session.ready;
      f.tool("reserve_name", reserve("hall_seen", "flag", 60));
      f.tool("write_logic", { room: 2, source: source + enter("The hall.") });
      await f.creator({ key: "bindings", content: bindings({ lamp_lit: ["flag", 60] }) });
      const before = f.session.model.capture().documentId;
      await assert.rejects(f.land({ atDoor, checkOnly: atDoor }), bothUse("flag 60"));
      assert.equal(f.session.model.capture().documentId, before, "nothing of the room went in");
      await f.session.undo();
      assert.equal((await f.land({ atDoor }))?.status, "committed");
      assert.equal(JSON.parse(String(f.read("bindings"))).hall_seen.num, 60);
    } finally {
      f.session.dispose();
    }
  });

test("a finished room avoids flags used in unsaved edits, with or without an Update", async () => {
  // With an Update on f32 and an unsaved edit on f33 and a pending binding on f34.
  const f = finishedRoom("room-pending-flag-after-update");
  try {
    await f.session.ready;
    await f.session.drafts().ready;
    f.tool("reserve_name", reserve("hall_seen", "flag", 32));
    f.tool("write_logic", { room: 2, source: "set(hall_seen);\n" + enter("The hall.") });
    await f.creator({ key: "logic:9", content: "set(f32);\nreturn;\n" });
    f.session.drafts().stageTransaction([
      { key: "logic:9", content: "set(f32);\nset(f33);\nreturn;\n" },
      { key: "bindings", content: bindings({ lamp_lit: ["flag", 34] }) },
    ]);
    assert.equal((await f.land())?.status, "committed");
    const { num } = (JSON.parse(String(f.read("bindings"))) as Record<string, { num: number }>)[
      "hall_seen"
    ]!;
    assert.ok(num >= 32 && ![32, 33, 34].includes(num), `expected flag off 32/33/34, got ${num}`);
    assert.match(f.running(2), new RegExp(`\\bf${num}\\b`));
  } finally {
    f.session.dispose();
  }

  // Without an Update at all: accepted game unchanged, unsaved LOGIC uses f32.
  const unupdated = finishedRoom("room-pending-flag-without-update");
  try {
    await unupdated.session.ready;
    await unupdated.session.drafts().ready;
    unupdated.tool("reserve_name", reserve("hall_seen", "flag", 32));
    unupdated.tool("write_logic", { room: 2, source: "set(hall_seen);\n" + enter("The hall.") });
    unupdated.session
      .drafts()
      .stageTransaction([{ key: "logic:9", content: "set(f32);\nreturn;\n" }]);
    assert.equal((await unupdated.land())?.status, "committed");
    const { num } = (
      JSON.parse(String(unupdated.read("bindings"))) as Record<string, { num: number }>
    )["hall_seen"]!;
    assert.ok(num >= 32 && num !== 32, `expected flag off 32, got ${num}`);
    assert.match(unupdated.running(2), new RegExp(`\\bf${num}\\b`));
  } finally {
    unupdated.session.dispose();
  }

  // Without an Update, a room that uses f32 directly waits instead of colliding.
  const direct = finishedRoom("room-pending-flag-direct-waits");
  try {
    await direct.session.ready;
    await direct.session.drafts().ready;
    direct.tool("write_logic", { room: 2, source: "set(f32);\n" + enter("The hall.") });
    direct.session.drafts().stageTransaction([{ key: "logic:9", content: "set(f32);\nreturn;\n" }]);
    await assert.rejects(direct.land(), bothUse("flag 32"));
  } finally {
    direct.session.dispose();
  }
});

for (const typed of [
  "if (new_room) { reset(f33); set(",
  "if (new_room) { reset(33); set(",
  "#define door_open 33\nif (new_room) { reset(door_open); set(",
  "assignn(v45, 33);\nreset.v(v45);\nset(",
  "set(f33);\nrese",
])
  test(`a finished room keeps its flag apart from a LOGIC half typed as ${JSON.stringify(typed)}`, async () => {
    const f = finishedRoom(`room-half-typed-${typed.length}`);
    try {
      await f.session.ready;
      await f.session.drafts().ready;
      f.tool("reserve_name", reserve("hall_seen", "flag", 32));
      f.tool("write_logic", { room: 2, source: "set(hall_seen);\n" + enter("The hall.") });
      await f.creator({ key: "logic:9", content: "set(f32);\nreturn;\n" });
      f.session.drafts().stageTransaction([{ key: "logic:9", content: "set(f32);\n" + typed }]);
      assert.equal((await f.land())?.status, "committed");
      const names = JSON.parse(String(f.read("bindings"))) as Record<string, { num: number }>;
      // As in the ready-made forms: nothing is provably free, so the highest that nothing names.
      assert.equal(names["hall_seen"]?.num, 255);
    } finally {
      f.session.dispose();
    }
  });

test("a comment in an unsaved LOGIC takes no flag from a finished room", async () => {
  const f = finishedRoom("room-comment-flag");
  try {
    await f.session.ready;
    await f.session.drafts().ready;
    f.tool("write_logic", { room: 2, source: "set(f32);\n" + enter("The hall.") });
    f.session
      .drafts()
      .stageTransaction([{ key: "logic:9", content: "// set(f32);\nset(f40);\nreturn;\n" }]);
    assert.equal((await f.land())?.status, "committed");
    assert.match(f.running(2), /\bf32\b/);
  } finally {
    f.session.dispose();
  }
});

for (const [how, updated] of [
  ["not in the game yet", false],
  ["in the game", true],
] as const)
  test(`a finished room keeps its flag beside an unsaved LOGIC that uses the creator's new word, ${how}`, async () => {
    const f = finishedRoom(`room-new-word-${updated}`);
    try {
      await f.session.ready;
      await f.session.drafts().ready;
      f.tool("reserve_name", reserve("hall_seen", "flag", 32));
      f.tool("write_logic", { room: 2, source: "set(hall_seen);\n" + enter("The hall.") });
      const old = projectDictionary({ words: f.read("words")! });
      const words = { key: "words", content: JSON.stringify([...old, ["lamp", 900]]) };
      if (updated) await f.creator(words);
      // This LOGIC holds the number 32, and no flag 32.
      const lamp = 'if (said("lamp")) { assignn(v60, 32); }\nreturn;\n';
      f.session
        .drafts()
        .stageTransaction([...(updated ? [] : [words]), { key: "logic:9", content: lamp }]);
      assert.equal((await f.land())?.status, "committed");
      assert.equal(JSON.parse(String(f.read("bindings"))).hall_seen.num, 32);
    } finally {
      f.session.dispose();
    }
  });

test("a finished room avoids a variable that an unsaved LOGIC shows with extra zeros", async () => {
  const f = finishedRoom("room-variable-zeros");
  try {
    await f.session.ready;
    await f.session.drafts().ready;
    f.tool("reserve_name", reserve("hall_visits", "variable", 32));
    f.tool("write_logic", { room: 2, source: "increment(hall_visits);\n" + enter("The hall.") });
    const coins = 'print("You have %v0032 coins.");\nreturn;\n';
    f.session.drafts().stageTransaction([{ key: "logic:9", content: coins }]);
    assert.equal((await f.land())?.status, "committed");
    assert.equal(JSON.parse(String(f.read("bindings"))).hall_visits.num, 33);
  } finally {
    f.session.dispose();
  }
});

/** Parts of a damaged imported game. */
const DAMAGED = {
  /** It promises three loops and ends there. */
  view: Uint8Array.of(1, 1, 3, 0, 0),
  /** It ends inside its own length. */
  logic: Uint8Array.of(9),
};
const NOTE = { key: "notes", content: "Remember the bell." };

for (const part of ["view", "logic"] as const)
  for (const [how, change] of [
    [
      "unsaved Notes",
      (f: ReturnType<typeof finishedRoom>) => void f.session.drafts().stageTransaction([NOTE]),
    ],
    ["updated Notes", (f: ReturnType<typeof finishedRoom>) => f.creator(NOTE)],
    [
      "an updated LOGIC",
      (f: ReturnType<typeof finishedRoom>) =>
        f.creator({ key: "logic:9", content: "set(f40);\nreturn;\n" }),
    ],
  ] as const)
    test(`a finished room goes in beside ${how} although the game has a damaged ${part.toUpperCase()}`, async () => {
      const f = finishedRoom(`room-damaged-${part}-${how.length}`, {}, [], {
        [part]: DAMAGED[part],
      });
      try {
        await f.session.ready;
        await f.session.drafts().ready;
        f.tool("reserve_name", reserve("hall_visits", "variable", 60));
        f.tool("write_logic", {
          room: 2,
          source: "increment(hall_visits);\n" + enter("The hall."),
        });
        await change(f);
        assert.equal((await f.land())?.status, "committed");
        assert.match(f.running(2), /\bv60\b/);
      } finally {
        f.session.dispose();
      }
    });

/** A test as the game stores it. */
const expects = (name: string, field: string, id: number, value: unknown) => {
  const test = { ...entry(name), expect: { [field]: [{ id, value }] } };
  return parseGameTests(new TextEncoder().encode(document([test]))).tests[0]!;
};
for (const [kind, { field, value, set }] of Object.entries(KINDS))
  test(`a finished room that takes another ${kind} changes no test that the game had, and takes no number that a test or Launch names`, async () => {
    const old = expects("Lamp stays off", field, 60, kind === "variable" ? 0 : false);
    const f = finishedRoom(`room-old-test-${kind}`, {}, [old]);
    try {
      await f.session.ready;
      f.tool("reserve_name", reserve("hall_seen", kind, 60));
      f.tool("write_logic", { room: 2, source: set("hall_seen") + enter("The hall.") });
      const seen = expects("Hall seen", field, 60, value);
      f.tool("write_game_tests", { mode: "merge", names: null, tests: [seen] });
      const read = () =>
        (JSON.parse(String(f.read("tests"))) as { tests: ReturnType<typeof expects>[] }).tests;
      const text = (name: string) => JSON.stringify(read().find((test) => test.name === name));
      // Meanwhile: a LOGIC with the number, a test for the lowest free one, a Launch with the next.
      const mine = expects("Later", field, 32, value);
      const start = { id: "start", name: "Start", [`${kind}s`]: { 33: value } };
      const rooms = { 1: { title: "Meadow", description: "Green.", exits: {} } };
      await f.creator(
        { key: "logic:9", content: set(kind === "flag" ? "f60" : "v60") + "return;\n" },
        { key: "tests", content: document([old, mine]) },
        { key: "world", content: world(rooms, { launches: { 1: { entries: [start] } } }) },
      );
      const before = [text("Lamp stays off"), text("Later")];
      assert.equal((await f.land())?.status, "committed");
      const stored = read();
      assert.deepEqual(
        stored.map(({ name }) => name),
        ["Lamp stays off", "Later", "Hall seen"],
      );
      const { num } = (JSON.parse(String(f.read("bindings"))) as Record<string, { num: number }>)[
        "hall_seen"
      ]!;
      assert.ok(![32, 33, 60].includes(num), `${kind} ${num} is free`);
      assert.match(text("Hall seen"), new RegExp(`"id":${num}\\b`));
      assert.deepEqual([text("Lamp stays off"), text("Later")], before, "byte for byte");
    } finally {
      f.session.dispose();
    }
  });

test("a finished room does not change the creator's new test that is the same as its own", async () => {
  const f = finishedRoom("room-equal-test");
  try {
    await f.session.ready;
    const seen = expects("Hall seen", "flags", 60, true);
    f.tool("reserve_name", reserve("hall_seen", "flag", 60));
    f.tool("write_logic", { room: 2, source: "set(hall_seen);\n" + enter("The hall.") });
    f.tool("write_game_tests", { mode: "merge", names: null, tests: [seen] });
    await f.creator(
      { key: "logic:9", content: "set(f60);\nreturn;\n" },
      { key: "tests", content: document([seen]) },
    );
    await assert.rejects(f.land(), /Existing test edits need creator review/);
    assert.equal(f.read("tests"), document([seen]));
  } finally {
    f.session.dispose();
  }
});

for (const [part, kind, name, args] of [
  [
    "a Launch",
    "flag",
    "configure_launch",
    { room: 2, action: "create", id: null, name: "Seen", flags: [{ id: 60, value: true }] },
  ],
  [
    "a Launch",
    "variable",
    "configure_launch",
    { room: 2, action: "create", id: null, name: "Seen", variables: [{ id: 60, value: 1 }] },
  ],
  [
    "the text of a VIEW",
    "variable",
    "write_view",
    {
      num: 77,
      source: `view\ndescription "You see %v60 coins."\ncel a 1 1 0\n1\nendcel\nloop 0 a\nendview`,
    },
  ],
  [
    "the name of an item",
    "variable",
    "write_objects",
    { mode: "merge", item: { id: null, name: "%v60 coins", location: "room", room: 2 } },
  ],
] as const)
  test(`a finished room waits when ${part} that it brought names the ${kind} that the creator started to use`, async () => {
    const f = finishedRoom(`room-names-${part.replaceAll(" ", "-").toLowerCase()}-${kind}`);
    try {
      await f.session.ready;
      f.tool("reserve_name", reserve("hall_seen", kind, 60));
      f.tool("write_logic", { room: 2, source: KINDS[kind].set("hall_seen") + enter("The hall.") });
      f.tool(name, args);
      await f.creator({ key: "bindings", content: bindings({ lamp_lit: [kind, 60] }) });
      await assert.rejects(f.land(), bothUse(`${kind} 60`));
      await f.session.undo();
      assert.equal((await f.land())?.status, "committed");
    } finally {
      f.session.dispose();
    }
  });

test("a finished room shares the numbers that the game had before, and the interpreter's own", async () => {
  const f = finishedRoom("room-shared-numbers", { "logic:9": "set(f50);\nreturn;\n" });
  try {
    await f.session.ready;
    const both = "set(f50);\nset(f15);\nassignn(v19, 0);\n";
    f.tool("write_logic", { room: 2, source: both + enter("The hall.") });
    f.tool("reserve_name", reserve("hero_view", "view", 0));
    await f.creator(
      { key: "logic:9", content: `reset(f50);\n${both}return;\n` },
      { key: "bindings", content: bindings({ walker: ["view", 0] }) },
    );
    assert.equal((await f.land())?.status, "committed");
  } finally {
    f.session.dispose();
  }
});

test("a finished room waits when it and the creator gave names to the same new VIEW", async () => {
  const f = finishedRoom("room-same-view");
  try {
    await f.session.ready;
    f.tool("reserve_name", reserve("mug", "view", 77));
    await f.creator({ key: "bindings", content: bindings({ cup: ["view", 77] }) });
    await assert.rejects(f.land(), bothUse("VIEW 77"));
  } finally {
    f.session.dispose();
  }
});

test("a finished room that no longer fits the game waits whole", async () => {
  const { session, tool, creator, land, read } = finishedRoom("room-misfit");
  try {
    await session.ready;
    // The room calls a LOGIC that the creator deletes meanwhile.
    tool("write_logic", { room: 2, source: "call(9);\n" + enter("The hall.") });
    await creator({ key: "logic:9", content: null });
    const before = session.model.capture().documentId;
    await assert.rejects(land(), /refers to a part this game does not have/);
    assert.equal(session.model.capture().documentId, before);
    await session.undo();
    assert.equal((await land())?.status, "committed");
    assert.match(String(read("logic:2")), /call\(/);
  } finally {
    session.dispose();
  }
});

test("a room that the game waits for goes in only while the game's bytes are those it stands on", async () => {
  const { session, creator, land, read, rooms } = finishedRoom("room-door");
  try {
    await session.ready;
    const door = { atDoor: true, checkOnly: true };
    await creator({ key: "notes", content: "A note." });
    assert.equal(await land(door), undefined);
    assert.equal(read("logic:2"), undefined, "a check changes nothing");
    await creator({ key: "logic:1", content: enter("Changed.") });
    await assert.rejects(land(door), /changed the game while it waited for this room/);
    await session.undo();
    await land(door);
    assert.equal((await land({ atDoor: true }))?.status, "committed");
    assert.equal(rooms()["2"]!.description, "A long hall.");
    assert.equal(read("notes"), "A note.");
  } finally {
    session.dispose();
  }
});

for (const queued of [false, true])
  test(`Only the creator changes existing tests: direct Agent additions refuse a creator's same-name collision (${queued ? "queued" : "before submit"})`, async () => {
    const f = fixture();
    executeAgentTool(f.state, "write_game_tests", {
      mode: "merge",
      names: null,
      tests: [entry("New", 2)],
    });
    if (!queued) f.save([entry("Echo"), entry("Change"), entry("New", 3)]);
    else
      f.session.submit = async (edit) => {
        f.save([entry("Echo"), entry("Change"), entry("New", 3)]);
        edit.beforeCommit?.();
        f.apply(edit.proposal);
        return { status: "committed", diagnostics: [] };
      };
    await assert.rejects(
      submitAgentState({
        session: f.session,
        base: f.base,
        state: f.state,
        profileId: "2.936",
        label: "Tests",
      }),
      /creator review/i,
    );
    const tests = JSON.parse(String(f.model.capture().read("tests")!.content)).tests;
    assert.equal(tests.find((test: { name: string; room: number }) => test.name === "New").room, 3);
  });

for (const preparedRoom of [false, true])
  test(`Only the creator changes existing tests: the real ${preparedRoom ? "prepared room" : "normal"} queue refuses a late same-name collision`, async () => {
    const f = fixture();
    const session = openRealSession(`real-collision-${preparedRoom}`, f.base);
    try {
      await session.ready;
      const base = session.model.capture();
      executeAgentTool(f.state, "write_game_tests", {
        mode: "merge",
        names: null,
        tests: [entry("New", 2)],
      });
      const creator = session.submit({
        proposal: session.model.propose(base, "Creator tests", [
          { key: "tests", content: document([entry("Echo"), entry("Change"), entry("New", 3)]) },
        ]),
        label: "Creator tests",
        author: "creator",
        origin: "guided",
      });
      const attempted = submitAgentState({
        session,
        base,
        state: f.state,
        profileId: "2.936",
        label: "Added tests",
        ...(preparedRoom
          ? { room: { changes: validateAgentState(base, f.state, "2.936", true), atDoor: true } }
          : {}),
      });
      await creator;
      await assert.rejects(attempted, /creator review/i);
      const tests = JSON.parse(String(session.model.capture().read("tests")!.content)).tests;
      assert.equal(
        tests.find((test: { name: string; room: number }) => test.name === "New").room,
        3,
      );
    } finally {
      session.dispose();
    }
  });
