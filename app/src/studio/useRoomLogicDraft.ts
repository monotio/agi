/**
 * The room's LOGIC as PICTURE editor's room tools (Priority lens) edits it: the annotated
 * source (`// @rule` door and edge exit fragments), its assembled bytes and
 * the flag names its edits reserved, against the text
 * last saved (or opened). Every edit is one kernel rule edit
 * (src/studio/rules/ruleEdit.ts applyRuleEdit), which proves the whole
 * logic still assembles; a refused edit changes nothing and says why.
 * Native logic the kernel cannot read is never edited here.
 *
 * Door boxes are stored in the frame of the picture as last saved: a box that
 * follows a picture item shows moved by that item's unsaved translation, and
 * the commit moves it for real (followPictureEdit), so the picture and logic
 * land together. `toStored` and `toShown` convert between the two frames.
 */

import { computed, shallowRef, toValue, watch, type MaybeRefOrGetter } from "vue";
import type { BindingKind } from "../../../src/agent/authoringState.ts";
import { assembleAuthoredLogic } from "../../../src/agent/agentState.ts";
import { parseLogicResource } from "../../../src/logic/resource.ts";
import type { PictureDocument } from "../../../src/studio/pictureDocument.ts";
import { parseLogicDocument, type LogicDocument } from "../../../src/studio/rules/logicDocument.ts";
import {
  followedItem,
  followPictureEdit,
  itemTranslation,
} from "../../../src/studio/rules/ruleBinding.ts";
import {
  applyRuleEdit,
  type RuleEditOp,
  type RuleSession,
} from "../../../src/studio/rules/ruleEdit.ts";
import { readRules, type RuleBox } from "../../../src/studio/rules/ruleModel.ts";

export type Bindings = Readonly<Record<string, { kind: BindingKind; num: number }>>;

/** The logic Studio opened on (or last saved): its annotated text and bytes. */
export interface LogicDraftBase {
  readonly source: string;
  readonly bytes: Uint8Array;
}

export interface RoomLogicDraftOptions {
  /** The editable logic, or null when the room's logic is native or absent. */
  readonly base: MaybeRefOrGetter<LogicDraftBase | null>;
  /** What an edit assembles against: dictionary, profile and the game's bindings. */
  readonly session: () => RuleSession | null;
  /** Read the saved or pending workspace text only when a Walk edit starts. */
  readonly currentSource?: (() => string | undefined) | undefined;
}

export type LogicOutcome = { readonly ok: true } | { readonly ok: false; readonly error: string };

