/**
 * Provider-independent editable workspace service. openEditableProject reads a
 * stored project body and its history lifetime in one storage snapshot,
 * verifies its claimed authored source through inspectEditableProject, and
 * hands out one owned ProjectDraft. buildSelected freezes an immutable
 * candidate over the complete current draft; commitCandidate admits it through
 * the durable commitProject receipt, then acknowledges exactly the admitted
 * selection so newer typing stays dirty.
 *
 * Candidate authority is the issued object identity held in a WeakMap: no
 * caller-supplied field can forge a candidate or borrow another workspace's.
 * This service writes durable project state only — no AgentSession, provider,
 * model or worker is created, and a savedOnly result makes no claim about a
 * running game.
 *
 * Bounded first slice: a project whose source claims need review refuses
 * build/commit until an explicit resolution step exists; a candidate that
 * changes the `tests`/`references` metadata documents is refused at
 * admission; a pending portable recoveryDraft is carried through every body
 * unchanged. Resource removal needs an explicit per-candidate review
 * (reviewedRemovals) and an empty surviving-use inventory before commit.
 */
import { ProjectHistory } from "../../../src/authoring/projectHistory.ts";
import {
  readProjectHistory,
  type PortableProjectHistory,
} from "../../../src/authoring/projectHistoryCodec.ts";
import { sealedProjectHistory } from "../../../src/authoring/projectHistoryData.ts";
import { sha256Hex } from "../../../src/crypto.ts";
import {
  createAuthoringState,
  validateAuthoringState,
  type AuthoringState,
} from "../../../src/authoring/authoringState.ts";
import { captureProjectBuild } from "../../../src/authoring/projectBuild.ts";
import { ProjectDraft, type DraftCommitAdmission } from "../../../src/authoring/projectDraft.ts";
import {
  readBindingsDocument,
  readMusicDocument,
} from "../../../src/authoring/projectDocuments.ts";
import {
  restoreProjectRecovery,
  type RecoveryBase,
} from "../../../src/authoring/projectRecovery.ts";
import { inspectProjectRemoval } from "../../../src/authoring/projectRemoval.ts";
import { compileProjectSelection } from "../../../src/authoring/projectSelection.ts";
import {
  readProjectWorkspace,
  writeProjectWorkspace,
} from "../../../src/authoring/projectWorkspace.ts";
import { parseWordsTok } from "../../../src/logic/words.ts";
import type { ProjectId, ResourceRevision } from "../../../src/gameIdentity.ts";
import { detectProfile, PROFILES, type ProfileId } from "../../../src/runtime/profile.ts";
import {
  authoringFingerprint,
  commitProject,
  generationOf,
  loadAuthoredGameWithHistoryLifetime,
  type AuthoringFingerprint,
  type ProjectCommitRequest,
  type ProjectCommitReceipt,
} from "./gameStorage.ts";
import type { CachedGameData } from "./gameTypes.ts";
import { listProjectDrafts, type DraftReceipt } from "./projectDrafts.ts";
import { compileWorkingProjectImage } from "./projectWorkingImage.ts";
import {
  inspectEditableProject,
  type EditableProjectInspection,
} from "./projectWorkspaceSource.ts";

/** One kept or refused document: authored text or retained native bytes. */
type EditableDocumentContent = EditableProjectInspection["documents"][string];

/** The durable identity a committed commit advanced storage to. */
export interface EditableSavedIdentity {
  readonly projectId: ProjectId;
  readonly generation: number;
  readonly lifetime: string;
  readonly revision: ResourceRevision;
  readonly authoring: AuthoringFingerprint;
  readonly buildId: string;
}

/**
 * An immutable compiled selection, issued by one workspace's buildSelected.
 * The service holds its admission state privately; the fields here describe
 * it for review.
 */
