# Feature list

A from-scratch TypeScript rebuild of Sierra's Adventure Game Interpreter, with a game-making
workspace and an AI co-author, running in the browser.

**Play:** [agi.monotio.com](https://agi.monotio.com/) · **Source:** [README](../README.md) ([MIT](../LICENSE))

## Play

- **Your own games.** Add a game folder, a ZIP or disk images (`.img`, `.ima`, `.dsk`, `.td0`, `.adf`, `.po`, `.2mg`). Files stay in your browser.
- **Sierra's AGI games and fan games.** AGI v2 and v3, including the Amiga and Apple IIgs layouts. See the [verified game table](../README.md#the-games-it-plays).
- **Thirteen games finished start to end.** Recorded walkthroughs replay King's Quest I–IV, Space Quest I–II, Police Quest I, Leisure Suit Larry I, The Black Cauldron, Mixed-Up Mother Goose, Gold Rush!, Manhunter: New York and Manhunter 2: San Francisco keystroke by keystroke, plus one chapter of Donald Duck's Playground.
- **Watch a walkthrough, then take over.** Pause, scrub the timeline, and choose **Take control** at any point.
- **Rewind.** Every session records itself. Return to any earlier moment and carry on from there.
- **Resume.** Autosave picks up where you left off, beside the game's own Save and Restore.
- **Links to games.** A link to a game in the site's own list adds it and starts playing.
- **Adventure Department.** A three-room playable tutorial about how these games are made: repair a picture, wake an actor and sort out a clerk's Priority.
- **CRT display and full screen.** Adjustable scanlines and curved glass down to **CRT: Off** for exact 320 × 200 pixels, original monitor proportions or square pixels, and a **Full screen** button under the game.
- **Keyboard, mouse, touch and gamepads.** Two arrow keys pressed together walk diagonally (**Settings → Advanced… → Arrow diagonals**), clicking or tapping the picture walks the hero there on PC as well as Amiga and IIgs (**Settings → Advanced… → Click to walk**), connected gamepads follow joystick controls, and phone play offers an on-screen pad with function and modified keys plus first-tap sound unlock (playing through the iPhone silent switch).

## Built against the original interpreters

- **22 original builds read, running as 18 profiles.** PC 2.001 to 3.002.149, Amiga and Apple IIgs. The app picks the profile that matches the edition.
- **Machine code as the reference.** Where the [agi-re specification](https://peterkelly.github.io/agi-re/spec/) is silent or builds disagree, the original routines were decoded and often run with controlled inputs.
- **Differences that change play are kept.** A wandering guard whose countdown runs out walks 256 more steps on a PC and turns every 7 to 51 steps on an Amiga.
- **Published findings.** [Interpreter compatibility](fidelity.md) records build, binary hash, addresses and conclusions across over 8,000 lines, with a [coverage table](fidelity.md#coverage) per aspect and platform.
- **Paula, Ensoniq, Tandy and PC speaker.** Sound follows the machine, modelled from the original drivers and cross-checked against the originals under MAME.
- **Each platform's own presentation.** Palette (including EGA and CGA RGB on PC), font, status line, dissolves and display proportions: 4:3 for PC, IIgs and NTSC Amiga, wider for PAL Amiga, with square pixels as an option.
- **Native and optional click-to-walk.** Amiga and Apple IIgs games use the interpreter's native click-to-walk; PC games offer optional host click-to-walk (**Settings → Advanced… → Click to walk**) that leaves PC object records and exported `.SAV` files authentic.
- **Recreated bitmap fonts.** Pixel-for-pixel recreations of the Tandy 1000 SX BIOS typeface on PC and Topaz 8 on the Amiga. A game's own `AGIFONT` is used when your copy has one.
- **Original save files.** **Settings → This game → Save files…** imports and exports original `.SAV` files (DOS, Amiga and Apple IIgs) for every build except the 2.001 booter.

## Make games

- **Edit beside the running game.** Pictures, characters, code, words and sounds open next to the stage. See [The Create workspace](create.md).
- **Update while you play.** **Update** changes the running game where it stands, and starts the room again only when your change needs it. A source error leaves the last working build running.
- **Endless loops are named.** When a LOGIC repeats forever, the game stands still and a note names the LOGIC, so you can fix it.
- **Open an existing game.** LOGIC and PICTURE resources disassemble into editable source. LOGIC re-assembles to the same bytecode.
- **Four ways to start.** **Starter**, **Boilerplate**, **Blank** or **Create with AI**. The template is ordinary code you can change or replace.
- **Plain AGI output.** Authored games are standard AGI 2.936 bytecode with no custom opcodes.
- **Undo across every part.** Drafts autosave. **History** shows what each version changed, and restores the whole game.
- **Create on a phone.** The picture or the code gets most of the screen, with the tools under your thumb.
- **Launches.** Save a room start with chosen flags, variables, item locations and fixed random numbers to replay a scene or puzzle repeatedly.
- **Debugger.** Breakpoints in LOGIC, step over, into and out, watches, call stack and variables.
- **Game tests.** Store checks as project documents. Write one before the room exists and it reports what is missing.
- **World map.** Plan rooms, their exits and **What happens here** on a map beside the running game, and let the agent build them. Keep Playing notes for yourself; the agent does not read them.
- **Game state.** Name flags and variables.

## Editors

- **PICTURE:** Visual and Priority planes as an editable list of vector commands. Lines, fills, brushes, groups and draw order, with a stand-in that shows who stands in front of what. Trace an uploaded or AI-generated reference image behind the art.
- **VIEW:** Pixel tools, loops and cels, mirrored loops and live previews. Cut cels from a cel sheet and preview them on the running hero.
- **LOGIC:** Completion, hover documentation, go to definition, a Problems panel, and guided actions for rooms, doors, sentences, things to pick up and sounds. Many spellings of AGI Studio and WinAGI work too.
- **SOUND:** Three voices and noise in a grid or tracker, with native ticks, divisors and attenuation in view. Import MIDI and SN76489 VGM; export MIDI with per-note pitch bends that play each chip divisor's exact frequency.
- **WORDS and OBJECT:** Test sentences with the game's parser, see commands that missed during playtests, and edit the inventory.

## AI co-author

- **Live Genesis showreel.** Watch planned rooms, animated VIEW characters, LOGIC snippets, an opt-in 4-channel SOUND preview and stroke-by-stroke EGA room art as **Create with AI** builds your adventure.
- **Rooms that appear as you walk.** Walk into an unbuilt room and play pauses while the agent writes it, then the hero walks in. The setting is per game.
- **Change the game while you stand in it.** Ask for an alligator in the moat and the agent rewrites the game's bytecode to put it there.
- **Real AGI resources and autonomous AI art.** The agent writes logic, vector pictures with priority and control lines, animated views, vocabulary, inventory and sound. With an **Images** key configured in **AI settings**, it can also generate raster art with OpenAI or Google Gemini (including Nano Banana 3 native transparency), vectorize scenes with 2.5D depth priority and build a four-direction walk from one sheet of artwork, alongside reference-art and cel-sheet tools in the editors.
- **See every change, take any back.** Each change goes in as one History step, with previews of pictures, frames, sounds and source differences. **Undo this** takes it back and **Redo** brings it again. Turn off **Apply changes automatically** to review each change first.
- **Work that survives interruptions.** A task that stops or fails keeps its edits, with **Continue** and **Discard**, and a task in a game's Agent also survives a closed page. **Create with AI** and rooms made as you walk need the page to stay open; the browser asks before you leave it.
- **Animation review.** Play both versions of a VIEW in sync, step through poses and overlay cels before applying an edit. Answers to questions asked during the edit stay in the conversation after review.
- **Self-checking handover.** Compiler messages, rendered previews, playtests and stored game tests run before handover. A failing test needs a stated reason before the agent can finish.
- **Bring your own key.** OpenAI, Anthropic or Google Gemini (including Gemini 4), called straight from the browser with no backend server. Each task has a budget you set and shows what the provider reports as spent. See [Building with AI](ai.md) and [Security](../SECURITY.md).
- **Hints in Play.** Ask for help or a clue. In Play the agent reads the game and leaves it untouched.
- **A public benchmark.** [Genesis](../evals/benchmarks/genesis/1.0.0/README.md) gives five models the same briefs and publishes every run, its cost and the game, from three cents to two dollars a game.

## Open and hackable

- **Zero-dependency engine.** Runs in a browser Web Worker or Node, with host access injected.
- **LOGIC language server.** `agi-language-server` gives any LSP editor the same code intelligence as the app, including project-wide rename. See [Editor setup](editor-setup.md).
- **Exports.** A private **Project file** can carry unfinished drafts to another browser. A **Playable game** ZIP shares the last update as standard Sierra AGI files. **Source files** adds its LOGIC, words and objects as text, for git and other AGI tools. If compiled bytecode exits point to unbuilt rooms, the Download dialog names them and offers **Ask Agent to seal unfinished exits**. Every ZIP opens again in any browser, and exported games play in original Sierra interpreters or modern engines.
- **Self-hosting.** Host the static app and publish your own game catalog, with optional cover preview images. See [Hosting](hosting.md).
- **Probe tools in the repo.** Scripts to inspect original interpreter routines and compare frames and audio under MAME, using game files you supply locally.
- **Test suite.** Over 700 unit test files, over 300 browser specs in Chromium and WebKit, and 47 stored AI failure cases that replay offline.
- **MIT, with no commercial game assets.** Bring your own copies of commercial games.

## Not built yet

- Native Apple IIgs menus and the Standard File dialog.
- Hercules and CGA composite displays.
- Full playthroughs on Amiga and Apple IIgs (six Amiga games and Space Quest II on IIgs are verified to boot into their first room).
- Measurements on real hardware (evidence so far is decoded original binaries and MAME cross-checks).

## Thanks

Built on Peter Kelly's CC0 [agi-re specification](https://peterkelly.github.io/agi-re/spec/). Not affiliated with Sierra or its rights holders.
