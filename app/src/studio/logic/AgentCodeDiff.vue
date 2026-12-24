<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, useTemplateRef, watch } from "vue";
import { monaco } from "./monacoLanguage.ts";
import { CODE_THEME } from "./monacoTheme.ts";
const props = defineProps<{
  before: string;
  after: string;
  /** Show the two texts in columns: `before` on the left, `after` on the right. */
  sideBySide?: boolean;
}>();
const host = useTemplateRef("host");
let editor: monaco.editor.IStandaloneDiffEditor | undefined;
let viewModel: monaco.editor.IDiffEditorViewModel | undefined;
let original: monaco.editor.ITextModel | undefined;
let modified: monaco.editor.ITextModel | undefined;
/** As high as the changed lines, so a short change shows whole. A long one scrolls in the box. */
const height = ref<number>();
function fit(): void {
  if (editor?.getLineChanges()) height.value = editor.getModifiedEditor().getContentHeight();
}
onMounted(() => {
  original = monaco.editor.createModel(props.before, "plaintext");
  modified = monaco.editor.createModel(props.after, "plaintext");
  editor = monaco.editor.createDiffEditor(host.value!, {
    theme: CODE_THEME,
    readOnly: true,
    renderSideBySide: props.sideBySide,
    // The caller decides between columns and one column, so the headings always match.
    useInlineViewWhenSpaceIsLimited: false,
    automaticLayout: true,
    editContext: false,
    minimap: { enabled: false },
    fontSize: 12,
    scrollBeyondLastLine: false,
    // At its end the box hands the wheel on, so the review keeps scrolling.
    scrollbar: { alwaysConsumeMouseWheel: false },
    wordWrap: "on",
    renderOverviewRuler: false,
    hideUnchangedRegions: {
      enabled: true,
      contextLineCount: 1,
      minimumLineCount: 2,
      revealLineCount: 5,
    },
    lineNumbers: "off",
  });
  viewModel = editor.createViewModel({ original, modified });
  editor.setModel(viewModel);
  editor.getModifiedEditor().onDidContentSizeChange(fit);
  editor.onDidUpdateDiff(() => {
    fit();
    const first = editor?.getLineChanges()?.[0];
    if (first)
      editor?.getModifiedEditor().revealLineInCenter(Math.max(1, first.modifiedStartLineNumber));
  });
});
watch(
  () => props.sideBySide,
  (value) => editor?.updateOptions({ renderSideBySide: value }),
);
watch(
  () => props.before,
  (value) => original?.setValue(value),
);
watch(
  () => props.after,
  (value) => modified?.setValue(value),
);
onBeforeUnmount(() => {
  editor?.setModel(null);
  // Monaco defers releasing its view-model reference. Cancel the pending diff before
  // disposing text models so a late worker reply cannot read removed models.
  viewModel?.dispose();
  editor?.dispose();
  original?.dispose();
  modified?.dispose();
});
</script>
<template>
  <div
    ref="host"
    class="agent-code-diff"
    :style="height === undefined ? undefined : { '--change-height': `${height}px` }"
    data-testid="agent-code-diff"
    aria-label="Source changes"
  ></div>
</template>
<style scoped>
.agent-code-diff {
  box-sizing: content-box;
  height: min(var(--change-height, 112px), 320px, 45vh);
  min-width: 0;
  border: 1px solid var(--hairline);
}
</style>
