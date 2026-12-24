# AGI IS HERE

AGI is here, and it runs in your browser. It understands commands like LOOK AT CASTLE, it draws in
sixteen colours, and if you ask, it will put an alligator in the moat while you are standing next to
it.

This AGI is Sierra's
[Adventure Game Interpreter](https://en.wikipedia.org/wiki/Adventure_Game_Interpreter), the engine
behind King's Quest, Space Quest and Leisure Suit Larry, rebuilt from scratch. Play the classics
from your own copies, build a game by hand, or describe an adventure and play it while an AI agent
builds the world around you. Everything you make is a real AGI game that you can inspect, download
and play again.

![The same Knight's Trial brief drawn by five models, from Claude Opus 5.5 to GPT-6 Luna, with what each cost](docs/media/genesis-castles.png)

_One brief, five models. Each castle is a real AGI picture drawn in vector commands, with a working
moat, a hero and a game behind it, for between three cents and two dollars. From the
[Genesis benchmark](evals/benchmarks/genesis/1.0.0/README.md)._

## Try it

Open [agi.monotio.com](https://agi.monotio.com/) and choose **Play the tutorial**, or follow
[this link straight into it](https://agi.monotio.com/#play/adventure-department). **Adventure
Department** is a three-room tutorial about how these games are made: you repair a picture, wake up
an actor and sort out a clerk's Priority.

![Adventure Department in Play with the CRT display](docs/media/play-crt-1.2.png)

- **Play your own Sierra games.** **Add game** takes a game folder, a ZIP or its disk images; add
  all disks of a game together. The files stay in your browser, and the app picks the matching
  interpreter for the edition.
- **Watch a walkthrough.** Verified releases replay a recorded completion on the engine. Pause it,
  scrub the timeline, or **Take control**.
- **Rewind.** Every session records itself, so you can return to any earlier moment and carry on
  from there.
- **Get help.** **Help** on the home screen and in a running game explains playing, creating and
  managing games.

## The games it plays

These editions are verified in this interpreter. The PC editions are checked with recorded
walkthroughs; the Amiga and Apple IIgs editions boot into their first room under their own
interpreters.

| Game                       | PC (DOS) | Amiga | Apple IIgs | Recorded walkthrough |
| -------------------------- | :------: | :---: | :--------: | -------------------- |
| King's Quest I             |   Yes    |       |            | Full game            |
| King's Quest II            |   Yes    |  Yes  |            | Full game            |
| King's Quest III           |   Yes    |       |            | Full game            |
| King's Quest IV            |   Yes    |       |            | Full game            |
| Space Quest I              |   Yes    |  Yes  |            | Full game            |
| Space Quest II             |   Yes    |  Yes  |    Yes     | Full game            |
| Police Quest I             |   Yes    |  Yes  |            | Full game            |
| Leisure Suit Larry I       |   Yes    |       |            | Full game            |
| The Black Cauldron         |   Yes    |       |            | Full game            |
| Mixed-Up Mother Goose      |   Yes    |       |            | Full game            |
| Donald Duck's Playground   |   Yes    |       |            | One chapter          |
| Gold Rush!                 |   Yes    |  Yes  |            | Full game            |
| Manhunter: New York        |   Yes    |       |            | Full game            |
| Manhunter 2: San Francisco |   Yes    |  Yes  |            | Full game            |
| Sierra AGI demo pack 4     |   Yes    |       |            |                      |

Sound follows the machine: emulated Paula on the Amiga, Ensoniq wavetable on the IIgs, and the Tandy
chip or PC speaker on a PC. **Settings → Advanced… → Sound chip** picks the PC one. On a phone, the
first tap or key unlocks sound and plays past the iPhone silent switch. **Settings → CRT** adjusts
scanlines and curved glass down to **Off** for exact 320 × 200 pixels. The picture fills the frame
its original monitor showed: 4:3 for a PC, IIgs or NTSC Amiga game, a little wider for a PAL Amiga.
Turn off **Settings → Original proportions** for square pixels, and choose **Full screen** under the
game to fill the monitor in browsers that allow full screen.

Two arrows pressed together walk the diagonal, as Home, Page Up, Page Down and End do; **Settings →
Advanced… → Arrow diagonals** turns that off. Mouse clicks walk the hero on the Amiga and IIgs, as
the originals did. PC games get the same: a click or tap on the picture walks the hero to that spot
and stops there, and an arrow key stops it sooner. The PC interpreters had no pointer, so
**Settings → Advanced… → Click to walk** turns this off. Connected gamepads follow the game's own
joystick controls, and on a phone, **Keys** offers function, modified letter and fire-button keys.
Amiga and IIgs games use their own palettes, fonts and status line. PC text uses this project's own
8 × 8 font, a
[pixel-for-pixel recreation of the original BIOS typeface](docs/fidelity.md#text-beyond-ascii). A
game's own AGIFONT file is used when the player's copy has one. Native IIgs menus and the Standard
File dialog, and the Hercules and composite displays, are not built yet. Fan-made games run too.
[Testing compatibility](docs/testing.md#testing-compatibility) lists the exact
editions, disk-image formats and builds.

Bring your own copies of commercial games. Fans have also made over a hundred free AGI games since
the late nineties. Find them on the
[AGI Wiki's fan release list](https://agiwiki.sierrahelp.com/index.php/Fan_AGI_Release_List) and the
[SCI Programming community's game list](https://sciprogramming.com/fangames.php?eng=agi&cat=Complete&sort=downloads).

## Make your own game

**Make a new game** offers four starts. **Starter** is a sunny clearing with a hero. **Boilerplate**
has the menus, saving and game-over code for your own rooms. **Blank** is empty, and **Create with
AI** asks an agent to begin. The game opens in **Create**. It keeps running while you edit its
pictures, characters, code, words and sounds beside it. Edits save as you go, **Update and
restart** puts them in the game, and **Undo** works across every part.

<p align="center">
  <a href="docs/media/workspace-picture-1.2.png"><img src="docs/media/workspace-picture-1.2.png" width="49%" alt="Create workspace with the parts list, running Starter game and PICTURE editor"></a>
  <a href="docs/media/logic-problems-1.2.png"><img src="docs/media/logic-problems-1.2.png" width="49%" alt="LOGIC source and Problems beside the running game"></a>
  <a href="docs/media/agent-review-1.2.png"><img src="docs/media/agent-review-1.2.png" width="49%" alt="Agent review with code differences, PICTURE previews and Apply and Reject controls"></a>
  <a href="docs/media/view-editor-1.2.png"><img src="docs/media/view-editor-1.2.png" width="49%" alt="VIEW editor with loops and cels prepared from an original project image"></a>
</p>

_PICTURE, LOGIC with Problems, Agent review, and VIEW with cels from an image. The
[media gallery](docs/media/README.md) shows more._

- [Build your first game](docs/first-game.md) makes a small adventure by hand, with two rooms to walk
  between, a key to find and a locked door.
- [The LOGIC cookbook](docs/logic-cookbook.md) has recipes to paste, and what the original games teach
  about pacing, puzzles and pictures.
- [Open an existing game](docs/existing-games.md) to see how it was made, and find help when
  something is wrong.
- [The Create workspace](docs/create.md) covers every editor, Launches, the debugger and the
  keyboard shortcuts.

## Build with AI

Connect an OpenAI, Anthropic or Google Gemini API key (including Gemini 4) and the agent becomes a
co-author. **Create with AI** plans a world from your own idea or a ready-made one and builds the
opening room while a live showreel paints the room, characters and soundtrack in real time. When you
walk into a room that does not exist yet, play pauses while the agent writes it.

![Typing EAST pauses Play while the agent writes the next room, then the hero walks in](docs/media/clip-room-generation.gif)

In Play the agent gives hints and answers questions. In Create it changes any part of the game with
you, shows previews of each change, and applies them as one History step. When an OpenAI or Google
Gemini key is configured under **Images** in **AI settings**, the agent can also generate and trace
real AGI pictures with 2.5D depth priority and slice VIEW cels automatically, alongside reference art
and cel-sheet tools in the editors. Requests go from your browser straight to your provider and are
billed to your account; each task has a budget you can change. A task that stops or fails keeps its
work, ready to continue, and a task in a game's Agent also survives a closed page. Keep the page open
while **Create with AI** or a new room is being made; the browser asks before you leave it.
[Building with AI](docs/ai.md) covers templates, reviews, budgets and privacy.

## Save and share

Games, saves and history live in your browser, and the app asks the browser to keep them once your
first own game is saved. Safari can still delete them after seven days of Safari use without a visit
to the site, so keep a Project file as your backup. The game's own Save and Restore keep their files in the app.
**Settings → This game → Save files…** imports and exports original `.SAV` files for every build except the 2.001 booter, including DOS `KQ1SG.1`, Amiga and Apple IIgs saves. The app also saves as you play, so **Resume** picks up
where you left off.

| Settings → This game → **Download…** | What you get                                                                                                                                                                                               |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Project file**                     | A private backup ZIP of your last update and editable drafts, with available chats, images, sources, world notes, tests, map, history, saves and autosave. Check the backup report for limitations.        |
| **Playable game**                    | The one to share: a ZIP of standard Sierra AGI files to play in original Sierra interpreters or modern engines, with automatic detection and one-click Agent sealing if any exit leads to an unbuilt room. |
| **Source files**                     | The playable game with its LOGIC, words and objects as text, for git and other AGI tools.                                                                                                                  |

Downloads are named after the game. Each ZIP opens again with **Add game**, in any browser, with AI
rooms off until you turn them on. Only the Project file holds your drafts, for you to go on with.

## Thirty years later

Around 1996, **Lance Ewing, Peter Kelly, Martin Tillenius** and I worked on **MEKA**, an early
fan-made AGI interpreter. I was **Joakim Möller** then. We traded discoveries about how Sierra's
adventures worked.

On 3 September 2026, Greg Brockman closed an OpenAI briefing with
[“Welcome to the AGI era.”](https://www.axios.com/2026/09/03/openai-astra-gpt-6-agi-brockman) I took
him at his word. With OpenAI's
[GPT-6 Astra](https://developers.openai.com/api/docs/models/gpt-6-astra) in Codex, I went back to
AGI to rebuild the engine, and to let an agent change the game while I was playing it. Now I can ask
for an alligator in the moat, and the agent rewrites the game's own bytecode to put it there. Thirty
years on, that is still a very cool thing to be able to do.

**Peter Kelly's [agi-re behavioral specification](https://peterkelly.github.io/agi-re/spec/) is the
foundation of this independent implementation.** It documents the formats, observable behavior and
interpreter versions, and is published under
[CC0](https://github.com/peterkelly/agi-re/blob/main/LICENSE). Thank you, Peter.

## Checked against the originals

Every Sierra AGI game shipped with its own build of the interpreter, and the builds do not quite
agree. The 22 original builds we read run as 18 profiles, because a few builds behave
like a sibling build and share its profile. Police Quest's PC build 2.903 is one of them: it behaves
like 2.917 on everything verified, so `EQUIVALENT_BUILDS`
[maps it to the 2.917 profile](docs/fidelity.md#equivalent-builds-and-the-pc-booter). On a PC, a wandering guard whose countdown runs out walks 256 more steps before he turns; on
an Amiga he turns every 7 to 51 steps. Details like that decide whether a puzzle is fair, so the
engine keeps them.

Sometimes a game needs more than the specification says, or builds disagree. Then the original
interpreters' machine code was read, and often run with controlled inputs. That covers PC builds
2.089 to 3.002.149, the Amiga and the Apple IIgs. Each finding is written down with its evidence and
held in place by a test. Some gaps remain: the fidelity notes'
[coverage table](docs/fidelity.md#coverage) lists the evidence behind each aspect and what is still
missing. The evidence so far comes from the original programs and from comparisons under the MAME
emulator; nothing has been measured on the original machines yet. Full-game walkthroughs of thirteen
games replay keystroke by keystroke.
[Interpreter compatibility](docs/fidelity.md) tells the whole story.

The engine is a TypeScript AGI interpreter with no runtime dependencies. It reads AGI v2 and v3
games, including the Amiga and Apple IIgs layouts, and runs in a Web Worker. Games made in the app
are standard AGI 2.936 bytecode with no custom opcodes.

## How it's built

Coding agents build this project, alongside the agent inside it, and the repository checks the work
of both. [AGENTS.md](AGENTS.md) is the working agreement every contributor follows, person or agent.
The in-app agent can only call the tools on its session's [allowlist](src/agent/tools.ts), and the
assembler and resource checks validate everything it writes. A model mistake that recurs becomes a
[stored eval case](evals/fixtures/bad-cases/write-picture-source-y168.json) that replays offline on
every check.

`npm run check` is the gate: typecheckers, linters, structural rules, the engine and app tests and
the stored evals. CI adds Playwright in Chromium and WebKit. [Architecture](docs/architecture.md)
maps the code, and [Contributing](CONTRIBUTING.md) explains each check. The
[LOGIC language server](docs/editor-setup.md) gives any LSP editor the same code intelligence as the
LOGIC editor.

## Run it yourself

Install Node.js 22.22 or newer, then:

```bash
npm ci
npm run dev
```

Open `http://localhost:5199/`. `AGI_DEV_KEYS=1 npm run dev` pre-fills AI settings on `localhost`
from `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` and `GEMINI_API_KEY` in your environment. The site needs
a connection to load; exported games play offline in any compatible interpreter. The
[documentation index](docs/README.md) lists the guides, including [self-hosting](docs/hosting.md)
with your own game catalog and optional cover images.

## License

The engine, authoring tools, browser shell and original project assets, including the Adventure
Department tutorial, use the [MIT license](LICENSE). The bundled UI fonts use the
[SIL Open Font License 1.1](app/public/fonts/NOTICE.txt), with attribution in [NOTICE](NOTICE). The
icons are a hand-picked [Lucide](https://lucide.dev) set under
[ISC and Feather MIT notices](app/public/licenses/lucide.txt). Dependencies and imported games keep
their own licenses, and no commercial game assets are part of this repository. A game without a
declared license keeps an unknown license in its exports.
