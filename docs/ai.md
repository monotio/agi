# Building with AI

AGI IS HERE can connect to an OpenAI, Anthropic or Google Gemini model as a co-author. The agent plans a world,
builds rooms while you play, answers questions and edits any part of a game with you. Everything it
writes is a standard AGI resource.

## Connect a provider

Add an OpenAI, Anthropic or Google Gemini API key in AI settings. The app talks to your provider directly from the
browser, and asks it once whether it accepts a new key when you save. A refused key saves nothing;
if the provider cannot be reached, the settings are saved and the dialog says the key was not
checked. The key is saved in browser storage and sent only to the provider you choose, along with
the game content each request needs. A saved key is never shown again: AI settings names it by its
last four characters. **Remove key** deletes it from the browser at once. A task that uses it
stops, also in another open tab, and a stopped or waiting task keeps its work until you add another
key. The key itself stays valid until you delete it at the provider. [Security](../SECURITY.md)
covers storage and data flow.

You can change AI settings at any time, also while the agent works. The current task keeps its model
and effort; the next one uses the new ones, and so does a paused task that changes your game when
you choose **Continue**. With a new key the same conversation resumes; a new model starts from a
summary of it, and the earlier chat stays in the list. When a newer model takes the place of the one
you chose, yours stays in the menu until you choose another.
Claude starts with Claude Opus 5.6. It and Claude Fable 5.2 are available only to accounts where
Anthropic keeps requests for 30 days; with another account, choose Claude Opus 5.5.

A message that Claude declines stays in your chat and is left out of what Claude reads next. Ask
again with the whole request in other words, or choose another model.

Requests are billed to your account. Each task starts with a $5 budget that you can change, and one
budget covers agent requests and generated images. The app shows actual spending as your provider
reports it, for example **$0.14 / $5 spent**.

At the budget the agent pauses. The reply that reached it is still used, so spending can pass the
budget. Only **Continue** spends more: it adds another task budget, and a message you send waits
until then. A task keeps the budget it began with, so a new one in AI settings counts from the next
task. **Stop** pauses the task and keeps its work, and so does a request that fails: go on with
**Continue** or **Try again**, send a message, or **Discard** the unfinished work. A task in a
game's chat also waits there with **Continue** and **Discard** after its page was closed or
reloaded. **Create with AI** and a room that the agent writes while you play need the page to stay
open; the browser asks before you leave it. If the browser refuses to store a task, a notice says to
keep the tab open until it finishes; leaving then goes back to the last stored step. For models
whose prices the app does not list, check your provider's usage page.

## Create with AI

**Make a new game → Create with AI** starts from your own idea. One or two lines are enough: the
agent plans the rest and builds the opening from editable Boilerplate. You can also pick a
ready-made adventure:

