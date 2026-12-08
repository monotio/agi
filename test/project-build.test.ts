import { test } from "node:test";
import assert from "node:assert/strict";
import { captureProjectBuild } from "../src/authoring/projectBuild.ts";
import { containerFromResources } from "../src/container/container.ts";
import { compileProjectLogic } from "../src/authoring/projectLogic.ts";
import { DEFAULT_V2_PROFILE } from "../src/runtime/profile.ts";
import { buildWordsTok } from "../src/logic/words.ts";

function fixture(
  source = "return;",
  bindings: Parameters<typeof compileProjectLogic>[1]["bindings"] = {},
) {
  const payload = compileProjectLogic(source, {
    profile: DEFAULT_V2_PROFILE,
    dictionary: new Map(),
    bindings,
  }).assembly.payload;
  const files = Object.fromEntries(
    containerFromResources({ logic: new Map([[0, payload]]) }).files,
  );
  files["WORDS.TOK"] = buildWordsTok([]);
  return files;
}

test("builds pin exact source independently of unchanged playable bytes", () => {
  const files = fixture();
  const first = captureProjectBuild({
    files,
    profileId: "2.936",
    sources: { 0: "return;" },
    bindings: {},
  });
  const commented = captureProjectBuild({
    files,
    profileId: "2.936",
    sources: { 0: "// 😀\nreturn;" },
    bindings: {},
  });
  assert.equal(first.identity.revision, commented.identity.revision);
  assert.notEqual(first.identity.buildId, commented.identity.buildId);
  assert.equal(commented.logics[0]!.sourceMap!.entries[0]!.start, 6);
  const imported = captureProjectBuild({ files, profileId: "2.936", sources: {}, bindings: {} });
  assert.equal(imported.logics[0]!.sourceMap, undefined);
  assert.notEqual(imported.identity.buildId, first.identity.buildId);
});

test("captured builds own input and returned buffers and freeze source origins", () => {
  const files = fixture();
  const input = { files, profileId: "2.936" as const, sources: { 0: "return;" }, bindings: {} };
  const build = captureProjectBuild(input);
  const original = build.files();
  files["VOL.0"]!.fill(1);
  input.sources[0] = "set(f50); return;";
  const exposed = build.files();
  exposed.get("VOL.0")!.fill(2);
  (exposed as Map<string, Uint8Array>).clear();
  assert.deepEqual(build.files(), original);
  assert.equal(build.logics[0]!.sourceMap!.source, "return;");
  assert.ok(Object.isFrozen(build.logics[0]!.sourceMap!.entries[0]));
  assert.ok(Object.isFrozen(build.identity));
});

test("unverified or orphan source is refused without changing files", () => {
  const files = fixture();
  const before = structuredClone(files);
  for (const sources of [{ 0: "set(f50); return;" }, { 1: "return;" }, { "00": "return;" }]) {
    assert.throws(() => captureProjectBuild({ files, profileId: "2.936", sources, bindings: {} }));
  }
  assert.deepEqual(files, before);
});

test("canonical file and binding order is stable while context and profile remain bound", () => {
  const files = fixture();
  const first = captureProjectBuild({
    files,
    profileId: "2.936",
    sources: { 0: "return;" },
    bindings: { z: { num: 50 }, a: { num: 51 } },
  });
  const reordered = captureProjectBuild({
    files: Object.fromEntries(Object.entries(files).reverse()),
    profileId: "2.936",
    sources: { 0: "return;" },
    bindings: { a: { num: 51 }, z: { num: 50 } },
  });
  assert.deepEqual(first.identity, reordered.identity);
  const context = captureProjectBuild({
    files,
    profileId: "2.936",
    sources: { 0: "return;" },
    bindings: { a: { num: 52 }, z: { num: 50 } },
  });
  assert.notEqual(first.identity.buildId, context.identity.buildId);
  const profile = captureProjectBuild({
    files,
    profileId: "3.002.149",
    sources: { 0: "return;" },
    bindings: { a: { num: 51 }, z: { num: 50 } },
  });
  assert.notEqual(first.identity.buildId, profile.identity.buildId);
  assert.equal(first.identity.revision, profile.identity.revision);
});

test("invalid binding numbers are refused even for bytecode-only builds", () => {
  const files = fixture();
  for (const num of [NaN, Infinity, -Infinity, -1, 256, 1.5]) {
    assert.throws(
      () =>
        captureProjectBuild({ files, profileId: "2.936", sources: {}, bindings: { bad: { num } } }),
      /binding/i,
    );
  }
});

test("named flags and variables keep their kind when a source is verified", () => {
  const source = "if (error_number > 0) {\n  set(game_won);\n}\nreturn;";
  const bindings = {
    error_number: { kind: "variable", num: 5 },
    game_won: { kind: "flag", num: 50 },
  } as const;
  const files = fixture(source, bindings);
  const build = captureProjectBuild({
    files,
    profileId: "2.936",
    sources: { 0: source },
    bindings,
  });
  assert.equal(build.logics[0]!.authored, source);
});

test("captureProjectBuild verifies untouched v1.2.x untyped LOGIC payloads with matching maps and refuses mismatches", () => {
  // v1.2.6 stripped kind before compiling, so `v10 = score_var;` emitted assignn(v10, 50)
  // and `door_open = 1;` emitted assignn(v51, 1) despite door_open naming a flag.
  const bindings = {
    door_open: { kind: "flag", num: 51 },
    score_var: { kind: "variable", num: 50 },
  } as const;
  const untypedBindings = {
    door_open: { num: 51 },
    score_var: { num: 50 },
  } as const;

  const varSource = "v10 = score_var;\nreturn;";
  const varUntyped = compileProjectLogic(varSource, {
    profile: DEFAULT_V2_PROFILE,
    dictionary: new Map(),
    bindings: untypedBindings,
    sourceMap: true,
  });
  const varFiles = fixture(varSource, untypedBindings);
  const varBuild = captureProjectBuild({
    files: varFiles,
    profileId: "2.936",
    sources: { 0: varSource },
    bindings,
  });
  assert.equal(varBuild.logics[0]!.authored, varSource);
  assert.equal(varBuild.logics[0]!.authoredStart, varUntyped.expansion.authoredStart);
  assert.deepEqual(varBuild.logics[0]!.sourceMap, varUntyped.assembly.sourceMap);

  const flagSource = "door_open = 1;\nreturn;";
  const flagUntyped = compileProjectLogic(flagSource, {
    profile: DEFAULT_V2_PROFILE,
    dictionary: new Map(),
    bindings: untypedBindings,
    sourceMap: true,
  });
  const flagFiles = fixture(flagSource, untypedBindings);
  const flagBuild = captureProjectBuild({
    files: flagFiles,
    profileId: "2.936",
    sources: { 0: flagSource },
    bindings,
  });
  assert.equal(flagBuild.logics[0]!.authored, flagSource);
  assert.equal(flagBuild.logics[0]!.authoredStart, flagUntyped.expansion.authoredStart);
  assert.deepEqual(flagBuild.logics[0]!.sourceMap, flagUntyped.assembly.sourceMap);

  // A source that reproduces neither typed nor untyped stored bytes still fails.
  assert.throws(
    () =>
      captureProjectBuild({
        files: flagFiles,
        profileId: "2.936",
        sources: { 0: "door_open = 2;\nreturn;" },
        bindings,
      }),
    /cannot assign to 'door_open'/,
  );
  assert.throws(
    () =>
      captureProjectBuild({
        files: varFiles,
        profileId: "2.936",
        sources: { 0: "return;" },
        bindings,
      }),
    /Source does not reproduce LOGIC 0/,
  );
});
