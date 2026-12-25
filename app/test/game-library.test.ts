import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { testProjectId } from "./identity.ts";
import { requireResourceRevision } from "../../src/gameIdentity.ts";
import { decodeSave } from "../../src/runtime/persistence.ts";
import { isLegacyAuthoredProject } from "../../src/authoring/projectConventions.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { openContainer } from "../../src/container/container.ts";
import { previewGame } from "../src/library/gamePreview.ts";
import { installPreviewWorkerFixture } from "./previewWorkerFixture.ts";
import { unstampedArchive } from "./unstampedArchive.ts";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { Engine } from "../../src/runtime/engine.ts";
import { readGameFiles, readGameZip } from "../src/archive/gameZip.ts";
import {
  gameRevision,
  isPlayableFileName,
  normalizeLibraryMetadata,
  readPublicMetadata,
} from "../src/project/gameMetadata.ts";
import { addLibraryGame, copyLibraryGame } from "../src/library/gameLibrary.ts";
import { bindSavedProgressTarget } from "../src/project/progressBinding.ts";
import { prepareLocalProject } from "../src/project/localProject.ts";
import { isOwnGame } from "../src/home/ownGame.ts";
import {
  readProjectWorkspace,
  writeProjectWorkspace,
} from "../../src/authoring/projectWorkspace.ts";
import {
  clearCachedGame,
  getCachedGameMeta,
  loadAuthoredGame,
  setStoredRoomGeneration,
  updateAuthoredGameFiles,
} from "../src/project/gameStorage.ts";
import { inspectGame } from "../src/library/gameInspection.ts";
import {
  stageCharacterView,
  stagedRefusal,
  type DecodedImage,
} from "../src/references/referenceArt.ts";
import { buildProjectZip, buildPublicGameZip } from "../src/archive/projectArchive.ts";
import {
  readGameProgress,
  type AutosaveRecord,
  type GameProgress,
  type ImportStorageReport,
} from "../src/saves/gameProgress.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import type { CachedGameData } from "../src/project/gameTypes.ts";

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const records = installIndexedDbFixture();

function game(
  source = 'display(5, 2, "Hello apprentice"); accept.input(); return;',
): Record<string, Uint8Array> {
  const c = createContainer();
  c.putResource("logic", 0, assembleLogic(source, { dictionary: new Map() }).payload);
  return { ...Object.fromEntries(c.files), "WORDS.TOK": buildWordsTok([]) };
}

function installLocalStorage(t: { after(callback: () => void): void }): void {
  const values = new Map<string, string>();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem(key: string): string | null {
        return values.get(key) ?? null;
      },
      setItem(key: string, value: string): void {
        values.set(key, value);
        Object.defineProperty(this, key, {
          configurable: true,
          enumerable: true,
          writable: true,
          value,
        });
      },
      removeItem(key: string): void {
        values.delete(key);
        Reflect.deleteProperty(this, key);
      },
    },
  });
}

const opening = {
  preview: "data:image/png;base64,iVBORw0KGgo=",
  status: "ready" as const,
  message: "Opening checked.",
  profile: "2.936",
};

test("folder and ZIP resource identity is independent of path, case and entry order", async () => {
  const files = game();
  const folder = readGameFiles(
    new Map(Object.entries(files).map(([n, b]) => [`My Game/${n.toLowerCase()}`, b])),
  );
  assert.deepEqual(folder.files, files);
  assert.equal(
    await gameRevision(folder.files),
    await gameRevision(Object.fromEntries(Object.entries(files).reverse())),
  );
  assert.equal(
    await gameRevision(folder.files),
    await gameRevision(
      Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name.toLowerCase(), bytes])),
    ),
  );
  const changed = game('display(5, 2, "Different game"); return;');
  assert.notEqual(await gameRevision(changed), await gameRevision(files));

  // Authoring records never move the revision: tests, notes, and the map are
  // not part of the canonical playable file set.
  const base = await gameRevision(files);
  for (const extra of ["TESTS.JSON", "NOTES.TXT", "MAP.JSON"]) {
    assert.equal(await gameRevision({ ...files, [extra]: new Uint8Array([1, 2, 3]) }), base);
  }

  // Archive timestamps are irrelevant: the same zip with different mod-time
  // fields reads back to the same revision.
  const zip = buildPublicGameZip({ title: "T", roomGeneration: false, files });
  const stamped = zip.slice();
  const view = new DataView(stamped.buffer, stamped.byteOffset, stamped.byteLength);
  for (let i = 0; i + 4 <= stamped.length; i++) {
    const sig = view.getUint32(i, true);
    if (sig === 0x04034b50) {
      view.setUint16(i + 10, 0xbeef, true); // local header mod time
      view.setUint16(i + 12, 0x7c21, true); // local header mod date
    } else if (sig === 0x02014b50) {
      view.setUint16(i + 12, 0xbeef, true); // central header mod time
      view.setUint16(i + 14, 0x7c21, true); // central header mod date
    }
  }
  assert.notDeepEqual([...stamped], [...zip]);
  assert.equal(
    await gameRevision((await readGameZip(stamped)).files),
    await gameRevision((await readGameZip(zip)).files),
  );
  assert.throws(
    () => readGameFiles(new Map([...Object.entries(files), ["other/LOGDIR", files["LOGDIR"]!]])),
    /one AGI game/,
  );
  assert.throws(
    () => readGameFiles(new Map([...Object.entries(files), ["logdir", files["LOGDIR"]!]])),
    /Duplicate/,
  );
});

test("opening inspection captures real text and rejects missing boot resources and runaway logic", async () => {
  const opened = readGameFiles(new Map(Object.entries(game())));
  const result = await inspectGame(opened);
  assert.equal(result.status, "ready");
  assert.ok(result.rows.join(" ").includes("Hello apprentice"));
  assert.equal(result.rgba.length, 320 * 200 * 4);
  await assert.rejects(
    () => inspectGame(readGameFiles(new Map(Object.entries(game("call(99); return;"))))),
    /logic.*99/i,
  );
  await assert.rejects(
    () => inspectGame(readGameFiles(new Map(Object.entries(game("loop: goto loop;"))))),
    /budget/i,
  );
});

