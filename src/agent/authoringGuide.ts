import { VOCABULARY, toolDescription, parameterDescriptions } from "../vocabulary.ts";
/**
 * What this project knows about making a good AGI game: recipes with working
 * LOGIC, and notes on how the shipped Sierra interpreters and games behave
 * (the fixtures, their logic, and the disassembled 2.411 to 3.002.149 builds).
 * The authoring agent reads it on demand through `read_authoring_guide`;
 * people read the same text in docs/logic-cookbook.md, which
 * scripts/generate-logic-cookbook.ts writes. The system prompt stays short and
 * stable for prefix caching; this is the long-form material behind it.
 *
 * Keep every claim tied to a verified behavior or a fixture; opinions are
 * phrased as guidance, not as engine facts.
 */

import type { AgentToolResult } from "./agentState.ts";
import type { ToolDefinition } from "./tools.ts";

export interface GuideTopic {
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  /** Notes about the agent's own tools, left out of the public cookbook. */
  readonly agentNotes?: string;
}

export interface LogicRecipe {
  readonly title: string;
  /** The guide topic the agent finds it under. */
  readonly topic: string;
  /** What the game needs before the code works, besides the words it tests. */
  readonly needs?: string;
  /** Where a person clicks for it, left out of the agent's copy. */
  readonly inEditor?: string;
  /** Complete LOGIC for the end of a room, with flags and variables no other recipe uses. */
  readonly code: string;
  readonly how: string;
}

