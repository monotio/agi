/**
 * Undo, Redo and Restore against the real game worker. Going back to a version the project
 * already had needs no permission: it always lands, and a game that cannot follow restarts.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  sameProjectContent,
  type ProjectChange,
  type ProjectContent,
} from "../../src/authoring/projectContent.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { computeResourceRevision } from "../../src/authoring/resourceRevision.ts";
import { createContainer } from "../../src/container/container.ts";
import type { ProjectId } from "../../src/gameIdentity.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import { createMainProjectAdmission } from "../src/engine/mainProjectAdmission.ts";
import { saveAuthoredGame } from "../src/project/gameStorage.ts";
import type { CachedGameData } from "../src/project/gameTypes.ts";
import { preparePartDraftRemoval } from "../src/project/projectPartDrafts.ts";
import { openProjectSession } from "../src/project/projectSession.ts";
import { createWorkerContext } from "../src/worker/context.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { createEngineHost } from "../src/worker/host.ts";
import type { WorkerControl, WorkerInbound, WorkerQueryFn } from "../src/worker/workerProtocol.ts";
import { testProjectId } from "./identity.ts";
import {
  installSavedGameStorage,
  newSavedGame,
  openSavedGame,
  storedGame,
} from "./savedGameSession.ts";

installSavedGameStorage();

const view = (color: number) =>
  JSON.stringify({ loops: [{ cels: [{ width: 2, height: 1, pixels: [color, color] }] }] });
const picture = (color: number) => `vis ${color}\nfill 1,1\nend\n`;
/** One note of 1000 ticks. */
const sound = (tone: number) =>
  Uint8Array.of(
    ...[8, 0, 15, 0, 17, 0, 19, 0, 0xe8, 3, tone, 0x80, 0x90],
    ...[0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
  );
/** An original game picks its room, PICTURE and VIEW from variables, as nearly all of them do. */
const ORIGINAL = {
  "logic:0": "if (v0 == 0) { new.room(1); } call.v(v0); return;",
  "logic:1": "if (isset(f5)) { assignn(v50,1); load.pic(v50); draw.pic(v50); show.pic(); } return;",
  "logic:7": "load.view.v(v46); load.pic(v51); return;",
  "logic:99": 'get.num("Room",v20); new.room.v(v20); return;',
  "picture:1": picture(1),
};

async function originalGame(name: string): Promise<ProjectId> {
  const compiled = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    documents: ORIGINAL,
    profileId: "2.936",
  });
  const projectId = testProjectId(name);
  assert.ok(
    await saveAuthoredGame(projectId, {
      title: name,
      files: Object.fromEntries(compiled.files()),
      words: [],
      workspace: writeProjectWorkspace(ORIGINAL),
    }),
  );
  return projectId;
}

/** Open the game as Create does, with the real worker running it. */
async function open(projectId: ProjectId, library?: CachedGameData["library"]) {
  const stored = await storedGame(projectId);
  const { lifetime } = stored;
  const data = library === undefined ? stored.data : { ...stored.data, library };
  const messages: WorkerControl[] = [];
  let now = 0;
  const ctx = createWorkerContext({
    control: (message) => messages.push(message),
    presentation: () => {},
    now: () => now,
    seedWord: () => 1,
  });
  ctx.host = createEngineHost(ctx);
  onWorkerMessage(ctx, {
    type: "boot",
    files: data.files,
    words: data.words,
    profile: "2.936",
    projectMode: "create",
    progressMode: "play",
    ...(data.workspace ? { projectDocuments: data.workspace } : {}),
  });
  await ctx.projectLoader.loading;
  ctx.fns.stopTimers();
  const tick = () => {
    now += 100;
    if (ctx.run.engine?.modalKind) onWorkerMessage(ctx, { type: "dismissPrint" });
    ctx.fns.hostTick();
    ctx.fns.stopTimers();
  };
  tick();
  tick();
  const boot = messages.find((message) => message.type === "booted");
  assert.ok(boot?.type === "booted" && boot.projectAdmission);
  let id = 0;
  let during: (() => void) | undefined;
  const query = (async (type, extra) => {
    during?.();
    during = undefined;
    const queryId = ++id;
    onWorkerMessage(ctx, { type, id: queryId, ...extra } as WorkerInbound);
    ctx.fns.stopTimers();
    const reply = messages.findLast((message) => "id" in message && message.id === queryId);
    assert.ok(reply, JSON.stringify(messages.filter(({ type }) => type === "error")));
    for (const message of messages.splice(0))
      if (message.type === "historyBatch")
        onWorkerMessage(ctx, {
          type: "historyAck",
          epoch: message.epoch,
          batch: message.batch.batch,
        });
    return reply;
  }) as WorkerQueryFn;
  const session: ReturnType<typeof openProjectSession> = openProjectSession({
    data,
    lifetime,
    admission: createMainProjectAdmission({
      ...boot.projectAdmission,
      query,
      current: () => true,
      acceptedImage: () => session.model.capture().lastAdmissibleBuild,
    }),
    boundary: async () => {
      tick();
      await new Promise((resolve) => setImmediate(resolve));
    },
  });
  await session.drafts().ready;
  const running = () => Object.fromEntries(ctx.run.engine!.containerFiles);
  /** Update as Create does: every edit that shows goes into the game as one version. */
  async function update(room?: number) {
    const drafts = session.drafts();
    const version = drafts.editVersion();
    const changes = drafts.changes();
    const result = await session.update(
      changes,
      room !== undefined,
      room === undefined ? undefined : { room, beginning: false },
    );
    if (result.status !== "refused" && result.status !== "diagnostics")
      await drafts.clear(
        version,
        undefined,
        changes.map(({ key }) => key),
      );
    return result;
  }
  return {
    session,
    engine: () => ctx.run.engine!,
    documents: () => session.model.capture().documents(),
    running,
    tick,
    update,
    /** Do something once, while the running game takes the next change. */
    during: (action: (() => void) | undefined) => (during = action),
    /** The running game holds the project's playable bytes, or waits for a moment or a restart. */
    follows: () =>
      session.capture().pendingAdmission ||
      session.pendingRestart !== null ||
      differences(
        running(),
        Object.fromEntries(session.model.capture().lastAdmissibleBuild!.files()),
      ).length === 0,
  };
}
type Page = Awaited<ReturnType<typeof open>>;
type Documents = Readonly<Record<string, ProjectContent>>;

const differences = (a: Documents, b: Documents) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
    (key) => !sameProjectContent(a[key], b[key]),
  );
