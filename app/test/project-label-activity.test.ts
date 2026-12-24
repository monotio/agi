import assert from "node:assert/strict";
import { test } from "node:test";
import { computed, createApp, reactive, ref } from "vue";
import { engineKey, type EngineApi } from "../src/engine/engineContext.ts";
import { useProjectLabels } from "../src/shell/useProjectLabels.ts";
import { numberedLabel } from "../../src/logic/numberedLabels.ts";

function labelsOf(engine: EngineApi) {
  const app = createApp({});
  app.provide(engineKey, engine);
  return app.runWithContext(useProjectLabels);
}

test("Play labels read authored names without requesting room analysis", () => {
  let reads = 0;
  const state = reactive({ patchTick: 0, profile: "2.936" });
  const documents = {
    world: JSON.stringify({ rooms: { "1": { title: "Meadow" } } }),
    "picture:5": "# Clearing: room art\nend",
  };
  const analysisStatus = ref("idle");
  const engine = {
    state,
    getProjectSession: () => ({ workingSnapshot: () => ({ documents: () => documents }) }),
    roomMap: {
      analysisStatus,
      resources: computed(() => {
        reads++;
        return { shared: new Set(), scans: new Map([[2, { pictures: [5] }]]) };
      }),
      graph: computed(() => ({ nodes: [{ room: 2, title: "Room 2" }] })),
    },
  } as unknown as EngineApi;
  const labels = labelsOf(engine);
  assert.equal(numberedLabel("room", 1, labels.value, "row"), "Meadow · Room 1");
  assert.equal(reads, 0, "the Play heading must not request a resource scan");
  documents.world = JSON.stringify({ rooms: { "1": { title: "Garden" } } });
  state.patchTick++;
  assert.equal(numberedLabel("room", 1, labels.value, "row"), "Garden · Room 1");
  assert.equal(reads, 0);
  analysisStatus.value = "resolved";
  assert.equal(numberedLabel("room", 2, labels.value, "row"), "Clearing · Room 2");
  assert.equal(reads, 1, "labels can use the room analysis requested by an activity");
});

test("Create names a room from its own LOGIC until the room analysis answers", () => {
  const documents = {
    bindings: JSON.stringify({
      v50: { kind: "variable", num: 50 },
      clearing_pic: { kind: "picture", num: 5 },
      cellar_pic: { kind: "picture", num: 6 },
    }),
    "logic:2": "if (isset(f5)) {\n  assignn(v50, clearing_pic);\n  draw.pic(v50);\n}",
    "picture:5": "# Clearing: room art\nend",
    "picture:6": "# Cellar: room art\nend",
  };
  const analysisStatus = ref("pending");
  const resources = ref({
    shared: new Set([0]),
    scans: new Map<number, { pictures: number[] }>(),
  });
  const engine = {
    state: reactive({ patchTick: 0, profile: "2.936" }),
    getProjectSession: () => ({ workingSnapshot: () => ({ documents: () => documents }) }),
    roomMap: {
      analysisStatus,
      resources,
      graph: computed(() => ({ nodes: [{ room: 2, title: "Room 2" }] })),
    },
  } as unknown as EngineApi;
  const labels = labelsOf(engine);
  assert.equal(numberedLabel("room", 2, labels.value, "row"), "Clearing · Room 2");
  resources.value = { shared: new Set([0]), scans: new Map([[2, { pictures: [6] }]]) };
  analysisStatus.value = "resolved";
  assert.equal(numberedLabel("room", 2, labels.value, "row"), "Cellar · Room 2");
  resources.value = { shared: new Set([0, 2]), scans: new Map() };
  assert.equal(numberedLabel("room", 2, labels.value, "row"), "Room 2");
});
