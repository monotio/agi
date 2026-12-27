import { bytesToBase64 } from "../../src/crypto.ts";
import { resourceSetHint } from "../../src/agent/authoringState.ts";
import type { HistoryBoot } from "../../src/agent/history.ts";
import { drainProjectNotices } from "./projectNotices.ts";
/**
 * Two tabs on one project. Tab A saves an edit that leaves the bytes alone —
 * a label, a binding — so the resource revision stays where both tabs booted
 * it. Tab B's stale session must never write its older authoring content over
 * A's: B's authoring saves refuse and offer a reload, while its AI settings
 * still save beside A's edit.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { memoryStorage } from "./storageFixture.ts";
import { testProjectId } from "./identity.ts";
import { gameContainer } from "./worker-ctx.ts";
import {
  STALE_SAVE_MESSAGE,
  useAuthoringController,
  type PowerUpUiState,
} from "../src/authoring/useAuthoringController.ts";
import {
  adoptStoredProject,
  hydrateConversation,
  ResourceCommitError,
  watchProjectWrites,
  writeOverSaved,
} from "../src/project/projectTransaction.ts";
import { PROJECT_CHANNEL, type NoticeChannel } from "../src/project/projectBroadcast.ts";
import { gameRevision } from "../src/project/gameMetadata.ts";
import {
  authoringFingerprint,
  clearCachedGame,
  loadAuthoredGame,
  readHistoryLifetime,
  saveAuthoredGame,
} from "../src/project/gameStorage.ts";
import type { BootedGame, CachedGameData, ProjectId } from "../src/project/gameTypes.ts";
import type { LlmConfig } from "../src/agent/llmClient.ts";
import { compilePictureSource } from "../../src/picture/source.ts";
import { DEFAULT_V2_PROFILE } from "../../src/runtime/profile.ts";

installIndexedDbFixture();

Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: memoryStorage(),
});

const STUB: LlmConfig = { provider: "stub", apiKey: "", model: "offline-stub" };

/** Room 1's picture: one labelled sky. The label and the lock are annotations only. */
const sky = (label: string, locked = false) =>
  [
    `# @item sky "${label}" art${locked ? " locked" : ""}`,
    "vis 4",
    "fill 80,80",
    "# @end",
    "end",
  ].join("\n");
const ROOM_LOGIC = "if (isset(f5)) { load.pic(v50); draw.pic(v50); show.pic(); } return;";
const PICTURE = compilePictureSource(sky("Sky"), { profile: DEFAULT_V2_PROFILE }).bytes;

function projectFiles(): Record<string, Uint8Array> {
  return Object.fromEntries(
    gameContainer(["if (equaln(v0,0)) { new.room(1); } call.v(v0); return;", ROOM_LOGIC], (c) =>
      c.putResource("picture", 1, PICTURE),
    ).files,
  );
}

async function storeProject(t: TestContext, name: string) {
  const projectId = testProjectId(name);
  const files = projectFiles();
  await saveAuthoredGame(projectId, {
    title: "Two tabs",
    provider: "stub",
    model: "offline-stub",
    files,
    words: [],
    authoringState: {
      authoring: { version: 1, bindings: {}, world: { rooms: {}, facts: {}, quests: {} } },
      sources: { logics: [[1, ROOM_LOGIC]], pictures: [[1, sky("Sky")]] },
    },
  });
  t.after(() => clearCachedGame(projectId));
  return { projectId, files, revision: await gameRevision(files) };
}

function powerUp(): PowerUpUiState {
  return {
    mode: "remix",
    messages: [],
    open: false,
    needsConfig: false,
    busy: false,
    feedStart: 0,
    reply: "",
    room: 1,
    error: "",
  };
}

/**
 * One tab: the project booted from its stored record and, when `warm`, a
 * session hydrated from it, the agent closed again.
 */
