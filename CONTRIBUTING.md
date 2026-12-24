# Contributing

Thanks for helping. Contributions are welcome across the project: interpreter
fidelity, the authoring tools, the browser app, original adventures and the
documentation.

[AGENTS.md](AGENTS.md) holds the working agreements for everyone who changes
the code, people and coding agents alike: code conventions, architecture
boundaries, the verification method and the provenance rules. Read it before
your first change. Hosting and production releases are covered in
[docs/hosting.md](docs/hosting.md).

## First PR quick-start

1. Fork the repository, install Node.js 22.22 or newer, and run `npm ci`.
2. Branch from `main` — or from the active `release/1.x` branch if a minor
   release branch is open and your change targets it.
3. Write the smallest test that proves your change, watch it fail once, then
   implement the fix.
4. Run `npm run check` locally (and the affected Playwright specs for browser
   changes) before opening the pull request.
5. Open your pull request against `main` (or the open `release/1.x` branch) and
   leave **Allow edits by maintainers** checked so maintainers can merge the
   target branch forward or polish follow-ups while preserving your commit
   authorship.
6. First-time pull requests from forks wait for a maintainer to approve the CI
   workflow run; once approved, the full Linux checks run automatically.

## Development

For independent tasks, see [Parallel agent lanes](docs/agent-lanes.md).

Install Node.js 22.22 or newer, then:

```bash
npm ci
npm run dev
```

The app opens at `http://localhost:5199/` with the manual editors ready to use.
`npm --prefix app run dev -- --mode test --port 5199` runs the same app with the
offline stub provider the browser tests use; to choose another port, pass
`-- --port N` to this app script. `AGI_DEV_KEYS=1 npm run dev` fills the AI
settings from `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` and `GEMINI_API_KEY` in your
environment for browsers on this machine; keys already entered in Settings stay. Requests made
with these keys are billed to your provider account. The root package
holds the engine, tests and scripts; the `app/` workspace holds the Vue shell.
One root `npm ci` installs both from the shared lockfile. `evals/` keeps its
separate install for optional live comparisons (`npm --prefix evals ci`):
promptfoo adds a larger dependency tree with native packages. After switching
branches or pulling dependency updates, run `npm ci`; `npm run check` verifies
the installed tree and the engine dependency boundary before it tests anything.

