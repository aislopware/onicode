import { mSource } from "gt-react";
import type { AnyRouter } from "@tanstack/react-router";
import {
  EnvironmentId,
  ProjectId,
  type PullRequestRef,
  type PullRequestReviewGuideResult,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { guideRunKey, useGuideRunStore } from "./guideRunStore";
import { startGuideRunNotifications } from "./PullRequestGuideRunCoordinator";

const guides = vi.hoisted(() => ({
  family: null as unknown as (key: string) => unknown,
  inAppNotificationsEnabled: true,
  notificationMode: "notifications" as
    | "off"
    | "notifications"
    | "sound"
    | "notifications-and-sound",
  toastAdd: vi.fn(),
  toastClose: vi.fn(),
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  getClientSettings: (() => ({
    notificationMode: guides.notificationMode,
    inAppNotificationsEnabled: guides.inAppNotificationsEnabled,
  })) as never,
}));
vi.mock(import("../../ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: guides.toastAdd as never,
      close: guides.toastClose as never,
    },
  };
});
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      reviewGuide: ((target: { environmentId: string; input: PullRequestRef }) =>
        guides.family(`${target.environmentId}:${target.input.number}`)) as never,
    },
  };
});

const guideAtom = Atom.family((_key: string) =>
  Atom.make<AsyncResult.AsyncResult<PullRequestReviewGuideResult, never>>(AsyncResult.initial()),
);
guides.family = guideAtom;

const environmentId = EnvironmentId.make("env-1");
function reference(number: number): PullRequestRef {
  return { projectId: ProjectId.make("project-1"), repository: "acme/app", number };
}
const running = {
  guide: null,
  run: { _tag: "Running" },
} as unknown as PullRequestReviewGuideResult;
const idle = { guide: null, run: null } as unknown as PullRequestReviewGuideResult;

function setup() {
  useGuideRunStore.setState({ watches: {} });
  const registry = AtomRegistry.make();
  const refresh = vi.spyOn(registry, "refresh");
  const refreshed = () =>
    refresh.mock.calls.flatMap(([atom]) =>
      [1, 2].filter((number) => atom === guideAtom(`${environmentId}:${number}`)).map(String),
    );
  const stop = startGuideRunNotifications(
    registry,
    { navigate: vi.fn() } as unknown as AnyRouter,
    mSource,
  );
  const watch = (number: number, since = 0) =>
    useGuideRunStore.getState().watch({
      environmentId,
      reference: reference(number),
      title: null,
      previousGuideAt: null,
      previousFailedAt: null,
      since,
    });
  return { registry, refreshed, stop, watch };
}

it("polls each watched run once, however often the watches change", () => {
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  vi.useFakeTimers();
  const { registry, refreshed, stop, watch } = setup();
  registry.set(guideAtom(`${environmentId}:1`), AsyncResult.success(running));
  registry.set(guideAtom(`${environmentId}:2`), AsyncResult.success(running));
  watch(1);
  watch(2);
  vi.advanceTimersByTime(5_000);
  expect(refreshed().toSorted()).toEqual(["1", "2"]);
  stop();
});

it("does not report the previous run's failure when a Running answer starts a watch", () => {
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  vi.useFakeTimers();
  const { registry, stop } = setup();
  const atom = guideAtom(`${environmentId}:1`);
  const key = guideRunKey(environmentId, reference(1));
  registry.set(
    atom,
    AsyncResult.success({
      guide: null,
      run: { _tag: "Failed", failedAt: "2026-10-01T00:00:00.000Z", detail: "old failure" },
    } as unknown as PullRequestReviewGuideResult),
  );
  // What the reviewGuide answer handler does before the Running answer replaces the atom's value.
  useGuideRunStore.getState().watch({
    environmentId,
    reference: reference(1),
    title: null,
    previousGuideAt: null,
    previousFailedAt: null,
    since: 0,
    answeredRunning: true,
  });
  expect(useGuideRunStore.getState().watches[key]).toBeDefined();
  registry.set(atom, AsyncResult.success(running));
  expect(useGuideRunStore.getState().watches[key]).toBeDefined();
  registry.set(atom, AsyncResult.success(idle));
  expect(useGuideRunStore.getState().watches[key]).toBe(undefined);
  stop();
});