export interface EditableCandidate {
  /** Stable commit identity: retrying this candidate resolves the same receipt. */
  readonly commitId: string;
  /** The exact document closure this candidate admits. */
  readonly keys: readonly string[];
  readonly buildId: string;
  readonly revision: ResourceRevision;
  readonly profileId: ProfileId;
  /** Reference findings on the built image; errors block commit, warnings stay visible. */
  readonly diagnostics: ReferenceDiagnostics;
  /** Saved native resources this candidate deletes; commit needs them reviewed. */
  readonly removedResources: readonly string[];
  /** The complete compiled document set, detached on every call. */
  documents(): Readonly<Record<string, EditableDocumentContent>>;
  /** The complete compiled file image, detached on every call. */
  files(): Readonly<Record<string, Uint8Array>>;
}

/**
 * The caller's explicit review of a candidate's removals, supplied at commit.
 * `reviewedRemovals` must equal the candidate's own removedResources exactly:
 * it records that the listed removals were seen, never which resources to
 * delete — the issued candidate's image remains the only authority.
 */
export interface EditableCommitReview {
  readonly reviewedRemovals?: readonly string[];
}

export interface EditableCommitResult {
  /** Durable save only: a receipt acknowledges storage, never a running game. */
  readonly kind: "savedOnly";
  readonly commitId: string;
  readonly saved: EditableSavedIdentity;
  readonly warnings: readonly "indexRepairPending"[];
}

/**
 * One open editable workspace. The draft is the only mutable authority;
 * everything the service returns is a detached or frozen copy.
 */
export interface EditableProject {
  readonly projectId: ProjectId;
  /** Fresh per open: candidates and recoveries from other incarnations hold no authority. */
  readonly workspaceId: string;
  readonly profileId: ProfileId;
  /** The owned draft; edit() applies single-document typing, propose/apply transactions. */
  readonly draft: ProjectDraft;
  /** Source-review diagnostics and refused claims found when the project was opened. */
  readonly inspection: EditableProjectInspection;
  /**
   * When the open restored a stored draft, the reviewed identity it came
   * from — so the caller can keep writing under that workspace and discard
   * exactly that receipt. Undefined for a plain or portable-recovery open.
   */
  readonly restoredRecovery:
    { readonly workspaceId: string; readonly receipt: DraftReceipt } | undefined;
  /** The saved storage identity this workspace opened on or last committed. */
  savedIdentity(): EditableSavedIdentity;
  /** The stored body this workspace opened on, detached for recovery/export reads. */
  storedData(): CachedGameData;
  /** Compile the selected closure over the complete current draft into a candidate. */
  buildSelected(
    keys: readonly string[],
    dependencies?: Readonly<Record<string, readonly string[]>>,
  ): EditableCandidate;
  /**
   * Admit one issued candidate through the durable commit. Synchronously
   * refuses foreign candidates and selections the draft has moved past; the
   * receipt acknowledges only the admitted selection. A candidate that
   * removes native resources additionally requires review.reviewedRemovals
   * naming exactly those removals, and refuses while any surviving or
   * unprovable use remains.
   */
  commitCandidate(
    candidate: EditableCandidate,
    review?: EditableCommitReview,
  ): Promise<EditableCommitResult>;
}

type Selection = ReturnType<ProjectDraft["select"]>;
type SelectionCompile = ReturnType<typeof compileProjectSelection>;
type ReferenceDiagnostics = SelectionCompile["references"]["diagnostics"];

