import assert from "node:assert/strict";
import { test } from "node:test";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { loadHostedCatalog, readHostedCatalogManifest } from "../src/library/hostedCatalog.ts";

const base = new URL("https://games.example/sub/catalog.json");
const manifest = (games: unknown[] = []) => ({
  format: "monotio.agi.catalog",
  version: 1,
  games,
});

test("hosted catalog rejects future versions, unsafe paths, and private files", () => {
  assert.throws(() => readHostedCatalogManifest({ ...manifest(), version: 2 }, base), /version/);
  const entry = {
    id: "garden",
    version: "1.0.0",
    title: "Garden",
    license: "CC0-1.0",
    path: "games/garden/",
    files: ["LOGDIR", "VOL.0", "WORDS.TOK"],
  };
  for (const path of [
    "../garden/",
    "/games/garden/",
    "games/%2e%2e/garden/",
    "//other/",
    "games/garden/\n../private/",
    "games/garden/\t../private/",
  ])
    assert.throws(() => readHostedCatalogManifest(manifest([{ ...entry, path }]), base), /path/);
  assert.throws(
    () =>
      readHostedCatalogManifest(
        manifest([{ ...entry, files: [...entry.files, "PROJECT.JSON"] }]),
        base,
      ),
    /file/,
  );
  assert.throws(
    () => readHostedCatalogManifest(manifest([{ ...entry, license: "" }]), base),
    /license/,
  );
  assert.throws(() => readHostedCatalogManifest(manifest([entry, entry]), base), /unique/);
  assert.throws(
    () =>
      readHostedCatalogManifest(manifest([{ ...entry, files: [...entry.files, "logdir"] }]), base),
    /duplicate file/,
  );
  // A file name is a bare name: an executable-looking suffix never lets a
  // path, an encoding, a query or a fragment through.
  for (const unsafe of [
    "../SIERRA.COM",
    "../../outside.SYS16",
    "%2e%2e/SIERRA.COM",
    "secret.json?ignore=.COM",
    "notes#.COM",
    "..\\SIERRA.COM",
    ".COM",
    " SIERRA.COM",
  ])
    assert.throws(
      () =>
        readHostedCatalogManifest(manifest([{ ...entry, files: [...entry.files, unsafe] }]), base),
      /file/,
      unsafe,
    );
  // A port edition's own interpreter files are playable files too.
  const port = ["GR", "SQ2.SYS16", "SierraStandard", "game.json"];
  assert.deepEqual(
    readHostedCatalogManifest(manifest([{ ...entry, files: [...entry.files, ...port] }]), base)[0]
      ?.files,
    [...entry.files, ...port],
  );
});

test("a hosted cover is a PNG in the game's directory that the catalog never fetches", async () => {
  const entry = {
    id: "garden",
    version: "1.0.0",
    title: "Garden",
    license: "CC0-1.0",
    path: "games/garden/",
    files: ["LOGDIR", "VOL.0", "WORDS.TOK"],
  };
  for (const preview of [
    "../cover.png",
    "/games/garden/cover.png",
    "https://other.example/cover.png",
    "//other.example/cover.png",
    "art/cover.png",
    "%2e%2e/cover.png",
    "cover.png?x=1",
    "cover.png#x",
    "cover.svg",
    "cover",
    ".png",
    " cover.png",
    "",
    7,
  ])
    assert.throws(
      () => readHostedCatalogManifest(manifest([{ ...entry, preview }]), base),
      /preview/,
      String(preview),
    );
  const requests: string[] = [];
  const catalog = await loadHostedCatalog(base, async (input) => {
    requests.push(String(input));
    return new Response(
      JSON.stringify(
        manifest([
          { ...entry, preview: "Cover.PNG" },
          { ...entry, id: "plain" },
        ]),
      ),
    );
  });
  assert.equal(catalog[0]?.preview, "https://games.example/sub/games/garden/Cover.PNG");
  assert.equal(catalog[1]?.preview, undefined);
  assert.ok(!("preview" in catalog[1]!));
  assert.deepEqual(requests, [base.href]);
});

test("hosted cover rejects preview file names over 240 characters", () => {
  const entry = {
    id: "garden",
    version: "1.0.0",
    title: "Garden",
    license: "CC0-1.0",
    path: "games/garden/",
    files: ["LOGDIR", "VOL.0", "WORDS.TOK"],
  };
  const maxLength = `${"a".repeat(236)}.png`;
  const overLength = `${"a".repeat(237)}.png`;
  assert.equal(maxLength.length, 240);
  assert.equal(overLength.length, 241);
  assert.equal(
    readHostedCatalogManifest(manifest([{ ...entry, preview: maxLength }]), base)[0]?.preview,
    maxLength,
  );
  assert.throws(
    () => readHostedCatalogManifest(manifest([{ ...entry, preview: overLength }]), base),
    /preview/,
  );
});

