/**
 * The message a creator is writing to the Agent. A game that opens again, as after Take back, gets
 * a new panel. The draft waits here for it, per game, for as long as the page is open.
 */
import { ref, shallowRef } from "vue";
import type { ProjectId } from "../../../src/gameIdentity.ts";
import type { ReplyFormatter } from "./workspaceAgent.ts";

function emptyDraft() {
  return {
    input: ref(""),
    readOnly: ref(false),
    taskContext: ref(""),
    formatReply: shallowRef<ReplyFormatter>(),
    contexts: ref<string[]>([]),
  };
}

const waiting = new Map<ProjectId, ReturnType<typeof emptyDraft>>();

export function takeDraft(project: ProjectId | undefined): ReturnType<typeof emptyDraft> {
  const draft = project && waiting.get(project);
  if (!draft) return emptyDraft();
  waiting.delete(project);
  return draft;
}

export function keepDraft(
  project: ProjectId | undefined,
  draft: ReturnType<typeof emptyDraft>,
): void {
  if (project && draft.input.value.trim()) waiting.set(project, draft);
}
