import { effectScope, nextTick, ref } from "vue";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkspaceEditor } from "../src/shell/workspaceEditor.ts";
import { workspaceParts } from "../src/studio/host/workspaceParts.ts";

import type { EngineApi } from "../src/engine/engineContext.ts";
import { createCreateWorkspace, DOCKS_STORAGE_KEY } from "../src/shell/useCreateWorkspace.ts";

test("an unavailable Launch editor names a present cause and a recovery action", () => {
  const editor = createWorkspaceEditor({} as EngineApi);
  editor.actionRoom.value = 1;
  editor.requestLaunchEditor("edit");
  assert.equal(editor.error.value, "The Launch editor is still opening. Try again.");
});

function memoryStorage(seed: Record<string, string> = {}) {
  const data = new Map(Object.entries(seed));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
}

test("workspace split orientation defaults side by side on wide windows, stacked on narrow, and remembers each split ratio", () => {
  const storage = memoryStorage();
  const previousStorage = globalThis.localStorage;
  const previousWindow = globalThis.window;
  Object.assign(globalThis, { localStorage: storage });
  try {
    // Narrow viewport (or no window) defaults to stacked at 50%.
    Object.assign(globalThis, { window: { innerWidth: 1063 } });
    const narrow = createWorkspaceEditor({} as EngineApi);
    assert.equal(narrow.splitAxis.value, "vertical");
    assert.equal(narrow.effectiveSplit.value, 50);

    // Wide viewport (>= 1200px) defaults to side by side at 38%.
    Object.assign(globalThis, { window: { innerWidth: 1280 } });
    const wide = createWorkspaceEditor({} as EngineApi);
    assert.equal(wide.splitAxis.value, "horizontal");
    assert.equal(wide.effectiveSplit.value, 38);

    // Resizing side-by-side and stacked persist independently.
    wide.resize(44);
    assert.equal(storage.data.get("monotio_agi.workspaceSplit.horizontal"), "44");
    assert.equal(wide.effectiveSplit.value, 44);
    wide.setSplitAxis("vertical");
    assert.equal(storage.data.get("monotio_agi.workspaceSplitAxis"), "vertical");
    assert.equal(wide.effectiveSplit.value, 50);
    wide.resize(62);
    assert.equal(storage.data.get("monotio_agi.workspaceSplit.vertical"), "62");
    wide.setSplitAxis("horizontal");
    assert.equal(wide.effectiveSplit.value, 44);

    // Explicit stacked choice persists even on a wide window.
    wide.setSplitAxis("vertical");
    const reopened = createWorkspaceEditor({} as EngineApi);
    assert.equal(reopened.splitAxis.value, "vertical");
    assert.equal(reopened.effectiveSplit.value, 62);
    reopened.setSplitAxis("horizontal");
    assert.equal(reopened.effectiveSplit.value, 44);
  } finally {
    Object.assign(globalThis, { localStorage: previousStorage, window: previousWindow });
  }
});

test("a tablet held sideways puts the editor beside the game, upright stacks them, and a choice stays", () => {
  const previousStorage = globalThis.localStorage;
  const previousWindow = globalThis.window;
  const turned: ((event: { matches: boolean }) => void)[] = [];
  const query = "(pointer: coarse) and (orientation: landscape)";
  Object.assign(globalThis, {
    localStorage: memoryStorage(),
    window: {
      innerWidth: 1180,
      matchMedia: (media: string) => ({
        matches: media === query,
        addEventListener: (_: string, listener: (event: { matches: boolean }) => void) => {
          if (media === query) turned.push(listener);
        },
      }),
    },
  });
  try {
    const editor = createWorkspaceEditor({} as EngineApi);
    editor.open("logic:1");
    assert.equal(editor.splitAxis.value, "horizontal");
    assert.equal(editor.besideGame.value, true);
    for (const turn of turned) turn({ matches: false });
    assert.equal(editor.splitAxis.value, "vertical");
    assert.equal(editor.besideGame.value, false);
    editor.setSplitAxis("vertical");
    for (const turn of turned) turn({ matches: true });
    assert.equal(editor.splitAxis.value, "vertical");
  } finally {
    Object.assign(globalThis, { localStorage: previousStorage, window: previousWindow });
  }
});

