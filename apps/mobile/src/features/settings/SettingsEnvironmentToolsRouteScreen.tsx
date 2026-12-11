import { useAtomValue } from "@effect/atom-react";
import {
  classifyMcpServerGroup,
  configOf,
  draftOf,
  draftProblem,
  formatAgentSourcesCompact,
  groupMcpServers,
  isAgentMcpServerInOnicode,
  keepsSavedClientSecret,
  keepsSavedValue,
  mcpServerEntry,
  mcpServerNeedsSignOut,
  mcpServerNote,
  mcpSignInDismissalPatch,
  newVariableDraft,
  sortAgentMcpServers,
  type McpServerDraft,
  type McpServerDraftProblem,
  type McpServerGroup,
  type McpServerNote,
  type McpVariableDraft,
} from "@onicode/client-runtime/mcp-servers";
import { writeAgentMcpServerOff } from "@onicode/client-runtime/state/server";
import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  mcpServerTransportSummary,
  suggestMcpServerName,
  type AgentMcpServer,
  type EnvironmentId,
  type McpGatewayServer,
  type McpServerConfig,
  type ServerSettings,
} from "@onicode/contracts";
import { isAgentMcpServerOff } from "@onicode/shared/agentTools";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useResolveClassNames } from "uniwind";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { RowPressable } from "../../components/ui/RowPressable";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useEnvironmentPresentation } from "../../state/presentation";
import { offersProfileSync, profileSyncEnvironment } from "../../state/profileSync";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ConnectionFormField, LabeledConnectionField } from "../connection/ConnectionFormField";
import { McpGatewaySignInSheet } from "../threads/McpSignInSheet";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

const INPUT_CLASS = "rounded-[14px] px-4 py-3.5";

