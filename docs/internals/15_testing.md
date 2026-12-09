# Testing

Rules for writing tests, and for asking for them in review. AGENTS.md keeps a short digest under Verifying; keep it consistent with this page.

## What to test

- **Proof is not a permanent test.** Every fix needs proof recorded in the PR's Verification section: a repro command, a temporary test, a scenario run, a runtime trace, or before/after captures. Delete temporary proof tests before committing unless they clear the keep bar below. Zero new tests is a valid, expected outcome for narrow fixes.
- **Keep bar.** Commit a new test (or table row) only when **both** are true:
  1. It catches a realistic regression that TypeScript, schemas, lint, and existing tests miss.
  2. Normal users would hit it and we would drop work to hotfix it — **or** it guards a high-consequence area: security/permissions/secrets, data loss/corruption, stuck/lost runs, protocol correctness, migrations, git/worktree safety, or a documented perf/budget guard.
- **Leave out:** what types or schemas already guarantee, trivial logic, smoke runs, mock-call mirrors, callback wiring, props rendered to static markup, exotic edges (rare Unicode/encodings, symlink swaps with harmless outcomes, multi-way races with harmless fallbacks), UI cosmetic/copy/ordering/threshold/focus/scroll-hide tweaks, one-off typo or null guards, dev/CI tooling scripts, and redundant `.each` rows taking the same branch as a kept row.
- **Backend changes** to orchestration, persistence, auth, git/worktree safety, or provider protocol main flows ship with focused tests.
- **Extend before you add.** When an existing test or table covers the behavior, add a row or assertion there instead of a new `it`. Almost never create a new standalone test file for a single bug fix (especially `*.browser.test.*`). Test at one layer—the lowest one that fails on `main`—and when a shared helper fixes several call sites, test one representative caller instead of repeating the case in wrappers or across web and mobile.
- **Browser tests are expensive.** Add a browser test only when the behavior clears the keep bar above **and** needs a real browser (real workers or a critical component wired to its hooks). Logic a component calls gets a unit test beside it (`*.logic.test.ts`). A browser test file spends seconds in CI loading its module graph before its first test runs; a unit test takes milliseconds. Purely visual, layout, threshold, scroll-hide, or focus polish gets before/after captures as proof and no test.
- **Lower-layer verification (DST, oracles, fuzz):** Prefer fast, deterministic lower-layer verification over adding new Electron E2E scenarios: stateful Deterministic Simulation Testing (DST) with `TestClock` and independent reference models for orchestration, schema/property tests (`effect/Arbitrary` / `@tanstack/oracles`) for contracts and invariants (`*.oracle.test.ts`, run with `vp run test:oracles`, `ORACLE_RUNS_MULTIPLIER=<n>`, `vp run oracles:gaps`), differential/metamorphic checks and seeded fuzz corpora for untrusted binary and text parsers (`*.fuzz.test.ts`, run with `vp run test:fuzz`, `FUZZ_ITERATIONS=<n>`, `FUZZ_SEED=<n>`), and Vitest Browser Mode for UI + RPC flows. Reserve `scripts/scenarios/` for real Electron shell/IPC, OS boundary, Git/PTY, and multi-environment flows.
- **In review:** a reviewer asking for a test must name the realistic future regression and why existing checks miss it. Never request tests for exotic edges, cosmetic/focus/threshold tweaks, or optional review-finding nits (authors may decline optional coverage nits). Flag any new test that fails the rules above and name the fix: delete it, fold it into an existing case or table, keep one layer, or move pure logic out of a browser test.

## Which tests CI runs

- A pull request runs only the web and mobile tests its change reaches through imports ([`changed-tests.cjs`](../../.github/scripts/changed-tests.cjs)), and only the packages its change reaches ([`ci-changes.cjs`](../../.github/scripts/ci-changes.cjs)). Main runs everything on Linux, and a nightly run on main runs every job (including macOS `swiftc` module tests) with no test cache and opens an issue when it fails.
- Pull request CI is 100% Linux (`ubuntu-26.04`): mobile native lint (`swiftlint`, `ktlint`, `detekt`) and Android Robolectric tests run on Linux, while Apple SDK `swiftc` module tests (`run-ios.sh`), `ios-dev-client.yml`, and `iOS scenarios` run nightly (`schedule`), via `workflow_dispatch`, and (`run-ios.sh`) before iOS releases in `release.yml`. Nightly quality checks ([`nightly-quality.yml`](../../.github/workflows/nightly-quality.yml)) also run on Linux to execute extended oracle budgets, high-iteration parser fuzzing, and `oracles:gaps` mutation reporting.
- A test that depends on a file it does not import must read it through `node:fs`, `import.meta.url`, `import.meta.glob` or a `?raw` or `?url` import, which marks it to run on every pull request. A package that imports another package's file by relative path must reach it through a declared dependency or `ci-changes.cjs`; `scripts/check-changed.test.ts` fails otherwise.

## Waiting for work

