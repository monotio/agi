/**
 * Release highlights shown in the in-app What's New guide
 * (WhatsNewDialog.vue). Prepend new releases at the top of
 * RELEASE_HIGHLIGHTS so players who open the site directly can see what
 * changed without leaving the app.
 */

export type ReleaseActionKind = "create" | "ai-settings";

interface ReleaseAction {
  readonly kind: ReleaseActionKind;
  readonly label: string;
}

interface ReleaseHighlightItem {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  /** Path relative to `import.meta.env.BASE_URL` (served from `app/public/`). */
  readonly image?: string;
  readonly alt?: string;
  readonly action?: ReleaseAction;
}

interface ReleaseContributor {
  readonly handle: string;
  readonly url: string;
  readonly summary: string;
}

interface ReleaseSpotlight {
  readonly title: string;
  readonly body: string;
  readonly action: ReleaseAction;
  readonly linkLabel: string;
  readonly linkUrl: string;
}

interface ReleaseHighlight {
  readonly version: string;
  readonly tag: string;
  readonly date: string;
  readonly title: string;
  readonly intro: string;
  readonly releaseUrl: string;
  readonly spotlight?: ReleaseSpotlight;
  readonly items: readonly ReleaseHighlightItem[];
  readonly contributors?: readonly ReleaseContributor[];
}

