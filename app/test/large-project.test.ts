import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { ProjectHistory } from "../../src/authoring/projectHistory.ts";
import {
  readProjectHistory,
  writeProjectHistory,
} from "../../src/authoring/projectHistoryCodec.ts";
import {
  readProjectWorkspace,
  writeProjectWorkspace,
} from "../../src/authoring/projectWorkspace.ts";
import { sha256Hex } from "../../src/crypto.ts";
import { readGameZip, readZipEntries } from "../src/archive/gameZip.ts";
import { buildProjectZip } from "../src/archive/projectArchive.ts";
import type { CachedGameData } from "../src/project/gameTypes.ts";
import { CALLS, createLargeProject, projectSize } from "./largeProject.ts";

/** What a person has after opening a downloaded Project file. */
async function reopen(data: CachedGameData, zip: Uint8Array): Promise<CachedGameData> {
  const { project, files, words } = await readGameZip(zip);
  assert.ok(project, "the file opens as a project");
  const { chats, workspace, projectHistory } = project;
  return { ...data, files, words, chats, workspace, projectHistory };
}
/** Compared as a whole: a difference would print megabytes. */
function assertSame(actual: CachedGameData, expected: CachedGameData, when: string): void {
  for (const part of ["files", "chats", "workspace", "projectHistory"] as const)
    assert.ok(isDeepStrictEqual(actual[part], expected[part]), `${part} differ ${when}`);
}
const entries = async (zip: Uint8Array) =>
  [...(await readZipEntries(zip))].sort(([a], [b]) => (a < b ? -1 : 1));

test("a project built with AI for weeks stays whole when downloaded, opened, edited and downloaded again", async () => {
  const data = createLargeProject({ ...projectSize(1), side: 160 });
  assert.ok(data.projectHistory!.commits.length > 300);
  const first = await buildProjectZip(data);
  const opened = await reopen(data, first);
  assertSame(opened, data, "after opening the download");
  assert.ok(isDeepStrictEqual(await entries(await buildProjectZip(opened)), await entries(first)));

  const documents = {
    ...readProjectWorkspace(opened.workspace!),
    "logic:1": 'print("A new line.");\nreturn;\n',
  };
  const history = new ProjectHistory(
    sha256Hex,
    readProjectHistory(opened.projectHistory!, sha256Hex),
  );
  history.record(documents, { label: "Edit", origin: "logic", author: "creator", time: 9000 });
  const edited = {
    ...opened,
    workspace: writeProjectWorkspace(documents),
    projectHistory: writeProjectHistory(history.capture(), sha256Hex),
  };
  assertSame(await reopen(edited, await buildProjectZip(edited)), edited, "after an edit");
});

test("a project can be downloaded and opened after thousands of steps by the Agent", async () => {
  const tasks = 200;
  const data = createLargeProject({ rooms: 1, sheets: 0, side: 0, tasks, edits: 1 });
  assert.equal(CALLS * tasks, 3000);
  assertSame(await reopen(data, await buildProjectZip(data)), data, "after a long conversation");
});