/** The parts as the editors show them: the game's, with the unsaved edits over them. */
function screen({ session, documents }: Page): Documents {
  const shown: Record<string, ProjectContent> = { ...documents() };
  for (const { key, content } of session.drafts().changes())
    if (content === null) delete shown[key];
    else shown[key] = content;
  return shown;
}

for (const [what, change, use] of [
  [
    "the room it is in",
    {
      "logic:10": "if (isset(f5)) { load.pic(1); draw.pic(1); show.pic(); } return;",
    },
    () => {},
  ],
  [
    "a VIEW on the screen",
    {
      "view:10": view(4),
      "logic:10":
        "if (isset(f5)) { load.pic(1); draw.pic(1); show.pic(); load.view(10); animate.obj(o0); set.view(o0,10); position(o0,80,120); draw(o0); } return;",
    },
    ({ engine }: Page) => assert.equal(engine().screenObjects[0]!.view, 10),
  ],
  [
    "a SOUND that plays",
    {
      "sound:10": sound(6),
      "logic:10":
        "if (isset(f5)) { load.pic(1); draw.pic(1); show.pic(); load.sound(10); sound(10,f40); } return;",
    },
    ({ engine }: Page) => assert.equal(engine().captureReplayState().sound?.num, 10),
  ],
] as const)
  test(`Undo takes back ${what}, and the game goes on until it restarts`, async (t: TestContext) => {
    const page = await open(await originalGame(`undo-${what.replaceAll(" ", "-")}`));
    t.after(() => page.session.dispose());
    const before = page.documents();
    page.session
      .drafts()
      .stageTransaction(Object.entries(change).map(([key, content]) => ({ key, content })));
    assert.equal((await page.update(10)).status, "committed");
    page.tick();
    page.tick();
    assert.equal(page.engine().vars[0], 10);
    use(page);

    const result = await page.session.undo();
    assert.deepEqual(differences(page.documents(), before), []);
    assert.equal(result?.status, "restartRequired");
    assert.ok(page.session.pendingRestart);
    page.tick();
    page.tick();
    assert.equal(page.engine().vars[0], 10, "the game keeps running as it was");

    assert.equal((await page.session.restartWithChanges())?.status, "committed");
    assert.equal(page.session.pendingRestart, null);
    assert.ok(page.follows());
    page.tick();
    page.tick();
    assert.equal(page.engine().vars[0], 1);
  });

// Undo once took a red shirt out of the game, then a room, while the picture on the screen kept
// the change that waited: the steps of an edit end with the visit that made them.
for (const room of [1, 10])
  test(`a deleted room that a LOGIC may jump to by number goes with an Update from Room ${room}`, async (t) => {
    const page = await open(await originalGame(`delete-room-from-${room}`));
    t.after(() => page.session.dispose());
    const { session, documents, engine } = page;
    session.drafts().stage([{ key: "logic:10", content: "return;" }]);
    assert.equal((await page.update(room)).status, "committed");
    page.tick();
    assert.equal(engine().vars[0], room);
    const before = documents();
    session.drafts().stageTransaction([{ key: "logic:10", content: null }]);
    const result = await page.update(1);
    assert.equal(result.status, "committed");
    assert.deepEqual(
      result.diagnostics.map(({ document, severity, message }) => [document, severity, message]),
      [
        [
          "logic:99",
          "warning",
          "Room 10 can still be reached by a computed room jump in LOGIC 99 (the debug teleport).",
        ],
      ],
    );
    assert.deepEqual(differences(documents(), before), ["logic:10"]);
    page.tick();
    page.tick();
    assert.equal(engine().vars[0], 1);
    assert.ok(page.follows());
    assert.equal((await session.undo())?.status, "committed");
    assert.deepEqual(differences(documents(), before), []);
  });

test("after a reopen Undo takes back the edits that wait before any version of the game", async (t) => {
  const projectId = await newSavedGame("reopen-undo");
  let session = await openSavedGame(t, projectId);
  const submit = (key: string, content: string) =>
    session.submit({
      proposal: session.model.propose(session.model.capture(), "Edit", [{ key, content }]),
      origin: "logic",
      label: "Edit",
      author: "creator",
    });
  await submit("notes", "red shirt");
  const older = session.model.capture().documents();
  await submit("notes", "a new room");
  const game = session.model.capture().documents();
  const logic = String(game["logic:1"]);
  session.drafts().stage([{ key: "logic:1", content: `// Mine\n${logic}` }]);
  await session.drafts().flush();
  await session.flush();
  session.dispose();

  session = await openSavedGame(t, projectId);
  const documents = () => session.model.capture().documents();
  const shown = () => session.workingSnapshot().read("logic:1")?.content;
  assert.equal(await session.redo(), undefined);
  assert.equal((await session.undo("logic:1"))?.status, "draft");
  assert.equal(shown(), logic);
  assert.deepEqual(documents(), game);
  assert.equal((await session.undo("logic:1"))?.status, "committed");
  assert.deepEqual(documents(), older);
  // Redo comes back the same way: the game first, then the edit made on it.
  assert.equal((await session.redo())?.status, "committed");
  assert.deepEqual(documents(), game);
  assert.equal(shown(), logic);
  assert.equal((await session.redo())?.status, "draft");
  assert.equal(shown(), `// Mine\n${logic}`);

  // The game changed the same part, so both versions show and the creator chooses.
  await submit("logic:1", `// The Agent's\n${logic}`);
  await session.drafts().flush();
  await session.flush();
  session.dispose();
  session = await openSavedGame(t, projectId);
  assert.deepEqual(session.drafts().status().waiting, ["logic:1"]);
  const changed = documents();
  await assert.rejects(session.undo("logic:1"), /Choose which LOGIC 1 to keep first/);
  assert.deepEqual(documents(), changed);
});

