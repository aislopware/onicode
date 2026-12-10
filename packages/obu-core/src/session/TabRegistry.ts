import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { pagePriority } from "../cdp/discovery.ts";
import { toObuWorkerError } from "../cdp/errors.ts";
import * as ObuPaths from "../core/ObuPaths.ts";
import * as SecureFs from "../core/SecureFs.ts";
import * as WorkerConfig from "../core/WorkerConfig.ts";
import * as LaneRuntime from "../lanes/LaneRuntime.ts";
import {
  type AgentTabRecord,
  OWN_TAB_CAP,
  forgetEmptyRecord,
  pruneDeadTabs,
  readAgentTabRecord,
  recordTab,
  removeClosedTabs,
  writeAgentTabRecord,
} from "../page/agentTab.ts";
import { validateNavUrl } from "../page/navigate.ts";
import * as Page from "../page/Page.ts";
import { forgetRefSnapshot } from "../page/refStore.ts";
import { ObuWorkerError } from "../rpc/errors.ts";
import type { TabSummary, WaitUntil } from "../rpc/schemas.ts";

export { OWN_TAB_CAP };

export interface TabHandle {
  readonly id: string;
  readonly page: Page.Page;
  readonly connection: LaneRuntime.LaneConnection;
  readonly scope: Scope.Closeable;
  readonly lock: Semaphore.Semaphore;
  heldModifiers: number;
  readonly withLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly withLockOrCancel: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    cancel?: Deferred.Deferred<void>,
  ) => Effect.Effect<A, E | ObuWorkerError, R>;
}

export interface OpenTabOptions {
  readonly background?: boolean;
  readonly waitUntil?: WaitUntil;
}

export interface CloseOwnTabsOutcome {
  readonly closed: number;
  readonly kept: ReadonlyArray<string>;
}

export class TabRegistry extends Context.Service<
  TabRegistry,
  {
    readonly listTabs: Effect.Effect<ReadonlyArray<typeof TabSummary.Type>, ObuWorkerError>;
    readonly resolve: (tabId?: string) => Effect.Effect<TabHandle, ObuWorkerError>;
    readonly openTab: (
      url?: string,
      options?: OpenTabOptions,
    ) => Effect.Effect<{ readonly id: string }, ObuWorkerError>;
    readonly closeTab: (id: string) => Effect.Effect<void, ObuWorkerError>;
    readonly closeOwnTabs: (forget: boolean) => Effect.Effect<CloseOwnTabsOutcome, ObuWorkerError>;
    readonly clearAll: Effect.Effect<void>;
    readonly activeTabId: () => string | undefined;
    readonly leadTabId: () => string | undefined;
    readonly leadTab: () => TabHandle | undefined;
    readonly count: () => number;
  }
>()("@onicode/obu-core/session/TabRegistry") {}

const makeTabHandle = (
  id: string,
  page: Page.Page,
  connection: LaneRuntime.LaneConnection,
  scope: Scope.Closeable,
): TabHandle => {
  const lock = Semaphore.makeUnsafe(1);
  const withLock = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    lock.withPermits(1)(effect);

  // Untraced: thin lock-acquisition wrapper under caller's span.
  const withLockOrCancel = Effect.fnUntraced(function* <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    cancel?: Deferred.Deferred<void>,
  ) {
    if (cancel === undefined) return yield* withLock(effect);
    let entered = false;
    const body = Effect.suspend(() => {
      entered = true;
      return effect;
    });
    const outcome = yield* Effect.raceFirst(
      withLock(body).pipe(Effect.map((value) => ({ _tag: "ok" as const, value }))),
      Deferred.await(cancel).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            entered ? Effect.never : Effect.succeed({ _tag: "cancelled" as const }),
          ),
        ),
      ),
    );
    if (outcome._tag === "cancelled") {
      return yield* new ObuWorkerError({
        code: "CANCELLED",
        message: "cancelled while waiting for tab lock",
        dispatched: "no",
      });
    }
    return outcome.value;
  });

  return {
    id,
    page,
    connection,
    scope,
    lock,
    heldModifiers: 0,
    withLock,
    withLockOrCancel,
  };
};

const pickBestTarget = (
  targets: ReadonlyArray<LaneRuntime.LaneTarget>,
): LaneRuntime.LaneTarget | undefined => {
  let best: LaneRuntime.LaneTarget | undefined;
  for (const target of targets) {
    if (best === undefined || pagePriority(target.url) < pagePriority(best.url)) {
      best = target;
    }
  }
  return best;
};

