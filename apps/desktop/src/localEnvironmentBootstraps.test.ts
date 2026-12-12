import type { DesktopEnvironmentBootstrap } from "@onicode/contracts";
import { DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS as SHARED_DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS } from "@onicode/shared/desktopBootstrapToken";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createLocalEnvironmentBootstrapsBridge,
  DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS,
  unwrapLocalEnvironmentBootstrapsResult,
} from "./localEnvironmentBootstraps.ts";

describe("unwrapLocalEnvironmentBootstrapsResult", () => {
  it("returns the bootstrap array when sync IPC succeeds", () => {
    const bootstraps = [
      {
        id: "primary",
        label: "Local",
        httpBaseUrl: "http://127.0.0.1:3773/",
        wsBaseUrl: "ws://127.0.0.1:3773/",
      },
    ];
    expect(unwrapLocalEnvironmentBootstrapsResult(bootstraps)).toBe(bootstraps);
    expect(unwrapLocalEnvironmentBootstrapsResult([])).toEqual([]);
  });

  it("throws instead of returning an empty topology when sync IPC is rejected or invalid", () => {
    expect(() => unwrapLocalEnvironmentBootstrapsResult(undefined)).toThrow(
      /local environment bootstraps/i,
    );
    expect(() => unwrapLocalEnvironmentBootstrapsResult(null)).toThrow(
      /local environment bootstraps/i,
    );
  });
});

