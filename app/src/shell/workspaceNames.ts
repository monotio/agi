/** App navigation and coordinated renames use the shared LOGIC server. */
import { createLogicLspServer, type LogicLanguageProject } from "../../../src/logic/lspServer.ts";
import type { ProjectSnapshot } from "../../../src/authoring/projectModel.ts";
import { readBindingsDocument } from "../../../src/authoring/projectDocuments.ts";
import { parseWordsTok } from "../../../src/logic/words.ts";
import { offsetAt, type WorkspaceEdit } from "../../../src/logic/lspTypes.ts";
import { spliceText } from "../../../src/logic/textEdit.ts";
import { projectOperandInfos, type BindingInfo } from "../../../src/logic/projectNames.ts";
import { numberedLabel, documentLabel } from "../../../src/logic/numberedLabels.ts";
import { systemName, systemMeaning } from "../../../src/logic/systemNames.ts";
import { disassembleLogic } from "../../../src/logic/disassembler.ts";
import { PROFILES } from "../../../src/runtime/profile.ts";
import type { ProfileId } from "../../../src/runtime/profile.ts";
import type { EngineApi } from "../engine/engineContext.ts";

type NamesSnapshot = Pick<ProjectSnapshot, "read" | "keys" | "version">;

function namesProject(
  snapshot: NamesSnapshot,
  profileId: ProfileId,
  includeDocuments = true,
): LogicLanguageProject {
  const words = snapshot.read("words")?.content;
  const bindings = snapshot.read("bindings")?.content;
  return {
    profileId,
    words:
      typeof words === "string"
        ? (JSON.parse(words) as [string, number][])
        : words
          ? parseWordsTok(words).map(({ word, id }) => [word, id])
          : [],
    bindings: typeof bindings === "string" ? readBindingsDocument(bindings) : {},
    documents: Object.fromEntries(
      snapshot.keys
        .filter((key) => includeDocuments && key.startsWith("logic:"))
        .flatMap((key) => {
          const document = snapshot.read(key);
          return typeof document?.content === "string"
            ? [[key, { source: document.content, version: document.version }]]
            : [];
        }),
    ),
    bindingDocument: {
      uri: "agi-project:///bindings.json",
      source: typeof bindings === "string" ? bindings : "{}",
    },
  };
}
export function workspaceBindingInfos(
  snapshot: NamesSnapshot,
  profileId: ProfileId,
): BindingInfo[] {
  const server = createLogicLspServer({ project: namesProject(snapshot, profileId) });
  return server.handle({ jsonrpc: "2.0", id: 1, method: "agi/bindings" })!.result as BindingInfo[];
}
export interface ReservedStateInfo extends BindingInfo {
  readonly meaning: string;
  readonly usage: string;
}
/** Both creator names and interpreter slots keep numeric order within each kind. */
export function workspaceGameStateInfos(
  snapshot: NamesSnapshot,
  profileId: ProfileId,
  includeUses = true,
): {
  game: BindingInfo[];
  builtin: ReservedStateInfo[];
} {
  const project = namesProject(snapshot, profileId, includeUses);
  const infos = includeUses
    ? workspaceOperandInfos(snapshot, profileId).filter(
        (info) => info.kind === "flag" || info.kind === "variable",
      )
    : Object.entries(project.bindings)
        .filter(([, binding]) => binding.kind === "flag" || binding.kind === "variable")
        .map(([name, binding]) => ({ name, kind: binding.kind!, num: binding.num, uses: [] }));
  const game = infos.filter(
    (info) =>
      info.name &&
      Object.hasOwn(project.bindings, info.name) &&
      info.name !== systemName(info.kind, info.num),
  );
  game.sort((a, b) =>
    a.kind === b.kind
      ? a.num - b.num || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      : a.kind === "flag"
        ? -1
        : 1,
  );
  const builtin: ReservedStateInfo[] = [];
  for (const kind of ["flag", "variable"])
    for (let num = 0; num <= (kind === "flag" ? 15 : 26); num++) {
      const uses = infos
        .filter((info) => info.kind === kind && info.num === num)
        .flatMap((info) => info.uses);
      // The operand index can describe a literal both by name and by slot.
      const unique = uses.filter(
        (use, index) =>
          uses.findIndex(
            (other) =>
              other.key === use.key &&
              other.range.start.line === use.range.start.line &&
              other.range.start.character === use.range.start.character,
          ) === index,
      );
      builtin.push({
        name: numberedLabel(kind, num),
        kind,
        num,
        uses: unique,
        meaning: systemMeaning(kind, num)!,
        usage: [
          ...new Set(unique.map((use) => documentLabel(use.key, { bindings: project.bindings }))),
        ].join(", "),
      });
    }
  return { game, builtin };
}
function workspaceOperandInfos(snapshot: NamesSnapshot, profileId: ProfileId): BindingInfo[] {
  const project = namesProject(snapshot, profileId);
  const documents = { ...project.documents };
  for (const key of snapshot.keys) {
    if (!key.startsWith("logic:")) continue;
    const content = snapshot.read(key)?.content;
    if (content instanceof Uint8Array)
      documents[key] = {
        source: disassembleLogic(content, {
          profile: PROFILES[profileId],
          dictionary: new Map(project.words),
        }),
        version: snapshot.version(key),
      };
  }
  return projectOperandInfos({ ...project, documents });
}

