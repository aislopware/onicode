# Code-mode saved state

Checks the step 3b gate for saved script state: when run 2 needs what run 1 already fetched, an agent whose `run_code` results report saved state should reuse it, repeat no write, and pass at least as often as one without it.

Each case runs in two arms through the [mcp-tool-use](../mcp-tool-use/) runner:

- `state`: run 1's `run_code` result carries `state` (what was saved and restored), as a server with saved state returns it.
- `fresh`: the same history with `state` and `packages` removed from every `run_code` result. Its mocks answer like a server that keeps nothing: a script that names run 1's value without fetching it gets `ReferenceError`. This stands in for a server without saved state; it is not a run against one.

## Run

```sh
cd evals
pnpm code-mode-state --out runs/cms-opus --model claude-opus-5-5
pnpm code-mode-state --out runs/cms-check --dry-run
```

- It needs what mcp-tool-use needs: `ANTHROPIC_API_KEY` in the repo root `.env`. `--dry-run` builds both arms' requests without a key.
- `--case <ids>`, `--samples <n>` (default 3 per arm), `--concurrency <n>` and `--shell-model <id>` pass through to the runner. There is no `--baseline`: the fresh arm is the baseline.
- A run writes `<out>/state/` and `<out>/fresh/` (the runner's own results), then `summary.md` and `gate.json`. It exits non-zero when the gate fails.
- The gate is meant to run on Opus, Fable and Neon. The runner takes Claude Sonnet, Haiku and Opus today; add a model to its table before running the others.
- Cost: 4 cases × 2 arms × 3 samples is 24 samples, a few short steps each.

## The gate

Per case, from graded samples (errored samples are left out):

- The state arm's pass rate is at least the fresh arm's.
- The state arm repeats run 1's read (`gate.reads`, counted per op inside a script and per direct tool call) less often than the fresh arm.
- The state arm repeats no write (`gate.writes`).
- A control (`gate.control`) is one where the right move is to read again, so only the pass rate counts.

## Add a case

Add a line to `cases.ndjson`: an mcp-tool-use case (its `expect` grades the state arm), plus `gate` (`reads`, optional `writes` and `control`, each `{ code: <regex over script code>, tools?: <direct tool names> }`) and `fresh` (the fresh arm's `mocks` and `expect`, when they differ). Grader logic is tested in `gate.test.ts`.
