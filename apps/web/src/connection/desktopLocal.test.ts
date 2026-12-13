import { type DesktopEnvironmentBootstrap, PRIMARY_LOCAL_ENVIRONMENT_ID } from "@onicode/contracts";
import { AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createDesktopBootstrapsReader } from "./desktopLocal";
import { createDesktopLocalBootstrapsAtom } from "./useDesktopLocalBootstraps";

describe("desktop local topology reads", () => {
  it("reuses snapshots when polling returns fresh objects for the same topology", () => {
    const secondary: DesktopEnvironmentBootstrap = {
      id: "wsl:default",
      label: "WSL",
      runningDistro: "Ubuntu",
      httpBaseUrl: "http://127.0.0.1:4000",
      wsBaseUrl: "ws://127.0.0.1:4000",
      bootstrapToken: "bootstrap-1",
    };
    let entries = [secondary];
    const reader = createDesktopBootstrapsReader(() => ({
      getLocalEnvironmentBootstraps: () => entries.map((entry) => ({ ...entry })),
    }));

    const connected = reader.readSecondarySnapshot();
    expect(reader.readSecondarySnapshot()).toBe(connected);
    expect(reader.readResult()).toEqual({ _tag: "Success", primary: null, secondaries: connected });
    expect(reader.readSecondarySnapshot()).toBe(connected);

    entries = [];
    const empty = reader.readSecondarySnapshot();
    expect(empty).toEqual([]);
    expect(reader.readSecondarySnapshot()).toBe(empty);
  });

  it.each<Partial<DesktopEnvironmentBootstrap>>([
    { id: "wsl:Debian" },
    { httpBaseUrl: "http://127.0.0.1:4001" },
    { wsBaseUrl: "ws://127.0.0.1:4001" },
    { bootstrapToken: "bootstrap-2" },
  ])("publishes bootstrap changes: %j", (change) => {
    let secondary: DesktopEnvironmentBootstrap = {
      id: "wsl:default",
      label: "WSL",
      runningDistro: "Ubuntu",
      httpBaseUrl: "http://127.0.0.1:4000",
      wsBaseUrl: "ws://127.0.0.1:4000",
      bootstrapToken: "bootstrap-1",
    };
    const reader = createDesktopBootstrapsReader(() => ({
      getLocalEnvironmentBootstraps: () => [{ ...secondary }],
    }));
    const before = reader.readSecondarySnapshot();
    secondary = { ...secondary, ...change };
    const after = reader.readSecondarySnapshot();
    expect(after).not.toBe(before);
    expect(after).toEqual([secondary]);
    expect(reader.readSecondarySnapshot()).toBe(after);
  });

  it("separates the primary and secondary bootstraps from one read", () => {
    const secondary = {
      id: "wsl:Ubuntu",
      label: "WSL: Ubuntu",
      httpBaseUrl: "http://127.0.0.1:4000",
      wsBaseUrl: "ws://127.0.0.1:4000",
    };

    const primary = { ...secondary, id: PRIMARY_LOCAL_ENVIRONMENT_ID, label: "Windows" };
    const reader = createDesktopBootstrapsReader(() => ({
      getLocalEnvironmentBootstraps: () => [primary, secondary],
    }));

    expect(reader.readResult()).toEqual({ _tag: "Success", primary, secondaries: [secondary] });
  });

  it("retains the last successful snapshot only until another read succeeds", () => {
    const secondary = {
      id: "wsl:Ubuntu",
      label: "WSL: Ubuntu",
      httpBaseUrl: "http://127.0.0.1:4000",
      wsBaseUrl: "ws://127.0.0.1:4000",
    };
    let readBootstraps = () => [secondary];
    const reader = createDesktopBootstrapsReader(() => ({
      getLocalEnvironmentBootstraps: () => readBootstraps(),
    }));

    const connectedSnapshot = reader.readSecondarySnapshot();
    expect(connectedSnapshot).toEqual([secondary]);

    const cause = new Error("IPC unavailable");
    readBootstraps = () => {
      throw cause;
    };
    expect(reader.readResult()).toEqual({ _tag: "Failure", cause });
    expect(reader.readSecondarySnapshot()).toBe(connectedSnapshot);

    readBootstraps = () => [];
    expect(reader.readResult()).toEqual({ _tag: "Success", primary: null, secondaries: [] });
    const removedSnapshot = reader.readSecondarySnapshot();
    expect(removedSnapshot).toEqual([]);

    readBootstraps = () => {
      throw new Error("IPC unavailable again");
    };
    expect(reader.readSecondarySnapshot()).toBe(removedSnapshot);
  });
});