test("public metadata is versioned, bounded and cannot carry private history or local validation", () => {
  assert.deepEqual(readPublicMetadata({ format: "monotio.agi", version: 1, title: "Game" }), {
    title: "Game",
    roomGeneration: false,
    workInProgress: false,
    metadata: {},
  });
  assert.throws(
    () => readPublicMetadata({ format: "monotio.agi", version: 99, title: "Future" }),
    /version/i,
  );
  for (const blank of ["", "   ", "\n\t"]) {
    assert.equal(
      readPublicMetadata({ format: "monotio.agi", version: 1, title: blank }).title,
      undefined,
      `A blank title ${JSON.stringify(blank)} falls back to the importer's name.`,
    );
  }
  assert.equal(
    readPublicMetadata({ format: "monotio.agi", version: 1, title: "  Padded  " }).title,
    "Padded",
  );
  assert.equal(
    readPublicMetadata({ format: "monotio.agi", version: 1, title: "x".repeat(200) }).title,
    "x".repeat(160),
  );
  const metadata = readPublicMetadata({
    format: "monotio.agi",
    version: 1,
    title: "Game",
    metadata: {
      description: "A room",
      author: "Author",
      license: "MIT",
      transcript: ["private"],
      preview: "https://tracker.example/image",
      validation: { status: "ready" },
    },
  });
  assert.deepEqual(metadata.metadata, { description: "A room", author: "Author", license: "MIT" });
  assert.equal(
    normalizeLibraryMetadata(
      { version: 1, source: "toString" },
      { revision: requireResourceRevision("1".repeat(64)), source: "zip" },
    ).source,
    "zip",
  );
});

test("malformed public metadata reports a useful import error", () => {
  assert.throws(
    () =>
      readGameFiles(
        new Map([...Object.entries(game()), ["GAME.JSON", new TextEncoder().encode("{")]]),
      ),
    /GAME\.JSON contains invalid JSON\. Obtain a fresh copy of the game or correct its metadata\./,
  );
});

test("ZIP and folder imports deduplicate the same resources and normalize room generation", async (t) => {
  installLocalStorage(t);
  const files = game();
  const zipGame = await readGameZip(buildPublicGameZip({ title: "ZIP title", files }));
  const folderGame = readGameFiles(
    new Map(
      Object.entries(zipGame.files).map(([name, bytes]) => [`Folder/${name.toLowerCase()}`, bytes]),
    ),
  );
  const zipProjectId = await addLibraryGame(zipGame, "ZIP title", "zip", opening);
  const folderProjectId = await addLibraryGame(folderGame, "Folder title", "folder", opening);
  assert.equal(folderProjectId, zipProjectId);
  assert.equal(
    await addLibraryGame({ files: zipGame.files, words: zipGame.words }, "No flag", "zip", opening),
    zipProjectId,
  );
  assert.equal((await loadAuthoredGame(zipProjectId))?.title, "ZIP title");
});

test("AI rooms are off after every import, whatever the file says", async (t) => {
  installLocalStorage(t);
  const files = game();
  const publicProjectId = await addLibraryGame(
    { files, words: [], roomGeneration: true },
    "Public claim",
    "zip",
    opening,
  );
  assert.equal((await loadAuthoredGame(publicProjectId))?.roomGeneration, false);
  const projectProjectId = await addLibraryGame(
    {
      files,
      words: [],
      roomGeneration: true,
      project: { provider: "stub", model: "one", transcript: [{ role: "user", content: "one" }] },
    },
    "Own project",
    "zip",
    opening,
  );
  const project = await loadAuthoredGame(projectProjectId);
  assert.equal(project?.roomGeneration, false);
  assert.equal(project?.library?.workInProgress, true, "the copy is still marked unfinished");
  const catalogProjectId = await addLibraryGame(
    { files, words: [], roomGeneration: true },
    "Hosted",
    "catalog",
    opening,
    { id: "hosted", version: "1.0.0" },
  );
  assert.equal((await loadAuthoredGame(catalogProjectId))?.roomGeneration, false);
});

test("a person's AI rooms choice stays with that game, and a new import starts off", async (t) => {
  installLocalStorage(t);
  const files = game();
  const release = { id: "chosen", version: "1.0.0" };
  const reopen = () =>
    addLibraryGame({ files, words: [] }, "Hosted", "catalog", opening, { ...release });
  const hosted = await reopen();
  await setStoredRoomGeneration(hosted, true);
  assert.equal(await reopen(), hosted, "opening the same release again returns to the same game");
  assert.equal((await loadAuthoredGame(hosted))?.roomGeneration, true);

  const imported = await addLibraryGame({ files, words: [] }, "Imported", "zip", opening);
  assert.notEqual(imported, hosted);
  assert.equal((await loadAuthoredGame(imported))?.roomGeneration, false);
  await setStoredRoomGeneration(imported, true);
  const again = await addLibraryGame({ files, words: [] }, "Imported", "zip", opening);
  assert.equal((await loadAuthoredGame(again))?.roomGeneration, false);
  assert.equal((await loadAuthoredGame(imported))?.roomGeneration, true);
});

test("project imports with identical resources retain separate private histories", async (t) => {
  installLocalStorage(t);
  const files = game();
  const first = await addLibraryGame(
    {
      files,
      words: [],
      project: { provider: "stub", model: "one", transcript: [{ role: "user", content: "one" }] },
    },
    "First project",
    "zip",
    opening,
  );
  const second = await addLibraryGame(
    {
      files,
      words: [],
      project: { provider: "stub", model: "two", transcript: [{ role: "user", content: "two" }] },
    },
    "Second project",
    "zip",
    opening,
  );
  assert.notEqual(second, first);
  assert.equal((await loadAuthoredGame(first))?.model, "one");
  assert.equal((await loadAuthoredGame(second))?.model, "two");
});

test("a Project file with source for every LOGIC is the person's own game; an added game's is not", async (t) => {
  installLocalStorage(t);
  const reopen = async (data: CachedGameData) => {
    const file = await readGameZip(await buildProjectZip(data));
    return getCachedGameMeta(await addLibraryGame(file, data.title, "zip", opening))!;
  };
  const made = prepareLocalProject({ title: "Made here", kind: "starter" });
  const own = { ...made.data(), projectId: made.projectId, authoredAt: "2026-09-23" };
  // The playable game somebody shares holds no source.
  const shared = await readGameZip(buildPublicGameZip(own));
  const sharedId = await addLibraryGame(shared, "Shared", "zip", opening);
  assert.equal(isOwnGame(getCachedGameMeta(sharedId)!), false);
  assert.equal(isOwnGame(await reopen(own)), true);
  // A game the AI made and nobody opened in Create keeps its source in the older place.
  assert.equal(isOwnGame(await reopen({ ...own, workspace: undefined })), true);

  // Somebody's game added as a ZIP: no source at all, then one LOGIC edited in Create.
  const added: CachedGameData = {
    projectId: testProjectId("added"),
    title: "Added",
    authoredAt: "2026-09-23",
    imported: true,
    files: own.files,
    words: own.words,
  };
  assert.equal(isOwnGame(await reopen(added)), false);
  const documents = readProjectWorkspace(own.workspace!);
  const native = openContainer(new Map(Object.entries(own.files))).getResource("logic", 1)!;
  assert.equal(
    isOwnGame(
      await reopen({
        ...added,
        workspace: writeProjectWorkspace({ ...documents, "logic:1": native }),
      }),
    ),
    false,
  );
});

