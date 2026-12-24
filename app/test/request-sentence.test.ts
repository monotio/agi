import assert from "node:assert/strict";
import { test } from "node:test";
import { chatTitle } from "../../src/agent/chats.ts";
import { withWholeSentence } from "../src/agent/requestSentence.ts";

const request =
  "Start the hero further left, answer open cottage and listen tree, and say Oh dear when he dies. Then ring the bell.\nThe bell is on the tower.";
const sentence =
  "Start the hero further left, answer open cottage and listen tree, and say Oh dear when he dies.";
const cut = chatTitle(request);

test("a title cut from a request reads to the end of its sentence", () => {
  assert.equal(cut.length, 72);
  assert.equal(withWholeSentence(cut, request), sentence);
  assert.equal(withWholeSentence(`AI: ${cut}`, request), `AI: ${sentence}`);
  assert.equal(
    withWholeSentence(`All tests pass.\n\n${cut}`, request),
    `All tests pass.\n\n${sentence}`,
  );
});

test("a request without a full stop is shown to the end of its line", () => {
  const line = "Make the pond shimmer with $& and let every frog on the lilies answer the player ";
  assert.equal(withWholeSentence(chatTitle(line), `${line}\nPlease.`), line.trim());
});

test("other text stays as it is", () => {
  assert.equal(withWholeSentence("Added a bell.", request), "Added a bell.");
  assert.equal(withWholeSentence("Add a bell", "Add a bell"), "Add a bell");
  assert.equal(withWholeSentence(sentence, request), sentence);
  assert.equal(withWholeSentence(cut, undefined), cut);
});
