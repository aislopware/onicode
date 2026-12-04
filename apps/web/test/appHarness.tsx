// Reusable in-memory full-app browser integration harness (`await using app = await renderApp(...)`).
// Mounts the real `<AppRoot>` + TanStack Router + `client-runtime` against `fakeEnvironment.ts`
// so full UI + WebSocket RPC flows run in headless Chromium in milliseconds with deterministic cleanup.
import { createMemoryHistory } from "@tanstack/react-router";
import {
  AVAILABLE_CONNECTION_STATE,
  type ConnectionAttemptError,
  type SupervisorConnectionPhase,
} from "@onicode/client-runtime/connection";
import { runAtomCommand } from "@onicode/client-runtime/state/runtime";
import type {
  OrchestrationV2Command,
  OrchestrationV2ThreadStreamItem,
  ThreadId,
} from "@onicode/contracts";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@onicode/contracts/settings";
import { AsyncResult } from "effect/reactivity";
import { expect, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// Pre-import lazily routed ChatView so React Compiler transform stays outside individual test budgets.
import "~/components/ChatView";
import { environmentCatalog } from "~/connection/catalog";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
// App styles keep the composer overlay out of normal flow during layout measurements.
import "~/index.css";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  dispatchedCommands,
  dropConnection,
  emitShellThread,
  emitThreadEvent,
  installFakeEnvironment,
  rejectPendingCommand,
  type FakeThread,
} from "./fakeEnvironment";
import { act, asyncDisposeWithTest, render, type Screen } from "./render";

type ThreadEvent = Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }>["event"];
type FakeEnvironmentOptions = Parameters<typeof installFakeEnvironment>[1];

export interface RenderAppOptions {
  readonly threads: ReadonlyArray<FakeThread>;
  readonly initialThreadId?: ThreadId;
  readonly initialPath?: string;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly clientSettings?: Partial<ClientSettings>;
  readonly environment?: FakeEnvironmentOptions;
}

export interface AppHarness extends AsyncDisposable {
  readonly screen: Screen;
  readonly router: ReturnType<typeof getRouter>;
  readonly threadPath: (threadId: ThreadId) => string;
  readonly navigateToThread: (threadId: ThreadId) => Promise<void>;
  readonly dispatchedCommands: () => ReadonlyArray<OrchestrationV2Command>;
  readonly waitForCommand: <T extends OrchestrationV2Command = OrchestrationV2Command>(
    predicate: (command: OrchestrationV2Command) => command is T,
  ) => Promise<T>;
  readonly emitThreadEvent: (
    threadId: ThreadId,
    event: Pick<ThreadEvent, "type" | "payload">,
  ) => Promise<void>;
  readonly rejectPendingCommand: (message: string) => Promise<void>;
  readonly connectionPhase: () => SupervisorConnectionPhase;
  readonly dropConnection: (input: {
    readonly lost: ConnectionAttemptError;
    readonly refusal: ConnectionAttemptError;
  }) => Promise<{ readonly reconnected: Promise<void> }>;
  readonly reconnect: () => Promise<void>;
}

/**
 * Renders the full Onicode desktop web app against an in-memory environment server.
 * Acquire with `await using app = await renderApp(...)` so router, DOM, settings, and socket
 * reconnect state always dispose cleanly even if a test fails.
 */
export async function renderApp(options: RenderAppOptions): Promise<AppHarness> {
  const { width, height } = options.viewport ?? { width: 1400, height: 900 };
  await page.viewport(width, height);

  const environment = installFakeEnvironment(options.threads, options.environment);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    ...options.clientSettings,
  });

  const threadPath = (threadId: ThreadId) => `/${ENVIRONMENT_ID}/${threadId}`;
  const firstThreadId = options.initialThreadId ?? options.threads[0]?.id;
  const initialEntry =
    options.initialPath ?? (firstThreadId !== undefined ? threadPath(firstThreadId) : "/");

  const router = getRouter(createMemoryHistory({ initialEntries: [initialEntry] }));
  await router.load();

  let mountedScreen: Screen | undefined;
  try {
    mountedScreen = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    // Sync newly installed threads onto any shell stream carried over from an earlier test.
    for (const thread of options.threads) {
      if (!thread.olderSettled) await emitShellThread(thread.id);
    }
  } catch (error) {
    try {
      await mountedScreen?.[Symbol.asyncDispose]();
    } finally {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      environment[Symbol.dispose]();
    }
    throw error;
  }
  const screen = mountedScreen;

  const stateAtom = environmentCatalog.stateAtom(ENVIRONMENT_ID);
  const unmountConnectionState = appAtomRegistry.mount(stateAtom);
  const connectionPhase = (): SupervisorConnectionPhase =>
    AsyncResult.getOrElse(appAtomRegistry.get(stateAtom), () => AVAILABLE_CONNECTION_STATE).phase;

  let pendingReconnect: Promise<void> | null = null;

  const reconnect = async (): Promise<void> => {
    const reconnected = pendingReconnect;
    if (reconnected === null) return;
    pendingReconnect = null;
    await vi.waitFor(() => {
      const phase = connectionPhase();
      expect(phase === "blocked" || phase === "connected").toBe(true);
    });
    if (connectionPhase() !== "connected") {
      await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, ENVIRONMENT_ID);
      await reconnected;
      await vi.waitFor(() => expect(connectionPhase()).toBe("connected"));
    }
  };

  const cleanup = asyncDisposeWithTest(async () => {
    try {
      await reconnect();
    } finally {
      try {
        unmountConnectionState();
        await screen[Symbol.asyncDispose]();
      } finally {
        __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
        environment[Symbol.dispose]();
      }
    }
  });

  return {
    screen,
    router,
    threadPath,
    navigateToThread: async (threadId) => {
      await act(() =>
        router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: ENVIRONMENT_ID, threadId },
        }),
      );
    },
    dispatchedCommands,
    waitForCommand: async <T extends OrchestrationV2Command = OrchestrationV2Command>(
      predicate: (command: OrchestrationV2Command) => command is T,
    ): Promise<T> => {
      let matched: T | undefined;
      await vi.waitFor(() => {
        matched = dispatchedCommands().find(predicate);
        expect(matched).toBeDefined();
      });
      return matched!;
    },
    emitThreadEvent,
    rejectPendingCommand,
    connectionPhase,
    dropConnection: async (input) => {
      const result = await dropConnection(input);
      pendingReconnect = result.reconnected;
      if (input.refusal._tag === "ConnectionBlockedError") {
        // Wait until the automatic post-drop retry consumes `refusal` and enters `blocked`
        // so a subsequent `reconnect()` never races with the initial refusal.
        await vi.waitFor(() => expect(connectionPhase()).toBe("blocked"));
      }
      return result;
    },
    reconnect,
    [Symbol.asyncDispose]: () => cleanup[Symbol.asyncDispose](),
  };
}