test("workspaceParts orders ROOMS first and summarizes multi-room usage", () => {
  const groups = workspaceParts({
    keys: ["logic:0", "logic:1", "logic:2", "picture:1", "view:0", "sound:1"],
    rooms: [
      { room: 1, title: "Meadow", pictures: [1], resources: ["view:0"] },
      { room: 2, title: "Forest", pictures: [], resources: ["view:0"] },
    ],
    names: { "view:0": "Hero" },
    currentRoom: 1,
  });
  assert.deepEqual(
    groups.map((g) => g.label),
    [
      "ROOMS",
      "SHARED LOGIC",
      "PICTURES",
      "VIEWS",
      "SOUNDS",
      "OBJECTS",
      "WORDS",
      "GAME STATE",
      "TOOLS",
    ],
  );
  const view = groups.find((g) => g.label === "VIEWS")?.entries[0];
  assert.equal(view?.secondary, "2 rooms");
  assert.equal(view?.secondaryTitle, "Meadow · Room 1, Forest · Room 2");
  const pic = groups.find((g) => g.label === "PICTURES")?.entries[0];
  assert.equal(pic?.secondary, "Meadow · Room 1");
  assert.equal(pic?.secondaryTitle, undefined);
});

function workspace(
  storage: Pick<Storage, "getItem" | "setItem">,
  panelDock: (id: string) => "left" | "right" | undefined = () => undefined,
) {
  return createCreateWorkspace({ panelDock, storage });
}

test("a folded dock is remembered per viewer and survives unreadable storage", () => {
  const storage = memoryStorage();
  const ws = workspace(storage);
  assert.deepEqual({ ...ws.collapsed }, { left: false, right: false });
  ws.toggleDock("left");
  assert.equal(storage.data.get(DOCKS_STORAGE_KEY), '{"left":true,"right":false}');
  // The next page load reads it back.
  assert.equal(workspace(storage).collapsed.left, true);
  // Corrupt text or a throwing store leaves both docks open, and a refused
  // write still folds the dock for this page.
  assert.deepEqual(
    { ...workspace(memoryStorage({ [DOCKS_STORAGE_KEY]: "{oops" })).collapsed },
    { left: false, right: false },
  );
  const blocked = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
  };
  const fallback = workspace(blocked);
  assert.equal(fallback.collapsed.right, false);
  fallback.toggleDock("right");
  assert.equal(fallback.collapsed.right, true);
});

test("showing a panel selects its tab and unfolds its dock", () => {
  const editor = createWorkspaceEditor({} as EngineApi);
  const off = editor.registerPanel({ id: "inspect", dock: "right", title: "Inspect", order: 1 });
  try {
    const storage = memoryStorage({ [DOCKS_STORAGE_KEY]: '{"left":false,"right":true}' });
    const ws = workspace(storage, (id) => editor.panelDock(id));
    ws.showPanel("inspect");
    assert.equal(ws.active.right, "inspect");
    assert.equal(ws.active.left, "world");
    assert.equal(ws.collapsed.right, false);
    assert.equal(ws.active.sheet, "inspect");
    // A panel nobody registered keeps the docks as they are.
    ws.showPanel("nope");
    assert.equal(ws.active.right, "inspect");
  } finally {
    off();
  }
});

test("the shell's default panels sit in their docks", () => {
  const editor = createWorkspaceEditor({} as EngineApi);
  assert.equal(editor.panelDock("world"), "left");
  assert.equal(editor.panelDock("agent"), "right");
});

test("panel replacement keeps one entry and an old disposer preserves its replacement", () => {
  const editor = createWorkspaceEditor({} as EngineApi);
  const first = editor.registerPanel({ id: "inspect", dock: "right", title: "First" });
  const second = editor.registerPanel({ id: "inspect", dock: "left", title: "Second" });
  first();
  assert.equal(editor.panelDock("inspect"), "left");
  second();
  assert.equal(editor.panelDock("inspect"), undefined);
});

test("unsaved edits download reports a browser download failure and retains buffers", async (t) => {
  const editor = createWorkspaceEditor({} as EngineApi);
  editor.unsavedEdits.value = () => ({ notes: "Pending typing" });
  t.mock.method(URL, "createObjectURL", () => {
    throw new Error("Browser refused the download");
  });
  await editor.downloadUnsavedEdits();
  assert.equal(
    editor.error.value,
    "Could not download unsaved edits: Browser refused the download. Try Download unsaved edits again.",
  );
  assert.equal(editor.unsavedEdits.value()["notes"], "Pending typing");
});

