/** Shared catalog without provider or browser dependencies. */
import { AGENT_TOOLS, type ToolDefinition } from "../../../src/agent/tools.ts";
import { NAMING_TOOL } from "../../../src/agent/namingTools.ts";
import { parameterDescriptions, toolDescription } from "../../../src/vocabulary.ts";
import { PROJECT_AGENT_TOOLS } from "./projectAgentTools.ts";

const NOTES_TOOL: ToolDefinition = {
  name: "write_notes",
  description: toolDescription(
    "write_notes",
    "Replace the game notes with `text`, one lesson per line. Update existing lessons rather than duplicating them. Include the notes in the coordinated change set.",
  ),
  parameters: parameterDescriptions("write_notes", {
    type: "object",
    additionalProperties: false,
    properties: { text: { type: "string" } },
    required: ["text"],
  }),
};
const IMAGE_TOOLS: readonly ToolDefinition[] = [
  {
    name: "trace_an_image",
    description: toolDescription(
      "trace_an_image",
      "Reuse an image attached to this project as a PICTURE tracing layer. Read the images document for its encoded SHA-256 handle. Supply target picture:N and opacity from 0 to 1. The complete attachment/reference change joins the coordinated proposal for review and one History commit.",
    ),
    parameters: parameterDescriptions("trace_an_image", {
      type: "object",
      additionalProperties: false,
      properties: {
        target: { type: "string", pattern: "^picture:(0|[1-9][0-9]{0,2})$" },
        image: { type: "string", pattern: "^[a-f0-9]{64}$" },
        opacity: { type: "number", minimum: 0, maximum: 1 },
      },
      required: ["target", "image", "opacity"],
    }),
  },
  {
    name: "make_cels_from_an_image",
    description: toolDescription(
      "make_cels_from_an_image",
      "Reuse an image attached to this project to append native VIEW cels while retaining existing loops and cels. Read the images document for its encoded SHA-256 handle. Supply target view:N and explicit cel regions, output sizes and loop numbers; the frames field set to null suggests separated strips or a four-column grid. The complete art/attachment change joins the coordinated proposal for review and one History commit.",
    ),
    parameters: parameterDescriptions("make_cels_from_an_image", {
      type: "object",
      additionalProperties: false,
      properties: {
        target: { type: "string", pattern: "^view:(0|[1-9][0-9]{0,2})$" },
        image: { type: "string", pattern: "^[a-f0-9]{64}$" },
        frames: {
          type: ["array", "null"],
          minItems: 1,
          maxItems: 256,
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              region: {
                type: "object",
                additionalProperties: false,
                properties: {
                  x: { type: "integer", minimum: 0 },
                  y: { type: "integer", minimum: 0 },
                  width: { type: "integer", minimum: 1 },
                  height: { type: "integer", minimum: 1 },
                },
                required: ["x", "y", "width", "height"],
              },
              width: { type: "integer", minimum: 1, maximum: 160 },
              height: { type: "integer", minimum: 1, maximum: 168 },
              loop: { type: "integer", minimum: 0, maximum: 254 },
            },
            required: ["region", "width", "height", "loop"],
          },
        },
      },
      required: ["target", "image", "frames"],
    }),
  },
];
export const WORKSPACE_AGENT_TOOLS: readonly ToolDefinition[] = [
  ...AGENT_TOOLS.filter(
    (tool) =>
      !(["withdraw_selection"] as readonly string[]).includes(tool.name) &&
      !PROJECT_AGENT_TOOLS.some((other) => other.name === tool.name),
  ),
  ...PROJECT_AGENT_TOOLS.map((tool) =>
    tool.name === "propose_changes"
      ? {
          ...tool,
          description: toolDescription(
            "propose_changes",
            "Offer one coordinated change set of complete document replacements or deletions. Include all affected references. Native resource tools and game notes are combined with these changes and the whole project is validated. The proposal waits for the creator's Apply; when changes apply automatically, valid game edits and new tests are admitted immediately as their own History commits. Edits or deletions of existing tests always require creator review. Later tools read the admitted project.",
          ),
        }
      : tool,
  ),
  NAMING_TOOL,
  NOTES_TOOL,
  ...IMAGE_TOOLS,
];
