import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type LegacyClientSettings,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@onicode/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import type { toastManager } from "./ui/toast";

interface MockEnvState {
  phase: "connected" | "disconnected";
  generation: number;
  settings: ServerSettings | null;
  scopes: ReadonlyArray<AuthEnvironmentScope>;
  legacyServer?: boolean;
}

const {
  add,
  update,
  closeToast,
  toastCallbacks,
  openExternal,
  sourceControlCommands,
  serverCommands,
  starred,
  page,
  registryState,
  clientSettingsState,
  serverUpdateCalls,
} = vi.hoisted(() => ({
  add: vi.fn<typeof toastManager.add>(),
  update: vi.fn<typeof toastManager.update>(),
  closeToast: vi.fn<typeof toastManager.close>(),
  toastCallbacks: new Map<string, (() => void) | undefined>(),
  openExternal: vi.fn(async (_url: string) => {}),
  sourceControlCommands: { checkStarred: Symbol("checkStarred"), star: Symbol("star") },
  serverCommands: { updateSettings: Symbol("updateSettings") },
  starred: {
    value: false,
    failed: false,
    starWorks: true,
    deferStar: null as Promise<void> | null,
    duringCheck: () => {},
  },
  page: {
    focused: true,
    activeElement: null as { matches: (selector: string) => boolean } | null,
    events: new EventTarget(),
  },
  registryState: {
    registry: null as AtomRegistry.AtomRegistry | null,
    catalogAtom: null as Atom.Writable<
      { readonly entries: ReadonlyMap<EnvironmentId, { readonly environmentId: EnvironmentId }> },
      { readonly entries: ReadonlyMap<EnvironmentId, { readonly environmentId: EnvironmentId }> }
    > | null,
    connectionAtoms: new Map<
      EnvironmentId,
      Atom.Writable<
        AsyncResult.AsyncResult<{ readonly phase: string; readonly generation: number }>,
        AsyncResult.AsyncResult<{ readonly phase: string; readonly generation: number }>
      >
    >(),
    settingsAtoms: new Map<EnvironmentId, Atom.Writable<ServerSettings | null>>(),
    sessionAtoms: new Map<
      EnvironmentId,
      Atom.Writable<AsyncResult.AsyncResult<AuthSessionState>>
    >(),
    envs: new Map<EnvironmentId, MockEnvState>(),
  },
  clientSettingsState: {
    legacy: {} as LegacyClientSettings,
    clearedLegacyKeys: [] as Array<keyof LegacyClientSettings>,
    hydrated: true,
    hydrateError: null as Error | null,
    listeners: new Set<() => void>(),
    hydrationListeners: new Set<() => void>(),
  },
  serverUpdateCalls: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly patch: ServerSettingsPatch;
  }>,
}));

function getConnectionAtom(environmentId: EnvironmentId) {
  let atom = registryState.connectionAtoms.get(environmentId);
  if (!atom) {
    atom = Atom.make<
      AsyncResult.AsyncResult<{ readonly phase: string; readonly generation: number }>
    >(AsyncResult.initial()).pipe(Atom.keepAlive);
    registryState.connectionAtoms.set(environmentId, atom);
  }
  return atom;
}

function getSettingsAtom(environmentId: EnvironmentId) {
  let atom = registryState.settingsAtoms.get(environmentId);
  if (!atom) {
    atom = Atom.make<ServerSettings | null>(null).pipe(Atom.keepAlive);
    registryState.settingsAtoms.set(environmentId, atom);
  }
  return atom;
}

function getSessionAtom(environmentId: EnvironmentId) {
  let atom = registryState.sessionAtoms.get(environmentId);
  if (!atom) {
    atom = Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(AsyncResult.initial()).pipe(
      Atom.keepAlive,
    );
    registryState.sessionAtoms.set(environmentId, atom);
  }
  return atom;
}

