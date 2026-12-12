// oxlint-disable effecttsgo/effect-fn-opportunity -- oracle history driver builds plain step thunks rather than traced spans
// Driver for TabRegistry.oracle.test.ts: runs tab lifecycle histories against the real TabRegistry
// across panel, isolated, and personal lanes using an in-memory SecureFs and FakeCdp transports.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import { TestClock } from "effect/testing";

import * as CdpClient from "../cdp/CdpClient.ts";
import { CdpSession } from "../cdp/CdpSession.ts";
import { stringAt } from "../cdp/json.ts";
import * as Behavior from "../core/Behavior.ts";
import * as LaunchFacts from "../core/LaunchFacts.ts";
import * as ObuPaths from "../core/ObuPaths.ts";
import * as Rng from "../core/Rng.ts";
import * as SecureFs from "../core/SecureFs.ts";
import * as WorkerConfig from "../core/WorkerConfig.ts";
import * as InputDispatcher from "../input/InputDispatcher.ts";
import * as LaneRuntime from "../lanes/LaneRuntime.ts";
import * as LocatorBridge from "../locator/LocatorBridge.ts";
import * as Page from "../page/Page.ts";
import { ObuWorkerError } from "../rpc/errors.ts";
import * as FakeCdp from "../testing/FakeCdp.ts";
import * as TabRegistry from "./TabRegistry.ts";

export type LaneKind = "panel" | "isolated" | "personal";
export type UrlPriority = "web" | "blank" | "devtools";

export type Step =
  | { readonly op: "registerExternalTab"; readonly priority: UrlPriority }
  | { readonly op: "openOwnedTab" }
  | { readonly op: "switchTab"; readonly target: number | "active" }
  | { readonly op: "externalCloseTab"; readonly index: number }
  | { readonly op: "closeTab"; readonly index: number }
  | { readonly op: "closeOwnTabs"; readonly forget: boolean }
  | { readonly op: "listTabs" };

export interface History {
  readonly lane: LaneKind;
  readonly initialExternalCount: number;
  readonly steps: ReadonlyArray<Step>;
}

export interface StepObservation {
  readonly op: Step["op"];
  readonly result: string;
  readonly listed: ReadonlyArray<{ readonly id: string; readonly active: boolean }> | null;
  readonly activeTabId: string | undefined;
  readonly leadTabId: string | undefined;
  readonly cachedCount: number;
  readonly liveTargetIds: ReadonlyArray<string>;
  readonly staleLeadHandle: boolean;
  readonly returnedStaleHandle: boolean;
}

export interface TabRegistryOracleObservation {
  readonly snapshots: ReadonlyArray<StepObservation>;
  readonly closedByCloseOwnTabs: ReadonlyArray<string>;
  readonly externalIds: ReadonlyArray<string>;
  readonly finalLiveIds: ReadonlyArray<string>;
}

const urlForPriority = (priority: UrlPriority, seq: number): string => {
  switch (priority) {
    case "web":
      return `https://ext-${seq}.example.test`;
    case "blank":
      return "about:blank";
    case "devtools":
      return "devtools://devtools/bundled/inspector.html";
  }
};

const makeMemoryFsLayer = () => {
  const files = new Map<string, Uint8Array>();
  const service = SecureFs.SecureFs.of({
    createDirAll: () => Effect.void,
    writeFile: (path, data) =>
      Effect.sync(() => {
        files.set(
          path,
          typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data),
        );
      }),
    createExclusive: () => Effect.void,
    readFileNoFollow: (path) =>
      Effect.suspend(() => {
        const hit = files.get(path);
        return hit === undefined
          ? Effect.fail(
              new SecureFs.SecureFsError({
                operation: "read",
                path,
                code: "ENOENT",
                detail: "not found",
              }),
            )
          : Effect.succeed(hit);
      }),
    lstat: () => Effect.undefined,
    stat: () => Effect.undefined,
    readDir: () => Effect.succeed([]),
    remove: (path) =>
      Effect.sync(() => {
        files.delete(path);
      }),
    rename: () => Effect.void,
    realPath: (path) => Effect.succeed(path),
    validateDirAncestors: () => Effect.void,
  });
  return Layer.succeed(SecureFs.SecureFs, service);
};

