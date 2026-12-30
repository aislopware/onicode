import { useAtomValue } from "@effect/atom-react";
import type { DesktopBridge } from "@onicode/contracts/ipc";
import type { RemoteDesktopHostCapabilities } from "@onicode/contracts/remoteDesktop";
import { useEffect, useState } from "react";

import { useClientSettings, useUpdatePrimarySettings } from "../../hooks/useSettings";
import { remoteDesktopHost, remoteDesktopHostSessionsAtom } from "../../state/remoteDesktop";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { T, useGT } from "gt-react";

function permissionLines(
  capabilities: RemoteDesktopHostCapabilities | null,
  gt: ReturnType<typeof useGT>,
): string[] {
  if (capabilities === null) return [gt`Checking permissions…`];
  return [
    ...(capabilities.screenRecording === null
      ? []
      : [
          capabilities.screenRecording
            ? gt`Screen Recording: allowed`
            : gt`Screen Recording: not allowed`,
        ]),
    capabilities.inputControl === null
      ? gt`Control: view only on this operating system`
      : capabilities.inputControl
        ? gt`Accessibility, for control: allowed`
        : gt`Accessibility, for control: not allowed`,
    ...(capabilities.clipboardRead === false
      ? [
          gt`Clipboard: macOS asks before each read. To send what you copy here to viewers, allow Onicode under Privacy & Security → Paste from Other Apps.`,
        ]
      : []),
  ];
}

/** This machine's side of remote desktop: whether it shares its screen, and who is watching. */
export function RemoteDesktopHostSettings(props: {
  readonly bridge: DesktopBridge["remoteDesktop"];
  /** Client names by auth session id, from this environment's access snapshot. */
  readonly clientLabels: ReadonlyMap<string, string>;
}) {
  const { bridge } = props;
  const gt = useGT();
  const setting = useSearchableSetting();
  const enabled = useClientSettings((settings) => settings.remoteDesktopHostEnabled);
  const updateSettings = useUpdatePrimarySettings();
  const sessions = useAtomValue(remoteDesktopHostSessionsAtom);
  const [capabilities, setCapabilities] = useState<RemoteDesktopHostCapabilities | null>(null);
  const [requesting, setRequesting] = useState(false);

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- reads OS permissions and displays, which change in System Settings outside React
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const refresh = () => {
      void bridge.capabilities().then((next) => {
        if (active) setCapabilities(next);
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
    };
  }, [bridge, enabled]);

  const requestPermissions = async () => {
    setRequesting(true);
    const next = await bridge.requestPermissions().catch(() => null);
    setRequesting(false);
    if (next) setCapabilities(next);
  };
  const missingPermission =
    capabilities !== null &&
    (capabilities.screenRecording === false || capabilities.inputControl === false);

  return (
    <SettingsSection id="remote-desktop" title={gt`Remote desktop`}>
      <SettingsRow
        {...setting("remote-desktop-host")}
        description={gt`Clients that can already use this machine's terminal can see and control its screen. Keep the Onicode window open; while this is on, closing it on macOS only hides it.`}
        resetAction={
          enabled ? (
            <SettingResetButton
              ariaLabel={gt`Reset screen sharing to default`}
              onClick={() => updateSettings({ remoteDesktopHostEnabled: false })}
            />
          ) : null
        }
        control={
          <Switch
            checked={enabled}
            aria-label={gt`Share this screen`}
            onCheckedChange={(checked) => {
              updateSettings({ remoteDesktopHostEnabled: checked });
              if (checked) void requestPermissions();
            }}
          />
        }
      />
      {enabled ? (
        <>
          <SettingsRow
            title={gt`Permissions`}
            description={permissionLines(capabilities, gt).map((line) => (
              <span key={line} className="block">
                {line}
              </span>
            ))}
            control={
              missingPermission ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={requesting}
                  onClick={() => void requestPermissions()}
                >
                  <T>Grant access</T>
                </Button>
              ) : undefined
            }
          />
          {sessions.length === 0 ? (
            <SettingsRow title={gt`Viewers`} description={gt`No one is viewing this screen.`} />
          ) : (
            sessions.map((session) => (
              <SettingsRow
                key={session.id}
                title={props.clientLabels.get(session.viewer) ?? gt`Client`}
                description={
                  capabilities?.displays.find((display) => display.id === session.displayId)
                    ?.label ?? gt`Viewing this screen`
                }
                control={
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => remoteDesktopHost()?.disconnect(session.id)}
                  >
                    <T>Disconnect</T>
                  </Button>
                }
              />
            ))
          )}
        </>
      ) : null}
    </SettingsSection>
  );
}
