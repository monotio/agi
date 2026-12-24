import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createAgentSessionState,
  type AgentSessionState,
  type AgentToolResult,
} from "../src/agent/agentState.ts";
import {
  AGENT_TOOLS,
  ASK_TOOLS,
  AUTHORING_TOOL_NAMES,
  executeAgentTool,
  executeAgentToolAsync,
  SELECTION_TASK_TOOLS,
} from "../src/agent/tools.ts";
import {
  createSelectionEdit,
  SELECTION_TOOLS,
  type SelectionEdit,
} from "../src/agent/selectionTools.ts";
import {
  draftRevision,
  pictureAgentScope,
  viewAgentScope,
  type AgentDraft,
} from "../src/studio/agentScope.ts";
import { compileEditDocument } from "../src/studio/editValidation.ts";
import { parsePictureDocument } from "../src/studio/pictureDocument.ts";
import { openViewDocument } from "../src/view/viewDocument.ts";
import { parseView } from "../src/view/view.ts";
import { DEFAULT_V2_PROFILE } from "../src/runtime/profile.ts";
import {
  AFTER_BRIDGE,
  BRIDGE_SOURCE,
  DOT_EGO,
  ISLAND_MOVE,
  ISLAND_SOURCE,
  ROBOT_VIEW,
} from "./studioAgentFixtures.ts";

/** Width and height from a PNG's IHDR. */
function pngSize(png: Uint8Array): [number, number] {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return [view.getUint32(16), view.getUint32(20)];
}

function session(): AgentSessionState {
  const state = createAgentSessionState();
  state.container.putResource("view", 0, DOT_EGO);
  return state;
}

function bridgeAgent(draft: () => AgentDraft = () => ({ kind: "picture", source: BRIDGE_SOURCE })) {
  const compiled = compileEditDocument(
    parsePictureDocument(BRIDGE_SOURCE).document,
    DEFAULT_V2_PROFILE,
  );
  return createSelectionEdit({
    scope: pictureAgentScope({
      num: 1,
      compiled,
      targetIds: ["bridge"],
      lens: "priority",
    }),
    draft,
    lens: "priority",
  });
}

const loop1 = [
  { loop: 1, cel: 0 },
  { loop: 1, cel: 1 },
];

function robotAgent() {
  const document = openViewDocument(ROBOT_VIEW, DEFAULT_V2_PROFILE);
  return createSelectionEdit({
    scope: viewAgentScope({ num: 2, document, targetCels: loop1 }),
    draft: () => ({ kind: "view", payload: ROBOT_VIEW }),
  });
}

const fields = (list: "pictureOps" | "spriteOps") => {
  const propose = SELECTION_TOOLS.find((tool) => tool.name === "edit_selection")!;
  return (propose.parameters.properties[list] as { items: { required: string[] } }).items.required;
};
const op = (list: "pictureOps" | "spriteOps", given: Record<string, unknown>) =>
  Object.fromEntries(fields(list).map((field) => [field, given[field] ?? null]));

const crossing = op("pictureOps", {
  type: "insertShape",
  atLine: AFTER_BRIDGE,
  shape: {
    kind: "rect",
    color: null,
    priority: 3,
    filled: true,
    x1: 60,
    y1: 120,
    x2: 99,
    y2: 139,
    points: null,
  },
  id: "crossing",
  label: "Crossing",
  kind: "walk",
});

function run(
  state: AgentSessionState,
  agent: SelectionEdit,
  name: string,
  args: Record<string, unknown>,
) {
  return executeAgentToolAsync(state, name, args, {
    allowedTools: SELECTION_TASK_TOOLS,
    selection: agent,
  });
}

function propose(
  state: AgentSessionState,
  agent: SelectionEdit,
  ops: Record<string, unknown>[],
  base = draftRevision(agent.focus.draft()),
): Promise<AgentToolResult> {
  const picture = agent.focus.scope.kind === "picture";
  return run(state, agent, "edit_selection", {
    baseRevision: base,
    summary: "A test change.",
    pictureOps: picture ? ops : null,
    spriteOps: picture ? null : ops,
  });
}

