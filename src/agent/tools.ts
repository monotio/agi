/**
 * Authoring agent tool definitions, schemas, and deterministic execution handlers.
 *
 * Framework-free TypeScript, zero dependencies. Runs in browser, Web Worker,
 * and Node. When the LLM calls these tools, they run the real engine compiler
 * and renderer, returning exact diagnostics on syntax/bounds errors so the
 * model can self-correct in its agent loop.
 */

import { CORE_AGENT_TOOLS } from "./coreToolDefinitions.ts";
import { prepareToolArguments } from "./schemaValidate.ts";
import { buildWordsTok, type WordEntry } from "../logic/words.ts";
import { STANDARD_NAV_WORDS } from "../template/template.ts";
import { renderPicture, type PictureFillDiagnostic } from "../picture/renderer.ts";
import {
  compilePictureSource,
  PictureSourceSyntaxError,
  readPictureSource,
} from "../picture/source.ts";
import { computePictureMetrics, DEFAULT_HORIZON } from "../picture/metrics.ts";
import {
  screenObjectLayoutFeedback,
  colourGrid,
  editReport,
  formatLayoutDiff,
  formatPriorityDiagnostics,
  layoutDiff,
  PICTURE_COMPARISON_LEGEND,
  pictureComparisonPng,
} from "./pictureFeedback.ts";
import { viewFeedback } from "./viewFeedback.ts";
import { logicProblems, normalizeAuthoredLogic } from "./logicText.ts";
import { readInventoryObjects } from "./inventory.ts";
import { decodeInventoryFile } from "../runtime/inventoryFile.ts";
import { resourceCacheHint, resourceSetHint } from "./authoringState.ts";
import { AUTHORING_TOOLS } from "./authoringToolDefinitions.ts";
import {
  editableSource,
  executeAuthoringTool,
  resolveSourceEdit,
  sourceContextRevision,
} from "./authoringTools.ts";
import { CEL_TOOLS, executeCelTool } from "./celTools.ts";
import {
  executeSelectionEditTool,
  SELECTION_TOOL_NAMES,
  SELECTION_TOOLS,
  SELECTION_REQUIRED,
  type SelectionEdit,
} from "./selectionTools.ts";
import {
  compileViewSource,
  viewSourceWarnings,
  ViewSourceSyntaxError,
} from "../view/viewSource.ts";
import { SOUND_TOOLS, executeSoundTool } from "./soundTools.ts";
import { PICTURE_TOOLS, executePictureTool } from "./pictureTools.ts";
import {
  IMAGE_GEN_TOOL_NAMES,
  IMAGE_GEN_TOOLS,
  executeImageGenTool,
  type AgentImageGenerator,
} from "./imageGenTools.ts";
import {
  COMMAND_REFERENCE_TOOL,
  readCommandReference,
  relatedCommands,
} from "./commandReference.ts";
import { ROOM_TOOLS, executeRoomTool } from "./roomTools.ts";
import { verifyPlanConnections, type PlanConnection } from "./roomMap.ts";
import { readableResources } from "../container/container.ts";
import { sameBytes } from "../authoring/projectContent.ts";
import { buildSound, type SoundNoteInput, type SoundTrackInput } from "./soundBuilder.ts";
import { AUTHORING_GUIDE_TOOL, readAuthoringGuide } from "./authoringGuide.ts";
import {
  NO_REFERENCES,
  VIEW_REFERENCE_TOOL,
  viewReference,
  type ReferenceSource,
} from "./referenceTools.ts";
import { GAME_TEST_TOOLS, executeGameTestTool } from "./gameTests.ts";
import {
  readStoredTests,
  runFinishGameTests,
  rerunAffectedTests,
  type TouchedResource,
  type GameTestOutcome,
} from "./gameTestsRunner.ts";
import { gameTestDefinitionChanges } from "./gameTestReview.ts";
import { parseGameTests } from "./gameTestFormat.ts";
import { finishReport, readTestReasons } from "./finishReport.ts";
import { playtestRoom, validateGenesis } from "./playtest.ts";
import { serializeAgentLog } from "./toolTransport.ts";
import { disassembleLogic } from "../logic/disassembler.ts";
import { buildView, parseView, type BuildViewInput } from "../view/view.ts";
import { createPictureSurface, RESOURCE_KINDS, type ResourceKind } from "../types.ts";
import { describeKeyWord } from "../runtime/keys.ts";
import {
  assembleAuthoredLogic,
  authoredLogicSource,
  authoredPictureSource,
  buildObjectFile,
  type AgentSessionState,
  type AgentToolImage,
  type AgentToolResult,
} from "./agentState.ts";
import {
  FRAME_HEIGHT,
  FRAME_WIDTH,
  MAX_FRAMES,
  SHEET_GAP,
  frameToPng,
  framesToContactSheet,
  textRows,
  type AgentFrame,
  type EngineStateSource,
  type FramePlane,
  type FrameSource,
} from "./frames.ts";
import { colourTableForProfile } from "../runtime/colourTables.ts";

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: {
    readonly type: "object";
    readonly additionalProperties: false;
    readonly properties: Record<string, unknown>;
    readonly required: readonly string[];
  };
}

export type { SoundNoteInput, SoundTrackInput } from "./soundBuilder.ts";
export { buildSound, midiToAgiDivisor, parseNoteToMidi } from "./soundBuilder.ts";
export {
  IMAGE_GEN_TOOL_NAMES,
  IMAGE_GEN_TOOLS,
  type AgentImageGenerator,
  type AgentImageGenerateRequest,
  type AgentImageGenerateOutcome,
  type GeneratedImageBitmap,
} from "./imageGenTools.ts";

/** Shared JSON Schemas: OpenAI uses strict mode; Anthropic uses non-strict transport. */
export const AGENT_TOOLS: readonly ToolDefinition[] = [
  ...AUTHORING_TOOLS,
  ...CEL_TOOLS,
  ...SOUND_TOOLS,
  ...PICTURE_TOOLS,
  ...IMAGE_GEN_TOOLS,
  ...ROOM_TOOLS,
  COMMAND_REFERENCE_TOOL,
  AUTHORING_GUIDE_TOOL,
  ...GAME_TEST_TOOLS,
  ...CORE_AGENT_TOOLS,
  ...SELECTION_TOOLS,
  VIEW_REFERENCE_TOOL,
];

/**
 * Whole-game authoring tools for Genesis, room creation and Remix.
 * Selection tools require the editor context supplied by the workspace.
 */
export const AUTHORING_TOOL_NAMES: readonly string[] = AGENT_TOOLS.map((tool) => tool.name).filter(
  (name) => !SELECTION_TOOL_NAMES.includes(name),
);

/** Compact one-line-per-family metrics summary for the write_picture tool result. */
function formatPictureMetrics(m: {
  fillCoverage: number;
  distinctColors: number;
  edgeDensity: number;
  regionCount: number;
  commandCount: number;
  priorityBandFraction: number;
  priorityBands: number;
  priorityHorizonSanity: number;
  walkableFraction: number;
}): string {
  const pct = (n: number): string => `${(n * 100).toFixed(1)}%`;
  return [
    `fill coverage ${pct(m.fillCoverage)} (target >= 95%), ${m.distinctColors} distinct colours (target 8-14)`,
    `${m.commandCount} commands, ${m.regionCount} regions, edge density ${pct(m.edgeDensity)}`,
    `priority: ${pct(m.priorityBandFraction)} of cells in priority bands, ${m.priorityBands} distinct bands, walkable below horizon ${pct(m.walkableFraction)}, sky above horizon on band 4 ${pct(m.priorityHorizonSanity)}`,
  ].join("\n");
}

/** "0-3, 7, 20-22" for a sorted list of resource numbers. */
function formatNumberRanges(nums: readonly number[]): string {
  const out: string[] = [];
  for (let i = 0; i < nums.length;) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1]! === nums[j]! + 1) j++;
    out.push(i === j ? String(nums[i]!) : `${nums[i]!}-${nums[j]!}`);
    i = j + 1;
  }
  return out.join(", ");
}

/**
 * Execute an agent tool call against the session state.
 * Returns { success, error, details } for direct inclusion in the model transcript.
 */
function listResources(session: AgentSessionState, kindArg: unknown): AgentToolResult {
  const filter = typeof kindArg === "string" ? kindArg.trim().toLowerCase() : "";
  const kinds: readonly ResourceKind[] =
    filter === "" ? RESOURCE_KINDS : RESOURCE_KINDS.filter((k) => k === filter);
  if (kinds.length === 0) {
    return {
      success: false,
      error: `Unknown resource kind '${filter}'. Use one of: ${RESOURCE_KINDS.join(", ")}, or null for all.`,
    };
  }
  const present: Record<string, number[]> = {};
  const free: Record<string, number[]> = {};
  const corrupt: Record<string, number[]> = {};
  const lines: string[] = [];
  for (const kind of kinds) {
    const have: number[] = [];
    const broken: number[] = [];
    for (let n = 0; n <= 255; n++) {
      let bytes: Uint8Array | null;
      try {
        bytes = session.container.getResource(kind, n);
      } catch {
        broken.push(n);
        bytes = null;
      }
      if (bytes !== null) have.push(n);
    }
    const lowestFree: number[] = [];
    for (let n = kind === "logic" ? 0 : 1; n <= 255 && lowestFree.length < 8; n++) {
      if (!have.includes(n) && !broken.includes(n)) lowestFree.push(n);
    }
    present[kind] = have;
    corrupt[kind] = broken;
    free[kind] = lowestFree;
    lines.push(
      `${kind}: ${have.length} present${have.length > 0 ? ` [${formatNumberRanges(have)}]` : ""}; next free: ${lowestFree.join(", ")}`,
    );
  }
  return {
    success: true,
    message: `Container resources:\n${lines.join("\n")}`,
    details: { present, free, corrupt, genesisComplete: session.genesisComplete },
  };
}

