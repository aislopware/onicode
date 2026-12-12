import { useAtomValue } from "@effect/atom-react";
import {
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
} from "@onicode/client-runtime/connection";
import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import type {
  EnvironmentId,
  SecretProviderConfig,
  SecretProviderId,
  SecretProviderStatusResult,
} from "@onicode/contracts";
import type { StaticScreenProps } from "@react-navigation/native";
import * as Option from "effect/Option";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { StatusPill } from "../../components/StatusPill";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { environmentCatalog } from "../../connection/catalog";
import {
  offersSecretProviderLifecycle,
  secretProvidersEnvironment,
} from "../../state/secretProviders";
import { usePreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { ZeroExposureBrokerMobileSection } from "./ZeroExposureBrokerMobileSection";
import {
  checkBitwardenUnlockTransport,
  type BitwardenUnlockTransportResult,
} from "./profileSync.logic";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

export type SettingsSecretProvidersRouteParams = {
  readonly environmentId?: EnvironmentId;
};

export function SettingsSecretProvidersRouteScreen({
  route,
}: StaticScreenProps<SettingsSecretProvidersRouteParams | undefined>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const filter = useSettingsEnvironmentFilter();
  const pinnedId = route.params?.environmentId;
  const targets =
    pinnedId !== undefined
      ? filter.availableTargets.filter((target) => target.environmentId === pinnedId)
      : filter.selectedTargets;

  return (
    <SettingsScreen
      title={gt`Secret providers`}
      {...(pinnedId === undefined ? { menus: [environmentMenu] } : {})}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <Text className="px-2 text-sm text-foreground-muted">
          <T>
            Check vault status, sign in headless vaults, and unlock or lock secret providers on your
            connected machines.
          </T>
        </Text>
        {targets.length === 0 ? (
          <Text className="px-2 text-base text-foreground-muted">
            {pinnedId !== undefined
              ? gt`Connect to this environment to manage its secret providers.`
              : gt`Select a connected environment to view its secret providers.`}
          </Text>
        ) : (
          targets.map((environment) => (
            <View key={environment.environmentId} className="gap-4">
              <EnvironmentSecretProviders
                environment={environment}
                showTitle={targets.length > 1 || pinnedId !== undefined}
              />
              {environment.serverConfig?.environment.capabilities.secretBroker === true ? (
                <ZeroExposureBrokerMobileSection environmentId={environment.environmentId} />
              ) : null}
            </View>
          ))
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function EnvironmentSecretProviders(props: {
  readonly environment: SettingsTarget;
  readonly showTitle: boolean;
}) {
  const { environment } = props;
  const { environmentId } = environment;
  const offered = offersSecretProviderLifecycle(environment.serverConfig);
  const prepared = usePreparedConnection(environmentId);
  const catalogEntry = useAtomValue(environmentCatalog.catalogValueAtom).entries.get(environmentId);

  const activeRoute = (() => {
    if (catalogEntry === undefined || !Option.isSome(prepared)) return null;
    const activeId = connectionRouteId(prepared.value.target);
    return (
      connectionRoutes(catalogEntry).find(
        (route) => connectionRouteId(route.target) === activeId,
      ) ?? null
    );
  })();
  const activeRouteKind = activeRoute === null ? null : connectionRouteKind(activeRoute);
  const transport: BitwardenUnlockTransportResult = checkBitwardenUnlockTransport({
    httpBaseUrl: Option.isSome(prepared) ? prepared.value.httpBaseUrl : environment.displayUrl,
    wsBaseUrl: Option.isSome(prepared) ? prepared.value.socketUrl : null,
    routeKind: activeRouteKind,
    isTailscaleNetwork: activeRouteKind === "tailnet",
    isSshTunnel:
      activeRouteKind === "ssh" ||
      (Option.isSome(prepared) && prepared.value.target._tag === "SshConnectionTarget"),
  });

  const configured = Object.entries(environment.serverConfig.settings.secretProviders) as Array<
    [SecretProviderId, SecretProviderConfig]
  >;

  if (!offered) {
    return (
      <SettingsSection {...(props.showTitle ? { title: environment.label } : {})}>
        <Text className="px-4 py-3 text-sm text-foreground-muted">
          <T>Update Onicode on this machine to unlock or manage secret providers remotely.</T>
        </Text>
      </SettingsSection>
    );
  }

  if (configured.length === 0) {
    return (
      <SettingsSection {...(props.showTitle ? { title: environment.label } : {})}>
        <Text className="px-4 py-3 text-sm text-foreground-muted">
          <T>No secret providers configured on this machine yet. Add one in desktop Settings.</T>
        </Text>
      </SettingsSection>
    );
  }

  return (
    <SettingsSection {...(props.showTitle ? { title: environment.label } : {})}>
      {configured.map(([providerId, config], index) => (
        <SecretProviderRow
          key={providerId}
          environmentId={environmentId}
          providerId={providerId}
          config={config}
          transport={transport}
          divider={index > 0}
        />
      ))}
    </SettingsSection>
  );
}

function statusPillTone(
  state: SecretProviderStatusResult["state"] | null,
  gt: ReturnType<typeof useGT>,
) {
  switch (state) {
    case "ready":
      return {
        label: gt`Unlocked`,
        pillClassName: "bg-adaptive-emerald-500-a12-a16",
        textClassName: "text-adaptive-emerald-700-300",
      };
    case "locked":
      return {
        label: gt`Locked`,
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      };
    case "unauthenticated":
      return {
        label: gt`Signed out`,
        pillClassName: "bg-warning",
        textClassName: "text-warning-foreground",
      };
    case "cli_missing":
      return {
        label: gt`CLI missing`,
        pillClassName: "bg-danger",
        textClassName: "text-danger-foreground",
      };
    case "error":
      return {
        label: gt`Error`,
        pillClassName: "bg-danger",
        textClassName: "text-danger-foreground",
      };
    default:
      return {
        label: gt`Checking…`,
        pillClassName: "bg-subtle",
        textClassName: "text-foreground-secondary",
      };
  }
}

function SecretProviderRow(props: {
  readonly environmentId: EnvironmentId;
  readonly providerId: SecretProviderId;
  readonly config: SecretProviderConfig;
  readonly transport: BitwardenUnlockTransportResult;
  readonly divider: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, providerId, config, transport } = props;
  const isBitwarden = String(config.kind) === "bitwarden";

  const canStatus = useAtomValue(secretProvidersEnvironment.status.permissionAtom(environmentId));
  const canUnlock = useAtomValue(secretProvidersEnvironment.unlock.permissionAtom(environmentId));
  const canLock = useAtomValue(secretProvidersEnvironment.lock.permissionAtom(environmentId));
  const canAuthenticate = useAtomValue(
    secretProvidersEnvironment.authenticate.permissionAtom(environmentId),
  );

  const checkStatusCmd = useAtomCommand(secretProvidersEnvironment.status, {
    reportFailure: false,
  });
  const unlockCmd = useAtomCommand(secretProvidersEnvironment.unlock, {
    reportFailure: false,
    reportDefect: false,
  });
  const lockCmd = useAtomCommand(secretProvidersEnvironment.lock, { reportFailure: false });
  const authenticateCmd = useAtomCommand(secretProvidersEnvironment.authenticate, {
    reportFailure: false,
    reportDefect: false,
  });

  const [status, setStatus] = useState<SecretProviderStatusResult | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [busyAction, setBusyAction] = useState<"unlock" | "lock" | "auth" | null>(null);
  const [masterPassword, setMasterPassword] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [error, setError] = useState<string | null>(null);

  const applyStatusResult = useEffectEvent(
    (result: Awaited<ReturnType<typeof checkStatusCmd>>, cancelled: () => boolean) => {
      if (cancelled()) return;
      setLoadingStatus(false);
      if (result._tag === "Success") {
        setStatus(result.value);
        setError(null);
        return;
      }
      if (!isAtomCommandInterrupted(result)) {
        const cause = squashAtomCommandFailure(result);
        setError(
          cause instanceof Error
            ? (errorDisplayMessage(cause, messages) ?? cause.message)
            : gt`Could not read vault status.`,
        );
      }
    },
  );

  const refreshStatus = async () => {
    if (!canStatus) return;
    setLoadingStatus(true);
    setError(null);
    const result = await checkStatusCmd({ environmentId, input: { providerId } });
    applyStatusResult(result, () => false);
  };

  const requestInitialStatus = useEffectEvent((envId: EnvironmentId, provId: SecretProviderId) =>
    checkStatusCmd({ environmentId: envId, input: { providerId: provId } }),
  );

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- loads live secret provider vault status from server RPC on mount
  useEffect(() => {
    if (!canStatus) return;
    let cancelled = false;
    void requestInitialStatus(environmentId, providerId).then((result) => {
      applyStatusResult(result, () => cancelled);
    });
    return () => {
      cancelled = true;
    };
  }, [canStatus, environmentId, providerId]);

  const transportBlocked = isBitwarden && !transport.allowed;
  const pill = statusPillTone(status?.state ?? null, gt);

  const submitUnlock = async (submittedPassword?: string) => {
    const secret = submittedPassword ?? masterPassword;
    if (transportBlocked || !canUnlock || busyAction !== null || secret.length === 0) {
      return;
    }
    setMasterPassword("");
    setBusyAction("unlock");
    setError(null);
    const result = await unlockCmd({
      environmentId,
      input: { providerId, masterPassword: secret },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      await refreshStatus();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`Could not unlock vault.`,
      );
    }
  };

  const submitLock = async () => {
    if (!canLock || busyAction !== null) return;
    setBusyAction("lock");
    setError(null);
    const result = await lockCmd({ environmentId, input: { providerId } });
    setBusyAction(null);
    if (result._tag === "Success") {
      await refreshStatus();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`Could not lock vault.`,
      );
    }
  };

  const submitAuthenticate = async (submittedSecret?: string) => {
    const trimmedClientId = clientId.trim();
    const secret = (submittedSecret ?? clientSecret).trim();
    if (
      transportBlocked ||
      !canAuthenticate ||
      busyAction !== null ||
      trimmedClientId.length === 0 ||
      secret.length === 0
    ) {
      return;
    }
    setClientSecret("");
    setBusyAction("auth");
    setError(null);
    const result = await authenticateCmd({
      environmentId,
      input: {
        providerId,
        clientId: trimmedClientId,
        clientSecret: secret,
      },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      setClientId("");
      await refreshStatus();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`Could not sign in to vault.`,
      );
    }
  };

  return (
    <View className={props.divider ? "gap-3 border-t border-border-subtle p-4" : "gap-3 p-4"}>
      <View className="flex-row items-center justify-between gap-3">
        <View className="min-w-0 flex-1 gap-0.5">
          <Text textRole="body" className="font-oni-medium text-foreground" numberOfLines={1}>
            {config.label}
          </Text>
          <Text textRole="footnote" className="text-foreground-muted" numberOfLines={1}>
            {isBitwarden ? gt`Bitwarden` : String(config.kind)}
            {status?.account ? ` · ${status.account}` : ""}
          </Text>
          {status?.serverUrl ? (
            <Text textRole="footnote" className="text-foreground-muted" numberOfLines={1}>
              {status.serverUrl}
            </Text>
          ) : null}
        </View>
        <StatusPill {...pill} size="compact" />
      </View>

      {status?.message ? (
        <Text className="text-sm text-foreground-muted">{status.message}</Text>
      ) : null}

      {!canStatus ? (
        <Text className="text-sm text-foreground-muted">
          <T>This session needs provider management permission to inspect or unlock this vault.</T>
        </Text>
      ) : null}

      {transportBlocked && status?.state !== "cli_missing" ? (
        <View className="gap-1.5 rounded-xl border border-danger/30 bg-danger/10 p-3">
          <View className="flex-row items-center gap-2">
            <SymbolView
              name="exclamationmark.triangle"
              size={16}
              tintColorClassName="accent-danger-foreground"
            />
            <Text className="min-w-0 flex-1 font-oni-medium text-sm text-danger-foreground">
              <T>Insecure connection blocked</T>
            </Text>
          </View>
          <Text className="text-xs leading-5 text-foreground">
            <T>
              Signing in to or unlocking Bitwarden remotely requires HTTPS, Tailscale, or an SSH
              tunnel. Plaintext LAN and unverified CGNAT connections are blocked.
            </T>
          </Text>
        </View>
      ) : null}

      {status?.state === "locked" && !transportBlocked && canUnlock ? (
        <View className="gap-2.5">
          <SecretTextInput
            accessibilityLabel={gt`Master password for ${{ vault: config.label }}`}
            placeholder={gt`Master password`}
            value={masterPassword}
            onChangeText={setMasterPassword}
            editable={busyAction === null}
            returnKeyType="done"
            onSubmitEditing={(value) => void submitUnlock(value)}
          />
          <Button
            label={isBitwarden ? gt`Unlock Bitwarden` : gt`Unlock vault`}
            icon={{ ios: "lock", android: "lock" }}
            tone="primary"
            size="compact"
            fullWidth
            disabled={masterPassword.length === 0 || busyAction !== null}
            loading={busyAction === "unlock"}
            onPress={() => void submitUnlock()}
          />
        </View>
      ) : null}

      {status?.state === "unauthenticated" && !transportBlocked && canAuthenticate ? (
        <View className="gap-2.5">
          <Text className="text-xs text-foreground-muted">
            <T>
              Sign in headlessly with your Bitwarden API key (client_id and client_secret from your
              Bitwarden account security settings).
            </T>
          </Text>
          <AppTextInput
            accessibilityLabel={gt`API client ID`}
            placeholder={gt`Client ID`}
            value={clientId}
            onChangeText={setClientId}
            autoCapitalize="none"
            autoCorrect={false}
            editable={busyAction === null}
            className="min-h-11 rounded-xl border-continuous bg-card px-3 text-base text-foreground"
          />
          <SecretTextInput
            accessibilityLabel={gt`API client secret`}
            placeholder={gt`Client secret`}
            value={clientSecret}
            onChangeText={setClientSecret}
            editable={busyAction === null}
            returnKeyType="done"
            onSubmitEditing={(value) => void submitAuthenticate(value)}
          />
          <Button
            label={gt`Sign in with API key`}
            tone="primary"
            size="compact"
            fullWidth
            disabled={
              clientId.trim().length === 0 ||
              clientSecret.trim().length === 0 ||
              busyAction !== null
            }
            loading={busyAction === "auth"}
            onPress={() => void submitAuthenticate()}
          />
        </View>
      ) : null}

      <View className="flex-row flex-wrap gap-2">
        {status?.state === "ready" && canLock ? (
          <Button
            label={gt`Lock vault`}
            icon={{ ios: "lock", android: "lock" }}
            tone="secondary"
            size="compact"
            disabled={busyAction !== null}
            loading={busyAction === "lock"}
            onPress={() => void submitLock()}
          />
        ) : null}
        {canStatus ? (
          <Button
            label={gt`Refresh status`}
            icon="arrow.clockwise"
            tone="text"
            size="compact"
            disabled={loadingStatus || busyAction !== null}
            loading={loadingStatus}
            onPress={() => void refreshStatus()}
          />
        ) : null}
      </View>

      {error !== null ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </View>
  );
}