export const LOGIC_RECIPES: readonly LogicRecipe[] = [
  {
    title: "Pick up an object",
    topic: "puzzles-and-inventory",
    needs: "An object called `key` in OBJECTS, with its Room set to this room.",
    code: `if (said("get", "key")) {
  if (has(i0)) {
    print("You already have the key.");
  } else {
    if (obj.in.room(i0, current_room)) {
      get(i0);
      print("You take the key.");
    } else {
      print("You see no key here.");
    }
  }
}`,
    how: "`i0` is the first object in OBJECTS, `i1` the second. `obj.in.room` checks that the key lies in this room, and `get` gives it to the player.",
  },
  {
    title: "Show an object until the player takes it",
    topic: "puzzles-and-inventory",
    needs:
      "The `key` object from the first recipe, and a drawing of it. Here it is VIEW 1. Use this in place of the first recipe.",
    inEditor:
      "Click **+** beside VIEWS and draw the key with the Pencil. In a Starter game, that is VIEW 1.",
    code: `if (isset(new_room) && obj.in.room(i0, current_room)) {
  load.view(1);
  animate.obj(o1);
  set.view(o1, 1);
  position(o1, 110, 120);
  ignore.objs(o1);
  draw(o1);
}
if (said("get", "key")) {
  if (obj.in.room(i0, current_room)) {
    get(i0);
    erase(o1);
    print("You take the key.");
  } else {
    print("You see no key here.");
  }
}`,
    how: "`o0` is the hero and `o1` the next thing on the screen. `position` places its bottom left corner: 110 pixels across, 120 down. `ignore.objs` lets the hero walk past it, and `erase` takes it off the screen.",
  },
  {
    title: "Open a door with a key",
    topic: "puzzles-and-inventory",
    needs: "The `key` object from the first recipe, and a room behind the door. Here it is Room 3.",
    code: `if (said("open", "door")) {
  if (has(i0)) {
    print("The key turns and the door swings open.");
    new.room(3);
  } else {
    print("The door is locked.");
  }
}`,
    how: "`has` is true while the player carries the object. `new.room` leaves this room at once, so the message comes first.",
  },
  {
    title: "Answer only when the hero stands close",
    topic: "puzzles-and-inventory",
    code: `if (said("knock")) {
  if (posn(o0, 10, 95, 40, 115)) {
    print("Nobody answers.");
  } else {
    print("Walk up to the door first.");
  }
}`,
    how: "`posn` is true while the hero's feet are inside a box: left, top, right, bottom.",
    inEditor: "Point at a spot in the room's PICTURE to see its numbers under the picture.",
  },
  {
    title: "Let something happen only once, and score it",
    topic: "puzzles-and-inventory",
    needs:
      "The highest score, which is all the points in your game added up. In a Starter or Boilerplate game, add `assignn(max_score, 5);` to LOGIC 0, on a new line after `set(f200);`.",
    inEditor: "LOGIC 0 is **boot_logic** under SHARED LOGIC.",
    code: `if (said("shake", "tree")) {
  if (isset(f40)) {
    print("The tree has nothing left to drop.");
  } else {
    set(f40);
    addn(score, 5);
    print("An apple lands on your head. Five points!");
  }
}`,
    how: "`f40` is a flag, an on/off value. It starts off, and it stays on once `set` has run, so the points are given one time.",
  },
  {
    title: "Trade one object for another",
    topic: "puzzles-and-inventory",
    needs:
      "Objects `apple` and `lantern`, second and third in OBJECTS. The lantern starts nowhere.",
    inEditor:
      "Set the Room of the lantern to **Nowhere**. To try the trade at once, set the Room of the apple to **Carried by the player**.",
    code: `if (said("give", "apple")) {
  if (has(i1)) {
    drop(i1);
    get(i2);
    print("The guard eats the apple and hands you a lantern.");
  } else {
    print("You have no apple.");
  }
}`,
    how: "`drop` takes the object out of the game. To leave it on the ground in this room, use `put(i1, current_room);`.",
  },
  {
    title: "Say something different each time",
    topic: "puzzles-and-inventory",
    code: `if (said("talk", "parrot")) {
  random(1, 3, v41);
  if (equaln(v41, 1)) { print("Squawk! Pieces of eight!"); }
  if (equaln(v41, 2)) { print("Squawk! Look behind the waterfall!"); }
  if (equaln(v41, 3)) { print("The parrot pretends to be asleep."); }
}`,
    how: "`v41` is a variable, a number from 0 to 255. `random` puts a number from 1 to 3 in it.",
  },
  {
    title: "Leave by the edge of the screen",
    topic: "walking-barriers-and-water",
    needs: "A room to the right. Here it is Room 2.",
    code: `if (equaln(ego_edge, 2)) {
  new.room(2);
}
if (isset(new_room) && equaln(prev_room, 2)) {
  position(o0, 145, 140);
}`,
    how: "`ego_edge` is 1 at the top, 2 at the right, 3 at the bottom and 4 at the left. The second part runs when the hero comes back from Room 2, and puts the hero by that edge. Room 2 needs a way back: the same recipe with 4 for the left edge, the number of this room, and `position(o0, 8, 140);`.",
  },
  {
    title: "Stand still when the hero stops",
    topic: "walking-barriers-and-water",
    inEditor: "**Add → Place hero** writes these lines for you.",
    code: `if (equaln(ego_direction, 0)) {
  stop.cycling(o0);
  set.cel(o0, 0);
} else {
  start.cycling(o0);
}`,
    how: "A VIEW keeps moving its legs until LOGIC stops it. Starter's first room already does this; a room whose LOGIC you write needs it too.",
  },
  {
    title: "End the game at a dangerous place",
    topic: "walking-barriers-and-water",
    needs:
      "A Trigger on the dangerous spot in the room's PICTURE, and the game-over LOGIC 255 that Starter and Boilerplate games have.",
    inEditor:
      "To draw the Trigger, open the PICTURE and choose **Priority** at the top. Pick **2** in the row of numbers under the picture, and draw with the Rectangle tool and **Filled** ticked.",
    code: `if (isset(ego_on_trigger)) {
  print("The old bridge breaks under your feet.");
  call(255);
  return;
}`,
    how: "`ego_on_trigger` is on while the hero's feet touch a Trigger. LOGIC 255 freezes the room and offers Restore and Restart.",
  },
  {
    title: "Wait, then do something",
    topic: "timing-and-pacing",
    code: `if (said("light", "fuse")) {
  assignn(v40, 50);
  print("The fuse hisses. Run!");
}
if (greatern(v40, 0)) {
  decrement(v40);
  if (equaln(v40, 0)) {
    print("BOOM!");
  }
}`,
    how: "A room's LOGIC runs about ten times a second. `v40` counts down from 50 by one each time, so this waits five seconds while the game keeps running.",
  },
  {
    title: "Walk the hero in a scene",
    topic: "cutscenes-and-interfaces",
    code: `if (said("follow", "path")) {
  prevent.input();
  move.obj(o0, 120, 150, 1, f41);
}
if (isset(f41)) {
  reset(f41);
  accept.input();
  print("The path ends here.");
}`,
    how: "`move.obj` walks the hero to a spot, 120 across and 150 down, one pixel a step. It turns `f41` on at the end of the walk. Between `prevent.input` and `accept.input` the player cannot type.",
  },
  {
    title: "Tell a story on a black screen",
    topic: "text-and-captions",
    needs:
      "A new room for the story, with this as its whole LOGIC, and a door or `new.room` in another room that leads to it. The game continues in Room 2.",
    code: `if (isset(new_room)) {
  prevent.input();
  text.screen();
  set.text.attribute(15, 0);
  assignn(v42, 1);
  assignn(v43, 16);
}
if (have.key()) {
  graphics();
  new.room(2);
}
decrement(v43);
if (equaln(v43, 0)) {
  assignn(v43, 16);
  if (equaln(v42, 1)) { display(4, 3, "Light-years from home, a survey ship"); }
  if (equaln(v42, 2)) { display(5, 3, "drifts toward an uncharted star."); }
  if (equaln(v42, 3)) { display(7, 3, "Nobody aboard has noticed yet."); }
  if (equaln(v42, 5)) { graphics(); new.room(2); }
  increment(v42);
}`,
    how: "`v42` is the line to show next and `v43` counts down to it. Any key skips to the game.",
  },
  {
    title: "Point at things with a cursor",
    topic: "cutscenes-and-interfaces",
    needs:
      "A new room, with this as its whole LOGIC and a chest in its PICTURE, and a cursor drawn in a new VIEW. Here it is VIEW 5. The Enter key also needs a line in LOGIC 0: add `set.key(13, 0, 20);` after `set(f200);`.",
    code: `if (isset(new_room)) {
  load.pic(current_room);
  draw.pic(current_room);
  show.pic();
  load.view(5);
  animate.obj(o0);
  set.view(o0, 5);
  set.priority(o0, 15);
  ignore.blocks(o0);
  ignore.horizon(o0);
  position(o0, 80, 100);
  draw(o0);
  assignn(v46, 0);
  clear.lines(23, 24, 0);
}
get.posn(o0, v44, v45);
if (greatern(v44, 100) && greatern(v45, 60) && lessn(v45, 120) && !equaln(v46, 1)) {
  assignn(v46, 1);
  reposition.to(o0, 120, 90);
  display(23, 1, "Press ENTER to open the chest.");
}
if (equaln(v46, 1) && (lessn(v44, 101) || lessn(v45, 61) || greatern(v45, 119))) {
  assignn(v46, 0);
  clear.lines(23, 24, 0);
}
if (controller(20) && equaln(v46, 1)) {
  set(f42);
  print("The chest creaks open.");
}`,
    how: "The hero is the cursor, as in Manhunter. `get.posn` reads where it points, and `v46` remembers that it is on the chest.",
  },
];

