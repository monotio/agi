import { projectConventions } from "../../../src/authoring/projectConventions.ts";
import { readConversationHistory } from "./projectConversation.ts";
import { readAgentChats } from "../../../src/agent/chats.ts";
import { externalizeImageAttachments, preflightChatWorkspaces } from "./projectImageArchive.ts";
import { MAX_GAME_ZIP_ENTRIES } from "./gameZipLimits.ts";
import { sha256Hex as sha256HexSync } from "../../../src/crypto.ts";
import { zlibDeflate } from "../../../src/picture/png.ts";
import {
  readProjectHistory,
  writeProjectHistory,
} from "../../../src/authoring/projectHistoryCodec.ts";
/**
 * Private project-archive preparation: the exact entry list a project
 * download writes. The file a player opens on Home is never this one —
 * `projectArchive.ts` holds the synchronous readers and the public writer,
 * and loads this module when a project export asks for the full entry list.
 */
import {
  type PortableProjectWorkspace,
  readProjectWorkspace,
  writeProjectWorkspace,
} from "../../../src/authoring/projectWorkspace.ts";
import {
  readProjectRecovery,
  writeProjectRecovery,
} from "../../../src/authoring/projectRecoveryCodec.ts";
import type { ZipFileInput } from "./zip.ts";
import { sha256Hex } from "../project/crypto.ts";
import { base64ToBytes } from "../project/bytes.ts";
import { gameRevision } from "../project/gameMetadata.ts";
import { openContainer } from "../../../src/container/container.ts";
import { detectProfile } from "../../../src/runtime/profile.ts";
import {
  isSoundDocumentEnvelopeClaim,
  readSoundDocumentSource,
} from "../../../src/sound/source.ts";
import { mimeExtension, rebindStagedReferences } from "../references/referenceArt.ts";
import { progressEntries, type GameProgress } from "../saves/gameProgress.ts";
import { mapArchiveData } from "../world/roomMapStore.ts";
import type { RoomMapSidecar } from "../../../src/agent/roomMap.ts";
import { historyArchiveData, type ProjectHistory } from "./historyArchive.ts";
import type { BackupReport } from "./historyBackup.ts";
import type { CachedGameData } from "../project/gameTypes.ts";
import {
  type ArchiveField,
  isChatWorkspace,
  checkProjectArchiveContent,
  gameEntries,
  PROJECT_SESSION_ID_PATTERN,
  validateTranscript,
} from "./projectArchiveShared.ts";