export function executeAgentTool(
  session: AgentSessionState,
  name: string,
  args: Record<string, unknown>,
): AgentToolResult {
  const call = prepareAgentToolCall(name, args);
  if (!call.success) return call;
  return withEvidenceOrigin(session, name, executeValidatedAgentTool(session, name, call.args));
}

/** Tools that boot a fresh interpreter against the staged file set. */
const BOOT_ORIGIN_TOOLS: ReadonlySet<string> = new Set(["playtest_room", "run_game_tests"]);

/** Tools whose result is static reference text, not evidence about the game. */
const REFERENCE_TOOLS: ReadonlySet<string> = new Set([
  "read_authoring_guide",
  "read_command_reference",
  "read_diagnostic",
]);

/**
 * Every game-facing result records where its evidence came from and which
 * resource set it describes: "staged" for reads and writes of the session
 * container, "boot" for fresh boot simulations against that set. A "boot"
 * verdict is not proof the paused live game resumes correctly — resume
 * validation is a separate host concern.
 */
function withEvidenceOrigin(
  session: AgentSessionState,
  name: string,
  result: AgentToolResult,
): AgentToolResult {
  if (REFERENCE_TOOLS.has(name)) return result;
  return {
    ...result,
    details: {
      ...result.details,
      // A simulation that ran from a recorded replay or a restored live
      // checkpoint already stamps a more specific origin; keep it.
      origin: result.details?.["origin"] ?? {
        kind: BOOT_ORIGIN_TOOLS.has(name) ? "boot" : "staged",
        resourceSet: resourceSetHint(session),
      },
    },
  };
}

/** Both public dispatchers must validate before reading live data or changing resources. */
function prepareAgentToolCall(
  name: string,
  args: Record<string, unknown>,
): { success: true; args: Record<string, unknown> } | { success: false; error: string } {
  const definition = AGENT_TOOLS.find((tool) => tool.name === name);
  if (!definition) return { success: false, error: `Unknown tool: '${name}'.` };
  const { args: repaired, problems } = prepareToolArguments(definition.parameters, args);
  return problems
    ? {
        success: false,
        error: `Invalid arguments for ${name}; nothing was changed. ${problems}`,
      }
    : { success: true, args: repaired };
}

/**
 * A write's result carries the verdict of the stored game tests its change can
 * affect: verdict first, so the agent sees the consequence in the same turn.
 */
function withGameTestVerdict(
  session: AgentSessionState,
  result: AgentToolResult,
  touched: readonly TouchedResource[],
): AgentToolResult {
  const rerun = rerunAffectedTests(session, touched);
  if (!rerun) return result;
  return {
    ...result,
    success: result.success && rerun.outcomes.every((test) => test.passed),
    ...(!rerun.outcomes.every((test) => test.passed) ? { error: `Game tests: ${rerun.line}` } : {}),
    message: `Game tests: ${rerun.line}${result.message ? ` ${result.message}` : ""}`,
    details: {
      ...result.details,
      gameTests: rerun.outcomes,
      gameTestsRerun: rerun.selection,
      gameTestsFailed: !rerun.outcomes.every((test) => test.passed),
    },
  };
}
/**
 * The resources a successful write reports touching: its writtenResources
 * plus the WORDS.TOK/OBJECT files a composite write updated (a dictionary or
 * inventory change can affect commands in tests of any room), deduplicated.
 */
function touchedResources(result: AgentToolResult): TouchedResource[] {
  const touched: TouchedResource[] = [];
  const written = result.details?.["writtenResources"];
  if (Array.isArray(written))
    for (const entry of written) {
      const resource = entry as { kind?: unknown; num?: unknown } | null;
      if (typeof resource?.kind === "string" && typeof resource.num === "number")
        touched.push({ kind: resource.kind as TouchedResource["kind"], num: resource.num });
    }
  const files = result.details?.["updatedFiles"];
  if (Array.isArray(files))
    for (const file of files) {
      if (file === "WORDS.TOK") touched.push({ kind: "words", num: 0 });
      else if (file === "OBJECT") touched.push({ kind: "objects", num: 0 });
    }
  return touched.filter(
    (resource, index) =>
      touched.findIndex((other) => other.kind === resource.kind && other.num === resource.num) ===
      index,
  );
}

/** Retrieve a stored full tool result with bounded selection and pagination. */
export function readDiagnostic(
  diagnostics: ReadonlyMap<string, AgentToolResult>,
  args: Record<string, unknown>,
): AgentToolResult {
  const id = String(args["id"]);
  const stored = diagnostics.get(id);
  if (!stored)
    return {
      success: false,
      error: `No diagnostic '${id}'. Artifacts are session-scoped; re-run the tool that produced it.`,
    };
  const fields = args["fields"];
  const offset = typeof args["offset"] === "number" ? args["offset"] : 0;
  const limit = Math.min(typeof args["limit"] === "number" ? args["limit"] : 131072, 131072);
  let selected: unknown = {
    success: stored.success,
    message: stored.message,
    adjustments: stored.adjustments,
    details: stored.details,
  };
  if (Array.isArray(fields) && fields.length) {
    const details = stored.details ?? {};
    const picked: Record<string, unknown> = {};
    const missing: string[] = [];
    for (const field of fields) {
      const name = String(field);
      if (name in details) picked[name] = details[name];
      else missing.push(name);
    }
    selected = { details: picked, ...(missing.length ? { missingFields: missing } : {}) };
  }
  const text = serializeAgentLog(selected);
  const page = text.slice(offset, offset + limit);
  return {
    success: true,
    message: `Diagnostic ${id}, ${text.length} bytes total, offset ${offset}:\n${page}`,
    details: {
      id,
      offset,
      limit,
      totalBytes: text.length,
      nextOffset: offset + page.length < text.length ? offset + page.length : null,
      imageCount: stored.images?.length ?? 0,
    },
  };
}

/**
 * The refused source with corrected cels in place, and a note naming the cels it has no place
 * for. Anything but whole cels stands on its own.
 */