const make = Effect.gen(function* () {
  const lane = yield* LaneRuntime.LaneRuntime;
  const pageFactory = yield* Page.PageFactory;
  const paths = yield* ObuPaths.ObuPaths;
  const fs = yield* SecureFs.SecureFs;
  const config = yield* WorkerConfig.WorkerConfig;

  const tabs = new Map<string, TabHandle>();
  const ownIds = new Set<string>();
  let activeId: string | undefined;
  let leadId: string | undefined;
  let recordLoaded = false;

  const provideStorage = <A, E>(
    effect: Effect.Effect<A, E, ObuPaths.ObuPaths | SecureFs.SecureFs>,
  ): Effect.Effect<A, E> =>
    effect.pipe(
      Effect.provideService(ObuPaths.ObuPaths, paths),
      Effect.provideService(SecureFs.SecureFs, fs),
    );

  // Untraced internal storage/lifecycle helpers run under the public TabRegistry spans.
  const loadRecordOnce = Effect.fnUntraced(function* () {
    if (recordLoaded) return;
    recordLoaded = true;
    const record = yield* provideStorage(readAgentTabRecord());
    for (const id of record.own) ownIds.add(id);
    if (activeId === undefined && record.current !== undefined) {
      activeId = record.current;
    }
  });

  const currentRecord = (): AgentTabRecord => ({
    ...(activeId === undefined ? {} : { current: activeId }),
    own: [...ownIds],
  });

  const persistRecord = Effect.fnUntraced(function* () {
    const rec = currentRecord();
    if (rec.current === undefined && rec.own.length === 0) {
      yield* provideStorage(forgetEmptyRecord(rec));
      return true;
    }
    return yield* provideStorage(writeAgentTabRecord(rec));
  });

  const detachCached = Effect.fnUntraced(function* (id: string) {
    const existing = tabs.get(id);
    if (existing === undefined) return;
    tabs.delete(id);
    yield* Scope.close(existing.scope, Exit.void);
  });

  const clearAll = Effect.fn("TabRegistry.clearAll")(function* () {
    const entries = [...tabs.values()];
    tabs.clear();
    activeId = undefined;
    leadId = undefined;
    for (const tab of entries) {
      yield* Scope.close(tab.scope, Exit.void);
    }
  });

  yield* Effect.addFinalizer(() => clearAll());

  const isOwnBrowserRestricted = (): boolean =>
    lane.target === "personal" && lane.attached() && (config.env.endpointPath?.trim() ?? "") === "";

  const refreshTargets = Effect.fn("TabRegistry.refreshTargets")(function* () {
    yield* loadRecordOnce();
    const allTargets = yield* lane.listTargets;
    const liveIds = new Set(allTargets.map((target) => target.id));

    for (const target of allTargets) {
      if (target.own === true) ownIds.add(target.id);
    }

    // Detach cached tabs whose targets disappeared.
    for (const cachedId of Array.from(tabs.keys())) {
      if (!liveIds.has(cachedId)) {
        yield* detachCached(cachedId);
      }
    }

    const pruned = pruneDeadTabs(currentRecord(), liveIds);
    const ownChanged = pruned.own.length !== ownIds.size;
    ownIds.clear();
    for (const id of pruned.own) ownIds.add(id);

    const restricted = isOwnBrowserRestricted();
    const listed = restricted
      ? allTargets.filter((target) => ownIds.has(target.id) || target.id === activeId)
      : allTargets;
    const listedIds = new Set(listed.map((target) => target.id));

    let activeChanged = false;
    if (activeId === undefined || !listedIds.has(activeId)) {
      const nextActive =
        (pruned.current !== undefined && listedIds.has(pruned.current)
          ? pruned.current
          : undefined) ??
        pruned.own.find((id) => listedIds.has(id)) ??
        pickBestTarget(listed)?.id;
      if (nextActive !== activeId) {
        activeId = nextActive;
        activeChanged = true;
      }
    }

    if (leadId === undefined || !listedIds.has(leadId)) {
      leadId = activeId;
    }

    if (ownChanged || activeChanged) {
      yield* persistRecord();
    }

    return { allTargets, listed };
  });

  const attachTarget = Effect.fn("TabRegistry.attachTarget")(function* (
    target: LaneRuntime.LaneTarget,
  ) {
    const existing = tabs.get(target.id);
    if (existing !== undefined && !existing.page.isClosed()) {
      return existing;
    }
    if (existing !== undefined) {
      yield* detachCached(target.id);
    }

    const tabScope = yield* Scope.make();
    const attached = yield* Effect.gen(function* () {
      const connection = yield* lane.connect(target.id, target.wsUrl);
      const hooks = lane.pageHooks(connection);
      const page = yield* pageFactory
        .attach(connection.session, {
          lane: lane.lane,
          attached: lane.attached(),
          stealth: lane.stealth,
          beforeUnloadHandledByHost: lane.beforeUnloadHandledByHost,
          targetId: target.id,
          ...(connection.browserClient === undefined
            ? {}
            : { browserClient: connection.browserClient }),
          ...(connection.browserContextId === undefined
            ? {}
            : { browserContextId: connection.browserContextId }),
          hooks,
        })
        .pipe(Effect.mapError((error) => toObuWorkerError(error, "no")));
      return { connection, page };
    }).pipe(
      Scope.provide(tabScope),
      Effect.onError(() => Scope.close(tabScope, Exit.void)),
    );

    const handle = makeTabHandle(target.id, attached.page, attached.connection, tabScope);
    tabs.set(target.id, handle);
    if (activeId === undefined) activeId = target.id;
    if (leadId === undefined) leadId = activeId;
    return handle;
  });

  const listTabs: Effect.Effect<ReadonlyArray<typeof TabSummary.Type>, ObuWorkerError> = Effect.gen(
    function* () {
      const { listed } = yield* refreshTargets();
      return listed.map((target) => {
        const cached = tabs.get(target.id);
        const url = target.url.length > 0 ? target.url : (cached?.page.state.model.url ?? "");
        const title =
          target.title.length > 0 ? target.title : (cached?.page.state.model.title ?? "");
        return {
          id: target.id,
          url,
          title,
          active: target.id === activeId,
        };
      });
    },
  ).pipe(Effect.withSpan("TabRegistry.listTabs"));

  const openTab = Effect.fn("TabRegistry.openTab")(function* (
    rawUrl?: string,
    options?: OpenTabOptions,
  ) {
    const trimmed = rawUrl?.trim() ?? "";
    let navUrl: string | undefined;
    if (trimmed.length > 0 && trimmed.toLowerCase() !== "about:blank") {
      const validated = validateNavUrl(trimmed);
      if (Result.isFailure(validated)) {
        return yield* new ObuWorkerError({
          code: "BAD_ARGUMENT",
          message: validated.failure.message,
          dispatched: "no",
        });
      }
      navUrl = validated.success;
    }

    yield* refreshTargets();
    if (ownIds.size >= OWN_TAB_CAP) {
      return yield* new ObuWorkerError({
        code: "BAD_ARGUMENT",
        message: `own tab limit (${OWN_TAB_CAP}) reached; close a tab before opening another`,
        dispatched: "no",
      });
    }

    const leadAttachId = leadId !== undefined ? tabs.get(leadId)?.connection.attachId : undefined;
    const created = yield* lane.openTarget("about:blank", {
      background: options?.background ?? true,
      ...(leadAttachId === undefined ? {} : { attachId: leadAttachId }),
    });

    const prevRecord = currentRecord();
    const nextRec = recordTab(prevRecord, created.id, true);
    ownIds.clear();
    for (const id of nextRec.own) ownIds.add(id);
    if (activeId === undefined) activeId = created.id;
    if (leadId === undefined) leadId = activeId;

    // Record ownership before navigating so a failed navigation still tracks the open tab.
    const written = yield* persistRecord();
    if (!written) {
      ownIds.delete(created.id);
      yield* lane.closeTarget(created.id).pipe(Effect.ignore);
      return yield* new ObuWorkerError({
        code: "DRIVER_ERROR",
        message: "failed to persist agent-tab.json for new tab",
        dispatched: "no",
      });
    }

    if (navUrl !== undefined) {
      const tab = yield* attachTarget(created);
      const navOutcome = yield* Effect.result(
        tab.withLock(
          tab.page.navigate(navUrl, { waitUntil: options?.waitUntil ?? "domcontentloaded" }),
        ),
      );
      if (Result.isFailure(navOutcome)) {
        const cause = navOutcome.failure;
        const baseMsg = cause.message;
        return yield* new ObuWorkerError({
          code: "NAVIGATION_FAILED",
          message: baseMsg,
          dispatched: "unknown",
          detail: `tab ${created.id} is open; its navigation failed`,
        });
      }
    }

    return { id: created.id };
  });

  const resolve = Effect.fn("TabRegistry.resolve")(function* (tabId?: string) {
    if (tabId !== undefined) {
      const cached = tabs.get(tabId);
      if (cached !== undefined && !cached.page.isClosed()) {
        return cached;
      }
      const { listed } = yield* refreshTargets();
      const target = listed.find((candidate) => candidate.id === tabId);
      if (target === undefined) {
        return yield* new ObuWorkerError({
          code: "TAB_NOT_FOUND",
          message: `no tab ${tabId} in this session; list them with tabs.list`,
          dispatched: "no",
        });
      }
      return yield* attachTarget(target);
    }

    if (activeId !== undefined) {
      const cached = tabs.get(activeId);
      if (cached !== undefined && !cached.page.isClosed()) {
        return cached;
      }
    }

    const { listed } = yield* refreshTargets();
    if (activeId !== undefined) {
      const target = listed.find((candidate) => candidate.id === activeId);
      if (target !== undefined) return yield* attachTarget(target);
    }

    if (listed.length === 0 && isOwnBrowserRestricted()) {
      const opened = yield* openTab(undefined, { background: true });
      const refreshed = yield* refreshTargets();
      const createdTarget = refreshed.listed.find((candidate) => candidate.id === opened.id);
      if (createdTarget !== undefined) return yield* attachTarget(createdTarget);
    }

    return yield* new ObuWorkerError({
      code: "TAB_NOT_FOUND",
      message: "no tab is open; open one with tabs.open",
      dispatched: "no",
    });
  });

  const closeTab = Effect.fn("TabRegistry.closeTab")(function* (id: string) {
    const { listed } = yield* refreshTargets();
    if (!listed.some((target) => target.id === id)) {
      return yield* new ObuWorkerError({
        code: "TAB_NOT_FOUND",
        message: `no tab ${id} in this session; list them with tabs.list`,
        dispatched: "no",
      });
    }

    const attachId = tabs.get(id)?.connection.attachId;
    yield* detachCached(id);
    yield* lane.closeTarget(id, attachId === undefined ? undefined : { attachId });

    const closedSet = new Set([id]);
    const nextRec = removeClosedTabs(currentRecord(), closedSet);
    ownIds.clear();
    for (const ownId of nextRec.own) ownIds.add(ownId);

    const remaining = listed.filter((target) => target.id !== id);
    if (activeId === id) {
      activeId = remaining[0]?.id;
    }
    if (leadId === id) {
      leadId = activeId;
    }
    yield* persistRecord();
    yield* provideStorage(forgetRefSnapshot(id));
  });

  const closeOwnTabs = Effect.fn("TabRegistry.closeOwnTabs")(function* (forget: boolean) {
    yield* loadRecordOnce();
    if (!lane.isLaunched() && ownIds.size > 0 && lane.tryAttachExisting !== undefined) {
      yield* lane.tryAttachExisting().pipe(Effect.orElseSucceed(() => false));
    }
    if (!lane.isLaunched()) {
      const kept = forget ? [] : [...ownIds];
      if (forget) {
        ownIds.clear();
        activeId = undefined;
        leadId = undefined;
        yield* provideStorage(forgetEmptyRecord({ own: [] }));
      }
      return { closed: 0, kept } satisfies CloseOwnTabsOutcome;
    }

    const targetsRes = yield* Effect.result(lane.listTargets);
    if (Result.isFailure(targetsRes)) {
      const kept = [...ownIds];
      if (forget) {
        ownIds.clear();
        activeId = undefined;
        leadId = undefined;
        yield* provideStorage(forgetEmptyRecord({ own: [] }));
      }
      return { closed: 0, kept } satisfies CloseOwnTabsOutcome;
    }

    const liveTargets = targetsRes.success;
    const liveIds = new Set(liveTargets.map((target) => target.id));
    for (const cachedId of Array.from(tabs.keys())) {
      if (!liveIds.has(cachedId)) {
        yield* detachCached(cachedId);
      }
    }

    const toClose = new Set<string>();
    for (const id of ownIds) {
      if (liveIds.has(id)) toClose.add(id);
    }
    for (const target of liveTargets) {
      if (target.own === true) toClose.add(target.id);
    }

    let closed = 0;
    const kept: Array<string> = [];
    const closedIds = new Set<string>();
    for (const id of toClose) {
      const attachId = tabs.get(id)?.connection.attachId;
      yield* detachCached(id);
      const res = yield* Effect.result(
        lane.closeTarget(id, attachId === undefined ? undefined : { attachId }),
      );
      if (Result.isSuccess(res)) {
        closed += 1;
        closedIds.add(id);
        yield* provideStorage(forgetRefSnapshot(id));
      } else {
        kept.push(id);
      }
    }

    const remainingOwn = [...ownIds].filter((id) => !closedIds.has(id) && liveIds.has(id));
    ownIds.clear();
    for (const id of remainingOwn) ownIds.add(id);
    if (activeId !== undefined && (closedIds.has(activeId) || !liveIds.has(activeId))) {
      activeId = undefined;
    }
    if (leadId !== undefined && (closedIds.has(leadId) || !liveIds.has(leadId))) {
      leadId = undefined;
    }

    if (forget) {
      ownIds.clear();
      activeId = undefined;
      leadId = undefined;
      yield* provideStorage(forgetEmptyRecord({ own: [] }));
    } else {
      yield* persistRecord();
    }

    return { closed, kept } satisfies CloseOwnTabsOutcome;
  });

  return TabRegistry.of({
    listTabs,
    resolve,
    openTab,
    closeTab,
    closeOwnTabs,
    clearAll: clearAll(),
    activeTabId: () => activeId,
    leadTabId: () => leadId,
    leadTab: () => (leadId === undefined ? undefined : tabs.get(leadId)),
    count: () => tabs.size,
  });
});

export const layer = Layer.effect(TabRegistry, make);