/** A decoded upload without DOM — the smallest sheet stageCharacterView accepts. */
function decodedSheet(): DecodedImage {
  const width = 64;
  const height = 12;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const cell = Math.floor(x / 16);
      const lx = x - cell * 16;
      const figure = lx >= 5 && lx < 11 && y >= 2;
      rgba.set(figure ? [0xff, 0, 0, 0xff] : [0xff, 0, 0xff, 0xff], (y * width + x) * 4);
    }
  }
  return { width, height, rgba, mime: "image/png", bytes: Uint8Array.of(1, 2, 3) };
}

test("import and copy rebind a verified staged reference; a stale one keeps its refusal", async (t) => {
  installLocalStorage(t);
  const files = game();
  const revision = await gameRevision(files);
  // Attached to a different project, at this revision — the candidate is
  // verified-current wherever these exact bytes land.
  const staged = stageCharacterView(
    "ref-move",
    0,
    "the hero",
    { project: testProjectId("elsewhere"), revision },
    [{ decoded: decodedSheet(), facing: "right" }],
    { poses: 4 },
  );
  const stale = stageCharacterView(
    "ref-stale",
    0,
    "an old draft",
    { project: testProjectId("elsewhere"), revision: requireResourceRevision("0".repeat(64)) },
    [{ decoded: decodedSheet(), facing: "right" }],
    { poses: 4 },
  );
  const importedId = await addLibraryGame(
    {
      files,
      words: [],
      project: {
        provider: "stub",
        model: "stub",
        transcript: [],
        references: [staged, stale],
      },
    },
    "Imported",
    "zip",
    opening,
  );
  const imported = (await loadAuthoredGame(importedId))!;
  const [rebound, stillStale] = imported.references!;
  // The import's fresh project id adopts the verified candidate — the commit can
  // proceed — while the stale draft stays refused.
  assert.equal(
    stagedRefusal(rebound!, { project: importedId, revision: imported.library!.revision }),
    null,
  );
  assert.equal(rebound!.origin?.project, testProjectId("elsewhere"));
  assert.notEqual(stagedRefusal(stillStale!, { project: importedId, revision }), null);

  // The same contract on copy: the remix's new identity takes the verified
  // candidate.
  const copyId = await copyLibraryGame(importedId);
  const copy = (await loadAuthoredGame(copyId))!;
  assert.equal(
    stagedRefusal(copy.references![0]!, {
      project: copyId,
      revision: copy.library!.revision,
    }),
    null,
  );
  assert.notEqual(
    stagedRefusal(copy.references![1]!, { project: copyId, revision: copy.library!.revision }),
    null,
  );
});

test("exports preserve stored resources and private backups retain current and stale staging through imports and copies", async (t) => {
  installLocalStorage(t);
  // Stored bytes ship as they are, slack after the last record included: an
  // untouched original exports as the same bytes and the same revision.
  const exported = (await readGameZip(buildPublicGameZip({ files: game(), title: "Port" }))).files;
  const slack = { ...exported, "VOL.0": Uint8Array.of(...exported["VOL.0"]!, 1, 2, 3, 4) };
  assert.deepEqual(
    (await readGameZip(buildPublicGameZip({ files: slack, title: "Port" }))).files,
    slack,
  );
  // Public Game export supplies a missing OBJECT; private Project preserves its base.
  const { OBJECT: _object, ...files } = exported;
  const originalIdentity = {
    project: testProjectId("objectless"),
    revision: await gameRevision(files),
  };
  // This old attachment already equals the exported revision. Export must
  // preserve its refusal rather than accidentally reviving it on import.
  const staleIdentity = { ...originalIdentity, revision: await gameRevision(exported) };
  assert.notEqual(originalIdentity.revision, staleIdentity.revision);
  const fresh = stageCharacterView(
    "fresh",
    0,
    "hero",
    originalIdentity,
    [{ decoded: decodedSheet(), facing: "right" }],
    { poses: 4 },
  );
  const stale = stageCharacterView(
    "stale",
    0,
    "old hero",
    staleIdentity,
    [{ decoded: decodedSheet(), facing: "right" }],
    { poses: 4 },
  );
  let project: CachedGameData = {
    projectId: originalIdentity.project,
    title: "Port",
    provider: "stub",
    model: "offline-stub",
    authoredAt: "2026-09-16",
    files,
    words: [] as [string, number][],
    transcript: [],
    references: [fresh, stale],
  };
  for (let round = 0; round < 2; round++) {
    const opened = await readGameZip(await buildProjectZip(project));
    assert.deepEqual(opened.files, files, "private backup preserves the exact resource base");
    const importedId = await addLibraryGame(opened, "Port", "zip", opening);
    const imported = (await loadAuthoredGame(importedId))!;
    for (const candidate of [
      imported,
      (await loadAuthoredGame(await copyLibraryGame(importedId)))!,
    ]) {
      const identity = {
        project: candidate.projectId,
        revision: await gameRevision(candidate.files),
      };
      assert.equal(stagedRefusal(candidate.references![0]!, identity), null);
      assert.deepEqual(candidate.references![0]!.origin, originalIdentity);
      assert.deepEqual(candidate.references![0]!.staged, fresh.staged);
      assert.match(
        stagedRefusal(candidate.references![1]!, identity)!,
        /changed since this reference/,
      );
      assert.deepEqual(candidate.references![1]!.attachedAt, staleIdentity);
    }
    project = imported;
  }
  assert.deepEqual(fresh.attachedAt, originalIdentity, "export does not mutate live staging");
  assert.equal(fresh.origin, undefined);
});

