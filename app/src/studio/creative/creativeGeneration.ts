import type { ReportedSpend } from "../../agent/reportedSpend.ts";
import { imageReportedSpend } from "./imageSpend.ts";
/**
 * The optional image-generation controller: review -> one explicit submit ->
 * detached offer -> explicit Use. It sits on the accepted image provider and
 * touches nothing on its own: every project fact (context tokens, materials,
 * rasters) and every write (staging) arrives through the injected host, and
 * the paid boundary is the adapter's prepared handle plus detached summary.
 *
 * Context discipline: the host's context snapshot is captured with the
 * review and re-read at every async boundary (submit, result, decode,
 * stage). A moved workspace lifetime drops the result entirely; a moved
 * base, draft or consulted source keeps a same-lifetime result as a
 * labelled comparison that cannot stage. Cancellation, unmount and
 * supersession abort nonsettling requests; there is no automatic retry,
 * and an explicit retry means a fresh review plus one fresh request.
 *
 * Ownership: async work is stamped at admission. The latest admitted
 * preparation owns the panel — an older one that resolves late is
 * dropped silently — and dispose/discard invalidate pending work so a
 * closed panel never publishes a late review or notice. The paid
 * boundary re-reads the full context after the last consulted material
 * read, synchronously before `provider.submit`. A successful stage is
 * the admitted write: the host validates the pinned context before it
 * changes anything, so its own workspaceVersion advance is consumed,
 * and a real close or workspace move during that await still consumes
 * the offer — nothing may land twice.
 */
import {
  sameVersionRef,
  versionRefKey,
  type CreativeBoardEntry,
  type CreativeSource,
  type Rect,
  type VersionRef,
} from "../../../../src/creative/catalog.ts";
import { sha256Hex } from "../../../../src/crypto.ts";
import {
  inspectCreativeImageHeader,
  orientedImageDimensions,
} from "../../../../src/creative/imageHeader.ts";
import type { CreativeImageIntake } from "../../references/creativeImageDecode.ts";
import { intakeGeneratedImage } from "./generatedImageIntake.ts";
import {
  buildBinarySelectionMaskPng,
  buildSelectionMaskPng,
  compositeSelection,
  normalizeSelection,
  CreativeSelectionError,
  type SelectionComposite,
} from "./creativeSelectionComposite.ts";
import { creativeImageFailureKind, providerFailureMessage } from "../../agent/providerFailure.ts";
import {
  CreativeImageError,
  type CreativeImageBackground,
  type CreativeImageFailure,
  type CreativeImageKind,
  type CreativeImageOffer,
  type CreativeImageProvider,
  type CreativeImageQuality,
  type CreativeImageRole,
  type CreativeImageSummary,
  type CreativeImageUsage,
  type PreparedCreativeImage,
} from "./imageProvider.ts";
import type { AiSettings } from "../../settings/aiSettings.ts";

/**
 * The saved OpenAI profile's key, whatever text provider is selected.
 * Mounts pass `() => aiSettings.value` so an image request reads only
 * `profiles.openai` — an Anthropic or stub profile key never leaves.
 * A null read (no settings mounted) reads as "no key".
 */
export function savedOpenAiCredential(
  read: () => Pick<AiSettings, "profiles"> | null,
): () => string | null {
  return () => {
    const key = read()?.profiles.openai.apiKey.trim();
    return key === undefined || key === "" ? null : key;
  };
}

/**
 * The saved Google Gemini profile's key, whatever text provider is selected.
 * Reads only `profiles.gemini` so another provider's key never leaves.
 */
export function savedGeminiCredential(
  read: () => Pick<AiSettings, "profiles"> | null,
): () => string | null {
  return () => {
    const key = read()?.profiles.gemini.apiKey.trim();
    return key === undefined || key === "" ? null : key;
  };
}

/** Everything a review consulted, as comparable tokens the host computes. */
export interface CreativeGenerationContext {
  /** The open workspace incarnation; a moved or reopened workspace changes it. */
  readonly workspaceId: string;
  readonly closed: boolean;
  /** A project write is busy; reviews wait it out. */
  readonly busy: boolean;
  /** The project's durable history lifetime. */
  readonly lifetime: string;
  /** Storage generation of the kept body. */
  readonly generation: number;
  /** Resource revision of the kept body. */
  readonly revision: string;
  /** Authoring fingerprint of the kept body. */
  readonly authoring: string;
  /** The complete draft's monotone revision. */
  readonly draftRevision: number;
  /** The workspace's own change counter: pending sources, jobs, board. */
  readonly workspaceVersion: number;
}

/** @public A source the asset picker may offer. */
export interface CreativeGenerationSourceOption {
  readonly identity: VersionRef;
  readonly key: string;
  readonly title: string;
  readonly width: number;
  readonly height: number;
  /** The source sits on the approved board. */
  readonly onBoard: boolean;
}

/** @public An approved board entry the reference picker may offer. */
export interface CreativeGenerationReferenceOption {
  /** The board entry's own identity; this is what a request names. */
  readonly identity: VersionRef;
  readonly key: string;
  /** The kept source the entry points at. */
  readonly source: VersionRef;
  readonly title: string;
  readonly roles: readonly string[];
}

/** What one explicit Use hands to the host's authoritative staging. */
interface CreativeGenerationUse {
  readonly offer: CreativeImageOffer;
  readonly intake: CreativeImageIntake;
  readonly review: CreativeGenerationReview;
  /**
   * The opaque material capture the host issued at review, when the
   * mounted workspace supports it. Opaque to the controller: only the
   * host's workspace can read or honour it.
   */
  readonly capture?: unknown;
  /** Aborts the stage: cancel and dispose both revoke it. */
  readonly signal?: AbortSignal;
}

/** Edit Use adds the locally composited result and its provenance. */
interface CreativeGenerationCompositeUse extends CreativeGenerationUse {
  readonly composite: SelectionComposite;
  /** The captured base source the composite derives from. */
  readonly base: VersionRef;
  /** The authorized base-space selection. */
  readonly selection: Rect;
}

