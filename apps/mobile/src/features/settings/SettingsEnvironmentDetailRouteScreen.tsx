import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import { serverUpdateFailureText } from "@onicode/client-runtime/state/server";
import { T, useGT, useMessages, Var } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { useAtom, useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  AuthAccessWriteScope,
  AuthProvidersManageScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  TAILNET_APP_CAPABILITY,
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
} from "@onicode/contracts";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import { managedUpdatesDenial } from "@onicode/client-runtime/contract-labels";
import { reportedHostPressure } from "@onicode/client-runtime/hostHardware";
import { sessionPermissionsUnavailableMessage } from "@onicode/shared/authScopeOptions";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import { AsyncResult } from "effect/reactivity";
import { useRef, useState } from "react";
import { View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { m } from "../../i18n/messages";

import { AppText as Text } from "../../components/ui/AppText";
import { ProviderIcon } from "../../components/ProviderIcon";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { profileSyncEnvironment } from "../../state/profileSync";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentSession, useEnvironmentScope, readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import { ConnectionEnvironmentRow } from "../connection/ConnectionEnvironmentRow";
import { HostPressureDetails } from "../home/HostPressureBanner";
import { EnvironmentHardwareSection } from "./EnvironmentHardwareSection";
import { EnvironmentRoutesSection } from "./EnvironmentRoutesSection";
import { OutdatedServerUpdateSection } from "./OutdatedServerUpdateSection";
import { openMobileAppUpdate } from "../updates/store-update";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import Constants from "expo-constants";
import { PublicAccessSection } from "./PublicAccessSection";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import {
  canMaintainEnvironment,
  environmentProviderAction,
  supportsEnvironmentUpdate,
} from "./environment-maintenance";
import { environmentReleaseCheckAtom, releaseCheckValue } from "./environmentUpdateCheck";

export function SettingsEnvironmentDetailRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
}>) {
  return (
    <EnvironmentDetail
      key={route.params.environmentId}
      environmentId={route.params.environmentId}
    />
  );
}

