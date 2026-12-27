# The Create workspace

Create is where you edit a game while it runs. This guide tours the workspace, its editors and its
keys. For a first walk-through, start with [Build your first game](first-game.md); for the AI
co-author, see [Building with AI](ai.md).

![Create workspace with the parts list, running Starter game and PICTURE editor](media/workspace-picture-1.2.png)

## Starting a game

**Make a new game** on the home screen offers four choices:

- **Starter** opens in a sunny clearing with an animated hero, menus, saving and game-over handling.
- **Boilerplate** supplies the shared boot, menus, saving and game-over code for your own rooms and
  artwork.
- **Blank** opens an empty workspace.
- **Create with AI** builds the opening from Boilerplate with your provider.

Choose **Start building** to open the project in Create. **Add a room** can supply its first room.
Every part of these starting games is editable.

In a new Starter or Boilerplate game, press **Esc** for the menu, **Tab** for the inventory and
**F2** for sound. **F3** brings back the last command and **Ctrl+X** clears the line.
When a room calls the shared game-over code, the room freezes. Press **F7** to restore,
**F9** to restart or **Esc** to open the menu. You can also type `restore`, `restart` or
`quit`. Saving becomes available again when you return to play.

To go on with a game you made, choose **Edit** on its card. The parts you had open are open again. A
game you added has **Edit in Create** in its ⋯ menu, and [Open an existing game](existing-games.md)
shows how to work with it.

## The workspace

A running game has two modes, switched in the top bar. **Play** is the game as its players see it,
with the rewind timeline. **Create** shows the parts list on the left and the same running game
beside it.

- Open a PICTURE, LOGIC or VIEW to edit it beside the game. The parts list then stands under the
  game.
- **Side by side** puts the editor beside the game or below it. A narrow window starts with the editor
  below, and so does a tablet held upright.
- A phone switches between **Edit** and **Game**, and shows the parts list while no part is open.
  Parts, Undo, Redo and the Agent are at the bottom of the screen, and **Keyboard shortcuts** is in
  the editor's ⋯ menu.
- **Focus**, on a tablet or computer, gives an editor the whole workspace while the game keeps
  running. Toggle it again, or press Escape twice, to return. A PICTURE opens the way you last chose
  for one, until you close the game.
- The button with the room's name, in the top bar, enters the room using its selected Launch. An unused
  PICTURE opens with **Make it a room**.
- **World map**, in the top bar, opens a tab with the rooms of the game and the rooms you have
  planned. Click a room to read and change what happens there, and double-click it to open its
  PICTURE. **Add a room** plans a new one.
- **Game state** in the parts list names the game's flags and variables, with Rename.
- **Explainers** sit beside resource headings and editor terms. Hover, focus or click the ⓘ for
  its help line; editor explainers link to their Help topic.

Create works best on a larger screen. Games play on phones too.

## Drafts, updates and History

Edits save automatically as drafts. **Draft saved** confirms that pending edits are stored in this
browser, and dots mark the parts waiting for an update.

When the game changes a part that also has a pending edit, the two are combined where they can be.
In a LOGIC, the Notes or a picture's source, changes to different lines are combined: a notice names
the part, and its **Undo** sets your own text beside the game's version again. Shared documents such
as Game state and World combine both sides, and your entry stays where the two differ.

Changes to the same lines, or to any other kind of part, show both versions in place of the part's
editor. **Keep my edit** keeps your edit on the game's part. **Use the game's version** takes the
game's part, and Undo brings your edit back. Every other part stays editable while you choose, and
Undo and Redo step over this one.

When an Agent change clashes with a pending edit, **Apply** asks first. **Apply and choose** applies
the change and shows both versions; **Cancel** leaves the review and your edit as they were.
With **Apply changes automatically** on, the change waits for the same answer.

You can keep building while the Agent works. Its change goes in beside your updates. Where both of
you changed the same lines or the same part, the review asks for **My version** or **The Agent's
version**. Pick one before you send the next message.

