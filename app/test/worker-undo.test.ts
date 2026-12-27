/**
 * Undo, Redo and Restore against the real game worker. Going back to a version the project
 * already had needs no permission: it always lands, and a game that cannot follow restarts.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  diffProjectDocuments,
  sameProjectContent,
  type ProjectChange,
  type ProjectContent,
} from "../../src/authoring/projectContent.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { prepareProjectRenumber } from "../../src/authoring/projectRenumber.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { computeResourceRevision } from "../../src/authoring/resourceRevision.ts";
import { createContainer } from "../../src/container/container.ts";
import type { ProjectId } from "../../src/gameIdentity.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import { createMainProjectAdmission } from "../src/engine/mainProjectAdmission.ts";
import { WorkerQueryTimeoutError } from "../src/engine/workerQueries.ts";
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
  JSON.stringify({
    loops: [{ cels: [{ width: 2, height: 1, pixels: [color, color] }] }],
  });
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
  let loseAnswers = false;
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
    if (loseAnswers && (type === "previewUpdate" || (extra && "transactionId" in extra)))
      throw new WorkerQueryTimeoutError(queryId, type);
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
    roomGenerationChanged: (enabled) => onWorkerMessage(ctx, { type: "authorRooms", enabled }),
    boundary: async () => {
      tick();
      await new Promise((resolve) => setImmediate(resolve));
    },
  });
  // A plan or Launch reaches publication without a worker query. Type just before
  // the project takes it, at the same point in the order of Undo steps.
  const apply = session.model.apply.bind(session.model);
  session.model.apply = (application) => {
    if (during && application.proposal.changes().some(({ key }) => key === "world")) {
      during();
      during = undefined;
    }
    return apply(application);
  };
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
    loseAnswers: (lose: boolean) => (loseAnswers = lose),
    tick,
    update,
    /** Do something once, while the project takes the next change. */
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
  // Undo steps over the question and takes back the change that asked it.
  assert.equal((await session.undo("logic:1"))?.status, "committed");
  assert.deepEqual(documents(), game);
  assert.deepEqual(session.drafts().status().waiting, []);
  assert.equal(shown(), `// Mine\n${logic}`);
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
  const launches = {
    "2": { entries: [{ id: "shore", name: "At the shore" }] },
  };
  await submit("Lake", [
    { key: "logic:2", content: "return;" },
    {
      key: "world",
      content: JSON.stringify({
        rooms: { "2": spot },
        facts: {},
        quests: {},
        launches,
      }),
    },
  ]);
  const roomTest = { name: "Swim", room: 2, steps: [] };
  const tests = JSON.stringify({
    format: "monotio.agi.tests.v2",
    tests: [roomTest],
  });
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
const named = (name: string, value: unknown) => JSON.stringify({ [name]: value });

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