test("the Studio tools are catalogued with strict schemas", () => {
  for (const name of ["read_edit_context", "edit_selection", "withdraw_selection"]) {
    const tool = AGENT_TOOLS.find((candidate) => candidate.name === name)!;
    assert.ok(tool, name);
    assert.deepEqual(tool.parameters.required, Object.keys(tool.parameters.properties));
  }
  for (const list of ["pictureOps", "spriteOps"] as const) {
    const propose = AGENT_TOOLS.find((tool) => tool.name === "edit_selection")!;
    const items = (
      propose.parameters.properties[list] as {
        items: { properties: object; required: string[]; additionalProperties: boolean };
      }
    ).items;
    assert.deepEqual(items.required, Object.keys(items.properties), list);
    assert.equal(items.additionalProperties, false);
  }
});

test("outside a Studio agent task the Studio tools are denied", async () => {
  const state = session();
  const args = { images: null };
  const refused = /requires an editor selection/;
  assert.match(executeAgentTool(state, "read_edit_context", args).error ?? "", refused);
  assert.match(
    (
      await executeAgentToolAsync(state, "read_edit_context", args, {
        allowedTools: SELECTION_TASK_TOOLS,
      })
    ).error ?? "",
    refused,
  );
  // Genesis, room authoring and Remix: not in the phase's availability.
  assert.ok(!AUTHORING_TOOL_NAMES.includes("edit_selection"));
  const phase = await executeAgentToolAsync(
    state,
    "edit_selection",
    {},
    {
      allowedTools: AUTHORING_TOOL_NAMES,
      selection: bridgeAgent(),
    },
  );
  assert.match(phase.error ?? "", /not available in this phase/);
  // Ask: read-only, and the Studio tools are not among its reads.
  assert.ok(ASK_TOOLS.includes("read_edit_context"));
  const ask = await executeAgentToolAsync(state, "read_edit_context", args, {
    readOnly: true,
    allowedTools: ASK_TOOLS,
  });
  assert.match(ask.error ?? "", /requires an editor selection/);
  // Inside the task, writers stay denied.
  const writer = await run(state, bridgeAgent(), "write_words", { words: ["x"], groups: null });
  assert.match(writer.error ?? "", /not available in this phase/);
});

test("read_edit_context is bounded to the selection and its neighbours", async () => {
  const state = session();
  const agent = bridgeAgent();
  const result = await run(state, agent, "read_edit_context", { images: true });
  assert.equal(result.success, true, result.error ?? "");
  const details = result.details!;
  assert.equal(details["baseRevision"], draftRevision({ kind: "picture", source: BRIDGE_SOURCE }));
  assert.deepEqual(details["lockedPlanes"], ["visual"]);
  assert.deepEqual(details["selectionArea"], {
    cells: 960,
    bbox: { x0: 60, y0: 118, x1: 99, y1: 141 },
  });
  // Rows 118, 119, 140, 141 of sky under the bridge: 4 x 40 baseline cells.
  // Baselines from the horizon (36) down: rows 37..167. Only the river's
  // barrier outline blocks: rows 120 and 139 (2 x 160) and its side columns
  // on rows 121..138 (2 x 18); the water inside is walkable. Under the
  // bridge that leaves 960 - 80 bank cells.
  assert.deepEqual(details["walkable"], { inSelection: 880, overall: 131 * 160 - 356 });
  assert.deepEqual(details["controls"], [
    { value: 0, cells: 80, bbox: { x0: 60, y0: 120, x1: 99, y1: 139 } },
    { value: 3, cells: 720, bbox: { x0: 60, y0: 121, x1: 99, y1: 138 } },
  ]);
  const message = result.message ?? "";
  assert.match(message, /-- selected 'bridge', lines 12-/);
  assert.match(message, /-- neighbour 'river', lines 5-11/);
  assert.doesNotMatch(message, /'sky'/, "the sky is not a neighbour of the bridge");
  // Crop: the bridge's 40x24 cells plus 4 on each side, 48x32, enlarged 3x;
  // pictureComparisonPng draws three panels of 2x-wide cells.
  assert.deepEqual(
    result.images!.map((image) => pngSize(image.png)),
    [
      [48 * 3 * 2 * 3, 32 * 3],
      [320, 168],
    ],
  );
});

