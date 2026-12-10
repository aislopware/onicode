// Stateful DST oracle for TabRegistry across panel, isolated, and personal lanes: proves
// personal pre-existing user tabs are never closed by closeOwnTabs, the active tab invariant
// holds after every target refresh, and dead tabs never leave stale handles after refresh/close.
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";

import { pagePriority } from "../cdp/discovery.ts";
import { OWN_TAB_CAP } from "./TabRegistry.ts";
import {
  type History,
  type LaneKind,
  type Step,
  type StepObservation,
  type TabRegistryOracleObservation,
  type UrlPriority,
  runTabRegistryHistory,
} from "./tabRegistryOracleDriver.ts";

interface ModelTarget {
  readonly id: string;
  readonly url: string;
  readonly own: boolean;
}

interface Expected {
  readonly observation: TabRegistryOracleObservation;
  readonly reached: ReadonlySet<string>;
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

const pickBestTarget = (targets: ReadonlyArray<ModelTarget>): ModelTarget | undefined => {
  let best: ModelTarget | undefined;
  for (const target of targets) {
    if (best === undefined || pagePriority(target.url) < pagePriority(best.url)) {
      best = target;
    }
  }
  return best;
};

const referenceModel = (history: History): Expected => {
  const reached = new Set<string>([`${history.lane}-lane`]);
  const restricted = history.lane === "personal";

  let targets: Array<ModelTarget> = [];
  const knownIds: Array<string> = [];
  const externalIds: Array<string> = [];
  const ownIds = new Set<string>();
  const cached = new Set<string>();
  const closedCdp = new Set<string>();
  const closedByCloseOwnTabs: Array<string> = [];
  const snapshots: Array<StepObservation> = [];

  let extSeq = 0;
  let ownSeq = 0;
  let activeId: string | undefined;
  let leadId: string | undefined;

  for (let i = 0; i < history.initialExternalCount; i += 1) {
    extSeq += 1;
    const id = `ext-${extSeq}`;
    targets.push({ id, url: `https://user-${extSeq}.example.test`, own: false });
    knownIds.push(id);
    externalIds.push(id);
  }

  const refreshTargets = (): ReadonlyArray<ModelTarget> => {
    const liveIds = new Set(targets.map((target) => target.id));
    for (const target of targets) {
      if (target.own) ownIds.add(target.id);
    }
    for (const cachedId of Array.from(cached)) {
      if (!liveIds.has(cachedId)) {
        cached.delete(cachedId);
        reached.add("external-close-prunes-stale-handle");
      }
    }
    for (const ownId of Array.from(ownIds)) {
      if (!liveIds.has(ownId)) ownIds.delete(ownId);
    }
    const listed = restricted
      ? targets.filter((target) => ownIds.has(target.id) || target.id === activeId)
      : [...targets];
    if (restricted && targets.some((target) => !target.own)) {
      reached.add("personal-hides-external-tabs");
    }
    const listedIds = new Set(listed.map((target) => target.id));
    if (activeId === undefined || !listedIds.has(activeId)) {
      const nextOwn = [...ownIds].find((id) => listedIds.has(id));
      activeId = nextOwn ?? pickBestTarget(listed)?.id;
    }
    if (leadId === undefined || !listedIds.has(leadId)) {
      leadId = activeId;
    }
    return listed;
  };

  const openOwned = (): string => {
    refreshTargets();
    if (ownIds.size >= OWN_TAB_CAP) {
      reached.add("own-tab-cap-reached");
      return "err:BAD_ARGUMENT";
    }
    ownSeq += 1;
    const id = `own-${ownSeq}`;
    targets.push({ id, url: "about:blank", own: true });
    knownIds.push(id);
    ownIds.add(id);
    if (activeId === undefined) activeId = id;
    if (leadId === undefined) leadId = activeId;
    return `opened:${id}`;
  };

  for (const step of history.steps) {
    let result = "ok";
    let listed: ReadonlyArray<{ readonly id: string; readonly active: boolean }> | null = null;

    switch (step.op) {
      case "registerExternalTab": {
        extSeq += 1;
        const id = `ext-${extSeq}`;
        targets.push({ id, url: urlForPriority(step.priority, extSeq), own: false });
        knownIds.push(id);
        externalIds.push(id);
        result = `registered:${id}`;
        break;
      }
      case "openOwnedTab": {
        result = openOwned();
        break;
      }
      case "switchTab": {
        if (step.target === "active") {
          if (activeId !== undefined && cached.has(activeId) && !closedCdp.has(activeId)) {
            result = `resolved:${activeId}`;
          } else {
            const visible = refreshTargets();
            if (activeId !== undefined && visible.some((target) => target.id === activeId)) {
              cached.add(activeId);
              if (leadId === undefined) leadId = activeId;
              result = `resolved:${activeId}`;
            } else if (visible.length === 0 && restricted) {
              const opened = openOwned();
              if (opened.startsWith("opened:")) {
                const createdId = opened.slice("opened:".length);
                refreshTargets();
                cached.add(createdId);
                reached.add("personal-auto-opens-on-resolve");
                result = `resolved:${createdId}`;
              } else {
                result = opened;
              }
            } else {
              reached.add("resolve-missing-tab-not-found");
              result = "err:TAB_NOT_FOUND";
            }
          }
        } else if (knownIds.length === 0) {
          result = "noop";
        } else {
          const tabId = knownIds[step.target % knownIds.length]!;
          if (cached.has(tabId) && !closedCdp.has(tabId)) {
            result = `resolved:${tabId}`;
          } else {
            const visible = refreshTargets();
            if (visible.some((target) => target.id === tabId)) {
              cached.add(tabId);
              if (activeId === undefined) activeId = tabId;
              if (leadId === undefined) leadId = activeId;
              result = `resolved:${tabId}`;
            } else {
              reached.add("resolve-missing-tab-not-found");
              result = "err:TAB_NOT_FOUND";
            }
          }
        }
        break;
      }
      case "externalCloseTab": {
        if (targets.length === 0) {
          result = "noop";
        } else {
          const victim = targets[step.index % targets.length]!;
          closedCdp.add(victim.id);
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
          const visible = refreshTargets();
          if (!visible.some((target) => target.id === id)) {
            result = "err:TAB_NOT_FOUND";
          } else {
            cached.delete(id);
            closedCdp.add(id);
            targets = targets.filter((candidate) => candidate.id !== id);
            ownIds.delete(id);
            const remaining = visible.filter((target) => target.id !== id);
            if (activeId === id) {
              activeId = remaining[0]?.id;
              if (activeId !== undefined) reached.add("close-active-advances-active");
            }
            if (leadId === id) leadId = activeId;
            result = `closed:${id}`;
          }
        }
        break;
      }
      case "closeOwnTabs": {
        const liveIds = new Set(targets.map((target) => target.id));
        const hadDeadActive = activeId !== undefined && !liveIds.has(activeId);
        if (hadDeadActive && !step.forget) {
          reached.add("close-own-after-external-close-of-active");
        }
        const toClose = new Set<string>();
        for (const id of ownIds) {
          if (liveIds.has(id)) toClose.add(id);
        }
        for (const target of targets) {
          if (target.own) toClose.add(target.id);
        }
        for (const id of toClose) {
          cached.delete(id);
          closedCdp.add(id);
          closedByCloseOwnTabs.push(id);
          targets = targets.filter((candidate) => candidate.id !== id);
        }
        // Strict invariant: closeOwnTabs already fetched liveTargets, so dead cached handles and
        // dead active/lead ids must be pruned just like refreshTargets does.
        for (const cachedId of Array.from(cached)) {
          if (!liveIds.has(cachedId)) cached.delete(cachedId);
        }
        const remainingLive = new Set(targets.map((target) => target.id));
        if (targets.some((target) => !target.own)) {
          reached.add(
            restricted
              ? "personal-preserves-external-on-close-own"
              : "close-own-tabs-keeps-external",
          );
        }
        ownIds.clear();
        if (step.forget) {
          activeId = undefined;
          leadId = undefined;
          reached.add("close-own-tabs-forget");
        } else {
          if (activeId !== undefined && !remainingLive.has(activeId)) activeId = undefined;
          if (leadId !== undefined && !remainingLive.has(leadId)) leadId = undefined;
        }
        result = `closedOwn:${toClose.size}:0`;
        break;
      }
      case "listTabs": {
        const visible = refreshTargets();
        listed = visible.map((target) => ({ id: target.id, active: target.id === activeId }));
        result = `listed:${visible.length}`;
        break;
      }
    }

    snapshots.push({
      op: step.op,
      result,
      listed,
      activeTabId: activeId,
      leadTabId: leadId,
      cachedCount: cached.size,
      liveTargetIds: targets.map((target) => target.id),
      staleLeadHandle: leadId !== undefined && cached.has(leadId) && closedCdp.has(leadId),
      returnedStaleHandle: false,
    });
  }

  return {
    observation: {
      snapshots,
      closedByCloseOwnTabs,
      externalIds,
      finalLiveIds: targets.map((target) => target.id),
    },
    reached,
  };
};

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      op: fc.constant("registerExternalTab" as const),
      priority: fc.constantFrom<UrlPriority>("web", "blank", "devtools"),
    }),
  },
  { weight: 4, arbitrary: fc.record({ op: fc.constant("openOwnedTab" as const) }) },
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant("switchTab" as const),
      target: fc.oneof(fc.constant("active" as const), fc.integer({ min: 0, max: 12 })),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant("externalCloseTab" as const),
      index: fc.integer({ min: 0, max: 12 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      op: fc.constant("closeTab" as const),
      index: fc.integer({ min: 0, max: 12 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant("closeOwnTabs" as const),
      forget: fc.boolean(),
    }),
  },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("listTabs" as const) }) },
);

