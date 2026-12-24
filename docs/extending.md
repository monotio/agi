# Extension recipes

Start with the [working agreements](../AGENTS.md) and run the affected tests plus
`npm run check` before integration. See each new regression fail before fixing it.

## Adding a profile

1. Read the common AGI behavior contract and the target build's variants. For
   uncertain behavior, inspect an original interpreter you supply locally and
   record build, binary hash, addresses, controlled inputs and findings in
   [fidelity](fidelity.md).
2. Extend `ProfileId`, `AgiProfile` where needed, and `PROFILES` in
   [profile.ts](../src/runtime/profile.ts). Preserve released profile IDs. Add
   equivalent builds to `EQUIVALENT_BUILDS` only with evidence of equivalence.
3. Update detection in the same module and any release fingerprints in
   [knownGames.ts](../src/games/knownGames.ts). Add exact detection and observable
   behavior assertions in the profile and engine tests. Fixture-dependent
   evidence uses the explicit skips in `test/fixtures.ts`.
4. Select the profile in the app's interpreter settings and through the
   language server's `--profile ID`. The server reads `PROFILES` at startup.
   Regenerate the [command reference](logic-language.md#commands) if its
   vocabulary changes. Check imported game boot and the affected runtime path.

## Adding an agent tool

Define the operation and schema in its tool family under `src/agent/`, then
register it in `AGENT_TOOLS` in [tools.ts](../src/agent/tools.ts). Add access only
to the session allowlists that need it. For Create, inspect
[workspaceAgentTools.ts](../app/src/agent/workspaceAgentTools.ts):
`WORKSPACE_AGENT_TOOLS` combines project assistance, Notes and image operations.
Proposed resource edits go through coordinated candidate validation and the
shared ProjectSession submit path. **Apply** and **Apply changes automatically** use that same path.

Name the action in `VOCABULARY_ACTIONS` in
[vocabulary.ts](../src/vocabulary.ts). The model reads the description you write
beside the schema, so say there what the tool does, returns and refuses, and
describe a field only when its name, type and range do not explain its value.

Test valid output and refusals in the family's tests. A recurring failure becomes
a JSON case under `evals/fixtures/bad-cases/`, with
[offline replay](../evals/README.md#offline-verification). Visible review changes
need a real browser scenario and screenshots.

## Hosting an engine

Create an `Engine` with an `EngineHost` adapter from
[engine.ts](../src/runtime/engine.ts). Inject input, presentation, sound and host
interactions; keep platform APIs in the adapter.

This is a complete host for playing with a keyboard. It is the tested code of
[host-example.test.ts](../app/test/host-example.test.ts), whose folder its import
paths start from. The key codes are in [keys.ts](../src/runtime/keys.ts).

```ts
import { openContainer } from "../../src/container/container.ts";
import { parseWordsTok } from "../../src/logic/words.ts";
import { CycleClock } from "../../src/runtime/cycleClock.ts";
import { Engine, HostWait } from "../../src/runtime/engine.ts";
import { loadAppearance } from "../src/render/appearance.ts";
import { compositeFrame, FRAME_HEIGHT, FRAME_WIDTH } from "../src/render/composite.ts";

/** Host a game from its files, named in capitals as on the original disks. */
async function hostGame(files: ReadonlyMap<string, Uint8Array>) {
  const container = openContainer(new Map(files));
  const words = files.get("WORDS.TOK");
  const keys: number[] = [];
  const engine = new Engine(
    container,
    {
      // The engine draws messages and text into the frame. These calls announce them.
      print() {},
      displayAt() {},
      statusLine() {},
      takeInputLine: () => null,
      takeKeys: () => keys.splice(0),
      // The game waits for a key: park it here until press() answers.
      waitKey() {
        throw new HostWait();
      },
    },
    new Map(words ? parseWordsTok(words).map(({ word, id }) => [word, id]) : []),
  );
  const appearance = await loadAppearance(engine.profile.id, files);
  const rgba = new Uint8ClampedArray(FRAME_WIDTH * FRAME_HEIGHT * 4);
  const tickMs = 1000 / engine.timing.soundHz;
  const cycles = new CycleClock(0, engine.timing.timerIncrementMs);
  let now = 0;
  return {
    engine,
    /** The player pressed a key: a letter's ASCII code, or an `AGI_KEY` such as 0x4d00 for Right. */
    press(key: number) {
      if (engine.awaitingHostAnswer) engine.deliverHostAnswer(key);
      else keys.push(key);
    },
    /** Call this `engine.timing.soundHz` times a second. */
    tick() {
      now += tickMs;
      engine.advanceClock(tickMs);
      engine.soundTick();
      // An open message or a parked wait answers at once. The game's own speed paces the rest.
      const parked =
        engine.modalKind !== null || engine.continuationPending || engine.hostInteractionPending;
      if (parked || cycles.poll(now, engine.pacingDelay)) engine.tick();
    },
    /** The frame as 320x200 RGBA for `new ImageData(pixels, 320, 200)`, drawn over black. */
    pixels() {
      const picRow = engine.displayBase;
      compositeFrame({ ...engine.getPresentation(), picRow, appearance }, rgba);
      return rgba;
    },
  };
}
```

A frame becomes pixels in `compositeFrame`
([composite.ts](../app/src/render/composite.ts)). `engine.getPresentation()` gives the
160×168 picture with the objects in it, the 40×25 text cells and the message window's
border. `compositeFrame` draws them with the profile's colours and font. The engine
itself has no colours: a pixel is an AGI colour number from 0 to 15.

The other `EngineHost` methods are optional and add to this host. `soundOutput` receives
the notes to play. `saveGame` and `restoreGame` store the game's own save files.
`promptString` and `promptNumber` ask the player for an answer; without them the game
reads an empty text or 0.

A method that cannot answer at once throws `HostWait`, as `waitKey` does here. The game
stands still until `deliverHostAnswer`, and the next `tick()` continues it. The browser
implementation in [worker/host.ts](../app/src/worker/host.ts) answers prompts, saves and
key waits this way while it keeps serving the page.

The optional `prepareRoom` hook lets authored games supply a missing room during
`new.room`. Validate and install the complete resource transaction before
resuming room entry. The browser enables this hook through the project's
room-generation setting. Create with AI defaults on; imported, fixture and local
template games default off. The creator can change it in game Details. Follow the profile's native
room-entry behavior and test the host interaction with a real Engine and fake
ports, as described in the [test method](../AGENTS.md#tests-and-evals).