describe("createLocalEnvironmentBootstrapsBridge", () => {
  it("subscribes before any read, caches reads, and invalidates on push, focus, and visibility", () => {
    const order: string[] = [];
    let emitPush: (() => void) | undefined;
    let emitFocus: (() => void) | undefined;
    let emitVisible: (() => void) | undefined;
    let bootstraps: readonly DesktopEnvironmentBootstrap[] = [
      {
        id: "primary",
        label: "Local environment",
        runningDistro: null,
        httpBaseUrl: "http://127.0.0.1:3773/",
        wsBaseUrl: "ws://127.0.0.1:3773/",
        bootstrapToken: "token-1",
      },
    ];
    const readSync = vi.fn(() => {
      order.push("read");
      return bootstraps.map((entry) => ({ ...entry }));
    });

    const bridge = createLocalEnvironmentBootstrapsBridge({
      readSync,
      subscribeChanged: (listener) => {
        order.push("subscribe");
        emitPush = listener;
      },
      addFocusListener: (listener) => {
        emitFocus = listener;
      },
      addVisibilityListener: (listener) => {
        emitVisible = listener;
      },
    });

    // Subscribes during preload initialization before any read occurs.
    expect(order).toEqual(["subscribe"]);
    expect(readSync).not.toHaveBeenCalled();

    // Repeated reads hit the preload cache without repeating sync IPC.
    const first = bridge.getLocalEnvironmentBootstraps();
    const second = bridge.getLocalEnvironmentBootstraps();
    expect(first).toBe(second);
    expect(readSync).toHaveBeenCalledTimes(1);

    // Push invalidates the cache BEFORE notifying listeners, passing zero payload arguments.
    const observedArgs: Array<ReadonlyArray<unknown>> = [];
    const observedSnapshots: Array<readonly DesktopEnvironmentBootstrap[]> = [];
    const unsubscribe = bridge.onLocalEnvironmentBootstrapsChanged((...args: unknown[]) => {
      observedArgs.push(args);
      observedSnapshots.push(bridge.getLocalEnvironmentBootstraps());
    });

    bootstraps = [{ ...bootstraps[0]!, bootstrapToken: "token-2" }];
    emitPush?.();

    expect(observedArgs).toEqual([[]]);
    expect(observedSnapshots).toEqual([bootstraps]);
    expect(readSync).toHaveBeenCalledTimes(2);

    // Unsubscribing stops listener delivery while push still invalidates cache.
    unsubscribe();
    bootstraps = [{ ...bootstraps[0]!, bootstrapToken: "token-3" }];
    emitPush?.();
    expect(observedArgs).toHaveLength(1);
    expect(bridge.getLocalEnvironmentBootstraps()).toEqual(bootstraps);
    expect(readSync).toHaveBeenCalledTimes(3);

    // Focus and visibility return clear the cache for sleep/wake recovery.
    bootstraps = [{ ...bootstraps[0]!, bootstrapToken: "token-4" }];
    emitFocus?.();
    expect(bridge.getLocalEnvironmentBootstraps()).toEqual(bootstraps);
    expect(readSync).toHaveBeenCalledTimes(4);

    bootstraps = [{ ...bootstraps[0]!, bootstrapToken: "token-5" }];
    emitVisible?.();
    expect(bridge.getLocalEnvironmentBootstraps()).toEqual(bootstraps);
    expect(readSync).toHaveBeenCalledTimes(5);
  });

  it("does not cache failed sync IPC replies", () => {
    let reply: unknown = undefined;
    const readSync = vi.fn(() => reply);
    const bridge = createLocalEnvironmentBootstrapsBridge({
      readSync,
      subscribeChanged: () => {},
    });

    expect(() => bridge.getLocalEnvironmentBootstraps()).toThrow(
      "Could not read local environment bootstraps from desktop IPC.",
    );

    reply = [];
    expect(bridge.getLocalEnvironmentBootstraps()).toEqual([]);
    expect(bridge.getLocalEnvironmentBootstraps()).toEqual([]);
    expect(readSync).toHaveBeenCalledTimes(2);
  });

  it("auto-invalidates the cache on wall-clock bootstrap token window rollover", () => {
    expect(DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS).toBe(SHARED_DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS);

    let currentNow = 1_000;
    let bootstraps: readonly DesktopEnvironmentBootstrap[] = [
      {
        id: "primary",
        label: "Local environment",
        runningDistro: null,
        httpBaseUrl: "http://127.0.0.1:3773/",
        wsBaseUrl: "ws://127.0.0.1:3773/",
        bootstrapToken: "window-0-token",
      },
    ];
    let reply: unknown = bootstraps;
    const readSync = vi.fn(() => reply);

    const bridge = createLocalEnvironmentBootstrapsBridge({
      readSync,
      subscribeChanged: () => {},
      now: () => currentNow,
    });

    // Cached across reads within the same 12 h window.
    const first = bridge.getLocalEnvironmentBootstraps();
    currentNow = DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS - 1;
    expect(bridge.getLocalEnvironmentBootstraps()).toBe(first);
    expect(readSync).toHaveBeenCalledTimes(1);

    // Crossing the 12 h boundary invalidates the cache without needing push/focus/visibility.
    currentNow = DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS;
    bootstraps = [{ ...bootstraps[0]!, bootstrapToken: "window-1-token" }];
    reply = bootstraps;
    const rotated = bridge.getLocalEnvironmentBootstraps();
    expect(rotated).toEqual(bootstraps);
    expect(readSync).toHaveBeenCalledTimes(2);

    // Subsequent reads in the new window reuse the fresh snapshot.
    currentNow = DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS + 5_000;
    expect(bridge.getLocalEnvironmentBootstraps()).toBe(rotated);
    expect(readSync).toHaveBeenCalledTimes(2);

    // If a rollover read fails, the stale previous-window cache is not retained.
    currentNow = DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS * 2;
    reply = undefined;
    expect(() => bridge.getLocalEnvironmentBootstraps()).toThrow(
      "Could not read local environment bootstraps from desktop IPC.",
    );
    bootstraps = [{ ...bootstraps[0]!, bootstrapToken: "window-2-token" }];
    reply = bootstraps;
    expect(bridge.getLocalEnvironmentBootstraps()).toEqual(bootstraps);
    expect(readSync).toHaveBeenCalledTimes(4);
  });

  it("isolates throwing change listeners so subsequent listeners still run", () => {
    let emitPush: (() => void) | undefined;
    let token = "token-1";
    const readSync = vi.fn(() => [
      {
        id: "primary",
        label: "Local environment",
        runningDistro: null,
        httpBaseUrl: "http://127.0.0.1:3773/",
        wsBaseUrl: "ws://127.0.0.1:3773/",
        bootstrapToken: token,
      },
    ]);

    const bridge = createLocalEnvironmentBootstrapsBridge({
      readSync,
      subscribeChanged: (listener) => {
        emitPush = listener;
      },
    });

    expect(bridge.getLocalEnvironmentBootstraps()[0]?.bootstrapToken).toBe("token-1");

    const observedTokens: Array<string | undefined> = [];
    const throwingListener = vi.fn(() => {
      throw new Error("listener boom");
    });
    const healthyListener = vi.fn(() => {
      observedTokens.push(bridge.getLocalEnvironmentBootstraps()[0]?.bootstrapToken);
    });

    bridge.onLocalEnvironmentBootstrapsChanged(throwingListener);
    bridge.onLocalEnvironmentBootstrapsChanged(healthyListener);

    token = "token-2";
    expect(() => emitPush?.()).not.toThrow();
    expect(throwingListener).toHaveBeenCalledTimes(1);
    expect(healthyListener).toHaveBeenCalledTimes(1);
    expect(observedTokens).toEqual(["token-2"]);
  });
});