vi.mock("./ui/toast", () => ({ toastManager: { add, update, close: closeToast } }));
vi.mock("../localApi", () => ({ readLocalApi: () => ({ shell: { openExternal } }) }));
vi.mock("../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (atom: Atom.Atom<unknown>) => registryState.registry!.get(atom),
    subscribe: (
      atom: Atom.Atom<unknown>,
      listener: (value: unknown) => void,
      options?: { readonly immediate?: boolean },
    ) => registryState.registry!.subscribe(atom, listener, options),
  },
}));
vi.mock("../connection/catalog", () => ({
  environmentCatalog: {
    get catalogValueAtom() {
      return registryState.catalogAtom!;
    },
    stateAtom: (environmentId: EnvironmentId) => getConnectionAtom(environmentId),
  },
}));
vi.mock("../state/server", () => ({
  serverEnvironment: {
    settingsValueAtom: (environmentId: EnvironmentId) => getSettingsAtom(environmentId),
    updateSettings: serverCommands.updateSettings,
  },
}));
vi.mock("../state/session", async () => {
  const { sessionGrantsScope } = await import("@onicode/contracts");
  return {
    environmentSession: {
      sessionStateAtom: (environmentId: EnvironmentId) => getSessionAtom(environmentId),
    },
    sessionHasScope: (
      result: AsyncResult.AsyncResult<AuthSessionState, unknown>,
      scope: AuthEnvironmentScope,
    ) => {
      const session = AsyncResult.getOrElse(result, () => null);
      return result._tag !== "Failure" && session !== null && sessionGrantsScope(session, scope);
    },
  };
});
vi.mock("../hooks/useSettings", () => ({
  clearLegacyClientSettingsKeys: async (keys: ReadonlyArray<keyof LegacyClientSettings>) => {
    const next: Record<string, unknown> = { ...clientSettingsState.legacy };
    for (const key of keys) {
      if (next[key] !== undefined) {
        delete next[key];
        clientSettingsState.clearedLegacyKeys.push(key);
      }
    }
    clientSettingsState.legacy = next as LegacyClientSettings;
    for (const listener of clientSettingsState.listeners) listener();
  },
  ensureClientSettingsHydrated: async () => {
    if (clientSettingsState.hydrateError) throw clientSettingsState.hydrateError;
    if (!clientSettingsState.hydrated) {
      clientSettingsState.hydrated = true;
      for (const listener of clientSettingsState.hydrationListeners) listener();
    }
  },
  getLegacyClientSettings: () => clientSettingsState.legacy,
  subscribeClientSettings: (listener: () => void) => {
    clientSettingsState.listeners.add(listener);
    return () => {
      clientSettingsState.listeners.delete(listener);
    };
  },
  subscribeClientSettingsHydration: (listener: () => void) => {
    clientSettingsState.hydrationListeners.add(listener);
    return () => {
      clientSettingsState.hydrationListeners.delete(listener);
    };
  },
}));
vi.mock("../state/sourceControl", () => ({ sourceControlEnvironment: sourceControlCommands }));
vi.mock("@onicode/client-runtime/state/runtime", () => ({
  runAtomCommand: async (
    _registry: unknown,
    command: unknown,
    request: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly patch?: ServerSettingsPatch };
    },
  ) => {
    if (command === sourceControlCommands.star) {
      if (starred.deferStar) await starred.deferStar;
      return { _tag: "Success", value: starred.starWorks };
    }
    if (command === sourceControlCommands.checkStarred) {
      starred.duringCheck();
      return starred.failed ? { _tag: "Failure" } : { _tag: "Success", value: starred.value };
    }
    if (command === serverCommands.updateSettings) {
      const patch = request.input.patch ?? {};
      serverUpdateCalls.push({ environmentId: request.environmentId, patch });
      const env = registryState.envs.get(request.environmentId);
      if (!env || env.settings === null) return { _tag: "Failure" };
      // An older server accepts the patch and drops the field it does not know.
      if (env.legacyServer) return { _tag: "Success", value: env.settings };
      const next: ServerSettings = { ...env.settings, ...patch } as ServerSettings;
      env.settings = next;
      registryState.registry!.set(getSettingsAtom(request.environmentId), next);
      return { _tag: "Success", value: next };
    }
    return { _tag: "Failure" };
  },
}));

const environmentId = EnvironmentId.make("environment-1");
const IDLE_MS = 30_000;
const DISMISSED_KEY = "onicode:github-star-prompt:dismissed";

function setEnvironment(id: EnvironmentId, state: Partial<MockEnvState> = {}) {
  const next: MockEnvState = {
    phase: "connected",
    generation: 1,
    settings: DEFAULT_SERVER_SETTINGS,
    scopes: [AuthOrchestrationReadScope, AuthSettingsWriteScope],
    ...registryState.envs.get(id),
    ...state,
  };
  registryState.envs.set(id, next);
  const registry = registryState.registry!;
  registry.set(
    getConnectionAtom(id),
    AsyncResult.success({ phase: next.phase, generation: next.generation }),
  );
  registry.set(getSettingsAtom(id), next.settings);
  registry.set(
    getSessionAtom(id),
    AsyncResult.success({
      authenticated: true,
      auth: {
        policy: "desktop-managed-local" as const,
        bootstrapMethods: ["desktop-bootstrap"] as const,
        sessionMethods: ["bearer-access-token"] as const,
        sessionCookieName: "oni_session",
      },
      scopes: next.scopes,
    } satisfies AuthSessionState),
  );
  registry.set(registryState.catalogAtom!, {
    entries: new Map(
      [...registryState.envs.keys()].map((envId) => [envId, { environmentId: envId }]),
    ),
  });
}

