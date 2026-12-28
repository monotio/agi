# Changelog

Changes follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Released notes are also available on [GitHub Releases](https://github.com/monotio/agi/releases).

## [1.3.8] - 2026-12-28

This release gives the World map a place of its own in Create, where you plan your game
room by room while it runs.

### Changed

- **World map** opens as a tab in Create, beside the running game. Click a room to see its
  card: its name, **What happens here**, its exits and your notes. Double-click it to open
  its PICTURE.
- Rooms that you have planned stand among the others in the parts list, marked
  **Planned**, until they are built.
- Names, exits and **What happens here** are part of your game now. A change to them is
  saved at once, and **Undo** takes it back. You can go on planning while the game runs
  and while the Agent works.
- What you write in **What happens here** is the first thing the Agent reads when it
  builds that room. Your own notes are now called **Playing notes**, and the Agent no
  longer reads them. Copy what it should build from into **What happens here**.
- In Play, the World map shows the rooms you have found, the ways between them and your
  Playing notes. "Travel to this visit" and "Watch from here" are gone.
- The Agent can change a game that has planned rooms which are not built yet. It still
  connects the exits of the rooms that it builds.

### Fixed

- A Project file opens even when one of its saved positions no longer fits the game. The
  message says which one was left out.
- When a text on the World map could not be saved, or another change took its place, what
  you typed stays in its field.
- The World map no longer draws an exit from every room to the first one.
- A finished AI room has no **Stop** while it goes into your game. Stop threw the room away.
- You can leave a game that another tab changed, also after you used the Agent. Only
  **Discard** let you out.
- When the page closes right after you delete a part that an unsaved change still uses,
  both are there when you come back.
- A flag name that **Undo** took back no longer stays in the list of what opens a door.

## [1.3.7] - 2026-12-27

This release lets you and the Agent build at the same time, and it keeps your work
when the browser cannot save it.

### Changed

- You can keep building while the Agent works. Its changes go in beside yours, and
  **Undo** takes them back. If you both changed the same line, you see both versions
  and pick one.
- A dot on the **Agent** button says when a change waits for you. A change that waits
  for **Apply** follows your later updates, so the Agent need not start over.
- Play says when your browser could not save a change to the game, such as a finished
  AI room, with **Retry** and **Download game**. The page asks before it closes while
  something is not saved.
- When the browser has no space left for your changes, the game stays open in its tab
  until they are saved, also when you open it in another tab.
- A Project file that you download in Create starts where you were in Play, also after
  an Update.

### Fixed

- When the browser has no space for a finished AI room, the next room waits without a
  paid request, and **Retry** still saves the first. **Retry** also adds a room when the
  game was slow to answer.
- AI no longer starts a room that your game could not save, or one from the World map
  while the hero waits for a room at a door.
- A room from the World map, a change to the plan or a reference picture no longer lands
  in the next game when you switch games while the Agent is still loading. The room is
  also kept when the first change to a ready-made game makes your own copy.
- A finished AI room keeps its Launch when you changed the World map meanwhile, and a
  Launch that you change while the room goes in no longer removes it.
- A finished AI room no longer waits or changes its flag because of a new word, a
  variable written as `%v0032` or a damaged LOGIC.
- When you change the plan on the World map, a Launch or a room that you or the Agent
  added meanwhile stays, and the map shows changes to the plan at once.
- An older tab that wakes up or closes no longer writes over World map notes and places
  that you changed in a newer tab.
- World map notes and places stay with your own copy when your first change to a
  ready-made game makes one.
- An imported game opens in Create again after you added a Launch to it. Its rooms and
  LOGIC were missing from the list after a reload.
- A game downloads again after you record a test in a ready-made game. It said that the
  game kept changing.
- The cursor stays on its line in LOGIC and Notes when a change goes in above it, such as
  one from the Agent.
- Undo still goes back one step at a time when a VIEW, a SOUND, Words or Objects changed
  together with another part.
- When the browser cannot read the timeline, Undo rewind says so and you can try again.
- When you add a sound to a command that already has an answer, the preview shows the
  lines that go into the LOGIC.
- `+` beside PICTURES, VIEWS or SOUNDS no longer takes the number of a part of an
  imported game that cannot be read.
- On a phone, Parts stays open when you tap it before the editor has loaded.
- The lists of keys no longer name ⌘W or Ctrl+W for closing an editor, because the
  browser closes the whole tab with it. Press Delete on the focused tab, or use its ×.

## [1.3.6] - 2026-12-26

This release lets you build with fewer questions and fewer restarts. Undo takes
back every step, also the ones the Agent made.

### Added

- The Agent's changes go into your game by themselves, and **Undo this** beside a
  message takes them back. Turn off **Apply changes automatically** in the Agent's
  settings to see every change first.
- AI settings open while the Agent works. The current task keeps its model and
  budget.
- **Answer a sentence**, **Sound when…**, **Thing to pick up**, **Door** and the
  other ready-made forms work in games you import, and a form says when another
  line can already answer the sentence. A form also works while another LOGIC is
  half typed.
- LOGIC warns about a `said` that can never be true, and about a plain number
  where a command reads a variable, such as `cycle.time(o3, 5)`. Both have a quick
  fix.
- The game names a LOGIC that never lets it go on, instead of standing still.

### Changed

- **Update** puts your changes in the running game where it stands: the hero, an
  open message and the music stay as they are. The room starts again only when your
  change needs it. Going back to Play keeps your moment in the same way. **Update
  and restart room** is in the button's menu.
- A room, picture, view or sound can take a new number while the game uses it. The
  hero and everything that lies in a room follow it to its new number.
- When a game stops on an error in Create, you stay in Create. A note names the
  LOGIC, the line and what was missing. In Play, Home says it in plain words.
- Undo goes one step back and Redo the same step forward, also when the Agent made
  one of the steps. While you type, a step is one correction instead of everything
  you wrote, and the screen shows the part that changes.
- Deleting a room or a part, removing a picture item or a cel, **Discard changes** and
  other steps that Undo takes back no longer ask first. A deletion asks only when it
  holds edits that your game does not have yet.
- A room can be deleted although a LOGIC picks its rooms by a variable, as every
  original game does. Problems says where to look.
- A breakpoint stops the game wherever its dot stands, also after an Update, a
  reload, a game test or a visit to Play. A game you open again stops there too,
  and **Disable breakpoints** turns the dots grey.
- The timeline keeps many more Updates, because it stores only what each one
  changed.
- A game that the browser does not recognize plays at once.
- Downloads and questions to the game try again by themselves.
- Home continues your own game after you change it, and **Edit** brings back the
  parts you had open.
- **Help** opens on Creating in Create and on Playing in Play.
- In Words, a click selects a word instead of removing it.

### Fixed

- A hero who would arrive in a door now comes in beside it, instead of going to and
  fro between two rooms. A door may cover the spot where its room starts the hero.
- A room that AI makes goes in beside changes you made meanwhile. If both changed the
  same part, or both use the same flag, the room waits or takes another flag.
- A room that AI makes while you play an imported game is saved. It could be gone after
  a reload, without a word.
- A room that AI makes from the World map waits with **Retry** and **Discard** when
  the browser has no space to save it, or the game's files cannot be read. Saving
  AI settings no longer drops it.
- **Start over** no longer ends a room that AI makes or that waits for you.
- A door that follows a picture item moves with it.
- Your own edit stays when the Agent changes the same lines, until you choose. Undo and
  Redo keep working while it waits. A new change ends Redo, also when the Agent makes it.
- A change that the Agent makes while you press **Update**, or while another game opens,
  is kept.
- Replacing one answer in an imported room no longer changes another one that shares
  its message.
- Create opens a game again whose World lost its facts and quests, which could happen
  when you restored an older version while an edit of the World waited.
- When several tabs open one game at the same moment, only one of them has it.
- Leaving a game while its Agent still loads no longer makes a copy of the ready-made game
  that you open next.
- A download always holds one version of your game, the last one that was saved.
- When the browser cannot read a game, **Play**, **Start over** and **Remove** stop and
  say so. **Play** could start such a game from the beginning, and Home could call it
  damaged.
- The ready-made forms no longer give a new picture or sound a number that something
  else in an imported game already has.
- When a request to the AI is lost on the way, the total shows a plus sign, because
  the lost one may cost something too.
- Removing the AI key that a task uses stops that task, also after you chose another
  provider.
- Exit asks once when a game cannot be saved, and offers **Download game** first
  when it never was.
- A name or a number you are still typing is kept when the tab closes.
- A new word that AI adds with a room works at once, also when you were in Create before.
- When a game asks for text on a phone, the screen says how to type.
- A menu or a field that you go to while the game gets ready for Play keeps the cursor.
- The Agent button's tooltip names your own keyboard's keys.

## [1.3.5] - 2026-12-25

This release makes Create easier to start with, easier to read and easier to use
on a phone.

### Added

- **Thing to pick up** adds an object to a room from one form: its picture, its
  words and what the game says. An object that nothing shows in its room offers
  **Show it in the room…**.
- LOGIC reads more of the spellings of AGI Studio and WinAGI, such as `v30 += 5;`
  and `#define` names for actors, objects, messages and strings.
- LOGIC says what to do about a mistake, on the line where it is, and warns when a
  number is divided by zero.
- **Source files** is a third download: your game with its LOGIC, words and
  objects as text, for other AGI tools.
- Claude Opus 5.6 and Claude Sonnet 5.6 are in AI settings, and GPT-6.3 Astra takes
  the place of GPT-6.2 Astra. The model you chose stays yours.
- **Remove** takes a saved AI key out of the browser, in every open tab at once.
- A finger can draw in the PICTURE editor.
- When a player walks to a room nobody has built, the game says so and offers
  **Go back** and **Start over**.
- Help covers the whole editor, and the first-game guide builds a whole game.

### Changed

- With a part open, the game and the parts list stand on one side and the editor
  has the rest of the window, also on a tablet held sideways.
- On a phone, Create has one row for the game and one for the tabs. Upright, a
  PICTURE takes the whole width with the tools below it. Sideways, it stands
  between its tools and its colours.
- The PICTURE editor has one bar and one colour row with every colour and
  priority. The picture stays still while you change tool, colour or item, and
  Focus is remembered from one PICTURE to the next.
- **Create with AI** starts on your own idea and gives the form back when a build
  fails.
- Claude starts with Claude Opus 5.6. A Claude model you saved before stays.
- The Agent chat offers requests that fit the open game, says when a change waits
  for **Apply**, and says what to do when a task stops.
- A reply that crosses the budget is used before the Agent pauses.
- With a game open in two tabs, the newest tab gets everything the older tab had,
  also a task in the Agent chat. The older tab offers **Take back**. While AI
  makes a room, the tab it is made in keeps the game.
- Home’s main button continues a new game you have not played yet, and your own
  games offer **Edit**.
- The browser’s Back button leaves a game for Home and saves first. While AI makes
  a room, Back and the arrow stay in the game and say why.
- Tab goes to the game in Create, as in Play. Shift+Tab leaves the game.
- A new object starts nowhere until you give it a place.
- In PC games, a click closes the Inventory when it only lists what you carry.
- A downloaded Project file is about a third of its former size.

### Fixed

- A condition that asks for the same sentence twice answers the first time. Your
  LOGIC keeps its old behavior until you change it.
- PC games no longer show stray backslashes, such as those in the newspaper of
  Police Quest 1.
- The window that shows an item stands in the middle of the screen.
- Timelines recorded while an item window was open play again.
- King’s Quest IV’s notes fade as slowly as in the original.
- Breakpoints stop in games with many words and in a LOGIC nobody has edited, and
  a new breakpoint works without a restart. They stay when the game is updated or
  restarted, and an update can add a new word while one is set.
- A **Door** drawn at the edge of the picture, or up at the horizon, opens for every
  hero. A box behind a wall is refused with a sentence that says so.
- A game can be removed when the browser is full, also in Safari.
- A large project comes back whole from its download.
- The first letters you type after a command are kept.
- A SOUND made in the Sound editor can be deleted.
- Words and art waiting in the Agent chat are still there after you leave the game
  or open it in another tab and choose **Take back**.
- Leaving a game asks first when neither your place nor the timeline can be saved.
- A room that AI makes from the World map offers **Continue** and **Discard** when it
  pauses.
- With the Agent open, **Play** in a new game shows its first room at once, never an
  empty stage.
- A refused Update says why, also when no editor is on the screen. **Go to error**
  shows what is wrong, right below the mistake.
- On a phone, messages in the PICTURE and VIEW editors no longer cover the buttons.
- Update still works when a part of the app cannot be loaded.
- A new game that the browser could not save says so and offers **Download game**.
- A task’s budget also pauses it when an older Claude model answers after a refusal.

## [1.3.4] - 2026-12-24

This release is about not losing work.

### Added

- A stopped, failed or reloaded Agent task keeps its work, and **Continue** goes
  on where it was. When the browser cannot store it, a notice says to keep the
  tab open.
- An undone Agent change says **Undone** and offers **Redo**; these replace
  **Restore to before this**.
- A new AI key is checked when you save it. A wrong key for a provider you do not
  use is left out and does not stop the others.
- A link to a game in the site’s list adds it and starts playing.
- Help links to the project’s guides and says where games are kept.
- After you save your first game, the app asks the browser not to delete your
  games when it clears space.
- When a script in a game (a LOGIC) never finishes, the rest of the app keeps
  working. A note names the LOGIC, so you can fix it or restart the game.
- When the game and your unsaved edit both changed a part, both changes are kept
  if they are on different lines. If they are on the same lines, you see both
  versions and choose one. An Agent change that clashes with your edit asks first.
- A notice with **Reload** appears when a new release is out or part of the app
  fails to load. Reload saves your work first, and stays when it cannot save your
  place in the game.
- The site has its own page for a wrong address, and describes itself to search
  engines and link previews.

### Changed

- Downloads are named after the game, and the Download dialog says which file to
  share.
- An opened Project file starts a new Agent chat; its earlier chats stay in the
  list.
- Opening **Generate** no longer changes the budget of an Agent task that is
  running.
- With a game open in two tabs, **Take back** in the older tab saves that tab’s
  edits, then opens the game as it was last saved.
- **Make it a room** no longer shows on a PICTURE that a room already uses.
- The VIEW palette fits under the canvas on a phone, drawing tools show their
  whole icons, and **Insert here** moved to an item’s ⋯ menu in the PICTURE
  editor.

### Fixed

- Older Claude chats keep working after an app update.
- After you repair a LOGIC that never finished, Play returns to the moment you
  opened Create and runs the room’s LOGIC again.
- The **Download unsaved edits** ZIP lists the parts you had deleted.
- **Reload** for a new release stores your play history first.
- A project with unsaved edits stays editable when another part of the game has
  changed, and after an interrupted **Change number** and a later save.
- A Project file includes your unsaved edits. It names any it leaves out because
  you still have to choose between two versions.
- An edit left by a closed tab can be downloaded or discarded.
- Typing the moment a game opens in Create no longer replaces an unsaved edit from
  your last visit.
- An edit made while a game closes is saved. If the browser refuses it, the game
  stays open and says so.
- When a game stops on an error, such as an exit to a room nobody has built,
  **Resume** opens your progress from before the error.
- **Undo** and **Redo** pressed while an update saves now run after it.
- Opening Create while the game is saving keeps the last moments of play.
- Create opens games that list a few missing resources, such as King’s Quest IV.
- The Agent can finish its work in a game that lists a missing LOGIC, such as
  Space Quest II.
- When you press a key the game has not read yet and type on, the letters keep
  their order.
- In LOGIC, **Add** uses what you typed a moment ago, and Tab in **Answer a
  sentence** goes to the reply first.

### Security

- Provider error messages no longer carry an API key or account name.
- Every imported game starts with **AI rooms** off. The Agent writes missing rooms
  only after you turn that on, so a file cannot spend your budget on its own.
- A small damaged VIEW or LOGIC file can no longer use up the computer’s memory.

## [1.3.3] - 2026-12-17

Project export reliability, AI authoring ergonomics, and a 13-inch laptop UX refresh across Home, Play, and Create.

### Added

- Collapsible sections in the Create Parts sidebar with `ROOMS` first, a `Find part…` quick-open trigger, a desktop `Parts` toggle (`⌘B` / `Ctrl+B`), and `GAME STATE` collapsed by default.
- Direct `All cels` and `+ Loop` controls in the View editor at laptop widths, plus a `Done` action on the contact sheet.
- Keyboard shortcuts sheets for LOGIC and Sound editors, and `⌘I` / `Ctrl+I` to toggle the Agent panel in Play mode.

### Changed

- Create mode defaults to Side-by-side (`38%` game / `62%` editor) at `1200 px` and wider, remembers separate split sizes for Side-by-side and Stacked layouts, and auto-folds Parts when Agent opens below `1440 px`.
- Merged secondary actions (`Change number…`, `Format document`) into the tab bar’s `More actions` menu so `Sound` and shared `LOGIC` tabs no longer reserve an empty second toolbar row.
- Compacted chrome across Home, Play, Picture, View, Sound, Words, Objects, Messages, Debug, History, and Settings so primary shelves, canvases, piano roll, and controls fit comfortably on `1280×720` screens.
- Improved AI authoring tools and prompts: documented the 9-checkpoint `captureTicks` cap, returned the `# Priority` summary from `generate_picture_art`, guided `write_view` for small props under 14 px, and synced template titles when switching templates in Create.

### Fixed

- Fixed Project downloads failing on AI-generated games with `"Project reconstructed size exceeds content budget."`: PNG outputs now use lossless DEFLATE compression, exporting losslessly recompresses eligible previously stored uncompressed PNGs, and the reconstructed content budget was raised for generated projects.
- Fixed a close-and-reopen race in the Play Inspector, prevented `⌘↵` / `Ctrl+Enter` from inadvertently triggering Agent approval, and fixed the blank Keyboard Shortcuts dialog in LOGIC and Sound editors.
- Fixed Picture editor toolbar wrap detection, revealed the Stand-in readout on `Items`, teleported the drawing-color picker so it stays unclipped, kept zoom controls visible in narrow status bars, and kept the guided `Add` popover and remix notice clear of editor controls and the status bar.
- Fixed multi-row sprite-sheet slicing to prefer the nominal grid before gutter fallbacks, removed an unused View grid row, fixed the stretched Launch hero preview canvas, and fixed a Parts sidebar hover/focus layout shift that could swallow clicks on neighboring rows.
- Fixed the workspace splitter width beside the Agent drawer, `TableEditor` diagnostic row focusing, and an inactive `Generate` button in the Picture trace panel.

## [1.3.2] - 2026-12-16

### Added

- Compare the current VIEW with the Agent’s proposed changes before applying
  them. Play both loops side by side, step through cels, or overlay the two
  poses to spot shifts in movement. Focusing a cel pauses playback.
- A private Project file can carry unfinished edits to another browser.
  Open the copy in Create to continue editing. The game still plays your
  last update, and Playable game downloads leave out the drafts.
- On PC games, click a message, object description or priority screen to
  dismiss it. The first click on an unfocused game only gives it focus.

### Changed

- New Starter and Boilerplate games include Inventory, Pause and sound
  controls in the menu. When the player dies, the room freezes and the
  game keeps the menu, keyboard shortcuts and recovery commands available.
- The Agent can build a four-direction walk from one image. Its previews
  show how cels line up in the game and flag large changes in width.
- A game test can check an exit into a planned room before you build it.
  The game must accept each command, use every queued reply and request
  the expected room. Repeating a command counts only if the game accepts it again.
  Any steps inside it still need the room to exist.

### Fixed

- Answers to questions sent during an edit now appear alongside the changes
  and stay in the conversation after review. If a follow-up fails or stops
  before finishing, the Agent preserves the last validated proposal and
  requires manual review instead of auto-approving.
- Generated four-direction sheets slice along clear row and column gutters
  when poses drift slightly across thirds, and opaque cels keep small
  details inside the artwork.
- Opening Agent while switching to Play now waits for the game and opens Ask.
- Changing a flag number and switching it on right away keeps both edits.
  Renaming a room keeps pending Launch edits. Running a Launch and undoing
  an edit both wait for those changes to save.
- Closing AI settings keeps the cursor in the Agent if you’ve started typing
  a message. On phones, Type becomes available as soon as the game can take
  a command.
- Home keeps the download dialog open when a download fails. A successful
  backup also tells you if the browser could not save the latest edits locally.
- Project files keep named Agent chats and pending reviews. Reviews and
  project history can share a single copy of a large image. Downloads
  check the limits on archived conversations and game details before
  saving the file. Home warns when it cannot confirm another tab’s edits.
- Closing a remix as it opens keeps your draft. If you already edited
  the same part in the remix, those edits take priority.
- Backups and reopened projects keep the same world edits after a number
  change. Moving a draft checks both numbers for edits from another tab.
- Newer command edits stay intact when late parser updates arrive, and typing
  works immediately after Start over and Restore.
- Starter characters stop walking in place when they reach a wall.
- In new Starter and Boilerplate games, the key that triggers a death leaves
  the recovery instructions visible. Esc opens the menu even if the room
  had turned it off.
- A sprite crossing text no longer hides an entire letter when it covers
  only part of it. The visible portions survive saving and reopening.
- Text typed over a sprite stays visible in a prompt. History can still
  replay older recordings that covered an entire letter.
- Keyboard users can move between the Sound editor’s Grid and Tracker tabs.
  Pressing Space on Help opens the explanation and Esc returns focus.
- Quick open moves keyboard focus from Game command into the picture or
  animation editor. If you start typing or move to Parts while the editor
  loads, focus stays where you put it.
- Pressing Enter on an editor tab keeps the arrow keys working in the tab list.

## [1.3.1] - 2026-12-15

Foundation, reliability, and Studio crafting polish release preparing the codebase for 1.4.

### Added

- Shared UI primitives (`UiBanner`, `UiInput`, `UiSheet`, `UiTabs`, `UiPopover`,
  and inline `UiDisclosure` variants) across Home, Play, Inspector, and Studio,
  with unified 2 px keyboard focus rings and documented Comfortable (40 px) and
  Compact (32 px) control densities in the UI gallery.
- Piano-roll note editing cues in the Sound editor: hover highlights, a visible
  right-edge resize handle (`ew-resize` / `grab` cursors), dragging a note body
  to move pitch and beat while auditioning pitch changes, dragging the right
  edge to change length, `Escape` gesture cancel, and holding `Alt`/`Option` to
  bypass grid snap.
- Direct **Add flag** and **Add variable** controls inside the **Game state**
  tab so builders can add named state without leaving the page.
- Repeatable `scripts/ci/tools.py refresh-durations` command and duration-balanced
  phone shards (`scripts/ci/phone-durations.json`), plus browser-matrix skipping
  for pure eval, lane, and skill tooling changes.

### Changed

- Consolidated opening game inspection into the main engine worker (removing the
  duplicate `preview.worker.ts` bundle), lazy-loaded built-in template briefs and
  history tape storage, deferred `TransportBar` and print-only agent logs, and
  pruned retired legacy CSS (`.ui-button`, `--ui-*`). With gzip compression,
  startup downloads fell by about 90 kB for workers, 2 kB for CSS and 26 kB
  for JavaScript.
- Compacted the Sound editor header from six stacked rows into two compact rows,
  reclaiming vertical space above the piano roll and moving the info icon inline.
- Unified Studio and shell controls (17 `<select>` pickers, inputs, notices,
  tabs, disclosures, and key caps) onto the shared UI primitives and design
  tokens, and clamped `LogicEditor`'s value popover below toast stacking.
- Improved first-time **Place hero** flow: hides the live-hero **"Start here"**
  picker when the room has no hero yet, defaults cleanly to picking a spot on
  the room floor with visible coordinates, removes duplicate status/error
  messages, dismisses the popover on tab switches, and uses plain error copy.
- Removed the duplicate expandable **Built-in** game-state list from the left
  Parts sidebar while keeping **Game state** as the single home for built-in
  flags and variables.
- Decomposed the largest authoring modules into focused collaborators:
  `CreateWorkspace.vue` (3,481 → 1,230 lines), `projectSessionCore.ts`
  (2,042 → 801 lines), `PictureStudio.vue` (2,120 → 1,647 lines), and
  `llmClient.ts` (1,660 → 48-line factory barrel); introduced vendor-neutral
  `CreativeImage*` contracts and typed `SoundStreamId` stream identities.
- Tightened static guardrails (`no-test-wall-clock` covering `app/e2e/`, Vue SFC
  ESLint parity, zero-tolerance design-token enforcement, `evals/` suppression
  checks), removed unreachable `projectAgent.ts`, and sped up local lane
  worktree creation with validated copy-on-write `node_modules` reuse.

### Fixed

- **Studio Undo (`Cmd+Z`)**: pressing Undo while drawing an open line or polygon
  in `PictureStudio` now steps back the last point instead of reverting earlier
  picture edits underneath and leaving orphaned handles; external source updates
  cancel active drawing/drag handles cleanly in `PictureStudio` and `ViewStudio`.
- **Change number (renumbering)**: renumbering an unreferenced resource now
  restarts cleanly instead of looping on "Update and restart", renumbering a
  currently loaded resource drops removed room caches cleanly during room
  relaunch instead of failing with `Recorded view resource is missing`, and
  refusal reasons surface directly in the dialog.
- **Sound editor** now edits notes in the selected voice. Dragging a note changes
  its pitch or timing. Clicking a resize handle leaves the length alone.
- **Game state** keeps existing names visible while you correct an invalid or
  duplicate flag or variable name.
- **Studio** keeps pending updates, version names and discard actions with the
  project that started them. Edits made while Update saves stay in the draft.
- **Change number** keeps the new number if you close the tab just after
  saving. Edits made during the save follow the part to its new number. If
  you edit both numbers, the editor keeps both drafts and flags the conflict.
- **Apply** works after you walk into a new room while the editor is still
  opening. You can also enter the room in Play and edit it in Create.
- **Play** lets you retry a failed room save without asking the agent to
  generate the room again. If another tab removes and recreates the game,
  the old game’s queued history stays out of the new timeline.
- **Play on phones** keeps the sound hint and buttons in place while the
  timeline loads.
- **Project file** downloads report when draft edits stay in the browser.
  Update the game before downloading to include those edits. The warning clears
  when Undo returns all drafts to the saved version.
- **Words editor**: missed sentences with an unknown word now show only
  **Teach "<word>"…** (which already includes the inline response form) rather
  than showing **Answer it** beside it.
- **Place hero**: rooms with an existing `load.view(...)` and no `set.view(o0, …)`
  no longer block guided hero installation.
- **Studio and Play lifecycles**: fixed `PictureStudio` right-click **Delete**
  no-op, trace-underlay final transform commit, and captured margin pointer
  cleanup; guarded async `CreateWorkspace` refresh/draft/session-switch races
  and duplicate listeners; cancelled pending journal frames on session dispose;
  gated Play gamepad polling on connected gamepads with clean unmount/blur
  input release; kept worker sound stream generations monotonic across history
  rebuilds; and fenced async `App.vue` startup and project switches.

## [1.3.0] - 2026-12-09

Special thanks to [@zephyern](https://github.com/zephyern), AGI IS HERE's first outside contributor, for ten pull requests spanning captioned phone touch keys, play controls, full screen, exact-pixel rendering, mobile audio unlock, project compiler fidelity, hosted catalog covers and test reliability.

### Added

- Google Gemini 4 models (`Gemini 4 Neon`, `Gemini 4 Carbon`, `Gemini 4 Hydrogen`)
  for the in-app agent, plus Gemini image generation (`Gemini Nano Banana 3`
  with native alpha transparency and hard-mask editing, `Gemini 3.1 Flash Image (Nano Banana 2)`,
  `Gemini 3 Pro Image (Nano Banana Pro)`) configured in separate **Agent** and
  **Images** sections of **AI settings** and connected straight from the browser.
- Autonomous in-app agent art tools (`generate_picture_art` and `generate_view_art`)
  when an **Images** key is configured: generates raster scenes and sprite sheets,
  vectorizes pictures into authentic AGI drawing commands with 2.5D depth-to-priority
  bands, and slices character cels into VIEW resources.
- Live **Genesis Showreel** while **Create with AI** builds a new world: replays
  authored room art stroke by stroke in EGA, displays planned rooms and animated
  VIEW characters, streams LOGIC previews and offers an opt-in 4-channel SOUND
  preview.
- Reusable in-app **What's new** visual release guide accessible from the Home
  screen (`#whats-new`) with real screenshots and contributor thanks.
- Real bytecode unbuilt-exit detection in the **Download** dialog, with a
  conditional alert naming missing `new.room(N)` targets (and flagging
  variable-dispatch or unreadable LOGIC files honestly) plus a one-click
  **Ask Agent to seal unfinished exits** action.
- Original `.SAV` import and export under **Settings → This game → Save files…**
  for every supported DOS, Amiga and Apple IIgs build (all profiles except PC
  booter `2.001`), accepting original Sierra filenames such as `KQ1SG.1`,
  `SG.1`, and `SQ2sg.1`.
- Captioned phone touch keys (`F1`–`F10`, `Tab`, `Esc`) reading each key's
  action straight from the game's own menus, leaving unbound keys blank and
  dropping bracketed shortcut suffixes such as `Save <F5>` in both touch keys
  and the keyboard shortcut list
  ([#126](https://github.com/monotio/agi/pull/126),
  [@zephyern](https://github.com/zephyern)).
- Diagonal walking when two arrow keys are pressed together, with
  **Settings → Advanced… → Arrow diagonals** to turn it off
  ([#124](https://github.com/monotio/agi/pull/124),
  [@zephyern](https://github.com/zephyern)).
- Optional click-or-tap-to-walk for PC games under **Settings → Advanced… →
  Click to walk**, steering through a host walk target that keeps PC object
  records and exported `.SAV` files authentic
  ([#121](https://github.com/monotio/agi/pull/121),
  [@zephyern](https://github.com/zephyern)).
- A **Full screen** button under the game in browsers that support it, owned by
  the shell root so the Agent drawer and dialogs stay reachable
  ([#120](https://github.com/monotio/agi/pull/120),
  [@zephyern](https://github.com/zephyern)).
- Optional `preview` cover images for self-hosted game catalog entries
  ([Hosting](docs/hosting.md))
  ([#117](https://github.com/monotio/agi/pull/117),
  [@zephyern](https://github.com/zephyern)).
- A concise [feature list](docs/features.md) covering play, interpreter
  compatibility, editors and the AI co-author, plus contributor and release
  playbooks, `npm run e2e:webkit:linux`, and agent-lane read-only reviews,
  session replies, stop controls and child-process status
  ([CONTRIBUTING.md](CONTRIBUTING.md), [Hosting](docs/hosting.md),
  [Parallel agent lanes](docs/agent-lanes.md)).

### Changed

- Refreshed the OpenAI, Anthropic and OpenAI image generation model pickers to
  current frontier releases (`GPT-6.2 Sol`, `GPT-6.2 Astra`, `GPT-6.1 Terra`,
  `GPT-6 Luna`, `Claude Opus 5.5`, `Claude Sonnet 5.5`, `Claude Fable 5.2`,
  `Claude Haiku 5.5`, `GPT Image 2.6 Sunburst`, `GPT Image 2.6 Flare`,
  `GPT Image 2`), and updated dependencies across the root workspace, `app/`
  and `evals/`.
- **CRT: Off** presents the game's exact 320 × 200 pixels with no inner keyboard
  glow or unfocused dimming, using a flat outline outside the frame when the
  game holds keyboard focus ([#122](https://github.com/monotio/agi/pull/122),
  [@zephyern](https://github.com/zephyern)).
- Grouped **Settings → Advanced…** into **Machine**, **Controls** and
  **Diagnostics** sub-groups, eliminated Vite dynamic-import build warnings, and
  started updated projects directly with a calm notice instead of a blocking
  earlier-position confirmation modal.
- Aligned the Agent panel on shared UI primitives with a bounded, scrollable
  activity stream that keeps **Stop** visible on long runs, and overhauled the
  **Download** dialog with direct ZIP actions and vendor-neutral Playable game
  copy.
- Extracted explicit state machines and lifecycle coordinators across Play
  movement chords and screen pointers, Web Audio context and gesture unlock,
  catalog-fork journal handoff and draft writers, creative generation and Agent
  runs, and engine session modes.
- Centralized shared test hang deadlines and a ready-gated child-process
  watchdog so slow or loaded machines do not fail on import overhead
  ([#116](https://github.com/monotio/agi/pull/116),
  [@zephyern](https://github.com/zephyern)).
- Preloaded an outbound network and DNS lookup guard across offline unit and
  eval test suites ([#118](https://github.com/monotio/agi/pull/118),
  [@zephyern](https://github.com/zephyern)).

### Fixed

- iPhone and phone audio unlocks synchronously on the first tap or key press,
  recovers after app-switch interruptions, plays past the iOS silent switch
  through the Audio Session API, and shows a **Tap for sound** cue while locked
  ([#119](https://github.com/monotio/agi/pull/119),
  [@zephyern](https://github.com/zephyern)).
- The project compiler preserves each named binding's flag or variable kind
  across build capture, editable projects, debugger and preview admission while
  keeping untouched released LOGIC resources byte-identical
  ([#123](https://github.com/monotio/agi/pull/123),
  [@zephyern](https://github.com/zephyern)).
- Importing an original `.SAV` file in an Amiga PAL game preserves PAL timing
  instead of resetting to NTSC.
- Batched Google Gemini tool calls without explicit call IDs match their results
  in FIFO order during Agent handoff, and Gemini requests omit strict nested
  schema validation mode on large tool catalogs where the API returns HTTP 400.
- Opening `/#create-adventure` renders the Create panel on the first frame
  without flickering through the library gallery, and omits redundant library
  refreshes when cached metadata already matches IndexedDB.
- Multi-tab conversation saves, retries, in-place resource edits, and installed
  edition authoring writes preserve another tab's newer conversation instead of
  overwriting it; rejected or interrupted image responses still settle reported
  spend; mobile fullscreen exit handles duplicate and multi-step chrome resizes
  cleanly; and Windows test script globs are quoted.

## [1.2.6] - 2026-10-29

### Fixed

- Resume here in an older History recording starts with the current interpreter
  fixes. Restart behaves the same after reopening an autosave or importing a
  project checkpoint.
- Downloaded pending edits can be restored with Add game → ZIP file to the unchanged original
  project, with Undo history. The discard dialog keeps its actions together on desktop.
- On PC interpreters 2.001 to 2.272, messages wait even when the game sets
  its leave-window flag. On 2.001, messages also wait for a key when the
  game sets a message timer, as the original does.
- After Restart, the game's menu is still there, and after Restart or
  Restore every menu item is enabled until the game disables it again.
- Apple IIgs games ask "Restart the game?" with Restart and Cancel, as the
  original does.
- Restart keeps what the original keeps: the status line stays on, the
  script buffer keeps its size, the last command can still be echoed, the
  Amiga picture top stays where the game put it, and Amiga games from 2.310
  on keep their maximum score.
- After Restore, the last command can still be echoed, the King's Quest IV
  menu opens again, and History can take a checkpoint at once.
- Apple IIgs games list their own saves in the Restore window.
- Saves record each object's priority and loop and cel counts as the original
  writes them, so an object restores with the priority it had.
- A restart or quit prompt that appears while a timed message is pending
  accepts when the time runs out or on Enter or Esc, and with the game's
  leave-window flag set it accepts at once, as the originals do.
- On PC interpreters 2.089 to 2.272, a timed message clears its timer
  variable when it closes, as the original does.
- Restart no longer blanks the screen: the old room, its text and the status
  line stay until the restarted game draws.
  Autosave and History wait for a replacement picture before capturing that
  retained screen, including when the game loads resources or opens a message.
- On PC interpreter 2.230, jumping back in History keeps which way an actor
  faces, including VIEW loops that share only some cels.

## [1.2.5] - 2026-10-20

### Added

- Amiga and Apple IIgs games show their own screens: the Amiga's title bar,
  menu strip, save and restore windows and pointer, and a picture that
  dissolves in on both platforms instead of appearing at once.
- An Apple IIgs game with its own AGIFONT file plays in it.
- PC games offer a display choice in Settings → Advanced…: EGA everywhere,
  and CGA RGB on builds 2.411 and later, with the authentic palette pairs.
- `shake.screen` shakes the screen as the originals do.
- Connected gamepads follow the game's own joystick controls, and on a
  phone, Keys offers function, modified letter and fire-button keys.
- A fidelity coverage table in the interpreter notes records the evidence
  behind each aspect and the gaps: IIgs native menus and the Standard File
  window, Hercules and composite displays, and the `.SAV` panel are planned.
- Contributors can compare frames against an original interpreter running on
  their own MAME setup with `scripts/mame-diff.ts`
  ([Original interpreter frame comparison](docs/testing.md#original-interpreter-frame-comparison)).

### Changed

- A game that never calls `script.size` gets the original 50-pair script
  buffer instead of 200. The base template now calls `script.size(200)` in
  its first cycle.
- Games made with an older version keep their room memory even with customized
  boot code. Opening an older project upgrades its released mirrored views, room memory
  and unknown-word fallback together in one undoable History entry, “Updated for
  1.2.5”. Customized word feedback gets a reminder to count words from 0.
  Copies and downloads keep pending updates until the project opens in Create.
  Edits left unsaved in 1.2.4 in a project with mirrored views can be
  downloaded, but they are not restored into the project.
- When unsaved edits cannot be restored, the project opens at its last save
  and offers them with Download pending edits.
- PC and Amiga text draws with the project's own pixel-for-pixel
  recreations of the original typefaces: the Tandy 1000 SX BIOS design on
  PC, and Topaz 8 on the Amiga.
- Police Quest's PC build 2.903 runs on the verified 2.917 profile it
  matches, so its walkthrough replays under it.
- History keeps up to 1,024 versions of a project and replays them faster.

## [1.2.4] - 2026-10-15

### Added

- Game tests are project documents. You can record a test and keep it without
  an AI key, and tests travel with the project. The recorder says "8 game tests
  saved" when it stores them.
- Deleting a room offers "Also delete tests that use this room", checked by
  default. The dialog names the room and says how many tests use it.
- When the Agent finishes with failing tests, its reply names each failing or
  changed test with a reason. A test edit you ask for is proposed for review
  with the old and new values, and it needs your Apply.
- Loading notes appear while a part or the project is still opening.

### Changed

- Tests never block a game edit. A room that tests use can be deleted, and
  those tests fail when run.
- Create with the Agent open is more compact. Parts folds away beside the
  Agent and comes back when the Agent closes.
- Notices stay up while the pointer or focus rests on them.
- The recorder suggests clock checks unchecked.
- Browser test runs are leaner: each test runs at the widths and in the engines
  its rule depends on.

### Fixed

- Returning to Play checks changed art, and Show Room covers pictures and
  views.
- Deleting the room the game is in restarts the game from the beginning and
  says so, instead of offering a restart into the deleted room.
- Progress is kept while only chat, notes or tests are saving.
- Pausing the moment Play starts a game keeps it for Undo rewind. A game
  that is still starting says so instead of naming a game prompt.
- Closing the Agent restores your Parts setting at any width.
- A dialog you reopen right away stays open.
- When the game does not answer while the Agent opens, the notice says so and
  suggests reopening the Agent.
- A page makes one GPU stage and reuses it, so loading games no longer leaks a
  WebGL context each time.
- After a lost GPU context, or with no GPU, Play and the message preview show
  the flat picture instead of black.
- AI settings and Connect AI work while the Agent opens.
- Notes you type while a catalog game opens are kept.
- The rename box takes focus, so typed keys rename the symbol.

## [1.2.3] - 2026-10-12

### Fixed

- A change applied in Create shows at once. When it touches what the current
  room uses, the room starts fresh so its entry code runs the new version. Since
  1.2.1 Agent changes waited until the hero left the room. A picture the room
  kept from the room before is not drawn again on entry, so a change to it asks
  for a restart.
- Returning to Play starts its room fresh when Create changed what that room
  uses, and says so. Play, Back, From my game, Restart, a project restart and
  Take control follow the pause the page shows. This also works when the room's
  picture can no longer be rebuilt, such as a VIEW stamped into it losing the
  frame it showed: Play keeps your progress instead of asking for a restart.
- Play saves its progress as soon as the edited game has drawn, and periodic
  saves continue when a busy browser runs the game's timer late.
- An Agent panel opened in Create and kept open into Play pauses the game, as
  opening it in Play does. Play no longer runs on while ignoring the keyboard,
  and returning to Create lets the game run beside the panel again. While the
  Agent holds Play, the play bar offers Resume, which closes the Agent and plays
  on; however the Agent closes, the game takes the keyboard back.
- A room that starts fresh for a change does so even while the game is paused,
  so the change shows and Play's progress is saved; then the game waits.
- In Create, the Agent sits beside the game and the editor instead of over
  their right side, so an applied change is in view. On a phone it still
  covers the screen.
- The "Saved as your own copy" and "started fresh" notices close by themselves
  after a few seconds, and stay up while the pointer rests on them.
- A test recording that sees an applied change restart the room is marked
  changed.
- An applied change to another room offers Show Room N, which takes the hero
  there.
- An Agent change to an imported game's LOGIC shows only the lines it changed,
  instead of the whole file as new. In a VIEW review a cel opens itself in the
  editor, and suggested commands, checkpoint names and figure rows use one
  named icon or the item itself instead of a text button repeated per item.
- A restart notice says in plain words why a picture change needs one.
- The Agent tells players to switch to Create to apply a change, the mode's name
  in the workspace.
- The SOUND and Launches editors no longer repeat their tab's name as a heading.
- An installed older release of a catalog game is named by its release, such as
  "Adventure Department 1.0", and keeps its own card beside the current one.

## [1.2.2] - 2026-10-10

### Added

- Claude Haiku 5.5 is available in AI settings. Spent amounts use its higher
  rate card for prompts over 100K tokens.

### Changed

- Development tools and CI actions are updated to their latest releases.
- MIDI export keeps a sound's own tuning: note names share one offset from A440
  and a pitch bend per note plays each divisor's exact frequency. Sounds with raw
  events export with those events silent and a notice, instead of being refused.

### Fixed

- Edits to games whose directories index unreadable records or whose logics call
  absent logics (King's Quest I and IV, Manhunter 1 and 2, Space Quest II and the
  Amiga Space Quest I) apply when the edit itself is valid. The defects carry
  forward unchanged, the Agent names them in plain words, and only damage an
  edit introduces is refused. A room exit to a missing room that a game already
  had no longer blocks unrelated changes.
- Authoring refusals name the cause and the next step instead of internal terms.
- Conversations in installed games keep their latest answer when the tab closes
  before saving finishes. Answers from a closed tab join the conversation the next
  time the game opens.
- Attaching reference art saves through the open project, so editing and the
  Agent stay available afterwards. The notice for edits another tab or window
  overtook says so in plain words, with Download edits and Discard edits.
- A naming request that fails partway leaves every name unreserved, and a refused
  disk image gives back its share of the import limit.
- The Agent reads a failed step before it can finish, so it repairs the change
  instead of ending the task without it. A task that stops without a change or a
  reply says so and suggests asking again, and a message whose usage the provider
  never reported says Usage not reported.

## [1.2.1] - 2026-10-10

### Changed

- Play and Create share one agent conversation, composer and task controls.
  Chats continue between modes and into editable copies of installed games.
- Native result previews remain available after Apply and reload, with older
  versions identified before opening the current resource. Phone previews return
  to the conversation with Back to chat.
- Agent settings and activity details are collapsed, with compact spending and
  shorter replies. Follow-up instructions join at the next completed tool batch.

### Fixed

- Agent inspects native resources without preparing or validating an edit candidate.
- An unreadable unused resource or dictionary does not stop other inspection tools.
- Each request captures its current interpreter profile, runtime and attached references.
- Switching to Create waits for the conversation transfer and preserves unfinished drafts.
- Opening Agent focuses its composer on every visit and preserves a newer control's focus.
- Closing Agent during startup resumes the game; delayed opening cannot reopen it.
- Live inspection continues after the task's own accepted edits.
- Captured native and draft resources retain their own vocabulary and rendering
  dependencies. Native inspections in Create use the shared result widgets.
- Help keeps the conversation and unfinished draft open when switching to Create.
- Failed game opening retains the saved project and offers Reload. Closing setup
  retires its pending opening; a blank agent's first room follows its current stage.
- The first conversation save preserves Create admission when it opens an editable copy.
- AI settings wait for conversation startup and retain the previous settings if
  browser storage rejects the update.
- Interrupted questions preserve pending edit reviews. Conversation save failures keep
  completed answers visible and offer Retry save without another provider request.
- Accepted resource changes keep saved source claims consistent with playable
  bytes. Opening and saving an affected sound project repairs verified stale
  claims so its Project download can succeed.
- Updated vulnerable shell-quote, source-map-js and DOMPurify dependencies, and the
  optional eval dependency tree. The app dependency audit is clear; the optional
  eval tree still reports high advisories in basic-ftp and node-forge.

## [1.2.0] - 2026-10-07

### Added

- Bundled Geist and Geist Mono fonts for consistent UI text and code.
- Create workspace with a parts list, editors beside the running game, and Focus.
- Autosaved editor drafts with Update and restart or Update and keep playing,
  shared Undo and Redo, and named History checkpoints.
- Room Launches with named hero, flag, variable and inventory starting setups.
- AI room-generation switch in Home and Create Details, on for Create with AI
  and off for imported games and local templates.
- LOGIC code intelligence, Problems, guided actions and a step debugger.
- Game state names and Rename across the game, with inline printed text.
- Answer a sentence and Teach beside missed sentences, with a game message preview.
- PICTURE image tracing and Add priority; VIEW cels from an image.
- WORDS meanings, sentence testing and missed-command collection.
- SOUND grid, tracker, presets, MIDI and VGM import, and MIDI export.
- Agent Review and Auto-approve across resource types, task chats and optional
  image generation with Sierra EGA style and a shared task budget.
- Starter, Boilerplate and Blank projects, plus Create with AI from a brief.
- LOGIC language server shared with the LOGIC editor: project-aware diagnostics,
  navigation and rename across the game, references for numbered operands,
  colouring, folding, quick fixes and an `agi-language-server` command for LSP
  editors. Project ZIPs and AGI game folders open directly.
- Documentation index, a first-game tutorial, editor setup, LOGIC reference and
  extension guides; issue forms, support and security policies.
- Room-first authoring: + on Rooms adds an empty named room (blank LOGIC and
  white PICTURE) with no form, the first room on a blank game brings a minimal
  readable Start-up, and room names edit in place. Add ▾ in the editor's action
  row places a hero, a door, a sentence answer or a sound in the room; rare
  actions such as Change number… and Format document sit in ⋯. SHARED LOGIC +
  offers ready parts: Menus and Save/Restore, game over and a score screen.
- Parts lists every PICTURE, VIEW, SOUND and LOGIC by type with Rename, Change
  number…, Find references and Delete…. Deleting is a draft change: code is never
  rewritten, and remaining references show in Problems until changed.
- Game state lists names in number order; Built-in holds the interpreter's
  reserved flags and variables with plain meanings and names such as
  `current_room` and `ego_in_water`, which LOGIC can use directly. Clicking a name
  reveals it with its live value and where it is Read and Changed.
- LOGIC completion offers what each parameter takes (SOUNDs for `sound(`,
  pictures for `load.pic(`); an unknown flag or variable offers to create it in
  Game state. Format document, indentation while typing, and an implicit final
  `return;`. Every problem is marked at its place in the code.
- One run control in Create follows the room being edited and applies the
  selected Launch; breakpoints are always armed, with Disable breakpoints. While
  paused, hovers show and change flag and variable values, and faint values sit
  beside the paused line.
- OBJECTS and Launch item locations name rooms, "Carried by the player" and
  "Nowhere" instead of raw numbers.

### Changed

- Create docks are replaced by the parts list, Map, debugger and agent panel.
- Image Generate starts drawing directly from your description. Agent requests
  and images share an actual-spend budget; a request that crosses it finishes
  before pausing for Continue or Stop.
- Upgrading from 1.1 loads existing browser progress automatically.
- New games start their random sequence like the original interpreter; seeded
  Launches, tests and recordings keep their exact sequence.
- One `npm ci` at the repository root installs everything (npm workspaces).
- Home, Play and Create load the engine, editor families and agent by activity.
- CRT rendering uses beams and phosphors in Play; editors show the crisp image.
- Adventure Department has refreshed animation and workspace lessons. Earlier
  tutorial progress stays available with its original release.
- Project archives retain version 1 with optional workspace, History and chat
  data. Playback recordings use version 2 for debugger and project events;
  released version-1 recordings remain readable. Recorded game tests write
  tests.v2 and preserve RNG-version-1 semantics when reading or editing tests.v1.
- Provider evaluations use the app clients and measure conversation caching.

### Fixed

- A sentence cut short by a debugger stop no longer appears in WORDS Players tried.
- Replacing the game run ends its Playtest recording, including History and replay changes.
- Projects with unsupported formats stay visible with recovery actions, including
  when opened through a game link. Download is available for records it can preserve.
- Saving… shows while a change is pending and Saved confirms the project reached
  browser storage. Keep the tab open until Saved; unsaved edits may be lost on close.
  Download unsaved edits keeps current buffers during save failures. Accepted
  captures retain recovery after interrupted acknowledgement. A failed save keeps Retry.
- Download game can produce a backup after a failed save or a change in another tab,
  with a report of its limitations. Stale and removed tabs are read-only with Download, Reload and Exit.
- Accepted or legacy recovery captures retain Download recovery data and Discard pending edits.
- Earlier play positions stay intact and offer Start the latest version.
- Name this version names what is on screen, including source with errors.
- Opening a menu while the game screen loads keeps the menu open.

## [1.1.0]

See the [1.1.0 release notes](https://github.com/monotio/agi/releases/tag/v1.1.0).

## [1.0.0]

See the [1.0.0 release notes](https://github.com/monotio/agi/releases/tag/v1.0.0).

[1.3.8]: https://github.com/monotio/agi/releases/tag/v1.3.8
[1.3.7]: https://github.com/monotio/agi/releases/tag/v1.3.7
[1.3.6]: https://github.com/monotio/agi/releases/tag/v1.3.6
[1.3.5]: https://github.com/monotio/agi/releases/tag/v1.3.5
[1.3.4]: https://github.com/monotio/agi/releases/tag/v1.3.4
[1.3.3]: https://github.com/monotio/agi/releases/tag/v1.3.3
[1.3.2]: https://github.com/monotio/agi/releases/tag/v1.3.2
[1.3.1]: https://github.com/monotio/agi/releases/tag/v1.3.1
[1.3.0]: https://github.com/monotio/agi/releases/tag/v1.3.0
[1.2.3]: https://github.com/monotio/agi/releases/tag/v1.2.3
[1.2.2]: https://github.com/monotio/agi/releases/tag/v1.2.2
[1.2.1]: https://github.com/monotio/agi/releases/tag/v1.2.1
[1.2.0]: https://github.com/monotio/agi/releases/tag/v1.2.0
[1.1.0]: https://github.com/monotio/agi/releases/tag/v1.1.0
[1.0.0]: https://github.com/monotio/agi/releases/tag/v1.0.0
