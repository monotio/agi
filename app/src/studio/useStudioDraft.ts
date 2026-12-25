/**
 * PICTURE editor's working draft: the picture text being edited, its undo
 * history, the compiled result and the last check, all against the text and
 * resource revision last saved (or opened). Every edit goes through the kernel
 * (applyEdits), then the lens locks (studioLocks.ts), which an edit of whole
 * items passes in any lens (lensRules.ts editUnlocks); a refused edit changes
 * nothing and says why. An accepted edit that changes other items' output
 * (a fill that pours differently) carries its side effects, for the notice.
 * An edit is one operation or a batch (a
 * multi-selection's move, copy or delete): a batch is checked as one edit of
 * all its items and recorded as one undo step, or refused whole. A drag is one gesture: `move` previews each frame's
 * candidate from the text the gesture started on, and `end` records one undo
 * step or snaps back. The workspace has its own Undo; this one serves the
 * notice of a recolour.
 */

import { computed, onScopeDispose, shallowRef, toValue, watch, type MaybeRefOrGetter } from "vue";
import type { ResourceRevision } from "../../../src/gameIdentity.ts";
import type { AgiProfile } from "../../../src/runtime/profile.ts";
import {
  begin,
  cancel,
  commit,
  createHistory,
  record,
  undo as undoStep,
  type EditHistory,
} from "../../../src/studio/editHistory.ts";
import { applyEdits, type EditOperation } from "../../../src/studio/editOperations.ts";
import { compileEditDocument, type CompiledDocument } from "../../../src/studio/editValidation.ts";
import { editUnlocks, WHOLE_ITEM_OPERATIONS } from "../../../src/studio/lensRules.ts";
import {
  parsePictureDocument,
  pictureItemAtLine,
  PICTURE_ITEM_ID,
  serializePictureDocument,
  type PictureDocument,
} from "../../../src/studio/pictureDocument.ts";
import { kernelDetail, plainKernelRefusal } from "./studioMessages.ts";
import type { SideEffectReport } from "../../../src/studio/sideEffects.ts";
import {
  checkStudioEdit,
  refusalText,
  studioSideEffects,
  violationCells,
  type LensUnlocks,
  type StudioCheck,
} from "./studioLocks.ts";
import type { StudioLens } from "./studioView.ts";

/** What the draft starts from: the text Studio opened on and its revision. */
export interface DraftBase {
  readonly source: string;
  /** The booted resource revision; undefined when the picture cannot be saved. */
  readonly revision: ResourceRevision | undefined;
}

export interface StudioDraftOptions {
  readonly base: MaybeRefOrGetter<DraftBase>;
  readonly profile: MaybeRefOrGetter<AgiProfile>;
  readonly priorityBase?: MaybeRefOrGetter<number | undefined>;
  readonly lens: MaybeRefOrGetter<StudioLens>;
  readonly unlocks: MaybeRefOrGetter<LensUnlocks>;
}

/** Why an edit did not happen: `message` in plain words, `detail` the technical account. */
export type DraftRefusal =
  | { readonly kind: "kernel"; readonly message: string; readonly detail?: string }
  | {
      readonly kind: "lock";
      readonly message: string;
      readonly detail: string;
      readonly check: StudioCheck;
      /** The cells that broke a rule, for the canvas flash. */
      readonly cells: Uint8Array;
    };

/** A candidate the draft accepted: the edited document, compiled. */
export interface DraftCandidate {
  readonly source: string;
  readonly document: PictureDocument;
  readonly compiled: CompiledDocument;
  /** What it changes in other items' output; null when nothing, or not asked for. */
  readonly sideEffects: SideEffectReport | null;
}

export type DraftOutcome =
  | { readonly ok: true; readonly sideEffects?: SideEffectReport | null }
  | { readonly ok: false; readonly refusal: DraftRefusal };

/** An accepted outcome, with its side effects when there are any. */
const accepted = (sideEffects: SideEffectReport | null): DraftOutcome =>
  sideEffects ? { ok: true, sideEffects } : { ok: true };

