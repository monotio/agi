# Parallel agent lanes

Use parallel lanes when independent tasks have clear file ownership and can be
reviewed separately. Each lane works in its own worktree on its own branch from a
brief and runs only the tests for what it touches. The orchestrator runs the full
gate once per head, in the main checkout, so lanes never compete for the machine.
Tasks that depend on the same files usually belong in one lane or in sequence.

## Model roster

Any agent vendor or model may take a lane. `run-lane.sh` starts only the presets below. Record what a
model did in this repository here; a benchmark is a lead, not evidence.

| Model (how it runs)                                                               | Use it for                                                                                          | Watch for                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Claude Opus 5.6 (`opus-*`, or a native subagent)                                  | Building of every kind, most of all UI and design; plans                                            | Builds the path that the brief describes and tests from a state that is already right. Name the second ways in the brief: a refused read, a late answer, another tab, a reload                                     |
| GPT-6.3 Astra (`astra-high`, `astra-xhigh`, `astra-max`, Codex)                   | Complex building: engine, worker, storage, the harness. Plans. Whole-change reviews (`--read-only`) | Suggests more machinery than a fault needs. Check whole journeys on screen; its read-only runs cannot open a browser                                                                                               |
| Gemini 4 Neon (`neon-low`, `neon-medium`, `neon-high`, `neon-xhigh`, agy)         | Building across engine, worker, UI and tests. Whole-change reviews (`neon-xhigh`)                   | Proves its findings with unit tests, but later rounds find ever rarer orders of events: hold each against [Done](../AGENTS.md#done)                                                                                |
| Gemini Helium (`helium-low`, `helium-medium`, `helium-high`, `helium-xhigh`, agy) | Clear, well-specified builds, small edits, docs and mechanical passes                               | Shares Neon's allowance. Does not review. New here: read its diff line by line                                                                                                                                     |
| Gemini 4 Carbon (`carbon-low`, `carbon-medium`, `carbon-high`, agy)               | Architecture, plans and read-only studies                                                           | Shares Neon's allowance                                                                                                                                                                                            |
| Claude Fable 5.2 (`fable-*`)                                                      | Hard reasoning and deep design, when the owner asks                                                 | Uses the Claude allowance fastest                                                                                                                                                                                  |
| GPT-6.2 Sol (`sol-low`, `sol-medium`, `sol-high`, `sol-xhigh`, `sol-max`, Codex)  | Nothing by default: Helium does the same work                                                       | Shares Astra's allowance                                                                                                                                                                                           |
| Devin SWE-2.1 (`swe21-high`, `swe21-xhigh`, `swe21-max`)                          | Bounded tasks and mechanical updates                                                                | Only `swe-2-1-*` presets (never Ultrafast `-lightning`, which bills API spend). `run-lane.sh` can return while `devin acp` keeps running, so use `npm run lane:stop` or check `pgrep -fl devin` before relaunching |
| Kimi K3.1 Pro (`kimi-high`, `kimi-max`, omp)                                      | Bounded implementation with a clear acceptance test                                                 | Read its diff line by line; brief it to run every spec that mounts the touched component                                                                                                                           |

`opus-*` and `fable-*` run on the Claude login rather than API spend. `agy-opus-*` and `agy-sonnet-high`
run the 5.5 models on agy's own allowance, for copy and small edits. An agy lane prints only when it
ends, so an empty log is not a hang.

### Routing

| Work                                                      | Models                                            | Effort         |
| --------------------------------------------------------- | ------------------------------------------------- | -------------- |
| Storage, save and sync, worker, engine, Undo, the harness | Astra, Opus, Neon                                 | high or xhigh  |
| UI and design                                             | Opus, Neon                                        | medium or high |
| A clear fix, test or deletion                             | Helium, then Neon                                 | high or xhigh  |
| Copy, docs, mechanical passes                             | Helium                                            | low or medium  |
| Plans and architecture                                    | Opus or Astra writes; two others read             | high           |
| Review of a whole change                                  | Two of Astra, Neon and Opus that did not build it | xhigh          |

Balance the work over the vendors. Of the models that a row names, take the one with the most allowance left
for the time until its reset (`npm run lane:quota`), so that no week ends unused and none runs out before a
review. Tasks that run side by side go to different vendors where their files allow it.

### Escalation ladder

When a lane fails review or the gate, consider giving the fix to a stronger model of another vendor: from
Helium, Devin or Kimi to Neon, Astra or Opus at high. The fix
lane's report names the root cause (for example, only new tests were run) so the
brief or the checks change too; a stronger model is never the diagnosis. Lane failures and automated
review threads both count toward the [third round](../AGENTS.md#done) that goes to the owner: reviews
that check code against its brief rarely question the design itself, and automated review loops can
compound complexity fast. Keep briefs anchored to a concrete user failure rather than a theoretical
permutation matrix.

### Agent CLI facts

- `agy -p` with `--dangerously-skip-permissions` runs unattended and has no print
  timeout by default. `--output-format json` returns a `conversation_id`; resume a
  lane with `--conversation <id>`. Never use `--mode auto` or `--mode accept-edits`
  unattended, because both pause for confirmation. `--sandbox` denies file reads in
  print mode.
- Resume a Devin lane that stopped after planning with `devin -c -p`.

### Review rule

Models of different vendors miss different faults. So the vendor that built a change never reviews it alone,
and a whole change goes to two others: Astra (`astra-xhigh`) and Neon (`neon-xhigh`) for one that Opus built.
When an allowance is out, a different model of the same vendor reviews, and the review says so. Narrow checks
need one reader and less effort.

### Small clean-ups between larger work

One small model, `helium-high`, can keep the repository tidy while others build. Each pass names one kind
of thing to look for, such as copies of a test helper or sentences in a guide that are no longer true, makes one
small change and reports what it saw and left alone. That list gives the next pass its subject. The behavior stays
the same, and saving, Undo, stored formats, interpreter behavior and texts in the app are only reported. The
integrator reads every change before it is merged. When two passes in a row find nothing worth merging, stop.

## Prepare

Read [the working agreements](../AGENTS.md). Choose a shared base commit and
assign explicit files to each lane, including its tests. Agree ownership before
starting. A contributor who needs another lane's file must ask the orchestrator
to coordinate ownership first. Use a fresh agent for unrelated work.

Keep private briefs, reports and screenshots in `.local/agent-lanes/`, which is
covered by the repository's `.local/` gitignore rule. Keep personal paths,
private planning material and investigation dates out of tracked files, commit
messages, issues and pull requests. Public reports use portable paths and
publish only the evidence needed to review the change.

From the repository root:

```sh
mkdir -p .local/agent-lanes/briefs
npm run lane:new -- parser-fix
# Or choose the base explicitly:
npm run lane:new -- editor-fix <base-ref>
```

`lane:new` runs `scripts/agent-lanes/new-lane.sh <name> [base]`. It creates branch
`lane/<name>`, links your local game fixtures (the entries git ignores in `games/`)
into the lane, then copies a validated matching primary `node_modules` (copy-on-write
where supported) or runs one `npm ci --prefer-offline`. It prints the absolute
worktree path after the dependencies are ready. The default base is the current
branch; with a detached HEAD, supply a base explicitly. If installation fails, the
worktree and branch remain available for inspection and completing the installs.
Existing branches and directories produce an error.

Worktrees live under `${AGI_LANES_DIR:-$HOME/repos/agi-wt}`. Relative lane
directories are resolved from the repository root where the script is invoked.
Names start with a letter or digit and contain letters, digits, underscores or
hyphens.

For hosts that group checkouts by repository, set `AGI_LANE_REPO_DIR=agi`
for both creation and launch. The path becomes `<lanes-dir>/<name>/agi`.
An explicit checkout path still points directly to the repository.

## Write the brief

Write one brief per lane under `.local/` (the runner refuses any other location).
Explain the problem, who the change serves, its origin, and the expected cost and
benefit before asking for a scope decision or mockup. List the owned files and
concrete acceptance checks. Start with "Read docs/agent-lanes.md, section
Standard brief, then ...", followed by the task. Choose the model from the roster
above.

Copy this template into the private briefs folder:

```markdown
# Lane <name>

Read docs/agent-lanes.md, section "Standard brief", and the files it names, then:

Problem and audience: <what happens today, who needs the change and why>
Origin: <issue, reproducible observation or approved request>
Outcome: <observable result and its benefit>
Cost and constraints: <implementation tradeoffs and authorized paid-run limits>

Checkout: <absolute worktree path>
Base: <commit or branch>
Branch: lane/<name>
Owned files: <explicit files, including tests and documentation>
Dependencies: <other lane outputs needed, with agreed ordering>

Acceptance:

- <behavior or artifact to verify>
- <failure paths and boundary cases>

Verification:

- <affected tests; observe new tests fail first>
- typecheck, lint and format, each through `npm run turn --`
- <build and bundle checks if imports move>
- <browser checks and screenshot sizes for UI changes>
- Commit on lane/<name>; do not push.

Report: .local/agent-lanes/reports/<name>.md
```

## Standard brief

Every brief points here. A lane:

1. Reads [AGENTS.md](../AGENTS.md) in full and follows it as doctrine.
2. Checks the brief's base with `git rev-parse HEAD` before any work and stops on a
   mismatch.
3. Writes the cheapest meaningful test first and watches it fail before the fix.
4. Commits locally with plain messages and never pushes.
5. Writes its report to the path in the brief, opening as
   [Working together](../AGENTS.md#working-together) specifies. Then file changes,
   fail-first evidence, deleted tests and replacements, screenshots inspected,
   failures and uncertainties.
6. Backs every claim in the report with a tool result from its own session, and
   reports unverified work as unverified.
7. Runs heavy commands with `npm run turn -- <command>`, as [Share the computer](#share-the-computer)
   describes.
8. Starts no other lane or agent unless the brief says so; reviews and extra lanes
   are the orchestrator's choice, because they spend the owner's quota.

Steps 3 and 4 apply to implementation lanes.

## Every lane

- Every wait loop has a deadline.
- Pass `--test-timeout=60000` on lane `node --test` invocations so an unclosed
  timer or unresolved promise fails fast instead of hanging the lane.
- Assign a distinct `AGI_E2E_PORT` per lane (`5231`, `5232`, …) when running
  Playwright in parallel so lanes never collide on the default port `5199`.
- In Codex `--read-only` review lanes, run probes through `node --test` or plain
  script files and heredocs rather than piping `python3 -c '...' | node --input-type=...`,
  which can trigger server-side safety filter false positives.
- In zsh, an unquoted `$var` does not word-split. Pass multiple arguments with an
  array, such as `specs=(a b)` followed by `command "${specs[@]}"`.
- The headed `split-wipe.spec.ts` run needs the full Chromium build. Install it
  with `npm --prefix app exec -- playwright install chromium`, including after a
  Playwright bump. Update `scripts/ci/playwright-image.txt` with the bump too, as
  [browser CI](testing.md#ci-browser-checks) describes.
- A lane stops its own background processes and servers before it finishes, by
  PID, never by name.
- Each lane writes in its own worktree. `run-lane.sh` refuses to relaunch a lane
  while its previous run is still alive, because a detached agent can outlive its
  runner.
- Run browsers headless by default; a headed browser or native GPU capture is
  allowed where docs/testing.md needs it (Linux WebKit canvas captures). A headed
  browser on a shared workstation takes keyboard focus, so ask first or use a
  container.

## Share the computer

All checkouts on a computer share one queue. Run every type check, whole lint or format run,
build, browser run and unit run of more than ten files through it, one command per turn:

```sh
npm run turn -- npm run typecheck:app
npm run turn -- npm run test:changed -- <base>   # the unit tests your changes can reach
npm run turn                                     # who runs and who waits
```

- Who comes first goes first, and the queue decides the number of workers, so leave out
  `--workers`. One core is kept for static checks. The orchestrator's release work (`--release`)
  and `npm run gate` start at once. The performance suite (or `--alone`) runs by itself, and says
  at its end when others may have joined it.
- A command that outlasts its kind's usual time, or your `--minutes=30`, runs on, but others stop
  waiting for it and see it named. End a browser session before you stop to think.
- `typecheck`, `typecheck:app`, `lint` and `lint:dead` recheck what an edit can reach; the gate
  rechecks everything. Format only your files: `format:check` first reads the whole repository.

## Run and wait

Use these scripts for every lane rather than a runner of your own; they hold the
lane contract that the logs, PID files and checks rely on. There is no free-form
command: a new preset is a reviewed edit to `run-lane.sh`.

```sh
npm run lane:run -- [--wait] [--rerun] [--read-only | --restricted] <name> <preset> <brief.md> [worktree]
npm run lane:run -- parser-fix neon-high .local/agent-lanes/briefs/parser-fix.md
# Sandboxed read-only review that saves its reply to reports/<name>.md:
npm run lane:run -- --wait --read-only pr-review astra-high .local/agent-lanes/briefs/pr-review.md .
# Resume a stopped lane in the same session:
npm run lane:reply -- --wait parser-fix "Address review finding 1 and rerun tests."
# Stop a running lane's whole process tree:
npm run lane:stop -- parser-fix
npm run lane:status
# How much of each provider's allowance is used, without a model call:
npm run lane:quota
```

Read `npm run lane:quota` before starting a lane, and about once an hour while lanes run. A Codex
lane that starts on a used-up week spends paid credits, so ask the owner first.

Presets: `sol-*` and `astra-*` run `codex exec -m gpt-6.2-sol|gpt-6.3-astra` with
`service_tier="default"`, `project_doc_max_bytes=65536`, and `--json`; `--read-only` restricts
Codex lanes to `--sandbox read-only` and writes the final reply to `reports/<name>.md`.
`carbon-*`, `neon-*`, `helium-*`, and `agy-*` run `agy -p --output-format json`; `opus-*` and
`fable-*` run `claude --print --output-format json` with `ANTHROPIC_API_KEY` unset; `swe21-*` runs
`devin -p --model swe-2-1-*`; `kimi-*` runs `omp -p --mode json`. Each receives the prompt
"Read and follow the brief at <absolute path> exactly." Configure paid usage limits in your chosen
tool before launching it.

Use `--restricted` for unattended Sol or Astra implementation. It runs with
`--sandbox workspace-write`, disables approval prompts and preserves that mode
on replies. Host restrictions still apply. The lane continues independent work
and lists blocked steps in its final reply, saved to `reports/<name>.md`.
The integrator reviews the diff, runs any blocked browser checks and commits
the changes in the lane if Git was read-only. Use `--read-only` for reviews.

The default implementation presets run without sandboxing. Only the person
who owns the machine can approve running those presets.

The worktree defaults to `<lanes-dir>/<name>` and must be on branch `lane/<name>`.
An explicit worktree (relative paths resolve from the invoking directory) may be
any directory on any branch. The runner drops `node_modules/.bin` from `PATH` so a
package cannot shadow the operator's installed agent CLI.

Logs and PID files go to `.local/agent-lanes/{reports,pids}` of the primary
checkout (`AGI_LANE_NOTES_DIR` overrides the root). For each lane `<name>`:

- `reports/<name>.log` holds standard output and error and a final `exit N` line;
- `pids/<name>.pid` is the wrapper that waits for the command; `.identity` records
  its start time and executable so a reused PID is not mistaken for the lane;
  `.exit` records the status; `.worktree` records the checkout.

Without `--wait` the command continues in the background under `nohup`. An
existing log is refused; after inspecting a stopped run, `--rerun` archives its
files with a UTC timestamp and starts again. A live lane is never archived.
`lane:status` shows each lane's PID, state (running, exited N, stale), last log
line and, for running lanes, the deepest active child process with its elapsed
time (or `idle`). Wait by the recorded PID, never by a `pgrep` command pattern; the exit file
and line record command completion, and the report and verification evidence
determine whether the task succeeded.

## Lane rules

- Work in your assigned worktree and branch. Commit there; never push. Coordinate
  any scope changes with the orchestrator. Preserve other contributors' work;
  never use `git stash`, `git reset`, path checkout or path restore in a shared
  tree. Commit coherent changes with plain messages explaining what and why.
- An implementation lane writes the cheapest meaningful regression test and
  observes it fail before implementing the behavior. Prefer exact structure,
  bytes or pixels, then content. In browser tests, assert visibility before reading text. Name the
  replacement test or behavior whenever deleting or rewriting a test, and
  explain why the old assertion was dropped.
- Keep timeouts, retries and skips unchanged in a lane. The orchestrator may
  revise a recurring aggregate timeout after reproducing it on unchanged code
  and measuring successful complete runs. Budget about three times the worst
  measured run; keep per-action waits and assertions intact. Avoid sleeps in
  browser tests; wait for observable conditions. Read each failure, fix its cause with fail-first
  evidence, or report the failing test and first failing line. A failure on
  unchanged code is a finding.
- Run selective gates only: the affected unit and browser tests, and typecheck,
  lint and format for the touched files. When imports move, also run
  `npm --prefix app run build` and `npm run check:bundle`. Follow the repository's
  additional gates for rendering, transport, save, sync and recovery changes.
  For browser changes, also run the affected specs in Linux WebKit through the
  container in docs/testing.md. Leave `npm run check` and the full browser suite to
  the orchestrator:
  parallel full runs on one machine compete for it, and the load they create makes
  every lane's timing evidence unreliable.
  Search existing tests for changed selectors and copy before committing.
- Never push: CI runs cost money and only the integration head goes to CI. Report
  only results you observed. Local success and a stub provider prove their
  declared contracts; model quality and player experience need their own evidence.
- For visual changes, capture and inspect real app screenshots at desktop
  sizes (1063×815 and 1440×900) and phone size (390×844), including WebKit phone
  coverage. Inspect them before claiming the result. Tests write screenshots
  through `test.info().outputPath(...)`; copy report evidence separately into
  the private folder. Use before and after pairs when comparing a change.
- A review or read-only lane may write its own assigned report file under
  `.local/`, and nothing else.
- Open the report as [Working together](../AGENTS.md#working-together) specifies,
  followed by file changes, fail-first evidence, test replacements, screenshot
  evidence, failures and uncertainties. Keep private reports out of git.

### Adversarial storage and state-machine probe checklist

When reviewing or testing storage, persistence, lock handoff, worker lifecycle
or state-machine changes, probe these failure modes explicitly:

- **Two-tab lock contention:** open a second writer on the same storage and
  verify stale-tab fencing, read-only fallback and ownership handoff.
- **Quota failure mid-handoff:** reject an IndexedDB or browser-storage write
  mid-commit and verify drafts, journals and recovery state stay intact.
- **Crash between dual writes:** interrupt between journal write and durable
  commit (or between metadata and body writes) and verify recovery replays
  idempotently without data loss or duplicate commits.
- **`dispose()` inside callbacks:** tear down the controller, session or lock
  owner synchronously from inside a listener, timer or async continuation and
  verify no post-dispose writes or dangling callbacks fire.
- **Previous-release compatibility replay:** inspect or replay the previous
  release tag's format/schema (for example `git show v1.2.x:<path>`) to verify
  released saves, archives and browser data still load cleanly.

## Orchestrate

The orchestrator chooses task boundaries, assigns ownership, tracks dependencies
and keeps briefs consistent. It does small jobs itself and gives large or
independent ones to the lanes, as
[Working together](../AGENTS.md#working-together) describes. For deep or
cross-cutting changes, the independent plan review happens before any lane
starts: a design problem costs far less to fix in a plan than in a pushed
branch. It reads each report and the actual diff, examines
test assertions and gate evidence, and resolves conflicts and cross-lane effects.
A green report requires review before integration. [Done](../AGENTS.md#done) says which review
findings block a release and where a declined one is written down.

Merge a lane's reviewed local branch into the shared
integration branch, in the main checkout, resolve conflicts, and run the affected checks and
[the gate](testing.md#the-gate) (`npm run gate`) against the
combined result; this is the only place it runs locally, once per head. The
[queue](#share-the-computer) limits what runs at once; start fewer lanes when `npm run turn` shows
long waits. Spend the gate once per combined head, as
[Done](../AGENTS.md#done) describes, including the ten repeats of each lane's
new or changed browser specs. Lanes that pass on their own can collide, and the
specs each lane touched will not show it. CI on the push is the final Linux verdict. Review the whole change for failure paths,
a second page sharing storage, and closing before a write commits where those
behaviors apply. Verify browser changes in the real app and inspect screenshots.
Run the deciding gate on a quiet machine, with lane and reviewer tests stopped,
on a stable head whose inputs stay unchanged throughout the run.
The orchestrator owns merge, review and final verification even when individual
lanes pass. Remove completed worktrees and branches after integration and any
required owner acceptance.

At each release's end, measure main-thread steps from the session transcript, CI
runs and post-merge failures with `gh run list` and failed-run logs, and local
gate wall time from the results in `.local/gate/`. Keep the comparison in the private
release report. Targets are under 200 main-thread steps, about two CI runs per
release and zero post-merge failures; compare gate wall time under similar load
to find workflow regressions.

Then read the private notes in `.local/` once. Move what is still true into the
repository or one short page, ask the owner, and delete the rest.
