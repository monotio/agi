/** Play rewind restores native sources while authoring materials remain in the saved project. */
import type { ProjectContent } from "../../../src/authoring/projectContent.ts";
import { checkProjectDocumentKey } from "../../../src/authoring/projectDocumentKey.ts";
export function historyProjectDocuments(
  recorded: Readonly<Record<string, ProjectContent>>,
  saved: Readonly<Record<string, ProjectContent>>,
): Readonly<Record<string, ProjectContent>> {
  const authoring = Object.fromEntries(
    Object.entries(saved).filter(([key]) => checkProjectDocumentKey(key).type === "metadata"),
  );
  return { ...authoring, ...recorded };
}
