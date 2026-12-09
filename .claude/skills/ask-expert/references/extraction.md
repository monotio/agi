# Deterministic context extraction

Use the `npm run skills:extract-context` wrapper to add explicit repository
evidence to an expert consultation without shell redirection.

## Plan format

Create a JSON plan outside the repository or as a temporary ignored file under `.local/`:

```json
{
  "sections": [
    {
      "title": "Contract and implementation",
      "items": [
        { "kind": "file", "path": "docs/fidelity.md", "ranges": [[1, 120]] },
        {
          "kind": "file",
          "path": "src/agent/tools.ts",
          "ranges": [
            [1, 180],
            [320, 460]
          ]
        },
        {
          "kind": "diff",
          "base": "main",
          "head": "HEAD",
          "path": "app/src/agent/workspaceAgent.ts"
        },
        { "kind": "commit", "ref": "HEAD" }
      ]
    }
  ]
}
```

`file` reads one UTF-8 text file. Optional `ranges` are inclusive, one-indexed
line pairs. `diff` resolves `base` and optional `head` to commits before invoking
git; omit `head` to compare the base with the working tree. Optional `path`
limits the diff to one repository file. `staged-diff` accepts an optional
`path`. `commit` includes one resolved commit's metadata and patch.

All source paths resolve from the git root even when the command runs in a
subdirectory. Each path must remain inside that root. Ignored inputs require the
explicit `--allow-ignored` switch so private or generated material is not swept
in accidentally. Inspect every selected input; input review owns secret
classification before assembly.

## Invocation

Choose a byte budget from the intended destination and an explicit write mode:

```bash
npm run skills:extract-context -- \
  --plan .local/consultation-plan.json \
  --output .local/agent-consultation.md \
  --budget-bytes 200000 \
  --mode create
```

`create` requires an absent destination. `append` requires a regular existing
file, preserves its bytes as the prefix, and replaces it atomically with the
combined artifact. The helper validates every item and the complete UTF-8 byte
count before writing. Parent directories must already exist.

The script prints the final byte count and budget to stderr. Open and inspect
the resulting Markdown before delivering it.
