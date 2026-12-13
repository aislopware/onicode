import {
  AuthStandardClientScopes,
  EnvironmentId,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type DesktopBridge,
  type DesktopEnvironmentBootstrap,
  type DesktopSshEnvironmentBootstrap,
  type DesktopSshEnvironmentTarget,
} from "@onicode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, vi } from "vite-plus/test";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  type PlatformConnectionRegistration,
  PrimaryConnectionRegistration,
  PrimaryConnectionTarget,
} from "@onicode/client-runtime/connection";

import {
  canRetainCachedPlatformRegistrationAfterRefreshFailure,
  canReuseCachedPlatformRegistration,
  createPlatformRegistrationStream,
  createPlatformRegistrationTriggers,
  isRejectedSecondaryBootstrap,
  nextRejectedSecondaryBootstrap,
  prepareDesktopSshEnvironment,
  primaryRegistrationToRetainAfterTopologyRead,
  provisionDesktopSshEnvironment,
  readPrimaryEnvironmentTargetResult,
  secondaryBearerExpiresAtEpochMs,
  secondaryBearerRefreshAtEpochMs,
  secondaryRegistrationsToRetainAfterTopologyRead,
} from "./platform.ts";
import { APP_VERSION } from "../branding.ts";

const TARGET: DesktopSshEnvironmentTarget = {
  alias: "devbox",
  hostname: "devbox.example.test",
  username: "developer",
  port: 22,
};

const SSH_BOOTSTRAP = {
  target: TARGET,
  httpBaseUrl: "http://127.0.0.1:3201/",
  wsBaseUrl: "ws://127.0.0.1:3201/",
  pairingToken: "abandoned-token",
};

