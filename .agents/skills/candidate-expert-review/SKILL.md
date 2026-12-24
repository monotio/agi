---
name: candidate-expert-review
description: Prepare one external expert consultation per review angle for a whole release candidate (architecture and simplicity, AGI fidelity and formats, failure modes and storage, AI authoring and security, player experience, and proportion), each a bounded ask-expert artifact. Use before accepting a minor release candidate or when the maintainer asks for an outside expert angle review; use a read-only review lane for internal diff reviews.
license: MIT
---

# Candidate expert review

Give an outside expert, chosen by the maintainer, what they need to catch what in-house
reviews miss: a wrong architecture, machinery out of proportion to its harm, a failure mode no
lane looked at, or a player experience that falls short. Each angle is one self-contained
consultation built with the `ask-expert` skill; read [ask-expert](../ask-expert/SKILL.md) first
and follow its framing, evidence and verification rules.

Resolve the candidate from the open release branch (`main..HEAD` on `release/X.Y`) unless the
request names another base, head, byte budget (default 200,000 UTF-8 bytes per artifact) or angle
set.

## Frame the candidate once

Read the release PR description, `AGENTS.md`, `docs/architecture.md`, `CHANGELOG.md`, `docs/hosting.md`
and any whole-change review notes. Write one shared framing (`work/shared-framing.md`): what the
candidate is for, what each change promises players and creators, key product decisions and why
they were made, what is already known and fixed, and what was deliberately accepted. Every
artifact starts with the same shared framing so an expert can answer without reading the others.
The framing describes the candidate and leaves the expert free to challenge anything, including
earlier product decisions.

## Choose the angles

Start from these angles and drop any the candidate does not touch (always keep the proportion
angle):

1. **Architecture and simplicity.** Is this the right shape? Which mechanism duplicates one that
   exists, which state machine or boundary (`src/` engine vs `app/` shell vs lazy Studio chunks)
   could be smaller, what would a simpler design delete, and what would maintainers regret in six
   months?
2. **AGI fidelity, interpreter contracts and saved formats.** Profile behavior, original `.SAV`
   and v1 archive forward compatibility, picture/view/sound/logic invariants, worker continuation
   lifecycle, and any assumption presented without binary evidence.
3. **Missed failure modes, storage and concurrency.** IndexedDB and `localStorage` handoffs,
   second-tab concurrency, closing before writes commit, recovery paths, error notices, and
   rollback across seams between changes.
4. **AI authoring, image generation, cost and security.** Bring-your-own-key browser privacy,
   CSP, untrusted game or model input reaching the engine or agent, tool authority and schema
   ergonomics, budget/spend accounting, cancellation, and image vectorization / priority mapping.
5. **Player and first-time builder experience.** For a first-time creator or retro player on
   desktop or phone: plain calm copy, clear next step, Genesis creation flow, downloads, keyboard
   and touch input, and visual polish. Include captures in `captures/` when UI changed.
6. **Proportion: over-engineering and over-caution.** Across the whole candidate: where it added
   machinery (state, fences, retries, flags, heuristics, caches, limits, checks) for a rare case
   or one that heals on the next use, what a simpler design would delete, where a guard costs more
   than the harm it prevents, and where something removed or relaxed should stay.

Add an angle when the candidate calls for one. Ask every expert, in every angle, what they would
delete or simplify as readily as what they would add.

## Build each artifact

Per angle, trace the data flow before choosing evidence: the diff hunks that matter, the
interfaces and callers that set the contract, the owning docs, and the tests that expose the
uncertainty. Place the candidate's own angle definitions (`work/angles.mjs`,
`work/shared-framing.md`, and `work/angle-<n>.md`) in `.local/expert-review/<candidate>/`, with
five to eight sequentially numbered questions under `### Questions` whose answers would change
what ships, and end by asking the expert for anything else they notice, inside or outside the
angle. Then run the scripts in order from a clean worktree checked out at `<commit>`:

```bash
node .claude/skills/candidate-expert-review/scripts/build.mjs \
  --candidate .local/expert-review/<candidate> \
  --worktree <worktree> \
  --commit <commit>
node .claude/skills/candidate-expert-review/scripts/verify.mjs \
  --candidate .local/expert-review/<candidate> \
  --worktree <worktree> \
  --commit <commit>
node .claude/skills/candidate-expert-review/scripts/readme.mjs \
  --candidate .local/expert-review/<candidate> \
  --worktree <worktree> \
  --commit <commit>
node .claude/skills/candidate-expert-review/scripts/verify.mjs \
  --candidate .local/expert-review/<candidate> \
  --worktree <worktree> \
  --commit <commit>
```

`build.mjs` writes `work/framing-<n>.md` and `work/plan-<n>.json` and invokes `ask-expert`'s
`extract-context` helper within the byte budget (default 200,000 UTF-8 bytes). The first
`verify.mjs` run checks each built file (UTF-8, budget, identical shared framing, every evidence
block byte-equal to git at `<commit>`, intact code fences, 5–8 sequentially numbered questions,
zero vendor or model names in authored prose, and zero secret patterns, cloud account identifiers
or personal paths) and writes `work/verified-blocks.json` and `work/verification.txt`.
`readme.mjs` writes `README.md` with the file table, byte counts, and questions. Running
`verify.mjs` again after `readme.mjs` checks `README.md` for the same disclosures.

Write the artifacts to `.local/expert-review/<candidate>/<angle>.md` with `README.md`. They stay
local: sending them to an outside expert or service is the maintainer's choice. Package one zip
bundle of the angle Markdown files, `README.md`, and any `captures/` folder, excluding `work/`,
as the local deliverable. Prepare the packet once the candidate's substance has settled so
experts review one complete submission rather than incremental deltas.

## When answers return

Treat every outside expert reply as a set of leads, not verdicts. Read each reply whole and write
one triage ledger at `.local/expert-review/<candidate>/ledger.md` with a row per finding and a
`Disposition` column (`take`, `leave`, or `owner's call`):

- Verify every `take`, uncertain, or `owner's call` claim directly against the code and tests
  before proposing changes.
- Where a finding challenges a prior product decision, record the expert's argument, your view,
  and the maintainer's decision.
- Close the ledger before merging the release candidate: every row records its git destination
  (fixing commit, doc/rule/skill update, follow-up issue, or reason it was left).
- For each taken finding, name the earliest step that should have caught it (plan, brief,
  implementation, lane review, whole-change review, or gate) and tighten that step when warranted.
- Bring each remaining owner's call to the maintainer directly before recommending a merge.
  Preserve the agreed behavior and rationale in the relevant tests, docs or review discussion.
  Describe the resulting improvements in the release notes. Keep the packets and ledger local.
