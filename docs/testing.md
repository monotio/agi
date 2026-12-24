# Testing

This guide covers the checks beyond the standard gate: optional game fixtures,
compatibility scenarios, walkthrough proofs, recorded game tests and the tools
behind them. Start with [Contributing](../CONTRIBUTING.md#development) to
install dependencies and run the standard checks. Run all commands from the
repository root unless stated otherwise.

The engine and app test suites run without any commercial game files. Synthetic
cases use original test resources, and fixture-dependent cases report explicit
skips when their inputs are missing. Authoring model evaluations have their own
[eval guide](../evals/README.md).

## Testing compatibility

Prefer small, original resources with hand-computed expectations. Real games
add a second layer: if you own a game, you can place its files locally and
enable the compatibility suites for that edition.

### Optional fixtures

Place a game's files in any subfolder under `games/`, such as `games/kq1/` or
`games/kings-quest-1/`. Fixture discovery indexes games by content hash
(SHA-256 of `WORDS.TOK`), so folder names are arbitrary. Fan-made and
self-authored games are recognized by `WORDS.TOK` or `GAME.JSON` and playable
in tests and in the app; a `METADATA.JSON` may supply a title and author for
one the catalog does not know. Development discovery recognizes AGI v2 split
directories and v3 combined directories; play them from the same **Your games**
gallery as saved projects. Installed game folders are ignored by git and
excluded from production builds.

Copy the complete game installation: its directory files, `WORDS.TOK`,
`OBJECT`, every volume file (`VOL.*`, or a v3 game's prefixed `<PREFIX>VOL.*`)
and the interpreter files. Without a game its tests are skipped: a fresh clone skips
about 200 unit tests, and the closing line of the run counts them. Run one test file by
itself with `node --test`, or a browser spec, to read which folder and files it wants. A fresh
clone's passing synthetic tests do not establish fixture compatibility. See
[test/fixtures.ts](../test/fixtures.ts) for the shared checks and
[test/game-fixture.ts](../test/game-fixture.ts) for loading resources.

The released Adventure Department fixtures are already preserved in
`app/test/formats/`. Install their original bytes for local compatibility checks:

```bash
unzip -n app/test/formats/game-v1.zip -d games/adventure-department-1.0
unzip -n app/test/formats/tutorial-1.1.zip -d games/adventure-department-1.1
```

Keep the versioned folder names: 1.1 shares its vocabulary with the current game,
while its resource bytes differ. The loader preserves that explicit edition.

Commercial game data belongs in local fixtures. AGI resource
filenames and original resources are welcome; provenance determines what can be
included.

**Editions on other platforms.** Editions of the same game on different
platforms (DOS, Amiga, IIgs) share the `WORDS.TOK` vocabulary hash but ship
their own `OBJECT`. The game catalog fingerprints a release by the
`(WORDS.TOK, OBJECT)` pair, and a catalogued query resolves by that pair: a bare
`WORDS.TOK` hash or PC alias finds only the catalogued PC edition (the release
the tests and walkthroughs were verified against), a port alias such as
`sq2-amiga` only the port, and a query skips when its edition is not installed,
even when the other platform's files are present. Every edition also stays
reachable by folder name. Two installations of the same edition, or editions
outside the catalog, still report an ambiguous query that asks for the fixture
folder.

Platform ports ship the same containers under their own file names: Amiga v2
releases use lowercase `logdir`, `vol.n`, `object` and `words.tok`, Amiga v3
releases a lowercase `dirs` combined directory with an empty prefix, and the
IIgs release keeps the DOS spellings beside its own system files. Resource names
are canonicalized when the container takes ownership, so the engine always sees
`LOGDIR`, `VOL.n`, `WORDS.TOK` and `OBJECT` while unrelated files keep their
spelling.

**Supported editions.** To enable a game's compatibility tests, supply the
edition below in its fixture folder. The suites assert edition-specific resource
counts and behavior; other editions may need separate expectations.

| Game                     | Folder                  | Interpreter build / profile | Tests                                                                                                                                                                                                                                    |
| ------------------------ | ----------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| King's Quest I           | `games/kq1/`            | 2.917                       | [Full-game completion proof](#kq1-completion-proof) (159 points; Node and browser), [resources](../test/games.test.ts), [profiles](../test/games-profile.test.ts), [save/restore](../test/games-persistence.test.ts)                     |
| King's Quest II          | `games/kq2/`            | 2.411                       | [Full-game completion proof](#walkthrough-tests) (185 points; wedding and ending credits), [resources and movement](../test/games.test.ts), [profiles](../test/games-profile.test.ts), [save/restore](../test/games-persistence.test.ts) |
| King's Quest III         | `games/kq3/`            | 2.936                       | [Full-game completion proof](#walkthrough-tests) (210 points; royal reunion), [resources and movement](../test/games.test.ts), [profiles](../test/games-profile.test.ts), [save/restore](../test/games-persistence.test.ts)              |
| King's Quest IV          | `games/kq4/`            | 3.002.086                   | [Full-game completion proof](#walkthrough-tests) (230 points; King Graham healed), [resources](../test/kq4.test.ts), [regressions](../test/kq4-regressions.test.ts)                                                                      |
| The Black Cauldron       | `games/bc/`             | 2.439 / 2.440               | [Full-game completion proof](#walkthrough-tests) (230 points; cauldron destroyed), [opening and movement](../test/openings.test.ts)                                                                                                      |
| Mixed-Up Mother Goose    | `games/mumg/`           | 2.917                       | [Full-game completion proof](#walkthrough-tests) (18 rhymes; wake-up ending), [introduction and movement](../test/openings.test.ts)                                                                                                      |
| Donald Duck's Playground | `games/ddp/`            | DOS 1.50; 2.272 / 2.440     | [Chapter proof](#walkthrough-tests) (beginner shift, purchase and playground placement), [difficulty selection and movement](../test/openings.test.ts), replayed in the browser                                                          |
| Space Quest II           | `games/sq2/`            | 2.936                       | [Full-game completion proof](#walkthrough-tests) (250 points; Vohaul defeated), [opening and movement](../test/openings.test.ts)                                                                                                         |
| Space Quest I            | `games/sq1/`            | 2.917                       | [Full-game completion proof](#walkthrough-tests) (202 points; ceremony and ending credits), [opening](../test/openings.test.ts)                                                                                                          |
| Police Quest I           | `games/pq1/`            | 2.903 / 2.917               | [Full-game completion proof](#walkthrough-tests) (254 points; key to the city), [opening](../test/openings.test.ts), [profiles](../test/games-profile.test.ts)                                                                           |
| Leisure Suit Larry I     | `games/lsl1/`           | 2.440                       | [Full-game completion proof](#walkthrough-tests) (222 points; penthouse ending), [opening](../test/openings.test.ts)                                                                                                                     |
| Gold Rush                | `games/gr1/`            | 3.002.149                   | [Full-game completion proof](#walkthrough-tests) (255 points; Panama route), [opening](../test/openings.test.ts), [binary profile](../test/mh2-profile.test.ts)                                                                          |
| Manhunter: New York      | `games/mh1/`            | 3.002.107 / 3.002.102       | [Full-game completion proof](#walkthrough-tests) (all four days), [resources and Day 1](../test/mh1.test.ts)                                                                                                                             |
| Manhunter 2              | `games/mh2/`            | 3.002.149                   | [Full-game completion proof](#walkthrough-tests) (closing card), [profile and logic references](../test/mh2-profile.test.ts)                                                                                                             |
| Sierra demo pack         | `games/demopac4/`       | 3.002.102                   | [Resources and six demos](../test/demopac4.test.ts)                                                                                                                                                                                      |
| Space Quest I (Amiga)    | `games/sq1-amiga/`      | Amiga 2.082 / amiga-2.082   | [Port resources and boot](../test/ports.test.ts) (102 logics, room 2)                                                                                                                                                                    |
| King's Quest II (Amiga)  | `games/kq2-amiga/`      | Amiga 2.176 / amiga-2.176   | [Port resources and boot](../test/ports.test.ts) (125 logics, room 1)                                                                                                                                                                    |
| Space Quest II (Amiga)   | `games/sq2-amiga/`      | Amiga 2.202 / amiga-2.202   | [Port resources and boot](../test/ports.test.ts) (118 logics, room 2)                                                                                                                                                                    |
| Police Quest (Amiga)     | `games/pq1-amiga/`      | Amiga 2.310 / amiga-2.310   | [Port resources and boot](../test/ports.test.ts) (118 logics, room 6)                                                                                                                                                                    |
| Gold Rush! (Amiga)       | `games/goldrush-amiga/` | Amiga 2.316 / amiga-2.316   | [Port resources and boot](../test/ports.test.ts) (183 logics, room 129), [Amiga sound decode](../test/ports.test.ts) (sound 1 Paula stream)                                                                                              |
| Manhunter 2 (Amiga)      | `games/mh2-amiga/`      | Amiga 2.333 / amiga-2.333   | [Port resources and boot](../test/ports.test.ts) (96 logics, room 153)                                                                                                                                                                   |
| Space Quest II (IIgs)    | `games/sq2-iigs/`       | IIgs 1.014 / iigs-1.014     | [Port resources and boot](../test/ports.test.ts) (119 logics, room 2), [IIgs sound decode](../test/ports.test.ts) (first sound's done flag)                                                                                              |

Full resource-census tests require every volume referenced by the directories.
Tests for individual rooms can use `checkVolumes: false` in the fixture helpers;
resource readers still reject unavailable data if the scenario requests it.

### Disk-image fixtures

**Add game** accepts a game folder, a ZIP, or its disk images. Add every disk
of a multi-disk game together, directly or inside one ZIP. Repeated playable
filenames must have identical bytes. Native interpreter files provide profile
hints, including executables above a disk's resource subdirectory.

PC raw FAT12 images (`.img`, `.ima`, `.dsk`) and TeleDisk (`.td0`, normal or
advanced compression), Amiga 880 KiB OFS/FFS (`.adf`), and Apple IIgs 800 KiB
ProDOS-order (`.po`, `.2mg`) images have independent readers. A DOS-ordered 2MG
needs conversion to ProDOS order before import. PC booter images use the existing
booter extraction path. Readers leave original resource bytes intact.

Place contributor-owned disk images in any immediate subfolder under `games/`.
The optional tests resolve the **SHA-256 of the whole image**, rather than the
folder or image name. [test/fixtures.ts](../test/fixtures.ts) registers original
media hashes. `SOURCE.json` may sit beside local images to record their hashes;
the content hash remains the test's authority. For example, a two-disk set may
use `games/<edition>-disks/disk1.td0` and `disk2.td0`. Every missing image produces
an explicit skip naming its hash and setup instructions.

```bash
node --import ./test/no-network.ts --test --experimental-strip-types test/disk.test.ts test/disk-fixtures.test.ts
node --import ./test/no-network.ts --test --experimental-strip-types app/test/disk-import.test.ts
npm --prefix app run e2e -- e2e/disk-import.spec.ts --workers=1 --retries=0
```

The registered sets cover Space Quest II PC/Tandy, Amiga, Apple IIgs 2MG and PO,
and the Donald Duck's Playground PC booter. Disk tests compare WORDS.TOK and
resource directories with contributor-owned unpacked editions, or report hashes
when editions differ. Synthetic tests contain original byte patterns only.

### Fixture notes

- **Demo pack.** `test/demopac4.test.ts` runs all six demonstrations in the
  Sierra demo pack to completion, exercising v3 containers and compressed logic.
- **Platform ports.** [test/ports.test.ts](../test/ports.test.ts) opens each
  catalogued port under its on-disk names, counts its logics and boots into its
  first room under the catalogued profile. The Gold Rush suite also plays sound
  1 through the Amiga sound family and checks the emitted Paula register stream
  against the original driver's decode (docs/fidelity.md, "Original Amiga sound
  player"); the SQ2 IIgs suite presses a key to leave the intro and bounds the
  wait for its first sound's done flag (docs/fidelity.md, "Apple IIgs
  interpreter").
- **Donald Duck's Playground.** Supply DOS 1.50 resources and an interpreter.
  The opening test accepts the 2.272 and 2.440 profiles selected from the
  interpreter binary; it does not infer a profile from the game title. This
  covers difficulty selection and movement.
  [ScummVM's release catalog](https://github.com/scummvm/scummvm/blob/master/engines/agi/detection_tables.h)
  identifies a 1.0C download containing Amiga resources packaged with a DOS
  interpreter. A title screen loading from that mixture does not establish DOS
  compatibility; the static audit reports its format and opcode inconsistencies.
- **Volumes the releases never shipped.** The local KQ4, MH2 and Gold Rush
  directory files match the
  [ScummVM detection fingerprints](https://github.com/scummvm/scummvm/blob/master/engines/agi/detection_tables.h)
  (MD5 of the first 5,000 bytes of the combined directory) for KQ4 2.0
  1988-07-27 3.5", Manhunter 2 3.02 1989-07-26 3.5" and Gold Rush 2.01
  1988-12-22 3.5". The KQ4 directory indexes pictures 150–151 in a `KQ4VOL.6`
  and views 198–199 in a `KQ4VOL.7`; the MH2 directory indexes sounds 215–216 in
  an `MH2VOL.6`. Those volumes are absent from these releases' volume sets, so
  the entries come from the matched directories themselves, as shipped. The
  strict volume check still reports them. Walkthrough tooling uses
  `checkVolumes: "shipped"`, which exempts exactly those volumes for exactly
  those directory hashes ([disk/volumes.ts](../src/container/disk/volumes.ts)); a route
  that requests one of the six resources still fails at the load. A
  fingerprint identifies the directory; the volume bytes and the resources a
  playthrough requests lie outside it.
- **Absent Amiga directory entries.** The mh2-amiga `dirs` lists picture 106
  as `ff ff fc`. Under the Amiga 2.31x directory rule — a first byte whose
  high nibble is `f` marks the entry absent whatever its tail holds
  (docs/fidelity.md, "Amiga directory absence") — picture 106 is absent, not
  a reference to an unshipped `VOL.15`. The fixture volume check applies the
  absence rule of the fixture's own detected profile, so the strict check
  passes the edition without a waiver, and an entry pointing at a genuinely
  missing volume still fails.
- **Directory entries no reader can follow.** Several original releases index
  records that cannot be read, and none of their logics loads those slots, so
  the games play. KQ1 2.0F's `SNDDIR` entries 34–37 (`22 0e 2f`, `22 0e 8f`,
  `22 0e ed`, `22 12 6b`) name VOL.2 offsets 134,703–135,787 in a VOL.2 of
  90,891 bytes. Manhunter 1's combined directory indexes sound 136 at VOL.0
  offset 114,229 and sound 138 at 111,620, inside the records of sounds 63
  (113,901–114,431) and 116 (111,552–112,014), so neither offset holds a
  record header. The SQ2 2.0F directories shared by the DOS, Amiga and IIgs
  editions end in `LOGDIR[141]` = `01 ff ff` and `PICDIR[147]` = `02 ff ff`,
  volume 0 offsets `0x1ffff` and `0x2ffff` past every volume's end. KQ4 LOGIC 99
  loads LOGIC 105 inside its `trace.info` debug block and MH2 LOGIC 0 has
  `new.room(145)`; neither game ships that logic. SQ1 Amiga's LOGIC 99 is the
  debug logic (loaded after the debug key sets its flag) and was assembled
  with a zero-operand `quit`, while the 2.082 driver consumes one operand
  (docs/fidelity.md, "Amiga"); the decoder reports it as unreadable from its
  `said("quit")` block onward. Authoring carries every such defect forward
  unchanged (`test/games-authoring.test.ts`): an edit to another part applies,
  the Agent names the unreadable parts, and only damage the edit introduces
  refuses.
- **3.002.149 handler comparison.** The handler comparison in
  `test/mh2-profile.test.ts` requires both 3.002.149 fixtures (`gr1` and `mh2`);
  its logic-reference test requires only `mh2`.

For profile selection, behavior notes, regression tests and instructions for
inspecting original interpreters, see [Interpreter compatibility](fidelity.md).

### Interpreter profile detection and override

`detectProfileDecision` in `src/runtime/profile.ts` reports how an edition was
identified along with the profile it runs:

| Kind        | Identified by                                                                                        |
| ----------- | ---------------------------------------------------------------------------------------------------- |
| `"binary"`  | a version string in an interpreter file, an Amiga hunk executable or the Apple IIgs `*.SYS16` banner |
| `"catalog"` | the `WORDS.TOK` + `OBJECT` fingerprint of a catalogued release                                       |
| `"default"` | neither; the container shape picks 2.936, Amiga 2.333 for a `dirs` set, or 3.002.149                 |

The decision also names the identified build, which differs from the profile
when that build has no promoted profile and the fallback runs. The `Engine`
constructor's `profile` option replaces the profile but not the identification,
and the engine exposes both as `profileKind` and `profileBuild`.

The worker's `boot` message carries an optional `profile` override, and its
`booted` reply reports the profile with its detection kind; an override the
resources cannot run under surfaces as the usual boot error. The app persists
the override in the library entry (storage keys for saves and autosaves are
unchanged), asks for it at import when the kind is `"default"`, and offers it
from **Details… → Change…** in the menu on the game's card, rebooting a running game on change.
Browser tests read the active profile and kind from the text hook's `profile`
and `profileKind` fields.

### Auditing a fixture library

```bash
npm run fixtures:audit -- games .captures/fixture-audit.json
node --import ./test/no-network.ts --test --experimental-strip-types test/openings.test.ts
npm --prefix app run e2e -- fixture-openings.spec.ts
```

The audit discovers immediate game folders containing AGI directory files and
checks every indexed logic, picture, view and sound, plus vocabulary and
inventory metadata. Filenames are case-insensitive. The JSON report records
resource counts, selected profiles and individual findings; any finding produces
a nonzero exit.

- The folder audit expects extracted resource files. Test image-only folders
  with `test/disk-fixtures.test.ts`, or add their disks together in the Library.
  Extraction alone does not establish compatibility with an interpreter profile.
- The audit distinguishes decoding failures from unsupported contracts,
  including unknown interpreter versions and logic that cannot be reconstructed
  reliably.
- A resource may be misindexed or unreferenced; an audit finding alone does not
  prove that a normal playthrough requests it. Compare matching original
  directories and volumes before changing game data. The audit only reads its
  inputs.

The browser suite opens each documented fixture from the gallery and checks its
profile, opening room and presented frame. Black Cauldron, Mother Goose and SQ2
also replay their introductions through a player-controlled movement checkpoint;
the corresponding engine routes run twice from a cold boot. Mother Goose must
finish its arrival animation before movement counts. These checks establish
their stated opening segments; whole-game completion and the resource audit are
separate checks. Keep reports and captured game screenshots in the ignored
`.captures/` directory.

### Comparing with reference observations

To compare rendered pictures or scripted runtime state with reference
observations:

```bash
npm run conformance -- pictures GAME_DIR OUTPUT_JSON PROFILE SUITE_ID
npm run conformance -- runtime GAME_DIR SCENARIO_JSON OUTPUT_JSON
npm run conformance -- compare REFERENCE_JSON OUTPUT_JSON
```

Use the reference bundle's profile and suite identifier. The comparison checks
case coverage, visual and priority hashes, and attached frame artifacts; the
runtime form also captures variables, flags, active objects and output hashes.

A scenario supplies `suiteId`, `profile`, an optional random `seed`, and
`steps`. Each step is one operation: `advance` (milliseconds), `key` (PC key
word), `input` (a parser line), `save`/`restore` (a named local slot) or
`checkpoint` (a unique observation name). For example:

```json
{
  "suiteId": "opening",
  "profile": "2.936",
  "steps": [{ "advance": 1000 }, { "checkpoint": "opening" }]
}
```

Use independently captured reference observations when assessing fidelity;
repeating a seeded run checks reproducibility, and agreement with an original
interpreter needs its own reference observations. Reusable scenario code and
regression assertions belong in the test suite, gated by fixture availability.
Keep captured saves, game resources, disassemblies, screenshots and transcripts
with local fixtures.

### Focused checks

After `npm ci`, start with the row for the behavior you changed. Run commands at the
repository root. The browser checks use the local app and stub provider.

| Behavior                                                   | Focused check                                                                                                                                              |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Draft ownership and replayable save sequences              | `node --import ./test/no-network.ts --test --experimental-strip-types app/test/project-part-drafts.test.ts app/test/project-save-property.test.ts`         |
| Create, edit, undo and reopen both kinds of ZIP without AI | `npm --prefix app run e2e -- e2e/creator-project.spec.ts`                                                                                                  |
| Menus, recovery controls and walking                       | `node --import ./test/no-network.ts --test --experimental-strip-types test/base-template.test.ts test/starter-project.test.ts`                             |
| Message clicks and text coverage                           | `node --import ./test/no-network.ts --test --experimental-strip-types app/test/worker-click.test.ts test/object-cadence.test.ts test/text-surface.test.ts` |
| Generated artwork and provider regressions                 | `npm run eval:replay`                                                                                                                                      |
| Agent replies and animated comparisons                     | `npm --prefix app run e2e -- e2e/agent-followup.spec.ts e2e/agent-view-review.spec.ts`                                                                     |
| Keyboard, touch, contrast and focus                        | `npm --prefix app run e2e -- e2e/accessibility.spec.ts`                                                                                                    |
| Covered, cut and unreachable editor controls               | `npm --prefix app run e2e -- e2e/editor-reach.spec.ts`                                                                                                     |

### The gate

`npm run gate` runs everything a commit needs before it is pushed: the steps of
`npm run check`, the build with its bundle and production checks, both browser suites
and the full walkthroughs. The stages run side by side, longest first, and the
performance suites run last, one at a time. Commands of other checkouts may still run
beside them. Linux WebKit needs Docker. Install your optional game fixtures first,
commit, and leave the files alone while it runs.

```bash
npm run gate                              # everything
npm run gate -- --workers=6               # leave the rest of the computer free
npm run gate -- test:app chromium         # only these stages, while you fix something
```

- `--workers` says how many processes may be busy at once. Without it the gate takes every
  processor, or three quarters of them if other commands are in
  [the queue](agent-lanes.md#share-the-computer) when it starts.
- Each stage writes `.local/gate/<commit>/<stage>.log`, and the result goes to
  `.local/gate/<commit>.json`. The last line says that the gate passed, or names the first
  failing test and its log. It also says when files were not committed, because the result then
  belongs to your folder and not to the commit. An edit during the run fails it.
- Every run starts afresh. A run of chosen stages is recorded as partial.
- Each browser suite has its own port, 5201 to 5207, and keeps its screenshots and traces in
  `app/test-results/<port>`. `AGI_E2E_PORT` moves the first and the others with it.
- Before the last line the gate names product files that were fixed again and again on the
  branch: three or more commits rewrote lines that the same branch had written. That is a
  sign to question the design. `npm run rework` prints the list by itself.

Run each new or changed browser spec ten times beside the gate, and read every failure:
`AGI_E2E_PORT=5210 npm --prefix app run e2e -- e2e/creator-project.spec.ts --repeat-each=10`.

Keep the bundle totals, performance samples, test counts and elapsed times with the commit
they measure. To compare against main, repeat on the exact base commit with its own clean
install, lockfile, browser version and build, using the same machine and fixtures. Compare
matching workloads. Added tests and missing fixtures change suite time.

### Flaky tests

A test that fails once and passes on the next run has found something: a fault in the
product or in the test. Find out which before changing either. To see it again, use
`--repeat-each=20` beside other work or with `AGI_E2E_LATENCY_MS=70`. These are the causes
met so far, each with its cure.

| Cause                                                                        | Cure                                                                                                                                                                 |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A late answer to a view that has closed changes the one that opened after it | Fix the product: give each opening its own number and drop answers to an older one. The debugger lost its first events this way when it was closed and opened again. |
| A key is pressed before the game takes keys                                  | Wait until `input-line` is enabled. The room number on the page comes earlier.                                                                                       |
| Two inputs race, such as a click that returns focus and also walks the hero  | Do one thing: focus the element without a click.                                                                                                                     |
| A key pressed to be safe closes the next message too                         | Press it once, after the message it answers is visible.                                                                                                              |
| A value that still changes is read once                                      | Use `expect.poll`, or stop the game first and then read it.                                                                                                          |
| A box is measured during an animation or before its font has loaded          | Wait for `getAnimations()` to finish and for `document.fonts.ready`.                                                                                                 |
| The first load of an editor or a game takes longer on a busy computer        | Use the deadline for that kind of work from `app/e2e/deadlines.ts`. When the steps are fine and only their sum is too long, raise the limit of the whole test.       |
| "Nothing happens" is checked after a fixed sleep, or before it could happen  | Wait for the event that could cause it, then watch with `observe()`, which counts the page's own frames.                                                             |
| The server reloads the page during a test                                    | Give each run its own port, and so its own dependency cache. The suites already run without a file watcher.                                                          |

### CI verification

Before pushing application, engine, dependency or unit-test changes, run `npm run check`
and the affected browser specs. Browser-test-only edits need the affected browser
runs, app typecheck, lint and formatting; unchanged unit suites retain their prior
green result. Documentation needs `npm run format:check` and `npm run test:docs`,
which checks links (`test/docs.test.ts`), citations and terms. CI-only follow-ups after
a green integration gate need helper tests, workflow validation and formatting; unchanged
game suites keep their prior result.
Open a pull request for CI's Linux verdict; local browser results establish
behavior on your local platform. Release lanes commit locally without pushing;
the owner or integrator pushes the fully gated integration head. CI runs on
`main`, `rc/**` and pull requests. A push with an open pull request
leaves the full run to that pull request. New pushes cancel older runs for the
same ref.

In a fork, GitHub Actions stay off until you turn them on. With them on, a push to
your fork's `main` runs every check and browser suite and never deploys. A pull
request to this repository runs the same checks here, so you can leave them off.

| CI job                       | Coverage                                                                                                                                                                                                         |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prepare CI                   | Changed-file classification, CI helper tests and one installation of both package roots, cached by lockfiles                                                                                                     |
| Static checks and unit tests | Full `npm run check` for code; formatting and `npm run test:docs` for docs; formatting for covered CI helpers (helper tests run in Prepare)                                                                      |
| Build production artifact    | One production build, bundle boundaries and budgets, site and chunk-graph artifacts                                                                                                                              |
| Playwright                   | Ten Chromium shards and four tagged WebKit desktop shards balanced by measured spec durations, three WebKit phone shards, and separate jobs for performance measurements and the storage benchmark on one worker |
| Production browser           | Chromium and WebKit against the shared production artifact                                                                                                                                                       |
| Browser diagnostics          | Manual full browser run, one pass by default; repetitions are selected explicitly when investigating a failure                                                                                                   |

The required contexts stay `Typecheck, lint, unit tests, build`,
`Playwright (play, remix and export)` and the repository-managed `CodeQL`.
The first two aggregate their jobs and fail if an applicable job fails. Changes
confined to root Markdown files or `docs/` prose and images/PDFs use formatting and consistency
checks. Covered CI Python helpers and duration weights use helper tests and
formatting. Both skip browsers and development branch builds. Workflows, browser
images, dependencies, tests, capture code and unknown paths retain full coverage.
PR suites run once with zero retries; manual diagnostics provide explicit
repetitions. Main builds and publishes each checked commit. CodeQL keeps its repository-managed policy.
Browser jobs use the official Playwright Noble container pinned by digest in
`scripts/ci/playwright-image.txt`. Setup checks its version against the restored
`node_modules/playwright-core` package and the container metadata. When
upgrading Playwright, update the image tag and digest together with the lockfile.
The image supplies browsers, fonts and system packages; setup restores the shared
Node dependency cache. Browser JSON reports, screenshots and failure traces are
retained as run artifacts. See
[CI browser checks](#ci-browser-checks) for worker counts and
repeat-run commands.

### CI browser checks

Run the local checks above before pushing a branch covered by CI. CI prints `nproc` and memory and uses two
ordinary Playwright workers per job. Performance measurements and the CPU-throttled
storage benchmark run alone on one worker; production tests also keep one
worker. Retries stay at zero so every failure is visible.

Every browser test ends with a check from `app/e2e/test.ts`: the pause the page
shows must match the pause the worker reports in its state query. A game that is
frozen while the bar says it runs fails the test that left it so. Every spec under
`app/e2e/` takes `test` and `expect` from that module, so each one gets the check;
`app/test/e2e-shared-test.test.ts` fails a spec that imports them from
`@playwright/test` instead. The exception list in that test is empty. The check
covers the fixture page, every other page in the default context, and every page
in a context the test opens. Each is checked once, just before it closes, while its
worker can still answer.
The production suites in `app/production/` reuse some of these specs against a built app,
which has no test hooks, so the check has nothing to read there and passes.
`npm --prefix app run e2e:production` runs the functional production checks in either browser
and excludes `@perf`. `npm --prefix app run e2e:production:perf` runs the production Update
measurements in Chromium on one worker. Run it alone after the other suites; CI runs it
sequentially after the development performance checks in their isolated job, using the built
site artifact. Both performance runs retain timing trends on successful runs.

The Chromium suite is split into ten spec groups using measured durations in
`scripts/ci/durations.json`; the storage benchmark runs separately on one worker.
Tagged WebKit desktop tests use four groups and `scripts/ci/webkit-durations.json`; the phone
project uses three duration-balanced groups and `scripts/ci/phone-durations.json`.
Refresh any table from one complete set of CI browser reports with
`python3 scripts/ci/tools.py refresh-durations --suite <chromium|webkit|phone> <reports>`.
Every run discovers the current specs through Playwright; new specs receive the
median measured weight. The longest specs are
assigned first to the lightest group. JSON report artifacts retain per-test
durations for rebalancing. Each spec runs in exactly one group with every test
selected by the ordinary suite configuration. The benchmark remains part of
the required browser gate and manual diagnostics. Performance measurements and
storage each have their own job, with performance tests first after runner setup.
Browser suite jobs allow 45 minutes, about three times the observed healthy
desktop shard duration. The former 15-minute limit cancelled a shard after 118
tests passed and seven skipped, with its last test still running. This job allowance
includes setup and artifact upload;
individual test deadlines and zero retries remain unchanged. Refresh the duration
weights when new specs leave the groups uneven.
The suite matrix runs at most 15 jobs at once, starting the longest measured
groups first. Together with quality and the two production browsers, this uses
at most 18 concurrent jobs, leaving capacity for other repository work.

CI runs one root `npm ci` for the root package and app workspace, then restores
the dependency cache in test and build jobs. Install scripts stay off except for the package
that `allowScripts` in `package.json` names. The production build and chunk graph are shared
with both production browser jobs. Chromium shards, WebKit desktop and phone,
production browsers, timing, storage, diagnostics and deployed-site verification
run in the official Playwright Noble image from `scripts/ci/playwright-image.txt`.
The tag carries the Playwright version and the digest fixes the image contents.
The image supplies browser binaries, fonts and system packages. The shared CI
setup installs Python 3.12 for the image check and browser shards. It checks the
installed `node_modules/playwright-core` version and the image metadata before
testing; a mismatch fails with the file to update. Setup also requires the bundled
WebKit libsoup libraries to be at least 3.6.6. Playwright 1.63 bundled 3.6.5,
whose async request cleanup can free session features twice and crash the network
process ([upstream fix](https://github.com/WebKit/WebKit/pull/74619), shipped in
Playwright 1.64). PR 75's trace recorded that process crashing, followed by Vite
reloading the page and an agent-review assertion timing out. Its native crash stack
was not captured; the vulnerable dependency and matching symptoms support this
diagnosis without proving the exact crash site. Read-only mounts expose the
Ubuntu 24.04 runner's `zstd` and `unzstd` tools so the container reads the same
dependency cache as Node jobs. Browser hosts stay on Ubuntu 24.04 to match the
Noble image's system libraries. Node jobs keep the runner setup.

For a Playwright upgrade, install the updated package, obtain the matching Noble
image digest from the Microsoft registry, and update `scripts/ci/playwright-image.txt`.
Run the CI helper tests (`python3 -m unittest discover -s scripts/ci -p 'test_*.py'`),
then compare the Linux screenshot artifacts and timing results with the previous
image. Browser jobs print their font inventory. Screenshot artifacts retain PNGs
from successful tests as well as failed ones; JSON reports retain measured test
durations. Keep screenshot expectations tied to observed behavior and compare performance
trends under the same workload.

Pull requests run each applicable suite once, with zero retries. Repetition is an
explicit diagnostic action: use **Browser diagnostics** in GitHub Actions and
choose the run count (one by default), or repeat a specific local spec with
`npm --prefix app run e2e -- e2e/<file>.spec.ts --repeat-each=3`.
To reproduce a load race in local Chromium, set `AGI_E2E_CPU_RATE` (for example `4`)
to slow the page's own work, or `AGI_E2E_LATENCY_MS` (for example `70`) to delay every
request as a busy dev server does. The first open of a lazily loaded editor fetches
its modules one by one, so latency slows it and CPU throttling barely does: 70 ms
makes the PICTURE editor's first open take longer than the 5 s expect default.
The diagnostic workflow has no schedule. It retains browser reports and updates
a diagnostic flake issue when a test has both passing and failing attempts.
Consistent failures remain failures. Only that report job has `issues: write`.

Performance and storage diagnostics run alone on one worker. Selection and reporting
helpers have their own regression tests:
`PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s scripts/ci -p 'test_*.py'`.

Root Markdown files and `docs/` prose and images/PDFs use formatting and consistency checks;
they skip the full unit/eval gate, browsers and development branch builds.
Changes confined to the explicitly covered CI Python helpers and duration weights
use their helper tests and formatting. Mixed changes, workflows, browser images,
dependencies, tests, documentation capture code and unknown paths use the full
gate. Classification uses the whole PR diff, so a later documentation push cannot
hide an earlier code change. Required CI contexts still verify every applicable
job. Main builds and publishes each checked commit. See
[CI job coverage](#ci-verification) for the complete gate.

### Input and phone checks

Input conformance covers the nineteen-event FIFO, raw/mapped/navigation event
handling, held-key release ordering and modal input. Save-selector tests cover
twelve slots, descriptions, cancellation, overwrite confirmation, signature
filtering and failure outcomes; on the Amiga profiles they pin the original
slot, describe and confirm windows with their gadgets, and
`test/native-menu.test.ts` pins the Intuition menu strip's gate, geometry and
controller delivery. Per-game browser storage stands in for the DOS
drive/path interface; exact platform dialog presentation and the completion of
every game/version are not established by these checks.

Run `npm --prefix app run e2e -- phone-input.spec.ts movement-input.spec.ts game-controls.spec.ts`
for synthetic browser input coverage. `npm --prefix app run e2e:phone` runs the
tests tagged `@phone` in the `iphone-webkit` project; with local KQ1–3 fixtures
it also checks each game's opening room, touch walking and named save/restore
slots. Touch emulation does not emulate Samsung Keyboard or the iOS keyboard:
verify device compatibility on physical Android and iPhone browsers with the
keyboard open, rotation, interruption and save/restore. Full-game compatibility needs recorded
completion runs on the specific game edition and interpreter profile.

### Browser suites, tags and widths

`npm --prefix app run e2e` runs every test in Chromium except the performance measurements and the full
walkthrough set, which have their own Chromium scripts, so every test is protected there. Tests
run in parallel across files and within them (`fullyParallel`); a file whose tests share state
declares `test.describe.configure({ mode: "serial" })` with the reason in a comment. Failure traces keep
actions, console and network without DOM snapshots; rerun a failing spec with `--trace=on` for
the DOM. Chromium and desktop WebKit run with reduced motion, so clicks do not wait out entrance
animations, and phone WebKit runs with full motion; a test whose rule needs motion opts out with
`page.emulateMedia({ reducedMotion: "no-preference" })` and says why.

Heavy steps use the named hang deadlines in `app/e2e/deadlines.ts`: project boot,
lazy editors, image preparation, room analysis, saves and agent results. The shared
expect default covers ordinary UI changes. A deadline leaves room for loaded machines;
it does not measure responsiveness.

Performance tests assert bounded work and visible outcomes, such as one frame callback
per burst of pointer moves, unchanged thumbnails during a drag, committed pixels and
bounded history bytes. Elapsed samples use `recordPerformance` and are retained as
`performance-*.json` artifacts even on successful CI runs. Each sample includes the
test and browser project. The reporter states once per worker that these samples
have no same-job main baseline; this is informational. Relative regression warnings
require measuring main in that same job;
comparing absolute times across runners is not a gate.

A tag at the end of a test title selects its extra or separate runs. Linux WebKit is one config,
`app/playwright.webkit.config.ts`, with one project per WebKit tag:

| Tag                 | Project          | Script                                      | Runs                                                                                                                    |
| ------------------- | ---------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `@webkit-desktop`   | `desktop-webkit` | `npm --prefix app run e2e:webkit-desktop`   | Visible workspace behavior that needs a WebKit check: editors, keyboard controls and agent review.                      |
| `@phone`            | `iphone-webkit`  | `npm --prefix app run e2e:phone`            | Touch input, menus, settings and dialogs, where WebKit pointer, focus and Escape handling matter.                       |
| `@perf`             | Chromium         | `npm --prefix app run e2e:perf`             | Performance measurements, alone on one worker. The WebKit config skips `@perf`, so the tag wins over either WebKit tag. |
| `@walkthrough-full` | Chromium         | `npm --prefix app run e2e:walkthrough-full` | Walkthrough tapes replayed whole; see [walkthroughs](#running-the-walkthroughs).                                        |

`npm --prefix app run e2e:webkit` runs both WebKit projects in one invocation. A test carrying both
WebKit tags runs once in each project, and the config selects a tagged test from its existing
spec. WebKit keeps the rules that depend on the engine: pointer, touch, focus, Escape, clipboard,
files and downloads, canvas paint, fonts, scrolling and layout metrics. DOM state, request
bodies, saved bytes, refusal text and worker message order need only Chromium. When a test drops
its phone run because it asserts no touch rule, give it `@webkit-desktop` if its rule depends on
the engine and the phone run was its only WebKit run.

Width policy: a loop over widths runs only the widths whose layout the rule depends on. Chromium
defaults to 1063 and 390, and uses 1440 only for a rule about the wide layout. WebKit desktop
runs one width, 1440 by default, at the Desktop Safari scale factor of 2. Phone WebKit runs 390
only. A variant whose rule needs no particular width runs once.

GPU stage: Chromium and desktop WebKit create it only for tests that read its pixels, uniforms or
exploded view (`test.use({ gpuStage: true })` from `app/e2e/test.ts`) and for `@perf`, so every
other test sees the flat picture players get without WebGPU or WebGL; phone WebKit creates it in
every test.

CI runs WebKit on Linux, and its result is the one that counts. WebKit on macOS
reports a Mac platform, uses Mac fonts, and follows macOS's default button focus
behavior on `Tab` and click, so focus-dependent desktop and phone WebKit specs
can fail locally on macOS while passing in Linux WebKit CI. macOS WebKit also
cannot launch while the display sleeps or the session is locked.

To run the Linux WebKit suite locally in the pinned CI Playwright Noble image
(`scripts/ci/playwright-image.txt`) without clobbering host native
`node_modules`, use:

```bash
npm run e2e:webkit:linux
# Or run specific specs and forward Playwright flags:
npm run e2e:webkit:linux -- e2e/playbar-status.spec.ts
```

`scripts/e2e-webkit-linux.sh` mounts the repository, keeps Linux `node_modules`
in a named Docker volume (re-running `npm ci` only when `package-lock.json`
changes), and runs `xvfb-run -a npm --prefix app run e2e:webkit` with `--init`
and `--ipc=host`. A separate disposable volume for `app/node_modules` keeps
Linux installs from clearing a host browser suite’s Vite cache. Set a distinct
`AGI_E2E_PORT` for each suite running at the same time.

If you need a one-off container run that also dereferences worktree symlinks to
ignored local game fixtures, pipe a tar archive instead:

```bash
tar -ch --exclude=node_modules --exclude=.git --exclude=.local --exclude=app/test-results . |
  docker run --rm -i --init --ipc=host "$(cat scripts/ci/playwright-image.txt)" \
  bash -lc 'mkdir /w && tar -x -C /w && cd /w && npm ci &&
    CI=1 xvfb-run -a npm --prefix app run e2e:webkit -- e2e/<file>.spec.ts'
```

The archive includes ignored local game fixtures and dereferences worktree
symlinks on the host. A Git archive contains only tracked files and omits those
fixtures. Check the test summary for skips when validating fixture compatibility.

`--init` lets `xvfb-run` receive its ready signal; without it the run hangs.

Stationary GPU captures need a separate native-browser check. With Playwright
1.63.0 in the Linux Noble image under Xvfb, the saved Starter's GPU canvas
captured zero coloured pixels at 1063×815, 1440×900 and 390×844, in both headed
and headless WebKit. The composed engine-frame probe held more than eight
colours at each size. Headed macOS WebKit showed the room and stationary hero
at all three sizes, with both native WebGPU and the WebGL2 fallback. This
comparison identifies a Linux software-rendering capture limit; it establishes
the native macOS result for those configurations.

For this check, save a Starter, open Play, wait for room 1 and four engine
cycles, then capture the visible `gpu-canvas` and the whole page. Count coloured
pixels in the PNG separately from `canvasColors(page)`, which reads the composed
engine frame. A passing engine probe establishes composition; use native GPU
captures to establish stationary presentation. The workspace screenshot tests
check the engine frame and editor surfaces. Linux browser behavior remains a CI
gate.

The manual HMR proof in `app/e2e/manual/hmr-resume.mjs` temporarily edits
source; run it in an isolated checkout as described in the script.

## Walkthrough tests

A walkthrough is a route through a real game, played from a cold boot with
normal player inputs on a virtual clock, with assertions at each score,
inventory and story milestone. Every catalogued route also ships as a tape that
the app replays under **Watch walkthrough**.

### Running the walkthroughs

After supplying any of the fixtures above, run:

```bash
npm run test:walkthroughs
npm --prefix app run e2e -- e2e/walkthroughs.spec.ts
npm --prefix app run e2e:walkthrough-full
```

Each route uses normal player inputs and a virtual clock, and asserts score and
inventory milestones. It plays once from a cold boot with its catalog's fixed
seed and the settings its shipped tape was recorded with, and must reproduce
that tape exactly. Each game has its own test file, so the routes play in
parallel. The routes reach these endpoints:

| Game                     | Route and endpoint                                                                                                                                                                                                                                               |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| King's Quest I           | All three royal treasures, 159 points and the finished throne-room ending; see the [KQ1 completion proof](#kq1-completion-proof).                                                                                                                                |
| King's Quest II          | The entire game at the maximum score of 185: all door riddles, the enchantress island and clouds, the lion defeated, Valanice rescued, the wedding and ending credits.                                                                                           |
| King's Quest III         | All 210 points: all seven spells, escape from Manannan and the pirate ship, Rosella rescued and the royal reunion.                                                                                                                                               |
| King's Quest IV          | Genesta's talisman returned and King Graham healed with all 230 points. The copy-protection question is answered through the parser line; the fixture's directory indexes four resources in volumes the release never shipped, and the route loads none of them. |
| Space Quest I            | The entire game at the maximum score of 202, from the Arcada evacuation through Kerona, Ulence Flats and the Deltaur to the Xenon ceremony.                                                                                                                      |
| Space Quest II           | Vohaul defeated with all 250 points; timed hazards are waited out or countered from observed state.                                                                                                                                                              |
| Leisure Suit Larry I     | The penthouse with all 222 points, answering the seeded age quiz from the logic's tables and playing the casino from the dealt state.                                                                                                                            |
| Police Quest I           | Jessie Bains arrested and the key to the city with 254 points. The status line promises 245, the logic awards more on this path, and the claim is the observed ending state.                                                                                     |
| The Black Cauldron       | The cauldron destroyed with all 230 points, from function keys alone.                                                                                                                                                                                            |
| Mixed-Up Mother Goose    | All eighteen rhymes fixed with keys only, at the game's own fastest speed.                                                                                                                                                                                       |
| Gold Rush!               | The Panama route to the mother lode with the maximum 255 points; the clock-bound Brooklyn opening is answered from observed state.                                                                                                                               |
| Manhunter: New York      | All four days to the closing card through the cursor interface; see [Manhunter proofs](#manhunter-proofs).                                                                                                                                                       |
| Manhunter 2              | All four days through the cursor interface, to the digger's surfacing and the closing card.                                                                                                                                                                      |
| Donald Duck's Playground | A chapter, since the game has no story ending: the beginner arch, a produce-market shift, a purchase and the item placed in the playground.                                                                                                                      |

Every game module under `test/speedrun/` owns its catalog entry; the catalog in
`test/speedrun/walkthroughs.ts` only lists them, and
`npm run walkthrough:generate` (`scripts/generate-walkthroughs.ts`) ships one tape per entry. Each entry defines
its coverage, route and observable endpoint once for Node, CLI and browser
checks, and the same catalog includes KQ1's completion proof.
`scripts/walkthrough.ts` writes a replay for any catalog entry; for example,
`npm run prove:walkthrough -- sq1`. Game-specific route modules contain player
actions and intermediate milestones; `test/speedrun.test.ts` checks the driver.

Each layer proves something different:

- **Node** (`test/walkthroughs-*.test.ts`) regenerates every route and compares
  it with its committed `app/public/walkthroughs/*.json` tape: inputs, virtual
  ticks, cycles, ending state, fixture hashes and served revisions. A stale or
  broken shipped tape fails here, with the first input that differs. When a
  route changes on purpose, regenerate its tape in the same change.
- **Browser** (`e2e/walkthroughs.spec.ts`) replays committed tapes in the app's
  worker. The replay sends tape inputs to the worker directly, so it proves the
  worker reaches the same state as Node, not the keyboard or touch controls.
  KQ1, Manhunter 2, Donald Duck's Playground and the synthetic chamber replay
  whole on every run. They cover parser typing, the cursor interface, a
  keys-only game and a number prompt, on four interpreter profiles. Every other
  tape replays its opening, to its first checkpoint past 15,000 ticks, and must
  match the state Node reaches at that checkpoint.
- **Full browser set** (`npm --prefix app run e2e:walkthrough-full`, tagged
  `@walkthrough-full`) replays the remaining tapes whole. It runs before a
  release is accepted ([release branches](hosting.md#release-branches)).
- **Controls.** Two opening tests in the same spec play KQ1 through desktop keys
  and phone touch. `kq1.spec.ts`, `kq-phone.spec.ts` and `phone-input.spec.ts`
  cover keyboard, mouse, touch, menus and saves on a real game.

`AGI_SPEEDRUN_FILE` selects a separately generated tape when validating a route
before replacing its committed artifact; that tape replays whole.

### KQ1 completion proof

After supplying the KQ1 2.917 fixture, run:

```bash
npm run prove:walkthrough -- kq1
npm --prefix app exec -- playwright install chromium webkit
AGI_SPEEDRUN_FILE=/tmp/agi-kq1-speedrun.json npm --prefix app run e2e -- --config playwright.speedrun.config.ts
```

The first command executes the walkthrough with a seeded random source and a
virtual 60 Hz host clock. It plays from the title screen using walking keys,
parser commands and prompt replies. Deaths, missed score milestones and an
incomplete ending fail the run. Completion requires all three royal treasures,
159 points and the finished throne-room ending sequence. The JSON report
defaults to `/tmp/agi-kq1-speedrun.json` (pass another path after
`npm run prove:walkthrough -- kq1`); reports contain input events, resource
hashes, checkpoints and the observed ending state, and no game resources.

The browser command replays that report in the app's worker in Chromium and
WebKit, with only the test-mode host clock accelerated. The replay verifies the
exact local fixture hashes and the game's terminal ending state independently
of the report's success label; a missing fixture produces an explicit skip.
Physical Samsung/iPhone keyboards and screen readers still require device
testing.

### Manhunter proofs

After supplying the Manhunter: New York 3.002.107 fixture, run:

```bash
npm run prove:walkthrough -- mh1
```

The route in `test/speedrun/mh1.ts` plays all four days from the title screen to
the closing card, using only the game's own inputs: arrow keys steer the cursor
onto hotspots, Enter performs them, F3, C and Tab open the map, the MAD and the
inventory, and name prompts are typed. The maze machine, the sewer network and
the later arcade sequences are driven by fixed move lists recorded from the
engine's own runs, so a changed engine behavior fails the replay.
`test/speedrun/mh2.ts` does the same for Manhunter 2's four days; its fixture's
directory indexes two sounds in a volume the release never shipped, and no logic
on the route loads them.

### Route costs

Routes carry continuous motion through verified waypoint chains and use observed
game events in place of unnecessary fixed waits. Published checkpoints name
story highlights; finer room, score and inventory assertions remain in the
route even when they do not need a timeline marker. The narrated tapes have
these costs:

| Route                | Host polls | Logic cycles | Highlights |
| -------------------- | ---------: | -----------: | ---------: |
| KQ1                  |    109,408 |       15,811 |         24 |
| KQ2                  |    126,171 |       17,921 |         23 |
| KQ3                  |    259,462 |       34,074 |         26 |
| SQ1                  |    142,268 |       18,999 |         31 |
| SQ2                  |    143,943 |       18,801 |         31 |
| PQ1                  |    400,160 |       38,642 |         25 |
| LSL1                 |    145,011 |       15,882 |         21 |
| Black Cauldron       |    105,204 |       12,266 |         24 |
| Mother Goose         |     58,852 |       21,680 |         23 |
| Donald Duck          |     10,269 |        2,319 |         15 |
| MH1                  |    141,960 |       29,847 |         30 |
| MH2                  |    148,362 |       27,590 |         27 |
| Gold Rush            |    106,125 |       42,082 |         29 |
| KQ4                  |    151,260 |       70,672 |         23 |
| Adventure Department |      1,421 |          102 |          4 |

The inexpensive [artifact quality check](../app/test/walkthrough-quality.test.ts)
guards poll, cycle and action ceilings, duplicate/debug markers, and long gaps
between highlights. It supplements cold replay and browser seek checks; it does
not establish completion by counting inputs. KQ1 preserves its verified
159-point ending, while the game declares a display maximum of 158; no new
maximum-score claim is inferred from that discrepancy.

### Adding a walkthrough test

Put reusable route code in [test/speedrun/](../test/speedrun/) and register its
coverage and endpoint in the [walkthrough catalog](../test/speedrun/walkthroughs.ts).
The shared Node and browser suites handle fixture gating and verification.
[Speedrun](../test/speedrun/runner.ts) provides player input, clock advancement
and milestone assertions; the [KQ2 opening route](../test/speedrun/kq2.ts) is a
compact example.

1. Specify the game edition, interpreter profile and segment being tested. Use
   [fixtureSkip](../test/fixtures.ts) to report the required inputs when absent.
2. Start from a cold boot with an explicit random seed. Progress through normal
   keys, commands and prompt replies, with bounded waits. Inspect state for
   assertions; do not change flags, inventory or coordinates to advance the
   route.
3. Derive expected milestones from the game logic and behavioral specification.
   Assert the relevant score, inventory, room or ending condition. A process
   exiting without an error does not establish completion. `run.checkpoint`
   records a story highlight for the tape's timeline and `run.verify` asserts
   the same state without one; keep highlights a few percent of the tape apart
   so the transport can land on each of them.
4. Replay each new segment twice from a cold boot. Verify the assertion can fail
   by omitting a required action, then restore it. When a route exposes an
   engine bug, add a small synthetic regression where possible and observe it
   fail before fixing the engine.
5. Document the exact command and covered segment. Add browser replay when the
   claim concerns browser input or presentation. A partial route establishes
   coverage only through its asserted milestone.

Reusable route code and original regression tests can be contributed. Supply
external game files locally as described under
[Optional fixtures](#optional-fixtures); link to reference material, and keep
third-party walkthrough text and game resources out of tests. See
[Pull requests](../CONTRIBUTING.md#pull-requests) for contribution requirements.

## Walkthrough tools

These local tools help write routes for the game directory you want to investigate.

### Logic reference

Prepare a searchable reference once, then inspect the logic relevant to the next
milestone:

```bash
node --experimental-strip-types scripts/walkthrough-reference.ts prepare GAME_DIR .captures/reference
node --experimental-strip-types scripts/walkthrough-reference.ts query .captures/reference commands door
node --experimental-strip-types scripts/walkthrough-reference.ts render .captures/reference 1
```

The reference includes per-logic disassembly, command and transition indexes,
item-operation references, inventory names, view dimensions and picture control
maps. Disassembly uses one representative word per synonym group; query the
`dictionary` category to find alternate spellings before searching commands.
A logic or picture ID is not necessarily a room ID. Dynamic operands and
conditional branches need their surrounding logic; an indexed transition does
not prove that it can be reached.

The output's `manifest.json` names the active `reference-*` generation; its
`problems.json` lists resources that could not be decoded. The CLI follows this
manifest automatically. Matching input and tool fingerprints reuse the cache;
changed inputs create a new generation and retain the previous one. Generated
reference data stays in the selected output directory.

### Planning a walk

[`src/agent/navigation.ts`](../src/agent/navigation.ts) provides `planWalk`,
`walkPlanned`, `describePosition` and `renderNavigationSnapshot`. It accepts a
runner exposing an engine, a room/position state reader and a `walkTo` input
driver, such as [Speedrun](../test/speedrun/runner.ts). Read-only planning and
rendering need only the engine and state reader.

`planWalk(run, { x0, y0, x1, y1 })` uses deterministic A\* over legal player
baseline anchors:

- A cardinal or diagonal full step costs one movement update; clearance is
  Chebyshev distance in picture cells to an illegal anchor. The soft clearance
  penalty prefers room in corridors while retaining one-position passages.
  Heading is included in search state when turn cost is requested.
- Smoothing follows the actual full-step steering trace and preserves clearance
  and weighted cost without adding movement updates.
- Region goals prefer a reachable interior endpoint; an actor already inside the
  region has arrived. The executor finishes at the selected endpoint, rather
  than stopping at the first region edge.
- An off-lattice target is unreachable under this static model; the planner
  never assumes normal input can shorten a final step.

The default `geometry: "widest"` mode accounts for every cel in the current
view; `geometry: "current"` is an explicit less conservative option.
`maxSearchNodes` bounds search work; `maxSteps` bounds movement during search,
including the final clipped border crossing. `searchStatus` distinguishes
search-work exhaustion, movement-allowance exhaustion and no static route.
Returned `steps` and clearance statistics describe the smoothed approach;
`terminalSteps` counts the remaining exit updates. `avoidRegions` excludes
declared baseline-anchor rectangles from search, smoothing and live trace
validation. These regions need game-specific evidence; they do not infer hazards
from a picture. `renderNavigationSnapshot` returns a PNG and JSON sidecar with
controls, object bounds, target and candidate route.

### Executing a walk

[`NavigationController`](../src/agent/navigationController.ts) is the shared
incremental executor used by detached playtests and `Speedrun.navigate`. It
accepts position/region, explicit-waypoint and expected-room exit goals, emits
ordinary player input and observes the real engine after each host poll. The
host advances time and records inputs; frozen walkthrough playback runs without
the planner. Movement control is reported separately from parser availability. A
terminal result and its counters describe the observed position. When ordinary
movement input is available, the stop key is consumed by the next input phase,
not a direct direction-variable write. The synchronous `Speedrun` movement
helpers also wait for that stop input phase within their remaining action and
scenario poll budgets; incremental `navigate` returns before that phase.

Outcomes distinguish `reached`, `blocked`, `unreachable_under_current_model`,
`needs_input`, `movement_control_unavailable`, `unexpected_transition`,
`hazard_detected`, `budget_exhausted`, `cancelled` and `satisfied` (an `until`
condition the caller observes, such as a door opening, ended the walk early).
Modals and suspended interactions require explicit input. Eligible movement
updates drive stall and oscillation checks, so slow step cadence does not look
like a blocked path. Host polls, logic cycles, movement updates, replans and
injected wall time have separate budgets. Callers of the incremental API can
yield or cancel between polls. Replacement searches use the remaining movement
allowance. Detached `playtest_room` runs remain synchronous and retain their
existing five-second overall deadline.

`playtest_room` supports `walkTo`, `walkPath` and `walkWaypoints`; their `ticks`
are logic-cycle ceilings (default 600), capped by the remaining `cycleBudget`
(default 600 including setup). `steps[].navigation` reports the typed outcome
and counters; `details.navigation` keeps the last navigation verdict compact
when full step diagnostics move behind `read_diagnostic`. `Speedrun` instead
polls at 60 Hz and applies `CycleClock` before logic execution; its poll counts
are not interchangeable with playtest cycles. `expect.reachable` also executes
normal inputs through the shared controller.

`Speedrun.traverse` uses
[`NavigationTraversal`](../src/agent/navigationTraversal.ts) for a declared
approach, activation input, observed state change, passage and verified landing.
An approach can finish on an explicit state predicate when a script takes over
before the coordinate target. Each phase declares its geometry and trigger
policy, while movement, polls, cycles, searches and replans share one allowance.
Unknown prompts return `needs_input`, and the traversal leaves them unanswered.
The optional [readiness tests](../test/navigation-readiness.test.ts) exercise
KQ1's tree branch, KQ2's ladder and KQ3's staircase from ordinary inputs. Setup
routes are separate from the single goal used for each tested crossing.

### Checkpoints and probes

`Speedrun.fork()` retains an in-process checkpoint for exploration. It copies
the resource bytes, engine image and replay state, RNG, pending input and
answers, scheduler state and recorded prefix. It rejects unsupported or inexact
boundaries. `run.probe([{ label, run: branch => ... }], options)` tries
synchronous candidates from that checkpoint under per-candidate and aggregate
simulation-poll ceilings. It reports polls, cycles, movement updates, elapsed
time and omitted candidates; the returned branch can be retained without
replaying the prefix. Callback code must terminate: poll ceilings do not
interrupt arbitrary synchronous code. The retained input tape still needs
independent cold-boot replay before publication. These checkpoints live in
process memory only.

### Writing robust routes

A route runs under two hosts: the walkthrough test dismisses message windows at
once, while `scripts/walkthrough.ts` dwells on them at reading pace to make the
published tape. Second-based timers then interleave differently with
cycle-based random draws, so the two runs sit at different positions in the
random stream. A route tuned to fixed tick counts or to one seed's luck can pass
one host and fail the other. Drive chance from observed state instead: read the
dealt cards or the wheel, scout alternatives with `fork()` or `probe()`, and
wait on game state. `type()` backspaces and retypes when a
timed window swallows a letter mid-word.

Static candidates do not predict arbitrary script hazards or prove a game can be
completed. A lake can be geometrically passable while room logic makes entry
fatal; its route needs an explicit safe approach. Keep trigger policy and
geometry assumptions explicit, use bounded goals, and assert milestones. The
tested traversals establish their declared game-specific conditions; broader
interaction understanding and library-wide proofs require additional evidence.
A missing static path is not evidence of an interpreter defect.

## Recorded game tests

[Tests in Create](create.md#tests) explains writing tests before the game and
deleting rooms with their tests. Test writes use project history, Undo and
autosave, send nothing to the running game's worker, and leave game admission
and pending updates unchanged. Saving checks document structure; running checks
game references and reports missing resources by name. A recorded setup's object
locations do not make its test use those rooms. The room and optional test
deletions share one Undo.

Recorded game tests store a host snapshot and a bounded operation tape in
`TESTS.JSON`: clocks, consumed input, random draws and prompt replies replay
against current resources. Divergent or unconsumed calls fail the replay.
`test/recording-replay.test.ts` and `app/e2e/game-test-recorder.spec.ts` verify
this contract, including project export/import. Successful authoring mutations
rerun affected tests conservatively; the verdict reports any tests not run.
Stored tests travel only in project archives.

[Agent handover](ai.md#working-with-the-agent) describes test status, failure
reasons and review. The check runs tests as Apply would leave them, including
proposed test changes; a turn that hands over no documents gets no test check.
Review lists changed tests with their old and new room, steps and checks. Those
edits need the creator's Apply even with **Apply changes automatically** on; new
tests may apply automatically.

`read_game_tests` lists compact summaries or pages of editable JSON definitions;
opaque snapshots and replay tapes stay out of model responses. Merge edits
retain existing recording setup when it is omitted or null. Full replacement
uses only the supplied setup; remove a single test before rewriting it to reset
its setup.

## World map

The world map (the map button in the top bar) merges three provenances that must stay distinct:
**observed** transitions the live worker reported, **planned** rooms and exits
from the authoring world, and **static** literal `new.room` targets found in
logic resources. Restore, restart, re-entry and debug jumps are recorded in the
journal and left off the exits; a variable target counts as an unknown exit.

Coverage vocabulary is factual: a room is "visited" only when the journal saw
it, "playtested" when a walkthrough checkpoint names it, and "validated by
tests" when a stored `TESTS.JSON` test names it; an edge is "tested" only when a
stored run exercised that pair. There is no "dead end" or "unreachable" label:
in-degree is not reachability.

| Test                            | Covers                                                                                                                                                                          |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/room-map.test.ts`         | The merge model: call-context, branch and variable-write conservatism, discovery surviving journal eviction                                                                     |
| `app/test/use-room-map.test.ts` | The composable: pause ownership, current-room tracking, stored-test coverage                                                                                                    |
| `app/e2e/world-map.spec.ts`     | The browser contract: pause ownership, imported static graphs, Watch from here, no provider request, phone layout, and measured open/select timings on a 256-room synthetic map |

The sidecar (`MAP.JSON` in project archives, `monotio_agi.map.<key>` in storage)
is validated by `app/src/world/roomMapStore.ts`; unsupported versions are retained and refused on read and replacement.

## History and reference recovery

`app/e2e/history-recovery.spec.ts` injects browser-storage failures and inspects
downloaded ZIP bytes, current checkpoints and completeness notices.
`app/test/history-storage.test.ts` covers concurrent writer leases, retention
and exact deduplication of committed batches after eviction. The history
transport browser spec checks seeking, Watch and Undo layouts on phones; it runs
in both the desktop and phone configurations.

`app/test/reference-art.test.ts` checks reference handling with deterministic
inputs. Browser image flows are exercised in `app/e2e/workspace-agent-images.spec.ts`
and `app/e2e/openai-image-provider.spec.ts` with local provider stubs.

The `app/e2e/history-bench.spec.ts` benchmark uses Chromium's Moto G4 emulation
with 4× CPU throttling. Representative measurements:

| Tape / layout                       | Commit p50 | Commit p95 | Bytes per commit | Reassembly |
| ----------------------------------- | ---------: | ---------: | ---------------: | ---------: |
| Small / append                      |     1.2 ms |     2.5 ms |         19.3 KiB |    13.6 ms |
| Small / whole record                |     5.6 ms |     9.6 ms |        703.9 KiB |     2.9 ms |
| Large / append                      |     4.4 ms |     7.9 ms |         48.5 KiB |    76.7 ms |
| Large / whole record                |    25.2 ms |    35.9 ms |       2047.4 KiB |    11.4 ms |
| Near retention limit / append       |     0.9 ms |     1.3 ms |         12.6 KiB |   214.1 ms |
| Near retention limit / whole record |   262.8 ms |   262.8 ms |      64405.5 KiB |          — |

This is an emulation proxy for a phone. Reassembly measures `loadGameHistory`
alone. The near-limit whole-record comparison contains one representative
commit; the append case contains 150. Heap delta was reported as zero and does
not establish peak memory usage. All declared commit, write-size and reassembly
budgets passed; seek latency and peak memory remain separate measurements.

## Documentation captures

The [media gallery](media/README.md) includes images returned by the actual
agent tools and screenshots of the app, with source scenarios and reproduction
commands. `npm run media:capture` regenerates them: `app/e2e/media/docs.media.ts`
drives the app in test mode with the stub provider and the app's own styles; the
Play shot starts from the tutorial's recorded walkthrough, so its timeline reads
the same on every run. `scripts/capture-feedback.ts` generates tutorial feedback without a provider
call. `app/e2e/media/clips.media.ts` records the README's GIF clips from the
browser's screencast frames; encoding them uses the optional local tools ffmpeg
and gifski. `app/e2e/media/sound.media.ts` draws spectrograms of the tutorial's
own SOUNDs: `SoundPlayback` emits each profile's register writes per tick and
the shipped `AgiAudio` graph renders them in an `OfflineAudioContext`, the same
path as `app/test/paula-offline.test.ts`, with a seeded noise source so reruns
match. Spectrograms of commercial games stay private under
`AGI_AUDIO_RENDER_DIR`. `app/playwright.capture.config.ts` records selected browser tests with
original resources and mocked provider replies; generated recordings stay under
`.captures/` until reviewed and edited.

## Original interpreter frame comparison

`scripts/mame-diff.ts` is an opt-in local comparison against an original
interpreter running on MAME. It never runs in `npm run check` or CI. Supply your
own ROMs, boot media and game fixtures; all images, disk copies and results stay
in an ignored output directory. MAME runs with `-video none -sound none` and
headless keyboard automation, without opening a window. The Node side uses the
real `Engine`, `CycleClock`, sound heartbeat and shipped CPU frame compositor.
It does not exercise the browser GPU, scaling or CRT effects.

```bash
node --experimental-strip-types scripts/mame-diff.ts \
  scripts/mame-diff/amiga.json /absolute/path/to/roms .local/mame-diff/amiga
node --experimental-strip-types scripts/mame-diff.ts \
  scripts/mame-diff/iigs.json /absolute/path/to/roms .local/mame-diff/iigs
node --experimental-strip-types scripts/mame-diff.ts \
  scripts/mame-diff/pc.json /absolute/path/to/roms .local/mame-diff/pc
```

An optional fourth argument selects the MAME executable. Missing MAME, ROMs,
resource fixtures or disk media produce `SKIP` and `result.json` with a reason.
Other execution failures exit nonzero. A completed capture records
`status: "captured"`; this means measurements exist, not that frames agree.
Inspect each original/ours pair before interpreting its numbers. A boot screen,
a different animation phase or a different message is not a fidelity result.
MAME also emulates the graphics hardware, so its frames are a cross-check, not
ground truth: the original binary decides the values it encodes, and each
difference needs an explanation rather than a copy of MAME's output.

The supplied scripts cover SQ2 Amiga 2.202 (`a500n`, `kick13`), SQ2 IIgs 1.014
(`apple2gsr1`, self-booting two-disk 2MG set; no separate GS/OS disk required),
and PQ1 PC build 2.903, which runs on the 2.917 profile (`t1000sx`, FreeDOS).
The `*-walk.json` scripts walk the ego under player control and capture every
few steps: PQ1 walks to the evidence counter, where Russ passes behind the
window bars, then walks back with the mirrored loop; SQ2 walks left, climbs the
station hull and crosses the upper walkway. Fixture resources resolve through
`test/fixtures.ts`; source disk images resolve recursively under `games/` by
SHA-256. Each disk is copied before boot, and each run gets fresh configuration
and NVRAM directories. ROMs are read from the supplied absolute directory.
Do not point media paths at a previous run's writable disk copies.

### PC boot media

The PC script expects `.local/mame-diff/boot720.img` and `pq1-720.img`, prepared
locally with your own FreeDOS boot disk and PQ1 fixture. Use a 720 KiB FreeDOS
boot image, with `FDCONFIG.SYS` selecting its command interpreter directly and
`FDAUTO.BAT` changing to B and running `start -t`. For FreeDOS 1.4's floppy
edition, these files are sufficient (use DOS line endings):

```text
FILES=40
BUFFERS=20
LASTDRIVE=Z
SHELL=\FREEDOS\BIN\COMMAND.COM \FREEDOS\BIN /E:2048 /P=\FDAUTO.BAT
```

```text
@echo off
set PATH=A:\FREEDOS\BIN
B:
start -t
```

With `mtools`, create the game disk using
`mformat -C -i .local/mame-diff/pq1-720.img -f 720 ::`, then copy the PQ1
interpreter, overlays, directories, vocabulary, inventory and volumes 0–2 with
`mcopy -i IMAGE FILE ::`. Volume 3 does not fit on this disk and is not used by
these opening-room scenes; this recipe does not cover later gameplay. Keep the
complete resource fixture for Node. The manifest records the actual disk hashes
and every Node input file hash. PQ1's joystick calibration is dismissed by the
MAME-only boot action; the shared Enter skips the game title.

### Scene scripts and measurements

Copy a supplied JSON script into `.local/` to adapt it. Its fields are:

- `fixture`, `profile`, `machine`, optional `bios` and device `args` select the
  game and hardware. The detected resource profile must match the requested one.
- `media` supplies a floppy `slot` and either a content `sha256` or a `path`
  relative to the JSON file. If both are supplied, the path's bytes must match.
- `crop` gives integer source-screen coordinates before normalization to
  320×200 RGB. The supplied crops are Amiga `(74,46,640,400)`, IIgs
  `(32,16,640,200)` and PC `(0,0,320,200)`, measured on MAME 0.289 raw screen
  snapshots. Reinspect crops when changing hardware or MAME versions.
- `seconds` bounds the original run. `boot` contains MAME-only bootstrap input
  with `at` in emulated seconds and natural-keyboard coded `text`, such as
  `{ENTER}`. Keep these separate from the game scene sequence.
- Each ordered `steps` entry has `at` and one of `key`, `input` or `capture`.
  Keys are Enter, Escape, F9, Space, Up, Down, Left or Right; `fields`
  optionally selects exact MAME keyboard field names instead of
  natural-keyboard codes. Node delivers a direction key as the PC navigation
  word, which toggles ego motion as the original's keyboard poll does; use
  `fields` for directions on MAME (`Cursor Left` on `t1000sx` and `a500n`,
  `Left Arrow` on `apple2gsr1`). `input` submits the
  same command line to both engines. `capture` names the output scene.
- A step's `engine` wait runs before its action: `advanceMs` advances a fixed
  interval, then optional `room`, `modal` (including `null`) and `text`
  predicates must match within `maxMs` (default 120 seconds). Confirmations are
  `print` modals. Node consumes each input before proceeding; blocking key
  requests park through `HostWait`, preserving visible prompts. The IIgs broom
  sequence needs a five-second wait before its key, so the moving broom has
  reached its destination. This is a game-state dependency, not a test retry.

The game input order is shared; boot time and host pacing differ, so the two
runs use explicit MAME times and Node state predicates rather than assuming
that equal elapsed seconds identify equal scenes. MAME scene correspondence
is verified visually. Node uses `rngDraw` with state and zero-state reseed 1,
or the script's optional `seed`; the original's RNG is not replaced. A walk
script may pick the seed whose opening ego position matches the original's
(SQ2 wanders the ego during its intro), and may start Node captures a few
hundred milliseconds earlier than MAME's to absorb the original's measured
key latency. Both are alignment choices recorded in the script; state them
when reporting. The IIgs original's intro position changes between boots,
so its walk converges only once the ego reaches the walkway's end. Animated objects, cursor blink and mouse position may therefore
differ. Record these limits instead of hiding them with a tolerance or mask.

Outputs include raw `*-mame.png`, cropped `*-original.png`, `*-ours.png` and
absolute per-channel `*-diff.png` (black means exact agreement), plus:

- `result.json`: exact differing RGB pixels out of 64,000, RGB palette
  histograms for both frames, and counts and mismatch bounds per region.
  Bounds use full-screen coordinates: status rows 0–7, play rows 8–175,
  input/spare rows 176–199. No colour correction, palette remapping or masking
  is applied. Normalization samples the centre of each nearest-neighbour cell.
- `engine.json`: checkpoint room, modal, text rows, tick, completed cycles,
  the view, loop, cel, position and priority of every active object, RNG
  seed, profile and resource hashes.
- `provenance.json`, `drive.lua`, `mame.log`: version, revision, exact scene
  script, command line, disk hashes, input times and keyboard field inventory.

Keep the entire output private. Compare static scene content separately in the
review notes when animation phases differ. The metric tests use synthetic RGB
pixels and need no original media:
`node --import ./test/no-network.ts --test --experimental-strip-types test/mame-diff.test.ts`.

## Original interpreter audio comparison

MAME can supply a second audio reference by running a contributor's original
interpreter on reconstructed hardware. Keep ROMs, game images, extracted files,
WAVs and screen captures private. Record the MAME version, system and BIOS,
interpreter banner and hashes, resource hashes, input sequence, output-channel
mapping and gain. Copy supplied media into a private working directory before
booting it, so any emulated filesystem writes affect the working copy.

1. Verify the selected ROM set. For a machine with several BIOS choices, record
   the selected BIOS separately; absent optional BIOS files can make the whole-set
   verification fail while the selected BIOS boots successfully.
2. Boot with `-video none -sound none -nothrottle -seconds_to_run N -samplerate 48000`
   and `-wavwrite capture.wav`. Supply ROM and disk paths as local arguments.
   Use `-autoboot_script` for keyboard input and periodic screen snapshots.
   Inspect the snapshots to establish that the intro is playing. Boot beeps and
   disk-check dialogs alone supply no game-audio measurement.
3. For PC games, boot the supplied DOS disk in A and launch the original game
   from B with its Tandy option. Check the image's geometry against both drives.
   Preserve copy-protection tracks; ordinary file extraction can recover resources
   while losing the geometry required by the original loader.
4. For Amiga games, prefer the original bootable disk. A privately built OFS disk
   needs a bootblock, `s/startup-sequence`, the executable and its expected `data/`
   layout. For IIgs games, try the original self-booting ProDOS 16 image. Select
   the image that actually reaches the intro, and record its interpreter hash.
5. Extract the resources from the successful image for the offline engine run.
   Include the IIgs interpreter and `SIERRASTANDARD`, since together they supply
   its instruments. Boot real LOGIC with a controlled RNG, advance `CycleClock`
   and the selected profile/region sound heartbeat, and send the resulting packets through the
   shipped audio graph into an `OfflineAudioContext`. Record the source revision
   and master volume. A low capture gain preserves headroom for analysis.
6. Inspect the WAV's channel count and identify game speaker outputs before
   mixing. Retain 48 kHz raw-level pairs and make separate, explicitly level-matched
   listening copies. State any DC removal and filter treatment. Preserve the
   full boot captures as well as the compared 30–60 second span.
7. Detect audible onsets, then align individual SOUND calls using spectral-energy
   cross-correlation. Refine note boundaries with envelope correlation and onset/
   offset slopes. Record pitch cents, timing residuals, attenuation contours,
   voice levels, spectrum and onset/offset step metrics in a per-note table.
   Label repeated effects, short notes, overlapping harmonics and low alignment
   confidence as unresolved. A mixed-waveform step includes ordinary tone edges.
8. Compare hardware region, output filters and clipping before attributing a
   difference to the interpreter. Re-render the same packet stream after audio
   presentation changes, and re-run LOGIC when scheduler behavior changes.

For Amiga PAL timing, capture the same passage on `a500` and `a500n` with
`-bios kick13`, separate configuration directories and working disk copies.
Measure note attacks and pitch independently. A read-only Lua probe can locate
the original timer's relocated operands and observe v11 and its callback counter
on every frame. Record loaded addresses, counter deltas and frame counts; game
LOGIC alone may reset v11. The original timer findings and measured intervals
are in [Original Amiga sound player](fidelity.md#original-amiga-sound-player).
A European release needs its own verified executable before making a regional
patch claim.

The portable regressions in `test/amiga-timing.test.ts` hand-count three frames
per pacing increment and 60 per game second. `app/test/worker-amiga-timing.test.ts`
covers PAL boot, tape adoption, autosave and numbered-save restoration, including
restoring a PAL tape under an NTSC preference. Audio packet tests assert 20 ms
PAL write spacing; the Amiga setting browser test checks the next-start rule.
Released archive fixtures remain unchanged and continue to read as NTSC when
region metadata is absent.

MAME's [Lua device interface](https://docs.mamedev.org/luascript/ref-devices.html)
documents screenshots and image devices. Its
[audio menus](https://docs.mamedev.org/usingmame/mamemenus.html#audio-effects-menu)
describe output effects and resampling. Findings belong in
[Fidelity](fidelity.md#original-games-through-mame-audio), with the evidence class
and any blocked game/machine pairs stated explicitly. The private automation
may carry the contributor's input paths; public scripts and examples use portable
arguments and bundle independently authored code only.

### PSG and DOC corrections

The audio unit tests use hand-computed frequencies for the separate Tandy PSG
and PC-speaker PIT clocks. IIgs tests cover DOC resolution, table-size pointer
masking, exclusive key splits, paired pitch carry and byte-volume conversion.
The physical 32-oscillator sum bound is checked independently of any tune;
`app/test/paula-offline.test.ts` additionally checks the real SQ2 intro at
master volume 1 through `AgiAudio` and `OfflineAudioContext`. Its content-identified
fixture check explicitly skips when the IIgs resources or instruments are absent.

After a clock or synthesis change, re-render the same original LOGIC against
the stored MAME capture at 48 kHz. Float WAVs at master 1 retain raw peaks
and over-range values. Use the original window anchors for the before/after
comparison, apply the same stated DC-removal filter to both spectrum inputs,
and keep raw WAVs separate from level-matched listening copies. Isolated host
channel renders measure relative voice balance; a mixed reference recording
cannot establish individual reference voice levels. See
[Tandy PSG clock](fidelity.md#tandy-psg-clock) and
[IIgs DOC pitch, volume and headroom](fidelity.md#iigs-doc-pitch-volume-and-headroom)
for inputs, addresses, findings and remaining limits.
