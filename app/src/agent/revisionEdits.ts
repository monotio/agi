import type { AgentToolResult } from "../../../src/agent/agentState.ts";
import { sameGameTestDefinition } from "../../../src/agent/gameTestComparison.ts";
import { resolveGameTestEdit } from "../../../src/agent/gameTestsEdit.ts";
import type { GameTest } from "../../../src/agent/gameTestFormat.ts";
import {
  gameTestDefinitionChanges,
  readGameTestReviewSide,
} from "../../../src/agent/gameTestReview.ts";
import { sameProjectContent, type ProjectContent } from "../../../src/authoring/projectContent.ts";
import { renderPicture } from "../../../src/picture/renderer.ts";
import { compilePictureSource } from "../../../src/picture/source.ts";
import { PROFILES, type ProfileId } from "../../../src/runtime/profile.ts";
import { parsePictureDocument } from "../../../src/studio/pictureDocument.ts";
import { createPictureSurface, type PictureSurface } from "../../../src/types.ts";
import { buildView, type BuildViewInput } from "../../../src/view/view.ts";
import { openViewDocument, type ViewDocument } from "../../../src/view/viewDocument.ts";

type Documents = Readonly<Record<string, ProjectContent>>;

const TRANSPARENT_PIXEL = 16; // Outside the EGA palette.

type EditPart =
  | { kind: "view loops"; loops: readonly number[] }
  | { kind: "view cel"; loop: number; cel: number }
  | { kind: "item priority"; itemId: string }
  | { kind: "generated picture"; includePriority: boolean }
  | { kind: "game test"; name: string }
  | { kind: "game tests replacement"; names: readonly string[] };

interface EditTarget {
  key: string;
  content?: string | null;
  part?: EditPart;
  generatedViewReplacement?: boolean;
  // Each definition as it stood when the replacement first needed to change or remove it.
  requiredTestBaselines?: Map<string, GameTest | undefined>;
}

function validResourceIndex(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= maximum;
}

function gameTestTargets(
  input: Record<string, unknown>,
  baseline?: { tests: readonly GameTest[]; profileId: ProfileId },
): readonly EditTarget[] {
  const mode = input["mode"] ?? "merge";
  if (mode !== "merge" && mode !== "remove" && mode !== "replace") return [];
  const entries = mode === "remove" ? input["names"] : input["tests"];
  if (!Array.isArray(entries) || !entries.length) return [];
  const names = new Set<string>();
  const changed = new Map<string, GameTest | undefined>();
  for (const entry of entries as unknown[]) {
    const name =
      mode === "remove"
        ? entry
        : entry && typeof entry === "object" && "name" in entry
          ? entry.name
          : undefined;
    if (typeof name !== "string" || !name.length) return [];
    names.add(name);
    if (!baseline || mode === "remove") continue;
    const previous = baseline.tests.find((test) => test.name === name);
    try {
      const resolved = resolveGameTestEdit(
        entry,
        "test",
        PROFILES[baseline.profileId],
        mode === "merge" ? previous : undefined,
      );
      if (!sameGameTestDefinition(previous, resolved)) changed.set(name, previous);
    } catch {
      // A malformed named definition still needs a usable correction.
      changed.set(name, previous);
    }
  }
  if (mode === "replace") {
    for (const previous of baseline?.tests ?? []) {
      if (!names.has(previous.name)) changed.set(previous.name, previous);
    }
    return [
      {
        key: "tests",
        part: { kind: "game tests replacement", names: [...names].sort() },
        requiredTestBaselines: changed,
      },
    ];
  }
  return [...(changed.size ? changed.keys() : names)].map((name) => ({
    key: "tests",
    part: { kind: "game test", name },
    ...(mode === "remove" ? { content: null } : {}),
  }));
}

