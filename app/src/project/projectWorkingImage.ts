/** Recover the last runnable source image beside current documents with errors. */
import { compileProjectDocuments } from "../../../src/authoring/projectDocuments.ts";
import { projectDocumentId, type ProjectContent } from "../../../src/authoring/projectContent.ts";
import type { ProjectHistoryState } from "../../../src/authoring/projectHistoryData.ts";
import { sha256Hex } from "../../../src/crypto.ts";
import { computeResourceRevision } from "../../../src/authoring/resourceRevision.ts";
import type { ProfileId } from "../../../src/runtime/profile.ts";

export interface WorkingImageRecovery {
  readonly mode: "typed" | "untyped";
  readonly expectedBaseBuildId: string;
}

let recoveryWorkingImage: WorkingImageRecovery | undefined;

/**
 * Scope journal-recovery base verification for one synchronous open.
 * Cleared immediately before any async replay awaits so concurrent opens stay isolated.
 */
export function withRecoveryWorkingImage<T>(recovery: WorkingImageRecovery, run: () => T): T {
  const previous = recoveryWorkingImage;
  recoveryWorkingImage = recovery;
  try {
    return run();
  } finally {
    recoveryWorkingImage = previous;
  }
}

export function compileWorkingProjectImage(input: {
  readonly files: Readonly<Record<string, Uint8Array>>;
  readonly profileId: ProfileId;
  readonly documents: Readonly<Record<string, ProjectContent>>;
  readonly fallback: Readonly<Record<string, ProjectContent>>;
  readonly history?: ProjectHistoryState;
  readonly documentId?: string;
}) {
  const recovery = recoveryWorkingImage;
  const revision = computeResourceRevision(input.files);
  const activeChain: Readonly<Record<string, ProjectContent>>[] = [];
  const extraCommits: Readonly<Record<string, ProjectContent>>[] = [];
  const history = input.history;
  if (history !== undefined) {
    const commits = Object.fromEntries(history.commits.map((commit) => [commit.id, commit]));
    let cursor = history.cursor;
    for (let n = 0; cursor !== null && n < history.commits.length; n++) {
      const commit = commits[cursor];
      if (commit === undefined) break;
      activeChain.push(
        Object.fromEntries(
          Object.entries(commit.documents)
            .filter((entry): entry is [string, string] => entry[1] !== null)
            .map(([key, hash]) => [key, history.blobs[hash]!]),
        ),
      );
      cursor = commit.parent;
    }
    if (input.documentId !== undefined)
      for (const commit of [...history.commits].reverse())
        extraCommits.push(
          Object.fromEntries(
            Object.entries(commit.documents)
              .filter((entry): entry is [string, string] => entry[1] !== null)
              .map(([key, hash]) => [key, history.blobs[hash]!]),
          ),
        );
  }
  const candidates = [input.documents, ...activeChain, ...extraCommits];
  const matchesBuild = (compiled: ReturnType<typeof compileProjectDocuments>): boolean =>
    compiled.build.identity.revision === revision &&
    (recovery === undefined || compiled.build.identity.buildId === recovery.expectedBaseBuildId);
  const matchesDocumentId = (documents: Readonly<Record<string, ProjectContent>>): boolean =>
    input.documentId === undefined || projectDocumentId(documents, sha256Hex) === input.documentId;

  if (recovery?.mode === "untyped") {
    for (const documents of candidates) {
      try {
        if (!matchesDocumentId(documents)) continue;
        const compiled = compileProjectDocuments({
          files: input.files,
          profileId: input.profileId,
          documents,
          bindingExpansion: "untyped",
        });
        if (matchesBuild(compiled)) return compiled;
      } catch {
        /* Incomplete source remains current; another commit may describe the running bytes. */
      }
    }
    if (!matchesDocumentId(input.fallback))
      throw Object.assign(
        new Error("The pending project's working documents are missing from History."),
        { name: "ProjectJournalRefusalError" },
      );
    try {
      const compiled = compileProjectDocuments({
        files: input.files,
        profileId: input.profileId,
        documents: input.fallback,
        bindingExpansion: "untyped",
      });
      if (!matchesBuild(compiled))
        throw Object.assign(
          new Error("The pending project's base build identity does not match."),
          {
            name: "ProjectJournalRefusalError",
          },
        );
      return compiled;
    } catch (error) {
      if (
        input.documentId !== undefined &&
        error instanceof Error &&
        !(error instanceof DOMException)
      )
        throw Object.assign(new Error(error.message), { name: "ProjectJournalRefusalError" });
      throw error;
    }
  }

  // Pass 1: strict typed compilation finds the newest genuinely typed-valid image first,
  // preventing a rejected draft whose untyped bytes happen to match from promoting itself.
  for (const documents of candidates) {
    try {
      if (!matchesDocumentId(documents)) continue;
      const compiled = compileProjectDocuments({
        files: input.files,
        profileId: input.profileId,
        documents,
      });
      if (matchesBuild(compiled)) return compiled;
    } catch {
      /* Incomplete source remains current; another commit may describe the running bytes. */
    }
  }

  // Pass 2: only when the stored bytes require untouched v1.2.x untyped LOGIC preservation.
  if (input.documentId !== undefined) {
    for (const documents of candidates) {
      try {
        if (!matchesDocumentId(documents)) continue;
        const compiled = compileProjectDocuments({
          files: input.files,
          profileId: input.profileId,
          documents,
          base: { documents, profileId: input.profileId },
        });
        if (matchesBuild(compiled)) return compiled;
      } catch {
        /* Try remaining history candidates before refusing. */
      }
    }
  } else {
    // Walk chronologically from the earliest verified anchor so later edits to LOGIC or
    // bindings must pass fresh typed validation rather than becoming their own baseline.
    const chronological = [...[...activeChain].reverse(), input.documents];
    let best: ReturnType<typeof compileProjectDocuments> | undefined;
    for (const documents of chronological) {
      try {
        const compiled = compileProjectDocuments({
          files: input.files,
          profileId: input.profileId,
          documents,
          base: {
            documents: best === undefined ? documents : best.documents(),
            profileId: input.profileId,
          },
        });
        if (compiled.build.identity.revision === revision) best = compiled;
      } catch {
        /* Keep the last verified admissible build across rejected drafts. */
      }
    }
    if (best !== undefined) return best;
  }

  if (!matchesDocumentId(input.fallback))
    throw Object.assign(
      new Error("The pending project's working documents are missing from History."),
      { name: "ProjectJournalRefusalError" },
    );
  try {
    let compiled: ReturnType<typeof compileProjectDocuments> | undefined;
    try {
      const typed = compileProjectDocuments({
        files: input.files,
        profileId: input.profileId,
        documents: input.fallback,
      });
      if (recovery === undefined || typed.build.identity.buildId === recovery.expectedBaseBuildId)
        compiled = typed;
    } catch {
      /* Fall back to verified untouched legacy preservation below. */
    }
    compiled ??= compileProjectDocuments({
      files: input.files,
      profileId: input.profileId,
      documents: input.fallback,
      base: { documents: input.fallback, profileId: input.profileId },
    });
    if (recovery !== undefined && !matchesBuild(compiled))
      throw Object.assign(new Error("The pending project's base build identity does not match."), {
        name: "ProjectJournalRefusalError",
      });
    return compiled;
  } catch (error) {
    // The compiler is synchronous and uses only the supplied source and bytes.
    // A refused recovery image will fail again with the same inputs.
    if (
      input.documentId !== undefined &&
      error instanceof Error &&
      !(error instanceof DOMException)
    )
      throw Object.assign(new Error(error.message), { name: "ProjectJournalRefusalError" });
    throw error;
  }
}
