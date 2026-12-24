import { projectConventions } from "../../../src/authoring/projectConventions.ts";
/**
 * Shared project-archive format helpers used by both the synchronous
 * readers/public ZIP writer (`projectArchive.ts`) and the on-demand full
 * archive preparation (`projectArchiveWriter.ts`). Neither side imports
 * the other, so the writer stays a lazy chunk the reader never anchors.
 * Conversation validation lives in `projectConversation.ts`, where the
 * entry composables reach it without anchoring these archive helpers.
 */
import { isAuxiliaryFileName } from "../../../src/container/playableFiles.ts";
import type { ZipFileInput } from "./zip.ts";
import { publicGameMetadata, isPlayableFileName } from "../project/gameMetadata.ts";
import { buildObjectFile } from "../../../src/agent/agentState.ts";
import { detectProfile } from "../../../src/runtime/profile.ts";
import type { CachedGameData } from "../project/gameTypes.ts";
import {
  PROJECT_WORKSPACE_FORMAT,
  PROJECT_WORKSPACE_LIMITS,
} from "../../../src/authoring/projectWorkspace.ts";
import { SoundDocumentError } from "../../../src/sound/document.ts";
import { isSoundDocumentEnvelopeClaim } from "../../../src/sound/source.ts";

export { validateTranscript } from "./projectConversation.ts";

export const PROJECT_SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

const MAX_PROJECT_DEPTH = 40;
/** Room for about 14,000 steps by the Agent. The size limits of the file stop most projects first. */
const MAX_PROJECT_NODES = 250_000;
const MAX_RECONSTRUCTED_CONTENT_CHARS = 32 * 1024 * 1024;
// Up to 256 SOUND sources with a 65,535-byte resource per source.
const MAX_SOUND_SOURCE_PAYLOAD_BYTES = 256 * 65_535;

export type ArchiveField = readonly [key: string | number, value: unknown];

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Workspace positions that the Agent chat codec validates and preserves. */
export function isChatWorkspace(path: readonly ArchiveField[]): boolean {
  if (path[0]?.[0] !== "chats" || path[1]?.[0] !== "chats" || typeof path[2]?.[0] !== "number")
    return false;
  const workspace = path.at(-1);
  if (record(workspace?.[1])?.["format"] !== PROJECT_WORKSPACE_FORMAT) return false;
  const reviewWorkspace =
    workspace?.[0] === "base" || workspace?.[0] === "baseImage" || workspace?.[0] === "candidate";
  if (path.length === 5 && path[3]?.[0] === "pendingReview") return reviewWorkspace;
  if (path[3]?.[0] !== "messages" || typeof path[4]?.[0] !== "number") return false;
  const field = path[5];
  if (path.length === 7 && field?.[0] === "review") return reviewWorkspace;
  if (field?.[0] !== "result" || record(field[1])?.["kind"] !== "resources") return false;
  return (
    (path.length === 7 && workspace?.[0] === "snapshot") ||
    (path.length === 8 && path[6]?.[0] === "resourceSnapshots" && record(path[6][1]) !== undefined)
  );
}

export function checkChatWorkspaceBytes(bytes: number): void {
  if (bytes > PROJECT_WORKSPACE_LIMITS.maxTotalBytes)
    throw new Error("Project chat workspace payloads exceed the archive's byte budget.");
}