test("a chosen splitter width applies to VIEW and SOUND editors", () => {
  const editor = createWorkspaceEditor({} as EngineApi);
  editor.selected.value = "view:0";
  editor.resize(65);
  assert.equal(editor.effectiveSplit.value, 65);
  editor.selected.value = "sound:1";
  editor.resize(35);
  assert.equal(editor.effectiveSplit.value, 35);
});

test("Parts toggles temporarily beside the Agent and preserves the stored dock choice", () => {
  const storage = memoryStorage();
  const open = ref(false);
  const focus = ref(true);
  const temporary = ref(true);
  const ws = createCreateWorkspace({
    panelDock: () => undefined,
    storage,
    compactAgent: () => temporary.value,
    parts: { open, focus, phone: () => false },
  });
  ws.toggleParts();
  assert.equal(open.value, true);
  assert.equal(focus.value, false);
  assert.equal(storage.data.get(DOCKS_STORAGE_KEY), undefined);
  ws.toggleParts();
  assert.equal(open.value, false);
  assert.equal(storage.data.get(DOCKS_STORAGE_KEY), undefined);
  temporary.value = false;
  ws.toggleParts();
  assert.equal(ws.collapsed.left, true);
  const folded = storage.data.get(DOCKS_STORAGE_KEY);
  temporary.value = true;
  ws.toggleParts();
  assert.equal(open.value, true);
  temporary.value = false;
  ws.toggleParts();
  assert.equal(open.value, false);
  assert.equal(ws.collapsed.left, true);
  assert.equal(storage.data.get(DOCKS_STORAGE_KEY), folded);
});

test("closing the Agent restores the saved Parts setting after a resize, and a vanished rename stops holding it", async () => {
  const open = ref(false);
  const agent = ref(true);
  const compact = ref(true);
  const storage = memoryStorage();
  const ws = createCreateWorkspace({
    panelDock: () => undefined,
    storage,
    compactAgent: () => compact.value,
    agentOpen: () => agent.value,
    parts: { open, focus: ref(false), phone: () => false },
  });
  ws.toggleDock("left");
  const folded = storage.data.get(DOCKS_STORAGE_KEY);
  // The component's rule: renaming a room that is still listed holds Parts.
  const renaming = ref<number>();
  const rooms = ref([2]);
  const scope = effectScope();
  scope.run(() =>
    ws.holdParts(() => renaming.value !== undefined && rooms.value.includes(renaming.value)),
  );
  ws.toggleParts();
  assert.equal(open.value, true);
  compact.value = false;
  await nextTick();
  assert.equal(open.value, true);
  // Add a room, then close the Agent mid-rename: Parts stays for the naming.
  renaming.value = 2;
  agent.value = false;
  await nextTick();
  assert.equal(open.value, true);
  // Undo removes the room: the rename is gone and Parts follows the saved setting.
  rooms.value = [];
  await nextTick();
  assert.equal(open.value, false);
  assert.equal(storage.data.get(DOCKS_STORAGE_KEY), folded);
  // A hold still active when the page unmounts is released as well.
  open.value = true;
  rooms.value = [2];
  agent.value = true;
  await nextTick();
  agent.value = false;
  await nextTick();
  assert.equal(open.value, true);
  scope.stop();
  await nextTick();
  assert.equal(open.value, false);
  assert.equal(storage.data.get(DOCKS_STORAGE_KEY), folded);
});

test("naming a new room keeps Parts open when the Agent stayed closed", async () => {
  const open = ref(false);
  const agent = ref(false);
  const ws = createCreateWorkspace({
    panelDock: () => undefined,
    storage: memoryStorage(),
    agentOpen: () => agent.value,
    parts: { open, focus: ref(false), phone: () => true },
  });
  const renaming = ref<number>();
  const scope = effectScope();
  scope.run(() => ws.holdParts(() => renaming.value !== undefined));
  // Rooms + opens Parts on the phone so the new room is named in place.
  open.value = true;
  renaming.value = 2;
  await nextTick();
  // Enter names the room: Parts still shows the named room.
  renaming.value = undefined;
  await nextTick();
  assert.equal(open.value, true);
  // A rename that outlives an Agent opened and closed meanwhile restores the setting when it ends.
  renaming.value = 3;
  agent.value = true;
  await nextTick();
  agent.value = false;
  await nextTick();
  assert.equal(open.value, true);
  renaming.value = undefined;
  await nextTick();
  assert.equal(open.value, false);
  // Reopening the Agent before the rename ends cancels that pending restore.
  open.value = true;
  renaming.value = 4;
  agent.value = true;
  await nextTick();
  agent.value = false;
  await nextTick();
  agent.value = true;
  await nextTick();
  renaming.value = undefined;
  await nextTick();
  assert.equal(open.value, true);
  scope.stop();
});

