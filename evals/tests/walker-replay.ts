import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { decodePng } from "../../scripts/png.ts";
import { createAgentSessionState, type AgentSessionState } from "../../src/agent/agentState.ts";
import { FRAME_HEIGHT, FRAME_WIDTH, SHEET_GAP } from "../../src/agent/frames.ts";
import {
  AUTHORING_TOOL_NAMES,
  executeAgentTool,
  executeAgentToolAsync,
} from "../../src/agent/tools.ts";
import { createStarterProject } from "../../src/authoring/starterProject.ts";
import { openContainer } from "../../src/container/container.ts";
import { EGA_TABLE } from "../../src/runtime/colourTables.ts";
import { parseView } from "../../src/view/view.ts";

interface WalkerCase {
  poses: string[][];
  tinyPoses: string[][];
  badRoom: string[];
}

interface Checkpoint {
  row: number;
  col: number;
  stepIndex: number;
  tick: number;
  room: number;
  objects: { num: number; x: number; y: number; height: number; loop: number }[];
}

const BODY_COLORS = ["7", "2", "1"];

interface WalkerAppearance {
  width: number;
  torsoFromFeet: number;
  torso: string[];
  heads: string[];
  feet: string[];
}

function runTool(state: AgentSessionState, name: string, args: Record<string, unknown>) {
  const result = executeAgentTool(state, name, args);
  assert.equal(result.success, true, `${name}: ${result.error ?? ""}`);
  return result;
}

function walkerRoom() {
  const starter = createStarterProject("starter");
  const state = createAgentSessionState(openContainer(starter.files()), starter.profileId);
  Object.assign(state.authoring.bindings, starter.bindings);
  runTool(state, "write_picture", {
    room: 1,
    source: "vis 0\nfill 0,0\npri 0\nline 112,75 112,167\nend",
  });
  return { state, starter };
}

function writeWalker(state: AgentSessionState, poses: string[][]) {
  const lines = ["view"];
  for (const [row, color] of BODY_COLORS.entries()) {
    const names = poses.map((pose, cel) => {
      const name = `pose_${row}_${cel}`;
      lines.push(
        `cel ${name} ${pose[0]!.length} ${pose.length} 0`,
        ...pose.map((pixels) => pixels.replaceAll("7", color)),
        "endcel",
      );
      return name;
    });
    lines.push(`loop ${row === 0 ? 0 : row + 1} ${names.join(" ")}`);
    if (row === 0) lines.push("loop 1 mirror 0");
  }
  lines.push("endview");
  runTool(state, "write_view", { num: 0, source: lines.join("\n") });
}

function compiledWidths(state: AgentSessionState) {
  const payload = state.container.getResource("view", 0);
  assert.ok(payload, "the tool committed a native VIEW");
  return parseView(payload, state.profile).loops.map(({ cels }) => cels.map((cel) => cel.width));
}

function play(state: AgentSessionState, steps: Record<string, unknown>[], endRoom = 1) {
  const result = runTool(state, "playtest_room", { room: 1, steps, expect: { room: endRoom } });
  const checkpoints = result.details?.["checkpoints"] as Checkpoint[];
  assert.deepEqual(
    checkpoints.map(({ stepIndex, tick }) => [stepIndex, tick]),
    steps.flatMap((step, index) =>
      ((step["captureTicks"] ?? []) as number[]).map((tick) => [index, tick]),
    ),
    "the contact sheet has a frame for every requested tick in order",
  );
  const sheet = result.images?.[1];
  assert.ok(sheet, "the playtest returned rendered checkpoint pixels");
  const image = decodePng(sheet.png);
  return checkpoints.map(({ row, col, room, objects }) => {
    const ego = objects.find(({ num }) => num === 0);
    assert.ok(ego, "ego is visible");
    const readRow = (dy: number, width: number) => {
      // The starter displays the picture below its one-row status line.
      const y = row * (FRAME_HEIGHT + SHEET_GAP) + 8 + ego.y + dy;
      const x = col * (FRAME_WIDTH + SHEET_GAP) + 2 * ego.x;
      return Array.from({ length: width }, (_, logicalX) => {
        const offset = (y * image.width + x + 2 * logicalX) * 4;
        const [r, g, b, , r2, g2, b2] = image.rgba.subarray(offset, offset + 8);
        assert.deepEqual([r, g, b], [r2, g2, b2], "logical pixels are twice as wide on screen");
        const color = EGA_TABLE.findIndex(
          ([red, green, blue]) => r === red && g === green && b === blue,
        );
        assert.ok(color >= 0, "the composed frame uses AGI colors");
        return color === 0 ? "." : color.toString(16).toUpperCase();
      }).join("");
    };
    return { ...ego, room, readRow };
  });
}

