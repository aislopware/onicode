import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ManagedPolicySummary,
  type ServerSettings,
} from "@onicode/contracts";
import type { ReactNode } from "react";
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let version = 0;
  return {
    Children: ({ children }: { children?: ReactNode }) => children,
    mocks: {
      settings: null as ServerSettings | null,
      managedPolicy: undefined as ManagedPolicySummary | undefined,
      disabledAgentMcpServerChanges: false,
      connected: true,
      canManage: true,
      canWriteSettings: true,
      agentMcpServers: [] as ReadonlyArray<unknown>,
      updateSettings: vi.fn(),
      signOut: vi.fn(),
      goBack: vi.fn(),
      dispatch: vi.fn(),
      isFocused: vi.fn(() => true),
      confirm: vi.fn(),
      alert: vi.fn(),
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getVersion: () => version,
      notify: () => {
        version++;
        for (const listener of listeners) listener();
      },
    },
  };
});

vi.mock("react-native", () => ({
  View: Children,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 0 }),
}));
vi.mock("uniwind", () => ({
  useResolveClassNames: () => ({}),
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { popTo: vi.fn() },
  useNavigation: () => ({
    goBack: mocks.goBack,
    dispatch: mocks.dispatch,
    isFocused: mocks.isFocused,
    setParams: vi.fn(),
  }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: { readonly key?: string }) => {
    useSyncExternalStore(mocks.subscribe, mocks.getVersion);
    switch (atom?.key) {
      case "settings":
        return mocks.settings;
      case "config":
        return {
          ...(mocks.managedPolicy ? { managedPolicy: mocks.managedPolicy } : {}),
          environment: {
            capabilities: {
              disabledAgentMcpServerChanges: mocks.disabledAgentMcpServerChanges,
            },
          },
        };
      case "canManage":
        return mocks.canManage;
      default:
        return null;
    }
  },
}));
vi.mock("../../state/presentation", () => ({
  useEnvironmentPresentation: () => ({
    presentation: { connection: { phase: mocks.connected ? "connected" : "disconnected" } },
  }),
}));
vi.mock("../../state/profileSync", () => ({
  offersProfileSync: () => false,
  profileSyncEnvironment: { pendingApprovals: () => null },
}));
vi.mock("../../state/query", () => ({
  formatEnvironmentQueryError: () => "Error",
  useEnvironmentQuery: (query: { readonly key?: string } | null) =>
    query?.key === "agentMcpServers"
      ? { data: { servers: mocks.agentMcpServers }, error: null, refresh: vi.fn() }
      : { data: null, error: null, refresh: vi.fn() },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    settingsValueAtom: () => ({ key: "settings" }),
    configValueAtom: () => ({ key: "config" }),
    agentMcpServers: () => ({ key: "agentMcpServers" }),
    mcpGatewaySignInStart: { permissionAtom: () => ({ key: "canManage" }) },
    mcpGatewayServers: () => ({ key: "servers" }),
    mcpGatewaySignOut: { key: "signOut" },
    updateSettings: { key: "updateSettings" },
  },
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => mocks.canWriteSettings,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: { readonly key?: string }) =>
    cmd?.key === "signOut" ? mocks.signOut : mocks.updateSettings,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    accessibilityRole,
  }: {
    children?: ReactNode;
    accessibilityRole?: string;
  }) => <span role={accessibilityRole}>{children}</span>,
  AppTextInput: ({
    value,
    onChangeText,
    accessibilityLabel,
    editable = true,
  }: {
    value?: string;
    onChangeText?: (text: string) => void;
    accessibilityLabel?: string;
    editable?: boolean;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value ?? ""}
      disabled={!editable}
      onChange={(event) => onChangeText?.(event.target.value)}
    />
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    accessibilityLabel,
    disabled,
    onPress,
  }: {
    label: string;
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: (...args: unknown[]) => mocks.alert(...args),
  confirm: (...args: unknown[]) => mocks.confirm(...args),
}));
vi.mock("../../components/ui/ListActionRow", () => ({ ListActionRow: () => null }));
vi.mock("../../components/ui/ListRow", () => ({ ListRow: () => null }));
vi.mock("../../components/ui/ListRowLayout", () => ({
  ListRowLayout: ({
    label,
    detail,
    accessory,
  }: {
    label: string;
    detail?: string;
    accessory?: ReactNode;
  }) => (
    <div>
      <span>{label}</span>
      {detail ? <span>{detail}</span> : null}
      {accessory}
    </div>
  ),
}));
vi.mock("../../components/ui/ListToggleRow", () => ({ ListToggleRow: () => null }));
vi.mock("../../components/ui/RowPressable", () => ({ RowPressable: Children }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/SecretTextInput", () => ({ SecretTextInput: () => null }));
vi.mock("../../components/ui/SegmentedControl", () => ({ SegmentedControl: () => null }));
vi.mock("../connection/ConnectionFormField", () => ({
  ConnectionFormField: ({
    label,
    value,
    editable = true,
    onChangeText,
  }: {
    label: string;
    value: string;
    editable?: boolean;
    onChangeText: (text: string) => void;
  }) => (
    <input
      aria-label={label}
      value={value}
      disabled={!editable}
      onChange={(event) => onChangeText(event.target.value)}
    />
  ),
  LabeledConnectionField: Children,
}));
vi.mock("../threads/McpSignInSheet", () => ({ McpGatewaySignInSheet: () => null }));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Children }));

