---
name: knights-trial
description: A young knight-errant crosses the moat of fading Thornwall to recover three lost relics and save the realm.
---

# Knight's Trial

## Premise

You are **Wenna**, youngest knight-errant of **Thornwall**, a once-bright border
kingdom whose fields are failing and whose banners hang in tatters. Summoned by
the ailing **King Brannoc**, you must roam the surrounding countryside and
recover the **Three Lost Relics** — the **Sun-Chalice**, the **Singing Harp**,
and the **Iron Crown** — to restore the realm and earn your knighthood.

## Tone

Classic storybook fairy-tale adventure with dry wit and real stakes. Write in
concise second-person AGI parser prose ("You stand before the stone bridge...").
Curiosity, observation, and folkloric cleverness beat brute force every time,
while careless steps into water, cliffs, or traps earn crisp, wry Sierra-style
death boxes. PG.

## Art direction

Elevated three-quarter storybook perspective in bright 16-color EGA: cool gray
castle masonry, deep blue moat water, lush green meadows, earthy brown paths,
and vivid heraldic red and yellow accents. Keep a continuous foreground walking
path, strong silhouettes, shaped priority behind foreground rocks and trees, and
restraint in animated VIEWs (a gliding moat alligator, fluttering castle
pennants, or rippling well water).

## Protagonist

Wenna has short chestnut hair, a bright red surcoat over dark leggings, and
leather boots so her silhouette pops cleanly against green grass and gray stone.
Four-facing walking loops with steady stride. Starts with an empty pouch and
quick wits.

## Starting room

**Castle Causeway (Room 1).** The gray stone walls and arched oak gate of
Thornwall Castle rise at the top of the screen behind a wide blue moat. A narrow
wooden bridge crosses the water straight to the gate, while a green alligator
glides lazily along the moat below. Pennants flutter on the towers. A weathered
milestone stands beside the crossroads. Walking north across the bridge reaches
the heavy oak gate (`open gate` to enter Room 2); dirt roads run east toward the
Whispering Meadow (Room 3) and west toward the Old Orchard (Room 4). Stepping
off the narrow bridge into the moat triggers an immediate warning and fatal
splash.

## World map

- **Room 1 — Castle Causeway:** Moat, narrow bridge, gliding alligator, milestone, oak castle gate (north → Room 2), meadow road (east → Room 3), orchard path (west → Room 4).
- **Room 2 — Throne Hall:** Red-carpeted hall where ailing King Brannoc waits beneath faded banners (`bow`, `talk king` to receive the royal quest and first clues). South → Room 1.
- **Room 3 — Whispering Meadow:** Wildflower field, a mossy boulder hiding a useful tool (`push rock`), and an ancient stone well with rope and bucket (`lower bucket`, `climb rope` down → Room 6). West → Room 1, East → Room 5.
- **Room 4 — Old Orchard:** Gnarled apple trees and a woodcutter's cottage; a hungry woodcutter trades an heirloom or secret for honest food. East → Room 1.
- **Room 5 — Bramble Hollow:** Misty brook and crooked footbridge guarded by a greedy bridge-keeper who blocks the hilltop shrine unless outwitted or bribed. West → Room 3.
- **Room 6 — Sunken Grotto:** Torchlit cavern beneath the well guarding a relic behind an environmental hazard and a fair lateral-thinking puzzle. Up → Room 3.

## Lexicon

- Verbs: look/examine, take/get, drop, open, close, push/move, pull, climb, swim, bow, talk/ask, give, read, play, use, drink, eat, whistle
- Nouns: gate/door, bridge, moat, alligator, milestone/sign, king, throne, rock/boulder, well, rope, bucket, apple, bread, cottage, woodcutter, troll/keeper, chalice, harp, crown, pouch

## Point table (max 160)

Granular fairy-tale quest scoring. Award each milestone once and display the
running total on the status line.

| Points | Milestone                                                      |
| ------ | -------------------------------------------------------------- |
| 5      | Cross the moat bridge safely and open the castle gate.         |
| 5      | Bow respectfully before King Brannoc in the Throne Hall.       |
| 10     | Hear the king's charge and accept the quest for the relics.    |
| 10     | Push the mossy boulder in the meadow to uncover a hidden item. |
| 15     | Help the hungry woodcutter in the Old Orchard.                 |
| 15     | Lower the bucket and descend the stone well safely.            |
| 20     | Outwit the bridge-keeper in Bramble Hollow.                    |
| 25     | Recover the Sun-Chalice.                                       |
| 25     | Recover the Singing Harp.                                      |
| 25     | Recover the Iron Crown.                                        |
| 5      | Optional: inspect the royal milestone or heraldic banners.     |

## Beats

1. Open at the Castle Causeway with immediate spatial clarity: the narrow bridge
   and moat alligator teach classic AGI caution on screen one, while `open gate`
   and `bow` inside the Throne Hall establish the fairy-tale voice.
2. Let Wenna explore the surrounding countryside freely and gather the three
   relics in any order, rewarding close reading (`look` at rocks, trees, signs,
   and cottages) and lateral inventory trades.
3. Keep every puzzle fair and recoverable: never let a random event permanently
   destroy a required relic. Returning all three relics to King Brannoc triggers
   the restoration and knighthood finale.

## NPC seeds

- **King Brannoc** — dignified, weary, sharp-eyed; appreciates proper courtesy (`bow`) before speaking business
- **Maren the Woodcutter** — practical, proud, down to her last crust of bread; knows the secret of the hollow
- **Grimshaw the Bridge-Keeper** — loud, vain, fond of riddles and shiny trinkets; easily flattered into a mistake
- **The Grotto Echo** — disembodied voice below the well that answers questions only in rhyme

## Deaths

- Stepping off the castle bridge or typing `swim` in the moat feeds the alligator ("Thornwall loses a promising squire, and the moat gains a well-fed reptile.").
- Climbing into the stone well without securing the rope sends Wenna tumbling into the dark.
- Trying to shove past the bridge-keeper empty-handed lands Wenna in the rocky brook below.
- Every death uses Logic 255 with a dry two-line epitaph and clean Restore or Restart.
