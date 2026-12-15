import { ArrowLeftIcon, ArrowRightIcon, ChartNoAxesColumnIcon, SettingsIcon } from "~/icons";
import type { ReactNode } from "react";
import { T, useGT } from "gt-react";
import { memo } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";

import { useAtomValue } from "@effect/atom-react";
import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { shortcutLabelForCommand } from "../../keybindings";
import {
  navigateHistory,
  useCanNavigateHistory,
  type HistoryDirection,
} from "../../navigationHistory";
import { hasMcpFailuresAtom } from "../../state/presentation";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { cn } from "../../lib/utils";
import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import { APP_STAGE_LABEL } from "../../branding";
import { showsSidebarStageBackdrop, SidebarStageBackdrop } from "../SidebarStageBackdrop";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebarMobile,
} from "../ui/sidebar";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { readIssueListPreferences } from "../issue/issueListPreferences";
import { IssueGlyph } from "../issue/issuePresentation";
import { isSidebarUtilityPage, useNavigateToMainApp } from "./mainAppLocation";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";
import { SidebarSyncAttentionBadge } from "./SidebarSyncAttentionBadge";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export const SidebarChromeHeader = memo(function SidebarChromeHeader() {
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const gt = useGT();
  const onBackdrop = showsSidebarStageBackdrop(environmentIdentificationMode);
  const pillLabel = environmentIdentificationMode === "pill" ? APP_STAGE_LABEL : null;

  return (
    <div className="relative shrink-0">
      {onBackdrop ? <SidebarStageBackdrop /> : null}
      <div className="drag-region relative flex h-[var(--workspace-topbar-height)] flex-row items-center gap-2 pr-2">
        <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 ml-[calc(var(--workspace-controls-left)-env(safe-area-inset-left))] flex shrink-0 items-center md:hidden">
          <SidebarTrigger
            variant={onBackdrop ? "scenery" : "ghost"}
            aria-label={gt`Toggle main sidebar`}
          />
        </div>
        <div className="relative z-10 flex h-8 min-w-0 flex-1 flex-wrap content-start items-center gap-x-2 overflow-hidden py-0.5">
          {pillLabel ? (
            <div className="ml-1 flex h-7 items-center md:ml-[var(--workspace-titlebar-content-left)]">
              <Badge data-environment-identification="pill" size="sm" variant="secondary">
                {pillLabel}
              </Badge>
            </div>
          ) : null}
          <div
            className={cn("ml-auto hidden shrink-0 items-center md:flex", onBackdrop && "gap-1")}
          >
            <HistoryNavigationButton direction="back" onBackdrop={onBackdrop} />
            <HistoryNavigationButton direction="forward" onBackdrop={onBackdrop} />
          </div>
        </div>
      </div>
      {/* The scenery's ridges sit under the controls, so the header grows to give them room. */}
      {onBackdrop ? <div className="drag-region h-6" /> : null}
    </div>
  );
});

function HistoryNavigationButton({
  direction,
  onBackdrop,
}: {
  direction: HistoryDirection;
  onBackdrop: boolean;
}) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const enabled = useCanNavigateHistory(direction);
  const gt = useGT();
  const label = direction === "back" ? gt`Go back` : gt`Go forward`;
  const shortcutLabel = shortcutLabelForCommand(
    keybindings,
    direction === "back" ? "navigation.back" : "navigation.forward",
  );
  const Icon = direction === "back" ? ArrowLeftIcon : ArrowRightIcon;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          aria-label={label}
          className="[-webkit-app-region:no-drag]"
          disabled={!enabled}
          onClick={() => navigateHistory(direction)}
          size="icon-sm"
          variant={onBackdrop ? "scenery" : "ghost"}
        />
      }
      label={label}
      shortcut={shortcutLabel}
      side="bottom"
    >
      <Icon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

function SidebarUtilityItem({
  icon,
  label,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <SidebarMenuItem className="shrink-0">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton aria-label={label} onClick={onClick} size="icon">
            {icon}
          </SidebarMenuButton>
        }
        label={label}
      />
    </SidebarMenuItem>
  );
}

const SidebarUtilityMenu = memo(function SidebarUtilityMenu() {
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const isOnUtilityPage = useLocation({
    select: (location) => isSidebarUtilityPage(location.pathname),
  });
  const hasMcpFailures = useAtomValue(hasMcpFailuresAtom);
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
  const [hiddenEntries] = useHiddenNavigationEntries();
  const closeMobileSidebar = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
  };
  const handlePullRequestsClick = () => {
    closeMobileSidebar();
    void navigate({
      to: "/pull-requests",
      search: readPullRequestListPreferences(),
    });
  };
  const handleIssuesClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/issues", search: readIssueListPreferences() });
  };
  const handleSettingsClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/settings" });
  };

  const handleUsageClick = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
    void navigate({ to: "/usage" });
  };

  const handleBackClick = () => {
    closeMobileSidebar();
    void navigateToMainApp();
  };

  return (
    // Keep room for undo and updates at the minimum sidebar width.
    <SidebarMenu className="flex-row flex-wrap items-center @max-[14.5rem]:has-[[data-host-pressure]]:[&_[data-size=icon]]:max-w-6">
      {isOnUtilityPage ? (
        <SidebarMenuItem className="min-w-0 flex-1">
          <SidebarMenuButton onClick={handleBackClick}>
            <ArrowLeftIcon />
            <span>
              <T>Back</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ) : (
        <>
          <SidebarUtilityItem
            icon={
              <>
                <SettingsIcon />
                {hasMcpFailures ? (
                  <span
                    aria-hidden
                    className="absolute right-1 top-1 size-2 rounded-full bg-warning ring-2 ring-sidebar"
                  />
                ) : null}
              </>
            }
            label={gt`Settings`}
            onClick={handleSettingsClick}
          />
          {pullRequestsSupported && !hiddenEntries.includes("pullRequests") ? (
            <SidebarUtilityItem
              icon={<PullRequestGlyph.pullRequest />}
              label={gt`Pull requests`}
              onClick={handlePullRequestsClick}
            />
          ) : null}
          {issuesSupported && !hiddenEntries.includes("issues") ? (
            <SidebarUtilityItem
              icon={<IssueGlyph.issue />}
              label={gt({ context: "sidebar link to the list of issues" })`Issues`}
              onClick={handleIssuesClick}
            />
          ) : null}
          {!hiddenEntries.includes("usage") ? (
            <SidebarUtilityItem
              icon={<ChartNoAxesColumnIcon />}
              label={gt`Usage`}
              onClick={handleUsageClick}
            />
          ) : null}
        </>
      )}
      <SidebarSyncAttentionBadge />
      <SidebarHostPressureWarning />
      <SidebarThreadUndoNotice />
      <SidebarUpdatePill />
    </SidebarMenu>
  );
});

export const SidebarChromeFooter = memo(function SidebarChromeFooter() {
  return (
    <SidebarFooter className="@container">
      {/* Half the footer's gap: the icon buttons below already have space above their icons. */}
      <div className="-mb-1 flex flex-col gap-2 empty:hidden">
        <SidebarProviderUpdatePill />
        <SidebarUpdateArchitectureWarning />
      </div>
      <div className="drag-region">
        <SidebarUtilityMenu />
      </div>
    </SidebarFooter>
  );
});