// Untraced: lightweight CDP mock for Page.attach inside oracle runs.
const makeFakePageTransport = Effect.fnUntraced(function* (url: string) {
  let worlds = 0;
  const fake = yield* FakeCdp.make((request) => {
    switch (request.method) {
      case "Page.getFrameTree":
        return Effect.succeed(
          FakeCdp.reply({ frameTree: { frame: { id: "F1", loaderId: "L1", url } } }),
        );
      case "Page.createIsolatedWorld": {
        worlds += 1;
        return Effect.succeed(FakeCdp.reply({ executionContextId: worlds }));
      }
      case "Runtime.evaluate": {
        if (request.params.contextId !== undefined) {
          return Effect.succeed(
            FakeCdp.reply({ result: { objectId: `world-${String(request.params.contextId)}` } }),
          );
        }
        const expr = stringAt(request.params, "expression") ?? "";
        if (expr === "document.readyState") {
          return Effect.succeed(FakeCdp.reply({ result: { value: "complete" } }));
        }
        if (expr.includes("navigator.userAgent")) {
          return Effect.succeed(
            FakeCdp.reply({
              result: { value: { ua: "Mozilla/5.0 Chrome/131.0.0.0", webdriver: false } },
            }),
          );
        }
        return Effect.succeed(FakeCdp.reply({ result: { value: null } }));
      }
      case "Runtime.callFunctionOn":
        return Effect.succeed(FakeCdp.reply({ result: { value: null } }));
      default:
        return Effect.succeed(FakeCdp.reply());
    }
  });
  const client = yield* CdpClient.make(fake.transport);
  return { fake, client, session: CdpSession.root(client) };
});

