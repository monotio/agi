import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256Hex } from "../src/crypto.ts";
import { ProjectModel } from "../src/authoring/projectModel.ts";
import { prepareProjectEdit } from "../src/authoring/projectEdit.ts";
import {
  compileProjectDocuments,
  readProjectDocuments,
} from "../src/authoring/projectDocuments.ts";
import { createStarterProject } from "../src/authoring/starterProject.ts";
import { containerFromResources, openContainer } from "../src/container/container.ts";
import { buildLogicResource } from "../src/logic/resource.ts";
import { buildWordsTok, parseWordsTok } from "../src/logic/words.ts";
import { compileProjectLogic } from "../src/authoring/projectLogic.ts";
import { PROFILES } from "../src/runtime/profile.ts";
import { createLogicLspServer } from "../src/logic/lspServer.ts";
import type { LspOperations } from "../src/logic/lspTypes.ts";

function setup() {
  const project = createStarterProject("blank");
  const files = Object.fromEntries(project.files());
  const documents = readProjectDocuments({ files, profileId: "2.936" }).documents;
  const build = compileProjectDocuments({ files, documents, profileId: "2.936" });
  return new ProjectModel({
    documents: { ...documents, tests: "[]", references: Uint8Array.of(9, 8) },
    digest: sha256Hex,
    build,
  });
}

for (const [document, content] of [
  ["words", '[["look",1],["bad☃",2]]'],
  ["inventory", '[{"name":"lamp","startingRoom":1},{"name":"coin","startingRoom":999}]'],
] as const) {
  test(`${document} diagnostics identify the entry to open`, () => {
    const model = setup();
    const result = prepareProjectEdit({
      model,
      proposal: model.propose(model.capture(), "Invalid entry", [{ key: document, content }]),
      profileId: "2.936",
      policy: {},
    });
    const finding = result.diagnostics.find((entry) => entry.document === document)!;
    assert.ok(finding);
    assert.equal(finding.row, 1);
  });
}

test("a room-plan removal problem locates the exit in its world document", () => {
  const model = setup();
  const world =
    '{"rooms":{"1":{"title":"Meadow","description":"","exits":{"north":253}}},"facts":{},"quests":{}}';
  const added = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Plan", [
      { key: "logic:253", content: "return;" },
      { key: "world", content: world },
    ]),
    profileId: "2.936",
    policy: {},
  });
  model.apply(added.application);
  const removed = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Remove", [{ key: "logic:253", content: null }]),
    profileId: "2.936",
    policy: {},
  });
  const finding = removed.diagnostics.find((entry) => entry.document === "world")!;
  assert.ok(finding);
  assert.equal(world.slice(finding.start, finding.end), "253");
});

for (const [document, content, message] of [
  [
    "tests",
    '{"format":"monotio.agi.tests.v1","tests":[{"name":"Visit","room":253,"steps":[],"expect":{}}]}',
    "still enters",
  ],
  [
    "tests",
    '{"format":"monotio.agi.tests.v1","tests":[{"name":"Visit","room":1,"steps":[],"expect":{"room":253}}]}',
    "still expects",
  ],
  [
    "tests",
    '{"format":"monotio.agi.tests.v1","tests":[{"name":"Visit","room":1,"steps":[{"action":"wait","ticks":1,"until":{"room":253}}],"expect":{}}]}',
    "still waits",
  ],
  ["references", '[{"id":"ref","kind":"room","target":253,"images":[]}]', "still targets"],
] as const) {
  test(
    document === "tests"
      ? `Tests never block game edits: room deletion preserves the document that ${message}`
      : `${document} removal navigation locates the field that ${message}`,
    () => {
      const model = setup();
      const added = prepareProjectEdit({
        model,
        proposal: model.propose(model.capture(), "Metadata", [
          { key: "logic:253", content: "return;" },
          {
            key: "tests",
            content:
              document === "tests" ? content : '{"format":"monotio.agi.tests.v1","tests":[]}',
          },
          { key: "references", content: document === "references" ? content : "[]" },
        ]),
        profileId: "2.936",
        policy: {},
      });
      assert.equal(added.status, "ready", JSON.stringify(added.diagnostics));
      model.apply(added.application);
      const removed = prepareProjectEdit({
        model,
        proposal: model.propose(model.capture(), "Remove", [{ key: "logic:253", content: null }]),
        profileId: "2.936",
        policy: {},
      });
      if (document === "tests") {
        assert.equal(removed.status, "ready", JSON.stringify(removed.diagnostics));
        model.apply(removed.application);
        assert.equal(model.capture().read("logic:253"), undefined);
        assert.equal(model.capture().read("tests")!.content, content);
      } else {
        const finding = removed.diagnostics.find(
          (entry) => entry.document === document && entry.message.includes(message),
        )!;
        assert.ok(finding, JSON.stringify(removed.diagnostics));
        assert.equal(content.slice(finding.start, finding.end), "253");
      }
    },
  );
}

