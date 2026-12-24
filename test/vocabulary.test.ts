import assert from "node:assert/strict";
import { test } from "node:test";
import {
  VOCABULARY,
  VOCABULARY_ACTIONS,
  parameterDescriptions,
  type VocabularyAction,
} from "../src/vocabulary.ts";
import { AGENT_TOOLS } from "../src/agent/tools.ts";
import { AGI_SYSTEM_PROMPT } from "../src/agent/prompt.ts";
import { WORKSPACE_AGENT_TOOLS } from "../app/src/agent/workspaceAgentTools.ts";
import { PROJECT_AGENT_TOOLS } from "../app/src/agent/projectAgentTools.ts";
import { STUDIO_TERMS } from "../app/src/studio/studioTerms.ts";
import { createAgentSessionState } from "../src/agent/agentState.ts";
import { executeAgentTool, ASK_TOOLS } from "../src/agent/tools.ts";
import { renderPicture } from "../src/picture/renderer.ts";
import { createPictureSurface } from "../src/types.ts";

test("Add priority uses the item kernel, preserves art and rejects stale revisions", () => {
  const state = createAgentSessionState();
  const source =
    '# @item tree "Tree" art\nvis 2\npri off\nrect 20,50 30,80\nfill 25,60\n# @end\nend';
  assert.ok(executeAgentTool(state, "write_picture", { room: 1, source }).success);
  const read = executeAgentTool(state, "read_picture", { num: 1 });
  const revision = read.details?.["revision"];
  const before = createPictureSurface();
  renderPicture(state.container.getResource("picture", 1)!, before);
  const added = executeAgentTool(state, "add_priority", {
    num: 1,
    itemId: "tree",
    expectedRevision: revision,
    baseY: 80,
    priorityBase: 48,
  });
  assert.ok(added.success, added.error ?? "Add priority failed");
  const after = createPictureSurface();
  renderPicture(state.container.getResource("picture", 1)!, after);
  assert.deepEqual(after.visual, before.visual);
  assert.equal(after.priority[60 * 160 + 25], 7);
  assert.equal(after.priority[60 * 160 + 40], 4);
  const bytes = state.container.getResource("picture", 1)!.slice();
  const stale = executeAgentTool(state, "add_priority", {
    num: 1,
    itemId: "tree",
    expectedRevision: revision,
    baseY: 100,
    priorityBase: 48,
  });
  assert.equal(stale.success, false);
  assert.deepEqual(state.container.getResource("picture", 1), bytes);
  assert.ok(!ASK_TOOLS.includes("add_priority"));
});

test("vocabulary records have stable ids, plain help and technical hover", () => {
  for (const [id, term] of Object.entries(VOCABULARY)) {
    assert.equal(term.id, id);
    assert.ok(term.label.length > 0);
    assert.match(term.help, /\.$/);
    assert.equal(typeof term.technical, "string");
  }
  assert.equal(VOCABULARY.gate.help, "Actors stop here unless the room's LOGIC lets them through.");
  assert.match(VOCABULARY.gate.technical, /ignore\.blocks/);
});

test("each tool has a named action and its own written description", () => {
  const tools = [...AGENT_TOOLS, ...PROJECT_AGENT_TOOLS, ...WORKSPACE_AGENT_TOOLS];
  for (const action of Object.values(VOCABULARY_ACTIONS) as readonly VocabularyAction[]) {
    assert.equal(action.label.toLowerCase().replaceAll(" ", "_"), action.tool);
    const definitions = tools.filter((tool) => tool.name === action.tool);
    assert.ok(definitions.length > 0, action.tool);
    for (const definition of definitions)
      assert.ok(definition.description.length > action.help.length + 20, action.tool);
  }
  for (const tool of tools) assert.ok(tool.name in VOCABULARY_ACTIONS, tool.name);
});

test("UI explainers use the canonical help lines", () => {
  const pairs = {
    priority: "priority",
    bands: "priorityBand",
    "walk-lines": "walk",
    order: "drawOrder",
    step: "step",
    standIn: "standIn",
    loops: "loop",
    mirror: "mirrorLoop",
    transparent: "transparentColour",
    onion: "onionSkin",
    saved: "saved",
  } as const;
  for (const [ui, id] of Object.entries(pairs)) {
    assert.equal(STUDIO_TERMS[ui as keyof typeof STUDIO_TERMS].says, VOCABULARY[id].help, ui);
  }
});

test("a tool parameter carries text only where its schema cannot say what a value means", () => {
  const { properties } = parameterDescriptions("read_view", {
    properties: {
      num: { type: "integer", minimum: 0, maximum: 255 },
      rows: { type: ["boolean", "null"], description: "Written here." },
      cels: {
        type: ["array", "null"],
        items: { type: "object", properties: { loop: { type: "integer" } } },
      },
    },
  });
  assert.deepEqual(properties, {
    num: { type: "integer", minimum: 0, maximum: 255 },
    rows: { type: ["boolean", "null"], description: "Written here." },
    cels: {
      type: ["array", "null"],
      items: {
        type: "object",
        properties: { loop: { type: "integer", description: VOCABULARY.loop.technical } },
      },
    },
  });
  assert.match(AGI_SYSTEM_PROMPT, /null field takes its default or is left out/);
});
