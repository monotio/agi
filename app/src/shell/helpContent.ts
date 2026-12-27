import { VOCABULARY } from "../../../src/vocabulary.ts";
/**
 * The in-app Help guide (HelpGuide.vue): short topics for players and game
 * makers. A topic may offer one "Show me" action that opens the real control;
 * the guide hides an action the current screen cannot perform.
 */

/** Controls a Help topic can open; HelpGuide.vue decides which are available. */
type HelpAction = "controls" | "map" | "hint" | "remix" | "ai-settings" | "create" | "add-game";

/** What a topic's "Show me" asks for: a control on the current screen. */
export type HelpRequest = { readonly kind: HelpAction };
/**
 * The actions the current screen can perform, plus "lessons": the guide's
 * lessons can open their editors (each lesson carries its own resource).
 */
export type HelpActionKind = HelpAction | "lessons";

interface HelpTopic {
  readonly id: string;
  readonly title: string;
  /** Paragraphs of plain text. */
  readonly body: readonly string[];
  /** Pages of the project's own guides, opened in a new tab. */
  readonly links?: readonly { readonly label: string; readonly href: string }[];
  readonly action?: HelpRequest & { readonly label: string };
}

export interface HelpSection {
  readonly id: string;
  readonly title: string;
  readonly topics: readonly HelpTopic[];
}

const GUIDES = "https://github.com/monotio/agi/blob/main/docs/";

/** A term's explanation after its name, for a line that stands without its label. */
const named = (term: { readonly label: string; readonly help: string }): string =>
  `${term.label[0]!.toUpperCase()}${term.label.slice(1)}: ${term.help}`;