/** Prepare a private project download from snapshots owned by the public archive wrapper. */
export async function collectProjectArchiveEntries(
  data: CachedGameData,
  progress?: GameProgress,
  map?: RoomMapSidecar,
  history?: ProjectHistory,
  backup?: BackupReport,
): Promise<ZipFileInput[]> {
  const entries = gameEntries(data, false);
  // A sound document source claim is admitted only when the strict reader
  // verifies it against this archive's own game — the resolved profile and
  // the stored native SOUND bytes, over exactly the entries being written.
  // Failing here keeps the writer from producing a backup its own reader
  // would refuse. Legacy track bodies keep their existing read-side
  // validation only, and the caller's authoringState is never rewritten.
  const storedSources = data.authoringState?.["sources"];
  const storedSounds =
    storedSources !== null && typeof storedSources === "object" && !Array.isArray(storedSources)
      ? (storedSources as Record<string, unknown>)["sounds"]
      : undefined;
  if (
    Array.isArray(storedSounds) &&
    storedSounds.some((entry) => Array.isArray(entry) && isSoundDocumentEnvelopeClaim(entry[1]))
  ) {
    const archivedFiles = new Map(
      entries.flatMap((entry) =>
        typeof entry.data === "string" ? [] : [[entry.name, entry.data] as const],
      ),
    );
    const archivedContainer = openContainer(
      archivedFiles,
      data.library?.profile ? { profile: data.library.profile } : {},
    );
    const profileId = detectProfile(archivedContainer.files, data.library?.profile).id;
    // A tagged claim keeps editor identity (event ids, allocator cursor), so
    // its resource number must be unique across the sounds sources — a second
    // entry for the same SOUND would silently discard one at map hydration.
    const soundEntryNums = new Map<number, number>();
    for (const entry of storedSounds) {
      if (!Array.isArray(entry)) continue;
      const num: unknown = entry[0];
      if (typeof num === "number" && Number.isInteger(num) && num >= 0 && num <= 255)
        soundEntryNums.set(num, (soundEntryNums.get(num) ?? 0) + 1);
    }
    for (const entry of storedSounds) {
      if (!Array.isArray(entry) || !isSoundDocumentEnvelopeClaim(entry[1])) continue;
      const num: unknown = entry[0];
      if (
        entry.length !== 2 ||
        typeof num !== "number" ||
        !Number.isInteger(num) ||
        num < 0 ||
        num > 255
      )
        throw new Error("Invalid project source entry.");
      if ((soundEntryNums.get(num) ?? 0) > 1)
        throw new Error(`Duplicate sound document source for SOUND ${num}.`);
      readSoundDocumentSource(entry[1], profileId, archivedContainer.getResource("sound", num));
    }
  }
  if (backup) {
    const { recoveryBatches, ...report } = backup;
    entries.push({ name: "BACKUP.JSON", data: JSON.stringify(report) });
    if (recoveryBatches.length)
      entries.push({
        name: "HISTORY-RECOVERY.JSON",
        data: JSON.stringify({
          format: "monotio.agi.history-recovery",
          version: 1,
          batches: recoveryBatches,
        }),
      });
  }
  const tests = data.files["TESTS.JSON"];
  if (tests) entries.push({ name: "TESTS.JSON", data: tests });
  if (progress) entries.push(...progressEntries(progress));
  // Map data is project UI state: a published game never carries it, and an
  // empty map adds nothing to the archive.
  if (
    map &&
    (map.journal.length || Object.keys(map.layout).length || Object.keys(map.notes).length)
  )
    entries.push({ name: "MAP.JSON", data: mapArchiveData(map) });
  // The session history travels with the project it was recorded in — a
  // published game export never carries it.
  if (history && history.recording.segments.length)
    entries.push({ name: "HISTORY.JSON", data: historyArchiveData(history) });
  const attachments = new Map<string, string>();
  const attachedByInput = new Map<string, Promise<string>>();
  let activeRepacks = 0;
  const repackQueue: (() => void)[] = [];
  async function withRepackSlot<T>(work: () => Promise<T>): Promise<T> {
    if (activeRepacks >= 4) {
      await new Promise<void>((resolve) => repackQueue.push(resolve));
    }
    activeRepacks += 1;
    try {
      return await work();
    } finally {
      activeRepacks -= 1;
      repackQueue.shift()?.();
    }
  }
  async function visit(value: unknown, path?: readonly ArchiveField[]): Promise<unknown> {
    if (path && isChatWorkspace(path))
      return images.storeWorkspace(value as PortableProjectWorkspace, true);
    function child(key: string | number, item: unknown) {
      return visit(item, path && [...path, [key, item]]);
    }
    if (typeof value === "string" && /^(data:image\/(?:png|jpeg|webp);base64,)/.test(value)) {
      const [, mime, b64] = /^data:(image\/[^;]+);base64,(.*)$/.exec(value)!;
      return { projectImage: await attach(b64!, mime!) };
    }
    if (Array.isArray(value)) {
      // Native payloads are already captured and have no image references to rewrite.
      if (value.every((item: unknown) => typeof item === "number")) return value;
      return Promise.all(value.map((item, index) => child(index, item)));
    }
    if (value && typeof value === "object") {
      const object = value as Record<string, unknown>;
      if (
        object["type"] === "base64" &&
        typeof object["data"] === "string" &&
        typeof object["media_type"] === "string" &&
        /^image\/(png|jpeg|webp)$/.test(object["media_type"])
      ) {
        return {
          projectImage: await attach(object["data"], object["media_type"]),
          anthropicSource: true,
        };
      }
      if (
        typeof object["data"] === "string" &&
        typeof object["mimeType"] === "string" &&
        /^image\/(png|jpeg|webp)$/.test(object["mimeType"]) &&
        Object.keys(object).every((key) => ["mimeType", "data", "displayName"].includes(key))
      ) {
        return {
          projectImage: await attach(object["data"], object["mimeType"]),
          geminiInlineData: true,
          ...(typeof object["displayName"] === "string"
            ? { displayName: object["displayName"] }
            : {}),
        };
      }
      return Object.fromEntries(
        await Promise.all(
          Object.entries(object).map(async ([key, item]) => [key, await child(key, item)]),
        ),
      );
    }
    return value;
  }
  function attach(b64: string, mime: string): Promise<string> {
    const inputKey = `${mime}\0${b64}`;
    const existing = attachedByInput.get(inputKey);
    if (existing) return existing;
    const task = (async () => {
      let bytes: Uint8Array = base64ToBytes(b64);
      if (mime === "image/png" && bytes.length > STORED_PNG_REPACK_THRESHOLD) {
        bytes = await withRepackSlot(() => repackStoredPng(bytes));
      }
      const hash = await sha256Hex(bytes);
      let path = attachments.get(hash);
      if (!path) {
        path = `IMAGES/${hash}.${mime.split("/")[1]}`;
        attachments.set(hash, path);
        entries.push({ name: path, data: bytes });
      }
      return path;
    })();
    attachedByInput.set(inputKey, task);
    task.catch(() => {
      if (attachedByInput.get(inputKey) === task) attachedByInput.delete(inputKey);
    });
    return task;
  }
  // An empty provider/model is the stored "no session recorded" sentinel —
  // the same claim as an absent field — so the writer treats it identically.
  // Any non-empty value is a real claim and must be supported.
  const provider = data.provider === "" ? undefined : data.provider;
  const model = data.model === "" ? undefined : data.model;
  const hasConversation =
    provider !== undefined ||
    model !== undefined ||
    data.sessionId !== undefined ||
    data.transcript !== undefined ||
    data.conversationHistory !== undefined;
  if (
    hasConversation &&
    (typeof provider !== "string" ||
      !["openai", "anthropic", "gemini", "stub"].includes(provider) ||
      typeof model !== "string")
  )
    throw new Error("Invalid project model metadata.");
  if (
    data.sessionId !== undefined &&
    (typeof data.sessionId !== "string" || !PROJECT_SESSION_ID_PATTERN.test(data.sessionId))
  )
    throw new Error("Invalid project session field.");
  if (hasConversation) {
    validateTranscript(data.transcript ?? [], provider!);
    readConversationHistory(data.conversationHistory ?? [], "export");
  }
  const agent = hasConversation
    ? {
        provider: provider!,
        model: model!,
        sessionId: data.sessionId,
        conversation: { formatVersion: 1, messages: await visit(data.transcript ?? []) },
        conversationHistory: await visit(data.conversationHistory ?? []),
      }
    : undefined;
  const workspace =
    data.workspace === undefined
      ? undefined
      : writeProjectWorkspace(readProjectWorkspace(data.workspace));
  const recovered =
    data.recoveryDraft === undefined ? undefined : readProjectRecovery(data.recoveryDraft);
  const recoveryDraft =
    recovered === undefined ? undefined : writeProjectRecovery(recovered.base, recovered.recovery);
  // Reference art is project data: metadata rides in PROJECT.JSON, the bytes
  // in REFERENCES/<id>.<ext> entries. A Game export never carries either.
  // Verify against the live input before rebinding to the exact exported bytes.
  // Private backups preserve resource bytes; rebinding also retains an
  // already-stale attachment's refusal across repeated imports and copies.
  let exportedReferences = data.references;
  if (exportedReferences?.length) {
    const exportedFiles = Object.fromEntries(
      entries.flatMap((entry) =>
        typeof entry.data === "string" ? [] : [[entry.name, entry.data]],
      ),
    );
    const [sourceRevision, destinationRevision] = await Promise.all([
      gameRevision(data.files),
      gameRevision(exportedFiles),
    ]);
    exportedReferences = rebindStagedReferences(
      exportedReferences,
      { project: data.projectId, revision: destinationRevision },
      { project: data.projectId, revision: sourceRevision },
    );
  }
  const references = exportedReferences?.length
    ? exportedReferences.map((reference) => ({
        ...reference,
        images: reference.images.map(({ png: _png, ...meta }) => meta),
      }))
    : undefined;
  for (const reference of data.references ?? [])
    for (const [index, image] of reference.images.entries())
      entries.push({
        name: `REFERENCES/${reference.id}.${index}.${mimeExtension(image.mime)}`,
        data: base64ToBytes(image.png),
      });
  const projectHistory =
    data.projectHistory === undefined
      ? undefined
      : writeProjectHistory(readProjectHistory(data.projectHistory, sha256HexSync), sha256HexSync);
  const images = externalizeImageAttachments(workspace, projectHistory, entries);
  const validatedChats = data.chats === undefined ? undefined : readAgentChats(data.chats);
  const chats =
    validatedChats === undefined
      ? undefined
      : await visit(validatedChats, [["chats", validatedChats]]);
  // All required entries, including ordinary chat images, are known. Reserve PROJECT.JSON.
  images.storeChatAttachments(MAX_GAME_ZIP_ENTRIES - entries.length - 1);
  const project = {
    authoringConventions: projectConventions(data),
    format: "monotio.agi.project",
    version: 1,
    ...(chats !== undefined ? { chats } : {}),
    ...(images.history !== undefined ? { projectHistory: images.history } : {}),
    ...(agent ?? {}),
    authoringState: data.authoringState ?? {},
    ...(recoveryDraft !== undefined ? { recoveryDraft } : {}),
    ...(images.workspace !== undefined ? { workspace: images.workspace } : {}),
    ...(references !== undefined ? { references } : {}),
  };
  const entrySizes = new Map(entries.map(({ name, data }) => [name.toUpperCase(), data.length]));
  const { chatWorkspaces, chatWorkspaceBytes } = checkProjectArchiveContent(project, (path) =>
    entrySizes.get(path.toUpperCase()),
  );
  preflightChatWorkspaces(chatWorkspaces, chatWorkspaceBytes, (hash) =>
    entrySizes.get(`ATTACHMENTS/${hash}.bin`.toUpperCase())!,
  );
  entries.push({ name: "PROJECT.JSON", data: JSON.stringify(project) });
  return entries;
}

