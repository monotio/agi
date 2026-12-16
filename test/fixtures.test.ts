import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { loadGame } from "./game-fixture.ts";
import { createHash } from "node:crypto";
import {
  clearFixtureCache,
  combinedDirectory,
  findFixture,
  fixtureDir,
  fixtureReadiness,
  folderEntries,
  fixtureSkip,
  hasFixture,
  KNOWN_GAME_HASH,
  setFixtureRoot,
} from "./fixtures.ts";
import { buildSyntheticGame } from "../src/games/syntheticGame.ts";
import { readGameZip } from "../app/src/archive/gameZip.ts";
import { gameRevision } from "../app/src/project/gameMetadata.ts";
import { walkthroughServedRevisions } from "./speedrun/artifact.ts";

let temporaryRoot: string;

before(() => {
  temporaryRoot = mkdtempSync(join(tmpdir(), "agi-fixtures-"));
  setFixtureRoot(temporaryRoot);
});

after(() => {
  setFixtureRoot();
  rmSync(temporaryRoot, { recursive: true, force: true });
});

test("a released tutorial alias loads its original bytes despite sharing current vocabulary", async (t) => {
  const alias = "adventure-department-1.1";
  const dir = fixtureDir(alias);
  assert.equal(
    dirname(dir),
    temporaryRoot,
    "install the released alias in the private fixture root",
  );
  const released = await readGameZip(
    new Uint8Array(readFileSync(new URL("../app/test/formats/tutorial-1.1.zip", import.meta.url))),
  );
  mkdirSync(dir);
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    clearFixtureCache();
  });
  for (const [name, bytes] of Object.entries(released.files)) writeFileSync(join(dir, name), bytes);
  clearFixtureCache();
  assert.deepEqual(loadGame(alias).files.get("VOL.0"), released.files["VOL.0"]);
  const resources = Object.fromEntries(
    Object.entries(released.files).filter(([name]) => name !== "GAME.JSON"),
  );
  assert.deepEqual(await walkthroughServedRevisions(alias), [await gameRevision(resources)]);
});

test("missing fixtures report the installation folder instead of passing silently", () => {
  const target = "missing-fixture-test";
  assert.equal(hasFixture(target), false);
  assert.match(
    String(fixtureSkip(target)),
    /Place your own game files in games\/missing-fixture-test\//,
  );
});

test("fixture readiness checks required files and every referenced volume", (t) => {
  const dir = mkdtempSync(fixtureDir("fixture-check-").slice(0, -1));
  const target = basename(dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "LOGDIR"), Uint8Array.of(0x20, 0, 0));
  assert.equal(hasFixture(target), false, "a directory file alone is not a complete installation");
  assert.match(String(fixtureSkip(target)), /WORDS\.TOK/);
  for (const name of ["PICDIR", "VIEWDIR", "SNDDIR", "OBJECT", "WORDS.TOK", "VOL.0"]) {
    writeFileSync(join(dir, name), new Uint8Array());
  }
  assert.match(String(fixtureSkip(target)), /VOL\.2/);
  writeFileSync(join(dir, "VOL.2"), new Uint8Array());
  assert.equal(fixtureSkip(target), false);
  assert.equal(hasFixture(target), true);
  assert.match(String(fixtureSkip(target, ["AGIDATA.OVL"])), /AGIDATA\.OVL/);
});