interface CandidateState {
  readonly selection: Selection;
  readonly commitId: string;
  readonly expected: EditableSavedIdentity;
  readonly buildId: string;
  readonly revision: ResourceRevision;
  readonly diagnostics: ReferenceDiagnostics;
  /** inspectProjectReferences over the compiled change image, kept whole for removal review. */
  readonly image: SelectionCompile["references"];
  readonly removedResources: readonly string[];
  /** The kept baseline's named bindings, captured at build for draft review. */
  readonly savedBindings: AuthoringState["bindings"];
  readonly documents: Readonly<Record<string, EditableDocumentContent>>;
  readonly files: Readonly<Record<string, Uint8Array>>;
  readonly versions: readonly { readonly key: string; readonly version: number }[];
  request: ProjectCommitRequest | undefined;
  pending: Promise<EditableCommitResult> | undefined;
  receipt: ProjectCommitReceipt | undefined;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function copyContent(
  content: EditableDocumentContent | undefined,
): EditableDocumentContent | undefined {
  return content instanceof Uint8Array ? new Uint8Array(content) : content;
}

function copyDocuments(
  documents: Readonly<Record<string, EditableDocumentContent>>,
): Record<string, EditableDocumentContent> {
  const out: Record<string, EditableDocumentContent> = Object.create(null);
  for (const [key, content] of Object.entries(documents)) {
    out[key] = copyContent(content)!;
  }
  return out;
}

function copyFiles(files: Readonly<Record<string, Uint8Array>>): Record<string, Uint8Array> {
  const out: Record<string, Uint8Array> = Object.create(null);
  for (const [name, bytes] of Object.entries(files)) out[name] = new Uint8Array(bytes);
  return out;
}

function sameContent(
  left: EditableDocumentContent | undefined,
  right: EditableDocumentContent | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (typeof left === "string" || typeof right === "string") return left === right;
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

/**
 * The base image's build identity, when it can be captured. `expected` never
 * compares this field — the durable CAS uses generation, lifetime, revision
 * and authoring — so a base too damaged to recompile leaves it empty and a
 * later build fails on the same damage instead.
 */
function baseBuildId(
  inspection: EditableProjectInspection,
  files: Readonly<Record<string, Uint8Array>>,
): string {
  try {
    const sources: Record<string, string> = Object.create(null);
    for (const [key, content] of Object.entries(inspection.documents)) {
      if (key.startsWith("logic:") && typeof content === "string") sources[key.slice(6)] = content;
    }
    const bindingsDocument = inspection.documents["bindings"];
    const bindings = readBindingsDocument(
      typeof bindingsDocument === "string" ? bindingsDocument : "{}",
    );
    return captureProjectBuild({
      files,
      profileId: inspection.profileId,
      sources,
      bindings: Object.fromEntries(
        Object.entries(bindings).map(([name, binding]) => [
          name,
          { kind: binding.kind, num: binding.num },
        ]),
      ),
    }).identity.buildId;
  } catch {
    return "";
  }
}

/**
 * Resolve the verified admissible document image for a stored project, using
 * History when present so a rejected workspace draft is never promoted into
 * the selective-save baseline. Returns undefined when stored files are too
 * damaged to compile as-is.
 */
function resolveWorkingBuild(
  stored: CachedGameData,
  inspection: EditableProjectInspection,
): ReturnType<typeof compileWorkingProjectImage> | undefined {
  try {
    const history =
      stored.projectHistory === undefined
        ? undefined
        : readProjectHistory(stored.projectHistory, sha256Hex);
    const openedDocuments =
      stored.workspace === undefined
        ? inspection.documents
        : stored.projectHistory === undefined
          ? { ...inspection.documents, ...readProjectWorkspace(stored.workspace) }
          : readProjectWorkspace(stored.workspace);
    return compileWorkingProjectImage({
      files: stored.files,
      documents: openedDocuments,
      fallback: inspection.documents,
      ...(history === undefined ? {} : { history }),
      profileId: inspection.profileId,
    });
  } catch {
    return undefined;
  }
}

class EditableProjectService implements EditableProject {
  readonly projectId: ProjectId;
  readonly draft: ProjectDraft;
  readonly inspection: EditableProjectInspection;
  readonly workspaceId: string;
  readonly profileId: ProfileId;
  readonly restoredRecovery:
    { readonly workspaceId: string; readonly receipt: DraftReceipt } | undefined;
  private saved: EditableSavedIdentity;
  /** The kept file image the next build compiles over. */
  private files: Readonly<Record<string, Uint8Array>>;
  /** Verified runnable documents matching `files`, or null when files could not compile as-is. */
  private baselineDocuments: Readonly<Record<string, EditableDocumentContent>> | null;
  private readonly allowMissingRooms: boolean;
  private readonly candidates = new WeakMap<EditableCandidate, CandidateState>();
  /** Serializes this workspace's commit admissions without blocking typing. */
  private tail: Promise<unknown> = Promise.resolve();
  private readonly metadataBase: Record<
    "tests" | "references",
    EditableDocumentContent | undefined
  >;
  private readonly stored: CachedGameData;
  private keptHistory: PortableProjectHistory | undefined;

  constructor(
    projectId: ProjectId,
    stored: CachedGameData,
    lifetime: string,
    inspection: EditableProjectInspection,
    workingBuild: ReturnType<typeof compileWorkingProjectImage> | undefined,
    restored?:
      | {
          readonly draft: ProjectDraft;
          readonly recovery?: { readonly workspaceId: string; readonly receipt: DraftReceipt };
        }
      | undefined,
  ) {
    const baselineDocuments = workingBuild?.documents() ?? inspection.documents;
    this.projectId = projectId;
    this.stored = stored;
    this.keptHistory = stored.projectHistory;
    this.inspection = inspection;
    this.profileId = inspection.profileId;
    this.workspaceId = crypto.randomUUID();
    this.draft = restored?.draft ?? new ProjectDraft(baselineDocuments);
    this.baselineDocuments = workingBuild === undefined ? null : workingBuild.documents();
    this.restoredRecovery = restored?.recovery;
    this.files = stored.files;
    this.allowMissingRooms = stored.roomGeneration === true;
    this.metadataBase = {
      tests: copyContent(baselineDocuments["tests"]),
      references: copyContent(baselineDocuments["references"]),
    };
    const revision = stored.library?.revision;
    if (revision === undefined) throw new Error("The saved project has invalid library metadata.");
    this.saved = Object.freeze({
      projectId,
      generation: generationOf(stored),
      lifetime,
      revision,
      authoring: authoringFingerprint(stored.authoringState, stored.workspace),
      buildId: workingBuild?.build.identity.buildId ?? baseBuildId(inspection, stored.files),
    });
  }

  savedIdentity(): EditableSavedIdentity {
    return this.saved;
  }

  storedData(): CachedGameData {
    return structuredClone(this.stored);
  }

  buildSelected(
    keys: readonly string[],
    dependencies?: Readonly<Record<string, readonly string[]>>,
  ): EditableCandidate {
    const result = compileProjectSelection({
      draft: this.draft,
      files: this.files,
      profileId: this.profileId,
      keys,
      ...(dependencies === undefined ? {} : { dependencies }),
      allowMissingRooms: this.allowMissingRooms,
      baseDocuments: this.baselineDocuments,
    });
    const savedBindings = this.draft.select([]).documents()["bindings"];
    const state: CandidateState = {
      selection: result.selection,
      commitId: crypto.randomUUID(),
      expected: this.saved,
      buildId: result.compiled.build.identity.buildId,
      revision: result.compiled.build.identity.revision,
      diagnostics: result.references.diagnostics,
      image: result.references,
      removedResources: result.removedResources,
      savedBindings: readBindingsDocument(typeof savedBindings === "string" ? savedBindings : "{}"),
      documents: result.compiled.documents(),
      files: Object.fromEntries(result.compiled.files()),
      versions: result.selection.keys.map((key) => ({
        key,
        version: result.selection.snapshot.version(key),
      })),
      request: undefined,
      pending: undefined,
      receipt: undefined,
    };
    const candidate: EditableCandidate = Object.freeze({
      commitId: state.commitId,
      keys: Object.freeze([...result.selection.keys]),
      buildId: state.buildId,
      revision: state.revision,
      profileId: this.profileId,
      diagnostics: Object.freeze(state.diagnostics.map((entry) => Object.freeze({ ...entry }))),
      removedResources: Object.freeze([...state.removedResources]),
      documents: () => Object.freeze(copyDocuments(state.documents)),
      files: () => Object.freeze(copyFiles(state.files)),
    });
    this.candidates.set(candidate, state);
    return candidate;
  }

  async commitCandidate(
    candidate: EditableCandidate,
    review?: EditableCommitReview,
  ): Promise<EditableCommitResult> {
    const state = this.candidates.get(candidate);
    if (state === undefined)
      throw new Error("These changes were created by another workspace or service.");
    // Admission checks run while the caller is synchronous with the draft:
    // typing during the storage wait stays a valid newer draft instead of
    // invalidating this already-admitted write. The review arguments are
    // captured and checked here, before the first await and receipt replay.
    const reviewedRemovals =
      review?.reviewedRemovals === undefined
        ? undefined
        : Object.freeze([...review.reviewedRemovals]);
    if (state.receipt !== undefined) return this.replayCommit(state);
    if (state.pending !== undefined) return state.pending;
    this.draft.assertCurrent(state.selection);
    // The prospective request is built locally before admission: a review or
    // build refusal reserves nothing, and the reservation — taken before the
    // request is registered or the async tail opens — is what lets the draft
    // hold a native history step out of this save's settlement window.
    const request = this.admissionRequest(state, reviewedRemovals);
    const admission = this.draft.admitCommit(state.selection);
    try {
      state.request = request;
      const pending = this.tail.then(() => this.commitAdmitted(state, admission));
      state.pending = pending;
      this.tail = pending.then(
        () => undefined,
        () => undefined,
      );
      void pending.catch(() => {
        if (state.pending === pending && state.receipt === undefined) state.pending = undefined;
      });
      return pending;
    } catch (error) {
      this.draft.finishCommitAdmission(admission);
      throw error;
    }
  }

  /**
   * The policy gate before storage: reviewed removals, `tests`/`references`
   * changes and reference errors are refused, then the committed body is
   * derived. Throws before anything is written. The review argument is the
   * caller's approval copy — it is matched against this candidate's own
   * computed removals and can neither widen nor substitute them.
   */
  private admissionRequest(
    state: CandidateState,
    reviewedRemovals: readonly string[] | undefined,
  ): ProjectCommitRequest {
    const removals = state.removedResources;
    if (removals.length > 0 || reviewedRemovals !== undefined) {
      this.checkRemovalApproval(removals, reviewedRemovals);
      const profile = PROFILES[this.profileId];
      if (!profile) throw new Error(`Unknown build profile: ${this.profileId}`);
      const selected = new Set(state.selection.keys);
      const drafts = this.draft
        .dirtyKeys()
        .filter((key) => !selected.has(key))
        .flatMap((key) => {
          const document = state.selection.snapshot.read(key);
          return document === undefined ? [] : [{ key, content: document.content }];
        });
      const findings = inspectProjectRemoval({
        removals,
        image: state.image,
        authoring: this.candidateAuthoring(state.documents),
        references: state.documents["references"],
        drafts,
        savedBindings: state.savedBindings,
        profile,
      });
      if (findings.length > 0)
        throw new Error(
          `These changes remove ${removals.join(", ")}; ${findings
            .map((finding) => finding.message)
            .join("; ")}`,
        );
    }

    for (const key of ["tests", "references"] as const) {
      if (!sameContent(state.documents[key], this.metadataBase[key]))
        throw new Error(
          `The '${key}' document is preserved metadata; this service keeps only its stored value.`,
        );
    }
    const errors = state.diagnostics.filter((entry) => entry.severity === "error");
    if (errors.length > 0)
      throw new Error(
        `Reference errors block this commit: ${errors
          .map((entry) => `${entry.document}: ${entry.message}`)
          .join("; ")}`,
      );

    const documents = copyDocuments(state.documents);
    const files = copyFiles(state.files);
    const words = files["WORDS.TOK"]
      ? parseWordsTok(files["WORDS.TOK"]).map(({ word, id }): [string, number] => [word, id])
      : [];
    const {
      projectId: _projectId,
      authoredAt: _authoredAt,
      generation: _generation,
      ...rest
    } = this.stored;
    let projectHistory = this.keptHistory;
    if (projectHistory !== undefined) {
      const history = new ProjectHistory(
        sha256Hex,
        sealedProjectHistory(projectHistory, sha256Hex) ??
          readProjectHistory(projectHistory, sha256Hex),
      );
      history.record(documents, {
        label: "Update",
        origin: "guided",
        author: "creator",
        time: Date.now(),
      });
      projectHistory = history.capturePortable();
    }
    return {
      projectId: this.projectId,
      commitId: state.commitId,
      workspaceId: this.workspaceId,
      buildId: state.buildId,
      expected: state.expected,
      documents: state.versions,
      removals: [...removals],
      data: {
        ...rest,
        files,
        words,
        authoringState: this.syncedAuthoringState(documents),
        workspace: writeProjectWorkspace(documents),
        ...(projectHistory === undefined ? {} : { projectHistory }),
      },
    };
  }

  /**
   * The approval argument is review evidence, not authority: it must name
   * exactly the removals the issued candidate computed from its own document
   * set — every removal listed once, and nothing else. A mismatch refuses
   * before any reference review runs.
   */
  private checkRemovalApproval(
    removals: readonly string[],
    reviewed: readonly string[] | undefined,
  ): void {
    if (reviewed === undefined) {
      if (removals.length > 0)
        throw new Error(
          `These changes remove ${removals.join(", ")}; removal requires review: pass the exact list in 'reviewedRemovals'.`,
        );
      throw new Error("A removal review was given, but these changes remove no resources.");
    }
    const seen = new Set<string>();
    for (const key of reviewed) {
      if (!removals.includes(key))
        throw new Error(
          `Removal review '${key}' names no removal in these changes; reviewedRemovals must list exactly ${removals.join(", ")}.`,
        );
      if (seen.has(key))
        throw new Error(`Removal review lists '${key}' twice; each removal is reviewed once.`);
      seen.add(key);
    }
    const missing = removals.filter((key) => !seen.has(key));
    if (missing.length > 0)
      throw new Error(`Removal review is missing ${missing.join(", ")}; review every removal.`);
  }

  /**
   * The candidate's validated authoring intent — bindings, world plan and
   * music — read from its complete document set over the stored legacy record.
   * Shared by admission's removal review and the committed body's sync.
   */
  private candidateAuthoring(
    documents: Readonly<Record<string, EditableDocumentContent>>,
  ): AuthoringState {
    const base = this.stored.authoringState ?? {};
    let prior: AuthoringState | undefined;
    if (base["authoring"] !== undefined) {
      try {
        prior = validateAuthoringState(base["authoring"]);
      } catch (error) {
        throw new Error(`The stored authoring state is invalid: ${reason(error)}`, {
          cause: error,
        });
      }
    }
    const bindingsDocument = documents["bindings"];
    if (bindingsDocument !== undefined && typeof bindingsDocument !== "string")
      throw new Error("The 'bindings' document must be text.");
    const bindings = readBindingsDocument(
      typeof bindingsDocument === "string" ? bindingsDocument : "{}",
    );
    const worldDocument = documents["world"];
    let world: unknown = prior?.world ?? createAuthoringState().world;
    if (worldDocument !== undefined) {
      if (typeof worldDocument !== "string") throw new Error("The 'world' document must be text.");
      try {
        world = JSON.parse(worldDocument);
      } catch (error) {
        throw new Error(`The 'world' document is not valid JSON: ${reason(error)}`, {
          cause: error,
        });
      }
    }
    // The candidate set is complete: an absent music document means absent
    // intent (deleting it must not resurrect the stored value — the workspace
    // envelope carries the same absence). Existing intent reaches here through
    // inspection's own hydration, not a second authority.
    const musicDocument = documents["music"];
    let music: AuthoringState["music"];
    if (musicDocument !== undefined) {
      if (typeof musicDocument !== "string") throw new Error("The 'music' document must be text.");
      try {
        music = readMusicDocument(musicDocument);
      } catch (error) {
        throw new Error(`The 'music' document is invalid: ${reason(error)}`, { cause: error });
      }
    }
    try {
      return validateAuthoringState({
        version: 1,
        ...(music !== undefined ? { music } : {}),
        bindings,
        world,
      });
    } catch (error) {
      throw new Error(`The edited bindings or world are invalid: ${reason(error)}`, {
        cause: error,
      });
    }
  }

  /**
   * Rebuild the legacy authoring record from the candidate's exact documents:
   * validated bindings and world, music read from the candidate's music
   * document (absent means removed), and claimed source only where the kept
   * document is real authored text — byte-only or deleted resources lose
   * their claim.
   */
  private syncedAuthoringState(
    documents: Readonly<Record<string, EditableDocumentContent>>,
  ): Record<string, unknown> {
    const base = this.stored.authoringState ?? {};
    const priorSources = base["sources"];
    if (priorSources !== undefined && !isRecord(priorSources))
      throw new Error("The stored source claims are malformed; keeping would discard them.");
    const authoring = this.candidateAuthoring(documents);
    const logics: [number, string][] = [];
    const pictures: [number, string][] = [];
    const views: [number, unknown][] = [];
    const sounds: [number, unknown][] = [];
    const documentResource = /^(logic|picture|view|sound):(\d+)$/;
    for (const [key, content] of Object.entries(documents)) {
      const resource = documentResource.exec(key);
      if (resource === null || typeof content !== "string") continue;
      const num = Number(resource[2]);
      if (resource[1] === "logic") logics.push([num, content]);
      else if (resource[1] === "picture") pictures.push([num, content]);
      else {
        let parsed: unknown;
        try {
          parsed = JSON.parse(content);
        } catch (error) {
          throw new Error(`The '${key}' document is not valid JSON: ${reason(error)}`, {
            cause: error,
          });
        }
        (resource[1] === "view" ? views : sounds).push([num, parsed]);
      }
    }
    const byNumber = (left: [number, unknown], right: [number, unknown]) => left[0] - right[0];
    const sources = {
      ...(isRecord(priorSources) ? priorSources : {}),
      logics: logics.sort(byNumber),
      pictures: pictures.sort(byNumber),
      views: views.sort(byNumber),
      sounds: sounds.sort(byNumber),
    };
    return { ...base, authoring, sources };
  }

  /**
   * The durable write and the local acknowledgement. The draft moves to the
   * committed baseline only when the admission's own acknowledgement accepts
   * this exact selection; a superseded selection leaves the newer baseline
   * alone. The reservation ends only after the durable result and the baseline
   * bookkeeping have settled — success, refusal and supersession alike.
   */
  private async commitAdmitted(
    state: CandidateState,
    admission: DraftCommitAdmission,
  ): Promise<EditableCommitResult> {
    try {
      const result = await commitProject(state.request!);
      state.receipt = result.receipt;
      const saved: EditableSavedIdentity = Object.freeze({ ...result.receipt.saved });
      if (this.draft.acknowledgeAdmittedCommit(admission)) {
        this.saved = saved;
        this.files = state.files;
        this.baselineDocuments = state.documents;
        this.keptHistory = state.request!.data.projectHistory;
      }
      return Object.freeze({
        kind: "savedOnly",
        commitId: state.commitId,
        saved,
        warnings: Object.freeze([...result.warnings]),
      });
    } finally {
      this.draft.finishCommitAdmission(admission);
    }
  }

  /**
   * An already admitted candidate resolves the same durable receipt through
   * the commit record, without rechecking the draft or moving the baseline
   * back to an older save.
   */
  private replayCommit(state: CandidateState): Promise<EditableCommitResult> {
    const pending = this.tail.then(async () => {
      const result = await commitProject(state.request!);
      return Object.freeze({
        kind: "savedOnly" as const,
        commitId: state.commitId,
        saved: Object.freeze({ ...result.receipt.saved }),
        warnings: Object.freeze([...result.warnings]),
      });
    });
    this.tail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }
}

/**
 * The identity a recovery draft must have been captured against to restore
 * into a workspace opened on exactly this stored body: resource revision,
 * the editable-content fingerprint and the detected interpreter profile —
 * the same triple projectDrafts matches.
 */
function recoveryBaseOf(data: CachedGameData): RecoveryBase {
  const revision = data.library?.revision;
  if (revision === undefined) throw new Error("The saved project has invalid library metadata.");
  return Object.freeze({
    revision,
    authoring: authoringFingerprint(data.authoringState, data.workspace),
    profileId: detectProfile(new Map(Object.entries(data.files)), data.library?.profile).id,
  });
}

/**
 * An explicit, reviewed restore the caller chose for this open: a stored
 * draft under the exact receipt the user reviewed, or a portable recovery
 * envelope. The service — never the UI — installs the recovered draft, so
 * stale bases and moved receipts fail the open instead of leaking a draft
 * the caller assembled.
 */
export interface EditableOpenOptions {
  readonly restore?:
    | { readonly workspaceId: string; readonly receipt: DraftReceipt }
    | { readonly portable: unknown };
}

/**
 * Open a stored project for editing. The body and its history lifetime come
 * from one storage snapshot; reopening creates a fresh workspace authority.
 * Throws when the project is absent, removed or unreadable — the stored data
 * is never rewritten by a failed open.
 *
 * With `restore`, the captured body and the draft records are re-read and
 * every identity is verified against this exact capture — the reviewed
 * receipt, the saved generation/lifetime, and the recovery base triple —
 * so a concurrent write fails the open rather than rebasing onto moved
 * bytes. The restored draft is built by restoreProjectRecovery: a new
 * ProjectDraft whose versions restart under this workspace's authority.
 */
export async function openEditableProject(
  id: ProjectId,
  options?: EditableOpenOptions,
): Promise<EditableProject> {
  const captured = await loadAuthoredGameWithHistoryLifetime(id);
  if (captured === null) throw new Error(`Project "${id}" has no saved data to open for editing.`);
  if (captured.lifetime === null)
    throw new Error(`Project "${id}" was removed; reopen the library entry.`);
  const inspection = inspectEditableProject(captured.data);
  const workingBuild = resolveWorkingBuild(captured.data, inspection);
  const baselineDocuments = workingBuild?.documents() ?? inspection.documents;
  const restore = options?.restore;
  if (restore === undefined)
    return new EditableProjectService(
      id,
      captured.data,
      captured.lifetime,
      inspection,
      workingBuild,
    );

  const base = recoveryBaseOf(captured.data);
  if ("portable" in restore) {
    const draft = restoreProjectRecovery({
      documents: baselineDocuments,
      base,
      recovery: restore.portable,
    });
    return new EditableProjectService(
      id,
      captured.data,
      captured.lifetime,
      inspection,
      workingBuild,
      { draft },
    );
  }
  // Re-read the draft records beside the current body; the receipt the user
  // reviewed must still be the stored one, and the stored draft's base must
  // match this capture — restoreProjectRecovery rechecks the triple itself.
  const entries = await listProjectDrafts(id);
  const entry = entries.find((candidate) => candidate.workspaceId === restore.workspaceId);
  if (entry === undefined) throw new Error("That saved draft is gone; reopen the library entry.");
  if (
    entry.status === "stale" ||
    entry.expected.lifetime !== captured.lifetime ||
    entry.expected.generation !== generationOf(captured.data)
  )
    throw new Error("This draft belongs to an older saved project. Choose Download or Discard.");
  if (
    entry.receipt.incarnation !== restore.receipt.incarnation ||
    entry.receipt.sequence !== restore.receipt.sequence
  )
    throw new Error("This recovery changed; review the latest draft before restoring it.");
  const draft = restoreProjectRecovery({
    documents: baselineDocuments,
    base,
    recovery: entry.recovery,
  });
  return new EditableProjectService(
    id,
    captured.data,
    captured.lifetime,
    inspection,
    workingBuild,
    {
      draft,
      recovery: { workspaceId: entry.workspaceId, receipt: entry.receipt },
    },
  );
}
