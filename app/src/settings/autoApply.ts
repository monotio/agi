import { createSwitchSetting } from "./switchSetting.ts";

/** The Agent's changes go into the game by themselves; off, each one waits for Apply. */
export const AUTO_APPLY_KEY = "monotio_agi.autoApply";

let setting: ReturnType<typeof createSwitchSetting> | undefined;

/** On until the person turns it off; the choice holds for every game, chat and tab. */
export function useAutoApply() {
  setting ??= createSwitchSetting(undefined, AUTO_APPLY_KEY, true, globalThis);
  return setting;
}
