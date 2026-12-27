/** Tests by name merge alike as unsaved edits (`mergePart`) and from the Agent (`src/`). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseGameTests, serializeGameTests } from "../../src/agent/gameTestFormat.ts";
import type { ProjectContent } from "../../src/authoring/projectContent.ts";
import { mergeAgentTestChanges } from "../../src/authoring/projectTestsMerge.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import { partBaseOf } from "../src/project/projectPartDraftRule.ts";
import { mergePart } from "../src/project/projectPartMerge.ts";

test("the Agent's tests and an unsaved edit of the tests merge by the same names", () => {
  const profile = PROFILES["2.936"];
  const plain = { spawnX: null, spawnY: null, steps: [], expect: null, cycleBudget: null };
  const list = (...rooms: readonly number[]) =>
    new TextDecoder().decode(
      serializeGameTests(
        ["Door", "Lamp"].flatMap((name, at) =>
          rooms[at] ? [{ ...plain, name, room: rooms[at] }] : [],
        ),
      ),
    );
  // Every way in which two tests can be absent, or stand in room 1, 2 or 3, on each side.
  const lists = [0, 1, 2, 3].flatMap((door) => [0, 1, 2, 3].map((lamp) => list(door, lamp)));
  // Which tests are left, by name: only their order in the list can differ.
  const tests = (content: ProjectContent | null | undefined) =>
    new Map(
      parseGameTests(new TextEncoder().encode(String(content)), profile).tests.map((test) => [
        test.name,
        test,
      ]),
    );
  for (const base of lists)
    for (const agent of lists)
      for (const creator of lists) {
        const [offer] = mergeAgentTestChanges(
          { tests: base },
          { tests: creator },
          [{ key: "tests", content: agent }],
          profile,
        );
        // On one name that both changed the Agent's test goes in: Apply showed it. An unsaved
        // edit keeps the creator's, so here the Agent's list is on that side.
        const { content } = mergePart({
          key: "tests",
          base: partBaseOf(base),
          typed: base,
          theirs: creator,
          mine: agent,
        });
        assert.deepEqual(tests(content), tests(offer ? offer.content : creator));
      }
});

test("a plan that the creator put back as it was is the game's plan, whatever else is known", () => {
  const plan = (description: string) =>
    JSON.stringify({ rooms: { 1: { title: "Meadow", description, exits: {} } } });
  const [before, game] = [plan("Green."), plan("Blue.")];
  for (const typed of [before, undefined])
    assert.deepEqual(
      mergePart({ key: "world", base: partBaseOf(before), typed, theirs: game, mine: before }),
      { verdict: "remove", content: game, overlap: false },
    );
});