export interface CreativeGenerationHost {
  /** Current consulted-version tokens; compared at every async boundary. */
  context(): Promise<CreativeGenerationContext>;
  /** Sources the asset picker may offer (pending and adoptable kept). */
  sources(): readonly CreativeSource[];
  /** Board entries; only approved ones may leave the browser. */
  board(): readonly CreativeBoardEntry[];
  /** One source's record plus its exact encoded original; null when moved. */
  material(
    identity: VersionRef,
  ): Promise<{ readonly record: CreativeSource; readonly encoded: Uint8Array } | null>;
  /** One source's canonical RGBA raster for an edit selection; null when moved. */
  raster(
    identity: VersionRef,
  ): Promise<{ readonly record: CreativeSource; readonly pixels: Uint8Array } | null>;
  /** The profile for the selected model holds a key. Called for UI hints and submit. */
  hasCredential(model?: string): boolean;
  /** Preferred starting image model id for the current settings and saved keys. */
  defaultModel?(): string | undefined;
  /** Open the existing AI settings so the user can save a key. */
  openSettings(): void;
  /** Track actual usage on the task that sent this request. */
  startRequest?(
    summary: CreativeImageSummary,
  ): (offer: CreativeImageOffer | null, usage?: CreativeImageUsage) => ReportedSpend | void;
  /** Actual task spend while a request is pending. */
  currentSpend?(): ReportedSpend;
  continueBudget?(): number;
  /** Decode an offer through the shared intake; defaults to the upload path. */
  intakeOffer?: (offer: CreativeImageOffer, signal?: AbortSignal) => Promise<CreativeImageIntake>;
  /**
   * Issue the workspace's opaque material capture over the consulted
   * source keys at review time. Absent on hosts without the material
   * staging seam — the controller then carries no capture and stage
   * callbacks that need one refuse `unavailable`.
   */
  issueCapture?(input: { readonly keys: readonly string[] }): unknown;
  /**
   * Stage one reviewed generated original: the mount wires the shared
   * decodeCreativeImage/importIntake path and keeps authoritative review.
   */
  stageGenerated(use: CreativeGenerationUse): Promise<CreativeSource>;
  /**
   * Stage one reviewed edit composite and its provider original with their
   * parent/derivative provenance. Absent while the material API has no
   * derivative seam: edit Use then refuses with `unavailable`.
   */
  stageComposite?(use: CreativeGenerationCompositeUse): Promise<CreativeSource>;
}

/** The form's request, copied at review; the caller may mutate it after. */
export interface CreativeGenerationInput {
  readonly kind: CreativeImageKind;
  readonly role: CreativeImageRole;
  readonly model: string;
  readonly prompt: string;
  readonly title?: string;
  readonly size: string;
  readonly quality: CreativeImageQuality;
  readonly background: CreativeImageBackground;
  readonly inputFidelity?: "low" | "high";
  /** The asset a variation or edit departs from: a source identity. */
  readonly asset?: VersionRef;
  /** Approved board entry identities to send as references. */
  readonly references?: readonly VersionRef[];
  /** Edit kind only: the authorized rectangle in canonical raster pixels. */
  readonly selection?: Rect;
}

/** One input row of the detached review, title joined to the summary data. */
interface CreativeGenerationImageReview {
  readonly title: string;
  readonly identity: VersionRef;
  readonly roles: readonly string[];
  readonly hash: string;
  readonly byteLength: number;
  readonly mime: string;
  readonly width: number;
  readonly height: number;
}

/** @public The frozen review: what leaves, whom it names and the context it pinned. */
export interface CreativeGenerationReview {
  readonly summary: CreativeImageSummary;
  readonly title?: string;
  readonly images: readonly CreativeGenerationImageReview[];
  readonly context: CreativeGenerationContext;
  readonly selection:
    | {
        readonly rect: Rect;
        readonly mask: {
          readonly hash: string;
          readonly byteLength: number;
          readonly width: number;
          readonly height: number;
        };
      }
    | undefined;
}

/** @public Workflow phases. */
export type CreativeGenerationPhase =
  "compose" | "preparing" | "review" | "submitting" | "offer" | "using";

/** Provider reasons plus the controller's own local refusals. */
export type CreativeGenerationFailure =
  | CreativeImageFailure
  /** The consulted work moved; the reviewed decision is revoked. */
  | "superseded"
  /** The workspace ended; nothing else may land. */
  | "closed"
  /** A required seam is absent (for example derivative staging). */
  | "unavailable"
  /** The issued capture was foreign, forged or revoked. */
  | "authority"
  /** Durable admission refused the write; the work may be retried. */
  | "conflict"
  | "budget";

/** The message for the player and, when it rewords the provider's text, the original. */
function failureText(error: unknown): [message: string, detail?: string] {
  const raw = error instanceof Error ? error.message : String(error);
  if (error instanceof CreativeImageError) {
    const kind = creativeImageFailureKind(error.reason, error.status);
    if (kind !== undefined) return [providerFailureMessage(kind, error.provider ?? "openai"), raw];
  }
  return [raw];
}

/** @public Failure info. */
export interface CreativeGenerationFailureInfo {
  readonly reason: CreativeGenerationFailure;
  readonly message: string;
  /** The provider's own text, kept for debugging when `message` is a plain rewording. */
  readonly detail?: string;
}

interface ConsultedMaterial {
  readonly identity: VersionRef;
  readonly encodedHash: string;
}

interface ReviewState {
  readonly record: CreativeGenerationReview;
  readonly prepared: PreparedCreativeImage;
  readonly consulted: readonly ConsultedMaterial[];
  /** The opaque material capture issued at review; undefined without the seam. */
  readonly capture: unknown;
  readonly selection:
    | {
        readonly rect: Rect;
        readonly base: {
          readonly pixels: Uint8Array;
          readonly width: number;
          readonly height: number;
        };
        readonly baseIdentity: VersionRef;
      }
    | undefined;
}

interface OfferState {
  readonly offer: CreativeImageOffer;
  readonly stale: boolean;
  readonly intake?: CreativeImageIntake;
}

interface SpendState {
  readonly reported: ReportedSpend;
  readonly budgetStopped: boolean;
}

