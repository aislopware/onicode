# MCP Tool-Use Evals

Tests how real models use Onicode's agent-facing text: code-mode (`run_code`) descriptions and signatures, MCP tool schemas, instructions, memory, browser/device routing, secrets, and pull-request workflows.

All case definitions live in `cases/*.ndjson`; graders live beside this README (`run.ts`, `secret-grading.ts`, `device-grading.ts`, `file-link-grading.ts`, `runCodeBun.ts`). Keep case catalogs in the `.ndjson` files—do not duplicate case tables or historical PR scorecards here.

## CLI runners

Run from `evals/` with `node mcp-tool-use/run.ts` (avoid global `pnpm` shims). `--runner claude-cli` and `--runner agy` invoke the logged-in `claude` / `agy` CLIs directly without API keys:

```bash
# Run one case or a cases file with an isolated CLI runner
node mcp-tool-use/run.ts --runner agy --model gemini-4-neon --case <id> --out runs/<name>
node mcp-tool-use/run.ts --runner agy --model gemini-4-neon --cases cases/<suite>.ndjson --out runs/<name>

# Compare against a baseline and stop on regression
node mcp-tool-use/run.ts ... --baseline runs/<base>/results.jsonl --stop-on-regression

# Regrade saved transcripts after grader edits without re-spending tokens
node mcp-tool-use/regrade.ts runs/<name>/results.jsonl

# Compare recorded arms (grouped by each result row's `arm` field)
node mcp-tool-use/compare-arms.ts runs/<name>/results.jsonl
```

Key flags:

- `--code-mode always|cases|off`: compare Bun `run_code` against direct MCP tools before attributing failures to model-facing text.
- `--shell-model <model>`: simulated shell responses use a model when a command is not mocked; avoid weak shell models that hallucinate incoherent filesystem output.
- `--samples <n>`: use higher sample counts when hunting low-rate regressions (e.g., `DEL-02` needs high `n` on Sol to separate signal from noise).

## Fidelity limits & empirical traps

- **Simulated world:** shell commands, browser pages, and device screens are simulated (`cliSandbox.ts`, `browserDriver.ts`, `devices.ts`, `runCodeBun.ts`); graders inspect tool calls and output text, not rendered pixels. Always triage failing transcripts for harness incoherence (blank PNGs, shared `/tmp`, input-ignoring mocks) before editing Onicode's prompts. Set both `setup.world.cwd` and `setup.world.files` when a case turns on which project the thread is in, because the template's working directory is a worktree named `onicode`.
- **Synthetic `priorTurns`:** ACP has no API to inject unexecuted history, so `agyCli.ts` renders prior turns as text.
- **Built-in vs eval-only fixtures:** `agent-device-help.txt` and `browser-driver.json` version sync are enforced by `run.test.ts`.
- **Unwinnable controls:** 3 of the 11 `memory-hard` cases are unwinnable under `--memory native` by construction (they test cross-thread/archive recall that native flat files cannot answer).
- **Privacy:** scrub personal paths/emails/usernames in templates and cases (use `/home/user` and `acme/app`); `claudeCli.ts` strips the logged-in account email from world steps.
