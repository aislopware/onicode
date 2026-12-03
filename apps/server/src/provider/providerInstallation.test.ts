import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstallState,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerSettings from "../serverSettings.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import { ProviderDriverError } from "@onicode/provider-core/server/errors";
import type { ProviderInstance } from "@onicode/provider-core/server/driver";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const instanceId = ProviderInstanceId.make("antigravity");
const driver = ProviderDriverKind.make("antigravity");
const state: ProviderInstallState = {
  driver,
  operationId: null,
  phase: "idle",
  downloadedBytes: 0,
  totalBytes: null,
  version: null,
  installedVersion: null,
  canRemove: false,
  message: null,
};

function instance(kind = driver, id = instanceId): ProviderInstance {
  return {
    instanceId: id,
    driverKind: kind,
    enabled: false,
    displayName: undefined,
    continuationIdentity: { driverKind: kind, continuationKey: instanceId },
    get orchestrationAdapter(): never {
      throw new Error("Installation must not start a provider session.");
    },
    get snapshot(): never {
      throw new Error("Installation routing must not probe the provider.");
    },
    get textGeneration(): never {
      throw new Error("Installation must not generate text.");
    },
  };
}

const makeHarness = Effect.fn("providerInstallation.test.makeHarness")(function* (
  input: {
    instance?: ProviderInstance;
    others?: ReadonlyArray<ProviderInstance>;
    settings?: Parameters<typeof ServerSettings.layerTest>[0];
    /** The states an install passes through, whoever started it. */
    installStates?: ReadonlyArray<ProviderInstallState>;
  } = {},
) {
  const calls: string[] = [];
  const refreshed = yield* Deferred.make<void>();
  const refreshes = yield* Queue.unbounded<ProviderInstanceId>();
  const observed = yield* Deferred.make<void>();
  const listening = yield* Deferred.make<void>();
  const installationState = yield* SubscriptionRef.make(state);
  let protectedPaths: ReadonlyArray<string> = [];
  const configured = input.instance ?? instance();
  const all = [configured, ...(input.others ?? [])];
  const refreshedInstances: ProviderInstanceId[] = [];
  let watches = 0;
  let operations = 0;
  const dependencies = Layer.mergeAll(
    ServerSettings.layerTest(input.settings),
    Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
      getInstance: (id) => Effect.succeed(all.find((entry) => entry.instanceId === id)),
      listInstances: Effect.succeed(all),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      refreshInstance: (id) =>
        Effect.sync(() => {
          calls.push("refresh");
          refreshedInstances.push(id);
          return [];
        }).pipe(
          Effect.tap(() => Deferred.succeed(refreshed, undefined)),
          Effect.tap(() => Queue.offer(refreshes, id)),
        ),
    }),
    Layer.mock(CodexInstallation.CodexInstallation)({
      managedDirectory: "/unused-managed-codex",
      start: Effect.sync(() => {
        calls.push("codex-start");
        return { ...state, driver: ProviderDriverKind.make("codex") };
      }),
      cancel: () =>
        Effect.sync(() => {
          calls.push("codex-cancel");
          return { ...state, driver: ProviderDriverKind.make("codex") };
        }),
      state: Effect.succeed({ ...state, driver: ProviderDriverKind.make("codex") }),
      changes: Stream.succeed({ ...state, driver: ProviderDriverKind.make("codex") }),
      checkForUpdate: Effect.void,
      remove: (paths) =>
        Effect.sync(() => {
          protectedPaths = paths ?? [];
          calls.push("codex-remove");
        }),
    }),
    Layer.mock(AntigravityInstallation.AntigravityInstallation)({
      managedDirectory: "/unused-managed-runtime",
      checkForUpdate: Effect.void,
      invalidateUpdateCheck: Effect.void,
      // A start during a running install joins it; a later one starts the next operation.
      start: SubscriptionRef.modify(installationState, (current) => {
        calls.push("start");
        const started =
          current.phase === "downloading"
            ? current
            : { ...state, operationId: `install-${++operations}`, phase: "downloading" as const };
        return [started, started];
      }),
      cancel: () =>
        Effect.sync(() => {
          calls.push("cancel");
          return state;
        }),
      state: Effect.succeed(state),
      changes: input.installStates
        ? Stream.fromIterable(input.installStates).pipe(
            Stream.onStart(
              Effect.sync(() => {
                watches++;
              }),
            ),
            Stream.tap(() => Deferred.succeed(listening, undefined)),
            Stream.ensuring(Deferred.succeed(observed, undefined)),
          )
        : all.some((entry) => entry.refreshModels)
          ? SubscriptionRef.changes(installationState).pipe(
              Stream.onStart(
                Effect.sync(() => {
                  watches++;
                }),
              ),
              Stream.tap(() => Deferred.succeed(listening, undefined)),
              Stream.ensuring(Deferred.succeed(observed, undefined)),
            )
          : Stream.succeed(state),
      remove: (paths) =>
        Effect.sync(() => {
          protectedPaths = paths ?? [];
          calls.push("remove");
        }),
    }),
  );
  const context = yield* Layer.build(ProviderInstallation.layer.pipe(Layer.provide(dependencies)));
  const connect = Effect.service(ProviderInstallation.ProviderInstallation).pipe(
    Effect.provide(context),
  );
  const router = yield* connect;
  return {
    router,
    connect,
    listening,
    calls,
    refreshed,
    refreshes,
    watches: () => watches,
    observed,
    installationState,
    refreshedInstances,
    protectedPaths: () => protectedPaths,
  };
});