// As in every editor: Undo and Redo walk back and forth, and a new change ends the way forward.
for (const what of ["an Agent change", "a restored version"] as const)
  for (const step of ["an edit", "a Discard"] as const)
    test(`${what} ends Redo of ${step}, and Undo goes on from there`, async (t) => {
      const page = await open(await originalGame(`redo-ends-${what}-${step}`.replaceAll(" ", "-")));
      t.after(() => page.session.dispose());
      const { session } = page;
      const drafts = session.drafts();
      const mine = { key: "logic:10", content: logic("Mine") };
      const door = (num: number) => named("door", { kind: "flag", num });
      await agentChange(page, { key: "notes", content: "Before" });
      drafts.stageTransaction([mine]);
      drafts.stageTransaction([{ key: "bindings", content: door(40) }]);
      if (step === "a Discard") assert.equal(await session.discardDrafts(), true);
      assert.equal((await press(page, "undo", "notes"))[0], "an edit");
      assert.equal(drafts.status().canRedo, true);

      if (what === "a restored version") await session.restore(session.history.place.version!);
      else
        await agentChange(
          page,
          { key: "logic:10", content: logic("Agent") },
          { key: "bindings", content: door(45) },
        );
      const all = () => [page.documents(), screen(page), drafts.waiting()];
      const now = all();
      assert.deepEqual(drafts.waiting(), what === "an Agent change" ? [mine] : []);
      assert.equal(drafts.status().canRedo, false);
      assert.equal((await press(page, "redo", "notes"))[0], "nothing");
      assert.deepEqual(all(), now);
      assert.deepEqual(await press(page, "undo", "logic:10"), [
        "a version",
        undefined,
        mine.content,
      ]);
      assert.equal((await press(page, "redo", "notes"))[0], "a version");
      assert.deepEqual(all(), now);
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

const launch = {
  key: "world",
  content: JSON.stringify({ launches: { "1": { entries: [{ id: "home", name: "At home" }] } } }),
};

for (const cause of ["discard", "AI rooms"])
  test(`a Launch updates the game and autosave when ${cause} makes an edit playable`, async (t) => {
    const page = await open(await originalGame(cause === "discard" ? "discard-call" : "undo-exit"));
    const { session } = page;
    t.after(() => session.dispose());
    if (cause === "discard") {
      await agentChange(page, { key: "logic:20", content: "return;" });
      session.drafts().stage([{ key: "logic:7", content: "call(20); return;" }]);
      assert.equal(
        (await agentChange(page, { key: "logic:20", content: null })).status,
        "diagnostics",
      );
      assert.ok(await session.discardDrafts());
    } else {
      await session.setRoomGeneration(true);
      await session.update([{ key: "logic:7", content: "new.room(50); return;" }]);
      await session.update([{ key: "logic:7", content: "return;" }]);
      await session.setRoomGeneration(false);
      assert.equal((await session.undo())?.status, "diagnostics");
      await session.setRoomGeneration(true);
    }
    const before = computeResourceRevision(page.running());
    assert.equal((await session.stage([launch])).status, "committed");
    await session.flush();
    const running = computeResourceRevision(page.running());
    assert.equal(await session.prepareCheckpoint(running), "ready");
    assert.notEqual(running, before);
  });

test("a Launch saves and reopens while LOGIC has errors", async (t) => {
  const id = await originalGame("launch-logic-error");
  const page = await open(id);
  t.after(() => page.session.dispose());
  assert.equal(
    (await agentChange(page, { key: "logic:7", content: "if (" })).status,
    "diagnostics",
  );
  await page.session.stage([launch]);
  await page.session.flush();
  page.session.dispose();
  const reopened = await open(id);
  t.after(() => reopened.session.dispose());
  assert.match(String(reopened.documents()["world"]), /At home/);
  assert.equal(reopened.documents()["logic:7"], "if (");
});

test("the first Update after a lost Restart answer reaches the restarted game", async (t) => {
  const page = await open(await originalGame("lost-restart"));
  const { session } = page;
  t.after(() => session.dispose());
  session.drafts().stage([{ key: "logic:10", content: ORIGINAL["logic:1"] }]);
  await page.update(10);
  page.tick();
  page.tick();
  assert.equal((await session.undo())?.status, "restartRequired");
  page.loseAnswers(true);
  await assert.rejects(session.restartWithChanges(), WorkerQueryTimeoutError);
  page.loseAnswers(false);
  const change = { key: "logic:7", content: "assignn(v90,1); return;" };
  assert.equal((await session.update([change])).status, "committed");
  assert.equal(page.documents()[change.key], change.content);
  assert.equal(session.pendingRestart, null);
  assert.ok(page.follows());
});

test("a Launch goes into the game at once, so it is later than the lines typed before it", async (t) => {
  const page = await open(await originalGame("launch-over-an-edit"));
  t.after(() => page.session.dispose());
  const { session } = page;
  const empty = { rooms: {}, facts: {}, quests: {} };
  const old = JSON.stringify(empty);
  await agentChange(page, { key: "world", content: old });
  session.drafts().stageTransaction([{ key: "logic:10", content: logic("Mine") }]);
  const launches = {
    "1": { entries: [{ id: "start", name: "At the start" }] },
  };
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

test("a World edited over a restored game that has none opens again after its Update", async (t) => {
  const projectId = await originalGame("world-over-a-restore");
  let page = await open(projectId);
  t.after(() => page.session.dispose());
  const first = page.session.history.place.version!;
  const world = (...titles: readonly string[]) => {
    const rooms = titles.map((title, at) => [10 + at, { title, description: "", exits: {} }]);
    return JSON.stringify({ rooms: Object.fromEntries(rooms), facts: {}, quests: {} });
  };
  await agentChange(page, { key: "world", content: world("Hall") });
  page.session.drafts().stageTransaction([{ key: "world", content: world("Hall", "Cave") }]);
  await page.session.restore(first);
  assert.equal(page.documents()["world"], undefined);
  assert.equal((await page.update()).status, "committed");
  await page.session.flush();
  page.session.dispose();
  page = await open(projectId);
  assert.equal(page.documents()["world"], world("Hall", "Cave"));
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

test("a step made while an Agent change is on its way combines no two versions of the words by lines", async (t) => {
  const page = await open(await originalGame("words-on-the-way"));
  t.after(() => page.session.dispose());
  const words = (first: string, last: string) =>
    JSON.stringify(
      [
        [first, 1],
        ["lamp", 10],
        ["rope", 11],
        [last, 12],
      ],
      null,
      2,
    );
  const before = words("look", "door");
  const agent = words("gaze", "door");
  await agentChange(page, { key: "words", content: before });
  page.during(() => {
    page.session.drafts().stageTransaction([{ key: "words", content: words("look", "shut") }]);
    page.session.drafts().stageTransaction([{ key: "words", content: agent }]);
  });
  await agentChange(page, { key: "words", content: agent });
  assert.deepEqual(await press(page, "undo", "words"), ["a version", before, agent]);
  assert.deepEqual(await press(page, "undo", "words"), ["an edit", before, words("look", "shut")]);
});

test("an edit that the Agent made as well leaves nothing to undo or redo", async (t) => {
  const page = await open(await originalGame("the-same-change-twice"));
  t.after(() => page.session.dispose());
  const same = { key: "bindings", content: named("lamp", { kind: "flag", num: 41 }) };
  page.during(() => page.session.drafts().stageTransaction([same]));
  await agentChange(page, same);
  const texts = ["{}", same.content];
  assert.deepEqual(await press(page, "undo", "bindings"), ["a version", ...texts]);
  assert.deepEqual(await press(page, "undo", "bindings"), ["an edit", "{}", "{}"]);
  await agentChange(page, same);
  assert.deepEqual(await press(page, "redo", "bindings"), ["nothing", same.content, same.content]);
});

test("Undo steps over an edit that waits for a choice, which stays until the creator makes it", async (t) => {
  const projectId = await originalGame("undo-steps-over-a-choice");
  let page = await open(projectId);
  t.after(() => page.session.dispose());
  const asks = () => page.session.drafts().status().waiting;
  const stage = (key: string, content: string) =>
    page.session.drafts().stageTransaction([{ key, content }]);
  await agentChange(page, { key: "logic:10", content: logic("Game") });
  // The creator edits the line that a change on its way changes too.
  page.during(() => stage("logic:10", logic("Mine")));
  await agentChange(page, { key: "logic:10", content: logic("Agent") });
  stage("notes", "Later");
  assert.deepEqual(asks(), ["logic:10"]);
  const game = [logic("Game"), logic("Agent")];
  assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", game[1], game[1]]);
  assert.equal(screen(page)["notes"], undefined);
  assert.deepEqual(asks(), ["logic:10"]);
  assert.deepEqual(await press(page, "undo", "logic:10"), ["a version", game[0], logic("Mine")]);
  assert.deepEqual(asks(), []);
  assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", game[0], game[0]]);
  assert.deepEqual(await press(page, "redo", "logic:10"), ["an edit", game[0], logic("Mine")]);
  assert.deepEqual(await press(page, "redo", "logic:10"), ["a version", game[1], game[1]]);
  assert.deepEqual(await press(page, "redo", "notes"), ["an edit", undefined, "Later"]);
  assert.deepEqual(asks(), ["logic:10"]);

  // The same after a reload, with the waiting part open.
  await page.session.drafts().flush();
  await page.session.flush();
  page.session.dispose();
  page = await open(projectId);
  assert.deepEqual(asks(), ["logic:10"]);
  assert.equal((await page.session.undo("logic:10"))?.status, "draft");
  assert.deepEqual([screen(page)["notes"], asks()], [undefined, ["logic:10"]]);
  assert.deepEqual(await press(page, "undo", "logic:10"), ["a version", game[0], logic("Mine")]);
  assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", game[0], game[0]]);
});

test("an edit made while Undo runs, and in its way, waits and leaves the other steps free", async (t) => {
  const page = await open(await originalGame("typed-in-the-way-of-undo"));
  t.after(() => page.session.dispose());
  const drafts = page.session.drafts();
  const asks = () => drafts.waiting().map(({ content }) => content);
  drafts.stageTransaction([{ key: "logic:10", content: logic("First") }]);
  await agentChange(page, { key: "logic:10", content: logic("Game") });
  drafts.choose("logic:10", "edit");
  drafts.stageTransaction([{ key: "notes", content: "Mine" }]);
  assert.equal((await page.update()).status, "committed");
  await agentChange(page, { key: "logic:10", content: logic("Agent") });
  page.during(() => drafts.stageTransaction([{ key: "logic:10", content: logic("Late") }]));
  assert.equal((await press(page, "undo", "notes"))[0], "a version");
  assert.deepEqual(asks(), [logic("Late")]);
  while (await page.session.undo()) assert.deepEqual(asks(), [logic("Late")]);
  assert.deepEqual(
    [page.documents()["logic:10"], page.documents()["notes"]],
    [undefined, undefined],
  );
});

test("an edit that waits after an Undo stays through older versions and is no step after Redo", async (t) => {
  const page = await open(await originalGame("waits-through-older-versions"));
  t.after(() => page.session.dispose());
  const drafts = page.session.drafts();
  const asks = () => drafts.waiting().map(({ content }) => content);
  const notes = (first: string, last: string) => [first, "2", "3", "4", last].join("\n");
  const stage = (content: string) => drafts.stageTransaction([{ key: "notes", content }]);
  await agentChange(page, { key: "notes", content: notes("1", "5") });
  stage(notes("1", "Mine"));
  await agentChange(page, { key: "picture:10", content: picture(1) });
  await agentChange(page, { key: "notes", content: notes("Agent", "5") });
  const late = notes("Late", "Mine");
  page.during(() => stage(late));
  assert.equal((await press(page, "undo", "notes"))[0], "a version");
  assert.deepEqual(asks(), [late]);
  assert.equal((await press(page, "undo", "notes"))[0], "a version");
  assert.deepEqual(asks(), [late], "an older version does not put another text in its place");
  for (const direction of ["redo", "redo", "undo"] as const)
    assert.equal((await press(page, direction, "notes"))[0], "a version", direction);
  assert.deepEqual(asks(), [late]);
});

test("an edit made while Redo runs, and in its way, waits, and Undo and Redo still go both ways", async (t) => {
  const page = await open(await originalGame("typed-in-the-way-of-redo"));
  t.after(() => page.session.dispose());
  const drafts = page.session.drafts();
  const [game, agent, late] = [logic("Game"), logic("Agent"), logic("Late")];
  await agentChange(page, { key: "logic:10", content: game });
  await agentChange(page, { key: "logic:10", content: agent });
  await page.session.undo();
  page.during(() => drafts.stageTransaction([{ key: "logic:10", content: late }]));
  assert.equal((await press(page, "redo", "logic:10"))[0], "a version");
  for (let count = 0; count < 2; count++) {
    assert.deepEqual(drafts.waiting(), [{ key: "logic:10", content: late }]);
    assert.deepEqual(await press(page, "undo", "logic:10"), ["a version", game, late]);
    assert.deepEqual(drafts.waiting(), []);
    assert.equal((await press(page, "redo", "logic:10"))[0], "a version");
  }
});

test("Undo brings discarded edits back also after an edit was made in its way", async (t) => {
  const page = await open(await originalGame("discard-before-an-edit-in-the-way"));
  t.after(() => page.session.dispose());
  const drafts = page.session.drafts();
  await agentChange(page, { key: "logic:10", content: logic("Game") });
  drafts.stageTransaction([{ key: "notes", content: "Mine" }]);
  assert.equal(await page.session.discardDrafts(), true);
  await agentChange(page, { key: "logic:10", content: logic("Agent") });
  page.during(() => drafts.stageTransaction([{ key: "logic:10", content: logic("Late") }]));
  assert.equal((await press(page, "undo", "notes"))[0], "a version");
  assert.deepEqual(drafts.status().waiting, ["logic:10"]);
  assert.deepEqual(await press(page, "undo", "notes"), ["an edit", undefined, "Mine"]);
  assert.deepEqual(drafts.status().waiting, ["logic:10"]);
});

test("Undo of Discard never replaces a newer waiting edit of the same part", async (t) => {
  // Single-part case: only the waiting part was discarded before the Agent changed it.
  {
    const projectId = await originalGame("discard-same-part-alone");
    let page = await open(projectId);
    t.after(() => page.session.dispose());
    const drafts = page.session.drafts();
    await agentChange(page, { key: "logic:10", content: logic("Game") });
    drafts.stageTransaction([{ key: "logic:10", content: logic("Old") }]);
    assert.equal(await page.session.discardDrafts(), true);
    await agentChange(page, { key: "logic:10", content: logic("Agent") });
    page.during(() => drafts.stageTransaction([{ key: "logic:10", content: logic("New") }]));
    assert.equal((await press(page, "undo", "logic:10"))[0], "a version");
    assert.deepEqual(drafts.waiting(), [{ key: "logic:10", content: logic("New") }]);
    // The next Undo steps cleanly past without bringing back the discarded text.
    assert.deepEqual(await press(page, "undo", "logic:10"), ["a version", undefined, undefined]);
    assert.deepEqual(drafts.waiting(), [{ key: "logic:10", content: logic("New") }]);
    // Its recovery copy still holds the newer edit after a reopen.
    await drafts.flush();
    await page.session.flush();
    page.session.dispose();
    page = await open(projectId);
    assert.deepEqual(page.session.drafts().waiting(), [{ key: "logic:10", content: logic("New") }]);
  }
  // Multi-part case across an intermediate version: the other discarded part still returns.
  const page = await open(await originalGame("discard-same-part-waiting"));
  t.after(() => page.session.dispose());
  const drafts = page.session.drafts();
  await agentChange(page, { key: "logic:10", content: logic("Game") });
  drafts.stageTransaction([{ key: "logic:10", content: logic("Old") }]);
  drafts.stageTransaction([{ key: "notes", content: "Mine" }]);
  assert.equal(await page.session.discardDrafts(), true);
  await agentChange(page, { key: "picture:10", content: picture(1) });
  await agentChange(page, { key: "logic:10", content: logic("Agent") });
  // Pasting into the same LOGIC while Undo runs leaves the newer edit waiting for a choice.
  page.during(() => drafts.stageTransaction([{ key: "logic:10", content: logic("New") }]));
  assert.equal((await press(page, "undo", "logic:10"))[0], "a version");
  assert.deepEqual(drafts.waiting(), [{ key: "logic:10", content: logic("New") }]);
  // Stepping back over the intermediate version and the Discard keeps the waiting edit intact.
  assert.equal((await press(page, "undo", "picture:10"))[0], "a version");
  assert.deepEqual(drafts.waiting(), [{ key: "logic:10", content: logic("New") }]);
  assert.deepEqual(await press(page, "undo", "notes"), ["an edit", undefined, "Mine"]);
  assert.equal(screen(page)["logic:10"], logic("Game"));
  assert.deepEqual(drafts.waiting(), [{ key: "logic:10", content: logic("New") }]);
  // Redo of the Discard discards Notes again and leaves the waiting LOGIC untouched.
  assert.deepEqual(await press(page, "redo", "notes"), ["an edit", undefined, undefined]);
  assert.deepEqual(drafts.waiting(), [{ key: "logic:10", content: logic("New") }]);
  // Undo steps past Notes and the first version without letting an older step replace LOGIC 10.
  assert.deepEqual(await press(page, "undo", "notes"), ["an edit", undefined, "Mine"]);
  assert.deepEqual(await press(page, "undo", "notes"), ["an edit", undefined, undefined]);
  assert.deepEqual(await press(page, "undo", "logic:10"), ["a version", undefined, undefined]);
  assert.deepEqual(drafts.waiting(), [{ key: "logic:10", content: logic("New") }]);
});

test("edits made while an Agent change is on its way go back in the order they were made", async (t) => {
  const page = await open(await originalGame("typed-on-the-way-in-order"));
  t.after(() => page.session.dispose());
  await agentChange(page, { key: "picture:10", content: picture(1) });
  page.during(() => {
    const drafts = page.session.drafts();
    drafts.stageTransaction([{ key: "picture:10", content: picture(2) }]);
    // Both parts change in one step, and the Agent has changed one of them.
    drafts.stageTransaction([
      { key: "picture:10", content: picture(3) },
      { key: "view:10", content: view(1) },
    ]);
  });
  await agentChange(page, { key: "view:10", content: view(2) });
  assert.deepEqual(page.session.drafts().status().waiting, ["view:10"]);
  assert.equal(screen(page)["picture:10"], picture(3));
  const both = () => [screen(page)["picture:10"], screen(page)["view:10"]];
  assert.equal((await press(page, "undo", "view:10"))[0], "a version");
  assert.deepEqual(both(), [picture(3), view(1)]);
  assert.equal((await press(page, "undo", "view:10"))[0], "an edit");
  assert.deepEqual(both(), [picture(2), undefined]);
  assert.equal((await press(page, "undo", "view:10"))[0], "an edit");
  assert.deepEqual(both(), [picture(1), undefined]);
});

test("a line that only compiles without the Agent's change waits, and Undo steps over it", async (t) => {
  const page = await open(await originalGame("typed-on-the-way-no-compile"));
  t.after(() => page.session.dispose());
  const lines = (first: string, last: string) => [first, "// 2", "// 3", "// 4", last].join("\n");
  const [game, mine, agent] = [
    lines("// 1", "end: return;"),
    lines("goto end;", "end: return;"),
    lines("// 1", "return;"),
  ];
  await agentChange(page, { key: "logic:10", content: game });
  page.during(() => page.session.drafts().stageTransaction([{ key: "logic:10", content: mine }]));
  await agentChange(page, { key: "logic:10", content: agent });
  assert.deepEqual(page.session.drafts().status().waiting, ["logic:10"]);
  assert.deepEqual(await press(page, "undo", "logic:10"), ["a version", game, mine]);
  assert.deepEqual(await press(page, "undo", "logic:10"), ["an edit", game, game]);
});

test("an edit made after a choice comes back with Redo, also when its version did", async (t) => {
  const page = await open(await originalGame("redo-after-a-choice"));
  t.after(() => page.session.dispose());
  const drafts = page.session.drafts();
  const stage = (key: string, content: string) => drafts.stageTransaction([{ key, content }]);
  await agentChange(page, { key: "logic:10", content: logic("Game") });
  stage("logic:10", logic("Mine"));
  await agentChange(page, { key: "logic:10", content: logic("Agent") });
  drafts.choose("logic:10", "game");
  await page.session.undo();
  stage("logic:10", logic("Mine again"));
  stage("notes", "Later");
  for (const over of ["an edit", "an edit", "a version"])
    assert.equal((await press(page, "undo", "notes"))[0], over);
  assert.equal((await press(page, "redo", "notes"))[0], "a version");
  assert.deepEqual(drafts.status().waiting, ["logic:10"]);
  assert.deepEqual((await press(page, "redo", "logic:10"))[2], logic("Mine again"));
  assert.deepEqual(drafts.status().waiting, []);
  assert.deepEqual(await press(page, "redo", "notes"), ["an edit", undefined, "Later"]);
});

test("an Agent change after an Undo and a new edit leaves nothing to redo", async (t) => {
  const page = await open(await originalGame("nothing-to-redo"));
  t.after(() => page.session.dispose());
  await agentChange(page, { key: "notes", content: "One" });
  await page.session.undo();
  page.session.drafts().stageTransaction([{ key: "logic:10", content: logic("Mine") }]);
  await agentChange(page, { key: "notes", content: "Two" });
  assert.equal(page.session.drafts().status().canRedo, false);
  assert.deepEqual(await press(page, "redo", "notes"), ["nothing", "Two", "Two"]);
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

test("a combined text set apart after an undone Discard waits, and Redo cannot discard it", async (t) => {
  const page = await open(await originalGame("apart-after-a-discard"));
  t.after(() => page.session.dispose());
  const drafts = page.session.drafts();
  const notes = (first: string, last: string) => [first, "two", "three", last].join("\n");
  await agentChange(page, { key: "notes", content: notes("one", "four") });
  const mine = { key: "notes", content: notes("mine", "four") };
  drafts.stageTransaction([mine]);
  await agentChange(page, { key: "notes", content: notes("one", "Agent") });
  await page.session.discardDrafts();
  assert.equal((await press(page, "undo", "notes"))[0], "an edit");
  drafts.separate("notes");
  assert.deepEqual(drafts.waiting(), [mine]);
  assert.equal(drafts.status().canRedo, false);
  assert.equal((await press(page, "redo", "notes"))[0], "nothing");
  assert.deepEqual(drafts.waiting(), [mine]);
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

test("Change number after Discard changes keeps the way back to the discarded edits", async (t) => {
  const page = await open(await originalGame("discard-then-renumber"));
  t.after(() => page.session.dispose());
  const { session } = page;
  const drafts = session.drafts();
  await agentChange(page, { key: "view:10", content: view(1) });
  drafts.stageTransaction([{ key: "notes", content: "My notes" }]);
  drafts.stageTransaction([{ key: "view:10", content: view(2) }]);
  assert.equal(await session.discardDrafts(), true);

  const plan = prepareProjectRenumber({
    key: "view:10",
    number: 11,
    documents: session.workingSnapshot().documents(),
    profile: PROFILES["2.936"],
  });
  assert.ok(plan.ok);
  const version = drafts.editVersion();
  const result = await session.update(
    diffProjectDocuments(session.model.capture().documents(), plan.documents),
    false,
    undefined,
    { key: "view:10", number: 11 },
  );
  assert.equal(result.status, "committed");
  await session.flush();
  await drafts.clear(version, { from: "view:10", to: "view:11" });
  assert.equal(page.documents()["view:10"], undefined);
  assert.equal(page.documents()["view:11"], view(1));

  // First Undo restores the VIEW's number; the next brings both discarded edits back as they stood.
  assert.deepEqual(await press(page, "undo", "view:10"), ["a version", view(1), view(1)]);
  assert.equal(page.documents()["view:11"], undefined);
  assert.deepEqual(await press(page, "undo", "notes"), ["an edit", undefined, "My notes"]);
  assert.equal(screen(page)["view:10"], view(2));
  assert.equal(screen(page)["view:11"], undefined);
  // Earlier steps keep their original resource numbers.
  assert.deepEqual(await press(page, "undo", "view:10"), ["an edit", view(1), view(1)]);
  assert.equal(screen(page)["view:11"], undefined);
  assert.deepEqual(await press(page, "undo", "notes"), ["an edit", undefined, undefined]);
  // Redo walks back forward through the edits, the Discard, and the number change.
  assert.deepEqual(await press(page, "redo", "notes"), ["an edit", undefined, "My notes"]);
  assert.deepEqual(await press(page, "redo", "view:10"), ["an edit", view(1), view(2)]);
  assert.deepEqual(await press(page, "redo", "notes"), ["an edit", undefined, undefined]);
  assert.deepEqual(await press(page, "redo", "view:11"), ["a version", view(1), view(1)]);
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
  const met = {
    combined: 0,
    waiting: 0,
    chosen: 0,
    meanwhile: 0,
    discarded: 0,
    undo: 0,
    redo: 0,
  };
  for (const seed of [...Array(24).keys(), 117, 170, 234]) {
    const random = randomFrom(seed);
    const pick = <T>(list: readonly T[]) => list[random(list.length)]!;
    const projectId = await originalGame(`undo-agent-${seed}`);
    let page = await open(projectId);
    /** Undo of a choice shows one of the two versions of the part, not the question again. */
    const chosen = new Set<string>();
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
      asked: new Set(chosen),
    });
    type State = ReturnType<typeof state> & { unseen?: boolean };
    /** Every state on the way here, oldest first. */
    let line: State[] = [state()];
    const [first] = line;
    let latest = "notes";
    /** A change, with the `mark` that a text or a document which holds it shows. */
    const change = (from: Documents): ProjectChange & { mark?: string } => {
      const key = `${pick(["logic", "logic", "picture", "view", "sound"])}:${10 + random(2)}`;
      const any = pick([...[key, key, key], "notes", "world", "words", "inventory", "bindings"]);
      // Half of the changes meet the part that changed last.
      const now = (latest = random(2) ? latest : any);
      const old = from[now];
      const name = pick(["lamp", "rope", "cave"]);
      const num = 10 + random(90);
      if (now === "words") {
        const words = JSON.parse(String(old ?? '[["look",1]]')) as [string, number][];
        const others = words.filter(([word]) => word !== name);
        return { key: now, content: JSON.stringify([...others, [name, num]]) };
      }
      if (now === "inventory") {
        const items = JSON.parse(String(old ?? "[]")) as { name: string }[];
        const others = items.filter((item) => item.name !== name);
        return {
          key: now,
          content: JSON.stringify([...others, { name, startingRoom: num }]),
        };
      }
      if (now === "bindings") {
        const bindings = {
          ...JSON.parse(String(old ?? "{}")),
          [name]: { kind: "flag", num },
        };
        const mark = `"${name}":{"kind":"flag","num":${num}}`;
        return { key: now, content: JSON.stringify(bindings), mark };
      }
      if (now === "world") {
        const world = JSON.parse(String(old ?? '{"rooms":{},"facts":{},"quests":{}}'));
        const id = String(10 + random(3));
        const title = `Room ${random(1000)}`;
        world.rooms[id] = { title, description: "", exits: {}, x: 1, y: 1 };
        return { key: now, content: JSON.stringify(world), mark: `"${title}"` };
      }
      if (old !== undefined && now !== "notes" && !random(5)) return { key: now, content: null };
      if (now.startsWith("view")) return { key: now, content: view(1 + random(9)) };
      if (now.startsWith("sound")) return { key: now, content: sound(1 + random(9)) };
      const open = now.startsWith("logic") ? "return;" : now === "notes" ? "Notes" : "vis 1";
      const note = now.startsWith("logic") ? "//" : "#";
      const lines = String(old ?? [open, 1, 2, 3, 4, 5, 6, 7].join(`\n${note} `)).split("\n");
      const mark = `${note} ${random(1000)}`;
      lines[1 + random(lines.length - 1)] = mark;
      return { key: now, content: lines.join("\n"), mark };
    };
    const log: string[] = [];
    const at = () => `seed ${seed}\n${log.join("\n")}`;
    /** No question is ever in the way. */
    const press = (direction: "undo" | "redo") =>
      page.session[direction]().catch((cause: unknown) => assert.fail(`${String(cause)} ${at()}`));
    const same = (wanted: State) => {
      const now = state();
      if (wanted.unseen) return;
      assert.deepEqual(differences(now.game, wanted.game), [], at());
      for (const side of ["shown", "waiting"] as const)
        assert.deepEqual(
          differences(now[side], wanted[side]).filter(
            (key) => !wanted.asked.has(key) && !chosen.has(`${key} ${wanted.version}`),
          ),
          [],
          at(),
        );
      // A notice about two edits can end with a step over an edit made meanwhile, and none starts.
      const ends = /meanwhile edit/.test(at());
      for (const notice of ["combined", "overlapping"] as const) {
        const [is, was] = [[...now[notice]].sort(), [...wanted[notice]].sort()];
        assert.deepEqual(is, ends ? was.filter((key) => is.includes(key)) : was, at());
      }
    };
    /** The creator edits any part while something else runs. The edit must be there after. */
    const meanwhile = async <T>(run: () => Promise<T>) => {
      let edit: ReturnType<typeof change> | undefined;
      page.during(() => {
        const { mark, key, content } = change(screen(page));
        if (page.session.drafts().status().waiting.includes(key)) return;
        if (sameProjectContent(content, screen(page)[key] ?? null)) return;
        // Back at the game's own part, an edit has nothing left to keep.
        if (sameProjectContent(content, page.documents()[key] ?? null)) return;
        edit = { key, content, ...(content === null ? {} : { mark }) };
        log.push(`meanwhile edit ${key} ${String(content).replaceAll("\n", "|")}`);
        page.session.drafts().stageTransaction([{ key, content }]);
      });
      const result = await run();
      page.during(undefined);
      if (edit) {
        met.meanwhile++;
        const { shown, waiting } = state();
        const { key, content, mark } = edit;
        assert.ok(
          [shown[key] ?? null, waiting[key]].some((now) =>
            mark === undefined
              ? now !== undefined && sameProjectContent(now, content)
              : String(now).includes(mark),
          ),
          `the edit made meanwhile is gone ${at()}`,
        );
      }
      return { result, edited: edit !== undefined };
    };
    /** Redo and Undo, or Undo and Redo, end where they began. */
    const thereAndBack = async () => {
      const now = state();
      const ahead = page.session.drafts().status().canRedo && random(4);
      const [there, back] = ahead ? (["redo", "undo"] as const) : (["undo", "redo"] as const);
      const result = await press(there);
      if (result === undefined) return;
      log.push(`${there} ${result.status}, and`);
      const { game, shown, waiting } = state();
      const moved = [
        [game, now.game],
        [shown, now.shown],
        [waiting, now.waiting],
      ].flatMap(([a, b]) => differences(a!, b!));
      assert.notDeepEqual(moved, [], `an idle press ${at()}`);
      log.push(`${back} ${(await press(back))?.status}`);
      met[there]++;
      same(now);
    };
    let ahead = false;
    for (let turn = 0; turn < 30; turn++) {
      const { session, documents } = page;
      const waiting = session.drafts().waiting();
      // The Agent's changes often come while there are steps to redo.
      const actions = [
        ...["edit", "edit", "edit", "agent", "agent"],
        ...["choose", "steps", "steps", "update", "reopen", "discard"],
      ];
      const action = ahead && random(3) ? "agent" : pick(actions);
      ahead = false;
      if (action === "edit") {
        const next = change(screen(page));
        if (waiting.some(({ key }) => key === next.key)) continue;
        if (sameProjectContent(next.content, screen(page)[next.key] ?? null)) continue;
        log.push(`edit ${next.key} ${String(next.content).replaceAll("\n", "|")}`);
        session.drafts().stageTransaction([{ key: next.key, content: next.content }]);
      } else if (action === "agent") {
        const next = change(documents());
        if (sameProjectContent(next.content, documents()[next.key] ?? null)) continue;
        log.push(`agent ${next.key} ${String(next.content).replaceAll("\n", "|")}`);
        const apply = () => agentChange(page, { key: next.key, content: next.content });
        const { result, edited } = random(3)
          ? { result: await apply(), edited: false }
          : await meanwhile(apply);
        log.push(result.status);
        assert.equal(session.drafts().status().canRedo, false, `Redo after a change ${at()}`);
        if (edited) line.push({ ...state(), unseen: true });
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
        chosen.add(waiting[0]!.key).add(`${waiting[0]!.key} ${session.history.place.version}`);
        session.drafts().choose(waiting[0]!.key, version);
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
        const { version } = session.history.place;
        log.push(`update ${(await page.update()).status}`);
        if (session.history.place.version !== version)
          assert.equal(session.drafts().status().canRedo, false, `Redo after a change ${at()}`);
        // An Update takes the edits with it: Undo goes back to the version before, without them.
        line = [];
      } else {
        const back = 1 + random(line.length);
        for (let count = 1; count <= back && count < line.length; count++) {
          log.push(`undo ${(await press("undo"))?.status}`);
          same(line.at(-1 - count)!);
        }
        const depth = Math.min(back, line.length - 1);
        if (!random(4)) {
          const direction = pick(["undo", "redo"] as const);
          log.push(direction);
          await meanwhile(() => press(direction));
          line = [state()];
          continue;
        }
        // Now and then the work goes on from an older state.
        const forward = random(2) ? depth : random(depth + 1);
        for (let count = 1; count <= forward; count++) {
          log.push(`redo ${(await press("redo"))?.status}`);
          same(line.at(-1 - depth + count)!);
        }
        line.splice(line.length - depth + forward);
        ahead = forward < depth;
        continue;
      }
      const drafts = page.session.drafts().status();
      met.combined += drafts.combined.length;
      met.waiting += drafts.waiting.length;
      line.push(state());
      if (drafts.canRedo || !random(3)) await thereAndBack();
    }
    // Forward as far as it goes, then all the way back to the game as it was at first.
    const { session } = page;
    for (let result; (result = await press("redo"));) log.push(`redo ${result.status}`);
    for (let result; (result = await press("undo"));) log.push(`undo ${result.status}`);
    // An edit made while Undo or Redo ran, and in its way, still waits for the creator's choice.
    for (const key of session.drafts().status().waiting) {
      assert.match(at(), /^(undo|redo)\nmeanwhile edit/m);
      session.drafts().choose(key, "game");
    }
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

test("Update carries out a restart that waits, also when only the plan changed since", async (t) => {
  const page = await open(await originalGame("waiting-restart-plan"));
  const { session } = page;
  t.after(() => session.dispose());
  session.drafts().stage([{ key: "logic:10", content: ORIGINAL["logic:1"] }]);
  await page.update(10);
  page.tick();
  page.tick();
  assert.equal((await session.undo())?.status, "restartRequired");
  assert.equal((await session.stage([launch])).status, "committed");
  assert.notEqual(session.pendingRestart, null, "a Launch leaves the restart waiting");
  const second = JSON.stringify({ launches: { "1": { entries: [{ id: "b", name: "Later" }] } } });
  const result = await session.update([{ key: "world", content: second }], false, {
    room: 1,
    beginning: false,
  });
  assert.equal(result.status, "committed");
  assert.equal(session.pendingRestart, null);
  assert.ok(page.follows());
});