test("a deleted room comes back whole with one Undo, also after a reopen before Update", async (t) => {
  const projectId = await newSavedGame("reopen-deletion");
  let session = await openSavedGame(t, projectId);
  const submit = (label: string, changes: readonly ProjectChange[]) =>
    session.submit({
      proposal: session.model.propose(session.model.capture(), label, changes),
      origin: "logic",
      label,
      author: "creator",
    });
  const spot = { title: "Lake", description: "", exits: {}, x: 40, y: 80 };
  const launches = { "2": { entries: [{ id: "shore", name: "At the shore" }] } };
  await submit("Lake", [
    { key: "logic:2", content: "return;" },
    {
      key: "world",
      content: JSON.stringify({ rooms: { "2": spot }, facts: {}, quests: {}, launches }),
    },
  ]);
  const roomTest = { name: "Swim", room: 2, steps: [] };
  const tests = JSON.stringify({ format: "monotio.agi.tests.v2", tests: [roomTest] });
  await submit("Tests", [{ key: "tests", content: tests }]);
  const game = session.model.capture().documents();
  const removal = preparePartDraftRemoval(
    session.workingSnapshot(),
    "logic:2",
    PROFILES["2.936"],
    2,
  );
  session.drafts().stageTransaction(removal.changes);
  await session.drafts().flush();
  await session.flush();
  session.dispose();

  session = await openSavedGame(t, projectId);
  const shown = () => session.workingSnapshot().documents();
  assert.equal(shown()["logic:2"], undefined);
  assert.doesNotMatch(`${shown()["world"]}${shown()["tests"]}`, /Lake|shore|Swim/);
  assert.equal((await session.undo("problems"))?.status, "draft");
  assert.deepEqual(shown(), game);
  assert.deepEqual(session.model.capture().documents(), game);
  assert.equal(session.drafts().status().canUndo, false, "one Undo took all of it back");
  assert.equal((await session.redo())?.status, "draft");
  assert.equal(shown()["logic:2"], undefined);
});

const CATALOG = {
  version: 1,
  source: "catalog",
  revision: computeResourceRevision({}),
  catalog: { id: "proof", version: "1" },
  validation: { status: "ready", message: "Ready" },
} as const;
/** An Agent's change, which goes into the game by itself or with Apply. */
const agentChange = ({ session }: Page, ...changes: readonly ProjectChange[]) =>
  session.submit({
    proposal: session.model.propose(session.model.capture(), "Agent", changes),
    origin: "agent",
    label: "Agent",
    author: "agent",
  });
/** What one press stepped over, with `part` in the game and in its editor afterwards. */
async function press(page: Page, direction: "undo" | "redo", part: string) {
  const status = (await page.session[direction]())?.status;
  const over = status === undefined ? "nothing" : status === "draft" ? "an edit" : "a version";
  return [over, page.documents()[part], screen(page)[part]];
}
const logic = (line: string) => `return; // ${line}`;

test("Undo takes the latest step first, whoever made it, and Redo comes back the same way", async (t) => {
  const page = await open(await originalGame("latest-step-first"));
  t.after(() => page.session.dispose());
  page.session.drafts().stageTransaction([{ key: "logic:10", content: logic("Mine") }]);
  await agentChange(page, { key: "logic:1", content: logic("Agent") });
  const after = page.documents();
  const mine = logic("Mine");
  assert.deepEqual(await press(page, "undo", "logic:10"), ["a version", undefined, mine]);
  assert.equal(page.documents()["logic:1"], ORIGINAL["logic:1"]);
  assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", undefined, undefined]);
  assert.deepEqual(await press(page, "undo", "logic:10"), ["nothing", undefined, undefined]);
  assert.deepEqual(await press(page, "redo", "logic:10"), ["an edit", undefined, mine]);
  assert.deepEqual(await press(page, "redo", "logic:10"), ["a version", undefined, mine]);
  assert.deepEqual(differences(page.documents(), after), []);
  assert.deepEqual(await press(page, "redo", "logic:10"), ["nothing", undefined, mine]);
});

test("typing on from an earlier version leaves the later one behind, and Undo opens it again", async (t) => {
  const page = await open(await originalGame("typing-on"));
  t.after(() => page.session.dispose());
  const drafts = page.session.drafts();
  drafts.stageTransaction([{ key: "picture:10", content: picture(1) }]);
  await agentChange(page, { key: "notes", content: "Agent" });
  assert.equal((await press(page, "undo", "notes"))[0], "a version");
  assert.equal(drafts.status().canRedo, true);
  drafts.stageTransaction([{ key: "picture:11", content: picture(2) }]);
  assert.equal(drafts.status().canRedo, false);
  assert.deepEqual(await press(page, "redo", "notes"), ["nothing", undefined, undefined]);

  // The next change is a version like any other, with a way back to it.
  await agentChange(page, { key: "notes", content: "Agent again" });
  assert.equal((await press(page, "undo", "notes"))[0], "a version");
  assert.equal(drafts.status().canRedo, true);
  assert.deepEqual((await press(page, "redo", "notes")).slice(0, 2), ["a version", "Agent again"]);
});

test("an edit taken back comes back on top of what the Agent did meanwhile", async (t) => {
  const page = await open(await originalGame("back-on-top"));
  t.after(() => page.session.dispose());
  const { session } = page;
  const notes = (first: string, last: string) => [first, "two", "three", last].join("\n");
  const before = notes("one", "four");
  const after = notes("one", "Agent");
  await agentChange(page, { key: "notes", content: before });
  session.drafts().stageTransaction([{ key: "notes", content: notes("mine", "four") }]);
  await agentChange(page, { key: "picture:10", content: picture(1) });
  session.drafts().stageTransaction([{ key: "picture:11", content: picture(2) }]);
  // Back over the edit of a picture, the Agent's picture and the note, and then another way on.
  for (const over of ["an edit", "a version", "an edit"])
    assert.equal((await press(page, "undo", "notes"))[0], over);
  await agentChange(page, { key: "notes", content: after });
  const both = notes("mine", "Agent");
  assert.deepEqual(await press(page, "redo", "notes"), ["an edit", after, both]);
  // The edit of a picture stood on a version that was left behind.
  assert.equal(session.drafts().status().canRedo, false);
  assert.deepEqual(await press(page, "redo", "notes"), ["nothing", after, both]);
  assert.deepEqual(await press(page, "undo", "notes"), ["an edit", after, after]);
  assert.deepEqual(await press(page, "undo", "notes"), ["a version", before, before]);
  assert.deepEqual(await press(page, "redo", "notes"), ["a version", after, after]);
  assert.deepEqual(await press(page, "redo", "notes"), ["an edit", after, both]);
});

test("keys on both sides of an Agent change are two steps", async (t) => {
  const page = await open(await originalGame("typing-over-a-change"));
  t.after(() => page.session.dispose());
  const type = (content: string) =>
    page.session.drafts().stage([{ key: "logic:10", content: logic(content) }]);
  type("O");
  await agentChange(page, { key: "notes", content: "Agent" });
  type("On");
  assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", undefined, logic("O")]);
  assert.deepEqual(await press(page, "undo", "logic:10"), ["a version", undefined, logic("O")]);
  assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", undefined, undefined]);
});