import {
  SettingsEnvironmentToolEditRouteScreen,
  SettingsEnvironmentToolsRouteScreen,
} from "./SettingsEnvironmentToolsRouteScreen";

const ENV_ID = EnvironmentId.make("env-1");

function settingsWithServers(mcpServers: ServerSettings["mcpServers"]): ServerSettings {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    mcpServers,
  };
}

const GITHUB_SERVER: ServerSettings["mcpServers"][string] = {
  enabled: true,
  transport: {
    type: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    env: [],
  },
};

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.settings = settingsWithServers({ github: GITHUB_SERVER });
  mocks.managedPolicy = undefined;
  mocks.connected = true;
  mocks.canManage = true;
  mocks.canWriteSettings = true;
  mocks.agentMcpServers = [];
  mocks.updateSettings.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  mocks.signOut.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  mocks.goBack.mockReset();
  mocks.dispatch.mockReset();
  mocks.isFocused.mockReset().mockReturnValue(true);
  mocks.confirm.mockReset();
  mocks.alert.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
});

function buttonByText(label: string): HTMLButtonElement {
  const match = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === label,
  );
  if (!match) throw new Error(`Button "${label}" not found`);
  return match;
}

describe("SettingsEnvironmentToolEditRouteScreen", () => {
  it("guards saving and removing once the edited MCP server is deleted elsewhere, even if re-added later", async () => {
    const route = { params: { environmentId: ENV_ID, serverName: "github" } } as never;
    act(() => root.render(<SettingsEnvironmentToolEditRouteScreen route={route} />));

    expect(buttonByText("Save").disabled).toBe(false);
    expect(buttonByText("Remove server").disabled).toBe(false);
    expect(container.textContent).not.toContain("This MCP server no longer exists.");

    // Another client or agent deletes the server while the editor is open.
    mocks.settings = settingsWithServers({});
    act(() => mocks.notify());

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "This MCP server no longer exists.",
    );
    expect(buttonByText("Save").disabled).toBe(true);
    expect(buttonByText("Remove server").disabled).toBe(true);

    // Even if a replacement server with the same name is created later, the stale editor stays locked.
    mocks.settings = settingsWithServers({ github: GITHUB_SERVER });
    act(() => mocks.notify());

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "This MCP server no longer exists.",
    );
    expect(buttonByText("Save").disabled).toBe(true);
    expect(buttonByText("Remove server").disabled).toBe(true);
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });

  it("does not trigger the removed guard while settings are momentarily null during reconnect", () => {
    const route = { params: { environmentId: ENV_ID, serverName: "github" } } as never;
    act(() => root.render(<SettingsEnvironmentToolEditRouteScreen route={route} />));

    mocks.settings = null;
    act(() => mocks.notify());

    expect(container.textContent).not.toContain("This MCP server no longer exists.");
    expect(buttonByText("Save").disabled).toBe(false);

    mocks.settings = settingsWithServers({ github: GITHUB_SERVER });
    act(() => mocks.notify());

    expect(container.textContent).not.toContain("This MCP server no longer exists.");
    expect(buttonByText("Save").disabled).toBe(false);
  });

  it("ignores a stale remove confirmation if the server was already deleted and does not flash an error on own removal", async () => {
    const route = { params: { environmentId: ENV_ID, serverName: "github" } } as never;
    act(() => root.render(<SettingsEnvironmentToolEditRouteScreen route={route} />));

    // Open confirm dialog, then delete & recreate the server from another client before confirming.
    act(() => buttonByText("Remove server").click());
    expect(mocks.confirm).toHaveBeenCalledOnce();
    const staleConfirm = mocks.confirm.mock.calls[0]![0] as { readonly onConfirm: () => void };

    mocks.settings = settingsWithServers({});
    act(() => mocks.notify());
    mocks.settings = settingsWithServers({ github: GITHUB_SERVER });
    act(() => mocks.notify());

    await act(async () => staleConfirm.onConfirm());
    expect(mocks.updateSettings).not.toHaveBeenCalled();
    expect(mocks.signOut).not.toHaveBeenCalled();

    // Fresh edit session: user-initiated removal succeeds without flashing the external-removal alert.
    act(() => root.unmount());
    root = createRoot(container);
    mocks.confirm.mockReset();
    mocks.settings = settingsWithServers({ github: GITHUB_SERVER });
    mocks.updateSettings.mockImplementationOnce(async () => {
      mocks.settings = settingsWithServers({});
      mocks.notify();
      return { _tag: "Success", value: undefined };
    });
    act(() => root.render(<SettingsEnvironmentToolEditRouteScreen route={route} />));

    act(() => buttonByText("Remove server").click());
    const ownConfirm = mocks.confirm.mock.calls[0]![0] as { readonly onConfirm: () => void };
    await act(async () => ownConfirm.onConfirm());

    expect(mocks.goBack).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});

