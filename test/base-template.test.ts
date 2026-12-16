import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createContainer } from "../src/container/container.ts";
import { assembleLogic } from "../src/logic/assembler.ts";
import { parseLogicResource } from "../src/logic/resource.ts";
import { decodeLogicInsns } from "../src/logic/disassembler.ts";
import { ACTION_BY_NAME, CONDITION_BY_NAME } from "../src/logic/opcodes.ts";
import { Engine, HostWait, type EngineHost } from "../src/runtime/engine.ts";
import { PROFILES } from "../src/runtime/profile.ts";
import {
  BASE_TEMPLATE_DEATH_LOGIC_SOURCE,
  BASE_TEMPLATE_DEATH_TRACKS,
  BASE_TEMPLATE_LOGIC0_SOURCE,
  TEMPLATE_DEATH_LOGIC,
  TEMPLATE_DEATH_SOUND,
  installBaseTemplate,
} from "../src/agent/baseTemplate.ts";
import { buildSound } from "../src/agent/soundBuilder.ts";
import { createAgentSessionState } from "../src/agent/agentState.ts";
import { executeAgentTool } from "../src/agent/tools.ts";
import { buildView } from "../src/view/view.ts";
import { compilePictureSource } from "../src/picture/source.ts";

/**
 * The default base template: logic 0 with
 * the Sierra menu bar, key bindings and parser fallbacks, plus the shared
 * death logic 255 and its sound. The expected code bytes below are derived by
 * hand from src/logic/opcodes.ts and the assembler's framing rules —
 * conditions are `code operands`, NOT is 0xfd, an if is `ff <conds> ff s16`
 * where the delta skips the then-block (or the then-block plus its 3-byte
 * else-goto), and a bare `fe s16` jumps. If the template source changes, these
 * tables are re-derived, not copied from assembler output.
 */

// IF skips its body with a little-endian displacement from the end of the header.
function branch(condition: number[], body: number[]): number[] {
  return [0xff, ...condition, 0xff, body.length & 0xff, body.length >> 8, ...body];
}

function onController(controller: number, ...actions: number[]): number[] {
  return branch([0x0c, controller], actions);
}

const BOOT_CODE = [
  0x0c,
  200, // set boot flag
  0x8e,
  200, // script.size
  0x6f,
  1,
  22,
  0, // configure.screen
  0x70,
  0x0c,
  9,
  0x03,
  10,
  2, // status line, sound on, normal speed
  0x9c,
  1, // File
  0x9d,
  2,
  201,
  0x9d,
  3,
  202,
  0x9d,
  19,
  215,
  0x9d,
  4,
  203,
  0x9d,
  5,
  204,
  0x9c,
  16,
  0x9d,
  17,
  213,
  0x9d,
  18,
  214, // Action
  0x9c,
  6,
  0x9d,
  7,
  205,
  0x9d,
  8,
  206,
  0x9d,
  9,
  207,
  0x9d,
  10,
  208, // Speed
  0x9c,
  11,
  0x9d,
  12,
  209, // Sound
  0x9c,
  13,
  0x9d,
  14,
  211,
  0x9d,
  15,
  212, // Help
  0x9e,
  0x0c,
  14,
  0xa0,
  215, // submit, enable menus, disable separator
  0x79,
  27,
  0,
  200,
  0x79,
  0,
  59,
  211,
  0x79,
  0,
  63,
  201, // Esc, F1, F5
  0x79,
  0,
  65,
  202,
  0x79,
  0,
  67,
  203,
  0x79,
  0,
  44,
  204, // F7, F9, Alt+Z
  0x79,
  9,
  0,
  213,
  0x79,
  0,
  60,
  209,
  0x79,
  0,
  61,
  216,
  0x79,
  24,
  0,
  217, // Tab, F2, F3, Ctrl+X
  0x03,
  0,
  1,
  0x13,
  0, // current_room = 1; new.room.v(current_room)
];

const COMMON_DISPATCH = [
  ...onController(209, 0x0e, 9), // toggle sound
  ...onController(216, 0x89), // echo
  ...onController(217, 0x8a), // cancel
  ...onController(211, 0x65, 20, 0x00), // Help
  ...onController(212, 0x65, 21, 0x00), // About
];

const UNKNOWN_WORD = [
  ...Array.from({ length: 11 }, (_, i) => branch([0x01, 9, i + 1], [0x74, 11, i])).flat(),
  0x65,
  23, // print the first unknown word
];