/** Check the limits of the stored content before restoring or offering a Project ZIP. */
export function checkProjectArchiveContent(
  project: {
    conversation?: { messages?: unknown };
    authoringState: unknown;
    conversationHistory?: unknown;
    references?: unknown;
    chats?: unknown;
  },
  imageSize: (path: string) => number | undefined,
) {
  const chatWorkspaces = new Set<unknown>();
  const path: ArchiveField[] = [];
  const byteArrays = new Set<unknown[]>();
  let nodeCount = 0;
  let reconstructedChars = 0;
  let soundBytes = 0;
  let chatWorkspaceBytes = 0;

  function countChars(chars: number): void {
    reconstructedChars += chars;
    if (reconstructedChars > MAX_RECONSTRUCTED_CONTENT_CHARS)
      throw new Error("Project reconstructed size exceeds content budget.");
  }

  function scan(key: string | number, value: unknown): void {
    if (path.length > MAX_PROJECT_DEPTH)
      throw new Error("Project conversation nesting is too deep.");
    if (++nodeCount > MAX_PROJECT_NODES)
      throw new Error("Project structure exceeds node count limit.");
    if (typeof value === "string") countChars(value.length);
    if (!value || typeof value !== "object") return;
    path.push([key, value]);
    if (isChatWorkspace(path)) chatWorkspaces.add(value);
    if (Array.isArray(value)) {
      const soundPayload =
        path.length === 6 &&
        path[0]?.[0] === "authoringState" &&
        path[1]?.[0] === "sources" &&
        path[2]?.[0] === "sounds" &&
        typeof path[3]?.[0] === "number" &&
        path[4]?.[0] === 1 &&
        isSoundDocumentEnvelopeClaim(path[4][1]) &&
        key === "payload";
      const document =
        key === "bytes" &&
        path.at(-2)?.[0] === "content" &&
        record(path.at(-2)?.[1])?.["type"] === "bytes" &&
        typeof path.at(-3)?.[0] === "number" &&
        path.at(-4)?.[0] === "documents" &&
        chatWorkspaces.has(path.at(-5)?.[1])
          ? record(path.at(-3)?.[1])?.["key"]
          : undefined;
      if (soundPayload || typeof document === "string") {
        if (soundPayload) {
          soundBytes += value.length;
          if (soundBytes > MAX_SOUND_SOURCE_PAYLOAD_BYTES)
            throw new Error("Project sound document payloads exceed the archive's byte budget.");
        }
        if (typeof document === "string") {
          const limit = document.startsWith("attachment:")
            ? PROJECT_WORKSPACE_LIMITS.maxAttachmentBytes
            : PROJECT_WORKSPACE_LIMITS.maxDocumentBytes;
          if (value.length > limit)
            throw new Error(
              `Invalid project workspace: document '${document}' payload exceeds the per-document limit.`,
            );
          chatWorkspaceBytes += value.length;
          checkChatWorkspaceBytes(chatWorkspaceBytes);
        }
        const invalidByte = value.findIndex(
          (byte: unknown) =>
            typeof byte !== "number" || !Number.isInteger(byte) || byte < 0 || byte > 255,
        );
        if (invalidByte !== -1) {
          if (soundPayload)
            throw new SoundDocumentError(
              "invalid-envelope",
              `Envelope 'payload' byte ${invalidByte} must be an integer in 0..255.`,
            );
          throw new Error(
            `Invalid project workspace: document '${document}' byte payload holds a non-byte value.`,
          );
        }
        byteArrays.add(value);
      } else {
        for (let index = 0; index < value.length; index++) scan(index, value[index]);
      }
    } else {
      const object = value as Record<string, unknown>;
      const image = object["projectImage"];
      if (typeof image === "string") {
        if (object["geminiInlineData"] !== undefined) {
          if (
            Object.keys(object).some(
              (field) => !["projectImage", "geminiInlineData", "displayName"].includes(field),
            )
          )
            throw new Error("Invalid or unknown project field.");
          if (
            typeof object["geminiInlineData"] !== "boolean" ||
            (object["displayName"] !== undefined && typeof object["displayName"] !== "string")
          )
            throw new Error("Invalid project image reference.");
        }
        if (!/^IMAGES\/[a-f0-9]{64}\.(png|jpeg|webp)$/.test(image))
          throw new Error("Invalid project image reference.");
        const size = imageSize(image);
        if (size === undefined) throw new Error("A project image attachment is missing.");
        const displayNameChars =
          typeof object["displayName"] === "string" ? object["displayName"].length : 0;
        countChars(Math.ceil((size * 4) / 3) + 64 + displayNameChars);
      } else {
        for (const [field, child] of Object.entries(object)) {
          if (["__proto__", "constructor", "prototype"].includes(field))
            throw new Error("Invalid project data key.");
          if (child === undefined) continue; // Omitted by the archive JSON writer.
          countChars(field.length);
          scan(field, child);
        }
      }
    }
    path.pop();
  }

  if (project.conversation !== undefined) scan("messages", project.conversation.messages);
  scan("authoringState", project.authoringState);
  if (project.conversationHistory) scan("conversationHistory", project.conversationHistory);
  if (project.references !== undefined) scan("references", project.references);
  if (project.chats !== undefined) scan("chats", project.chats);
  return { byteArrays, chatWorkspaces, chatWorkspaceBytes };
}

/**
 * Only current game resources and interpreter identification travel publicly.
 * The playable files ship exactly as stored: every write in the app repacks
 * its container (ResourceContainer.putResource), so a game made or changed
 * here carries no stale bytes, and an untouched original exports as the
 * same bytes it was imported as, with the same revision.
 */
export function gameEntries(
  data: Pick<
    CachedGameData,
    | "files"
    | "title"
    | "roomGeneration"
    | "library"
    | "authoringConventions"
    | "templateId"
    | "provider"
    | "sessionId"
    | "imported"
  >,
  supplyInventory = true,
): ZipFileInput[] {
  const files = new Map(Object.entries(data.files));
  if (supplyInventory && !files.has("OBJECT"))
    files.set("OBJECT", buildObjectFile([], detectProfile(files, data.library?.profile)));
  const entries = [...files]
    .filter(([name]) => isPlayableFileName(name) || isAuxiliaryFileName(name))
    .map(([name, bytes]) => ({ name, data: bytes }) as ZipFileInput);
  entries.push({
    name: "GAME.JSON",
    data: JSON.stringify({
      format: "monotio.agi",
      version: 1,
      metadata: publicGameMetadata(data.library),
      title: data.title,
      authoringConventions: projectConventions(data),
      // The player's interpreter choice travels with the game; detection
      // evidence does not — the importer checks the opening itself.
      ...(data.library?.profile ? { profile: data.library.profile } : {}),
      roomGeneration: data.roomGeneration === true,
      // Completion travels apart from generation: a copy that cannot grow
      // is still unfinished, through every later export.
      workInProgress: data.roomGeneration === true || data.library?.workInProgress === true,
    }),
  });
  return entries;
}
