import { useAtomMount, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@onicode/contracts/baseSchemas";
import type { RemoteDesktopHostCapabilities } from "@onicode/contracts/remoteDesktop";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { remoteDesktopEnvironment, remoteDesktopHost } from "../../state/remoteDesktop";
import { primaryServerConfigAtom } from "../../state/server";

const CAPABILITIES_VISIBLE_REFRESH_MS = 15_000;
const CAPABILITIES_BACKGROUND_REFRESH_MS = 60_000;
const NOT_HOSTING_ATOM = Atom.make(null).pipe(Atom.withLabel("remote-desktop:not-hosting"));

/** Shares this machine's screen through its own environment while the setting is on. */
export function RemoteDesktopHosting() {
  const enabled = useClientSettings((settings) => settings.remoteDesktopHostEnabled);
  const environmentId = usePrimaryEnvironmentId();
  const supported = useAtomValue(primaryServerConfigAtom) !== null;
  const bridge = window.desktopBridge?.remoteDesktop;
  if (!enabled || !supported || environmentId === null || !bridge) return null;
  return <ActiveHost bridge={bridge} environmentId={environmentId} />;
}

function ActiveHost(props: {
  readonly bridge: NonNullable<Window["desktopBridge"]>["remoteDesktop"];
  readonly environmentId: EnvironmentId;
}) {
  const { bridge } = props;
  const [capabilities, setCapabilities] = useState<RemoteDesktopHostCapabilities | null>(null);
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- tells the main process this window hosts, and re-reads displays and OS permissions, which change outside React
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (!active) return;
      clearTimeout(timer);
      const delay =
        document.visibilityState === "visible" && document.hasFocus()
          ? CAPABILITIES_VISIBLE_REFRESH_MS
          : CAPABILITIES_BACKGROUND_REFRESH_MS;
      timer = setTimeout(refresh, delay);
    };
    const refresh = () => {
      schedule();
      void bridge.capabilities().then(
        (next) => {
          if (!active) return;
          // A new object for the same answer would register the host again.
          setCapabilities((current) =>
            JSON.stringify(current) === JSON.stringify(next) ? current : next,
          );
        },
        () => {},
      );
    };
    const refreshOnWake = () => {
      if (document.visibilityState === "visible") refresh();
    };
    void bridge.setHosting(true);
    refresh();
    // macOS announces neither a permission granted in System Settings nor every display change,
    // so refresh on focus/visibility changes and on a light fallback timer (`host.accept` always
    // reads fresh capabilities before answering a viewer).
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refreshOnWake);
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refreshOnWake);
      void bridge.setHosting(false);
      remoteDesktopHost()?.stop();
    };
  }, [bridge]);
  useAtomMount(
    capabilities === null
      ? NOT_HOSTING_ATOM
      : remoteDesktopEnvironment.host({
          environmentId: props.environmentId,
          input: {
            displays: capabilities.displays,
            control: capabilities.inputControl === true,
          },
        }),
  );
  return null;
}
