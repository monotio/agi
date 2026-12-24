/**
 * A scripted model that uses reference art, for the reference eval's dry run:
 * it reads the request's manifest, views a grid-labelled region of the
 * attached reference (the first listed one otherwise) with
 * read_reference_image, and replies with the colours it found there.
 *
 * The transcript records what each request carried, images as caption and
 * PNG size only.
 */
import type { AgentToolResult } from "../../src/agent/agentState.ts";
import type { LlmTurnResult, UnifiedConversation } from "../../app/src/agent/llmClient.ts";
import { describeImages, MANIFEST_LINE } from "../../app/src/agent/selectionStub.ts";

/** The corner it views, in reference pixels. */
const REGION_EDGE = 64;
/**
 * User messages it answers. A task that keeps asking (a room build nudging
 * for resources the script cannot write) ends in an error instead.
 */
const SCRIPT_MESSAGES = 3;

export function createReferenceStub(): UnifiedConversation {
  const transcript: unknown[] = [];
  let calls = 0;
  let messages = 0;
  let last: AgentToolResult | undefined;
  const say = (text: string): LlmTurnResult => {
    transcript.push({ role: "assistant", text });
    return { text, toolCalls: [] };
  };
  return {
    setAvailableTools() {
      // The host dispatcher is the authority; the script only calls what the manifest names.
    },
    async sendUserMessage(text, images) {
      transcript.push({ role: "user", text, images: describeImages(images) });
      if (++messages > SCRIPT_MESSAGES)
        throw new Error("The reference stub's commands have ended; it cannot finish this task.");
      const lines = [...text.matchAll(MANIFEST_LINE)];
      if (!lines.length) return say("No reference art came with this request.");
      const line =
        lines.find((match) => match[0].includes("attached to this request")) ?? lines[0]!;
      const call = {
        id: `stub-${++calls}`,
        name: "read_reference_image",
        input: {
          id: line[1]!,
          size: "full",
          region: {
            x: 0,
            y: 0,
            w: Math.min(REGION_EDGE, Number(line[2])),
            h: Math.min(REGION_EDGE, Number(line[3])),
          },
          grid: true,
        },
      };
      transcript.push({ role: "assistant", toolCalls: [call] });
      return { toolCalls: [call] };
    },
    appendToolResults(results) {
      for (const { toolCallId, result } of results) {
        transcript.push({
          role: "tool",
          toolCallId,
          success: result.success,
          text: result.success ? result.message : result.error,
          images: describeImages(result.images),
        });
        last = result;
      }
    },
    async complete() {
      if (!last?.success)
        return say(`I could not view the reference: ${last?.error ?? "no result"}`);
      return say(
        `The top-left corner of ${String(last.details?.["id"])} is ${String(last.details?.["colours"])}; I used those colours.`,
      );
    },
    recordInterruption(text) {
      transcript.push({ role: "user", text, images: [] });
    },
    getTranscript() {
      return structuredClone(transcript);
    },
  };
}
