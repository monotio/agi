// A tab left open across a release: what the player is told when a part of the
// app fails to load, and when Reload is allowed to leave the page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createStaleVersion, type StaleVersionDeps } from "../src/shell/staleVersion.ts";

const page = (entry: string): string =>
  `<!doctype html><head><script type="module" crossorigin src="${entry}"></script></head>`;
const OPEN = "/assets/index-A.js";

function setup(overrides: Partial<StaleVersionDeps> = {}) {
  const log: string[] = [];
  const notice = createStaleVersion({
    entry: OPEN,
    servedPage: async () => page("/assets/index-B.js"),
    reload: () => log.push("reload"),
    ...overrides,
  });
  return { notice, log };
}

test("a missing part announces a new version only when the site serves another build", async () => {
  const released = setup();
  await released.notice.partFailed();
  assert.equal(released.notice.state.kind, "new-version");

  const same = setup({ servedPage: async () => page(OPEN) });
  await same.notice.partFailed();
  assert.equal(same.notice.state.kind, "not-loaded");

  const offline = setup({ servedPage: async () => null });
  await offline.notice.partFailed();
  assert.equal(offline.notice.state.kind, "not-loaded");

  // A sign-in or error page in place of the app says nothing about releases.
  const portal = setup({ servedPage: async () => "<html><body>Sign in</body></html>" });
  await portal.notice.partFailed();
  assert.equal(portal.notice.state.kind, "not-loaded");
});

// Many screens add the cause of a failure to their own line, as its message or as the whole error.
test("the cause of a missing part reads as a sentence, without the file's address", async () => {
  const { notice } = setup();
  for (const cause of [
    new TypeError("Failed to fetch dynamically imported module: https://site.test/assets/a-1.js"),
    new Error("Unable to preload CSS for /assets/a-1.css"),
    new DOMException("https://site.test/assets/a-1.js was refused", "NetworkError"),
  ]) {
    const announced = notice.partFailed(cause);
    // The screen that asked for the part reads its error next, before the site has answered.
    assert.equal(cause.message, "Part of the app did not load.");
    assert.equal(String(cause).replace(/^Error: /, ""), "Part of the app did not load.");
    await announced;
  }
});

test("a new version stays announced when a later failure is offline", async () => {
  let online = true;
  const { notice } = setup({ servedPage: async () => (online ? page("/b.js") : null) });
  await notice.partFailed();
  online = false;
  await notice.partFailed();
  assert.equal(notice.state.kind, "new-version");
});

test("Reload stores unsaved work before it leaves the page", async () => {
  const log: string[] = [];
  const { notice } = setup({
    save: async () => void log.push("save"),
    reload: () => log.push("reload"),
  });
  await notice.reload();
  assert.deepEqual(log, ["save", "reload"]);
  assert.equal(notice.state.problem, "");
});

test("work that cannot be saved keeps the page open and says why", async () => {
  const { notice, log } = setup({
    save: async () => {
      throw new Error("Browser storage is full.");
    },
  });
  await notice.reload();
  assert.deepEqual(log, []);
  assert.equal(notice.state.problem, "Your latest work isn't saved yet. Browser storage is full.");
  assert.equal(notice.state.busy, false);
});

test("an unreachable site keeps the running page", async () => {
  const { notice, log } = setup({
    servedPage: async () => null,
    save: async () => void log.push("save"),
  });
  await notice.reload();
  assert.deepEqual(log, []);
  assert.equal(
    notice.state.problem,
    "The site can't be reached. Check your connection, then try Reload again.",
  );
});

test("a second press while saving does nothing", async () => {
  let release!: () => void;
  let saves = 0;
  const { notice, log } = setup({
    save: () => {
      saves++;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    },
  });
  const first = notice.reload();
  await new Promise((resolve) => setImmediate(resolve));
  await notice.reload();
  release();
  await first;
  assert.equal(saves, 1);
  assert.deepEqual(log, ["reload"]);
});
