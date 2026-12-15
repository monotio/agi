import assert from "node:assert/strict";
import { test } from "node:test";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import type { PreparedProjectEdit } from "../../src/authoring/projectEdit.ts";
import { ProjectHistory } from "../../src/authoring/projectHistory.ts";
import { ProjectModel, type ProjectSnapshot } from "../../src/authoring/projectModel.ts";
import { createContainer } from "../../src/container/container.ts";
import { sha256Hex } from "../../src/crypto.ts";
import { requireProjectId } from "../../src/gameIdentity.ts";
import type { PreviewUpdateOutcome } from "../src/worker/workerProtocol.ts";
import { authoringFingerprint } from "../src/project/gameStorage.ts";
import { createProjectSessionAdmission } from "../src/project/projectSessionAdmission.ts";

test("a deferred edit admission retries the latest image without duplicating its source save", async () => {
  const documents = { "logic:0": "return;" };
  const build = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    documents,
    profileId: "2.936",
  });
  const model = new ProjectModel({ documents, build, digest: sha256Hex });
  const history = new ProjectHistory(sha256Hex);
  history.record(documents, {
    label: "Opened",
    origin: "template",
    author: "creator",
    time: 1,
  });
  const outcomes: PreviewUpdateOutcome[] = [
    { status: "deferred", expected: null, current: null, patchGeneration: 0 },
    { status: "committed", expected: null, current: null, patchGeneration: 1 },
  ];
  const captures: {
    readonly outcome: PreviewUpdateOutcome | undefined;
    readonly save: boolean;
    readonly automatic: boolean;
  }[] = [];
  let releaseBoundary!: () => void;
  let diagnostics: PreparedProjectEdit["diagnostics"] = [];
  const projectId = requireProjectId("admission-collaborator");
  const admission = createProjectSessionAdmission({
    model,
    history,
    data: {
      projectId,
      title: "Admission",
      authoredAt: "",
      files: Object.fromEntries(build.files()),
      words: [],
    },
    openedProjectId: projectId,
    profileId: "2.936",
    lifetime: "initial",
    admission: {
      runToken: "admission-collaborator-run",
      admit: async () => outcomes.shift()!,
    },
    boundary: () =>
      new Promise<void>((resolve) => {
        releaseBoundary = resolve;
      }),
    ready: () => Promise.resolve(true),
    current: () => true,
    writeBlock: () => undefined,
    epoch: () => 0,
    expected: () => ({
      projectId,
      lifetime: "initial",
      generation: 0,
      revision: build.build.identity.revision,
      authoring: authoringFingerprint(undefined),
      buildId: build.build.identity.buildId,
    }),
    forkId: () => undefined,
    persistenceState: () => "saved",
    versions: (snapshot: ProjectSnapshot) =>
      snapshot.keys.map((key) => ({ key, version: snapshot.version(key) })),
    schedule: async <T>(operation: () => Promise<T>) => operation(),
    draftStore: () => undefined,
    removalDrafts: () => [],
    recordOperation: () => {},
    captureSave: (
      _snapshot,
      outcome,
      _nativeInstalled = false,
      save = true,
      _documentOnly = false,
      automatic = false,
    ) => {
      captures.push({ outcome, save, automatic });
    },
    noteAcceptedChanges: () => {},
    checkpointNeeded: () => {},
    notify: () => {},
    diagnostics: () => diagnostics,
    setDiagnostics: (next) => {
      diagnostics = next;
    },
  });

  const result = await admission.apply({
    proposal: model.propose(model.capture(), "Edit", [
      { key: "logic:0", content: 'print("latest"); return;' },
    ]),
    metadata: { label: "Edit", origin: "logic", author: "creator", time: 2 },
  });
  assert.equal(result.status, "committed");
  assert.equal(admission.pendingAdmission !== undefined, true);
  assert.equal(captures.length, 1);
  assert.equal(captures[0]!.outcome?.status, "deferred");
  assert.equal(captures[0]!.save, true);

  releaseBoundary();
  await admission.retryAdmission();
  assert.equal(admission.pendingAdmission, undefined);
  assert.equal(outcomes.length, 0);
  assert.equal(captures.length, 2);
  assert.equal(captures[1]!.outcome?.status, "committed");
  assert.equal(captures[1]!.save, false);
  assert.equal(model.capture().read("logic:0")!.content, 'print("latest"); return;');
});