for (const [name, state, message] of [
  ["missing inventory", { items: { "253": 1 } }, "Inventory item 253 is missing from OBJECT."],
  [
    "transition-owned flag",
    { flags: { "5": true } },
    "Launch flags 5 is set by the room transition.",
  ],
] as const) {
  test(`Launch ${name} problems locate their entry`, () => {
    const model = setup();
    const content = JSON.stringify({
      rooms: {},
      facts: {},
      quests: {},
      launches: { "1": { entries: [{ id: "bad", name: "Bad", ...state }] } },
    });
    const result = prepareProjectEdit({
      model,
      proposal: model.propose(model.capture(), "Launch", [{ key: "world", content }]),
      profileId: "2.936",
      policy: { launch: { room: 1, id: "bad" } },
    });
    const finding = result.diagnostics.find(
      (entry) => entry.document === "world" && entry.message.includes(message),
    );
    assert.ok(finding, JSON.stringify(result.diagnostics));
    assert.equal(JSON.parse(content.slice(finding.start, finding.end)).id, "bad");
  });
}

for (const [name, source, operand, message] of [
  [
    "SOUND",
    "sound(s5, f180); return;",
    "s5",
    "There is no SOUND 5. Add it, or change this number.",
  ],
  [
    "SOUND zero",
    "sound(s0, f180); return;",
    "s0",
    "There is no SOUND 0. Add it, or change this number.",
  ],
  [
    "VIEW",
    "set.view(o0, 253); return;",
    "253",
    "There is no VIEW 253. Add it, or change this number.",
  ],
  ["LOGIC", "call(253); return;", "253", "There is no LOGIC 253. Add it, or change this number."],
  [
    "sealed room",
    "new.room(253); return;",
    "253",
    "There is no LOGIC 253. Add it, or change this number.",
  ],
  ["word group", "if (said(12345)) { return; } return;", "12345", "WORDS has no group 12345."],
  ["object", "get(i253); return;", "i253", "There is no object 253."],
  ["operand bounds", "sound(256, f180); return;", "256", "Use 0 to 255."],
  ["message", "print(m0); return;", "m0", "Message numbers go from 1 to 255."],
  ["syntax", "sound(s5 f180); return;", "f180", "Add , before f180."],
  [
    "quoted word",
    'if (said("missingword")) { return; } return;',
    '"missingword"',
    "is not in the dictionary",
  ],
  ["object bounds", "animate.obj(o256); return;", "o256", "o256 is too high."],
  [
    "second said group",
    "if (said(1,12345)) { return; } return;",
    "12345",
    "WORDS has no group 12345.",
  ],
] as const) {
  test(`project ${name} diagnostic retains its authored operand range`, () => {
    const model = setup();
    const content = `// authored origin\n${source}`;
    const result = prepareProjectEdit({
      model,
      proposal: model.propose(model.capture(), "Broken operand", [{ key: "logic:1", content }]),
      profileId: "2.936",
      policy: {},
    });
    const finding = result.diagnostics.find(
      (entry) => entry.document === "logic:1" && entry.message.includes(message),
    );
    assert.ok(finding, JSON.stringify(result.diagnostics));
    assert.equal(finding.severity, "error");
    assert.deepEqual(
      { start: finding.start, end: finding.end },
      {
        start: content.indexOf(operand),
        end: content.indexOf(operand) + operand.length,
      },
    );
  });
}

