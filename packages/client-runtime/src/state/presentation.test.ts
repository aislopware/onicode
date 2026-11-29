import { describe, expect, it } from "@effect/vitest";
import {
  CALM_HOST_PRESSURE,
  EnvironmentId,
  type HostHardwareSnapshot,
  type ServerConfig,
} from "@onicode/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import { AVAILABLE_CONNECTION_STATE, PrimaryConnectionTarget } from "../connection/model.ts";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
  createHostPressuresAtom,
} from "./presentation.ts";
import type { EnvironmentCatalogState } from "./connections.ts";

const FIRST = EnvironmentId.make("first");
const SECOND = EnvironmentId.make("second");
function entry(environmentId: EnvironmentId, label = environmentId as string) {
  return {
    target: new PrimaryConnectionTarget({
      environmentId,
      label,
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
    }),
    enabled: true,
    profile: Option.none(),
  };
}
function config(cwd = "/workspace"): ServerConfig {
  return {
    cwd,
    environment: { capabilities: {}, platform: { machine: "desktop" } },
  } as ServerConfig;
}
function harness() {
  const catalog = Atom.make<EnvironmentCatalogState>({
    isReady: true,
    entries: new Map([
      [FIRST, entry(FIRST)],
      [SECOND, entry(SECOND)],
    ]),
  });
  const configs = Atom.family((_id: EnvironmentId) => Atom.make<ServerConfig | null>(config()));
  const state = Atom.make(AsyncResult.success(AVAILABLE_CONNECTION_STATE));
  const full = createEnvironmentPresentationAtoms({
    catalogValueAtom: catalog,
    stateAtom: () => state,
    serverConfigValueAtom: configs,
  });
  const summaries = createEnvironmentSummaryAtoms({
    catalogValueAtom: catalog,
    presentationAtom: full.presentationAtom,
  });
  return { catalog, configs, state, full, ...summaries, registry: AtomRegistry.make() };
}