/** Resolve literal operands with the same source inventory as named references. */
export function workspaceReferenceAt(
  snapshot: NamesSnapshot,
  profileId: ProfileId,
  key: string,
  position: { line: number; character: number },
): BindingInfo | undefined {
  return workspaceOperandInfos(snapshot, profileId).find((info) =>
    info.uses.some(
      (use) =>
        use.key === key &&
        use.range.start.line === position.line &&
        use.range.start.character <= position.character &&
        use.range.end.character >= position.character,
    ),
  );
}

/** Named aliases and literal slots share every use of the same operand. */
export function workspaceReferenceInfo(
  snapshot: NamesSnapshot,
  profileId: ProfileId,
  info: BindingInfo,
): BindingInfo {
  const uses = workspaceOperandInfos(snapshot, profileId)
    .filter(
      (entry) => entry.kind === info.kind && entry.num === info.num && entry.logic === info.logic,
    )
    .flatMap((entry) => entry.uses);
  return {
    ...info,
    uses: uses
      .filter(
        (use, index) =>
          uses.findIndex(
            (other) =>
              other.key === use.key &&
              other.range.start.line === use.range.start.line &&
              other.range.start.character === use.range.start.character,
          ) === index,
      )
      .sort((a, b) =>
        a.key < b.key
          ? -1
          : a.key > b.key
            ? 1
            : a.range.start.line - b.range.start.line ||
              a.range.start.character - b.range.start.character,
      ),
  };
}

const STAGED_EDIT_STATUSES = new Set([
  "draft",
  "committed",
  "unchanged",
  "diagnostics",
  "restartRequired",
  "deferred",
]);

/** Resolve, verify and stage a language-server edit against the captured revision and sources. */
export async function applyWorkspaceEdit(input: {
  readonly session:
    | {
        workingSnapshot(): Pick<ProjectSnapshot, "revision" | "keys" | "read">;
        stage(
          changes: readonly { key: string; content: string }[],
        ): Promise<{ readonly status: string }>;
      }
    | null
    | undefined;
  readonly revision: number;
  readonly edit: WorkspaceEdit;
  readonly expectedSource: (key: string, uri: string) => string | undefined;
  readonly uriOf?: (key: string) => string;
  readonly currentSource?: (key: string, source: string) => boolean;
  readonly messages: {
    readonly projectChanged: string;
    readonly sourceChanged: string;
    readonly waiting: string;
  };
}): Promise<void> {
  const base = input.session?.workingSnapshot();
  if (!input.session || !base || base.revision !== input.revision)
    throw new Error(input.messages.projectChanged);
  const uriOf = input.uriOf ?? ((key: string) => `agi-project:///logic.${key.slice(6)}.lgc`);
  const changes = input.edit.documentChanges.map((change) => {
    const uri = change.textDocument.uri;
    const key =
      uri === "agi-project:///bindings.json"
        ? "bindings"
        : base.keys.find((candidate) => candidate.startsWith("logic:") && uriOf(candidate) === uri);
    const source = key ? base.read(key)?.content : undefined;
    if (
      !key ||
      typeof source !== "string" ||
      source !== input.expectedSource(key, uri) ||
      (input.currentSource && !input.currentSource(key, source))
    )
      throw new Error(input.messages.sourceChanged);
    const content = spliceText(
      source,
      change.edits.map((entry) => ({
        start: offsetAt(source, entry.range.start),
        end: offsetAt(source, entry.range.end),
        text: entry.newText,
      })),
    ).text;
    return { key, content };
  });
  const outcome = await input.session.stage(changes);
  if (!STAGED_EDIT_STATUSES.has(outcome.status)) throw new Error(input.messages.waiting);
}

/** Rename a name across the project from the current working copy, after pending edits save. */
export async function renameBindingInWorkspace(
  engine: EngineApi,
  flush: (() => Promise<unknown>) | undefined,
  name: string,
  newName: string,
): Promise<void> {
  await flush?.();
  const base = engine.getProjectSession()?.workingSnapshot();
  if (!base) throw new Error("Open a project to rename its parts.");
  const project = namesProject(base, engine.roomMap.resources.value.profile?.id ?? "2.936");
  const response = createLogicLspServer({ project }).handle({
    jsonrpc: "2.0",
    id: 1,
    method: "agi/renameBinding",
    params: { name, newName },
  })!;
  if (response.error) throw new Error(response.error.message);
  await applyWorkspaceEdit({
    session: engine.getProjectSession(),
    revision: base.revision,
    edit: response.result as WorkspaceEdit,
    expectedSource: (key) =>
      key === "bindings" ? project.bindingDocument?.source : project.documents[key]?.source,
    messages: {
      projectChanged: "The project changed. Try Rename again.",
      sourceChanged: "The source changed. Try Rename again.",
      waiting: "The game is waiting. Try Rename at the next game boundary.",
    },
  });
}
