/**
 * The game's files and sources as one timeline segment recorded them: its start with every change
 * after it. The recorder writes an Update by what it changed against this, and a replay rebuilds
 * the game with it, from the start or from the middle. One place does both, so they cannot differ.
 */
import type {
  HistoryCommittedPatch,
  HistoryEventCause,
  HistoryProjectDocuments,
} from "../../../src/agent/history.ts";
import {
  diffProjectDocuments,
  projectContentHash,
  projectManifestId,
  sameBytes,
  type ProjectContent,
} from "../../../src/authoring/projectContent.ts";
import {
  readProjectWorkspace,
  writeProjectWorkspace,
} from "../../../src/authoring/projectWorkspace.ts";
import { openContainer } from "../../../src/container/container.ts";
import { sha256Hex } from "../../../src/crypto.ts";
import { diffResources, filesIdentical } from "../../../src/runtime/previewAdmission.ts";
import type { ProfileId } from "../../../src/runtime/profile.ts";
import type { GameContainer, ResourceKind } from "../../../src/types.ts";
import { base64ToBytes, bytesToBase64 } from "../project/bytes.ts";

type ProjectImage = Extract<HistoryEventCause, { kind: "projectImage" }>;

/** A patch lists at most this many resources; a larger Update is written whole. */
const PATCH_RESOURCES_MAX = 256;
const AUXILIARY = [
  ["words", "WORDS.TOK"],
  ["object", "OBJECT"],
  ["tests", "TESTS.JSON"],
] as const;

export interface RecordedImage {
  /** Take in the next recorded event; most change nothing here. */
  record(cause: HistoryEventCause): void;
  files(): ReadonlyMap<string, Uint8Array>;
  /** The WORDS.TOK the events brought, or null while the start's vocabulary holds. */
  words(): Uint8Array | null;
  /** The sources, once they prove to be the project the last Update named. */
  project(): HistoryProjectDocuments | undefined;
  /** Take in a whole Update and return the event to write for it, short where that says the same. */
  shorten(whole: ProjectImage): ProjectImage;
}

const decode = (files: Readonly<Record<string, string>> = {}): Map<string, Uint8Array> =>
  new Map(Object.entries(files).map(([name, data]) => [name, base64ToBytes(data)]));

export function openRecordedImage(start: {
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly profile?: ProfileId | undefined;
  readonly project?: HistoryProjectDocuments | undefined;
}): RecordedImage {
  const open = (files: ReadonlyMap<string, Uint8Array>) =>
    openContainer(files, start.profile === undefined ? {} : { profile: start.profile });
  let container: GameContainer | null = null;
  // Resources wait here until the files are asked for: packed together they give the same bytes as
  // one by one, and going to the end of many Updates packs a large game once.
  let waiting: { kind: ResourceKind; num: number; payload: Uint8Array }[] = [];
  let words: Uint8Array | null = null;
  let project = start.project;
  let parts: Readonly<Record<string, ProjectContent>> | null = null;
  // A part keeps its hash until it changes, so a small Update of a large game stays quick.
  const hashes = new Map<string, string>();
  /** The project a short Update named, until its parts are checked against it. */
  let unchecked: string | null = null;

  const opened = () => (container ??= open(start.files));
  function packed(): GameContainer {
    if (waiting.length) opened().putResources(waiting);
    waiting = [];
    return opened();
  }

  const sources = () => (parts ??= project ? readProjectWorkspace(project.documents) : {});

  function commit(patch: Partial<HistoryCommittedPatch>): void {
    for (const { kind, num, data } of patch.resources ?? [])
      waiting.push({ kind, num, payload: base64ToBytes(data) });
    for (const [field, name] of AUXILIARY)
      if (patch[field] !== undefined) opened().putFile(name, base64ToBytes(patch[field]));
    if (patch.words !== undefined) words = base64ToBytes(patch.words);
  }

  function record(cause: HistoryEventCause): void {
    if (cause.kind === "patch")
      commit({ resources: [{ kind: cause.resource, num: cause.num, data: cause.data }] });
    else if (cause.kind === "patchMeta") commit(cause);
    else if (cause.kind === "answer" && cause.patch !== undefined && cause.prepared === true)
      commit(cause.patch);
    else if (cause.kind === "projectImage") {
      if (cause.patch === undefined) {
        container = open(decode(cause.files));
        waiting = [];
        project = { documents: cause.documents, documentId: cause.documentId };
        parts = null;
        unchecked = null;
        hashes.clear();
      } else {
        commit(cause.patch);
        const changed = readProjectWorkspace(cause.documents);
        for (const key of Object.keys(changed)) hashes.delete(key);
        parts = { ...sources(), ...changed };
        unchecked = cause.documentId;
      }
      words = opened().files.get("WORDS.TOK") ?? words;
    }
  }

  function checkedProject(): HistoryProjectDocuments | undefined {
    if (unchecked === null) return project;
    const documents = writeProjectWorkspace(sources());
    const manifest = documents.documents.map(({ key, content }) => {
      const hash = hashes.get(key) ?? projectContentHash(sources()[key]!, sha256Hex);
      hashes.set(key, hash);
      return [key, content.type, hash] as const;
    });
    if (projectManifestId(manifest, sha256Hex) !== unchecked)
      throw new Error("Recorded project image does not match its project.");
    project = { documents, documentId: unchecked };
    unchecked = null;
    return project;
  }

  function shorten(whole: ProjectImage): ProjectImage {
    try {
      const next = decode(whole.files);
      const { changes, removals } = diffResources(packed(), open(next));
      const changed = diffProjectDocuments(sources(), readProjectWorkspace(whole.documents));
      if (
        removals.length === 0 &&
        changes.length <= PATCH_RESOURCES_MAX &&
        changed.every(({ content }) => content !== null)
      ) {
        const patch: HistoryCommittedPatch = {
          resources: changes.map(({ kind, num, newPayload }) => ({
            kind,
            num,
            data: bytesToBase64(newPayload),
          })),
        };
        for (const [field, name] of AUXILIARY) {
          const before = opened().files.get(name);
          const after = next.get(name);
          if (after && !(before && sameBytes(before, after))) patch[field] = bytesToBase64(after);
        }
        const { files: _, ...rest } = whole;
        const documents = writeProjectWorkspace(
          Object.fromEntries(changed.map(({ key, content }) => [key, content!])),
        );
        const short = { ...rest, documents, patch };
        record(short);
        // The short form is written only where it rebuilds this very game.
        if (filesIdentical(packed().files, next) && checkedProject()) return short;
      }
    } catch {
      // What a short form cannot hold is written whole.
    }
    record(whole);
    return whole;
  }

  return {
    record,
    files: () => packed().files,
    words: () => words,
    project: checkedProject,
    shorten,
  };
}