test("prepared missing-flag markers and quick fixes share the callback operand range", () => {
  const model = setup();
  const source = "// authored callback\nsound(s1, door_done); return;";
  const prepared = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Callback", [{ key: "logic:1", content: source }]),
    profileId: "2.936",
    policy: {},
  });
  assert.equal(prepared.status, "diagnostics");
  assert.equal(prepared.diagnostics.length, 1);
  const finding = prepared.diagnostics[0]!;
  assert.equal(
    finding.message,
    "Line 2: No flag is named door_done. Check the spelling, or give a flag this name.",
  );
  assert.equal(source.slice(finding.start, finding.end), "door_done");
  const uri = "agi-project:///logic.1.lgc";
  const server = createLogicLspServer({
    project: {
      profileId: "2.936",
      words: [],
      bindings: {},
      documents: { "logic:1": { source, version: 1 } },
      diagnostics: prepared.diagnostics,
    },
  });
  const range = { start: { line: 1, character: 10 }, end: { line: 1, character: 19 } };
  const diagnostics = server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "textDocument/diagnostic",
    params: { textDocument: { uri } },
  })!.result as LspOperations["textDocument/diagnostic"];
  assert.deepEqual(diagnostics.items, [
    {
      range,
      message: "Line 2: No flag is named door_done. Check the spelling, or give a flag this name.",
      severity: 1,
      source: "agi-logic",
    },
  ]);
  const actions = server.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "textDocument/codeAction",
    params: { textDocument: { uri }, range, context: { diagnostics: diagnostics.items } },
  })!.result as LspOperations["textDocument/codeAction"];
  const create = actions.find((action) => action.title === "Create flag door_done (Flag 16)")!;
  assert.ok(create);
  assert.deepEqual(create.diagnostics, diagnostics.items);
  assert.equal(create.edit.documentChanges[0]!.textDocument.uri, "agi-project:///bindings.json");
  assert.deepEqual(JSON.parse(create.edit.documentChanges[0]!.edits[0]!.newText), {
    door_done: { kind: "flag", num: 16 },
  });
  const unrelated = server.handle({
    jsonrpc: "2.0",
    id: 3,
    method: "textDocument/codeAction",
    params: {
      textDocument: { uri },
      range: { start: { line: 1, character: 6 }, end: { line: 1, character: 8 } },
      context: { diagnostics: diagnostics.items },
    },
  })!.result as LspOperations["textDocument/codeAction"];
  assert.ok(unrelated.every((action) => !action.title.startsWith("Create flag")));
});

test("PICTURE removal diagnostics locate the computed operand", () => {
  const model = setup();
  const source = "v20=253; draw.pic(v20); return;";
  const added = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Picture", [
      { key: "logic:1", content: source },
      { key: "picture:253", content: "end\n" },
    ]),
    profileId: "2.936",
    policy: {},
  });
  assert.equal(added.status, "ready");
  model.apply(added.application);
  const removed = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Remove picture", [
      { key: "picture:253", content: null },
    ]),
    profileId: "2.936",
    policy: {},
  });
  const finding = removed.diagnostics.find(
    (entry) => entry.document === "logic:1" && entry.code === "removal-use",
  )!;
  assert.ok(finding);
  assert.equal(source.slice(finding.start, finding.end), "v20");
});

test("source diagnostics use the compiler's canonical WORDS dictionary", () => {
  const model = setup();
  const result = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Words", [
      { key: "words", content: '[["LOOK",100]]' },
      { key: "logic:1", content: 'if (said("look")) { return; } return;' },
    ]),
    profileId: "2.936",
    policy: {},
  });
  assert.equal(result.status, "ready", JSON.stringify(result.diagnostics));
});

test("project Problems retain system-name shadow warnings at the authored use", () => {
  const model = setup();
  const source = "current_room=1; return;";
  const result = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Names", [
      { key: "bindings", content: '{"current_room":{"kind":"variable","num":20}}' },
      { key: "logic:1", content: source },
    ]),
    profileId: "2.936",
    policy: {},
  });
  const warning = result.diagnostics.find(
    (entry) => entry.document === "logic:1" && entry.message.includes("shadows built-in"),
  )!;
  assert.ok(warning, JSON.stringify(result.diagnostics));
  assert.equal(warning.severity, "warning");
  assert.equal(source.slice(warning.start, warning.end), "current_room");
});