test("a remix copy gets independent identity and bytes while preserving its original", async (t) => {
  installLocalStorage(t);
  const originalProjectId = await addLibraryGame(
    { files: game(), words: [] },
    "Garden",
    "zip",
    opening,
  );
  const before = (await loadAuthoredGame(originalProjectId))!;
  const copyProjectId = await copyLibraryGame(originalProjectId);
  const copy = (await loadAuthoredGame(copyProjectId))!;
  assert.notEqual(copy.projectId, before.projectId);
  assert.deepEqual(copy.library?.parent, {
    project: before.projectId,
    revision: before.library?.revision,
  });
  assert.equal(
    await updateAuthoredGameFiles(copyProjectId, {
      ...copy.files,
      "VOL.0": Uint8Array.of(...copy.files["VOL.0"]!, 1),
    }),
    true,
  );
  assert.deepEqual((await loadAuthoredGame(originalProjectId))!, before);
});

test("an imported remix keeps its own identity and parent, never folding into the catalog card", async (t) => {
  installLocalStorage(t);
  // The exported file set (with the OBJECT file an export supplies), so the
  // remix's downloads carry exactly its parent's bytes.
  const { files } = await readGameZip(
    buildPublicGameZip({ files: game('display(5, 2, "Remixable"); return;'), title: "Parent" }),
  );
  const release = { id: "remix-parent", version: "1" };
  const catalogId = await addLibraryGame(
    { files, words: [] },
    "Parent",
    "catalog",
    opening,
    release,
  );
  const catalogCard = (await loadAuthoredGame(catalogId))!;
  const remix = (await loadAuthoredGame(await copyLibraryGame(catalogId)))!;
  const parent = { project: catalogId, revision: catalogCard.library!.revision };
  // Unchanged bytes: the remix shares its parent's revision exactly.
  assert.equal(remix.library?.revision, catalogCard.library?.revision);
  const downloads = [buildPublicGameZip(remix), await buildProjectZip(remix)];
  // Another browser: the remix is not stored there, its catalog parent is.
  await clearCachedGame(remix.projectId);

  const imported: string[] = [];
  for (const zip of downloads) {
    const id = await addLibraryGame(await readGameZip(zip), "Remix", "zip", opening);
    assert.notEqual(id, catalogId);
    assert.match(id, /^remix-/);
    const stored = (await loadAuthoredGame(id))!;
    assert.equal(stored.title, "Parent Remix");
    assert.equal(stored.library?.source, "remix");
    assert.deepEqual(stored.library?.parent, parent);
    imported.push(id);
  }
  assert.notEqual(imported[1], imported[0], "a project archive keeps its own history");
  assert.deepEqual(await loadAuthoredGame(catalogId), catalogCard);
  // The same Game download again lands on a stored copy of the remix (either
  // import holds its bytes and parent); the parent's own bytes imported
  // plainly are not the remix.
  const again = await addLibraryGame(
    await readGameZip(buildPublicGameZip(remix)),
    "Remix",
    "zip",
    opening,
  );
  assert.ok(imported.includes(again));
  const plain = await addLibraryGame(
    await readGameZip(buildPublicGameZip({ files, title: "Parent" })),
    "Parent",
    "zip",
    opening,
  );
  assert.ok(!imported.includes(plain));
  assert.equal((await loadAuthoredGame(plain))?.library?.parent, undefined);
});

test("catalog resources cannot be overwritten in place", async (t) => {
  installLocalStorage(t);
  const errors: string[] = [];
  const originalError = console.error;
  t.after(() => {
    console.error = originalError;
  });
  console.error = (...values: unknown[]) => errors.push(values.map(String).join(" "));
  const projectId = await addLibraryGame(
    { files: game(), words: [] },
    "Catalog game",
    "catalog",
    opening,
    { id: "garden", version: "1" },
  );
  const before = (await loadAuthoredGame(projectId))!;
  assert.equal(
    await updateAuthoredGameFiles(projectId, {
      ...before.files,
      "VOL.0": Uint8Array.of(...before.files["VOL.0"]!, 1),
    }),
    false,
  );
  assert.deepEqual(await loadAuthoredGame(projectId), before);
  assert.match(errors.join("\n"), /Catalog resources are immutable/);
});

test("catalog identity remains stable across separately stored releases", async (t) => {
  installLocalStorage(t);
  const first = await addLibraryGame(
    { files: game(), words: [] },
    "Catalog game",
    "catalog",
    opening,
    { id: "garden", version: "1" },
  );
  const second = await addLibraryGame(
    { files: game('display(5, 2, "New release"); return;'), words: [] },
    "Catalog game",
    "catalog",
    opening,
    { id: "garden", version: "2" },
  );
  assert.notEqual(second, first);
  assert.equal(
    (await loadAuthoredGame(second))?.library?.catalog?.id,
    (await loadAuthoredGame(first))?.library?.catalog?.id,
  );
  assert.equal((await loadAuthoredGame(first))?.library?.catalog?.version, "1");
  assert.equal((await loadAuthoredGame(second))?.library?.catalog?.version, "2");
});

test("trusted catalog projects deduplicate while imported project archives remain separate", async (t) => {
  installLocalStorage(t);
  const catalogGame = {
    files: game(),
    words: [] as [string, number][],
    project: {
      provider: "stub",
      model: "tutorial",
      transcript: [] as unknown[],
      authoringState: { sources: { logics: [[0, 'display(5, 2, "Hello apprentice"); return;']] } },
    },
  };
  const first = await addLibraryGame(catalogGame, "Tutorial", "catalog", opening, {
    id: "tutorial",
    version: "1",
  });
  const repeated = await addLibraryGame(catalogGame, "Tutorial", "catalog", opening, {
    id: "tutorial",
    version: "1",
  });
  assert.equal(repeated, first);
});

test("import stores saves and autosave without a progress observer", async (t) => {
  installLocalStorage(t);
  const container = createContainer();
  container.putResource("picture", 0, Uint8Array.of(0xff));
  container.putResource(
    "logic",
    0,
    assembleLogic("load.pic(v0); draw.pic(v0); show.pic(); return;", { dictionary: new Map() })
      .payload,
  );
  const engine = new Engine(container, {
    print() {},
    displayAt() {},
    statusLine() {},
    takeInputLine: () => null,
    takeKeys: () => [],
  });
  engine.tick();
  const image = engine.autosaveImage();
  assert.ok(image);
  const slot = engine.serialize();
  const files = Object.fromEntries(container.files);
  const progress: GameProgress = {
    saves: { "3": slot },
    autosave: {
      format: "monotio.agi.autosave",
      version: 1,
      image: toBase64(image),
      cycle: 1,
      room: 0,
      savedAt: 1757000000000,
      game: {
        installed: false,
        identity: {
          project: testProjectId("source"),
          revision: requireResourceRevision("ab".repeat(32)),
        },
      },
    },
  };
  const projectId = await addLibraryGame(
    { files, words: [], progress },
    "No observer",
    "zip",
    opening,
  );
  const target = await bindSavedProgressTarget(projectId);
  assert.ok(target);
  const stored = readGameProgress(localStorage, target);
  assert.deepEqual(stored.saves["3"], slot);
  assert.equal(stored.autosave?.image, progress.autosave?.image);
  assert.equal(stored.autosave?.game.identity.project, projectId);
  assert.equal(stored.autosave?.game.identity.revision, await gameRevision(files));
  // The released bare-id spelling stays empty: imported progress lives
  // under the published body's bound locator only.
  const bare = readGameProgress(localStorage, projectId);
  assert.deepEqual(bare.saves, {});
  assert.equal(bare.autosave, null);
});

