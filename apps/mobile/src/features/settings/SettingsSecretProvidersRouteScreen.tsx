import type { EnvironmentId } from "@onicode/contracts";
import type { StaticScreenProps } from "@react-navigation/native";
import { T, useGT } from "gt-react-native";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { ZeroExposureBrokerMobileSection } from "./ZeroExposureBrokerMobileSection";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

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
      title={gt`Secrets`}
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
            Pair this device, sync your Bitwarden vault scope, and manage zero-exposure secret
            leases on your connected machines.
          </T>
        </Text>
        {targets.length === 0 ? (
          <Text className="px-2 text-base text-foreground-muted">
            {pinnedId !== undefined
              ? gt`Connect to this environment to manage its secrets.`
              : gt`Select a connected environment to manage its secrets.`}
          </Text>
        ) : (
          targets.map((environment) => {
            const showTitle = targets.length > 1 || pinnedId !== undefined;
            const supported =
              environment.serverConfig?.environment.capabilities.secretBroker === true;
            return (
              <View key={environment.environmentId} className="gap-4">
                {supported ? (
                  <ZeroExposureBrokerMobileSection environmentId={environment.environmentId} />
                ) : (
                  <SettingsSection {...(showTitle ? { title: environment.label } : {})}>
                    <Text className="px-4 py-3 text-sm text-foreground-muted">
                      <T>
                        Bitwarden Zero-Exposure Secret Broker is not available on this machine. It
                        is supported on macOS and Linux (glibc) hosts.
                      </T>
                    </Text>
                  </SettingsSection>
                )}
              </View>
            );
          })
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
