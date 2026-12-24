import { projectDocumentId } from "../../../src/authoring/projectContent.ts";
import { readProjectHistory } from "../../../src/authoring/projectHistoryCodec.ts";
import {
  BASE_FIELDS,
  readProjectRecovery,
  writeProjectRecovery,
  type PortableProjectRecovery,
} from "../../../src/authoring/projectRecoveryCodec.ts";
import { sha256Hex } from "../../../src/crypto.ts";
import { documentLabel } from "../../../src/logic/numberedLabels.ts";
import { generationOf, readProjectDraftSnapshot } from "./gameStorage.ts";
import type { CachedGameData } from "./gameTypes.ts";
import { capturePartDraftRecovery, type PartDraftJournalReader } from "./projectPartDrafts.ts";
import { recoveryBaseOf } from "./projectRecoveryBase.ts";
import { hasProjectSaveJournal } from "./projectSaveJournal.ts";
import { inspectEditableProject, storedSessionDocuments } from "./projectWorkspaceSource.ts";

function acceptedDocuments(data: CachedGameData) {
  const inspection = inspectEditableProject(data);
  const history =
    data.projectHistory === undefined
      ? { cursor: null, commits: [], blobs: {} }
      : readProjectHistory(data.projectHistory, sha256Hex);
  return { documents: storedSessionDocuments(data, inspection, history), history };
}

/** A matching envelope becomes per-part rows in the new project's creation transaction. */
export function prepareImportedPartDraft(data: CachedGameData) {
  if (data.recoveryDraft === undefined) return undefined;
  const { base, recovery } = readProjectRecovery(data.recoveryDraft);
  const expected = recoveryBaseOf(data);
  if (!BASE_FIELDS.every((field) => base[field] === expected[field])) return undefined;
  return { baseImage: projectDocumentId(acceptedDocuments(data).documents, sha256Hex), recovery };
}

export interface DraftBackupCapture {
  readonly recovery?: PortableProjectRecovery;
  readonly warning?: string;
  readonly verify?: () => Promise<string | undefined>;
}

const changedDraftBackup =
  "Drafts changed in this browser or another tab. Keep the originals and download again.";
const unreadableDraftBackup =
  "Drafts could not be checked. Keep this browser's project and download again.";
const unconfirmedDraftBackup =
  "Another tab may have newer drafts. Download the Project file from Create in the tab where you made the latest edits.";

/** An edit that waits is no part of the file: importing it would choose it over the game. */
function waitingDraftBackup(waiting: readonly string[]): string {
  const parts = new Intl.ListFormat("en", { type: "conjunction" }).format(
    waiting.map((key) => documentLabel(key)),
  );
  return waiting.length === 1
    ? `This file leaves out your unsaved edit to ${parts}, which waits for your choice. Open the project in Create to choose, or use Download unsaved edits there.`
    : `This file leaves out your unsaved edits to ${parts}, which wait for your choice. Open the project in Create to choose, or use Download unsaved edits there.`;
}

/** Call after journal replay to flag accepted updates left outside the offered body. */
export function projectSaveBackupWarning(project: CachedGameData["projectId"]): string | undefined {
  try {
    if (typeof localStorage !== "undefined" && hasProjectSaveJournal(localStorage, project))
      return "This file leaves out pending updates. Open the project in Create to recover them, then download again.";
  } catch {
    return "Pending updates could not be checked. Keep this browser's project and download again.";
  }
}

/** Home and Studio use the same read-only storage capture. Studio adds its pending buffers. */
export async function captureDraftBackup(
  offered: CachedGameData,
  lifetime: string,
  readOwner?: PartDraftJournalReader,
): Promise<DraftBackupCapture> {
  const pending = offered.recoveryDraft;
  const retained = pending === undefined ? {} : { recovery: pending };
  try {
    const base = recoveryBaseOf(offered);
    const sample = () =>
      capturePartDraftRecovery(
        offered.projectId,
        lifetime,
        async () => {
          const snapshot = await readProjectDraftSnapshot(offered.projectId);
          if (
            snapshot?.lifetime !== lifetime ||
            generationOf(snapshot.data) !== generationOf(offered)
          )
            return null;
          return snapshot;
        },
        (snapshot) => {
          const actual = recoveryBaseOf(snapshot.data);
          if (!BASE_FIELDS.every((field) => base[field] === actual[field])) return undefined;
          const { documents, history } = acceptedDocuments(snapshot.data);
          return { documents, history, image: projectDocumentId(documents, sha256Hex) };
        },
        readOwner,
      );
    const captured = await sample();
    if (captured === "unconfirmed") return { ...retained, warning: unconfirmedDraftBackup };
    if (captured === undefined) return { ...retained, warning: changedDraftBackup };
    const { recovery, receipts, waiting } = captured;
    const leftOut = waiting.length ? { warning: waitingDraftBackup(waiting) } : {};
    const verify = async () => {
      try {
        const latest = await sample();
        if (latest === "unconfirmed") return unconfirmedDraftBackup;
        return latest?.receipts === receipts ? undefined : changedDraftBackup;
      } catch {
        return unreadableDraftBackup;
      }
    };
    if (recovery.changes.length === 0) return { ...retained, ...leftOut, verify };
    if (pending !== undefined)
      return {
        ...retained,
        warning:
          "The project has two recovery copies. This download contains the earlier copy. Keep this browser's drafts.",
      };
    return { recovery: writeProjectRecovery(base, recovery), ...leftOut, verify };
  } catch {
    return { ...retained, warning: unreadableDraftBackup };
  }
}
