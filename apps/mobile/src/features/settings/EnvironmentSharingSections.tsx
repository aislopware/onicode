import { useNavigation } from "@react-navigation/native";
import { AuthAccessWriteScope, AuthSettingsWriteScope } from "@onicode/contracts/auth";
import type { EnvironmentId } from "@onicode/contracts/baseSchemas";
import type { ServerSettings } from "@onicode/contracts/settings";
import { TAILNET_APP_CAPABILITY } from "@onicode/contracts/tailnet";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { PublicAccessSection } from "./PublicAccessSection";

/** How this environment is reached beyond a paired device: tailnet, public routes, its screen. */
export function EnvironmentSharingSections({
  environmentId,
  settings,
}: {
  readonly environmentId: EnvironmentId;
  readonly settings: Pick<ServerSettings, "tailnetSignIn">;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const canWriteAccess = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, "tailnet sign-in");
  const [saving, setSaving] = useState(false);
  const setTailnetSignIn = async (tailnetSignIn: boolean) => {
    setSaving(true);
    await updateSettings({ environmentId, input: { patch: { tailnetSignIn } } });
    setSaving(false);
  };
  return (
    <>
      <SettingsSection title={gt`Sharing`}>
        <SettingsSwitchRow
          label={gt`Tailscale sign-in`}
          subtitle={gt`Devices signed in to Tailscale as this machine's user, and devices your tailnet policy grants ${{ capability: TAILNET_APP_CAPABILITY }}, connect without a pairing code.`}
          value={settings.tailnetSignIn}
          disabled={saving || !canWriteAccess || !canWriteSettings}
          onValueChange={(value) => void setTailnetSignIn(value)}
        />
      </SettingsSection>
      <PublicAccessSection environmentId={environmentId} />
      <SettingsSection title={gt`Remote desktop`}>
        <ListActionRow
          icon="desktopcomputer"
          label={gt`View screen`}
          description={gt`Watch and control this machine while its desktop app shares it.`}
          onPress={() => navigation.navigate("RemoteDesktop", { environmentId })}
        />
      </SettingsSection>
    </>
  );
}
