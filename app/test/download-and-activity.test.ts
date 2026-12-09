import { test } from "node:test";
import assert from "node:assert/strict";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildSealExitsPrompt, findUnbuiltExitsInFiles } from "../src/world/unbuiltExits.ts";
import {
  formatToolProgressLabel,
  groupActivityFeed,
  isActivityStep,
} from "../src/authoring/agentActivityFeed.ts";

function buildGameFiles(logics: Record<number, string>): Record<string, Uint8Array> {
  const container = createContainer();
  for (const [num, source] of Object.entries(logics)) {
    container.putResource(
      "logic",
      Number(num),
      assembleLogic(source, { dictionary: new Map() }).payload,
    );
  }
  return Object.fromEntries(container.files);
}

test("findUnbuiltExitsInFiles reports zero unbuilt exits on a complete world and exact targets when missing", () => {
  const complete = buildGameFiles({
    0: "if (isset(f5)) { new.room(1); } new.room.v(v0); return;",
    1: "if (equaln(v2, 2)) { new.room(2); } return;",
    2: "if (equaln(v2, 4)) { new.room(1); } return;",
  });
  assert.deepEqual(findUnbuiltExitsInFiles(complete), []);

  const unfinished = buildGameFiles({
    0: "if (isset(f5)) { new.room(1); } return;",
    1: "if (equaln(v2, 2)) { new.room(2); } if (equaln(v2, 3)) { new.room(4); } return;",
    2: "if (equaln(v2, 4)) { new.room(1); } assignn(v40, 5); new.room.v(v40); return;",
  });
  const exits = findUnbuiltExitsInFiles(unfinished);
  assert.deepEqual(exits, [
    { from: 1, to: 4 },
    { from: 2, to: 5 },
  ]);
  const prompt = buildSealExitsPrompt(exits);
  assert.match(prompt, /Room 1 to Room 4/);
  assert.match(prompt, /Room 2 to Room 5/);
});

test("groupActivityFeed separates prose notes from steps and collapses consecutive duplicate steps", () => {
  assert.equal(isActivityStep("Read logic 1"), true);
  assert.equal(isActivityStep("Inspecting Room 1 to check ego walk cadence."), false);
  assert.equal(isActivityStep("write_logic failed: syntax error"), false);

  const grouped = groupActivityFeed([
    "Inspecting the project layout and ego animation.",
    "Read project context",
    "Read logic 1",
    "Read logic 2",
    "Read authoring guide",
    "Read authoring guide",
    "Playtest room 1",
    "Playtest room 1",
    "Playtest room 1",
  ]);
  assert.deepEqual(grouped, [
    { kind: "note", text: "Inspecting the project layout and ego animation.", count: 1 },
    { kind: "step", text: "Read project context", count: 1 },
    { kind: "step", text: "Read logic 1", count: 1 },
    { kind: "step", text: "Read logic 2", count: 1 },
    { kind: "step", text: "Read authoring guide", count: 2 },
    { kind: "step", text: "Playtest room 1", count: 3 },
  ]);

  assert.equal(formatToolProgressLabel("Read logic", { room: 10 }), "Read logic 10");
  assert.equal(formatToolProgressLabel("Read view", { num: 0 }), "Read view 0");
  assert.equal(
    formatToolProgressLabel("Read document", { id: "logic:1" }),
    "Read document logic:1",
  );
  assert.equal(formatToolProgressLabel("Read words", undefined), "Read words");
});