/** An id not used in `document`, derived from `base` ("bench-copy", "bench-copy-2"). */
export function freshItemId(document: PictureDocument, base: string): string {
  const stem = `${base.slice(0, 24)}-copy`.replace(/^[^a-z]+/, "item-");
  const used = new Set(document.items.map((item) => item.id));
  for (let n = 1; ; n++) {
    const id = n === 1 ? stem : `${stem}-${n}`;
    if (!used.has(id) && PICTURE_ITEM_ID.test(id)) return id;
  }
}

/**
 * An id for an item named `label` ("Red box" → "red-box"): unused in
 * `document`, or one of `members` (the items it replaces), else numbered.
 */
export function itemIdFor(
  document: PictureDocument,
  label: string,
  members: readonly string[] = [],
): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z]+|-+$/g, "")
    .slice(0, 28);
  const stem = slug === "" ? "item" : slug;
  const used = new Set(
    document.items.flatMap((item) => (members.includes(item.id) ? [] : item.id)),
  );
  for (let n = 1; ; n++) {
    const id = n === 1 ? stem : `${stem}-${n}`;
    if (!used.has(id) && PICTURE_ITEM_ID.test(id)) return id;
  }
}

/** One operation or a batch applied as one edit. */
export type DraftEdit = EditOperation | readonly EditOperation[];

const batchOf = (edit: DraftEdit): readonly EditOperation[] =>
  Array.isArray(edit) ? edit : [edit as EditOperation];

/** The items an operation (or a batch) edits: their footprints are the cells it may change. */
export function editedItems(document: PictureDocument, edit: DraftEdit): string[] {
  if (Array.isArray(edit))
    return [...new Set(edit.flatMap((op: EditOperation) => editedItems(document, op)))];
  const op = edit as EditOperation;
  switch (op.type) {
    case "setPoint":
    case "setStepColor": {
      const item = pictureItemAtLine(document, op.line);
      return item ? [item.id] : [];
    }
    case "duplicateItem":
      return [op.itemId, op.newId];
    case "insertShape":
    case "insertFill":
    case "insertPlot":
      return [op.id];
    case "combineItems":
      return [...op.itemIds, op.id];
    default:
      return [op.itemId];
  }
}

