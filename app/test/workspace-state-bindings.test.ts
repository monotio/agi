import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareStateBinding } from "../src/studio/workspace/stateBindings.ts";

test("adding a state name leaves malformed bindings available for repair", () => {
  for (const source of ["{", '{"Door open":{"kind":"flag","num":16}}', new Uint8Array()]) {
    assert.deepEqual(prepareStateBinding(source, { kind: "flag", num: 17, name: "door_open" }), {
      error: { field: "name", message: "Fix the bindings document before adding a name." },
    });
  }
});

test("state names respect built-in names, numbered operands and creator slots", () => {
  const source = '{"hero_view":{"kind":"view","num":16},"found_key":{"kind":"flag","num":16}}';
  for (const name of ["Door open", "new_room", "f17", "constructor", "prototype", "hero_view"]) {
    const result = prepareStateBinding(source, { kind: "flag", num: 17, name });
    assert.ok("error" in result);
    assert.equal(result.error.field, "name");
  }
  for (const [kind, num] of [
    ["flag", 15],
    ["flag", 16],
    ["variable", 26],
    ["variable", 256],
    ["variable", ""],
  ] as const) {
    const result = prepareStateBinding(source, { kind, num, name: "door_open" });
    assert.ok("error" in result);
    assert.equal(result.error.field, "number");
  }
  assert.deepEqual(prepareStateBinding(source, { kind: "flag", num: 17, name: " door_open " }), {
    content:
      '{"hero_view":{"kind":"view","num":16},"found_key":{"kind":"flag","num":16},"door_open":{"kind":"flag","num":17}}',
  });
});