function pendingSetup() {
  let resolve!: (bootstrap: DesktopSshEnvironmentBootstrap) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<DesktopSshEnvironmentBootstrap>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeBridge(
  calls: string[],
  options?: {
    readonly failDescriptor?: boolean;
    readonly savedTokenRejected?: boolean;
    readonly savedTokenPermissions?: ReadonlyArray<string>;
  },
): DesktopBridge {
  return {
    getClientPlatform: () => "linux",
    getLocalEnvironmentEnabled: () => true,
    ensureSshEnvironment: async (
      target: DesktopSshEnvironmentTarget,
      ensureOptions?: { issuePairingToken?: boolean; claimTunnel?: boolean },
    ) => {
      calls.push("ensure");
      return {
        target,
        httpBaseUrl: "http://127.0.0.1:3201/",
        wsBaseUrl: "ws://127.0.0.1:3201/",
        pairingToken: ensureOptions?.issuePairingToken === true ? "pairing-token" : null,
        ...(ensureOptions?.claimTunnel === true ? { tunnelClaim: "claim" } : {}),
      };
    },
    releaseSshTunnelClaim: async (claim: string) => {
      calls.push(`release:${claim}`);
    },
    disconnectSshEnvironment: async () => {
      calls.push("disconnect");
    },
    fetchSshSessionState: async () => {
      calls.push("session");
      return {
        authenticated: options?.savedTokenRejected !== true,
        permissions: options?.savedTokenPermissions ?? AuthStandardClientScopes,
      };
    },
    fetchSshEnvironmentDescriptor: async () => {
      calls.push("descriptor");
      if (options?.failDescriptor === true) {
        throw new Error("descriptor unavailable");
      }
      return {
        environmentId: EnvironmentId.make("environment-ssh"),
        label: "SSH environment",
        platform: {
          os: "linux",
          arch: "x64",
        },
        serverVersion: "0.0.0-test",
        capabilities: {
          repositoryIdentity: true,
        },
      };
    },
    bootstrapSshBearerSession: async () => {
      calls.push("token");
      return {
        access_token: "bearer-token",
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "Bearer",
        expires_in: 3_600,
        scope: AuthStandardClientScopes.join(" "),
      };
    },
  } as unknown as DesktopBridge;
}

describe("desktop SSH pairing", () => {
  it.effect(
    "releases the tunnel without consuming the credential when adding a route to a different machine",
    () =>
      Effect.gen(function* () {
        const calls: string[] = [];

        const error = yield* provisionDesktopSshEnvironment(
          makeBridge(calls),
          TARGET,
          EnvironmentId.make("some-other-machine"),
          true,
        ).pipe(Effect.flip);

        expect(error).toMatchObject({ reason: "configuration" });
        expect(calls).toEqual(["ensure", "descriptor", "release:claim"]);
      }),
  );

  it.effect.each(["fetchSshEnvironmentDescriptor"] as const)(
    "releases the tunnel when interrupted during %s",
    (operation) =>
      Effect.gen(function* () {
        const calls: string[] = [];
        const bridge = makeBridge(calls);
        const reached = Promise.withResolvers<void>();
        vi.spyOn(bridge, operation).mockImplementation(() => {
          reached.resolve();
          return new Promise<never>(() => {});
        });
        const pending = yield* Effect.forkChild(
          provisionDesktopSshEnvironment(bridge, TARGET, undefined, true),
        );
        yield* Effect.promise(() => reached.promise);
        yield* Fiber.interrupt(pending);
        expect(calls.at(-1)).toBe("release:claim");
      }),
  );

  it.effect("exchanges one setup credential after repeated interrupted provisions", () =>
    Effect.gen(function* () {
      const bridge = makeBridge([]);
      const setup = pendingSetup();
      const ensure = vi.spyOn(bridge, "ensureSshEnvironment").mockReturnValue(setup.promise);
      const exchange = vi.spyOn(bridge, "bootstrapSshBearerSession");
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const interrupted = yield* Effect.forkChild(
          provisionDesktopSshEnvironment(bridge, TARGET),
          { startImmediately: true },
        );
        yield* Fiber.interrupt(interrupted);
      }

      const retry = yield* Effect.forkChild(provisionDesktopSshEnvironment(bridge, TARGET), {
        startImmediately: true,
      });
      setup.resolve(SSH_BOOTSTRAP);
      const provisioned = yield* Fiber.join(retry);

      expect(provisioned.bearerToken).toBe("bearer-token");
      expect(ensure).toHaveBeenCalledExactlyOnceWith(TARGET, { issuePairingToken: true });
      expect(exchange).toHaveBeenCalledExactlyOnceWith(
        SSH_BOOTSTRAP.httpBaseUrl,
        "abandoned-token",
      );
    }),
  );

  it.effect("starts fresh after an abandoned setup settles in success or failure", () =>
    Effect.gen(function* () {
      for (const outcome of ["success", "failure"]) {
        const bridge = makeBridge([]);
        const setup = pendingSetup();
        const ensure = vi.spyOn(bridge, "ensureSshEnvironment").mockReturnValueOnce(setup.promise);
        const exchange = vi.spyOn(bridge, "bootstrapSshBearerSession");
        const interrupted = yield* Effect.forkChild(
          provisionDesktopSshEnvironment(bridge, TARGET),
          { startImmediately: true },
        );
        yield* Fiber.interrupt(interrupted);
        if (outcome === "success") setup.resolve(SSH_BOOTSTRAP);
        else setup.reject(new Error("remote launch failed"));
        yield* Effect.promise(() =>
          setup.promise.then(
            () => undefined,
            () => undefined,
          ),
        );

        const provisioned = yield* provisionDesktopSshEnvironment(bridge, TARGET);

        expect(provisioned.bearerToken).toBe("bearer-token");
        expect(ensure).toHaveBeenCalledTimes(2);
        expect(exchange).toHaveBeenCalledExactlyOnceWith(
          SSH_BOOTSTRAP.httpBaseUrl,
          "pairing-token",
        );
      }
    }),
  );

  const failPairing = (serverVersion: string, message: string) => {
    const bridge = makeBridge([]);
    const fetchDescriptor = bridge.fetchSshEnvironmentDescriptor;
    vi.spyOn(bridge, "fetchSshEnvironmentDescriptor").mockImplementation(async (url) => ({
      ...(await fetchDescriptor(url)),
      serverVersion,
    }));
    vi.spyOn(bridge, "bootstrapSshBearerSession").mockRejectedValue(new Error(message));
    return provisionDesktopSshEnvironment(bridge, TARGET).pipe(Effect.flip);
  };
  const PAIRING_500 =
    "[ssh_http:500] SSH remote API request failed during bootstrap-bearer-session.";

  it.effect("blocks with both versions when a server on another build rejects pairing", () =>
    Effect.gen(function* () {
      const error = yield* failPairing("0.0.46", PAIRING_500);

      expect(error).toBeInstanceOf(ConnectionBlockedError);
      expect(error.detail).toContain("0.0.46");
      expect(error.detail).toContain(APP_VERSION);
    }),
  );

  it.effect("keeps retrying pairing failures that are not a version mismatch", () =>
    Effect.gen(function* () {
      expect(yield* failPairing(APP_VERSION, PAIRING_500)).toBeInstanceOf(ConnectionTransientError);
      expect(
        yield* failPairing(
          "0.0.46",
          "SSH remote API request failed during bootstrap-bearer-session.",
        ),
      ).toBeInstanceOf(ConnectionTransientError);
    }),
  );

  it.effect("reconnects with the saved token while it holds every standard scope", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const bridge = makeBridge(calls);
      const ensure = vi.spyOn(bridge, "ensureSshEnvironment");
      const prepared = yield* prepareDesktopSshEnvironment(bridge, {
        target: TARGET,
        expectedEnvironmentId: EnvironmentId.make("environment-ssh"),
        bearerToken: "saved-token",
      });

      expect(prepared.bearerToken).toBe("saved-token");
      expect(ensure).toHaveBeenCalledExactlyOnceWith(TARGET, { issuePairingToken: false });
      expect(calls).toEqual(["ensure", "descriptor", "session"]);
    }),
  );

  it.effect("pairs again when the host no longer accepts the saved token", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const prepared = yield* prepareDesktopSshEnvironment(
        makeBridge(calls, { savedTokenRejected: true }),
        {
          target: TARGET,
          expectedEnvironmentId: EnvironmentId.make("environment-ssh"),
          bearerToken: "saved-token",
        },
      );

      expect(prepared.bearerToken).toBe("bearer-token");
      expect(calls).toEqual(["ensure", "descriptor", "session", "ensure", "descriptor", "token"]);
    }),
  );

  it.effect("pairs again when the saved token predates a standard scope", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const prepared = yield* prepareDesktopSshEnvironment(
        makeBridge(calls, {
          savedTokenPermissions: ["orchestration:read", "orchestration:operate"],
        }),
        {
          target: TARGET,
          expectedEnvironmentId: EnvironmentId.make("environment-ssh"),
          bearerToken: "saved-token",
        },
      );

      expect(prepared.bearerToken).toBe("bearer-token");
      expect(calls).toEqual(["ensure", "descriptor", "session", "ensure", "descriptor", "token"]);
    }),
  );

  it.effect("stops before sending the saved token or pairing on a different machine", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const error = yield* prepareDesktopSshEnvironment(makeBridge(calls), {
        target: TARGET,
        expectedEnvironmentId: EnvironmentId.make("some-other-machine"),
        bearerToken: "saved-token",
      }).pipe(Effect.flip);

      expect(error).toMatchObject({ reason: "configuration" });
      expect(calls).toEqual(["ensure", "descriptor"]);
    }),
  );
});

