import { createSwitchSetting } from "./switchSetting.ts";

/** In a PC game, a click or tap on the picture walks the hero to that spot. */
export const CLICK_WALK_KEY = "monotio_agi.clickWalk";

let setting: ReturnType<typeof createSwitchSetting> | undefined;

/**
 * On for players; off in the browser suites (`vite --mode test`), whose clicks
 * on the picture only focus the game. Specs that walk by clicking turn it on.
 */
export function useClickWalk() {
  setting ??= createSwitchSetting(
    undefined,
    CLICK_WALK_KEY,
    import.meta.env?.MODE !== "test",
    globalThis,
  );
  return setting;
}

/** The free-play state in which a click on the picture of a PC game walks. */
export interface ClickWalkMoment {
  clickMove: string;
  pcClickWalkReady: boolean;
  modalOpen: boolean;
  inputEnabled: boolean;
  waitingForKey: boolean;
  textMode: boolean;
  keyPrompt: boolean;
}

/**
 * Whether a click or tap on the picture of a game without the original
 * click-to-walk walks the hero there (Settings → Advanced… → Click to walk).
 * Otherwise a tap is Enter and a mouse click only focuses the game.
 */
export function pcClickWalks(moment: ClickWalkMoment, enabled: boolean): boolean {
  return (
    enabled &&
    moment.clickMove === "none" &&
    moment.pcClickWalkReady &&
    !moment.modalOpen &&
    moment.inputEnabled &&
    !moment.waitingForKey &&
    !moment.textMode &&
    !moment.keyPrompt
  );
}
