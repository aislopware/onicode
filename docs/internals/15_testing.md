# Testing

Rules for writing tests, and for asking for them in review. AGENTS.md keeps a short digest under Verifying; keep it consistent with this page.

## What to test

- Test behavior that can break, such as orchestration and event-sourcing, provider protocol translation, auth and permission guards, persistence and migrations, external-format parsing, race fixes, and the logic a bug fix changed. Leave out tests for what types already guarantee, trivial logic, copy text, smoke runs, mock-call mirrors, callback wiring, and props rendered to static markup.
- Extend before you add. When an existing test or table covers the behavior, add a row or an assertion there. Write a new `it` only when no case fits.
- Test at one layer: the lowest one that fails on `main`. Do not repeat the case in a wrapper test, at each call site, or in web and mobile copies of the same logic.
- Prefer fast, deterministic lower-layer verification over adding new Electron E2E scenarios: stateful Deterministic Simulation Testing (DST) with `TestClock` and independent reference models for orchestration, schema/property tests (`effect/Arbitrary` / `@tanstack/oracles`) for contracts and invariants, differential/metamorphic checks and seeded fuzz corpora for parsers and text utilities, and Vitest Browser Mode for UI + RPC flows. Reserve `scripts/scenarios/` for real Electron shell/IPC, OS boundary, Git/PTY, and multi-environment flows.
- Behavioral oracles live beside their targets as `*.oracle.test.ts` (using `@tanstack/oracles` + `fast-check`, plus `effect/Arbitrary` for contract schemas). Run all oracle suites with `vp run test:oracles`, scale history budgets via `ORACLE_RUNS_MULTIPLIER=<n>`, and audit mutation coverage with `vp run oracles:gaps` (see `node_modules/@tanstack/oracles/skills/oracles-{explore,design,review}/SKILL.md` for workflow guidance).
- Deterministic parser fuzz suites live beside untrusted binary and text parsers as `*.fuzz.test.ts` (using `@onicode/shared/testing/fuzz`), plus boundary fuzz tests inside the native Rust crates. Run all JS parser fuzz suites with `vp run test:fuzz`, and override budgets or seeds via `FUZZ_ITERATIONS=<n>` and `FUZZ_SEED=<n>`.
- Write a browser test only for behavior that needs a real browser: layout and scrolling, focus and pointer input, real workers, or a component wired to its hooks. Logic a component calls gets a unit test beside it (`*.logic.test.ts`). A browser test file spends seconds in CI loading its module graph before its first test runs; a unit test takes milliseconds.
- In review, ask for a missing test only when it would catch a real regression. Do not ask for one assertion per constant, label, or `switch` case. Flag a new test that breaks the rules above, and name the fix: fold it into the existing case or table, delete it, keep one layer, or move a browser test whose assertions would pass without rendering into a unit test.
- Backend behavior changes ship with focused tests for that behavior.
- Proof for a bug fix depends on the bug. Logic, data, state, and protocol bugs get a failing test first (the fewest that fail on `main` for that reason, in an existing case of the module's test file where one fits), then the fix. Purely visual bugs (spacing, colour, alignment, a layout shift) get before/after captures as their proof and no test: do not add UI tests for nitpicks, and do not ask for one in review when a capture already shows it. A server-only fix with no visible surface ships the test plus a short runtime transcript. For a bug a user can reproduce in the desktop app, `vp run scenarios:prove` shows it failing on base and passing on the fix in the real app; see [Scenarios](../operations/scenarios.md).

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
- `vp run mobile:e2e` (layout poses) and `vp run mobile:behavior` (scroll, frames, and composer state) are separate harnesses on the Simlock pool.