async function generateWalker(state: AgentSessionState, poses: string[][]) {
  // The fake provider expands the same synthetic poses into square-pixel
  // artwork with empty gutters. The tool owns sampling, alignment and mirroring.
  const width = 1536;
  const height = 1024;
  const scale = 16;
  const rgba = new Uint8Array(width * height * 4);
  for (const [row, color] of BODY_COLORS.entries()) {
    for (const [cel, pose] of poses.entries()) {
      const top = 64 + Math.floor((height * row) / BODY_COLORS.length);
      const left = (width * cel) / poses.length + 64;
      for (const [y, pixels] of pose.entries()) {
        [...pixels.replaceAll("7", color)].forEach((symbol, x) => {
          if (symbol === ".") return;
          const pixel = [...EGA_TABLE[Number.parseInt(symbol, 16)]!, 255];
          for (let dy = 0; dy < scale; dy++) {
            const start = ((top + scale * y + dy) * width + left + scale * x) * 4;
            for (let dx = 0; dx < scale; dx++) rgba.set(pixel, start + dx * 4);
          }
        });
      }
    }
  }
  let requests = 0;
  const result = await executeAgentToolAsync(
    state,
    "generate_view_art",
    {
      num: 0,
      prompt: "A small courier walking",
      cels: 4,
      height: 8,
      layout: "four_direction",
      replace: true,
      mirrorOppositeLoop: false,
      transparent: true,
    },
    {
      allowedTools: AUTHORING_TOOL_NAMES,
      imageGenerator: {
        provider: "openai",
        model: "synthetic",
        supportsTransparency: true,
        async generate({ size }) {
          requests++;
          assert.equal(size, "1536x1024");
          return {
            ok: true,
            image: { width, height, rgba, encodedBytes: new Uint8Array(), mime: "image/png" },
          };
        },
      },
    },
  );
  assert.equal(result.success, true, result.error);
  assert.equal(requests, 1, "all directions came from one sheet");
}

function connectRooms(state: AgentSessionState, firstRoom: string) {
  runTool(state, "write_logic", {
    room: 1,
    source: `${firstRoom}\nif (equaln(ego_edge, 4)) { new.room(2); }`,
  });
  runTool(state, "write_picture", {
    room: 2,
    source: "vis 0\nfill 0,0\npri 0\nline 128,75 128,167\nend",
  });
  runTool(state, "write_room", {
    room: 2,
    picture: 2,
    egoView: 0,
    title: "Passage",
    description: "A quiet passage.",
    expectedRevision: "absent",
    spawn: { x: 80, y: 120, horizon: 74 },
    exits: [],
    interactions: [],
  });
  const passage = state.sources.logics.get(2);
  assert.ok(passage);
  runTool(state, "write_logic", {
    room: 2,
    source: `${passage}
      if (said("look")) {
        set(room_ego_scripted); program.control(); stop.cycling(o0); set.cel(o0, 2);
      }
      if (said("listen")) { reset(room_ego_scripted); player.control(); }
    `,
  });
}

const enterPassage = { action: "move", direction: "left", until: { room: 2 } };

function assertGait(
  state: AgentSessionState,
  { width, torso, torsoFromFeet, heads, feet }: WalkerAppearance,
) {
  const frames = play(state, [
    { action: "wait", ticks: 4, captureTicks: [4] },
    { action: "move", direction: "right", ticks: 9, captureTicks: [1, 2, 3, 4, 6, 9] },
    { action: "move", direction: 0, ticks: 5, captureTicks: [1, 5] },
  ]);
  const poses = [0, 0, 0, 1, 1, 2, 3, 0, 0];
  assert.deepEqual(
    frames.map(({ x }) => x),
    [80, 81, 82, 83, 84, 86, 89, 89, 89],
  );
  assert.deepEqual(
    frames.map(({ height, readRow }) => readRow(1 - height, width)),
    poses.map((pose) => heads[pose]),
    "walking advances every three ticks and stopping immediately shows the neutral pose",
  );
  assert.deepEqual(
    frames.map(({ readRow }) => readRow(torsoFromFeet, width)),
    [torso[2], ...Array(8).fill(torso[0])],
    "the torso stays anchored at the same offset from ego's left edge",
  );
  assert.deepEqual(
    frames.slice(1).map(({ readRow }) => readRow(0, width)),
    poses.slice(1).map((pose) => feet[pose]),
    "each pair of feet lands on ego's baseline while the stride changes",
  );
}