describe("desktop-local bearer cache", () => {
  const registration = {} as never;

  it("retains the cached primary registration when reading local environment bootstraps fails", () => {
    const primary = {
      signature: "primary|http://127.0.0.1:3773/|ws://127.0.0.1:3773/",
      registration,
    };
    const previous = new Map([[PRIMARY_LOCAL_ENVIRONMENT_ID, primary]]);
    const failedRead = readPrimaryEnvironmentTargetResult({
      _tag: "Failure",
      cause: new Error("Could not read local environment bootstraps from desktop IPC."),
    });

    expect(failedRead._tag).toBe("Failure");
    expect(primaryRegistrationToRetainAfterTopologyRead(previous, failedRead)).toBe(primary);
    expect(
      primaryRegistrationToRetainAfterTopologyRead(previous, { _tag: "Success", target: null }),
    ).toBeUndefined();
  });

  it("retains only unexpired secondaries after a topology read failure", () => {
    const valid = {
      expiresAtEpochMs: 20_000,
      signature: "valid-secondary",
      registration,
      refreshAtEpochMs: 15_000,
    };
    const previous = new Map([
      ["valid-secondary", valid],
      [
        "expired-secondary",
        {
          expiresAtEpochMs: 10_000,
          signature: "expired-secondary",
          registration,
          refreshAtEpochMs: 5_000,
        },
      ],
    ]);

    expect(
      secondaryRegistrationsToRetainAfterTopologyRead(
        previous,
        { _tag: "Failure", cause: new Error("IPC unavailable") },
        10_000,
      ),
    ).toEqual(new Map([["valid-secondary", valid]]));
  });

  it("treats a successful empty topology as authoritative removal", () => {
    const previous = new Map([
      [
        "secondary",
        {
          expiresAtEpochMs: 20_000,
          signature: "secondary",
          registration,
          refreshAtEpochMs: 15_000,
        },
      ],
    ]);

    expect(
      secondaryRegistrationsToRetainAfterTopologyRead(
        previous,
        { _tag: "Success", primary: null, secondaries: [] },
        10_000,
      ),
    ).toEqual(new Map());
  });
});

