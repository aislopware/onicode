import { useAtomValue } from "@effect/atom-react";
import type { AccessEnvironment } from "@onicode/client-runtime/access-matrix";
import {
  environmentWriteFailure,
  writeToEnvironments,
} from "@onicode/client-runtime/environment-matrix";
import { previewTunnelTargets } from "@onicode/client-runtime/preview-tunnel-setting";
import { scopedSwitch } from "@onicode/client-runtime/scoped-switch";
import { runAtomCommand } from "@onicode/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";

import * as Dialog from "../../../components/ui/Dialog";
import { ScopedSwitchRow } from "../../../components/ui/ScopedSwitchRow";
import { appAtomRegistry } from "../../../state/atom-registry";
import { environmentPresentations } from "../../../state/presentation";
import { serverEnvironment } from "../../../state/server";
import { SettingsSection } from "../components/SettingsSection";

/**
 * The preview tunnel of every environment in view. Onicode ships without T3 Connect, so
 * upstream's other switches have nothing to control here.
 */
export function AccessSettingsSection(props: {
  readonly environments: ReadonlyArray<AccessEnvironment>;
  /** Rows below the switch. */
  readonly children: ReactNode;
}) {
  const gt = useGT();
  return (
    <SettingsSection separated title={gt`Settings`}>
      <PreviewTunnelSwitch environments={props.environments} />
      {props.children}
    </SettingsSection>
  );
}

function PreviewTunnelSwitch(props: { readonly environments: ReadonlyArray<AccessEnvironment> }) {
  const gt = useGT();
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const [saving, setSaving] = useState(false);
  const targets = previewTunnelTargets(
    props.environments,
    ({ environmentId }) => presentations.get(environmentId)?.serverConfig,
  );
  if (targets.length === 0) return null;
  const save = async (environments: ReadonlyArray<AccessEnvironment>, on: boolean) => {
    setSaving(true);
    const outcome = await writeToEnvironments(environments, ({ environmentId }) =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch: { enablePreviewTunnel: on } } },
        { reportFailure: false },
      ),
    );
    setSaving(false);
    const failure = environmentWriteFailure(outcome, m);
    if (failure === null) return;
    Dialog.alert(failure.title, failure.message, [
      { text: gt`Close`, style: "cancel" },
      {
        text: gt`Try again`,
        onPress: () =>
          void save(
            outcome.failed.map(({ environment }) => environment),
            on,
          ),
      },
    ]);
  };
  const state = scopedSwitch(targets, m);
  return (
    <ScopedSwitchRow
      icon="desktopcomputer"
      label={gt`Preview tunnel`}
      description={gt`Open local servers elsewhere`}
      state={state}
      saving={saving}
      onChange={(on) => void save(state.writes(on), on)}
    />
  );
}
