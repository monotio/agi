/** Recover the last runnable source image beside current documents with errors. */
import { compileProjectDocuments } from "../../../src/authoring/projectDocuments.ts";
import {
  projectContentHash,
  projectDocumentId,
  type ProjectContent,
} from "../../../src/authoring/projectContent.ts";
import type { ProjectHistoryState } from "../../../src/authoring/projectHistoryData.ts";
import { sha256Hex } from "../../../src/crypto.ts";
import { computeResourceRevision } from "../../../src/authoring/resourceRevision.ts";
import type { ProfileId } from "../../../src/runtime/profile.ts";

/**
 * Whether one LOGIC or picture source compiles on its own, among the names and words `read`
 * gives. One LOGIC of 3,000 lines takes about 16 ms, so this belongs where the game changes and
 * never on a keystroke.
 */
export function partSourceCompiles(
  key: string,
  source: string,
  read: (key: string) => ProjectContent | undefined,
  profileId: ProfileId,
): boolean {
  const documents: Record<string, ProjectContent> = { [key]: source };
  if (key.startsWith("logic:"))
    for (const dependency of ["words", "inventory", "bindings"]) {
      const content = read(dependency);
      if (content !== undefined) documents[dependency] = content;
    }
  try {
    compileProjectDocuments({ files: {}, profileId, documents });
    return true;
  } catch {
    return false;
  }
}

/** Documents that compileProjectDocuments carries verbatim without affecting compiled bytes. */
const NON_COMPILING_METADATA_KEYS: Record<string, true> = {
  notes: true,
  world: true,
  tests: true,
  references: true,
};

function compileSignatureFromHashes(hashes: Readonly<Record<string, string | null>>): string {
  return JSON.stringify(
    Object.entries(hashes)
      .filter(
        (entry): entry is [string, string] =>
          entry[1] !== null && !Object.hasOwn(NON_COMPILING_METADATA_KEYS, entry[0]),
      )
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );
}

function compileSignatureFromDocuments(
  documents: Readonly<Record<string, ProjectContent>>,
): string {
  return JSON.stringify(
    Object.entries(documents)
      .filter(([key]) => !Object.hasOwn(NON_COMPILING_METADATA_KEYS, key))
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, content]) => [key, projectContentHash(content, sha256Hex)]),
  );
}

function materializeCommitDocuments(
  commitDocuments: Readonly<Record<string, string | null>>,
  blobs: Readonly<Record<string, ProjectContent>>,
): Readonly<Record<string, ProjectContent>> {
  return Object.fromEntries(
    Object.entries(commitDocuments)
      .filter((entry): entry is [string, string] => entry[1] !== null)
      .map(([key, hash]) => [key, blobs[hash]!]),
  );
}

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
  const history = input.history;
  const matchesBuild = (compiled: ReturnType<typeof compileProjectDocuments>): boolean =>
    compiled.build.identity.revision === revision &&
    (recovery === undefined || compiled.build.identity.buildId === recovery.expectedBaseBuildId);
  const matchesDocumentId = (documents: Readonly<Record<string, ProjectContent>>): boolean =>
    input.documentId === undefined || projectDocumentId(documents, sha256Hex) === input.documentId;

  if (input.documentId !== undefined || recovery?.mode === "untyped") {
    const candidates: Readonly<Record<string, ProjectContent>>[] = [input.documents];
    if (history !== undefined) {
      const commits = Object.fromEntries(history.commits.map((commit) => [commit.id, commit]));
      let cursor = history.cursor;
      for (let n = 0; cursor !== null && n < history.commits.length; n++) {
        const commit = commits[cursor];
        if (commit === undefined) break;
        candidates.push(materializeCommitDocuments(commit.documents, history.blobs));
        cursor = commit.parent;
      }
      if (input.documentId !== undefined)
        for (const commit of [...history.commits].reverse())
          candidates.push(materializeCommitDocuments(commit.documents, history.blobs));
    }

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
            { name: "ProjectJournalRefusalError" },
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
        /* Try untouched legacy preservation or remaining candidates below. */
      }
    }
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
    // Deduplicate newest-first by compile-relevant content hashes so non-compiling
    // metadata commits (notes, world, tests, references) never trigger O(N) rebuilds
    // while retaining the latest metadata alongside the winning build.
    const seen = new Set<string>([compileSignatureFromDocuments(input.documents)]);
    const uniqueCandidates: Readonly<Record<string, ProjectContent>>[] = [input.documents];
    if (history !== undefined) {
      const commits = Object.fromEntries(history.commits.map((commit) => [commit.id, commit]));
      let cursor = history.cursor;
      for (let n = 0; cursor !== null && n < history.commits.length; n++) {
        const commit = commits[cursor];
        if (commit === undefined) break;
        const signature = compileSignatureFromHashes(commit.documents);
        if (!seen.has(signature)) {
          seen.add(signature);
          uniqueCandidates.push(materializeCommitDocuments(commit.documents, history.blobs));
        }
        cursor = commit.parent;
      }
    }

    // Pass 1 (newest-first): prefer a strict typed match. When a candidate is
    // strict-typed valid (zero syntax or type errors) and differs only because
    // released v1.2.x compiled named variables untyped, verify untouched legacy
    // preservation immediately so the latest released source wins in O(1) builds.
    for (const documents of uniqueCandidates) {
      let typed: ReturnType<typeof compileProjectDocuments>;
      try {
        typed = compileProjectDocuments({
          files: input.files,
          profileId: input.profileId,
          documents,
        });
      } catch {
        /* Rejected or incomplete source cannot promote itself; try older commits. */
        continue;
      }
      if (matchesBuild(typed)) return typed;
      try {
        const legacy = compileProjectDocuments({
          files: input.files,
          profileId: input.profileId,
          documents,
          base: { documents, profileId: input.profileId },
        });
        if (matchesBuild(legacy)) return legacy;
      } catch {
        /* Try remaining unique history commits. */
      }
    }

    // Pass 2: only reached when every candidate fails strict typed compilation
    // (for example an untouched legacy flag assignment). Walk chronologically from
    // the earliest verified anchor so later edits to LOGIC or bindings cannot
    // become their own baseline.
    let best: ReturnType<typeof compileProjectDocuments> | undefined;
    for (const documents of [...uniqueCandidates].reverse()) {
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
        if (matchesBuild(compiled)) best = compiled;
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
