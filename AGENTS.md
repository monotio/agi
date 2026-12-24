# AGENTS.md — working agreements

This is the shared agreement for everyone who changes this repository, people and coding agents
alike. Instructions in the current conversation take precedence. Each rule guards a concrete risk;
when a rule gets in the way of an authorized task, fix the rule and the check that enforces it.

## The project

AGI IS HERE is an independent TypeScript implementation of Sierra's AGI interpreter, wrapped in a
browser workspace where people and an in-app agent author and live-patch real AGI resources while
the game runs. Engine behavior comes from Peter Kelly's CC0
[agi-re specification](https://peterkelly.github.io/agi-re/spec/) and from evidence gathered from
original Sierra interpreter binaries. MIT, by Monotio.

Read further when the task needs it:

- [CONTRIBUTING.md](CONTRIBUTING.md): code layout, architecture and every check.
- [docs/testing.md](docs/testing.md): game fixtures, walkthroughs and browser suites, including the
  Linux WebKit container.
- [docs/fidelity.md](docs/fidelity.md): interpreter findings and how to probe an original
  interpreter.
- [docs/hosting.md](docs/hosting.md): deployment, release branches and hotfixes.
- [docs/agent-lanes.md](docs/agent-lanes.md): parallel agent work in worktrees.

## Commands

Node 22.22 or newer. The root package (engine, tests, scripts) and the `app/` workspace (Vue shell)
share one install. `evals/` has its own optional install for live model comparisons.

```bash
npm ci                                        # install root and app workspace
npm run dev                                   # dev server on http://localhost:5199
AGI_DEV_KEYS=1 npm run dev                    # same, AI settings filled from OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY (paid QA)
npm run check                                 # the gate: types, lint, structure, engine + app tests, eval replay
node --import ./test/no-network.ts --test --experimental-strip-types test/<file>.test.ts   # one engine test file
npm run test:app                              # app unit tests
npm run test:e2e                              # Playwright on its own `vite --mode test` server
npm --prefix app run e2e -- e2e/<file>.spec.ts               # one browser spec
npm --prefix app run e2e:webkit                              # WebKit: tests tagged @webkit-desktop or @phone
npm --prefix app run e2e:perf                 # performance trends, alone on one worker
npm --prefix app run build && npm run check:bundle           # build and bundle boundaries
```

## Done

A change is done when its affected tests and `npm run check` pass. Run them, fix failures your
change caused and rerun without asking. Also build and run `npm run check:bundle` when runtime
imports move, and run the affected Playwright specs when browser behavior changes.
Documentation-only changes need formatting and the link check in `test/docs.test.ts`. CI-only
follow-ups to a green gate need the CI helper tests, workflow validation and formatting.
Browser-test-only edits need the affected browser runs, app typecheck, lint and formatting; earlier
green results for unchanged unit suites still count.

Debug on your own machine: CI runs cost money. Reproduce Linux WebKit and fonts with the container
in docs/testing.md. Push only a fully gated head, and read CI failures with
`gh run view <id> --log-failed`. A failure on unchanged code is a finding to fix or report, not a
reason to rerun until green. Browser suites run once with zero retries; repeat a run only as an
explicit diagnostic.

Spend each gate where it decides something. While iterating, run the tests for what you touched.
Run `npm run check` and the full browser suites once per head you intend to push or merge, with
the stages in parallel and the perf suite alone afterwards. A new or changed browser spec must also
pass ten repeats (`--repeat-each=10`) while the full suite runs beside it: a race that passes alone
fails under CI load. Gather every review finding (automated threads, outside reviews, the
whole-change review) before pushing, because each push reruns the whole CI matrix.

Ask before pushing, opening or merging pull requests, tagging, deleting shared branches, spending on
paid model or image APIs, or taking actions outside the repository that change or publish something.

Before reporting a pull request ready to merge, check that every product decision has an answer.
If a choice is still open, tell the owner directly what blocks the merge. A passing build or
permission to push does not settle a product question. Follow the [pull request guide](CONTRIBUTING.md#pull-requests)
for public descriptions and the [release notes guide](docs/hosting.md#release-notes) for releases.

Before a release candidate is accepted, answer every automated review thread against the code — not
necessarily with code. Declining a disproportionate finding with a plain technical reason is a valid
resolution (reproducible incorrect approval or lost work stays open). Before adding a new subsystem
(>100 LOC), changing a persisted format or adding persisted fields (a permanent 1.x commitment), or
doing a third round of fixes inside the same mechanism (from CI or automated review), stop and ask
the owner whether a simpler boundary (manual review, editable boilerplate, or preview) is better. Then
review the whole change once for failure paths, a second tab, and closing before a write commits;
reviews of one push at a time miss properties of the whole system. For minor release candidates,
prepare bounded multi-angle outside-expert consultations with the `candidate-expert-review` and
`ask-expert` skills (`.claude/skills/`, mirrored to `.agents/skills/` via `npm run skills:sync`)
and keep generated packets local under `.local/expert-review/`. Audit the play experience with
original and fan games before release.

## Authenticity

- Games use real AGI formats and bytecode: v2 split and v3 combined directories, "Avis Durgan"
  message encryption, picture vector streams, view loops and cels. Authored games are plain AGI
  2.936 bytecode with no custom opcodes.
- The engine's one escape hatch is the optional `prepareRoom` host hook. It lets the agent write a
  missing room during `new.room` when the project's room-generation setting is on. The setting
  defaults on for Create with AI and off for imported, fixture and template games.
- Each interpreter profile (`src/runtime/profile.ts`) selects observable behavior. Before
  implementing an opcode, read the specification's common contract and the selected profile's
  variants. A no-op is valid only where the specification says so. `test/games.test.ts` checks
  dispatch coverage; each opcode's semantics needs its own assertions.
- A profile covers what the player sees and hears as well as what the game does: palette, font
  metrics, prompts, menus, dialogs, pointer, sound and timing per platform. When a game's own
  files include its font, such as the Apple IIgs `AGIFONT`, the player's copy is used at runtime.
  Otherwise the project's own font table recreates the original bitmap typeface pixel for pixel,
  credited as a recreation. The project never ships ROM or font files, never extracts their bytes
  in the build or at runtime, and never asks players for ROMs, and a game without its font file
  still plays. The original binary decides semantics and the values it encodes. MAME runs of the
  original interpreter are a cross-check, not ground truth: MAME also emulates the graphics and
  sound chips, so explain each difference instead of copying MAME's output. Only real hardware
  settles chip output. The coverage table in `docs/fidelity.md` records each aspect's evidence
  per platform.
- Where the specification is silent or builds disagree, the original interpreter in a contributor's
  local `games/*` fixtures is the reference. Record each finding in `docs/fidelity.md` with build,
  binary hash, addresses and conclusion. Separate direct evidence, supported equivalence and
  remaining uncertainty; never present an unprobed assumption as fidelity. Documented hardware
  limits are allowed. Code comments cite the entry rather than repeating offsets. Another
  interpreter's implementation, or agreement with our own replay, is not evidence of original behavior.
- Authoring may change any room or shared resource to evolve a story. Validate and commit the
  complete change transactionally against the intended resource revision, including references and
  vocabulary and inventory bindings. Keep IDs that are still referenced, and apply changes at a safe
  continuation boundary.
- The base template is ordinary editable boilerplate. Keep generated boilerplate concise and idiomatic
  for creators (such as classic `o0..o15` actor loops) rather than machine-unrolled tables. The agent
  may use, extend or replace its boot, menus, death handling, sounds and state conventions.

## Release contract

Version 1.0 is the first public archive baseline. Released saves and exports stay readable, and
readers reject unknown versions without rewriting bytes. Compatibility runs one way: the site always
serves the latest release, so a newer release reads every older file, and an older release never
needs to read a newer one. Choose the simplest migration that keeps released files loading and
real recovery paths working.

- `app/test/archive-formats.test.ts` must keep reading the released archives in `app/test/formats/`;
  never regenerate them.
- Adding a persisted field to `History`, `PROJECT.JSON`, or `GAME.JSON` is a permanent 1.x
  commitment and requires an explicit owner decision before coding. Extend a released format with new
  optional fields at the same version, so older files still parse. Bump the version only when older
  files cannot express the change by omission: a changed meaning, a removed or restructured field, or
  a change to the engine replay state that tapes and recorded tests carry. Add one migration from the
  released version and keep its original fixture.
- Stored identities stay fixed: the resource revision (pinned in `app/test/game-library.test.ts`)
  and profile ids (pinned in `test/profile.test.ts`). Hashes and canonical serializations order by
  code point, never by locale.

Release candidates, hotfixes and tagging follow
[Release branches](docs/hosting.md#release-branches). Local release plans stay uncommitted, and
committed files never refer to them.

## Architecture rules

- `src/` (engine and authoring tools) has zero runtime dependencies and runs in the browser, a Web
  Worker and Node, so it uses no `node:*` modules or browser globals; platform access is injected.
  `app/` imports `src/`, never the reverse. ESLint and dependency-cruiser enforce both.
- No new runtime import cycles in `src/` or `app/src/`; `npm run lint:deps` fails on one.
- The app uses the interfaces it ships. The LOGIC editor runs on the same language-server core as
  `agi-language-server`, and a new protocol, format or engine API carries the app's own feature
  rather than a private twin.
- Studio editor code (`src/studio/`, `app/src/studio/`) stays off the Play boot path through dynamic
  `import()`; `npm run check:bundle` fails a build that pulls it in.
- The browser app is bring-your-own-key and needs no server. Node and protocol SDK dependencies stay
  in `scripts/`. Playwright uses the deterministic stub provider and never calls a paid one.
- Host interactions that cannot answer synchronously (authoring, prompts, key waits, save and
  restore) park the interpreter as a resumable continuation. The worker posts `hostRequest`, keeps
  serving application commands, and resumes on the matching `hostAnswer`. Pause is a message too;
  there is no shared memory.
- Code that replaces the worker's engine moves every per-engine piece with it: edit admission,
  debugger session and recorder, on every replacement path.
- Game text is engine-owned: a 40×25 cell surface composited on the GPU, never DOM or CSS.

## Code conventions

TypeScript is strict ESM with explicit `.ts` import specifiers. Tests and scripts run under Node
strip-types, so nothing they import uses enums, namespaces or constructor parameter properties.
ESLint and `.ast-grep/rules/` enforce these and the current Vue idioms; their messages explain each
rule.

Use `Record` for static string-keyed tables, and `Map` or `Set` only for dynamic or non-string keys.
A one-expression wrapper function needs a public contract to justify its name. Name editor features
with vendor-neutral terms: code intelligence, completion, signature help, hover documentation.
Names follow the glossary in `src/vocabulary.ts`: one term per concept and one concept per term
across filenames, identifiers, comments, tests, docs and copy, based on actual AGI usage. Follow the
glossary rather than banning words. Git holds rename history; omit "formerly" notes. Keep stored
and wire formats and deep links compatible; `FORMAT_LITERALS` lists preserved stored spellings.

Pointer drags, moves, resizes and wheel gestures stay smooth. A handler records the latest pointer
state and applies it at most once per animation frame. Expensive work waits until the gesture ends
or runs throttled: image preparation, hashing, thumbnails, worker messages, live game previews and
saves.

## UI copy

The audience includes children building their first game, so copy is plain and calm.

- Use short, calm headings and labels that name the thing clearly. Body text says what a thing is or does,
  briefly and positively. The `plain-copy-*` ast-grep rules flag definitions by negation and dash
  asides.
- Say a thing once. A label, caption or action repeated on every item of a list belongs in the
  list's header, on hover, or on the selected item.
- Error notices name the cause and the next action. State real constraints and irreversible
  consequences; leave out reassurance and tips that repeat what the screen shows.
- Dismiss-only overlays and panels close with a top-right × labelled "Close" and with Esc; popovers
  also close on an outside click. Editor tabs close with ×. Modes end with Done; choices offer
  Cancel plus the named action. No button reads a bare "Close".
- Never estimate what an AI request will cost before it runs. Show the budget with Stop, pause near
  it, and label provider-reported usage as spent.
- Protect workspace space on a 13-inch laptop (`1280×720`): every new toolbar, header row, or `⋯`
  menu must justify its pixels. Merge actions into existing surfaces rather than stacking new bars.

## Tests and evals

- A check nobody has seen fail is only a comment: watch each new test or eval fail once, then pass.
- A test protects a product decision, not the current code. Name the player-visible rule in the
  test or cite it in `docs/`, and assert what the player sees; internal state agreeing with itself
  proves only the implementation.
- When changing the behavior an existing test promises, get the owner's decision before changing
  the expectation. Reuse an explicit decision already given. Otherwise ask directly in the working
  conversation, explain the old and proposed behavior, and recommend a choice with its trade-off.
  Capture the agreed rule in the test and update the public docs where relevant. A change to test
  setup, timing or selectors that preserves the same guarantee needs no new product decision.
- Assert the cheapest exact thing first: structure, bytes or pixels, then content, then an LLM judge
  whose failures get read. Renderer and bytecode expectations are hand-computed, never
  snapshot-then-trust.
- Worker behavior gets an `app/test/worker-*.test.ts` unit test driving the module with fake ports
  and a real `Engine`, and a Playwright spec only for the user-visible part. Skip tests that mirror
  the implementation or repeat another assertion.
- Save, sync and recovery guarantees need tests on their failure paths: a rejected write, a second
  page on the same storage, and closing before the write commits. A test that waits for Saved proves
  success only, so state the narrower guarantee when a failure path is untested.
- Browser behavior needs a scripted run against the real app: screenshots for visual changes,
  request and download assertions for transport changes. A stub-provider pass says nothing about
  model quality, cost or player enjoyment.
- A browser test runs at the widths and in the engines its rule depends on: Chromium runs every
  test, `@webkit-desktop` adds Linux WebKit for engine-dependent rules, `@phone` adds phone WebKit
  for touch and phone layout, and logic gets a unit test instead. Engine and touch are separate
  questions: a phone run with no touch rule may still be the test's only WebKit run. The suite and
  width policy is in docs/testing.md.
- A recurring model failure becomes a stored bad case in `evals/fixtures/bad-cases/`, replayed by
  `npm run eval:replay`. A recurring code defect becomes a lint or ast-grep rule or a permanent
  test.
- Budgets are a heads-up: a bundle over budget warns and fails only 10% beyond it. Raise a bundle
  budget when its warning recurs, not by the size of one change. Browser performance asserts work
  counts and observable results; elapsed times are JSON trends, never single-run pass/fail budgets.
  Warn on a large relative regression only against main measured in the same job. Step deadlines
  come from the shared helper by kind of work and allow slow machines to finish; only hangs fail.
- In-app agent authority lives in code: tools are deny-by-default, the assembler and container
  validate last, and destructive or uncertain changes go to manual review. Protect the creator with
  transactional validation and review rather than heuristic subsystems trying to infer creative
  intent from tool-call history. Validate model and prompt changes against the stored bad cases
  within the authorized spend, and report paid-run limits. Limits on agents (rounds, reads, tokens)
  follow evidence about the task.

## Game fixtures and provenance

Contributors enable compatibility tests by placing their own game files in any folder under
`games/`; fixtures resolve by the SHA-256 of `WORDS.TOK`, not by folder name, and `test/fixtures.ts`
turns missing inputs into explicit skips. Fixture folders stay out of git and production builds.

The public repository holds only original code and assets plus dependencies under their own
licenses: no commercial game assets, no code copied from other interpreters, and no implication that
exported third-party assets are MIT. AGI opcode names are fine. Original interpreter binaries and
bulk disassembly stay local.

Publish identities, hashes, addresses, controlled inputs and behavioral findings. Keep personal
computer details, personal paths, collection inventories, investigation dates and private plans out
of tracked files, commit messages, issues and pull requests, and use portable fixture placeholders
in examples. Public attribution, historical release dates and synthetic test data stay.

Posts, release notes and other promotion may show a few frames of a commercial game as comparison
or commentary, such as the original interpreter beside this engine on the same scene. Capture them
from your own copies, credit the game and its rights holder on the image, and say the project is not
affiliated with them. They never serve as a logo or the main image of a paid ad. Never share or point
to game files, disk images or ROMs, and keep these images out of the repository.

## Working together

- The working tree may be shared, so preserve other people's changes: no `git stash`, `git reset`,
  or path-level `checkout` or `restore`. Re-read a file before editing it, make exact-string edits,
  and agree file ownership before parallel work.
- A delegated task gets an explicit file scope, its own worktree and branch, and commits without
  pushing. Its report opens with at most 150 words: verdict, commits, gates and open questions. The
  integrator reviews the diff, runs the full gate on the combined head and removes the worktree and
  branch. Any agent vendor or model may take a lane.
  Create and run lanes with `scripts/agent-lanes/new-lane.sh` and `run-lane.sh`, never a runner
  of your own; [docs/agent-lanes.md](docs/agent-lanes.md) has the full lane procedure.
- The orchestrator stays thin: it plans, writes briefs, reviews diffs, integrates and runs the
  final gate. Implementation, sweeping edits and long logs go to lanes and subagents, which return
  a short verdict.
- A plan-only request ends with the plan and handoff brief. Start implementation when the current
  request authorizes it.
- Default to what a first-time player expects, and make the full fix. Prefer the principled fix
  over a workaround, and remove debris as part of the change. Ask the owner about genuine product
  trade-offs and changes to existing guarantees under [Tests and evals](#tests-and-evals).
  There is no time pressure unless the owner says so.
- Review the design before writing code for deep or cross-cutting changes (engine, worker, saves,
  shared UX): an independent reviewer reads the plan first, then reviews the whole change once
  before the pull request.
- Read and verify the documented QA setup before starting tools or delegating. Fix setup mistakes
  within the authorized scope; report genuine missing prerequisites and exactly what remains
  untested. Reproduce a QA finding in the environment its reader uses (same server, stored data and
  AI settings) and attach a screenshot before reporting it. Check visual and UX quality with
  screenshots of the real app.
- Before showing a mockup or asking for a scope decision, explain the proposal in plain words: the
  problem, who it serves, where it came from, its cost and its benefit.
- Treat README.md, CONTRIBUTING.md and the architecture docs as product, and keep them consistent
  with shipped behavior. Keep the agent harness (evals, gates and lanes) visible and legible, and
  the project easy to fork and build on. Add a Markdown file only for a reader the existing
  documents do not serve.
