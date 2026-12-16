/**
 * Editable boilerplate supplied before genesis: logic 0 provides menus, parser
 * fallbacks and room dispatch; logic 255 and sound 255 provide a death sequence.
 * These are ordinary AGI resources. Authors may use, extend or replace them
 * and their state conventions as the game requires.
 *
 * The default bytecode is asserted by hand in test/base-template.test.ts.
 */

import { assembleLogic, type AssembleResult } from "../logic/assembler.ts";
import { AUTHORED_SCRIPT_BUFFER_PAIRS } from "../runtime/authoredScriptBuffer.ts";
import type { AgiProfile } from "../runtime/profile.ts";
import { buildSound, type SoundTrackInput } from "../sound/build.ts";
import {
  deathInputSource,
  deathSetupSource,
  deathWindowSource,
  MENU_CONTROLLERS,
  MENU_KEYS,
  MENU_MESSAGES,
  menuAfterRestoreSource,
  menuDispatchSource,
  menuSetupSource,
} from "./boilerplateParts.ts";

/** The shared death logic a room invokes with `call(255)`. */
export const TEMPLATE_DEATH_LOGIC = 255;
/** The template death sound `load.sound`/`sound` address. */
export const TEMPLATE_DEATH_SOUND = 255;
/**
 * Editable boot logic. Seeded games include the typed recovery commands in
 * WORDS.TOK. The resource-only installer also supports games with no vocabulary.
 */
function baseTemplateLogic0Source(typedCommands: boolean): string {
  const deadDispatch = menuDispatchSource({}, typedCommands, "call(255);") + deathInputSource();
  return `${MENU_CONTROLLERS}${MENU_MESSAGES}if (!isset(f200)) {
  set(f200);
  script.size(${AUTHORED_SCRIPT_BUFFER_PAIRS});
  configure.screen(1, 22, 0);
  status.line.on();
  set(sound_on);
  assignn(cycle_speed, 2);
  ${menuSetupSource()}
  ${MENU_KEYS}
  assignn(current_room, 1);
  new.room.v(current_room);
}
${menuAfterRestoreSource()}
if (isset(f202)) {
  ${deadDispatch.trimEnd().replaceAll("\n", "\n  ")}
  return;
}
call.v(current_room);
if (isset(f202)) { return; }
${menuDispatchSource({}, typedCommands)}if (isset(input_received) && !isset(input_handled)) {
  if (greatern(parser_status, 0)) {
    if (equaln(parser_status, 1)) { word.to.string(s11, 0); }
    if (equaln(parser_status, 2)) { word.to.string(s11, 1); }
    if (equaln(parser_status, 3)) { word.to.string(s11, 2); }
    if (equaln(parser_status, 4)) { word.to.string(s11, 3); }
    if (equaln(parser_status, 5)) { word.to.string(s11, 4); }
    if (equaln(parser_status, 6)) { word.to.string(s11, 5); }
    if (equaln(parser_status, 7)) { word.to.string(s11, 6); }
    if (equaln(parser_status, 8)) { word.to.string(s11, 7); }
    if (equaln(parser_status, 9)) { word.to.string(s11, 8); }
    if (equaln(parser_status, 10)) { word.to.string(s11, 9); }
    if (equaln(parser_status, 11)) { word.to.string(s11, 10); }
    print("I don't know the word \\"%s11\\".");
  } else {
    print("I don't understand that.");
  }
}
`;
}

export const BASE_TEMPLATE_LOGIC0_SOURCE = baseTemplateLogic0Source(false);
export const SEEDED_TEMPLATE_LOGIC0_SOURCE = baseTemplateLogic0Source(true);

/** A room calls this once when the player dies. LOGIC 0 handles recovery. */
export const BASE_TEMPLATE_DEATH_LOGIC_SOURCE = `${MENU_CONTROLLERS}if (!isset(f202)) {
  set(menus_on);
  ${deathSetupSource({ dead: "f202", sound: "255", done: "f201" })}
}
${deathWindowSource()}
`;

/** A descending sting; stored divisors preserve the released resource bytes. */
export const BASE_TEMPLATE_DEATH_TRACKS: readonly SoundTrackInput[] = [
  {
    notes: [
      { freqDivisor: 254, duration: 6 },
      { freqDivisor: 302, duration: 6 },
      { freqDivisor: 380, duration: 6 },
      { freqDivisor: 507, duration: 24 },
    ],
  },
  {
    notes: [
      { freqDivisor: 302, duration: 6 },
      { freqDivisor: 380, duration: 6 },
      { freqDivisor: 507, duration: 6 },
      { freqDivisor: 760, duration: 24 },
    ],
  },
  { notes: [{ note: "rest", duration: 42 }] },
  { notes: [{ note: "rest", duration: 42 }] },
];

export interface BaseTemplateBuild {
  readonly logic0: AssembleResult;
  readonly deathLogic: AssembleResult;
  readonly deathSound: Uint8Array;
}

/**
 * Compile the boilerplate resources for one dictionary/profile pair. Pure:
 * same inputs give the same payloads; nothing is stored or mutated here.
 */
export function compileBaseTemplate(options: {
  dictionary: ReadonlyMap<string, number>;
  profile: AgiProfile;
}): BaseTemplateBuild {
  return {
    logic0: assembleLogic(BASE_TEMPLATE_LOGIC0_SOURCE, options),
    deathLogic: assembleLogic(BASE_TEMPLATE_DEATH_LOGIC_SOURCE, options),
    deathSound: buildSound(BASE_TEMPLATE_DEATH_TRACKS),
  };
}