for (const [what, start, game, rest] of [
  ["an Update", (page: Page) => page.update(), logic("One"), undefined],
  [
    "an Agent change",
    (page: Page) => agentChange(page, { key: "picture:10", content: picture(1) }),
    undefined,
    logic("One"),
  ],
] as const)
  test(`a line typed while ${what} runs is later than it`, async (t) => {
    const page = await open(await originalGame(`typed-during-${what.replaceAll(" ", "-")}`));
    t.after(() => page.session.dispose());
    const type = (content: string) =>
      page.session.drafts().stage([{ key: "logic:10", content: logic(content) }]);
    type("One");
    page.during(() => type("One two"));
    assert.equal((await start(page)).status, "committed");
    const [one, two] = [logic("One"), logic("One two")];
    assert.equal(screen(page)["logic:10"], two);
    assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", game, one]);
    assert.deepEqual(await press(page, "undo", "logic:10"), ["a version", undefined, rest]);
    assert.deepEqual(await press(page, "redo", "logic:10"), ["a version", game, one]);
    assert.deepEqual(await press(page, "redo", "logic:10"), ["an edit", game, two]);
  });

test("a line typed while Undo runs stays, and the next Undo takes it back", async (t) => {
  const page = await open(await originalGame("typed-during-undo"));
  t.after(() => page.session.dispose());
  const type = (content: string) =>
    page.session.drafts().stage([{ key: "logic:10", content: logic(content) }]);
  type("One");
  await agentChange(page, { key: "picture:10", content: picture(1) });
  page.during(() => type("One two"));
  const [one, two] = [logic("One"), logic("One two")];
  assert.deepEqual(await press(page, "undo", "logic:10"), ["a version", undefined, two]);
  // Work went on from here, so the later version is out of reach.
  assert.deepEqual(await press(page, "redo", "logic:10"), ["nothing", undefined, two]);
  assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", undefined, one]);
  assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", undefined, undefined]);
  assert.deepEqual(await press(page, "undo", "logic:10"), ["nothing", undefined, undefined]);
});

test("a Launch goes into the game at once, so it is later than the lines typed before it", async (t) => {
  const page = await open(await originalGame("launch-over-an-edit"));
  t.after(() => page.session.dispose());
  const { session } = page;
  const empty = { rooms: {}, facts: {}, quests: {} };
  const old = JSON.stringify(empty);
  await agentChange(page, { key: "world", content: old });
  session.drafts().stageTransaction([{ key: "logic:10", content: logic("Mine") }]);
  const launches = { "1": { entries: [{ id: "start", name: "At the start" }] } };
  const world = JSON.stringify({ ...empty, launches });
  page.during(() =>
    session.drafts().stageTransaction([{ key: "logic:11", content: logic("Later") }]),
  );
  assert.equal((await session.stage([{ key: "world", content: world }])).status, "committed");
  assert.match(String(page.documents()["world"]), /At the start/);
  assert.equal(screen(page)["logic:11"], logic("Later"));
  assert.equal((await press(page, "undo", "world"))[0], "an edit");
  assert.deepEqual(await press(page, "undo", "world"), ["a version", old, old]);
  assert.equal(screen(page)["logic:10"], logic("Mine"));
  assert.equal((await press(page, "undo", "world"))[0], "an edit");
  assert.equal(screen(page)["logic:10"], undefined);
});

test("the notice that an edit and the game changed the same entry comes back with Undo", async (t) => {
  const page = await open(await originalGame("overlap-comes-back"));
  t.after(() => page.session.dispose());
  const { session } = page;
  const world = (title: string) =>
    JSON.stringify({
      rooms: { "1": { title, description: "", exits: {}, x: 1, y: 1 } },
      facts: {},
      quests: {},
    });
  const overlapping = () => session.drafts().status().overlapping;
  await agentChange(page, { key: "world", content: world("Room") });
  session.drafts().stageTransaction([{ key: "world", content: world("Mine") }]);
  await agentChange(page, { key: "world", content: world("Agent") });
  assert.deepEqual(overlapping(), ["world"]);
  await agentChange(page, { key: "notes", content: "Agent" });
  assert.deepEqual(overlapping(), []);
  assert.equal((await press(page, "undo", "world"))[0], "a version");
  assert.deepEqual(overlapping(), ["world"]);
  assert.equal((await press(page, "undo", "world"))[0], "a version");
  assert.deepEqual(overlapping(), []);
});

for (const version of ["game", "edit"] as const)
  test(`Undo goes back over a choice of the ${version}'s version and the change that asked for it`, async (t) => {
    const page = await open(await originalGame(`choice-${version}`));
    t.after(() => page.session.dispose());
    const drafts = page.session.drafts();
    const [start, mine, agent] = [logic("Start"), logic("Mine"), logic("Agent")];
    drafts.stageTransaction([{ key: "logic:10", content: start }]);
    await page.update();
    drafts.stageTransaction([{ key: "logic:10", content: mine }]);
    await agentChange(page, { key: "logic:10", content: agent });
    assert.deepEqual(drafts.status().waiting, ["logic:10"]);
    drafts.choose("logic:10", version);
    const [chosen, other] = version === "game" ? [agent, mine] : [mine, agent];
    assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", agent, other]);
    assert.deepEqual(await press(page, "undo", "logic:10"), ["a version", start, mine]);
    assert.deepEqual(drafts.status().waiting, []);
    assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", start, start]);
    assert.deepEqual(await press(page, "redo", "logic:10"), ["an edit", start, mine]);
    assert.deepEqual((await press(page, "redo", "logic:10")).slice(0, 2), ["a version", agent]);
    assert.deepEqual(drafts.status().waiting, ["logic:10"]);
    assert.deepEqual(await press(page, "redo", "logic:10"), ["an edit", agent, chosen]);
    assert.deepEqual(drafts.status().waiting, []);

    // The choice stands on that version of the part: a change elsewhere asks nothing.
    await agentChange(page, { key: "notes", content: "Agent" });
    assert.deepEqual(drafts.status().waiting, []);
    assert.equal((await press(page, "undo", "notes"))[0], "a version");
    if (version === "edit") return;
    // The Agent changes the same line once more, and Redo makes no choice about that version.
    assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", agent, mine]);
    await agentChange(page, { key: "logic:10", content: logic("Agent again") });
    await assert.rejects(page.session.redo(), /Choose which LOGIC 10 to keep first/);
    assert.deepEqual(drafts.status().waiting, ["logic:10"]);
  });

