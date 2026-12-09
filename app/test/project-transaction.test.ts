import { drainProjectNotices } from "./projectNotices.ts";
/**
 * Two tabs on one project, each with a warm session. Tab A keeps an edit
 * that leaves the bytes alone — a label, a lock, a binding — so the
 * resource revision stays where both tabs booted it. Tab B's stale session
 * must never write its older authoring content over A's: B's authoring
 * saves refuse and offer a reload, while its conversation still saves
 * beside A's edit. A's own writes never conflict with themselves.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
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
  openDraft,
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
  loadGameConversation,
  readHistoryLifetime,
  saveAuthoredGame,
  saveGameConversationUpdate,
} from "../src/project/gameStorage.ts";
import { bindProgressTarget } from "../src/project/progressBinding.ts";
import type { BootedGame, ProjectId } from "../src/project/gameTypes.ts";
import type { AwaitPatchedFn } from "../src/engine/workerQueries.ts";
import type { LlmConfig } from "../src/agent/llmClient.ts";
import { openContainer } from "../../src/container/container.ts";
import { compilePictureSource } from "../../src/picture/source.ts";
import { DEFAULT_V2_PROFILE } from "../../src/runtime/profile.ts";

installIndexedDbFixture();

const localValues = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => localValues.get(key) ?? null,
    setItem: (key: string, value: string) => void localValues.set(key, value),
    removeItem: (key: string) => void localValues.delete(key),
    clear: () => localValues.clear(),
  },
});

const STUB: LlmConfig = { provider: "stub", apiKey: "", model: "offline-stub" };
const ackPatch: AwaitPatchedFn = async (resources) => ({ resources, patchGen: 1 });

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
    worldTick: 0,
    planDurableRev: "",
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
    awaitPatched: ackPatch,
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => game,
    setBootedGame: () => {},
    flushAutosave: async () => true,
    getAutosaveWrite: async () => true,
    clearAutosave: () => {},
  });
  if (warm) {
    await controller.openPowerUp(STUB);
    controller.closePowerUp();
    assert.ok(controller.getSession(), "the tab's session is warm");
  }
  return { game, ui, controller };
}

type Tab = Awaited<ReturnType<typeof openTab>>;

/** What each authoring-only edit keeps, and how to find it in the stored record. */
const EDITS = {
  label: {
    keep: (tab: Tab, revision: BootedGame["revision"]) =>
      tab.controller.commitPictureEdit({
        pictureNumber: 1,
        bytes: PICTURE,
        source: sky("Evening sky"),
        baseRevision: revision,
      }),
    kept: (authoringState: Record<string, unknown>) =>
      pictureSource(authoringState) === sky("Evening sky"),
  },
  lock: {
    keep: (tab: Tab, revision: BootedGame["revision"]) =>
      tab.controller.commitPictureEdit({
        pictureNumber: 1,
        bytes: PICTURE,
        source: sky("Sky", true),
        baseRevision: revision,
      }),
    kept: (authoringState: Record<string, unknown>) =>
      pictureSource(authoringState) === sky("Sky", true),
  },
  binding: {
    keep: (tab: Tab, revision: BootedGame["revision"]) =>
      tab.controller.commitRoomEdit({
        room: 1,
        logic: {
          bytes: openContainer(new Map(Object.entries(tab.game.files))).getResource("logic", 1)!,
          source: ROOM_LOGIC,
          newBindings: { door_open: { kind: "flag", num: 50 } },
        },
        baseRevision: revision,
      }),
    kept: (authoringState: Record<string, unknown>) =>
      JSON.stringify(
        (authoringState["authoring"] as { bindings: Record<string, unknown> }).bindings[
          "door_open"
        ],
      ) === JSON.stringify({ kind: "flag", num: 50 }),
  },
} as const;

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
  test(`another tab's stale session never writes over a kept ${kind}`, async (t) => {
    const { projectId, files, revision } = await storeProject(t, `two-tab-${kind}`);
    const a = await openTab(projectId, files);
    const b = await openTab(projectId, files);
    // Without BroadcastChannel B hears nothing; storage alone must refuse.
    let told = 0;
    const stop = watchProjectWrites(
      { getBootedGame: () => b.game, onBehindStorage: () => told++, onRemoved: () => {} },
      null,
    );
    t.after(stop);

    const kept = await edit.keep(a, revision);
    assert.equal(kept.status, "committed");
    assert.equal(kept.revision, revision, "the bytes and their revision stay as booted");
    // A's own writes build on its edit and never conflict with it.
    assert.equal(await a.controller.persistSessionState(), true);
    assert.ok(edit.kept((await loadAuthoredGame(projectId))!.authoringState!));

    // B's session still holds the authoring content both tabs booted on.
    await assert.rejects(b.controller.persistSessionState(), staleSave);
    await b.controller.updateAiConfig({ ...STUB, model: "another-stub" });
    assert.equal(b.ui.powerUp.error, "", "a settings change writes no authoring content");
    b.ui.powerUp.mode = "ask";
    await b.controller.openPowerUp(STUB);
    await b.controller.submitPowerUp("What is this room?");
    assert.equal(b.ui.powerUp.error, "", "an Ask writes only its conversation");

    const stored = (await loadAuthoredGame(projectId))!;
    assert.ok(edit.kept(stored.authoringState!), `A's ${kind} survives B's saves`);
    assert.equal(stored.model, "another-stub", "B's settings were saved");
    assert.deepEqual(
      (stored.authoringState!["chat"] as { role: string }[]).map(({ role }) => role),
      ["user", "assistant"],
      "B's Ask was saved beside A's edit",
    );
    assert.equal(told, 0);

    // A keeps editing on its own base.
    const again = await a.controller.commitPictureEdit({
      pictureNumber: 1,
      bytes: PICTURE,
      source: sky("Night sky"),
      baseRevision: revision,
    });
    assert.equal(again.status, "committed");
  });
}