To keep working in another browser, download a private **Project file** and open it with
**Add game**. A game you made keeps **Edit** on its card there. AI rooms start off in every imported game; turn on **AI makes new rooms when the hero
walks into one** in **Details…** to have the agent build them. Play starts from the last update.
When you visit rooms in Create, the Project file keeps your place in Play if it can, or the last
saved position that still works with the updated game.
Create opens matching drafts so you can edit them before you update the copy. An edit that still
shows both versions stays in this browser: the download names its part, and **Download unsaved
edits** in Create holds it. If the backup reports missing edits, keep the original project and follow
the message before you switch browsers. Choose **Playable game** to share the updated game without
your drafts.

**Source files** is the playable game with a `src` folder of text, for git and other AGI tools: each
LOGIC with your comments and names, and lists of the words, objects and room names. AGI Studio
[opens those LOGIC files](https://agistudio.sourceforge.net/help/logic_editor_main.html), and its
compiler may ask for small changes, such as `goto(done);` for `goto done;`. Keep a Project file as
your backup: opened here, the source ZIP is the playable game without its text.

If pending edits cannot be restored automatically, **Download pending edits** keeps a copy before
**Discard edits** removes them from this browser. To put the download back, choose
**Add game → ZIP file** on Home and pick `agi-unsaved-edits.zip`. The edits return to their original
project and keep their Undo history. The project must have the same saved version: a changed,
removed or reimported project cannot receive them. Keep the file if the app asks for the unchanged
original project.

**Update** puts all changed parts in the running game together, as one Undo step. The hero, the room
and an open message stay as they are. A change to how the room starts, such as where a prop stands,
starts the room again so that you see it. Until you press Update the game keeps running your last
update. A source error keeps the game on its last working build, and **Saved** confirms the updated
project. **Update and restart room**, in the button's menu, always starts the room again.

Some mistakes show only when the game reaches them, such as a number that no PICTURE has. The game
then stops, and a note over it names the LOGIC and the line. **Go to error** opens that line, and
**Restart** starts the room again.

**Undo** takes back the latest step, yours or the Agent's, and **Redo** brings it back. They work
across every part and open the part they change. A new change ends Redo. Typing is one step until
you pause or move to another line. After you reopen a game, Undo starts with the pending edits, the
open part's first. Pressed while an update is saving, Undo and Redo run right after it. **Saved**
opens **History**, which shows the parts each version changed and when. You can name a version or
restore it. **Discard changes** in the button's menu returns every part to the last update, as one
step that Undo takes back.

## Launches

While changes wait, the top-bar action says **Update**. Otherwise it names the selected room, and its
tooltip says **Restart** or **Play**. With a part of another room open, or another Launch selected,
Update also starts that room or Launch. The menu selects **Carry over**, **From my game**, **From the beginning** or
one of the room's saved Launches. **From my game** restores the moment you left Play, on your
updated files.

A saved Launch starts the room with chosen rows: where the hero came from, flags, variables, item
locations and the same random numbers each time.

**Launch options → New launch…** stores a named Launch for the room. Launch settings save without
applying drafts. Restart runs a Launch again, so a death can be tuned over and over.

![The action menu lists Carry over, From my game, From the beginning and the room's Launches above the Launch editor](media/launch-menu-1.2.png)

A waiting message finishes before its changed LOGIC runs. Something that enters some time after the
room starts, or only by chance, can need a restart of the room before you see a change to it. Create
uses temporary progress and save slots, and **Play** takes you back to where you left the game, with
your changes in it.

One tab at a time has a game open. When you open it in another tab, the first tab saves its unsaved
edits and closes the game, and the new tab opens it with all of them. A task in the Agent chat
pauses, and **Continue** resumes it in the new tab. The first tab still shows its text and
cannot change it. **Take back** opens the game in that tab again, as it was last saved.

If the first tab cannot save an edit, the game stays open there. You can keep editing and the
Agent keeps working. Once the edit is saved, try opening the game in the other tab again.
Home can rename a game, or change its computer profile or room setting, once no other tab has it open.

A game stays open in its tab while AI makes a room there, also when the room waits for
**Continue** or **Retry**. The arrow in the bar, the browser's Back and **Start over** say what to
do first. Another tab that opens the game asks you to close that tab, then try again. It can also
open the game once the room is finished or discarded.

When two tabs changed the same part and the tab whose edit was refused has closed, the project opens
read-only and says so. **Download unsaved edits** holds both versions, and **Discard changes**
returns the parts to the game's last update so you can go on. While the other tab is open, switch
to it instead. A part that an unsaved edit deleted has no text to download, so the ZIP names it in
`deleted-parts.txt`.

## Editors

### PICTURE

The PICTURE editor shows a room's picture in Sierra's two layers: **Visual** for what the player
sees, and **Priority** for what stands in front, plus the walls, water, triggers and gates that
steer the hero.

![Drawing a white fence across the Starter meadow with the Line tool, then Done](media/clip-picture-line.gif)

- The items list names what the picture draws. **Insert here** in an item's ⋯ menu draws new shapes
  before it.
- The tool rail draws lines, rectangles, polygons, fills and brush strokes at the selected point in
  the draw order. A stand-in shows whether a character would stand in front of the scene or behind
  it, and the **Views** tab names what its feet touch.
- Click an item to select it, or drag a box to select the items wholly inside it. Drag the
  selection, or its points with the Point tool, and nudge it with the arrow keys. Change its colour,
  priority or draw order, duplicate it or delete it. A colour goes to the part you clicked; select
  the item in the list to colour all of it.
- Alt+click, or Alt+Enter, adds a point to a selected line.
- A box, Shift+click, a group row or Shift+Alt+arrows select several items, which then move, copy
  and delete together as one step. **Group** (⌘G) names neighbours as one item without changing a
  byte; **Ungroup** (⇧⌘G) splits it.
- Each lens locks painting on the other planes until you unlock them, while a whole item moves with
  all its planes.
- **Views** blends in the figures the room places, as the game draws them. Drag a figure with a
  plain-number position to draft its LOGIC placement. A computed placement drags as a preview with
  Reset and Copy position, and **Set in** opens the lines that place it.

### Tracing an image

**Trace an image** blends a dropped, pasted or chosen image over a PICTURE at adjustable opacity,
and **Behind art** places it beneath the drawing. Opacity and placement follow Undo and History.

**Generate** uses your OpenAI or Google Gemini key to draw from your words in Sierra EGA style. Details holds the
model, quality and size, and the agent's task budget covers these images too. Images autosave with
History and travel in private project downloads; public game exports carry the resulting AGI
resources.

### VIEW

The VIEW editor edits a view's loops and cels beside the running game. Draw with the pixel tools,
and reorder, duplicate and flip cels on the timeline. The previews play each loop. **Edit both**
keeps mirrored loops together; editing one gives it its own cels.

**Make cels from an image** opens a zoomable sheet with boxes around the figures it finds:

1. Adjust the boxes. Found frames are linked, so resizing one edge changes their shared size; click
   the link chip to adjust one frame on its own, or click the selected frame's dimensions to type
   exact numbers.
2. Drag the prepared cel thumbnails into order and choose the destination loop. One **Size** control
   sets the height and keeps the figure's proportions.
3. Try the animation with **Preview on hero**. **Add cels** then adds the frames and the image in one
   step that Undo takes back.

**Find cels again** keeps the boxes you have edited and finds the other figures. Delete a box to
have its figure found again.

### LOGIC

LOGIC has code completion, hover documentation, definition navigation and a Problems panel. Resource
names open their editors, and flags and variables show where they are set and checked. The **+**
beside **ROOMS** in the parts list adds a room, and **Add** writes common pieces of its LOGIC:

- **Place hero** puts the hero where you point. The hero stands still until the player walks.
- **Answer a sentence** replies to what the player types, with or without small words such as
  **at** and **the**.
- **Door** is a box you draw. The hero who walks into it goes to another room. **Hero arrives here**
  shows where he comes in, and you can move him. He stands beside a door, never in one.
- **Thing to pick up** adds an object with its drawing. It lies where you put it until the player
  takes it.
- **Sound when…** plays a sound when the player types something.

The new lines are green until your next edit. Change them as you like.

The [LOGIC language reference](logic-language.md) lists every command. The same code intelligence
runs in other editors through the [LOGIC language server](editor-setup.md).

### SOUND

SOUND opens beside the game.

- Draw the three voices and drums on the **Grid**, or type notes, tick lengths and hex volumes in
  the **Tracker**.
- **Choose preset** previews recipes and adds a new SOUND. Set tempo and snap, and press **Space**
  for a private audition.
- Import MIDI type 0 or 1, or SN76489 VGM 1.50 or 1.51, after reviewing the conversion summary. Drop
  music onto the editor or the game to import it. Exports are type 1 MIDI with one track per voice:
  note names follow the tune's own tuning and a pitch bend per note plays each chip divisor's exact
  frequency. Events that hold raw bytes instead of a note are written as silence, and the editor
  says so after the download.
- **Details** exposes native ticks, divisors and attenuation. Musical views keep exact native values
  until you edit them.

After **Update**, your edits play the next time the game uses the sound.

### WORDS and OBJECTS

WORDS groups words by meaning, tests sentences with the game's parser and keeps a local list of
commands that missed during playtests.

OBJECTS lists what the player can carry and the room each object starts in. A new object starts
**Nowhere**. If you give it a room whose LOGIC never names it, **Show it in the room…** opens
**Thing to pick up** for it. A moved object shows in its new room when the game starts from the
beginning.

### Tests

**Tests** stores checks about your game as project documents, separate from the
running game. Write a test before building its room or adding its words: it saves,
and running it reports what is missing. A failing test never blocks a game edit.
You choose when to change or delete it.

To test an exit to a room you have planned on the map, end the test at the
transition and check only the destination room. A pass confirms the game
requested that exit. Build the destination to check what happens inside it.
A test that needs another action, a later frame or an additional check there
still fails until you build the room.

Deleting a room also deletes the tests that use it. Undo brings the room and its
tests back. The app asks first when the room has edits that the game does not have
yet, because Undo cannot return those after a reload.

A LOGIC that names a deleted part stops the update until you change that line. A LOGIC that picks its
room, picture, view or sound by a number while the game runs only gets a note in **Problems**.

## Debugging

The debugger has Variables, Watch, Call stack and Breakpoints panels. The top action runs the
selected room and Launch; **F5** runs the same action, or continues while paused.

- **F9**, or a click in the LOGIC gutter, toggles a breakpoint. It works at once in the running game.
  In a LOGIC with unsaved edits, it works from the next update.
- **F10**, **F11** and **Shift+F11** step over, into and out.
- **Shift+F5** stops debugging and leaves the game running, until the next update, restart or
  changed breakpoint.
- **Disable breakpoints**, in the Breakpoints panel or the Launch menu, lets runs pass them. Both
  settings are saved per project, so a game you open in Create stops at its breakpoints again. The
  dots are grey rings while breakpoints are disabled.
- While a breakpoint can stop the game, the timeline under the game does not record. It resumes when
  breakpoints are cleared or disabled.

Stopped runs show their exact running source. **Update** waits until you continue; **Update and restart room** starts a fresh room entry at once.

When a LOGIC repeats forever, the game stands still and a note over it names the LOGIC, with a button
that opens it. Fix the loop and update the game. The editor, **Undo**, History and the **Project file**
download keep working meanwhile. In Play the note offers **Restart**. If you open Create while the
game is stuck, **Play** returns to the moment you opened it and runs the room's LOGIC again with the
same variables. If the game was showing a text screen or a window, Play asks for a restart instead.

## Keyboard shortcuts

Use Ctrl in place of ⌘ outside macOS. **Help → Keyboard shortcuts** in the app lists every
registered command and key.

| Keys          | Action                                                  |
| ------------- | ------------------------------------------------------- |
| ⌘P            | Open a part of the game; type **>** to find commands    |
| ⇧⌘P           | Command palette                                         |
| ⌘B            | Show or hide the parts list                             |
| ⌘I            | Open the agent                                          |
| ⌘J            | Show or hide Problems                                   |
| ⌘Enter        | Update the game                                         |
| ⇧⌘Enter       | Update and restart the room                             |
| ⌘K Z          | Focus; press Escape twice to return                     |
| Delete        | Close the focused editor tab                            |
| F6 / Shift+F6 | Move between focus zones; Shift+F6 also leaves the game |
| Ctrl+backtick | Focus the game                                          |
| Escape        | Close the chooser and return focus                      |

The game takes keys while its zone has focus. **F5** then saves, and **Tab** and **F6** belong to the
game. **Shift+Tab** leaves it.
