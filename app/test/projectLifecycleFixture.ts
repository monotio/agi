import assert from "node:assert/strict";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import type { ProjectContent } from "../../src/authoring/projectContent.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { createContainer } from "../../src/container/container.ts";
import type { ProjectId } from "../../src/gameIdentity.ts";
import { commitProject, loadAuthoredGameWithHistoryLifetime } from "../src/project/gameStorage.ts";
import { openProjectSession, type ProjectSession } from "../src/project/projectSession.ts";
import { testProjectId } from "./identity.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { installWebLocksFixture } from "./webLocksFixture.ts";

export function installProjectLifecycleStorage() {
  installWebLocksFixture();
  const records = installIndexedDbFixture();
  const values = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem(key, value) {
      values.set(key, value);
    },
    removeItem(key) {
      values.delete(key);
    },
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  return { records, storage };
}

export async function storeLifecycleProject(
  name: string,
  documents: Readonly<Record<string, ProjectContent>> = { "logic:0": "return;" },
): Promise<ProjectId> {
  const projectId = testProjectId(name);
  const compiled = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    documents,
    profileId: "2.936",
  });
  await commitProject({
    projectId,
    workspaceId: "initial",
    commitId: "initial",
    expected: null,
    buildId: compiled.build.identity.buildId,
    documents: [],
    data: {
      title: name,
      files: Object.fromEntries(compiled.files()),
      words: [],
      workspace: writeProjectWorkspace(documents),
      authoringConventions: { version: 1 },
    },
  });
  return projectId;
}

export async function openLifecycleProject(
  projectId: ProjectId,
  onAdmit?: () => Promise<void>,
): Promise<ProjectSession> {
  const stored = await loadAuthoredGameWithHistoryLifetime(projectId);
  assert.ok(stored?.lifetime);
  return openProjectSession({
    data: stored.data,
    lifetime: stored.lifetime,
    publish: () => {},
    admission: {
      runToken: crypto.randomUUID(),
      admit: async () => {
        await onAdmit?.();
        return { status: "committed", expected: null, current: null, patchGeneration: 1 };
      },
    },
  });
}

export function submitLifecycleLogic(owner: ProjectSession, source: string) {
  return owner.submit({
    proposal: owner.model.propose(owner.model.capture(), "Message", [
      { key: "logic:0", content: source },
    ]),
    label: "Message",
    origin: "logic",
    author: "creator",
  });
}
