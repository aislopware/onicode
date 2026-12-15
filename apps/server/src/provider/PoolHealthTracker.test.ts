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
});
