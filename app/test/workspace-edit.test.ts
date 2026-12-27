import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { applyWorkspaceEdit, renameBindingInWorkspace } from "../src/shell/workspaceNames.ts";
import type { EngineApi } from "../src/engine/engineContext.ts";
import type { WorkspaceEdit } from "../../src/logic/lspTypes.ts";

function makeSession(
  revision: number,
  docs: Record<string, string | Uint8Array>,
  status = "committed",
) {
  const staged: { key: string; content: string }[][] = [];
  const session = {
    workingSnapshot: () => ({
      revision,
      keys: Object.keys(docs),
      read: (key: string) =>
        Object.hasOwn(docs, key) ? { key, content: docs[key]!, version: 1 } : undefined,
    }),
    stage: async (changes: readonly { key: string; content: string }[]) => {
      staged.push([...changes]);
      return { status };
    },
  };
  return { session, staged };
}

const MESSAGES = {
  projectChanged: "The project changed. Try Rename again.",
  sourceChanged: "The source changed. Try Rename again.",
  waiting: "The game is waiting. Try Rename at the next game boundary.",
};

const EDIT: WorkspaceEdit = {
  documentChanges: [
    {
      textDocument: { uri: "agi-project:///bindings.json", version: null },
      edits: [
        {
          range: { start: { line: 0, character: 2 }, end: { line: 0, character: 5 } },
          newText: "door",
        },
      ],
    },
    {
      textDocument: { uri: "agi-project:///logic.1.lgc", version: 1 },
      edits: [
        {
          range: { start: { line: 0, character: 4 }, end: { line: 0, character: 7 } },
          newText: "door",
        },
        {
          range: { start: { line: 1, character: 6 }, end: { line: 1, character: 9 } },
          newText: "door",
        },
      ],
    },
  ],
};

describe("applyWorkspaceEdit", () => {
  test("applies multi-document LSP edits and stages the spliced sources", async () => {
    const docs = {
      bindings: '{"old": {"kind": "flag", "num": 40}}',
      "logic:1": "set(old);\nreset(old);\n",
    };
    const { session, staged } = makeSession(3, docs);
    await applyWorkspaceEdit({
      session,
      revision: 3,
      edit: EDIT,
      expectedSource: (key) => (key === "bindings" ? docs.bindings : docs["logic:1"]),
      messages: MESSAGES,
    });
    assert.deepEqual(staged, [
      [
        { key: "bindings", content: '{"door": {"kind": "flag", "num": 40}}' },
        { key: "logic:1", content: "set(door);\nreset(door);\n" },
      ],
    ]);
  });

  test("refuses when the project revision changed", async () => {
    const docs = { bindings: '{"old": {}}', "logic:1": "set(old);\nreset(old);\n" };
    const { session, staged } = makeSession(4, docs);
    await assert.rejects(
      () =>
        applyWorkspaceEdit({
          session,
          revision: 3,
          edit: EDIT,
          expectedSource: (key) => (key === "bindings" ? docs.bindings : docs["logic:1"]),
          messages: MESSAGES,
        }),
      /The project changed\. Try Rename again\./,
    );
    assert.equal(staged.length, 0);
  });

  test("refuses when a document no longer matches the source the edit was made for", async () => {
    const docs = {
      bindings: '{"old": {"kind": "flag", "num": 40}}',
      "logic:1": "set(old);\n// edited\nreset(old);\n",
    };
    const { session, staged } = makeSession(3, docs);
    await assert.rejects(
      () =>
        applyWorkspaceEdit({
          session,
          revision: 3,
          edit: EDIT,
          expectedSource: (key) =>
            key === "bindings" ? docs.bindings : "set(old);\nreset(old);\n",
          messages: MESSAGES,
        }),
      /The source changed\. Try Rename again\./,
    );
    assert.equal(staged.length, 0);
  });

  test("refuses when the open editor buffer disagrees with the staged snapshot", async () => {
    const docs = {
      bindings: '{"old": {"kind": "flag", "num": 40}}',
      "logic:1": "set(old);\nreset(old);\n",
    };
    const { session, staged } = makeSession(3, docs);
    await assert.rejects(
      () =>
        applyWorkspaceEdit({
          session,
          revision: 3,
          edit: EDIT,
          expectedSource: (key) => (key === "bindings" ? docs.bindings : docs["logic:1"]),
          currentSource: (key) => key !== "logic:1",
          messages: { ...MESSAGES, sourceChanged: "The source changed. Retry the edit." },
        }),
      /The source changed\. Retry the edit\./,
    );
    assert.equal(staged.length, 0);
  });

  test("refuses when the session cannot stage at a waiting boundary", async () => {
    const docs = {
      bindings: '{"old": {"kind": "flag", "num": 40}}',
      "logic:1": "set(old);\nreset(old);\n",
    };
    const { session } = makeSession(3, docs, "waiting");
    await assert.rejects(
      () =>
        applyWorkspaceEdit({
          session,
          revision: 3,
          edit: EDIT,
          expectedSource: (key) => (key === "bindings" ? docs.bindings : docs["logic:1"]),
          messages: MESSAGES,
        }),
      /The game is waiting\. Try Rename at the next game boundary\./,
    );
  });

  test("resolves custom editor URIs through uriOf", async () => {
    const docs = { "logic:1": "set(old);\n" };
    const { session, staged } = makeSession(1, docs);
    await applyWorkspaceEdit({
      session,
      revision: 1,
      edit: {
        documentChanges: [
          {
            textDocument: { uri: "agi-workspace://abc/logic:1", version: 1 },
            edits: [
              {
                range: { start: { line: 0, character: 4 }, end: { line: 0, character: 7 } },
                newText: "next",
              },
            ],
          },
        ],
      },
      expectedSource: () => docs["logic:1"],
      uriOf: (key) => `agi-workspace://abc/${key}`,
      messages: MESSAGES,
    });
    assert.deepEqual(staged, [[{ key: "logic:1", content: "set(next);\n" }]]);
  });

  test("renameBindingInWorkspace refuses when a document changes under the same revision", async () => {
    const initial: Record<string, string> = {
      bindings: JSON.stringify({ old_flag: { kind: "flag", num: 40 } }, null, 2),
      "logic:1": "set(old_flag);\nreturn;\n",
    };
    const mutated: Record<string, string> = {
      ...initial,
      "logic:1": "// changed\nset(old_flag);\nreturn;\n",
    };
    let reads = 0;
    const staged: { key: string; content: string }[][] = [];
    const engine = {
      roomMap: { resources: { value: { profile: { id: "2.936" } } } },
      getProjectSession: () => ({
        workingSnapshot: () => {
          const docs = reads++ === 0 ? initial : mutated;
          return {
            revision: 5,
            keys: Object.keys(docs),
            read: (key: string) =>
              Object.hasOwn(docs, key) ? { content: docs[key]!, version: 1 } : undefined,
            version: () => 1,
          };
        },
        stage: async (changes: readonly { key: string; content: string }[]) => {
          staged.push([...changes]);
          return { status: "committed" };
        },
      }),
    } as unknown as EngineApi;
    await assert.rejects(
      () => renameBindingInWorkspace(engine, undefined, "old_flag", "new_flag"),
      /The source changed\. Try Rename again\./,
    );
    assert.equal(staged.length, 0);
  });
});
