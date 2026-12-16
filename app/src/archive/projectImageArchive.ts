/** Private archives share image files across the workspace, History and chat snapshots. */
import { sha256Hex } from "../../../src/crypto.ts";
import {
  preflightProjectWorkspace,
  type PortableProjectWorkspace,
} from "../../../src/authoring/projectWorkspace.ts";
import {
  preflightProjectHistory,
  type PortableProjectHistory,
} from "../../../src/authoring/projectHistoryCodec.ts";
import { checkChatWorkspaceBytes } from "./projectArchiveShared.ts";
import type { ZipFileInput } from "./zip.ts";

type InlineContent = PortableProjectWorkspace["documents"][number]["content"];
type StoredContent = InlineContent | { type: "attachment"; hash: string };

function inlineAttachmentBytes(hash: string, content: InlineContent): Uint8Array {
  if (content.type !== "bytes") throw new Error("Image attachments must contain bytes.");
  const bytes = Uint8Array.from(content.bytes);
  if (sha256Hex(bytes) !== hash) throw new Error("Image attachment bytes differ from their hash.");
  return bytes;
}

export function externalizeImageAttachments(
  workspace: PortableProjectWorkspace | undefined,
  history: PortableProjectHistory | undefined,
  entries: ZipFileInput[],
) {
  const attached: Record<string, string> = {};
  const written = new Set<string>();
  const chatOnly = new Map<string, { bytes: Uint8Array; copies: { content: StoredContent }[] }>();
  function attach(hash: string, bytes: Uint8Array) {
    if (!written.has(hash)) {
      entries.push({ name: `ATTACHMENTS/${hash}.bin`, data: bytes });
      written.add(hash);
    }
    return { type: "attachment" as const, hash };
  }
  for (const commit of history?.commits ?? [])
    for (const [key, blob] of Object.entries(commit.documents)) {
      if (key.startsWith("attachment:") && blob !== null) attached[blob] = key.slice(11);
    }
  function storeWorkspace(value: PortableProjectWorkspace, chat = false) {
    return {
      ...value,
      documents: value.documents.map((document) => {
        if (!document.key.startsWith("attachment:")) return document;
        const hash = document.key.slice(11);
        const bytes = inlineAttachmentBytes(hash, document.content);
        if (!chat || written.has(hash)) return { ...document, content: attach(hash, bytes) };
        const copy: { key: string; content: StoredContent } = { ...document };
        const image = chatOnly.get(hash) ?? { bytes, copies: [] };
        image.copies.push(copy);
        chatOnly.set(hash, image);
        return copy;
      }),
    };
  }
  return {
    storeWorkspace,
    storeChatAttachments(slots: number) {
      if (slots <= 0) return;
      const images = [...chatOnly];
      // When entries are scarce, move the largest total payloads out of PROJECT.JSON.
      if (images.length > slots) {
        images.sort(
          ([, a], [, b]) => b.bytes.length * b.copies.length - a.bytes.length * a.copies.length,
        );
        images.length = slots;
      }
      for (const [hash, { bytes, copies }] of images) {
        const reference = attach(hash, bytes);
        for (const copy of copies) copy.content = reference;
      }
    },
    workspace: workspace === undefined ? undefined : storeWorkspace(workspace),
    history:
      history === undefined
        ? undefined
        : {
            ...history,
            blobs: Object.fromEntries(
              Object.entries(history.blobs).map(([id, blob]) => {
                const hash = attached[id];
                if (hash === undefined) return [id, blob];
                return [id, attach(hash, inlineAttachmentBytes(hash, blob))];
              }),
            ),
          },
  };
}

/** Charge each occurrence against the same budget as inline workspace bytes. */
export function preflightChatWorkspaces(
  workspaces: Iterable<unknown>,
  inlineBytes: number,
  attachmentSize: (hash: string) => number,
): void {
  let total = inlineBytes;
  for (const workspace of workspaces)
    preflightProjectWorkspace(workspace, (hash) => {
      const size = attachmentSize(hash);
      total += size;
      checkChatWorkspaceBytes(total);
      return size;
    });
}

/** Check every workspace and History before expanding their shared attachments. */
export function hydrateImageAttachments(
  workspace: unknown,
  history: unknown,
  entries: ReadonlyMap<string, Uint8Array>,
  root: string,
  chatWorkspaces: readonly Record<string, unknown>[] = [],
  inlineBytes = 0,
): { workspace: unknown; history: unknown } {
  const expanded: Record<string, readonly number[]> = Object.create(null);
  function attachment(hash: string): Uint8Array {
    const bytes = entries.get(`${root}ATTACHMENTS/${hash}.bin`.toUpperCase());
    if (!bytes) throw new Error("Missing image attachment. Add a complete project file.");
    return bytes;
  }
  const size = (hash: string) => attachment(hash).length;
  if (workspace !== undefined) preflightProjectWorkspace(workspace, size);
  if (history !== undefined) preflightProjectHistory(history, sha256Hex, size);
  preflightChatWorkspaces(chatWorkspaces, inlineBytes, size);
  function hydrate(content: StoredContent, key?: string): InlineContent {
    if (content.type !== "attachment") {
      if (key?.startsWith("attachment:")) inlineAttachmentBytes(key.slice(11), content);
      return content;
    }
    const hash = content.hash;
    let cached = expanded[hash];
    if (cached === undefined) {
      const bytes = attachment(hash);
      if (sha256Hex(bytes) !== hash)
        throw new Error("Corrupt image attachment. Add a fresh copy of the project file.");
      cached = Object.freeze(Array.from(bytes));
      expanded[hash] = cached;
    }
    return { type: "bytes", bytes: cached };
  }
  const storedWorkspace = workspace as PortableProjectWorkspace | undefined;
  const storedHistory = history as PortableProjectHistory | undefined;
  function hydrateDocuments(value: PortableProjectWorkspace) {
    return value.documents.map((document) => ({
      ...document,
      content: hydrate(document.content, document.key),
    }));
  }
  // These are private, restored chat records; keep their position in the chat tree.
  for (const chatWorkspace of chatWorkspaces) {
    chatWorkspace["documents"] = hydrateDocuments(
      chatWorkspace as unknown as PortableProjectWorkspace,
    );
  }
  return {
    workspace:
      storedWorkspace === undefined
        ? undefined
        : { ...storedWorkspace, documents: hydrateDocuments(storedWorkspace) },
    history:
      storedHistory === undefined
        ? undefined
        : {
            ...storedHistory,
            blobs: Object.fromEntries(
              Object.entries(storedHistory.blobs).map(([key, holder]) => [key, hydrate(holder)]),
            ),
          },
  };
}
