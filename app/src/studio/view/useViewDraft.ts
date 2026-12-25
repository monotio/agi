/**
 * VIEW editor's working draft: the VIEW document being edited
 * (src/view/viewDocument.ts) and the bytes and resource revision last saved
 * (or opened). Every edit goes through the kernel (`applyViewEdit`), then
 * `validateViewEdit` with the loops the edit targets, so an accidental
 * change to any other loop is refused; a refused edit changes nothing and
 * says why. A stroke or drag is one gesture: `move` previews each candidate
 * from the document the gesture started on, and `end` makes one change or
 * snaps back. The workspace keeps the Undo steps. An untouched draft holds
 * the opened bytes themselves, so closing it writes nothing.
 */

import { computed, onScopeDispose, shallowRef, toValue, watch, type MaybeRefOrGetter } from "vue";
import type { ResourceRevision } from "../../../../src/gameIdentity.ts";
import {
  openViewDocument,
  samePixels,
  type ViewDocument,
  type ViewDocumentProfile,
} from "../../../../src/view/viewDocument.ts";
import { applyViewEdit, type ViewEdit } from "../../../../src/studio/view/viewOperations.ts";
import {
  validateViewEdit,
  type ViewValidation,
} from "../../../../src/studio/view/viewValidation.ts";
import { plainViewRefusal, validationRefusal } from "./viewMessages.ts";

/** What the draft starts from: the VIEW bytes Studio opened on and their revision. */
export interface ViewDraftBase {
  readonly bytes: Uint8Array;
  /** The booted resource revision; undefined when the view cannot be saved. */
  readonly revision: ResourceRevision | undefined;
}

/** Why an edit did not happen: `message` in plain words, `detail` the technical account. */
export interface ViewRefusal {
  readonly message: string;
  readonly detail?: string | undefined;
  /** The validation that refused it, when it was the loop check. */
  readonly check?: ViewValidation | undefined;
}

export type ViewOutcome =
  { readonly ok: true } | { readonly ok: false; readonly refusal: ViewRefusal };

/** An edit and the loops it may change (validateViewEdit's `targetLoops`). */
export interface ViewChange {
  readonly op: ViewEdit;
  /** The loops the edit targets; undefined skips the target check (loop insertions and removals renumber loops). */
  readonly targets: readonly number[] | undefined;
}

type Candidate = {
  readonly document: ViewDocument;
  /** Loops split from a shared data block by this edit (copy-on-write). */
  readonly isolated: readonly number[];
};

export function useViewDraft(options: {
  readonly base: MaybeRefOrGetter<ViewDraftBase>;
  readonly profile: MaybeRefOrGetter<ViewDocumentProfile>;
}) {
  const initial = toValue(options.base);
  /** The bytes and revision the game holds: the last commit, or what Studio opened. */
  const saved = shallowRef<ViewDraftBase>(initial);
  const document = shallowRef<ViewDocument>(
    openViewDocument(initial.bytes, toValue(options.profile)),
  );
  /** The accepted candidate of the open gesture; null shows the document itself. */
  const preview = shallowRef<ViewDocument | null>(null);
  /** The document the open gesture started from. */
  const gestureBase = shallowRef<ViewDocument | null>(null);
  /** Loops the last accepted edit split from a shared block. */
  const isolated = shallowRef<readonly number[]>([]);

  /** What the canvas and previews show: the gesture's preview, else the document. */
  const shown = computed(() => preview.value ?? document.value);
  const bytes = computed(() => document.value.payload);
  const gesturing = computed(() => gestureBase.value !== null);

  function reset(base: ViewDraftBase): void {
    saved.value = base;
    document.value = openViewDocument(base.bytes, toValue(options.profile));
    preview.value = null;
    gestureBase.value = null;
    isolated.value = [];
  }
  watch(
    () => toValue(options.base),
    (base, old) => {
      if (base.bytes === old.bytes && base.revision === old.revision) return;
      if (samePixels(base.bytes, document.value.payload)) saved.value = base;
      else reset(base);
    },
  );

  /** Run the edit on `from`: the kernel, then the loop check. The draft stays as it is. */
  function evaluate(from: ViewDocument, change: ViewChange): Candidate | ViewRefusal {
    const result = applyViewEdit(from, change.op);
    if ("error" in result) return { message: plainViewRefusal(result.error), detail: result.error };
    const check = validateViewEdit(
      from,
      result.document,
      change.targets ? { targetLoops: change.targets } : {},
    );
    if (!check.ok)
      return {
        message: validationRefusal(check),
        detail: check.violations.map((violation) => violation.message).join("\n"),
        check,
      };
    return result;
  }
  const refused = (candidate: Candidate | ViewRefusal): candidate is ViewRefusal =>
    "message" in candidate;

  const refuse = (refusal: ViewRefusal): ViewOutcome => ({ ok: false, refusal });

  function accept(candidate: Candidate): ViewOutcome {
    document.value = candidate.document;
    isolated.value = candidate.isolated;
    return { ok: true };
  }

  /** One edit. */
  const apply = (change: ViewChange): ViewOutcome => applyAll([change]);

  /**
   * Edits in order as one change (a cel moved to another loop is a copy
   * and a delete): each runs on the last one's result through the kernel and
   * its own loop check, and a refusal of any changes nothing.
   */
  function applyAll(changes: readonly ViewChange[]): ViewOutcome {
    if (gesturing.value) return refuse({ message: "Finish the stroke first." });
    let next = document.value;
    const split = new Set<number>();
    for (const change of changes) {
      const candidate = evaluate(next, change);
      if (refused(candidate)) return refuse(candidate);
      next = candidate.document;
      for (const loop of candidate.isolated) split.add(loop);
    }
    return accept({ document: next, isolated: [...split].sort((a, b) => a - b) });
  }

  /** Open a gesture (a stroke or drag); its edits are one change. */
  function beginGesture(): void {
    gestureBase.value = document.value;
    preview.value = null;
  }

  /** Preview the change from the gesture's start; a refusal snaps the preview back. */
  function moveGesture(change: ViewChange): ViewOutcome {
    if (!gestureBase.value) return { ok: true };
    const candidate = evaluate(gestureBase.value, change);
    if (refused(candidate)) {
      preview.value = null;
      return refuse(candidate);
    }
    preview.value = candidate.document;
    return { ok: true };
  }

  /** Close the gesture with `change`: one change, or back to where it started. */
  function endGesture(change: ViewChange | null): ViewOutcome {
    const start = gestureBase.value;
    gestureBase.value = null;
    preview.value = null;
    if (!start || change === null) return { ok: true };
    const candidate = evaluate(start, change);
    return refused(candidate) ? refuse(candidate) : accept(candidate);
  }

  /** Abandon the gesture (pointer cancel, Escape): nothing changes. */
  function cancelGesture(): void {
    endGesture(null);
  }

  return {
    saved,
    document,
    shown,
    bytes,
    isolated,
    gesturing,
    apply,
    applyAll,
    beginGesture,
    moveGesture,
    endGesture,
    cancelGesture,
  };
}

export type ViewDraft = ReturnType<typeof useViewDraft>;

/** Development and test builds: the draft's VIEW bytes on `window.__AGI_VIEW__` for browser tests. */
export function exposeViewDraft(draft: ViewDraft): void {
  if (!import.meta.env?.DEV) return;
  const hook = { bytes: () => draft.bytes.value.slice() };
  window.__AGI_VIEW__ = hook;
  onScopeDispose(() => {
    if (window.__AGI_VIEW__ === hook) delete window.__AGI_VIEW__;
  });
}