export const HELP_SECTIONS: readonly HelpSection[] = [
  {
    id: "playing",
    title: "Playing",
    topics: [
      {
        id: "walking",
        title: "Walking and talking",
        body: [
          "Arrow keys or the numpad walk your hero; press the same direction again to stop. Two arrows pressed together walk the diagonal; Settings → Advanced… → Arrow diagonals turns that off. On a phone, the on-screen pad does the same.",
          "Everything else is typed, the way it was in the eighties: LOOK, GET LAMP, OPEN DOOR, TALK TO GUARD. Press Enter to send.",
          "A click or tap on the picture walks the hero there on the Amiga, Apple IIgs and PC. Settings → Advanced… → Click to walk turns that off for PC games.",
        ],
        action: { kind: "controls", label: "Show this game's controls" },
      },
      {
        id: "stuck",
        title: "Stuck?",
        body: [
          "Look at everything, then look again. Sierra hid a lot in the picture.",
          "Get a hint gives a nudge from the agent and leaves the game as it is. The map shows the rooms you have walked, and games with a recorded walkthrough can play it for you, spoilers included.",
        ],
        action: { kind: "hint", label: "Get a hint" },
      },
      {
        id: "map",
        title: "World map",
        body: [
          "The map draws the rooms you have visited and the exits between them. Playing notes hold what you want to remember about a room. They are only for you.",
          "World map in the top bar opens it. In Play it stands over the paused game, and Esc closes it. In Create it is a tab beside the game, with the planned rooms too. Click a room to read and change it, and double-click it to open its PICTURE.",
        ],
        action: { kind: "map", label: "Open World map" },
      },
      {
        id: "saving",
        title: "Saving and rewinding",
        body: [
          "Most Sierra games save with F5 and restore with F7. In Create, click the game to use its keys. Click the editor to use F5 for the top run action, or Continue while paused. Create runs pause at breakpoints; Disable breakpoints lets them pass. The app also autosaves, so Resume picks up where you stopped.",
          "Every session records itself. Use the timeline under the game to look back, then Resume from here to play on from that moment. Undo rewind takes you back if you went too far.",
          "Settings → This game → Save files… imports and exports original Sierra .SAV files (including DOS KQ1SG.1, Amiga and Apple IIgs saves) for every build except the 2.001 booter.",
          "Start over keeps your earlier sessions: Undo start over, offered just after, returns to where you left off, and after that the timeline's mark where you started over is the way back.",
        ],
      },
      {
        id: "screen",
        title: "The screen",
        body: [
          "AGI games draw 320 × 200 pixels. CRT in Settings adds scanlines and curved glass in Play, or turns Off for the crisp original pixels. Original proportions gives each pixel the shape the original monitor showed; turn it off for square pixels. Full screen under the game fills the monitor in browsers that support it.",
          "PC and Amiga text use this project's own 8 × 8 recreations of the original typefaces. They draw English text and the box drawing the Sierra games use; other characters, such as the accented letters of some fan translations, show blank. IIgs text uses the game's AGIFONT when your copy has one, otherwise the project's own font, which draws accented letters and Mac Roman symbols.",
        ],
      },
      {
        id: "sound",
        title: "Sound",
        body: [
          "PC games play through the Tandy sound chip or the PC speaker: Settings → Advanced… → Sound chip. Amiga and Apple IIgs games play their own hardware's sound, emulated. On a phone, tapping the game or pressing a key unlocks sound.",
        ],
      },
    ],
  },
  {
    id: "creating",
    title: "Creating",
    topics: [
      {
        id: "guides",
        title: "Guides",
        body: ["Longer walk-throughs for making games. They open in a new tab."],
        links: [
          { label: "Build your first game", href: `${GUIDES}first-game.md` },
          { label: "LOGIC cookbook", href: `${GUIDES}logic-cookbook.md` },
          { label: "Create guide", href: `${GUIDES}create.md` },
          { label: "LOGIC reference", href: `${GUIDES}logic-language.md` },
        ],
      },
      {
        id: "first-room",
        title: "Build a room by hand",
        body: [
          "Click + beside ROOMS in the parts list. The new room opens with an empty PICTURE to draw on.",
          "Add → Place hero puts your hero in the room. Door leads to another room, Answer a sentence replies to what the player types, and Thing to pick up makes something the player can take.",
        ],
      },
      {
        id: "modes",
        title: "Play and Create",
        body: [
          VOCABULARY.playCreate.help,
          "Choose a part from the list to edit it beside the running game. On a phone, Edit and Game switch between the two. On a larger screen, Focus gives the editor the whole window. The agent, debugger and History open beside your work.",
          "Your drafts save automatically. Update puts the changed parts in the running game. The room starts again only when your change needs it. You can also press ⌘Enter or Ctrl+Enter.",
        ],
        action: { kind: "remix", label: "Switch to Create" },
      },
      {
        id: "studio-commit",
        title: VOCABULARY.saved.label,
        body: [
          VOCABULARY.saved.help,
          "Keep this tab open until it says Saved. Unsaved edits may be lost if the tab closes abruptly. Download unsaved edits keeps your current buffers.",
          "Undo and Redo step back or forward one change and show it. Typing counts as one change until you pause or move to another line.",
          named(VOCABULARY.history),
          named(VOCABULARY.nameVersion),
        ],
      },
      {
        id: "start",
        title: "Start an adventure",
        body: [
          "Starter includes a hero, original art, menus and saving. Boilerplate includes start-up LOGIC, menus and death handling. Blank starts an empty project.",
          "Create with AI starts from one or two lines of your own, or from a ready-made idea. Connect an OpenAI, Anthropic or Google Gemini key in AI settings; the agent records a plan and builds the opening room.",
        ],
        action: { kind: "create", label: "Make a new game" },
      },
      {
        id: "rooms",
        title: "Rooms appear as you walk",
        body: [
          "Walk into a room that is still unbuilt and play pauses while the agent writes it. Everything it makes is real AGI: pictures, views, logic and sound that you can inspect, download and play again. Imported games start with this turned off; turn it on in Details….",
        ],
      },
      {
        id: "remix",
        title: VOCABULARY.agent.label,
        body: [
          VOCABULARY.agent.help,
          VOCABULARY.review.help,
          VOCABULARY.approve.help,
          "Select picture items, a loop or a cel first to show which part you mean. The review shows Before and After. For a VIEW, play both together, or pause and overlay two poses.",
        ],
      },
      {
        id: "plan",
        title: "Plan the world",
        body: [
          VOCABULARY.plan.help,
          "On the World map, name a room, write what happens there and add its exits. The agent reads that when it builds the room.",
        ],
        action: { kind: "map", label: "Open World map" },
      },
      {
        id: "studio-lenses",
        title: "PICTURE editor",
        body: [
          VOCABULARY.picture.help,
          "Choose PICTURE in the parts list. A picture has two layers, as Sierra named them. Visual is what players see. Priority is what stands in front, plus the walls, water, triggers and gates that guide actors. Press 1 or 2 to switch.",
        ],
      },
      {
        id: "studio-locks",
        title: "Locks",
        body: [
          VOCABULARY.lock.help,
          "Each lens protects the other layer while you paint. Moving, copying or deleting a whole item carries its Visual and Priority together. Unlock enables editing until you close the editor.",
        ],
      },
      {
        id: "studio-priority",
        title: VOCABULARY.priority.label,
        body: [
          VOCABULARY.priority.help,
          VOCABULARY.priorityBand.help,
          named(VOCABULARY.addPriority),
        ],
      },
      {
        id: "studio-order",
        title: "Draw order",
        body: [
          VOCABULARY.drawOrder.help,
          "A step is one drawing command. A picture draws its steps in order.",
          "The transport under the canvas steps through the picture shape by shape. Insert here in an item's ⋯ menu makes new shapes draw before it, and Back to the end puts them last again. Select loose steps and Group them into a named item.",
        ],
      },
      {
        id: "studio-select",
        title: "Select, move and group",
        body: [
          VOCABULARY.item.help,
          VOCABULARY.group.help,
          "Click an item to select it; drag it or use the arrow keys to move it. Shift adds to the selection. Points moves individual points; Alt+click adds a point to a line.",
        ],
      },
      {
        id: "studio-tools",
        title: "Drawing tools",
        body: [
          "Line, Rectangle and Polygon draw with your Visual colour and Priority value. Fill colours an enclosed area. Pipette picks Visual and Priority. Hand pans the canvas. With a finger, Fill, Line, Polygon and Pipette act where you lift it.",
          named(VOCABULARY.brush),
        ],
      },
      {
        id: "studio-fill",
        title: "Fill",
        body: [
          "On white, the bucket fills the area. On a colour, it recolours the shape that painted that spot, everywhere that shape painted, and the status bar offers Undo.",
        ],
      },
      {
        id: "studio-standIn",
        title: VOCABULARY.standIn.label,
        body: [
          VOCABULARY.standIn.help,
          "Press G to place a stand-in, then drag it by its body. The Views tab says how much of it shows, and names the Walls, Gates, Triggers and Water under its feet.",
        ],
      },
      {
        id: "studio-walk",
        title: VOCABULARY.walk.label,
        body: [
          VOCABULARY.walk.help,
          ...[VOCABULARY.wall, VOCABULARY.gate, VOCABULARY.trigger, VOCABULARY.water].map(
            (term) => `${term.label}: ${term.help} ${term.technical}`,
          ),
          "Draw them in the Priority lens. Test walk plays movement between two points.",
        ],
      },
      {
        id: "studio-source",
        title: "Rebuilt pictures",
        body: [
          "Imported pictures are rebuilt into editable steps and named items. Rebuilt identifies source recovered from bytes. Editing starts saving that source alongside the picture.",
        ],
      },
      {
        id: "view-loops",
        title: VOCABULARY.view.label,
        body: [
          VOCABULARY.view.help,
          named(VOCABULARY.loop),
          named(VOCABULARY.cel),
          named(VOCABULARY.onionSkin),
        ],
      },
      {
        id: "view-tools",
        title: "Drawing cels",
        body: [
          "Draw with the Pencil (B), Eraser (E), Fill (G), Line (L) and Rectangle (R) in any colour of the fixed palette. Select (M) moves, copies (Alt), flips (H) or deletes a region; the pipette (I) picks a colour. Recolour (C) swaps one colour for another in a cel, a loop or the whole view. On the focused canvas the arrow keys move a cursor and Space or Enter clicks where it stands.",
          "Details in the side panel resizes the cel, shifts its pixels (they wrap around the edges) and chooses another transparent colour.",
        ],
      },
      {
        id: "view-transparent",
        title: "Transparent colour",
        body: [VOCABULARY.transparentColour.help, named(VOCABULARY.background)],
      },
      {
        id: "view-mirror",
        title: "Mirror loop",
        body: [VOCABULARY.mirrorLoop.help],
      },
      {
        id: "view-feet",
        title: "Feet",
        body: [
          VOCABULARY.feet.help,
          "The Feet guide marks the bottom row of the cel. The In room preview shows it against the room’s real Priority.",
        ],
      },
      {
        id: "logic",
        title: VOCABULARY.logic.label,
        body: [
          VOCABULARY.logic.help,
          "A room's LOGIC runs from top to bottom about ten times a second while the player is there. The part inside if (isset(new_room)) runs once, when the room opens.",
          "Add writes common pieces for you, such as a door or an answer. The new lines are green until your next edit. Point at a command to read what it does, and press Ctrl+Space for suggestions.",
          "When two answers fit what the player types, the game gives the first one.",
          "A red line marks a mistake, and Problems lists them all. The game keeps running its last working version until you fix them.",
        ],
      },
      {
        id: "words-objects",
        title: "Words and objects",
        body: [
          `${named(VOCABULARY.words)} Words in one row mean the same, so LOGIC that answers “look” also answers “examine”.`,
          "OBJECTS: What the player can carry. Room says where each object lies when the game starts, and a new one starts Nowhere. Show it in the room… gives it a drawing there. In LOGIC, i0 is Object 0.",
        ],
      },
      {
        id: "sounds",
        title: VOCABULARY.sound.label,
        body: [
          VOCABULARY.sound.help,
          named(VOCABULARY.voice),
          named(VOCABULARY.grid),
          named(VOCABULARY.tracker),
          "Space plays the sound. Drop a MIDI or VGM file on the editor to import music. In a room's LOGIC, Add → Sound when… plays it when the player types something.",
        ],
      },
      {
        id: "launches",
        title: "Launches",
        body: [
          "A Launch starts a room the way you need it for a test: where the hero comes from, flags, variables and who carries what. Choose or make one in Launch options, the small arrow in the top bar.",
          "Carry over keeps your test run going. From my game continues from the moment you left Play. From the beginning starts a new game.",
        ],
      },
      {
        id: "debugger",
        title: "Breakpoints",
        body: [
          "Click left of a line number in LOGIC, or press F9, to set a breakpoint. The game pauses the next time it reaches that line. In a LOGIC with unsaved edits, that begins with your next update. Step over runs one line at a time, and Continue lets the game run.",
          "While it is paused, Variables shows every value and Watch follows the ones you choose.",
        ],
      },
      {
        id: "tests",
        title: VOCABULARY.gameTests.label,
        body: [
          VOCABULARY.gameTests.help,
          "Open the agent, then Agent settings, and choose Playtest. Play the part you want checked, stop, and tick what must be true. Ask the agent to run your tests after a change.",
        ],
      },
      {
        id: "keys",
        title: "Keys and budget",
        body: [
          "Connect an OpenAI, Anthropic or Google Gemini key (including Gemini 4) for the agent, and OpenAI or Google Gemini image models to generate reference images and cel sheets. Without an image key, the agent's own model draws the pictures.",
          "Your key is saved in this browser and sent to your provider, and only to your provider, with each request. Requests are billed to your provider account. Agent tasks and generated images share the budget you set. At the budget the agent pauses, and only Continue spends more. A task that stops or fails keeps its work: Continue goes on and Discard drops it.",
          "What the agent writes comes from your provider's model. Play through the game to review it before sharing, especially with children.",
        ],
        action: { kind: "ai-settings", label: "AI settings" },
      },
    ],
  },
  {
    id: "games",
    title: "Your games",
    topics: [
      {
        id: "add",
        title: "Add a game",
        body: [
          "Add game takes a ZIP, a folder of AGI files or disk images. The files stay in your browser. The app recognizes Sierra's PC, Amiga and Apple IIgs releases and picks the matching interpreter. Any other game plays under the interpreter that fits its files best.",
          "Explore over a hundred free AGI games made by fans through the two archives linked in your library.",
        ],
        links: [
          { label: "Existing games and troubleshooting", href: `${GUIDES}existing-games.md` },
        ],
        action: { kind: "add-game", label: "Add a game" },
      },
      {
        id: "keep",
        title: "Keep your games",
        body: [
          "Your games are stored in this browser. Safari can delete them after seven days of Safari use without a visit here. A Project file is your backup: choose Download… under Settings → This game.",
        ],
      },
      {
        id: "verified",
        title: "Games verified to boot",
        body: [
          "PC: King's Quest I–IV, Space Quest I–II, Police Quest I, Leisure Suit Larry I, The Black Cauldron, Mixed-Up Mother Goose, Donald Duck's Playground, Gold Rush!, Manhunter 1–2 and demopac4.",
          "Amiga: King's Quest II, Space Quest I–II, Police Quest I, Gold Rush! and Manhunter 2. Apple IIgs: Space Quest II.",
          "Other editions and fan games often run too. An unrecognized game runs under the interpreter that fits its files best, and Details… on its card picks another.",
        ],
      },
      {
        id: "share",
        title: "Download and share",
        body: [
          "Choose Settings → This game → Download…. Share the Playable game ZIP to give someone your last update; original Sierra interpreters and modern engines run it too. If an exit leads to an unbuilt room, Download names the room and offers to have the agent seal it. Source files is the same game with its LOGIC, words and objects as text, for other AGI tools. The project file adds your editable drafts and available chats, images, notes, tests, history and saves, so keep it as your private backup. The backup report lists any limitations.",
          "Open any of these ZIPs with Add game. Keep the original project until you see your edits in Create on the other browser. If a save fails, Download unsaved edits keeps a separate copy of the changes in that tab.",
        ],
      },
      {
        id: "profile",
        title: "Interpreter profile",
        body: [
          "Sierra shipped many interpreter versions, and they behave differently in small ways. Details… in the ⋯ menu on a game's card shows which one it runs under, and Change… picks another.",
        ],
      },
    ],
  },
  {
    id: "about",
    title: "About",
    topics: [
      {
        id: "authentic",
        title: "Compared with originals",
        body: [
          "AGI IS HERE is an independent interpreter. Its behavior is checked against original Sierra interpreters on PC, Amiga and Apple IIgs, and against recorded runs in an emulator. The fidelity notes keep a coverage table of the evidence behind each part of a game on each machine, and the gaps that remain.",
        ],
      },
      {
        id: "privacy",
        title: "Your data",
        body: [
          "Games, saves and history live in this browser. AI requests send the game content they need to your chosen provider.",
        ],
      },
      {
        id: "source",
        title: "Open source",
        body: [
          "The interpreter, the app and the tools are MIT licensed on GitHub. Bring your own Sierra copies, or play the free fan-made games the library links to.",
        ],
      },
    ],
  },
];