function assertRooms(
  state: AgentSessionState,
  { width, torso, torsoFromFeet, heads }: WalkerAppearance,
) {
  const frames = play(
    state,
    [
      { action: "move", direction: "right", ticks: 40, captureTicks: [35, 40] },
      { action: "move", direction: "left", ticks: 3, captureTicks: [3] },
      enterPassage,
      { action: "wait", ticks: 4, captureTicks: [4] },
      { action: "move", direction: "right", ticks: 55, captureTicks: [4, 7, 10, 50, 55] },
    ],
    2,
  );
  const wall1 = 112 - width;
  const wall2 = 128 - width;
  assert.deepEqual(
    frames.map(({ room, x, y, loop }) => [room, x, y, loop]),
    [
      [1, wall1, 140, 0],
      [1, wall1, 140, 0],
      [1, wall1 - 3, 140, 1],
      [2, 80, 120, 1],
      [2, 84, 120, 0],
      [2, 87, 120, 0],
      [2, 90, 120, 0],
      [2, wall2, 120, 0],
      [2, wall2, 120, 0],
    ],
    "ego stops one full cel short of both walls and can leave the first room",
  );
  assert.deepEqual(
    frames.map(({ height, readRow }) => readRow(1 - height, width)),
    [0, 0, 1, 0, 1, 2, 3, 0, 0].map((pose) => heads[pose]),
    "a held direction against either wall stays neutral and the next walk resumes the stride",
  );
  const mirrored = frames[2]!;
  assert.equal(
    mirrored.readRow(torsoFromFeet, width),
    torso[1],
    "the left-facing pose visibly mirrors the right-facing art",
  );
}

function assertTakeover(
  state: AgentSessionState,
  { width, torso, torsoFromFeet, heads }: WalkerAppearance,
) {
  const frames = play(
    state,
    [
      enterPassage,
      { action: "command", command: "look", captureTicks: [1] },
      { action: "wait", ticks: 5, captureTicks: [5] },
      { action: "command", command: "listen" },
      { action: "wait", ticks: 3, captureTicks: [3] },
      { action: "move", direction: "up", ticks: 5, captureTicks: [5] },
      { action: "move", direction: 0, ticks: 5, captureTicks: [5] },
      { action: "move", direction: "down", ticks: 5, captureTicks: [5] },
    ],
    2,
  );
  assert.deepEqual(
    frames.map(({ x, y, loop }) => [x, y, loop]),
    [
      [80, 120, 1],
      [80, 120, 1],
      [80, 120, 1],
      [80, 115, 3],
      [80, 115, 3],
      [80, 120, 2],
    ],
  );
  assert.deepEqual(
    frames.map(({ height, readRow }) => readRow(1 - height, width)),
    [2, 2, 0, 1, 0, 1].map((pose) => heads[pose]),
    "a cutscene holds its pose until it releases control, then walking and neutral idle resume",
  );
  assert.deepEqual(
    frames.slice(3).map(({ readRow }) => readRow(torsoFromFeet, width)),
    [torso[3], torso[3], torso[2]],
    "up and down display distinct art from the sheet",
  );
}

export async function replayWalker(t: TestContext, fixture: WalkerCase) {
  await t.test("the stored failure renders a jumping torso and cycles every tick at idle", () => {
    const { state } = walkerRoom();
    writeWalker(state, fixture.poses);
    runTool(state, "write_logic", { room: 1, source: fixture.badRoom.join("\n") });
    assert.deepEqual(compiledWidths(state)[0], [14, 8, 15, 8]);
    const frames = play(state, [
      { action: "wait", ticks: 4, captureTicks: [1, 2, 3, 4] },
      { action: "move", direction: "right", ticks: 4, captureTicks: [1, 2, 3, 4] },
    ]);
    assert.deepEqual(
      frames.map(({ x }) => x),
      [80, 80, 80, 80, 81, 82, 83, 84],
    );
    assert.deepEqual(
      frames.map(({ readRow }) => readRow(-7, 15).match(/[CEBD]/)?.[0]),
      [..."BDCEBDCE"],
      "the default cadence advances on every tick even with no displacement",
    );
    assert.deepEqual(
      frames.slice(4).map(({ readRow }) => readRow(-4, 15).indexOf("4")),
      [6, 2, 5, 2],
      "tight crops snap the torso sideways relative to ego's left anchor",
    );
  });
  for (const generated of [true, false]) {
    await t.test(
      generated ? "generated four-direction walker" : "tiny hand-authored walker",
      async () => {
        const { state, starter } = walkerRoom();
        if (generated) await generateWalker(state, fixture.poses);
        else writeWalker(state, fixture.tinyPoses);
        const appearance: WalkerAppearance = generated
          ? {
              width: 8,
              torsoFromFeet: -4,
              torso: ["...47...", "...74...", "...42...", "...41..."],
              heads: ["...CC...", "...EE...", "...BB...", "...DD..."],
              feet: ["...77...", "..7..7..", ".7....7.", "...77..."],
            }
          : {
              width: 3,
              torsoFromFeet: -2,
              torso: ["47.", ".74", "42.", "41."],
              heads: [".C.", ".E.", ".B.", ".D."],
              feet: [".7.", ".77", "77.", "777"],
            };
        const { width } = appearance;
        assert.deepEqual(
          compiledWidths(state),
          Array.from({ length: 4 }, () => Array(4).fill(width)),
        );
        connectRooms(state, starter.sources.logics.get(1)!);
        assertGait(state, appearance);
        assertRooms(state, appearance);
        assertTakeover(state, appearance);
      },
    );
  }
}
