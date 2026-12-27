import assert from "node:assert/strict";
import { test } from "node:test";
import { derivedLogicSource } from "../src/studio/logic/logicWorkspace.ts";
import { compileProjectLogic } from "../../src/authoring/projectLogic.ts";
import { PROFILES, type AgiProfile } from "../../src/runtime/profile.ts";

const profile: AgiProfile = PROFILES["2.411"];

test("a bytes-only logic gets a clearly derived preview, never treated as source", () => {
  const compiled = compileProjectLogic("assignn(v40, 1);\nreturn;", {
    profile,
    dictionary: new Map(),
    bindings: {},
  });
  const preview = derivedLogicSource(compiled.assembly.payload, "2.411", []);
  assert.equal(preview.source, "assignn(v40, 1);\n", "the preview renders disassembly text");
});

test("an unreadable payload previews as a named failure instead of throwing", () => {
  const preview = derivedLogicSource(new Uint8Array([0xff, 0x00, 0xff]), "2.411", []);
  assert.ok(
    preview.source.startsWith("// The logic does not disassemble:"),
    `the failure is named in the preview: ${preview.source}`,
  );
});
