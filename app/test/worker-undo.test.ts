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
import { createContainer } from "../../src/container/container.ts";
import type { ProjectId } from "../../src/gameIdentity.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import { createMainProjectAdmission } from "../src/engine/mainProjectAdmission.ts";
import { saveAuthoredGame } from "../src/project/gameStorage.ts";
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
async function open(projectId: ProjectId) {
  const { data, lifetime } = await storedGame(projectId);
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
  const query = (async (type, extra) => {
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
      let state = (seed * 2654435761) >>> 0;
      const random = (n: number) => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) % n;
      };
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
