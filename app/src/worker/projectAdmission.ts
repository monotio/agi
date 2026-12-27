import { openContainer } from "../../../src/container/container.ts";
/** Complete project admission with explicit run authority, independent of debugger loading. */
import { compileWorkingProjectImage } from "../project/projectWorkingImage.ts";
import {
  readProjectHistory,
  type PortableProjectHistory,
} from "../../../src/authoring/projectHistoryCodec.ts";
import { bytesToBase64 } from "../project/bytes.ts";
import { captureProjectBuild } from "../../../src/authoring/projectBuild.ts";
import { inspectProjectReferences } from "../../../src/authoring/projectReferences.ts";
import { computeResourceRevision } from "../../../src/authoring/resourceRevision.ts";
import { sha256Hex } from "../../../src/crypto.ts";
import { parseWordsTok } from "../../../src/logic/words.ts";
import type { DebugBindings } from "../../../src/runtime/debugExpression.ts";
import {
  canonicalizeCandidateFiles,
  openStagedContainer,
  renumberedRooms,
  replacesPart,
  type PreviewUpdatePlan,
  type PreviewUpdateResult,
} from "../../../src/runtime/previewAdmission.ts";
import { PROFILES, type ProfileId } from "../../../src/runtime/profile.ts";
import { validateCompleteImage } from "../../../src/runtime/projectImageValidation.ts";
import { prepareProjectRestart } from "../../../src/runtime/projectRestart.ts";
import { commitRoomReentry, restartInSegment } from "./hostRequests.ts";
import { UnbuiltRoomError } from "./gameStop.ts";
import { enterCreateRun, followRooms } from "./resumePoint.ts";
import { compareRoomStart, roomStartsAgain } from "./roomArrival.ts";
import { installProjectRestart } from "./projectRestart.ts";
import { detachedHost } from "./runSession.ts";
import {
  prepareRoomLaunch,
  runRoomLaunch,
  type PreparedRoomLaunch,
  type RoomLaunchRequest,
} from "./roomLaunch.ts";
import type { Inbound, WorkerContext } from "./context.ts";
import type { PreviewPreparedSession } from "./debuggerState.ts";
import type { Engine } from "../../../src/runtime/engine.ts";
import type { HistoryProjectDocuments } from "../../../src/agent/history.ts";
import {
  newProjectAdmissionState,
  mintPreviewRunToken,
  type ProjectAdmissionState,
} from "./projectAdmissionState.ts";
import {
  readProjectWorkspace,
  writeProjectWorkspace,
  type PortableProjectWorkspace,
} from "../../../src/authoring/projectWorkspace.ts";
import { projectDocumentId, diffProjectDocuments } from "../../../src/authoring/projectContent.ts";
import { sameWorldGameContent } from "../project/projectDocumentMerge.ts";
import {
  compileProjectDocuments,
  readProjectDocuments,
  readBindingsDocument,
} from "../../../src/authoring/projectDocuments.ts";
import type { captureProjectBuild as CaptureProjectBuild } from "../../../src/authoring/projectBuild.ts";
import type {
  BootMessage,
  PreviewLaneIdentity,
  PreviewUpdateOutcome,
  SourceBindingKind,
} from "./workerProtocol.ts";

/** Terminal outcomes retained per run for the dedupe/reconciliation contract. */
const RESULT_LEDGER_LIMIT = 64;