function EnvironmentDetail({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const connections = useRemoteConnections();
  const environment = connections.connectedEnvironments.find(
    (entry) => entry.environmentId === environmentId,
  );
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const session = useAtomValue(environmentSession.sessionStateValueAtom(environmentId));
  const sessionResult = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const updateState = useAtomValue(serverEnvironment.updateStateAtom(environmentId));
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const outdated = presentation?.entry.serverUpdateRequired === true;
  const blockedVersionMismatch =
    presentation?.connection.phase === "unsupported"
      ? presentation.connection.versionMismatch
      : undefined;
  const clientUpdateRequired =
    blockedVersionMismatch !== undefined &&
    (blockedVersionMismatch.outdatedSide === "client" ||
      blockedVersionMismatch.outdatedSide === "both");
  const manualServerUpdateRequired =
    !outdated &&
    blockedVersionMismatch !== undefined &&
    blockedVersionMismatch.outdatedSide === "server";
  const updateServer = useAtomCommand(serverEnvironment.updateServer);
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider);
  const cancelProviderUpdate = useAtomCommand(serverEnvironment.cancelProviderUpdate);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const [connectionExpanded, setConnectionExpanded] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [cancellingProviderIds, setCancellingProviderIds] = useState<
    ReadonlySet<ProviderInstanceId>
  >(() => new Set());
  const cancellingProviderIdsRef = useRef<Set<ProviderInstanceId>>(new Set());
  const pendingRef = useRef(false);
  const [updatingProviders, setUpdatingProviders] = useState<
    ReadonlySet<ServerProvider["instanceId"]>
  >(() => new Set());
  const updatingProvidersRef = useRef(new Set<ServerProvider["instanceId"]>());
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [releaseCheck, checkRelease] = useAtom(environmentReleaseCheckAtom(environmentId), {
    mode: "promiseExit",
  });
  const release = releaseCheckValue(releaseCheck);

  const connected = environment?.isEnabled === true && environment.connectionState === "connected";
  const allowed =
    !AsyncResult.isFailure(sessionResult) && canMaintainEnvironment(session, connected);
  const running = updateState.status === "running";
  const providerBusy =
    config?.providers.some(
      (provider) =>
        provider.updateState?.status === "running" || provider.updateState?.status === "queued",
    ) ?? false;
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canWriteAccess = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  // Provider updates run concurrently on the server; only environment-wide actions wait for them.
  const providerUpdateBlocked = !connected || pending !== null || running;
  const busy = providerUpdateBlocked || providerBusy || updatingProviders.size > 0;
  const disabled = !allowed || busy;
  const version = config?.environment.serverVersion;
  const checkedRelease = release?.fromVersion === version ? release : null;
  const capabilities = config?.environment.capabilities;
  const offersSync = connected && config != null;
  const offersSecretBroker = connected && capabilities?.secretBroker === true;
  const syncStatus = useEnvironmentQuery(
    offersSync ? profileSyncEnvironment.status({ environmentId, input: {} }) : null,
  );
  const managedPolicy = config?.managedPolicy;
  const supportUrl = managedPolicy?.supportUrl;
  // The server refuses checks and installs; say so instead of offering them.
  const updatesDenial = managedUpdatesDenial(managedPolicy, messages);

  async function run(label: string, action: () => Promise<void>) {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(label);
    setError(null);
    setNotice(null);
    const result = await settlePromise(action);
    pendingRef.current = false;
    setPending(null);
    reportFailure(result);
  }

  function reportFailure(result: Awaited<ReturnType<typeof settlePromise>>) {
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, m) ?? cause.message)
          : gt`The action could not be completed. Try again.`,
      );
    }
  }

  function requestServerUpdate() {
    const targetVersion = checkedRelease?.targetVersion;
    if (disabled || !targetVersion || !capabilities || !supportsEnvironmentUpdate(capabilities))
      return;
    Dialog.alert(
      environment
        ? gt`Update ${{ environment: environment.environmentLabel }}?`
        : gt`Update environment?`,
      capabilities.serverSelfUpdate === "desktop-managed"
        ? gt`Install ${{ product: "Onicode" }} ${{ version: targetVersion }}. The desktop app will close and relaunch. Running threads may be interrupted.`
        : gt`Install ${{ product: "Onicode" }} ${{ version: targetVersion }}. The server will restart and reconnect. Running threads may be interrupted.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt({ context: "verb, install an update" })`Update`,
          onPress: () =>
            void run("server", async () => {
              if (
                AsyncResult.isFailure(
                  appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId)),
                ) ||
                !canMaintainEnvironment(
                  appAtomRegistry.get(environmentSession.sessionStateValueAtom(environmentId)),
                  connected,
                )
              )
                return;
              const result = await updateServer({
                environmentId,
                input: { targetVersion },
              });
              if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
              setNotice(gt`Updated to ${{ version: result.value.targetVersion }}.`);
            }),
        },
      ],
    );
  }

  function requestProviderUpdate(provider: ServerProvider) {
    const instanceId = provider.instanceId;
    if (
      providerUpdateBlocked ||
      pendingRef.current ||
      updatingProvidersRef.current.has(instanceId) ||
      !readEnvironmentScope(environmentId, AuthProvidersManageScope) ||
      environmentProviderAction(provider) === null
    )
      return;
    updatingProvidersRef.current.add(instanceId);
    setUpdatingProviders((previous) => new Set(previous).add(instanceId));
    setError(null);
    setNotice(null);
    void settlePromise(async () => {
      const result = await updateProvider({
        environmentId,
        input: { provider: provider.driver, instanceId },
      });
      if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
    }).then((result) => {
      updatingProvidersRef.current.delete(instanceId);
      setUpdatingProviders((previous) => {
        const next = new Set(previous);
        next.delete(instanceId);
        return next;
      });
      reportFailure(result);
    });
  }

  // Not gated on `busy`: the update being cancelled is what keeps the screen busy.
  async function requestProviderUpdateCancel(provider: ServerProvider) {
    if (
      cancellingProviderIdsRef.current.has(provider.instanceId) ||
      !readEnvironmentScope(environmentId, AuthProvidersManageScope)
    )
      return;
    cancellingProviderIdsRef.current.add(provider.instanceId);
    setCancellingProviderIds((previous) => new Set(previous).add(provider.instanceId));
    const result = await cancelProviderUpdate({
      environmentId,
      input: { provider: provider.driver, instanceId: provider.instanceId },
    }).finally(() => {
      cancellingProviderIdsRef.current.delete(provider.instanceId);
      setCancellingProviderIds((previous) => {
        if (!previous.has(provider.instanceId)) return previous;
        const next = new Set(previous);
        next.delete(provider.instanceId);
        return next;
      });
    });
    if (AsyncResult.isFailure(result) && !isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, m) ?? cause.message)
          : gt`The action could not be completed. Try again.`,
      );
    }
  }

  return (
    <SettingsScreen title={environment?.environmentLabel ?? gt`Environment`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!environment ? (
          <Text className="text-base text-foreground-muted">
            <T>This environment is no longer saved on this device.</T>
          </Text>
        ) : (
          <>
            <HostPressureDetails environmentId={environmentId} />
            <SettingsSection title={gt`Connection`}>
              <ConnectionEnvironmentRow
                environment={environment}
                expanded={connectionExpanded}
                onToggle={() => setConnectionExpanded((value) => !value)}
                onReconnect={connections.onReconnectEnvironment}
                onRemove={connections.onRemoveEnvironmentPress}
                onSetEnabled={connections.onSetEnvironmentEnabled}
                onSetPinned={connections.onSetEnvironmentPinned}
                onUpdate={connections.onUpdateEnvironment}
              />
              <SettingsSwitchRow
                icon="pin"
                label={gt({ context: "verb, keep the environment at the top" })`Pin`}
                subtitle={gt`Pinned environments come first in environment pickers.`}
                value={environment.isPinned}
                onValueChange={(pinned) =>
                  void connections.onSetEnvironmentPinned(environmentId, pinned)
                }
              />
            </SettingsSection>
            <EnvironmentRoutesSection
              environmentId={environmentId}
              connected={connected}
              onAddRoute={() =>
                navigation.navigate("SettingsEnvironmentNew", { routeFor: environmentId })
              }
            />
            {outdated ? (
              <OutdatedServerUpdateSection
                environmentId={environmentId}
                label={environment.environmentLabel}
                {...(blockedVersionMismatch?.serverVersion === undefined
                  ? {}
                  : { fromVersion: blockedVersionMismatch.serverVersion })}
              />
            ) : clientUpdateRequired && blockedVersionMismatch !== undefined ? (
              <SettingsSection title={gt`App update required`}>
                <View className="gap-1 p-4">
                  <Text className="text-base text-foreground">
                    {blockedVersionMismatch.reason === "client_below_min_version" &&
                    blockedVersionMismatch.minClientVersion !== null
                      ? gt`App ${{ clientVersion: blockedVersionMismatch.clientVersion ?? "unknown" }} · Min ${{ minClientVersion: blockedVersionMismatch.minClientVersion }}`
                      : gt`App ${{ clientVersion: blockedVersionMismatch.clientVersion ?? "unknown" }} · Server ${{ serverVersion: blockedVersionMismatch.serverVersion }}`}
                  </Text>
                  <Text className="text-sm text-foreground-muted">
                    {blockedVersionMismatch.reason === "client_below_min_version" &&
                    blockedVersionMismatch.minClientVersion !== null
                      ? gt`This server requires Onicode ${{ minVersion: blockedVersionMismatch.minClientVersion }} or newer. Update this app to reconnect.`
                      : gt`This server runs Onicode ${{ serverVersion: blockedVersionMismatch.serverVersion }}. Update this app so both versions match.`}
                  </Text>
                </View>
                <SettingsActionRow
                  icon="arrow.up.circle"
                  label={gt`Update app`}
                  onPress={() =>
                    void openMobileAppUpdate(
                      blockedVersionMismatch.minClientVersion ??
                        blockedVersionMismatch.serverVersion,
                    )
                  }
                />
              </SettingsSection>
            ) : manualServerUpdateRequired && blockedVersionMismatch !== undefined ? (
              <SettingsSection title={gt`Server update required`}>
                <View className="gap-1 p-4">
                  <Text className="text-base text-foreground">
                    {gt`Server ${{ serverVersion: blockedVersionMismatch.serverVersion }} · App ${{ clientVersion: blockedVersionMismatch.clientVersion ?? Constants.expoConfig?.version ?? "unknown" }}`}
                  </Text>
                  <Text className="text-sm text-foreground-muted">
                    {gt`Update and restart Onicode on this machine so both versions match, then reconnect.`}
                  </Text>
                </View>
                <SettingsActionRow
                  icon="doc.on.doc"
                  label={gt`Copy update command`}
                  onPress={() => {
                    const target = Constants.expoConfig?.version ?? "latest";
                    copyTextWithHaptic(`npx onicode@${target}`, { target: "update-command" });
                  }}
                />
                <SettingsActionRow
                  icon="arrow.clockwise"
                  label={gt`Retry connection`}
                  onPress={() => void connections.onReconnectEnvironment(environmentId)}
                />
              </SettingsSection>
            ) : !connected ? (
              <Text className="px-2 text-sm text-foreground-muted">
                <T>Connect this environment to manage it.</T>
              </Text>
            ) : !allowed ? (
              <Text className="px-2 text-sm text-foreground-muted">
                {AsyncResult.isFailure(sessionResult) || session === null || !session.authenticated
                  ? sessionPermissionsUnavailableMessage(
                      {
                        connected,
                        failed: AsyncResult.isFailure(sessionResult),
                        rejected:
                          !AsyncResult.isFailure(sessionResult) && session?.authenticated === false,
                      },
                      messages,
                    )
                  : gt`This connection does not have permission to manage the environment.`}
              </Text>
            ) : null}
            {error ? (
              <Text selectable className="px-2 text-sm text-danger-foreground">
                {error}
              </Text>
            ) : null}
            {notice ? <Text className="px-2 text-sm text-foreground-muted">{notice}</Text> : null}
            {config && !outdated ? (
              <>
                <SettingsSection title="Onicode">
                  <View className="gap-1 p-4">
                    <Text className="text-base text-foreground">
                      <T>
                        Version <Var>{version}</Var>
                      </T>
                    </Text>
                    {managedPolicy ? (
                      <Text className="text-sm text-foreground-muted">
                        <T>
                          Managed by <Var>{managedPolicy.organization}</Var>
                        </T>
                      </Text>
                    ) : null}
                    {updatesDenial ? (
                      <Text className="text-sm text-foreground-muted">{updatesDenial}</Text>
                    ) : null}
                    {running ? (
                      <Text className="text-sm text-foreground-muted">
                        {updateState.stage === "resuming"
                          ? gt`Restarting and reconnecting…`
                          : gt`Downloading update…`}
                      </Text>
                    ) : updateState.status === "failed" ? (
                      <Text selectable className="text-sm text-danger-foreground">
                        {serverUpdateFailureText(updateState, messages)}
                      </Text>
                    ) : null}
                    {checkedRelease && !updatesDenial ? (
                      <Text className="text-sm text-foreground-muted">
                        {checkedRelease.targetVersion
                          ? gt`Version ${{ version: checkedRelease.targetVersion }} is available.`
                          : gt`You are up to date.`}
                      </Text>
                    ) : null}
                    {checkedRelease?.targetVersion &&
                    !updatesDenial &&
                    !supportsEnvironmentUpdate(config.environment.capabilities) ? (
                      <Text className="text-sm text-foreground-muted">
                        {capabilities?.serverSelfUpdate === "desktop-managed"
                          ? gt`Update the desktop app on this machine.`
                          : gt`Update and restart ${{ product: "Onicode" }} on this machine.`}
                      </Text>
                    ) : null}
                  </View>
                  {supportUrl ? (
                    <SettingsActionRow
                      icon="questionmark.bubble"
                      label={gt`Get help from ${{ organization: managedPolicy.organization }}`}
                      onPress={() => void tryOpenExternalUrl(supportUrl)}
                    />
                  ) : null}
                  {updatesDenial ? null : (
                    <SettingsActionRow
                      icon="arrow.clockwise"
                      label={gt`Check for updates`}
                      disabled={disabled}
                      loading={pending === "check"}
                      onPress={() => {
                        if (disabled) return;
                        const fromVersion = config.environment.serverVersion;
                        void run("check", async () => {
                          const exit = await checkRelease(async () => fromVersion);
                          // `run` owns the error message, so a failed lookup rethrows to it.
                          if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
                        });
                      }}
                    />
                  )}
                  {checkedRelease?.targetVersion &&
                  !updatesDenial &&
                  supportsEnvironmentUpdate(config.environment.capabilities) ? (
                    <SettingsActionRow
                      icon="arrow.up.circle"
                      label={gt`Update to ${{ version: checkedRelease.targetVersion }}`}
                      disabled={disabled}
                      loading={pending === "server" || running}
                      onPress={requestServerUpdate}
                    />
                  ) : null}
                </SettingsSection>
                {connected && canRead ? (
                  <EnvironmentHardwareSection
                    environmentId={environmentId}
                    machine={resolveEnvironmentMachineKind(config)}
                    pressure={reportedHostPressure(config)}
                  />
                ) : null}
                <SettingsSection title={gt`Sharing`}>
                  <SettingsSwitchRow
                    label={gt`Tailscale sign-in`}
                    subtitle={gt`Devices signed in to Tailscale as this machine's user, and devices your tailnet policy grants ${{ capability: TAILNET_APP_CAPABILITY }}, connect without a pairing code.`}
                    value={config.settings.tailnetSignIn}
                    disabled={busy || !canWriteAccess || !canWriteSettings}
                    onValueChange={(tailnetSignIn) =>
                      void run("tailnet-sign-in", async () => {
                        const result = await updateSettings({
                          environmentId,
                          input: { patch: { tailnetSignIn } },
                        });
                        if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
                      })
                    }
                  />
                </SettingsSection>
                {connected ? (
                  <>
                    <PublicAccessSection environmentId={environmentId} />
                    <SettingsSection title={gt`Other apps`}>
                      <SettingsActionRow
                        icon="cable.connector"
                        label={gt`Use in another app (MCP)`}
                        description={gt`Connect Claude Code, Codex, ChatGPT and other apps to this environment.`}
                        onPress={() =>
                          navigation.navigate("SettingsEnvironmentMcp", { environmentId })
                        }
                      />
                    </SettingsSection>
                  </>
                ) : null}
                {offersSync || offersSecretBroker ? (
                  <SettingsSection title={gt`Sync & secrets`}>
                    <SettingsActionRow
                      icon="arrow.triangle.2.circlepath"
                      label={gt`Synced machines`}
                      description={
                        syncStatus.data?.profileName != null
                          ? gt`Profile: ${{ profile: syncStatus.data.profileName }}`
                          : gt`Create or join a sync profile for this machine.`
                      }
                      onPress={() => navigation.navigate("SettingsSyncedMachines")}
                    />
                    {syncStatus.data !== null &&
                    Math.max(syncStatus.data.attentionCount, syncStatus.data.pendingApprovalCount) >
                      0 ? (
                      <SettingsActionRow
                        icon="exclamationmark.shield"
                        label={gt`Needs attention`}
                        description={gt`${{
                          count: Math.max(
                            syncStatus.data.attentionCount,
                            syncStatus.data.pendingApprovalCount,
                          ),
                        }} synced items waiting for review on this machine.`}
                        onPress={() =>
                          navigation.navigate("SettingsSyncAttention", { environmentId })
                        }
                      />
                    ) : null}
                    {offersSecretBroker ? (
                      <SettingsActionRow
                        icon={{ ios: "lock", android: "lock" }}
                        label={gt`Secrets`}
                        description={gt`Manage Bitwarden zero-exposure broker, leases, and pairing.`}
                        onPress={() =>
                          navigation.navigate("SettingsSecretProviders", { environmentId })
                        }
                      />
                    ) : null}
                  </SettingsSection>
                ) : null}
                {connected ? (
                  <SettingsSection title={gt`Plugins`}>
                    <SettingsActionRow
                      icon="cube"
                      label={gt`Plugins`}
                      description={gt`Skills, commands, hooks, rules and MCP servers every agent here gets.`}
                      onPress={() =>
                        navigation.navigate("SettingsEnvironmentPlugins", { environmentId })
                      }
                    />
                  </SettingsSection>
                ) : null}
                {connected ? (
                  <SettingsSection title={gt`Remote desktop`}>
                    <SettingsActionRow
                      icon="desktopcomputer"
                      label={gt`View screen`}
                      description={gt`Watch and control this machine while its desktop app shares it.`}
                      onPress={() => navigation.navigate("RemoteDesktop", { environmentId })}
                    />
                  </SettingsSection>
                ) : null}
                {connected ? (
                  <SettingsSection title={gt`Agents`}>
                    {canRead ? (
                      <SettingsActionRow
                        icon="wrench.and.screwdriver"
                        label={gt`MCP servers`}
                        description={gt`Add, edit and sign in to the MCP servers every agent here gets.`}
                        onPress={() =>
                          navigation.navigate("SettingsEnvironmentTools", { environmentId })
                        }
                      />
                    ) : null}
                    <SettingsActionRow
                      icon="doc.text"
                      label={gt`Skills`}
                      description={gt`Add, update and switch the skills every agent here gets.`}
                      onPress={() =>
                        navigation.navigate("SettingsEnvironmentSkills", { environmentId })
                      }
                    />
                  </SettingsSection>
                ) : null}
                <SettingsSection title={gt`Providers`}>
                  <SettingsActionRow
                    icon="arrow.clockwise"
                    label={gt`Refresh providers`}
                    disabled={busy || !canRead}
                    loading={pending === "refresh"}
                    onPress={() => {
                      if (busy || !canRead) return;
                      void run("refresh", async () => {
                        if (!readEnvironmentScope(environmentId, AuthOrchestrationReadScope))
                          return;
                        const result = await refreshProviders({
                          environmentId,
                          input: { refreshModels: true },
                        });
                        if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
                        setNotice(gt`Provider status refreshed.`);
                      });
                    }}
                  />
                  {config.providers
                    .filter((provider) => provider.enabled)
                    .map((provider) => {
                      const providerAction = environmentProviderAction(provider);
                      return (
                        <View key={provider.instanceId}>
                          <View className="gap-1 p-4">
                            <View className="flex-row items-center gap-2">
                              <ProviderIcon
                                provider={provider.driver}
                                iconUrl={provider.iconUrl}
                                size={18}
                              />
                              <Text className="min-w-0 flex-1 text-base font-oni-medium text-foreground">
                                {provider.displayName ?? provider.driver}
                              </Text>
                            </View>
                            <Text className="text-sm text-foreground-muted">
                              {provider.versionAdvisory?.latestVersion
                                ? gt`${{
                                    version: provider.installed
                                      ? (provider.version ?? gt`Version unknown`)
                                      : gt`Not installed`,
                                  }} · Latest ${{ latest: provider.versionAdvisory.latestVersion }}`
                                : provider.installed
                                  ? (provider.version ?? gt`Version unknown`)
                                  : gt`Not installed`}
                            </Text>
                            {provider.updateState && provider.updateState.status !== "idle" ? (
                              <Text
                                selectable
                                className={
                                  provider.updateState.status === "failed"
                                    ? "text-sm text-danger-foreground"
                                    : "text-sm text-foreground-muted"
                                }
                              >
                                {provider.updateState.message ??
                                  {
                                    queued: gt`Update queued`,
                                    running: gt`Update running`,
                                    succeeded: gt`Update succeeded`,
                                    failed: gt`Update failed`,
                                    unchanged: gt`Update unchanged`,
                                  }[provider.updateState.status]}
                              </Text>
                            ) : null}
                            {provider.compatibilityAdvisory?.message ? (
                              <Text selectable className="text-sm text-foreground-muted">
                                {provider.compatibilityAdvisory.message}
                              </Text>
                            ) : null}
                            {provider.unavailableReason || provider.message ? (
                              <Text selectable className="text-sm text-foreground-muted">
                                {provider.unavailableReason ?? provider.message}
                              </Text>
                            ) : null}
                            {provider.versionAdvisory?.status === "behind_latest" &&
                            !provider.versionAdvisory.canUpdate ? (
                              <Text className="text-sm text-foreground-muted">
                                <T>Update this provider on the environment's machine.</T>
                              </Text>
                            ) : null}
                            {providerAction === "reinstall" ? (
                              <Text className="text-sm text-warning-foreground">
                                <T>
                                  This installation is missing files it needs to start. Reinstall it
                                  to fix it.
                                </T>
                              </Text>
                            ) : null}
                          </View>
                          {providerAction !== null ? (
                            <SettingsActionRow
                              icon={
                                providerAction === "reinstall"
                                  ? "arrow.clockwise"
                                  : "arrow.up.circle"
                              }
                              label={
                                providerAction === "reinstall"
                                  ? gt`Reinstall ${{ provider: provider.displayName ?? provider.driver }}`
                                  : gt`Update ${{ provider: provider.displayName ?? provider.driver }}`
                              }
                              disabled={
                                providerUpdateBlocked ||
                                updatingProviders.has(provider.instanceId) ||
                                !canManageProviders
                              }
                              loading={updatingProviders.has(provider.instanceId)}
                              onPress={() => requestProviderUpdate(provider)}
                            />
                          ) : null}
                          {provider.updateState?.status === "queued" ||
                          provider.updateState?.status === "running" ? (
                            <SettingsActionRow
                              icon="xmark.circle.fill"
                              label={gt`Cancel ${{ provider: provider.displayName ?? provider.driver }} update`}
                              disabled={
                                !canManageProviders ||
                                cancellingProviderIds.has(provider.instanceId)
                              }
                              loading={cancellingProviderIds.has(provider.instanceId)}
                              onPress={() => void requestProviderUpdateCancel(provider)}
                            />
                          ) : null}
                        </View>
                      );
                    })}
                </SettingsSection>
              </>
            ) : null}
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
