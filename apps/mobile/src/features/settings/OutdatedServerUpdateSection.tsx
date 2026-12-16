import { useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { serverUpdateFailureText } from "@onicode/client-runtime/state/server";
import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import { squashAtomCommandFailure } from "@onicode/client-runtime/state/runtime";
import type { EnvironmentId } from "@onicode/contracts";
import { normalizeStrictSemver } from "@onicode/shared/versionSync";
import Constants from "expo-constants";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import {
  describeOutdatedServer,
  serverEnvironment,
  updateOutdatedServer,
} from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { SettingsSection } from "./components/SettingsSection";

export function OutdatedServerUpdateSection({
  environmentId,
  label,
  fromVersion: initialFromVersion,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly fromVersion?: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const describe = useAtomCommand(describeOutdatedServer, { reportFailure: false });
  const update = useAtomCommand(updateOutdatedServer, { reportFailure: false });
  const state = useAtomValue(serverEnvironment.updateStateAtom(environmentId));
  const [describedVersion, setDescribedVersion] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);

  const fromVersion = describedVersion ?? initialFromVersion ?? null;
  // Strict version sync requires updating the server to match this app's exact version.
  const targetVersion = normalizeStrictSemver(Constants.expoConfig?.version) ?? null;
  const busy = checking || state.status === "running";

  async function check() {
    if (busy) return;
    setChecking(true);
    setCheckError(null);
    const description = await describe(environmentId);
    setChecking(false);
    if (AsyncResult.isFailure(description)) {
      const cause = squashAtomCommandFailure(description);
      setCheckError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`Could not check the server version.`,
      );
      return;
    }
    setDescribedVersion(description.value.serverVersion);
  }

  function requestUpdate() {
    if (busy || targetVersion === null) return;
    Dialog.alert(
      gt`Update ${{ environment: label }}?`,
      gt`Install ${{ product: "Onicode" }} ${{ version: targetVersion }}. ${{ product: "Onicode" }} restarts on that machine and reconnects. Running threads may be interrupted.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt({ context: "verb, install an update" })`Update`,
          onPress: () => {
            setCheckError(null);
            void update({
              environmentId,
              input: { targetVersion },
              ...(fromVersion === null ? {} : { fromVersion }),
            });
          },
        },
      ],
    );
  }

  return (
    <SettingsSection title="Onicode">
      <View className="gap-1 p-4">
        <Text className="text-base text-foreground">
          {fromVersion !== null
            ? gt`Server ${{ version: fromVersion }}`
            : gt`Server update required`}
        </Text>
        <Text className="text-sm text-foreground-muted">
          {state.status === "running"
            ? state.stage === "resuming"
              ? gt`Restarting and reconnecting…`
              : state.stage === "installing"
                ? gt`Installing update…`
                : gt`Downloading update…`
            : targetVersion !== null
              ? gt`Update this server to ${{ version: targetVersion }} to match this app.`
              : gt`This app needs the same version of ${{ product: "Onicode" }} on this machine.`}
        </Text>
        {checkError || state.status === "failed" ? (
          <Text selectable accessibilityRole="alert" className="text-sm text-danger-foreground">
            {checkError ??
              (state.status === "failed" ? serverUpdateFailureText(state, messages) : null)}
          </Text>
        ) : null}
      </View>
      {targetVersion !== null ? (
        <SettingsActionRow
          icon="arrow.up.circle"
          label={
            state.status === "failed"
              ? gt`Retry update`
              : gt`Update server to ${{ version: targetVersion }}`
          }
          disabled={busy}
          loading={state.status === "running"}
          onPress={requestUpdate}
        />
      ) : null}
      <SettingsActionRow
        icon="arrow.clockwise"
        label={gt`Check server version`}
        disabled={busy}
        loading={checking}
        onPress={() => void check()}
      />
    </SettingsSection>
  );
}