it("honors inAppNotificationsEnabled, uses unique Windows tags, calls revealWindow on click, and closes on focus", () => {
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  vi.useFakeTimers();
  guides.toastAdd.mockReset();
  guides.inAppNotificationsEnabled = false;
  guides.notificationMode = "notifications";

  const sent: Array<{
    title: string;
    tag: string;
    close: ReturnType<typeof vi.fn>;
    click: () => void;
  }> = [];
  class FakeNotification extends EventTarget {
    static permission = "granted";
    close = vi.fn();
    readonly tag: string;
    constructor(title: string, options: NotificationOptions) {
      super();
      this.tag = options.tag ?? "";
      sent.push({
        title,
        tag: this.tag,
        close: this.close,
        click: () => this.dispatchEvent(new Event("click")),
      });
    }
  }
  const focusListeners = new Set<() => void>();
  const revealWindow = vi.fn(() => Promise.resolve());
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevNavigator = globalThis.navigator;
  const prevNotification = globalThis.Notification;
  const prevCss = globalThis.CSS;
  let focused = true;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      focus: vi.fn(),
      addEventListener: (_e: string, cb: () => void) => focusListeners.add(cb),
      removeEventListener: (_e: string, cb: () => void) => focusListeners.delete(cb),
      desktopBridge: { revealWindow, onNotificationBadgeClear: () => () => {} },
    },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      visibilityState: "visible",
      hasFocus: () => focused,
      querySelector: () => null,
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { platform: "Win32" },
  });
  Object.defineProperty(globalThis, "Notification", {
    configurable: true,
    value: FakeNotification,
  });
  Object.defineProperty(globalThis, "CSS", {
    configurable: true,
    value: { escape: (value: string) => value },
  });

  try {
    const { registry, stop, watch } = setup();
    const atom = guideAtom(`${environmentId}:1`);
    // When looking and inAppNotificationsEnabled is false, no toast is added.
    registry.set(atom, AsyncResult.success(running));
    watch(1);
    registry.set(
      atom,
      AsyncResult.success({
        guide: { generatedAt: "2026-10-02T00:00:00.000Z" },
        run: null,
      } as unknown as PullRequestReviewGuideResult),
    );
    expect(guides.toastAdd).not.toHaveBeenCalled();

    // When unfocused on Windows, repeat runs get distinct tags, close previous, reveal window on click, and close on focus.
    focused = false;
    registry.set(atom, AsyncResult.success(running));
    watch(1);
    registry.set(
      atom,
      AsyncResult.success({
        guide: { generatedAt: "2026-10-03T00:00:00.000Z" },
        run: null,
      } as unknown as PullRequestReviewGuideResult),
    );
    registry.set(atom, AsyncResult.success(running));
    watch(1);
    registry.set(
      atom,
      AsyncResult.success({
        guide: { generatedAt: "2026-10-04T00:00:00.000Z" },
        run: null,
      } as unknown as PullRequestReviewGuideResult),
    );
    expect(sent).toHaveLength(2);
    expect(sent[1]!.tag).not.toBe(sent[0]!.tag);
    expect(sent[0]!.close).toHaveBeenCalled();

    sent[1]!.click();
    expect(revealWindow).toHaveBeenCalled();

    // A third notification closes on window focus.
    registry.set(atom, AsyncResult.success(running));
    watch(1);
    registry.set(
      atom,
      AsyncResult.success({
        guide: { generatedAt: "2026-10-05T00:00:00.000Z" },
        run: null,
      } as unknown as PullRequestReviewGuideResult),
    );
    for (const listener of focusListeners) listener();
    expect(sent[2]!.close).toHaveBeenCalled();
    stop();
  } finally {
    Object.defineProperty(globalThis, "window", { configurable: true, value: prevWindow });
    Object.defineProperty(globalThis, "document", { configurable: true, value: prevDocument });
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNavigator });
    Object.defineProperty(globalThis, "Notification", {
      configurable: true,
      value: prevNotification,
    });
    Object.defineProperty(globalThis, "CSS", { configurable: true, value: prevCss });
  }
});

it("lets a status read slower than the poll interval finish", async () => {
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  vi.useFakeTimers();
  let reads = 0;
  let interrupted = 0;
  const replies: Array<(result: PullRequestReviewGuideResult) => void> = [];
  const slowAtom = Atom.make(
    Effect.gen(function* () {
      reads += 1;
      if (reads === 1) return running;
      return yield* Effect.promise(
        (signal) =>
          new Promise<PullRequestReviewGuideResult>((resolve) => {
            replies.push(resolve);
            signal.addEventListener("abort", () => {
              interrupted += 1;
            });
          }),
      );
    }),
  );
  const family = guides.family;
  guides.family = () => slowAtom;
  using _family = { [Symbol.dispose]: () => (guides.family = family) };
  vi.stubGlobal("document", { visibilityState: "hidden", hasFocus: () => false });
  using _document = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  const { stop, watch } = setup();
  const key = guideRunKey(environmentId, reference(1));
  watch(1);
  // The first poll starts a read that is still pending when the second poll fires.
  await vi.advanceTimersByTimeAsync(10_000);
  expect(interrupted).toBe(0);
  replies[0]?.({
    guide: null,
    run: { _tag: "Failed", failedAt: "2026-12-01T00:00:00.000Z", detail: "boom" },
  } as unknown as PullRequestReviewGuideResult);
  await vi.advanceTimersByTimeAsync(0);
  expect(useGuideRunStore.getState().watches[key]).toBe(undefined);
  stop();
});
