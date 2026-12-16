import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import { T, part, plural, useGT, Var, useMessages } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@onicode/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  isManagedDriverAllowed,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  ProviderInstanceId,
  type EnvironmentId,
  type ProviderAuthResponse,
  type ServerProvider,
} from "@onicode/contracts";
import { resolveProviderInstanceDisplayName } from "@onicode/client-runtime/state/provider-instance-display";
import { resolveMemberHealthStatus } from "@onicode/client-runtime/state/provider-pool-ui";
import { resolveEffectiveProviderPools } from "@onicode/shared/providerPools";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import { useRef, useState } from "react";
import { Pressable, ScrollView, useWindowDimensions, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { MenuAction } from "@react-native-menu/menu";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { ProviderIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
import { RowPressable } from "../../components/ui/RowPressable";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useNowMinuteMs } from "../../lib/clock";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { AddClaudeAccount, ClaudeAccount } from "./ClaudeAccounts";
import { CLAUDE_DRIVER } from "./claude-accounts";
import { canRemoveProviderInstance, managedAcpAgentIdForRemoval } from "./provider-accounts";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import { ConnectionFormField } from "../connection/ConnectionFormField";

export type SettingsProviderAccountsRouteParams = {
  readonly environmentId?: EnvironmentId;
  readonly instanceId?: ProviderInstanceId;
};

export function SettingsProviderAccountsRouteScreen({
  route,
}: StaticScreenProps<SettingsProviderAccountsRouteParams | undefined>) {
  const gt = useGT();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { availableTargets, selectedTargets } = useSettingsEnvironmentFilter();
  const pinnedEnvironmentId = route.params?.environmentId;
  const focusedInstanceId = route.params?.instanceId;
  const visibleTargets =
    pinnedEnvironmentId !== undefined
      ? availableTargets.filter((target) => target.environmentId === pinnedEnvironmentId)
      : selectedTargets;
  const permittedEnvironments = useEnvironmentsWithScope(visibleTargets, AuthProvidersManageScope);
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen
      title={gt`Providers`}
      {...(pinnedEnvironmentId === undefined ? { menus: [environmentMenu] } : {})}
    >
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {visibleTargets.length === 0 ? (
          <Text className="text-foreground-muted">
            <T>Select a connected environment.</T>
          </Text>
        ) : (
          visibleTargets.map((environment) => {
            const envProviders = managedProviders(environment, providersByEnvironment);
            return (
              <View key={environment.environmentId} className="gap-5">
                {permittedEnvironments.has(environment.environmentId) ? (
                  <EnvironmentPoolsSection environment={environment} providers={envProviders} />
                ) : null}
                <SettingsSection title={environment.label}>
                  {!permittedEnvironments.has(environment.environmentId) ? (
                    <View className="gap-1 p-4">
                      <Text className="text-base text-foreground">
                        <T>Limited permissions</T>
                      </Text>
                      <Text className="text-sm text-foreground-muted">
                        {gt`This session can view ${{ environment: environment.label }}'s providers but can't change their settings.`}
                      </Text>
                    </View>
                  ) : (
                    <EnvironmentProviders
                      environment={environment}
                      providers={envProviders}
                      focusedInstanceId={focusedInstanceId}
                    />
                  )}
                </SettingsSection>
              </View>
            );
          })
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function EnvironmentPoolsSection({
  environment,
  providers,
}: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const nowMs = useNowMinuteMs();
  const pools = resolveEffectiveProviderPools({
    settings: environment.serverConfig.settings,
    providers,
  }).filter((pool) => pool.members.length >= 2 || !pool.isImplicit);
  if (pools.length === 0) return null;

  return (
    <SettingsSection title={gt`Account pools`}>
      {pools.map((pool, index) => {
        const burnFirstMember = pool.members.find((member) => member.tier === "burn_first");
        const hasAuthBroken = pool.members.some(
          (member) => resolveMemberHealthStatus(member, nowMs).kind === "auth_broken",
        );
        const countText = gt`${plural(
          { count: pool.members.length },
          {
            one: part`${{ count: pool.members.length }} account`,
            other: part`${{ count: pool.members.length }} accounts`,
          },
        )}`;
        const detail = hasAuthBroken
          ? gt`${{ count: countText }} · Sign in required`
          : burnFirstMember !== undefined
            ? gt`${{ count: countText }} · Burn First: ${{ account: resolveProviderInstanceDisplayName(burnFirstMember.provider) }}`
            : gt`${{ count: countText }} · Balanced`;
        return (
          <RowPressable
            key={pool.poolId}
            accessibilityRole="button"
            accessibilityLabel={gt`${{ pool: pool.label }}, ${{ detail }}`}
            onPress={() =>
              navigation.navigate("SettingsProviderPool", {
                environmentId: environment.environmentId,
                poolId: pool.poolId,
              })
            }
            className={
              index > 0 ? "border-t border-border-subtle bg-grouped-card" : "bg-grouped-card"
            }
          >
            <View className="min-h-[56px] flex-row items-center gap-3 px-4 py-3">
              <ProviderIcon provider={pool.driver} size={20} />
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="text-base font-oni-medium text-foreground" numberOfLines={1}>
                  {pool.label}
                </Text>
                <Text
                  className={
                    hasAuthBroken
                      ? "text-xs text-danger-foreground"
                      : "text-xs text-foreground-muted"
                  }
                  numberOfLines={1}
                >
                  {detail}
                </Text>
              </View>
              <SymbolView
                name="chevron.right"
                size={13}
                tintColorClassName="accent-foreground-tertiary"
              />
            </View>
          </RowPressable>
        );
      })}
    </SettingsSection>
  );
}

function EnvironmentProviders({
  environment,
  providers,
  focusedInstanceId,
}: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly focusedInstanceId: ProviderInstanceId | undefined;
}) {
  const rawAccounts = providers.filter(canManageProvider);
  const accounts =
    focusedInstanceId === undefined
      ? rawAccounts
      : [...rawAccounts].sort(
          (left, right) =>
            Number(right.instanceId === focusedInstanceId) -
            Number(left.instanceId === focusedInstanceId),
        );
  // Claude on an older server has no in-app sign-in; each account is its own instance on a signed-in config folder.
  const claudeAccounts = providers.filter(
    (provider) => provider.driver === CLAUDE_DRIVER && !canManageProvider(provider),
  );
  const hasManagedClaude = providers.some(
    (provider) => provider.driver === CLAUDE_DRIVER && provider.managedPool !== undefined,
  );
  const antigravityAccounts = providers.filter((provider) => provider.driver === "antigravity");
  const hasMultipleAntigravityInstances = antigravityAccounts.length > 1;
  const canAddGoogleAccount =
    antigravityAccounts.some((provider) => provider.installed) &&
    isManagedDriverAllowed(
      environment.serverConfig.managedPolicy,
      ProviderDriverKind.make("antigravity"),
    );
  const canAddClaude = isManagedDriverAllowed(
    environment.serverConfig.managedPolicy,
    CLAUDE_DRIVER,
  );
  return (
    <>
      {accounts.map((provider, index) => (
        <ProviderAccount
          key={provider.instanceId}
          environment={environment}
          provider={provider}
          divider={index > 0}
          hasMultipleAntigravityInstances={hasMultipleAntigravityInstances}
        />
      ))}
      {accounts.length === 0 && claudeAccounts.length === 0 ? (
        <Text className="p-4 text-foreground-muted">
          <T>Configure a provider with in-app sign-in in desktop Settings.</T>
        </Text>
      ) : null}
      {claudeAccounts.map((provider, index) => (
        <ClaudeAccount
          key={provider.instanceId}
          environment={environment}
          provider={provider}
          divider={accounts.length + index > 0}
        />
      ))}
      {hasManagedClaude ? <SyncManagedClaudePoolsRow environment={environment} /> : null}
      {canAddGoogleAccount ? (
        <AddGoogleAccountRow environment={environment} providers={providers} />
      ) : null}
      {canAddClaude ? <AddClaudeAccount environment={environment} /> : null}
    </>
  );
}

const MOBILE_ANTIGRAVITY_SWATCHES = [
  "#2563eb",
  "#7c3aed",
  "#059669",
  "#d97706",
  "#e11d48",
  "#0d9488",
  "#d97757",
  "#64748b",
] as const;

function SyncManagedClaudePoolsRow({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const m = useMessages();
  const syncCommand = useAtomCommand(serverEnvironment.syncManagedClaudePools, {
    reportFailure: false,
    reportDefect: false,
  });
  const [syncing, setSyncing] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const sync = async () => {
    if (syncing) return;
    setSyncing(true);
    setNote(null);
    const result = await syncCommand({ environmentId: environment.environmentId, input: {} });
    setSyncing(false);
    if (result._tag === "Success") {
      const syncedPools = result.value.pools;
      const createdCount = syncedPools.filter((pool) => pool.created).length;
      const updatedCount = syncedPools.filter((pool) => pool.updated).length;
      setNote(
        createdCount > 0 || updatedCount > 0
          ? gt`${plural(
              { count: syncedPools.length },
              {
                one: part`Synced ${{ count: syncedPools.length }} pool (${{ created: createdCount }} added, ${{ updated: updatedCount }} updated).`,
                other: part`Synced ${{ count: syncedPools.length }} pools (${{ created: createdCount }} added, ${{ updated: updatedCount }} updated).`,
              },
            )}`
          : gt`${plural(
              { count: syncedPools.length },
              {
                one: part`${{ count: syncedPools.length }} pool is up to date.`,
                other: part`All ${{ count: syncedPools.length }} pools are up to date.`,
              },
            )}`,
      );
    } else if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setNote(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`Could not sync Managed Claude pools.`,
      );
    }
  };
  return (
    <View className="border-t border-border-subtle">
      <SettingsActionRow
        label={syncing ? gt`Syncing Managed Claude pools…` : gt`Sync Managed Claude pools`}
        {...(note ? { description: note } : {})}
        loading={syncing}
        disabled={syncing}
        onPress={() => void sync()}
      />
    </View>
  );
}

function AddGoogleAccountRow({
  environment,
  providers,
}: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const m = useMessages();
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const startAuth = useAtomCommand(serverEnvironment.startProviderAuth, {
    reportFailure: false,
    reportDefect: false,
  });
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const addAccount = async () => {
    if (adding) return;
    setAdding(true);
    setError(null);
    const existingIds = new Set<string>([
      ...Object.keys(environment.serverConfig.settings.providerInstances ?? {}),
      ...providers.map((provider) => provider.instanceId),
    ]);
    let index = 2;
    while (existingIds.has(`antigravity-${index}`)) index += 1;
    const instanceId = ProviderInstanceId.make(`antigravity-${index}`);
    const antigravityProviders = providers.filter((provider) => provider.driver === "antigravity");
    const usedColors = new Set(
      antigravityProviders
        .map((provider) => provider.accentColor?.toLowerCase())
        .filter((color): color is string => Boolean(color)),
    );
    const accentColor =
      MOBILE_ANTIGRAVITY_SWATCHES.find((swatch) => !usedColors.has(swatch.toLowerCase())) ??
      MOBILE_ANTIGRAVITY_SWATCHES[
        antigravityProviders.length % MOBILE_ANTIGRAVITY_SWATCHES.length
      ]!;
    const createResult = await mutate({
      environmentId: environment.environmentId,
      input: {
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId,
          instance: {
            driver: ProviderDriverKind.make("antigravity"),
            displayName: gt`Antigravity ${{ number: index }}`,
            accentColor,
            enabled: true,
          },
        },
      },
    });
    if (createResult._tag === "Failure") {
      setAdding(false);
      if (!isAtomCommandInterrupted(createResult)) {
        const failure = squashAtomCommandFailure(createResult);
        setError(
          failure instanceof Error
            ? (errorDisplayMessage(failure, m) ?? failure.message)
            : gt`Could not add Google account.`,
        );
      }
      return;
    }
    let lastAuthFailure: unknown = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const authResult = await startAuth({
        environmentId: environment.environmentId,
        input: { instanceId },
      });
      if (authResult._tag === "Success") {
        lastAuthFailure = null;
        break;
      }
      if (isAtomCommandInterrupted(authResult)) {
        lastAuthFailure = null;
        break;
      }
      lastAuthFailure = squashAtomCommandFailure(authResult);
      if (attempt < 4) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    if (lastAuthFailure !== null) {
      setError(
        lastAuthFailure instanceof Error
          ? (errorDisplayMessage(lastAuthFailure, m) ?? lastAuthFailure.message)
          : gt`Added account, but could not start Google sign-in. Open it above to sign in.`,
      );
    }
    setAdding(false);
  };
  return (
    <View className="border-t border-border-subtle">
      <SettingsActionRow
        label={adding ? gt`Adding Google account…` : gt`Add Google account`}
        {...(error ? { description: error } : {})}
        loading={adding}
        disabled={adding}
        onPress={() => void addAccount()}
      />
    </View>
  );
}

/** Providers the environment's managed policy allows; the rest cannot run or sign in. */
function managedProviders(
  environment: SettingsTarget,
  providersByEnvironment: ReadonlyMap<string, ReadonlyArray<ServerProvider>>,
) {
  return (providersByEnvironment.get(environment.environmentId) ?? []).filter((provider) =>
    isManagedDriverAllowed(environment.serverConfig.managedPolicy, provider.driver),
  );
}

function canManageProvider(provider: ServerProvider) {
  return Boolean(
    provider.setup?.canAuthenticate || (provider.driver === "acpRegistry" && provider.installed),
  );
}

function ProviderAccount({
  environment,
  provider,
  divider,
  hasMultipleAntigravityInstances,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly divider: boolean;
  readonly hasMultipleAntigravityInstances: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const environmentId = environment.environmentId;
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const auth = useEnvironmentQuery(serverEnvironment.providerAuthState(target));
  const options = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, options);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, options);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, options);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, options);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, options);
  const removeMethod = useAtomCommand(serverEnvironment.removeProviderAuthMethod, options);
  const mutateProviderInstance = useAtomCommand(serverEnvironment.mutateProviderInstance, options);
  const uninstallAcpRegistryManagedBinary = useAtomCommand(
    serverEnvironment.uninstallAcpRegistryManagedBinary,
    options,
  );
  const canRemoveMethod = useAtomValue(
    serverEnvironment.removeProviderAuthMethod.permissionAtom(environmentId),
  );
  const configuredInstance = environment.serverConfig.settings.providerInstances[instanceId];
  const canRemoveInstance = canRemoveProviderInstance({
    instanceId,
    driver: provider.driver,
    providerInstances: environment.serverConfig.settings.providerInstances,
    managedPolicy: environment.serverConfig.managedPolicy,
  });
  // Matches ListRowLayout: large text stacks the action below instead of squeezing the status.
  const stacked = useWindowDimensions().fontScale >= 1.5;
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState({ id: "", values: {} as Record<string, string> });
  const state = auth.data;
  const interaction = state?.interaction;
  const draftId = `${state?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const values = draft.id === draftId ? draft.values : {};
  const active =
    state?.phase === "starting" || state?.phase === "waiting" || state?.phase === "verifying";
  const signedIn =
    provider.auth.status === "authenticated" ||
    (provider.auth.status === "unknown" && state?.phase === "succeeded");
  const isDiscovering =
    provider.driver === "acpRegistry" &&
    !active &&
    !signedIn &&
    !auth.error &&
    state?.methods === undefined;
  const needsExternalSetup =
    !active &&
    !signedIn &&
    (provider.setup?.canAuthenticate === false ||
      (provider.driver === "acpRegistry" && state?.methods?.length === 0));
  const url =
    interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : state?.authorizationUrl;
  const disabled = pending || auth.error !== null || isDiscovering;
  async function run(command: () => Promise<AtomCommandResult<unknown, unknown>>) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await command();
    pendingRef.current = false;
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`Could not update provider sign-in.`,
      );
    }
    return false;
  }
  function send(response: ProviderAuthResponse) {
    if (!state?.flowId || !interaction) return Promise.resolve(false);
    return run(() =>
      respond({
        environmentId,
        input: { instanceId, flowId: state.flowId!, interactionId: interaction.id, response },
      }),
    );
  }
  const callbackIsCode = interaction?.type === "browser" && interaction.callbackKind === "code";
  function field(name: string, label: string, secret: boolean) {
    const oneTimeCode = name === "callback" && callbackIsCode;
    return (
      <ConnectionFormField
        label={label}
        secureTextEntry={secret}
        autoComplete={oneTimeCode ? "off" : undefined}
        textContentType={oneTimeCode ? "none" : undefined}
        importantForAutofill={oneTimeCode ? "no" : undefined}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!disabled}
        maxLength={secret && interaction?.type === "terminal" ? 4_095 : 16_384}
        value={values[name] ?? ""}
        onChangeText={(value) => setDraft({ id: draftId, values: { ...values, [name]: value } })}
      />
    );
  }
  const providerName = PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver;
  const name = provider.displayName ?? providerName;
  const email = signedIn && !active && provider.enabled ? provider.auth.email?.trim() : undefined;
  const methods = state?.methods ?? [];
  // The status line says why a provider that is missing or turned off can't sign in.
  const canSignIn =
    !active &&
    !needsExternalSetup &&
    provider.setup?.canAuthenticate !== false &&
    provider.enabled &&
    provider.installed;
  const signInDisabled = disabled || state === null;
  const canSignOut =
    !active && signedIn && (provider.auth.canLogout ?? provider.setup?.canAuthenticate);
  const showCallback =
    Boolean(url) && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction);
  const usesCredentials =
    provider.driver === "antigravity" &&
    (provider.auth.type === "gemini-api-key" || provider.auth.type === "agent-platform");
  const needsKeyringIsolation =
    signedIn &&
    !active &&
    provider.driver === "antigravity" &&
    provider.auth.usesSharedKeyring === true &&
    hasMultipleAntigravityInstances;
  const status =
    active || state?.phase === "failed" || state?.phase === "cancelled"
      ? state.message
      : !provider.enabled
        ? gt`Turned off`
        : needsKeyringIsolation
          ? gt`Sign in again to isolate this account from other Google accounts.`
          : signedIn
            ? gt`Signed in`
            : isDiscovering
              ? gt`Discovering sign-in methods…`
              : needsExternalSetup
                ? gt`No in-app sign-in advertised. Follow the provider's docs to finish setup.`
                : !provider.installed
                  ? gt`Not installed`
                  : usesCredentials
                    ? gt`Connect to load models`
                    : gt`Not signed in`;
  // A provider with several sign-in methods picks one from a menu on the same control.
  const methodActions: MenuAction[] = methods.map((method) => ({
    id: `method:${method.id}`,
    title: method.name,
  }));
  const removableMethods = methods.filter((method) => method.canRemove);
  const removeActions: MenuAction[] = removableMethods.length
    ? [
        {
          id: "remove",
          title: gt`Remove incomplete connection`,
          attributes: { disabled: disabled || active || !canRemoveMethod },
          subactions: removableMethods.map((method) => ({
            id: `remove:${method.id}`,
            title: method.name,
            attributes: { destructive: true, disabled: disabled || active || !canRemoveMethod },
          })),
        },
      ]
    : [];
  function startSignIn(methodId?: string) {
    void run(() => start(methodId ? { environmentId, input: { instanceId, methodId } } : target));
  }
  function signOut() {
    Dialog.alert(
      gt`Sign out?`,
      gt`Running threads sharing this sign-in on ${{ environment: environment.label }} will stop. Thread history is kept.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Sign out`,
          style: "destructive",
          onPress: () => {
            void run(() => logout(target));
          },
        },
      ],
    );
  }
  function removeInstance() {
    Dialog.alert(
      gt`Remove ${{ account: name }}?`,
      gt`Its saved settings will be removed on ${{ environment: environment.label }}. Thread history is kept.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Remove`,
          style: "destructive",
          onPress: () => {
            void run(() =>
              mutateProviderInstance({
                environmentId,
                input: { patch: {}, providerInstanceMutation: { operation: "remove", instanceId } },
              }),
            ).then((removed) => {
              if (!removed) return;
              const agentId = managedAcpAgentIdForRemoval(configuredInstance);
              if (agentId === null) return;
              void uninstallAcpRegistryManagedBinary({
                environmentId,
                input: { agentId },
              }).then((cleanup) => {
                if (cleanup._tag === "Failure" && !isAtomCommandInterrupted(cleanup)) {
                  const failure = squashAtomCommandFailure(cleanup);
                  const detail =
                    failure instanceof Error
                      ? (errorDisplayMessage(failure, m) ?? failure.message)
                      : undefined;
                  Dialog.alert(gt`Provider deleted, but managed files remain.`, detail);
                }
              });
            });
          },
        },
      ],
    );
  }
  function onMenuAction(id: string) {
    if (id === "signOut") signOut();
    else if (id === "removeInstance") {
      if (pending || active || !canRemoveInstance) return;
      removeInstance();
    }
    // iOS keeps a disabled submenu's children selectable, so sign-in guards here too.
    else if (signInDisabled) return;
    else if (id.startsWith("remove:")) {
      if (active || !canRemoveMethod) return;
      const methodId = id.slice("remove:".length);
      if (!removableMethods.some((method) => method.id === methodId)) return;
      void run(() => removeMethod({ environmentId, input: { instanceId, methodId } }));
    } else if (id.startsWith("method:")) startSignIn(id.slice("method:".length));
    else if (id === "change") startSignIn();
  }
  const removeInstanceAction: MenuAction[] = canRemoveInstance
    ? [
        {
          id: "removeInstance",
          title: gt`Remove`,
          image: "trash",
          attributes: { destructive: true, disabled: pending || active },
        },
      ]
    : [];
  const accountActions: MenuAction[] = [
    ...removeActions,
    ...(canSignIn
      ? [
          {
            id: "change",
            title: gt`Change account`,
            image: "person.crop.circle",
            attributes: { disabled: signInDisabled },
            ...(methodActions.length > 1
              ? {
                  subactions: methodActions.map((action) => ({
                    ...action,
                    attributes: { disabled: signInDisabled },
                  })),
                }
              : {}),
          },
        ]
      : []),
    ...(canSignOut
      ? [
          {
            id: "signOut",
            title: gt`Sign out`,
            image: "rectangle.portrait.and.arrow.right",
            attributes: { destructive: true, disabled: disabled || state === null },
          },
        ]
      : []),
    ...removeInstanceAction,
  ];
  const removeOverflowMenu =
    canRemoveInstance && !active ? (
      <Menu
        accessible
        accessibilityRole="button"
        accessibilityLabel={gt`${{ provider: name }} account options`}
        title={name}
        actions={removeInstanceAction}
        onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
      >
        <ControlPill
          icon="ellipsis"
          accessibilityLabel={gt`${{ provider: name }} account options`}
        />
      </Menu>
    ) : null;
  const trailing = pending ? (
    <View className="h-11 w-11 items-center justify-center">
      <AppActivityIndicator colorClassName="accent-icon" />
    </View>
  ) : needsExternalSetup && provider.setup?.documentationUrl ? (
    <View className="flex-row items-center gap-2">
      <ControlPill
        variant="pill"
        label={gt`Docs`}
        onPress={() => {
          void tryOpenExternalUrl(provider.setup!.documentationUrl!).then((opened) => {
            if (!opened) setError(gt`Could not open the provider docs.`);
          });
        }}
      />
      {removeOverflowMenu}
    </View>
  ) : active && state?.flowId ? (
    <ControlPill
      variant="pill"
      label={gt`Cancel`}
      accessibilityLabel={gt`Cancel ${{ provider: name }} sign-in`}
      disabled={disabled}
      onPress={() => {
        void run(() => cancel({ environmentId, input: { instanceId, flowId: state.flowId! } }));
      }}
    />
  ) : signedIn && !active && accountActions.length > 0 ? (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={gt`${{ provider: name }} account options`}
      title={name}
      actions={accountActions}
      onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
    >
      <ControlPill icon="ellipsis" accessibilityLabel={gt`${{ provider: name }} account options`} />
    </Menu>
  ) : canSignIn && !signedIn && methodActions.length > 1 && !signInDisabled ? (
    <View className="flex-row items-center gap-2">
      <Menu
        accessible
        accessibilityRole="button"
        accessibilityLabel={gt`Sign in to ${{ provider: name }}`}
        title={gt`Sign in with`}
        actions={[...methodActions, ...removeActions]}
        onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
      >
        <ControlPill
          variant="primary"
          label={gt`Sign in`}
          accessibilityLabel={gt`Sign in to ${{ provider: name }}`}
        />
      </Menu>
      {removeOverflowMenu}
    </View>
  ) : canSignIn && !signedIn ? (
    <View className="flex-row items-center gap-2">
      <ControlPill
        variant="primary"
        label={usesCredentials ? gt`Connect` : gt`Sign in`}
        accessibilityLabel={
          usesCredentials
            ? gt`Connect to ${{ provider: name }}`
            : gt`Sign in to ${{ provider: name }}`
        }
        disabled={signInDisabled}
        onPress={() => startSignIn()}
      />
      {removeOverflowMenu}
    </View>
  ) : (
    removeOverflowMenu
  );
  return (
    <View {...(divider ? { className: "border-t border-border-subtle" } : {})}>
      <View
        className={
          stacked
            ? "min-h-16 items-start gap-3 px-4 py-3"
            : "min-h-16 flex-row items-center gap-3 px-4 py-3"
        }
      >
        <View className="min-w-0 shrink grow flex-row items-center gap-3">
          <ProviderIcon provider={provider.driver} iconUrl={provider.iconUrl} size={22} />
          <ProviderAccountSummary
            key={email}
            name={name}
            status={
              name === providerName || provider.driver === "acpRegistry"
                ? status
                : [providerName, status].filter(Boolean).join(" · ")
            }
            email={email}
          />
        </View>
        {trailing}
      </View>
      {interaction?.type === "deviceCode" ||
      interaction?.type === "terminal" ||
      interaction?.type === "credentials" ||
      showCallback ||
      error ||
      auth.error ? (
        <View className="gap-2 px-4 pb-3">
          {interaction?.type === "deviceCode" ? (
            <Text selectable className="text-foreground">
              <T>
                Enter code <Var>{interaction.userCode}</Var> on the sign-in page.
              </T>
            </Text>
          ) : null}
          {interaction?.type === "terminal" ? (
            <>
              <ScrollView className="max-h-64" nestedScrollEnabled>
                <Text selectable className="font-mono text-sm text-foreground">
                  {interaction.output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")}
                </Text>
              </ScrollView>
              {field("input", gt`Terminal response`, true)}
              <SettingsActionRow
                icon="arrow.up"
                label={gt`Send response`}
                disabled={disabled}
                onPress={() => {
                  void send({ type: "terminal", data: `${values.input ?? ""}\r` }).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {interaction?.type === "credentials" ? (
            <>
              {interaction.fields.map((entry) => (
                <View key={entry.name}>{field(entry.name, entry.label, entry.secret)}</View>
              ))}
              <SettingsActionRow
                icon="person.crop.circle"
                label={gt`Connect`}
                disabled={disabled}
                onPress={() => {
                  void send({ type: "credentials", values }).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {showCallback ? (
            <>
              {callbackIsCode
                ? field("callback", gt`Paste the code`, true)
                : field("callback", gt`Final localhost URL`, false)}
              <SettingsActionRow
                icon="arrow.right"
                label={gt`Continue`}
                disabled={disabled || !values.callback?.trim()}
                onPress={() => {
                  if (!state?.flowId) return;
                  void run(() =>
                    complete({
                      environmentId,
                      input: { instanceId, flowId: state.flowId!, callbackUrl: values.callback! },
                    }),
                  ).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {error || auth.error ? (
            <Text accessibilityRole="alert" className="text-danger-foreground">
              {error ?? auth.error}
            </Text>
          ) : null}
        </View>
      ) : null}
      {url ? (
        <SettingsActionRow
          icon="globe"
          label={gt`Open sign-in page`}
          disabled={disabled}
          onPress={() => {
            void (async () => {
              if (
                interaction?.type === "browser" &&
                interaction.requiresConsent &&
                !(await send({ type: "browser", action: "accept" }))
              )
                return;
              if (!(await tryOpenExternalUrl(url, "provider-auth")))
                setError(gt`Could not open the sign-in page.`);
            })().catch(() => setError(gt`Could not open the sign-in page.`));
          }}
        />
      ) : null}
    </View>
  );
}

function ProviderAccountSummary({
  name,
  status,
  email,
}: {
  readonly name: string;
  readonly status: string | null | undefined;
  readonly email: string | undefined;
}) {
  const gt = useGT();
  const [revealed, setRevealed] = useState(false);
  const content = (
    <>
      <Text textRole="body" className="text-foreground" numberOfLines={1}>
        {name}
      </Text>
      <Text accessibilityLiveRegion="polite" textRole="footnote" className="text-foreground-muted">
        {email ? `${status} · ${revealed ? email : "••••••@••••••"}` : status}
      </Text>
    </>
  );
  if (!email) {
    return (
      <View
        accessible
        accessibilityLabel={[name, status].filter(Boolean).join(", ")}
        className="min-w-0 shrink grow gap-0.5"
      >
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[name, status, revealed ? email : null].filter(Boolean).join(", ")}
      accessibilityHint={revealed ? gt`Hides the account email` : gt`Reveals the account email`}
      onPress={() => setRevealed((value) => !value)}
      className="min-w-0 shrink grow gap-0.5"
    >
      {content}
    </Pressable>
  );
}
