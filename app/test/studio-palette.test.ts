import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { effectScope, nextTick, ref } from "vue";
import { DEFAULT_V2_PROFILE } from "../../src/runtime/profile.ts";
import { commandTimeline } from "../../src/studio/pictureQuery.ts";
import { defaultValues, type StudioTool } from "../src/studio/studioTools.ts";
import { NO_UNLOCKS } from "../src/studio/studioLocks.ts";
import type { StudioLens } from "../src/studio/studioView.ts";
import { paletteContext, useStudioPalette } from "../src/studio/useStudioPalette.ts";
import { useStudioEditing } from "../src/studio/useStudioEditing.ts";
import { useStudioDraft } from "../src/studio/useStudioDraft.ts";
import { testRevision } from "./identity.ts";

const SOURCE = `# @item a "Art" art
vis 2
pri off
line 10,20 20,20
# @end
# @item b "Both" mixed
vis 3
pri 8
line 40,90 50,90
# @end
# @item w "Wall" walk
vis off
pri 0
line 70,130 80,130
# @end
end`;
function setup(lens: StudioLens, ids: string[]) {
  const scope = effectScope();
  const result = scope.run(() => {
    const tool = ref<StudioTool>("select");
    const view = ref(lens);
    const selectedId = ref<string | undefined>(ids[0]);
    const selected = ref(ids);
    const draft = useStudioDraft({
      base: { source: SOURCE, revision: testRevision("palette") },
      profile: DEFAULT_V2_PROFILE,
      lens: view,
      unlocks: NO_UNLOCKS,
    });
    const editing = useStudioEditing({
      draft,
      selectedId,
      itemIds: () => selected.value,
      frozen: () => false,
      selectItems: (ids) => {
        selected.value = [...ids];
        selectedId.value = ids[0];
      },
    });
    const current = ref(defaultValues(lens));
    const busy = ref(false);
    const drew = ref(ids.length > 0);
    const palette = useStudioPalette({
      tool,
      lens: view,
      selected: () => selected.value.length > 0,
      timeline: () => commandTimeline(draft.document.value),
      editing,
      current,
      setValues: (patch) => {
        current.value = { ...current.value, ...patch };
      },
      busy: () => busy.value,
      drew: () => drew.value,
      frozen: () => false,
    });
    return { palette, draft, editing, current, tool, busy, drew };
  })!;
  return { ...result, stop: () => scope.stop() };
}
describe("palette context", () => {
  for (const lens of ["visual", "priority"] as const) {
    for (const selected of [false, true]) {
      it(`${lens}, selection ${selected}: each tool exposes its usable values`, () => {
        // Drawing, and picking up a colour to draw with, are about the next shape.
        for (const tool of ["line", "rect", "polygon", "fill", "brush", "pipette"] as const)
          assert.deepEqual(paletteContext(tool, lens, selected), { action: "draw", lens });
        // Every other tool works on the selection while there is one.
        for (const tool of ["select", "point", "hand", "walk", "door", "edge"] as const)
          assert.deepEqual(paletteContext(tool, lens, selected), {
            action: selected ? "recolour" : "draw",
            lens,
          });
      });
    }
  }
});
for (const [lens, ids, patch] of [
  ["visual", ["a", "b"], { visual: 4 }],
  ["priority", ["b"], { priority: 10 }],
  // The Priority lens recolours a control line too: the wall becomes water.
  ["priority", ["w"], { priority: 3 }],
] as const) {
  it(`${lens}: recolours the selection in one reversible step and leaves drawing values alone`, () => {
    const s = setup(lens, [...ids]);
    try {
      const before = s.draft.source.value;
      const drawing = { ...s.current.value };
      s.palette.choose(patch);
      assert.notEqual(s.draft.source.value, before);
      assert.equal(s.draft.history.value.past.length, 1);
      const at = lens === "visual" ? "visual" : "priority";
      const expected = lens === "visual" ? 4 : patch.priority;
      for (const [id, x, y] of [
        ["a", 10, 20],
        ["b", 40, 90],
        ["w", 70, 130],
      ] as const)
        if ((ids as readonly string[]).includes(id))
          assert.equal(s.draft.compiled.value[at][y * 160 + x], expected);
      assert.deepEqual(s.current.value, drawing);
      assert.equal(s.editing.undo(), true);
      assert.equal(s.draft.source.value, before);
    } finally {
      s.stop();
    }
  });
}
it("a colour chosen with the drawn shape still selected says it is for the next one", async () => {
  const s = setup("visual", ["a"]);
  const said = () => s.editing.notice.value?.text;
  try {
    s.tool.value = "line";
    const before = s.draft.source.value;
    s.palette.choose({ visual: 14 });
    assert.equal(s.draft.source.value, before);
    assert.equal(said(), "Your next line is yellow. Press Select to change the one you drew.");
    s.palette.choose({ visual: null });
    assert.equal(
      said(),
      "Your next line draws no colour. Press Select to change the one you drew.",
    );
    // Once the next line begins, its tool's hint is due, and the line takes the colour itself.
    s.busy.value = true;
    await nextTick();
    assert.equal(said(), undefined);
    s.palette.choose({ visual: 4 });
    assert.equal(said(), undefined);
    s.busy.value = false;
    s.palette.choose({ visual: 2 });
    assert.match(said() ?? "", /^Your next line is green\./);
    // The selected shape is another tool's work: there is no fill to speak of.
    s.tool.value = "fill";
    s.drew.value = false;
    await nextTick();
    s.palette.choose({ visual: 9 });
    assert.equal(said(), undefined);
    assert.equal(s.current.value.visual, 9);
    s.tool.value = "line";
    s.drew.value = true;
    s.palette.choose({ visual: 2 });
    s.tool.value = "select";
    await nextTick();
    assert.equal(said(), undefined);
  } finally {
    s.stop();
  }
  const alone = setup("priority", []);
  try {
    alone.tool.value = "rect";
    alone.palette.choose({ priority: 10 });
    assert.equal(alone.editing.notice.value, null, "nothing is selected to change");
  } finally {
    alone.stop();
  }
});
it("recolours a combined group as one step", () => {
  const s = setup("visual", ["a", "b"]);
  try {
    assert.equal(s.editing.combine("Pair"), true);
    const before = s.draft.source.value;
    s.palette.choose({ visual: 4 });
    assert.notEqual(s.draft.source.value, before);
    assert.equal(s.draft.history.value.past.length, 2);
    assert.equal(s.draft.compiled.value.visual[20 * 160 + 10], 4);
    assert.equal(s.draft.compiled.value.visual[90 * 160 + 40], 4);
    s.editing.undo();
    assert.equal(s.draft.source.value, before);
  } finally {
    s.stop();
  }
});
for (const [lens, ids, patch, message] of [
  ["visual", ["a", "w"], { visual: 4 }, "Wall has no colour yet. Select it alone to give it one."],
  [
    "priority",
    ["a", "b"],
    { priority: 10 },
    "Art has no priority yet. Select it alone to give it one.",
  ],
] as const) {
  it(`${lens}: refuses the whole selection when an item lacks that kind of colour`, () => {
    const s = setup(lens, [...ids]);
    try {
      const before = s.draft.source.value;
      s.palette.choose(patch);
      assert.equal(s.draft.source.value, before);
      assert.equal(s.draft.history.value.past.length, 0);
      assert.equal(s.editing.notice.value?.text, message);
    } finally {
      s.stop();
    }
  });
}
it("with nothing selected a colour is the next shape's, whichever tool is held", () => {
  const s = setup("visual", []);
  try {
    s.palette.choose({ visual: 4 });
    assert.equal(s.current.value.visual, 4);
    s.tool.value = "brush";
    s.palette.choose({ visual: 2 });
    assert.equal(s.current.value.visual, 2);
    assert.equal(s.draft.history.value.past.length, 0);
  } finally {
    s.stop();
  }
});