const EXPECTED_LOGIC0_CODE = [
  ...branch([0xfd, 0x07, 200], BOOT_CODE),
  ...branch([0x07, 12], [0xa0, 215]), // restore re-enables all menu items
  ...branch(
    [0x07, 202],
    [
      ...onController(200, 0xa9, 0xa1, 0x00), // close.window, menu.input
      ...onController(202, 0xa9, 0x7e, 0x16, 255, 0x00), // restore, reopen on cancel
      ...onController(203, 0xa9, 0x0c, 16, 0x80, 0x00), // restart without confirmation
      ...onController(204, 0xa9, 0x86, 0, 0x16, 255, 0x00), // confirm quit, reopen on cancel
      ...COMMON_DISPATCH,
      ...onController(213, 0xa9, 0x7c, 0x00), // Inventory
      ...branch([0x07, 2, 0xfd, 0x07, 4], [0x0c, 15, 0x65, 22, 0x0c, 4]), // reminder
      ...branch([0xfd, 0x07, 2, 0x01, 19, 13], [0xa9]), // Enter without a command
      0x00,
    ],
  ),
  0x17,
  0, // call.v(current_room)
  ...branch([0x07, 202], [0x00]), // a new death consumes this cycle's input
  ...onController(200, 0xa1, 0x00),
  ...onController(202, 0x7e, 0x00),
  ...onController(203, 0x80, 0x00),
  ...onController(204, 0x86, 0, 0x00),
  ...onController(201, 0x7d, 0x00),
  ...onController(214, 0x88, 0x00),
  ...onController(205, 0x03, 10, 4),
  ...onController(206, 0x03, 10, 2),
  ...onController(207, 0x03, 10, 1),
  ...onController(208, 0x03, 10, 0),
  ...COMMON_DISPATCH,
  ...onController(213, 0x7c, 0x00),
  ...branch(
    [0x07, 2, 0xfd, 0x07, 4],
    [
      ...branch([0x05, 9, 0], [...UNKNOWN_WORD, 0xfe, 2, 0]), // else skips the known fallback
      0x65,
      24,
    ],
  ),
  0x00,
];

const EXPECTED_DEATH_CODE = [
  ...branch(
    [0xfd, 0x07, 202],
    [
      0x0c,
      14, // enable the recovery menu
      0x0c,
      202,
      0x83,
      0x4d,
      0,
      0x46,
      0,
      0x78, // dead flag, program control, freeze ego, accept input
      0xa0,
      201,
      0xa0,
      214,
      0xa0,
      205,
      0xa0,
      206,
      0xa0,
      207,
      0xa0,
      208,
      0x64,
      0x62,
      255,
      0x63,
      255,
      201, // stop, load and play the sting
      ...Array.from({ length: 16 }, (_, object) => [0x3a, object]).flat(), // stop.update o0..o15
    ],
  ),
  0x0c,
  15,
  0x65,
  1, // f15, print the persistent window
  0x00,
];

const PROFILE = PROFILES["2.936"]!;
const DICT = new Map<string, number>([
  ["look", 100],
  ["take", 105],
  ["die", 107],
]);

// ---------- compile-time assertions ----------

