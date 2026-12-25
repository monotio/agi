/**
 * Cross-component verbs that are not engine calls. App.vue provides one
 * bridge object; the component that owns a verb registers its handler, and
 * siblings (or the shell's global key/hash routing) call it through the
 * injected bridge instead of reaching across templates.
 */
import { inject, provide, ref, type InjectionKey, type Ref } from "vue";
import type { ProjectId } from "../project/gameTypes.ts";

export interface ShellBridge {
  /**
   * Toggle the shared conversation. The shell's Play/Create mode controls
   * the capability captured when a request is sent.
   */
  togglePowerUp(mode?: "ask" | "remix"): void;
  /** Show Ask for a hint request. */
  openAsk(): void;
  /** Start a playtest recording (registered by GameHeader). */
  startPlaytest(): void;
  /** Open the create-adventure section (registered by CreatePanel). */
  openCreateSection(updateHash?: boolean): void;
  /** Save and leave the game, as the arrow in the top bar does (registered by GameHeader). */
  leaveGame(): void;
  /**
   * Whether a room that AI makes keeps the running game, which a note then says (registered by
   * GameHeader). Ask before anything replaces that game.
   */
  roomKeepsGame(): boolean;
  /** Close the header's open nav menus (registered by GameHeader). */
  closeNavMenus(restoreFocus?: boolean): void;
  /** Start the recorded walkthrough for a game alias (registered by App.vue). */
  startWalkthrough(alias: string): void;
  /** The create pane's launch button (registered by CreatePanel). */
  createButtonEl(): HTMLElement | null | undefined;
  /** The shared conversation's composer (registered by AgentPanel). */
  agentInputEl(): HTMLElement | null | undefined;
  /** Focus the game input (registered by PlayArea). */
  focusGameInput(): void;
  /** Fill the game command input without submitting it. */
  fillGameInput(command: string): void;
  /**
   * Open the Help guide, optionally at a section id and a topic in it, which
   * it scrolls to and focuses (registered by GameHeader).
   */
  openHelp(section?: string, topic?: string): void;
  /** Open Settings from a workspace control (registered by GameHeader). */
  openSettings(trigger: HTMLElement): void;
  /**
   * Open the stored project in Create on its LOGIC editor.
   */
  openLogicProject(projectId: ProjectId): void;
  /** Whether the browser supports element full screen (registered by App.vue). */
  fullscreenSupported: boolean;
  /** Whether the shell root is currently in Play full screen (owned by App.vue). */
  readonly fullscreen: Ref<boolean>;
  /** Enter or exit Play full screen on the shell root (registered by App.vue). */
  toggleFullscreen(): void;
  /** Open the Developer activity dialog (registered by App.vue). */
  openDeveloperActivity(): void;
  /** Open the Agent drawer in Create mode with a prefilled request (registered by App.vue). */
  openAgentPrompt(prompt: string): void;
}

/** Inject it with a null default where the shell may be absent (the Studio harness). */
export const shellBridgeKey: InjectionKey<ShellBridge> = Symbol("agi-shell-bridge");

export function createShellBridge(): ShellBridge {
  return {
    togglePowerUp: () => {},
    openAsk: () => {},
    startPlaytest: () => {},
    openCreateSection: () => {},
    leaveGame: () => {},
    roomKeepsGame: () => false,
    closeNavMenus: () => {},
    startWalkthrough: () => {},
    createButtonEl: () => null,
    agentInputEl: () => null,
    focusGameInput: () => {},
    fillGameInput: () => {},
    openHelp: () => {},
    openSettings: () => {},
    openLogicProject: () => {},
    fullscreenSupported: false,
    fullscreen: ref(false),
    toggleFullscreen: () => {},
    openDeveloperActivity: () => {},
    openAgentPrompt: () => {},
  };
}

export function provideShellBridge(bridge: ShellBridge): void {
  provide(shellBridgeKey, bridge);
}

export function useShellBridge(): ShellBridge {
  const bridge = inject(shellBridgeKey);
  if (!bridge) throw new Error("useShellBridge: App.vue did not provide the shell bridge");
  return bridge;
}
