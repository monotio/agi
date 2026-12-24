import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { requireProjectId } from "../../src/gameIdentity.ts";
import type * as ProjectOwner from "../src/project/projectOwner.ts";
import { waitUntil } from "./async.ts";
import { installWebLocksFixture } from "./webLocksFixture.ts";

// One page at a time has a project open. The page that opens it waits until the page before it
// saved and closed it, and gets the project after a few seconds when that page does not answer.
const PROJECT = requireProjectId("garden");
/** Time for what must not happen between the pages. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 20)); // wall-clock: messages between pages
let pages: { keepOnly(): void }[] = [];
let opened = 0;

/** One more page of the browser. It shares locks and messages with the others, and no memory. */
async function page() {
  const { createProjectOwner, whileClosedElsewhere } = (await import(
    `../src/project/projectOwner.ts?page=${++opened}`
  )) as typeof ProjectOwner;
  const events: string[] = [];
  let save = Promise.resolve();
  const owner = createProjectOwner(async () => {
    events.push("saving");
    await save;
    events.push("closed");
  });
  pages.push(owner);
  return {
    ...owner,
    whileClosedElsewhere,
    events,
    /** Keep the save at a handover going until the returned function runs. */
    holdSave() {
      const held = Promise.withResolvers<void>();
      save = held.promise;
      return held.resolve;
    },
  };
}
function watch(opening: Promise<void>) {
  const seen = { open: false };
  void opening.then(() => (seen.open = true));
  return seen;
}
const opens = (opening: { open: boolean }) =>
  waitUntil(() => opening.open, "the project never opened");
const asked = ({ events }: { events: string[] }) =>
  waitUntil(() => events.length > 0, "the page was not asked for the project");

beforeEach(() => installWebLocksFixture());
afterEach(() => {
  for (const owner of pages) owner.keepOnly();
  pages = [];
});

test("a page opens a project once the page before it saved and closed it", async () => {
  const [first, second] = [await page(), await page()];
  await first.take(PROJECT);
  const saved = first.holdSave();
  const opening = watch(second.take(PROJECT));
  await asked(first);
  await settled();
  assert.deepEqual(first.events, ["saving"]);
  assert.equal(opening.open, false);
  saved();
  await opens(opening);
  assert.deepEqual(first.events, ["saving", "closed"]);
  assert.deepEqual(second.events, []);
});

test("of two pages that open a project while it is saved, the last one has it and the other closed it", async () => {
  const [first, second, third] = [await page(), await page(), await page()];
  await first.take(PROJECT);
  const saved = first.holdSave();
  void second.take(PROJECT);
  // The second page is still waiting itself when the third one asks.
  const opening = watch(third.take(PROJECT));
  await asked(first);
  await settled();
  assert.equal(opening.open, false);
  saved();
  await opens(opening);
  assert.deepEqual(second.events, ["saving", "closed"]);
  assert.deepEqual(third.events, []);
});

test("a page that does not answer keeps a project from opening for three seconds only", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const [first, second] = [await page(), await page()];
  await first.take(PROJECT);
  const answer = first.holdSave();
  const opening = watch(second.take(PROJECT));
  t.mock.timers.tick(2_999);
  await new Promise(setImmediate);
  assert.equal(opening.open, false);
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.equal(opening.open, true);
  // The late answer still leaves the project to the page that has it open now.
  answer();
  t.mock.timers.reset();
  await settled();
  const home = await page();
  await assert.rejects(
    home.whileClosedElsewhere(PROJECT, async () => "renamed"),
    {
      message: "This game is open in another tab. Close that tab, then try again.",
    },
  );
  assert.deepEqual(second.events, []);
});

test("a page that opened a project without an answer still hands it on", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const [hung, second, third] = [await page(), await page(), await page()];
  await hung.take(PROJECT);
  hung.holdSave();
  const opening = watch(second.take(PROJECT));
  t.mock.timers.tick(3_000);
  await new Promise(setImmediate);
  assert.equal(opening.open, true);
  t.mock.timers.reset();
  await third.take(PROJECT);
  assert.deepEqual(second.events, ["saving", "closed"]);
});

test("a page that stopped waiting takes the project from nobody", async () => {
  const [first, second, left] = [await page(), await page(), await page()];
  await first.take(PROJECT);
  const saved = first.holdSave();
  const opening = watch(second.take(PROJECT));
  void left.take(PROJECT);
  await asked(first);
  await settled();
  left.keepOnly();
  saved();
  await opens(opening);
  assert.deepEqual(second.events, []);
});

test("a project changes from outside its editor only while no other page has it open", async () => {
  const [editor, home] = [await page(), await page()];
  const rename = (from: typeof home) => from.whileClosedElsewhere(PROJECT, async () => "renamed");
  assert.equal(await rename(home), "renamed");
  await editor.take(PROJECT);
  await assert.rejects(rename(home), {
    message: "This game is open in another tab. Close that tab, then try again.",
  });
  // The page that has the project open may change it, and closing the project ends the refusal.
  assert.equal(await rename(editor), "renamed");
  editor.keepOnly();
  await waitUntil(
    async () => (await navigator.locks.query()).held!.length === 0,
    "the closed page still holds the project",
  );
  assert.equal(await rename(home), "renamed");
});