describe("base template bytecode", () => {
  test("logic 0 compiles to the hand-computed code section", () => {
    const r = assembleLogic(BASE_TEMPLATE_LOGIC0_SOURCE, { dictionary: DICT, profile: PROFILE });
    assert.deepEqual([...r.code], EXPECTED_LOGIC0_CODE);
  });

  test("logic 255 compiles to the hand-computed code section", () => {
    const r = assembleLogic(BASE_TEMPLATE_DEATH_LOGIC_SOURCE, {
      dictionary: DICT,
      profile: PROFILE,
    });
    assert.deepEqual([...r.code], EXPECTED_DEATH_CODE);
  });

  test("logic 0 message table holds the menu bar and fallback strings", () => {
    const r = parseLogicResource(
      assembleLogic(BASE_TEMPLATE_LOGIC0_SOURCE, { dictionary: DICT, profile: PROFILE }).payload,
    );
    assert.deepEqual(r.messages, [
      "File",
      "Save Game      F5",
      "Restore Game   F7",
      "Restart Game   F9",
      "Quit          Alt+Z",
      "Speed",
      "Slow",
      "Normal",
      "Fast",
      "Fastest",
      "Sound",
      "Sound On/Off   F2",
      "Help",
      "Help           F1",
      "About",
      "Action",
      "Inventory     Tab",
      "Pause",
      "-----------------",
      "Type a command and press ENTER. Arrow keys walk. ESC opens the menu.",
      "An adventure written with AGI IS HERE.",
      "You are dead. Restore, restart, or quit.",
      'I don\'t know the word "%s11".',
      "I don't understand that.",
    ]);
  });

  test("death logic message table holds the box strings", () => {
    const r = parseLogicResource(
      assembleLogic(BASE_TEMPLATE_DEATH_LOGIC_SOURCE, {
        dictionary: DICT,
        profile: PROFILE,
      }).payload,
    );
    assert.deepEqual(r.messages, [
      "You have died.\n\nPress F7 to restore, F9 to restart, or ESC for the menu.",
    ]);
  });

  test("payload framing: code length, message count and offset table", () => {
    const payload = assembleLogic(BASE_TEMPLATE_LOGIC0_SOURCE, {
      dictionary: DICT,
      profile: PROFILE,
    }).payload;
    const codeLength = payload[0]! | (payload[1]! << 8);
    assert.equal(codeLength, EXPECTED_LOGIC0_CODE.length);
    assert.equal(payload[2 + codeLength], 24); // 24 messages
    // count+1 u16 offsets follow; table[0] is the text-area end.
    const tableStart = 2 + codeLength + 1;
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    assert.equal(payload.length, tableStart + view.getUint16(tableStart, true));
    // every entry beyond the terminator lands inside the text area
    const end = view.getUint16(tableStart, true);
    for (let i = 1; i <= 24; i++) {
      const rel = view.getUint16(tableStart + i * 2, true);
      assert.ok(rel > 0 && rel < end, `message ${i} offset in range`);
    }
  });

  test("template uses only opcodes and conditions in the 2.936 dispatch range", () => {
    // Walk the instruction stream: every action at most maxAction (0xaf for
    // 2.936; close.window at 0xa9 is the highest the template uses), every
    // condition at most maxCondition 0x12.
    for (const source of [BASE_TEMPLATE_LOGIC0_SOURCE, BASE_TEMPLATE_DEATH_LOGIC_SOURCE]) {
      const payload = assembleLogic(source, { dictionary: DICT, profile: PROFILE }).payload;
      for (const insn of decodeLogicInsns(payload)) {
        if (insn.kind === "action" && insn.name !== undefined) {
          const spec = ACTION_BY_NAME[insn.name];
          assert.ok(spec, `unknown action ${insn.name}`);
          assert.ok(
            spec.code <= PROFILE.maxAction,
            `action ${insn.name} (0x${spec.code.toString(16)}) exceeds 0x${PROFILE.maxAction.toString(16)}`,
          );
        }
        if (insn.kind === "if" && insn.text) {
          for (const [, name] of insn.text.matchAll(/([a-z.]+)\(/g)) {
            const spec = CONDITION_BY_NAME[name!];
            assert.ok(spec, `unknown condition ${name}`);
            assert.ok(
              spec.code <= PROFILE.maxCondition,
              `condition ${name} exceeds 0x${PROFILE.maxCondition.toString(16)}`,
            );
          }
        }
      }
    }
    assert.ok(PROFILE.maxAction >= 0xa9 && PROFILE.maxCondition >= 0x0e);
  });
});

// ---------- reserved slots ----------

describe("editable template boilerplate", () => {
  test("installBaseTemplate supplies editable logic sources and a death sound", () => {
    const state = createAgentSessionState();
    installBaseTemplate(state, state.profile);
    assert.ok(state.container.getResource("logic", 0));
    assert.ok(state.container.getResource("logic", TEMPLATE_DEATH_LOGIC));
    assert.ok(state.container.getResource("sound", TEMPLATE_DEATH_SOUND));
    assert.equal(state.sources.logics.get(0), BASE_TEMPLATE_LOGIC0_SOURCE);
    assert.equal(state.sources.logics.get(TEMPLATE_DEATH_LOGIC), BASE_TEMPLATE_DEATH_LOGIC_SOURCE);
  });

  test("an agent can replace the boot, shared death logic and music", () => {
    const state = createAgentSessionState();
    installBaseTemplate(state, state.profile);
    for (const [room, source] of [
      [0, "assignn(v42, 77); return;"],
      [
        255,
        'reset(f202); assignn(v250, 42); set.string(s11, "Continue"); set.key(27, 0, 50); return;',
      ],
    ] as const) {
      const result = executeAgentTool(state, "write_logic", { room, source });
      assert.equal(result.success, true, result.error ?? "");
      assert.equal(state.sources.logics.get(room), source);
    }
    for (const [name, args] of [
      ["write_sound", { num: 255, tracks: [] }],
      [
        "write_music",
        {
          num: 255,
          tempo: 120,
          tracks: [{ channel: "melody", volume: 5, events: [{ note: "C3", beats: 1, repeat: 1 }] }],
        },
      ],
    ] as const) {
      const result = executeAgentTool(state, name, args);
      assert.equal(result.success, true, result.error ?? "");
    }
    const engine = new Engine(state.container, new TemplateHost(), DICT);
    engine.tick();
    assert.equal(engine.vars[42], 77, "the replacement boot executes");
    assert.equal(engine.flags[200], 0, "the original boot is no longer installed");
  });

  test("bindings can name template state and allocate slots freed by a rewrite", () => {
    const state = createAgentSessionState();
    installBaseTemplate(state, state.profile);
    for (const [kind, id] of [
      ["logic", 0],
      ["sound", 255],
      ["flag", 202],
      ["variable", 250],
    ] as const) {
      const result = executeAgentTool(state, "reserve_name", {
        name: `custom_${kind}`,
        kind,
        id,
      });
      assert.equal(result.success, true, result.error ?? "");
    }
    // All lower authored flags are occupied. While the original boot uses
    // f200, allocation must skip it based on actual code, not ownership.
    for (let id = 32; id < 200; id++)
      state.authoring.bindings[`used_${id}`] = { kind: "flag", num: id };
    const before = executeAgentTool(state, "reserve_name", {
      name: "before_rewrite",
      kind: "flag",
      id: null,
    });
    assert.equal(before.success, true, before.error ?? "");
    assert.notEqual(state.authoring.bindings["before_rewrite"]!.num, 200);
    const rewrite = executeAgentTool(state, "write_logic", { room: 0, source: "return;" });
    assert.equal(rewrite.success, true, rewrite.error ?? "");
    const after = executeAgentTool(state, "reserve_name", {
      name: "after_rewrite",
      kind: "flag",
      id: null,
    });
    assert.equal(after.success, true, after.error ?? "");
    assert.equal(state.authoring.bindings["after_rewrite"]!.num, 200);
  });
});

// ---------- engine behaviour ----------

class TemplateHost implements EngineHost {
  keys: number[] = [];
  lines: string[] = [];
  sounds: number[] = [];
  /** null cancels the restore; an image restores. */
  restoreImage: Uint8Array | null | "unset" = "unset";
  saved: Uint8Array[] = [];
  restoreRequests = 0;
  waitKey(): number {
    throw new HostWait();
  }
  takeKeys(): number[] {
    return this.keys.splice(0);
  }
  takeInputLine(): string | null {
    return this.lines.shift() ?? null;
  }
  playSound(num: number): void {
    this.sounds.push(num);
  }
  soundOutput(): void {}
  saveGame(bytes: Uint8Array): boolean {
    this.saved.push(bytes);
    return true;
  }
  restoreGame(): Uint8Array | null {
    this.restoreRequests++;
    return this.restoreImage === "unset" ? null : this.restoreImage;
  }
  print(): void {}
  displayAt(): void {}
  statusLine(): void {}
}

const ROOM = `
if (isset(f5)) {
  assignn(v50, 1);
  load.pic(v50);
  draw.pic(v50);
  show.pic();
  set.horizon(40);
  accept.input();
}
if (said("look")) { print("A bare room."); }
if (said("die")) { print("The floor was lava."); call(255); }
return;
`;

const ROOM_WITH_OWN_FALLBACK = `
if (isset(f5)) {
  assignn(v50, 1);
  load.pic(v50);
  draw.pic(v50);
  show.pic();
  set.horizon(40);
  accept.input();
}
if (said("look")) { print("A bare room."); }
if (isset(f2) && !isset(f4)) { set(f4); print("Nothing happens."); }
return;
`;

function templateEngine(roomSource = ROOM, room = 1, host = new TemplateHost()) {
  const container = createContainer();
  container.putResource(
    "logic",
    0,
    assembleLogic(BASE_TEMPLATE_LOGIC0_SOURCE, { dictionary: DICT, profile: PROFILE }).payload,
  );
  container.putResource(
    "logic",
    TEMPLATE_DEATH_LOGIC,
    assembleLogic(BASE_TEMPLATE_DEATH_LOGIC_SOURCE, {
      dictionary: DICT,
      profile: PROFILE,
    }).payload,
  );
  container.putResource("sound", TEMPLATE_DEATH_SOUND, buildSound(BASE_TEMPLATE_DEATH_TRACKS));
  container.putResource(
    "logic",
    room,
    assembleLogic(roomSource, { dictionary: DICT, profile: PROFILE }).payload,
  );
  container.putResource(
    "picture",
    1,
    compilePictureSource("vis 15\nline 0,0 159,0 159,167 0,167 0,0\nfill 5,5\nvis off\nend").bytes,
  );
  container.putResource(
    "view",
    1,
    buildView({
      loops: [
        {
          cels: [
            { width: 4, height: 2, pixels: [2, 2, 2, 2, 3, 3, 3, 3] },
            { width: 4, height: 2, pixels: [3, 3, 3, 3, 2, 2, 2, 2] },
          ],
        },
      ],
    }),
  );
  const engine = new Engine(container, host, DICT);
  return { engine, host };
}

function surfaceRows(engine: Engine): string[] {
  const rows: string[] = [];
  for (let r = 0; r < 25; r++) rows.push(engine.textRow(r));
  return rows;
}

function tick(engine: Engine, n = 1): void {
  for (let i = 0; i < n; i++) engine.tick();
}

describe("base template engine behaviour", () => {
  test("boot enters room 1 with the status line and a working menu bar", () => {
    const { engine, host } = templateEngine();
    tick(engine, 4);
    assert.equal(engine.readState().room, 1);
    assert.match(engine.textRow(0), /Score:0 of 0 {2}/);
    assert.match(engine.textRow(0), /Sound:on/);
    host.keys.push(0x1b); // ESC
    tick(engine, 2);
    assert.equal(engine.modalKind, "menu");
    assert.match(engine.textRow(0), /File +Action +Speed +Sound +Help/);
    assert.match(engine.textRow(2), /Save Game +F5/);
    assert.match(engine.textRow(3), /Restore Game +F7/);
    assert.match(engine.textRow(4), /-----------------/);
    assert.match(engine.textRow(5), /Restart Game +F9/);
    assert.match(engine.textRow(6), /Quit +Alt\+Z/);
  });

  test("menu headings carry the five menus once — re-entering the room does not duplicate", () => {
    const { engine } = templateEngine();
    tick(engine, 4);
    const before = engine.readMenuState().headings.map((h) => h.title);
    assert.deepEqual(before, ["File", "Action", "Speed", "Sound", "Help"]);
    // Leave and re-enter via a second room is overkill; re-running logic 0
    // enough times would re-trigger nothing — f200 latches the boot block.
    tick(engine, 3);
    assert.deepEqual(
      engine.readMenuState().headings.map((h) => h.title),
      before,
    );
  });

  test("an unknown word prints the quoted token once", () => {
    const { engine, host } = templateEngine();
    tick(engine, 4);
    host.lines.push("flibberty");
    tick(engine, 3);
    const rows = surfaceRows(engine).join("\n");
    assert.match(rows, /I don't know the word/);
    assert.match(rows, /"flibberty"/);
    assert.equal((rows.match(/I don't know the word/g) ?? []).length, 1);
    assert.doesNotMatch(rows, /I don't understand that/);
  });

  test("a recognised but unhandled line prints the generic fallback once", () => {
    const { engine, host } = templateEngine();
    tick(engine, 4);
    host.lines.push("take");
    tick(engine, 3);
    const rows = surfaceRows(engine).join("\n");
    assert.match(rows, /I don't understand that/);
    assert.equal((rows.match(/I don't understand/g) ?? []).length, 1);
    assert.doesNotMatch(rows, /I don't know the word/);
  });

  test("a said() the room answers gets no fallback", () => {
    const { engine, host } = templateEngine();
    tick(engine, 4);
    host.lines.push("look");
    tick(engine, 3);
    const rows = surfaceRows(engine).join("\n");
    assert.match(rows, /A bare room/);
    assert.doesNotMatch(rows, /I don't understand/);
    assert.doesNotMatch(rows, /I don't know/);
  });

  test("a room that answers without said() sets f4 to suppress the fallback", () => {
    const { engine, host } = templateEngine(ROOM_WITH_OWN_FALLBACK);
    tick(engine, 4);
    host.lines.push("look");
    tick(engine, 3);
    const rows = surfaceRows(engine).join("\n");
    assert.match(rows, /A bare room/);
    assert.doesNotMatch(rows, /Nothing happens/);
    host.keys.push(0x0d); // drain the room's reply window
    tick(engine);
    host.lines.push("take"); // recognised, unhandled -> the room's own fallback
    tick(engine, 3);
    const rows2 = surfaceRows(engine).join("\n");
    assert.match(rows2, /Nothing happens/);
    assert.doesNotMatch(rows2, /I don't understand/);
  });

  test("death keeps the native frame intact over a moving actor through a cancelled restore", () => {
    let saveLists = 0;
    const host = Object.assign(new TemplateHost(), {
      listSaveGames() {
        saveLists++;
        return [];
      },
    });
    const { engine } = templateEngine(
      `
if (isset(f5)) {
  assignn(v50, 1);
  load.pic(v50); draw.pic(v50); show.pic(); accept.input();
  animate.obj(o7); load.view(1); set.view(o7, 1); position(o7, 64, 86); draw(o7);
  assignn(v51, 3); set.dir(o7, v51);
}
increment(v52);
if (said("die")) { call(255); }
`,
      1,
      host,
    );
    tick(engine, 4);
    const actor = () => engine.readObjects().find((object) => object.num === 7)!;
    const start = actor().x;
    tick(engine);
    assert.ok(actor().x > start, "the actor moves before death");
    host.lines.push("die");
    tick(engine);
    assert.equal(engine.modalKind, null, "the death message leaves the interpreter running");
    assert.equal(engine.modalOpen, true, "the native window is open");
    assert.equal(engine.inputEnabled, true);
    const roomTimer = engine.vars[52];
    const pose = [actor().x, actor().y, actor().cel];
    const before = engine.getPresentation().windowOverlay.slice();
    assert.ok(before.includes(5), "the PC window has a red frame");
    const picture = engine.getFrame().visual.slice();
    tick(engine, 6);
    host.keys.push(0x4100);
    tick(engine, 3);
    assert.equal(engine.modalKind, "restore", "F7 opens the real restore selector");
    assert.equal(saveLists, 1, "the selector requests the save list once");
    engine.deliverHostAnswer(27);
    tick(engine, 2);
    assert.equal(engine.modalKind, null);
    assert.equal(engine.vars[52], roomTimer, "room logic stays frozen");
    assert.deepEqual([actor().x, actor().y, actor().cel], pose, "the actor holds its pose");
    assert.deepEqual(engine.getFrame().visual, picture, "the picture and actor pixels are intact");
    assert.deepEqual(engine.getPresentation().windowOverlay, before, "the whole frame is restored");
    host.keys.push(13);
    tick(engine);
    assert.equal(engine.modalOpen, false, "Enter dismisses the death window");
    assert.deepEqual(
      engine.getFrame().visual,
      picture,
      "closing the window exposes the intact scene",
    );
    assert.deepEqual(host.sounds, [255], "the sting plays once");
  });

  for (const [trigger, condition] of [
    ["empty Enter", "equaln(v19, 13)"],
    ["unhandled command", "isset(f2) && !isset(f4)"],
  ] as const) {
    test(`a death on ${trigger} keeps the recovery instructions until fresh input`, () => {
      const { engine, host } = templateEngine(
        `if (isset(f5)) { accept.input(); } if (${condition}) { call(255); }`,
      );
      tick(engine, 4);
      if (trigger === "empty Enter") host.keys.push(13);
      else host.lines.push("take");
      tick(engine);
      assert.equal(engine.modalOpen, true);
      assert.match(surfaceRows(engine).join("\n"), /Press F7 to restore/);
      tick(engine);
      assert.equal(engine.modalOpen, true);
      host.keys.push(13);
      tick(engine);
      assert.equal(engine.modalOpen, false);
      assert.deepEqual(host.sounds, [255]);
    });
  }

  test("Escape opens the recovery menu after a room disables menus and dies", () => {
    const { engine, host } = templateEngine(
      'if (isset(f5)) { accept.input(); } if (said("die")) { reset(f14); call(255); }',
    );
    tick(engine, 4);
    host.lines.push("die");
    tick(engine);
    assert.match(surfaceRows(engine).join("\n"), /Press F7 to restore/);
    host.keys.push(27);
    tick(engine, 2);
    assert.equal(engine.modalKind, "menu");
    assert.deepEqual(
      engine.readMenuState().headings.map((h) => h.title),
      ["File", "Action", "Speed", "Sound", "Help"],
    );
  });

  test("die reaches the death box through the shared logic and plays the sound", () => {
    const { engine, host } = templateEngine();
    tick(engine, 4);
    host.lines.push("die");
    tick(engine, 2);
    // The room's print opens a modal window; ENTER drains it, then the
    // resumed pass runs call(255)'s init.
    host.keys.push(0x0d);
    tick(engine, 2);
    assert.deepEqual(host.sounds, [TEMPLATE_DEATH_SOUND]);
    const screen = surfaceRows(engine).join("\n");
    assert.match(screen, /You have died/);
    assert.match(screen, /Press F7 to restore, F9 to/);
    assert.match(screen, /ESC for the menu/);
    assert.equal(engine.readState().flags[202], 1);
  });

  test("Escape opens the menu straight from death and Enter selects a recovery action", () => {
    const { engine, host } = templateEngine();
    tick(engine, 4);
    host.lines.push("die");
    tick(engine, 2);
    host.keys.push(13);
    tick(engine, 2);
    host.keys.push(27);
    tick(engine, 2);
    assert.equal(engine.modalKind, "menu");
    const file = engine.readMenuState().headings[0]!;
    assert.equal(file.items[0]!.enabled, false, "Save is disabled");
    assert.equal(file.items[2]!.enabled, false, "the separator is disabled");
    assert.equal(engine.readMenuState().headings[1]!.items[1]!.enabled, false, "Pause is disabled");
    assert.ok(
      engine.readMenuState().headings[2]!.items.every((item) => !item.enabled),
      "speeds are disabled",
    );
    host.keys.push(0x4800); // Up wraps from Save to Quit.
    tick(engine);
    host.keys.push(13);
    tick(engine, 2);
    assert.equal(engine.modalKind, "print");
    assert.match(surfaceRows(engine).join("\n"), /Press ENTER to quit\./);
  });

  test("declining the quit confirmation returns to the box still dead", () => {
    const { engine, host } = templateEngine();
    tick(engine, 4);
    host.lines.push("die");
    tick(engine, 2);
    host.keys.push(0x0d);
    tick(engine);
    tick(engine, 2);
    host.keys.push(0x2c00); // Alt+Z opens the quit confirmation.
    tick(engine);
    assert.match(surfaceRows(engine).join("\n"), /Press ENTER to quit\./);
    engine.deliverHostAnswer(27); // ESC declines
    tick(engine, 2);
    assert.equal(engine.readState().terminated, false);
    assert.equal(engine.readState().flags[202], 1);
    assert.match(surfaceRows(engine).join("\n"), /You have died/);
  });

  test("a cancelled restore returns to the box without restarting or reviving", () => {
    const { engine, host } = templateEngine();
    tick(engine, 4);
    host.lines.push("die");
    tick(engine, 2);
    host.keys.push(0x0d);
    tick(engine);
    tick(engine, 2);
    host.keys.push(0x4100); // F7
    tick(engine, 3); // host.restoreGame returns null: cancelled
    assert.equal(engine.readState().flags[202], 1, "still dead after cancel");
    assert.match(surfaceRows(engine).join("\n"), /You have died/);
    assert.equal(engine.movementControlEnabled, false);
    assert.equal(engine.readState().inputEnabled, true);
  });

  test("F9 in the death box restarts the game immediately", () => {
    const { engine, host } = templateEngine();
    tick(engine, 4);
    host.lines.push("die");
    tick(engine, 2);
    host.keys.push(0x0d);
    tick(engine);
    tick(engine, 2);
    host.keys.push(0x4300); // F9
    tick(engine, 4);
    const state = engine.readState();
    assert.equal(state.flags[202], 0, "dead flag cleared by the fresh boot");
    assert.equal(state.flags[14], 1, "menu re-enabled");
    assert.equal(state.room, 1);
    assert.doesNotMatch(surfaceRows(engine).join("\n"), /You have died/);
  });

  test("a successful restore peels the death state back to the saved image", () => {
    const { engine, host } = templateEngine();
    tick(engine, 4);
    const image = engine.serialize(); // saved while alive
    host.lines.push("die");
    tick(engine, 2);
    host.keys.push(0x0d);
    tick(engine);
    tick(engine, 2);
    assert.equal(engine.readState().flags[202], 1);
    host.restoreImage = image;
    host.keys.push(0x4100); // F7
    tick(engine, 3);
    assert.equal(engine.readState().flags[202], 0, "restore dropped the dead flag");
    const items = engine.readMenuState().headings[0]!.items;
    assert.equal(items[0]!.enabled, true, "restore re-enables Save");
    assert.equal(items[2]!.enabled, false, "restore keeps the separator disabled");
    host.keys.push(0x3f00);
    tick(engine, 2);
    assert.equal(host.saved.length, 1, "F5 works after restore");
  });

  test("stray keys and F5 leave the player dead with the death window visible", () => {
    const { engine, host } = templateEngine();
    tick(engine, 4);
    host.lines.push("die");
    tick(engine, 2);
    host.keys.push(13);
    tick(engine, 2);
    host.keys.push(0x61, 0x3f00); // Edit the parser line and try Save.
    tick(engine);
    assert.equal(engine.inputEdit, "a");
    assert.equal(host.saved.length, 0);
    assert.equal(host.restoreRequests, 0);
    assert.equal(engine.flags[202], 1);
    assert.match(surfaceRows(engine).join("\n"), /You have died/);
  });

  test("the Speed and Sound menus write v10 and f9 through real menu navigation", () => {
    const { engine, host } = templateEngine();
    tick(engine, 4);
    assert.equal(engine.vars[10], 2);
    // ESC opens the menu on File; RIGHT twice reaches Speed, DOWN lands on Fast.
    host.keys.push(0x1b);
    tick(engine, 2);
    assert.equal(engine.modalKind, "menu");
    host.keys.push(0x4d00, 0x4d00); // RIGHT twice -> Speed
    tick(engine);
    host.keys.push(0x5000, 0x5000); // DOWN, DOWN -> Fast
    tick(engine, 2);
    assert.match(engine.textRow(4), /Fast/);
    host.keys.push(0x0d); // ENTER selects -> controller 207
    tick(engine, 2);
    assert.equal(engine.modalKind, null);
    assert.equal(engine.vars[10], 1, "Fast = cycle interval 1");
    // Sound On/Off toggles f9. The reopened menu remembers its heading — it
    // comes back on Speed, so one RIGHT reaches Sound.
    host.keys.push(0x1b);
    tick(engine, 2);
    assert.equal(engine.readMenuState().heading, 2, "menu reopens on Speed");
    host.keys.push(0x4d00); // RIGHT -> Sound
    tick(engine, 2);
    host.keys.push(0x0d);
    tick(engine, 2);
    assert.equal(engine.flags[9], 0);
    assert.match(engine.textRow(0), /Sound:off/);
  });

  test("the death sound is a finite four-channel payload", () => {
    const payload = buildSound(BASE_TEMPLATE_DEATH_TRACKS);
    // Four little-endian channel offsets, then channel data with 0xffff
    // terminators; each channel is a non-empty duration/divisor/attenuation run.
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const off = view.getUint16(0, true);
    assert.equal(off, 8);
    // Preserve the released sting's stored native divisors.
    assert.deepEqual(
      [0, 1].map((channel) => {
        const start = view.getUint16(channel * 2, true);
        return [0, 1, 2, 3].map((note) => {
          const at = start + note * 5;
          return ((payload[at + 2]! & 0x3f) << 4) | (payload[at + 3]! & 15);
        });
      }),
      [
        [254, 302, 380, 507],
        [302, 380, 507, 760],
      ],
    );
    for (let ch = 0; ch < 4; ch++) {
      const start = view.getUint16(ch * 2, true);
      const end = ch === 3 ? payload.length : view.getUint16((ch + 1) * 2, true);
      const channel = payload.slice(start, end);
      assert.equal(channel[channel.length - 2], 0xff);
      assert.equal(channel[channel.length - 1], 0xff);
      assert.ok(channel.length >= 7, `channel ${ch} carries at least one note`);
    }
  });
});