describe("rejected desktop-local bootstrap tokens", () => {
  it("retries at once when the token or endpoint changes", () => {
    const rejected = nextRejectedSecondaryBootstrap(undefined, "http://a|ws://a|old-token", 0);

    expect(isRejectedSecondaryBootstrap(rejected, "http://a|ws://a|new-token", 1)).toBe(false);
    expect(isRejectedSecondaryBootstrap(rejected, "http://b|ws://b|old-token", 1)).toBe(false);
    expect(isRejectedSecondaryBootstrap(undefined, "http://a|ws://a|old-token", 1)).toBe(false);
    expect(nextRejectedSecondaryBootstrap(rejected, "http://a|ws://a|new-token", 1).delayMs).toBe(
      60_000,
    );
  });
});

describe("desktop-local bearer cache across token changes", () => {
  it("keeps a live bearer when only the bootstrap token rotates", () => {
    const cached = {
      signature: "http://a|ws://a",
      registration: {} as never,
      expiresAtEpochMs: 20_000,
      refreshAtEpochMs: 15_000,
    };

    expect(canReuseCachedPlatformRegistration(cached, "http://a|ws://a", 10_000)).toBe(true);
    expect(
      canRetainCachedPlatformRegistrationAfterRefreshFailure(cached, "http://a|ws://a", 16_000),
    ).toBe(true);
    expect(canReuseCachedPlatformRegistration(cached, "http://b|ws://b", 10_000)).toBe(false);
  });
});