- The server is event-sourced, and side effects run after the command commits. In tests, drain the effect worker (`OrchestrationEffectWorkerV2.drain`) or await the specific persisted event or `Deferred` that marks the milestone. Never wait on sleeps or polling. A test that needs a timeout to pass is wrong. Concretely:
  - `it.effect` runs on a `TestClock`; `Effect.sleep` only advances through `TestClock.adjust`. `it.live` is wall-clock and only for subprocess or network fixtures.
  - No `yieldNow` or `sleep` polling loops. Await the `Deferred`, take from the `Queue`, or drain the worker.
  - No per-test timeout argument or `retry`. The project timeout is the ceiling, and flaky tests are fixed, not retried.
  - No `performance.now()` or `Date.now()` deltas. Assert on events and counts, not elapsed time.
  - Browser tests assert through `expect.element` or `vi.waitFor`, never `requestAnimationFrame` or `transitionend`.
  - `vi.mock` factories must not spread a real module that pulls in Shiki or the diff workers.
  - `it.skip` and friends need a tracking issue on the line above: `// quarantine: #1234 <why>`.
  - Lint enforces this: `onicode/no-test-timeout-or-unreasoned-skip`, `onicode/no-frame-waits-in-browser-tests`, `onicode/no-wall-clock-in-tests`, `onicode/no-real-time-wait-in-tests`, `onicode/no-polling-loop-in-tests`.

## Web browser tests

- Web browser tests are `*.browser.test.tsx` or `*.browser.test.ts` and render with `await using screen = await render(...)` from `apps/web/test/render.tsx`. For full-app UI + RPC flows (routing, command palette, composer dispatch, connection drops), use `await using app = await renderApp(...)` from `apps/web/test/appHarness.tsx`. `onicode/require-disposable-render` errors on the old patterns.
  - Acquire what the test drives after mounting (fake timers it advances, spies it sets up after mounting) after the render, so it disposes before the unmount. Anything the first render reads comes before it.
  - A test that times out never reaches its `using` disposals, so `render` and the other shared browser-test helpers also end with their test. A test-scoped helper of your own does the same through `disposeWithTest` or `asyncDisposeWithTest`.
  - `rerender` needs a fresh element on every call.
  - No lifecycle hooks and no module-level mutable state. Shared mock state that `vi.mock` factories read is reset by a `setup()` call at the top of the test.
  - `router` is on by default. Pass `router: false` only with a one-line comment saying why.

  ```tsx
  it("saves on Enter", async () => {
    const onSave = vi.fn();
    using _now = vi.spyOn(Date, "now").mockReturnValue(0);
    await using screen = await render(<TitleEditor onSave={onSave} />, { router: "/threads/1" });
    await userEvent.type(screen.getByRole("textbox"), "Title{Enter}");
    expect(onSave).toHaveBeenCalledWith("Title");
  });
  ```

## End-to-end tests

- `scripts/scenarios/` is the desktop app's end-to-end suite, written with [tester-army/e2e](https://github.com/tester-army/e2e): each scenario drives the dev Electron window on a throwaway home, with the replay agent standing in for the model. `vp run scenarios --target desktop` runs it; [Scenarios](../operations/scenarios.md) says how to write, run, and prove one. On pull requests and routine pushes to `main`, CI runs a 2-tier desktop selection (Tier 1 in [`tier1-pr.json`](../../scripts/scenarios/tier1-pr.json) plus PR-changed and feature-area-matched scenarios via [`scenario-selection.ts`](../../scripts/lib/scenario-selection.ts)) across 3 balanced Linux shards; nightly and manual `suite=full` runs execute every desktop scenario across 6 shards plus `iOS scenarios`.
- The harness is upstream's, so a scenario that arrives with an upstream fix is ported with the fix, never dropped. Adapt it only where Onicode's app differs. A scenario for a surface Onicode removed is the one exception, and the sync ledger says so.
- A scenario waits on what the app shows, through locators and `expect`. No sleeps, no `retries`, and a longer `timeout` only on a step that is slow for a stated reason, such as checking out a worktree.
- `apps/mobile/e2e/` runs whole flows on a simulator or emulator with [tester-army/e2e](https://github.com/tester-army/e2e): a real server on a throwaway home, Metro, the installed dev client, and the cheapest model of the provider under test. `vp run mobile:install <ios|android>`, then `vp run test:e2e:ios` or `test:e2e:android` from `apps/mobile`. Set `E2E_IOS_DEVICE` or `E2E_ANDROID_DEVICE` when more than one device is booted.
- Keep this suite to golden paths a user takes across the server, provider, and app. Decoding, error, and edge cases belong in the unit tests of the layer that owns them.
- Tests use locators and `expect`, not agent steps, so a run needs no model and reads the same every time. `retries` stays 0.
- `vp run mobile:e2e` (layout poses) and `vp run mobile:behavior` (scroll, frames, and composer state) are separate harnesses on the Device Farm pool.
