/**
 * The room's LOGIC as PICTURE editor's room tools (Priority lens) edits it: the annotated
 * source (`// @rule` door and edge exit fragments), its assembled bytes and
 * the flag names its edits reserved, against the text
 * last saved (or opened). Every edit is one kernel rule edit
 * (src/studio/rules/ruleEdit.ts applyRuleEdit), which proves the whole
 * logic still assembles; a refused edit changes nothing and says why.
 * Native logic the kernel cannot read is never edited here.
 *
 * Door boxes are stored in the frame of the picture's last finished edit. During
 * a drag a box that follows a picture item shows moved by that item's translation
 * (`toShown`, and back with `toStored`); the finished edit moves it for real
 * (`forCommit`), so the picture and logic land together.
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
  /** The workspace's text with its unsaved edits, also those Undo and Redo brought back. */
  readonly currentSource?: (() => string | undefined) | undefined;
}

export type LogicOutcome = { readonly ok: true } | { readonly ok: false; readonly error: string };

const FIX_LOGIC = "Fix the room’s LOGIC before changing its doors.";

export function useRoomLogicDraft(options: RoomLogicDraftOptions) {
  /** Flag names this Studio reserved (saved or not); a commit stores them with the logic. */
  const reserved = shallowRef<Bindings>({});
  /** The workspace's text; while that does not assemble, the last one here that did. */
  let good: { readonly base: string; readonly text: LogicDraftBase } | undefined;
  const workspace = computed((): LogicDraftBase | null => {
    const base = toValue(options.base);
    const at = base && session();
    const latest = at ? options.currentSource?.() : undefined;
    if (!at || latest === undefined || latest === base.source) return base;
    try {
      const text = { source: latest, bytes: assembleAuthoredLogic(at, latest).payload };
      good = { base: base.source, text };
      return text;
    } catch {
      return good?.base === base.source ? good.text : base;
    }
  });
  const initial = workspace.value;
  const saved = shallowRef<LogicDraftBase | null>(initial);
  const current = shallowRef<LogicDraftBase | null>(initial);
  /** The texts the edits here replaced: an acknowledged one of them is not a new base. */
  let earlier: string[] = [];

  watch(workspace, (base, old) => {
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
  });
  /** The workspace holds LOGIC text that does not assemble: nothing here may replace it. */
  function broken(): boolean {
    const latest = options.currentSource?.();
    return latest !== undefined && latest !== saved.value?.source;
  }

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
    const state = current.value;
    if (!at || !state) return { ok: false, error: "This room's logic is read-only here." };
    if (broken()) return { ok: false, error: FIX_LOGIC };
    const result = applyRuleEdit(document.value, op, at);
    if (!result.ok) return result;
    if (Object.keys(result.newBindings).length > 0)
      reserved.value = { ...reserved.value, ...result.newBindings };
    earlier.push(state.source);
    current.value = { source: result.source, bytes: result.bytes };
    return { ok: true };
  }

  /**
   * The logic that goes with a picture edit from `before` to `after`: every
   * door box that follows a moved item moves with it, and a door whose item the
   * edit took away stops following it. A door that cannot follow (native, or
   * pushed off the picture) stays where it is, and `stayed` says why.
   */
  function forCommit(
    before: PictureDocument,
    after: PictureDocument,
  ):
    | { ok: true; source: string; bytes: Uint8Array; stayed: readonly string[] }
    | Extract<LogicOutcome, { ok: false }> {
    const at = session();
    const state = current.value;
    if (!at || !state) return { ok: false, error: "This room's logic is read-only here." };
    const followed = followPictureEdit(document.value, before, after, at);
    if (!followed.ok) return followed;
    let { document: doc, source, bytes } = followed;
    for (const { rule, item } of followed.detached) {
      if (followedItem(after, item) !== null || followedItem(before, item) === null) continue;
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
    if (source !== state.source && broken()) return { ok: false, error: FIX_LOGIC };
    return { ok: true, source, bytes, stayed: followed.stayed };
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
 * A stored door box as the room tools show it: moved by its item's translation
 * from the last finished edit to the picture on screen.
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

/** A box placed on screen, stored in the last finished edit's frame (toShown's inverse). */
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