it("one shape loses its colour to Off and takes the next colour picked", () => {
  const s = setup("visual", ["a"]);
  try {
    s.palette.choose({ visual: null });
    assert.equal(s.draft.compiled.value.visual[20 * 160 + 10], 15);
    assert.equal(s.palette.values.value.visual, null);
    s.palette.choose({ visual: 4 });
    assert.equal(s.draft.compiled.value.visual[20 * 160 + 10], 4);
    assert.equal(s.draft.history.value.past.length, 2);
  } finally {
    s.stop();
  }
});
it("one shape takes its first priority, or its first colour, from the row", () => {
  for (const [lens, id, patch, at] of [
    ["priority", "a", { priority: 10 }, 20 * 160 + 10],
    ["visual", "w", { visual: 4 }, 130 * 160 + 70],
  ] as const) {
    const s = setup(lens, [id]);
    try {
      assert.equal(s.palette.values.value[lens], null);
      s.palette.choose(patch);
      assert.equal(s.draft.compiled.value[lens][at], Object.values(patch)[0]);
      assert.equal(s.draft.history.value.past.length, 1);
      assert.equal(s.editing.notice.value, null);
    } finally {
      s.stop();
    }
  }
});
it("the current selection colour creates no extra History step", () => {
  const s = setup("visual", ["a"]);
  try {
    s.palette.choose({ visual: 2 });
    assert.equal(s.draft.history.value.past.length, 0);
  } finally {
    s.stop();
  }
});
it("loose drawing commands ask for a shape instead of silently ignoring a colour", () => {
  const s = setup("visual", ["loose"]);
  try {
    s.palette.choose({ visual: 4 });
    assert.equal(s.draft.history.value.past.length, 0);
    assert.equal(s.editing.notice.value?.text, "Select a shape in Items to recolour it.");
  } finally {
    s.stop();
  }
});
