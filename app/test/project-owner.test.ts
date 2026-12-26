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
  let keeps = false;
  const owner = createProjectOwner(async () => {
    events.push("saving");
    await save;
    if (keeps) return "kept";
    events.push("closed");
  });
  pages.push(owner);
  return {
    ...owner,
    whileClosedElsewhere,
    events,
    /** Work that lives in this page only, such as a room being built, starts or ends. */
    keep(on: boolean) {
      keeps = on;
    },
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

test("of two pages that open a project at the same moment, only one has it", async () => {
  const { locks } = navigator;
  const { query } = locks;
  // Both ask before either has the project, and the browser lists a waiting page a little late.
  const before = Promise.withResolvers<void>();
  void locks.request(`monotio_agi.edit.${PROJECT}`, () => before.promise);
  locks.query = async () => ({ ...(await query.call(locks)), pending: [] });
  const [first, second] = [await page(), await page()];
  void first.take(PROJECT);
  const opening = watch(second.take(PROJECT));
  await settled();
  before.resolve();
  await opens(opening);
  assert.deepEqual(first.events, ["saving", "closed"]);
  assert.deepEqual(second.events, []);
});

test("a page that keeps its project says so to every page that asks, until it is done", async () => {
  const [first, second, third] = [await page(), await page(), await page()];
  await first.take(PROJECT);
  first.keep(true);
  const refusal = {
    message: "This game is open in another tab. Close that tab, then try again.",
  };
  for (const other of [second, third, second]) await assert.rejects(other.take(PROJECT), refusal);
  assert.ok(!first.events.includes("closed"));
  // Nobody waits in line, so the project comes to no page unasked.
  assert.deepEqual((await navigator.locks.query()).pending, []);
  await assert.rejects(
    third.whileClosedElsewhere(PROJECT, async () => "renamed"),
    refusal,
  );
  first.keep(false);
  await second.take(PROJECT);
  assert.equal(first.events.at(-1), "closed");
});

test("a page that kept its project and closed leaves it to the next page that asks", async () => {
  const [first, second] = [await page(), await page()];
  await first.take(PROJECT);
  first.keep(true);
  await assert.rejects(second.take(PROJECT));
  first.keepOnly();
  await second.take(PROJECT);
  assert.deepEqual(first.events, ["saving"]);
  assert.deepEqual(second.events, []);
});

test("a page that opened a project without an answer keeps it when the answer comes late", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const [hung, second] = [await page(), await page()];
  await hung.take(PROJECT);
  hung.keep(true);
  const answer = hung.holdSave();
  const opening = watch(second.take(PROJECT));
  t.mock.timers.tick(3_000);
  await new Promise(setImmediate);
  assert.equal(opening.open, true);
  t.mock.timers.reset();
  answer();
  await settled();
  assert.equal(await second.whileClosedElsewhere(PROJECT, async () => "renamed"), "renamed");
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