type GenerationMachineState =
  | {
      readonly kind: "compose";
      readonly notice: string;
      readonly failure: CreativeGenerationFailureInfo | null;
      readonly spend: SpendState | null;
      readonly cancelledSubmitOpId?: number;
    }
  | {
      readonly kind: "preparing";
      readonly opId: number;
      readonly notice: string;
      readonly failure: CreativeGenerationFailureInfo | null;
    }
  | {
      readonly kind: "review";
      readonly review: ReviewState;
      readonly notice: string;
      readonly failure: CreativeGenerationFailureInfo | null;
    }
  | {
      readonly kind: "submitting";
      readonly opId: number;
      readonly review: ReviewState;
      readonly job: AbortController;
      readonly partialImage: Uint8Array | null;
      readonly spend: SpendState | null;
      readonly notice: string;
      readonly failure: CreativeGenerationFailureInfo | null;
    }
  | {
      readonly kind: "offer";
      readonly opId: number;
      readonly review: ReviewState;
      readonly offer: OfferState;
      readonly decodeController: AbortController | null;
      readonly writePending: boolean;
      readonly spend: SpendState | null;
      readonly notice: string;
      readonly failure: CreativeGenerationFailureInfo | null;
    }
  | {
      readonly kind: "using";
      readonly opId: number;
      readonly review: ReviewState;
      readonly offer: OfferState;
      readonly job: AbortController;
      readonly writeInFlight: boolean;
      readonly spend: SpendState | null;
      readonly notice: string;
      readonly failure: CreativeGenerationFailureInfo | null;
    }
  | {
      readonly kind: "disposed";
      readonly notice: string;
      readonly failure: CreativeGenerationFailureInfo | null;
    };

/**
 * Carries a refusal reason through the controller's own throws. Hosts raise
 * it from their stage callbacks on pinned-context drift: "superseded" keeps
 * a same-lifetime offer comparison-only, "closed" drops it — a plain error
 * would read as a transport failure and leave a stale offer usable.
 */
export class GenerationRefusal extends Error {
  readonly reason: CreativeGenerationFailure;
  constructor(reason: CreativeGenerationFailure, message: string) {
    super(message);
    this.name = "GenerationRefusal";
    this.reason = reason;
  }
}

export interface CreativeGenerationController {
  /** True when the host supplies derivative staging for masked selection edits. */
  readonly supportsEdit: boolean;
  /** The adapter's capability table; the form filters options by model. */
  readonly provider: CreativeImageProvider;
  readonly phase: CreativeGenerationPhase;
  readonly notice: string;
  readonly failure: CreativeGenerationFailureInfo | null;
  readonly review: CreativeGenerationReview | null;
  readonly offer: CreativeImageOffer | null;
  readonly partialImage: Uint8Array | null;
  readonly spend: ReportedSpend | null;
  /** The offer arrived after the work moved: a comparison, it cannot stage. */
  readonly offerStale: boolean;
  readonly disposed: boolean;
  readonly version: number;
  subscribe(listener: () => void): () => void;
  /** The saved profile for `model` (or any image provider if omitted) can sign a request. */
  credentialReady(model?: string): boolean;
  /** The initial model to select in the form. */
  defaultModel(): string;
  /** Open the existing AI settings. */
  openSettings(): void;
  /** Asset pick-list entries for the form. */
  sourceOptions(): readonly CreativeGenerationSourceOption[];
  /** Approved board entries for the reference pick-list. */
  referenceOptions(): readonly CreativeGenerationReferenceOption[];
  /** A source's canonical raster, for the edit-selection preview. */
  assetRaster(identity: VersionRef): Promise<{
    readonly pixels: Uint8Array;
    readonly width: number;
    readonly height: number;
  } | null>;
  /** Freeze inputs, resolve materials and build the detached review. */
  prepareReview(input: CreativeGenerationInput): Promise<void>;
  /** Send the reviewed request once. The provider charges it. */
  submit(): Promise<void>;
  readonly budgetPaused: boolean;
  continueBudget(): void;
  stopBudget(): void;
  /** Leave the held or pending review without sending; the next send reviews again. */
  discardReview(): void;
  /** Abort the in-flight request locally; a late answer is dropped. */
  cancel(): void;
  /** Drop the held offer and return to composing. */
  dismissOffer(): void;
  /** The deterministic edit composite of the held offer, when decoded. */
  editComposite(): SelectionComposite | null;
  /** Explicit Use: stage the offer through the host's authoritative path. */
  useImage(): Promise<void>;
  /** Abort nonsettling work and refuse further calls. */
  dispose(): void;
}

export interface CreativeGenerationOptions {
  readonly provider: CreativeImageProvider;
  readonly host: CreativeGenerationHost;
}

/**
 * Two context snapshots stand for the same pinned work. The host's stage
 * check uses this too, so the review's frozen tokens mean the same thing at
 * the write boundary as they did at every read boundary.
 */
function sameGenerationContext(
  a: CreativeGenerationContext,
  b: CreativeGenerationContext,
): boolean {
  return (
    a.workspaceId === b.workspaceId &&
    a.closed === b.closed &&
    a.busy === b.busy &&
    a.lifetime === b.lifetime &&
    a.generation === b.generation &&
    a.revision === b.revision &&
    a.authoring === b.authoring &&
    a.draftRevision === b.draftRevision &&
    a.workspaceVersion === b.workspaceVersion
  );
}

function isWorkspaceClosedOrMoved(
  fresh: CreativeGenerationContext,
  pinned: CreativeGenerationContext,
): boolean {
  return (
    fresh.closed || fresh.workspaceId !== pinned.workspaceId || fresh.lifetime !== pinned.lifetime
  );
}

function fail(reason: CreativeGenerationFailure, message: string): GenerationRefusal {
  return new GenerationRefusal(reason, message);
}

function spendOf(state: GenerationMachineState): SpendState | null {
  switch (state.kind) {
    case "compose":
    case "submitting":
    case "offer":
    case "using":
      return state.spend;
    case "preparing":
    case "review":
    case "disposed":
      return null;
  }
}

function mergeSpend(previous: SpendState | null, reported: ReportedSpend): SpendState {
  return {
    reported,
    budgetStopped: previous?.budgetStopped ?? false,
  };
}

class CreativeGenerationControllerImpl implements CreativeGenerationController {
  readonly provider: CreativeImageProvider;
  private readonly host: CreativeGenerationHost;
  private readonly decodeOffer: (
    offer: CreativeImageOffer,
    signal?: AbortSignal,
  ) => Promise<CreativeImageIntake>;
  private readonly listeners = new Set<() => void>();
  private state: GenerationMachineState = {
    kind: "compose",
    notice: "",
    failure: null,
    spend: null,
  };
  private versionCount = 0;
  /**
   * Async-operation ownership: every admitted operation and cancellation
   * advances the monotonic stamp so late continuations publish nothing.
   */
  private operationStamp = 0;