// Only writes with an explicit document target can establish a repair.
function editTargets(name: string, input: Record<string, unknown>): readonly EditTarget[] {
  if (name === "propose_changes") {
    const changes = input["changes"];
    return Array.isArray(changes) &&
      changes.every(
        (change: unknown): change is Required<Pick<EditTarget, "key" | "content">> =>
          change !== null &&
          typeof change === "object" &&
          "key" in change &&
          typeof change.key === "string" &&
          change.key.length > 0 &&
          "content" in change &&
          (typeof change.content === "string" || change.content === null),
      )
      ? changes.map(({ key, content }) => ({ key, content }))
      : [];
  }
  if (name === "edit_source") {
    const { kind, num } = input;
    return (kind === "logic" || kind === "picture") && validResourceIndex(num, 255)
      ? [{ key: `${kind}:${num}` }]
      : [];
  }
  if (name === "write_game_tests") return gameTestTargets(input);
  const document = Object.hasOwn(DOCUMENT_WRITES, name) ? DOCUMENT_WRITES[name] : undefined;
  if (typeof document === "string") return [{ key: document }];
  if (!document) return [];
  const id = input[document.parameter];
  if (!validResourceIndex(id, 255)) return [];
  const key = `${document.kind}:${id}`;
  switch (name) {
    case "generate_view_art": {
      const { replace, mirrorOppositeLoop, layout } = input;
      const loop = input["loop"] ?? 0;
      if (
        typeof replace !== "boolean" ||
        typeof mirrorOppositeLoop !== "boolean" ||
        !validResourceIndex(loop, 254) ||
        (layout != null && layout !== "strip" && layout !== "four_direction") ||
        (layout === "four_direction" && loop !== 0)
      )
        return [];
      const loops =
        layout === "four_direction"
          ? [0, 1, 2, 3]
          : mirrorOppositeLoop && loop < 2
            ? [0, 1]
            : [loop];
      return [{ key, part: { kind: "view loops", loops }, generatedViewReplacement: replace }];
    }
    case "edit_cels": {
      const patches = input["patches"];
      if (!Array.isArray(patches)) return [];
      const targets: EditTarget[] = [];
      for (const patch of patches as unknown[]) {
        if (typeof patch !== "object" || patch === null) return [];
        const { loop, cel } = patch as Record<string, unknown>;
        if (!validResourceIndex(loop, 254) || !validResourceIndex(cel, 254)) return [];
        targets.push({ key, part: { kind: "view cel", loop, cel } });
      }
      return targets;
    }
    case "add_priority": {
      const itemId = input["itemId"];
      return typeof itemId === "string" && itemId.length
        ? [{ key, part: { kind: "item priority", itemId } }]
        : [];
    }
    case "generate_picture_art": {
      const includePriority = input["includePriority"];
      if (typeof includePriority !== "boolean") return [];
      return [{ key, part: { kind: "generated picture", includePriority } }];
    }
    default:
      return [{ key }];
  }
}

const DOCUMENT_WRITES: Readonly<Record<string, string | { kind: string; parameter: string }>> = {
  write_logic: { kind: "logic", parameter: "room" },
  write_picture: { kind: "picture", parameter: "room" },
  generate_picture_art: { kind: "picture", parameter: "room" },
  draw_picture_items: { kind: "picture", parameter: "room" },
  add_priority: { kind: "picture", parameter: "num" },
  write_view: { kind: "view", parameter: "num" },
  generate_view_art: { kind: "view", parameter: "num" },
  edit_cels: { kind: "view", parameter: "num" },
  write_sound: { kind: "sound", parameter: "num" },
  write_notes: "notes",
  write_words: "words",
  write_objects: "inventory",
};

function coversPart(retry: EditTarget, failed: EditTarget): boolean {
  const part = failed.part;
  const attempted = retry.part;
  if (part?.kind === "generated picture")
    return (
      !attempted ||
      (attempted.kind === part.kind && (!part.includePriority || attempted.includePriority))
    );
  if (!attempted || (attempted.kind === "generated picture" && !attempted.includePriority))
    return true;
  if (!part)
    return (
      attempted.kind === "generated picture" ||
      attempted.kind === "game tests replacement" ||
      !!retry.generatedViewReplacement
    );
  if (failed.generatedViewReplacement && !retry.generatedViewReplacement) return false;
  switch (part.kind) {
    case "game test":
      return (
        attempted.kind === "game tests replacement" ||
        (attempted.kind === part.kind && attempted.name === part.name)
      );
    case "game tests replacement":
      return attempted.kind === part.kind;
    case "item priority":
      return attempted.kind === part.kind && attempted.itemId === part.itemId;
    case "view loops":
      return (
        attempted.kind === part.kind && part.loops.every((loop) => attempted.loops.includes(loop))
      );
    case "view cel":
      return attempted.kind === "view loops"
        ? attempted.loops.includes(part.loop)
        : attempted.kind === part.kind &&
            attempted.loop === part.loop &&
            attempted.cel === part.cel;
  }
}

