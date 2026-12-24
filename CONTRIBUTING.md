# Contributing

Thanks for helping. Contributions are welcome across the project: interpreter
fidelity, the authoring tools, the browser app, original adventures and the
documentation.

[AGENTS.md](AGENTS.md) holds the working agreements for everyone who changes
the code, people and coding agents alike: code conventions, architecture
boundaries, the verification method and the provenance rules. Read it before
your first change.

[Architecture](docs/architecture.md) maps the code and explains how it fits together,
[Testing](docs/testing.md) covers game fixtures, browser suites and CI, and
[Hosting](docs/hosting.md) covers deployment and releases.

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
| `npm run test:changed -- <base>`                                                           | Only the unit tests that the changes since a commit can reach              |
| `npm run test:docs`                                                                        | Links, citations and terms in the documentation; part of the unit tests    |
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
| `npm run turn -- <command>`                                                                | Run a heavy command when the computer has room; see docs/agent-lanes.md    |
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

`npm run check` takes a few minutes. Playwright runs Vite in `test` mode with a
deterministic stub provider, so browser tests run offline. Unit tests never
touch the network either: every `node --test` script preloads
`test/no-network.ts`, which fails any request to a non-loopback host with an
error naming the destination, so a test that forgets to mock its provider
fails instead of calling a real API. Pass `--import ./test/no-network.ts` when running one
file by hand. Live
model evaluations are described in [evals](evals/README.md). A paid run takes
both `--live` and `--budget-usd` on the command line (`EVAL_LIVE=1` and a budget
variable for the promptfoo comparisons).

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

## Tests

A behavior change comes with the cheapest test that proves it: exact bytes,
pixels or structure first. Watch a new test fail once before making it pass.
Documentation-only changes need `npm run format:check` and `npm run test:docs`.

- Engine regressions use small, original resources with hand-computed
  expectations, never a snapshot that is trusted because it was recorded.
- Worker behavior gets a unit test, `app/test/worker-*.test.ts`, that drives the worker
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
behavior, what happened, and the smallest steps that reproduce it. Include your
browser and device, and the commit if you run your own copy; for compatibility
bugs, include the game edition and interpreter profile. Prefer an original minimal resource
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
