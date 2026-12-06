import { createSwitchSetting } from "./switchSetting.ts";

/** On a phone, a tap on the picture of a PC game walks toward it. */
export const TAP_WALK_KEY = "monotio_agi.tapWalk";

let setting: ReturnType<typeof createSwitchSetting> | undefined;

export function useTapWalk() {
  setting ??= createSwitchSetting(localStorage, TAP_WALK_KEY, true, globalThis);
  return setting;
}

/** The free-play state in which a tap on the picture of a game without click-to-walk walks. */
export interface TapWalkMoment {
  clickMove: string;
  inputEnabled: boolean;
  waitingForKey: boolean;
  textMode: boolean;
  keyPrompt: boolean;
}

/**
 * Whether a tap walks (Settings → Advanced… → Tap to walk, on by default); otherwise
 * the tap is Enter, as on title screens and prompts.
 */
export function tapWalks(moment: TapWalkMoment, enabled: boolean): boolean {
  return (
    enabled &&
    moment.clickMove === "none" &&
    moment.inputEnabled &&
    !moment.waitingForKey &&
    !moment.textMode &&
    !moment.keyPrompt
  );
}
