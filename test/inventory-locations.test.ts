import assert from "node:assert/strict";
import { test } from "node:test";
import { createContainer, openContainer } from "../src/container/container.ts";
import { compileProjectDocuments } from "../src/authoring/projectDocuments.ts";
import { prepareProjectEdit } from "../src/authoring/projectEdit.ts";
import { ProjectModel } from "../src/authoring/projectModel.ts";
import { inspectProjectReferences } from "../src/authoring/projectReferences.ts";
import { readInventoryObjects } from "../src/authoring/inventory.ts";
import { sha256Hex } from "../src/crypto.ts";
import { PROFILES } from "../src/runtime/profile.ts";

const profileId = "2.936" as const;
const profile = PROFILES[profileId];
const key = (startingRoom: number) => JSON.stringify([{ name: "Key", startingRoom }]);
function compile(extra: Record<string, string>) {
  const documents = { "logic:0": "get(0); return;", words: "[]", bindings: "{}", ...extra };
  const files = Object.fromEntries(createContainer().files);
  return { documents, build: compileProjectDocuments({ files, profileId, documents }) };
}

test("an offstage inventory location is retained without a hard missing-LOGIC dependency", () => {
  const container = openContainer(compile({ inventory: key(42) }).build.files());
  const { references, diagnostics } = inspectProjectReferences({ container, profile });
  assert.deepEqual(
    diagnostics.filter((entry) => entry.severity === "error"),
    [],
  );
  assert.deepEqual(
    references.map(({ document, target }) => [document, target]),
    [["logic:0", { kind: "item", num: 0 }]],
  );
  assert.equal(readInventoryObjects(container.files.get("OBJECT"), profile)[0]!.startingRoom, 42);
});

test("a new location of a thing goes into the game while an unrelated LOGIC is unfinished", () => {
  const model = new ProjectModel({
    ...compile({ "logic:42": "return;", inventory: key(0) }),
    digest: sha256Hex,
  });
  const edit = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Move the key", [
      { key: "inventory", content: key(42) },
    ]),
    profileId,
    policy: {},
    drafts: [{ key: "logic:42", content: "if (unfinished" }],
  });
  assert.equal(edit.status, "ready", JSON.stringify(edit.diagnostics));
  const game = model.apply(edit.application).lastAdmissibleBuild!;
  assert.equal(game.documents()["logic:42"], "return;", "the game keeps the finished LOGIC");
  assert.equal(readInventoryObjects(game.files().get("OBJECT"), profile)[0]!.startingRoom, 42);
});