async function openTab(projectId: ProjectId, files: Record<string, Uint8Array>, warm = true) {
  const game: BootedGame = {
    installed: false,
    projectId,
    title: "Two tabs",
    revision: await gameRevision(files),
    files,
    words: [],
    historyLifetime: await readHistoryLifetime(projectId),
    authoredGame: (await loadAuthoredGame(projectId))!,
  };
  const ui = {
    phase: "running" as const,
    powerUp: powerUp(),
    agentTask: null,
    agentLog: [],
    profile: "2.936",
  };
  const worker = { postMessage() {} } as unknown as Worker;
  const controller = useAuthoringController({
    state: ui,
    getWorker: () => worker,
    query: async <T>(type: string) =>
      (type === "exportFiles"
        ? files
        : type === "state"
          ? { room: 1, profile: "2.936" }
          : null) as T,
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => game,
    flushAutosave: async () => true,
  });
  if (warm) {
    await controller.getOrCreateSession(game, STUB);
  }
  function adoptSession() {
    const boot = {
      files: Object.fromEntries(
        Object.entries(files).map(([name, bytes]) => [name, bytesToBase64(bytes)]),
      ),
      dictionary: [],
      resourceSet: resourceSetHint({ getFiles: () => new Map(Object.entries(files)) }),
    } as unknown as HistoryBoot;
    return controller.adoptSessionState(game, boot, controller.getSession()!.snapshotAuthoring());
  }
  return { game, ui, controller, adoptSession };
}

type Authoring = { bindings: Record<string, unknown> };

/** Edits another tab saves that leave the bytes alone, and how to find each in the stored record. */
const EDITS = {
  label: {
    edit: (state: Record<string, unknown>) => ({
      ...state,
      sources: { logics: [[1, ROOM_LOGIC]], pictures: [[1, sky("Evening sky")]] },
    }),
    kept: (state: Record<string, unknown>) => pictureSource(state) === sky("Evening sky"),
  },
  binding: {
    edit: (state: Record<string, unknown>) => ({
      ...state,
      authoring: {
        ...(state["authoring"] as Authoring),
        bindings: { door_open: { kind: "flag", num: 50 } },
      },
    }),
    kept: (state: Record<string, unknown>) =>
      Object.hasOwn((state["authoring"] as Authoring).bindings, "door_open"),
  },
};

/** The other tab's save: the same playable files, with `edit` applied to the authoring state. */
async function saveElsewhere(
  projectId: ProjectId,
  { edit }: (typeof EDITS)["label"] | (typeof EDITS)["binding"],
) {
  const stored = (await loadAuthoredGame(projectId))!;
  assert.equal(
    await saveAuthoredGame(projectId, { ...stored, authoringState: edit(stored.authoringState!) }),
    true,
  );
}

function pictureSource(authoringState: Record<string, unknown>): string | undefined {
  const sources = authoringState["sources"] as { pictures: [number, string][] };
  return sources.pictures.find(([num]) => num === 1)?.[1];
}

test("the authoring fingerprint names the editable content only, keys in code-point order", () => {
  // SHA-256 of `{"a":"x","b":[1,2],"é":null}`: chat and undefined fields
  // left out, byte arrays as numbers, "é" (U+00E9) after the ASCII keys.
  assert.equal(
    authoringFingerprint({
      é: null,
      chat: [{ role: "user", text: "hello" }],
      b: Uint8Array.of(1, 2),
      skipped: undefined,
      a: "x",
    }),
    "5af1742e35cb2a01d178b599a651802adec8a283a973aaf75f6dc7ce7fae22d6",
  );
  // No authoring state and one holding only chat are the same empty content: `{}`.
  const empty = "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a";
  assert.equal(authoringFingerprint(undefined), empty);
  assert.equal(authoringFingerprint({ chat: [] }), empty);
});

const staleSave = (error: unknown) =>
  error instanceof ResourceCommitError &&
  error.code === "stale" &&
  error.behindStorage &&
  error.message === STALE_SAVE_MESSAGE;