const installed = (operationId: string, phase: ProviderInstallState["phase"]) => ({
  ...state,
  operationId,
  phase,
  installedVersion: phase === "succeeded" ? "1.5.8" : null,
});

describe("provider installation routing", () => {
  it.effect.each([
    { phase: "succeeded", enabled: true, checkFails: false, expectedChecks: 1 },
    { phase: "succeeded", enabled: true, checkFails: true, expectedChecks: 1 },
    { phase: "succeeded", enabled: false, checkFails: false, expectedChecks: 0 },
    { phase: "cancelled", enabled: true, checkFails: false, expectedChecks: 0 },
    { phase: "failed", enabled: true, checkFails: false, expectedChecks: 0 },
  ] as const)(
    "checks account access once after an installation is $phase, enabled=$enabled, checkFails=$checkFails",
    ({ phase, enabled, checkFails, expectedChecks }) =>
      Effect.gen(function* () {
        let checks = 0;
        // No client starts this install: the provider update flow runs the installer itself.
        const harness = yield* makeHarness({
          installStates: [
            installed("install-1", "downloading"),
            installed("install-1", phase),
            { ...installed("install-1", phase), version: "1.5.8" },
          ],
          instance: Object.assign(instance(), {
            enabled,
            refreshModels: () =>
              Effect.sync(() => {
                checks++;
              }).pipe(
                Effect.andThen(
                  checkFails
                    ? Effect.fail(
                        new ProviderDriverError({
                          driver,
                          instanceId,
                          detail: "Sign in required.",
                        }),
                      )
                    : Effect.void,
                ),
              ),
          }),
        });
        yield* Deferred.await(harness.observed);
        if (expectedChecks > 0) yield* Queue.takeN(harness.refreshes, expectedChecks);
        assert.strictEqual(checks, expectedChecks);
        assert.deepEqual(harness.calls, expectedChecks > 0 ? ["refresh"] : []);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "checks every enabled instance on the managed runtime once, the one that started the install first",
    () =>
      Effect.gen(function* () {
        const checked: string[] = [];
        const managed = (id: string, enabled: boolean) =>
          Object.assign(instance(driver, ProviderInstanceId.make(id)), {
            enabled,
            refreshModels: () =>
              Effect.sync(() => {
                checked.push(id);
              }),
          });
        const work = managed("antigravity_work", true);
        const personal = managed("antigravity_personal", true);
        const harness = yield* makeHarness({
          // The disabled default instance is listed first, as server.getConfig lists it.
          instance: managed("antigravity", false),
          // Deleted from settings, but the registry has not retired it yet.
          others: [
            managed("antigravity_custom", true),
            managed("antigravity_old", true),
            work,
            personal,
          ],
          settings: {
            providerInstances: {
              [ProviderInstanceId.make("antigravity_custom")]: {
                driver,
                config: { binaryPath: "/external/agy" },
              },
              [work.instanceId]: { driver },
              [personal.instanceId]: { driver },
            },
          },
        });
        yield* Effect.gen(function* () {
          const first = yield* harness.connect;
          const second = yield* harness.connect;
          yield* Effect.all(
            [first.start({ instanceId: personal.instanceId }), second.start({ instanceId })],
            { concurrency: "unbounded" },
          );
          yield* Deferred.await(harness.listening);
        }).pipe(Effect.scoped);
        yield* SubscriptionRef.set(harness.installationState, installed("install-1", "succeeded"));
        yield* Queue.takeN(harness.refreshes, 2);
        assert.deepEqual(checked, [personal.instanceId, work.instanceId]);
        assert.deepEqual(harness.refreshedInstances, [personal.instanceId, work.instanceId]);
        assert.strictEqual(harness.watches(), 1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("checks every enabled instance on the managed runtime after each install", () =>
    Effect.gen(function* () {
      const checked: string[] = [];
      const managed = (id: string, enabled: boolean) =>
        Object.assign(instance(driver, ProviderInstanceId.make(id)), {
          enabled,
          refreshModels: () =>
            Effect.sync(() => {
              checked.push(id);
            }),
        });
      const work = managed("antigravity_work", true);
      const personal = managed("antigravity_personal", true);
      const harness = yield* makeHarness({
        // The disabled default instance is listed first, as server.getConfig lists it.
        instance: managed("antigravity", false),
        others: [managed("antigravity_custom", true), work, personal],
        settings: {
          providerInstances: {
            [ProviderInstanceId.make("antigravity_custom")]: {
              driver,
              config: { binaryPath: "/external/agy" },
            },
            [work.instanceId]: { driver },
            [personal.instanceId]: { driver },
          },
        },
      });
      yield* Deferred.await(harness.listening);
      for (const operationId of ["install-1", "install-2"]) {
        yield* SubscriptionRef.set(harness.installationState, installed(operationId, "succeeded"));
        yield* Queue.takeN(harness.refreshes, 2);
      }
      const eachInstall = [work.instanceId, personal.instanceId];
      assert.deepEqual(checked, [...eachInstall, ...eachInstall]);
      assert.deepEqual(harness.refreshedInstances, [...eachInstall, ...eachInstall]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { ending: "interrupted", probe: Effect.failCause(Cause.interrupt()) },
    { ending: "defective", probe: Effect.die(new Error("probe crashed")) },
  ])("checks the next instance when one model check is $ending", ({ probe }) =>
    Effect.gen(function* () {
      const checked: string[] = [];
      const personal = Object.assign(
        instance(driver, ProviderInstanceId.make("antigravity_personal")),
        {
          enabled: true,
          refreshModels: () =>
            Effect.sync(() => {
              checked.push("antigravity_personal");
            }),
        },
      );
      const harness = yield* makeHarness({
        // Signed out or disabled while its check runs.
        instance: Object.assign(instance(), { enabled: true, refreshModels: () => probe }),
        others: [personal],
        settings: { providerInstances: { [personal.instanceId]: { driver } } },
      });
      yield* harness.router.start({ instanceId });
      yield* SubscriptionRef.set(harness.installationState, {
        ...state,
        operationId: "install-1",
        phase: "succeeded",
      });
      assert.deepEqual(yield* Queue.takeN(harness.refreshes, 2), [instanceId, personal.instanceId]);
      assert.deepEqual(checked, ["antigravity_personal"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a newer install's model list is not overwritten by an older install's check", () =>
    Effect.gen(function* () {
      const olderCheckStarted = yield* Deferred.make<void>();
      const releaseOlderCheck = yield* Deferred.make<void>();
      const olderCheckEnded = yield* Deferred.make<void>();
      const published: string[] = [];
      let checks = 0;
      const harness = yield* makeHarness({
        instance: Object.assign(instance(), {
          enabled: true,
          refreshModels: () =>
            Effect.suspend(() =>
              ++checks === 1
                ? Deferred.succeed(olderCheckStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseOlderCheck)),
                    Effect.andThen(Effect.sync(() => published.push("install-1"))),
                    Effect.ensuring(Deferred.succeed(olderCheckEnded, undefined)),
                  )
                : Effect.sync(() => published.push("install-2")),
            ),
        }),
      });
      for (const operationId of ["install-1", "install-2"]) {
        const started = yield* harness.router.start({ instanceId });
        assert.strictEqual(started.operationId, operationId);
        yield* SubscriptionRef.set(harness.installationState, {
          ...state,
          operationId,
          phase: "succeeded",
        });
        if (operationId === "install-1") yield* Deferred.await(olderCheckStarted);
      }
      yield* Queue.take(harness.refreshes);
      yield* Deferred.succeed(releaseOlderCheck, undefined);
      yield* Deferred.await(olderCheckEnded);
      assert.deepEqual(published, ["install-2"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps external installs manual without hiding shared install status", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        settings: {
          providerInstances: {
            [ProviderInstanceId.make("antigravity")]: {
              driver: ProviderDriverKind.make("antigravity"),
              config: { binaryPath: "/external/agy" },
            },
          },
        },
      });
      const start = yield* Effect.flip(harness.router.start({ instanceId }));
      const remove = yield* Effect.flip(harness.router.remove({ instanceId }));
      assert.include(start.detail, "custom executable");
      assert.include(remove.detail, "custom executable");
      const observed = yield* Stream.runCollect(harness.router.subscribe({ instanceId }));
      assert.deepEqual(Array.from(observed), [state]);
      assert.deepEqual(harness.calls, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("protects another instance's binary found through its own PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "oni-provider-install-route-",
      });
      const binary = platform === "win32" ? "agy-test.exe" : "agy-test";
      const executable = path.join(directory, binary);
      yield* fs.writeFileString(executable, "test");
      yield* fs.chmod(executable, 0o755);
      const other = ProviderInstanceId.make("antigravity-work");
      const harness = yield* makeHarness({
        settings: {
          providerInstances: {
            [other]: {
              driver,
              config: { binaryPath: binary },
              environment: [{ name: "PATH", value: directory, sensitive: false }],
            },
            [ProviderInstanceId.make("antigravity-home")]: {
              driver,
              config: { binaryPath: "~/agy-home" },
            },
          },
        },
      });
      yield* harness.router
        .remove({ instanceId })
        .pipe(Effect.provideService(HostProcess.HomeDirectory, directory));
      assert.include(harness.protectedPaths(), executable);
      assert.include(harness.protectedPaths(), path.join(directory, "agy-home"));
      assert.deepEqual(harness.calls, ["remove", "refresh"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
