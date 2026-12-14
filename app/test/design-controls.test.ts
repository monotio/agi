import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const root = new URL("..", import.meta.url).pathname;
const sourceRoot = join(root, "src");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (entry.name.endsWith(".vue")) out.push(path);
  }
  return out;
}

const vueFiles = walk(sourceRoot).map((path) => ({
  path: relative(root, path),
  source: readFileSync(path, "utf8"),
}));

test("choice controls everywhere use the shared sunken picker shell", () => {
  const raw = vueFiles
    .filter(({ path, source }) => path !== "src/ui/UiSelect.vue" && source.includes("<select"))
    .map(({ path }) => path);
  assert.deepEqual(raw, []);
});

test("Studio and settings text fields use the shared sunken input shell", () => {
  const owned = [
    "src/studio/StudioWalkPanel.vue",
    "src/studio/creative/ImageCelSheet.vue",
    "src/studio/workspace/LaunchEditor.vue",
    "src/studio/workspace/SoundPanel.vue",
    "src/studio/workspace/ItemRoomPicker.vue",
    "src/studio/workspace/WordsEditor.vue",
    "src/studio/workspace/PartsList.vue",
    "src/studio/workspace/GuidedAdd.vue",
    "src/studio/workspace/TableEditor.vue",
    "src/studio/workspace/SentenceFields.vue",
    "src/studio/workspace/ChangeNumberDialog.vue",
    "src/studio/workspace/LogicEditor.vue",
    "src/home/LocalProjectForm.vue",
    "src/saves/SaveFilesDialog.vue",
    "src/references/ReferenceUpload.vue",
  ];
  const failures: string[] = [];
  for (const path of owned) {
    const source = readFileSync(join(root, path), "utf8");
    if (source.includes("<textarea")) failures.push(`${path}: textarea`);
    for (const match of source.matchAll(/<input\b[^>]*>/gs)) {
      const tag = match[0];
      const type = /\btype="([^"]+)"/.exec(tag)?.[1] ?? "text";
      if (!["checkbox", "radio", "file", "range"].includes(type))
        failures.push(`${path}: input type ${type}`);
    }
  }
  assert.deepEqual(failures, []);
});

test("Studio chrome uses shared key caps and stays below toast layering", () => {
  for (const path of ["src/studio/StudioToolRail.vue", "src/studio/view/ViewToolRail.vue"]) {
    assert.equal(readFileSync(join(root, path), "utf8").includes("<kbd"), false, path);
  }
  const logic = readFileSync(join(root, "src/studio/workspace/LogicEditor.vue"), "utf8");
  assert.equal(/z-index:\s*60\b/.test(logic), false);
});

test("Studio feedback and folding use the shared primitives", () => {
  const bannerFiles = [
    "src/studio/StudioBarNotice.vue",
    "src/studio/StudioStatusNotice.vue",
    "src/home/GameDownloadDialog.vue",
    "src/home/SetupPanel.vue",
  ];
  for (const path of bannerFiles) {
    const source = readFileSync(join(root, path), "utf8");
    assert.equal(source.includes("UiBanner"), true, path);
  }
  const workspaceCss = readFileSync(join(root, "src/studio/workspace/workspace.css"), "utf8");
  assert.equal(workspaceCss.includes("p.workspace-error"), true);

  const launch = readFileSync(join(root, "src/studio/workspace/LaunchEditor.vue"), "utf8");
  assert.equal(launch.includes("<UiTabs"), true);
  assert.equal(launch.includes("launch-pill"), false);

  for (const path of [
    "src/studio/creative/ImageCelSheet.vue",
    "src/studio/workspace/PartsList.vue",
    "src/studio/workspace/SoundPanel.vue",
    "src/studio/StudioWalkPanel.vue",
    "src/studio/workspace/WordsEditor.vue",
  ]) {
    const source = readFileSync(join(root, path), "utf8");
    assert.equal(source.includes('variant="inline"'), true, path);
  }
});

test("secondary panels tokenize their spacing", () => {
  for (const path of [
    "src/references/ReferenceUpload.vue",
    "src/play/TouchControls.vue",
    "src/ui/ActionMenu.vue",
    "src/walkthrough/WalkthroughBar.vue",
    "src/authoring/SoundPreview.vue",
  ]) {
    const source = readFileSync(join(root, path), "utf8");
    const raw = [...source.matchAll(/(?:gap|margin|padding)(?:-[a-z]+)?\s*:[^;}]*\b\d+px\b/g)].map(
      (match) => match[0],
    );
    assert.deepEqual(raw, [], path);
  }
});
