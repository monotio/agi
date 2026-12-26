import { test } from "node:test";
import assert from "node:assert/strict";
import { parseWordsTok } from "../src/logic/words.ts";
import { prepareGuidedRespondToCommand } from "../src/authoring/guidedProject.ts";
import { starterGame, type GuidedGame } from "./guided-game.ts";

function context(pattern?: string): GuidedGame {
  const game = starterGame();
  if (pattern !== undefined) {
    const source = game.text("logic:1");
    assert.ok(source.includes('said("look")'));
    game.write({ "logic:1": source.replace('said("look")', pattern) });
  }
  return game;
}

test("a literal one-word reply does not block a longer guided command", () => {
  const outcome = prepareGuidedRespondToCommand(context(), {
    room: 1,
    command: "look north",
    response: "Trees to the north.",
  });
  assert.equal(
    outcome.ok,
    true,
    outcome.ok ? "A longer literal command is available" : outcome.message,
  );
});

test("a same-length wildcard reply blocks a matching guided command", () => {
  const outcome = prepareGuidedRespondToCommand(context("said(100, 1)"), {
    room: 1,
    command: "look north",
    response: "Trees to the north.",
  });
  assert.equal(outcome.ok, false, "the existing look/any-word reply can consume this command");
  if (!outcome.ok) assert.equal(outcome.code, "conflict");
});

test("a rest-of-line reply blocks a longer matching guided command", () => {
  const outcome = prepareGuidedRespondToCommand(context("said(100, 9999)"), {
    room: 1,
    command: "look north forest",
    response: "The forest stands north.",
  });
  assert.equal(outcome.ok, false, "the existing look/rest-of-line reply can consume this command");
  if (!outcome.ok) assert.equal(outcome.code, "conflict");
});

for (const [spelling, command] of [
  ["*", "look north"],
  ["...", "look north forest"],
] as const) {
  test(`a reserved ${spelling} operand keeps its assembler meaning even with a dictionary entry`, () => {
    const game = context(`said("look", "${spelling}")`);
    const original = game.documents["words"];
    assert.ok(original instanceof Uint8Array);
    const words = parseWordsTok(original).map(({ word, id }) => [word, id] as [string, number]);
    words.push([spelling, 222]);
    game.write({ words: JSON.stringify(words) });
    const outcome = prepareGuidedRespondToCommand(game, {
      room: 1,
      command,
      response: "Trees to the north.",
    });
    assert.equal(outcome.ok, false, "reserved operands take precedence over dictionary entries");
    if (!outcome.ok) assert.equal(outcome.code, "conflict");
  });
}
