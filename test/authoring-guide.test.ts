import { test } from "node:test";
import assert from "node:assert/strict";
import { AUTHORING_GUIDE, LOGIC_RECIPES, readAuthoringGuide } from "../src/agent/authoringGuide.ts";
import { createAgentSessionState } from "../src/agent/agentState.ts";
import { ASK_TOOLS, AGENT_TOOLS, executeAgentTool } from "../src/agent/tools.ts";
import { AGI_SYSTEM_PROMPT, createGenesisPrompt } from "../src/agent/prompt.ts";
import { createStarterProject } from "../src/authoring/starterProject.ts";
import { assembleLogic } from "../src/logic/assembler.ts";

/**
 * The guide carries the verified interpreter behaviors and the design notes
 * behind them. These tests pin the facts a topic must keep stating, so an
 * edit that drops or contradicts one fails here rather than in a game.
 */
test("every guide topic is listed, nonempty and reachable through the tool", () => {
  const listing = readAuthoringGuide({ topic: null });
  assert.equal(listing.success, true);
  for (const [key, topic] of Object.entries(AUTHORING_GUIDE)) {
    assert.match(listing.message ?? "", new RegExp(`- ${key}: ${topic.title}`));
    assert.ok(topic.body.trim(), `${key} has notes`);
    const result = readAuthoringGuide({ topic: key });
    assert.equal(result.success, true);
    assert.ok(result.message?.includes(topic.body));
  }
  const unknown = readAuthoringGuide({ topic: "walking" });
  assert.equal(unknown.success, false);
  assert.match(unknown.error ?? "", /walking-barriers-and-water/);
});

test("the guide states the interpreter behaviors the engine follows", () => {
  const text = AUTHORING_GUIDE["text-and-captions"]!.body;
  assert.match(text, /next row at column 0/);
  assert.match(text, /show\.pic repaints the whole picture band/);
  assert.match(text, /every updating screen object's per-cycle redraw/);
  assert.match(text, /returns when the screen object moves on or is erased/);
  const actors = AUTHORING_GUIDE["views-loops-and-cels"]!.body;
  assert.match(actors, /set\.view keeps the object's current loop/);
  assert.match(actors, /call set\.cel\(o, 0\) explicitly/);
  const walking = AUTHORING_GUIDE["walking-barriers-and-water"]!.body;
  assert.match(walking, /ego_on_trigger is set for ego when ANY feet row pixel touches control 2/);
  assert.match(walking, /ego_in_water is set only when EVERY feet row pixel is on water/);
  assert.match(walking, /zero-distance move\.obj on ego/);
  const timing = AUTHORING_GUIDE["timing-and-pacing"]!.body;
  assert.match(timing, /have\.key\(\) polled once per cycle/);
  assert.match(timing, /ten minutes/);
  assert.match(timing, /pressing the direction the ego already walks stops it/);
});

test("the tool is catalogued for Ask turns and validates its topic argument", () => {
  assert.ok(ASK_TOOLS.includes("read_authoring_guide"));
  const tool = AGENT_TOOLS.find((candidate) => candidate.name === "read_authoring_guide")!;
  assert.deepEqual(tool.parameters.required, ["topic"]);
  const state = createAgentSessionState();
  const listing = executeAgentTool(state, "read_authoring_guide", { topic: null });
  assert.equal(listing.success, true, listing.error ?? "");
  const notes = executeAgentTool(state, "read_authoring_guide", { topic: "sierra-craft" });
  assert.equal(notes.success, true, notes.error ?? "");
  assert.match(notes.message ?? "", /Composition first/);
  const rejected = executeAgentTool(state, "read_authoring_guide", { topic: "jokes" });
  assert.equal(rejected.success, false);
  assert.ok(AGI_SYSTEM_PROMPT.includes("read_authoring_guide"));
  assert.ok(
    createGenesisPrompt("A brief", createStarterProject("boilerplate")).includes(
      "read_authoring_guide",
    ),
  );
});

test("the genesis prompt names the template boot without prescribing the opening's shape", () => {
  const prompt = createGenesisPrompt(
    "# Night Train\nA sleeper car mystery.",
    createStarterProject("boilerplate"),
  );
  assert.ok(prompt.startsWith("### GENESIS:"));
  assert.match(prompt, /extend or replace this starting point/);
  assert.match(prompt, /call\(255\)/);
  assert.match(prompt, /text-screen intro/);
  assert.ok(!/Use this logic 0 boot script/.test(prompt));
  assert.match(prompt, /extend or replace this starting point/);
  assert.match(AUTHORING_GUIDE["base-template"]!.body, /ordinary game resources/);
});

test("every code sketch in the guide assembles for the default profile", () => {
  let sketches = 0;
  for (const topic of Object.keys(AUTHORING_GUIDE)) {
    const { message = "" } = readAuthoringGuide({ topic });
    for (const [, code = ""] of message.matchAll(/```agi\n([\s\S]*?)```/g)) {
      sketches++;
      // A creator gives the game the words a sketch tests.
      const dictionary = new Map(
        [...code.matchAll(/(?<=said\([^)]*")[a-z]+(?=")/g)].map(([word], index) => [
          word,
          index + 100,
        ]),
      );
      const { diagnostics } = assembleLogic(code, { dictionary });
      assert.deepEqual(diagnostics, [], `${topic} sketch ${sketches}`);
    }
  }
  assert.equal(sketches, LOGIC_RECIPES.length, "the agent gets every recipe");
});

test("the agent's copy of a recipe leaves out where a person clicks", () => {
  assert.ok(LOGIC_RECIPES.some(({ inEditor }) => inEditor));
  for (const topic of new Set(LOGIC_RECIPES.map((recipe) => recipe.topic))) {
    const recipes = readAuthoringGuide({ topic }).message!.split("\n\nRecipes. ")[1]!;
    // Bold names a button or a part on the screen.
    assert.doesNotMatch(recipes, /\*\*/, topic);
  }
});

test("notes about the agent's own tools stay out of the public cookbook", () => {
  const names = AGENT_TOOLS.map(({ name }) => name).filter((name) => name.includes("_"));
  for (const [key, { body }] of Object.entries(AUTHORING_GUIDE))
    assert.deepEqual(
      names.filter((name) => body.includes(name)),
      [],
      key,
    );
});