export function useStudioDraft(options: StudioDraftOptions) {
  const profile = (): AgiProfile => toValue(options.profile);
  const initial = toValue(options.base);
  /** The text and revision the game holds: the last commit, or what Studio opened. */
  const saved = shallowRef<DraftBase>(initial);
  const history = shallowRef<EditHistory>(createHistory(initial.source));
  /** The accepted candidate of the open gesture; null shows the draft itself. */
  const preview = shallowRef<DraftCandidate | null>(null);

  const source = computed(() => history.value.current);
  const document = computed(() => parsePictureDocument(source.value).document);
  const compiled = computed(() => compileEditDocument(document.value, profile()));
  const gesturing = computed(() => history.value.gesture !== undefined);
  /** Whether an edit was made here since the text was opened, also one that Undo took back. */
  const edited = computed(() => history.value.edited);

  function reset(base: DraftBase): void {
    saved.value = base;
    history.value = createHistory(base.source);
    preview.value = null;
  }
  watch(
    () => toValue(options.base),
    (base, old) => {
      if (base.source === old.source && base.revision === old.revision) return;
      if (base.source === source.value) saved.value = base;
      else reset(base);
    },
  );

  /**
   * Run `op` (or a batch) on the draft: the kernel, then the locks. Nothing
   * is recorded. `report` also works out its side effects, which a drag's
   * preview frames leave to the gesture's end.
   */
  function evaluate(op: DraftEdit, report = true): DraftCandidate | DraftRefusal {
    const result = applyEdits(document.value, batchOf(op), {
      profile: profile(),
      ...(toValue(options.priorityBase) === undefined
        ? {}
        : { priorityBase: toValue(options.priorityBase)! }),
    });
    if ("error" in result)
      return {
        kind: "kernel",
        message: plainKernelRefusal(batchOf(op)[0]!, result.error),
        detail: kernelDetail(result.error, document.value),
      };
    const after = compileEditDocument(result.document, profile());
    const edited = [
      ...new Set([...editedItems(document.value, op), ...editedItems(result.document, op)]),
    ];
    const whole = batchOf(op).every((each) => WHOLE_ITEM_OPERATIONS.includes(each.type));
    const check = checkStudioEdit(
      compiled.value,
      after,
      edited,
      toValue(options.lens),
      editUnlocks(toValue(options.unlocks), whole),
    );
    if (!check.ok)
      return {
        kind: "lock",
        ...refusalText(check),
        check,
        cells: violationCells(check),
      };
    return {
      source: serializePictureDocument(result.document),
      document: result.document,
      compiled: after,
      sideEffects: report ? studioSideEffects(compiled.value, after, edited) : null,
    };
  }

  const refused = (candidate: DraftCandidate | DraftRefusal): candidate is DraftRefusal =>
    "kind" in candidate;

  const refuse = (refusal: DraftRefusal): DraftOutcome => ({ ok: false, refusal });

  /** One edit (or batch), one undo step. */
  function apply(op: DraftEdit, label: string): DraftOutcome {
    if (gesturing.value) return refuse({ kind: "kernel", message: "Finish the drag first." });
    const candidate = evaluate(op);
    if (refused(candidate)) return refuse(candidate);
    const recorded = record(history.value, label, source.value, candidate.source);
    if (!recorded.ok)
      return refuse({
        kind: "kernel",
        message: plainKernelRefusal(batchOf(op)[0]!, recorded.reason),
        detail: kernelDetail(recorded.reason, document.value),
      });
    history.value = recorded.history;
    return accepted(candidate.sideEffects);
  }

  /** Open a gesture (a drag); its edits undo as one step. */
  function beginGesture(label: string): void {
    history.value = begin(history.value, label);
    preview.value = null;
  }

  /** Preview `op` from the gesture's start; a refusal snaps the preview back. */
  function moveGesture(op: DraftEdit): DraftOutcome {
    const candidate = evaluate(op, false);
    if (refused(candidate)) {
      preview.value = null;
      return refuse(candidate);
    }
    preview.value = candidate;
    return { ok: true };
  }

  /** Close the gesture with `op`: one undo step, or back to where it started. */
  function endGesture(op: DraftEdit | null, label: string): DraftOutcome {
    if (!gesturing.value) return { ok: true };
    const candidate = op === null ? null : evaluate(op);
    preview.value = null;
    if (candidate === null || refused(candidate)) {
      const back = cancel(history.value, source.value);
      if (back.ok) history.value = back.history;
      return candidate === null ? { ok: true } : refuse(candidate);
    }
    const recorded = record(history.value, label, source.value, candidate.source);
    history.value = commit(recorded.ok ? recorded.history : history.value);
    return accepted(candidate.sideEffects);
  }

  /** Abandon the gesture (pointer cancel, Escape): nothing changes. */
  function cancelGesture(): void {
    endGesture(null, "");
  }

  function undo(): boolean {
    const result = undoStep(history.value, source.value);
    if (result.ok) history.value = result.history;
    return result.ok;
  }

  return {
    saved,
    history,
    source,
    document,
    compiled,
    preview,
    gesturing,
    edited,
    apply,
    evaluate,
    beginGesture,
    moveGesture,
    endGesture,
    cancelGesture,
    undo,
  };
}

export type StudioDraft = ReturnType<typeof useStudioDraft>;

/** Development and test builds: the draft's bytes and text on `window.__AGI_STUDIO__` for browser tests. */
export function exposeStudioDraft(draft: StudioDraft, logic?: () => string): void {
  if (!import.meta.env?.DEV) return;
  const hook = {
    bytes: () => draft.compiled.value.bytes.slice(),
    source: () => draft.source.value,
    ...(logic ? { logic } : {}),
  };
  window.__AGI_STUDIO__ = hook;
  onScopeDispose(() => {
    if (window.__AGI_STUDIO__ === hook) delete window.__AGI_STUDIO__;
  });
}