test("a v3 combined installation is checked through its prefixed directory and volumes", (t) => {
  const dir = mkdtempSync(fixtureDir("fixture-v3-check-").slice(0, -1));
  const target = basename(dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Sections at 8/11/14/17: logic 0 in volume 0, picture absent (exact ff ff ff),
  // view 0 in volume 1, sound 0 in volume 15 (a v2 reader would call it absent).
  writeFileSync(
    join(dir, "DMDIR"),
    Uint8Array.of(8, 0, 11, 0, 14, 0, 17, 0, 0, 0, 0, 255, 255, 255, 0x10, 0, 0, 0xf0, 0, 0),
  );
  assert.deepEqual(combinedDirectory(target), { name: "DMDIR", prefix: "DM" });
  assert.equal(combinedDirectory("missing-fixture-test"), null);
  assert.match(String(fixtureSkip(target)), /WORDS\.TOK.*DMVOL\.0.*DMVOL\.1.*DMVOL\.15/);
  assert.doesNotMatch(String(fixtureSkip(target)), /LOGDIR/);
  for (const name of ["OBJECT", "WORDS.TOK", "DMVOL.0", "DMVOL.1", "DMVOL.15"]) {
    writeFileSync(join(dir, name), new Uint8Array());
  }
  assert.equal(fixtureSkip(target), false);
});

test("the shipped-volume allowance belongs to fingerprinted editions only", (t) => {
  // An unknown directory gets no allowance: "shipped" equals the strict check.
  const dir = mkdtempSync(fixtureDir("fixture-v3-shipped-").slice(0, -1));
  const target = basename(dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "DMDIR"),
    Uint8Array.of(8, 0, 11, 0, 14, 0, 17, 0, 0, 0, 0, 255, 255, 255, 0x60, 0, 0, 255, 255, 255),
  );
  for (const name of ["OBJECT", "WORDS.TOK", "DMVOL.0"])
    writeFileSync(join(dir, name), new Uint8Array());
  assert.match(String(fixtureSkip(target, [], { checkVolumes: "shipped" })), /DMVOL\.6/);

  // The fingerprinted KQ4 and MH2 releases reference volumes they never shipped.
  setFixtureRoot();
  t.after(() => setFixtureRoot(temporaryRoot));
  for (const [alias, volumes] of [
    ["kq4", /KQ4VOL\.6, KQ4VOL\.7/],
    ["mh2", /MH2VOL\.6/],
  ] as const) {
    if (fixtureSkip(alias, [], { checkVolumes: false })) {
      t.diagnostic(`${alias}: fixture absent, edition allowance not exercised`);
      continue;
    }
    assert.match(String(fixtureSkip(alias)), volumes, `${alias}: strict check still reports them`);
    assert.equal(fixtureSkip(alias, [], { checkVolumes: "shipped" }), false);
  }
});

test("partial fixture checks require metadata and explicit files while deferring volume checks", (t) => {
  const dir = mkdtempSync(fixtureDir("fixture-partial-").slice(0, -1));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Logic in volume 0; picture, view and sound in three additional volumes.
  writeFileSync(
    join(dir, "TESTDIR"),
    Uint8Array.of(8, 0, 11, 0, 14, 0, 17, 0, 0, 0, 0, 0x30, 0, 0, 0x50, 0, 0, 0x80, 0, 0),
  );
  for (const name of ["OBJECT", "TESTVOL.0"]) writeFileSync(join(dir, name), new Uint8Array());
  const names = () => new Map(readdirSync(dir).map((name) => [name.toLowerCase(), name]));
  const partial = { checkVolumes: false };
  assert.match(String(fixtureReadiness("example", `${dir}/`, names(), [], partial)), /WORDS\.TOK/);
  writeFileSync(join(dir, "WORDS.TOK"), new Uint8Array(52));
  assert.equal(fixtureReadiness("example", `${dir}/`, names(), [], partial), false);
  assert.match(String(fixtureReadiness("example", `${dir}/`, names(), ["AGI"], partial)), /AGI/);
  const complete = String(fixtureReadiness("example", `${dir}/`, names()));
  for (const volume of [3, 5, 8]) assert.ok(complete.includes(`TESTVOL.${volume}`));
  assert.throws(() => loadGame(basename(dir)), /TESTVOL\.3/);
  const { container } = loadGame(basename(dir), partial);
  assert.throws(() => container.getResource("picture", 0), /points to missing VOL/);
});

test("binary-only fixture requirements neither demand resources nor hide a missing named binary", (t) => {
  const dir = mkdtempSync(fixtureDir("fixture-binary-check-").slice(0, -1));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "agi"), new Uint8Array());
  const names = () => new Map(readdirSync(dir).map((name) => [name.toLowerCase(), name]));
  const options = { resourceFiles: false };
  const missing = String(
    fixtureReadiness("mh2", `${dir}/`, names(), ["AGI", "AGIDATA.OVL"], options),
  );
  assert.match(missing, /AGIDATA\.OVL/);
  assert.doesNotMatch(missing, /WORDS|VOL|LOGDIR/);
  writeFileSync(join(dir, "agidata.ovl"), new Uint8Array());
  assert.equal(fixtureReadiness("mh2", `${dir}/`, names(), ["AGI", "AGIDATA.OVL"], options), false);
  assert.match(
    String(fixtureReadiness("mh2", `${dir}/`, names())),
    /LOGDIR/,
    "normal game tests retain the complete census",
  );
  assert.throws(
    () => fixtureReadiness("mh2", `${dir}/`, names(), [], options),
    /named files/,
    "an empty dependency list cannot silently pass",
  );
});

