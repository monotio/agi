# Build your first game

You will build a small adventure called The Red Door. A cottage is locked. The key lies under a
flower pot in the garden next door. Find it, open the red door, and you have won.

You build it by hand, with the mouse and a little typing. It is free, there is no account to make,
and a computer with a keyboard works best. Every part ends with something to try, and the game saves
as you go, so you can stop after any part. The game stays in this browser: on a shared computer,
[keep a copy](#7-play-it-keep-it-and-share-it) before you leave.

1. [Start the game](#1-start-the-game)
2. [Change the picture](#2-change-the-picture)
3. [Draw a second room](#3-draw-a-second-room)
4. [Join the two rooms](#4-join-the-two-rooms)
5. [Hide a key](#5-hide-a-key)
6. [Open the red door](#6-open-the-red-door)
7. [Play it, keep it and share it](#7-play-it-keep-it-and-share-it)

## 1. Start the game

Open [AGI IS HERE](https://agi.monotio.com/) and choose **Make a new game**. Type the name
`The Red Door`, pick **Starter** and choose **Start building**.

You are now in **Create**. The list on the left holds the parts of the game, and the game itself
runs beside it.

- **ROOMS** are the places. Your game has one, called Meadow. Each room has a **PICTURE**, which is
  how it looks, and a **LOGIC**, which is what happens there.
- **VIEWS** are things that move, like your hero.
- **OBJECTS** are things to carry. **WORDS** are the words the game understands.

On a phone, the list is open until you choose a part, and the first button at the bottom opens and
closes it. **Edit** and **Game** at the top switch between your work and the running game. Use the
arrows under the game to walk, and **Type** to write.

**Try it:** click the game, press an arrow key to walk, and press it again to stop. Type `look` and
press Enter. Press Enter again to close the message.

## 2. Change the picture

1. Under Meadow, click **clearing_pic · PICTURE 1**.
2. The picture opens on the right, and the list moves under the game. Click the sun once to select
   it. Then drag it to the left, above the cottage.

The running game still shows the old sun. The button in the top bar, called **Meadow**, is lit
because your change is waiting. Click it. It puts your change in the game and starts the room again.

![The Meadow picture open beside the running game, with the sun selected](media/first-game-sun-1.3.png)

You will use that button a lot. It has the name of the room you are working on, so the name changes
when you open another room. **Undo**, the arrow to the right of it, takes back a change.

## 3. Draw a second room

1. Point at **ROOMS** and click **+**. Type `Garden` and press Enter. A white picture opens.
2. The tools stand beside the picture. Point at one to see its name. Choose **Line**, the pencil.
   Click the left edge of the picture and then the right edge, a bit above the middle. Click
   **Done**. This is where the sky meets the grass.
3. Choose **Fill**, the paint bucket. Pick light blue under the picture and click above the line.
   Pick light green and click below it. If a colour runs past the line, choose **Undo**, draw the
   line all the way to the edge and fill again.
4. Choose **Rectangle**, the square, and tick **Filled**. Pick brown and drag a small flower pot on
   the grass.
5. Open the **Add** menu and choose **Place hero**. A small box opens. Click **Place hero** in it.
6. Click the lit button in the top bar. It now says **Garden**.

![The Garden picture with sky, grass and a brown flower pot](media/first-game-garden-1.3.png)

**Try it:** your hero stands in the Garden. Click the game and walk around.

## 4. Join the two rooms

A door is a box on the screen. When the hero walks into the box, the other room opens.

1. Under Meadow, click **first_room · LOGIC 1**. Open the **Add** menu and choose **Door**.
2. In the running game, drag a tall, thin box down the right edge, over the grass. Click **Done**.
3. A box opens and asks where the door goes. Click **Garden** in it, then **Add**.
4. Under Garden, click **LOGIC 2**. Choose **Add → Door** again. This time, drag the box down the
   left edge. Click **Done**, and in the box that opens **Meadow** and **Add**.
5. Click the lit button in the top bar.

**Try it:** walk out on one side and back on the other.

## 5. Hide a key

First, make the key.

1. Find **OBJECTS** further down the list of parts, point at it and click **+**.
2. A row called **Object** opens with its name selected. Type `key`. Under **Room**, choose
   **Garden · Room 2**. **Show it in the room…** is for things the player can see. This key is
   hidden, so leave that button.

Next, let the player find it. You decide what the game answers.

3. Click the **LOGIC 2** tab to go back to the Garden's LOGIC. Choose **Add → Answer a sentence**.
   When the player types `look`, answer `A quiet garden. A brown flower pot stands in the grass.`
   Choose **Add**.
4. Do it again for `look pot`: `Something shiny is under the pot. It is a key!`
5. And again for `get key`: `You lift the pot and take the key.`

The last answer only talks about the key. One line of LOGIC gives it to the player.

6. In **LOGIC 2**, find the answer you just made. Click at the end of the line that starts with
   `if (said("get", "key"))`, press Enter, and type `get(i0);`. It should look like this:

   ```agi
   if (said("get", "key")) {
     get(i0);
     print("You lift the pot and take the key.");
   }
   ```

   `i0` means Object 0, the first object in the list. That is your key.

7. Click the lit button in the top bar.

![The three answers in the Garden's LOGIC, and the game saying that the hero takes the key](media/first-game-key-1.3.png)

**Try it:** click the game and type `look`, then `look pot`, then `get key`. Remember to press Enter
to close each message.

If a word gets a red line under it, something is missing there, often a `;` or a `"`. Compare it
with the code above. Until you have fixed it, the game keeps running the last version that worked.

## 6. Open the red door

The last room is the inside of the cottage, and the end of the game.

1. Scroll up to **ROOMS** in the list, click **+** and name the room `Cottage`. Choose the **Fill**
   tool, pick brown and click the picture. Draw more if you like: a table, a window, a cat.
2. Under Cottage, click **LOGIC 3**. Click at the end of the line `show.pic();`, press Enter and
   type:

   ```agi
   print("You are home. The end.");
   ```

3. Under Meadow, click **first_room · LOGIC 1**. Find the line that starts with
   `if (said("open", "door"))` and click just before the `if`. Paste this and press Enter:

   ```agi
   if (said("open", "door")) {
     if (has(i0)) {
       print("The key turns and the red door opens.");
       new.room(3);
     } else {
       print("The cottage door is locked.");
     }
   }
   ```

   `has(i0)` asks whether the player carries the key. If so, `new.room(3)` goes to Room 3, your
   Cottage. If not, the part after `else` runs. The old line below stays quiet now, because the
   first answer that fits is the one the player gets.

4. Click the lit button in the top bar.

## 7. Play it, keep it and share it

Click **Play** in the top bar. The game fills the screen and starts the way a player will see it.
Type `open door`: it is locked. Walk to the Garden, get the key, walk back and open the door again.
You are home.

Now let someone else try. Watch, and keep quiet: whatever they type that your game cannot answer is
your next idea. Go back to **Create** to add it.

Your game is stored in this browser, on this computer. Open **Settings → This game → Download…** to
keep a copy or give one away. **Project file** is your backup, with everything you need to go on
building. **Playable game** is for a friend to play. **Source files** is for other AGI tools. **Add
game** on the first page opens them.

## What to do next

- Put something in a room for the player to see and take. **Add → Thing to pick up** makes the
  object and its drawing.
- The [LOGIC cookbook](logic-cookbook.md) has points, timers, traps and more.
- Give your hero a new shirt. Open **hero_view** under **VIEWS**, choose **Recolour** and click the
  shirt. Pick a colour beside **To**, choose **Whole view** and click **Recolour**. Then click the
  lit button in the top bar.
- Click **Saved** in the top bar to open **History**, which has every earlier version of your game.
- The [Create guide](create.md) describes every editor, and the
  [LOGIC reference](logic-language.md) lists every command.