describe("platform registration triggers", () => {
  it.effect(
    "reacts immediately to bootstrap push, focus, and visibility while relaxing the background tick to 30s",
    () =>
      Effect.gen(function* () {
        let emitPush: (() => void) | undefined;
        let emitFocus: (() => void) | undefined;
        let emitVisible: (() => void) | undefined;
        const unsubscribedPush = vi.fn();
        const unsubscribedFocus = vi.fn();
        const unsubscribedVisible = vi.fn();
        const triggers = yield* Queue.unbounded<void>();

        const fiber = yield* Effect.forkChild(
          createPlatformRegistrationTriggers({
            subscribeBootstrapsChanged: (listener) => {
              emitPush = listener;
              return unsubscribedPush;
            },
            addFocusListener: (listener) => {
              emitFocus = listener;
              return unsubscribedFocus;
            },
            addVisibilityListener: (listener) => {
              emitVisible = listener;
              return unsubscribedVisible;
            },
          }).pipe(Stream.runForEach(() => Queue.offer(triggers, undefined).pipe(Effect.asVoid))),
          { startImmediately: true },
        );

        // Initial tick fires immediately at t=0.
        expect(yield* Queue.take(triggers)).toBeUndefined();

        // No 3s polling occurs while push is active; 29s stays silent.
        yield* TestClock.adjust(Duration.seconds(29));
        yield* Effect.yieldNow;
        expect(Option.isNone(yield* Queue.poll(triggers))).toBe(true);

        // Push signal wakes immediately without waiting for the 30s tick.
        emitPush?.();
        expect(yield* Queue.take(triggers)).toBeUndefined();

        // Focus and visibility return wake immediately for sleep/wake recovery.
        emitFocus?.();
        expect(yield* Queue.take(triggers)).toBeUndefined();

        emitVisible?.();
        expect(yield* Queue.take(triggers)).toBeUndefined();

        // Reaching 30s emits the slow background maintenance tick.
        yield* TestClock.adjust(Duration.seconds(1));
        expect(yield* Queue.take(triggers)).toBeUndefined();

        yield* Fiber.interrupt(fiber);
        expect(unsubscribedPush).toHaveBeenCalledTimes(1);
        expect(unsubscribedFocus).toHaveBeenCalledTimes(1);
        expect(unsubscribedVisible).toHaveBeenCalledTimes(1);
      }),
  );

  it.effect("falls back to 3s polling when push subscription is absent", () =>
    Effect.gen(function* () {
      const triggers = yield* Queue.unbounded<void>();
      const fiber = yield* Effect.forkChild(
        createPlatformRegistrationTriggers().pipe(
          Stream.runForEach(() => Queue.offer(triggers, undefined).pipe(Effect.asVoid)),
        ),
        { startImmediately: true },
      );

      expect(yield* Queue.take(triggers)).toBeUndefined();

      yield* TestClock.adjust(Duration.seconds(2));
      yield* Effect.yieldNow;
      expect(Option.isNone(yield* Queue.poll(triggers))).toBe(true);

      yield* TestClock.adjust(Duration.seconds(1));
      expect(yield* Queue.take(triggers)).toBeUndefined();

      yield* Fiber.interrupt(fiber);
    }),
  );

  it.effect("coalesces burst push signals via sliding buffer while a pass is in flight", () =>
    Effect.gen(function* () {
      let emitPush: (() => void) | undefined;
      const firstPassStarted = yield* Deferred.make<void>();
      const releaseFirstPass = yield* Deferred.make<void>();
      const completedPasses = yield* Queue.unbounded<number>();
      let passCount = 0;

      const fiber = yield* Effect.forkChild(
        createPlatformRegistrationTriggers({
          subscribeBootstrapsChanged: (listener) => {
            emitPush = listener;
            return () => {};
          },
        }).pipe(
          Stream.mapEffect(() =>
            Effect.gen(function* () {
              passCount += 1;
              const current = passCount;
              if (current === 1) {
                yield* Deferred.succeed(firstPassStarted, undefined);
                yield* Deferred.await(releaseFirstPass);
              }
              yield* Queue.offer(completedPasses, current);
            }),
          ),
          Stream.runDrain,
        ),
        { startImmediately: true },
      );

      yield* Deferred.await(firstPassStarted);

      // Emit a burst of push notifications while pass 1 is still running.
      for (let i = 0; i < 5; i += 1) {
        emitPush?.();
      }
      yield* Deferred.succeed(releaseFirstPass, undefined);

      expect(yield* Queue.take(completedPasses)).toBe(1);
      expect(yield* Queue.take(completedPasses)).toBe(2);

      // The 5 burst signals coalesced into a single follow-up pass.
      yield* TestClock.adjust(Duration.seconds(1));
      yield* Effect.yieldNow;
      expect(Option.isNone(yield* Queue.poll(completedPasses))).toBe(true);
      expect(passCount).toBe(2);

      yield* Fiber.interrupt(fiber);
    }),
  );
});

describe("secondary bearer refresh window", () => {
  it("refreshes within 60s before expiry so the 30s push poll never lets a token expire", () => {
    const issuedAt = 10_000;
    const expiresAt = secondaryBearerExpiresAtEpochMs(issuedAt, 300);
    const refreshAt = secondaryBearerRefreshAtEpochMs(issuedAt, 300);

    expect(expiresAt).toBe(310_000);
    expect(refreshAt).toBe(250_000);

    const cached = {
      signature: "http://127.0.0.1:3774/|ws://127.0.0.1:3774/",
      registration: {} as never,
      expiresAtEpochMs: expiresAt,
      refreshAtEpochMs: refreshAt,
    };

    expect(canReuseCachedPlatformRegistration(cached, cached.signature, 249_999)).toBe(true);
    expect(canReuseCachedPlatformRegistration(cached, cached.signature, 250_000)).toBe(false);
    expect(secondaryBearerRefreshAtEpochMs(issuedAt, 30)).toBe(issuedAt);
  });
});