function touchesPart(retry: EditTarget, failed: EditTarget): boolean {
  if (coversPart(retry, failed)) return true;
  const part = failed.part;
  const attempted = retry.part;
  if (
    !part ||
    part.kind === "generated picture" ||
    part.kind === "game tests replacement" ||
    failed.generatedViewReplacement
  )
    return true;
  if (part.kind === "view loops" && attempted?.kind === "view loops")
    return attempted.loops.some((loop) => part.loops.includes(loop));
  return (
    part.kind === "view loops" &&
    attempted?.kind === "view cel" &&
    part.loops.includes(attempted.loop)
  );
}

const UNREADABLE_TESTS = Symbol("unreadable tests");
type EditContent = ProjectContent | GameTest[] | typeof UNREADABLE_TESTS;

function sameEditContent(a: EditContent | null | undefined, b: EditContent | null | undefined) {
  if (a === UNREADABLE_TESTS || b === UNREADABLE_TESTS) return a === b;
  if (Array.isArray(a) || Array.isArray(b))
    return Array.isArray(a) && Array.isArray(b) && sameGameTestDefinition(a, b);
  return sameProjectContent(a, b);
}

function editContents(documents: Documents, profileId: ProfileId) {
  const profile = PROFILES[profileId]!;
  const views = new Map<string, ViewDocument | null>();
  const pictures = new Map<string, PictureSurface | null>();
  let gameTests: ReturnType<typeof readGameTestReviewSide> | undefined;

  function picture(key: string) {
    if (!pictures.has(key)) {
      const content = documents[key];
      if (content === undefined) return undefined;
      try {
        const surface = createPictureSurface();
        const payload =
          typeof content === "string" ? compilePictureSource(content, { profile }).bytes : content;
        renderPicture(payload, surface, { profile });
        pictures.set(key, surface);
      } catch {
        pictures.set(key, null);
      }
    }
    return pictures.get(key);
  }

  function tests() {
    return (gameTests ??= readGameTestReviewSide(documents["tests"], profile));
  }

  return {
    tests,
    picture,
    hasPriority(key: string) {
      return picture(key)?.priority.some((priority) => priority !== 4) ?? false;
    },
    read({ key, part, generatedViewReplacement }: EditTarget): EditContent | undefined {
      const content = documents[key];
      if (!part || content === undefined) return content;
      if (part.kind === "game test" || part.kind === "game tests replacement") {
        const side = tests();
        if (side.cause) return UNREADABLE_TESTS;
        if (part.kind === "game test") {
          const test = side.tests.find(({ name }) => name === part.name);
          return test && [test];
        }
        return [...side.tests];
      }
      if (part.kind === "generated picture") {
        const planes = picture(key);
        if (!planes) return undefined;
        if (!part.includePriority) return planes.visual;
        const pixels = new Uint8Array(planes.visual.length + planes.priority.length);
        pixels.set(planes.visual);
        pixels.set(planes.priority, planes.visual.length);
        return pixels;
      }
      if (part.kind === "item priority") {
        if (typeof content !== "string") return undefined;
        const { document, diagnostics } = parsePictureDocument(content);
        if (diagnostics.length) return undefined;
        const priority = document.items.find(({ id }) => id === part.itemId)?.priority;
        return (
          priority && document.lines.slice(priority.openLine - 1, priority.closeLine).join("\n")
        );
      }
      if (!views.has(key)) {
        try {
          const payload =
            typeof content === "string"
              ? buildView(JSON.parse(content) as BuildViewInput, profile)
              : content;
          views.set(key, openViewDocument(payload, profile));
        } catch {
          views.set(key, null);
        }
      }
      const view = views.get(key);
      if (!view) return undefined;
      const loops =
        part.kind === "view loops"
          ? part.loops.map((loop) => view.loops[loop]?.cels)
          : [view.loops[part.loop]?.cels.slice(part.cel, part.cel + 1)];
      if (loops.some((cels) => !cels?.length)) return undefined;
      if (
        part.kind === "view loops" &&
        loops.some(
          (cels) => !cels?.some((cel) => cel.pixels.some((pixel) => pixel !== cel.transparent)),
        )
      )
        return undefined;
      const artworkLoops = generatedViewReplacement ? view.loops.map(({ cels }) => cels) : loops;
      return JSON.stringify(
        artworkLoops.map((cels) =>
          cels!.map(({ width, height, transparent, pixels }) => [
            width,
            height,
            pixels.map((pixel) => (pixel === transparent ? TRANSPARENT_PIXEL : pixel)).join(","),
          ]),
        ),
      );
    },
  };
}

