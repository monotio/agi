import assert from "node:assert/strict";
import { roomEntryProblem } from "../../src/runtime/roomEntry.ts";

test("stored and runtime Launch inputs reject transition-owned fields together", () => {
  for (const input of [
    { variables: { "0": 1 } },
    { variables: { "2": 4 } },
    { flags: { "5": true } },
  ]) {
    assert.notEqual(roomEntryProblem(input, 256), null);
    assert.throws(
      () => readWorldLaunches({ "1": { entries: [{ id: "bad", name: "Bad", ...input }] } }),
      /room transition/,
    );
  }
});
import { test, type TestContext } from "node:test";
import { validateAuthoringState } from "../../src/authoring/authoringState.ts";
import {
  addLaunch,
  readWorldLaunches,
  selectLaunch,
  type Launch,
} from "../../src/authoring/launches.ts";
import { readProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import type { ProjectId } from "../../src/gameIdentity.ts";
import { buildProjectZip, buildPublicGameZip } from "../src/archive/projectArchive.ts";
import { readGameZip } from "../src/archive/gameZip.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import {
  installSavedGameStorage,
  newSavedGame,
  openSavedGame,
  storedGame,
} from "./savedGameSession.ts";

const records = installSavedGameStorage();

type World = Parameters<typeof addLaunch>[0];

const VACUUM_DEATH: Omit<Launch, "id"> = {
  name: "Vacuum death",
  cameFrom: { room: 8, edge: 3 },
  flags: { "10": true },
  variables: { "3": 7 },
  items: { "0": 255 },
  hero: { x: 92, y: 148 },
  seed: 4242,
};

function readWorld(session: ProjectSession): World {
  return JSON.parse(String(session.model.capture().read("world")?.content)) as World;
}

/** Change the game's Launches the way the room's Launch editor does. */
async function editLaunches(session: ProjectSession, edit: (world: World) => World) {
  await session.stage([{ key: "world", content: JSON.stringify(edit(readWorld(session))) }]);
}

/** What the saved game holds: the workspace world and the authoring state's copy of it. */
async function savedLaunches(projectId: ProjectId) {
  const { data } = await storedGame(projectId);
  const world = JSON.parse(String(readProjectWorkspace(data.workspace)["world"])) as World;
  const authoring = data.authoringState?.["authoring"] as { world: World } | undefined;
  assert.deepEqual(authoring?.world.launches, world.launches);
  return world.launches;
}

async function openNew(t: TestContext, title: string) {
  const projectId = await newSavedGame(title);
  return { projectId, session: await openSavedGame(t, projectId) };
}

test("a Launch is saved with the game, leaves the playable files alone and can be undone after reopening", async (t) => {
  const { projectId, session } = await openNew(t, "Launch round trip");
  const before = (await storedGame(projectId)).data;
  await editLaunches(session, (world) => addLaunch(world, 1, VACUUM_DEATH));
  await session.flush();
  session.dispose();
  const after = (await storedGame(projectId)).data;
  assert.deepEqual(after.files, before.files);
  assert.equal(after.library?.revision, before.library?.revision);

  const reopened = await openSavedGame(t, projectId);
  const launches = { "1": { entries: [{ id: "launch-1", ...VACUUM_DEATH }] } };
  assert.deepEqual(readWorld(reopened).launches, launches);
  await reopened.undo();
  await reopened.flush();
  assert.equal(await savedLaunches(projectId), undefined);
  await reopened.redo();
  await reopened.flush();
  assert.deepEqual(await savedLaunches(projectId), launches);
});

test("Undo pressed as a Launch is added takes back that Launch and leaves the plan", async (t) => {
  const { session } = await openNew(t, "Launch then Undo");
  const plan = { ...readWorld(session), facts: { key: "Under the bridge" } };
  await session.update([{ key: "world", content: JSON.stringify(plan) }]);
  const adding = editLaunches(session, (world) => addLaunch(world, 1, VACUUM_DEATH));
  const undo = session.undo();
  await Promise.all([adding, undo]);
  assert.deepEqual(readWorld(session), plan);
  await session.redo();
  assert.deepEqual(readWorld(session), addLaunch(plan, 1, VACUUM_DEATH));
});

test("a refused save leaves the saved Launches as they were, and Retry saves the new one", async (t) => {
  const { projectId, session } = await openNew(t, "Refused Launch");
  await editLaunches(session, (world) => addLaunch(world, 1, VACUUM_DEATH));
  await session.flush();
  const saved = await savedLaunches(projectId);

  const set = records.set.bind(records);
  const refuse = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
    if (key === projectId) throw new Error("quota");
    return set(key, value);
  });
  await editLaunches(session, (world) => addLaunch(world, 2, { name: "Forest entry" }));
  await assert.rejects(session.flush(), /quota|Could not save/);
  refuse.mock.restore();
  assert.deepEqual(await savedLaunches(projectId), saved);

  await session.retry();
  assert.equal((await savedLaunches(projectId))?.["2"]?.entries[0]?.name, "Forest entry");
});

test("a page that opened before another page's Launch was saved cannot write over it", async (t) => {
  const { projectId, session: first } = await openNew(t, "Launch in two pages");
  const opened = await storedGame(projectId);
  await editLaunches(first, (world) => addLaunch(world, 1, VACUUM_DEATH));
  await first.flush();
  first.dispose();
  const saved = await savedLaunches(projectId);

  const second = await openSavedGame(t, projectId, opened);
  await editLaunches(second, (world) => addLaunch(world, 2, { name: "Forest entry" }));
  await assert.rejects(second.flush());
  assert.equal(second.saveStatus().state, "conflict");
  assert.deepEqual(await savedLaunches(projectId), saved);
});

test("Launches survive a project archive round trip and never reach the playable export", async (t) => {
  const { projectId, session } = await openNew(t, "Launch archive");
  const playable = buildPublicGameZip((await storedGame(projectId)).data);
  await editLaunches(session, (world) =>
    selectLaunch(addLaunch(world, 1, VACUUM_DEATH), 1, "launch-1"),
  );
  await session.flush();
  const { data } = await storedGame(projectId);
  assert.deepEqual(buildPublicGameZip(data), playable);

  const { project } = await readGameZip(await buildProjectZip(data));
  const world = JSON.parse(String(readProjectWorkspace(project!.workspace!)["world"])) as World;
  assert.deepEqual(world.launches, {
    "1": { selected: "launch-1", entries: [{ id: "launch-1", ...VACUUM_DEATH }] },
  });
  const authoring = validateAuthoringState(project!.authoringState!["authoring"]);
  assert.deepEqual(authoring.world.launches, world.launches);
});