/** Only large PNGs (> 16 KB) are candidates for lossless stored-IDAT recompression on export. */
const STORED_PNG_REPACK_THRESHOLD = 16_384;
const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

const PNG_CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  PNG_CRC_TABLE[n] = c >>> 0;
}

function pngCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++)
    crc = PNG_CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngAdler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]!) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function buildPngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, pngCrc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** Cap on stored-only zlib blocks per PNG to bound repacking work. */
const MAX_STORED_ZLIB_BLOCKS = 4_096;
/** Standard PNG chunks safe to keep verbatim when recompressing IDAT. */
const SAFE_REPACK_CHUNKS: Readonly<Record<string, true>> = {
  IHDR: true,
  PLTE: true,
  tRNS: true,
  gAMA: true,
  cHRM: true,
  sRGB: true,
  iCCP: true,
  sBIT: true,
  bKGD: true,
  hIST: true,
  pHYs: true,
  sPLT: true,
  tIME: true,
  tEXt: true,
  zTXt: true,
  iTXt: true,
  IDAT: true,
  IEND: true,
};
/** Channel count per supported 8-bit PNG color type. */
const PNG_COLOR_CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** Extract uncompressed scanlines iff `idat` is a valid stored-only (BTYPE=00) RFC 1950 zlib stream. */
function extractStoredZlib(idat: Uint8Array, expectedRawLength: number): Uint8Array | null {
  if (idat.length < 11) return null;
  const cmf = idat[0]!;
  const flg = idat[1]!;
  if ((cmf & 0x0f) !== 8 || cmf >>> 4 > 7) return null;
  if (((cmf << 8) | flg) % 31 !== 0 || (flg & 0x20) !== 0) return null;

  const slices: Uint8Array[] = [];
  let rawLength = 0;
  let pos = 2;
  const trailerStart = idat.length - 4;
  let sawFinal = false;
  while (pos < trailerStart) {
    if (slices.length >= MAX_STORED_ZLIB_BLOCKS || pos + 5 > trailerStart) return null;
    const header = idat[pos++]!;
    const bfinal = header & 1;
    const btype = (header >>> 1) & 3;
    if (btype !== 0) return null;
    const len = idat[pos]! | (idat[pos + 1]! << 8);
    const nlen = idat[pos + 2]! | (idat[pos + 3]! << 8);
    pos += 4;
    if (((len ^ 0xffff) & 0xffff) !== nlen || pos + len > trailerStart) return null;
    slices.push(idat.subarray(pos, pos + len));
    rawLength += len;
    if (rawLength > expectedRawLength) return null;
    pos += len;
    if (bfinal === 1) {
      sawFinal = true;
      break;
    }
  }
  if (!sawFinal || pos !== trailerStart || rawLength !== expectedRawLength) return null;

  const raw = new Uint8Array(rawLength);
  let offset = 0;
  for (const slice of slices) {
    raw.set(slice, offset);
    offset += slice.length;
  }
  const expectedAdler = new DataView(idat.buffer, idat.byteOffset + trailerStart, 4).getUint32(0);
  if (pngAdler32(raw) !== expectedAdler) return null;
  return raw;
}