test("a tab that hears another tab's authoring edit is stale for authoring at once", async (t) => {
  const { projectId, files, revision } = await storeProject(t, "two-tab-heard");
  const a = await openTab(projectId, files);
  const b = await openTab(projectId, files);
  // B's own channel object: BroadcastChannel delivers A's notices to it.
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

  await EDITS.label.keep(a, revision);
  await a.controller.persistSessionState();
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
  await assert.rejects(b.controller.persistSessionState(), staleSave);
  assert.ok(EDITS.label.kept((await loadAuthoredGame(projectId))!.authoringState!));
});

test("a Studio draft keeps against the authoring it opened on, even after a session hydrates newer", async (t) => {
  const { projectId, files, revision } = await storeProject(t, "two-tab-draft");
  // B opens PICTURE editor on the sky with no session live: the booted record's text.
  const b = await openTab(projectId, files, false);
  const opened = { revision: b.game.revision, authoring: openDraft(b.game) };
  // A renames the sky; then B's first AI request hydrates a session from storage.
  const a = await openTab(projectId, files);
  await EDITS.label.keep(a, revision);
  await b.controller.openPowerUp(STUB);
  b.controller.closePowerUp();

  // B's draft, made on the old text, locks the sky: commit must not drop A's label.
  await assert.rejects(
    b.controller.commitPictureEdit({
      pictureNumber: 1,
      bytes: PICTURE,
      source: sky("Sky", true),
      baseRevision: opened.revision,
      baseAuthoring: opened.authoring,
    }),
    (error) =>
      error instanceof ResourceCommitError && error.code === "stale" && error.behindStorage,
  );
  assert.ok(EDITS.label.kept((await loadAuthoredGame(projectId))!.authoringState!));
});

