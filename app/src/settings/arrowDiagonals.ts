import { createSwitchSetting } from "./switchSetting.ts";

/** Two perpendicular arrows pressed together walk the diagonal. */
export const ARROW_DIAGONALS_KEY = "monotio_agi.arrowDiagonals";

let setting: ReturnType<typeof createSwitchSetting> | undefined;

/** On for players; off in the browser suites (`vite --mode test`), which keep exact key timing. */
export function useArrowDiagonals() {
  setting ??= createSwitchSetting(
    localStorage,
    ARROW_DIAGONALS_KEY,
    import.meta.env.MODE !== "test",
    globalThis,
  );
  return setting;
}
