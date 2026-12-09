---
name: ask-expert
description: Prepare a bounded, self-contained technical consultation artifact with selected repository evidence for an outside expert or model. Use when asked to assemble code, diffs, architecture, constraints, and precise questions for independent expert analysis; use a read-only review lane for an internal diff review.
license: MIT
---

# Ask Expert

Create a local consultation artifact that lets the intended expert answer one specific
technical question from sufficient primary evidence. Use a read-only review lane for an
internal review of a diff.

## Frame the consultation

Name the expert or destination, the decision they should resolve and the destination's input
budget; ask the user when either is unclear. State:

- the problem and the observable evidence;
- verified facts apart from hypotheses;
- constraints and success criteria;
- viable alternatives and their real trade-offs;
- precise questions whose answers would change the implementation.

## Select evidence

Trace the data flow before choosing files. Include the changed code, the interfaces and callers
that establish the contract, the owning documentation, and the tests or failures that expose
the uncertainty. Prefer complete files; use line ranges only for content you inspected and
found irrelevant. [references/extraction.md](references/extraction.md) assembles files, ranges
and git evidence deterministically within a byte budget.

## Build and verify

Write the framing and questions to the artifact, then add the extracted evidence, with source
labels relative to the repository. Read the complete artifact: the questions are answerable
from it, omitted ranges are honest, code fences are intact and the UTF-8 byte count fits the
budget.

Every block presented as current evidence comes from the named baseline commit or an explicit
working-tree diff against it; label older evidence with its real commit. A conflict between the
framing and the extracted baseline is a failed artifact, not context for the expert.

Return the artifact path, byte count, evidence scope and anything material that did not fit.
The artifact stays local; sending it to an external expert, service or model needs the user's
request and approval.