describe("SettingsEnvironmentToolsRouteScreen", () => {
  it("lists turned-off discovered and unlisted agent MCP servers and lets mobile turn them back on", async () => {
    mocks.settings = {
      ...settingsWithServers({ github: GITHUB_SERVER }),
      disabledAgentMcpServers: ["figma", "plugin-only", "plugin-only", "github"],
    };
    mocks.agentMcpServers = [
      {
        name: "figma",
        transport: { type: "http", url: "https://mcp.figma.com", headers: [] },
        sources: [{ agent: "claude", file: "~/.claude.json" }],
      },
    ];
    const route = { params: { environmentId: ENV_ID } } as never;
    act(() => root.render(<SettingsEnvironmentToolsRouteScreen route={route} />));

    const figmaTurnOn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Turn figma back on for agents in Onicode"]',
    );
    const unlistedTurnOn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Turn plugin-only back on for agents in Onicode"]',
    );
    expect(figmaTurnOn).not.toBeNull();
    expect(unlistedTurnOn).not.toBeNull();
    expect(
      container.querySelectorAll(
        'button[aria-label="Turn plugin-only back on for agents in Onicode"]',
      ),
    ).toHaveLength(1);
    expect(
      container.querySelector('button[aria-label="Turn github back on for agents in Onicode"]'),
    ).toBeNull();

    await act(async () => figmaTurnOn!.click());
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: { disabledAgentMcpServers: ["plugin-only", "github"] },
      },
    });

    // When the server advertises disabledAgentMcpServerChanges, mobile sends an atomic patch.
    mocks.updateSettings.mockClear();
    mocks.disabledAgentMcpServerChanges = true;
    act(() => mocks.notify());
    await act(async () => unlistedTurnOn!.click());
    expect(mocks.updateSettings).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: {
        patch: { setDisabledAgentMcpServers: [{ server: "plugin-only", disabled: false }] },
      },
    });
    mocks.disabledAgentMcpServerChanges = false;

    // Managed policy locking disabledAgentMcpServers disables the Turn on buttons.
    mocks.managedPolicy = {
      organization: "Acme",
      lockedSettings: ["disabledAgentMcpServers"],
    };
    act(() => mocks.notify());
    expect(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Turn figma back on for agents in Onicode"]',
      )?.disabled,
    ).toBe(true);
  });
});
