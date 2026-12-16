/**
 * Ready shared-code parts offered next to SHARED LOGIC: menus and
 * Save/Restore, game over and a score screen. Each part is one ordinary
 * readable LOGIC the creator calls from their own code; the header comment
 * says where. State the part needs is allocated by the caller and named here,
 * so the sources below interpolate the issued binding names.
 */

import { systemOperand } from "../logic/systemNames.ts";

export type BoilerplatePart = "menus" | "game-over" | "score";

export const BOILERPLATE_PART_LABEL: Record<BoilerplatePart, string> = {
  menus: "Menus and Save/Restore",
  "game-over": "game over",
  score: "score screen",
};

/** Binding name stems per part; the caller suffixes taken names. */
export const BOILERPLATE_PART_STEMS: Record<BoilerplatePart, readonly string[]> = {
  menus: ["menus_logic", "menus_ready"],
  "game-over": ["game_over_logic", "dead", "game_over_sound", "death_done"],
  score: ["score_logic"],
};

type Bindings = Parameters<typeof systemOperand>[2];

export const TEMPLATE_COMMAND_WORDS = [
  { word: "save", id: 108 },
  { word: "restore", id: 109 },
  { word: "restart", id: 110 },
  { word: "quit", id: 111 },
] as const;

export const MENU_CONTROLLERS = `#define C_MENU 200
#define C_SAVE 201
#define C_RESTORE 202
#define C_RESTART 203
#define C_QUIT 204
#define C_SLOW 205
#define C_NORMAL 206
#define C_FAST 207
#define C_FASTEST 208
#define C_SOUND 209
#define C_HELP 211
#define C_ABOUT 212
#define C_INVENTORY 213
#define C_PAUSE 214
#define C_FILE_SEPARATOR 215
#define C_ECHO 216
#define C_CANCEL 217
`;

export const MENU_MESSAGES = `#message 1 "File"
#message 2 "Save Game      F5"
#message 3 "Restore Game   F7"
#message 4 "Restart Game   F9"
#message 5 "Quit          Alt+Z"
#message 6 "Speed"
#message 7 "Slow"
#message 8 "Normal"
#message 9 "Fast"
#message 10 "Fastest"
#message 11 "Sound"
#message 12 "Sound On/Off   F2"
#message 13 "Help"
#message 14 "Help           F1"
#message 15 "About"
#message 16 "Action"
#message 17 "Inventory     Tab"
#message 18 "Pause"
#message 19 "-----------------"
`;

export function menuSetupSource(bindings: Bindings = {}): string {
  return `set.menu(m1);
  set.menu.item(m2, C_SAVE);
  set.menu.item(m3, C_RESTORE);
  set.menu.item(m19, C_FILE_SEPARATOR);
  set.menu.item(m4, C_RESTART);
  set.menu.item(m5, C_QUIT);
  set.menu(m16);
  set.menu.item(m17, C_INVENTORY);
  set.menu.item(m18, C_PAUSE);
  set.menu(m6);
  set.menu.item(m7, C_SLOW);
  set.menu.item(m8, C_NORMAL);
  set.menu.item(m9, C_FAST);
  set.menu.item(m10, C_FASTEST);
  set.menu(m11);
  set.menu.item(m12, C_SOUND);
  set.menu(m13);
  set.menu.item(m14, C_HELP);
  set.menu.item(m15, C_ABOUT);
  submit.menu();
  set(${systemOperand("flag", 14, bindings)});
  disable.item(C_FILE_SEPARATOR);`;
}

export const MENU_KEYS = `set.key(27, 0, C_MENU);
  set.key(0, 59, C_HELP);
  set.key(0, 63, C_SAVE);
  set.key(0, 65, C_RESTORE);
  set.key(0, 67, C_RESTART);
  set.key(0, 44, C_QUIT);
  set.key(9, 0, C_INVENTORY);
  set.key(0, 60, C_SOUND);
  set.key(0, 61, C_ECHO);
  set.key(24, 0, C_CANCEL);`;

export function menuAfterRestoreSource(bindings: Bindings = {}): string {
  return `if (isset(${systemOperand("flag", 12, bindings)})) { disable.item(C_FILE_SEPARATOR); }`;
}

export function menuDispatchSource(
  bindings: Bindings,
  typedCommands: boolean,
  reopenDeathWindow?: string,
): string {
  const command = (controller: string, word: string) =>
    `controller(${controller})${typedCommands ? ` || said("${word}")` : ""}`;
  const speed = systemOperand("variable", 10, bindings);
  const dead = reopenDeathWindow !== undefined;
  const close = dead ? "close.window(); " : "";
  const reopen = dead ? ` ${reopenDeathWindow}` : "";
  const aliveOptions = !dead
    ? `if (${command("C_SAVE", "save")}) { save.game(); return; }
if (controller(C_PAUSE)) { pause(); return; }
if (controller(C_SLOW)) { assignn(${speed}, 4); }
if (controller(C_NORMAL)) { assignn(${speed}, 2); }
if (controller(C_FAST)) { assignn(${speed}, 1); }
if (controller(C_FASTEST)) { assignn(${speed}, 0); }
`
    : "";
  return `if (controller(C_MENU)) { ${close}menu.input(); return; }
if (${command("C_RESTORE", "restore")}) { ${close}restore.game();${reopen} return; }
if (${command("C_RESTART", "restart")}) { ${close}${dead ? "set(f16); " : ""}restart.game(); return; }
if (${command("C_QUIT", "quit")}) { ${close}quit(0);${reopen} return; }
${aliveOptions}if (controller(C_SOUND)) { toggle(${systemOperand("flag", 9, bindings)}); }
if (controller(C_ECHO)) { echo.line(); }
if (controller(C_CANCEL)) { cancel.line(); }
if (controller(C_HELP)) { print("Type a command and press ENTER. Arrow keys walk. ESC opens the menu."); return; }
if (controller(C_ABOUT)) { print("An adventure written with AGI IS HERE."); return; }
if (controller(C_INVENTORY)) { ${close}status(); return; }
`;
}