describe("platform registration adaptive cadence", () => {
  const makeSecondaryLoad = (
    id: string,
    token: string,
    issuedAtEpochMs: number,
    expiresInSeconds: number,
  ) => {
    const environmentId = EnvironmentId.make(`env-${id}`);
    const connectionId = `local:${id}`;
    return {
      registration: new BearerConnectionRegistration({
        target: new BearerConnectionTarget({
          environmentId,
          label: id,
          connectionId,
        }),
        profile: new BearerConnectionProfile({
          connectionId,
          environmentId,
          label: id,
          httpBaseUrl: `http://127.0.0.1:3774/${id}`,
          wsBaseUrl: `ws://127.0.0.1:3774/${id}`,
        }),
        credential: new BearerConnectionCredential({ token }),
      }),
      expiresAtEpochMs: secondaryBearerExpiresAtEpochMs(issuedAtEpochMs, expiresInSeconds),
      refreshAtEpochMs: secondaryBearerRefreshAtEpochMs(issuedAtEpochMs, expiresInSeconds),
    };
  };

  it.effect(
    "retries unregistered ready targets at 3s on push failure, keeps rejected credentials on backoff, and returns to 30s steady state",
    () =>
      Effect.gen(function* () {
        let emitPush: (() => void) | undefined;
        let currentBootstraps: ReadonlyArray<DesktopEnvironmentBootstrap> = [];
        let ubuntuCalls = 0;
        let rejectedCalls = 0;

        const readyUbuntu: DesktopEnvironmentBootstrap = {
          id: "wsl:Ubuntu",
          label: "WSL (Ubuntu)",
          runningDistro: "Ubuntu",
          httpBaseUrl: "http://127.0.0.1:3774/",
          wsBaseUrl: "ws://127.0.0.1:3774/",
          bootstrapToken: "ubuntu-token",
        };
        const rejectedDebian: DesktopEnvironmentBootstrap = {
          id: "wsl:Debian",
          label: "WSL (Debian)",
          runningDistro: "Debian",
          httpBaseUrl: "http://127.0.0.1:3775/",
          wsBaseUrl: "ws://127.0.0.1:3775/",
          bootstrapToken: "bad-token",
        };

        const emissions = yield* Queue.unbounded<ReadonlyArray<PlatformConnectionRegistration>>();
        const fiber = yield* Effect.forkChild(
          createPlatformRegistrationStream({
            readBootstraps: () => ({
              _tag: "Success",
              primary: null,
              secondaries: currentBootstraps,
            }),
            loadSecondary: (entry) =>
              Effect.gen(function* () {
                const nowMs = yield* Clock.currentTimeMillis;
                if (entry.id === "wsl:Ubuntu") {
                  ubuntuCalls += 1;
                  if (ubuntuCalls === 1) {
                    return yield* new ConnectionTransientError({
                      reason: "remote-unavailable",
                      detail: "transient descriptor failure",
                    });
                  }
                  return makeSecondaryLoad(entry.id, `ubuntu-bearer-${ubuntuCalls}`, nowMs, 3_600);
                }
                rejectedCalls += 1;
                return yield* new ConnectionBlockedError({
                  reason: "authentication",
                  detail: "bootstrap token rejected",
                });
              }),
            subscribeBootstrapsChanged: (listener) => {
              emitPush = listener;
              return () => {};
            },
          }).pipe(
            Stream.runForEach((registrations) =>
              Queue.offer(emissions, registrations).pipe(Effect.asVoid),
            ),
          ),
          { startImmediately: true },
        );

        // Initial t=0 pass finds no targets and stays silent for 10s.
        expect(yield* Queue.take(emissions)).toEqual([]);
        yield* TestClock.adjust(Duration.seconds(10));
        yield* Effect.yieldNow;
        expect(Option.isNone(yield* Queue.poll(emissions))).toBe(true);

        // Push delivers a ready secondary whose first descriptor/bearer request fails transiently.
        currentBootstraps = [readyUbuntu];
        emitPush?.();
        expect(yield* Queue.take(emissions)).toEqual([]);
        expect(ubuntuCalls).toBe(1);
        yield* Effect.yieldNow;

        // No retry at 2s; fast retry fires at 3s (not 30s!) and registers the target.
        yield* TestClock.adjust(Duration.seconds(2));
        yield* Effect.yieldNow;
        expect(Option.isNone(yield* Queue.poll(emissions))).toBe(true);
        expect(ubuntuCalls).toBe(1);

        yield* TestClock.adjust(Duration.seconds(1));
        const registered = yield* Queue.take(emissions);
        expect(registered).toHaveLength(1);
        expect(ubuntuCalls).toBe(2);

        // Once all ready targets are registered, steady state relaxes back to the 30s tick.
        yield* TestClock.adjust(Duration.seconds(16));
        yield* Effect.yieldNow;
        expect(Option.isNone(yield* Queue.poll(emissions))).toBe(true);
        expect(ubuntuCalls).toBe(2);

        // t=30s maintenance tick reuses the cached registration.
        yield* TestClock.adjust(Duration.seconds(1));
        expect(yield* Queue.take(emissions)).toHaveLength(1);
        expect(ubuntuCalls).toBe(2);

        // A rejected bootstrap credential enters 60s backoff and must NOT trigger 3s polling.
        currentBootstraps = [readyUbuntu, rejectedDebian];
        emitPush?.();
        expect(yield* Queue.take(emissions)).toHaveLength(1);
        expect(rejectedCalls).toBe(1);

        yield* TestClock.adjust(Duration.seconds(29));
        yield* Effect.yieldNow;
        expect(Option.isNone(yield* Queue.poll(emissions))).toBe(true);
        expect(rejectedCalls).toBe(1);

        // t=60s slow tick is still inside the 60s backoff window (retryAt=90s).
        yield* TestClock.adjust(Duration.seconds(1));
        expect(yield* Queue.take(emissions)).toHaveLength(1);
        expect(rejectedCalls).toBe(1);

        // t=90s slow tick reaches backoff expiry and retries the rejected bootstrap once.
        yield* TestClock.adjust(Duration.seconds(30));
        expect(yield* Queue.take(emissions)).toHaveLength(1);
        expect(rejectedCalls).toBe(2);

        yield* Fiber.interrupt(fiber);
      }),
  );

  it.effect(
    "refreshes a secondary bearer within 60s before expiry on the 30s maintenance tick",
    () =>
      Effect.gen(function* () {
        const readyUbuntu: DesktopEnvironmentBootstrap = {
          id: "wsl:Ubuntu",
          label: "WSL (Ubuntu)",
          runningDistro: "Ubuntu",
          httpBaseUrl: "http://127.0.0.1:3774/",
          wsBaseUrl: "ws://127.0.0.1:3774/",
          bootstrapToken: "ubuntu-token",
        };
        let loadCalls = 0;

        const emissions = yield* Queue.unbounded<ReadonlyArray<PlatformConnectionRegistration>>();
        const fiber = yield* Effect.forkChild(
          createPlatformRegistrationStream({
            readBootstraps: () => ({
              _tag: "Success",
              primary: null,
              secondaries: [readyUbuntu],
            }),
            loadSecondary: (entry) =>
              Clock.currentTimeMillis.pipe(
                Effect.map((nowMs) => {
                  loadCalls += 1;
                  return makeSecondaryLoad(entry.id, `bearer-${loadCalls}`, nowMs, 120);
                }),
              ),
            subscribeBootstrapsChanged: () => () => {},
          }).pipe(
            Stream.runForEach((registrations) =>
              Queue.offer(emissions, registrations).pipe(Effect.asVoid),
            ),
          ),
          { startImmediately: true },
        );

        const initial = yield* Queue.take(emissions);
        expect(initial).toHaveLength(1);
        expect(loadCalls).toBe(1);

        // At t=30s (90s before expiry), cached bearer is still reused.
        yield* TestClock.adjust(Duration.seconds(30));
        const at30s = yield* Queue.take(emissions);
        expect(at30s).toHaveLength(1);
        expect(loadCalls).toBe(1);

        // At t=60s (60s before expiry), skew triggers proactive refresh before expiry at t=120s.
        yield* TestClock.adjust(Duration.seconds(30));
        const at60s = yield* Queue.take(emissions);
        expect(at60s).toHaveLength(1);
        expect(loadCalls).toBe(2);
        const refreshed = at60s[0];
        expect(refreshed?._tag).toBe("BearerConnectionRegistration");
        if (refreshed?._tag === "BearerConnectionRegistration") {
          expect(refreshed.credential.token).toBe("bearer-2");
        }

        yield* Fiber.interrupt(fiber);
      }),
  );

  it.effect(
    "retries a ready primary target at 3s on transient discovery failure while leaving booting secondaries on 30s",
    () =>
      Effect.gen(function* () {
        let emitPush: (() => void) | undefined;
        let primaryTarget: { readonly httpBaseUrl: string; readonly wsBaseUrl: string } | null =
          null;
        let primaryCalls = 0;
        const bootingSecondary: DesktopEnvironmentBootstrap = {
          id: "wsl:Ubuntu",
          label: "WSL (Ubuntu)",
          runningDistro: null,
          httpBaseUrl: null,
          wsBaseUrl: null,
        };

        const emissions = yield* Queue.unbounded<ReadonlyArray<PlatformConnectionRegistration>>();
        const fiber = yield* Effect.forkChild(
          createPlatformRegistrationStream({
            readBootstraps: () => ({
              _tag: "Success",
              primary:
                primaryTarget === null
                  ? null
                  : {
                      id: PRIMARY_LOCAL_ENVIRONMENT_ID,
                      label: "Local",
                      runningDistro: null,
                      httpBaseUrl: primaryTarget.httpBaseUrl,
                      wsBaseUrl: primaryTarget.wsBaseUrl,
                    },
              secondaries: [bootingSecondary],
            }),
            loadPrimary: (target) =>
              Effect.gen(function* () {
                primaryCalls += 1;
                if (primaryCalls === 1) {
                  return yield* new ConnectionTransientError({
                    reason: "remote-unavailable",
                    detail: "primary booting",
                  });
                }
                return new PrimaryConnectionRegistration({
                  target: new PrimaryConnectionTarget({
                    environmentId: EnvironmentId.make("env-primary"),
                    label: "Local",
                    httpBaseUrl: target.httpBaseUrl,
                    wsBaseUrl: target.wsBaseUrl,
                  }),
                });
              }),
            loadSecondary: () =>
              Effect.fail(
                new ConnectionTransientError({
                  reason: "endpoint-unavailable",
                  detail: "not ready yet",
                }),
              ),
            subscribeBootstrapsChanged: (listener) => {
              emitPush = listener;
              return () => {};
            },
          }).pipe(
            Stream.runForEach((registrations) =>
              Queue.offer(emissions, registrations).pipe(Effect.asVoid),
            ),
          ),
          { startImmediately: true },
        );

        // Booting (unready) secondary stays on the 30s tick waiting for push.
        expect(yield* Queue.take(emissions)).toEqual([]);
        yield* TestClock.adjust(Duration.seconds(10));
        yield* Effect.yieldNow;
        expect(Option.isNone(yield* Queue.poll(emissions))).toBe(true);

        // Primary target appears on push, fails once transiently, retries at 3s, then settles to 30s.
        primaryTarget = {
          httpBaseUrl: "http://127.0.0.1:3773/",
          wsBaseUrl: "ws://127.0.0.1:3773/",
        };
        emitPush?.();
        expect(yield* Queue.take(emissions)).toEqual([]);
        expect(primaryCalls).toBe(1);
        yield* Effect.yieldNow;

        yield* TestClock.adjust(Duration.seconds(3));
        const registered = yield* Queue.take(emissions);
        expect(registered).toHaveLength(1);
        expect(primaryCalls).toBe(2);

        yield* TestClock.adjust(Duration.seconds(16));
        yield* Effect.yieldNow;
        expect(Option.isNone(yield* Queue.poll(emissions))).toBe(true);

        yield* Fiber.interrupt(fiber);
      }),
  );
});
