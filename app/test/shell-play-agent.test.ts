import assert from "node:assert/strict";
import { test } from "node:test";
import { createPlayAgentOpening } from "../src/shell/playAgentOpening.ts";

test("Agent opens immediately in Play and waits for a pending Play acknowledgement", async () => {
  let openings = 0;
  const agent = createPlayAgentOpening(() => openings++);
  agent.toggle();
  assert.equal(openings, 1);

  const play = Promise.withResolvers<boolean>();
  const switched = agent.follow(play.promise, () => true);
  agent.toggle();
  const beforeAck = openings;
  play.resolve(true);
  assert.equal(await switched, true);
  assert.equal(beforeAck, 1);
  assert.equal(openings, 2);
});

for (const firstAction of ["toggle", "requestOpen"] as const) {
  test(`an explicit Ask request preserves the Play opening queued by ${firstAction}`, async () => {
    let openings = 0;
    const agent = createPlayAgentOpening(() => openings++);
    const play = Promise.withResolvers<boolean>();
    const switched = agent.follow(play.promise, () => true);
    agent[firstAction]();
    agent.requestOpen();

    assert.equal(openings, 0);
    play.resolve(true);
    await switched;
    assert.equal(openings, 1);
  });
}

for (const boundary of [
  "second toggle",
  "close",
  "refusal",
  "error",
  "supersession",
  "game change",
] as const) {
  test(`a queued Play Agent does not open after ${boundary}`, async () => {
    let openings = 0;
    let currentGame = true;
    const agent = createPlayAgentOpening(() => openings++);
    const play = Promise.withResolvers<boolean>();
    const switched = agent.follow(play.promise, () => currentGame);
    agent.toggle();

    switch (boundary) {
      case "second toggle":
        agent.toggle();
        break;
      case "close":
        agent.cancel();
        break;
      case "supersession":
        agent.retire();
        break;
      case "game change":
        currentGame = false;
        break;
    }

    if (boundary === "error") {
      play.reject(new Error("Play failed"));
      await assert.rejects(switched, /Play failed/);
    } else {
      play.resolve(boundary !== "refusal");
      assert.equal(await switched, boundary !== "refusal");
    }
    assert.equal(openings, 0);
    agent.toggle();
    assert.equal(openings, 1);
  });
}

test("a superseded Play acknowledgement cannot consume the next Play opening", async () => {
  let openings = 0;
  const agent = createPlayAgentOpening(() => openings++);
  const first = Promise.withResolvers<boolean>();
  const second = Promise.withResolvers<boolean>();
  const firstSwitch = agent.follow(first.promise, () => true);
  agent.toggle();
  const secondSwitch = agent.follow(second.promise, () => true);
  agent.toggle();

  first.resolve(true);
  await firstSwitch;
  const beforeSecondAck = openings;
  second.resolve(true);
  await secondSwitch;
  assert.equal(beforeSecondAck, 0);
  assert.equal(openings, 1);
});
