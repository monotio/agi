/**
 * Undo, Redo and Restore against the real game worker. Going back to a version the project
 * already had needs no permission: it always lands, and a game that cannot follow restarts.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { sameProjectContent, type ProjectContent } from "../../src/authoring/projectContent.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { createContainer } from "../../src/container/container.ts";
import type { ProjectId } from "../../src/gameIdentity.ts";
import { createMainProjectAdmission } from "../src/engine/mainProjectAdmission.ts";
import { saveAuthoredGame } from "../src/project/gameStorage.ts";
import { openProjectSession } from "../src/project/projectSession.ts";
import { createWorkerContext } from "../src/worker/context.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { createEngineHost } from "../src/worker/host.ts";
import type { WorkerControl, WorkerInbound, WorkerQueryFn } from "../src/worker/workerProtocol.ts";
import { testProjectId } from "./identity.ts";
import { installSavedGameStorage, storedGame } from "./savedGameSession.ts";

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