test("a LOGIC that picks its room while running never blocks a deleted room; a literal use and a plan do", () => {
  const model = setup();
  const add = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Room", [
      { key: "logic:0", content: "return;" },
      { key: "logic:99", content: 'get.num("Room",v20);new.room.v(v20);return;' },
      { key: "logic:254", content: "return;" },
      { key: "tests", content: '{"format":"monotio.agi.tests.v1","tests":[]}' },
      { key: "references", content: "[]" },
    ]),
    profileId: "2.936",
    policy: {},
  });
  assert.equal(add.status, "ready");
  model.apply(add.application);
  const proposal = model.propose(model.capture(), "Remove", [{ key: "logic:254", content: null }]);
  const deleted = prepareProjectEdit({ model, proposal, profileId: "2.936", policy: {} });
  assert.equal(deleted.status, "ready");
  assert.equal(deleted.diagnostics.length, 1);
  const jump = deleted.diagnostics[0]!;
  assert.equal(jump.severity, "warning");
  assert.match(
    jump.message,
    /^Room 254 .* computed room jump in LOGIC 99 \(the debug teleport\)\.$/,
  );
  assert.equal('get.num("Room",v20);new.room.v(v20);return;'.slice(jump.start, jump.end), "v20");
  // The same holds for a shared LOGIC, in the game and in an edit that waits.
  const edits = [{ key: "logic:99", content: "call.v(v20);return;" }];
  for (const [changes, drafts] of [
    [edits, []],
    [[{ key: "logic:99", content: "return;" }], [{ ...edits[0]!, key: "logic:98" }]],
  ]) {
    const shared = prepareProjectEdit({
      model,
      proposal: model.propose(model.capture(), "Remove", [
        { key: "logic:254", content: null },
        ...changes!,
      ]),
      drafts,
      profileId: "2.936",
      policy: {},
    });
    const logic = drafts!.length ? 98 : 99;
    assert.equal(shared.status, "ready", JSON.stringify(shared.diagnostics));
    assert.deepEqual(
      shared.diagnostics.map(({ document, severity, message }) => [document, severity, message]),
      [
        [
          `logic:${logic}`,
          "warning",
          `LOGIC ${logic} picks a LOGIC while running (call.v), so it may still use LOGIC 254.`,
        ],
      ],
    );
  }
  for (const uses of [
    { "logic:99": "new.room(254);return;" },
    { "logic:99": "call(254);return;" },
    { "logic:99": "v20=254;new.room.v(v20);return;" },
    { "logic:99": "return;", bindings: '{"garden":{"kind":"logic","num":254}}' },
    {
      "logic:99": "return;",
      world:
        '{"rooms":{"254":{"title":"Garden","description":"","exits":{}}},"facts":{},"quests":{}}',
    },
  ]) {
    const hard = model.propose(model.capture(), "Remove", [
      { key: "logic:254", content: null },
      ...Object.entries(uses).map(([key, content]) => ({ key, content })),
    ]);
    const refused = prepareProjectEdit({
      model,
      proposal: hard,
      profileId: "2.936",
      policy: {},
    });
    assert.equal(refused.status, "diagnostics");
    assert.ok(refused.diagnostics.some((d) => d.severity === "error"));
  }
});
test("a LOGIC that picks its VIEW while running never blocks a deleted VIEW; one that names it does", () => {
  const model = setup();
  const view = JSON.stringify({ loops: [{ cels: [{ width: 1, height: 1, pixels: [1] }] }] });
  const add = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Old game", [
      { key: "logic:0", content: "return;" },
      { key: "logic:6", content: "load.view.v(v46);\nset.view.v(o1,v47);\nreturn;" },
      { key: "logic:7", content: "load.view.v(v46);\nreturn;" },
      { key: "view:10", content: view },
      { key: "view:11", content: view },
      { key: "references", content: "[]" },
    ]),
    profileId: "2.936",
    policy: {},
  });
  assert.equal(add.status, "ready", JSON.stringify(add.diagnostics));
  model.apply(add.application);
  const remove = (changes: Record<string, string | null>) =>
    prepareProjectEdit({
      model,
      proposal: model.propose(
        model.capture(),
        "Delete",
        Object.entries(changes).map(([key, content]) => ({ key, content })),
      ),
      profileId: "2.936",
      policy: {},
    });
  const deleted = remove({ "view:10": null, "view:11": null });
  assert.equal(deleted.status, "ready");
  assert.deepEqual(
    deleted.diagnostics.map(({ document, severity, message }) => [document, severity, message]),
    [10, 11].map((view) => [
      "logic:6",
      "warning",
      `LOGIC 6 picks a VIEW while running (load.view.v), so it may still use VIEW ${view}.`,
    ]),
  );
  const named = remove({ "view:10": null, "logic:7": "load.view(10);\nreturn;" });
  assert.equal(named.status, "diagnostics");
  assert.ok(
    named.diagnostics.some(
      ({ document, severity }) => document === "logic:7" && severity === "error",
    ),
  );
});
test("a remapped binding preserves an open draft's original room reference", () => {
  const model = setup();
  const add = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Rooms", [
      { key: "logic:0", content: "return;" },
      { key: "logic:1", content: "return;" },
      { key: "logic:254", content: "return;" },
      { key: "bindings", content: '{"garden":{"kind":"logic","num":254}}' },
      { key: "tests", content: '{"format":"monotio.agi.tests.v1","tests":[]}' },
      { key: "references", content: "[]" },
    ]),
    profileId: "2.936",
    policy: {},
  });
  assert.equal(add.status, "ready");
  model.apply(add.application);
  const remove = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Remap", [
      { key: "logic:254", content: null },
      { key: "bindings", content: '{"garden":{"kind":"logic","num":1}}' },
    ]),
    drafts: [{ key: "logic:99", content: "new.room(garden);return;" }],
    profileId: "2.936",
    policy: {},
  });
  assert.equal(remove.status, "diagnostics");
  assert.ok(
    remove.diagnostics.some((d) => d.document === "logic:99" && /logic:254/.test(d.message)),
  );
  const draft = remove.diagnostics.find((d) => d.document === "logic:99")!;
  assert.equal("new.room(garden);return;".slice(draft.start, draft.end), "garden");
});