  constructor(options: CreativeGenerationOptions) {
    this.provider = options.provider;
    this.host = options.host;
    this.decodeOffer =
      options.host.intakeOffer ?? ((offer, signal) => intakeGeneratedImage(offer, signal));
  }

  get supportsEdit(): boolean {
    return this.host.stageComposite !== undefined;
  }
  get phase(): CreativeGenerationPhase {
    return this.state.kind === "disposed" ? "compose" : this.state.kind;
  }
  get notice(): string {
    return this.state.notice;
  }
  get failure(): CreativeGenerationFailureInfo | null {
    return this.state.failure;
  }
  get review(): CreativeGenerationReview | null {
    switch (this.state.kind) {
      case "review":
      case "submitting":
      case "offer":
      case "using":
        return this.state.review.record;
      case "compose":
      case "preparing":
      case "disposed":
        return null;
    }
  }
  get offer(): CreativeImageOffer | null {
    return this.state.kind === "offer" || this.state.kind === "using"
      ? this.state.offer.offer
      : null;
  }
  get spend(): ReportedSpend | null {
    const spend = spendOf(this.state);
    return spend ? { ...spend.reported } : null;
  }
  get partialImage(): Uint8Array | null {
    return this.state.kind === "submitting" ? this.state.partialImage : null;
  }
  get offerStale(): boolean {
    return this.state.kind === "offer" || this.state.kind === "using"
      ? this.state.offer.stale
      : false;
  }
  get disposed(): boolean {
    return this.state.kind === "disposed";
  }
  get version(): number {
    return this.versionCount;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    this.versionCount++;
    for (const listener of this.listeners) listener();
  }

  private transition(next: GenerationMachineState): void {
    this.state = next;
    this.changed();
  }

  private nextOpId(): number {
    return ++this.operationStamp;
  }

  private isCurrentOp(opId: number): boolean {
    return this.state.kind !== "disposed" && opId === this.operationStamp;
  }

  private activeState<K extends "preparing" | "submitting" | "offer" | "using">(
    kind: K,
    opId: number,
  ): Extract<GenerationMachineState, { readonly kind: K }> | null {
    if (!this.isCurrentOp(opId) || this.state.kind !== kind) return null;
    return this.state as Extract<GenerationMachineState, { readonly kind: K }>;
  }

  private refuse(reason: CreativeGenerationFailure, message: string, detail?: string): void {
    const failure: CreativeGenerationFailureInfo = {
      reason,
      message,
      ...(detail === undefined ? {} : { detail }),
    };
    this.transition({ ...this.state, failure, notice: message });
  }

  /**
   * Boundary check against the pinned review context: a closed or moved
   * workspace or lifetime refuses `closed`, any other drift refuses `superseded`.
   */
  private async checkContext(
    pinned: CreativeGenerationContext,
  ): Promise<CreativeGenerationContext> {
    const fresh = await this.host.context();
    if (isWorkspaceClosedOrMoved(fresh, pinned))
      throw fail("closed", "The workspace changed; the reviewed request was dropped.");
    if (!sameGenerationContext(fresh, pinned))
      throw fail("superseded", "The work changed since the review; review the request again.");
    return fresh;
  }

  /**
   * Every image input the review froze must still resolve to the same
   * encoded bytes; a moved or edited source revokes the decision.
   */
  private async checkConsulted(
    consulted: readonly ConsultedMaterial[],
    opId: number,
  ): Promise<void> {
    for (const entry of consulted) {
      const resolved = await this.host.material(entry.identity);
      if (!this.isCurrentOp(opId)) return;
      if (resolved === null || resolved.record.encoded.hash !== entry.encodedHash)
        throw fail("superseded", "A consulted source changed; review the request again.");
    }
  }

  credentialReady(model?: string): boolean {
    return this.host.hasCredential(model);
  }

  defaultModel(): string {
    const preferred = this.host.defaultModel?.();
    if (preferred !== undefined && Object.hasOwn(this.provider.models, preferred)) return preferred;
    const ids = Object.keys(this.provider.models);
    const keyed = ids.find((id) => this.host.hasCredential(id));
    return keyed ?? ids[0] ?? "";
  }

  openSettings(): void {
    this.host.openSettings();
  }

  sourceOptions(): readonly CreativeGenerationSourceOption[] {
    const approved = new Set(
      this.host
        .board()
        .filter((entry) => entry.approval === "approved")
        .map((entry) => versionRefKey(entry.source)),
    );
    return this.host.sources().map((record) => ({
      identity: record.identity,
      key: versionRefKey(record.identity),
      title: record.origin.title,
      width: record.normalized.width,
      height: record.normalized.height,
      onBoard: approved.has(versionRefKey(record.identity)),
    }));
  }

  referenceOptions(): readonly CreativeGenerationReferenceOption[] {
    const titles = new Map(
      this.host
        .sources()
        .map((record) => [versionRefKey(record.identity), record.origin.title] as const),
    );
    return this.host
      .board()
      .filter((entry) => entry.approval === "approved")
      .map((entry) => ({
        identity: entry.identity,
        key: versionRefKey(entry.identity),
        source: entry.source,
        title:
          titles.get(versionRefKey(entry.source)) ??
          (entry.notes === "" ? "Board reference" : entry.notes),
        roles: entry.roles,
      }));
  }

  async assetRaster(identity: VersionRef): Promise<{
    readonly pixels: Uint8Array;
    readonly width: number;
    readonly height: number;
  } | null> {
    if (this.disposed) return null;
    const found = await this.host.raster(identity);
    if (this.disposed || found === null) return null;
    return {
      pixels: found.pixels,
      width: found.record.normalized.width,
      height: found.record.normalized.height,
    };
  }

  private async resolveMaterial(
    identity: VersionRef,
    label: string,
  ): Promise<{ record: CreativeSource; encoded: Uint8Array }> {
    const resolved = await this.host.material(identity);
    if (resolved === null) throw fail("invalid-request", `${label} is not available any more.`);
    return resolved;
  }