test("fixtures resolve by content hash regardless of folder name, supporting fan and self-authored games", (t) => {
  const dir = mkdtempSync(fixtureDir("custom-fan-game-").slice(0, -1));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    clearFixtureCache();
  });
  // Write custom WORDS.TOK (26 2-byte offsets followed by word data)
  const wordsBytes = new Uint8Array(56);
  wordsBytes[0] = 0x12;
  wordsBytes[1] = 0x34;
  writeFileSync(join(dir, "WORDS.TOK"), wordsBytes);
  const targetHash = createHash("sha256").update(wordsBytes).digest("hex");

  clearFixtureCache();
  const found = findFixture(targetHash);
  assert.ok(found, "fixture found by content hash");
  assert.equal(found.wordsSha256, targetHash);
  assert.equal(found.dir, `${dir}/`);

  // Wrong hash must NOT match
  const wrongHash = createHash("sha256")
    .update(Uint8Array.of(1, 2, 3))
    .digest("hex");
  assert.equal(findFixture(wrongHash), null);
});

test("duplicate vocabulary editions remain separately resolvable by folder, while ambiguous hash queries require disambiguation", (t) => {
  const dirA = mkdtempSync(fixtureDir("edition-a-").slice(0, -1));
  const dirB = mkdtempSync(fixtureDir("edition-b-").slice(0, -1));
  const folderA = basename(dirA);
  const folderB = basename(dirB);

  t.after(() => {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
    clearFixtureCache();
  });

  // Shared WORDS.TOK bytes between both editions
  const wordsBytes = new Uint8Array(56);
  wordsBytes[0] = 0xaa;
  wordsBytes[1] = 0xbb;
  writeFileSync(join(dirA, "WORDS.TOK"), wordsBytes);
  writeFileSync(join(dirB, "WORDS.TOK"), wordsBytes);

  // Different logic/content or manifests
  writeFileSync(
    join(dirA, "GAME.JSON"),
    JSON.stringify({
      format: "monotio.agi",
      version: 1,
      title: "Edition Alpha",
      metadata: { author: "Author Alpha" },
    }),
  );
  writeFileSync(
    join(dirB, "GAME.JSON"),
    JSON.stringify({
      format: "monotio.agi",
      version: 1,
      title: "Edition Beta",
      metadata: { author: "Author Beta" },
    }),
  );

  const sharedHash = createHash("sha256").update(wordsBytes).digest("hex");

  clearFixtureCache();

  // 1. Each edition resolves unambiguously by its folder
  const fixtureA = findFixture(folderA);
  assert.ok(fixtureA);
  assert.equal(fixtureA.folder, folderA);
  assert.equal(fixtureA.title, "Edition Alpha");
  assert.equal(fixtureA.author, "Author Alpha");

  const fixtureB = findFixture(folderB);
  assert.ok(fixtureB);
  assert.equal(fixtureB.folder, folderB);
  assert.equal(fixtureB.title, "Edition Beta");
  assert.equal(fixtureB.author, "Author Beta");

  // 2. Querying by the ambiguous shared vocabulary hash throws an actionable disambiguation error
  assert.throws(
    () => findFixture(sharedHash),
    /Ambiguous fixture query.*specify the fixture folder/,
  );
});

test("the catalogued OBJECT fingerprint wins a hash query shared with a port edition", (t) => {
  assert.equal(
    dirname(fixtureDir("edition-port-")),
    temporaryRoot,
    "install ports in the private fixture root",
  );
  const cataloged = mkdtempSync(fixtureDir("edition-cataloged-").slice(0, -1));
  const port = mkdtempSync(fixtureDir("edition-port-").slice(0, -1));
  t.after(() => {
    for (const dir of [cataloged, port]) rmSync(dir, { recursive: true, force: true });
    clearFixtureCache();
  });
  // Platform ports share the WORDS.TOK vocabulary but ship their own OBJECT.
  const built = buildSyntheticGame();
  writeFileSync(join(cataloged, "WORDS.TOK"), built.files["WORDS.TOK"]!);
  writeFileSync(join(cataloged, "OBJECT"), built.files["OBJECT"]!);
  writeFileSync(join(port, "WORDS.TOK"), built.files["WORDS.TOK"]!);
  writeFileSync(join(port, "OBJECT"), new Uint8Array([1, 2, 3]));
  clearFixtureCache();
  const wordsHash = createHash("sha256").update(built.files["WORDS.TOK"]!).digest("hex");
  assert.equal(wordsHash, KNOWN_GAME_HASH.SYNTHETIC, "fixture bytes carry the catalog fingerprint");
  assert.equal(
    findFixture(wordsHash)?.folder,
    basename(cataloged),
    "bare hash picks the cataloged edition",
  );
  const portFixture = findFixture(basename(port));
  assert.equal(portFixture?.known, null, "the port does not inherit the catalog entry");
  assert.equal(portFixture?.title, basename(port));
  const catalogedFixture = findFixture(basename(cataloged));
  assert.equal(catalogedFixture?.known?.alias, "synthetic");
  execFileSync(
    process.execPath,
    [
      "--import",
      new URL("./no-network.ts", import.meta.url).href,
      "--experimental-strip-types",
      "--input-type=module",
      "--eval",
      `
        import assert from "node:assert/strict";
        const { scanFixtures } = await import(process.argv[1]);
        assert.equal(scanFixtures().all.some((fixture) => fixture.folder === process.argv[2]), false);
      `,
      new URL("./fixtures.ts", import.meta.url).href,
      basename(port),
    ],
    { timeout: 10_000 },
  );

  // With only the other edition installed, the catalogued alias and hash find
  // nothing rather than the edition that merely shares the vocabulary.
  rmSync(cataloged, { recursive: true, force: true });
  clearFixtureCache();
  assert.equal(findFixture("synthetic"), null, "the alias needs its own OBJECT fingerprint");
  assert.equal(findFixture(wordsHash), null, "so does the catalogued vocabulary hash");
  assert.equal(findFixture(basename(port))?.folder, basename(port));
});