test("the missing-room action starts once from the beginning without changing the room's launch preference", async () => {
  const editor = createWorkspaceEditor({} as EngineApi);
  editor.actionRoom.value = 3;
  editor.selectedLaunch.value = "carry";
  editor.selectLaunch.value = async () => {
    assert.fail("a notice must not save a preference");
  };
  const calls: unknown[][] = [];
  editor.update.value = async (...args) => {
    calls.push(args);
  };
  await editor.startFromBeginning();
  assert.deepEqual(calls, [[true, "beginning"]]);
  assert.equal(editor.selectedLaunch.value, "carry");
  assert.equal(editor.actionRoom.value, 3);
});

test("legacy workspaceSplit restores to the previously saved axis, closing the last tab exits Focus, and toggleParts leaves Focus", () => {
  const previousStorage = globalThis.localStorage;
  const previousWindow = globalThis.window;
  try {
    // Legacy horizontal user keeps their saved side-by-side ratio after upgrade,
    // even if they toggle to Stacked before reloading without dragging the splitter.
    const horizStorage = memoryStorage({
      "monotio_agi.workspaceSplit": "46",
      "monotio_agi.workspaceSplitAxis": "horizontal",
    });
    Object.assign(globalThis, {
      localStorage: horizStorage,
      window: { innerWidth: 1280 },
    });
    const legacyHoriz = createWorkspaceEditor({} as EngineApi);
    assert.equal(legacyHoriz.splitAxis.value, "horizontal");
    assert.equal(legacyHoriz.effectiveSplit.value, 46);
    assert.equal(horizStorage.data.get("monotio_agi.workspaceSplit.horizontal"), "46");
    assert.equal(horizStorage.data.has("monotio_agi.workspaceSplit"), false);
    legacyHoriz.setSplitAxis("vertical");
    const reloadedAfterToggle = createWorkspaceEditor({} as EngineApi);
    assert.equal(reloadedAfterToggle.splitAxis.value, "vertical");
    assert.equal(reloadedAfterToggle.effectiveSplit.value, 50);
    reloadedAfterToggle.setSplitAxis("horizontal");
    assert.equal(reloadedAfterToggle.effectiveSplit.value, 46);

    // Legacy vertical user keeps their saved stacked ratio after upgrade.
    Object.assign(globalThis, {
      localStorage: memoryStorage({
        "monotio_agi.workspaceSplit": "60",
        "monotio_agi.workspaceSplitAxis": "vertical",
      }),
      window: { innerWidth: 1280 },
    });
    const legacyVert = createWorkspaceEditor({} as EngineApi);
    assert.equal(legacyVert.splitAxis.value, "vertical");
    assert.equal(legacyVert.effectiveSplit.value, 60);

    // Closing the last open tab exits Focus mode.
    legacyHoriz.open("logic:1");
    legacyHoriz.toggleFocus();
    assert.equal(legacyHoriz.focus.value, true);
    legacyHoriz.close("logic:1");
    assert.equal(legacyHoriz.selected.value, undefined);
    assert.equal(legacyHoriz.focus.value, false);

    // toggleParts from Focus exits Focus and reveals Parts in a single click (even if left dock was folded).
    const partsOpen = ref(false);
    const ws = createCreateWorkspace({
      panelDock: () => undefined,
      storage: memoryStorage(),
      compactAgent: () => false,
      agentOpen: () => false,
      parts: { open: partsOpen, focus: legacyHoriz.focus, phone: () => false },
    });
    ws.toggleDock("left");
    assert.equal(ws.collapsed.left, true);
    legacyHoriz.open("logic:1");
    legacyHoriz.toggleFocus();
    assert.equal(legacyHoriz.focus.value, true);
    ws.toggleParts();
    assert.equal(legacyHoriz.focus.value, false);
    assert.equal(partsOpen.value, false);
    assert.equal(ws.collapsed.left, false);
  } finally {
    Object.assign(globalThis, { localStorage: previousStorage, window: previousWindow });
  }
});