export function useRoomLogicDraft(options: RoomLogicDraftOptions) {
  const initial = toValue(options.base);
  const saved = shallowRef<LogicDraftBase | null>(initial);
  const current = shallowRef<LogicDraftBase | null>(initial);
  /** The texts the edits here replaced: an acknowledged one of them is not a new base. */
  let earlier: string[] = [];
  /** Flag names this Studio reserved (saved or not); a commit stores them with the logic. */
  const reserved = shallowRef<Bindings>({});

  watch(
    () => toValue(options.base),
    (base, old) => {
      if (base?.source === old?.source) return;
      const own = current.value;
      const saving = own?.source !== saved.value?.source;
      saved.value = base;
      // Embedded Studio writes asynchronously. An acknowledgement of an
      // earlier draft advances the base without replacing later edits.
      if (base && own && (own.source === base.source || (saving && earlier.includes(base.source))))
        return;
      current.value = base;
      earlier = [];
    },
  );

  const editable = computed(() => current.value !== null);
  const source = computed(() => current.value?.source ?? "");
  const bytes = computed(() => current.value?.bytes ?? null);
  const dirty = computed(() => current.value?.source !== saved.value?.source);
  const parsed = computed(() => parseLogicDocument(source.value));
  const document = computed<LogicDocument>(() => parsed.value.document);
  /**
   * Annotation problems in the source as it stands (duplicated, nested or
   * unterminated rules hide or stretch rule spans); applyRuleEdit refuses
   * every edit while one stands.
   */
  const diagnostics = computed(() => parsed.value.diagnostics);

  /** The session edits assemble against: the game's bindings plus the ones reserved here. */
  function session(): RuleSession | null {
    const base = options.session();
    if (!base) return null;
    return {
      ...base,
      authoring: { ...base.authoring, bindings: { ...base.authoring.bindings, ...reserved.value } },
    };
  }

  /** Every annotated rule with its model; message numbers resolve through the assembled logic. */
  const rules = computed(() => {
    const at = session();
    if (!at || !current.value) return [];
    let messages: readonly (string | null)[];
    try {
      messages = assembleAuthoredLogic(at, source.value).messages;
    } catch {
      messages = [];
    }
    return readRules(document.value, { messages, bindings: at.authoring.bindings });
  });

  /** One rule edit. */
  function apply(op: RuleEditOp): LogicOutcome {
    const at = session();
    let state = current.value;
    const latest = options.currentSource?.();
    if (at && latest !== undefined && latest !== state?.source) {
      try {
        const compiled = assembleAuthoredLogic(at, latest);
        state = { source: latest, bytes: compiled.payload };
        saved.value = state;
        current.value = state;
        earlier = [];
      } catch {
        return { ok: false, error: "Fix the room’s LOGIC before changing its doors." };
      }
    }
    if (!at || !state) return { ok: false, error: "This room's logic is read-only here." };
    const result = applyRuleEdit(document.value, op, at);
    if (!result.ok) return result;
    if (Object.keys(result.newBindings).length > 0)
      reserved.value = { ...reserved.value, ...result.newBindings };
    earlier.push(state.source);
    current.value = { source: result.source, bytes: result.bytes };
    return { ok: true };
  }

  /**
   * The logic a commit writes for a picture going from `before` to `after`:
   * every door box that follows a moved item moves with it, and a door whose
   * item is gone from the picture stops following it. A bound rule that cannot
   * follow (native, or pushed off the picture) refuses the whole commit.
   */
  function forCommit(
    before: PictureDocument,
    after: PictureDocument,
  ):
    | {
        ok: true;
        source: string;
        bytes: Uint8Array;
        newBindings: Bindings;
      }
    | LogicOutcome {
    const at = session();
    const state = current.value;
    if (!at || !state) return { ok: false, error: "This room's logic is read-only here." };
    const followed = followPictureEdit(document.value, before, after, at);
    if (!followed.ok) return followed;
    let { document: doc, source, bytes } = followed;
    for (const { rule, item } of followed.detached) {
      if (followedItem(after, item) !== null) continue;
      const messages = parseLogicResource(bytes).messages;
      const entry = readRules(doc, { messages, bindings: at.authoring.bindings }).find(
        (candidate) => candidate.rule.id === rule,
      );
      if (!entry || entry.model === "native") continue;
      const result = applyRuleEdit(
        doc,
        { op: "updateRule", id: rule, model: entry.model, item: null },
        at,
      );
      if (!result.ok) return result;
      ({ document: doc, source, bytes } = result);
    }
    return { ok: true, source, bytes, newBindings: reserved.value };
  }

  return {
    editable,
    source,
    bytes,
    diagnostics,
    rules,
    dirty,
    reserved,
    apply,
    forCommit,
  };
}

export type RoomLogicDraft = ReturnType<typeof useRoomLogicDraft>;

/**
 * A stored door box as the room tools show it: moved by its item's unsaved
 * translation from the saved picture to the one on screen.
 */
export function toShown(
  box: RuleBox,
  item: string | null,
  saved: PictureDocument,
  shown: PictureDocument,
): RuleBox {
  const move = item === null ? null : itemTranslation(saved, shown, item);
  if (!move || (move.dx === 0 && move.dy === 0)) return box;
  return { x1: box.x1 + move.dx, y1: box.y1 + move.dy, x2: box.x2 + move.dx, y2: box.y2 + move.dy };
}

/** A box placed on screen, stored in the saved picture's frame (toShown's inverse). */
export function toStored(
  box: RuleBox,
  item: string | null,
  saved: PictureDocument,
  shown: PictureDocument,
): RuleBox {
  const move = item === null ? null : itemTranslation(saved, shown, item);
  if (!move || (move.dx === 0 && move.dy === 0)) return box;
  return { x1: box.x1 - move.dx, y1: box.y1 - move.dy, x2: box.x2 - move.dx, y2: box.y2 - move.dy };
}