const serverDismissed = (id: EnvironmentId) =>
  registryState.envs.get(id)?.settings?.githubStarPromptDismissed;

function setup({
  sent = 0,
  writable = true,
  alreadyStarred = false,
  clientHydrated = true,
  clientHydrateError = null as Error | null,
  legacyDismissed = false,
  serverSettings = DEFAULT_SERVER_SETTINGS as ServerSettings | null,
  localDismissed = false,
} = {}) {
  vi.clearAllTimers();
  let nextToastId = 0;
  toastCallbacks.clear();
  add.mockReset().mockImplementation((options) => {
    const id = `toast-${++nextToastId}`;
    toastCallbacks.set(id, options.onClose);
    return id;
  });
  update.mockReset();
  closeToast.mockReset().mockImplementation((id) => {
    if (id === undefined) return;
    const onClose = toastCallbacks.get(id);
    toastCallbacks.delete(id);
    onClose?.();
  });
  openExternal.mockClear();
  serverUpdateCalls.length = 0;
  starred.value = alreadyStarred;
  starred.failed = false;
  starred.starWorks = true;
  starred.deferStar = null;
  starred.duringCheck = () => {};
  page.focused = true;
  page.activeElement = null;
  page.events = new EventTarget();

  registryState.registry = AtomRegistry.make();
  registryState.catalogAtom = Atom.make<{
    readonly entries: ReadonlyMap<EnvironmentId, { readonly environmentId: EnvironmentId }>;
  }>({ entries: new Map() }).pipe(Atom.keepAlive);
  registryState.connectionAtoms.clear();
  registryState.settingsAtoms.clear();
  registryState.sessionAtoms.clear();
  registryState.envs.clear();
  setEnvironment(environmentId, { settings: serverSettings });

  clientSettingsState.legacy = legacyDismissed ? { githubStarPromptDismissed: true } : {};
  clientSettingsState.clearedLegacyKeys = [];
  clientSettingsState.hydrated = clientHydrated;
  clientSettingsState.hydrateError = clientHydrateError;
  clientSettingsState.listeners.clear();
  clientSettingsState.hydrationListeners.clear();

  const store = new Map<string, string>([["onicode:github-star-prompt:sent", String(sent)]]);
  if (localDismissed) store.set(DISMISSED_KEY, "true");
  vi.stubGlobal("document", {
    hasFocus: () => page.focused,
    get activeElement() {
      return page.activeElement;
    },
  });
  vi.stubGlobal("window", {
    addEventListener: page.events.addEventListener.bind(page.events),
    removeEventListener: page.events.removeEventListener.bind(page.events),
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (!writable) throw new Error("QuotaExceededError");
        store.set(key, value);
      },
    },
  });
  return store;
}

// A fresh module import stands in for an app reload; storage and settings survive it.
async function startSession() {
  vi.resetModules();
  const session = await import("./GitHubStarPrompt");
  return {
    startSync: session.startGitHubStarPromptSync,
    // Sends a prompt, then leaves the page idle long enough to ask.
    send: async () => {
      const sent = session.recordPromptSent(environmentId);
      await vi.advanceTimersByTimeAsync(IDLE_MS);
      await sent;
    },
    sendWithoutWaiting: () => void session.recordPromptSent(environmentId),
  };
}