test("a lowercase port installation is discovered and checked through its own file names", (t) => {
  const dir = mkdtempSync(fixtureDir("port-edition-").slice(0, -1));
  const target = basename(dir);
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    clearFixtureCache();
  });
  writeFileSync(join(dir, "logdir"), Uint8Array.of(0x20, 0, 0));
  for (const name of ["picdir", "viewdir", "snddir", "object", "words.tok"]) {
    writeFileSync(join(dir, name), new Uint8Array());
  }
  assert.match(String(fixtureSkip(target)), /VOL\.2/);
  writeFileSync(join(dir, "vol.0"), new Uint8Array());
  writeFileSync(join(dir, "vol.2"), new Uint8Array());
  assert.equal(fixtureSkip(target), false);
  const fixture = findFixture(target);
  assert.equal(fixture?.folder, target);
  assert.equal(fixture?.combined, null);
});

test("a dirs installation is discovered as a v3 combined edition with an empty prefix", (t) => {
  const dir = mkdtempSync(fixtureDir("port-v3-").slice(0, -1));
  const target = basename(dir);
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    clearFixtureCache();
  });
  // Same layout as a prefixed combined directory: logic in volume 0,
  // view in volume 1, sound nibble-f, picture absent. An empty-prefix `dirs`
  // falls back to the Amiga generation, where the nibble-f entry is absent
  // outright rather than a VOL.15 reference (docs/testing.md).
  writeFileSync(
    join(dir, "dirs"),
    Uint8Array.of(8, 0, 11, 0, 14, 0, 17, 0, 0, 0, 0, 255, 255, 255, 0x10, 0, 0, 0xf0, 0, 0),
  );
  assert.deepEqual(combinedDirectory(target), { name: "dirs", prefix: "" });
  assert.match(String(fixtureSkip(target)), /WORDS\.TOK.*VOL\.0.*VOL\.1/);
  assert.doesNotMatch(String(fixtureSkip(target)), /VOL\.15|LOGDIR/);
  for (const name of ["object", "words.tok", "vol.0", "vol.1"]) {
    writeFileSync(join(dir, name), new Uint8Array());
  }
  assert.equal(fixtureSkip(target), false);
});

test("a folder that disappears during a scan is left out", () => {
  const gone = mkdtempSync(fixtureDir("vanished-").slice(0, -1));
  rmSync(gone, { recursive: true, force: true });
  assert.equal(folderEntries(gone), null);
  assert.deepEqual(folderEntries(dirname(gone)), readdirSync(dirname(gone)));
});

test("a plain edition outranks project exports that share its vocabulary hash", (t) => {
  const edition = mkdtempSync(fixtureDir("edition-plain-").slice(0, -1));
  const exported = mkdtempSync(fixtureDir("edition-export-").slice(0, -1));
  const exportedAgain = mkdtempSync(fixtureDir("edition-export2-").slice(0, -1));
  t.after(() => {
    for (const dir of [edition, exported, exportedAgain])
      rmSync(dir, { recursive: true, force: true });
    clearFixtureCache();
  });
  const wordsBytes = new Uint8Array(56);
  wordsBytes[0] = 0xcc;
  for (const dir of [edition, exported, exportedAgain])
    writeFileSync(join(dir, "WORDS.TOK"), wordsBytes);
  writeFileSync(join(exported, "PROJECT.JSON"), "{}");
  writeFileSync(join(exportedAgain, "GAME.JSON"), JSON.stringify({ title: "Remix" }));
  const sharedHash = createHash("sha256").update(wordsBytes).digest("hex");
  clearFixtureCache();
  assert.equal(findFixture(sharedHash)?.folder, basename(edition));
  // Two exports without a plain edition remain ambiguous.
  rmSync(edition, { recursive: true, force: true });
  clearFixtureCache();
  assert.throws(() => findFixture(sharedHash), /Ambiguous fixture query/);
});
