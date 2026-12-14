/** The Change number dialog's validation, restart choice and coordinated resource move. */
import { computed, ref, shallowRef } from "vue";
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
  parts: ReturnType<typeof useWorkspaceParts>;
  launches: ReturnType<typeof useWorkspaceLaunches>;
}) {
  const { engine, editor, project, parts, launches } = input;
  const numberDialog = ref(false);
  const numberResource = ref("");
  const numberSnapshot = shallowRef<ProjectSnapshot>();
  const numberError = ref("");
  const numberRestart = ref(false);
  const numberedPart = computed(() =>
    /^(logic|picture|view|sound):\d+$/.test(editor.selected.value ?? "")
      ? editor.selected.value
      : undefined,
  );
  function changeNumber(): void {
    if (!project.session.value || !numberedPart.value) return;
    numberResource.value = numberedPart.value;
    numberSnapshot.value = project.session.value.workingSnapshot();
    numberError.value = "";
    numberRestart.value = false;
    numberDialog.value = true;
  }
  async function applyNumber(
    plan: Extract<ReturnType<typeof prepareProjectRenumber>, { ok: true }>,
    restart: boolean,
  ): Promise<void> {
    const session = project.session.value;
    if (
      !session ||
      project.actionBusy.value ||
      project.writeConflict.value ||
      !numberSnapshot.value
    )
      return;
    project.actionBusy.value = true;
    numberError.value = "";
    try {
      if (plan.key === numberResource.value) {
        numberDialog.value = false;
        return;
      }
      await project.flushWriteBuffers();
      if (project.session.value !== session) return;
      if (
        diffProjectDocuments(
          numberSnapshot.value.documents(),
          session.workingSnapshot().documents(),
        ).length
      ) {
        numberError.value = "This part changed. Open Change number again.";
        return;
      }
      const changes = diffProjectDocuments(session.model.capture().documents(), plan.documents);
      const launch = renumberLaunch({
        key: numberResource.value,
        targetKey: plan.key,
        selectedRoom: launches.selectedRoom.value,
        actionRoom: editor.actionRoom.value,
        currentRoom: engine.roomMap.currentRoom.value,
        beginning: editor.actionBeginning.value,
      });
      const result = await session.update(changes, restart, restart ? launch : undefined, {
        key: numberResource.value,
        number: Number(plan.key.split(":")[1]),
      });
      if (project.session.value !== session) return;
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
      await session.drafts().clear();
      await session.flush();
      project.clearDraftOverlay();
      editor.tabs.value = editor.tabs.value.map((key) =>
        key === numberResource.value ? plan.key : key,
      );
      project.editorEpoch.value++;
      project.clearNativeTextCaches();
      project.placementPreviews.value = {};
      parts.openPart(plan.key);
      numberDialog.value = false;
      project.refresh();
      project.draftChanged(true);
    } catch (cause) {
      numberError.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      project.actionBusy.value = false;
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
