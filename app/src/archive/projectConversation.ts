import type { CachedGameData } from "../project/gameTypes.ts";

import { validateTranscript } from "../../../src/agent/transcript.ts";
export { validateTranscript } from "../../../src/agent/transcript.ts";

const MAX_ARCHIVED_CONVERSATIONS = 100;

/** Histories carry the original provider's transcript across model changes. */
export function readConversationHistory(
  history: unknown,
  operation: "import" | "export" = "import",
): NonNullable<CachedGameData["conversationHistory"]> {
  if (!Array.isArray(history)) throw new Error("Invalid project conversation archive.");
  if (history.length > MAX_ARCHIVED_CONVERSATIONS)
    throw new Error(
      operation === "export"
        ? `A Project file can hold up to ${MAX_ARCHIVED_CONVERSATIONS} archived conversations. Choose Playable game to download the game without chats.`
        : "Invalid project conversation archive.",
    );
  return Array.from(history, (item) => {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.provider !== "string" ||
      typeof item.model !== "string"
    )
      throw new Error("Invalid archived conversation metadata.");
    return {
      provider: item.provider,
      model: item.model,
      transcript: validateTranscript(item.transcript, item.provider),
    };
  });
}

/** Provider changes retain a readable archive without replaying incompatible protocol items. */
export function continuationTranscript(
  data: Pick<CachedGameData, "provider" | "model" | "transcript">,
  provider: string,
  model?: string,
): unknown[] | undefined {
  if (!data.transcript?.length) return undefined;
  if (data.provider === provider && (!model || data.model === model))
    return validateTranscript(data.transcript, provider);
  const text = `Previous authoring conversation (reference material from an earlier model session; game resources are authoritative):\n${JSON.stringify(data.transcript, (key, value) => (key === "encrypted_content" || key === "signature" || key === "thoughtSignature" || key === "image_url" || key === "data" ? undefined : value))}`;
  return provider === "gemini"
    ? [{ role: "user", parts: [{ text }] }]
    : [{ role: "user", content: text }];
}