test("Undo of a clash brings a combined text back, which can still be set apart", async (t) => {
  const page = await open(await originalGame("combined-again"));
  t.after(() => page.session.dispose());
  const drafts = page.session.drafts();
  const notes = (first: string, last: string) => [first, "two", "three", last].join("\n");
  await agentChange(page, { key: "notes", content: notes("one", "four") });
  drafts.stageTransaction([{ key: "notes", content: notes("mine", "four") }]);
  await agentChange(page, { key: "notes", content: notes("one", "Agent") });
  assert.deepEqual(drafts.status().combined, ["notes"]);
  await agentChange(page, { key: "notes", content: notes("Agent", "Agent") });
  assert.deepEqual(drafts.status().waiting, ["notes"]);
  await page.session.undo();
  assert.equal(screen(page)["notes"], notes("mine", "Agent"));
  assert.deepEqual(drafts.status().combined, ["notes"]);
  drafts.separate("notes");
  assert.deepEqual(drafts.waiting(), [{ key: "notes", content: notes("mine", "four") }]);
});

test("an edit that waits for a choice keeps its place in the order over an Update", async (t) => {
  const page = await open(await originalGame("choice-over-update"));
  t.after(() => page.session.dispose());
  const drafts = page.session.drafts();
  await agentChange(page, { key: "notes", content: "one" });
  drafts.stageTransaction([{ key: "notes", content: "mine" }]);
  await agentChange(page, { key: "notes", content: "Agent" });
  drafts.stageTransaction([{ key: "picture:10", content: picture(1) }]);
  await page.update();
  assert.deepEqual(drafts.status().waiting, ["notes"]);
  assert.deepEqual(await press(page, "undo", "notes"), ["a version", "Agent", "Agent"]);
  assert.deepEqual(drafts.status().waiting, ["notes"]);
  assert.deepEqual(await press(page, "undo", "notes"), ["a version", "one", "mine"]);
  assert.deepEqual(drafts.status().waiting, []);
  assert.deepEqual(await press(page, "undo", "notes"), ["an edit", "one", "one"]);
  assert.deepEqual(await press(page, "undo", "notes"), ["a version", undefined, undefined]);
});

test("an edit from an earlier visit is older than what the Agent does in this one", async (t) => {
  const projectId = await originalGame("earlier-visit");
  const first = await open(projectId);
  const mine = logic("Mine");
  first.session.drafts().stageTransaction([{ key: "logic:10", content: mine }]);
  await first.session.drafts().flush();
  first.session.dispose();
  const page = await open(projectId);
  t.after(() => page.session.dispose());
  await agentChange(page, { key: "notes", content: "Agent" });
  assert.deepEqual(await press(page, "undo", "logic:10"), ["a version", undefined, mine]);
  assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", undefined, undefined]);
  assert.deepEqual(await press(page, "redo", "logic:10"), ["an edit", undefined, mine]);
  assert.deepEqual(await press(page, "redo", "logic:10"), ["a version", undefined, mine]);
});

test("Discard changes is one step: Undo brings every edit back as it stood, and Redo discards again", async (t) => {
  const page = await open(await originalGame("discard-is-a-step"));
  t.after(() => page.session.dispose());
  const { session } = page;
  const notes = (first: string, last: string) => [first, "two", "three", last].join("\n");
  await agentChange(
    page,
    { key: "logic:10", content: logic("Game") },
    { key: "notes", content: notes("one", "four") },
    { key: "view:10", content: view(1) },
  );
  const drafts = session.drafts();
  drafts.stageTransaction([{ key: "logic:10", content: logic("Mine") }]);
  drafts.stageTransaction([{ key: "notes", content: notes("mine", "four") }]);
  // The Agent changes the same line of the LOGIC, and another line of the Notes.
  await agentChange(
    page,
    { key: "logic:10", content: logic("Agent") },
    { key: "notes", content: notes("one", "Agent") },
  );
  drafts.stageTransaction([{ key: "view:10", content: null }]);
  drafts.stageTransaction([
    { key: "picture:10", content: picture(3) },
    { key: "images", content: '{"traces":{}}' },
  ]);
  drafts.stageTransaction([{ key: "picture:11", content: picture(4) }]);
  const edits = () => ({
    shown: screen(page),
    waiting: drafts.waiting(),
    combined: drafts.status().combined,
    together: drafts.editedWith("picture:10"),
    alone: drafts.editedWith("picture:11"),
  });
  const before = edits();
  assert.deepEqual(before.waiting, [{ key: "logic:10", content: logic("Mine") }]);
  assert.deepEqual(before.combined, ["notes"]);
  assert.deepEqual(before.together, ["images"]);
  const game = page.documents();

  assert.equal(await session.discardDrafts(), true);
  assert.deepEqual(screen(page), game);
  assert.deepEqual([drafts.changes(), drafts.waiting()], [[], []]);
  assert.equal((await press(page, "undo", "notes"))[0], "an edit");
  assert.deepEqual(edits(), before);
  assert.deepEqual(page.documents(), game);
  assert.equal((await press(page, "redo", "notes"))[0], "an edit");
  assert.deepEqual(screen(page), game);
  assert.deepEqual([drafts.changes(), drafts.waiting()], [[], []]);
  assert.equal(drafts.status().canRedo, false);

  // Undo goes on from there, over each step that the discarded edits were made of.
  assert.equal((await press(page, "undo", "notes"))[0], "an edit");
  assert.deepEqual(edits(), before);
  assert.deepEqual(await press(page, "undo", "picture:11"), ["an edit", undefined, undefined]);
  assert.deepEqual(await press(page, "undo", "picture:10"), ["an edit", undefined, undefined]);
  assert.deepEqual(await press(page, "undo", "view:10"), ["an edit", view(1), view(1)]);
  const [over, inGame, shown] = await press(page, "undo", "logic:10");
  assert.deepEqual([over, inGame, shown], ["a version", logic("Game"), logic("Mine")]);
});

test("Redo discards again over a change that the Agent made since", async (t) => {
  const page = await open(await originalGame("discard-again-over-the-agent"));
  t.after(() => page.session.dispose());
  page.session.drafts().stageTransaction([{ key: "logic:10", content: logic("Mine") }]);
  await page.session.discardDrafts();
  assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", undefined, logic("Mine")]);
  await agentChange(page, { key: "notes", content: "Agent" });
  assert.deepEqual(await press(page, "redo", "logic:10"), ["an edit", undefined, undefined]);
});

