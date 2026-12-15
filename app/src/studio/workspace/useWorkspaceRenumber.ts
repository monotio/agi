/** The Change number dialog's validation, restart choice and coordinated resource move. */
import { computed, ref, shallowRef, watch } from "vue";
import { diffProjectDocuments } from "../../../../src/authoring/projectContent.ts";
import type { prepareProjectRenumber } from "../../../../src/authoring/projectRenumber.ts";
import type { ProjectSnapshot } from "../../../../src/authoring/projectModel.ts";
import type { EngineApi } from "../../engine/engineContext.ts";
import type { createWorkspaceEditor } from "../../shell/workspaceEditor.ts";
import { renumberLaunch } from "./changeNumberLaunch.ts";
import type { useWorkspaceSession } from "./useWorkspaceSession.ts";
import type { useWorkspaceParts } from "./useWorkspaceParts.ts";
import type { useWorkspaceLaunches } from "./useWorkspaceLaunches.ts";

export function useWorkspaceRenumber(input: {
  engine: EngineApi;
  editor: ReturnType<typeof createWorkspaceEditor>;
  project: ReturnType<typeof useWorkspaceSession>;
  parts: Pick<ReturnType<typeof useWorkspaceParts>, "openPart">;
  launches: Pick<ReturnType<typeof useWorkspaceLaunches>, "selectedRoom">;
}) {
  const { engine, editor, project, parts, launches } = input;
  const numberDialog = ref(false);
  const numberResource = ref("");
  const numberSnapshot = shallowRef<ProjectSnapshot>();
  const numberError = ref("");
  const numberRestart = ref(false);
  let numberConnection: ReturnType<typeof project.getConnection>;
  watch(project.session, () => {
    if (project.ownsConnection(numberConnection)) return;
    numberDialog.value = false;
    numberSnapshot.value = undefined;
    numberConnection = undefined;
  });
  const numberedPart = computed(() =>
    /^(logic|picture|view|sound):\d+$/.test(editor.selected.value ?? "")
      ? editor.selected.value
      : undefined,
  );
  function changeNumber(): void {
    const active = project.getConnection();
    if (!active || !numberedPart.value || project.editingPaused.value || project.actionBusy.value)
      return;
    numberResource.value = numberedPart.value;
    numberConnection = active;
    numberSnapshot.value = active.owner.workingSnapshot();
    numberError.value = "";
    numberRestart.value = false;
    numberDialog.value = true;
  }
  async function applyNumber(
    plan: Extract<ReturnType<typeof prepareProjectRenumber>, { ok: true }>,
    restart: boolean,
  ): Promise<void> {
    const active = numberConnection;
    const snapshot = numberSnapshot.value;
    if (
      !project.ownsConnection(active) ||
      project.actionBusy.value ||
      project.editingPaused.value ||
      !numberDialog.value ||
      !snapshot
    )
      return;
    const { owner } = active;
    const resource = numberResource.value;
    const finish = project.beginAction(active);
    numberError.value = "";
    try {
      if (plan.key === resource) {
        numberDialog.value = false;
        return;
      }
      await project.flushWriteBuffers(active);
      if (!project.ownsConnection(active) || project.editingPaused.value) return;
      if (diffProjectDocuments(snapshot.documents(), owner.workingSnapshot().documents()).length) {
        numberError.value = "This part changed. Open Change number again.";
        return;
      }
      const changes = diffProjectDocuments(owner.model.capture().documents(), plan.documents);
      const launch = renumberLaunch({
        key: resource,
        targetKey: plan.key,
        selectedRoom: launches.selectedRoom.value,
        actionRoom: editor.actionRoom.value,
        currentRoom: engine.roomMap.currentRoom.value,
        beginning: editor.actionBeginning.value,
      });
      const saveUpdate = project.prepareUpdateSave(active, { from: resource, to: plan.key });
      const result = await owner.update(changes, restart, restart ? launch : undefined, {
        key: resource,
        number: Number(plan.key.split(":")[1]),
      });
      if (!project.ownsConnection(active)) return;
      if (!["committed", "unchanged"].includes(result.status)) {
        numberRestart.value = result.status === "restartRequired";
        const reason = "reason" in result && typeof result.reason === "string" ? result.reason : "";
        numberError.value = numberRestart.value
          ? reason
            ? `${reason.replace(/[.]+$/, "")}. Choose Update and restart.`
            : "The game needs a fresh room. Choose Update and restart."
          : reason ||
            (result.diagnostics.find((entry) => entry.severity === "error")?.message ??
              "The change could not apply. Try again.");
        return;
      }
      try {
        await project.saveRenumber(active, async () => {
          await saveUpdate();
          if (!project.ownsConnection(active)) return;
          project.draftChanged(true);
          const moveTab = (key: string) => (key === resource ? plan.key : key);
          editor.tabs.value = [...new Set(editor.tabs.value.map(moveTab))];
          editor.retained.value = [...new Set(editor.retained.value.map(moveTab))];
          project.editorEpoch.value++;
          project.clearNativeTextCaches();
          project.placementPreviews.value = {};
          parts.openPart(plan.key);
          project.refresh();
          project.draftChanged(true);
        });
      } finally {
        if (project.ownsConnection(active)) {
          numberDialog.value = false;
          numberSnapshot.value = undefined;
          numberConnection = undefined;
        }
      }
    } catch (cause) {
      if (project.ownsConnection(active) && numberDialog.value)
        numberError.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      finish();
    }
  }
  return {
    numberDialog,
    numberResource,
    numberSnapshot,
    numberError,
    numberRestart,
    numberedPart,
    changeNumber,
    applyNumber,
  };
}