test("a Studio draft's own Keeps move its base on, and a write elsewhere in the tab asks it to reopen", async (t) => {
  const { projectId, files, revision } = await storeProject(t, "draft-own-keeps");
  const tab = await openTab(projectId, files);
  let base = openDraft(tab.game);
  for (const label of ["Evening sky", "Night sky"]) {
    const kept = await tab.controller.commitPictureEdit({
      pictureNumber: 1,
      bytes: PICTURE,
      source: sky(label),
      baseRevision: revision,
      baseAuthoring: base,
    });
    assert.equal(kept.status, "committed");
    base = kept.authoring;
  }
  // The tab's own plan save moves its authoring past the draft: reopen on the running game.
  assert.equal(await tab.controller.persistSessionState(), true);
  const plan = tab.controller.getSession()!.state.authoring;
  plan.world.facts["weather"] = "rain";
  assert.equal(await tab.controller.persistSessionState(), true);
  await assert.rejects(
    tab.controller.commitPictureEdit({
      pictureNumber: 1,
      bytes: PICTURE,
      source: sky("Dawn sky"),
      baseRevision: revision,
      baseAuthoring: base,
    }),
    (error) =>
      error instanceof ResourceCommitError && error.code === "stale" && !error.behindStorage,
  );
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

test("concurrent conversation saves on the same revision never overwrite another tab's saved turn", async (t) => {
  const { projectId, files } = await storeProject(t, "concurrent-conversation-turn");
  const a = await openTab(projectId, files);
  const b = await openTab(projectId, files);
  const c = await openTab(projectId, files);

  a.ui.powerUp.mode = "ask";
  b.ui.powerUp.mode = "ask";
  c.ui.powerUp.mode = "ask";

  b.controller.getSession()!.getTranscript = () => [
    { role: "user", content: "Question from tab B" },
    { role: "assistant", content: "Answer for tab B" },
  ];
  a.controller.getSession()!.getTranscript = () => [
    { role: "user", content: "Question from tab A" },
    { role: "assistant", content: "Answer for tab A" },
  ];
  c.controller.getSession()!.getTranscript = () => [
    { role: "user", content: "Question from tab C" },
    { role: "assistant", content: "Answer for tab C" },
  ];

  // Tab B and Tab A both hydrated at generation 1 with the same provider and model,
  // and finish their Ask turns together so the second writer hits a generation 1 vs 2
  // conflict and enters writeOverSaved's retry path.
  await Promise.all([
    b.controller.submitPowerUp("Question from tab B"),
    a.controller.submitPowerUp("Question from tab A"),
  ]);

  const participants = [
    { tab: b, question: "Question from tab B" },
    { tab: a, question: "Question from tab A" },
  ];
  const winners = participants.filter((p) => p.tab.ui.powerUp.error === "");
  const losers = participants.filter((p) => p.tab.ui.powerUp.error !== "");
  assert.equal(winners.length, 1, "exactly one racing tab commits cleanly");
  assert.equal(losers.length, 1, "the other racing tab refuses to overwrite it");
  const winner = winners[0]!;
  const loser = losers[0]!;
  assert.equal(loser.tab.ui.powerUp.error, STALE_SAVE_MESSAGE);
  assert.equal(loser.tab.ui.powerUp.offerReload, true);
  assert.match(loser.tab.ui.powerUp.chatSaveError ?? "", /Retry save/);

  const afterRace = (await loadAuthoredGame(projectId))!;
  const chatAfterRace = (afterRace.authoringState?.["chat"] ?? []) as {
    role: string;
    text: string;
  }[];
  assert.ok(
    chatAfterRace.some((msg) => msg.text === winner.question),
    "the winning tab's saved chat turn must survive the racing tab's retried save",
  );
  assert.ok(
    !chatAfterRace.some((msg) => msg.text === loser.question),
    "the losing tab's conflicting turn must not replace the winning tab's chat",
  );
  assert.ok(
    JSON.stringify(afterRace.transcript ?? []).includes(winner.question),
    "the winning tab's saved transcript must survive the racing tab's retried save",
  );

  // A third tab that also hydrated at generation 1 and saves afterwards must not
  // overwrite Tab B's generation-2 conversation either.
  await c.controller.submitPowerUp("Question from tab C");
  assert.equal(c.ui.powerUp.error, STALE_SAVE_MESSAGE);
  assert.equal(c.ui.powerUp.offerReload, true);
  const afterThird = (await loadAuthoredGame(projectId))!;
  assert.deepEqual(afterThird.transcript, afterRace.transcript);
  assert.deepEqual(afterThird.authoringState?.["chat"], afterRace.authoringState?.["chat"]);
});

test("a resource label commit in tab A never erases tab B's saved conversation, and a fresh project detects B's first turn", async (t) => {
  const { projectId, files, revision } = await storeProject(t, "resource-commit-preserves-chat");
  const a = await openTab(projectId, files);
  const b = await openTab(projectId, files);

  b.ui.powerUp.mode = "ask";
  b.controller.getSession()!.getTranscript = () => [
    { role: "user", content: "Saved question from tab B" },
    { role: "assistant", content: "Saved answer for tab B" },
  ];
  await b.controller.submitPowerUp("Saved question from tab B");
  assert.equal(b.ui.powerUp.error, "");

  // Tab A has its agent session open with empty local chat, then commits a picture label edit.
  const kept = await EDITS.label.keep(a, revision);
  assert.equal(kept.status, "committed");

  const storedAfterLabel = (await loadAuthoredGame(projectId))!;
  assert.ok(
    JSON.stringify(storedAfterLabel.transcript ?? []).includes("Saved question from tab B"),
    "Tab A's picture label commit must preserve Tab B's stored transcript",
  );
  const chatAfterLabel = (storedAfterLabel.authoringState?.["chat"] ?? []) as {
    role: string;
    text: string;
  }[];
  assert.ok(
    chatAfterLabel.some((msg) => msg.text === "Saved question from tab B"),
    "Tab A's picture label commit must preserve Tab B's stored chat",
  );

  // Freshly created project: Tab A has authoredGame with empty conversation, never hydrated yet.
  // If Tab B saves a conversation first, Tab A's first conversation save must refuse instead of overwriting B.
  const freshTab: BootedGame = {
    installed: false,
    projectId,
    title: "Fresh project",
    revision,
    files,
    words: [],
    authoredGame: {
      projectId,
      authoredAt: new Date().toISOString(),
      title: "Fresh project",
      files,
      words: [],
      transcript: [],
      authoringState: {},
    },
    historyLifetime: a.game.historyLifetime ?? null,
  };
  assert.equal(
    hydrateConversation(freshTab, storedAfterLabel),
    false,
    "a freshly created tab must detect that storage moved past its initial empty conversation",
  );
});

test("a source-only edit on an installed edition preserves conversations saved before and during the edit", async () => {
  const files = projectFiles();
  const revision = await gameRevision(files);
  const alias = `installed-conv-${crypto.randomUUID()}`;
  const makeInstalledTab = async (onExportFiles?: () => Promise<void>) => {
    const game: BootedGame = {
      installed: true,
      folder: alias,
      alias,
      title: "Installed Edition",
      revision,
      files,
      words: [],
    };
    bindProgressTarget(game);
    const ui = {
      phase: "running" as const,
      powerUp: powerUp(),
      agentTask: null,
      agentLog: [],
      profile: "2.936",
      worldTick: 0,
      planDurableRev: "",
    };
    const worker = { postMessage() {} } as unknown as Worker;
    const controller = useAuthoringController({
      state: ui,
      getWorker: () => worker,
      query: async <T>(type: string) => {
        if (type === "exportFiles") {
          await onExportFiles?.();
          return files as T;
        }
        return (type === "state" ? { room: 1, profile: "2.936" } : null) as T;
      },
      awaitPatched: ackPatch,
      logAgent: () => {},
      readFrames: async () => [],
      pauseEngine: () => {},
      resumeEngine: () => {},
      getBootedGame: () => game,
      setBootedGame: () => {},
      flushAutosave: async () => true,
      getAutosaveWrite: async () => true,
      clearAutosave: () => {},
    });
    await controller.openPowerUp(STUB);
    controller.closePowerUp();
    return { game, ui, controller };
  };

  let midEditSaved = false;
  const a = await makeInstalledTab(async () => {
    if (midEditSaved) return;
    midEditSaved = true;
    const locator = a.game.progressTarget!.locator;
    await saveGameConversationUpdate(locator, {
      provider: "stub",
      model: "offline-stub",
      transcript: [
        { role: "user", content: "Before edit from tab B" },
        { role: "user", content: "During edit from tab B" },
      ],
      sessionId: "sess-b-2",
      chat: [
        { role: "user", text: "Before edit from tab B" },
        { role: "user", text: "During edit from tab B" },
      ],
      chats: {
        format: "monotio.agi.chats",
        version: 1,
        active: "chat-b",
        chats: [
          {
            id: "chat-b",
            title: "Tab B chat",
            provider: "stub",
            model: "offline-stub",
            transcript: [
              { role: "user", content: "Before edit from tab B" },
              { role: "user", content: "During edit from tab B" },
            ],
            messages: [
              { id: "m-1", role: "user", text: "Before edit from tab B" },
              { id: "m-2", role: "user", text: "During edit from tab B" },
            ],
          },
        ],
      },
    });
  });

  // Tab B saves a conversation turn before Tab A starts its source-only label edit.
  const locator = a.game.progressTarget!.locator;
  await saveGameConversationUpdate(locator, {
    provider: "stub",
    model: "offline-stub",
    transcript: [{ role: "user", content: "Before edit from tab B" }],
    sessionId: "sess-b-1",
    chat: [{ role: "user", text: "Before edit from tab B" }],
    chats: {
      format: "monotio.agi.chats",
      version: 1,
      active: "chat-b",
      chats: [
        {
          id: "chat-b",
          title: "Tab B chat",
          provider: "stub",
          model: "offline-stub",
          transcript: [{ role: "user", content: "Before edit from tab B" }],
          messages: [{ id: "m-1", role: "user", text: "Before edit from tab B" }],
        },
      ],
    },
  });

  const kept = await a.controller.commitPictureEdit({
    pictureNumber: 1,
    bytes: PICTURE,
    source: sky("Dawn sky"),
    baseRevision: revision,
    baseAuthoring: openDraft(a.game),
  });
  assert.equal(kept.status, "committed");

  const stored = await loadGameConversation(locator);
  assert.ok(stored, "installed edition conversation record must exist");
  assert.ok(
    JSON.stringify(stored.transcript ?? []).includes("During edit from tab B"),
    "mid-edit conversation turn must survive source-only label commit",
  );
  assert.equal(stored.chats?.chats.length, 1, "saved chats must survive source-only label commit");
  const chat = (stored.authoringState?.["chat"] ?? []) as { text: string }[];
  assert.ok(
    chat.some((msg) => msg.text === "During edit from tab B"),
    "authoringState.chat must survive source-only label commit",
  );
  assert.ok(
    JSON.stringify(stored.authoringState ?? {}).includes("Dawn sky"),
    "Tab A's source-only label edit must also land",
  );
});