interface RejectedEdit {
  target: EditTarget;
  before: EditContent | undefined;
  removal: boolean;
  originalArtwork: EditContent | undefined;
  pictureVisualWrite?: Uint8Array;
  writtenLoops?: Set<number>;
  repaired?: EditContent | null;
}

function repairedTestReplacement(
  names: readonly string[],
  edited: RejectedEdit,
  after: EditContent | undefined,
): boolean {
  if (!Array.isArray(after) || !names.every((name) => after.some((test) => test.name === name)))
    return false;
  for (const [name, baseline] of edited.target.requiredTestBaselines ?? []) {
    const current = after.find((test) => test.name === name);
    if (names.includes(name) ? sameGameTestDefinition(baseline, current) : current !== undefined)
      return false;
  }
  // Even an all-echo first attempt needs a correction to its original requested scope.
  const before = Array.isArray(edited.before) ? edited.before : [];
  const changes = new Set(gameTestDefinitionChanges(before, after).map(({ name }) => name));
  return (
    names.some((name) => changes.has(name)) || before.some(({ name }) => !names.includes(name))
  );
}

/** Track failed targets against the content a follow-up can hand over. */
export function createRevisionEdits(profileId: ProfileId) {
  const rejected = new Map<string, RejectedEdit>();
  let unknownTarget = false;
  return {
    get hasRejections() {
      return unknownTarget || rejected.size > 0;
    },
    permitsFinish(documents: Documents) {
      if (unknownTarget) return false;
      const content = editContents(documents, profileId);
      return [...rejected.values()].every(
        (edit) =>
          edit.repaired !== undefined && sameEditContent(edit.repaired, content.read(edit.target)),
      );
    },
    begin(
      name: string,
      input: Record<string, unknown>,
      readDocuments: () => Documents | undefined,
    ) {
      const targets = editTargets(name, input);
      const candidates = [...rejected.values()].filter(({ target }) =>
        targets.some(({ key }) => key === target.key),
      );
      const before = candidates.length ? readDocuments() : undefined;
      return (result: AgentToolResult) => {
        if (result.success && !before) return;
        const after = readDocuments();
        if (!result.success) {
          if (!after || !targets.length) {
            unknownTarget = true;
            return;
          }
          const content = editContents(after, profileId);
          const failedTargets =
            name === "write_game_tests" && input["mode"] !== "remove"
              ? gameTestTargets(input, { tests: content.tests().tests, profileId })
              : targets;
          const changed = failedTargets.filter(
            (target) =>
              target.content === undefined ||
              !sameEditContent(target.content, content.read(target)),
          );
          for (const target of changed.length ? changed : failedTargets) {
            const id = JSON.stringify([target.key, target.part, target.generatedViewReplacement]);
            const prior = rejected.get(id);
            // The same failed operation keeps its original baseline, including an absent test.
            // A later rejection can add requirements and needs a fresh successful write.
            if (
              prior &&
              (target.part?.kind === "game test" ||
                target.part?.kind === "game tests replacement") &&
              prior.removal === (target.content === null)
            ) {
              const baselines = prior.target.requiredTestBaselines;
              if (baselines)
                for (const [name, baseline] of target.requiredTestBaselines ?? [])
                  if (!baselines.has(name)) baselines.set(name, baseline);
              delete prior.repaired;
              continue;
            }
            const before = content.read(target);
            rejected.set(id, {
              target,
              before,
              removal: target.content === null,
              // Keep the first artwork baseline across failed retries.
              originalArtwork: prior
                ? prior.originalArtwork
                : target.part?.kind === "generated picture"
                  ? content.picture(target.key)?.visual
                  : target.part?.kind === "view loops"
                    ? before
                    : undefined,
            });
          }
          return;
        }
        if (!before || !after) return;
        const previous = editContents(before, profileId);
        const current = editContents(after, profileId);
        for (const edit of candidates) {
          const writes = targets.filter(({ key }) => key === edit.target.key);
          let covered = writes.some((target) => coversPart(target, edit.target));
          const oldContent = previous.read(edit.target);
          const newContent = current.read(edit.target);
          const part = edit.target.part;
          const visual =
            part?.kind === "generated picture"
              ? current.picture(edit.target.key)?.visual
              : undefined;
          const repaired =
            edit.repaired !== undefined && sameEditContent(edit.repaired, oldContent);
          const partialPicture =
            name === "generate_picture_art" && result.details?.["warnings"] !== undefined;
          const partialView =
            !covered && writes.some(({ generatedViewReplacement }) => generatedViewReplacement);
          if (partialPicture || partialView) {
            delete edit.repaired;
            delete edit.pictureVisualWrite;
            delete edit.writtenLoops;
            continue;
          }
          let completesLoops = false;
          if (part?.kind === "view loops" && !edit.target.generatedViewReplacement) {
            if (writes.some((target) => !target.part || target.generatedViewReplacement))
              delete edit.writtenLoops;
            if (!covered) {
              for (const target of writes) {
                if (
                  target.part?.kind !== "view loops" ||
                  !touchesPart(target, edit.target) ||
                  current.read(target) === undefined
                )
                  continue;
                const written = (edit.writtenLoops ??= new Set());
                for (const loop of target.part.loops) written.add(loop);
                completesLoops = part.loops.every((loop) => written.has(loop));
              }
              covered ||= completesLoops;
            }
          }
          if (
            (part?.kind === "generated picture" && sameEditContent(edit.originalArtwork, visual)) ||
            (part?.kind === "view loops" && sameEditContent(edit.originalArtwork, newContent))
          ) {
            if (edit.repaired !== undefined || completesLoops) delete edit.writtenLoops;
            delete edit.repaired;
            delete edit.pictureVisualWrite;
            continue;
          }
          if (part?.kind === "generated picture" && part.includePriority) {
            const explicitPriority = writes.some(
              ({ part }) => part?.kind === "generated picture" && part.includePriority,
            );
            const completeWrite =
              name !== "edit_source" &&
              writes.some(({ part }) => !part || part.kind === "generated picture");
            if (
              visual &&
              completeWrite &&
              !sameProjectContent(previous.picture(edit.target.key)?.visual, visual)
            )
              edit.pictureVisualWrite = visual;
            else if (!sameProjectContent(edit.pictureVisualWrite, visual))
              delete edit.pictureVisualWrite;
            const hasPriority = current.hasPriority(edit.target.key);
            const preservesDefaultPriority =
              repaired && !completeWrite && !previous.hasPriority(edit.target.key);
            if (!explicitPriority && !hasPriority && !preservesDefaultPriority) {
              delete edit.repaired;
              continue;
            }
            const completesPriority = !!edit.pictureVisualWrite && hasPriority;
            if (!repaired && !explicitPriority && !completeWrite && !completesPriority) continue;
            covered ||= completesPriority;
          }
          if (!covered && !(repaired && writes.some((target) => touchesPart(target, edit.target))))
            continue;
          if (!completesLoops && sameEditContent(oldContent, newContent)) continue;
          if (
            newContent === UNREADABLE_TESTS ||
            (part?.kind === "game tests replacement" &&
              !repairedTestReplacement(part.names, edit, newContent)) ||
            edit.removal !== (newContent === undefined) ||
            sameEditContent(edit.before, newContent)
          )
            delete edit.repaired;
          else edit.repaired = newContent ?? null;
        }
      };
    },
  };
}