  async prepareReview(input: CreativeGenerationInput): Promise<void> {
    if (this.state.kind === "disposed")
      return this.refuse("closed", "This generation panel is closed.");
    if (this.state.kind === "submitting" || this.state.kind === "using")
      return this.refuse("busy", "A generation is running; wait for it or cancel it first.");
    if (this.state.kind === "offer")
      return this.refuse("invalid-request", "Settle the held offer before a new request.");
    const opId = this.nextOpId();
    this.transition({ kind: "preparing", opId, notice: "", failure: null });
    if (!this.isCurrentOp(opId)) return;
    // Every offered field is read once here; the caller mutating the form
    // object afterwards cannot change what this review freezes.
    const kind = input.kind;
    const role = input.role;
    const model = input.model;
    const prompt = input.prompt;
    const title = input.title;
    const size = input.size;
    const quality = input.quality;
    const background = input.background;
    const inputFidelity = input.inputFidelity;
    const assetRef = input.asset === undefined ? undefined : { ...input.asset };
    const referenceRefs = [...(input.references ?? [])].map((ref) => ({ ...ref }));
    const selection = input.selection === undefined ? undefined : { ...input.selection };
    try {
      // The host's snapshot is a token object: own a copy so a caller
      // mutating the shared record cannot move the pinned context.
      const before = { ...(await this.host.context()) };
      if (!this.isCurrentOp(opId)) return;
      if (before.closed) throw fail("closed", "The workspace is closed.");
      if (before.busy)
        throw fail("busy", "A creative Save is in progress; try again once it finishes.");

      const titles: string[] = [];
      const consulted: ConsultedMaterial[] = [];
      const materials: {
        readonly identity: VersionRef;
        readonly roles: readonly string[];
        readonly bytes: Uint8Array;
      }[] = [];

      let selectionState: ReviewState["selection"];
      let maskBytes: Uint8Array | undefined;
      let maskSummary: NonNullable<CreativeGenerationReview["selection"]>["mask"] | undefined;
      let rect: Rect | undefined;
      if (kind === "variation" || kind === "edit") {
        if (assetRef === undefined)
          throw fail("invalid-request", `A ${kind} needs the asset it departs from.`);
        const asset = await this.resolveMaterial(assetRef, "The asset");
        if (!this.isCurrentOp(opId)) return;
        const header = inspectCreativeImageHeader(asset.encoded);
        if (!header.ok)
          throw fail("invalid-request", `The asset could not be read: ${header.message}`);
        materials.push({
          identity: { ...assetRef },
          roles: ["exact-source"],
          bytes: asset.encoded,
        });
        titles.push(asset.record.origin.title);
        consulted.push({ identity: { ...assetRef }, encodedHash: asset.record.encoded.hash });
        if (kind === "edit") {
          if (selection === undefined)
            throw fail("invalid-request", "An edit needs the authorized selection.");
          if (header.header.orientation !== 1)
            throw fail(
              "invalid-request",
              "Edit selection works on upright sources; this image carries a stored rotation.",
            );
          const raster = await this.host.raster(assetRef);
          if (!this.isCurrentOp(opId)) return;
          if (raster === null)
            throw fail("invalid-request", "The asset's pixels are not available any more.");
          const oriented = orientedImageDimensions(header.header);
          if (
            oriented.width !== raster.record.normalized.width ||
            oriented.height !== raster.record.normalized.height ||
            header.header.width !== raster.record.normalized.width ||
            header.header.height !== raster.record.normalized.height
          )
            throw fail(
              "invalid-request",
              "The asset's stored and decoded dimensions disagree; it cannot drive an edit selection.",
            );
          rect = normalizeSelection(
            selection,
            raster.record.normalized.width,
            raster.record.normalized.height,
          );
          const providerKind = this.provider.models[model]?.provider ?? "openai";
          maskBytes =
            providerKind === "gemini"
              ? buildBinarySelectionMaskPng(header.header.width, header.header.height, rect)
              : buildSelectionMaskPng(header.header.width, header.header.height, rect);
          maskSummary = {
            hash: sha256Hex(maskBytes),
            byteLength: maskBytes.length,
            width: header.header.width,
            height: header.header.height,
          };
          // The exact base the composite will protect, frozen now.
          selectionState = {
            rect: { ...rect },
            base: {
              pixels: raster.pixels.slice(),
              width: raster.record.normalized.width,
              height: raster.record.normalized.height,
            },
            baseIdentity: { ...assetRef },
          };
        }
      }

      const approved = this.host.board().filter((entry) => entry.approval === "approved");
      const seen = new Set<string>();
      for (const ref of referenceRefs) {
        const key = versionRefKey(ref);
        if (seen.has(key)) continue;
        seen.add(key);
        const entry = approved.find((candidate) => sameVersionRef(candidate.identity, ref));
        if (entry === undefined)
          throw fail("invalid-request", "Only approved board references can leave the browser.");
        const material = await this.resolveMaterial(entry.source, "A reference");
        if (!this.isCurrentOp(opId)) return;
        materials.push({
          identity: { ...entry.source },
          roles: entry.roles.map(String),
          bytes: material.encoded,
        });
        titles.push(material.record.origin.title);
        consulted.push({
          identity: { ...entry.source },
          encodedHash: material.record.encoded.hash,
        });
      }

      const prepared = this.provider.prepare({
        kind,
        role,
        model,
        prompt,
        size,
        quality,
        background,
        ...(inputFidelity !== undefined ? { inputFidelity } : {}),
        ...(materials.length > 0 && (kind === "edit" || kind === "variation")
          ? { asset: materials[0] }
          : {}),
        references: kind === "generate" ? materials : materials.slice(1),
        ...(maskBytes !== undefined ? { mask: { bytes: maskBytes } } : {}),
      });

      const pinned = await this.checkContext(before);
      if (!this.isCurrentOp(opId)) return;
      // The material capture is issued against the same pinned instant:
      // it freezes the consulted records and authority axes the Use stage
      // will recheck inside the workspace's serialized admission.
      const capture = this.host.issueCapture?.({
        keys: consulted.map((entry) => versionRefKey(entry.identity)),
      });
      if (!this.isCurrentOp(opId)) return;
      // The published review is detached and frozen: host token objects,
      // form state and board arrays mutate on their own clock, and the
      // reviewed decision must stay the one the user saw.
      const record: CreativeGenerationReview = Object.freeze({
        summary: Object.freeze(prepared.summary),
        ...(title !== undefined ? { title } : {}),
        images: Object.freeze(
          prepared.summary.images.map((image, index) =>
            Object.freeze({
              title: titles[index] ?? image.identity.id,
              identity: Object.freeze({ ...image.identity }),
              roles: Object.freeze([...image.roles]),
              hash: image.hash,
              byteLength: image.byteLength,
              mime: image.mime,
              width: image.width,
              height: image.height,
            }),
          ),
        ),
        context: Object.freeze({ ...pinned }),
        selection:
          rect !== undefined && maskSummary !== undefined
            ? Object.freeze({
                rect: Object.freeze({ ...rect }),
                mask: Object.freeze({ ...maskSummary }),
              })
            : undefined,
      });
      this.transition({
        kind: "review",
        review: { record, prepared, consulted, capture, selection: selectionState },
        notice: "",
        failure: null,
      });
    } catch (error) {
      if (!this.isCurrentOp(opId)) return;
      const reason =
        error instanceof GenerationRefusal
          ? error.reason
          : error instanceof CreativeImageError
            ? error.reason
            : error instanceof CreativeSelectionError
              ? "invalid-request"
              : "invalid-request";
      const [message, detail] = failureText(error);
      this.transition({
        kind: "compose",
        notice: message,
        failure: { reason, message, ...(detail === undefined ? {} : { detail }) },
        spend: null,
      });
    }
  }