function recipeText(recipe: LogicRecipe): string {
  return `${recipe.title}. ${recipe.needs ? `Needs: ${recipe.needs} ` : ""}${recipe.how}\n\n\`\`\`agi\n${recipe.code}\n\`\`\``;
}

export const AUTHORING_GUIDE: Record<string, GuideTopic> = {
  "text-and-captions": {
    title: "Text and messages",
    summary:
      "How display, print and the text rows behave on the graphics screen, and how the classics paced displayed text and bubbles.",
    body: `Text and graphics share one screen in the interpreter. Everything below follows from that.

- display(row, col, message) writes at a text cell: 40 columns by 25 rows, each cell 4 picture pixels wide and 8 tall, row 0 at the top. The picture band normally starts at row 1 with the status line on row 0 and the input line at row 22 or 23 (configure.screen). A message may contain \\n: the text continues on the next row at column 0, not at the starting column. Text past column 39 also wraps to the next row at column 0, and the row stops at 24. Author two-line displayed text as two display calls at the same column when you want them aligned; one message with \\n gives a hanging layout.
- Displayed text stays until something repaints it. show.pic repaints the whole picture band and wipes every displayed text there. add.to.pic paints its opaque pixels into the picture for good, text included. draw(o) hides the older text under the pixels it paints, and that text returns when the screen object moves on or is erased. erase(o) and every updating screen object's per-cycle redraw restore the pixels saved at the draw, so text written over a moving or animating screen object is gone by the next frame. Place displayed text on quiet ground, or stop.update the screen object that shares the area.
- clear.text.rect(top, left, bottom, right, color) paints a text-cell rectangle in a color and is the tool for erasing a displayed text cleanly (color 0 on a black band, 15 inside a white bubble). clear.lines(top, bottom, color) does the same across full rows. Both paint opaque cells; a picture drawn afterwards covers them.
- set.text.attribute(fg, bg) sets the colors for following display calls and windows. Black on white inside a white VIEW with text reads well at native resolution; yellow (14) on black is the classic instruction color. Restore 15 on 0 when done.
- print(message) opens a modal window centred in the picture band and waits for Enter; print.at places it. Windows word-wrap at the width you give and are the right form for narration and parser responses. Keep routine responses to one or two lines; reserve longer windows for discoveries.
- text.screen() switches to a full text screen (black, 40 by 25); graphics() returns. The Space Quest intro shows its story displayed text this way, one display per row every 16 cycles, counted with a variable decremented each cycle, and polls have.key() once per cycle so any key skips ahead. Use text.screen for credits, letters and long intros. Use a message window for room descriptions.
- VIEWs with text in the Mixed-up Mother Goose demonstration are a bubble VIEW drawn with draw(o) at priority 14 or 15, text displayed inside it at fixed rows and columns, a cycle variable to hold it, then clear.text.rect over the words and a redraw of the bubble cel with a picture inside. Copy the shape: draw the bubble first, write the text second, erase text before erasing the bubble.
- The Sierra demo menu paints rows 0..9 black with clear.text.rect, displays the instructions, then add.to.pic's the game cards on top of the black band. Paint first, draw second, because a later drawing wins.
- Write direct, concrete messages that name visible items and immediate outcomes. Keep narration inside the game world. For an unavailable action, give a concrete in-world reason.`,
  },
  "timing-and-pacing": {
    title: "Cycles, clocks and pacing",
    summary:
      "What a cycle is, how cycle_speed, cycle.time and step.time relate, and how to pace sequences without freezing the game.",
    body: `The interpreter runs one logic pass and one object update per cycle; cycle_speed is the delay between cycles in twentieths of a second (2 is the usual speed, ten cycles a second). Sound and the clock variables run on their own timers, independent of cycle_speed.

- cycle.time(o, v) sets how many cycles pass between cels; step.time(o, v) how many between movement steps; step.size(o, v) the pixels per step. Set them once on room entry from a variable you initialised there. Resetting cycle.time every cycle restarts its countdown and stalls the animation.
- Pace sequences with cycle variables: assignn(v40, 60); then decrement(v40) each cycle and act at equaln(v40, 1). The Space Quest intro paces its displayed text this way, the Mother Goose bubble holds for 60 cycles, and the demo pack times every beat with variables. Variables keep the game running, screen objects animating and keys polled.
- The clock variables clock_seconds (seconds), clock_minutes (minutes), clock_hours (hours) and clock_days (days) advance in real time. Sierra's 3.002 title screens spin on them inside one logic pass: assignn(clock_seconds, 0); L: if (greaterv(v49, clock_seconds)) { goto L; }. That is a busy-wait; the whole interpreter stops until the seconds pass and no screen object moves meanwhile. The engine parks such a loop and resumes it each tick, and reports an error if it waits more than ten minutes. Prefer variables; use a clock wait only for a deliberate freeze such as a title card.
- have.key() polled once per cycle is the skip-key idiom: if (have.key()) { ... skip ... } lets Enter or Space leave an intro at any time. A loop that spins on have.key() inside one pass waits for a key and stops everything else, which is fine on a text screen that says Press any key.
- sound(n, f) starts a sound and sets flag f when it ends, so a sequence can wait for its music to finish before moving on. Sounds keep playing through clock waits and modal windows. A loop that waits inside one pass sees only a sound's flag, the clock variables and have.key() change; the flags of end.of.loop, reverse.loop and move.obj change after the pass, so test those once per cycle.
- Direction keys toggle: pressing the direction the ego already walks stops it. Automated drivers and cutscene LOGIC must make one decision per cycle and press a new direction when changing course. Border contact variables ego_edge (ego's edge), edge_object (the other object) and edge_object_edge (its edge) are set for exactly one cycle and cleared at the start of the next movement pass; read them in the same cycle they occur.
- One decision per cycle also applies to keys the logic reads through controller(): a key sets its controller for the cycle it arrives in.`,
  },
  "views-loops-and-cels": {
    title: "VIEWs, loops and cels",
    summary:
      "Selection rules for views, loops and cels, what draw and erase do, and how the classics dressed a room.",
    body: `${VOCABULARY.view.help} ${VOCABULARY.actor.technical}

- set.view keeps the object's current loop when the new view has that many loops and otherwise takes loop 0; set.loop, set.loop.v and the automatic direction-driven loop change keep the current cel when the new loop has that many cels and otherwise take cel 0. Nothing resets to 0 on its own. To restart an animation from its first cel, call set.cel(o, 0) explicitly. Manhunter's knife game leans on this: it re-selects the barker's loop every cycle while waiting for his cel to come round.
- animate.obj(o) initialises the object; select view, loop, cel and position before draw(o). draw makes it visible and starts update processing; erase removes it and restores what was under it. stop.update(o) freezes a drawn object as picture detail that no longer costs a redraw and no longer wipes text near it; start.update resumes.
- Four-loop views follow the direction table: loop 0 right, 1 left, 2 down, 3 up, chosen from the object's direction each step unless fix.loop holds it. Two- and three-loop views use loops 0 and 1 for right and left only. Mirror loops save bytes: the view format lets a loop mirror another.
- Put the neutral standing pose in cel 0 and the walking strides after it. Use a common canvas per loop because AGI draws from the left edge and uses the full cel width for walking.
- Cel width and height come from the cel; the object's feet row is its bottom row. screen objects clip at the screen edge and the interpreter clamps a placement that would leave the screen.
- end.of.loop(o, f) plays to the last cel and sets f; reverse.loop(o, f) plays back to cel 0. Both install a one-cycle delay before the first change, so a completion flag arrives one cycle later than a naive count suggests. Use them for doors, levers and gestures that must finish before the next step.
- Priority: a screen object takes the priority band of its feet row (4 at the top, rising by one every twelve rows) unless set.priority fixes it. PICTURE pixels painted at a higher priority occlude the screen object; paint doorway casings and foreground rocks at the band above the floor they stand on. Priority 15 is drawn over everything and skips barrier and water checks, which is how cursors and floating labels behave.
- Scale the ego first. The classic ego is 6 to 10 pixels wide and 28 to 36 tall; doors, chairs and beds must fit that figure on the same feet row. Compose a frame with the real ego before drawing any other screen object.
- Two or three restrained environmental animations, a pennant, a drip, a blinking light, carry a room. Give each a readable phase pattern and a slow cycle.time. Crowds of tiny animations flicker at native resolution.`,
    agentNotes: `- When using generate_view_art for a walker, choose layout "four_direction" to draw right, front and back together and mirror the right profile for loop 1.`,
  },
  "walking-barriers-and-water": {
    title: "Walking, barriers, triggers and water",
    summary:
      "How the Walk (AGI control) judges a step, how triggers and water flags really latch, and how to hand ego to and from LOGIC.",
    body: `Every step of every object is judged against the control priorities under its feet row, the cel-wide row of pixels at its feet. The interpreters scan that row left to right:

- Walk (AGI control): Wall 0 stops screen objects. Gate 1 stops screen objects unless LOGIC calls ignore.blocks. Trigger 2 tells LOGIC the ego is touching it: ego_on_trigger is set for ego when ANY feet row pixel touches control 2, so a one-pixel-wide trigger line is enough and ego cannot stand across it without triggering. Water 3 marks water: ego_in_water is set only when EVERY feet row pixel is on water, so a shoreline reads as land until the whole footprint is in. obj.on.water and obj.on.land gate movement with that all-cells rule.
- Priority 15 objects skip the scan entirely and clear both flags. Fixed priority does not skip it.
- Paint barriers along the visible obstacle they represent and leave exits open; a stray control-0 pixel in a doorway is the most common walking bug. A priority fill floods the connected region, so close every outline before filling. Keep open floor at 4.
- Room edges: ego touching an edge sets ego_edge (1 top, 2 right, 3 bottom, 4 left) for one cycle; the room logic reads it and calls new.room. set.horizon(y) keeps ego below the sky line unless ignore.horizon.
- Scripted movement: move.obj(o, x, y, step, f) walks an object to a point and sets f on arrival. On ego it takes control away from the player until arrival or a border stop, then hands it back and zeroes ego_direction. A zero-distance move.obj on ego is the idiom for handing control back after a scripted placement. program.control and player.control switch it explicitly; wander(o) and follow.ego(o, distance, f) are the other motions.
- On new_room, assign a reserved variable an interval of 2 or 3 and pass it to cycle.time(o0, variable). Compare ego's get.posn with the previous cycle. When ego's direction is zero or its position stays blocked, use stop.cycling(o0) and set.cel(o0, 0). Call start.cycling(o0) when ego is moving.
- reposition(o, dx, dy) moves an object by variable deltas and runs the placement check at once, so LOGIC can slide ego along a trigger line and wait for the exact pixel where a flag fires. The Gold Rush demonstration does exactly that to reach one coordinate.
- Death and failure: when the player walks into danger, decide it from the Walk (AGI control) or a posn() box, print a short message with a wry line, and offer restore. Keep the dangerous area visibly different so the death is fair.`,
    agentNotes: `- In write_room scaffolds, set room_ego_scripted while a cutscene controls ego's animation and reset it when the player takes over. Use playtest_room captureTicks during walking, after stopping, and at a wall. Check the transition again in the next authored room.`,
  },
  "cutscenes-and-interfaces": {
    title: "Cutscenes, intros and alternative interfaces",
    summary:
      "Structures the Sierra games used for intros, demonstrations, cutscenes and the cursor-driven Manhunter interface.",
    body: `- Room entry: on isset(new_room) load and draw the picture, position ego, set the horizon, place props and enable input. Everything else is per-cycle logic. new.room resets objects and clears the loaded resources; keep persistent world state in flags and variables 32 and above.
- A cutscene is a small state machine: a state variable, cycle variables, move.obj with completion flags, and prevent.input while it runs. Advance the state when a variable reaches 1 or a flag sets, and end with accept.input and player.control. The Manhunter tracker, the demo pack's six demonstrations and the Space Quest intro are all built this way.
- Intro sequence, Space Quest style: title picture, version and credits on rows 22..24, a logo animation with screen objects (give them cycle.time, step.time and step.size first: objects animated before the first new.room have no cadence), then text.screen with displayed text paced by a variable and skippable with have.key, then new.room to the first playable screen.
- Demonstration mode: the demo pack toggles selections with number keys, runs each demonstration as a sequence of rooms and returns to a menu room. Every prompt is printed with message_no_wait kept set so windows stay open; a key or a countdown variable closes them. Attract modes make good tutorials.
- Cursor interface (Manhunter): ego is a cursor screen object at priority 15 that the arrow keys move; each room checks get.posn against rectangles, stores a hotspot number in a variable, snaps the cursor to an anchor and displays the action on rows 23 and 24 ("Press <ENTER> to look."). Enter is a controller shared by every room. Hotspot registration fires on entry to the region, so pressing Enter right after the snap performs the intended action while moving on can leave the region. This is how to build point-and-click puzzles, map screens and menus in AGI without a parser.
- Map travel (Manhunter): a map room with pages; pushing the cursor off an edge sets ego_edge and the logic turns the page; hotspots per page carry destination room numbers.
- Skill games inside a room: the knife throw and the Kewpie doll booth sweep an object back and forth and judge Enter by the object's position at that cycle, then animate the result with a short countdown variable. The player learns the rhythm; the logic stays simple.
- Save points: save.game carries variables, flags, objects, strings and the game's resource replay. Restore replays those recorded resources; it does not re-enter the room or set new_room. Keep no_save_loads clear around the loads and draws needed to rebuild a normal save. The app's separate autosave carries its own complete screen reconstruction and displayed text state, including operations no_save_loads excluded; that support does not change save.game.`,
  },
  "puzzles-and-inventory": {
    title: "Puzzles, parser and inventory",
    summary:
      "WORDS, said() patterns, objects and the puzzle shapes the golden-age games returned to.",
    body: `- Register every word before its said() handler; synonyms belong to the same word group so "get", "take" and "grab" share one number. said(1, ...) matches any word; 9999 accepts the rest of the line where the profile allows it. Handle the unknown-input case in the room with a useful hint rather than a generic refusal.
- Inventory objects live in the OBJECT table with a starting room; get(i0) moves it to the player (room 255), has(i0) tests that, put(i0, current_room) leaves it in the current room and drop(i0) takes it out of the game (room 0). Keep object names short and concrete: "Medallion", "Data Card". The status inventory (Tab or a controller calling status()) lists carried objects; with inventory_select set the player can select one and selected_item receives its number, or 255 on cancel. Manhunter builds a whole puzzle on this: the barker gives you a look, and showing object 13 within eight seconds earns the prize.
- Puzzle shapes that recur: find the key object across rooms and use it at one place; a locked door with a visible hint about what opens it; an NPC who wants an object and gives another; a timed chase where the exit must be found before a variable reaches zero; a skill game with a learnable rhythm; a maze whose walls are the Walk (AGI control) and whose reward is counted in flags (the demo pack's arcade maze collects twelve squares, each a flag). Chain them so each solved puzzle opens the next screen or unlocks a conversation.
- Fairness: every death should be foreshadowed by something the player can see or read; every essential object should be visible in the picture or named in a look description; every puzzle should have at least one in-world hint reachable by looking. The classics were unforgiving about walking dead states; give every puzzle a reachable solution or a visible warning before a lasting consequence.
- Points: add score with the scoring variable score on first completion of each step (check a flag), and set the maximum in max_score so the status line reads well. Small awards for looking and finding, larger ones for solving.
- Text economy: the parser response that names the concrete object, action or consequence first reads best. Write the look description of a room as three to five sentences that mention every interactive object once.
- State discipline: one flag per world fact, one variable per remembered number, variables 32 and above for authored state. Inspect existing logic and bindings before allocating state; the supplied boilerplate uses ordinary IDs that you can change with coordinated edits to its callers and state. Record what each flag and variable means in the plan as you introduce it.`,
  },
  "sierra-craft": {
    title: "What made the Sierra games memorable",
    summary:
      "Composition, color, humor, pacing and detail: the craft habits worth carrying into new adventures.",
    body: `- Composition first. A Sierra screen reads as one picture: a horizon or wall plane, a middle ground where the action happens and a foreground element that frames it. The ego stands on a clear floor plane with enough room to walk. Decide where the player enters and leaves before drawing anything.
- Economy of means. Sixteen colors, filled polygons and a few lines. Broad fills carry the mood; a single dithered band suggests distance or water; detail is spent where the eye lands, on the object the puzzle needs. Isolated speckles and texture everywhere read as noise at native resolution.
- Color as identity. Each location keeps a palette: a cool blue and grey castle, a warm brown and green forest, a hot red and yellow volcano. Use two or three colour bands for sky gradients. Night scenes drop to blue, black and one light source.
- Layering with Priority. Doorframes, tree trunks and rocks painted one band above the floor let the ego walk behind them; that single trick gives depth to a flat picture. Test it by walking the real ego behind and in front.
- Small readable screen objects. The ego's silhouette must be recognisable at 8 by 32 pixels: contrasting hair, tunic and legs; one accent color. Animate the walk with four cels and keep the feet on the feet row. Reactions are one or two cels: a raised arm, a turned head.
- Humor grows from consequence. The famous deaths and refusals were funny because they answered exactly what the player tried ("You have died. Perhaps that was not the wisest choice."). Write the specific response to the action; let the restore prompt follow quickly.
- Reward looking. Every room deserves a look description that hints at its puzzle, and every named object a look response. Players who read are rewarded with points and clues.
- Music and sound sparingly. A room theme on entry, a short jingle for a discovery, a distinct death sound. Silence in between makes the cues land.
- Pace the story. Intro displayed text, a first easy puzzle, then widening freedom; a mid-game hub with several open threads; a climb to a finale with a cutscene. Save the longest text for the ending.
- Playtest as a stranger. Walk every exit, try the obvious wrong verbs, read every response aloud. Fix the first thing that confuses before adding anything new.`,
  },
  "base-template": {
    title: "The base template: menus, death and fallbacks",
    summary:
      "What the supplied logic 0 and logic 255 already do for a new game, and how a room plugs into them.",
    body: `New games are seeded with editable boilerplate before the first room. Use it as a recommended starting point when it fits, or extend or replace any part to serve the brief. These are ordinary game resources, with no protected ownership or reserved template ranges.

- Logic 0 builds File, Action, Speed, Sound and Help menus on boot and turns on the status line. ESC opens the menu. F5 saves, F7 restores, F9 restarts, F1 shows help, F2 toggles sound and TAB lists the inventory. During play, call.v(current_room) runs your room before the menu controllers and parser fallback. The fallback says "I don't know the word" for an unknown word and "I don't understand that" when no said() matched. If your room answers without a said() match, set(input_handled) after the response.
- To end play, print your death line, call(255) and return immediately. The current template freezes the room, stops the previous sound, plays the death cue and opens a message window. Save is disabled. F7 restores, F9 restarts, ESC opens the menu and the parser accepts restore, restart or quit. A cancelled restore leaves the room frozen. Check the installed sources before relying on these controls in an existing project. Playtest the recovery path if you change the handler.
- Read logic 0 and logic 255 for their current state, controller and string usage before editing. Update affected references together when reusing IDs or changing conventions. Automatic allocation avoids IDs used by the current code; explicit bindings and edits can coordinate a rewrite. Playtest boot, input and any menu/death behavior affected by your changes. A fair death still needs a fair cause: the hazard belongs in your room's picture and priority plane.`,
    agentNotes: `- read_logic returns the sources of logic 0 and logic 255.`,
  },
};