const historyArb: fc.Arbitrary<History> = fc.record({
  lane: fc.constantFrom<LaneKind>("panel", "isolated", "personal"),
  initialExternalCount: fc.integer({ min: 0, max: 3 }),
  steps: fc.oneof(
    { weight: 4, arbitrary: fc.array(stepArb, { minLength: 1, maxLength: 14 }) },
    { weight: 1, arbitrary: fc.array(stepArb, { minLength: 1, maxLength: OWN_TAB_CAP + 4 }) },
  ),
});

oracleProperty({
  id: "obu-core.tab-registry.lifecycle",
  owns: ["src/session/TabRegistry.ts#layer", "src/page/agentTab.ts"],
  law: {
    statement:
      "For every interleaving of external tab registration, owned tab creation, tab resolution/switching, external closes, explicit closes, closeOwnTabs, and listTabs across panel, isolated, and personal lanes: closeOwnTabs never closes pre-existing external user tabs, personal mode hides user tabs and auto-opens an owned tab on active resolve, the 16-own-tab cap is enforced, the active tab invariant holds after every refresh, and no stale tab handle is returned or retained after refresh or closeOwnTabs.",
    authority: "packages/obu-core/src/session/TabRegistry.ts and TabRegistry.test.ts",
    limits: "Single session over an in-memory SecureFs and FakeCdp target transports.",
  },
  histories: {
    arbitrary: historyArb,
    runs: 40,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      "panel-lane",
      "isolated-lane",
      "personal-lane",
      "personal-hides-external-tabs",
      "personal-auto-opens-on-resolve",
      "personal-preserves-external-on-close-own",
      "own-tab-cap-reached",
      "close-active-advances-active",
      "external-close-prunes-stale-handle",
      "close-own-tabs-keeps-external",
      "close-own-tabs-forget",
      "close-own-after-external-close-of-active",
      "resolve-missing-tab-not-found",
    ],
    constructed: [
      {
        name: "personal-lane-preserves-user-tabs",
        enters: [
          "personal-lane",
          "personal-hides-external-tabs",
          "resolve-missing-tab-not-found",
          "personal-auto-opens-on-resolve",
          "personal-preserves-external-on-close-own",
        ],
        build: (): History => ({
          lane: "personal",
          initialExternalCount: 2,
          steps: [
            { op: "listTabs" },
            { op: "switchTab", target: 0 },
            { op: "closeTab", index: 0 },
            { op: "switchTab", target: "active" },
            { op: "openOwnedTab" },
            { op: "closeOwnTabs", forget: false },
            { op: "listTabs" },
          ],
        }),
      },
      {
        name: "panel-lane-external-close-and-close-own-forget",
        enters: [
          "panel-lane",
          "close-active-advances-active",
          "external-close-prunes-stale-handle",
          "close-own-tabs-keeps-external",
          "close-own-tabs-forget",
        ],
        build: (): History => ({
          lane: "panel",
          initialExternalCount: 1,
          steps: [
            { op: "listTabs" },
            { op: "switchTab", target: "active" },
            { op: "openOwnedTab" },
            { op: "openOwnedTab" },
            { op: "closeTab", index: 0 },
            { op: "switchTab", target: 1 },
            { op: "externalCloseTab", index: 0 },
            { op: "listTabs" },
            { op: "registerExternalTab", priority: "web" },
            { op: "closeOwnTabs", forget: true },
            { op: "listTabs" },
          ],
        }),
      },
      {
        name: "isolated-lane-own-tab-cap",
        enters: ["isolated-lane", "own-tab-cap-reached"],
        build: (): History => ({
          lane: "isolated",
          initialExternalCount: 0,
          steps: [
            ...Array.from({ length: OWN_TAB_CAP + 1 }, () => ({ op: "openOwnedTab" as const })),
            { op: "listTabs" },
            { op: "closeOwnTabs", forget: false },
            { op: "listTabs" },
          ],
        }),
      },
      {
        name: "panel-close-own-after-external-close-of-active",
        enters: ["panel-lane", "close-own-after-external-close-of-active"],
        build: (): History => ({
          lane: "panel",
          initialExternalCount: 1,
          steps: [
            { op: "listTabs" },
            { op: "switchTab", target: "active" },
            { op: "externalCloseTab", index: 0 },
            { op: "closeOwnTabs", forget: false },
            { op: "listTabs" },
          ],
        }),
      },
    ],
  },
  model: (history) => referenceModel(history),
  reached: (_history, _trace, expected) => expected.reached,
  driver: async (history, observe) => {
    try {
      observe("tabs", await runTabRegistryHistory(history));
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation(
        "error",
        `tab registry history threw: ${String(errorObs.value)}`,
        "no-throw",
      );
    }
    const actual = observations.find((obs) => obs.checkpoint === "tabs")?.value as
      | TabRegistryOracleObservation
      | undefined;
    if (actual === undefined) {
      return violation("tabs", "missing tabs observation", "observation-present");
    }
    const externalSet = new Set(actual.externalIds);
    const illegallyClosedExternal = actual.closedByCloseOwnTabs.filter((id) => externalSet.has(id));
    if (illegallyClosedExternal.length > 0) {
      return violation(
        "tabs",
        `closeOwnTabs closed external user tab(s): ${illegallyClosedExternal.join(", ")}`,
        "personal-external-tabs-protected",
      );
    }

    for (let idx = 0; idx < actual.snapshots.length; idx += 1) {
      const snap = actual.snapshots[idx]!;
      if (snap.returnedStaleHandle) {
        return violation(
          "tabs",
          `step ${idx} (${snap.op}) returned a closed/stale TabHandle`,
          "zero-stale-handles",
        );
      }
      if (snap.op === "listTabs" && snap.listed !== null) {
        const activeCount = snap.listed.filter((item) => item.active).length;
        const expectedActiveCount = snap.listed.length > 0 ? 1 : 0;
        const activeOk =
          activeCount === expectedActiveCount &&
          (snap.listed.length === 0
            ? snap.activeTabId === undefined
            : snap.listed.some((item) => item.id === snap.activeTabId && item.active));
        if (!activeOk) {
          return violation(
            "tabs",
            `step ${idx} violated active tab invariant (listed=${snap.listed.length}, active=${String(snap.activeTabId)})`,
            "active-tab-invariant",
          );
        }
      }
    }

    return (
      differs(
        "tabs",
        "registry-timeline",
        actual.snapshots,
        expected.observation.snapshots,
        "observed TabRegistry timeline diverged from reference model",
      ) ??
      differs(
        "tabs",
        "final-live-targets",
        actual.finalLiveIds,
        expected.observation.finalLiveIds,
        "remaining live browser targets diverged from reference model",
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-closing-personal-user-tab",
      law: "personal-external-tabs-protected",
      history: { constructed: "personal-lane-preserves-user-tabs" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "tabs") return obs;
          const value = obs.value as TabRegistryOracleObservation;
          return {
            ...obs,
            value: {
              ...value,
              closedByCloseOwnTabs: [...value.closedByCloseOwnTabs, "ext-1"],
            },
          };
        }),
    },
    {
      name: "rejects-broken-active-tab-invariant",
      law: "active-tab-invariant",
      history: { constructed: "panel-lane-external-close-and-close-own-forget" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "tabs") return obs;
          const value = obs.value as TabRegistryOracleObservation;
          return {
            ...obs,
            value: {
              ...value,
              snapshots: value.snapshots.map((snap, idx) =>
                idx === 0 && snap.listed !== null
                  ? { ...snap, listed: snap.listed.map((tab) => ({ ...tab, active: false })) }
                  : snap,
              ),
            },
          };
        }),
    },
    {
      name: "rejects-stale-tab-handle",
      law: "zero-stale-handles",
      history: { constructed: "panel-lane-external-close-and-close-own-forget" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "tabs") return obs;
          const value = obs.value as TabRegistryOracleObservation;
          return {
            ...obs,
            value: {
              ...value,
              snapshots: value.snapshots.map((snap, idx) =>
                idx === 1 ? { ...snap, returnedStaleHandle: true } : snap,
              ),
            },
          };
        }),
    },
  ],
});
