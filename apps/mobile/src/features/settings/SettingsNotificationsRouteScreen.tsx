import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { enabledEnvironmentIds } from "@onicode/client-runtime/state/connections";
import type { EnvironmentId } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import { msg, T, useGT, useMessages, type Msg } from "gt-react-native";
import { AsyncResult } from "effect/reactivity";
import * as Notifications from "expo-notifications";
import { useEffect, useRef, useState } from "react";
import { Linking, Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import type { AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { environmentCatalog } from "../../connection/catalog";
import * as Dialog from "../../components/ui/Dialog";
import type { MessageResolver } from "../../i18n/messages";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { makePermissionStatusAtom } from "../../lib/permissionStatusAtom";
import type { AgentNotificationPreferences } from "../../persistence/mobile-preferences";
import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  agentAwarenessStatusAtom,
  DEFAULT_AGENT_NOTIFICATION_PREFERENCES,
  retryAgentAwarenessEnvironment,
  sendAgentNotificationTest,
  type AgentAwarenessEnvironmentStatus,
} from "../agent-awareness/agentAwareness";
import { activityHubFor } from "../agent-awareness/pushRegistration";
import {
  openAndroidLiveUpdateSettings,
  supportsAndroidLiveUpdateSettings,
} from "../agent-awareness/androidNotifications";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

type NotificationPermission = "checking" | "granted" | "ask" | "denied";

const notificationPermissionAtom = makePermissionStatusAtom<NotificationPermission>({
  label: "mobile:notification-permission",
  initial: "checking",
  read: () =>
    Notifications.getPermissionsAsync().then(
      (status): NotificationPermission =>
        status.granted ? "granted" : status.canAskAgain ? "ask" : "denied",
      (): NotificationPermission => "ask",
    ),
});

const KINDS: ReadonlyArray<{
  readonly key: "notifyOnApproval" | "notifyOnInput" | "notifyOnCompletion" | "notifyOnFailure";
  readonly icon: AppSymbolName;
  readonly label: string | Msg;
  readonly subtitle: string;
}> = [
  {
    key: "notifyOnApproval",
    icon: "exclamationmark.shield",
    label: msg({ context: "notification kind" })`Approval`,
    subtitle: msg("An agent asks to run a command or edit."),
  },
  {
    key: "notifyOnInput",
    icon: "questionmark.bubble",
    label: msg({ context: "notification kind: agent needs user input" })`Input`,
    subtitle: msg("An agent asks you a question."),
  },
  {
    key: "notifyOnCompletion",
    icon: "checkmark.circle",
    label: msg({ context: "notification kind" })`Completion`,
    subtitle: msg("A turn finishes."),
  },
  {
    key: "notifyOnFailure",
    icon: "exclamationmark.triangle",
    label: msg({ context: "notification kind" })`Failure`,
    subtitle: msg("A turn fails."),
  },
];

const ACTIVITY_LABEL =
  Platform.OS === "ios"
    ? msg("Live Activity")
    : supportsAndroidLiveUpdateSettings()
      ? msg("Live Updates")
      : msg("Ongoing notification");

function environmentStatusText(
  status: AgentAwarenessEnvironmentStatus | undefined,
  resolve: MessageResolver,
): string {
  switch (status?._tag) {
    case undefined:
      return resolve(msg("Not registered"));
    case "pending":
      return resolve(msg("Registering…"));
    case "registered":
      return resolve(msg("Registered"));
    case "gateway-not-allowed":
      return resolve(msg("This environment uses another push gateway"));
    case "unreachable":
      return resolve(msg`Unreachable: ${{ message: status.message }}`);
    case "failed":
      return resolve(msg`Failed: ${{ message: status.message }}`);
  }
}

function permissionText(
  permission: NotificationPermission,
  resolve: MessageResolver,
): string | undefined {
  switch (permission) {
    case "denied":
      return resolve(msg`Notifications are off for ${{ product: "Onicode" }} in system Settings.`);
    case "ask":
      return resolve(msg`${{ product: "Onicode" }} will ask to send notifications.`);
    default:
      return undefined;
  }
}

function showTestResultDialog(
  result: Awaited<ReturnType<typeof sendAgentNotificationTest>>,
  resolve: MessageResolver,
) {
  switch (result.outcome) {
    case "delivered":
      Dialog.alert(resolve(msg("Test sent")), resolve(msg("A test notification is on its way.")));
      return;
    case "unregistered":
      Dialog.alert(
        resolve(msg("Not registered")),
        resolve(msg("This environment has no registration for this phone.")),
      );
      return;
    case "failed":
      Dialog.alert(
        resolve(msg("Test failed")),
        result.detail ?? resolve(msg("The environment could not deliver it.")),
      );
  }
}

export function SettingsNotificationsRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const permission = useAtomValue(notificationPermissionAtom);
  const setPermission = useAtomSet(notificationPermissionAtom);
  const status = useAtomValue(agentAwarenessStatusAtom);
  const { environments } = useEnvironments();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const saved = new Set(catalog.entries.keys());
  const enabledEnvironments = new Set(enabledEnvironmentIds(catalog));
  const [testingEnvironments, setTestingEnvironments] = useState<ReadonlySet<EnvironmentId>>(
    () => new Set(),
  );
  const mountedRef = useRef(true);
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- tracks unmount so a late test push alert is not presented after leaving this screen
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const ready = AsyncResult.isSuccess(preferencesResult);
  const preferences =
    (ready ? preferencesResult.value.agentNotifications : undefined) ??
    DEFAULT_AGENT_NOTIFICATION_PREFERENCES;
  const available = status.unavailable === null;
  const enabled = available && preferences.enabled;

  const activityHub = activityHubFor(preferences.activityHub, saved);
  const hubChoices = [
    ...environments.filter((environment) => saved.has(environment.environmentId)),
    null,
  ];

  const save = (patch: Partial<AgentNotificationPreferences>) =>
    savePreferences({ agentNotifications: { ...preferences, ...patch } });

  const handleTestEnvironment = (environmentId: EnvironmentId) => {
    if (testingEnvironments.has(environmentId)) return;
    setTestingEnvironments((current) => new Set(current).add(environmentId));
    void sendAgentNotificationTest(environmentId)
      .then((result) => {
        if (mountedRef.current) showTestResultDialog(result, m);
      })
      .finally(() => {
        if (!mountedRef.current) return;
        setTestingEnvironments((current) => {
          if (!current.has(environmentId)) return current;
          const next = new Set(current);
          next.delete(environmentId);
          return next;
        });
      });
  };

  const handleEnabledChange = (next: boolean) => {
    if (!next) {
      void save({ enabled: false });
      return;
    }
    void Effect.runPromise(
      requestAgentNotificationPermission.pipe(
        Effect.orElseSucceed(() => ({ type: "denied", canAskAgain: true }) as const),
      ),
    ).then((result) => {
      if (result.type === "granted") {
        setPermission("granted");
        void save({ enabled: true });
        return;
      }
      setPermission(result.type === "denied" && !result.canAskAgain ? "denied" : "ask");
      Dialog.alert(
        gt`Notifications are off`,
        gt`Allow notifications for ${{ product: "Onicode" }} in system Settings, then turn this on again.`,
        [
          { text: gt`Cancel`, style: "cancel" },
          { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
        ],
      );
    });
  };

  return (
    <SettingsScreen title={gt`Notifications`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {status.unavailable !== null ? (
          <Text className="px-2 text-sm text-foreground-muted">{status.unavailable}</Text>
        ) : null}
        <SettingsSection title={gt`This phone`}>
          <SettingsSwitchRow
            icon="bell.badge"
            label={gt`Notifications`}
            subtitle={
              enabled || permission === "denied" ? permissionText(permission, m) : undefined
            }
            disabled={!available || !ready || permission === "checking"}
            value={enabled}
            onValueChange={handleEnabledChange}
          />
          {available && permission === "denied" ? (
            <SettingsRow
              icon="gearshape"
              label={gt`Open Settings`}
              onPress={() => void Linking.openSettings()}
            />
          ) : null}
          <SettingsSwitchRow
            icon="bolt.circle"
            label={m(ACTIVITY_LABEL)}
            subtitle={gt`Shows running agents on the Lock Screen.`}
            disabled={!enabled || !ready}
            value={preferences.activity}
            onValueChange={(activity) => void save({ activity })}
          />
          {supportsAndroidLiveUpdateSettings() ? (
            <SettingsRow
              icon="gearshape"
              label={gt`Live Update Settings`}
              onPress={() => void openAndroidLiveUpdateSettings().catch(() => undefined)}
            />
          ) : null}
        </SettingsSection>
        {enabled && preferences.activity && saved.size > 1 ? (
          <>
            <SettingsSection title={gt`Show every environment on one card`}>
              {hubChoices.map((environment, index) => (
                <ListChoiceRow
                  key={environment?.environmentId ?? "separate"}
                  label={environment?.label ?? gt`One card per environment`}
                  selected={(environment?.environmentId ?? undefined) === activityHub}
                  separated={index > 0}
                  disabled={!ready}
                  onPress={() => void save({ activityHub: environment?.environmentId ?? null })}
                />
              ))}
            </SettingsSection>
            <Text className="px-2 text-sm text-foreground-muted">
              <T>An environment joins the chosen card once it is linked to that one.</T>
            </Text>
          </>
        ) : null}
        <SettingsSection title={gt`Notify me about`}>
          {KINDS.map((kind) => (
            <SettingsSwitchRow
              key={kind.key}
              icon={kind.icon}
              label={m(kind.label)}
              subtitle={m(kind.subtitle)}
              disabled={!enabled || !ready}
              value={preferences[kind.key]}
              onValueChange={(value) => void save({ [kind.key]: value })}
            />
          ))}
        </SettingsSection>
        {enabled && environments.length > 0 ? (
          <SettingsSection title={gt`Environments`}>
            {environments.map((environment) => {
              const environmentStatus = status.environments.get(environment.environmentId);
              const testing = testingEnvironments.has(environment.environmentId);
              const canTest = environmentStatus?._tag === "registered";
              const canRetry =
                enabledEnvironments.has(environment.environmentId) &&
                (environmentStatus === undefined ||
                  environmentStatus._tag === "unreachable" ||
                  environmentStatus._tag === "failed");
              return (
                <SettingsRow
                  key={environment.environmentId}
                  icon="desktopcomputer"
                  label={environment.label}
                  value={testing ? gt`Sending test…` : environmentStatusText(environmentStatus, m)}
                  valuePosition="below"
                  badge={testing ? <AppActivityIndicator size={16} /> : undefined}
                  disabled={testing || (!canTest && !canRetry)}
                  onPress={() => {
                    if (canTest) handleTestEnvironment(environment.environmentId);
                    else if (canRetry) retryAgentAwarenessEnvironment(environment.environmentId);
                  }}
                />
              );
            })}
          </SettingsSection>
        ) : null}
        {enabled && status.error !== null ? (
          <Text className="px-2 text-sm text-foreground-muted">{status.error}</Text>
        ) : null}
        {enabled ? (
          <Text className="px-2 text-sm text-foreground-muted">
            <T>
              Tap a registered environment to send a test notification, or a failed one to retry.
            </T>
          </Text>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}