test("invalid current source survives while the last admissible image stays fixed", () => {
  const model = setup();
  const before = model.capture();
  const proposal = model.propose(before, "Type", [{ key: "logic:1", content: "if (broken" }]);
  const edit = prepareProjectEdit({ model, proposal, profileId: "2.936", policy: {} });
  assert.equal(edit.status, "diagnostics");
  assert.equal(edit.compiled, undefined);
  assert.ok(edit.diagnostics.some(({ document }) => document === "logic:1"));
  model.apply(edit.application);
  assert.equal(model.capture().read("logic:1")?.content, "if (broken");
  assert.equal(
    model.capture().lastAdmissibleBuild?.identity.buildId,
    before.lastAdmissibleBuild?.identity.buildId,
  );
  assert.notEqual(model.capture().documentId, before.documentId);
  const repaired = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Repair", [{ key: "logic:1", content: "return;" }]),
    profileId: "2.936",
    policy: {},
  });
  assert.equal(repaired.status, "ready");
  model.apply(repaired.application);
  assert.equal(model.capture().lastAdmissibleBuild?.documentId, model.capture().documentId);
});

test("a complete coordinated LOGIC, WORDS, bindings and OBJECT edit preserves metadata", () => {
  const model = setup();
  const proposal = model.propose(model.capture(), "Add lamp", [
    { key: "logic:1", content: 'if (said("lamp")) { get(0); } load.view(hero); return;' },
    { key: "words", content: '[["lamp",200]]' },
    { key: "inventory", content: '[{"name":"lamp","startingRoom":1}]' },
    { key: "bindings", content: '{"hero":{"kind":"view","num":2}}' },
    {
      key: "view:2",
      content: '{"loops":[{"cels":[{"width":1,"height":1,"transparentColor":0,"pixels":[1]}]}]}',
    },
  ]);
  const before = model.capture();
  const edit = prepareProjectEdit({ model, proposal, profileId: "2.936", policy: {} });
  assert.equal(edit.status, "ready", JSON.stringify(edit.diagnostics));
  assert.deepEqual(model.capture().documents(), before.documents());
  assert.equal(edit.compiled!.documents()["tests"], "[]");
  assert.deepEqual(edit.compiled!.documents()["references"], Uint8Array.of(9, 8));
  assert.equal(parseWordsTok(edit.compiled!.files().get("WORDS.TOK")!)[0]?.id, 200);
  assert.ok(edit.dependencies["logic:1"]?.includes("inventory"));
  assert.ok(edit.dependencies["logic:1"]?.includes("words"));
  model.apply(edit.application);
  assert.ok(openContainer(model.capture().lastAdmissibleBuild!.files()).getResource("view", 2));
});