test("an interpreter override travels with both exports and decodes the saves they carry", async (t) => {
  installLocalStorage(t);
  // A synthetic v2 game boots 2.936 by default. The player chose 2.089,
  // whose save has another block-1 layout (0x3db bytes, not 0x5e1), so a
  // slot written under the override is unreadable under detection.
  const container = createContainer();
  container.putResource("picture", 0, Uint8Array.of(0xff));
  container.putResource(
    "logic",
    0,
    assembleLogic("load.pic(v0); draw.pic(v0); show.pic(); return;", { dictionary: new Map() })
      .payload,
  );
  container.putFile("WORDS.TOK", buildWordsTok([]));
  const host = {
    print() {},
    displayAt() {},
    statusLine() {},
    takeInputLine: () => null,
    takeKeys: () => [],
  };
  const engine = new Engine(container, host, undefined, { profile: "2.089" });
  engine.tick();
  const slot = engine.serialize();
  const files = Object.fromEntries(container.files);
  const data: CachedGameData = {
    projectId: testProjectId("override"),
    title: "Override",
    provider: "stub",
    model: "offline-stub",
    authoredAt: "2026-09-23",
    files,
    words: [],
    transcript: [],
    library: {
      version: 1,
      revision: await gameRevision(files),
      source: "zip",
      profile: "2.089",
      validation: { status: "unverified", message: "Opening not checked yet." },
    },
  };
  const progress: GameProgress = { saves: { "1": slot }, autosave: null };
  const publicGame = await readGameZip(buildPublicGameZip(data));
  assert.equal(publicGame.profile, "2.089");
  const project = await readGameZip(await buildProjectZip(data, progress));
  assert.equal(project.profile, "2.089");
  assert.deepEqual(project.progress?.saves["1"], slot);
  const id = await addLibraryGame(project, "Override", "zip", opening);
  assert.equal((await loadAuthoredGame(id))?.library?.profile, "2.089");
  // Detection alone refuses the same slot.
  const automatic = { ...data, library: { ...data.library!, profile: undefined } };
  const plain = await buildProjectZip(automatic, progress);
  assert.equal(new TextDecoder().decode(plain).includes('"profile"'), false);
  await assert.rejects(readGameZip(plain), /SAVES\/SG\.1 is not a save file for this game/);
  // An interpreter this build does not ship is newer data: a Game or Project
  // naming one is refused before anything is staged, saves or not, rather
  // than played under another interpreter that would drop the choice.
  const future = {
    ...data,
    // The export's own OBJECT, so no fallback runs under the unknown id.
    files: { ...files, OBJECT: publicGame.files["OBJECT"]! },
    library: { ...data.library!, profile: "9.999" as never },
  };
  for (const archive of [buildPublicGameZip(future), await buildProjectZip(future, progress)])
    await assert.rejects(
      readGameZip(archive),
      /asks for interpreter 9\.999, which this version of the app does not know\. Update the app/,
    );
});

test("imported checkpoints publish only after acquiring their project lock", async (t) => {
  installLocalStorage(t);
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
    else Reflect.deleteProperty(globalThis, "navigator");
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const acquired = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const names: string[] = [];
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: {
        async request(name: string, callback: () => unknown) {
          names.push(name);
          entered();
          await held;
          return callback();
        },
      },
    },
  });
  const files = { "VOL.0": Uint8Array.of(81, 82, 83, 84) };
  const revision = await gameRevision(files);
  const id = testProjectId(`imported-${revision}`);
  const importing = addLibraryGame(
    {
      files,
      words: [],
      progress: {
        saves: {},
        autosave: {
          format: "monotio.agi.autosave",
          version: 1,
          image: "imported",
          cycle: 4,
          room: 1,
          savedAt: 1,
          game: { installed: false, identity: { project: id, revision } },
        },
      },
    },
    "Locked import",
    "zip",
    opening,
  );
  try {
    await acquired;
    assert.deepEqual(names, [`monotio_agi.checkpoint.${id}`]);
    const target = (await bindSavedProgressTarget(id))!;
    assert.equal(readGameProgress(localStorage, target).autosave, null);
    release();
    await importing;
    assert.equal(readGameProgress(localStorage, target).autosave?.image, "imported");
  } finally {
    release();
    await importing;
    await clearCachedGame(id);
  }
});

test("import reports which progress entries browser storage refused", async (t) => {
  installLocalStorage(t);
  // A game the engine has played one cycle, saved as a slot and an autosave.
  const container = createContainer();
  container.putResource(
    "logic",
    0,
    assembleLogic(
      `if (!isset(f200)) { set(f200); assignn(v0, 1); new.room.v(v0); } call.v(v0); return;`,
      { dictionary: new Map() },
    ).payload,
  );
  container.putResource(
    "logic",
    1,
    assembleLogic(`load.pic(1); draw.pic(1); show.pic(); accept.input(); return;`, {
      dictionary: new Map(),
    }).payload,
  );
  container.putResource("picture", 1, Uint8Array.of(0xf0, 2, 0xf8, 0, 0, 0xff));
  container.putFile("WORDS.TOK", buildWordsTok([]));
  const engine = new Engine(container, {
    print() {},
    displayAt() {},
    statusLine() {},
    takeInputLine: () => null,
    takeKeys: () => [],
  });
  engine.tick();
  const slot = engine.serialize();
  const autosave: AutosaveRecord = {
    format: "monotio.agi.autosave",
    version: 1,
    image: toBase64(engine.autosaveImage()!),
    cycle: 1,
    room: 1,
    savedAt: 1_757_000_000_000,
    game: {
      installed: false,
      identity: {
        project: testProjectId("refused"),
        revision: requireResourceRevision("ab".repeat(32)),
      },
    },
  };
  const progress: GameProgress = { saves: { "1": slot, "7": slot }, autosave };
  // Browser storage refuses every progress write after the first. Install a
  // fresh storage object: the suite's IndexedDB fixture proxies localStorage,
  // so patching setItem on it is unreliable.
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
  });
  const values = new Map<string, string>();
  let writes = 0;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string): string | null => values.get(key) ?? null,
      setItem(key: string, value: string): void {
        if (key.startsWith("monotio_agi.saves.") || key.startsWith("monotio_agi.autosave")) {
          writes += 1;
          if (writes > 1) throw new Error("quota exceeded");
        }
        values.set(key, value);
      },
      removeItem: (key: string): void => {
        values.delete(key);
      },
    },
  });
  let report: ImportStorageReport | null = null;
  const projectId = await addLibraryGame(
    { files: Object.fromEntries(container.files), words: [], progress },
    "Refused",
    "zip",
    opening,
    undefined,
    (stored) => (report = stored),
  );
  assert.ok(projectId);
  assert.deepEqual(report, { slots: [1], failedSlots: [7], autosave: null });
});