test("loader is lazy, requests exact declared files, and applies manifest provenance", async () => {
  const container = createContainer();
  container.putResource("logic", 0, assembleLogic("return;", { dictionary: new Map() }).payload);
  const files: Record<string, Uint8Array> = {
    ...Object.fromEntries(container.files),
    "WORDS.TOK": buildWordsTok([]),
    "GAME.JSON": new TextEncoder().encode(
      JSON.stringify({
        format: "monotio.agi",
        version: 1,
        title: "Untrusted title",
        metadata: { author: "Embedded", license: "unknown" },
      }),
    ),
  };
  const names = Object.keys(files);
  const requests: string[] = [];
  const options: (RequestInit | undefined)[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    requests.push(url);
    options.push(init);
    if (url === base.href)
      return new Response(
        JSON.stringify(
          manifest([
            {
              id: "garden",
              version: "1.0.0",
              title: "Hosted Garden",
              description: "A published game.",
              author: "Publisher",
              license: "CC0-1.0",
              path: "games/garden/",
              files: names,
            },
          ]),
        ),
      );
    const name = decodeURIComponent(new URL(url).pathname.split("/").pop()!);
    const bytes = files[name];
    return bytes ? new Response(new Uint8Array(bytes)) : new Response(null, { status: 404 });
  };
  const catalog = await loadHostedCatalog(base, fetchImpl);
  assert.deepEqual(requests, [base.href]);
  assert.equal(catalog[0]?.license, "CC0-1.0");
  const opened = await catalog[0]!.load();
  assert.deepEqual(
    requests.slice(1),
    names.map((name) => new URL(`games/garden/${name}`, base).href),
  );
  assert.equal(opened.title, "Hosted Garden");
  assert.deepEqual(opened.metadata, {
    author: "Publisher",
    license: "CC0-1.0",
    description: "A published game.",
  });
  assert.ok(options.every((init) => init?.credentials === "omit" && init.redirect === "error"));
});

test("missing catalog is empty while resource and size failures are actionable", async () => {
  assert.deepEqual(
    await loadHostedCatalog(base, async () => new Response(null, { status: 404 })),
    [],
  );
  await assert.rejects(
    loadHostedCatalog(base, async () => new Response("down", { status: 503 })),
    /catalog.*503/i,
  );
  // The browser's own words for a lost connection differ by browser and help nobody.
  const lost = new TypeError("Failed to fetch");
  const cut = new ReadableStream({ pull: (controller) => controller.error(lost) });
  for (const fetchImpl of [() => Promise.reject(lost), () => Promise.resolve(new Response(cut))])
    await assert.rejects(loadHostedCatalog(base, fetchImpl), {
      message: "This site's game list did not load. Check your connection, then try again.",
      cause: lost,
    });
  const catalog = await loadHostedCatalog(base, async (input) =>
    String(input) === base.href
      ? new Response(
          JSON.stringify(
            manifest([
              {
                id: "large",
                version: "1",
                title: "Large",
                license: "MIT",
                path: "games/large/",
                files: ["LOGDIR", "WORDS.TOK", "VOL.0"],
              },
            ]),
          ),
        )
      : new Response(new Uint8Array(1), { headers: { "content-length": "67108865" } }),
  );
  await assert.rejects(catalog[0]!.load(), /64 MB/);
  await assert.rejects(
    loadHostedCatalog(base, async () => new Response(new Uint8Array(1024 * 1024 + 1))),
    /1 MB/,
  );
  const missing = await loadHostedCatalog(base, async (input) =>
    String(input) === base.href
      ? new Response(
          JSON.stringify(
            manifest([
              {
                id: "missing",
                version: "1",
                title: "Missing",
                license: "MIT",
                path: "games/missing/",
                files: ["LOGDIR", "WORDS.TOK", "VOL.0"],
              },
            ]),
          ),
        )
      : new Response(null, { status: 404 }),
  );
  await assert.rejects(missing[0]!.load(), /file.*404/i);
});

test("hosted imports drop an optional font over 64 KiB without losing the game", async () => {
  const container = createContainer();
  container.putResource("logic", 0, assembleLogic("return;", { dictionary: new Map() }).payload);
  const files: Record<string, Uint8Array> = {
    ...Object.fromEntries(container.files),
    "WORDS.TOK": buildWordsTok([]),
    AGIFONT: new Uint8Array(65_537),
  };
  const catalog = await loadHostedCatalog(base, async (input) => {
    if (String(input) === base.href)
      return new Response(
        JSON.stringify(
          manifest([
            {
              id: "bounded-font",
              version: "1",
              title: "Font",
              license: "MIT",
              path: "games/font/",
              files: Object.keys(files),
            },
          ]),
        ),
      );
    return new Response(new Uint8Array(files[new URL(String(input)).pathname.split("/").pop()!]!));
  });
  const opened = await catalog[0]!.load();
  assert.ok(opened.files["WORDS.TOK"]);
  assert.equal(opened.files["AGIFONT"], undefined);
});