test("opaque pre-existing reference damage warns; newly broken references block the image", () => {
  const profile = PROFILES["2.936"];
  const opaque = buildLogicResource(Uint8Array.of(0xc8, 0), []);
  const valid = compileProjectLogic("load.view(8); return;", {
    profile,
    dictionary: new Map(),
    bindings: {},
  }).assembly.payload;
  const container = containerFromResources({
    logic: new Map([
      [0, valid],
      [7, opaque],
    ]),
    picture: new Map([[1, Uint8Array.of(0xff)]]),
  });
  container.putFile("WORDS.TOK", buildWordsTok([]));
  const files = Object.fromEntries(container.files);
  const documents = readProjectDocuments({ files, profileId: "2.936" }).documents;
  const model = new ProjectModel({
    documents,
    digest: sha256Hex,
    build: compileProjectDocuments({ files, documents, profileId: "2.936" }),
  });
  const edit = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Paint", [
      { key: "picture:1", content: "vis 4\nfill 1,1\nend\n" },
    ]),
    profileId: "2.936",
    policy: {},
  });
  assert.equal(edit.status, "ready", JSON.stringify(edit.diagnostics));
  assert.ok(
    edit.diagnostics.some(({ severity, preExisting }) => severity === "warning" && preExisting),
  );
  const broken = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "New use", [
      { key: "logic:0", content: "load.view(9); return;" },
    ]),
    profileId: "2.936",
    policy: {},
  });
  assert.equal(broken.status, "diagnostics");
  assert.equal(broken.compiled, undefined);
  assert.ok(
    broken.diagnostics.some(({ severity, preExisting }) => severity === "error" && !preExisting),
  );
});

test("unchanged opaque WORDS bytes survive a picture edit; changed malformed WORDS block", () => {
  const container = containerFromResources({ picture: new Map([[1, Uint8Array.of(0xff)]]) });
  container.putFile("WORDS.TOK", Uint8Array.of(1));
  const files = Object.fromEntries(container.files);
  const documents = readProjectDocuments({ files, profileId: "2.936" }).documents;
  const build = compileProjectDocuments({ files, documents, profileId: "2.936" });
  const model = new ProjectModel({ documents, digest: sha256Hex, build });
  const edit = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Paint", [
      { key: "picture:1", content: "vis 2\nfill 1,1\nend\n" },
    ]),
    profileId: "2.936",
    policy: {},
  });
  assert.equal(edit.status, "ready", JSON.stringify(edit.diagnostics));
  assert.deepEqual(edit.compiled!.files().get("WORDS.TOK"), Uint8Array.of(1));
  assert.ok(
    edit.diagnostics.some(({ document, preExisting }) => document === "words" && preExisting),
  );
  const broken = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Words", [
      { key: "words", content: Uint8Array.of(2) },
    ]),
    profileId: "2.936",
    policy: {},
  });
  assert.equal(broken.status, "diagnostics");
});

test("preparation refuses foreign or stale proposals, and applies only the issued image", () => {
  const model = setup();
  const foreign = setup();
  const proposal = model.propose(model.capture(), "Room", [{ key: "logic:1", content: "return;" }]);
  assert.throws(
    () => prepareProjectEdit({ model: foreign, proposal, profileId: "2.936", policy: {} }),
    /issued/,
  );
  const edit = prepareProjectEdit({ model, proposal, profileId: "2.936", policy: {} });
  assert.throws(() => model.issueApplication(proposal, { ...edit.compiled! }), /compiled|issued/);
  const image = edit.compiled!.files();
  image.get("VOL.0")!.fill(0);
  model.apply(edit.application);
  assert.ok(openContainer(model.capture().lastAdmissibleBuild!.files()).getResource("logic", 1));
  assert.throws(
    () => prepareProjectEdit({ model, proposal, profileId: "2.936", policy: {} }),
    /stale/,
  );
});