test("imports keep port executables and the IIgs wavetable under canonical names", async () => {
  // The Amiga hunk magic, a SYS16 stand-in and a wavetable stand-in: bytes
  // only need to survive import, not run.
  const ports = {
    Sierra: Uint8Array.of(0, 0, 3, 0xf3),
    "sq2.sys16": Uint8Array.of(1, 2, 3),
    sierrastandard: Uint8Array.of(4, 5, 6),
  };
  const opened = readGameFiles(
    new Map(
      [...Object.entries(game()), ...Object.entries(ports)].map(([n, b]) => [`Port/${n}`, b]),
    ),
  );
  assert.deepEqual(opened.files["SIERRA"], ports.Sierra);
  assert.deepEqual(opened.files["SQ2.SYS16"], ports["sq2.sys16"]);
  assert.deepEqual(opened.files["SIERRASTANDARD"], ports.sierrastandard);
  // Identity ignores spelling: the same bytes under the native and the
  // canonical names are one revision.
  assert.equal(await gameRevision({ ...game(), ...ports }), await gameRevision(opened.files));
  // Two spellings of one playable name are a duplicate, not two files.
  await assert.rejects(
    gameRevision({ ...game(), Sierra: ports.Sierra, SIERRA: ports.Sierra }),
    /Duplicate game resource name/,
  );
});

test("the resource revision is pinned: SHA-256 over the canonical playable set", async () => {
  // Stored autosaves, catalog entries, references and walkthroughs all keep
  // a revision, so its input and packing are part of the 1.0 contract. Each
  // playable file contributes, in code-point order of its canonical name, a
  // u32be name length, a u32be byte length, the ASCII name and the bytes;
  // authoring sidecars and other files do not contribute.
  const files = {
    "sq2.sys16": Uint8Array.of(4),
    Sierra: Uint8Array.of(1),
    dirs: Uint8Array.of(2, 3),
    sierrastandard: Uint8Array.of(5, 6, 7),
    "TESTS.JSON": Uint8Array.of(9),
    "ReadMe.txt": Uint8Array.of(8),
  };
  const packed = Buffer.concat(
    (
      [
        ["DIR", [2, 3]],
        ["SIERRA", [1]],
        ["SIERRASTANDARD", [5, 6, 7]],
        ["SQ2.SYS16", [4]],
      ] as const
    ).map(([name, bytes]) => {
      const head = Buffer.alloc(8);
      head.writeUInt32BE(name.length, 0);
      head.writeUInt32BE(bytes.length, 4);
      return Buffer.concat([head, Buffer.from(name, "ascii"), Buffer.from(bytes)]);
    }),
  );
  assert.equal(await gameRevision(files), createHash("sha256").update(packed).digest("hex"));
});

test("an archive declaring another interpreter imports as its own entry; one declaring none keeps the stored choice", async (t) => {
  installLocalStorage(t);
  // Automatic first, then the same bytes declaring 2.089: a separate entry,
  // the first untouched.
  const files = game('display(5, 2, "declared"); return;');
  const automaticId = await addLibraryGame({ files, words: [] }, "Automatic", "zip", opening);
  const automatic = await loadAuthoredGame(automaticId);
  const declaredId = await addLibraryGame(
    { files, words: [], profile: "2.089" },
    "Declared",
    "zip",
    opening,
  );
  assert.notEqual(declaredId, automaticId);
  assert.equal((await loadAuthoredGame(declaredId))?.library?.profile, "2.089");
  assert.deepEqual(await loadAuthoredGame(automaticId), automatic, "the first entry is untouched");
  // The same declaration again is the same entry.
  assert.equal(
    await addLibraryGame({ files, words: [], profile: "2.089" }, "Again", "zip", opening),
    declaredId,
  );
  // Declared first, then the same bytes declaring nothing: nothing different
  // is asked for, so the entry and its choice are reused as they are.
  const other = game('display(5, 2, "declared first"); return;');
  const firstId = await addLibraryGame(
    { files: other, words: [], profile: "2.089" },
    "First",
    "zip",
    opening,
  );
  const first = await loadAuthoredGame(firstId);
  assert.equal(await addLibraryGame({ files: other, words: [] }, "Plain", "zip", opening), firstId);
  assert.deepEqual(await loadAuthoredGame(firstId), first);
});