for (const [kind, edit] of Object.entries(EDITS)) {
  test(`another tab's stale session never writes over a saved ${kind}`, async (t) => {
    const { projectId, files } = await storeProject(t, `two-tab-${kind}`);
    const b = await openTab(projectId, files);
    // Without BroadcastChannel B hears nothing; storage alone must refuse.
    let told = 0;
    const stop = watchProjectWrites(
      { getBootedGame: () => b.game, onBehindStorage: () => told++, onRemoved: () => {} },
      null,
    );
    t.after(stop);
    await saveElsewhere(projectId, edit);

    // B's session still holds the authoring content both tabs booted on.
    await assert.rejects(b.adoptSession(), {
      code: "stale",
      behindStorage: true,
    });
    await b.controller.updateAiConfig({ ...STUB, model: "another-stub" });
    assert.equal(b.ui.powerUp.error, "", "a settings change writes no authoring content");
    const stored = (await loadAuthoredGame(projectId))!;
    assert.ok(edit.kept(stored.authoringState!), `the ${kind} survives B's saves`);
    assert.equal(stored.model, "another-stub", "B's settings were saved");
    assert.equal(told, 0);
  });
}

test("a tab that hears another tab's authoring edit is stale for authoring at once", async (t) => {
  const { projectId, files } = await storeProject(t, "two-tab-heard");
  const b = await openTab(projectId, files);
  // B's own channel object: BroadcastChannel delivers the other tab's notices to it.
  const channel = new BroadcastChannel(PROJECT_CHANNEL);
  (channel as { unref?: () => void }).unref?.();
  let told = 0;
  const stop = watchProjectWrites(
    { getBootedGame: () => b.game, onBehindStorage: () => told++, onRemoved: () => {} },
    channel as unknown as NoticeChannel,
  );
  t.after(() => {
    stop();
    channel.close();
  });

  await saveElsewhere(projectId, EDITS.label);
  await drainProjectNotices(channel);
  assert.equal(told, 1, "B heard it once");
  assert.equal(
    b.game.behindStorage,
    undefined,
    "B's bytes are still current: it keeps its checkpoints",
  );
  await b.controller.openPowerUp(STUB);
  assert.equal(b.ui.powerUp.error, STALE_SAVE_MESSAGE);
  assert.equal(b.ui.powerUp.offerReload, true);
  await assert.rejects(b.adoptSession(), {
    code: "stale",
    behindStorage: true,
  });
  assert.ok(EDITS.label.kept((await loadAuthoredGame(projectId))!.authoringState!));
});

test("a tab opened before another tab's first conversation was saved notices it", async (t) => {
  const { projectId, files } = await storeProject(t, "two-tab-first-conversation");
  const { game } = await openTab(projectId, files, false);
  const stored = (await loadAuthoredGame(projectId))!;
  assert.equal(
    await saveAuthoredGame(projectId, {
      ...stored,
      transcript: [{ role: "user", content: "Hello from the other tab" }],
    }),
    true,
  );
  assert.equal(hydrateConversation(game, (await loadAuthoredGame(projectId))!), false);
});

/** A Play-booted tab on the stored starter: no History loaded, no session open. */
async function bootForPlay(projectId: ProjectId, files: Record<string, Uint8Array>) {
  const authoredGame = (await loadAuthoredGame(projectId))!;
  assert.equal(authoredGame.projectHistory, undefined, "a fresh starter has no History yet");
  const game: BootedGame = {
    installed: false,
    projectId,
    title: "Two tabs",
    revision: await gameRevision(files),
    files,
    words: [],
    historyLifetime: await readHistoryLifetime(projectId),
    authoredGame,
  };
  return game;
}

function roomFiles(roomLogic: string): Record<string, Uint8Array> {
  return Object.fromEntries(
    gameContainer(["if (equaln(v0,0)) { new.room(1); } call.v(v0); return;", roomLogic], (c) =>
      c.putResource("picture", 1, PICTURE),
    ).files,
  );
}