test("a line typed while Discard changes waits its turn stays, and Undo brings the others back", async (t) => {
  const page = await open(await originalGame("discard-while-the-agent-saves"));
  t.after(() => page.session.dispose());
  const { session } = page;
  session.drafts().stageTransaction([{ key: "logic:10", content: logic("Mine") }]);
  session.drafts().stageTransaction([{ key: "picture:10", content: picture(1) }]);
  const agent = agentChange(page, { key: "view:10", content: view(1) });
  const discard = session.discardDrafts();
  session.drafts().stageTransaction([{ key: "logic:10", content: logic("Mine and more") }]);
  assert.equal((await agent).status, "committed");
  assert.equal(await discard, true);
  assert.deepEqual(session.drafts().changes(), [
    { key: "logic:10", content: logic("Mine and more") },
  ]);
  assert.equal((await press(page, "undo", "logic:10"))[0], "an edit");
  assert.equal(screen(page)["picture:10"], undefined);
  assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", undefined, logic("Mine")]);
  assert.equal(screen(page)["picture:10"], picture(1));
});

test("a new edit says nothing of an overlap that its discarded edit had", async (t) => {
  const page = await open(await originalGame("discard-an-overlap"));
  t.after(() => page.session.dispose());
  const drafts = page.session.drafts();
  const room = (title: string) => ({
    key: "world",
    content: JSON.stringify({ rooms: { "10": { title } }, facts: {} }),
  });
  await agentChange(page, room("Hall"));
  drafts.stageTransaction([room("Cave")]);
  await agentChange(page, room("Tower"));
  assert.deepEqual(drafts.status().overlapping, ["world"]);
  await page.session.discardDrafts();
  drafts.stageTransaction([room("Lake")]);
  assert.deepEqual(drafts.status().overlapping, []);
});

test("an Update after Discard changes keeps the way back to the discarded edits", async (t) => {
  const page = await open(await originalGame("discard-then-update"));
  t.after(() => page.session.dispose());
  const { session } = page;
  const stage = (key: string, content: ProjectContent) =>
    session.drafts().stageTransaction([{ key, content }]);
  stage("logic:10", logic("One"));
  stage("logic:10", logic("Two"));
  await session.discardDrafts();
  stage("picture:10", picture(1));
  assert.equal((await page.update()).status, "committed");
  assert.deepEqual(await press(page, "undo", "picture:10"), ["a version", undefined, undefined]);
  for (const shown of [logic("Two"), logic("One"), undefined])
    assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", undefined, shown]);
  assert.deepEqual(await press(page, "undo", "logic:10"), ["nothing", undefined, undefined]);
});

test("Undo past a Discard and an Agent change shows the edit as it stood before both", async (t) => {
  const page = await open(await originalGame("discard-over-an-earlier-version"));
  t.after(() => page.session.dispose());
  const stage = (key: string, content: ProjectContent) =>
    page.session.drafts().stageTransaction([{ key, content }]);
  await agentChange(page, { key: "logic:10", content: logic("Game") });
  stage("logic:10", logic("Mine"));
  await agentChange(page, { key: "logic:10", content: logic("Agent") });
  page.session.drafts().choose("logic:10", "game");
  stage("logic:10", logic("Later"));
  await page.session.discardDrafts();
  stage("picture:10", picture(1));
  assert.equal((await page.update()).status, "committed");
  assert.deepEqual((await press(page, "undo", "logic:10"))[0], "a version");
  const seen = [logic("Later"), logic("Agent"), logic("Mine")];
  for (const shown of seen)
    assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", logic("Agent"), shown]);
  const mine = ["a version", logic("Game"), logic("Mine")];
  assert.deepEqual(await press(page, "undo", "logic:10"), mine);
});

test("discarded edits are gone after a reopen, and Undo goes on with the game", async (t) => {
  const projectId = await originalGame("discard-reopen");
  let page = await open(projectId);
  await agentChange(page, { key: "notes", content: "Agent" });
  page.session.drafts().stageTransaction([{ key: "logic:10", content: logic("Mine") }]);
  await page.session.drafts().flush();
  await page.session.discardDrafts();
  const game = page.documents();
  await page.session.flush();
  page.session.dispose();
  page = await open(projectId);
  t.after(() => page.session.dispose());
  assert.deepEqual(screen(page), game);
  assert.deepEqual(page.session.drafts().changes(), []);
  assert.deepEqual(await press(page, "undo", "notes"), ["a version", undefined, undefined]);
});

test("the first save of a catalog game as a copy keeps the way back to discarded edits", async (t) => {
  const page = await open(await originalGame("copy-discarded"), CATALOG);
  t.after(() => page.session.dispose());
  const { session } = page;
  session.drafts().stageTransaction([{ key: "logic:10", content: logic("Mine") }]);
  await session.discardDrafts();
  await agentChange(page, { key: "notes", content: "Agent" });
  await session.flush();
  await session.drafts().ready;
  assert.deepEqual(await press(page, "undo", "notes"), ["a version", undefined, undefined]);
  assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", undefined, logic("Mine")]);
});

for (const visit of ["this", "an earlier"] as const)
  test(`the first save of a catalog game as a copy keeps the order of an edit from ${visit} visit`, async (t) => {
    const projectId = await originalGame(`copy-${visit.replaceAll(" ", "-")}`);
    const mine = logic("Mine");
    let page = await open(projectId, CATALOG);
    page.session.drafts().stageTransaction([{ key: "logic:10", content: mine }]);
    if (visit === "an earlier") {
      await page.session.drafts().flush();
      page.session.dispose();
      page = await open(projectId, CATALOG);
    }
    t.after(() => page.session.dispose());
    const { session } = page;
    const { lifetime } = session;
    await agentChange(page, { key: "logic:10", content: logic("Agent") });
    await session.flush();
    await session.drafts().flush();
    assert.notEqual(session.lifetime, lifetime, "the game is a copy now");
    assert.deepEqual(session.drafts().status().waiting, ["logic:10"]);
    // The choice is made in the copy, about an edit that was made in the catalog game.
    session.drafts().choose("logic:10", "game");
    assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", logic("Agent"), mine]);
    assert.deepEqual(await press(page, "undo", "logic:10"), ["a version", undefined, mine]);
    assert.deepEqual(session.drafts().status().waiting, []);
    assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", undefined, undefined]);
  });

/** The same numbers on every run, from 0 up to `n`. */
function randomFrom(seed: number) {
  let state = (seed * 2654435761) >>> 0;
  return (n: number) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % n;
  };
}

/**
 * The creator edits, the Agent's changes go in over the edits that wait, and the creator chooses
 * between two versions, discards and updates. Undo must show every earlier state again, and Redo every later
 * one: the game, the parts in the editors and the parts that wait for a choice.
 */
