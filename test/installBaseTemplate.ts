import type { AgentSessionState } from "../src/agent/agentState.ts";
import {
  BASE_TEMPLATE_DEATH_LOGIC_SOURCE,
  BASE_TEMPLATE_DEATH_TRACKS,
  BASE_TEMPLATE_LOGIC0_SOURCE,
  TEMPLATE_DEATH_LOGIC,
  TEMPLATE_DEATH_SOUND,
} from "../src/authoring/baseTemplate.ts";
import { assembleLogic } from "../src/logic/assembler.ts";
import { buildSound } from "../src/sound/build.ts";

/** Only the boot, the shared death logic and its cue; a new game gets the whole Boilerplate. */
export function installBaseTemplate(state: AgentSessionState): void {
  for (const [num, source] of [
    [0, BASE_TEMPLATE_LOGIC0_SOURCE],
    [TEMPLATE_DEATH_LOGIC, BASE_TEMPLATE_DEATH_LOGIC_SOURCE],
  ] as const) {
    const { payload } = assembleLogic(source, {
      dictionary: state.sources.words,
      profile: state.profile,
    });
    state.container.putResource("logic", num, payload);
    state.sources.logics.set(num, source);
  }
  state.container.putResource(
    "sound",
    TEMPLATE_DEATH_SOUND,
    buildSound(BASE_TEMPLATE_DEATH_TRACKS),
  );
}