test("an unfinished world stays marked through every import and export, and never gains generation", async (t) => {
  installLocalStorage(t);
  const creator = {
    projectId: testProjectId("growing"),
    title: "Growing",
    provider: "stub",
    model: "offline-stub",
    authoredAt: "2026-09-23",
    files: game(),
    words: [] as [string, number][],
    transcript: [],
    roomGeneration: true,
  };
  // The creator's own project says it is unfinished, and waits for the
  // person who imports it to turn AI rooms on.
  const project = await readGameZip(await buildProjectZip(creator));
  assert.equal(project.roomGeneration, true, "the file still records the creator's setting");
  const continued = (await loadAuthoredGame(
    await addLibraryGame(project, "Growing", "zip", opening),
  ))!;
  assert.equal(continued.roomGeneration, false);
  assert.equal(continued.library?.workInProgress, true);

  // Creator → Game export → recipient: unfinished, and never generating.
  const published = await readGameZip(buildPublicGameZip(creator));
  assert.equal(published.workInProgress, true);
  let recipient = (await loadAuthoredGame(
    await addLibraryGame(published, "Growing", "zip", opening),
  ))!;
  assert.equal(recipient.library?.workInProgress, true);
  assert.equal(recipient.roomGeneration, false, "a public claim never enables authoring");

  // Recipient → Game and Project export → fresh import, twice over.
  for (let hop = 0; hop < 2; hop++) {
    for (const archive of [buildPublicGameZip(recipient), await buildProjectZip(recipient)]) {
      const opened = await readGameZip(archive);
      assert.equal(opened.workInProgress, true, `hop ${hop}: the archive says unfinished`);
      assert.equal(opened.roomGeneration, false, `hop ${hop}: and does not claim generation`);
    }
    const next = await readGameZip(await buildProjectZip(recipient));
    recipient = (await loadAuthoredGame(await addLibraryGame(next, `Hop ${hop}`, "zip", opening)))!;
    assert.equal(recipient.library?.workInProgress, true, `hop ${hop}: still unfinished`);
    assert.equal(recipient.roomGeneration, false, `hop ${hop}: still not generating`);
  }
});

test("a ZIP made by macOS Finder imports despite its AppleDouble metadata", () => {
  // Finder's Compress adds __MACOSX/<folder>/._<name> resource forks beside
  // every file; ._LOGDIR ends in DIR and once read as a second game root.
  const files = Object.entries(game());
  const opened = readGameFiles(
    new Map([
      ...files.map(([n, b]): [string, Uint8Array] => [`quest/${n}`, b]),
      ...files.map(([n]): [string, Uint8Array] => [`__MACOSX/quest/._${n}`, Uint8Array.of(0, 5)]),
      ["quest/._LOGDIR", Uint8Array.of(0, 5)],
    ]),
  );
  assert.deepEqual(Object.keys(opened.files).sort(), files.map(([n]) => n).sort());
});

test("interpreter executables stay in the playable file set so detection can read them", () => {
  for (const name of ["AGI", "AGIDATA.OVL", "SIERRA.COM", "GR", "Sierra", "mh2", "SQ2.SYS16"])
    assert.equal(isPlayableFileName(name), true, name);
  for (const name of [
    "GR.info",
    "Disk.info",
    "Pointer",
    "README.TXT",
    "SQ2.1",
    "../SIERRA.COM",
    "a/b.SYS16",
    "x?.COM",
    ".COM",
  ])
    assert.equal(isPlayableFileName(name), false, name);
});

test("optional game fonts survive import, captured builds, remix and both exports without changing revision", async (t) => {
  installLocalStorage(t);
  const { captureProjectBuild } = await import("../../src/authoring/projectBuild.ts");
  const base = game('display(4, 1, "Font auxiliary"); return;');
  const font = Uint8Array.of(1, 2, 3);
  const files = { ...base, AgiFont: font };
  assert.equal(await gameRevision(files), await gameRevision(base));
  const opened = readGameFiles(new Map(Object.entries(files)));
  assert.deepEqual(opened.files["AGIFONT"], font);
  const build = captureProjectBuild({
    files: opened.files,
    profileId: "2.936",
    sources: {},
    bindings: {},
  });
  assert.deepEqual(build.files().get("AGIFONT"), font);
  const id = await addLibraryGame(opened, "Font auxiliary", "zip", opening);
  t.after(() => clearCachedGame(id));
  const remixId = await copyLibraryGame(id);
  t.after(() => clearCachedGame(remixId));
  const remix = (await loadAuthoredGame(remixId))!;
  assert.deepEqual(remix.files["AGIFONT"], font);
  for (const zip of [buildPublicGameZip(remix), await buildProjectZip(remix)]) {
    assert.deepEqual((await readGameZip(zip)).files["AGIFONT"], font);
  }
});

test("re-importing the same resources with a different optional font preserves both copies", async (t) => {
  installLocalStorage(t);
  const base = game('display(4, 1, "Auxiliary editions"); return;');
  const plain = readGameFiles(new Map(Object.entries(base)));
  const withFont = readGameFiles(new Map(Object.entries({ ...base, AGIFONT: Uint8Array.of(9) })));
  const plainId = await addLibraryGame(plain, "Plain", "zip", opening);
  t.after(() => clearCachedGame(plainId));
  const fontId = await addLibraryGame(withFont, "Font", "zip", opening);
  t.after(() => clearCachedGame(fontId));
  assert.notEqual(plainId, fontId);
  assert.deepEqual((await loadAuthoredGame(fontId))!.files["AGIFONT"], Uint8Array.of(9));
  assert.equal(await addLibraryGame(withFont, "Font again", "zip", opening), fontId);
  assert.equal(await addLibraryGame(plain, "Plain again", "zip", opening), plainId);
});

test("folder and ZIP imports drop optional fonts over 64 KiB and retain the game", async () => {
  for (const size of [65_536, 65_537]) {
    const files = { ...game(), AGIFONT: new Uint8Array(size) };
    const folder = readGameFiles(new Map(Object.entries(files)));
    const zip = await readGameZip(buildPublicGameZip({ title: "Font bound", files }));
    for (const opened of [folder, zip]) {
      assert.ok(opened.files["WORDS.TOK"]);
      assert.equal(opened.files["AGIFONT"]?.length, size === 65_536 ? size : undefined);
    }
  }
});

test("a second tab claiming the id after import preflight keeps its font and gets an independent edition", async (t) => {
  installLocalStorage(t);
  const files = game('display(5, 2, "Claimed in another tab"); return;');
  const first = await addLibraryGame(
    { files: { ...files, AGIFONT: Uint8Array.of(7, 8) }, words: [] },
    "First tab",
    "zip",
    opening,
  );
  const committed = structuredClone(records.get(first));
  assert.ok(committed);
  await clearCachedGame(first);
  const rawGet = records.get.bind(records);
  let claimed = false;
  t.after(() => {
    records.get = rawGet;
  });
  // The read returns the old empty slot. Before the importing tab writes,
  // another tab commits its own edition to that slot.
  records.get = (key) => {
    if (key === first && !claimed) {
      claimed = true;
      records.set(first, committed);
      return undefined;
    }
    return rawGet(key);
  };
  const second = await addLibraryGame({ files, words: [] }, "Second tab", "zip", opening);
  assert.ok(claimed);
  assert.notEqual(second, first, "the losing allocator must choose a suffix");
  assert.deepEqual((await loadAuthoredGame(first))?.files["AGIFONT"], Uint8Array.of(7, 8));
  assert.equal((await loadAuthoredGame(second))?.files["AGIFONT"], undefined);
  await clearCachedGame(first);
  await clearCachedGame(second);
});