| Adventure                                                  | Your predicament                                                     |
| ---------------------------------------------------------- | -------------------------------------------------------------------- |
| [Knight's Trial](../games/knights-trial/SKILL.md)          | Find three impossible treasures before the kingdom runs out of time. |
| [Badge of Millhaven](../games/badge-of-millhaven/SKILL.md) | A rookie cop discovers that procedure is easier to follow on paper.  |
| [Mop Jockey](../games/mop-jockey/SKILL.md)                 | The station needs a hero. It has sent the cleaner.                   |
| [Polyester Nights](../games/polyester-nights/SKILL.md)     | A middle-aged lounge lizard tries his luck for one more night.       |

[Adventure briefs](../games/README.md) explains how to write your own.

## Rooms that appear as you walk

The agent plans the world and builds the opening room: artwork, characters and game logic. When you
walk into a room that is still unbuilt, play pauses while the agent writes it.

![Typing EAST pauses Play while the agent writes the next room, then the hero walks in](media/clip-room-generation.gif)

_The agent's reply in this clip is recorded; it writes the tutorial's own Sprite Lab picture.
Checking, compiling and entering the room are the app's own._

The setting **AI makes new rooms when the hero walks into one** controls this. It starts on for
Create with AI and off for local templates and every imported game, a Project file included. Change
it in **Details…**, from Home's **Game actions** or the editor tab's **More actions** menu.

In Create, **World map** opens a tab beside the running game. Click a room to name it, to write
**What happens here** (what the agent builds) and to plan its exits. **Build this room** builds a
planned one. Your own **Playing notes**, there or in Play, are not read by the agent. **Add to What
happens here** moves a note to the text that it does read.

You can keep editing in Create while AI makes a room. Your changes and the room both go in. If both
changed the same part, your version stays and the room waits. Undo your change and choose **Retry**,
or choose **Discard**.

## Working with the agent

The same conversation follows you between Play and Create.

- In **Play**, **Agent** gives hints and answers questions. It reads the game and leaves it
  untouched.
- In **Create**, open **Agent** (⌘I, which works in Play too) over any editor to ask questions or
  change resources together.
- An empty chat offers three requests to try. Choose one to put it in the message box, and change it
  before you send it if you like.
- Ask a question while the agent works. Its answer appears with the changes and stays in the chat.
  If the answer is unavailable, the changes wait for your review.
- For a VIEW, choose a loop and play both versions together. Pause to step through the
  cels or pick one pose on each side and overlay them. Both versions use the same scale,
  left edge and baseline, so a jump between poses stays visible.
- Previews of pictures, animation frames, sounds and source appear beside the conversation.
  A coordinated change goes into the game as one History commit. **Undo this** takes it back and
  marks it **Undone**, and **Redo** brings it again. If a change cannot be undone, the message says
  why and points to Project history. Some changes wait for **Apply**, such as changes to your own
  tests or to lines that you changed too. Turn off **Apply changes automatically** in the agent's settings and every change waits;
  the choice is kept in this browser.
- Start task chats, or resume earlier ones. The game's **Notes** give every chat its style and
  rules. Private project backups keep the chats. When you open a Project file, its chats are in the
  list and the agent starts a new one. A conversation that is too long for the model offers
  **Continue in new chat**, which takes the edits and a summary along.
- With an **Images** key in AI settings, the agent can draw a room as an image and trace it into a
  PICTURE with its priority, and build a four-direction walk from one sheet of artwork. Without one,
  the model you chose draws the pictures itself. If an image model makes no image, the chat says why.
- Attach reference images for rooms and actors. The agent gets a thumbnail of each and looks closer
  at the parts it needs.
- Preview the game's sounds as WAV clips.

![Agent review with code differences, PICTURE previews and Apply and Reject controls](media/agent-review-1.2.png)

Play conversations save alongside the game without editing its resources. If a save fails, the
answer stays visible and **Retry save** retries storage without another AI request. Result previews
stay available in earlier messages, and older results show the version they captured.

When handing over game changes, the agent runs all stored [game tests](create.md#tests)
against its proposed game. Its reply opens with the test status, naming any
failing tests, and gives a reason for each failure, including tests that already
failed before the task and tests you wrote. With no tests, it omits the status.
A missing reason prevents handover; a change with explained failures goes in like any other.

The agent is instructed to fix the game or explain a failing test. It must not
weaken an expectation or delete a test just to make it pass. If you ask it to
change or delete tests, those edits appear separately in review. Every existing
test it changes or deletes needs its own reason before handover.

Long conversations compact their request context and keep the full transcript. The provider's prompt
cache reuses earlier context at its lower cache-read price.

## What the agent makes

The agent writes logic, vector pictures, animated actors, vocabulary, inventory and sound. The
heroes below walk because the agent drew each frame of each direction, then compiled them into the
same kind of view file Sierra's artists made.

![The heroes of the Knight's Trial openings walking right and towards the viewer](media/genesis-heroes.png)

An AGI room is more than its picture. Behind it the game keeps a second, invisible layer: how far
away each part of the scene is, and where the hero may walk. The agent paints that layer too, so the
knight walks around the notice board and the chest, stops at the water's edge and crosses by the
drawbridge.

![A castle gate as the player sees it, beside the walkable ground, barriers and horizon the agent painted into it](media/genesis-priority.png)

The agent checks its work with rendered previews, compiler messages and its own playtests. It can
still get art, puzzles or writing wrong, so play the result and ask for revisions. What it writes
comes from your provider's model: review the story, puzzles and artwork before sharing a game,
especially with children.

The [Genesis benchmark](../evals/benchmarks/genesis/1.0.0/README.md) gives five models the same
briefs and publishes every run, its cost and the game it made.
