/** A made-up project of the size a person reaches by building a game with AI for some weeks. */
import type { AgentChat } from "../../src/agent/chats.ts";
import type { ProjectContent } from "../../src/authoring/projectContent.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { ProjectHistory } from "../../src/authoring/projectHistory.ts";
import { writeProjectHistory } from "../../src/authoring/projectHistoryCodec.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { createContainer } from "../../src/container/container.ts";
import { encodePngRgba } from "../../src/creative/composite.ts";
import { traceImageChanges } from "../../src/creative/imageOperations.ts";
import { sha256Hex } from "../../src/crypto.ts";
import type { CachedGameData } from "../src/project/gameTypes.ts";
import { seededRandom } from "./browserPages.ts";
import { testProjectId } from "./identity.ts";

export interface ProjectSize {
  readonly rooms: number;
  readonly sheets: number;
  /** Width and height of a sprite sheet. */
  readonly side: number;
  /** One question to the Agent, answered after `CALLS` tool calls. */
  readonly tasks: number;
  readonly edits: number;
}
export const CALLS = 15;
export const projectSize = (times: number): ProjectSize => ({
  rooms: Math.min(250, 10 * times),
  sheets: 4 * times,
  side: 512,
  tasks: 20 * times,
  edits: 300 * times,
});

const roomLogic = (room: number, line: string) =>
  [
    "if (isset(f5)) {",
    `  load.pic(v0);\n  draw.pic(v0);\n  show.pic();`,
    `  print("${line}");`,
    "}",
    ...Array.from(
      { length: 30 },
      (_, n) => `if (equaln(v${40 + n}, ${room})) { print("Room ${room}, line ${n}."); }`,
    ),
    "return;\n",
  ].join("\n");

function sheet(side: number, random: () => number): { rgba: Uint8Array; encoded: Uint8Array } {
  const rgba = Uint8Array.from({ length: side * side * 4 }, (_, i) =>
    i % 4 === 3 ? 255 : Math.floor(random() * 256),
  );
  return { rgba, encoded: encodePngRgba(side, side, rgba) };
}

/** A conversation as the Agent stores it, with the reasoning and the pictures it looked at. */
function conversation(tasks: number, look: string): AgentChat[] {
  const chats: AgentChat[] = [];
  for (let task = 0; task < tasks; task++) {
    if (task % 10 === 0)
      chats.push({
        id: `chat-${chats.length}`,
        title: `Chat ${chats.length + 1}`,
        provider: "openai",
        model: "gpt-6-sol",
        transcript: [],
        messages: [],
      });
    const { transcript, messages } = chats.at(-1)!;
    const ask = `Make room ${task + 1} feel older. ${"The walls are stone. ".repeat(20)}`;
    transcript.push({ role: "user", content: [{ type: "input_text", text: ask }] });
    for (let call = 0; call < CALLS; call++) {
      const id = `call_${task}_${call}`;
      transcript.push(
        { id: `rs_${id}`, type: "reasoning", summary: [], encrypted_content: "e".repeat(2000) },
        {
          id: `fc_${id}`,
          type: "function_call",
          status: "completed",
          call_id: id,
          name: "read_picture",
          arguments: JSON.stringify({ num: task + 1, detail: "x".repeat(300) }),
        },
        {
          type: "function_call_output",
          call_id: id,
          output:
            call % 5 === 0
              ? [
                  { type: "input_text", text: "{}" },
                  { type: "input_image", image_url: look },
                ]
              : JSON.stringify({ ok: true, source: "s".repeat(1500) }),
        },
      );
    }
    const answer = `Room ${task + 1} is older now. `.repeat(10);
    transcript.push({
      id: `msg_${task}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: answer, annotations: [] }],
    });
    messages.push(
      { id: `ask-${task}`, role: "user", text: ask },
      {
        id: `answer-${task}`,
        role: "assistant",
        text: answer,
        taskId: `ask-${task}`,
        spend: { amount: 0.1, priceKnown: true, incomplete: false },
      },
    );
  }
  return chats;
}

export function createLargeProject({
  rooms,
  sheets,
  side,
  tasks,
  edits,
}: ProjectSize): CachedGameData {
  const random = seededRandom(rooms);
  let documents: Record<string, ProjectContent> = { "logic:0": "return;\n", notes: "Plan\n" };
  for (let room = 1; room <= rooms; room++) {
    documents[`logic:${room}`] = roomLogic(room, "Welcome.");
    documents[`picture:${room}`] = Uint8Array.of(0xf0, room % 16, 0xf6, 10, 10, 60, 60, 0xff);
  }
  documents["world"] = JSON.stringify({
    rooms: Object.fromEntries(
      Array.from({ length: rooms }, (_, n) => [
        n + 1,
        { title: `Room ${n + 1}`, description: "", exits: {} },
      ]),
    ),
    facts: {},
    quests: {},
  });
  const history = new ProjectHistory(sha256Hex);
  const record = (label: string, time: number, author: "creator" | "agent") =>
    history.record(documents, { label, origin: "logic", author, time });
  record("Start", 0, "creator");
  const edit = (n: number) => {
    const room = (n % rooms) + 1;
    documents = { ...documents, [`logic:${room}`]: roomLogic(room, `Edit ${n} says hello.`) };
    record(`Edit ${n}`, 1000 + n, n % 3 ? "creator" : "agent");
  };
  // Every entry compares each image it holds, so most entries come before the sheets.
  const last = Math.max(0, edits - 10);
  for (let n = 0; n < last; n++) edit(n);
  for (let n = 0; n < sheets; n++) {
    const { rgba, encoded } = sheet(side, random);
    const changes = traceImageChanges(documents, `picture:${(n % rooms) + 1}`, {
      title: `Sheet ${n + 1}`,
      mime: "image/png",
      width: side,
      height: side,
      encoded,
      rgba,
    });
    documents = {
      ...documents,
      ...Object.fromEntries(changes.map(({ key, content }) => [key, content!])),
    };
    record(`Trace sheet ${n + 1}`, 1000 + last, "creator");
  }
  for (let n = last; n < edits; n++) edit(n);
  const compiled = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    documents,
    profileId: "2.936",
  });
  // Small enough that a download keeps its bytes. Larger pictures are packed again.
  const look = `data:image/png;base64,${Buffer.from(sheet(48, random).encoded).toString("base64")}`;
  const chats = conversation(tasks, look);
  return {
    projectId: testProjectId("large"),
    title: "The old keep",
    authoredAt: "2026-01-01",
    files: { ...Object.fromEntries(compiled.files()), "WORDS.TOK": new Uint8Array(52) },
    words: [],
    workspace: writeProjectWorkspace(documents),
    projectHistory: writeProjectHistory(history.capture(), sha256Hex),
    chats: { format: "monotio.agi.chats", version: 1, active: chats[0]?.id ?? null, chats },
  };
}
