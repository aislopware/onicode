import { useAtomValue } from "@effect/atom-react";
import { connectionStatusText } from "@onicode/client-runtime/connection";
import type {
  RemoteDesktopViewer,
  RemoteDesktopViewerStats,
} from "@onicode/client-runtime/remote-desktop/viewer";
import type { EnvironmentId } from "@onicode/contracts/baseSchemas";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { KeyboardIcon, MaximizeIcon, MonitorIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useEnvironment } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { remoteDesktopEnvironment } from "~/state/remoteDesktop";
import { useEnvironmentSessionState } from "~/state/session";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Menu, MenuItem, MenuPopup, MenuShortcut, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { formatRemoteDesktopStats, resolveRemoteDesktopPageState } from "./remoteDesktopPage.logic";
import { RemoteDesktopView } from "./RemoteDesktopView";

// Shortcuts the local OS acts on before this page sees them.
const CHORDS = [
  { label: msg("App switcher"), keys: "⌘ Tab", codes: ["MetaLeft", "Tab"] },
  { label: msg("Spotlight"), keys: "⌘ Space", codes: ["MetaLeft", "Space"] },
  { label: msg("Mission Control"), keys: "⌃ ↑", codes: ["ControlLeft", "ArrowUp"] },
  { label: msg("Lock screen"), keys: "⌃ ⌘ Q", codes: ["ControlLeft", "MetaLeft", "KeyQ"] },
] as const;

