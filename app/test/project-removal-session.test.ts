import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ProjectChange } from "../../src/authoring/projectContent.ts";
import { readProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { openContainer } from "../../src/container/container.ts";
import type { ProjectId } from "../../src/gameIdentity.ts";
import { DEFAULT_V2_PROFILE } from "../../src/runtime/profile.ts";
import { createSoundDocument } from "../../src/sound/document.ts";
import { preparePartDraftRemoval } from "../src/project/projectPartDrafts.ts";
import { soundProjectChanges } from "../src/studio/sound/soundEdits.ts";
import {
  installSavedGameStorage,
  newSavedGame,
  openSavedGame,
  storedGame,
} from "./savedGameSession.ts";

installSavedGameStorage();

const sound = createSoundDocument().encode();

/** A saved game holding `changes`, closed again. */
async function gameWith(
  t: TestContext,
  title: string,
  changes: readonly ProjectChange[],
): Promise<ProjectId> {
  const projectId = await newSavedGame(title);
  const session = await openSavedGame(t, projectId);
  const outcome = await session.update(changes);
  assert.equal(outcome.status, "committed", JSON.stringify(outcome));
  await session.flush();
  session.dispose();
  return projectId;
}

async function savedSound(projectId: ProjectId, num: number) {
  const { data } = await storedGame(projectId);
  return openContainer(new Map(Object.entries(data.files))).getResource("sound", num);
}

test("a SOUND that a LOGIC still plays stays in the saved game, and the refusal names the LOGIC", async (t) => {
  const projectId = await gameWith(t, "Used cue", [
    { key: "sound:42", content: sound },
    { key: "logic:1", content: "sound(42, f90); return;" },
  ]);
  const before = (await storedGame(projectId)).data;
  const session = await openSavedGame(t, projectId);
  const outcome = await session.update([{ key: "sound:42", content: null }]);
  assert.equal(outcome.status, "diagnostics");
  assert.ok(
    outcome.diagnostics.some(
      ({ document, message }) =>
        document === "logic:1" && /sound:42 is still used by logic:1/.test(message),
    ),
    JSON.stringify(outcome.diagnostics),
  );
  await session.flush();
  const after = (await storedGame(projectId)).data;
  assert.equal(after.generation, before.generation);
  assert.deepEqual(after.files, before.files);
});

test("deleting a SOUND with its last use is one change, leaves other parts alone and stays after reopening", async (t) => {
  const projectId = await gameWith(t, "Cue and trigger", [
    { key: "sound:42", content: sound },
    { key: "sound:43", content: sound },
    { key: "logic:1", content: "sound(42, f90); return;" },
  ]);
  const kept = await savedSound(projectId, 43);
  assert.ok(kept);
  const session = await openSavedGame(t, projectId);
  const commits = session.history.capture().commits.length;
  const outcome = await session.update([
    { key: "sound:42", content: null },
    { key: "logic:1", content: "return;" },
  ]);
  assert.equal(outcome.status, "committed", JSON.stringify(outcome));
  assert.equal(session.history.capture().commits.length, commits + 1);
  await session.flush();
  session.dispose();
  assert.equal(await savedSound(projectId, 42), null);
  assert.deepEqual(await savedSound(projectId, 43), kept);
  const reopened = await openSavedGame(t, projectId);
  assert.equal(reopened.model.capture().read("sound:42"), undefined);
  assert.equal(reopened.model.capture().read("logic:1")?.content, "return;");
});

test("an Agent cannot delete a SOUND that the creator's unsaved LOGIC plays", async (t) => {
  const projectId = await gameWith(t, "Unsaved use", [{ key: "sound:42", content: sound }]);
  const session = await openSavedGame(t, projectId);
  await session.stage([{ key: "logic:1", content: "sound(42, f90); return;" }]);
  const remove = () =>
    session.submit({
      proposal: session.model.propose(session.model.capture(), "Remove cue", [
        { key: "sound:42", content: null },
      ]),
      label: "Remove cue",
      origin: "agent",
      author: "agent",
    });
  const refused = await remove();
  assert.equal(refused.status, "diagnostics");
  assert.ok(
    refused.diagnostics.some(({ message }) => /still used by draft logic:1/.test(message)),
    JSON.stringify(refused.diagnostics),
  );
  await session.stage([{ key: "logic:1", content: "return;" }]);
  assert.equal((await remove()).status, "committed");
});

test("undoing a new SOUND takes its tempo back too, and both stay gone after reopening", async (t) => {
  const projectId = await gameWith(t, "Undone cue", [{ key: "logic:1", content: "return;" }]);
  const session = await openSavedGame(t, projectId);
  const outcome = await session.update(soundProjectChanges("sound:42", sound, 90));
  assert.equal(outcome.status, "committed", JSON.stringify(outcome));
  await session.flush();
  assert.ok(readProjectWorkspace((await storedGame(projectId)).data.workspace)["music"]);
  await session.undo();
  await session.flush();
  session.dispose();
  const reopened = await openSavedGame(t, projectId);
  assert.equal(reopened.model.capture().read("sound:42"), undefined);
  assert.equal(reopened.model.capture().read("music"), undefined);
});

test("a SOUND made in the Sound editor can be deleted; other SOUNDs keep their tempo", async (t) => {
  const projectId = await gameWith(t, "Two cues", soundProjectChanges("sound:42", sound, 90));
  const session = await openSavedGame(t, projectId);
  const music = String(session.model.capture().read("music")!.content);
  await session.update(soundProjectChanges("sound:43", sound, 150, music));
  const plan = preparePartDraftRemoval(session.model.capture(), "sound:42", DEFAULT_V2_PROFILE);
  assert.deepEqual(plan.messages, [], "nothing uses it");
  const outcome = await session.update(plan.changes);
  assert.equal(outcome.status, "committed", JSON.stringify(outcome));
  await session.flush();
  session.dispose();
  const reopened = (await openSavedGame(t, projectId)).model.capture();
  assert.equal(reopened.read("sound:42"), undefined);
  assert.deepEqual(Object.keys(JSON.parse(String(reopened.read("music")!.content))), ["43"]);
});