test("coordinated resource deletion checks surviving metadata and references", () => {
  const model = setup();
  const add = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Room", [
      { key: "logic:0", content: "return;" },
      { key: "tests", content: '{"format":"monotio.agi.tests.v1","tests":[]}' },
      { key: "references", content: "[]" },
      { key: "logic:2", content: "return;" },
      { key: "logic:1", content: "call(2); return;" },
    ]),
    profileId: "2.936",
    policy: {},
  });
  assert.equal(add.status, "ready");
  model.apply(add.application);
  const remove = (changes: Parameters<ProjectModel["propose"]>[2]) =>
    prepareProjectEdit({
      model,
      proposal: model.propose(model.capture(), "Remove", changes),
      profileId: "2.936",
      policy: {},
    });
  assert.equal(remove([{ key: "logic:2", content: null }]).status, "diagnostics");
  assert.equal(
    remove([
      { key: "logic:2", content: null },
      { key: "logic:1", content: "return;" },
    ]).status,
    "ready",
  );
  const metadata = remove([
    { key: "logic:2", content: null },
    { key: "logic:1", content: "return;" },
    {
      key: "world",
      content:
        '{"rooms":{"2":{"title":"Room","description":"","exits":{}}},"facts":{},"quests":{}}',
    },
  ]);
  assert.equal(metadata.status, "diagnostics");
  assert.ok(metadata.diagnostics.some(({ document }) => document === "world"));
});

test("future rooms and computed dispatch stay out of Problems, with literal calls still checked", () => {
  const model = setup();
  const proposal = model.propose(model.capture(), "Room exit", [
    { key: "logic:0", content: "new.room(3); new.room.v(v0); load.pic(v50); return;" },
  ]);
  const on = prepareProjectEdit({
    model,
    proposal,
    profileId: "2.936",
    policy: { allowMissingRooms: true },
  });
  assert.equal(on.status, "ready");
  assert.deepEqual(on.diagnostics, []);
  const off = prepareProjectEdit({ model, proposal, profileId: "2.936", policy: {} });
  assert.equal(off.status, "diagnostics");
  assert.deepEqual(
    off.diagnostics.map(({ message, severity }) => ({ message, severity })),
    [{ message: "There is no LOGIC 3. Add it, or change this number.", severity: "error" }],
  );
  const call = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Shared code", [
      { key: "logic:0", content: "call(3); return;" },
    ]),
    profileId: "2.936",
    policy: { allowMissingRooms: true },
  });
  assert.equal(call.status, "diagnostics");
});

test("room removal prepares one candidate including Launch pruning and Undo restores the exact world", async () => {
  const { ProjectHistory } = await import("../src/authoring/projectHistory.ts");
  const { createContainer } = await import("../src/container/container.ts");
  const world = JSON.stringify(
    {
      rooms: {},
      facts: {},
      quests: {},
      launches: {
        "2": { selected: "cart", entries: [{ id: "cart", name: "At the cart" }] },
        "1": {
          entries: [
            { id: "path", name: "Path", cameFrom: { room: 2 }, items: { "0": 2, "1": 255 } },
          ],
        },
      },
    },
    null,
    2,
  );
  const documents = { "logic:0": "return;", "logic:1": "return;", "logic:2": "return;", world };
  const build = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    documents,
    profileId: "2.936",
  });
  const model = new ProjectModel({ documents, build, digest: sha256Hex });
  const history = new ProjectHistory(sha256Hex);
  const metadata = {
    label: "Before",
    origin: "logic" as const,
    author: "creator" as const,
    time: 1,
  };
  history.record(documents, metadata);
  const before = model.capture();
  const worldDraft = {
    ...JSON.parse(world),
    rooms: { "2": { title: "Cart", description: "", exits: {} } },
  };
  const blocked = prepareProjectEdit({
    model,
    proposal: model.propose(before, "Remove room", [{ key: "logic:2", content: null }]),
    profileId: "2.936",
    policy: {},
    drafts: [{ key: "world", content: JSON.stringify(worldDraft) }],
  });
  assert.equal(
    blocked.status,
    "diagnostics",
    "the automatic Launch edit keeps unselected room-plan drafts in the removal review",
  );
  assert.ok(
    blocked.diagnostics.some((d) => d.document === "world" && /planned room/.test(d.message)),
  );
  const plannedRoom = blocked.diagnostics.find(
    (d) => d.document === "world" && /planned room/.test(d.message),
  )!;
  assert.deepEqual(
    JSON.parse(JSON.stringify(worldDraft).slice(plannedRoom.start, plannedRoom.end)),
    worldDraft.rooms["2"],
  );
  const prepared = prepareProjectEdit({
    model,
    proposal: model.propose(before, "Remove room", [{ key: "logic:2", content: null }]),
    profileId: "2.936",
    policy: {},
  });
  assert.equal(prepared.status, "ready", JSON.stringify(prepared.diagnostics));
  assert.deepEqual(
    prepared.proposal.changes().map((c) => c.key),
    ["logic:2", "world"],
  );
  assert.equal(model.capture(), before, "preparation stays detached");
  const after = model.apply(prepared.application);
  assert.equal(after.revision, before.revision + 1);
  assert.deepEqual(JSON.parse(String(after.read("world")!.content)).launches, {
    "1": { entries: [{ id: "path", name: "Path", items: { "1": 255 } }] },
  });
  assert.equal(prepared.compiled!.documents()["world"], after.read("world")!.content);
  history.record(after.documents(), { ...metadata, label: "Remove room", time: 2 });
  const action = history.undo(model)!;
  const undo = prepareProjectEdit({
    model,
    proposal: action.proposal,
    profileId: "2.936",
    policy: {},
  });
  assert.equal(undo.status, "ready");
  model.apply(undo.application);
  history.accept(action);
  assert.deepEqual(model.capture().documents(), documents);
});