test("no order of edits, Agent changes and choices loses an edit on the way back or forward", async () => {
  const met = { combined: 0, waiting: 0, chosen: 0, typing: 0, discarded: 0 };
  for (let seed = 1; seed <= 16; seed++) {
    const random = randomFrom(seed);
    const pick = <T>(list: readonly T[]) => list[random(list.length)]!;
    const projectId = await originalGame(`undo-agent-${seed}`);
    let page = await open(projectId);
    const state = () => ({
      version: page.session.history.place.version,
      game: page.documents(),
      shown: screen(page),
      waiting: Object.fromEntries(
        page.session
          .drafts()
          .waiting()
          .map(({ key, content }) => [key, content as ProjectContent]),
      ),
      combined: page.session.drafts().status().combined,
      overlapping: page.session.drafts().status().overlapping,
    });
    type State = ReturnType<typeof state> & { loose?: boolean; unseen?: boolean };
    /** Every state on the way here, oldest first. */
    let line: State[] = [state()];
    const [first] = line;
    const change = (from: Documents): ProjectChange => {
      const key = `${pick(["logic", "logic", "picture", "view", "sound"])}:${10 + random(2)}`;
      const now = pick([key, key, "notes", "world"]);
      const old = from[now];
      if (now === "world") {
        const world = JSON.parse(String(old ?? '{"rooms":{},"facts":{},"quests":{}}'));
        const id = String(10 + random(3));
        world.rooms[id] = { title: `Room ${random(99)}`, description: "", exits: {}, x: 1, y: 1 };
        return { key: now, content: JSON.stringify(world) };
      }
      if (old !== undefined && now !== "notes" && !random(5)) return { key: now, content: null };
      if (now.startsWith("view")) return { key: now, content: view(1 + random(9)) };
      if (now.startsWith("sound")) return { key: now, content: sound(1 + random(9)) };
      const open = now.startsWith("logic") ? "return;" : now === "notes" ? "Notes" : "vis 1";
      const mark = now.startsWith("logic") ? "//" : "#";
      const lines = String(old ?? [open, 1, 2, 3, 4, 5, 6, 7].join(`\n${mark} `)).split("\n");
      lines[1 + random(lines.length - 1)] = `${mark} ${random(1000)}`;
      return { key: now, content: lines.join("\n") };
    };
    const log: string[] = [];
    const at = () => `seed ${seed}\n${log.join("\n")}`;
    const same = (wanted: State) => {
      const now = state();
      if (wanted.unseen) return;
      assert.deepEqual(differences(now.game, wanted.game), [], at());
      if (wanted.loose) return;
      assert.deepEqual(differences(now.shown, wanted.shown), [], at());
      assert.deepEqual(differences(now.waiting, wanted.waiting), [], at());
      assert.deepEqual([...now.combined].sort(), [...wanted.combined].sort(), at());
      assert.deepEqual([...now.overlapping].sort(), [...wanted.overlapping].sort(), at());
    };
    /** A choice that was open before a reopen has to be made first. */
    const chooseFirst = (cause: unknown) => {
      const drafts = page.session.drafts();
      const [key] = drafts.status().waiting;
      assert.ok(/reopen|late/.test(at()) && key, `${String(cause)} ${at()}`);
      drafts.choose(key, "edit");
      return { status: `choose ${key}` };
    };
    /** The creator types on in a text while something else runs. The line must be there after. */
    const typing = async <T>(run: () => Promise<T>, not = "") => {
      const line = `// late ${log.length}`;
      let key: string | undefined;
      page.during(() => {
        const asks = page.session.drafts().status().waiting;
        const texts = Object.keys(screen(page)).filter((part) => /^logic:1\d$|^notes$/.test(part));
        key = texts.find((part) => part !== not && !asks.includes(part));
        if (key === undefined) return;
        log.push(`type ${key} ${line}`);
        const content = `${String(screen(page)[key])}\n${line}`;
        page.session.drafts().stageTransaction([{ key, content }]);
      });
      const result = await run();
      page.during(undefined);
      const { shown, waiting } = state();
      if (key) assert.ok(`${String(shown[key])}${String(waiting[key])}`.includes(line), at());
      if (key) met.typing++;
      // The change that ran met the line, so the creator chooses. Undo could only ask for that.
      const asks = key !== undefined && waiting[key] !== undefined;
      if (asks) page.session.drafts().choose(key!, "edit");
      return { result, typed: key !== undefined, asks };
    };
    for (let turn = 0; turn < 30; turn++) {
      const { session, documents } = page;
      const waiting = session.drafts().waiting();
      const action = pick([
        ...["edit", "edit", "edit", "agent", "agent"],
        ...["choose", "steps", "steps", "update", "reopen", "discard"],
      ]);
      if (action === "edit") {
        const next = change(screen(page));
        if (waiting.some(({ key }) => key === next.key)) continue;
        if (sameProjectContent(next.content, screen(page)[next.key] ?? null)) continue;
        log.push(`edit ${next.key} ${String(next.content).replaceAll("\n", "|")}`);
        session.drafts().stageTransaction([next]);
      } else if (action === "agent") {
        const next = change(documents());
        if (sameProjectContent(next.content, documents()[next.key] ?? null)) continue;
        log.push(`agent ${next.key} ${String(next.content).replaceAll("\n", "|")}`);
        const apply = () => agentChange(page, next);
        const { result, typed, asks } = random(3)
          ? { result: await apply(), typed: false, asks: false }
          : await typing(apply, next.key);
        log.push(result.status);
        if (asks) line = [];
        else if (typed) line.push({ ...state(), unseen: true });
        // Only the part that changed can need a choice.
        const asked = [next.key, ...waiting.map(({ key }) => key)];
        assert.deepEqual(
          session
            .drafts()
            .status()
            .waiting.filter((key) => !asked.includes(key)),
          [],
          at(),
        );
      } else if (action === "choose") {
        if (!waiting.length) continue;
        const version = pick(["edit", "game"] as const);
        log.push(`choose ${version} ${waiting[0]!.key}`);
        met.chosen++;
        session.drafts().choose(waiting[0]!.key, version);
        // Undo of a choice shows one of the two versions, not the question again.
        const { version: now } = session.history.place;
        for (const entry of line) entry.loose ||= entry.version === now;
      } else if (action === "discard") {
        if (random(2) || (!waiting.length && !differences(screen(page), documents()).length))
          continue;
        log.push("discard");
        met.discarded++;
        assert.equal(await session.discardDrafts(), true);
        assert.deepEqual([session.drafts().changes(), session.drafts().waiting()], [[], []]);
      } else if (action === "reopen") {
        if (random(3)) continue;
        log.push("reopen");
        await session.drafts().flush();
        await session.flush();
        const before = state();
        session.dispose();
        page = await open(projectId);
        // The notices about combined edits end with the visit.
        same({ ...before, combined: [], overlapping: [] });
        line = [];
      } else if (action === "update") {
        if (random(3)) continue;
        log.push(`update ${(await page.update()).status}`);
        // An Update takes the edits with it: Undo goes back to the version before, without them.
        line = [];
      } else {
        const back = 1 + random(line.length);
        for (let count = 1; count <= back && count < line.length; count++) {
          log.push(`undo ${(await session.undo())?.status}`);
          same(line.at(-1 - count)!);
        }
        const depth = Math.min(back, line.length - 1);
        if (!random(4)) {
          const direction = pick(["undo", "redo"] as const);
          log.push(direction);
          await typing(() => session[direction]().catch(chooseFirst));
          line = [state()];
          continue;
        }
        // Now and then the work goes on from an older state.
        const forward = random(4) ? depth : random(depth + 1);
        for (let count = 1; count <= forward; count++) {
          log.push(`redo ${(await session.redo())?.status}`);
          same(line.at(-1 - depth + count)!);
        }
        line.splice(line.length - depth + forward);
        if (line.at(-1)!.loose) line = [];
        else continue;
      }
      const drafts = page.session.drafts().status();
      met.combined += drafts.combined.length;
      met.waiting += drafts.waiting.length;
      line.push(state());
    }
    // Forward as far as it goes, then all the way back to the game as it was at first.
    const { session } = page;
    while (await session.redo().catch(() => undefined)) log.push("redo");
    for (let result; (result = await session.undo().catch(chooseFirst));)
      log.push(`undo ${result.status}`);
    same(first!);
    session.dispose();
  }
  assert.ok(
    Object.values(met).every(Boolean),
    `the orders meet every case: ${JSON.stringify(met)}`,
  );
});

