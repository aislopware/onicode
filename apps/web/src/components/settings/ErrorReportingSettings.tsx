import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@onicode/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { openBugReport } from "../../bugReportStore";
import { bugReportsSupported } from "../../observability/crashReportingStartup";
import { notifyErrorReportingChanged } from "../../state/clientPrefsSync";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { useScopedSettings } from "./useScopedSettings";

/**
 * Consent to Sentry reports. This app's reports follow a desktop setting on this device; each
 * environment's server follows its own setting. Both apply on restart.
 */
export function ErrorReportingSettings() {
  const gt = useGT();
  const { environment, scope } = useSettingsScope();
  const environmentId = scope.kind === "environment" ? (environment?.environmentId ?? null) : null;
  return (
    <>
      <SettingsSection title={gt`Error reports`}>
        <AppErrorReportingRow />
        <ReportBugRow />
        {environmentId === null ? null : <ServerErrorReportingRow environmentId={environmentId} />}
      </SettingsSection>
      {environmentId === null ? (
        <SettingsSection title={gt`Server error reports`} hideTitle>
          <SettingsScopeNotice target="environment">
            {gt`Choose one environment to change its server's error reports.`}
          </SettingsScopeNotice>
        </SettingsSection>
      ) : null}
    </>
  );
}

function AppErrorReportingRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const bridge = window.desktopBridge;
  const [state, setState] = useState(() => bridge?.getErrorReporting?.() ?? null);
  const [saving, setSaving] = useState(false);
  if (!bridge) return null;
  return (
    <SettingsRow
      {...setting("error-reporting")}
      description={
        state
          ? gt`Send this app's crashes, errors, sampled performance traces, and a screen replay around each error to the publisher of this Onicode build. Replays mask all text, media, and links.`
          : gt`This build of Onicode does not send error reports.`
      }
      status={state && state.running !== state.saved ? gt`Restart Onicode to apply.` : undefined}
      control={
        <Switch
          aria-label={gt`Send error reports from this app`}
          checked={state?.saved === true}
          disabled={state === null || saving}
          onCheckedChange={async (checked) => {
            setSaving(true);
            let saved = false;
            try {
              if (bridge.setErrorReportingEnabled) {
                await bridge.setErrorReportingEnabled(checked);
                saved = true;
              }
            } catch {
              saved = false;
            }
            const nextState = bridge.getErrorReporting?.() ?? null;
            setState(nextState);
            if (saved && nextState?.saved === checked) {
              notifyErrorReportingChanged(checked);
            }
            setSaving(false);
          }}
        />
      }
    />
  );
}

function ReportBugRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  // Shown in every desktop build, like the switch above, so Settings search always finds it.
  if (!window.desktopBridge) return null;
  const supported = bugReportsSupported();
  return (
    <SettingsRow
      {...setting("report-bug")}
      description={
        supported
          ? gt`Describe a problem and send it to the publisher of this Onicode build with a short screen replay.`
          : gt`This build of Onicode does not send bug reports.`
      }
      control={
        <Button
          size="sm"
          variant="outline"
          disabled={!supported}
          onClick={() => void openBugReport()}
        >
          {gt`Report a bug…`}
        </Button>
      }
    />
  );
}

function ServerErrorReportingRow({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { environment } = useSettingsScope();
  const saved = useScopedSettings((settings) => settings.observability.errorReporting);
  const [saving, setSaving] = useState(false);
  const canEdit = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: true });
  const running = environment?.serverConfig?.observability.errorReporting;
  const available = running !== undefined;

  return (
    <SettingsRow
      {...setting("server-error-reporting")}
      description={
        available
          ? gt`Send this server's crashes, errors, sampled performance traces, and anonymous feature usage counts to the publisher of its Onicode build.`
          : gt`This server's build of Onicode does not send error reports.`
      }
      status={available && running !== saved ? gt`Restart the server to apply.` : undefined}
      control={
        <Switch
          aria-label={gt`Send error reports from this server`}
          checked={available && saved}
          disabled={!available || !canEdit || saving}
          onCheckedChange={async (checked) => {
            setSaving(true);
            await updateSettings({
              environmentId,
              input: { patch: { observability: { errorReporting: checked } } },
            });
            setSaving(false);
          }}
        />
      }
    />
  );
}