const runHistory = Effect.fn("TabRegistryOracle.runHistory")(function* (history: History) {
  let targets: Array<LaneRuntime.LaneTarget> = [];
  const knownIds: Array<string> = [];
  const externalIds: Array<string> = [];
  const fakes = new Map<string, FakeCdp.FakeCdp>();
  const closedByCloseOwnTabs: Array<string> = [];
  let inCloseOwnTabs = false;
  let extSeq = 0;
  let ownSeq = 0;

  for (let i = 0; i < history.initialExternalCount; i += 1) {
    extSeq += 1;
    const id = `ext-${extSeq}`;
    targets.push({
      id,
      url: `https://user-${extSeq}.example.test`,
      title: `User ${extSeq}`,
      own: false,
    });
    knownIds.push(id);
    externalIds.push(id);
  }

  const isAttached = history.lane !== "isolated";
  const workerLane = history.lane === "isolated" ? "agent" : "real";

  const laneLayer = Layer.succeed(
    LaneRuntime.LaneRuntime,
    LaneRuntime.LaneRuntime.of({
      target: history.lane,
      lane: workerLane,
      stealth: false,
      attached: () => isAttached,
      beforeUnloadHandledByHost: history.lane === "panel",
      isLaunched: () => true,
      endpointKey: () => history.lane,
      flatpakStagingDir: () => undefined,
      ensure: Effect.succeed({ launched: true, relaunched: false, attached: isAttached }),
      listTargets: Effect.sync(() => [...targets]),
      // Untraced: test lane connection factory inside TabRegistry.attachTarget span.
      connect: Effect.fnUntraced(function* (targetId: string) {
        const match = targets.find((candidate) => candidate.id === targetId);
        if (match === undefined) {
          return yield* new ObuWorkerError({
            code: "TAB_NOT_FOUND",
            message: `no tab ${targetId}`,
            dispatched: "no",
          });
        }
        const { fake, client, session } = yield* makeFakePageTransport(match.url);
        fakes.set(targetId, fake);
        return { targetId, client, session };
      }),
      openTarget: (url) =>
        Effect.sync(() => {
          ownSeq += 1;
          const target: LaneRuntime.LaneTarget = {
            id: `own-${ownSeq}`,
            url,
            title: "",
            own: true,
          };
          targets.push(target);
          knownIds.push(target.id);
          return target;
        }),
      closeTarget: (targetId) =>
        Effect.sync(() => {
          if (inCloseOwnTabs) closedByCloseOwnTabs.push(targetId);
          fakes.get(targetId)?.close();
          fakes.delete(targetId);
          const before = targets.length;
          targets = targets.filter((candidate) => candidate.id !== targetId);
          return targets.length < before;
        }),
      pageHooks: () => ({}),
      tick: () => Effect.succeed({ resetTabs: false, snapshotLogins: false }),
      shutdown: Effect.void,
      cdpStats: () => ({ lagged: 0, shrunk: 0 }),
    }),
  );

  const configLayer = WorkerConfig.layer(
    {
      protocol: 2,
      buildHash: "oracle-hash",
      home: "/tmp/obu-tabs-oracle",
      sessionName: "oracle-session",
      target: history.lane,
      noActivate: true,
    },
    {},
  );
  const pathsLayer = Layer.succeed(
    ObuPaths.ObuPaths,
    ObuPaths.pathsUnder("/tmp/obu-tabs-oracle", "oracle-session"),
  );
  const behaviorLayer = Layer.succeed(
    Behavior.Behavior,
    Behavior.Behavior.of({ profile: Behavior.generateProfile(11n) }),
  );
  const base = Layer.mergeAll(
    Rng.layerSeeded(11n),
    behaviorLayer,
    makeMemoryFsLayer(),
    configLayer,
    pathsLayer,
    LaunchFacts.layer,
    LocatorBridge.layer,
    laneLayer,
  );
  const inputLayer = InputDispatcher.layer.pipe(Layer.provideMerge(base));
  const pageLayer = Page.layer.pipe(Layer.provideMerge(inputLayer));
  const fullLayer = TabRegistry.layer.pipe(Layer.provideMerge(pageLayer));

  const scope = yield* Scope.make();
  const context = yield* Layer.buildWithScope(fullLayer, scope);
  const registry = Context.get(context, TabRegistry.TabRegistry);

  const snapshots: Array<StepObservation> = [];

  for (const step of history.steps) {
    let result = "ok";
    let listed: ReadonlyArray<{ readonly id: string; readonly active: boolean }> | null = null;
    let returnedStaleHandle = false;

    switch (step.op) {
      case "registerExternalTab": {
        extSeq += 1;
        const id = `ext-${extSeq}`;
        targets.push({
          id,
          url: urlForPriority(step.priority, extSeq),
          title: `Ext ${extSeq}`,
          own: false,
        });
        knownIds.push(id);
        externalIds.push(id);
        result = `registered:${id}`;
        break;
      }
      case "openOwnedTab": {
        const res = yield* Effect.result(registry.openTab());
        result = Result.isSuccess(res) ? `opened:${res.success.id}` : `err:${res.failure.code}`;
        break;
      }
      case "switchTab": {
        if (step.target === "active") {
          const res = yield* Effect.result(registry.resolve());
          if (Result.isSuccess(res)) {
            if (res.success.page.isClosed()) returnedStaleHandle = true;
            result = `resolved:${res.success.id}`;
          } else {
            result = `err:${res.failure.code}`;
          }
        } else if (knownIds.length === 0) {
          result = "noop";
        } else {
          const id = knownIds[step.target % knownIds.length]!;
          const res = yield* Effect.result(registry.resolve(id));
          if (Result.isSuccess(res)) {
            if (res.success.page.isClosed()) returnedStaleHandle = true;
            result = `resolved:${res.success.id}`;
          } else {
            result = `err:${res.failure.code}`;
          }
        }
        break;
      }
      case "externalCloseTab": {
        if (targets.length === 0) {
          result = "noop";
        } else {
          const victim = targets[step.index % targets.length]!;
          fakes.get(victim.id)?.close();
          fakes.delete(victim.id);
          targets = targets.filter((candidate) => candidate.id !== victim.id);
          result = `ext-closed:${victim.id}`;
        }
        break;
      }
      case "closeTab": {
        if (knownIds.length === 0) {
          result = "noop";
        } else {
          const id = knownIds[step.index % knownIds.length]!;
          const res = yield* Effect.result(registry.closeTab(id));
          result = Result.isSuccess(res) ? `closed:${id}` : `err:${res.failure.code}`;
        }
        break;
      }
      case "closeOwnTabs": {
        inCloseOwnTabs = true;
        const res = yield* Effect.result(registry.closeOwnTabs(step.forget));
        inCloseOwnTabs = false;
        result = Result.isSuccess(res)
          ? `closedOwn:${res.success.closed}:${res.success.kept.length}`
          : `err:${res.failure.code}`;
        break;
      }
      case "listTabs": {
        const res = yield* Effect.result(registry.listTabs);
        if (Result.isSuccess(res)) {
          listed = res.success.map((tab) => ({ id: tab.id, active: tab.active }));
          result = `listed:${res.success.length}`;
        } else {
          result = `err:${res.failure.code}`;
        }
        break;
      }
    }

    const lead = registry.leadTab();
    snapshots.push({
      op: step.op,
      result,
      listed,
      activeTabId: registry.activeTabId(),
      leadTabId: registry.leadTabId(),
      cachedCount: registry.count(),
      liveTargetIds: targets.map((target) => target.id),
      staleLeadHandle: lead !== undefined && lead.page.isClosed(),
      returnedStaleHandle,
    });
  }

  yield* Scope.close(scope, Exit.void);

  return {
    snapshots,
    closedByCloseOwnTabs,
    externalIds,
    finalLiveIds: targets.map((target) => target.id),
  } satisfies TabRegistryOracleObservation;
}, Effect.provide(TestClock.layer()));

/** Runs one TabRegistry lifecycle history across panel, isolated, or personal lane. */
export const runTabRegistryHistory = (history: History): Promise<TabRegistryOracleObservation> =>
  Effect.runPromise(runHistory(history));