const BINDING_KINDS = new Set<SourceBindingKind>([
  "logic",
  "picture",
  "view",
  "sound",
  "flag",
  "variable",
  "string",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The live image exactly as the capture contract assembles it. */
function liveImageFiles(ctx: WorkerContext): Record<string, Uint8Array> {
  const files: Record<string, Uint8Array> = {};
  for (const [name, bytes] of ctx.run.engine!.containerFiles) files[name] = bytes;
  if (ctx.boot.authoredWords) files["WORDS.TOK"] = ctx.boot.authoredWords;
  return files;
}

/**
 * The lane's current published identity: its own epoch/build/serial plus
 * the native revision recomputed over the actually installed files — the
 * ground truth a request's `expected` must equal. Null when the run the
 * lane was minted for is gone (or no lane exists at all).
 */
export function projectAdmissionIdentity(
  ctx: WorkerContext,
  lane: ProjectAdmissionState | null,
): PreviewLaneIdentity | null {
  const engine = ctx.run.engine;
  if (lane === null || engine === null || lane.engine !== engine) return null;
  return {
    epoch: lane.epoch,
    buildId: lane.buildId,
    revision: computeResourceRevision(liveImageFiles(ctx)),
    updateSerial: lane.updateSerial,
    ...(lane.documentId !== undefined ? { documentId: lane.documentId } : {}),
  };
}

function sameIdentity(a: PreviewLaneIdentity, b: PreviewLaneIdentity): boolean {
  return (
    a.epoch === b.epoch &&
    a.buildId === b.buildId &&
    a.revision === b.revision &&
    a.updateSerial === b.updateSerial &&
    a.documentId === b.documentId
  );
}

/** Wire-shape check for a lane identity field; null when it cannot be read. */
function readIdentity(value: unknown): PreviewLaneIdentity | null {
  if (!isRecord(value)) return null;
  const documentId = value["documentId"];
  if (
    documentId !== undefined &&
    (typeof documentId !== "string" || !/^[a-f0-9]{64}$/.test(documentId))
  )
    return null;
  const epoch = value["epoch"];
  const buildId = value["buildId"];
  const revision = value["revision"];
  const updateSerial = value["updateSerial"];
  if (
    !Number.isSafeInteger(epoch) ||
    typeof buildId !== "string" ||
    typeof revision !== "string" ||
    !Number.isSafeInteger(updateSerial)
  )
    return null;
  return {
    epoch: epoch as number,
    buildId,
    revision,
    updateSerial: updateSerial as number,
    ...(typeof documentId === "string" ? { documentId } : {}),
  };
}

/**
 * The request content digest the dedupe ledger pins: the run token, the
 * expected identity and the whole candidate — every file byte included, so
 * an id reused under any different content is refused rather than replayed.
 */
function requestDigest(msg: Inbound<"previewUpdate">): string {
  try {
    const candidate: Record<string, unknown> = isRecord(msg?.candidate) ? msg.candidate : {};
    const files = isRecord(candidate["files"]) ? candidate["files"] : {};
    const names = Object.keys(files).sort();
    let size = 0;
    const parts = names.map((name) => {
      const bytes = files[name];
      const packed = bytes instanceof Uint8Array ? bytes : new Uint8Array(String(bytes).length);
      if (!(bytes instanceof Uint8Array)) {
        for (let i = 0; i < packed.length; i++) packed[i] = String(bytes).charCodeAt(i) & 0xff;
      }
      size += 8 + name.length + packed.length;
      return { name, packed };
    });
    const image = new Uint8Array(size);
    const view = new DataView(image.buffer);
    let offset = 0;
    for (const { name, packed } of parts) {
      view.setUint32(offset, name.length);
      view.setUint32(offset + 4, packed.length);
      offset += 8;
      for (let i = 0; i < name.length; i++) image[offset + i] = name.charCodeAt(i) & 0xff;
      offset += name.length;
      image.set(packed, offset);
      offset += packed.length;
    }
    const manifest = JSON.stringify({
      runToken: msg?.runToken,
      expected: msg?.expected,
      mode: msg?.mode,
      launch: msg?.launch,
      candidate: { ...candidate, files: sha256Hex(image) },
    });
    return sha256Hex(new TextEncoder().encode(manifest)) + ":" + sha256Hex(image);
  } catch {
    return "";
  }
}

/** The expression-evaluator subview of a complete authored binding map. */
function expressionBindings(
  sourceBindings: Record<string, { kind: SourceBindingKind; num: number }>,
): DebugBindings {
  const bindings: DebugBindings = {};
  for (const [name, binding] of Object.entries(sourceBindings)) {
    if (binding.kind === "variable" || binding.kind === "flag" || binding.kind === "string")
      bindings[name] = { kind: binding.kind, num: binding.num };
  }
  return bindings;
}

/**
 * Complete typed binding-map equality. The captured build identity hashes
 * bindings projected to bare numbers, so a kind-only change — variable to
 * flag at the same num — keeps an identical buildId while the expression
 * subview the plans resolve under genuinely differs. The lane compares the
 * full typed map so such drift still installs fresh source authority. A
 * lane with no map reads as empty.
 */
function sameSourceBindings(
  installed: Record<string, { kind: SourceBindingKind; num: number }> | null,
  candidate: Record<string, { kind: SourceBindingKind; num: number }>,
): boolean {
  const before = installed ?? {};
  const names = Object.keys(before);
  if (names.length !== Object.keys(candidate).length) return false;
  return names.every((name) => {
    const next = candidate[name];
    return next !== undefined && before[name]!.kind === next.kind && before[name]!.num === next.num;
  });
}

interface ValidatedCandidate {
  readonly files: Map<string, Uint8Array>;
  readonly record: Record<string, Uint8Array>;
  readonly profile: ProfileId | undefined;
  readonly sources: Record<string, string>;
  readonly sourceBindings: Record<string, { kind: SourceBindingKind; num: number }>;
  readonly bindings: DebugBindings;
  readonly buildId: string;
  readonly revision: string;
}

/**
 * The wire-level candidate contract, checked before any deeper work: a
 * complete files record of real bytes, a known declared profile, string sources, a well-formed complete binding map, claimed
 * identities and document-origin versions. Returns the refusal reason or
 * the detached, byte-copied candidate.
 */
function validateCandidate(
  value: unknown,
  engineProfileId: ProfileId,
): { candidate: ValidatedCandidate } | { error: string } {
  if (!isRecord(value)) return { error: "preview changes must be an object" };
  const filesValue = value["files"];
  if (!isRecord(filesValue) || Object.keys(filesValue).length === 0)
    return { error: "preview changes carries no file image" };
  for (const [name, bytes] of Object.entries(filesValue)) {
    if (!(bytes instanceof Uint8Array))
      return { error: `preview changes file '${name}' is not bytes` };
  }
  let canonical: Map<string, Uint8Array>;
  try {
    // The engine's own canonicalizer: every payload detached, every name
    // canonical, duplicates refused — the staged image never aliases a
    // caller-owned buffer.
    canonical = canonicalizeCandidateFiles(filesValue as Record<string, Uint8Array>);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  const profile = value["profile"];
  if (profile !== undefined && (typeof profile !== "string" || !Object.hasOwn(PROFILES, profile)))
    return { error: "preview changes declares an unknown profile" };
  const sourcesValue = value["sources"];
  if (!isRecord(sourcesValue) || Object.values(sourcesValue).some((s) => typeof s !== "string"))
    return { error: "preview changes sources must map logic numbers to source text" };
  const sourceBindingsValue = value["sourceBindings"];
  if (!isRecord(sourceBindingsValue))
    return { error: "preview changes sourceBindings must be a name map" };
  const sourceBindings: Record<string, { kind: SourceBindingKind; num: number }> = {};
  for (const [name, binding] of Object.entries(sourceBindingsValue)) {
    const kind = isRecord(binding) ? binding["kind"] : undefined;
    const num = isRecord(binding) ? binding["num"] : undefined;
    if (
      !BINDING_KINDS.has(kind as SourceBindingKind) ||
      !Number.isInteger(num) ||
      (num as number) < 0 ||
      (num as number) > 255
    )
      return {
        error: `preview changes binding '${name}' needs { kind: logic|picture|view|sound|flag|variable|string, num: 0..255 }`,
      };
    sourceBindings[name] = { kind: kind as SourceBindingKind, num: num as number };
  }
  const buildId = value["buildId"];
  if (typeof buildId !== "string" || buildId === "")
    return { error: "preview changes carries no claimed build identity" };
  const revision = value["revision"];
  if (typeof revision !== "string" || revision === "")
    return { error: "preview changes carries no claimed resource revision" };
  const origins = value["origins"];
  if (
    !Array.isArray(origins) ||
    origins.some(
      (origin) =>
        !isRecord(origin) ||
        typeof origin["key"] !== "string" ||
        !Number.isSafeInteger(origin["version"]) ||
        (origin["version"] as number) < 0,
    )
  )
    return { error: "preview changes origins must be a list of { key, version }" };
  const record: Record<string, Uint8Array> = {};
  for (const [name, bytes] of canonical) record[name] = bytes;
  return {
    candidate: {
      files: canonical,
      record,
      // Known profiles are verified under their own resource formats.
      profile: profile === undefined ? engineProfileId : (profile as ProfileId),
      sources: { ...(sourcesValue as Record<string, string>) },
      sourceBindings,
      bindings: expressionBindings(sourceBindings),
      buildId,
      revision,
    },
  };
}

/** Establish the boot image from verified source or exact native documents. */
function initializeProjectAdmission(
  ctx: WorkerContext,
  lane: ProjectAdmissionState,
  workspace: unknown,
  history: PortableProjectHistory | undefined,
): void {
  const files = liveImageFiles(ctx);
  const profileId = ctx.run.engine!.profile.id;
  const claims = workspace === undefined ? undefined : readProjectWorkspace(workspace);
  let nativeBindings = {};
  try {
    if (typeof claims?.["bindings"] === "string")
      nativeBindings = readBindingsDocument(claims["bindings"]);
  } catch {
    /* Native documents retain their authority. */
  }
  const native = readProjectDocuments({
    files,
    profileId,
    bindings: nativeBindings,
    sources: Object.fromEntries(
      Object.entries(claims ?? {}).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    ),
  });
  const compiled = compileWorkingProjectImage({
    files,
    profileId,
    documents: claims ?? native.documents,
    fallback: native.documents,
    ...(history !== undefined ? { history: readProjectHistory(history, sha256Hex) } : {}),
  });
  const documents = compiled.documents();
  lane.buildId = compiled.build.identity.buildId;
  lane.documentId = projectDocumentId(documents, sha256Hex);
  lane.sources = Object.fromEntries(
    Object.entries(documents)
      .filter(([key, content]) => key.startsWith("logic:") && typeof content === "string")
      .map(([key, content]) => [key.slice(6), content as string]),
  );
  const bindings = documents["bindings"];
  lane.sourceBindings =
    typeof bindings === "string"
      ? (JSON.parse(bindings) as ProjectAdmissionState["sourceBindings"])
      : {};
  lane.bindings = expressionBindings(lane.sourceBindings ?? {});
  ctx.boot.project = { documents: writeProjectWorkspace(documents), documentId: lane.documentId };
}

export interface ProjectAdmissionOptions {
  /** The host grants authority explicitly for this physical run; null denies it. */
  readonly lane: () => ProjectAdmissionState | null;
  /** Release debugger control only for the synchronous idle-boundary commit. */
  readonly commitAtBoundary?: (commit: () => PreviewUpdateResult) => PreviewUpdateResult;
  /** Prepare any attached debugger plans before mutation; return bounded installation. */
  readonly prepareSession?: (candidate: {
    build: ReturnType<typeof CaptureProjectBuild>;
    sources: Record<string, string>;
    sourceBindings: Record<string, { kind: SourceBindingKind; num: number }>;
    bindings: DebugBindings;
  }) => (() => number) | null;
}

/** Verify the adopted source authority before replacing a Create run. */
export function prepareProjectAdmissionReplacement(
  ctx: WorkerContext,
  engine: Engine,
  project: HistoryProjectDocuments | undefined,
): { lane: ProjectAdmissionState; project: HistoryProjectDocuments } | null {
  if (ctx.run.projectAdmission === null) return null;
  const lane = newProjectAdmissionState(mintPreviewRunToken(), engine);
  const detached = {
    ...ctx,
    run: { ...ctx.run, engine },
    boot: { ...ctx.boot, authoredWords: null, project: undefined },
  };
  initializeProjectAdmission(detached, lane, project?.documents, undefined);
  return { lane, project: detached.boot.project! };
}

/** Validate the opening documents against the detached interpreter before publishing it. */
export function prepareProjectBoot(
  ctx: WorkerContext,
  engine: Engine,
  boot: BootMessage,
): { lane: ProjectAdmissionState; project: HistoryProjectDocuments } {
  const lane = newProjectAdmissionState(mintPreviewRunToken(), engine);
  const detached = {
    ...ctx,
    run: { ...ctx.run, engine },
    boot: { ...ctx.boot, authoredWords: null, project: undefined },
  };
  initializeProjectAdmission(detached, lane, boot.projectDocuments, boot.projectHistory);
  return { lane, project: detached.boot.project! };
}

export function createProjectAdmission(ctx: WorkerContext, options: ProjectAdmissionOptions) {
  const control = ctx.ports.control;

  function liveLane(): ProjectAdmissionState | null {
    const lane = options.lane();
    const engine = ctx.run.engine;
    return lane !== null && engine !== null && lane.engine === engine ? lane : null;
  }

  function onPreviewUpdate(msg: Inbound<"previewUpdate">): void {
    const engine = ctx.run.engine;
    const id = isRecord(msg) && Number.isSafeInteger(msg.id) ? msg.id : 0;
    const runToken = isRecord(msg) && typeof msg.runToken === "string" ? msg.runToken : "";
    const expected = isRecord(msg) ? readIdentity(msg.expected) : null;
    const post = (outcome: PreviewUpdateOutcome): void =>
      control({ type: "previewUpdateResult", id, runToken, ...outcome });
    const refuse = (reason: string): void =>
      post({
        status: "refused",
        expected,
        current: projectAdmissionIdentity(ctx, liveLane()),
        patchGeneration: engine?.patchGeneration ?? 0,
        reason,
      });

    const lane = liveLane();
    if (lane === null || engine === null) {
      refuse("this run has no play-preview lane");
      return;
    }
    // A request without a readable transaction id cannot enter the ledger:
    // it is refused without admission so a malformed id can never squat on
    // the serial a real first request would carry.
    if (!isRecord(msg) || !Number.isSafeInteger(msg.id) || msg.id < 0) {
      refuse("preview request carries no valid transaction id");
      return;
    }

    // Dedupe by run-local transaction id + exact request digest: an exact
    // retransmission replays its settled result verbatim; the same id under
    // any other content is refused; an evicted id can never run again.
    const retained = lane.results.get(id);
    const digest = requestDigest(msg);
    if (retained !== undefined) {
      if (digest === retained.digest) {
        post({ ...retained.outcome });
      } else {
        refuse(`preview transaction ${id} was already settled under different content`);
      }
      return;
    }
    if (runToken !== lane.runToken) {
      refuse("run token does not match the play-preview lane");
      return;
    }
    if (id <= lane.highWater) {
      refuse(`preview transaction ${id} is at or below the lane's admission mark`);
      return;
    }
    lane.highWater = id;

    const settle = (outcome: PreviewUpdateOutcome): void => {
      lane.results.set(id, { digest, outcome: Object.freeze(outcome) });
      while (lane.results.size > RESULT_LEDGER_LIMIT) {
        lane.results.delete(lane.results.keys().next().value!);
      }
      post(outcome);
    };
    const settleRefused = (reason: string, cause?: unknown): void =>
      settle({
        status: "refused",
        expected,
        current: projectAdmissionIdentity(ctx, liveLane()),
        patchGeneration: engine.patchGeneration,
        reason,
        ...(cause instanceof UnbuiltRoomError ? { unbuiltRoom: cause.room } : {}),
      });

    const settleDeferred = (): void =>
      settle({
        status: "deferred",
        expected,
        current: projectAdmissionIdentity(ctx, liveLane()),
        patchGeneration: engine.patchGeneration,
      });

    // The expected identity must equal the live lane identity exactly — a
    // stale epoch, build, revision or update serial refuses before any work.
    const prior = projectAdmissionIdentity(ctx, liveLane())!;
    if (expected === null) {
      settleRefused("preview request carries no readable expected identity");
      return;
    }
    if (!sameIdentity(expected, prior)) {
      settleRefused(
        "The game changed while this edit was waiting. Reopen the game, then try Update again.",
      );
      return;
    }

    // The complete candidate contract — shape first, then the detached
    // capture: sources must reproduce their LOGIC payloads under the
    // shipped bindings, and the captured identity must equal the claimed
    // one. Caller assertion alone admits nothing.
    const validated = validateCandidate(msg.candidate, engine.profile.id);
    if ("error" in validated) {
      settleRefused(validated.error);
      return;
    }
    const candidate = validated.candidate;
    const profile = PROFILES[candidate.profile ?? engine.profile.id]!;
    if (
      msg.mode !== undefined &&
      msg.mode !== "restart" &&
      msg.mode !== "reenter" &&
      msg.mode !== "adoptRoom"
    ) {
      settleRefused("Unknown project admission action.");
      return;
    }
    if (msg.mode !== undefined && ctx.run.projectAdmission !== lane) {
      settleRefused("Open this game in Create to restart with changes.");
      return;
    }
    const previousDocuments = ctx.boot.project && readProjectWorkspace(ctx.boot.project.documents);
    let captured: ReturnType<typeof CaptureProjectBuild>;
    let documentId: string | undefined;
    let admittedDocuments: PortableProjectWorkspace | undefined;
    try {
      captured = captureProjectBuild({
        files: candidate.record,
        profileId: profile.id,
        sources: candidate.sources,
        bindings: Object.fromEntries(
          Object.entries(candidate.sourceBindings).map(([name, b]) => [
            name,
            { kind: b.kind, num: b.num },
          ]),
        ),
      });
      const documents = readProjectWorkspace(msg.candidate.documents);
      admittedDocuments = writeProjectWorkspace(documents);
      documentId = projectDocumentId(documents, sha256Hex);
      if (documentId !== msg.candidate.documentId)
        throw new Error("claimed project document identity differs from its documents");
      const compiled = compileProjectDocuments({
        files: candidate.record,
        profileId: profile.id,
        documents,
        ...(previousDocuments !== undefined && profile.id === engine.profile.id
          ? {
              base: {
                documents: previousDocuments,
                files: liveImageFiles(ctx),
                profileId: engine.profile.id,
              },
            }
          : {}),
      });
      if (
        compiled.build.identity.revision !== candidate.revision ||
        compiled.build.identity.buildId !== candidate.buildId ||
        projectDocumentId(compiled.documents(), sha256Hex) !== documentId
      )
        throw new Error("project documents do not reproduce the change image");
      const bindings = compiled.documents()["bindings"];
      if (bindings !== undefined && typeof bindings === "string") {
        const complete = JSON.parse(bindings) as Record<
          string,
          { kind: SourceBindingKind; num: number }
        >;
        if (!sameSourceBindings(complete, candidate.sourceBindings))
          throw new Error("project bindings differ from change bindings");
      } else if (Object.keys(candidate.sourceBindings).length > 0)
        throw new Error("change bindings lack project documents");
    } catch (error) {
      settleRefused(
        `change build capture failed: ${String(error instanceof Error ? error.message : error)}`,
      );
      return;
    }
    if (captured.identity.buildId !== candidate.buildId) {
      settleRefused("claimed build identity does not match the verified capture");
      return;
    }
    if (captured.identity.revision !== candidate.revision) {
      settleRefused("claimed resource revision does not match the verified capture");
      return;
    }

    const adoptingRoom = msg.mode === "adoptRoom";
    if (
      adoptingRoom &&
      (candidate.revision !== prior.revision || profile.id !== engine.profile.id)
    ) {
      settleRefused(
        "The game changed while this room was being built. Reopen the game, then try again.",
      );
      return;
    }

    // Source-authority drift the native verdict cannot see: the captured
    // build identity covers source text and bytes but projects bindings to
    // bare numbers, so a kind-only change is a real authority change hiding
    // behind an identical buildId. Computed before commit so the engine's
    // unchanged verdict still inherits the strict idle boundary.
    const sourceAuthorityChanged =
      documentId !== lane.documentId ||
      captured.identity.buildId !== lane.buildId ||
      !sameSourceBindings(lane.sourceBindings, candidate.sourceBindings);
    const launchMetadataOnly =
      previousDocuments !== undefined &&
      captured.identity.buildId === lane.buildId &&
      captured.identity.revision === prior.revision &&
      diffProjectDocuments(previousDocuments, readProjectWorkspace(admittedDocuments!)).every(
        (change) =>
          change.key === "world" &&
          sameWorldGameContent(previousDocuments["world"], change.content),
      );

    // The complete candidate's cross-resource truth, checked detached
    // before any commit: literal resource, word and item references
    // resolved on the candidate's own container under the selected profile
    // and the full binding map. Capture verifies identities, not
    // references — an error-severity diagnostic (a dangling literal target,
    // an undecodable instruction stream, an unreadable document) refuses
    // the whole candidate while variable-indirect targets stay warnings
    // under the existing policy. Missing-room generation is an explicit
    // host policy and is never inferred from the candidate here.
    let inspection: ReturnType<typeof inspectProjectReferences>;
    try {
      const container = openStagedContainer(candidate.files, profile);
      validateCompleteImage(
        container,
        profile,
        ctx.boot.selectedSoundDevice,
        openStagedContainer(engine.containerFiles, engine.profile),
      );
      inspection = inspectProjectReferences({
        container,
        profile,
        bindings: candidate.sourceBindings,
        allowMissingRooms: ctx.run.projectAdmission === lane && ctx.boot.authorRooms,
      });
    } catch (error) {
      settleRefused(
        `change image cannot be inspected: ${String(
          error instanceof Error ? error.message : error,
        )}`,
      );
      return;
    }
    const existing: Record<string, number> = Object.create(null);
    const marker = (finding: (typeof inspection.diagnostics)[number]) =>
      JSON.stringify([finding.document, finding.code, finding.command, finding.message]);
    if (ctx.run.projectAdmission === lane) {
      const baseline = inspectProjectReferences({
        container: openStagedContainer(
          new Map(Object.entries(liveImageFiles(ctx))),
          engine.profile,
        ),
        profile: engine.profile,
        bindings: lane.sourceBindings ?? {},
        allowMissingRooms: ctx.boot.authorRooms,
      });
      for (const finding of baseline.diagnostics)
        if (finding.severity === "error") {
          const key = marker(finding);
          existing[key] = (existing[key] ?? 0) + 1;
        }
    }
    const violations = inspection.diagnostics.filter((finding) => {
      if (finding.severity !== "error") return false;
      const key = marker(finding);
      if ((existing[key] ?? 0) > 0) {
        existing[key]!--;
        return false;
      }
      return true;
    });
    if (violations.length > 0) {
      const first = violations[0]!;
      settleRefused(
        `changes fail detached project validation: ${first.document}: ${first.message}` +
          (violations.length > 1 ? ` (+${violations.length - 1} more)` : ""),
      );
      return;
    }

    const ordinary = msg.mode === undefined && ctx.run.projectAdmission === lane;
    if (msg.launch && msg.mode !== "reenter" && !ordinary) {
      settleRefused("Update and launch needs room-entry admission.");
      return;
    }
    const before = openContainer(engine.containerFiles, { profile: engine.profile });
    const after = openContainer(candidate.files, { profile });
    // A room that gets another number keeps its game: the hero, and what lies there.
    const rooms = renumberedRooms(before, after);
    const renumbered = replacesPart(before, after);
    const room = rooms.get(engine.vars[0]!) ?? engine.vars[0]!;
    const roomStays = after.getResource("logic", room) !== null;
    const removedCurrentRoom = !roomStays && before.getResource("logic", room) !== null;
    // An ordinary update goes in where the game stands when its room starts the same on the new
    // files, and starts the room again when it does not. A question waits for its answer first.
    // A game that stopped has nothing to keep going: every change starts its room again.
    const image = {
      files: candidate.files,
      ...(candidate.profile === undefined ? {} : { profile: candidate.profile }),
    };
    const stopped = ctx.run.cycle.stopped !== null && ctx.run.projectAdmission === lane;
    const asked = engine.hostInteractionPending && !engine.awaitingKey;
    const keeping =
      ordinary && !launchMetadataOnly ? engine.preparePreviewUpdate(image, { refit: true }) : null;
    const startsAgain = stopped
      ? roomStays && !launchMetadataOnly
      : // LOGIC 0 can run a room that has no LOGIC of its own: nothing there can start again.
        (roomStays || removedCurrentRoom) &&
        keeping !== null &&
        !(
          engine.previewKeepsMoment(keeping) &&
          (asked ||
            engine.roomEntryPending ||
            !roomStartsAgain(
              compareRoomStart(
                engine,
                candidate.files,
                ctx.boot.selectedSoundDevice,
                ctx.run.rng.word,
                ctx.ports.now,
              ),
              engine,
              candidate.files,
            ))
        );
    /** Replace the run: the whole game, or the room of a launch, on the new files. */
    const replaceRunWith = (request: RoomLaunchRequest | null): void => {
      let replacement;
      let launch: PreparedRoomLaunch | undefined;
      let debugSession: PreviewPreparedSession | undefined;
      const authority = {
        sources: candidate.sources,
        sourceBindings: candidate.sourceBindings,
        bindings: candidate.bindings,
      };
      const facade = detachedHost(ctx);
      try {
        if (request) {
          launch = prepareRoomLaunch(ctx, request, candidate.files, profile, authority);
          replacement = launch.engine;
          debugSession = launch.debugSession;
        } else {
          replacement = prepareProjectRestart(
            { files: candidate.files, profile: profile.id },
            facade.host,
            engine.profile,
            engine.containerFiles,
            engine.pcDisplay,
            engine.adoptsDeclaredScriptSize,
            engine.replayBehavior,
          );
          // The breakpoints move with the new text; the old text does not match these bytes.
          if (ctx.run.debugger.epoch)
            debugSession = ctx.fns.prepareDebugReplacement(replacement, authority);
        }
      } catch (error) {
        settleRefused(error instanceof Error ? error.message : String(error), error);
        return;
      }
      followRooms(ctx.run.progress, rooms, before);
      // Replacement starts only after complete native, document and reference validation.
      const next = newProjectAdmissionState(
        launch ? lane.runToken : mintPreviewRunToken(),
        replacement,
      );
      if (launch) {
        next.epoch = lane.epoch + 1;
        next.updateSerial = lane.updateSerial + 1;
      }
      next.buildId = candidate.buildId;
      next.documentId = documentId;
      next.sources = candidate.sources;
      next.sourceBindings = candidate.sourceBindings;
      next.bindings = candidate.bindings;
      next.highWater = lane.highWater;
      next.results = lane.results;
      const words = candidate.files.get("WORDS.TOK");
      const dictionary = new Map(
        words === undefined
          ? []
          : parseWordsTok(words).map(({ word, id }) => [word, id] as [string, number]),
      );
      installProjectRestart(
        ctx,
        replacement,
        launch ? (launch.beginning ? "beginning" : "launch") : "restart",
        {
          admission: next,
          dictionary,
          project: { documents: admittedDocuments!, documentId: documentId! },
          ...(launch
            ? {
                rng: launch.rng,
                paused: ctx.livePause,
                activate: launch.activate,
                debug: launch.debug,
              }
            : { activate: facade.activate }),
          ...(debugSession ? { debugSession } : {}),
        },
      );
      if (launch) runRoomLaunch(ctx, launch);
      else {
        ctx.fns.historyResume();
        ctx.fns.startTimers();
        ctx.fns.postFrame(true);
      }
      settle({
        status: "committed",
        expected,
        current: projectAdmissionIdentity(ctx, next),
        patchGeneration: replacement.patchGeneration,
        replacementRunToken: next.runToken,
      });
    };
    // Undo, the Agent and Change number name no room. A game that stopped, or that has a part in use
    // under its old number, starts the one it is in.
    const launch =
      msg.launch ??
      (startsAgain && roomStays && (stopped || renumbered)
        ? { room, beginning: room === 0 }
        : undefined);
    if (asked && startsAgain && roomStays && renumbered) {
      settleDeferred();
      return;
    }
    const launches = launch && (msg.mode === "reenter" || (startsAgain && !asked));
    const recorded =
      launches && !removedCurrentRoom && ctx.run.projectAdmission === lane
        ? restartInSegment(ctx, engine, launch, image)
        : null;
    if (
      msg.mode === "restart" ||
      (launches && !recorded) ||
      (msg.mode === "reenter" && removedCurrentRoom)
    ) {
      replaceRunWith(msg.mode === "restart" ? null : (launch ?? { room, beginning: true }));
      return;
    }

    let installSession: (() => number) | null;
    try {
      installSession =
        options.prepareSession?.({
          build: captured,
          sources: candidate.sources,
          sourceBindings: candidate.sourceBindings,
          bindings: candidate.bindings,
        }) ?? null;
    } catch (error) {
      settleRefused(
        `preview session plans cannot carry over: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }

    // The committed WORDS dictionary is parsed detached now — nothing that
    // can throw may run after the Engine's first live write.
    const wordsFile = candidate.files.get("WORDS.TOK");
    let committedDictionary: { word: string; id: number }[] | null = null;
    if (wordsFile !== undefined) {
      try {
        committedDictionary = parseWordsTok(wordsFile);
      } catch (error) {
        settleRefused(
          `changed WORDS.TOK could not be read: ${String(
            error instanceof Error ? error.message : error,
          )}`,
        );
        return;
      }
    }

    // Stage the whole native image detached through the Engine. Terminal
    // verdicts — malformed resources, layout/profile drift, removals —
    // are recorded on the issued plan and surface at commit; the worker
    // never interprets raw container bytes itself. The call is contractually
    // non-throwing; the guard keeps the one-result invariant if it ever
    // broke.
    let plan: PreviewUpdatePlan;
    try {
      plan = recorded?.plan ?? keeping ?? engine.preparePreviewUpdate(image, { refit: true });
    } catch (error) {
      settleRefused(
        `preview staging failed: ${String(error instanceof Error ? error.message : error)}`,
      );
      return;
    }

    // The synchronous recheck the contract demands: the lane's identity and
    // the engine's generation must still be what the candidate was staged
    // against — anything moved means the request settles refused, unstaged.
    const again = projectAdmissionIdentity(ctx, liveLane());
    if (again === null || !sameIdentity(again, prior)) {
      settleRefused(
        "The game changed while this edit was being checked. Reopen the game, then try Update again.",
      );
      return;
    }
    // Applied changes to the room's own parts show through one admitted entry.
    const roomReentry = !recorded && (msg.mode === "reenter" || startsAgain);
    // The timeline replays an entry after its image only where that image went in by itself.
    const segment =
      msg.mode === "reenter" ||
      engine.modalKind === "print" ||
      engine.awaitingKey ||
      engine.previewNeedsRoomReentry(plan)
        ? "resume"
        : "continue";
    const recordImage = (nativeChanged: boolean) =>
      ctx.fns.historyRecord({
        kind: "projectImage",
        files: Object.fromEntries(
          [...candidate.files].map(([name, bytes]) => [name, bytesToBase64(bytes)]),
        ),
        documents: admittedDocuments!,
        documentId: documentId!,
        nativeChanged,
      });
    const commit = () =>
      roomReentry
        ? commitRoomReentry(
            ctx,
            engine,
            plan,
            segment,
            segment === "continue"
              ? () => {
                  ctx.fns.debugBeforeReplace();
                  recordImage(true);
                }
              : undefined,
          )
        : engine.commitPreviewUpdate(plan, {
            // Adoption publishes sources for bytes the room answer installed.
            sourceAuthorityChanged: sourceAuthorityChanged && !adoptingRoom && !launchMetadataOnly,
            messageWaiting: ordinary || recorded !== null,
          });
    const result = options.commitAtBoundary ? options.commitAtBoundary(commit) : commit();

    if (result.status === "deferred") {
      // A busy boundary is a terminal, honest answer: nothing is queued,
      // nothing was written; the host retries at a natural boundary with a
      // fresh transaction id.
      settleDeferred();
      return;
    }
    if (result.status === "restartRequired" || result.status === "refused") {
      settle({
        status: result.status,
        expected,
        current: projectAdmissionIdentity(ctx, liveLane()),
        patchGeneration: result.patchGeneration,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
        ...(result.roomReentry === true ? { roomReentry: true } : {}),
        ...(result.unbuiltRoom === undefined ? {} : { unbuiltRoom: result.unbuiltRoom }),
      });
      return;
    }

    // Engine verdict "unchanged" names a byte-identical native image — but
    // source authority may still differ. An exact no-change (same build
    // identity and same typed bindings) reports unchanged; any
    // source/binding drift commits the verified authority with the native
    // revision untouched.
    const installed = result.status === "committed" || sourceAuthorityChanged || recorded !== null;
    if (installed) {
      followRooms(ctx.run.progress, rooms, before);
      if (ctx.run.projectAdmission === lane)
        ctx.boot.project = { documents: admittedDocuments!, documentId: documentId! };
      if (ctx.run.projectAdmission === lane && !roomReentry)
        recordImage(result.status === "committed");
      lane.sources = candidate.sources;
      lane.sourceBindings = candidate.sourceBindings;
      lane.bindings = candidate.bindings;
      lane.buildId = captured.identity.buildId;
      lane.documentId = documentId;
      lane.updateSerial += 1;
      lane.epoch = installSession === null ? lane.epoch + 1 : installSession();
      // Every external image consumer re-points at the admitted bytes: the
      // engine's own staged container is the truth these mirrors follow.
      ctx.boot.currentBootFiles = new Map(engine.containerFiles);
      // The session owns this complete image's body write. Progress autosave
      // can carry the old run while a later edit waits for restart.
      if (ctx.run.projectAdmission === lane)
        ctx.run.autosave.lastPatchGeneration = engine.patchGeneration;
      if (committedDictionary !== null && wordsFile !== undefined) {
        // The commit rebinds the engine's parser dictionary to the staged
        // map — liveDictionary keeps the boot-time content mirror (and
        // currentDictionary its alias) rather than staying a stale alias
        // of the parser's old map.
        ctx.boot.liveDictionary.clear();
        for (const { word, id: wordId } of committedDictionary)
          ctx.boot.liveDictionary.set(word, wordId);
        ctx.boot.currentDictionary = ctx.boot.liveDictionary;
        ctx.boot.authoredWords = wordsFile.slice();
      }
    }
    if (installed && roomReentry) {
      if (segment === "continue") {
        ctx.fns.historyRecord({ kind: "reenter" });
        ctx.fns.debugSessionReplaced();
      }
      ctx.fns.noteTransition();
      if (segment === "resume") ctx.fns.historyResume();
      ctx.fns.postFrame(true);
    }
    if (recorded) ctx.fns.onReenter({ type: "reenter", room: recorded.room }, true);
    // A reload needs progress for these admitted bytes, even when the last
    // periodic checkpoint belongs to the image before the edit.
    if (ctx.run.projectAdmission === lane && result.status === "committed") ctx.fns.autosave(true);
    settle({
      status: installed ? "committed" : "unchanged",
      expected,
      current: projectAdmissionIdentity(ctx, liveLane()),
      patchGeneration: engine.patchGeneration,
      ...(recorded ? { replacementRunToken: lane.runToken } : {}),
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
    });
  }

  /**
   * The read-only reconciliation a lost ack is recovered through: the
   * lane's live identity, plus the retained correlated result for a named
   * transaction — "unavailable" for an id at or below the admission mark
   * with no retained result, "unknown" for an id above the mark this run
   * never admitted. The bounded ledger cannot separate an evicted outcome
   * from a skipped lower id; "unavailable" asserts neither execution nor
   * commit, and the host must never infer rollback or replay a lower id.
   */
  function onPreviewStatus(msg: Inbound<"previewUpdateStatus">): void {
    const id = isRecord(msg) && Number.isSafeInteger(msg.id) ? msg.id : 0;
    const lane = liveLane();
    const transactionId = isRecord(msg) ? msg.transactionId : undefined;
    let transaction:
      { id: number; outcome: PreviewUpdateOutcome } | "unavailable" | "unknown" | null = null;
    if (transactionId !== undefined) {
      const tid = Number.isSafeInteger(transactionId) ? transactionId : -1;
      const retained = lane === null || tid < 0 ? undefined : lane.results.get(tid);
      if (retained !== undefined) {
        transaction = { id: tid, outcome: retained.outcome };
      } else if (lane !== null && tid >= 0 && tid <= lane.highWater) {
        transaction = "unavailable";
      } else {
        transaction = "unknown";
      }
    }
    control({
      type: "previewUpdateStatus",
      id,
      runToken: lane === null ? null : lane.runToken,
      current: projectAdmissionIdentity(ctx, liveLane()),
      transaction,
    });
  }

  return { onPreviewUpdate, onPreviewStatus };
}

/** Explicit Create on an existing ordinary MAIN run; frozen test runs retain their denial. */
export function enterProjectCreate(ctx: WorkerContext, msg: Inbound<"projectCreate">): void {
  if (!ctx.run.engine || ctx.replay.replay || !ctx.boot.createAllowed) {
    ctx.ports.control({
      type: "projectCreated",
      id: msg.id,
      reason: "Open an editable game in Create.",
    });
    return;
  }
  try {
    if (msg.progressMode !== "play") enterCreateRun(ctx);
    if (!ctx.run.projectAdmission || ctx.run.projectAdmission.engine !== ctx.run.engine) {
      const lane = newProjectAdmissionState(mintPreviewRunToken(), ctx.run.engine);
      initializeProjectAdmission(ctx, lane, msg.documents, msg.history);
      ctx.run.projectAdmission = lane;
    }
    ctx.ports.control({
      type: "projectCreated",
      id: msg.id,
      grant: {
        runToken: ctx.run.projectAdmission.runToken,
        identity: projectAdmissionIdentity(ctx, ctx.run.projectAdmission)!,
      },
    });
  } catch (cause) {
    ctx.ports.control({
      type: "projectCreated",
      id: msg.id,
      reason: String(cause instanceof Error ? cause.message : cause),
    });
  }
}
