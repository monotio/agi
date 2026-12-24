# Open an existing game, and fix what goes wrong

You can open any AGI game here, look at how it was made and change it. The first half of this page
is about that. The second half is for when [something is wrong](#when-something-is-wrong).

## Add the game

Choose **Add game** and pick the game's folder, a ZIP or its disk images. If the game came on
several disks, add them all at once. You need your own copy of a commercial game. The home
screen also links to two archives with over a hundred free games made by fans.

## Your copy

The app works on a copy inside your browser. Nothing you do here changes the files you added.

To open a game for editing, open the **⋯** menu on its card and choose **Edit in Create**. Your
changes go into the copy in your browser. To keep an untouched one beside it, choose **Make a copy**
first and edit that. The bundled tutorial makes a copy by itself the first time you update it.

## Pick the interpreter

Sierra changed its interpreter for almost every game, so a game can play a little wrong on another
version. The app recognises Sierra's own releases and picks the right one. For other games it asks.
Games made with AGI Studio or WinAGI usually want 2.917 or 2.936. Not sure? Keep the suggestion.

You can change it later. Choose **Details…** in the **⋯** menu on the game's card, then **Change…**
beside Interpreter. Try another one if text, timing or the hero's walking looks off.

## Read its LOGIC

A finished game holds LOGIC as numbers for the computer, so the app turns it back into text you can
read. Unchanged, it turns back into the same code. The names and comments its author wrote are gone.
This is how you find your way:

- `f30` is flag 30, a switch. `v9` is variable 9, a number. `o0` is always the hero. When you work
  out what one means, name it in **Game state** in the parts list. You can use that name in the
  LOGIC you write.
- Messages are listed at the top of the file as `#message 29 "…"`, and `print(29)` or `print(m29)`
  shows that one. The editor puts its first words beside the number in grey. Edit the text at the
  top.
- Each room's LOGIC has the room's number. LOGIC 0 runs all the time and calls the room.
- Search for `said(` to find what the room answers. It is a good first change: edit a message,
  click the lit button in the top bar and type the words in the game.

The [LOGIC reference](logic-language.md) explains every command, and the
[cookbook](logic-cookbook.md) shows how the common ones are used together.

## Why a game shows problems

**Problems** counts notes as well as mistakes, so a game that plays perfectly can show some.

- A **red** line is a mistake. The game cannot be updated until you fix it, and the update offers
  **Go to error**.
- A **yellow** line is a note. Leave it alone in a game you did not write. The usual one, "Condition
  lowering repeats or reorders this stateful test", says that an `if` with several parts is written
  out in more than one step. The game does what the code says.

Whatever Problems shows, the game keeps running its last working version until an update succeeds.

## When something is wrong

### There is no sound

1. Click the game or press a key. Browsers keep a page silent until you do.
2. Open **Settings** and check **Sound**. Many games also have their own switch, often **F2**.
3. Still silent in one game? Choose another chip under **Settings → Advanced… → Sound chip**.

### The game is not recognised

| The app says                    | What to do                                                                                                                  |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Choose one AGI game folder…     | Pick the folder that has files like `LOGDIR`, `VOL.0` and `WORDS.TOK` in it. If it has none of them, it is not an AGI game. |
| The game is missing `WORDS.TOK` | A file is missing from your copy. Copy the whole game again.                                                                |
| This disk has no AGI game files | It is another disk of the set. Add all the disks together.                                                                  |
| Use an unencrypted ZIP…         | Unpack the ZIP on your computer and add the folder.                                                                         |
| Choose an interpreter           | The app does not know this edition. Keep the suggestion and play. See [Pick the interpreter](#pick-the-interpreter).        |

Sierra's later games, such as King's Quest V, use a different system called SCI. They do not run
here.

### Storage is full

The app says that browser storage refused the write, or that saving is retrying. Your browser gives
each site a limited space.

1. Leave the game open. Your latest work is still in that tab. Download its **Project file** as a
   backup: **Settings → This game → Download…**.
2. Free some space on the computer. A browser with no space left also refuses to remove games.
3. Open the site in a second tab and stay on its home screen. Remove games you no longer play:
   **⋯ → Remove game…** on their cards.
4. Go back to the first tab and choose **Retry**.

### An AI key is refused

The app tells you which provider refused the key when you save it.

- **Did not accept this key**: copy the whole key again from the provider's site, with nothing
  before or after it, and check that you chose the right provider.
- **No credit left or billing limit**: the key works, and the account behind it needs credit. Add
  it on the provider's site. This account is separate from a chat subscription such as ChatGPT Plus or
  Claude Pro.
- **Could not be reached**: the key is saved. Check your connection.

You only need a key for the Agent and for generated images. Playing and building by hand are free.

### Something else

Ask in [Support](../SUPPORT.md). Say what you did, what you saw and which game it was.