describe("environment summary subscriptions", () => {
  it("tracks loaded configs across environments, config loss and removal", () => {
    const h = harness();
    const stop = h.registry.subscribe(h.pullRequestsSupportedAtom, () => {});
    try {
      h.registry.set(h.configs(FIRST), null);
      h.registry.set(h.configs(SECOND), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      h.registry.set(h.configs(FIRST), config());
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.configs(SECOND), config());
      h.registry.set(h.configs(FIRST), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.catalog, { isReady: true, entries: new Map([[FIRST, entry(FIRST)]]) });
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([FIRST]);
      expect(h.registry.get(h.identitiesAtom)).toEqual([{ environmentId: FIRST, label: "first" }]);
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([
          [SECOND, entry(SECOND)],
          [FIRST, entry(FIRST)],
        ]),
      });
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([SECOND, FIRST]);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.configs(SECOND), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      h.registry.set(h.catalog, { isReady: true, entries: new Map() });
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([]);
      expect(h.registry.get(h.identitiesAtom)).toEqual([]);
      expect(h.registry.get(h.environmentsAtom)).toEqual([]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("presentations with providers", () => {
  it("leaves out disabled connections until they are re-enabled", () => {
    const h = harness();
    const atom = h.full.presentationsWithProvidersAtom;
    const withSecond = (enabled: boolean): EnvironmentCatalogState => ({
      isReady: true,
      entries: new Map([
        [FIRST, entry(FIRST)],
        [SECOND, { ...entry(SECOND), enabled }],
      ]),
    });
    const stop = h.registry.subscribe(atom, () => {});
    try {
      h.registry.set(h.configs(SECOND), config("/second"));
      h.registry.set(h.catalog, withSecond(false));
      expect([...h.registry.get(atom).keys()]).toEqual([FIRST]);
      expect(h.registry.get(h.full.presentationsAtom).has(SECOND)).toBe(true);
      h.registry.set(h.catalog, withSecond(true));
      expect([...h.registry.get(atom).keys()]).toEqual([FIRST, SECOND]);
      expect(h.registry.get(atom).get(SECOND)?.serverConfig?.cwd).toBe("/second");
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("leaves out unsupported environments", () => {
    const h = harness();
    const atom = h.full.presentationsWithProvidersAtom;
    const stop = h.registry.subscribe(atom, () => {});
    try {
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map<EnvironmentId, ConnectionCatalogEntry>([
          [FIRST, entry(FIRST)],
          [SECOND, { ...entry(SECOND), unsupportedReason: "Server is too old." }],
        ]),
      });
      expect([...h.registry.get(atom).keys()]).toEqual([FIRST]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("follows refused routes when nothing else about the connection changes", () => {
    const h = harness();
    const atom = h.full.presentationsWithProvidersAtom;
    const stop = h.registry.subscribe(atom, () => {});
    try {
      h.registry.set(h.state, AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE }));
      expect(h.registry.get(atom).get(FIRST)?.refusedRouteIds).toEqual([]);
      h.registry.set(
        h.state,
        AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, refusedRouteIds: ["direct"] }),
      );
      expect(h.registry.get(atom).get(FIRST)?.refusedRouteIds).toEqual(["direct"]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("connection presentation", () => {
  it("presents an enabled environment as connecting until its supervisor reports", () => {
    const h = harness();
    const phase = () => h.registry.get(h.full.presentationAtom(FIRST))?.connection.phase;
    const stop = h.registry.subscribe(h.full.presentationAtom(FIRST), () => {});
    try {
      expect(phase()).toBe("connecting");
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([[FIRST, { ...entry(FIRST), enabled: false }]]),
      });
      expect(phase()).toBe("available");
      h.registry.set(h.catalog, { isReady: true, entries: new Map([[FIRST, entry(FIRST)]]) });
      h.registry.set(h.state, AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE }));
      expect(phase()).toBe("available");
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("host pressures", () => {
  const GiB = 1024 ** 3;
  // Memory nearly full: 1.5 GB available of 48 GB.
  const strainedHardware = {
    cpu: { model: null, logicalCores: 8, physicalCores: 8, coreGroups: [] },
    volumes: [],
    usage: { availableMemoryBytes: 1.5 * GiB, totalMemoryBytes: 48 * GiB },
  } as unknown as HostHardwareSnapshot;
  const withCapabilities = (
    capabilities: Partial<ServerConfig["environment"]["capabilities"]>,
  ): ServerConfig => ({
    ...config(),
    environment: {
      ...config().environment,
      capabilities: { repositoryIdentity: false, ...capabilities },
    },
  });

  it("reads a server's report, and grades a hardware reading from servers without one", () => {
    const h = harness();
    const polled: Array<EnvironmentId> = [];
    const hardware = Atom.family((_id: EnvironmentId) =>
      Atom.make(AsyncResult.success(strainedHardware)),
    );
    const atom = createHostPressuresAtom({
      serverConfigsAtom: h.full.serverConfigsAtom,
      presentationAtom: h.full.presentationAtom,
      hostHardwareAtom: ({ environmentId }) => {
        polled.push(environmentId);
        return hardware(environmentId);
      },
    });
    const stop = h.registry.subscribe(atom, () => {});
    try {
      h.registry.set(
        h.state,
        AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase: "connected" }),
      );
      h.registry.set(
        h.configs(FIRST),
        withCapabilities({ hostPressure: true, hostHardware: true }),
      );
      h.registry.set(h.configs(SECOND), withCapabilities({ hostHardware: true }));
      expect(h.registry.get(atom)).toEqual(
        new Map([
          [FIRST, CALM_HOST_PRESSURE],
          [SECOND, { ...CALM_HOST_PRESSURE, memory: "severe" }],
        ]),
      );
      // Only the older server is polled.
      expect(new Set(polled)).toEqual(new Set([SECOND]));

      const reported = { ...CALM_HOST_PRESSURE, disk: "severe" as const, diskFreeBytes: GiB };
      h.registry.set(h.configs(FIRST), {
        ...withCapabilities({ hostPressure: true }),
        hostPressure: reported,
      });
      h.registry.set(h.configs(SECOND), withCapabilities({}));
      expect(h.registry.get(atom)).toEqual(new Map([[FIRST, reported]]));

      // A new episode of the same problem is news: hiding it "until it clears" keys on its time.
      const returned = { ...reported, severeSince: { disk: 90_000 } };
      h.registry.set(h.configs(FIRST), {
        ...withCapabilities({ hostPressure: true }),
        hostPressure: returned,
      });
      expect(h.registry.get(atom).get(FIRST)?.severeSince).toEqual({ disk: 90_000 });

      // A disconnected machine's last reading is stale, not a current warning.
      h.registry.set(h.state, AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE }));
      polled.length = 0;
      h.registry.set(h.configs(SECOND), withCapabilities({ hostHardware: true }));
      expect(h.registry.get(atom).size).toBe(0);
      expect(polled).toEqual([]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});