test("read_edit_context names a room's pictures beside parts the game lists and does not have", async () => {
  const state = session();
  for (const [name, args] of [
    ["write_picture", { room: 1, source: BRIDGE_SOURCE }],
    ["write_logic", { room: 1, source: "load.pic(v0); draw.pic(v0); show.pic(); return;" }],
  ] as const) {
    const written = executeAgentTool(state, name, args);
    assert.equal(written.success, true, written.error);
  }
  // Entry 0 points to VOL.3, which the game does not have.
  for (const name of ["LOGDIR", "PICDIR"]) state.container.files.get(name)!.set([0x30, 0, 0], 0);
  const agent = createSelectionEdit({ ...bridgeAgent().focus, room: 1 });
  const result = await run(state, agent, "read_edit_context", { images: false });
  assert.equal(result.success, true, result.error);
  assert.deepEqual(result.details!["roomContext"], { room: 1, pictures: [1] });
});

test("edit_selection works on a detached copy and returns a before | after | diff candidate", async () => {
  const state = session();
  const files = [...state.getFiles()].map(([name, bytes]) => [name, [...bytes]]);
  let reads = 0;
  const live = BRIDGE_SOURCE;
  const agent = bridgeAgent(() => {
    reads++;
    return { kind: "picture", source: live };
  });
  const result = await propose(state, agent, [crossing]);
  assert.equal(result.success, true, result.error ?? "");
  assert.ok(reads > 0, "the draft is read at call time");
  assert.equal(live, BRIDGE_SOURCE);
  assert.deepEqual(
    [...state.getFiles()].map(([name, bytes]) => [name, [...bytes]]),
    files,
    "the session's resources are untouched",
  );
  assert.deepEqual(pngSize(result.images![0]!.png), [960, 336]);
  assert.equal(result.details!["candidateId"], "c1");
  assert.deepEqual(result.details!["walkable"], { before: 880, after: 960 });
  assert.deepEqual(result.details!["changed"], {
    visual: { cells: 0, bbox: null },
    priority: { cells: 80, bbox: { x0: 60, y0: 120, x1: 99, y1: 139 } },
  });
  const candidate = agent.candidate!;
  assert.equal(candidate.kind, "picture");
  assert.equal(candidate.baseRevision, draftRevision({ kind: "picture", source: BRIDGE_SOURCE }));
  assert.match(
    candidate.kind === "picture" ? candidate.draft.source : "",
    /# @item crossing "Crossing" walk/,
  );
  // The creator sees the same estimate on the candidate card.
  assert.deepEqual(candidate.kind === "picture" && candidate.walkable, { before: 880, after: 960 });
});

