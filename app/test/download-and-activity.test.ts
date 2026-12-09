import { test } from "node:test";
import assert from "node:assert/strict";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import {
  buildSealExitsPrompt,
  findUnbuiltExitsInFiles,
  inspectUnbuiltExitsInFiles,
} from "../src/world/unbuiltExits.ts";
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

test("inspectUnbuiltExitsInFiles reports owning LOGIC provenance, deduplicates helper exits, and flags uncertainty", () => {
  const complete = buildGameFiles({
    0: "if (isset(f5)) { new.room(1); } return;",
    1: "if (equaln(v2, 2)) { new.room(2); } return;",
    2: "if (equaln(v2, 4)) { new.room(1); } return;",
  });
  assert.deepEqual(inspectUnbuiltExitsInFiles(complete), {
    status: "complete",
    exits: [],
    unresolvedCount: 0,
  });

  // Helper LOGIC 90 called from both Room 1 and Room 2: owning LOGIC 90 is reported once.
  const helper = buildGameFiles({
    0: "if (isset(f5)) { new.room(1); } return;",
    1: "call(90); return;",
    2: "call(90); return;",
    90: "if (equaln(v2, 2)) { new.room(4); } return;",
  });
  const helperScan = inspectUnbuiltExitsInFiles(helper);
  assert.equal(helperScan.status, "complete");
  assert.equal(helperScan.exits.length, 1);
  assert.equal(helperScan.exits[0]!.from, 90);
  assert.equal(helperScan.exits[0]!.to, 4);
  assert.equal(helperScan.exits[0]!.direct, true);

  // Unresolved arithmetic variable dispatch marks scan incomplete rather than falsely clean.
  const dynamic = buildGameFiles({
    0: "if (isset(f5)) { new.room(1); } return;",
    1: "assignn(v40, 2); addn(v40, 1); new.room.v(v40); return;",
  });
  const dynamicScan = inspectUnbuiltExitsInFiles(dynamic);
  assert.equal(dynamicScan.status, "incomplete");
  assert.ok(dynamicScan.unresolvedCount > 0);

  const unfinished = buildGameFiles({
    0: "if (isset(f5)) { new.room(1); } return;",
    1: "if (equaln(v2, 2)) { new.room(2); } if (equaln(v2, 3)) { new.room(4); } return;",
    2: "if (equaln(v2, 4)) { new.room(1); } assignn(v40, 5); new.room.v(v40); return;",
  });
  const exits = findUnbuiltExitsInFiles(unfinished);
  assert.deepEqual(
    exits.map(({ from, to, direct }) => ({ from, to, direct })),
    [
      { from: 1, to: 4, direct: true },
      { from: 2, to: 5, direct: false },
    ],
  );
  const prompt = buildSealExitsPrompt(exits);
  assert.match(prompt, /LOGIC 1 -> Room 4/);
  assert.match(prompt, /LOGIC 2 -> Room 5 \(variable dispatch\)/);
  assert.match(prompt, /Read each owning LOGIC first/);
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