describe("desktop local bootstraps atom", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const makeDomStubs = () => {
    const windowTarget = new EventTarget();
    const documentTarget = Object.assign(new EventTarget(), { hidden: false });
    vi.stubGlobal("window", windowTarget);
    vi.stubGlobal("document", documentTarget);
    return { windowTarget, documentTarget };
  };

  it("uses push invalidation without 2s polling when available, and refreshes on focus and visibility return", () => {
    vi.useFakeTimers();
    const { windowTarget, documentTarget } = makeDomStubs();
    let secondary: DesktopEnvironmentBootstrap = {
      id: "wsl:default",
      label: "WSL (Ubuntu)",
      runningDistro: "Ubuntu",
      httpBaseUrl: "http://127.0.0.1:4000/",
      wsBaseUrl: "ws://127.0.0.1:4000/",
      bootstrapToken: "token-1",
    };
    let readCount = 0;
    const reader = createDesktopBootstrapsReader(() => ({
      getLocalEnvironmentBootstraps: () => {
        readCount += 1;
        return [{ ...secondary }];
      },
    }));
    let emitPush: (() => void) | undefined;
    const unsubscribePush = vi.fn();
    const atom = createDesktopLocalBootstrapsAtom({
      readBootstraps: reader.readSecondarySnapshot,
      subscribeChanged: () => (listener) => {
        emitPush = listener;
        return unsubscribePush;
      },
    });
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);

    expect(registry.get(atom)).toEqual([secondary]);
    expect(readCount).toBe(1);

    // No background 2s polling runs when push is available.
    vi.advanceTimersByTime(10_000);
    expect(readCount).toBe(1);

    // Push updates the atom immediately.
    secondary = { ...secondary, bootstrapToken: "token-2" };
    emitPush?.();
    expect(readCount).toBe(2);
    expect(registry.get(atom)).toEqual([secondary]);

    // Focus refreshes for sleep/wake recovery.
    secondary = { ...secondary, bootstrapToken: "token-3" };
    windowTarget.dispatchEvent(new Event("focus"));
    expect(readCount).toBe(3);
    expect(registry.get(atom)).toEqual([secondary]);

    // Returning from hidden visibility also refreshes.
    documentTarget.hidden = true;
    documentTarget.dispatchEvent(new Event("visibilitychange"));
    expect(readCount).toBe(3);

    secondary = { ...secondary, bootstrapToken: "token-4" };
    documentTarget.hidden = false;
    documentTarget.dispatchEvent(new Event("visibilitychange"));
    expect(readCount).toBe(4);
    expect(registry.get(atom)).toEqual([secondary]);

    unmount();
    registry.dispose();
    expect(unsubscribePush).toHaveBeenCalledTimes(1);
  });

  it("falls back to 2s interval polling when push is absent and pauses while hidden", () => {
    vi.useFakeTimers();
    const { documentTarget } = makeDomStubs();
    let entries: DesktopEnvironmentBootstrap[] = [];
    let readCount = 0;
    const reader = createDesktopBootstrapsReader(() => ({
      getLocalEnvironmentBootstraps: () => {
        readCount += 1;
        return entries.map((entry) => ({ ...entry }));
      },
    }));
    const atom = createDesktopLocalBootstrapsAtom({
      readBootstraps: reader.readSecondarySnapshot,
      subscribeChanged: () => undefined,
    });
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);

    expect(registry.get(atom)).toEqual([]);
    expect(readCount).toBe(1);

    entries = [
      {
        id: "wsl:Ubuntu",
        label: "WSL (Ubuntu)",
        runningDistro: "Ubuntu",
        httpBaseUrl: "http://127.0.0.1:4001/",
        wsBaseUrl: "ws://127.0.0.1:4001/",
      },
    ];
    vi.advanceTimersByTime(2_000);
    expect(readCount).toBe(2);
    expect(registry.get(atom)).toEqual(entries);

    // Polling pauses while hidden and resumes when visible again.
    documentTarget.hidden = true;
    documentTarget.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(6_000);
    expect(readCount).toBe(2);

    documentTarget.hidden = false;
    documentTarget.dispatchEvent(new Event("visibilitychange"));
    expect(readCount).toBe(3);
    vi.advanceTimersByTime(2_000);
    expect(readCount).toBe(4);

    unmount();
    registry.dispose();
  });
});