export function RemoteDesktopPage({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const environment = useEnvironment(environmentId);
  const session = useEnvironmentSessionState(environmentId);
  const permitted = useAtomValue(remoteDesktopEnvironment.connect.permissionAtom(environmentId));
  const canConnect = session.data === null && !session.hasError ? null : permitted;
  const subscribe =
    canConnect === true &&
    environment?.connection.phase === "connected" &&
    environment.serverConfig !== null;
  const query = useEnvironmentQuery(
    subscribe ? remoteDesktopEnvironment.state({ environmentId, input: {} }) : null,
    m,
  );
  const page = resolveRemoteDesktopPageState({
    environment,
    canConnect,
    state: query.data,
    error: query.error,
  });

  const [selectedDisplayId, setSelectedDisplayId] = useState<string | null>(null);
  const [stats, setStats] = useState<RemoteDesktopViewerStats | null>(null);
  const viewerRef = useRef<RemoteDesktopViewer | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const enterFullScreen = () => {
    void frameRef.current?.requestFullscreen().then(() => {
      // Escape then reaches the remote machine; holding it leaves full screen.
      const keyboard = (navigator as { keyboard?: { lock?: (keys: string[]) => Promise<void> } })
        .keyboard;
      void keyboard?.lock?.(["Escape"]).catch(() => undefined);
    });
  };

  const host = page.kind === "host" ? page.host : null;
  const displays = host?.displays ?? [];
  const display =
    displays.find((candidate) => candidate.id === selectedDisplayId) ??
    displays.find((candidate) => candidate.primary) ??
    displays[0] ??
    null;
  const label = environment?.label ?? gt`Remote desktop`;

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader className="border-b border-border">
          <WorkspaceBreadcrumb ariaLabel={gt`Remote desktop breadcrumb`} className="min-w-0 flex-1">
            <WorkspaceBreadcrumbItem>
              <h1>
                <T>Remote desktop</T>
              </h1>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator />
            <WorkspaceBreadcrumbItem current className="min-w-10 shrink">
              <WorkspaceBreadcrumbText>{label}</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          {host && display ? (
            <div className="flex shrink-0 items-center gap-1">
              {stats ? (
                <span className="hidden truncate text-xs text-muted-foreground tabular-nums md:block">
                  {formatRemoteDesktopStats(stats)}
                </span>
              ) : null}
              {displays.length > 1 ? (
                <Select
                  value={display.id}
                  onValueChange={(value) => {
                    if (value) setSelectedDisplayId(value);
                  }}
                >
                  <SelectTrigger
                    aria-label={gt`Display`}
                    size="compact"
                    variant="ghost"
                    className="w-auto min-w-0"
                  >
                    <SelectValue>{display.label}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    {displays.map((candidate) => (
                      <SelectItem key={candidate.id} value={candidate.id}>
                        {candidate.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : null}
              <Menu>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <MenuTrigger
                        disabled={!host.control}
                        render={
                          <Button size="icon-sm" variant="ghost" aria-label={gt`Send keys`} />
                        }
                      />
                    }
                  >
                    <KeyboardIcon />
                  </TooltipTrigger>
                  <TooltipPopup side="bottom">
                    <T>Send keys</T>
                  </TooltipPopup>
                </Tooltip>
                <MenuPopup align="end">
                  {CHORDS.map((chord) => (
                    <MenuItem
                      key={chord.label}
                      onClick={() => viewerRef.current?.chord(chord.codes)}
                    >
                      {m(chord.label)}
                      <MenuShortcut>{chord.keys}</MenuShortcut>
                    </MenuItem>
                  ))}
                </MenuPopup>
              </Menu>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={gt`Full screen`}
                      onClick={enterFullScreen}
                    />
                  }
                >
                  <MaximizeIcon />
                </TooltipTrigger>
                <TooltipPopup side="bottom">
                  <T>Full screen (hold Esc to leave)</T>
                </TooltipPopup>
              </Tooltip>
            </div>
          ) : null}
        </WorkspacePageHeader>
        {host && display ? (
          <>
            {host.control ? null : (
              <p className="shrink-0 border-b border-border px-4 py-1.5 text-xs text-muted-foreground">
                <T>
                  View only. Input is off because that machine has not given Onicode Accessibility
                  access, or its operating system is not supported for control yet.
                </T>
              </p>
            )}
            <div ref={frameRef} className="min-h-0 flex-1">
              <RemoteDesktopView
                environmentId={environmentId}
                displayId={display.id}
                control={host.control}
                onStats={setStats}
                onViewer={(viewer) => {
                  viewerRef.current = viewer;
                }}
              />
            </div>
          </>
        ) : page.kind === "loading" ? (
          <div className="flex flex-1 items-center justify-center text-muted-foreground">
            <Spinner size="md" />
          </div>
        ) : (
          <Empty className="flex-1">
            <EmptyMedia variant="icon">
              <MonitorIcon />
            </EmptyMedia>
            <EmptyHeader>
              {page.kind === "unknown-environment" ? (
                <>
                  <EmptyTitle>
                    <T>Environment not found</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>This device has no saved environment by that ID.</T>
                  </EmptyDescription>
                </>
              ) : page.kind === "disconnected" ? (
                <>
                  <EmptyTitle>
                    <T>
                      <Var>{label}</Var> is not connected
                    </T>
                  </EmptyTitle>
                  <EmptyDescription>
                    {environment ? connectionStatusText(environment.connection, m) : null}
                  </EmptyDescription>
                </>
              ) : page.kind === "forbidden" ? (
                <>
                  <EmptyTitle>
                    <T>No access to this screen</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>
                      Seeing and controlling the screen needs the same access as that machine's
                      terminal. Its owner can grant it in Settings, under Sharing &amp; access.
                    </T>
                  </EmptyDescription>
                </>
              ) : page.kind === "error" ? (
                <>
                  <EmptyTitle>
                    <T>Could not load remote desktop</T>
                  </EmptyTitle>
                  <EmptyDescription>{page.message}</EmptyDescription>
                </>
              ) : page.kind === "no-host" ? (
                <>
                  <EmptyTitle>
                    <T>Nothing is sharing this screen</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>Open Onicode on that machine and turn on Remote desktop in Settings.</T>
                  </EmptyDescription>
                </>
              ) : (
                <>
                  <EmptyTitle>
                    <T>No display to share</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>That machine reports no connected display.</T>
                  </EmptyDescription>
                </>
              )}
            </EmptyHeader>
          </Empty>
        )}
      </div>
    </SidebarInset>
  );
}