function correctedViewSource(refused: string | undefined, source: string) {
  const cel = /^[ \t]*cel[ \t]+(\w+)[^]*?^[ \t]*endcel[ \t\r]*$/gm;
  const cels = new Map([...source.matchAll(cel)].map(([block, name]) => [name, block]));
  const rest = source.replace(cel, "").replace(/^[ \t]*(?:(?:end)?view\b|#|\/\/).*$/gm, "");
  if (refused === undefined || !cels.size || rest.trim()) return { source, note: "" };
  const added = new Set(cels.keys());
  const corrected = refused.replace(cel, (block, name) => {
    added.delete(name);
    return cels.get(name) ?? block;
  });
  const note = added.size
    ? ` Left out cel ${[...added].join(", ")}: the kept view has none of that name. Send the whole view to add it.`
    : "";
  return { source: corrected, note };
}

/** edit_source compiles its patched text through the ordinary logic or picture writer. */
function executeSourceEdit(
  session: AgentSessionState,
  name: string,
  args: Record<string, unknown>,
): AgentToolResult | undefined {
  if (name !== "edit_source") return undefined;
  const edit = resolveSourceEdit(session, args);
  if ("success" in edit) return edit;
  return executeAgentTool(session, edit.kind === "logic" ? "write_logic" : "write_picture", {
    room: edit.num,
    source: edit.source,
  });
}

/** Internal dispatch for arguments already normalized and checked against the catalog. */
function executeValidatedAgentTool(
  session: AgentSessionState,
  name: string,
  args: Record<string, unknown>,
  /** Ask-mode context: withhold creator intent. */
  readOnly = false,
): AgentToolResult {
  if (SELECTION_TOOL_NAMES.includes(name))
    return { success: false, error: `'${name}' ${SELECTION_REQUIRED}` };
  // Reference pixels come from the host's source, which only the async dispatcher carries.
  if (name === "read_reference_image") return { success: false, error: NO_REFERENCES };
  if (name === "read_command_reference") return readCommandReference(session.profile, args);
  if (name === "read_authoring_guide") return readAuthoringGuide(args);
  if (name === "read_diagnostic") return readDiagnostic(session.diagnostics, args);
  const gameTest = executeGameTestTool(session, name, args);
  if (gameTest) {
    if (name === "write_game_tests" && gameTest.success)
      return { ...gameTest, details: { ...gameTest.details, updatedFiles: ["TESTS.JSON"] } };
    return gameTest;
  }
  let result: AgentToolResult;
  for (const field of ["offset", "limit"]) {
    const value = args[field];
    if (
      value != null &&
      (typeof value !== "number" || !Number.isInteger(value) || value < (field === "limit" ? 1 : 0))
    )
      return {
        success: false,
        error: `${field} must be a nonnegative integer${field === "limit" ? " greater than zero" : ""}.`,
      };
  }
  try {
    result =
      executeSourceEdit(session, name, args) ??
      executeAuthoringTool(session, name, args) ??
      executeCelTool(session, name, args) ??
      executeSoundTool(session, name, args) ??
      executePictureTool(session, name, args) ??
      executeRoomTool(session, name, args) ??
      executeLegacyTool(session, name, args, readOnly);
  } catch (error) {
    result = { success: false, error: String(error) };
  }
  if (result.success) {
    // The four legacy writers predate the mutation-metadata contract, so the
    // wrapper attaches it here; every other writer reports its own
    // writtenResources/updatedFiles, and rerun selection trusts that metadata
    // rather than a tool-name list.
    const legacyKind = (
      {
        write_logic: "logic",
        write_picture: "picture",
        write_view: "view",
        write_sound: "sound",
      } as Record<string, ResourceKind>
    )[name];
    if (legacyKind) {
      const num = Number(args["room"] ?? args["num"]);
      result = {
        ...result,
        details: {
          ...result.details,
          writtenResources: [{ kind: legacyKind, num }],
          ...(legacyKind === "logic" || legacyKind === "picture"
            ? {
                revision: sourceContextRevision(
                  session,
                  legacyKind,
                  num,
                  editableSource(session, legacyKind, num) ?? "",
                ),
              }
            : {
                revision: resourceCacheHint(session.container.getResource(legacyKind, num)),
              }),
        },
      };
    }
    if (name === "write_words" || name === "write_objects")
      result = {
        ...result,
        details: {
          ...result.details,
          updatedFiles: [name === "write_words" ? "WORDS.TOK" : "OBJECT"],
        },
      };
    // Writers that delegate to another write tool (edit_source)
    // already carry the inner call's rerun verdict;
    // never run the tests twice.
    if (!result.details?.["gameTestsRerun"]) {
      const touched = touchedResources(result);
      if (touched.length) return withGameTestVerdict(session, result, touched);
    }
  }
  if (result.success && (name === "read_logic" || name === "read_picture")) {
    const full = String(result.details?.["source"] ?? "");
    const lines = full.split("\n");
    const offset = Number(args["offset"] ?? 0);
    const requestedLines = Math.min(65536, Number(args["limit"] ?? lines.length));
    const pageLines: string[] = [];
    let chars = 0;
    for (const line of lines.slice(offset, offset + requestedLines)) {
      if (pageLines.length && chars + line.length + 1 > 65536) break;
      pageLines.push(line);
      chars += line.length + 1;
    }
    const limit = pageLines.length;
    const source = pageLines.join("\n");
    const include = name === "read_picture" ? (args["include"] ?? "both") : "source";
    if (!["source", "image", "both"].includes(String(include)))
      return { success: false, error: "include must be source, image, both, or null." };
    const num = Number(args["num"]);
    const kind = name === "read_logic" ? "logic" : "picture";
    const code = full.replace(/\/\/[^\n]*|"(?:\\[^\n]|[^"\\\n])*"/g, "");
    const values = (pattern: RegExp): number[] =>
      [...new Set([...code.matchAll(pattern)].map((match) => Number(match[1])))].sort(
        (a, b) => a - b,
      );
    const details = {
      ...result.details,
      revision: sourceContextRevision(session, kind, num, full),
      source: include === "image" ? undefined : source,
      totalLines: lines.length,
      offset,
      nextOffset: offset + limit < lines.length ? offset + limit : null,
      ...(kind === "logic"
        ? {
            dependencies: {
              rooms: values(/\bnew\.room\((\d+)\)/g),
              flags: values(/\bf(\d+)\b/g),
              variables: values(/\bv(\d+)\b/g),
            },
          }
        : {}),
    };
    const rawSpatialDiagnostics = result.details?.["spatialDiagnostics"];
    const spatialDiagnostics =
      kind === "picture" && typeof rawSpatialDiagnostics === "string"
        ? `\n${rawSpatialDiagnostics}`
        : "";
    return {
      success: true,
      message:
        include === "image"
          ? `Picture ${num}, stored rendering.${spatialDiagnostics}`
          : `${kind} ${num} source lines ${offset}..${Math.min(lines.length, offset + limit) - 1}:\n${source}${spatialDiagnostics}`,
      details,
      ...(include !== "source" && result.images ? { images: result.images } : {}),
    };
  }
  return result;
}

function executeLegacyTool(
  session: AgentSessionState,
  name: string,
  args: Record<string, unknown>,
  readOnly = false,
): AgentToolResult {
  switch (name) {
    case "write_words": {
      if (!Array.isArray(args["words"]) || args["words"].length > 4096)
        return { success: false, error: "words must be an array with at most 4096 entries." };
      const rawWords = [...args["words"]];
      if (args["groups"] != null) {
        if (!Array.isArray(args["groups"]) || args["groups"].length > 512)
          return { success: false, error: "groups must be null or at most 512 synonym groups." };
        for (const group of args["groups"]) {
          if (
            !Array.isArray(group) ||
            group.length < 1 ||
            group.length > 32 ||
            group.some((word) => typeof word !== "string" || word.includes("/"))
          )
            return {
              success: false,
              error: "Each group must contain 1..32 strings without slash separators.",
            };
          rawWords.push(group.join("/"));
        }
      }
      const nextWords = new Map(session.sources.words);
      const usedIds = new Set([...nextWords.values(), 0, 1, 0x270f]);
      let nextId = 100;
      const allocateId = (): number => {
        while (nextId <= 0xffff && usedIds.has(nextId)) nextId++;
        if (nextId > 0xffff) {
          nextId = 2;
          while (nextId < 100 && usedIds.has(nextId)) nextId++;
          if (nextId >= 100) throw new Error("WORDS has no free word group ids.");
        }
        usedIds.add(nextId);
        return nextId++;
      };
      const addedNavWords: string[] = [];
      try {
        if (args["ignored"] != null) {
          if (!Array.isArray(args["ignored"]) || args["ignored"].length > 256)
            throw new Error("ignored must be null or at most 256 words.");
          for (const item of args["ignored"]) {
            const word =
              typeof item === "string" ? item.trim().toLowerCase().replace(/\s+/g, " ") : "";
            if (!/^[a-z][a-z0-9' ]{0,63}$/.test(word))
              throw new Error(
                `Invalid ignored word '${String(item)}': use an ASCII word starting with a letter.`,
              );
            const existing = nextWords.get(word);
            if (existing !== undefined && existing !== 0)
              throw new Error(
                `'${word}' is already a word (id ${existing}); ignored words must be new, so existing ids stay stable.`,
              );
            nextWords.set(word, 0);
          }
        }
        const parts = (item: unknown) =>
          String(item)
            .split("/")
            .map((word) => word.trim().toLowerCase().replace(/\s+/g, " "));
        const ignoredWords = new Set(
          rawWords.flatMap(parts).filter((word) => nextWords.get(word) === 0),
        );
        if (ignoredWords.size)
          throw new Error(
            `${[...ignoredWords].map((word) => `'${word}' is an ignored word`).join(", ")}. The parser drops ignored words before matching, so list them only in ignored, not in words or groups.`,
          );
        for (const item of rawWords) {
          if (typeof item !== "string") throw new Error("Each words entry must be a string.");
          const group = parts(item);
          if (group.some((word) => !/^[a-z][a-z0-9' ]{0,63}$/.test(word)))
            throw new Error(
              `Invalid WORDS '${item}': use ASCII words or phrases starting with a letter; punctuation is not silently removed.`,
            );
          const existingIds = new Set(
            group.flatMap((word) => {
              const id = nextWords.get(word);
              return id === undefined ? [] : [id];
            }),
          );
          if (existingIds.size > 1) {
            const known = group.filter((word) => nextWords.has(word));
            throw new Error(
              `${known.map((word) => `'${word}' is word ${nextWords.get(word)}`).join(" and ")}. Existing words keep their numbers, so they cannot become synonyms here. Accept each one in LOGIC, as in ${known.map((word) => `said("${word}")`).join(" || ")}.`,
            );
          }
          const id = existingIds.size ? [...existingIds][0]! : allocateId();
          for (const word of group) nextWords.set(word, id);
        }
        for (const [word, letter = word] of STANDARD_NAV_WORDS) {
          // The letter joins its word. A word joins its letter only while the letter stands
          // alone: a game with "save/s" keeps S for saving.
          const letterId = nextWords.get(letter);
          const alone = [...nextWords.values()].filter((id) => id === letterId).length === 1;
          const id = nextWords.get(word) || (alone && letterId) || allocateId();
          for (const missing of new Set([word, letter]))
            if (!nextWords.has(missing)) {
              nextWords.set(missing, id);
              addedNavWords.push(missing);
            }
        }
        const entries: WordEntry[] = [...nextWords].map(([word, id]) => ({ word, id }));
        const payload = buildWordsTok(entries);
        session.sources.words.clear();
        for (const [word, id] of nextWords) session.sources.words.set(word, id);
        session.wordsPayload = payload;
        const adjustments: string[] = [];
        if (addedNavWords.length > 0) {
          adjustments.push(
            `Automatically ensured standard navigation WORDS: ${addedNavWords.join(", ")}.`,
          );
        }
        return {
          success: true,
          message: `WORDS.TOK compiled successfully with ${session.sources.words.size} words (${payload.length} bytes).`,
          ...(adjustments.length > 0 ? { adjustments } : {}),
          details: {
            totalWords: session.sources.words.size,
            bytes: payload.length,
            adjustments: adjustments.length > 0 ? adjustments : undefined,
          },
        };
      } catch (err) {
        return { success: false, error: `WORDS compilation error: ${String(err)}` };
      }
    }

    case "write_logic": {
      const room =
        typeof args["room"] === "number" ? args["room"] : parseInt(String(args["room"]), 10);
      const source = typeof args["source"] === "string" ? args["source"] : "";
      if (!Number.isInteger(room) || room < 0 || room > 255) {
        return { success: false, error: `Invalid logic resource number: ${room}. Must be 0..255.` };
      }
      if (source.trim().length === 0) {
        return { success: false, error: "Logic source code cannot be empty." };
      }
      const normalized = normalizeAuthoredLogic(source);
      try {
        const assembled = assembleAuthoredLogic(session, normalized.source);
        session.container.putResource("logic", room, assembled.payload);
        session.sources.logics.set(room, normalized.source);
        // A rewrite that drops a declared plan exit still commits — the plan
        // may be about to change — but the write reports the broken contract
        // instead of letting finish be the first to notice.
        const planExits = session.authoring.world.rooms[String(room)]?.exits;
        const roomCheck = planExits
          ? verifyPlanConnections(
              readableResources(session.container, "logic"),
              { [String(room)]: { title: "", description: "", exits: planExits } },
              session.profile,
            )
          : undefined;
        const dropped = roomCheck?.missing ?? [];
        const moved = roomCheck?.mismatched ?? [];
        const droppedNote = dropped.length
          ? ` Note: the plan still declares exit(s) ${dropped.map((c) => `'${c.name}' to room ${c.to}`).join(", ")} from this room, but the new logic no longer reaches ${dropped.length === 1 ? "that destination" : "those destinations"} — implement it or update the plan.`
          : moved.length
            ? ` Note: the plan declares exit '${moved[0]!.name}' toward the ${moved[0]!.declared} but the compiled transition leaves the ${moved[0]!.compiled} edge — check the direction or update the plan.`
            : "";
        return {
          success: true,
          message: `Logic ${room} compiled successfully (${assembled.code.length} bytes bytecode, ${assembled.messages.length} messages, ${assembled.payload.length} bytes total payload).${droppedNote}`,
          ...(normalized.adjustments.length ? { adjustments: normalized.adjustments } : {}),
          details: {
            room,
            bytecodeLength: assembled.code.length,
            payloadLength: assembled.payload.length,
            messagesCount: assembled.messages.length,
            ...(dropped.length ? { droppedPlanExits: dropped } : {}),
            ...(moved.length ? { mismatchedPlanExits: moved } : {}),
          },
        };
      } catch (err) {
        const errorText = (error: unknown) =>
          error instanceof Error ? error.message : String(error);
        const problems = logicProblems(normalized.source, (text) =>
          assembleAuthoredLogic(session, text),
        ).map(errorText);
        if (!problems.length) problems.push(errorText(err));
        const commands = problems.flatMap((text) => {
          const match = /(?:unknown )?(action|condition) '([^']+)'/.exec(text);
          return match ? [{ kind: match[1] as "action" | "condition", name: match[2]! }] : [];
        });
        const missingWord = (text: string) => text.includes("is not in the dictionary");
        const nextSteps = [
          ...(problems.some(missingWord)
            ? [
                "Use read_words to inspect existing word groups, then write_words to register the missing words or its synonyms before retrying the source.",
              ]
            : []),
          ...(problems.every(missingWord)
            ? []
            : [
                "Use read_command_reference for the active profile's exact signatures and semantics. Candidates below are suggestions; choose by intended behavior, not spelling alone.",
              ]),
        ];
        return {
          success: false,
          error: `Assembler error in logic ${room}. ${problems.join("\n")}\n${nextSteps.join(" ")}`,
          details: {
            profile: session.profile.id,
            nextSteps,
            ...(commands[0]
              ? {
                  command: commands[0].name,
                  relatedCommands: commands.flatMap(({ name: command, kind }) =>
                    relatedCommands(session.profile, command, kind),
                  ),
                }
              : {}),
          },
        };
      }
    }

    case "write_picture": {
      const room =
        typeof args["room"] === "number" ? args["room"] : parseInt(String(args["room"]), 10);
      const source = typeof args["source"] === "string" ? args["source"] : "";
      if (!Number.isInteger(room) || room < 0 || room > 255) {
        return {
          success: false,
          error: `Invalid picture resource number: ${room}. Must be 0..255.`,
        };
      }
      if (source.trim().length === 0) {
        return { success: false, error: "Picture source cannot be empty." };
      }

      let compiled;
      try {
        compiled = compilePictureSource(source, { profile: session.profile });
      } catch (err) {
        // Verbatim, line-numbered diagnostics: this is the retry loop's input.
        const message = err instanceof PictureSourceSyntaxError ? err.message : String(err);
        return {
          success: false,
          error: `Picture ${room} was not updated: ${message}\nFix every mistake and resend the complete source.`,
        };
      }

      try {
        const surface = createPictureSurface();
        const fillDiagnostics: PictureFillDiagnostic[] = [];
        renderPicture(compiled.bytes, surface, {
          profile: session.profile,
          fillDiagnostics,
        });
        const metrics = computePictureMetrics(surface, {
          horizon: DEFAULT_HORIZON,
          commandCount: compiled.commandCount,
        });
        // Live patching: what the agent replaced, rendered as it stood, so the
        // result can say how much of it survived.
        const previousSource = session.sources.pictures.get(room);
        const previousBytes =
          previousSource === undefined ? null : session.container.getResource("picture", room);
        // The SOURCE is what the agent revises; the bytes go in the container.
        session.container.putResource("picture", room, compiled.bytes);
        session.sources.pictures.set(room, source);
        const round = (session.pictureRounds.get(room) ?? 0) + 1;
        session.pictureRounds.set(room, round);
        // Harness-owned round counter, deliberately absent from the system
        // prompt: the nudge belongs where the round is actually known.
        const nudge = `Revision ${round}. Inspect the image; revise when it would improve the requested result.`;
        // Numeric feedback about THIS render: the eval showed composition did
        // not move with prompt rules or a reference grid, only with numbers
        // about the agent's own output.
        const feedback = [
          "Dominant colour per cell, 8x7 (x left→right, y top→bottom):",
          colourGrid(surface.visual),
          formatPriorityDiagnostics(surface.priority),
        ];
        const blockedFills = fillDiagnostics.filter(
          ({ filledCells, seedValue, selectedValue }) =>
            filledCells === 0 && seedValue !== selectedValue,
        );
        if (blockedFills.length > 0) {
          const samples = blockedFills
            .slice(0, 5)
            .map(
              ({ x, y, selectedValue, seedValue, targetValue }) =>
                `${x},${y} selected ${selectedValue}, found ${seedValue} (needs ${targetValue})`,
            );
          const channels = new Set(blockedFills.map(({ channel }) => channel));
          const label = channels.size === 1 ? blockedFills[0]!.channel : "visual/priority";
          feedback.push(
            `${blockedFills.length} ${label} fill seeds did nothing: ${samples.join("; ")}${blockedFills.length > samples.length ? `; +${blockedFills.length - samples.length} more` : ""}. Enclose and fill regions while their interiors still have the target value.`,
          );
        }
        const screenObjects = screenObjectLayoutFeedback(source, surface.priority);
        if (screenObjects.length > 0)
          feedback.push("Declared screen object placement checks:", screenObjects);
        const masses = layoutDiff(source, surface.visual);
        if (masses.length > 0) {
          feedback.push("Declared `# layout:` masses vs what rendered:", formatLayoutDiff(masses));
        }
        if (previousSource !== undefined && previousBytes !== null) {
          const previous = createPictureSurface();
          renderPicture(previousBytes, previous, { profile: session.profile });
          const edit = editReport(previousSource, source, previous.visual, surface.visual);
          feedback.push(
            `Original commands preserved in order: ${edit.preserved.kept} of ${edit.preserved.total}`,
            edit.changedBox === null
              ? "Changed cells: 0 (identical to the previous revision)"
              : `Changed cells: ${edit.changedCells} in region x${edit.changedBox.x0}-${edit.changedBox.x1} y${edit.changedBox.y0}-${edit.changedBox.y1}; stray cells outside it: ${edit.strayCells} in ${edit.changedComponents} components`,
          );
        }
        return {
          success: true,
          message: `Picture ${room} compiled and rendered (${compiled.bytes.length} bytes, ${compiled.commandCount} commands).\n${formatPictureMetrics(metrics)}\n${feedback.join("\n")}\nLook at the attached rendering before you decide it is finished.\n${nudge}`,
          ...(compiled.warnings.length > 0 ? { adjustments: [...compiled.warnings] } : {}),
          images: [
            {
              png: pictureComparisonPng(
                surface.visual,
                surface.priority,
                undefined,
                colourTableForProfile(session.profile),
              ),
              caption: `Picture ${room}, 960x168 comparison sheet; each 320x168 panel uses native 2:1 logical-pixel aspect. ${PICTURE_COMPARISON_LEGEND}`,
            },
          ],
          details: {
            room,
            bytes: compiled.bytes.length,
            commandCount: compiled.commandCount,
            fillCoverage: metrics.fillCoverage,
            distinctColors: metrics.distinctColors,
            priorityBands: metrics.priorityBands,
            walkableFraction: metrics.walkableFraction,
            round,
            warnings: compiled.warnings.length > 0 ? [...compiled.warnings] : undefined,
          },
        };
      } catch (err) {
        return { success: false, error: `Picture rendering error in room ${room}: ${String(err)}` };
      }
    }

    case "read_picture": {
      const num = typeof args["num"] === "number" ? args["num"] : parseInt(String(args["num"]), 10);
      if (!Number.isInteger(num) || num < 0 || num > 255) {
        return {
          success: false,
          error: `Invalid picture resource number: ${num}. Must be 0..255.`,
        };
      }
      let source: string | null;
      try {
        source = readPictureSource(session.container, num, { profile: session.profile });
      } catch (err) {
        return { success: false, error: `Cannot read picture ${num}: ${String(err)}` };
      }
      if (source === null) {
        return { success: false, error: `Picture ${num} is not present in the container.` };
      }
      try {
        const editableSource = authoredPictureSource(session, num) ?? source;
        const surface = createPictureSurface();
        renderPicture(session.container.getResource("picture", num)!, surface, {
          profile: session.profile,
        });
        const screenObjects = screenObjectLayoutFeedback(editableSource, surface.priority);
        const diagnostics = [
          formatPriorityDiagnostics(surface.priority),
          ...(screenObjects.length > 0
            ? ["Declared screen object placement checks:", screenObjects]
            : []),
        ].join("\n");
        return {
          success: true,
          message: `Picture ${num} source:\n${editableSource}\n${diagnostics}`,
          details: {
            num,
            source: editableSource,
            lines: editableSource.split("\n").length,
            spatialDiagnostics: diagnostics,
          },
          images: [
            {
              png: pictureComparisonPng(
                surface.visual,
                surface.priority,
                undefined,
                colourTableForProfile(session.profile),
              ),
              caption: `Picture ${num}, stored bytes in a 960x168 comparison sheet; each 320x168 panel uses native 2:1 logical-pixel aspect. ${PICTURE_COMPARISON_LEGEND}`,
            },
          ],
        };
      } catch (err) {
        return { success: false, error: `Cannot render picture ${num}: ${String(err)}` };
      }
    }

    case "read_view": {
      const num = args["num"];
      if (typeof num !== "number" || !Number.isInteger(num) || num < 0 || num > 255)
        return { success: false, error: "View number must be an integer in 0..255." };
      try {
        const payload = session.container.getResource("view", num);
        if (!payload)
          return { success: false, error: `View ${num} is not present in the container.` };
        const view = parseView(payload, session.profile);
        const preview = viewFeedback(payload, session.profile, num);
        // Optional exact rows for a selected subset (or all cels, bounded):
        // one call covers a rewrite plan instead of one read per cel.
        const selected = new Set<string>();
        const celsArg = args["cels"];
        if (Array.isArray(celsArg)) {
          for (const [i, raw] of celsArg.entries()) {
            const target = (raw ?? {}) as Record<string, unknown>;
            const loop = target["loop"];
            const cel = target["cel"];
            if (
              typeof loop !== "number" ||
              typeof cel !== "number" ||
              !Number.isInteger(loop) ||
              !Number.isInteger(cel) ||
              !view.loops[loop]?.cels[cel]
            )
              return {
                success: false,
                error: `cels[${i}] must be {loop, cel} naming an existing cel.`,
              };
            selected.add(`${loop}:${cel}`);
          }
        }
        const wantRows = args["rows"] === true;
        const rowCels: { loop: number; cel: number; rows: string[] }[] = [];
        let rowPixels = 0;
        if (wantRows || selected.size) {
          for (const [loopNum, loop] of view.loops.entries()) {
            for (const [celNum, cel] of loop.cels.entries()) {
              if (selected.size && !selected.has(`${loopNum}:${celNum}`)) continue;
              rowPixels += cel.width * cel.height;
              if (rowPixels > 65536)
                return {
                  success: false,
                  error: `Rows exceed the 65536-pixel budget; select fewer cels via 'cels'.`,
                };
              rowCels.push({
                loop: loopNum,
                cel: celNum,
                rows: Array.from({ length: cel.height }, (_, y) =>
                  [...cel.pixels.slice(y * cel.width, (y + 1) * cel.width)]
                    .map((p) => p.toString(16).toUpperCase())
                    .join(""),
                ),
              });
            }
          }
        }
        // Per-cel EGA color usage: enough to plan a recolor without reading
        // every cel's rows one at a time.
        const cels = view.loops.flatMap((loop, loopNum) =>
          loop.cels.map((cel, celNum) => {
            const counts = new Map<number, number>();
            for (const pixel of cel.pixels)
              if (pixel !== cel.transparentColor) counts.set(pixel, (counts.get(pixel) ?? 0) + 1);
            return {
              loop: loopNum,
              cel: celNum,
              width: cel.width,
              height: cel.height,
              colors: Object.fromEntries(
                [...counts].sort((a, b) => b[1] - a[1]).map(([color, n]) => [color, n]),
              ),
            };
          }),
        );
        return {
          success: true,
          message: `View ${num}: ${view.loops.length} loops, ${preview.totalFrames} cels.`,
          details: {
            num,
            bytes: payload.length,
            description: view.description?.slice(0, 512),
            loopCount: view.loops.length,
            celsPerLoop: view.loops.map((loop) => loop.cels.length),
            cels,
            revision: resourceCacheHint(payload),
            ...(rowCels.length ? { rows: rowCels } : {}),
            preview: {
              width: preview.width,
              height: preview.height,
              sampledCels: preview.frames,
              totalCels: preview.totalFrames,
            },
          },
          images: [{ png: preview.png, caption: preview.caption }],
        };
      } catch (err) {
        return { success: false, error: `Cannot read view ${num}: ${String(err)}` };
      }
    }

    case "read_logic": {
      const num = typeof args["num"] === "number" ? args["num"] : parseInt(String(args["num"]), 10);
      if (!Number.isInteger(num) || num < 0 || num > 255) {
        return { success: false, error: `Invalid logic resource number: ${num}. Must be 0..255.` };
      }
      let payload: Uint8Array | null;
      try {
        payload = session.container.getResource("logic", num);
      } catch (err) {
        return { success: false, error: `Cannot read logic ${num}: ${String(err)}` };
      }
      if (payload === null) {
        return { success: false, error: `Logic ${num} is not present in the container.` };
      }
      try {
        const source =
          authoredLogicSource(session, num) ??
          disassembleLogic(payload, {
            dictionary: session.sources.words,
            profile: session.profile,
          });
        return {
          success: true,
          message: `Logic ${num} source (re-assembles to the same bytecode):\n${source}`,
          details: { num, source, bytes: payload.length },
        };
      } catch (err) {
        return { success: false, error: `Disassembler error in logic ${num}: ${String(err)}` };
      }
    }

    case "read_words": {
      const prefix = typeof args["prefix"] === "string" ? args["prefix"].trim().toLowerCase() : "";
      const byId = new Map<number, string[]>();
      for (const [word, id] of session.sources.words) {
        if (prefix !== "" && !word.startsWith(prefix)) continue;
        if (typeof args["exact"] === "string" && word !== args["exact"].trim().toLowerCase())
          continue;
        const group = byId.get(id);
        if (group) group.push(word);
        else byId.set(id, [word]);
      }
      const groups = [...byId.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([id, words]) => ({ id, words: [...words].sort() }));
      const offset = Number(args["offset"] ?? 0);
      const limit = Math.min(65536, Number(args["limit"] ?? 65536));
      const shown = groups.slice(offset, offset + limit);
      const summary = shown.map((g) => `${g.id}: ${g.words.join("/")}`).join("\n");
      return {
        success: true,
        message:
          groups.length === 0
            ? prefix === ""
              ? "WORDS is empty; call write_words before any said() handler."
              : `No WORDS start with '${prefix}'.`
            : `Dictionary: ${session.sources.words.size} words in ${groups.length} synonym group(s)${groups.length > shown.length ? ` (first ${shown.length} shown)` : ""}.\n${summary}`,
        details: {
          totalWords: session.sources.words.size,
          groupCount: groups.length,
          groups: shown,
          offset,
          nextOffset: offset + limit < groups.length ? offset + limit : null,
          compiled: session.wordsPayload !== undefined,
        },
      };
    }

    case "write_view": {
      const num = typeof args["num"] === "number" ? args["num"] : parseInt(String(args["num"]), 10);
      if (!Number.isInteger(num) || num < 0 || num > 255) {
        return { success: false, error: `Invalid view resource number: ${num}. Must be 0..255.` };
      }
      if (typeof args["source"] !== "string")
        return { success: false, error: "write_view needs `source`, the view as text." };
      const { source, note } = correctedViewSource(session.refusedViews.get(num), args["source"]);
      const correction = source !== args["source"];
      session.refusedViews.delete(num);
      let spec: BuildViewInput;
      try {
        spec = compileViewSource(source);
      } catch (err) {
        const cels = err instanceof ViewSourceSyntaxError ? err.cels : [];
        if (cels.length) session.refusedViews.set(num, source);
        const text = err instanceof Error ? err.message : String(err);
        return {
          success: false,
          // A correction's lines are counted in the kept source, which the model does not see.
          error: `View ${num} was not written: ${correction ? text.replace(/^line \d+: /gm, "") : text}${
            cels.length
              ? `\nCall write_view for view ${num} again with only cel ${cels.join(", ")}, complete from the cel line to endcel. The rest is kept.`
              : ""
          }${note}`,
        };
      }
      try {
        const payload = buildView(spec, session.profile);
        const { png, caption, ...preview } = viewFeedback(payload, session.profile, num);
        session.container.putResource("view", num, payload);
        session.sources.views.set(num, spec);
        const warnings = viewSourceWarnings(spec);
        return {
          success: true,
          message: `View ${num} compiled successfully (${spec.loops.length} loops, ${payload.length} bytes). Inspect the view preview.${note}${warnings.length ? ` ${warnings.join(" ")}` : ""}`,
          images: [{ png, caption }],
          details: {
            view: num,
            bytes: payload.length,
            loops: spec.loops.length,
            preview,
            ...(warnings.length ? { warnings } : {}),
          },
        };
      } catch (err) {
        return { success: false, error: `View compilation error for view ${num}: ${String(err)}` };
      }
    }

    case "finish":
      return validateAgentHandover(session, args["testReasons"] ?? null);

    case "write_objects": {
      let mergedItem: { id: number; name: string } | undefined;
      const mode = args["mode"] == null ? "replace" : String(args["mode"]);
      if (mode !== "replace" && mode !== "merge")
        return { success: false, error: "mode must be replace, merge, or null." };
      if (mode === "merge") {
        const item = args["item"] as Record<string, unknown> | null | undefined;
        if (item === null || item === undefined)
          return {
            success: false,
            error: "mode merge requires 'item' {id, name, location, room}.",
          };
        const items = readInventoryObjects(session.getFiles().get("OBJECT"), session.profile);
        const id = item["id"] == null ? items.length : item["id"];
        const itemName = item["name"];
        if (
          typeof id !== "number" ||
          !Number.isInteger(id) ||
          id < 0 ||
          id > items.length ||
          id > 255
        )
          return {
            success: false,
            error: "item.id must name an existing item, or be null to append.",
          };
        if (
          typeof itemName !== "string" ||
          !itemName.trim() ||
          [...itemName].some((char) => char.charCodeAt(0) === 0 || char.charCodeAt(0) > 255)
        )
          return {
            success: false,
            error: "item.name must be nonempty AGI byte text without zero bytes.",
          };
        const location = item["location"];
        if (!["carried", "room", "inactive"].includes(String(location)))
          return {
            success: false,
            error: "item.location must be carried, room, or inactive.",
          };
        const room = location === "carried" ? 255 : location === "inactive" ? 0 : item["room"];
        if (
          typeof room !== "number" ||
          !Number.isInteger(room) ||
          room < 0 ||
          room > 255 ||
          (location === "room" && (room < 1 || room > 254))
        )
          return { success: false, error: "A room location needs item.room 1..254." };
        args = { ...args, objects: items.map((o) => ({ ...o })) };
        (args["objects"] as { name: string; startingRoom: number }[])[id as number] = {
          name: itemName.trim(),
          startingRoom: room,
        };
        mergedItem = { id: id as number, name: itemName.trim() };
      }
      // Anthropic tools are not strict (see toolTransport.ts), so a malformed
      // call must fail here instead of silently replacing the OBJECT table.
      if (!Array.isArray(args["objects"]))
        return {
          success: false,
          error:
            "Missing or invalid 'objects': expected an array of { name, startingRoom }. The table was not changed.",
        };
      const rawObjects = args["objects"] as unknown[];
      const objects: { name: string; startingRoom: number }[] = [];
      for (const [index, item] of rawObjects.entries()) {
        const obj =
          item && typeof item === "object" ? (item as Record<string, unknown>) : undefined;
        const name = typeof obj?.["name"] === "string" ? obj["name"].trim() : "";
        const startingRoom = obj?.["startingRoom"] ?? 0;
        if (!obj || name.length === 0 || !Number.isInteger(startingRoom))
          return {
            success: false,
            error: `Invalid object at index ${index}: expected { name: non-empty string, startingRoom: integer or null }. The table was not changed.`,
          };
        objects.push({ name, startingRoom: startingRoom as number });
      }
      try {
        const previous = session.objectPayload ?? session.container.files.get("OBJECT");
        // The decoded header keeps the engine's object-record capacity stable
        // whichever storage form the previous file used (see inventoryFile.ts).
        const maximumDrawableObjectIndex =
          previous && previous.length >= 3
            ? decodeInventoryFile(previous, session.profile)[2]!
            : 255;
        const payload = buildObjectFile(objects, session.profile, maximumDrawableObjectIndex);
        session.objectPayload = payload;
        session.sources.objects = objects;
        return {
          success: true,
          message: `OBJECT file compiled successfully with ${objects.length} objects (${payload.length} bytes, profile ${session.profile.id}).`,
          details: {
            objectCount: objects.length,
            bytes: payload.length,
            objects: objects.map((o) => o.name),
            ...(mergedItem
              ? { id: mergedItem.id, name: mergedItem.name, updatedFiles: ["OBJECT"] }
              : {}),
          },
        };
      } catch (err) {
        return { success: false, error: `OBJECT file generation error: ${String(err)}` };
      }
    }

    case "write_sound": {
      const num = typeof args["num"] === "number" ? args["num"] : parseInt(String(args["num"]), 10);
      if (!Number.isInteger(num) || num < 0 || num > 255) {
        return { success: false, error: `Invalid sound resource number: ${num}. Must be 0..255.` };
      }
      const rawTracks = Array.isArray(args["tracks"]) ? (args["tracks"] as unknown[]) : [];
      const tracks: SoundTrackInput[] = [];
      for (const t of rawTracks) {
        if (!t || typeof t !== "object") continue;
        const trackObj = t as Record<string, unknown>;
        const rawNotes = Array.isArray(trackObj["notes"]) ? (trackObj["notes"] as unknown[]) : [];
        const notes: SoundNoteInput[] = [];
        for (const n of rawNotes) {
          if (!n || typeof n !== "object") continue;
          const noteObj = n as Record<string, unknown>;
          const noteVal = noteObj["note"];
          notes.push({
            note: typeof noteVal === "number" || typeof noteVal === "string" ? noteVal : null,
            duration: typeof noteObj["duration"] === "number" ? noteObj["duration"] : 1,
            freqDivisor: typeof noteObj["freqDivisor"] === "number" ? noteObj["freqDivisor"] : null,
            attenuation: typeof noteObj["attenuation"] === "number" ? noteObj["attenuation"] : null,
          });
        }
        tracks.push({ notes });
      }
      try {
        const payload = buildSound(tracks);
        session.container.putResource("sound", num, payload);
        session.sources.sounds.set(num, tracks);
        if (session.authoring.music) delete session.authoring.music[String(num)];
        return {
          success: true,
          message: `Sound ${num} compiled successfully (${tracks.length} tracks, ${payload.length} bytes authentic 4-channel audio).`,
          details: { sound: num, bytes: payload.length, tracks: tracks.length },
        };
      } catch (err) {
        return {
          success: false,
          error: `Sound compilation error for sound ${num}: ${String(err)}`,
        };
      }
    }

    case "read_plan": {
      const filter = args["filter"] ?? "all";
      if (!["all", "rooms", "objects", "words", "intent", "slots"].includes(String(filter)))
        return {
          success: false,
          error: "Use filter all, rooms, objects, words, intent, slots, or null.",
        };
      // Ask is the player's read-only surface: the authored plan — rooms and
      // facts not yet built — is creator context and stays out of it.
      if (readOnly && filter === "intent")
        return {
          success: false,
          error:
            "The authoring plan is not available in Ask. Inspect the compiled resources — read_logic, read_picture, read_plan with filter 'rooms' — for what the game currently implements.",
        };
      if (filter === "slots") return listResources(session, args["kind"]);
      try {
        const details: Record<string, unknown> = {
          genesisComplete: session.genesisComplete,
          ...(readOnly
            ? {}
            : {
                authoredIntent: Object.fromEntries(
                  Object.entries(session.authoring.world).map(([section, entries]) => [
                    section,
                    { count: Object.keys(entries).length, keys: Object.keys(entries) },
                  ]),
                ),
              }),
          bindings: { ...session.authoring.bindings },
          bindingCount: Object.keys(session.authoring.bindings).length,
        };
        if (filter === "intent") {
          const section = String(args["section"] ?? "facts");
          if (!["rooms", "facts", "quests", "bindings"].includes(section))
            return { success: false, error: "section must be rooms, facts, quests or bindings." };
          const entries = Object.entries(
            section === "bindings"
              ? session.authoring.bindings
              : session.authoring.world[section as "rooms" | "facts" | "quests"],
          );
          const offset = Number(args["offset"] ?? 0);
          const limit = Math.min(65536, Number(args["limit"] ?? 65536));
          const selected =
            typeof args["name"] === "string"
              ? entries.filter(([name]) => name === args["name"])
              : entries.slice(offset, offset + limit);
          return {
            success: true,
            message: `Authored intent: ${section}. This records the author's intent; inspect compiled logic or playtest to verify implementation.`,
            details: {
              section,
              entries: Object.fromEntries(selected),
              count: entries.length,
              offset,
              nextOffset:
                args["name"] == null && offset + selected.length < entries.length
                  ? offset + selected.length
                  : null,
            },
          };
        }
        if (filter === "all" || filter === "rooms") {
          const listing = listResources(session, null);
          const present = listing.details!["present"] as Record<ResourceKind, number[]>;
          details["rooms"] = [...new Set([...present.logic, ...present.picture])].sort(
            (a, b) => a - b,
          );
          details["resources"] = present;
          details["views"] = present.view;
          details["sounds"] = present.sound;
        }
        if (filter === "all" || filter === "objects") {
          const inventory = readInventoryObjects(session.getFiles().get("OBJECT"), session.profile);
          details["objects"] = inventory.map((o) => o.name);
          details["inventory"] = inventory;
        }
        if (filter === "all" || filter === "words")
          details["wordCount"] = session.sources.words.size;
        return {
          success: true,
          message:
            "Current game resource index. Inventory array indices are object IDs; startingRoom is the initial location.",
          details,
        };
      } catch (err) {
        return { success: false, error: `Cannot inspect game: ${String(err)}` };
      }
    }

    case "playtest_room":
      return playtestRoom(session, args);

    default:
      return { success: false, error: `Unknown tool: '${name}'.` };
  }
}

/**
 * Live-game sources injected by the host.
 *
 * The live-inspection sections — read_room's live summary, state and
 * frames plus playtest_room's live checkpoint — read the INTERPRETER, which
 * lives in a Web Worker and answers asynchronously. The synchronous
 * `executeAgentTool` above cannot reach it, so the host passes these in to
 * `executeAgentToolAsync`. With no source attached a section fails with a
 * clear message. Which tools a task may run is not a source: each task names
 * its list in AgentToolDeps.
 */
export interface AgentRuntimeDeps {
  /** Native resources currently installed in the attached interpreter. */
  readonly nativeFiles?: (() => Promise<Readonly<Record<string, Uint8Array>> | null>) | undefined;
  /**
   * Ask mode: read-only tools only, and authored plan intent stays out of
   * every result — read_plan's intent filter is refused and
   * read_room carries no plan entry.
   */
  readonly readOnly?: boolean;
  readonly frames?: FrameSource | undefined;
  readonly engine?: EngineStateSource | undefined;
  /** Captures the paused interpreter's resumable image, or null when it cannot. */
  readonly checkpoint?: (() => Uint8Array | null | Promise<Uint8Array | null>) | undefined;
  /**
   * Player intent notes pinned on the world map for a room (node and edge
   * notes). Provenance for authoring — never resources, never a behavior
   * claim.
   */
  readonly roomNotes?: ((room: number) => readonly string[]) | undefined;
  /** The open project: its plan is the one a record of the session has. */
  readonly project?:
    | (() =>
        | {
            readonly plan: AgentSessionState["authoring"]["world"];
            readonly allowMissingRooms: boolean;
          }
        | undefined)
    | undefined;
  /**
   * A captured editor selection, draft and candidate slot.
   * Selection tools require this host-owned context.
   */
  readonly selection?: SelectionEdit | undefined;
  /**
   * The reference art this task may view (referenceTools.ts). Without it
   * read_reference_image refuses, and withReferences leaves it off the task's list.
   */
  readonly references?: ReferenceSource | undefined;
  /**
   * The project's reference art for a turn, with the images of the stored
   * references the player attached (by record id) marked attached. The
   * session resolves it into `references` when a turn starts.
   */
  readonly referenceArt?:
    ((attached: readonly string[]) => Promise<ReferenceSource | undefined>) | undefined;
  /**
   * Optional configured image generator (Nano Banana 3 / GPT Image). Without
   * it, generate_picture_art and generate_view_art refuse and withImageGen
   * leaves them off the task's allowed list.
   */
  readonly imageGenerator?: AgentImageGenerator | undefined;
}

/**
 * What one tool call dispatches with: the host's live sources plus the
 * task's availability policy. The list is required — a task that names no
 * tools may run none — and names outside it are denied before dispatch.
 */
export interface AgentToolDeps extends AgentRuntimeDeps {
  readonly allowedTools: readonly string[];
}

/**
 * Host input bindings in readable form: the key name plus what it does —
 * a menu item text, an engine service label, or its controller number.
 */
function describeControls(
  controls: unknown,
): { key: string; controller: number | null; label: string | null }[] {
  if (!Array.isArray(controls)) return [];
  return controls.slice(0, 32).map((binding) => {
    const b = binding as Record<string, unknown>;
    const menus = Array.isArray(b["menuItems"])
      ? b["menuItems"]
          .map((item) => String((item as Record<string, unknown>)["text"] ?? "").trim())
          .filter(Boolean)
      : [];
    return {
      key: typeof b["key"] === "number" ? describeKeyWord(b["key"]) : String(b["key"]),
      controller: typeof b["controller"] === "number" ? b["controller"] : null,
      label:
        (typeof b["label"] === "string" ? b["label"] : null) ??
        (menus.length ? [...new Set(menus)].join(" / ") : null),
    };
  });
}

/** Returned when a runtime tool is called with no interpreter attached. */
const NO_LIVE_GAME =
  "No live game is attached to this session, so live inspection is unavailable. Use read_logic, read_picture and read_plan instead.";

/**
 * Genesis: the whole authoring catalog except the Studio tools, which need a
 * creator's selection. The two writing tasks share one list so the
 * advertised catalog stays stable across phases for prompt-cache reuse; each
 * keeps its own name, so narrowing one is a deliberate edit here. Each list
 * includes read_reference_image; a turn without reference art drops it
 * (withReferences).
 */
export const GENESIS_TOOLS: readonly string[] = AUTHORING_TOOL_NAMES;

/** Room writing (a just-in-time room, a map build): the Genesis catalog. */
export const ROOM_AUTHORING_TOOLS: readonly string[] = AUTHORING_TOOL_NAMES;

/**
 * Offline selection checks: selection tools plus read-only inspection.
 * Everything else is denied before dispatch.
 */
export const SELECTION_TASK_TOOLS: readonly string[] = [
  ...SELECTION_TOOL_NAMES,
  "read_picture",
  "read_view",
  "read_logic",
  "read_words",
  "read_command_reference",
  "read_authoring_guide",
  "read_diagnostic",
  "read_reference_image",
];

/** Explicit capabilities for a discussion turn; new tools require deliberate approval here. */
export const ASK_TOOLS: readonly string[] = [
  "read_project_context",
  "read_document",
  "read_edit_context",
  "read_room",
  "read_reference_image",
  "read_diagnostic",
  "read_picture",
  "read_logic",
  "read_words",
  "read_view",
  "read_sound",
  "play_sound",
  "read_command_reference",
  "read_authoring_guide",
  "read_game_tests",
  "run_game_tests",
  "read_plan",
  "playtest_room",
];

/**
 * A task's list for one turn: read_reference_image only when the turn has
 * reference art to view. Every other name is unchanged.
 */
export function withReferences(
  list: readonly string[],
  references: ReferenceSource | undefined,
): readonly string[] {
  return references?.art.length ? list : list.filter((name) => name !== "read_reference_image");
}

/**
 * A task's list for one turn: image generation tools only when an Images
 * provider and API key are configured. Every other name is unchanged. The
 * tools a provider is told about stay the same either way.
 */
export function withImageGen(list: readonly string[], enabled: boolean): readonly string[] {
  return enabled ? list : list.filter((name) => !IMAGE_GEN_TOOL_NAMES.includes(name));
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

async function executeReadFrames(
  args: Record<string, unknown>,
  source: FrameSource,
  session: AgentSessionState,
): Promise<AgentToolResult> {
  const count = clampInt(args["count"], 1, 1, MAX_FRAMES);
  const stride = clampInt(args["stride"], 1, 1, 255);
  // Default to one contact sheet for multiple frames: one image item keeps
  // the transcript lean; per-frame images are available via sheet: false.
  const sheet = args["sheet"] !== false;
  const planeArg = typeof args["plane"] === "string" ? args["plane"].toLowerCase() : "visual";
  if (planeArg !== "visual" && planeArg !== "priority") {
    return {
      success: false,
      error: `read_room frames: plane must be 'visual', 'priority' or null; got '${planeArg}'.`,
    };
  }
  const plane: FramePlane = planeArg;

  let frames: AgentFrame[];
  try {
    frames = await source.read({ count, stride });
  } catch (err) {
    return { success: false, error: `read_room frames failed: ${String(err)}` };
  }
  if (frames.length === 0) {
    return {
      success: false,
      error: "The frame ring is empty: the interpreter has not completed a cycle yet.",
    };
  }

  const cycles = frames.map((f) => f.cycle);
  const noteText =
    "Text rows are not drawn into the image (the glyph face is host-side); the text surface is transcribed below.";
  const rows = textRows(frames[frames.length - 1]!);
  const transcript =
    rows.length > 0 ? `\nText surface of the newest frame:\n${rows.join("\n")}` : "";

  const images: AgentToolImage[] = [];
  if (sheet && frames.length > 1) {
    const { png, grid } = framesToContactSheet(
      frames,
      plane,
      colourTableForProfile(session.profile),
    );
    images.push({
      png,
      caption: `Contact sheet, ${plane} plane: ${grid.cols} columns x ${grid.rows} rows, row-major (oldest top-left), ${FRAME_WIDTH}x${FRAME_HEIGHT} per tile, ${SHEET_GAP}px gutter, sheet ${grid.width}x${grid.height}. Cycles in order: ${cycles.join(", ")}. ${noteText}`,
    });
  } else {
    for (const frame of frames) {
      images.push({
        png: frameToPng(frame, plane, colourTableForProfile(session.profile)),
        caption: `Cycle ${frame.cycle}, ${plane} plane, ${FRAME_WIDTH}x${FRAME_HEIGHT}. ${noteText}`,
      });
    }
  }

  return {
    success: true,
    message: `${frames.length} frame(s), ${plane} plane, stride ${stride}, cycles ${cycles.join(", ")}.${transcript}`,
    details: {
      cycles,
      stride,
      plane,
      sheet: sheet && frames.length > 1,
      imageCount: images.length,
      origin: {
        kind: "live",
        checkpoint: frames[frames.length - 1]!.cycle,
        resourceSet: resourceSetHint(session),
      },
    },
    images,
  };
}

/**
 * Execute a tool that may need the live interpreter. Validate all calls before
 * choosing a runtime handler or the shared synchronous resource dispatcher.
 */
export async function executeAgentToolAsync(
  session: AgentSessionState,
  name: string,
  args: Record<string, unknown>,
  deps: AgentToolDeps,
): Promise<AgentToolResult> {
  // Ask's own wording first: the player can switch to Create for a change.
  if (deps?.readOnly && !ASK_TOOLS.includes(name))
    return {
      success: false,
      error:
        "Ask mode is read-only. Explain the proposed change; the player can switch to Create to apply it.",
    };
  // Deny by default: a caller that names no list (untyped JavaScript) runs nothing.
  if (!Array.isArray(deps?.allowedTools) || !deps.allowedTools.includes(name))
    return {
      success: false,
      error: `'${name}' is not available in this phase of the session.`,
    };
  const call = prepareAgentToolCall(name, args);
  if (!call.success) return call;
  args = call.args;
  if (SELECTION_TOOL_NAMES.includes(name))
    return deps?.selection
      ? executeSelectionEditTool(session, deps.selection, name, args)!
      : { success: false, error: `'${name}' ${SELECTION_REQUIRED}` };
  if (name === "read_reference_image") return viewReference(deps.references, args);
  if (IMAGE_GEN_TOOL_NAMES.includes(name)) {
    const result = withEvidenceOrigin(
      session,
      name,
      await executeImageGenTool(session, name, args, deps.imageGenerator),
    );
    if (result.success) {
      const touched = touchedResources(result);
      if (touched.length) return withGameTestVerdict(session, result, touched);
    }
    return result;
  }
  if (name === "read_room") {
    const stateArg = args["state"] as Record<string, unknown> | null | undefined;
    const framesArg = args["frames"] as Record<string, unknown> | null | undefined;
    let live: Record<string, unknown> | null = null;
    let liveObjects: unknown = null;
    if (deps?.engine) {
      live = (await deps.engine.state()) as Record<string, unknown> | null;
      try {
        liveObjects = await deps.engine.objects();
      } catch {
        liveObjects = null;
      }
    }
    const room = args["room"] ?? live?.["room"];
    if (typeof room !== "number" || !Number.isInteger(room) || room < 0 || room > 255)
      return { success: false, error: "Supply room 0..255 when no live room is attached." };
    const logic = executeAgentTool(session, "read_logic", { num: room, offset: null, limit: null });
    const index = listResources(session, null);
    const images: { png: Uint8Array; caption: string }[] = [];
    let framesMessage: string | null = null;
    const details: Record<string, unknown> = {
      room,
      logic: logic.success ? logic.details : { error: logic.error },
      resources: index.details,
      origin: { kind: "staged", resourceSet: resourceSetHint(session) },
      wordCount: session.sources.words.size,
      // Ask mode is the player's surface: the room's plan entry — its brief
      // and exits to rooms not yet built — is creator intent, withheld here.
      ...(deps?.readOnly ? {} : { intent: session.authoring.world.rooms[String(room)] ?? null }),
      bindings: { ...session.authoring.bindings },
      bindingCount: Object.keys(session.authoring.bindings).length,
      inventoryDefinitions: readInventoryObjects(session.getFiles().get("OBJECT"), session.profile),
    };
    const playerNotes = deps?.roomNotes?.(room) ?? [];
    if (playerNotes.length) details["playerNotes"] = playerNotes;
    if (live) {
      details["live"] = {
        room: live["room"],
        egoX: live["egoX"],
        egoY: live["egoY"],
        cycle: live["cycle"],
        inventory: live["inventory"],
        modalKind: live["modalKind"],
        controls: describeControls(live["controls"]),
      };
      details["liveObjects"] = liveObjects;
    }
    if (stateArg != null) {
      if (!live) {
        details["state"] = { error: NO_LIVE_GAME };
      } else {
        const stateDetails: Record<string, unknown> = { ...live };
        stateDetails["origin"] = {
          kind: "live",
          ...(typeof live["cycle"] === "number" ? { checkpoint: live["cycle"] } : {}),
          resourceSet: resourceSetHint(session),
        };
        for (const [field, parameter] of [
          ["vars", "variables"],
          ["flags", "flags"],
        ] as const) {
          const values = live[field];
          const ids = stateArg[parameter];
          if (Array.isArray(values) && (Array.isArray(ids) || stateArg["compact"] === true)) {
            stateDetails[field] = Object.fromEntries(
              values.flatMap((value, id) =>
                (Array.isArray(ids) ? ids.includes(id) : Boolean(value)) ? [[id, value]] : [],
              ),
            );
          }
        }
        details["state"] = stateDetails;
      }
    }
    if (framesArg != null) {
      if (!deps?.frames) {
        details["frames"] = { error: NO_LIVE_GAME };
      } else {
        const result = await executeReadFrames(framesArg, deps.frames, session);
        if (!result.success) {
          details["frames"] = { error: result.error };
        } else {
          details["frames"] = result.details;
          if (result.images) images.push(...result.images);
          if (result.message) framesMessage = result.message.split("\n")[0]!;
        }
      }
    }
    return {
      success: true,
      message: `Room ${room}: compiled resources and authored intent${playerNotes.length ? "; playerNotes carry the player's pinned map intent" : ""}${live ? "; live state is the current paused interpreter" : ""}${framesMessage ? `. ${framesMessage}` : ""}.`,
      details,
      ...(images.length ? { images } : {}),
    };
  }

  if (name === "playtest_room" && args["fromLiveCheckpoint"] === true) {
    // Candidate preview: restore the captured live checkpoint into an engine
    // built from the staged resources, instead of a fresh boot.
    const image = deps?.checkpoint ? await deps.checkpoint() : null;
    if (!image)
      return {
        success: false,
        error:
          "fromLiveCheckpoint requires an attached live game paused at a resumable cycle boundary.",
      };
    return withEvidenceOrigin(session, name, playtestRoom(session, args, { setupImage: image }));
  }
  return withEvidenceOrigin(
    session,
    name,
    executeValidatedAgentTool(session, name, args, deps?.readOnly === true),
  );
}

/**
 * The refusal for a finish that follows failed calls in its own batch. The
 * model wrote the batch before it could read those failures, so a passing
 * finish would end the turn on results the model never saw. The refusal is
 * an ordinary paired result: the next request carries the failures and this
 * refusal together, and a repeated finish in a later batch proceeds.
 */
export function finishAfterFailures(failed: readonly string[]): string | undefined {
  if (!failed.length) return undefined;
  const names = [...new Set(failed)];
  return `Not finished: ${names.join(", ")} failed earlier in this batch. Read ${failed.length === 1 ? "that result" : "those results"}, repair the change or say why it can stay, then call finish again.`;
}

/**
 * Whether this change must connect a planned exit. A new game connects them all. A later change
 * connects the exits it added or turned, those of a room whose LOGIC it wrote, and those into a
 * room it built; what the creator only planned elsewhere on the map waits. So does a creator's
 * exit to a room without LOGIC when the game may not lead to one.
 */
function exitIsDue(
  { handoverBase }: AgentSessionState,
  logics: ReadonlyMap<number, Uint8Array>,
): (exit: PlanConnection) => boolean {
  const base = handoverBase?.();
  if (!base) return () => true;
  return ({ from, name, to }) => {
    if (base.rooms[from]?.exits[name] !== to) return true;
    if (!logics.has(to) && !base.allowMissingRooms) return false;
    const before = base.logics.get(from);
    return (
      !before || !sameBytes(before, logics.get(from)!) || (logics.has(to) && !base.logics.has(to))
    );
  };
}

/** Validate game exits and initial playability for Agent or creator admission. */
export function validateAgentGameHandover(
  session: AgentSessionState,
  checkGenesis = true,
): AgentToolResult {
  // The first handover of a new game also boots it to a shown, interactive scene.
  const logics = readableResources(session.container, "logic");
  const connections = verifyPlanConnections(logics, session.authoring.world.rooms, session.profile);
  const due = [...connections.missing, ...connections.mismatched].filter(
    exitIsDue(session, logics),
  );
  const [first] = due;
  if (first) {
    const cause =
      "compiled" in first
        ? `its compiled transition leaves the ${first.compiled} edge instead`
        : "no compiled new.room transition reaches it";
    const extra = due.length - 1;
    return {
      success: false,
      error:
        `Handover rejected: room ${first.from} declares exit ${JSON.stringify(first.name)} ` +
        `to room ${first.to} but ${cause}. ` +
        `Implement the exit in room ${first.from}'s logic or revise the plan with update_plan.` +
        (extra > 0 ? ` ${extra} more declared exit(s) also fail validation.` : ""),
      details: { connections, genesisComplete: session.genesisComplete },
    };
  }
  if (checkGenesis && !session.genesisComplete) {
    const result = validateGenesis(session);
    if (!result.success)
      return {
        ...result,
        details: {
          ...result.details,
          genesisComplete: false,
          connections,
        },
      };
  }
  return { success: true, details: { connections } };
}

/** The Agent's final handover check; creator admission validates the game separately. */
export function validateAgentHandover(
  session: AgentSessionState,
  testReasons: unknown = null,
  checkGenesis = true,
): AgentToolResult {
  const game = validateAgentGameHandover(session, checkGenesis);
  if (!game.success) return game;
  const connections = game.details!["connections"] as ReturnType<typeof verifyPlanConnections>;
  // Tests run last, as Apply would leave them, against the final candidate resources.
  const testRun = runFinishGameTests(session);
  const gameTests = testRun.details?.["gameTests"] as readonly GameTestOutcome[] | undefined;
  const failed = gameTests?.filter((test) => !test.passed) ?? [];
  const testsVerdict = failed.length
    ? `${failed.length} ${failed.length === 1 ? "test fails" : "tests fail"}: ${failed.map((test) => test.name).join(", ")}`
    : gameTests?.length
      ? gameTests.length === 1
        ? "1 test passes."
        : `All ${gameTests.length} tests pass.`
      : gameTests
        ? ""
        : (testRun.error ?? "");
  // Each red test and each existing test this turn changed needs its own reason.
  const changed = agentChangedTests(session);
  const reasons = readTestReasons(testReasons, [...failed.map((test) => test.name), ...changed]);
  if (reasons.missing.length)
    return {
      success: false,
      error: `Not finished: give testReasons for ${reasons.missing.map((name) => JSON.stringify(name)).join(", ")}. Each red test needs a reason it stays red, and each existing test you changed or deleted needs a reason for the change.`,
      details: { gameTests, testsVerdict, connections },
    };

  session.genesisComplete = true;
  session.finishTestsStatus = testsVerdict;
  session.finishTestsNotes = reasons.lines;
  const report = finishReport(testsVerdict, reasons.lines);
  return {
    success: true,
    message:
      (report ? `${report}\n` : "") +
      (testRun.details?.["proposedTestsCause"]
        ? `${String(testRun.details["proposedTestsCause"])}\n`
        : "") +
      "Handover validated" +
      (connections.verified.length
        ? ` and ${connections.verified.length} declared exit(s) reach a compiled transition`
        : "") +
      `. Resuming gameplay.`,
    details: {
      genesisComplete: true,
      gameTests,
      testsVerdict,
      testNotes: reasons.lines,
      testsReport: report,
      connections,
    },
  };
}

/** Existing tests this turn changed or deleted, measured from the turn's own base. */
function agentChangedTests(session: AgentSessionState): readonly string[] {
  if (session.finishTestsBase === undefined) return [];
  try {
    const base = parseGameTests(
      typeof session.finishTestsBase === "string"
        ? new TextEncoder().encode(session.finishTestsBase)
        : (session.finishTestsBase ?? undefined),
      session.profile,
    ).tests;
    return gameTestDefinitionChanges(base, readStoredTests(session))
      .filter((change) => change.kind !== "added")
      .map((change) => change.name);
  } catch {
    // The finish run already reports unreadable proposed tests.
    return [];
  }
}