export function deathWindowSource(bindings: Bindings = {}): string {
  return `set(${systemOperand("flag", 15, bindings)}); print("You have died.\\n\\nPress F7 to restore, F9 to restart, or ESC for the menu.");`;
}

/** Classic Sierra AGI rooms allocate up to 16 screen objects (o0..o15). */
const MAX_DEATH_FREEZE_OBJECT_INDEX = 15;

export function deathSetupSource(
  names: { dead: string; sound: string; done: string },
  maximumDrawableObjectIndex = MAX_DEATH_FREEZE_OBJECT_INDEX,
): string {
  // stop.update takes a literal object index. Freeze standard room actors (up
  // to o15, capped at OBJECT's limit) so they hold their pose behind the window.
  const count = Math.min(maximumDrawableObjectIndex, MAX_DEATH_FREEZE_OBJECT_INDEX) + 1;
  const stopActorUpdates = Array.from({ length: Math.ceil(count / 8) }, (_, row) =>
    Array.from(
      { length: Math.min(8, count - row * 8) },
      (_, col) => `stop.update(o${row * 8 + col});`,
    ).join(" "),
  ).join("\n  ");
  return `set(${names.dead});
  program.control();
  stop.motion(o0);
  stop.cycling(o0);
  accept.input();
  disable.item(C_SAVE);
  disable.item(C_PAUSE);
  disable.item(C_SLOW);
  disable.item(C_NORMAL);
  disable.item(C_FAST);
  disable.item(C_FASTEST);
  stop.sound();
  load.sound(${names.sound});
  sound(${names.sound}, ${names.done});
  // Hold every actor in its current pose while the room logic is paused.
  ${stopActorUpdates}`;
}

export function deathInputSource(bindings: Bindings = {}): string {
  const input = systemOperand("flag", 2, bindings);
  return `if (isset(${input}) && !isset(${systemOperand("flag", 4, bindings)})) {
  set(${systemOperand("flag", 15, bindings)});
  print("You are dead. Restore, restart, or quit.");
  set(${systemOperand("flag", 4, bindings)});
}
if (!isset(${input}) && equaln(${systemOperand("variable", 19, bindings)}, 13)) { close.window(); }
`;
}

export function menusSource(
  names: { menusLogic: string; menusReady: string },
  bindings: Bindings = {},
): string {
  return `// Menus and Save/Restore. LOGIC 0 calls this after running the room:
//   call(${names.menusLogic});
// With Game over, call this only while the player is alive.
${MENU_CONTROLLERS}${MENU_MESSAGES}if (!isset(${names.menusReady})) {
  set(${names.menusReady});
  status.line.on();
  set(${systemOperand("flag", 9, bindings)});
  assignn(${systemOperand("variable", 10, bindings)}, 2);
  ${menuSetupSource(bindings)}
  ${MENU_KEYS}
}
${menuAfterRestoreSource(bindings)}
${menuDispatchSource(bindings, true)}`;
}

export function gameOverSource(
  names: { gameOverLogic: string; dead: string; sound: string; done: string },
  bindings: Bindings = {},
  maximumDrawableObjectIndex = MAX_DEATH_FREEZE_OBJECT_INDEX,
): string {
  const room = systemOperand("variable", 0, bindings);
  const window = deathWindowSource(bindings);
  return `// Game over. The room calls this when the player dies: call(${names.gameOverLogic});
// Then return from the room logic. In LOGIC 0, replace the room call with:
//   if (isset(${names.dead})) { call(${names.gameOverLogic}); }
//   else { call.v(${room}); }
// If you added Menus and Save/Restore, call it after the room only if the
// player is still alive. Game over handles all keys and commands while dead.
${MENU_CONTROLLERS}${MENU_MESSAGES}if (!isset(${names.dead})) {
  if (!isset(${systemOperand("flag", 14, bindings)})) {
    ${menuSetupSource(bindings).replaceAll("\n  ", "\n    ")}
  }
  ${MENU_KEYS}
  ${deathSetupSource(names, maximumDrawableObjectIndex)}
  ${window}
  return;
}
${menuDispatchSource(bindings, true, window)}${deathInputSource(bindings)}`;
}

export function scoreSource(
  scoreLogic: string,
  bindings: Parameters<typeof systemOperand>[2] = {},
): string {
  return `// Score screen. Call it to show the score and wait for a key:
//   call(${scoreLogic});
// The status line shows ${systemOperand("variable", 3, bindings)} and ${systemOperand("variable", 7, bindings)}.
#message 1 "Score: %v3 of %v7"
print(m1);
`;
}