  get budgetPaused(): boolean {
    const spend = spendOf(this.state);
    return (
      spend !== null &&
      !spend.budgetStopped &&
      spend.reported.budget !== undefined &&
      spend.reported.amount >= spend.reported.budget
    );
  }

  stopBudget(): void {
    if (this.state.kind === "disposed") return;
    if (
      this.state.kind === "compose" ||
      this.state.kind === "submitting" ||
      this.state.kind === "offer" ||
      this.state.kind === "using"
    ) {
      const spend = this.state.spend;
      this.transition({
        ...this.state,
        spend: spend === null ? null : { ...spend, budgetStopped: true },
        failure: null,
      });
      return;
    }
    this.transition({ ...this.state, failure: null });
  }

  continueBudget(): void {
    if (this.state.kind === "disposed") return;
    const budget = this.host.continueBudget?.();
    if (budget === undefined) return;
    if (
      this.state.kind === "compose" ||
      this.state.kind === "submitting" ||
      this.state.kind === "offer" ||
      this.state.kind === "using"
    ) {
      const spend = this.state.spend;
      if (spend !== null) {
        this.transition({
          ...this.state,
          spend: { reported: { ...spend.reported, budget }, budgetStopped: false },
          failure: null,
        });
        return;
      }
    }
    if (this.state.failure?.reason === "budget") {
      this.transition({ ...this.state, failure: null });
    }
  }