/**
 * The same orders on every run. Each order adds, edits and deletes parts of every kind, updates,
 * leaves edits waiting, reopens the game, and goes up to ten steps back and forward again.
 */
for (const [kind, create, orders] of [
  ["a new game", newSavedGame, 2],
  ["an original game", originalGame, 10],
] as const)
  test(`every Undo, Redo and Restore of ${kind} lands exactly, whatever came before it`, async () => {
    for (let seed = 1; seed <= orders; seed++) {
      const random = randomFrom(seed);
      const pick = <T>(list: readonly T[]) => list[random(list.length)]!;
      const projectId = await create(`undo-walk-${kind.replaceAll(" ", "-")}-${seed}`);
      let page = await open(projectId);
      const versions = new Map<string, Documents>();
      const keep = () => {
        versions.set(page.session.history.capture().cursor!, page.documents());
      };
      const edit = (): ProjectChange => {
        const parts = Object.keys(screen(page)).filter((key) => /^(?!logic:[01]$)\w+:/.test(key));
        const key = random(2) && parts.length ? pick(parts) : "";
        if (key && random(2)) return { key, content: null };
        const kind = key.split(":")[0] || pick(["logic", "picture", "view", "sound"]);
        const content = {
          logic: () =>
            pick(["", `load.view(${10 + random(4)}); `, "load.view.v(v46); ", "if ("]) +
            `return; // ${random(1000)}`,
          picture: () => picture(random(15)),
          view: () => view(1 + random(9)),
          sound: () => sound(1 + random(9)),
        }[kind]!();
        return { key: key || `${kind}:${10 + random(4)}`, content };
      };
      const log: string[] = [];
      const at = () => `seed ${seed}\n${log.join("\n")}`;
      const step = async (direction: "undo" | "redo") => {
        const { session } = page;
        const { cursor, commits, future } = session.history.capture();
        const game = page.documents();
        const shown = screen(page);
        const waits = differences(shown, game).length > 0;
        const result = await session[direction]();
        log.push(`${direction} ${result?.status}`);
        if (!result) return false;
        if (result.status === "draft") {
          assert.deepEqual(differences(page.documents(), game), [], at());
          assert.notDeepEqual(differences(screen(page), shown), [], at());
          return true;
        }
        assert.ok(!waits, `${direction} went past an edit that waits: ${at()}`);
        const target =
          direction === "undo" ? commits.find(({ id }) => id === cursor)!.parent : future[0];
        assert.deepEqual(differences(page.documents(), versions.get(target!)!), [], at());
        assert.ok(page.follows(), at());
        return true;
      };
      keep();
      for (let turn = 0; turn < 40; turn++) {
        const { session } = page;
        const action = pick(["update", "update", "edit", "edit", "steps", "restore", "reopen"]);
        if (action === "edit" || action === "update") {
          const change = edit();
          if (sameProjectContent(change.content, screen(page)[change.key] ?? null)) continue;
          log.push(`${action} ${change.key} ${String(change.content).slice(0, 30)}`);
          session.drafts().stageTransaction([change]);
          if (action === "update") {
            const { status } = await page.update();
            log.push(status);
            // An Update with a mistake in it goes nowhere: the creator gives up on it or goes on.
            if (status === "diagnostics" && random(3)) await session.drafts().clear();
            else keep();
          }
        } else if (action === "steps") {
          const shown = [screen(page)];
          for (let count = 1 + random(10); count && (await step("undo")); count--)
            shown.push(screen(page));
          while (shown.length > 1) {
            shown.pop();
            assert.ok(await step("redo"), at());
            assert.deepEqual(differences(screen(page), shown.at(-1)!), [], at());
          }
        } else if (action === "restore") {
          const { commits, cursor } = session.history.capture();
          const target = pick([commits[0]!, pick(commits)]);
          if (target.id === cursor || session.drafts().status().canUndo) continue;
          log.push(`restore ${commits.indexOf(target)}`);
          await session.restore(target.id);
          assert.deepEqual(differences(page.documents(), versions.get(target.id)!), [], at());
          keep();
        } else {
          log.push("reopen");
          await session.drafts().flush();
          await session.flush();
          const game = page.documents();
          const shown = screen(page);
          session.dispose();
          page = await open(projectId);
          assert.deepEqual(differences(page.documents(), game), [], at());
          assert.deepEqual(differences(screen(page), shown), [], at());
          keep();
        }
        page.tick();
      }
      page.session.dispose();
    }
  });