test("removing a room saved as invalid source prunes its Launches before the next build", () => {
  const project = createStarterProject("blank");
  const files = Object.fromEntries(project.files());
  const documents = {
    "logic:0": "return;",
    world: JSON.stringify({ rooms: {}, facts: {}, quests: {} }),
  };
  const build = compileProjectDocuments({ files, documents, profileId: "2.936" });
  const model = new ProjectModel({ documents, build, digest: sha256Hex });
  const typing = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Unfinished room", [
      { key: "logic:2", content: "if (" },
      {
        key: "world",
        content: JSON.stringify({
          rooms: {},
          facts: {},
          quests: {},
          launches: { "2": { entries: [{ id: "cart", name: "At the cart" }] } },
        }),
      },
    ]),
    profileId: "2.936",
    policy: {},
  });
  assert.equal(typing.status, "diagnostics");
  model.apply(typing.application);
  const before = model.capture();
  const malformed = prepareProjectEdit({
    model,
    proposal: model.propose(before, "Remove", [
      { key: "logic:2", content: null },
      { key: "world", content: "{" },
    ]),
    profileId: "2.936",
    policy: {},
  });
  const removed = prepareProjectEdit({
    model,
    proposal: model.propose(before, "Remove", [{ key: "logic:2", content: null }]),
    profileId: "2.936",
    policy: {},
  });
  assert.equal(removed.status, "ready");
  assert.equal(JSON.parse(String(removed.proposal.documents()["world"])).launches, undefined);
  assert.ok(malformed.diagnostics.some((d) => d.document === "world" && d.severity === "error"));
});

test("a room exit the base already had to a missing room warns; an unrelated change stays ready", () => {
  const model = setup();
  const sealed = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Exit to nowhere", [
      { key: "logic:0", content: "new.room(253); return;" },
    ]),
    profileId: "2.936",
    policy: {},
  });
  assert.equal(sealed.status, "diagnostics");
  // The base now carries that exit, as an imported original game would.
  const next = new ProjectModel({
    documents: sealed.proposal.documents(),
    digest: sha256Hex,
    build: compileProjectDocuments({
      files: Object.fromEntries(createStarterProject("blank").files()),
      documents: sealed.proposal.documents(),
      profileId: "2.936",
    }),
  });
  const unrelated = prepareProjectEdit({
    model: next,
    proposal: next.propose(next.capture(), "Paint", [
      { key: "picture:1", content: "vis 4\nfill 1,1\nend\n" },
    ]),
    profileId: "2.936",
    policy: {},
  });
  assert.equal(unrelated.status, "ready", JSON.stringify(unrelated.diagnostics));
  assert.deepEqual(
    unrelated.diagnostics.map(({ message, severity, preExisting }) => [
      message,
      severity,
      preExisting,
    ]),
    [["There is no LOGIC 253. Add it, or change this number.", "warning", true]],
  );
});