  async submit(): Promise<void> {
    if (this.state.kind === "disposed")
      return this.refuse("closed", "This generation panel is closed.");
    if (this.state.kind === "submitting" || this.state.kind === "using")
      return this.refuse("busy", "A generation is already running; wait for it or cancel it.");
    if (this.state.kind !== "review")
      return this.refuse("invalid-request", "Review the request before submitting.");
    const review = this.state.review;
    // The phase moves synchronously: a second click sees `submitting` and
    // refuses instead of sending a duplicate paid request.
    const opId = this.nextOpId();
    const job = new AbortController();
    this.transition({
      kind: "submitting",
      opId,
      review,
      job,
      partialImage: null,
      spend: null,
      notice: "",
      failure: null,
    });
    if (!this.isCurrentOp(opId)) return;
    let settle:
      | ((offer: CreativeImageOffer | null, usage?: CreativeImageUsage) => ReportedSpend | void)
      | undefined;
    let sent = false;
    const invokeSettle = (
      settledOffer: CreativeImageOffer | null,
      rejectedUsage?: CreativeImageUsage,
    ): ReportedSpend | undefined => {
      const usage = settledOffer?.usage ?? rejectedUsage;
      const fn = settle;
      settle = undefined;
      if (fn !== undefined) {
        const reported = fn(settledOffer, usage);
        if (reported !== undefined) return reported;
      }
      if (settledOffer !== null) {
        return imageReportedSpend(settledOffer.summary.model, settledOffer.usage);
      }
      if (sent || usage !== undefined) {
        return imageReportedSpend(review.record.summary.model, usage);
      }
      return undefined;
    };
    const applyCancelledSpend = (reported: ReportedSpend | undefined): void => {
      if (reported === undefined) return;
      const current = this.state as GenerationMachineState;
      if (current.kind === "compose" && current.cancelledSubmitOpId === opId) {
        this.transition({
          ...current,
          spend: mergeSpend(current.spend, reported),
        });
      }
    };
    try {
      await this.checkContext(review.record.context);
      if (!this.isCurrentOp(opId)) return;
      await this.checkConsulted(review.consulted, opId);
      if (!this.isCurrentOp(opId)) return;
      // The paid boundary: the last awaited host read before the request is
      // the full context itself, so a move that lands while consulted
      // material reads run still refuses the send.
      await this.checkContext(review.record.context);
      if (!this.isCurrentOp(opId)) return;
      if (!this.host.hasCredential(review.record.summary.model)) {
        const providerLabel =
          review.record.summary.provider === "gemini" ? "Google Gemini" : "OpenAI";
        throw fail("no-key", `Generation needs a saved ${providerLabel} API key.`);
      }
      settle = this.host.startRequest?.(review.record.summary);
      const beforeSpendRead = this.activeState("submitting", opId);
      if (beforeSpendRead === null) {
        applyCancelledSpend(invokeSettle(null));
        return;
      }
      const current = this.host.currentSpend?.();
      const beforeSend = this.activeState("submitting", opId);
      if (beforeSend === null) {
        applyCancelledSpend(invokeSettle(null));
        return;
      }
      this.transition({
        ...beforeSend,
        spend: current === undefined ? beforeSend.spend : mergeSpend(beforeSend.spend, current),
      });
      if (this.activeState("submitting", opId) === null) {
        applyCancelledSpend(invokeSettle(null));
        return;
      }
      sent = true;
      const offer = await this.provider.submit(review.prepared, {
        signal: job.signal,
        onPartial: (bytes) => {
          const active = this.activeState("submitting", opId);
          if (active === null) return;
          this.transition({ ...active, partialImage: bytes });
        },
      });
      // Receipt accounting stays attached to the provider request independently
      // of cancel/dispose so actual usage is always recorded on the account.
      const reportedSpend = invokeSettle(offer);
      // A transport that settles after cancel/dispose is consumed by nobody.
      const afterSettle = this.activeState("submitting", opId);
      if (afterSettle === null) {
        applyCancelledSpend(reportedSpend);
        return;
      }
      const settledSpend =
        reportedSpend === undefined
          ? afterSettle.spend
          : mergeSpend(afterSettle.spend, reportedSpend);
      this.state = {
        ...afterSettle,
        partialImage: null,
        spend: settledSpend,
      };
      const fresh = await this.host.context();
      const afterContext = this.activeState("submitting", opId);
      if (afterContext === null) return;
      if (isWorkspaceClosedOrMoved(fresh, review.record.context)) {
        const message = "The workspace changed; the arrived result was dropped.";
        this.transition({
          kind: "compose",
          notice: message,
          failure: { reason: "closed", message },
          spend: afterContext.spend,
        });
        return;
      }
      const stale = !sameGenerationContext(fresh, review.record.context);
      const needsEagerDecode = review.record.summary.kind === "edit" && !stale;
      const decodeController = needsEagerDecode ? new AbortController() : null;
      const offerOpId = this.nextOpId();
      const offerState: OfferState = { offer, stale };
      this.transition({
        kind: "offer",
        opId: offerOpId,
        review,
        offer: offerState,
        decodeController,
        writePending: false,
        spend: afterContext.spend,
        notice: stale ? "The result arrived after the work changed; it stays a comparison." : "",
        failure: null,
      });
      // An edit offer decodes eagerly so the composite preview is exact and
      // Use has the raster ready. A decode refusal keeps the detached offer.
      if (needsEagerDecode && decodeController !== null) {
        if (this.activeState("offer", offerOpId) === null) return;
        try {
          const intake = await this.decodeOffer(offer, decodeController.signal);
          if (this.activeState("offer", offerOpId) === null) return;
          const after = await this.host.context();
          const currentOffer = this.activeState("offer", offerOpId);
          if (currentOffer === null) return;
          if (isWorkspaceClosedOrMoved(after, review.record.context)) {
            const message = "The workspace changed; the arrived result was dropped.";
            this.transition({
              kind: "compose",
              notice: message,
              failure: { reason: "closed", message },
              spend: currentOffer.spend,
            });
            return;
          }
          if (!sameGenerationContext(after, review.record.context)) {
            this.transition({
              ...currentOffer,
              decodeController: null,
              offer: { offer, stale: true },
              notice: "The result arrived after the work changed; it stays a comparison.",
            });
          } else {
            this.transition({
              ...currentOffer,
              decodeController: null,
              offer: { offer, stale: false, intake },
            });
          }
        } catch (error) {
          const currentOffer = this.activeState("offer", offerOpId);
          if (currentOffer === null) return;
          this.transition({
            ...currentOffer,
            decodeController: null,
            notice: error instanceof Error ? error.message : "The result could not be decoded.",
          });
        }
      }
    } catch (error) {
      const rejectedUsage = error instanceof CreativeImageError ? error.usage : undefined;
      const reportedSpend = invokeSettle(null, rejectedUsage);
      const active = this.activeState("submitting", opId);
      if (active === null) {
        applyCancelledSpend(reportedSpend);
        return;
      }
      const settledSpend =
        reportedSpend === undefined ? active.spend : mergeSpend(active.spend, reportedSpend);
      const reason =
        error instanceof GenerationRefusal
          ? error.reason
          : error instanceof CreativeImageError
            ? error.reason
            : "transport";
      const [message, detail] = failureText(error);
      const failure: CreativeGenerationFailureInfo = {
        reason,
        message,
        ...(detail === undefined ? {} : { detail }),
      };
      // A missing key or budget pause keeps the still-live reviewed request so
      // the user can save one or continue and resubmit the identical summary;
      // every other refusal revokes the review and a new one is required.
      if (reason === "no-key" || reason === "budget") {
        this.transition({ kind: "review", review, notice: message, failure });
      } else {
        this.transition({ kind: "compose", notice: message, failure, spend: settledSpend });
      }
    } finally {
      if (settle !== undefined) {
        applyCancelledSpend(invokeSettle(null));
      }
    }
  }

  discardReview(): void {
    if (this.state.kind !== "review" && this.state.kind !== "preparing") return;
    // A pending preparation is invalidated with the held one: whichever
    // resolves later stays silent instead of reviving the request.
    this.nextOpId();
    this.transition({ kind: "compose", notice: "", failure: null, spend: null });
  }

  cancel(): void {
    if (this.state.kind === "submitting") {
      const prev = this.state;
      this.nextOpId();
      prev.job.abort();
      this.transition({
        kind: "compose",
        notice: "The request was cancelled.",
        failure: null,
        spend: prev.spend,
        cancelledSubmitOpId: prev.opId,
      });
      return;
    }
    // A use in flight keeps its held offer: aborting revokes the stage's
    // operation authority, and any already-admitted host write stays locked
    // until settled so the offer cannot stage twice.
    if (this.state.kind === "using") {
      const prev = this.state;
      const offerOpId = this.nextOpId();
      prev.job.abort();
      this.transition({
        kind: "offer",
        opId: offerOpId,
        review: prev.review,
        offer: prev.offer,
        decodeController: null,
        writePending: prev.writeInFlight,
        spend: prev.spend,
        notice: "The stage was cancelled.",
        failure: null,
      });
    }
  }

  dismissOffer(): void {
    if (this.state.kind !== "offer") return;
    const prev = this.state;
    this.nextOpId();
    prev.decodeController?.abort();
    this.transition({ kind: "compose", notice: "", failure: null, spend: prev.spend });
  }

  editComposite(): SelectionComposite | null {
    if (this.state.kind !== "offer" && this.state.kind !== "using") return null;
    const { review, offer } = this.state;
    if (review.selection === undefined || offer.intake === undefined) return null;
    return compositeSelection(
      review.selection.base,
      {
        pixels: offer.intake.pixels,
        width: offer.intake.normalized.width,
        height: offer.intake.normalized.height,
      },
      review.selection.rect,
    );
  }