export const AUTHORING_GUIDE_TOOL: ToolDefinition = {
  name: "read_authoring_guide",
  description: toolDescription(
    "read_authoring_guide",
    "Design and engine notes distilled from the shipped Sierra games and interpreters: the base template's editable menus, death and parser fallbacks, text and displayed text, timing, screen objects, walking and water, cutscenes and interfaces, puzzles and inventory, and the craft that made the classics memorable. Null topic lists the topics; a topic name returns its notes. Read the relevant topic before designing a room, an intro, a displayed text or a puzzle.",
  ),
  parameters: parameterDescriptions("read_authoring_guide", {
    type: "object",
    additionalProperties: false,
    properties: {
      topic: {
        type: ["string", "null"],
        enum: [...Object.keys(AUTHORING_GUIDE), null],
      },
    },
    required: ["topic"],
  }),
};

export function readAuthoringGuide(args: Record<string, unknown>): AgentToolResult {
  const topic = args["topic"];
  if (topic == null) {
    return {
      success: true,
      message: `Authoring guide topics:\n${Object.entries(AUTHORING_GUIDE)
        .map(([key, entry]) => `- ${key}: ${entry.title}. ${entry.summary}`)
        .join("\n")}`,
      details: { topics: Object.keys(AUTHORING_GUIDE) },
    };
  }
  const entry = typeof topic === "string" ? AUTHORING_GUIDE[topic] : undefined;
  if (!entry)
    return {
      success: false,
      error: `Unknown topic ${JSON.stringify(topic)}. Topics: ${Object.keys(AUTHORING_GUIDE).join(", ")}.`,
    };
  const recipes = LOGIC_RECIPES.filter((recipe) => recipe.topic === topic).map(recipeText);
  return {
    success: true,
    message: [
      entry.title,
      [entry.body, entry.agentNotes].filter(Boolean).join("\n"),
      ...(recipes.length
        ? ["Recipes. Inspect the game's allocations before reusing their numbers.", ...recipes]
        : []),
    ].join("\n\n"),
    details: { topic, title: entry.title },
  };
}