macOS and Linux are the tested development systems. On Windows, use
[WSL](https://learn.microsoft.com/windows/wsl/install) and clone inside its own file
system: the lane scripts and some tests need `sh`, and nobody has run the checks
natively yet. Line endings are LF on every system.

For browser tests, install Chromium once with
`npm --prefix app exec -- playwright install chromium`, and WebKit too for the
phone and desktop WebKit suites. If your development
server is already running, give the browser tests their own port:
`AGI_E2E_PORT=5299 npm run test:e2e`.

### Commands

| Command                                                                                    | Purpose                                                                    |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `npm run dev`                                                                              | Start Vite on port 5199                                                    |
| `npm run build`                                                                            | Compile and build; report bundle budgets                                   |
| `npm run check:bundle`                                                                     | Verify activity load boundaries and bundle budgets after building          |
| `npm run verify:deploy`                                                                    | Verify deployed build identity and asset digests; see docs/hosting.md      |
| `npm test`                                                                                 | Engine unit tests except the walkthroughs                                  |
| `npm run test:walkthroughs`                                                                | Whole-game walkthroughs of your own games; see docs/testing.md             |
| `npm run test:app`                                                                         | App adapter, storage, worker and provider tests                            |
| `npm run test:e2e`                                                                         | Browser scenarios on a test server                                         |
| `npm run e2e:webkit:linux`                                                                 | Linux WebKit suite in the pinned CI Docker image; forwards Playwright args |
| `npm run prove:walkthrough`                                                                | Run a fixture walkthrough; see docs/testing.md                             |
| `npm run walkthrough:generate`                                                             | Regenerate bundled walkthrough tapes from local fixtures                   |
| `npm run media:capture`                                                                    | Capture original project media with deterministic providers                |
| `npm run typecheck`                                                                        | Check root and eval TypeScript projects                                    |
| `npm run typecheck:app`                                                                    | Check app DOM and worker TypeScript projects                               |
| `npm run check:dependencies`                                                               | Check installed dependencies at both roots                                 |
| `npm run check`                                                                            | Dependency, type, lint, formatting, unit test and stored eval gate         |
| `npm run gate`                                                                             | Everything before a push, with one result; see docs/testing.md             |
| `npm run rework`                                                                           | Name product files that keep being fixed on this branch                    |
| `npm run eval:genesis`                                                                     | Authoring evaluation: genesis; see evals/README.md                         |
| `npm run eval:image-style`                                                                 | Offline image-style evaluation                                             |
| `npm run eval:picture`                                                                     | Authoring evaluation: picture; see evals/README.md                         |
| `npm run eval:remix`                                                                       | Authoring evaluation: remix; see evals/README.md                           |
| `npm run eval:references`                                                                  | Authoring evaluation: references; see evals/README.md                      |
| `npm run eval:cache`                                                                       | Authoring evaluation: cache; see evals/README.md                           |
| `npm run eval:matrix`                                                                      | Authoring evaluation: matrix; see evals/README.md                          |
| `npm run eval:snapshot`                                                                    | Authoring evaluation: snapshot; see evals/README.md                        |
| `npm run fixtures:audit`                                                                   | Audit supplied fixture identities                                          |
| `npm run conformance`                                                                      | Capture and compare picture or runtime observations                        |
| `npm run eval:replay`                                                                      | Authoring evaluation: replay; see evals/README.md                          |
| `npm run eval`                                                                             | Run the promptfoo Genesis configuration; see evals/README.md               |
| `npm run language-server`                                                                  | LOGIC stdio language server; see docs/editor-setup.md                      |
| `npm run lint`                                                                             | ESLint with zero warnings                                                  |
| `npm run lint:dead`                                                                        | Find unused files, exports and dependencies with knip                      |
| `npm run lint:deps`                                                                        | Check import boundaries, Home static imports and cycles                    |
| `npm run mutation`                                                                         | Stryker mutation report for picture and editor kernels                     |
| `npm run mutation:test`                                                                    | Run the picture and editor tests used by mutation testing                  |
| `npm run lint:fix`                                                                         | Apply ESLint fixes                                                         |
| `npm run lint:tokens`                                                                      | Enforce design tokens with zero raw values                                 |
| `npm run lint:ast`                                                                         | Structural rules, suppression checks and rule tests                        |
| `npm run format`                                                                           | Format with Prettier                                                       |
| `npm run format:check`                                                                     | Check formatting                                                           |
| `npm --prefix app run dev`                                                                 | Start Vite with app defaults                                               |
| `npm --prefix app run build`                                                               | Build the browser app                                                      |
| `npm --prefix app run preview`                                                             | Serve app/dist for a local preview                                         |
| `npm --prefix app run e2e`                                                                 | Chromium browser scenarios except @perf and @walkthrough-full              |
| `npm --prefix app run e2e:perf`                                                            | Performance budgets, one worker                                            |
| `npm --prefix app run e2e:walkthrough-full`                                                | Every walkthrough tape replayed whole, with local game fixtures            |
| `npm --prefix app run e2e:webkit`                                                          | Both WebKit projects in one run                                            |
| `npm --prefix app run e2e:phone`                                                           | Scenarios tagged @phone in WebKit                                          |
| `npm --prefix app run e2e:webkit-desktop`                                                  | Scenarios tagged @webkit-desktop in WebKit                                 |
| `npm --prefix app run typecheck`                                                           | Check app DOM and worker projects                                          |
| `npm --prefix app run e2e:production`                                                      | Browser checks against production output or AGI_DEPLOY_URL                 |
| `npm --prefix app run e2e:ui`                                                              | Interactive Playwright runner                                              |
| `npm --prefix evals run eval`                                                              | Promptfoo Genesis comparison                                               |
| `npm --prefix evals run eval:effort`                                                       | Promptfoo effort comparison                                                |
| `npm --prefix evals run eval:replay`                                                       | Offline stored cases                                                       |
| `npm --prefix evals run test`                                                              | Alias for offline stored cases                                             |
| `node --import ./test/no-network.ts --test --experimental-strip-types test/<file>.test.ts` | One engine test file                                                       |
| `npm --prefix app run e2e -- e2e/<file>.spec.ts`                                           | One browser spec                                                           |

See the [CLI reference](docs/scripts.md) for standalone scripts and arguments.

The full gate takes a few minutes. Playwright runs Vite in `test` mode with a
deterministic stub provider, so browser tests run offline. Unit tests never
touch the network either: every `node --test` script preloads
`test/no-network.ts`, which fails any request to a non-loopback host with an
error naming the destination, so a test that forgets to mock its provider
fails instead of calling a real API. Pass `--import ./test/no-network.ts` when running one
file by hand. Live
model evaluations are described in [evals](evals/README.md). A paid run takes
both `--live` and `--budget-usd` on the command line (`EVAL_LIVE=1` and a budget
variable for the promptfoo comparisons).

`npm run check` catches static imports of deferred Home modules in `lint:deps`,
using the existing dependency graph. It follows imports and re-exports from the
Home entry and earlier-progress activity; dynamic and type-only edges end a path.
The source patterns and activity roots live in `scripts/deferred-modules.mjs`,
shared with the bundle check. Failures show the import path; the step reports its
elapsed time. `npm run check:bundle` remains the authority for emitted chunks
after a production build.

`npm run check:bundle` runs after `npm run build` and fails, in CI too, when the
compressed JavaScript, CSS, fonts or workers loaded from opening Home to a catalog
game's first frame outgrow their budgets. It measures Home, cold Play and the
Create shell separately and checks their module paths: the agent, debugger,
editors, WORDS analysis and SOUND previews load with their activities. Home
uses cached opening images; clicking Play loads and checks the catalog game.
Editor families load on first use. The agent loads when its panel opens or an
editor requests suggestions.
`app/e2e/lazy-authoring.spec.ts` walks the same path in a browser, on the
development server and on the production build. It checks which source modules
each requested script carries. Separately,
`app/e2e/perf-budgets.spec.ts` bounds cold-boot preparation work and checks
editor outcomes. Draft edits bound whole-game builds per key or stroke, and map
tests require warm opens to reuse prepared pictures. Elapsed boot, frame and
input samples are retained as `performance-*.json` trends. There is currently no
same-job main baseline, so those timings do not decide regressions or emit
regression warnings. The `@perf` tests run alone on one worker through
`npm --prefix app run e2e:perf`; the ordinary browser command leaves them out,
and CI gives them a separate Linux job. Change a work bound only on purpose and
give the reason in the commit.

### CI verification

Before pushing application, engine, dependency or unit-test changes, run `npm run check`
and the affected browser specs. Browser-test-only edits need the affected browser
runs, app typecheck, lint and formatting; unchanged unit suites retain their prior
green result. Documentation needs formatting and consistency
checks. CI-only follow-ups after a green integration gate need helper tests,
workflow validation and formatting; unchanged game suites keep their prior result.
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
| Static checks and unit tests | Full `npm run check` for code; formatting for docs and covered CI helpers (helper tests run in Prepare)                                                                                                          |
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
[CI browser checks](docs/testing.md#ci-browser-checks) for worker counts and
repeat-run commands.

### Editor setup

Both package roots use TypeScript 6.0. In VS Code, choose **TypeScript: Select
TypeScript Version → Use Workspace Version** so editor diagnostics match the
gate. The root project checks the engine, tests and Node scripts; the app
solution references separate DOM and worker projects, including the Playwright
scenarios and the Vite and Playwright configs. `evals/tsconfig.json` checks the
evaluation configs, providers, assertions, prompts and regression tests under
the same strict rules. `npm run check` runs every TypeScript project;
JavaScript tooling has editor project coverage and is checked by lint and
runtime checks.

### Local LOGIC language server

See [LOGIC editor setup](docs/editor-setup.md) for installation, project inputs,
capabilities and editor recipes.
The [LOGIC language reference](docs/logic-language.md) describes source syntax
and how to extend commands, diagnostics and completion.

## Where things live

| Directory                                                                 | Responsibility                                                                      |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `src/runtime/`                                                            | Interpreter, profiles, input, objects, sound timing and saves                       |
| `src/container/`, `src/logic/`, `src/picture/`, `src/view/`, `src/sound/` | AGI binary formats, compilers, readers and rendering                                |
| `src/agent/`                                                              | Authoring tools, prompts, command help and isolated playtests                       |
| `src/studio/`, `app/src/studio/`                                          | Workspace editors, loaded on first use in Create                                    |
| `app/src/`                                                                | The browser app: Vue shell, engine worker, storage and ZIPs                         |
| `games/`                                                                  | Original adventure briefs and the tutorial                                          |
| `scripts/`                                                                | Language server, media, deploy, sheet conversion, walkthrough and interpreter tools |
| `test/`, `app/test/`, `app/e2e/`                                          | Engine, adapter and browser verification                                            |
| `evals/`                                                                  | Stored bad cases, evaluation runners and benchmark results                          |
| `src/authoring/`                                                          | ProjectModel, documents, workspace, History codecs and project language bindings    |
| `src/creative/`                                                           | Image preparation and reference operations                                          |
| `src/template/`, `src/games/`                                             | Template parsing, original games and release identities                             |
| `src/vocabulary.ts`                                                       | Shared labels, explanations and action help                                         |
| `app/src/studio/workspace/`                                               | Parts list, editor docks, LOGIC, WORDS, SOUND and workspace controls                |

The engine in `src/` has no runtime dependencies and runs unchanged in the
browser, a Web Worker and Node; platform access is injected through adapters.

`src/authoring/projectModel.ts` holds `ProjectModel`, the authoritative document
set. Its compiled container is a derived playable image. The running Create
project's `ProjectSession` owns that model, edit History and autosave. Editors
borrow the session and submit proposals through one validation, worker admission
and persistence path. History records immutable commits with content-addressed
blobs; Undo and Redo submit changes through the same path. A validated edit that needs a new execution boundary remains saved in
the model and History while MAIN runs the previous image. `pendingRestart` names
the reason and action; `restartWithChanges()` validates the complete current
image before replacing the Engine, and `reenterRoom()` admits it at the same
strict idle boundary as explicit updates before running real room-entry semantics.
The workspace flush barrier drains editor submissions and awaits the session's
IndexedDB acknowledgement. Edits arriving during either await are included until
the queue and durable owner are both settled; continuous typing can extend that
barrier. A refused edit identifies its document and retains its draft. Retry has
the same success contract. Exit, project replacement and version naming await
this barrier for writable sessions. Stale sessions can reload or leave; removed
sessions can leave without writing. Download attempts the barrier and can offer the admitted project
with a limitations report after a failure. Discard and exit deliberately retires
pending editor work. Discard and exit and Back to game stay disabled while Retry is pending.
A named version contains the visible documents, including invalid source, while
the playable image remains the last admissible build. Restore, Undo and Redo keep
their busy guards.

Editor buffers stay in memory until accepted and saved, or explicitly discarded.
Keep the tab open until it says Saved. Unsaved edits may be lost if the tab closes
abruptly. A browser leave warning is registered while edits are unsaved or saving;
hiding the page attempts a flush. Download unsaved edits reads current text,
resource bytes and authoring metadata directly, including SOUND tempo, without
compiling, saving or asking the worker. Download game contains accepted content.

The journal carries accepted project captures whose storage acknowledgement could
be interrupted. Recovery validates lifetime and base, then rebuilds the accepted
image and History with an idempotent commit identity. The v1/v2 readers also retain
older captures. Journals behind a newer write retain their original bytes with
Download edits and Discard edits. Stale and removed sessions are
read-only; their existing buffers remain visible for Download unsaved edits.
Journal-producing callbacks stop before ownership is released. The IndexedDB
lifetime/deletion fence prevents old writers from recreating removed data; a
same-ID reimport starts a new lifetime.

A writing session publishes journals only after its exclusive Web Lock callback
has acquired ownership. Recovery requests that lock with `ifAvailable`, skips
live owners, and acknowledges only exact observed entries. Browsers without
`navigator.locks` open projects read-only with Download. Conditional IndexedDB
commits fence project lifetimes and generations.

Installed games store only their conversation. Each page journals its newest
unacknowledged chats in browser storage before the IndexedDB write, under a key it
owns through the same Web Lock, and removes the journal when the write commits.
Opening the conversation again merges journals whose pages have closed: a chat one
side changed takes that side, a longer continuation wins, and diverged chats are
both kept. Conversation saves stay separate from play progress and resource commits.

Draft saved confirms pending editor drafts are stored; Saved confirms project
document storage, independently of play progress. Checkpoint preparation checks stored documents and returns not ready
during saving or admission. Each acknowledgement requests a fresh checkpoint;
preparation never waits for a future boundary or player input. Publication and clearing use a short
per-project lock. Resume requires the exact executable revision, lifetime and
compatible profile. An older position stays intact; Play and Create offer Start
the latest version. Play publishes progress under the current tab's writer generation.
The newest tab takes control, and each physical progress or slot write checks that generation.
Create captures the Play moment before it executes and uses temporary progress and save slots.
From my game, Back and returning to Play adopt that moment on the current files.
A changed resource that prevents exact return offers Restart.
On upgrade from 1.1, supported legacy progress loads automatically into the
current physical storage identity. Autosaves, slots and maps use project lifetime
or installed-release identities; the current resume pointer is `resumeTarget`.
Legacy records and the old `lastGame` pointer remain separately readable, so
old-tab writes cannot replace current progress. Home binds progress from the
body and lifetime; History blobs load when opened.
A rejected History read keeps the original data available through raw Download.
Its advisory rejection cache is scoped to lifetime and generation and clears
when validation succeeds.

Restart and re-entry publish the running identity only after worker acknowledgement. Re-entry
preserves global state through `new.room`; room LOGIC controls subsequent actor
placement and side effects. Each action opens a rewind segment with the admitted
image, retaining the preceding run and its queued recording batches.

Inside `app/src/`, `main.ts` mounts `App.vue`, the shell's root component, and
each folder holds one responsibility:

| Folder           | Responsibility                                                                             |
| ---------------- | ------------------------------------------------------------------------------------------ |
| `engine/`        | The main thread's side of the engine: worker link, queries, lifecycle, `useEngine.ts`      |
| `worker/`        | The engine worker: its entry, the message protocol, dispatch, clock and host               |
| `play/`          | The Play screen: stage, keyboard and touch input, prompts and presentation                 |
| `render/`        | Frame composition: the EGA palette, the 8×8 font and the 320×200 compositor                |
| `three/`         | GPU presentation and CRT effects                                                           |
| `audio/`         | Sound output on the main thread                                                            |
| `inspector/`     | The AGI inspector: its dock, overlay, coordinate mapping and layer picking                 |
| `history/`       | The always-on recording, its storage and the transport bar under the stage                 |
| `walkthrough/`   | Walkthrough playback and the replay driver the browser tests use                           |
| `saves/`         | A player's progress: save slots, autosaves and their thumbnails                            |
| `project/`       | The stored project: bodies, identities, metadata and the transactions every write takes    |
| `archive/`       | ZIP formats: project archives, published games and `HISTORY.JSON`                          |
| `library/`       | The game library: folder, ZIP and disk imports, catalog, previews and profile choice       |
| `home/`          | The Home screen: the shelf, its cards and the create panel                                 |
| `shell/`         | Page chrome, modes, commands, keyboard focus, Create workspace, Settings, Help and routing |
| `settings/`      | AI provider, model and key settings                                                        |
| `authoring/`     | The agent's panels, the controller that runs AI turns, and recorded game tests             |
| `agent/`         | Provider sessions, conversation transport and worker bridge; the stack loads on AI use     |
| `references/`    | Reference art the player supplies for the agent to encode                                  |
| `world/`         | The world map, its room graph and plan, and the editor launchers                           |
| `studio/`        | Workspace editors, loaded on first use in Create                                           |
| `lessons/`       | Workspace lessons tied to catalog releases                                                 |
| `ui/`, `styles/` | Base controls, design tokens and global stylesheets                                        |
| `types/`         | Ambient declarations                                                                       |

## How it fits together

Three boundaries carry every feature. The Vue shell on the main thread owns the
page; the engine worker owns the interpreter and its clock; the engine in
`src/` is plain TypeScript with no platform access. The AI authoring stack
loads on demand: `authoringLoader.ts` imports it on the first AI action.
The Create top action attaches the debugger to MAIN when enabled breakpoints exist.
Runs without breakpoints keep the debugger lazy. Breakpoints and Disable breakpoints
are remembered per project. Its stop
holds project admission through steps; Continue releases queued edits at the
next safe boundary and rebinds the source maps and breakpoints. Isolated test
sessions remain helpers for offline tests.

```mermaid
flowchart LR
  subgraph shell["Main thread: Vue shell (app/src)"]
    link["engine/useWorkerLink.ts"]
    present["play/usePresentation.ts → three/AgiStage.ts"]
    commit["project/resourceCommit.ts"]
    authoring["authoring/useAuthoringController.ts"]
    loader["agent/authoringLoader.ts"]
  end
  subgraph lazy["Authoring stack, loaded on first use"]
    stack["agent/authoringStack.ts"]
  end
  subgraph worker["Engine worker (app/src/worker)"]
    dispatch["dispatch.ts"]
    cycle["cycle.ts"]
    presentation["presentation.ts"]
    hostRequests["hostRequests.ts"]
  end
  subgraph engine["src/: zero-dependency engine"]
    runtime["runtime/engine.ts"]
    formats["container, logic, picture, view, sound"]
  end
  link -->|WorkerInbound| dispatch
  presentation -->|frame| link
  hostRequests -->|hostRequest| link
  link -->|hostAnswer| dispatch
  commit -->|patch| dispatch
  authoring --> loader
  loader -.->|"import()"| stack
  link --> present
  dispatch --> runtime
  cycle --> runtime
  runtime --> formats
  style lazy stroke-dasharray: 5 5
```

**A keypress becomes a frame**

1. `App.vue` listens for `keydown` and hands it to `play/useGameKeys.ts`, which maps it to an AGI key code.
2. `play/useInputController.ts` posts `{ type: "key" }`, a `WorkerInbound` message (`worker/workerProtocol.ts`).
3. `worker/engine.worker.ts` passes it to `worker/dispatch.ts`, and `worker/input.ts` queues it.
4. `worker/cycle.ts` ticks at 60 Hz and calls `Engine.tick()` (`src/runtime/engine.ts`), which drains the queue through the host (`worker/host.ts`) into `src/runtime/inputQueue.ts` and runs logic 0.
5. `worker/presentation.ts` posts the screen as a `frame` message, transferring its buffers.
6. `engine/useWorkerLink.ts` receives it, and `play/usePresentation.ts` composites it (`render/composite.ts`) onto the GPU stage (`three/AgiStage.ts`).

**A conversation becomes an answer or edit**

1. `agent/AgentDrawer.vue` places one `AgentPanel.vue` in Play, Create or the blank stage. Closing it or changing modes retains its draft and read position.
2. `useAuthoringController.getConversationAgent` supplies the game’s shared `WorkspaceAgent`. Saved projects use their `ProjectSession`; installed editions use a detached conversation adapter.
3. `WorkspaceAgent.submit` captures request authority and identities before calling the provider. Play and prepared inspection requests use `ASK_TOOLS`; ordinary Create requests can read or propose changes with `WORKSPACE_AGENT_TOOLS`.
4. Native reads retain captured result payloads. Complete change sets go through `ProjectSession` admission and History; the conversation never writes resources through a second owner.
5. Conversation storage failures retain the answer and expose Retry save. `agentNavigation.ts` checks identities when a result opens its native editor; older results retain their own preview.

AI settings wait for conversation startup. The controller rechecks the current
owner and running task before accepting a change; a synchronous commit saves
settings before publishing the runtime configuration.

Game tests are project documents about a game. Saving, editing or deleting a test records History,
Undo and autosave without sending a worker command or changing game admission. Validate test
structure at save; rooms, command words and objects may be added later, and a run names missing
references. Tests never block game edits. Room deletion offers checked test cleanup; retained tests
fail when run. Agent test changes compare base and candidate by name, then apply only changed,
added or removed names over the current document. Later commits win for a shared changed name;
History and Undo retain the earlier version. Exports read the committed tests document; Agent test
runs apply the same merge to the Agent's proposed tests first.

**Room generation answers the interpreter**

1. When the project's room-generation setting is on, `new.room` calls the `prepareRoom` host hook (`Engine.newRoom`); `worker/host.ts` asks for a room only when the room has no logic yet. Create with AI turns the setting on by default. Other games start with it off, and every import does, whatever the file says. The creator can switch it in Home or Create game Details.
2. `worker/hostRequests.ts` posts a `hostRequest` and parks the interpreter; the worker keeps serving other messages.
3. `authoring/useAuthoringController.ts` loads the authoring stack and hands the request to `AgentSession` (`agent/agentSession.ts`), which forks the game state.
4. The provider conversation (`agent/llmClient.ts`) calls tools through `executeAgentToolAsync` (`src/agent/tools.ts`), which refuses any tool outside the session's allowlist.
5. Each tool validates what it writes: logic goes through the assembler (`src/logic/assembler.ts`), pictures and views through their compilers, and the `finish` tool runs the tests last, as Apply would leave them, against all prepared edits and pending proposals. A turn that hands over no documents keeps its answer without a handover check or test status. That check belongs to the Agent handover: creator approval, partial approval and test saves never rerun it, and proposal labels never become finish notes. The Agent may finish with red tests when its `testReasons` give every failing test a reason; its result and reply start with the test status, followed by each `test: reason` as written, which review shows again. The Agent never weakens a test on its own; a test change the creator asks for is proposed, `testReasons` say why each existing test changed, and review shows the test before and after. Existing test edits or deletions need explicit creator review even with Auto-approve on. Direct room and power-up turns refuse those edits and keep game edits available. Creator test and game writes remain free.
6. The gate: `turnBaseGuard` (`authoring/useAuthoringController.ts`) records the revision the turn builds on, and `requireSaved` (`project/projectTransaction.ts`) refuses the turn before it spends and again before its room lands if non-test game documents in the stored project moved on. Test saves and test Undo leave the turn current.
7. `prepareRoomPatch` (`src/agent/roomPatch.ts`) checks the room as a whole, the answer returns in `hostAnswer`, and the worker checks it again before `Engine.patchResources` resumes `new.room`.
8. For an owned project, the controller validates the complete candidate through `ProjectSession`. After the room answer resumes the worker, `mainProjectAdmission.ts` verifies the exact landed resource revision before recording one History commit and saving the background task chat. Detached compatibility services retain `writeOverSaved` and `confirmSaved`.

**A PICTURE edit becomes bytes**

1. `useStudioDocument.ts` opens the picture as annotated source (`src/studio/pictureDocument.ts`): items are comment blocks, so annotations leave the bytes unchanged.
2. A gesture on `StudioCanvas.vue` reaches `useStudioInput.ts` and then `useStudioDrag.ts`, `useStudioEditing.ts` or `useStudioTools.ts`.
3. `useStudioDraft.ts` applies it as an edit operation (`src/studio/editOperations.ts`), which rewrites the source; several selected items take a batch (`applyEdits`), checked and undone as one edit.
4. `compileEditDocument` (`src/studio/editValidation.ts`) compiles the source to bytes and decoded planes.
5. `checkStudioEdit` (`studioLocks.ts`) checks the decoded pixels against the lens's locks (`validateEdit` in `editValidation.ts`, with the lens locks from `lensRules.ts`). What an accepted edit changes in other items' output, such as a fill that pours differently around a moved outline, is reported as a side effect (`src/studio/sideEffects.ts`), not refused; AI proposals report theirs the same way.
6. A completed gesture emits its edited document to `studio/workspace/CreateWorkspace.vue` and saves a per-part draft through `projectPartDrafts.ts`. The editor previews the draft while MAIN keeps the last update. Update and restart submits all changed parts together through `project/projectSession.ts`, which validates the complete candidate, admits it at a safe boundary, records one History step and saves it conditionally.

**An image becomes project art**

`src/creative/imageOperations.ts` supplies the same pure proposals for editors
and tools: `traceImageChanges` attaches immutable originals and normalized
pixels, and `makeCelsChanges` appends prepared native VIEW cels. Submit the whole
proposal through `ProjectSession` to share autosave, Undo, Redo and History.
PICTURE tracing blends above art by default; its optional `behindArt` field and
opacity persist with the reference. The editor keeps its normal canvas layout.
Attachments use SHA-256 document keys and History's blob store. Private archive
version 1 writes each image blob once in `ATTACHMENTS/`, shared by the workspace
and History; public exports contain playable resources. Workspace and History
version 1 include image documents, game notes and chat checkpoints.
The image panel and generation controller load at their first use. Generate
submits the chosen prompt, model, quality and size directly. Agent and image
requests share a budget with actual reported spend and Stop; a completed request
that crosses the budget pauses the task with Continue and Discard. Hero preview changes presentation
pixels; interpreter state and recorded play retain the admitted game.
`src/creative/imageOperations.ts` detects alpha or corner-colour backgrounds,
boxes connected figures across sheet gaps and derives cel width from one height.
`src/creative/imageCelGeometry.ts` owns pixel snapping, bounded drawing,
linked edge resizing, unlinking, ordering and loop assignment. The sheet editor
asks before replacing edited boxes and renders thumbnails from prepared cels.
The marks stay local until Add cels stages the VIEW. Update and restart submits the proposal. Editing a mirror loop gives it independent cels while
preserving its displayed frames.

**A LOGIC edit becomes a saved project**

Library **Game actions → Create** opens the running workspace on a LOGIC.
`studio/workspace/LogicEditor.vue` retains Monaco models and their view state,
with code intelligence from the analysis worker. `projectPartDrafts.ts` saves only
the edited part after a short pause and journals pending writes for recovery. Each
stored edit records the part it was typed over, so an edit whose part the game
left alone stays ordinary, and a part both changed is combined or waits for the
creator's choice.
Invalid source remains a draft while the admitted game runs. Update and restart sends the changed parts together through `ProjectSession`
admission, adds one History step, and launches the open room. Its menu offers
Update and keep playing at a message or completed cycle boundary. Every editor shares the same update and history owner.

**Where authority lives.** Each of these is a check in code:

- `agent/AgentPanel.vue` renders the conversation in both Play and Create.
  `agent/workspaceAgent.ts` owns its chats, requests, results and recovery.
  Each request captures its mode, authority, profile, runtime and resource identity;
  Play inspects, while Create answers questions or proposes requested edits.
  Prepared inspection actions apply read-only authority to their own request.
  Installed editions use the same controller over detached documents with a
  conversation-only storage adapter. Opening an editable copy carries its chats.
- `WORKSPACE_AGENT_TOOLS` in `app/src/agent/workspaceAgentTools.ts` combines project changes, Notes and image tools for Create. Tool help comes from `VOCABULARY_ACTIONS` through `toolDescription`.
- `AUTHORING_TOOL_NAMES`, `ASK_TOOLS` and `SELECTION_TASK_TOOLS` in `src/agent/tools.ts` are allowlists for room authoring, inspection and offline selection checks: a tool outside the selected list is refused before dispatch. Create edit requests dispatch only `WORKSPACE_AGENT_TOOLS`.
- `prepareRoomPatch` accepts a room only if it is whole: it parses every payload under the game's profile, lets the vocabulary only grow, and stages the result on a copy.
- `editValidation.ts` checks Studio gestures by their decoded pixels. Workspace agent changes use `src/authoring/projectAgentCandidate.ts` to validate complete coordinated documents and native resources; `agentScope.ts` remains in detached Studio compatibility services.
- `src/agent/projectInspection.ts` reads a detached native image for agent inspection, with resource-local failures and no candidate or admission capability. Exact document reads carry draft identity; native reads retain resource evidence origins and add the selected profile and resource revision. Admitted metadata accompanies live bytes only when their resource identities match. Agent inspection withholds authored world intent, retains pending reviews on interruption, and saves conversations through the ordinary ownership and storage checks.
- `project/projectTransaction.ts` owns saved, installed and current: the base an edit was made from, what storage holds, and what the running game confirmed it installed. Every project write (an editor change, an AI turn, a room written mid-play, an autosave) is refused as stale unless storage still holds its base, and only an acknowledged install moves the booted game forward.
- `project/projectSession.ts` owns Create’s current documents, diagnostics, live admission, autosave and History. Workspace editors store per-part drafts. Update and restart submits their complete change set; approved agent changes submit through the same admission pipeline. Review selects a validated coordinated change set; Auto-approve records each valid proposal immediately. Chat checkpoints identify the change and its preceding History commit.
- `project/resourceCommit.ts` and `project/editableProject.ts` retain the compatibility and detached authoring services exercised by their unit tests.
- The logic assembler and the container writer are the validators of last resort.

Two words carry more than one meaning. `prepareRoom` is the engine's host hook,
`AgentSession.prepareRoom` is the turn that answers it, and `prepareRoomPatch`
is the check on that answer. The known-games catalog (`src/games/knownGames.ts`)
fingerprints releases, while the Home shelf (`app/src/library/gameCatalog.ts` and a
host's `catalog.json`) lists games to play.

**Project storage and archives.** Follow the
[release contract](AGENTS.md#release-contract) when extending formats or versions.
Stored bodies, the localStorage index and
private `PROJECT.JSON` archives retain released version 1. Agent fields keep
their original top-level layout and are optional for manually authored games.
Optional `workspace`, `projectHistory`, `chats` and `recoveryDraft` fields carry
source documents, edit History, task conversations and unfinished detached draft
state. Workspace and project History are version 1. Missing optional fields read
as their original absence; unknown versions refuse without rewriting data.
Chats contain transcripts and messages, with model handoffs summarized into a
continuing conversation. Public game exports contain playable resources.
Optional message fields retain captured request authority, task identity, spend
and typed results. Resource inspection results retain their exact source or native
payload under the selected profile; applied changes reconstruct their previews
from History. Navigation checks project and document identity before opening an
editor. Later resources are opened explicitly from earlier result previews.
Private backups preserve the stored playable files byte for byte; public Game
exports still synthesize an empty `OBJECT` when a game lacks one.

These are separate contracts; a version on one says nothing about another.
Every writer version and accepted reader set is a constant in the cited code:

| Contract                                                                                                                                           | Writer | Reads          | Migration trigger                                                                                                                                                                                                                                                           | Retained fixture                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Playback recording (`recording.version`, `src/agent/history.ts`)                                                                                   | 3      | 1–3            | Version 3 adds the parked window's pixel frame (`saved.window`), the `menu`/`joystick` causes and `pcDisplay` on boots and anchors                                                                                                                                          | `app/test/formats/project-v1.zip` (v1), `test/formats/history-v2-project-image.json` (v2)      |
| Host autosave image (`src/runtime/persistence.ts`)                                                                                                 | 2      | 1–2            | Version 2 admits the parked window's pixel frame (`saved.window`) in the continuation                                                                                                                                                                                       | `app/test/formats/history-1.2.2-paused-reenter.json` (released anchors inside the worker tape) |
| Engine replay state inside tapes, History checkpoints and recorded tests (`src/runtime/replayState.ts`)                                            | 2      | 1–2            | Written only while a state carries corrected 2.001 booter playback; every other state keeps the released form, so its fingerprint is unchanged. Omission means version 1; the recording restore boundary migrates released booter sound cursors from their resource's bytes | `test/formats/sound-1.2.4.json.gz`                                                             |
| Stored project body (`monotio.agi.stored-project`) and localStorage index (`monotio.agi.project-index`), `app/src/project/gameStorage.ts`          | 1      | 1              | None — extend at the same version with optional fields                                                                                                                                                                                                                      | `app/test/formats/project-v1.json`, `project-v1.zip`                                           |
| Private archive `PROJECT.JSON` (`monotio.agi.project`) and `HISTORY.JSON` (`monotio.agi.history`) wrappers                                         | 1      | 1              | None — the nested History recording carries its own version                                                                                                                                                                                                                 | `app/test/formats/project-v1.zip`                                                              |
| Workspace (`monotio.agi.project-workspace`), edit History (`monotio.agi.project-history`) and recovery draft (`monotio.agi.recovery-draft`) codecs | 1      | 1              | None                                                                                                                                                                                                                                                                        | `test/formats/project-workspace-v1.json`, `project-history-v1.json`, `recovery-draft-v1.json`  |
| Game tests `TESTS.JSON` (`monotio.agi.tests`)                                                                                                      | v2     | v1–v2          | v2 adds deterministic entropy: a v1 document reads with `rngVersion: 1` and keeps it on edit; new tests default to version 2                                                                                                                                                | `TESTS.JSON` in `app/test/formats/project-v1.zip` (v1)                                         |
| Walkthrough tape (`monotio.agi.walkthrough`)                                                                                                       | v2     | v1–v2          | v2 selects RNG version 2                                                                                                                                                                                                                                                    | `app/public/walkthroughs/*.json` (all v2; no v1 tape is retained)                              |
| IndexedDB `monotio-agi-projects` schema (`app/src/project/gameBodyStorage.ts`)                                                                     | 2      | upgrade from 1 | Schema 2 fences older application writers from the coordinated project/History transactions; a schema-1 database's records are preserved                                                                                                                                    | —                                                                                              |

Authentic save files retain their existing contract. The workspace codec stores
text and bytes exactly without compiling them; recompile documents against their
resource revision to establish that sources reproduce playable bytes, as
`app/src/project/localProject.ts` does at creation.

Readers keep the original stored replay state and fingerprints. History viewing and
rewind ([historyDrive.ts](app/src/worker/historyDrive.ts)) and retained earlier sessions
([resumePoint.ts](app/src/worker/resumePoint.ts)) share `fingerprintMatchesRecorded` in
[releasedHostImage.ts](app/src/worker/releasedHostImage.ts): it authenticates the stored
fingerprint before deriving a migrated expectation. An old booter-sound tape can differ
after its anchor because of the earlier sound-timing correction; see
[2.001 speaker row execution](docs/fidelity.md#2001-speaker-row-execution).

### Terminology

The glossary in `src/vocabulary.ts` gives each concept one term per register.
Plain words belong in visible copy, Help and lessons.
Technical words belong in engine explanations, LOGIC documentation and tool contracts.
Code names use the technical term in camelCase; `Studio` names the canvas editor implementation.

| Concept              | Plain                                        | Technical                    | Code                                      |
| -------------------- | -------------------------------------------- | ---------------------------- | ----------------------------------------- |
| LOGIC                | LOGIC                                        | LOGIC N                      | logic                                     |
| shared LOGIC         | SHARED LOGIC                                 | shared LOGIC                 | sharedLogic                               |
| room                 | Room                                         | room N                       | room                                      |
| PICTURE              | PICTURE                                      | PICTURE N                    | picture                                   |
| lens                 | Visual, Priority                             | visual plane, priority plane | lens                                      |
| picture item         | item                                         | item (annotated source)      | item, PictureItem                         |
| picture step         | step                                         | picture command              | step                                      |
| VIEW                 | VIEW                                         | VIEW N                       | view, ViewDocument                        |
| loop                 | loop                                         | loop N                       | loop                                      |
| cel                  | cel                                          | cel N                        | cel                                       |
| mirror loop          | mirror loop                                  | mirror bit                   | mirror                                    |
| transparent colour   | transparent colour                           | transparency index           | transparent                               |
| feet                 | feet                                         | baseline                     | feet, baseline                            |
| cel background       | Background                                   | background                   | background, CelBackground, RoomBackground |
| added to the picture | added to the picture                         | add.to.pic                   | addToPic                                  |
| SOUND                | SOUND                                        | SOUND N                      | sound                                     |
| music                | music                                        | music intent document        | music                                     |
| sound voice          | Voice, Drums                                 | channel, noise voice         | voice                                     |
| note                 | note                                         | frequency divisor            | note                                      |
| pitch                | pitch                                        | frequency divisor            | pitch                                     |
| volume               | volume                                       | attenuation                  | volume                                    |
| OBJECT               | OBJECT                                       | OBJECT file                  | objects                                   |
| inventory object     | object                                       | inventory object iN          | object, inventory                         |
| inventory            | inventory                                    | inventory, room 255          | inventory                                 |
| WORDS                | WORDS                                        | WORDS.TOK                    | words                                     |
| word meaning         | meaning                                      | word group N, synonym group  | wordGroup, group                          |
| screen object        | actor                                        | screen object oN             | ScreenObject, screenObject                |
| ego                  | hero                                         | ego, o0                      | ego                                       |
| story character      | character                                    | story character              | character                                 |
| priority             | Priority                                     | priority, band, set.pri.base | priority, priorityBand                    |
| control              | Walk: Wall, Gate, Trigger, Water             | control 0..3                 | control, walk                             |
| horizon              | horizon                                      | set.horizon                  | horizon                                   |
| base line            | base line                                    | baseline                     | baseY                                     |
| rendered frame       | frame                                        | frame                        | frame, FRAME_WIDTH                        |
| image sheet          | sheet                                        | sheet, cel region            | sheet, SheetCel, cutGrid                  |
| script buffer        | script buffer                                | script buffer, script.size   | script                                    |
| message              | message                                      | mN                           | message                                   |
| command              | command                                      | said()                       | command                                   |
| response             | response                                     | response                     | response                                  |
| flag                 | flag                                         | fN                           | flag                                      |
| variable             | variable                                     | vN                           | variable                                  |
| string               | string                                       | sN                           | string                                    |
| controller           | controller                                   | cN                           | controller                                |
| exit                 | Exit, door                                   | new.room transition          | exit, door                                |
| parts list           | parts                                        | resource, slot               | part, WorkspacePartGroup                  |
| PICTURE editor       | PICTURE editor                               | PICTURE editor               | PictureStudio, picture-studio             |
| VIEW editor          | VIEW editor                                  | VIEW editor                  | ViewStudio, view-                         |
| LOGIC editor         | LOGIC editor                                 | LOGIC editor                 | LogicEditor                               |
| SOUND editor         | SOUND editor                                 | SOUND editor                 | SoundPanel                                |
| WORDS editor         | WORDS editor                                 | WORDS editor                 | WordsEditor                               |
| OBJECT editor        | OBJECT editor                                | OBJECT editor                | TableEditor                               |
| Items panel          | Items                                        | Items panel                  | ItemList, itemGroups                      |
| Stand-in             | Stand-in                                     | probe cel                    | standIn                                   |
| Speckled brush       | Speckled                                     | splatter                     | stipple                                   |
| Onion skin           | Onion skin                                   | Onion skin                   | onion                                     |
| Trace                | Trace                                        | underlay                     | trace                                     |
| Reference image      | Reference image                              | reference image              | reference                                 |
| Focus                | Focus                                        | Focus                        | focus                                     |
| agent                | Agent                                        | agent                        | agent                                     |
| agent changes        | changes, Review, Apply, Reject               | proposal, candidate          | proposal, candidate                       |
| project history      | History, version, Name this version, Restore | commit                       | history, commit                           |
| engine checkpoint    | Earlier                                      | checkpoint                   | checkpoint                                |
| resource commit      | Saved                                        | commit                       | commit, resourceCommit                    |
| plan                 | plan                                         | plan                         | plan                                      |
| game tests           | game tests                                   | game tests                   | gameTests                                 |
| Test walk            | Test walk                                    | Test walk                    | walk                                      |
| Playtest room        | Playtest room                                | Playtest room                | playtest                                  |
| launch               | launch                                       | launch                       | launch                                    |

Game content and `FORMAT_LITERALS` are outside the glossary.

### Extending

See [extension recipes](docs/extending.md) for adding profiles and workspace agent
tools, [game briefs](games/README.md#adding-a-template) for templates, and
[stored eval cases](evals/README.md#offline-verification) for regression inputs.

| Task                                 | Files                                                                                                                                                                                                                                                                                                                                                | Test                                                                                                                    | Gate                                   |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| An agent tool                        | Its definition in the family's module (`src/agent/roomTools.ts`, `pictureTools.ts`, `authoringToolDefinitions.ts`, …), gathered into `AGENT_TOOLS` in `src/agent/tools.ts`; add it to `ASK_TOOLS` or `SELECTION_TASK_TOOLS` only if those sessions need it; Create tools belong in `WORKSPACE_AGENT_TOOLS` in `app/src/agent/workspaceAgentTools.ts` | `test/agent-tools.test.ts` or the family's test; a failure it must reject as a JSON case in `evals/fixtures/bad-cases/` | `npm run eval:replay`, `npm run check` |
| An interpreter quirk for one profile | A flag on the profile in `src/runtime/profile.ts`, its behavior in `src/runtime/`, and an entry in `docs/fidelity.md` with build, binary hash, addresses and conclusion                                                                                                                                                                              | A hand-computed engine test under `test/`; the code comment cites the entry, checked by `test/doc-citations.test.ts`    | `npm test`, `npm run check`            |
| A fan game the app recognises        | A `KNOWN_GAMES` entry in `src/games/knownGames.ts`: the SHA-256 of its `WORDS.TOK` and `OBJECT`, its era and profile                                                                                                                                                                                                                                 | `app/test/known-games.test.ts`; `npm run fixtures:audit` on your copy in `games/`, where fixture tests skip without it  | `npm run check`                        |
| A PICTURE editor tool                | `StudioTool` and `TOOL_SHORTCUTS` in `app/src/studio/studioTools.ts`, a rail entry in `StudioToolRail.vue`, its name, status-bar hint and cheat-sheet line in `studioHelp.ts`, handling in `useStudioTools.ts`                                                                                                                                       | `app/test/studio-tools.test.ts`; `app/e2e/studio-tools.spec.ts` for the visible path                                    | `npm run check`, the spec              |

TypeScript holds the editor recipe together: a tool without a shortcut or help
text does not compile, the rail reads its shortcut from `TOOL_SHORTCUTS`, and
`studio-tools.test.ts` fails when two tools share a letter. A new edit
operation goes in `src/studio/editOperations.ts` with a test in
`test/studio-edit-operations.test.ts`; the editor validators check it like any
other edit.

## Design system

The app styles itself from `app/src/styles/tokens.css`: colours, font sizes,
spacing and radii are tokens, and the base controls (buttons, dialogs, chips,
icon buttons) live in `app/src/ui/`. `npm run lint:tokens` fails on raw colours,
font sizes and radii outside the tokens file, so new chrome should reach for a
token or a `ui/` component first.
`app/ui-gallery.html` and `app/studio-harness.html?probe=1`
are dev/test pages. Run `npm run dev`, then open their corresponding URLs.

### UI fonts

UI text uses the self-hosted variable Geist 1.7.2 subset named AGI Geist;
code, coordinates and keyboard chips use Geist Mono 1.7.2. Both cover Latin
text and the UI's punctuation, arrows and keyboard symbols. AGI Geist includes
static outlines for missing symbols from Inter 4.1, Noto Sans Math and Noto Sans
Symbols 2. Mono uses AGI Geist for missing symbols. All these font sources and
derivatives use SIL OFL 1.1; [NOTICE](app/public/fonts/NOTICE.txt) and the complete
licences under `app/public/licenses/` ship with them. The game's GPU text uses
the project's separate 8×8 bitmap font.

The two WOFF2 files in `app/public/fonts/` are 29,228 and 22,404 bytes. Both are
used on Home, so `app/index.html` preloads them with `crossorigin`; CSS uses
`font-display: swap`. The tokens provide Arial/Liberation Sans and Courier
New/Liberation Mono fallbacks with `size-adjust` and vertical metric overrides.
The adjustments match average advances of ASCII letters and digits at weight
400 and Geist's 1005/-295/0 ascent/descent/gap per 1000 units. This reduces
loading shifts; individual strings and other weights can still differ before
the fonts load. Loaded Latin text uses the same metrics across platforms;
glyphs outside the subset may use installed fonts. Monaco reads `--font-mono`
when each editor is created and remeasures after fonts finish loading.

The bundle check counts both fonts separately with a 55 kB compressed budget;
WOFF2 is already compressed. Font changes also need `e2e/ui-font.spec.ts`, the
Studio layout specs and `npm --prefix app run e2e:perf`. The font spec checks
Chromium's actual glyph sources, including symbols and Monaco, and verifies
that the page requests two WOFF2 files.

To reproduce the subsets, install `fonttools[woff]==4.66.1` in a Python virtual
environment. Supply these upstream TTFs in one source directory:

| Files                                    | Upstream source                                                                                                                                                |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Geist[wght].ttf`, `GeistMono[wght].ttf` | [Geist 1.7.2 release](https://github.com/vercel/geist-font/releases/tag/v1.7.2)                                                                                |
| `InterVariable.ttf`                      | [Inter 4.1 release](https://github.com/rsms/inter/releases/tag/v4.1)                                                                                           |
| `NotoSansMath-Regular.ttf`               | [Google Fonts math source](https://github.com/google/fonts/blob/dbd1ab6e65dc59bcda3ca8de9fd372f58f98e0af/ofl/notosansmath/NotoSansMath-Regular.ttf)            |
| `NotoSansSymbols2-Regular.ttf`           | [Google Fonts symbols source](https://github.com/google/fonts/blob/7b6724ac7ececc713e9ba93af309f7520c9a80a3/ofl/notosanssymbols2/NotoSansSymbols2-Regular.ttf) |

Run `python scripts/subset-ui-fonts.py <source-directory> <output-directory>`.
The script verifies source SHA-256 identities, retains the 100–900 weight axes
and licence metadata, adds missing symbol outlines at their default weight,
and preserves timestamps for repeatable bytes. Review the generated files
before replacing the bundled ones; update their content-hashed URLs in the
tokens and preload links together. Keep the upstream OFL notices with them.

## Interpreter behavior

The engine implements Peter Kelly's
[AGI behavioral specification](https://peterkelly.github.io/agi-re/spec/).
Before implementing an opcode, read the common contract and the variants for the
selected interpreter profile.

When a game depends on behavior the specification leaves open, or builds
disagree, the original interpreter is the reference.
[Interpreter compatibility](docs/fidelity.md) collects what is known and how it
was established; its [coverage table](docs/fidelity.md#coverage) summarizes each
aspect's evidence per platform, and its appendices describe the tooling for inventorying, decoding,
disassembling and probing an interpreter you supply locally. Record a new
finding there with its build, binary hash, addresses and conclusion, label facts
and inferences, and cite the entry's heading from code comments; the offsets
stay in the entry. Keep decoded binaries and disassembly with your local
fixtures, outside the repository.

## Tests

A behavior change comes with the cheapest test that proves it: exact bytes,
pixels or structure first. Watch a new test fail once before making it pass.
Documentation-only changes need consistency and formatting checks.

- Engine regressions use small, original resources with hand-computed
  expectations.
- Worker behavior gets a unit test under `app/test/` that drives the worker
  modules with fake ports and a real `Engine`; a Playwright spec covers only the
  user-visible behavior. Tests that mirror the implementation or duplicate
  another assertion are not kept.
- Compatibility suites also run against game files you supply in
  `games/<folder>/`. Those folders are ignored by git and excluded from
  production builds, and missing inputs produce explicit test skips.
- Waits for a condition and child processes use the hang deadlines in
  `test/deadlines.ts`, named by kind of work. They leave room for a loaded
  machine running the full gate, so only a hang fails. A watchdog that bounds
  the code under test runs it with `runWatched` from `test/watchdog.ts`, which
  starts its own limit once the child's imports have loaded.

[Testing](docs/testing.md) covers game fixtures, walkthrough proofs, browser
replay, reference comparisons and recorded game tests.
[Adding a walkthrough test](docs/testing.md#adding-a-walkthrough-test) explains
how to contribute a reproducible route with milestone assertions.

## Reporting bugs

Open an [issue](https://github.com/monotio/agi/issues) with the expected
behavior, what happened, and the smallest steps that reproduce it. Include the
application version or commit and your browser; for compatibility bugs, include
the game edition and interpreter profile. Prefer an original minimal resource
or input sequence that another contributor can run without commercial game
files.

## Pull requests

Start with one paragraph explaining the problem, who it affects and what
changes. Link the issue if there is one. Mention compatibility or migration
steps where relevant. For interpreter changes, name the affected profile.

Give reviewers a short way to verify the result. For a bug fix, describe the
failure and the check that now catches it. Include screenshots for visual
changes, link detailed results and flag meaningful gaps. The Checks tab
already shows job status.

Raise open design questions in an issue, a draft pull request or a review
thread. Settle them with the maintainer before recommending a merge. Summarize
the outcome and its rationale wherever future contributors need it, such as
the regression test, public docs or a linked discussion. Keep private planning
and internal review logs out of the description.

Update public docs when behavior changes. Credit external specifications,
assets and contributors. Contribute only code and assets you have the right
to distribute under the project's license. Commercial game data belongs in
local fixtures.

For release and hotfix pull requests, follow the [release notes guide](docs/hosting.md#release-notes).

### External PR audit and fold-in (maintainers)

1. **Provenance and release contract:** verify there are no commercial game
   assets, copied interpreter code, or personal paths, and confirm any stored
   or archive format changes follow the [release contract](AGENTS.md#release-contract).
2. **Cross-vendor review:** run an independent `--read-only` review (see
   [Parallel agent lanes](docs/agent-lanes.md#run-and-wait)) against the full PR
   diff and check failure paths before running fork workflows.
3. **Merge forward without rewriting history:** if the target branch moved on
   and the contributor kept **Allow edits by maintainers** enabled, merge the
   target branch forward into the PR branch rather than force-pushing, keeping
   the contributor's commits intact.
4. **Approve CI:** approve the fork's GitHub Actions workflow runs once the diff
   is audited and wait for all required checks to pass.
5. **Squash-merge and credit:** squash-merge with the contributor's authorship
   preserved and credit the contributor in `CHANGELOG.md`.
