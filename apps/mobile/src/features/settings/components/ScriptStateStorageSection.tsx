import { useAtomValue } from "@effect/atom-react";
import { formatBytes } from "@onicode/client-runtime/byteSize";
import {
  environmentAtomList,
  environmentIdsKey,
} from "@onicode/client-runtime/state/environment-atom-list";
import { AsyncResult } from "effect/reactivity";
import { part, plural, useGT, useMessages } from "gt-react-native";

import { useFormattingLocale } from "../../../i18n/formattingLocale";
import { serverEnvironment } from "../../../state/server";
import type { SettingsTarget } from "../settings-environment-filter";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

const storageCleanupReportsAtom = environmentAtomList(
  "mobile-script-state-storage",
  (environmentId) => serverEnvironment.storageCleanupReport({ environmentId, input: {} }),
);

/** What scripts saved on each machine, as its last storage report counted it. */
export function ScriptStateStorageSection(props: { readonly targets: readonly SettingsTarget[] }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const targets = props.targets.filter(
    (target) =>
      target.serverConfig.environment.capabilities.codeMode === true &&
      target.serverConfig.environment.capabilities.storageCleanup === true,
  );
  const reports = useAtomValue(
    storageCleanupReportsAtom(environmentIdsKey(targets.map((target) => target.environmentId))),
  );
  const rows = targets.flatMap((target, index) => {
    const report = reports[index];
    const state =
      report !== undefined && AsyncResult.isSuccess(report)
        ? report.value?.codeModeState
        : undefined;
    return state === undefined || state.bytes === 0 ? [] : [{ target, state }];
  });
  if (rows.length === 0) return null;
  return (
    <SettingsSection
      title={gt`Script state`}
      footer={gt`What scripts saved for later runs. An archived thread's goes after 7 days.`}
    >
      {rows.map(({ target, state }) => (
        <SettingsRow
          key={target.environmentId}
          icon="internaldrive"
          label={target.label}
          valuePosition="below"
          value={gt`${plural(
            { count: state.threads },
            {
              one: part`${{ size: formatBytes(state.bytes, locale, m) }} in ${{ count: state.threads.toLocaleString(locale) }} thread`,
              other: part`${{ size: formatBytes(state.bytes, locale, m) }} in ${{ count: state.threads.toLocaleString(locale) }} threads`,
            },
          )}`}
        />
      ))}
    </SettingsSection>
  );
}