export const RELEASE_HIGHLIGHTS: readonly ReleaseHighlight[] = [
  {
    version: "1.3.8",
    tag: "v1.3.8",
    date: "2026-12-28",
    title: "Release 1.3.8",
    intro:
      "Version 1.3.8 puts the World map beside your running game, so you can plan it room by room.",
    releaseUrl: "https://github.com/monotio/agi/releases/tag/v1.3.8",
    items: [
      {
        id: "map-tab",
        title: "Plan on the World map",
        body: "In Create, World map opens a tab beside the game. Add a room, name it, and say where its exits lead. Undo takes every step back.",
        action: { kind: "create", label: "Make a new game" },
      },
      {
        id: "what-happens-here",
        title: "Say what happens in a room",
        body: "Write it in the room's card. It is the first thing the Agent reads when it builds that room.",
      },
      {
        id: "planned-rooms",
        title: "See what is still to build",
        body: "Rooms that you have planned stand in the parts list, marked Planned, until they are built.",
      },
      {
        id: "playing-notes",
        title: "Keep notes for yourself",
        body: "Playing notes on the World map are only for you. The Agent does not read them.",
      },
    ],
  },
  {
    version: "1.3.7",
    tag: "v1.3.7",
    date: "2026-12-27",
    title: "Release 1.3.7",
    intro:
      "Version 1.3.7 lets you and the Agent build at the same time, and it tells you when something is not saved.",
    releaseUrl: "https://github.com/monotio/agi/releases/tag/v1.3.7",
    items: [
      {
        id: "build-together",
        title: "Build together with the Agent",
        body: "Keep building while the Agent works. Its changes go in beside yours. If you both change the same line, you see both versions and pick one.",
        action: { kind: "create", label: "Make a new game" },
      },
      {
        id: "not-saved",
        title: "See when something is not saved",
        body: "Play tells you when the browser could not save a change to your game. Retry and Download game stand beside the message.",
      },
      {
        id: "ai-rooms-wait",
        title: "Save a finished AI room later",
        body: "When the browser has no space for a new room, the room waits for Retry. The next one starts after the first is saved.",
      },
      {
        id: "project-file-place",
        title: "Take your place with you",
        body: "A Project file that you download in Create starts where you were in Play.",
      },
    ],
  },
  {
    version: "1.3.6",
    tag: "v1.3.6",
    date: "2026-12-26",
    title: "Release 1.3.6",
    intro:
      "Version 1.3.6 keeps you building. The game keeps running while you change it, and fewer questions stand in the way.",
    releaseUrl: "https://github.com/monotio/agi/releases/tag/v1.3.6",
    items: [
      {
        id: "change-while-it-runs",
        title: "Change the game while it runs",
        body: "Update puts your changes in the running game. The hero, an open message and the music stay as they are, and the room starts again only when your change needs it.",
        action: { kind: "create", label: "Make a new game" },
      },
      {
        id: "one-undo",
        title: "One Undo for everything",
        body: "Undo takes back the latest step, whether you or the Agent made it. It also brings back a room or a part you deleted.",
      },
      {
        id: "agent-applies",
        title: "Let the Agent do its work",
        body: "The Agent's changes go into your game by themselves, and Undo this takes them back. To see each change first, turn off Apply changes automatically in the Agent's settings.",
      },
      {
        id: "imported-forms",
        title: "Add to the games you open",
        body: "Answer a sentence, Door, Thing to pick up and the other forms work in games you import, too.",
      },
    ],
  },
  {
    version: "1.3.5",
    tag: "v1.3.5",
    date: "2026-12-25",
    title: "Release 1.3.5",
    intro:
      "Version 1.3.5 is about making a game. The editors give your work more room, on a laptop, a tablet and a phone.",
    releaseUrl: "https://github.com/monotio/agi/releases/tag/v1.3.5",
    items: [
      {
        id: "first-game",
        title: "Build your first game",
        body: "The guide for beginners builds a small game with two rooms, a key and an ending. Most of it needs no code. Find it in Help, under Creating.",
        action: { kind: "create", label: "Make a new game" },
      },
      {
        id: "thing-to-pick-up",
        title: "Add a thing to pick up",
        body: "One form adds an object to a room: its picture, its words and what the game says when a player takes it.",
      },
      {
        id: "more-room",
        title: "Edit with more room",
        body: "With a part open, the game stands on one side and the editor has the rest of the window. On a phone, a PICTURE takes the whole width, and a finger can draw in it.",
      },
      {
        id: "logic-mistakes",
        title: "Fix a mistake in LOGIC",
        body: "LOGIC marks a mistake on the line where it is and says what to do about it.",
      },
      {
        id: "newest-tab",
        title: "Go on in a new tab",
        body: "The newest tab opens your game with everything the older tab had, also a task in the Agent chat. The older tab offers Take back.",
      },
    ],
  },
  {
    version: "1.3",
    tag: "v1.3.0",
    date: "2026-12-09",
    title: "Release 1.3",
    intro:
      "Live world-building previews, autonomous AI art, original Sierra save files and smoother play across desktop and phone.",
    releaseUrl: "https://github.com/monotio/agi/releases/tag/v1.3.0",
    spotlight: {
      title: "Built for Gemini 4 and Nano Banana 3",
      body: "Release 1.3 launches with direct browser support for Google's Gemini 4 models and Nano Banana 3, alongside OpenAI and Anthropic. Gemini 4 writes complete rooms, puzzles, logic and four-voice music, while Nano Banana 3 creates clean transparent character sheets and room art that trace straight into authentic 16-color AGI resources.",
      action: { kind: "ai-settings", label: "Open AI settings" },
      linkLabel: "Explore Gemini models",
      linkUrl: "https://ai.google.dev/gemini-api/docs/models",
    },
    items: [
      {
        id: "genesis-showreel",
        title: "Watch your adventure build live",
        body: "When you start a game with Create with AI, the new live showreel paints each room stroke by stroke in EGA, shows planned rooms, animates new characters and lets you preview the soundtrack while you wait.",
        image: "releases/1.3/genesis-showreel.png",
        alt: "Live Genesis showreel painting Castle Courtyard in EGA with room pills, animated hero preview and sound preview button",
        action: { kind: "create", label: "Make a new game" },
      },
      {
        id: "ai-settings",
        title: "Separate Agent and Images settings with autonomous AI art",
        body: "Choose your text model and image generator independently, with Google Gemini 4, Nano Banana 3 native transparency and updated frontier models. With an image key connected, the agent can generate and trace room pictures, priority layers and character cels automatically.",
        image: "releases/1.3/ai-settings.png",
        alt: "AI settings dialog with separate Agent and Images sections showing Gemini 4 Neon and Gemini Nano Banana 3",
        action: { kind: "ai-settings", label: "Open AI settings" },
      },
      {
        id: "save-files",
        title: "Original Sierra .SAV import and export",
        body: "Open Settings → This game → Save files… to export or load real DOS, Amiga and Apple IIgs .SAV files (including classic names like KQ1SG.1 and SG.1), preserving Amiga PAL timing.",
        image: "releases/1.3/save-files.png",
        alt: "Save files dialog over Adventure Department with Export .SAV and Choose save file controls",
      },
      {
        id: "play-controls",
        title: "Full screen, exact pixels and effortless controls",
        body: "Fill your monitor with Full screen under the game, switch CRT to Off for crisp 320 × 200 pixels, press two arrows together to walk diagonally, click or tap to walk in PC games, and unlock sound on the first tap on iPhone.",
        image: "releases/1.3/play-fullscreen.png",
        alt: "Adventure Department running with crisp 320 by 200 exact pixels and the Full screen button in the bar underneath",
      },
      {
        id: "phone-touch-keys",
        title: "Captioned touch keys on phones",
        body: "The phone Keys panel reads each key's name straight from the game's own menus (such as Save, Restore, Inventory and Esc Menu), keeping unbound keys clean with no guesswork.",
        image: "releases/1.3/phone-touch-keys.png",
        alt: "Phone touch controls over Adventure Department with Keys expanded showing menu captions under Esc, F1, F5, F7, F9 and Tab",
      },
      {
        id: "download-exits",
        title: "Smarter downloads and one-click exit sealing",
        body: "Download separates private project backups from standard Sierra AGI ZIPs. When a game has exits leading to unbuilt rooms, a clear alert names them and offers one button to ask the agent to seal them cleanly.",
        image: "releases/1.3/download-exits.png",
        alt: "Download dialog showing Project file and Playable game ZIP options with an unbuilt room alert and Ask Agent to seal unfinished exits button",
      },
    ],
    contributors: [
      {
        handle: "@zephyern",
        url: "https://github.com/zephyern",
        summary:
          "Our first outside contributor, with ten pull requests adding captioned phone touch keys, diagonal arrow walking, PC click-to-walk, Full screen, exact-pixel CRT Off, iPhone audio unlock, compiler binding kinds, catalog cover images and test reliability.",
      },
    ],
  },
];