async function deflateZlib(raw: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === "function") {
    try {
      const stream = new Blob([raw.slice()]).stream().pipeThrough(new CompressionStream("deflate"));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch {
      return zlibDeflate(raw);
    }
  }
  return zlibDeflate(raw);
}

/**
 * Losslessly recompress an eligible 8-bit non-interlaced PNG whose IDAT stream
 * uses uncompressed stored deflate blocks (such as 1.3.2 feedback sheets).
 * Returns the original bytes untouched unless every chunk, IHDR constraint,
 * scanline filter and checksum validates and repacking strictly shrinks it.
 */
async function repackStoredPng(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.length <= STORED_PNG_REPACK_THRESHOLD) return bytes;
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIGNATURE[i]) return bytes;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const beforeIdat: Uint8Array[] = [];
  const afterIdat: Uint8Array[] = [];
  const idatSlices: Uint8Array[] = [];
  let idatLength = 0;
  let offset = 8;
  let chunkIndex = 0;
  let sawIdat = false;
  let idatEnded = false;
  let sawIend = false;
  let imgWidth = 0;
  let imgHeight = 0;
  let channels = 0;

  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) return bytes;
    const length = view.getUint32(offset);
    if (length > bytes.length - offset - 12) return bytes;
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    if (!SAFE_REPACK_CHUNKS[type]) return bytes;
    const expectedCrc = view.getUint32(offset + 8 + length);
    if (pngCrc32(bytes.subarray(offset + 4, offset + 8 + length)) !== expectedCrc) return bytes;

    if (chunkIndex === 0) {
      if (type !== "IHDR" || length !== 13) return bytes;
      imgWidth = view.getUint32(offset + 8);
      imgHeight = view.getUint32(offset + 12);
      const bitDepth = bytes[offset + 16]!;
      const colorType = bytes[offset + 17]!;
      const compression = bytes[offset + 18]!;
      const filterMethod = bytes[offset + 19]!;
      const interlace = bytes[offset + 20]!;
      const ch = PNG_COLOR_CHANNELS[colorType];
      if (
        imgWidth === 0 ||
        imgHeight === 0 ||
        imgWidth > 16_384 ||
        imgHeight > 16_384 ||
        bitDepth !== 8 ||
        ch === undefined ||
        compression !== 0 ||
        filterMethod !== 0 ||
        interlace !== 0
      )
        return bytes;
      channels = ch;
    } else if (type === "IHDR") {
      return bytes;
    }
    if (sawIend) return bytes;

    const fullChunk = bytes.subarray(offset, offset + 12 + length);
    if (type === "IDAT") {
      if (idatEnded) return bytes;
      sawIdat = true;
      idatSlices.push(bytes.subarray(offset + 8, offset + 8 + length));
      idatLength += length;
    } else {
      if (sawIdat) idatEnded = true;
      if (type === "IEND") {
        if (length !== 0) return bytes;
        sawIend = true;
      }
      (sawIdat ? afterIdat : beforeIdat).push(fullChunk);
    }
    offset += 12 + length;
    chunkIndex++;
  }
  if (!sawIdat || !sawIend || offset !== bytes.length) return bytes;

  const rowBytes = imgWidth * channels + 1;
  const expectedRawLength = rowBytes * imgHeight;
  if (!Number.isSafeInteger(expectedRawLength) || expectedRawLength <= 0) return bytes;

  let idat: Uint8Array;
  if (idatSlices.length === 1) {
    idat = idatSlices[0]!;
  } else {
    idat = new Uint8Array(idatLength);
    let pos = 0;
    for (const slice of idatSlices) {
      idat.set(slice, pos);
      pos += slice.length;
    }
  }

  const raw = extractStoredZlib(idat, expectedRawLength);
  if (!raw) return bytes;
  for (let y = 0; y < imgHeight; y++) {
    if (raw[y * rowBytes]! > 4) return bytes;
  }

  const deflated = await deflateZlib(raw);
  if (deflated.length < 6) return bytes;
  const cmf = deflated[0]!;
  const flg = deflated[1]!;
  if ((cmf & 0x0f) !== 8 || ((cmf << 8) | flg) % 31 !== 0) return bytes;

  const repackedIdat = buildPngChunk("IDAT", deflated);
  const parts = [PNG_SIGNATURE, ...beforeIdat, repackedIdat, ...afterIdat];
  const totalLength = parts.reduce((sum, part) => sum + part.length, 0);
  if (totalLength >= bytes.length) return bytes;

  const repacked = new Uint8Array(totalLength);
  let pos = 0;
  for (const part of parts) {
    repacked.set(part, pos);
    pos += part.length;
  }
  return repacked;
}