describe("recordPromptSent", () => {
  vi.useFakeTimers();

  it("asks after five prompts, once per session, and never again once closed", async () => {
    const store = setup();
    let session = await startSession();
    for (let sent = 0; sent < 5; sent++) await session.send();
    expect(add).not.toHaveBeenCalled();

    await session.send();
    await session.send();
    expect(add).toHaveBeenCalledOnce();

    // A reload without a close saves nothing, so the next session asks again.
    expect(serverDismissed(environmentId)).toBe(false);
    session = await startSession();
    await session.send();
    expect(add).toHaveBeenCalledTimes(2);

    add.mock.lastCall?.[0].onClose?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.get(DISMISSED_KEY)).toBe("true");
    expect(serverDismissed(environmentId)).toBe(true);

    // A reinstall or a new browser has empty localStorage; the server still holds the dismissal.
    store.delete(DISMISSED_KEY);
    session = await startSession();
    for (let sent = 0; sent < 10; sent++) await session.send();
    expect(add).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });

  it("treats stale localStorage dismissal as a local UI suppressor without mutating server state on connect", async () => {
    const store = setup({ sent: 5, localDismissed: true, serverSettings: null });
    setEnvironment(environmentId, { phase: "disconnected", settings: null });
    const session = await startSession();
    const stop = session.startSync();
    await session.send();
    expect(add).not.toHaveBeenCalled();
    expect(store.get(DISMISSED_KEY)).toBe("true");

    setEnvironment(environmentId, { phase: "connected", settings: DEFAULT_SERVER_SETTINGS });
    await vi.advanceTimersByTimeAsync(0);
    expect(serverUpdateCalls).toEqual([]);
    expect(serverDismissed(environmentId)).toBe(false);

    await session.send();
    expect(add).not.toHaveBeenCalled();
    expect(serverUpdateCalls).toEqual([]);
    stop();
    vi.unstubAllGlobals();
  });

  it("treats legacy client dismissal as a local suppressor and clears it only after server state confirms", async () => {
    const store = setup({ sent: 5, legacyDismissed: true });
    const session = await startSession();
    const stop = session.startSync();
    await vi.advanceTimersByTimeAsync(0);

    // Connecting to a server with githubStarPromptDismissed=false must not write unprompted.
    expect(serverUpdateCalls).toEqual([]);
    expect(serverDismissed(environmentId)).toBe(false);
    expect(clientSettingsState.clearedLegacyKeys).toEqual([]);
    expect(clientSettingsState.legacy).toEqual({ githubStarPromptDismissed: true });

    await session.send();
    expect(add).not.toHaveBeenCalled();

    // Once a connected server confirms githubStarPromptDismissed=true, cache locally and clear legacy key.
    setEnvironment(environmentId, {
      settings: { ...DEFAULT_SERVER_SETTINGS, githubStarPromptDismissed: true },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.get(DISMISSED_KEY)).toBe("true");
    expect(clientSettingsState.clearedLegacyKeys).toEqual(["githubStarPromptDismissed"]);
    expect(clientSettingsState.legacy).toEqual({});
    stop();
    vi.unstubAllGlobals();
  });

  it("propagates already-confirmed server dismissal to localStorage and other connected servers", async () => {
    const secondEnvironmentId = EnvironmentId.make("environment-2");
    const store = setup({
      sent: 5,
      serverSettings: { ...DEFAULT_SERVER_SETTINGS, githubStarPromptDismissed: true },
    });
    setEnvironment(secondEnvironmentId, { settings: DEFAULT_SERVER_SETTINGS });

    const session = await startSession();
    const stop = session.startSync();
    await vi.advanceTimersByTimeAsync(0);

    expect(store.get(DISMISSED_KEY)).toBe("true");
    expect(serverUpdateCalls).toEqual([
      { environmentId: secondEnvironmentId, patch: { githubStarPromptDismissed: true } },
    ]);
    expect(serverDismissed(secondEnvironmentId)).toBe(true);
    stop();
    vi.unstubAllGlobals();
  });

  it("closes an open toast silently when another tab sets localStorage without mutating server settings", async () => {
    const store = setup({ sent: 5 });
    const session = await startSession();
    const stop = session.startSync();

    await session.send();
    expect(add).toHaveBeenCalledOnce();
    expect(serverUpdateCalls).toEqual([]);

    store.set(DISMISSED_KEY, "true");
    page.events.dispatchEvent(Object.assign(new Event("storage"), { key: DISMISSED_KEY }));
    await vi.advanceTimersByTimeAsync(0);

    expect(closeToast).toHaveBeenCalledOnce();
    expect(serverUpdateCalls).toEqual([]);
    expect(serverDismissed(environmentId)).toBe(false);
    stop();
    vi.unstubAllGlobals();
  });

  it("ignores buffered onClose replay after silent close during temporary toast provider unmount (P2-b)", async () => {
    const store = setup({ sent: 5 });
    const deferredCloses: Array<() => void> = [];
    closeToast.mockImplementation((id) => {
      if (id === undefined) return;
      const onClose = toastCallbacks.get(id);
      toastCallbacks.delete(id);
      if (onClose !== undefined) deferredCloses.push(onClose);
    });

    const session = await startSession();
    const stop = session.startSync();

    await session.send();
    expect(add).toHaveBeenCalledOnce();
    expect(serverUpdateCalls).toEqual([]);

    // Silent close is buffered while no toast provider is subscribed.
    store.set(DISMISSED_KEY, "true");
    page.events.dispatchEvent(Object.assign(new Event("storage"), { key: DISMISSED_KEY }));
    await vi.advanceTimersByTimeAsync(0);
    expect(closeToast).toHaveBeenCalledOnce();
    expect(deferredCloses).toHaveLength(1);

    // Replaying the buffered close event later must NOT trigger dismiss() or mutate server state.
    for (const replay of deferredCloses) replay();
    await vi.advanceTimersByTimeAsync(0);
    expect(serverUpdateCalls).toEqual([]);
    expect(serverDismissed(environmentId)).toBe(false);

    stop();
    vi.unstubAllGlobals();
  });
});