for (const edit of ["room", "document"] as const) {
  test(`entering Create while this tab's first ${edit} edit is still saving never reports another tab`, async (t) => {
    const { projectId, files } = await storeProject(t, `own-${edit}-publish-during-create`);
    const game = await bootForPlay(projectId, files);
    const nextFiles = edit === "room" ? roomFiles("return;") : files;
    const nextRevision = await gameRevision(nextFiles);

    // Create starts: its storage check is in flight when this tab's session
    // publishes its first commit, whose storage write has not landed yet.
    const entering = adoptStoredProject(game, STALE_SAVE_MESSAGE);
    await Promise.resolve();
    const published = { ...game.authoredGame!, title: "Renamed", files: nextFiles };
    game.revision = nextRevision;
    game.files = nextFiles;
    game.authoredGame = published;

    await entering;
    assert.equal(game.behindStorage, undefined, "no 'Changed in another tab'");
    assert.equal(game.authoredGame, published, "the running game keeps its own newer record");
  });
}

test("entering Create after another tab saved the starter reports it and keeps the running record", async (t) => {
  const { projectId, files } = await storeProject(t, "foreign-write-before-create");
  const game = await bootForPlay(projectId, files);
  const booted = game.authoredGame;
  const stored = (await loadAuthoredGame(projectId))!;
  await saveAuthoredGame(projectId, { ...stored, files: roomFiles("return;") });

  await assert.rejects(
    adoptStoredProject(game, STALE_SAVE_MESSAGE),
    (error) =>
      error instanceof ResourceCommitError && error.code === "stale" && error.behindStorage,
  );
  assert.equal(game.behindStorage, true, "the tab says 'Changed in another tab'");
  assert.equal(game.authoredGame, booted);
});

test("writeOverSaved retries once when a same-base write bumps storage generation in flight", async (t) => {
  const { projectId, files } = await storeProject(t, "same-base-generation-race");
  const game = await bootForPlay(projectId, files);
  const attempts: number[] = [];

  const saved = await writeOverSaved(
    game,
    { authoring: true, message: STALE_SAVE_MESSAGE },
    async (snapshot) => {
      attempts.push(snapshot.generation);
      if (attempts.length === 1) {
        // Another tab writes metadata at the exact same revision and authoring base.
        await saveAuthoredGame(projectId, {
          ...snapshot.data,
          model: "concurrent-metadata",
        });
        return false;
      }
      return true;
    },
  );
  assert.equal(saved, true);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1], attempts[0]! + 1);

  // A genuine storage failure (unchanged generation) still returns false without retrying.
  let failureCalls = 0;
  const failed = await writeOverSaved(
    game,
    { authoring: true, message: STALE_SAVE_MESSAGE },
    async () => {
      failureCalls += 1;
      return false;
    },
  );
  assert.equal(failed, false);
  assert.equal(failureCalls, 1);

  // A concurrent write that changes files still refuses as stale instead of retrying.
  await assert.rejects(
    writeOverSaved(game, { authoring: true, message: STALE_SAVE_MESSAGE }, async (snapshot) => {
      await saveAuthoredGame(projectId, { ...snapshot.data, files: roomFiles("return;") });
      return false;
    }),
    (error) =>
      error instanceof ResourceCommitError && error.code === "stale" && error.behindStorage,
  );
});

/** What another tab saves while this one is writing the room its AI finished. */
const SAVED_ELSEWHERE: Record<string, (data: CachedGameData) => Partial<CachedGameData>> = {
  "newer room": () => ({ files: roomFiles("return;") }),
  "conversation turn": () => ({
    transcript: [{ role: "user", content: "From the other tab" }],
  }),
};

for (const [what, change] of Object.entries(SAVED_ELSEWHERE))
  test(`a save that lost to another tab's ${what} is refused, not tried again over it`, async (t) => {
    const { projectId, files } = await storeProject(t, `lost-race-${what.replace(" ", "-")}`);
    const game = await bootForPlay(projectId, files);
    let offered = 0;
    await assert.rejects(
      writeOverSaved(
        game,
        { authoring: true, conversation: true, message: STALE_SAVE_MESSAGE },
        async ({ data }) => {
          offered++;
          await saveAuthoredGame(projectId, { ...data, ...change(data) });
          return false;
        },
      ),
      staleSave,
    );
    assert.equal(offered, 1, "the older work is offered to storage once");
  });
