import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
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
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as ModelManifest from "./ModelManifest.ts";
import { ProviderDriverError } from "@onicode/provider-core/server/errors";
import type { ProviderInstance } from "@onicode/provider-core/server/driver";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as VendorCliInstallation from "./VendorCliInstallation.ts";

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
    /** A managed Antigravity runtime is on disk. */
    managedRuntime?: boolean;
    /** A compatible `agy` resolves on PATH. */
    agyOnPath?: boolean;
    /** Operation ids the vendor service owns. */
    vendorOperations?: ReadonlyArray<string>;
    /** The vendor service's current phase. */
    vendorPhase?: ProviderInstallState["phase"] | undefined;
  } = {},
) {
  const calls: string[] = [];
  const refreshed = yield* Deferred.make<void>();
  const refreshes = yield* Queue.unbounded<ProviderInstanceId>();
  const vendorStarts: VendorCliInstallation.VendorCliInstallInput[] = [];
  const observed = yield* Deferred.make<void>();
  const listening = yield* Deferred.make<void>();
  const installationState = yield* SubscriptionRef.make(state);
  let protectedPaths: ReadonlyArray<string> = [];
  const configured = input.instance ?? instance();
  const all = [configured, ...(input.others ?? [])];
  const refreshedInstances: ProviderInstanceId[] = [];
  let watches = 0;
  let operations = 0;
  const installationInfra = Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "oni-provider-install-route-test-" }),
    ModelManifest.layerTest,
    Layer.succeed(HostProcess.Environment, {}),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Installation routing tests must not make HTTP requests.")),
    ),
    NodeCrypto.layer,
  );
  const dependencies = Layer.mergeAll(
    ServerSettings.layerTest(input.settings),
    Layer.effect(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      Effect.gen(function* () {
        const changes = yield* PubSub.unbounded<void>();
        return ProviderInstanceRegistry.ProviderInstanceRegistry.of({
          getInstance: (id) => Effect.succeed(all.find((entry) => entry.instanceId === id)),
          listInstances: Effect.succeed(all),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.fromPubSub(changes),
          subscribeChanges: PubSub.subscribe(changes),
        });
      }),
    ),
    Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        return ProviderRegistry.ProviderRegistry.of({
          ...registry,
          refreshInstance: (id) =>
            Effect.sync(() => {
              calls.push("refresh");
              refreshedInstances.push(id);
              return [];
            }).pipe(
              Effect.tap(() => Deferred.succeed(refreshed, undefined)),
              Effect.tap(() => Queue.offer(refreshes, id)),
            ),
        });
      }),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
    Layer.succeed(
      VendorCliInstallation.VendorCliInstallation,
      VendorCliInstallation.VendorCliInstallation.of({
        start: (installInput) =>
          Effect.sync(() => {
            calls.push(`vendor-start:${installInput.driver}`);
            vendorStarts.push(installInput);
            return { ...state, driver: ProviderDriverKind.make(installInput.driver) };
          }),
        cancel: (vendorDriver, operationId) =>
          input.vendorOperations?.includes(operationId)
            ? Effect.sync(() => {
                calls.push(`vendor-cancel:${vendorDriver}`);
                return { ...state, driver: ProviderDriverKind.make(vendorDriver) };
              })
            : Effect.fail(
                new VendorCliInstallation.VendorCliInstallationError({
                  driver: vendorDriver,
                  operation: "cancel",
                  detail: "This installation is no longer current.",
                }),
              ),
        state: (vendorDriver) =>
          Effect.succeed({
            ...state,
            driver: ProviderDriverKind.make(vendorDriver),
            phase: input.vendorPhase ?? "idle",
          }),
        changes: (vendorDriver) =>
          Stream.succeed({ ...state, driver: ProviderDriverKind.make(vendorDriver) }),
      }),
    ),
    Layer.effect(
      CodexInstallation.CodexInstallation,
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const base = yield* CodexInstallation.makeCodexInstallation({ baseDir: config.baseDir });
        return CodexInstallation.CodexInstallation.of({
          ...base,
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
          remove: (paths) =>
            Effect.sync(() => {
              protectedPaths = paths ?? [];
              calls.push("codex-remove");
            }),
        });
      }),
    ).pipe(Layer.provide(installationInfra)),
    Layer.effect(
      AntigravityInstallation.AntigravityInstallation,
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const base = yield* AntigravityInstallation.makeAntigravityInstallation({
          baseDir: config.baseDir,
          updateChecksEnabled: Effect.succeed(false),
        });
        return AntigravityInstallation.AntigravityInstallation.of({
          ...base,
          supported: true,
          // A start during a running install joins it; a later one starts the next operation.
          start: SubscriptionRef.modify(installationState, (current) => {
            calls.push("start");
            const started =
              current.phase === "downloading"
                ? current
                : {
                    ...state,
                    operationId: `install-${++operations}`,
                    phase: "downloading" as const,
                  };
            return [started, started];
          }),
          cancel: () =>
            Effect.sync(() => {
              calls.push("cancel");
              return state;
            }),
          state: Effect.succeed({ ...state, canRemove: input.managedRuntime ?? false }),
          resolveCompatiblePath: () =>
            Effect.succeed(
              input.agyOnPath
                ? {
                    executablePath: "/usr/local/bin/agy",
                    source: "path" as const,
                    version: "1.0.0",
                    managedVersionDirectory: null,
                  }
                : null,
            ),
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
              : Stream.succeed(state).pipe(Stream.ensuring(Deferred.succeed(observed, undefined))),
          remove: (paths) =>
            Effect.sync(() => {
              protectedPaths = paths ?? [];
              calls.push("remove");
            }),
        });
      }),
    ).pipe(Layer.provide(installationInfra)),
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
    vendorStarts,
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
          managedRuntime: true,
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
        managedRuntime: true,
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

  it.effect.each([
    { kind: "claudeAgent", config: {}, expected: "vendor-start:claudeAgent" },
    { kind: "claudeAgent", config: { binaryPath: "claude" }, expected: "vendor-start:claudeAgent" },
    { kind: "codex", config: {}, expected: "vendor-start:codex" },
    { kind: "codex", config: { setupMode: "existing" }, expected: "vendor-start:codex" },
    { kind: "codex", config: { setupMode: "managed" }, expected: "codex-start" },
    { kind: "antigravity", config: {}, expected: "vendor-start:antigravity" },
    // Settings' Update and Reinstall keep maintaining a managed runtime that is already there.
    { kind: "antigravity", config: {}, managedRuntime: true, expected: "start" },
    // A runtime the running vendor install's fallback just made does not take the request over.
    {
      kind: "antigravity",
      config: {},
      managedRuntime: true,
      vendorPhase: "downloading",
      expected: "vendor-start:antigravity",
    },
    // Settings' Install managed runtime next to a compatible `agy` on PATH, which the script would keep.
    { kind: "antigravity", config: {}, agyOnPath: true, expected: "start" },
  ] as const)(
    "installs $kind with $config through $expected",
    ({ kind, config, managedRuntime, agyOnPath, vendorPhase, expected }) =>
      Effect.gen(function* () {
        const id = ProviderInstanceId.make(kind);
        const harness = yield* makeHarness({
          managedRuntime: managedRuntime === true,
          agyOnPath: agyOnPath === true,
          vendorPhase,
          instance: instance(ProviderDriverKind.make(kind), id),
          settings: {
            providerInstances: { [id]: { driver: ProviderDriverKind.make(kind), config } },
          },
        });
        yield* harness.router.start({ instanceId: id });
        assert.deepEqual(harness.calls, [expected]);
        // Only Antigravity has a fallback, and it is the managed runtime.
        assert.strictEqual(
          harness.vendorStarts[0]?.fallback !== undefined,
          expected === "vendor-start:antigravity",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { operationId: "vendor-1", expected: "vendor-cancel:antigravity" },
    { operationId: "install-1", expected: "cancel" },
  ])("cancels Antigravity operation $operationId through $expected", ({ operationId, expected }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ vendorOperations: ["vendor-1"] });
      yield* harness.router.cancel({ instanceId, operationId });
      assert.deepEqual(harness.calls, [expected]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { kind: "claudeAgent", binaryPath: "/opt/claude/bin/claude" },
    { kind: "codex", binaryPath: "~/bin/codex" },
  ])("refuses to install $kind over a custom executable", ({ kind, binaryPath }) =>
    Effect.gen(function* () {
      const id = ProviderInstanceId.make(kind);
      const harness = yield* makeHarness({
        instance: instance(ProviderDriverKind.make(kind), id),
        settings: {
          providerInstances: {
            [id]: { driver: ProviderDriverKind.make(kind), config: { binaryPath } },
          },
        },
      });
      const error = yield* Effect.flip(harness.router.start({ instanceId: id }));
      assert.include(error.detail, "custom executable");
      assert.deepEqual(harness.calls, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