test("private imports without conventions are legacy; identical raw reimports retain the stored contract", async (t) => {
  installLocalStorage(t);
  const files = game("set(f199); return;");
  const id = await addLibraryGame(
    { files, words: [], project: {} },
    "Legacy project",
    "zip",
    opening,
  );
  const data = (await loadAuthoredGame(id))!;
  assert.deepEqual(data.authoringConventions, { version: 0, legacyRoomMemory: true });
  const raw = await addLibraryGame({ files, words: [] }, "External game", "zip", opening);
  assert.equal(raw, id);
  assert.deepEqual((await loadAuthoredGame(raw))!.authoringConventions, {
    version: 0,
    legacyRoomMemory: true,
  });
});

test("a new external import records current conventions before gaining agent context", async (t) => {
  installLocalStorage(t);
  const id = await addLibraryGame(
    { files: game("set(f198); return;"), words: [] },
    "New import",
    "zip",
    opening,
  );
  assert.deepEqual((await loadAuthoredGame(id))!.authoringConventions, { version: 1 });
});

for (const order of ["current-first", "legacy-first"] as const)
  test(`public compatibility editions stay distinct (${order}) while equivalent contracts and raw reimports retain progress`, async (t) => {
    installLocalStorage(t);
    installPreviewWorkerFixture(t);
    const compiled = compileProjectDocuments({
      files: Object.fromEntries(createContainer().files),
      documents: {
        words: "[]",
        inventory: "[]",
        "logic:0": `display(5,2,"${order}"); increment(v42); if (v42 == 8) { load.pic(v0); draw.pic(v0); load.view(1); ${"add.to.pic(1,0,0,0,0,9,0);".repeat(12)} show.pic(); } return;`,
        "picture:0": "vis 1\nfill 0,0\nend",
        "view:1": JSON.stringify({ loops: [{ cels: [{ width: 1, height: 1, pixels: [1] }] }] }),
      },
      profileId: "2.936",
    });
    const files = Object.fromEntries(compiled.files());
    const archive = async (version: number, legacy: boolean) =>
      readGameZip(
        buildPublicGameZip({
          title: order,
          files,
          authoringConventions: { version, ...(legacy ? { legacyRoomMemory: true as const } : {}) },
        }),
      );
    const legacy = await archive(1, true);
    const current = await archive(1, false);
    const checked = await previewGame(legacy);
    assert.equal(checked.status, "ready");
    const first = order === "current-first" ? current : legacy;
    const second = order === "current-first" ? legacy : current;
    const firstId = await addLibraryGame(first, order, "zip", await previewGame(first));
    const secondId = await addLibraryGame(second, order, "zip", await previewGame(second));
    assert.notEqual(firstId, secondId, "an explicit capacity change is a playable edition");
    const legacyId = order === "legacy-first" ? firstId : secondId;
    const currentId = order === "current-first" ? firstId : secondId;
    const host = {
      print() {},
      displayAt() {},
      statusLine() {},
      takeInputLine: () => null,
      takeKeys: () => [],
    };
    for (const [id, capacity] of [
      [legacyId, 200],
      [currentId, 50],
    ] as const) {
      const data = (await loadAuthoredGame(id))!;
      const engine = new Engine(
        openContainer(new Map(Object.entries(data.files))),
        host,
        new Map(),
        { legacyRoomMemory: isLegacyAuthoredProject(data) },
      );
      assert.equal(decodeSave(engine.serialize(), engine.profile).replayCapacity, capacity);
      const play = () => {
        for (let tick = 0; tick < 8; tick++) engine.tick();
      };
      if (capacity === 50) assert.throws(play, /50-pair capacity/);
      else {
        assert.doesNotThrow(play);
        assert.equal(engine.surface.visual[100], 1);
      }
    }
    assert.equal(await addLibraryGame(await archive(0, true), order, "zip", checked), legacyId);
    assert.equal(
      await addLibraryGame(await archive(0, false), order, "zip", checked),
      legacyId,
      "pending version 0 is effectively legacy even without its optional flag",
    );
    const unstamped = await readGameZip(
      await unstampedArchive(buildPublicGameZip({ title: order, files })),
    );
    assert.equal(await addLibraryGame(unstamped, order, "zip", checked), legacyId);
    assert.equal(
      await addLibraryGame(current, order, "zip", await previewGame(current)),
      currentId,
    );

    // Keep only the legacy edition, with a real bound save, before a raw reimport.
    await clearCachedGame(currentId);
    const stored = (await loadAuthoredGame(legacyId))!;
    const engine = new Engine(
      openContainer(new Map(Object.entries(stored.files))),
      host,
      new Map(),
      { legacyRoomMemory: true },
    );
    engine.tick();
    const { storeImportedProgress } = await import("../src/saves/gameProgress.ts");
    const bound = (await bindSavedProgressTarget(legacyId))!;
    const progress = { saves: { "2": engine.serialize() }, autosave: null };
    storeImportedProgress(localStorage, bound, progress);
    const raw = readGameFiles(new Map(Object.entries(files)));
    assert.equal(await addLibraryGame(raw, order, "folder", await previewGame(raw)), legacyId);
    assert.deepEqual(
      (await loadAuthoredGame(legacyId))!.authoringConventions,
      stored.authoringConventions,
    );
    assert.deepEqual(readGameProgress(localStorage, bound), progress);
  });

test("deleting a matched edition after preview cannot publish a different room-memory contract", async (t) => {
  installLocalStorage(t);
  installPreviewWorkerFixture(t);
  const original = await readGameZip(
    buildPublicGameZip({
      title: "Deleted during preview",
      files: game('display(5,2,"Deleted during preview"); return;'),
      authoringConventions: { version: 0, legacyRoomMemory: true },
    }),
  );
  const id = await addLibraryGame(original, "Legacy", "zip", await previewGame(original));
  const raw = readGameFiles(new Map(Object.entries(original.files)));
  const checked = await previewGame(raw);
  await clearCachedGame(id); // Another page closes/removes the matched edition while inspection runs.
  await assert.rejects(addLibraryGame(raw, "Raw", "zip", checked), /opening.*changed/i);
  const rechecked = await previewGame(raw);
  const imported = await addLibraryGame(raw, "Raw", "zip", rechecked);
  assert.deepEqual((await loadAuthoredGame(imported))!.authoringConventions, { version: 1 });
});
