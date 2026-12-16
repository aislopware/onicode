import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, ThreadId } from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { classifyPoolFailureSignal, TOOL_PERMISSION_DENIED_CODE } from "./poolFailureClassifier.ts";
import * as PoolHealthTrackerModule from "./PoolHealthTracker.ts";
import { PoolHealthTracker } from "./PoolHealthTracker.ts";

const AGY = ProviderDriverKind.make("antigravity");
const CLAUDE = ProviderDriverKind.make("claudeAgent");

describe("PoolHealthTracker", () => {
  it.effect(
    "enforces time-ordered refutation (Strangers-Burn trap), 1-canary gate, exponential canary backoff, and epoch increments",
    () =>
      Effect.gen(function* () {
        const tracker = yield* PoolHealthTracker;
        const t0 = Date.parse("2026-12-15T10:00:00.000Z");
        const resetAtMs = t0 + 30 * 60_000;

        // 1. Confirmed quota refusal closes (family, gemini) at t0.
        const recorded = yield* tracker.recordFailure({
          identityKey: "account:antigravity:family@gmail.com",
          scope: "gemini",
          driver: AGY,
          kind: "quota_hard",
          resetAtMs,
          nowMs: t0,
        });
        expect(recorded.mark.state).toBe("closed");
        expect(recorded.shouldFailover).toBe(true);
        expect(recorded.requestImmediateProbe).toBe(true);

        // 2. Stale probe started BEFORE the refusal (even at 40% used!) MUST NOT clear quota_hard!
        const staleRefuted = yield* tracker.recordUsageObservation({
          identityKey: "account:antigravity:family@gmail.com",
          scope: "gemini",
          probeStartedAtMs: t0 - 5_000,
          windows: [
            {
              id: "gemini-5h",
              kind: "session",
              label: "5h",
              usedPercent: 40,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(resetAtMs)),
            },
          ],
          nowMs: t0 + 10_000,
        });
        expect(staleRefuted).toBe(false);
        const viewClosed = yield* tracker.getHealthViewForScope({
          scope: "gemini",
          driver: AGY,
          nowMs: t0 + 10_000,
        });
        expect(viewClosed.get("account:antigravity:family@gmail.com")?.state).toBe("closed");

        // 3. Sniper transitions closed -> unproven at reset+jitter. Only ONE canary may enter!
        const movedUnproven = yield* tracker.transitionToUnproven({
          identityKey: "account:antigravity:family@gmail.com",
          scope: "gemini",
          nowMs: resetAtMs + 12_000,
        });
        expect(movedUnproven).toBe(true);

        const claim1 = yield* tracker.tryClaimCanary({
          identityKey: "account:antigravity:family@gmail.com",
          scope: "gemini",
          token: "canary-1",
          nowMs: resetAtMs + 13_000,
        });
        const claim2 = yield* tracker.tryClaimCanary({
          identityKey: "account:antigravity:family@gmail.com",
          scope: "gemini",
          token: "canary-2",
          nowMs: resetAtMs + 13_500,
        });
        expect(claim1).toBe(true);
        expect(claim2).toBe(false);

        // 4. Failed canary returns to closed with exponential backoff (1m, not flat 15m).
        yield* tracker.failCanary({
          identityKey: "account:antigravity:family@gmail.com",
          scope: "gemini",
          token: "canary-1",
          nowMs: resetAtMs + 15_000,
        });
        const viewBackoff = yield* tracker.getHealthViewForScope({
          scope: "gemini",
          driver: AGY,
          nowMs: resetAtMs + 16_000,
        });
        expect(viewBackoff.get("account:antigravity:family@gmail.com")?.state).toBe("closed");
        const backoffUntil = viewBackoff.get("account:antigravity:family@gmail.com")?.untilMs ?? 0;
        expect(backoffUntil - (resetAtMs + 15_000)).toBe(1 * 60_000);

        // 5. Next unproven canary produces first output -> immediately flips to Open & increments epoch!
        yield* tracker.transitionToUnproven({
          identityKey: "account:antigravity:family@gmail.com",
          scope: "gemini",
          nowMs: backoffUntil + 1_000,
        });
        expect(
          yield* tracker.tryClaimCanary({
            identityKey: "account:antigravity:family@gmail.com",
            scope: "gemini",
            token: "canary-3",
            nowMs: backoffUntil + 1_500,
          }),
        ).toBe(true);
        const epochBefore = yield* tracker.getEpoch(
          "account:antigravity:family@gmail.com",
          "gemini",
        );
        const opened = yield* tracker.recordFirstOutput({
          identityKey: "account:antigravity:family@gmail.com",
          scope: "gemini",
          token: "canary-3",
          nowMs: backoffUntil + 2_500,
        });
        expect(opened).toBe(true);
        expect(yield* tracker.getEpoch("account:antigravity:family@gmail.com", "gemini")).toBe(
          epochBefore + 1,
        );
      }).pipe(Effect.provide(PoolHealthTrackerModule.layer)),
  );

  it.effect(
    "applies AIMD backoff on Strike 1 throttle, escalates Strike 2, and detects driver-wide 5xx outages",
    () =>
      Effect.gen(function* () {
        const tracker = yield* PoolHealthTracker;
        const t0 = Date.parse("2026-12-15T11:00:00.000Z");

        // Strike 1 throttle -> AIMD concurrency cap, no failover yet, immediate probe requested.
        const s1 = yield* tracker.recordFailure({
          identityKey: "account:claudeAgent:a@example.com",
          scope: "claude",
          driver: CLAUDE,
          kind: "throttle",
          activeRuns: 3,
          nowMs: t0,
        });
        expect(s1.shouldFailover).toBe(false);
        expect(s1.requestImmediateProbe).toBe(true);
        const viewAimd = yield* tracker.getHealthViewForScope({
          scope: "claude",
          driver: CLAUDE,
          nowMs: t0 + 1_000,
        });
        expect(viewAimd.get("account:claudeAgent:a@example.com")?.effectiveMaxConcurrentRuns).toBe(
          2,
        );

        // Coalesced 429 within 2 seconds does not double-count strikes.
        const coalesced = yield* tracker.recordFailure({
          identityKey: "account:claudeAgent:a@example.com",
          scope: "claude",
          driver: CLAUDE,
          kind: "throttle",
          activeRuns: 1,
          nowMs: t0 + 1_500,
        });
        expect(coalesced.mark.strikes).toBe(1);
        expect(coalesced.shouldFailover).toBe(false);

        // Strike 2 after 5 seconds while activeRuns <= 1 escalates to quota_soft (failover enabled).
        const s2 = yield* tracker.recordFailure({
          identityKey: "account:claudeAgent:a@example.com",
          scope: "claude",
          driver: CLAUDE,
          kind: "throttle",
          activeRuns: 1,
          nowMs: t0 + 5_000,
        });
        expect(s2.mark.kind).toBe("quota_soft");
        expect(s2.mark.state).toBe("closed");
        expect(s2.shouldFailover).toBe(true);

        // Fresher probe started AFTER s2 showing <= 90% refutes quota_soft cleanly!
        const cleared = yield* tracker.recordUsageObservation({
          identityKey: "account:claudeAgent:a@example.com",
          scope: "claude",
          probeStartedAtMs: t0 + 6_000,
          windows: [{ id: "five_hour", kind: "session", label: "5h", usedPercent: 45 }],
          nowMs: t0 + 8_000,
        });
        expect(cleared).toBe(true);

        // Driver-wide 5xx guard: 2 distinct identities failing 5xx within 60s -> do NOT failover!
        const f1 = yield* tracker.recordFailure({
          identityKey: "account:claudeAgent:a@example.com",
          scope: "claude",
          driver: CLAUDE,
          kind: "provider_5xx",
          nowMs: t0 + 20_000,
        });
        expect(f1.driverWideOutage).toBe(false);
        expect(f1.shouldFailover).toBe(true);

        const f2 = yield* tracker.recordFailure({
          identityKey: "account:claudeAgent:b@example.com",
          scope: "claude",
          driver: CLAUDE,
          kind: "provider_5xx",
          nowMs: t0 + 30_000,
        });
        expect(f2.driverWideOutage).toBe(true);
        expect(f2.shouldFailover).toBe(false);
      }).pipe(Effect.provide(PoolHealthTrackerModule.layer)),
  );

  it.effect(
    "persists marks, epochs, and per-thread voluntary move state across SQLite restarts",
    () =>
      Effect.gen(function* () {
        const sqliteLayer = SqlitePersistence.layerMemory;
        const t0 = Date.parse("2026-12-15T12:00:00.000Z");
        const threadId = ThreadId.make("thread-persist-1");

        yield* Effect.gen(function* () {
          // Boot #1: record auth_broken and voluntary epoch move.
          yield* Effect.gen(function* () {
            const tracker = yield* PoolHealthTracker;
            yield* tracker.recordFailure({
              identityKey: "account:antigravity:kicked@gmail.com",
              scope: "gemini",
              driver: AGY,
              kind: "auth_broken",
              nowMs: t0,
            });
            yield* tracker.recordThreadVoluntaryMove(
              threadId,
              "account:antigravity:family@gmail.com:gemini:3",
              t0,
            );
          }).pipe(Effect.provide(PoolHealthTrackerModule.layer));

          // Boot #2 (fresh layer against same SQLite): both survive!
          yield* Effect.gen(function* () {
            const tracker = yield* PoolHealthTracker;
            const view = yield* tracker.getHealthViewForScope({
              scope: "gemini",
              driver: AGY,
              nowMs: t0 + 1_000,
            });
            expect(view.get("account:antigravity:kicked@gmail.com")?.authBroken).toBe(true);
            expect(
              yield* tracker.hasThreadMovedInEpoch(
                threadId,
                "account:antigravity:family@gmail.com:gemini:3",
              ),
            ).toBe(true);

            // Re-authenticating clears auth_broken cleanly.
            yield* tracker.clearAuthBroken("account:antigravity:kicked@gmail.com");
            const afterAuth = yield* tracker.getHealthViewForScope({
              scope: "gemini",
              driver: AGY,
              nowMs: t0 + 2_000,
            });
            expect(
              afterAuth.get("account:antigravity:kicked@gmail.com")?.authBroken,
            ).toBeUndefined();
          }).pipe(Effect.provide(PoolHealthTrackerModule.layer));
        }).pipe(Effect.provide(sqliteLayer));
      }),
  );

  it("never classifies denied tool permissions as auth_broken, while classifying real auth errors", () => {
    expect(
      classifyPoolFailureSignal({
        class: "permission_error",
        code: TOOL_PERMISSION_DENIED_CODE,
        message: "Tool permission denied by user.",
      }),
    ).toBeNull();
    expect(
      classifyPoolFailureSignal({
        class: "permission_error",
        code: null,
        message: "Approval denied by user for bash tool.",
      }),
    ).toBeNull();
    expect(
      classifyPoolFailureSignal({
        class: "permission_error",
        code: null,
        message: "HTTP 401 Unauthorized: OAuth token expired, sign in again.",
      }),
    ).toBe("auth_broken");
    expect(
      classifyPoolFailureSignal({
        class: "permission_error",
        code: "-32000",
        message: "Authentication required",
      }),
    ).toBe("auth_broken");
    expect(
      classifyPoolFailureSignal({
        class: "permission_error",
        code: null,
        message: "Sign in to Antigravity in Settings before you continue.",
      }),
    ).toBe("auth_broken");
    expect(
      classifyPoolFailureSignal({
        class: "permission_error",
        code: "VALIDATION_REQUIRED",
        message: "Account validation required before continuing.",
      }),
    ).toBe("auth_broken");
    expect(
      classifyPoolFailureSignal({
        class: "provider_error",
        code: null,
        message: "Account requires verification.",
        verificationUrl: "https://example.com/verify",
      }),
    ).toBe("auth_broken");
  });

  it.effect(
    "guards closed quota_hard against concurrent run output, uses earliest reset across 5h+7d windows, expires stale canary TTLs, and isolates global failure scopes",
    () =>
      Effect.gen(function* () {
        const tracker = yield* PoolHealthTracker;
        const t0 = Date.parse("2026-12-15T14:00:00.000Z");
        const id = "account:antigravity:guarded@gmail.com";

        // 1. Close on 5h quota_hard resetting at t0 + 30m.
        yield* tracker.recordFailure({
          identityKey: id,
          scope: "gemini",
          driver: AGY,
          kind: "quota_hard",
          resetAtMs: t0 + 30 * 60_000,
          nowMs: t0,
        });

        // A concurrent earlier run producing output MUST NOT reopen closed quota_hard!
        const concurrentOpen = yield* tracker.recordFirstOutput({
          identityKey: id,
          scope: "gemini",
          runStartedAtMs: t0 - 5_000,
          nowMs: t0 + 1_000,
        });
        expect(concurrentOpen).toBe(false);
        const stillClosed = yield* tracker.getHealthViewForScope({
          scope: "gemini",
          driver: AGY,
          nowMs: t0 + 2_000,
        });
        expect(stillClosed.get(id)?.state).toBe("closed");

        // A usage probe with BOTH 5h (resets t0+30m, 100%) and 7d (resets t0+5d, 20%) must NOT
        // let 7d's far-future resetsAt clear the 5h quota_hard mark!
        const falseCleared = yield* tracker.recordUsageObservation({
          identityKey: id,
          scope: "gemini",
          probeStartedAtMs: t0 + 5_000,
          windows: [
            {
              id: "gemini-5h",
              kind: "session",
              label: "5h",
              usedPercent: 100,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(t0 + 30 * 60_000)),
            },
            {
              id: "gemini-weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 20,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(t0 + 5 * 24 * 60 * 60_000)),
            },
          ],
          nowMs: t0 + 6_000,
        });
        expect(falseCleared).toBe(false);

        // 2. Expired canary TTL (> 3m) frees the unproven slot so unproven never deadlocks!
        yield* tracker.transitionToUnproven({
          identityKey: id,
          scope: "gemini",
          nowMs: t0 + 31 * 60_000,
        });
        expect(
          yield* tracker.tryClaimCanary({
            identityKey: id,
            scope: "gemini",
            token: "stuck-canary",
            nowMs: t0 + 31 * 60_000,
          }),
        ).toBe(true);
        const viewBusy = yield* tracker.getHealthViewForScope({
          scope: "gemini",
          driver: AGY,
          nowMs: t0 + 32 * 60_000,
        });
        expect(viewBusy.get(id)?.canaryInFlight).toBe(true);
        const viewAfterTtl = yield* tracker.getHealthViewForScope({
          scope: "gemini",
          driver: AGY,
          nowMs: t0 + 35 * 60_000,
        });
        expect(Boolean(viewAfterTtl.get(id)?.canaryInFlight)).toBe(false);
        expect(
          yield* tracker.tryClaimCanary({
            identityKey: id,
            scope: "gemini",
            token: "fresh-canary",
            nowMs: t0 + 35 * 60_000,
          }),
        ).toBe(true);
        // Releasing a canary leaves the account unproven and immediately frees the slot.
        yield* tracker.releaseCanary({
          identityKey: id,
          scope: "gemini",
          token: "fresh-canary",
        });
        const viewReleased = yield* tracker.getHealthViewForScope({
          scope: "gemini",
          driver: AGY,
          nowMs: t0 + 35 * 60_000 + 500,
        });
        expect(viewReleased.get(id)?.state).toBe("unproven");
        expect(Boolean(viewReleased.get(id)?.canaryInFlight)).toBe(false);

        // 3. Global failure scopes (*:auth vs *:circuit) never clobber each other, and
        // transitionToUnproven never creates ghost unproven rows for non-quota marks.
        yield* tracker.recordFailure({
          identityKey: id,
          scope: "gemini",
          driver: AGY,
          kind: "auth_broken",
          nowMs: t0 + 36 * 60_000,
        });
        yield* tracker.recordFailure({
          identityKey: id,
          scope: "gemini",
          driver: AGY,
          kind: "provider_5xx",
          nowMs: t0 + 36 * 60_000 + 1_000,
        });
        const viewBoth = yield* tracker.getHealthViewForScope({
          scope: "gemini",
          driver: AGY,
          nowMs: t0 + 36 * 60_000 + 2_000,
        });
        expect(viewBoth.get(id)?.authBroken).toBe(true);
        expect(
          yield* tracker.transitionToUnproven({
            identityKey: id,
            scope: "*:auth",
            nowMs: t0 + 60 * 60_000,
          }),
        ).toBe(false);
      }).pipe(Effect.provide(PoolHealthTrackerModule.layer)),
  );

  it.effect(
    "never clears quota_hard on near-100% weekly residuals and re-closes unproven marks to the latest exhausted reset",
    () =>
      Effect.gen(function* () {
        const tracker = yield* PoolHealthTracker;
        const t0 = Date.parse("2026-12-16T10:00:00.000Z");
        const sessionResetMs = t0 + 60 * 60_000;
        const weeklyResetMs = t0 + 2 * 24 * 60 * 60_000;
        const id = "account:antigravity:residual@gmail.com";

        // 1. Account hits quota_hard with shorter fallback deadline (1h) while weekly is at 99.6%.
        yield* tracker.recordFailure({
          identityKey: id,
          scope: "gemini",
          driver: AGY,
          kind: "quota_hard",
          resetAtMs: sessionResetMs,
          nowMs: t0,
        });
        yield* tracker.transitionToUnproven({
          identityKey: id,
          scope: "gemini",
          nowMs: sessionResetMs + 15_000,
        });

        // 2. Fresh probe after 5h rollover shows 5h=1% but weekly=99.6% (resets in 2d):
        //    must NOT reopen to `open`; must re-close until the weekly reset!
        const updated = yield* tracker.recordUsageObservation({
          identityKey: id,
          scope: "gemini",
          probeStartedAtMs: sessionResetMs + 16_000,
          windows: [
            {
              id: "gemini-5h",
              kind: "session",
              label: "Session",
              usedPercent: 1,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(sessionResetMs + 5 * 60 * 60_000)),
            },
            {
              id: "gemini-weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 99.6,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(weeklyResetMs)),
            },
          ],
          nowMs: sessionResetMs + 20_000,
        });
        expect(updated).toBe(true);
        const view = yield* tracker.getHealthViewForScope({
          scope: "gemini",
          driver: AGY,
          nowMs: sessionResetMs + 21_000,
        });
        expect(view.get(id)?.state).toBe("closed");
        expect(view.get(id)?.kind).toBe("quota_hard");
        expect(view.get(id)?.untilMs).toBe(weeklyResetMs);

        // 3. Escalating throttle/quota_soft on >=98% weekly uses the weekly reset, not the 1% 5h reset.
        const id2 = "account:antigravity:escalate@gmail.com";
        yield* tracker.recordFailure({
          identityKey: id2,
          scope: "gemini",
          driver: AGY,
          kind: "throttle",
          activeRuns: 1,
          nowMs: t0,
        });
        const escalated = yield* tracker.recordUsageObservation({
          identityKey: id2,
          scope: "gemini",
          probeStartedAtMs: t0 + 1_000,
          windows: [
            {
              id: "gemini-5h",
              kind: "session",
              label: "Session",
              usedPercent: 2,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(sessionResetMs)),
            },
            {
              id: "gemini-weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 99.6,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(weeklyResetMs)),
            },
          ],
          nowMs: t0 + 2_000,
        });
        expect(escalated).toBe(true);
        const escalatedView = yield* tracker.getHealthViewForScope({
          scope: "gemini",
          driver: AGY,
          nowMs: t0 + 3_000,
        });
        expect(escalatedView.get(id2)?.state).toBe("closed");
        expect(escalatedView.get(id2)?.kind).toBe("quota_hard");
        expect(escalatedView.get(id2)?.untilMs).toBe(weeklyResetMs);
      }).pipe(Effect.provide(PoolHealthTrackerModule.layer)),
  );

  it.effect(
    "never clears quota_hard before untilMs or on repeat strikes via usage observation, escalates concurrent 429s on Strike 3, and classifies hard quota messages",
    () =>
      Effect.gen(function* () {
        const tracker = yield* PoolHealthTracker;
        const t0 = Date.parse("2026-12-16T10:37:00.000Z");
        const id = "managed:claudeAgent:https://cc.example.com:team";

        // 1. Account hits quota_hard without a resetAt (15m fallback) while pool usage reports 50%
        //    with a 4h future resetsAt (> untilMs + 1s). Must stay closed until untilMs passes!
        const rec = yield* tracker.recordFailure({
          identityKey: id,
          scope: "claude:opus",
          driver: CLAUDE,
          kind: "quota_hard",
          nowMs: t0,
        });
        const untilMs = rec.mark.untilMs!;
        const premature = yield* tracker.recordUsageObservation({
          identityKey: id,
          scope: "claude:opus",
          probeStartedAtMs: t0 + 1_000,
          windows: [
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent: 50,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(t0 + 4 * 60 * 60_000)),
            },
          ],
          nowMs: t0 + 2_000,
        });
        expect(premature).toBe(false);
        expect(
          (yield* tracker.getHealthViewForScope({
            scope: "claude:opus",
            driver: CLAUDE,
            nowMs: t0 + 3_000,
          })).get(id)?.state,
        ).toBe("closed");

        // 2. After canary fails (strikes=2), even a post-untilMs usage probe showing 50% must NOT
        //    reopen the account — only a real canary `recordFirstOutput` may flip it open!
        yield* tracker.transitionToUnproven({
          identityKey: id,
          scope: "claude:opus",
          nowMs: untilMs + 5_000,
        });
        expect(
          yield* tracker.tryClaimCanary({
            identityKey: id,
            scope: "claude:opus",
            token: "canary-fail-1",
            nowMs: untilMs + 6_000,
          }),
        ).toBe(true);
        yield* tracker.failCanary({
          identityKey: id,
          scope: "claude:opus",
          token: "canary-fail-1",
          nowMs: untilMs + 7_000,
        });
        const afterCanaryBackoffMs = untilMs + 7_000 + 65_000;
        yield* tracker.transitionToUnproven({
          identityKey: id,
          scope: "claude:opus",
          nowMs: afterCanaryBackoffMs,
        });
        const probeAfterRepeat = yield* tracker.recordUsageObservation({
          identityKey: id,
          scope: "claude:opus",
          probeStartedAtMs: afterCanaryBackoffMs + 1_000,
          windows: [
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent: 50,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(t0 + 4 * 60 * 60_000)),
            },
          ],
          nowMs: afterCanaryBackoffMs + 2_000,
        });
        expect(probeAfterRepeat).toBe(false);
        expect(
          (yield* tracker.getHealthViewForScope({
            scope: "claude:opus",
            driver: CLAUDE,
            nowMs: afterCanaryBackoffMs + 3_000,
          })).get(id)?.state,
        ).toBe("unproven");

        // 3. Repeated 429s with >1 concurrent active runs still escalate on Strike 3.
        const id3 = "account:antigravity:concurrent429@gmail.com";
        const s1 = yield* tracker.recordFailure({
          identityKey: id3,
          scope: "gemini",
          driver: AGY,
          kind: "throttle",
          activeRuns: 3,
          nowMs: t0,
        });
        const s2 = yield* tracker.recordFailure({
          identityKey: id3,
          scope: "gemini",
          driver: AGY,
          kind: "throttle",
          activeRuns: 2,
          nowMs: t0 + 3_000,
        });
        const s3 = yield* tracker.recordFailure({
          identityKey: id3,
          scope: "gemini",
          driver: AGY,
          kind: "throttle",
          activeRuns: 2,
          nowMs: t0 + 6_000,
        });
        expect(s1.shouldFailover).toBe(false);
        expect(s2.shouldFailover).toBe(false);
        expect(s3.shouldFailover).toBe(true);
        expect(s3.mark.state).toBe("closed");

        // 4. Hard quota messages without explicit limitKind classify as quota_hard, not unknown_limit.
        expect(
          classifyPoolFailureSignal({
            class: "usage_limit",
            code: "usageLimitExceeded",
            message: "Plan limit reached.",
          }),
        ).toBe("quota_hard");
        expect(
          classifyPoolFailureSignal({
            class: "usage_limit",
            code: null,
            message: "Weekly usage limit reached.",
          }),
        ).toBe("quota_hard");
        expect(
          classifyPoolFailureSignal({
            class: "usage_limit",
            code: "api_error_429",
            message: "Too many requests (rate limit exceeded).",
          }),
        ).toBe("unknown_limit");
        expect(
          classifyPoolFailureSignal({
            class: "usage_limit",
            code: "rate_limit_error",
            message: "Usage limit exceeded due to rate_limit_exceeded.",
          }),
        ).toBe("unknown_limit");
        expect(
          classifyPoolFailureSignal({
            class: "usage_limit",
            code: "rateLimitExceeded",
            message: "Plan usage limit hit (rate limited).",
          }),
        ).toBe("unknown_limit");
      }).pipe(Effect.provide(PoolHealthTrackerModule.layer)),
  );

  it.effect(
    "separates 98-99.4% weekly from exhausted 5h resets, preserves strikes on parallel refusals, allows 92% weekly post-reset rollover, and clears quota marks on reset credit",
    () =>
      Effect.gen(function* () {
        const tracker = yield* PoolHealthTracker;
        const t0 = Date.parse("2026-12-16T12:00:00.000Z");
        const sessionResetMs = t0 + 60 * 60_000;
        const weeklyResetMs = t0 + 5 * 24 * 60 * 60_000;
        const id = "account:antigravity:split-window@gmail.com";

        // 1. 5h at 100% (+1h) with weekly at 98.5% (+5d) must NOT turn a 1h block into a 5d block!
        yield* tracker.recordFailure({
          identityKey: id,
          scope: "gemini",
          driver: AGY,
          kind: "quota_hard",
          resetAtMs: t0 + 15 * 60_000,
          nowMs: t0,
        });
        // Parallel thread hitting the same closed quota_hard mark >2s later without resetAtMs
        // must NOT inflate strikes, shrink a longer deadline (45m -> 15m), or push markedAtMs forward.
        const initialResetMs = t0 + 45 * 60_000;
        yield* tracker.recordFailure({
          identityKey: id,
          scope: "gemini",
          driver: AGY,
          kind: "quota_hard",
          resetAtMs: initialResetMs,
          nowMs: t0 + 2_000,
        });
        const parallelRefusal = yield* tracker.recordFailure({
          identityKey: id,
          scope: "gemini",
          driver: AGY,
          kind: "quota_hard",
          nowMs: t0 + 5_000,
        });
        expect(parallelRefusal.mark.strikes).toBe(1);
        expect(parallelRefusal.mark.untilMs).toBe(initialResetMs);
        expect(parallelRefusal.mark.markedAtMs).toBe(t0);

        yield* tracker.recordUsageObservation({
          identityKey: id,
          scope: "gemini",
          probeStartedAtMs: t0 + 6_000,
          windows: [
            {
              id: "gemini-5h",
              kind: "session",
              label: "5h",
              usedPercent: 100,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(sessionResetMs)),
            },
            {
              id: "gemini-weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 98.5,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(weeklyResetMs)),
            },
          ],
          nowMs: t0 + 7_000,
        });
        const splitView = yield* tracker.getHealthViewForScope({
          scope: "gemini",
          driver: AGY,
          nowMs: t0 + 8_000,
        });
        expect(splitView.get(id)?.state).toBe("closed");
        expect(splitView.get(id)?.untilMs).toBe(sessionResetMs);

        // 2. After 5h rolls over (5h=0%, weekly=92%), Strike-1 probe reopens to `open` while
        //    preserving `strikes=1` until a real turn succeeds (`recordFirstOutput`).
        yield* tracker.transitionToUnproven({
          identityKey: id,
          scope: "gemini",
          nowMs: sessionResetMs + 5_000,
        });
        const reopened = yield* tracker.recordUsageObservation({
          identityKey: id,
          scope: "gemini",
          probeStartedAtMs: sessionResetMs + 6_000,
          windows: [
            {
              id: "gemini-5h",
              kind: "session",
              label: "5h",
              usedPercent: 0,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(sessionResetMs + 5 * 60 * 60_000)),
            },
            {
              id: "gemini-weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 92,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(weeklyResetMs)),
            },
          ],
          nowMs: sessionResetMs + 7_000,
        });
        expect(reopened).toBe(true);
        const afterReopen = yield* tracker.getMark(id, "gemini");
        expect(afterReopen?.state).toBe("open");
        expect(afterReopen?.strikes).toBe(1);

        // 3. A historical `open` `quota_hard` row must NEVER be resurrected by periodic usage polls!
        const noResurrect = yield* tracker.recordUsageObservation({
          identityKey: id,
          scope: "gemini",
          probeStartedAtMs: sessionResetMs + 10_000,
          windows: [
            {
              id: "gemini-5h",
              kind: "session",
              label: "5h",
              usedPercent: 100,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(sessionResetMs + 5 * 60 * 60_000)),
            },
          ],
          nowMs: sessionResetMs + 11_000,
        });
        expect(noResurrect).toBe(false);
        expect((yield* tracker.getMark(id, "gemini"))?.state).toBe("open");

        // 4. If a lagging/pooled meter fails again right after probe-reopen (before recordFirstOutput),
        //    strikes increments to 2 so future probes cannot bypass canary proof.
        const secondFail = yield* tracker.recordFailure({
          identityKey: id,
          scope: "gemini",
          driver: AGY,
          kind: "quota_hard",
          resetAtMs: sessionResetMs + 15 * 60_000,
          nowMs: sessionResetMs + 20_000,
        });
        expect(secondFail.mark.strikes).toBe(2);
        const blockedByStrikes = yield* tracker.recordUsageObservation({
          identityKey: id,
          scope: "gemini",
          probeStartedAtMs: sessionResetMs + 16 * 60_000,
          windows: [
            {
              id: "gemini-5h",
              kind: "session",
              label: "5h",
              usedPercent: 50,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(sessionResetMs + 5 * 60 * 60_000)),
            },
          ],
          nowMs: sessionResetMs + 16 * 60_000 + 1_000,
        });
        expect(blockedByStrikes).toBe(false);
        expect((yield* tracker.getMark(id, "gemini"))?.state).toBe("closed");

        // 5. Manual reset credit redemption (`clearQuotaMarks`) clears closed quota_hard and bumps epoch.
        const epochBeforeClear = yield* tracker.getEpoch(id, "gemini");
        yield* tracker.clearQuotaMarks(id);
        const afterClear = yield* tracker.getMark(id, "gemini");
        expect(afterClear?.state).toBe("open");
        expect(afterClear?.strikes).toBe(0);
        expect(yield* tracker.getEpoch(id, "gemini")).toBe(epochBeforeClear + 1);

        // 6. Real post-probe output (`recordFirstOutput`) resets preserved strikes from 1 -> 0 without spurious recovery signal.
        yield* tracker.recordFailure({
          identityKey: id,
          scope: "gemini",
          driver: AGY,
          kind: "quota_hard",
          resetAtMs: sessionResetMs + 30 * 60_000,
          nowMs: sessionResetMs + 25 * 60_000,
        });
        yield* tracker.recordUsageObservation({
          identityKey: id,
          scope: "gemini",
          probeStartedAtMs: sessionResetMs + 31 * 60_000,
          windows: [{ id: "gemini-5h", kind: "session", label: "5h", usedPercent: 5 }],
          nowMs: sessionResetMs + 31 * 60_000 + 500,
        });
        expect((yield* tracker.getMark(id, "gemini"))?.strikes).toBe(1);
        const signaled = yield* tracker.recordFirstOutput({
          identityKey: id,
          scope: "gemini",
          runStartedAtMs: sessionResetMs + 32 * 60_000,
          nowMs: sessionResetMs + 32 * 60_000 + 1_000,
        });
        expect(signaled).toBe(false);
        expect((yield* tracker.getMark(id, "gemini"))?.strikes).toBe(0);

        // 7. A stale/expired Strike-1 throttle row must NOT escalate to quota_hard hours later at 98.5%,
        //    and recordFirstOutput clears strikes on an open throttle mark.
        const idThrottle = "account:antigravity:stale-throttle@gmail.com";
        yield* tracker.recordFailure({
          identityKey: idThrottle,
          scope: "gemini",
          driver: AGY,
          kind: "throttle",
          activeRuns: 2,
          nowMs: t0,
        });
        const staleEscalated = yield* tracker.recordUsageObservation({
          identityKey: idThrottle,
          scope: "gemini",
          probeStartedAtMs: t0 + 2 * 60 * 60_000,
          windows: [
            {
              id: "gemini-weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 98.5,
              resetsAt: DateTime.formatIso(DateTime.makeUnsafe(weeklyResetMs)),
            },
          ],
          nowMs: t0 + 2 * 60 * 60_000 + 1_000,
        });
        expect(staleEscalated).toBe(false);
        expect((yield* tracker.getMark(idThrottle, "gemini"))?.state).toBe("open");

        yield* tracker.recordFirstOutput({
          identityKey: idThrottle,
          scope: "gemini",
          runStartedAtMs: t0 + 2 * 60 * 60_000 + 2_000,
          nowMs: t0 + 2 * 60 * 60_000 + 3_000,
        });
        expect((yield* tracker.getMark(idThrottle, "gemini"))?.strikes).toBe(0);
      }).pipe(Effect.provide(PoolHealthTrackerModule.layer)),
  );
});