test("edit_selection takes insertPoint: a new vertex on the selected item's line", async () => {
  const propose_ = SELECTION_TOOLS.find((tool) => tool.name === "edit_selection")!;
  const types = (
    propose_.parameters.properties["pictureOps"] as {
      items: { properties: { type: { enum: string[] } } };
    }
  ).items.properties.type.enum;
  assert.ok(types.includes("insertPoint"));
  assert.match(propose_.description, /insertPoint itemId line pointIndex x y/);
  // The visual lens, so the bridge's colour may change; its first row, line 15,
  // 60,118-99,118, dips to 80,119 in the middle.
  const compiled = compileEditDocument(
    parsePictureDocument(BRIDGE_SOURCE).document,
    DEFAULT_V2_PROFILE,
  );
  const agent = createSelectionEdit({
    scope: pictureAgentScope({ num: 1, compiled, targetIds: ["bridge"], lens: "visual" }),
    draft: () => ({ kind: "picture", source: BRIDGE_SOURCE }),
    lens: "visual",
  });
  const result = await propose(session(), agent, [
    op("pictureOps", {
      type: "insertPoint",
      itemId: "bridge",
      line: 15,
      pointIndex: 1,
      x: 80,
      y: 119,
    }),
  ]);
  assert.equal(result.success, true, result.error ?? "");
  const candidate = agent.candidate!;
  const source = candidate.kind === "picture" ? candidate.draft.source : "";
  assert.equal(source.split("\n")[14], "line 60,118 80,119 99,118");
  assert.match(source, /# @item bridge "Bridge" art/, "the item keeps its id");
});

test("a fill pouring out of the selection is proposed, its side effects told to the model", async () => {
  // A water fill seeded in the floor above the river floods rows 0..119
  // (19,200 cells); the bridge's area holds 80 of them (x 60..99, rows 118
  // and 119), so 19,120 lie outside the selection, where no command drew
  // before.
  const state = session();
  const agent = bridgeAgent();
  const proposed = await propose(state, agent, [
    op("pictureOps", {
      type: "insertFill",
      atLine: AFTER_BRIDGE,
      x: 80,
      y: 60,
      priority: 3,
      id: "puddle",
      label: "Puddle",
    }),
  ]);
  assert.equal(proposed.success, true, proposed.error ?? "");
  assert.match(
    proposed.message ?? "",
    /\nSide effects: other items' walk lines change\. Blank area: 19120 cells at 0,0\.\.159,119\.\n/,
  );
});

test("a move that re-pours another item's fill is a candidate, the side effect in its result", async () => {
  const state = session();
  const compiled = compileEditDocument(
    parsePictureDocument(ISLAND_SOURCE).document,
    DEFAULT_V2_PROFILE,
  );
  const agent = createSelectionEdit({
    scope: pictureAgentScope({ num: 1, compiled, targetIds: ["island"], lens: "visual" }),
    draft: () => ({ kind: "picture", source: ISLAND_SOURCE }),
    lens: "visual",
  });
  const moved = await propose(state, agent, [
    op("pictureOps", { type: "moveItem", itemId: "island", dx: ISLAND_MOVE.dx, dy: 0 }),
  ]);
  assert.equal(moved.success, true, moved.error ?? "");
  assert.equal(agent.candidate?.candidateId, "c1");
  assert.match(
    moved.message ?? "",
    /\nSide effects: other items' art changes\. Grass: 266 cells at 21,41\.\.47,59 \(its fill re-pours\)\.\n/,
  );
  assert.deepEqual(moved.details!["sideEffects"], {
    cells: ISLAND_MOVE.cells,
    items: [{ itemId: "grass", label: "Grass", cells: ISLAND_MOVE.cells, fill: true }],
    effects: [
      {
        itemId: "grass",
        label: "Grass",
        plane: "art",
        count: ISLAND_MOVE.cells,
        bbox: ISLAND_MOVE.bbox,
        fill: true,
      },
    ],
  });
  // Editing the grass itself stays out of scope.
  const reseeded = await propose(state, agent, [
    op("pictureOps", { type: "moveItem", itemId: "grass", dx: 1, dy: 0 }),
  ]);
  assert.match(
    reseeded.error ?? "",
    /pictureOps\[0\] \(moveItem\) edits grass, which is not selected/,
  );
});

test("art under the lock is refused in plain words, and a retry replaces nothing until it passes", async () => {
  const state = session();
  const agent = bridgeAgent();
  const art = op("pictureOps", {
    type: "setItemColor",
    itemId: "bridge",
    plane: "visual",
    value: 8,
  });
  const refused = await propose(state, agent, [art]);
  assert.equal(refused.success, false);
  assert.match(
    refused.error ?? "",
    /^Refused; nothing was proposed: the art \(visual plane\) is locked, but 960 cells at 60,118\.\.99,141 would change\. Leave the locked plane exactly as it is\. There is no candidate yet\.$/,
  );
  assert.equal(agent.candidate, null);
  const retry = await propose(state, agent, [crossing]);
  assert.equal(retry.success, true, retry.error ?? "");
  assert.equal(retry.details?.["candidateId"], "c2");
  assert.deepEqual([agent.proposals, agent.refusals], [2, 1]);
});

test("priority painted under the selection in the Priority lens is proposed", async () => {
  // The Priority lens paints distance and control lines alike: floor (4)
  // over the river under the bridge passes where only control lines once did.
  const state = session();
  const agent = bridgeAgent();
  const floor = { ...crossing, shape: { ...(crossing["shape"] as object), priority: 4 } };
  const proposed = await propose(state, agent, [floor]);
  assert.equal(proposed.success, true, proposed.error ?? "");
  assert.notEqual(agent.candidate, null);
});

test("an operation on an unselected item is refused before it runs", async () => {
  const state = session();
  const agent = bridgeAgent();
  const result = await propose(state, agent, [
    op("pictureOps", { type: "moveItem", itemId: "river", dx: 0, dy: 1 }),
  ]);
  assert.match(
    result.error ?? "",
    /pictureOps\[0\] \(moveItem\) edits river, which is not selected/,
  );
});

test("a stale base is refused: an old revision, or a draft changed mid-request", async () => {
  const state = session();
  const stale = await propose(state, bridgeAgent(), [crossing], "picture-1-00000000");
  assert.match(stale.error ?? "", /not the draft's current revision.*Call read_edit_context again/);
  const edited = BRIDGE_SOURCE.replace('"Sky"', '"Clouds"');
  const moved = bridgeAgent(() => ({ kind: "picture", source: edited }));
  const changed = await propose(state, moved, [crossing]);
  assert.match(changed.error ?? "", /the creator changed the draft after asking/);
});

test("proposals stop at the request's ceiling", async () => {
  const state = session();
  const agent = createSelectionEdit(bridgeAgent().focus, { maxProposals: 1 });
  assert.equal((await propose(state, agent, [crossing])).success, true);
  const over = await propose(state, agent, [crossing]);
  assert.match(over.error ?? "", /allows 1 proposals and all were used/);
  assert.equal(agent.proposals, 1);
});

test("blue eyes on loop 1 leave loop 0 and the live payload alone", async () => {
  const state = session();
  const agent = robotAgent();
  const before = ROBOT_VIEW.slice();
  const context = await run(state, agent, "read_edit_context", { images: true });
  assert.equal(context.success, true, context.error ?? "");
  assert.deepEqual(context.details!["colours"], [
    { loop: 1, cel: 0, colours: { 7: 7, 12: 1 } },
    { loop: 1, cel: 1, colours: { 7: 7, 12: 1 } },
  ]);
  // One tile per selected cel: 4x3 cels enlarged 4x, 2:1 wide.
  assert.deepEqual(pngSize(context.images![0]!.png), [32, 12 * 2 + 4]);
  const result = await propose(state, agent, [
    op("spriteOps", { type: "recolor", recolorScope: "cels", cels: loop1, from: 12, to: 1 }),
  ]);
  assert.equal(result.success, true, result.error ?? "");
  assert.deepEqual(result.details!["changedCels"], [
    { loop: 1, cel: 0, pixels: 1 },
    { loop: 1, cel: 1, pixels: 1 },
  ]);
  assert.deepEqual(result.details!["isolated"], [1]);
  // before | after | diff tiles of 32x12 with 4-pixel gutters, two rows.
  assert.deepEqual(pngSize(result.images![0]!.png), [3 * 32 + 2 * 4, 2 * 12 + 4]);
  assert.deepEqual([...ROBOT_VIEW], [...before]);
  const candidate = agent.candidate!;
  assert.equal(candidate.kind, "view");
  const view = parseView(candidate.kind === "view" ? candidate.draft.payload : new Uint8Array());
  // Loop 1 displays loop 0 mirrored: the eye at x 1 shows at x 2, now blue.
  assert.equal(view.loops[1]!.cels[0]!.pixels[1 * 4 + 2], 1);
  assert.equal(view.loops[0]!.cels[0]!.pixels[1 * 4 + 1], 12);
});

test("a propagated recolor reaching the unselected mirror is refused", async () => {
  const result = await propose(session(), robotAgent(), [
    op("spriteOps", {
      type: "recolor",
      recolorScope: "cels",
      cels: loop1,
      from: 12,
      to: 1,
      propagate: true,
    }),
  ]);
  assert.match(result.error ?? "", /loop 0, cel 0 is not selected, but 1 pixel of it would change/);
});

/**
 * A rect over cells that already hold its value, or under art that covers it,
 * draws the same planes: the candidate would add bytes and show no diff.
 */
const sameRender = (
  atLine: number,
  shape: Record<string, unknown>,
  lens: "priority" | "visual",
) => {
  const compiled = compileEditDocument(
    parsePictureDocument(BRIDGE_SOURCE).document,
    DEFAULT_V2_PROFILE,
  );
  const agent = createSelectionEdit({
    scope: pictureAgentScope({ num: 1, compiled, targetIds: ["bridge"], lens }),
    draft: () => ({ kind: "picture", source: BRIDGE_SOURCE }),
    lens,
  });
  const insert = op("pictureOps", {
    type: "insertShape",
    atLine,
    shape: { color: null, priority: null, filled: true, points: null, kind: "rect", ...shape },
    id: "no-op",
    label: "No-op",
    kind: lens === "visual" ? "art" : "depth",
  });
  return { agent, insert };
};

test("a candidate that draws the same pixels is refused, and an earlier candidate stays", async () => {
  const state = session();
  // Open floor (4) over the sky rows 118..119 under the bridge, which are 4
  // already: the plate-horizon pattern, a walk rect that changes no cell.
  const equal = sameRender(
    AFTER_BRIDGE,
    { priority: 4, x1: 60, y1: 118, x2: 99, y2: 119 },
    "priority",
  );
  const refused = await propose(state, equal.agent, [equal.insert]);
  assert.equal(refused.success, false);
  assert.match(
    refused.error ?? "",
    /^Refused; nothing was proposed: the operations draw the same pixels as the draft \(visual and priority planes unchanged, \+\d+ bytes\)\. Propose a change that alters the requested plane within the selection, or reply with one sentence explaining why none can work within the selection and locks\. There is no candidate yet\.$/,
  );
  assert.deepEqual(
    (refused.details!["violations"] as { constraint: string }[]).map((v) => v.constraint),
    ["no-change"],
  );
  assert.equal(equal.agent.candidate?.candidateId, undefined);
  assert.deepEqual([equal.agent.proposals, equal.agent.refusals], [1, 1]);
  // After a real candidate, a no-op neither replaces it nor survives.
  assert.equal((await propose(state, equal.agent, [crossing])).success, true);
  const again = await propose(state, equal.agent, [equal.insert]);
  assert.match(again.error ?? "", /draw the same pixels.*Candidate c2 is still the one/);
  assert.equal(equal.agent.candidate?.candidateId, "c2");

  // Art the bridge paints over: a colour-2 rect inserted before the bridge
  // item, inside its 60..99 x 118..141 block, is fully covered.
  const covered = sameRender(12, { color: 2, x1: 70, y1: 120, x2: 89, y2: 139 }, "visual");
  const hidden = await propose(state, covered.agent, [covered.insert]);
  assert.match(hidden.error ?? "", /draw the same pixels as the draft/);
  assert.equal(covered.agent.candidate, null);
});

test("a label or kind change is a candidate though it draws the same pixels", async () => {
  const state = session();
  const { agent } = sameRender(AFTER_BRIDGE, {}, "priority");
  const meta = op("pictureOps", { type: "setItemMeta", itemId: "bridge", label: "Old bridge" });
  const renamed = await propose(state, agent, [meta]);
  assert.equal(renamed.success, true, renamed.error ?? "");
  assert.deepEqual(renamed.details!["changed"], {
    visual: { cells: 0, bbox: null },
    priority: { cells: 0, bbox: null },
  });
  // Paired with drawing that changes nothing, the drawing is the proposal.
  const { insert } = sameRender(
    AFTER_BRIDGE,
    { priority: 4, x1: 60, y1: 118, x2: 99, y2: 119 },
    "priority",
  );
  const mixed = await propose(state, agent, [
    op("pictureOps", { type: "setItemMeta", itemId: "bridge", label: "New bridge" }),
    insert,
  ]);
  assert.match(mixed.error ?? "", /draw the same pixels as the draft/);
  assert.equal(agent.candidate?.candidateId, "c1");
});

test("a view edit that changes no pixel is refused; a mirror split or transparent key is not", async () => {
  const state = session();
  const agent = robotAgent();
  // No pixel of loop 1 is colour 5: the kernel returns the same payload.
  const recolor = await propose(state, agent, [
    op("spriteOps", { type: "recolor", recolorScope: "cels", cels: loop1, from: 5, to: 1 }),
  ]);
  const unchanged =
    /^Refused; nothing was proposed: the operations draw the same pixels as the draft \(every cel unchanged\)\. Propose a change that alters the selected cels within the selection/;
  assert.match(recolor.error ?? "", unchanged);
  // The eye (x 2, y 1 of loop 1 cel 0, displayed mirrored) blue and back:
  // the payload changes (loop 1 splits from its mirror), the cels do not.
  const eye = (color: number) =>
    op("spriteOps", { type: "setPixels", loop: 1, cel: 0, changes: [{ x: 2, y: 1, color }] });
  const reverted = await propose(state, agent, [eye(1), eye(12)]);
  assert.match(reverted.error ?? "", unchanged);
  assert.deepEqual(
    (reverted.details!["violations"] as { constraint: string }[]).map((v) => v.constraint),
    ["no-change"],
  );
  assert.equal(agent.candidate, null);
  const unlink = await propose(state, agent, [op("spriteOps", { type: "unlinkMirror", loop: 1 })]);
  assert.equal(unlink.success, true, unlink.error ?? "");
  assert.match(unlink.message ?? "", /Changed: metadata only\./);
  const key = await propose(state, agent, [
    op("spriteOps", { type: "setTransparent", loop: 1, cel: 0, color: 5 }),
  ]);
  assert.equal(key.success, true, key.error ?? "");
  assert.deepEqual([agent.proposals, agent.refusals], [4, 2]);
});

test("withdraw_selection clears the candidate, and a later proposal can still be made", async () => {
  const state = session();
  const agent = bridgeAgent();
  const withdraw = (reason: string) => run(state, agent, "withdraw_selection", { reason });
  const empty = await withdraw("Nothing proposed yet.");
  assert.equal(empty.success, false);
  assert.match(empty.error ?? "", /^There is no candidate to withdraw\./);
  // A real change the model then judges wrong: it takes its candidate back.
  assert.equal((await propose(state, agent, [crossing])).success, true);
  assert.equal(agent.candidate?.candidateId, "c1");
  const withdrawn = await withdraw("The walkway does not reach the plate.");
  assert.equal(withdrawn.success, true, withdrawn.error ?? "");
  assert.equal(
    withdrawn.message,
    "Withdrew candidate c1: the creator sees no proposal, only your reply. Call edit_selection to propose something else, or explain what blocks the change.",
  );
  assert.deepEqual(withdrawn.details, {
    ok: true,
    withdrawn: "c1",
    reason: "The walkway does not reach the plate.",
    candidateId: null,
  });
  assert.equal(agent.candidate?.candidateId, undefined);
  assert.deepEqual([agent.proposals, agent.refusals], [1, 0], "a withdrawal is not a proposal");
  // The request goes on: the next proposal is the candidate.
  const again = await propose(state, agent, [crossing]);
  assert.equal(again.details?.["candidateId"], "c2");
  assert.equal(agent.candidate?.candidateId, "c2");
});

test("default Studio proposals continue beyond four and carry no countdown", async () => {
  const state = session();
  const agent = bridgeAgent();
  for (let i = 0; i < 6; i++) {
    const result = await executeAgentToolAsync(
      state,
      "edit_selection",
      {
        baseRevision: draftRevision(agent.focus.draft()),
        summary: "Make a crossing",
        pictureOps: [crossing],
        spriteOps: null,
      },
      { selection: agent, allowedTools: SELECTION_TASK_TOOLS },
    );
    assert.equal(result.success, true, result.error ?? "");
    assert.doesNotMatch(JSON.stringify(result), /proposalsLeft|\d+ proposals? left|\d+ left/);
  }
});

test("Studio validates coordinated operation batches larger than thirty-two", async () => {
  const state = session();
  const agent = bridgeAgent();
  const result = await propose(
    state,
    agent,
    Array.from({ length: 33 }, (_, i) =>
      op("pictureOps", {
        type: "setItemMeta",
        itemId: "bridge",
        label: `Bridge ${i}`,
      }),
    ),
  );
  assert.equal(result.success, true, result.error ?? "");
});

test("selected source includes ordinary long items and offers character paging", async () => {
  const state = session();
  const source = BRIDGE_SOURCE.replace(
    "pri off\n",
    "pri off\n" + Array.from({ length: 200 }, (_, i) => `# source note ${i}\n`).join(""),
  );
  const agent = bridgeAgent(() => ({ kind: "picture", source }));
  const result = await run(state, agent, "read_edit_context", { images: false });
  assert.equal(result.success, true, result.error ?? "");
  assert.match(result.message ?? "", /# source note 150/);
  assert.equal(result.details?.["nextSourceOffset"], null);
});

test("view pixel edits permit a complete largest cel", () => {
  const propose = SELECTION_TOOLS.find((tool) => tool.name === "edit_selection")!;
  const view = propose.parameters.properties["spriteOps"] as {
    items: { properties: { changes: { maxItems: number } } };
  };
  assert.equal(view.items.properties.changes.maxItems, 65025);
});