/** Settings → Environment → MCP servers: upstream MCP servers every agent on this environment gets. */
export function SettingsEnvironmentToolsRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly signInServer?: string;
}>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environmentId, signInServer } = route.params;
  const { presentation } = useEnvironmentPresentation(environmentId);
  const connected = presentation?.connection.phase === "connected";
  return (
    <SettingsScreen title={gt`MCP servers`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        keyboardShouldPersistTaps="handled"
      >
        {!connected ? (
          <Text className="px-2 text-base text-foreground-muted">
            <T>Connect to the environment first.</T>
          </Text>
        ) : (
          <EnvironmentMcpServers
            key={environmentId}
            environmentId={environmentId}
            pendingSignInServer={signInServer}
          />
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

/** Add, edit or import one MCP server on an environment, including OAuth client and callback port. */
export function SettingsEnvironmentToolEditRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly serverName?: string;
  readonly importServer?: AgentMcpServer;
}>) {
  const gt = useGT();
  const { environmentId, serverName, importServer } = route.params;
  const title =
    serverName !== undefined
      ? gt`Edit ${{ server: serverName }}`
      : importServer !== undefined
        ? gt`Add ${{ server: importServer.name }}`
        : gt`Add MCP server`;
  const formKey = `${environmentId}\n${serverName ?? ""}\n${importServer?.name ?? ""}`;
  return (
    <SettingsScreen title={title}>
      <EnvironmentToolEditBody
        key={formKey}
        environmentId={environmentId}
        serverName={serverName}
        importServer={importServer}
      />
    </SettingsScreen>
  );
}

function EnvironmentToolEditBody({
  environmentId,
  serverName,
  importServer,
}: {
  readonly environmentId: EnvironmentId;
  readonly serverName: string | undefined;
  readonly importServer: AgentMcpServer | undefined;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { presentation } = useEnvironmentPresentation(environmentId);
  const connected = presentation?.connection.phase === "connected";
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canManage = useAtomValue(
    serverEnvironment.mcpGatewaySignInStart.permissionAtom(environmentId),
  );
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const configs = settings?.mcpServers ?? {};
  const existing = serverName === undefined ? undefined : mcpServerEntry(configs, serverName);
  // Latch the initial server config so remove or a brief reconnect doesn't flash or wipe edits.
  const [latchedConfig, setLatchedConfig] = useState<McpServerConfig | undefined>(() => existing);
  if (latchedConfig === undefined && existing !== undefined) {
    setLatchedConfig(existing);
  }
  const editConfig = serverName === undefined ? undefined : latchedConfig;
  const policy = config?.managedPolicy;
  const managed = policy ? gt`Managed by ${{ organization: policy.organization }}.` : undefined;
  const lockedReason =
    serverName !== undefined
      ? isManagedSettingPath(policy, `mcpServers.${serverName}`)
        ? managed
        : undefined
      : policy?.lockedSettings.includes("mcpServers") === true
        ? managed
        : undefined;
  const permissionReason =
    !canManage || !canWriteSettings
      ? gt`This connection lacks permission to change settings on this environment.`
      : undefined;
  const readOnlyReason = lockedReason ?? permissionReason;
  return (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      className="flex-1"
      contentContainerClassName="gap-6 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      keyboardShouldPersistTaps="handled"
    >
      {serverName !== undefined && editConfig === undefined ? (
        !connected ? (
          <Text className="px-2 text-base text-foreground-muted">
            <T>Connect to the environment first.</T>
          </Text>
        ) : settings === null ? (
          <Text accessibilityRole="progressbar" className="px-2 text-base text-foreground-muted">
            <T>Loading server settings…</T>
          </Text>
        ) : (
          <Text className="px-2 text-base text-foreground-muted">
            <T>This server is no longer configured on this environment.</T>
          </Text>
        )
      ) : (
        <McpServerEditForm
          environmentId={environmentId}
          configs={configs}
          settingsLoaded={settings !== null}
          editName={serverName}
          editConfig={editConfig}
          importServer={importServer}
          readOnlyReason={readOnlyReason}
        />
      )}
    </ScreenScrollView>
  );
}

function EnvironmentMcpServers({
  environmentId,
  pendingSignInServer,
}: {
  readonly environmentId: EnvironmentId;
  readonly pendingSignInServer: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canManage = useAtomValue(
    serverEnvironment.mcpGatewaySignInStart.permissionAtom(environmentId),
  );
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const configs = settings?.mcpServers ?? {};
  const dismissedSignIns = Array.from(new Set(settings?.dismissedMcpSignIns ?? [])).sort(
    (left, right) => left.localeCompare(right),
  );
  const dismissedSignInSet = new Set(dismissedSignIns);
  const canEdit = canManage && canWriteSettings && settings !== null;
  const policy = config?.managedPolicy;
  const managed = policy ? gt`Managed by ${{ organization: policy.organization }}.` : undefined;
  const addLocked = policy?.lockedSettings.includes("mcpServers") === true;
  const addLockedReason = addLocked ? managed : undefined;
  const lockedReason = (name: string) =>
    isManagedSettingPath(policy, `mcpServers.${name}`) ? managed : undefined;
  const dismissedSignInsLockedReason = isManagedSettingPath(policy, "dismissedMcpSignIns")
    ? managed
    : undefined;
  const disabledAgentMcpServersLockedReason = isManagedSettingPath(
    policy,
    "disabledAgentMcpServers",
  )
    ? managed
    : undefined;
  const canRestoreDismissedSignIns =
    canWriteSettings && settings !== null && dismissedSignInsLockedReason === undefined;
  const canSwitchAgentMcpServers =
    canWriteSettings && settings !== null && disabledAgentMcpServersLockedReason === undefined;

  const query = useEnvironmentQuery(
    serverEnvironment.mcpGatewayServers({ environmentId, input: {} }),
  );
  const syncCapable = offersProfileSync(config);
  const pendingQuery = useEnvironmentQuery(
    syncCapable ? profileSyncEnvironment.pendingApprovals({ environmentId, input: {} }) : null,
  );
  const pendingMcpApprovals = (pendingQuery.data?.approvals ?? []).filter(
    (entry) => entry.ns === "mcp",
  );
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [signingOut, setSigningOut] = useState<string | null>(null);
  const [restoringDismissals, setRestoringDismissals] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [signInServer, setSignInServer] = useState<string | null>(null);
  const [handledSignInParam, setHandledSignInParam] = useState<string | undefined>(undefined);
  if (pendingSignInServer === undefined && handledSignInParam !== undefined) {
    setHandledSignInParam(undefined);
  } else if (
    pendingSignInServer !== undefined &&
    handledSignInParam !== pendingSignInServer &&
    query.data !== null
  ) {
    const match = query.data.servers.find((entry) => entry.name === pendingSignInServer);
    if (match !== undefined) {
      setHandledSignInParam(pendingSignInServer);
      if (canManage && match.signIn === "signed-out" && match.unavailable === undefined) {
        setSignInServer(match.name);
      }
    }
  }
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- clears the one-shot navigation route param once the added server appears in gateway status
  useEffect(() => {
    if (pendingSignInServer !== undefined && handledSignInParam === pendingSignInServer) {
      navigation.setParams({ signInServer: undefined } as never);
    }
  }, [pendingSignInServer, handledSignInParam, navigation]);

  const handleSignOut = async (serverName: string) => {
    setSigningOut(serverName);
    const result = await signOut({ environmentId, input: { server: serverName } });
    setSigningOut(null);
    if (result._tag === "Failure") {
      Dialog.alert(
        gt`Couldn't sign out of ${{ server: serverName }}`,
        formatEnvironmentQueryError(result.cause, m),
      );
    }
  };

  const handleRestoreSignInPrompt = async (serverName: string) => {
    if (restoringDismissals.has(serverName)) return;
    setRestoringDismissals((current) => new Set([...current, serverName]));
    const result = await updateSettings({
      environmentId,
      input: {
        patch: mcpSignInDismissalPatch({
          server: serverName,
          dismissed: false,
          currentDismissed: settings?.dismissedMcpSignIns ?? [],
          supportsAtomicChanges:
            config?.environment.capabilities.mcpSignInDismissalChanges === true,
        }),
      },
    }).finally(() =>
      setRestoringDismissals((current) => {
        const next = new Set(current);
        next.delete(serverName);
        return next;
      }),
    );
    if (result._tag === "Failure") {
      Dialog.alert(
        gt`Couldn't restore sign-in prompt for ${{ server: serverName }}`,
        formatEnvironmentQueryError(result.cause, m),
      );
    }
  };

  const groupTitle = (group: McpServerGroup) => {
    switch (group) {
      case "signed-in":
        return gt({ context: "MCP server group heading" })`Signed in`;
      case "needs-sign-in":
        return gt({ context: "MCP server group heading" })`Needs sign-in`;
      case "other":
        return gt({ context: "MCP server group heading" })`Other servers`;
    }
  };

  return (
    <>
      <Text className="px-2 text-sm leading-5 text-foreground-muted">
        <T>
          MCP servers every agent on this environment gets. Configure URLs, commands, headers, and
          OAuth clients including fixed callback ports.
        </T>
      </Text>
      {pendingMcpApprovals.length > 0 ? (
        <SettingsSection title={gt`Pending sync approval`}>
          <ListActionRow
            icon="exclamationmark.shield"
            label={gt`${{ count: pendingMcpApprovals.length }} synced MCP servers waiting`}
            description={gt`Review and approve synced MCP servers before agents here can start them.`}
            onPress={() => navigation.navigate("SettingsSyncAttention", { environmentId })}
          />
        </SettingsSection>
      ) : null}
      {canManage && !canWriteSettings ? (
        <Text className="px-2 text-sm text-foreground-muted">
          <T>This connection lacks permission to change settings on this environment.</T>
        </Text>
      ) : addLockedReason !== undefined ? (
        <Text className="px-2 text-sm text-foreground-muted">{addLockedReason}</Text>
      ) : null}
      {query.data === null ? (
        query.error === null ? (
          <Text accessibilityRole="progressbar" className="px-2 text-base text-foreground-muted">
            <T>Checking your MCP servers…</T>
          </Text>
        ) : (
          <SettingsSection title={gt`MCP servers`}>
            <View className="gap-3 p-4">
              <Text selectable accessibilityRole="alert" className="text-sm text-danger-foreground">
                {query.error}
              </Text>
              <Button label={gt`Try again`} onPress={() => query.refresh()} />
            </View>
          </SettingsSection>
        )
      ) : query.data.servers.length === 0 ? (
        <SettingsSection title={gt`MCP servers`}>
          <Text className="px-4 py-3 text-sm text-foreground-muted">
            {canManage ? (
              <T>No MCP servers yet. Add one here, or from the servers your agents use below.</T>
            ) : (
              <T>No MCP servers configured on this environment.</T>
            )}
          </Text>
          {canEdit && !addLocked ? (
            <ListActionRow
              icon="plus"
              label={gt`Add server`}
              onPress={() => navigation.navigate("SettingsEnvironmentToolEdit", { environmentId })}
            />
          ) : null}
        </SettingsSection>
      ) : (
        <>
          {(() => {
            const { groups, showGroupHeaders } = groupMcpServers(query.data.servers);
            return groups.map(({ group, servers }) => (
              <SettingsSection
                key={group}
                title={showGroupHeaders ? groupTitle(group) : gt`MCP servers`}
              >
                {servers.map((server) => (
                  <McpGatewayRow
                    key={server.name}
                    server={server}
                    config={mcpServerEntry(configs, server.name)}
                    signInPromptDismissed={dismissedSignInSet.has(server.name)}
                    canManage={canManage}
                    canEdit={canEdit}
                    lockedReason={lockedReason(server.name)}
                    signingOut={signingOut === server.name}
                    isRefreshing={query.isPending}
                    onSignIn={() => setSignInServer(server.name)}
                    onSignOut={() => void handleSignOut(server.name)}
                    onRecheck={() => query.refresh()}
                    onEdit={() =>
                      navigation.navigate("SettingsEnvironmentToolEdit", {
                        environmentId,
                        serverName: server.name,
                      })
                    }
                  />
                ))}
              </SettingsSection>
            ));
          })()}
          {canEdit && !addLocked ? (
            <SettingsSection>
              <ListActionRow
                icon="plus"
                label={gt`Add server`}
                onPress={() =>
                  navigation.navigate("SettingsEnvironmentToolEdit", { environmentId })
                }
              />
            </SettingsSection>
          ) : null}
        </>
      )}
      {dismissedSignIns.length > 0 ? (
        <SettingsSection
          title={gt`Dismissed sign-in prompts`}
          footer={
            dismissedSignInsLockedReason ??
            (!canWriteSettings
              ? gt`This connection lacks permission to change settings on this environment.`
              : gt`New threads won't ask to sign in to these MCP servers until you sign in or turn prompts back on.`)
          }
        >
          {dismissedSignIns.map((server) => {
            const busy = restoringDismissals.has(server);
            return (
              <ListRowLayout
                key={server}
                icon="eye.slash"
                label={server}
                accessory={
                  <Button
                    label={gt`Show again`}
                    accessibilityLabel={gt`Show sign-in prompt again for ${{ server }}`}
                    size="compact"
                    tone="secondary"
                    loading={busy}
                    disabled={!canRestoreDismissedSignIns || busy}
                    onPress={() => void handleRestoreSignInPrompt(server)}
                  />
                }
              />
            );
          })}
        </SettingsSection>
      ) : null}
      {canManage ? (
        <AgentMcpServersSection
          environmentId={environmentId}
          configs={configs}
          serversOff={settings?.disabledAgentMcpServers ?? []}
          projectOverrides={settings?.projectSettingsOverrides ?? {}}
          canSwitch={canSwitchAgentMcpServers}
          switchLockedReason={disabledAgentMcpServersLockedReason}
          supportsAtomicChanges={
            config?.environment?.capabilities?.disabledAgentMcpServerChanges === true
          }
          canAdd={canEdit && !addLocked}
          onImport={(server) =>
            navigation.navigate("SettingsEnvironmentToolEdit", {
              environmentId,
              importServer: server,
            })
          }
        />
      ) : null}
      {signInServer !== null ? (
        <McpGatewaySignInSheet
          environmentId={environmentId}
          server={signInServer}
          onClose={() => setSignInServer(null)}
        />
      ) : null}
    </>
  );
}

function McpGatewayRow({
  server,
  config,
  signInPromptDismissed,
  canManage,
  canEdit,
  lockedReason,
  signingOut,
  isRefreshing,
  onSignIn,
  onSignOut,
  onRecheck,
  onEdit,
}: {
  readonly server: McpGatewayServer;
  readonly config: McpServerConfig | undefined;
  readonly signInPromptDismissed: boolean;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly lockedReason: string | undefined;
  readonly signingOut: boolean;
  readonly isRefreshing: boolean;
  readonly onSignIn: () => void;
  readonly onSignOut: () => void;
  readonly onRecheck: () => void;
  readonly onEdit: () => void;
}) {
  const gt = useGT();
  const rippleStyle = useResolveClassNames("bg-subtle-strong");
  const group = classifyMcpServerGroup(server);
  const offersSignIn = server.signIn === "signed-out" && server.unavailable === undefined;
  const note = mcpServerNote(server, config, { signInPromptDismissed });
  const noteText = note === null ? undefined : mcpServerNoteLabel(note, gt);
  const editable = config !== undefined && canEdit && lockedReason === undefined;
  const turnedOff = server.unavailable === "turned-off";
  const icon =
    config?.transport.type === "stdio" || server.unavailable === "runs-locally"
      ? ("terminal" as const)
      : ("globe" as const);

  const descriptionParts = [
    server.summary,
    noteText,
    lockedReason,
    config === undefined ? gt`Managed by a plugin.` : undefined,
  ].filter((part): part is string => part !== undefined && part.length > 0);
  const description = descriptionParts.join(" · ");

  const action = !canManage ? null : server.signIn === "signed-in" ? (
    <Button
      label={signingOut ? gt`Signing out…` : gt`Sign out`}
      size="compact"
      tone="secondary"
      disabled={signingOut}
      onPress={onSignOut}
    />
  ) : group === "needs-sign-in" ? (
    <Button
      label={gt`Sign in`}
      size="compact"
      tone={offersSignIn ? "primary" : "secondary"}
      disabled={!offersSignIn}
      onPress={onSignIn}
    />
  ) : note?.kind === "unreachable" ? (
    <Button
      label={isRefreshing ? gt`Checking…` : gt`Check again`}
      size="compact"
      tone="secondary"
      disabled={isRefreshing}
      onPress={onRecheck}
    />
  ) : null;

  if (!editable) {
    return (
      <ListRowLayout
        icon={icon}
        label={server.name}
        description={description}
        disabled={turnedOff}
        accessory={action}
      />
    );
  }
  if (action === null) {
    return (
      <ListRow
        icon={icon}
        label={server.name}
        description={description}
        dimmed={turnedOff}
        onPress={onEdit}
      />
    );
  }
  return (
    <View className="flex-row items-center bg-grouped-card">
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={[server.name, description].filter(Boolean).join(", ")}
        accessibilityHint={gt`Edit ${{ server: server.name }}`}
        android_ripple={{ color: rippleStyle.backgroundColor }}
        className="min-w-0 flex-1 bg-grouped-card"
        onPress={onEdit}
      >
        <ListRowLayout
          icon={icon}
          label={server.name}
          description={description}
          disabled={turnedOff}
        />
      </RowPressable>
      <View className="pr-4">{action}</View>
    </View>
  );
}

function mcpServerNoteLabel(note: McpServerNote, gt: ReturnType<typeof useGT>): string {
  switch (note.kind) {
    case "signed-in-turned-off":
      return gt`Signed in, turned off`;
    case "signed-in-local":
      return gt`Signed in, runs locally`;
    case "signed-in-insecure":
      return gt`Signed in, needs HTTPS`;
    case "labs-off-signed-in":
    case "labs-off-signed-out":
      return gt({ context: "MCP server requires updating Onicode on that machine" })`Update needed`;
    case "sign-in-dismissed":
      return gt`Sign-in prompts off`;
    case "code-mode":
      return gt`Code mode`;
    case "unreachable":
      return gt`Unreachable`;
    case "headers":
      return gt`Uses headers`;
    case "no-sign-in":
      return gt`No sign-in`;
    case "local":
      return gt`Runs locally`;
    case "insecure":
      return gt`Needs HTTPS`;
    case "turned-off":
      return gt({ context: "MCP server status" })`Off`;
  }
}

function AgentMcpServersSection({
  environmentId,
  configs,
  serversOff,
  projectOverrides,
  canSwitch,
  switchLockedReason,
  supportsAtomicChanges,
  canAdd,
  onImport,
}: {
  readonly environmentId: EnvironmentId;
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  /** The agents' own servers Onicode's agent sessions skip, by name. */
  readonly serversOff: ReadonlyArray<string>;
  readonly projectOverrides: ServerSettings["projectSettingsOverrides"];
  readonly canSwitch: boolean;
  readonly switchLockedReason: string | undefined;
  readonly supportsAtomicChanges: boolean;
  readonly canAdd: boolean;
  readonly onImport: (server: AgentMcpServer) => void;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.agentMcpServers({ environmentId, input: {} }),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const isOff = (name: string) =>
    isAgentMcpServerOff(
      {
        disabledAgentMcpServers: serversOff,
        mcpServers: configs,
        projectSettingsOverrides: projectOverrides,
      },
      name,
    );
  const turnOnButton = (name: string) => (
    <Button
      label={gt({ context: "lets agents load an MCP server again" })`Turn on`}
      accessibilityLabel={gt`Turn ${{ server: name }} back on for agents in Onicode`}
      size="compact"
      tone="secondary"
      disabled={!canSwitch}
      onPress={() =>
        void writeAgentMcpServerOff(
          environmentId,
          serversOff,
          { server: name, off: false },
          (patch) => updateSettings({ environmentId, input: { patch } }),
          { supportsAtomicChanges },
        )
      }
    />
  );
  if (query.data === null) {
    if (query.error === null) return null;
    return (
      <SettingsSection title={gt`From your agents`}>
        <View className="gap-3 p-4">
          <Text selectable accessibilityRole="alert" className="text-sm text-danger-foreground">
            {query.error}
          </Text>
          <Button label={gt`Try again`} size="compact" tone="secondary" onPress={query.refresh} />
        </View>
      </SettingsSection>
    );
  }
  const found = new Set(query.data.servers.map((server) => server.name));
  const unlisted = [...new Set(serversOff)].filter((name) => isOff(name) && !found.has(name));
  if (query.data.servers.length === 0 && unlisted.length === 0) return null;
  const sorted = sortAgentMcpServers(query.data.servers, configs);
  const hasOffServer = unlisted.length > 0 || sorted.some((server) => isOff(server.name));
  const footerBase = gt`Servers found in your agents' own config files. Adding one copies it into Onicode without changing the original file.`;
  const footer =
    hasOffServer && switchLockedReason !== undefined
      ? `${footerBase} ${switchLockedReason}`
      : footerBase;
  return (
    <SettingsSection title={gt`From your agents`} footer={footer}>
      {sorted.map((server) => {
        const added = isAgentMcpServerInOnicode(server, configs);
        const unsupported = server.transport === undefined;
        const off = isOff(server.name);
        const summary =
          server.transport === undefined ? undefined : mcpServerTransportSummary(server.transport);
        const from = formatAgentSourcesCompact(server.sources);
        const description = [
          summary,
          from,
          unsupported ? gt`Uses a transport Onicode doesn't support.` : undefined,
        ]
          .filter((part): part is string => part !== undefined && part.length > 0)
          .join(" · ");
        return (
          <ListRowLayout
            key={`${server.name}\n${server.sources.map((source) => `${source.file}:${source.project ?? ""}`).join("\n")}`}
            icon="tray.and.arrow.down"
            label={server.name}
            description={description}
            detail={
              off
                ? gt`Turned off`
                : added
                  ? gt({ context: "MCP server already added to Onicode" })`Added`
                  : undefined
            }
            accessory={
              off ? (
                turnOnButton(server.name)
              ) : !added && !unsupported && canAdd ? (
                <Button
                  label={gt({ context: "import MCP server into Onicode" })`Add`}
                  size="compact"
                  tone="secondary"
                  onPress={() => onImport(server)}
                />
              ) : null
            }
          />
        );
      })}
      {unlisted.map((name) => (
        <ListRowLayout
          key={`off:${name}`}
          icon="tray.and.arrow.down"
          label={name}
          detail={gt`Turned off`}
          accessory={turnOnButton(name)}
        />
      ))}
    </SettingsSection>
  );
}

function initialDraft(
  configs: Readonly<Record<string, McpServerConfig>>,
  editName: string | undefined,
  editConfig: McpServerConfig | undefined,
  importServer: AgentMcpServer | undefined,
): McpServerDraft {
  if (editName !== undefined && editConfig !== undefined) {
    return draftOf(editName, editConfig.transport);
  }
  if (importServer !== undefined) {
    return draftOf(
      suggestMcpServerName(importServer.name, new Set(Object.keys(configs))),
      importServer.transport,
    );
  }
  return draftOf("");
}

function McpServerEditForm({
  environmentId,
  configs,
  settingsLoaded,
  editName,
  editConfig,
  importServer,
  readOnlyReason,
}: {
  readonly environmentId: EnvironmentId;
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  readonly settingsLoaded: boolean;
  readonly editName: string | undefined;
  readonly editConfig: McpServerConfig | undefined;
  readonly importServer: AgentMcpServer | undefined;
  readonly readOnlyReason: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const isEdit = editName !== undefined && editConfig !== undefined;
  const readOnly = readOnlyReason !== undefined;
  // Another client or an agent can remove the server while this is open, and saving would add it
  // back. Once gone it stays gone, so a replacement with the same name is never overwritten.
  const [removed, setRemoved] = useState(false);
  const [removedBySelf, setRemovedBySelf] = useState(false);
  const removedNow =
    !removed && isEdit && settingsLoaded && mcpServerEntry(configs, editName) === undefined;
  if (removedNow) {
    setRemoved(true);
  }
  const serverRemoved = removed || removedNow;
  const removedRef = useRef(serverRemoved);
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- keeps the native Dialog.confirm callback aware if the server is removed while the alert is open
  useEffect(() => {
    removedRef.current = serverRemoved;
  }, [serverRemoved]);
  const [draft, setDraft] = useState<McpServerDraft>(() =>
    initialDraft(configs, editName, editConfig, importServer),
  );
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState<"save" | "remove" | null>(null);
  const busyRef = useRef(false);
  const [failure, setFailure] = useState<string | null>(null);
  const formEditable = !readOnly && busy === null;

  const taken = new Set(Object.keys(configs).filter((name) => !isEdit || name !== editName));
  const problem = attempted ? draftProblem(draft, taken) : undefined;
  const http = draft.kind === "http";

  const update = (patch: Partial<McpServerDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const updateOAuth = (patch: Partial<McpServerDraft["oauth"]>) =>
    setDraft((current) => ({ ...current, oauth: { ...current.oauth, ...patch } }));
  const updateVariable = (id: number, patch: Partial<McpVariableDraft>) =>
    setDraft((current) => ({
      ...current,
      variables: current.variables.map((variable) =>
        variable.id === id ? { ...variable, ...patch } : variable,
      ),
    }));

  const handleSave = async () => {
    if (readOnly || serverRemoved || busyRef.current) return;
    setAttempted(true);
    if (draftProblem(draft, taken) !== undefined) return;
    const name = draft.name.trim();
    const nextConfig = configOf(draft, isEdit ? editConfig : undefined);
    busyRef.current = true;
    setBusy("save");
    setFailure(null);
    const previous = isEdit ? editConfig.transport : undefined;
    const signedOut = mcpServerNeedsSignOut(previous, nextConfig.transport)
      ? await signOut({ environmentId, input: { server: name } })
      : undefined;
    const result =
      signedOut?._tag === "Failure"
        ? signedOut
        : await save({
            environmentId,
            input: { patch: { mcpServers: { [name]: nextConfig } } },
          });
    busyRef.current = false;
    setBusy(null);
    if (result._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    if (!navigation.isFocused()) return;
    if (!isEdit && nextConfig.transport.type === "http") {
      navigation.dispatch(
        StackActions.popTo(
          "SettingsEnvironmentTools",
          { environmentId, signInServer: name },
          { merge: true },
        ),
      );
      return;
    }
    navigation.goBack();
  };

  const handleRemove = () => {
    if (!isEdit || readOnly || serverRemoved || busyRef.current) return;
    Dialog.confirm({
      title: gt`Remove ${{ server: editName }}?`,
      message:
        editConfig.transport.type === "http"
          ? gt`Agents stop getting it from Onicode, and Onicode signs out of it.`
          : gt`Agents stop getting it from Onicode.`,
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () => {
        if (busyRef.current || removedRef.current) return;
        void (async () => {
          busyRef.current = true;
          setBusy("remove");
          setFailure(null);
          const signedOut =
            editConfig.transport.type === "http"
              ? await signOut({ environmentId, input: { server: editName } })
              : undefined;
          const result =
            signedOut?._tag === "Failure"
              ? signedOut
              : await save({
                  environmentId,
                  input: { patch: { mcpServers: { [editName]: null } } },
                });
          busyRef.current = false;
          if (result._tag === "Failure") {
            setBusy(null);
            setFailure(formatEnvironmentQueryError(result.cause, m));
            return;
          }
          setRemovedBySelf(true);
          setBusy(null);
          if (navigation.isFocused()) navigation.goBack();
        })();
      },
    });
  };

  return (
    <>
      {readOnlyReason !== undefined ? (
        <Text className="px-2 text-sm text-foreground-muted">{readOnlyReason}</Text>
      ) : null}
      <View className="gap-4">
        <ConnectionFormField
          label={gt`Name`}
          value={draft.name}
          editable={!isEdit && formEditable}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          onChangeText={(name) => update({ name })}
        />
        {problem?.field === "name" ? <ProblemNotice problem={problem} /> : null}

        {!isEdit && importServer === undefined ? (
          <View
            pointerEvents={formEditable ? "auto" : "none"}
            className={formEditable ? undefined : "opacity-45"}
          >
            <SegmentedControl
              options={[
                { value: "stdio", label: gt`Command` },
                { value: "http", label: gt`URL` },
              ]}
              selected={draft.kind}
              onSelect={(kind) => {
                if (formEditable) update({ kind });
              }}
            />
          </View>
        ) : null}

        {http ? (
          <>
            <ConnectionFormField
              label={gt`URL`}
              value={draft.url}
              placeholder="https://"
              editable={formEditable}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              spellCheck={false}
              onChangeText={(url) => update({ url })}
            />
            {problem?.field === "url" ? <ProblemNotice problem={problem} /> : null}
          </>
        ) : (
          <>
            <ConnectionFormField
              label={gt`Command`}
              value={draft.command}
              placeholder="npx"
              editable={formEditable}
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
              onChangeText={(command) => update({ command })}
            />
            {problem?.field === "command" ? <ProblemNotice problem={problem} /> : null}
            <LabeledConnectionField label={gt`Arguments, one per line`}>
              <AppTextInput
                accessibilityLabel={gt`Arguments, one per line`}
                className={`${INPUT_CLASS} min-h-24`}
                value={draft.args}
                editable={formEditable}
                multiline
                textAlignVertical="top"
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                onChangeText={(args) => update({ args })}
              />
            </LabeledConnectionField>
          </>
        )}
      </View>

      <SettingsSection
        title={http ? gt`Headers` : gt`Environment variables`}
        footer={gt`Write ${{ placeholder: "${NAME}" }} to read a value from the environment's variables instead of saving it here.`}
      >
        {draft.variables.map((variable) => {
          const saved = keepsSavedValue(draft, variable);
          const rowProblem =
            problem?.field === "variable" && problem.id === variable.id ? problem : undefined;
          return (
            <View key={variable.id} className="gap-3 p-4">
              <AppTextInput
                accessibilityLabel={http ? gt`Header name` : gt`Variable name`}
                className={INPUT_CLASS}
                value={variable.name}
                editable={formEditable}
                // oxlint-disable-next-line onicode/no-untranslated-copy -- example header/env names
                placeholder={http ? "Authorization" : "API_KEY"}
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                onChangeText={(name) => updateVariable(variable.id, { name })}
              />
              {variable.sensitive ? (
                <SecretTextInput
                  accessibilityLabel={
                    http
                      ? gt`Value of header ${{ name: variable.name }}`
                      : gt`Value of ${{ name: variable.name }}`
                  }
                  value={variable.value}
                  editable={formEditable}
                  placeholder={saved ? gt`Saved. Type to replace it.` : gt`Value`}
                  onChangeText={(value) => updateVariable(variable.id, { value })}
                  onSubmitEditing={() => undefined}
                />
              ) : (
                <AppTextInput
                  accessibilityLabel={
                    http
                      ? gt`Value of header ${{ name: variable.name }}`
                      : gt`Value of ${{ name: variable.name }}`
                  }
                  className={INPUT_CLASS}
                  value={variable.value}
                  editable={formEditable}
                  placeholder={gt`Value`}
                  autoCapitalize="none"
                  autoCorrect={false}
                  spellCheck={false}
                  onChangeText={(value) => updateVariable(variable.id, { value })}
                />
              )}
              <View className="-mx-4">
                <ListToggleRow
                  label={gt`Secret`}
                  value={variable.sensitive}
                  disabled={saved || !formEditable}
                  onValueChange={(sensitive) => updateVariable(variable.id, { sensitive })}
                />
              </View>
              {rowProblem !== undefined ? <ProblemNotice problem={rowProblem} /> : null}
              <Button
                label={http ? gt`Remove header` : gt`Remove variable`}
                size="compact"
                tone="danger"
                disabled={!formEditable}
                onPress={() =>
                  setDraft((current) => ({
                    ...current,
                    variables: current.variables.filter(({ id }) => id !== variable.id),
                  }))
                }
              />
            </View>
          );
        })}
        <ListActionRow
          icon="plus"
          label={http ? gt`Add header` : gt`Add variable`}
          disabled={!formEditable}
          onPress={() =>
            setDraft((current) => ({
              ...current,
              variables: [...current.variables, newVariableDraft()],
            }))
          }
        />
      </SettingsSection>

      {http ? (
        <SettingsSection
          title={gt`Client registration`}
          footer={
            draft.oauth.manual
              ? gt`Use a client you registered with the server, for servers such as Slack or Google that require a pre-registered OAuth client.`
              : gt`Onicode registers a client itself when the server signs in with OAuth and allows it.`
          }
        >
          <View className="gap-4 p-4">
            <View
              pointerEvents={formEditable ? "auto" : "none"}
              className={formEditable ? undefined : "opacity-45"}
            >
              <SegmentedControl
                variant="card"
                options={[
                  { value: "automatic", label: gt`Automatic` },
                  { value: "manual", label: gt`Manual` },
                ]}
                selected={draft.oauth.manual ? "manual" : "automatic"}
                onSelect={(choice) => {
                  if (formEditable) updateOAuth({ manual: choice === "manual" });
                }}
              />
            </View>
            {draft.oauth.manual ? (
              <>
                <ConnectionFormField
                  label={gt`Client ID`}
                  value={draft.oauth.clientId}
                  editable={formEditable}
                  autoCapitalize="none"
                  autoCorrect={false}
                  spellCheck={false}
                  onChangeText={(clientId) => updateOAuth({ clientId })}
                />
                {problem?.field === "clientId" ? <ProblemNotice problem={problem} /> : null}

                <LabeledConnectionField label={gt`Client secret`}>
                  <SecretTextInput
                    accessibilityLabel={gt`Client secret`}
                    value={draft.oauth.clientSecret}
                    editable={formEditable}
                    placeholder={
                      keepsSavedClientSecret(draft)
                        ? gt`Saved. Type to replace it.`
                        : gt`Only if the client has one`
                    }
                    onChangeText={(clientSecret) => updateOAuth({ clientSecret })}
                    onSubmitEditing={() => undefined}
                  />
                </LabeledConnectionField>

                <ConnectionFormField
                  label={gt`Issuer, if not the server's own`}
                  value={draft.oauth.issuer}
                  placeholder="https://"
                  editable={formEditable}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  spellCheck={false}
                  onChangeText={(issuer) => updateOAuth({ issuer })}
                />
                {problem?.field === "issuer" ? <ProblemNotice problem={problem} /> : null}

                <ConnectionFormField
                  label={gt`Token endpoint, if not on the issuer's address`}
                  value={draft.oauth.tokenEndpoint}
                  placeholder="https://"
                  editable={formEditable}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  spellCheck={false}
                  onChangeText={(tokenEndpoint) => updateOAuth({ tokenEndpoint })}
                />
                {problem?.field === "tokenEndpoint" ? <ProblemNotice problem={problem} /> : null}

                <ConnectionFormField
                  label={gt`Callback port, if the client was registered with one`}
                  value={draft.oauth.callbackPort}
                  editable={formEditable}
                  keyboardType="number-pad"
                  autoCapitalize="none"
                  autoCorrect={false}
                  spellCheck={false}
                  onChangeText={(callbackPort) => updateOAuth({ callbackPort })}
                />
                {problem?.field === "callbackPort" ? <ProblemNotice problem={problem} /> : null}
              </>
            ) : null}
          </View>
        </SettingsSection>
      ) : null}

      {importServer !== undefined && importServer.dropped.length > 0 ? (
        <Text className="px-2 text-xs text-foreground-muted">
          {gt`Onicode doesn't keep these settings: ${{ settings: importServer.dropped.join(", ") }}.`}
        </Text>
      ) : null}

      {serverRemoved && !removedBySelf && busy !== "remove" ? (
        <Text accessibilityRole="alert" className="px-2 text-sm text-danger-foreground">
          <T>This MCP server no longer exists.</T>
        </Text>
      ) : null}

      {failure !== null ? (
        <Text selectable accessibilityRole="alert" className="px-2 text-sm text-danger-foreground">
          {failure}
        </Text>
      ) : null}

      <View className="gap-3">
        <Button
          label={isEdit ? gt`Save` : gt`Add server`}
          tone="primary"
          loading={busy === "save"}
          disabled={readOnly || serverRemoved || busy !== null}
          onPress={() => void handleSave()}
          fullWidth
        />
        {isEdit ? (
          <Button
            label={gt`Remove server`}
            tone="danger"
            loading={busy === "remove"}
            disabled={readOnly || serverRemoved || busy !== null}
            onPress={handleRemove}
            fullWidth
          />
        ) : null}
      </View>
    </>
  );
}

function ProblemNotice({ problem }: { readonly problem: McpServerDraftProblem }) {
  const gt = useGT();
  const message = (() => {
    switch (problem.field) {
      case "name":
        return problem.reason === "taken"
          ? gt`Onicode already has a server with this name.`
          : gt`Use lowercase letters, digits, - and _, starting with a letter.`;
      case "command":
        return gt`Enter the command that starts the server.`;
      case "url":
        return problem.reason === "missing"
          ? gt`Enter the server's URL.`
          : gt`Enter an http:// or https:// URL.`;
      case "clientId":
        return gt`Enter the client ID you registered.`;
      case "issuer":
      case "tokenEndpoint":
        return gt`Enter an http:// or https:// URL.`;
      case "callbackPort":
        return gt`Enter a port from 1 to 65535.`;
      case "variable":
        return problem.reason === "name"
          ? gt`Give it a name without spaces.`
          : problem.reason === "duplicate"
            ? gt`This name is already used above.`
            : gt`Enter a value, or remove it.`;
    }
  })();
  return (
    <Text accessibilityRole="alert" className="px-1 text-xs text-danger-foreground">
      {message}
    </Text>
  );
}