  async useImage(): Promise<void> {
    if (this.state.kind === "disposed")
      return this.refuse("closed", "This generation panel is closed.");
    if (this.state.kind === "using")
      return this.refuse("busy", "The image is already being staged.");
    if (this.state.kind !== "offer")
      return this.refuse("invalid-request", "There is no result to use.");
    if (this.state.writePending)
      return this.refuse("busy", "The previous stage is still finishing.");
    if (this.state.offer.stale)
      return this.refuse("superseded", "This result predates a change; it stays a comparison.");
    const prev = this.state;
    const { review, offer } = prev;
    prev.decodeController?.abort();
    const opId = this.nextOpId();
    // A use carries its own abort authority: cancel revokes the stage
    // through this signal, dispose revokes it too.
    const job = new AbortController();
    this.transition({
      kind: "using",
      opId,
      review,
      offer,
      job,
      writeInFlight: false,
      spend: prev.spend,
      notice: "",
      failure: null,
    });
    if (!this.isCurrentOp(opId)) return;
    try {
      await this.checkContext(review.record.context);
      if (!this.isCurrentOp(opId)) return;
      await this.checkConsulted(review.consulted, opId);
      if (!this.isCurrentOp(opId)) return;
      const intake = offer.intake ?? (await this.decodeOffer(offer.offer, job.signal));
      if (!this.isCurrentOp(opId)) return;
      await this.checkContext(review.record.context);
      const beforeStage = this.activeState("using", opId);
      if (beforeStage === null) return;
      if (review.record.summary.kind === "edit") {
        if (this.host.stageComposite === undefined)
          throw fail(
            "unavailable",
            "Selection edits are unavailable in this workspace. Choose Generate or Variation.",
          );
        const composite = compositeSelection(
          review.selection!.base,
          {
            pixels: intake.pixels,
            width: intake.normalized.width,
            height: intake.normalized.height,
          },
          review.selection!.rect,
        );
        this.state = { ...beforeStage, writeInFlight: true };
        await this.host.stageComposite({
          offer: offer.offer,
          intake,
          review: review.record,
          capture: review.capture,
          signal: job.signal,
          composite,
          base: review.selection!.baseIdentity,
          selection: review.selection!.rect,
        });
      } else {
        this.state = { ...beforeStage, writeInFlight: true };
        await this.host.stageGenerated({
          offer: offer.offer,
          intake,
          review: review.record,
          capture: review.capture,
          signal: job.signal,
        });
      }
      // A resolved stage is the admitted write's receipt: the host
      // validated the pinned context before mutating, so its own
      // workspaceVersion advance is consumed here — it is not foreign
      // supersession. Consume and publish immediately before any fallible
      // observation; a status read can never revoke the write or leave the
      // staged image usable a second time.
      const committed = this.activeState("using", opId);
      if (committed === null) {
        // Even if cancelled mid-stage, if the host still committed while the
        // same offer sits waiting, consume it so it can never stage twice.
        const current = this.state as GenerationMachineState;
        if (current.kind === "offer" && current.offer.offer === offer.offer) {
          this.nextOpId();
          this.transition({
            kind: "compose",
            notice: "Image added to the workspace.",
            failure: null,
            spend: current.spend,
          });
        }
        return;
      }
      this.transition({
        kind: "compose",
        notice: "Image added to the workspace.",
        failure: null,
        spend: committed.spend,
      });
      if (!this.isCurrentOp(opId)) return;
      // Advisory only: a real close or workspace move during the await is
      // applied to current state without clobbering newer budget updates.
      const after = await this.host.context().catch(() => null);
      if (!this.isCurrentOp(opId)) return;
      if (after !== null && isWorkspaceClosedOrMoved(after, review.record.context)) {
        this.refuse("closed", "The image was staged; the workspace moved as it landed.");
      }
    } catch (error) {
      const active = this.activeState("using", opId);
      if (active === null) {
        // If cancelled while the host write was in flight and the write
        // rejected (nothing committed), unlock or update the held offer.
        const current = this.state as GenerationMachineState;
        if (
          current.kind === "offer" &&
          current.offer.offer === offer.offer &&
          current.writePending
        ) {
          const reason =
            error instanceof GenerationRefusal
              ? error.reason
              : error instanceof CreativeImageError
                ? error.reason
                : "transport";
          if (reason === "closed") {
            const [message, detail] = failureText(error);
            this.transition({
              kind: "compose",
              notice: message,
              failure: { reason, message, ...(detail === undefined ? {} : { detail }) },
              spend: current.spend,
            });
          } else if (reason === "superseded") {
            const [message, detail] = failureText(error);
            this.transition({
              ...current,
              writePending: false,
              offer: { ...current.offer, stale: true },
              notice: message,
              failure: { reason, message, ...(detail === undefined ? {} : { detail }) },
            });
          } else {
            this.transition({
              ...current,
              writePending: false,
              failure: current.failure?.reason === "busy" ? null : current.failure,
            });
          }
        }
        return;
      }
      const reason =
        error instanceof GenerationRefusal
          ? error.reason
          : error instanceof CreativeImageError
            ? error.reason
            : "transport";
      const [message, detail] = failureText(error);
      const failure: CreativeGenerationFailureInfo = {
        reason,
        message,
        ...(detail === undefined ? {} : { detail }),
      };
      if (reason === "closed") {
        // The moved workspace wins: drop the offer cleanly.
        this.transition({ kind: "compose", notice: message, failure, spend: active.spend });
      } else if (reason === "superseded") {
        // Same-lifetime drift: the offer stays a comparison that cannot stage.
        this.transition({
          kind: "offer",
          opId: this.nextOpId(),
          review,
          offer: { ...offer, stale: true },
          decodeController: null,
          writePending: false,
          spend: active.spend,
          notice: message,
          failure,
        });
      } else {
        this.transition({
          kind: "offer",
          opId: this.nextOpId(),
          review,
          offer,
          decodeController: null,
          writePending: false,
          spend: active.spend,
          notice: message,
          failure,
        });
      }
    }
  }

  dispose(): void {
    if (this.state.kind === "disposed") return;
    const prev = this.state;
    this.nextOpId();
    if (prev.kind === "submitting") {
      prev.job.abort();
    } else if (prev.kind === "using") {
      prev.job.abort();
    } else if (prev.kind === "offer") {
      prev.decodeController?.abort();
    }
    this.transition({ kind: "disposed", notice: "", failure: null });
  }
}

export function createCreativeGeneration(
  options: CreativeGenerationOptions,
): CreativeGenerationController {
  return new CreativeGenerationControllerImpl(options);
}
