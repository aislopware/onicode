import { ArrowLeftIcon, ArrowRightIcon, ChartNoAxesColumnIcon, SettingsIcon } from "~/icons";
import type { ReactNode } from "react";
import { T, useGT } from "gt-react";
import { memo } from "react";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";

import { useAtomValue } from "@effect/atom-react";
import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { shortcutLabelForCommand } from "../../keybindings";
import {
  navigateHistory,
  useCanNavigateHistory,
  type HistoryDirection,
} from "../../navigationHistory";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { cn } from "../../lib/utils";
import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import { animateOniIdle, OniLockup, OniWordmarkCode } from "../OniMark";
import { APP_STAGE_LABEL } from "../../branding";
import {
  ONI_LOCKUP_GAP,
  ONI_MARK_WIDTH,
  ONI_WORDMARK_CODE,
  ONI_WORDMARKS,
} from "@onicode/shared/oniMark";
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
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { observeResize } from "~/lib/observeResize";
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
        <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 ml-[calc(var(--workspace-controls-left)+1px-env(safe-area-inset-left))] flex shrink-0 items-center md:hidden">
          <SidebarTrigger
            variant={onBackdrop ? "scenery" : "ghost"}
            aria-label={gt("Toggle main sidebar")}
          />
        </div>
        <div className="relative z-10 flex h-8 min-w-0 flex-1 flex-wrap content-start items-center gap-x-2 overflow-hidden py-0.5">
          {/* The scenery is the header's one accent; the mark and name on top of it only add clutter. */}
          {onBackdrop ? null : <SidebarBrand />}
          {pillLabel ? (
            <div className="flex h-7 items-center pl-1">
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

export function SidebarBrandWidthProbe({
  onWidthChange,
}: {
  onWidthChange: (width: number) => void;
}) {
  const observeWidth = (probe: HTMLDivElement) => {
    return observeResize(probe, ([entry]) => {
      if (entry) onWidthChange(entry.borderBoxSize[0]?.inlineSize ?? probe.offsetWidth);
    });
  };

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none invisible fixed top-0 left-0 flex w-max border-r border-transparent pr-3"
      ref={observeWidth}
    >
      <div className="ml-[var(--workspace-titlebar-content-left)] flex gap-1">
        <SidebarBrandMark />
        <div className="w-[calc(2*var(--workspace-titlebar-control-size))]" />
      </div>
    </div>
  );
}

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
  const label = direction === "back" ? gt("Go back") : gt("Go forward");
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

// The lockups are one pixel per cell, so their widths are their cell counts.
const BRAND_FULL_WIDTH =
  ONI_MARK_WIDTH +
  ONI_LOCKUP_GAP +
  ONI_WORDMARKS.oni.width +
  ONI_WORDMARK_CODE.gap +
  ONI_WORDMARK_CODE.width;

/**
 * Shows "code" only when the whole row still fits with it. Measured, not left to flex: a brand that
 * grows into spare room leaves a gap before its neighbours at every width between the two forms.
 */
function fitSidebarBrand(brand: HTMLElement | null) {
  const row = brand?.parentElement;
  // React calls a ref with null on detach when it returned no cleanup.
  if (!brand || !row) return;
  const stopIdle = animateOniIdle(brand);
  const stopFit = observeResize(row, () => {
    const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0;
    let needed = BRAND_FULL_WIDTH + Number.parseFloat(getComputedStyle(brand).marginLeft);
    for (const sibling of row.children) {
      if (sibling !== brand) needed += (sibling as HTMLElement).offsetWidth + gap;
    }
    brand.toggleAttribute("data-full", needed <= row.clientWidth);
  });
  return () => {
    stopFit();
    stopIdle?.();
  };
}

/** "onicode" when the row has room for it beside everything else, "oni" when it does not. */
function SidebarBrand() {
  const gt = useGT();
  return (
    <Link
      aria-label={gt("Onicode home")}
      className="group/brand relative z-10 ml-[var(--workspace-titlebar-content-left)] hidden h-7 shrink-0 items-center rounded-md text-foreground outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset md:flex"
      ref={fitSidebarBrand}
      to="/"
    >
      <SidebarBrandMark />
      <OniWordmarkCode
        aria-hidden
        className="hidden h-3.5 w-auto shrink-0 group-data-full/brand:block"
        style={{ marginLeft: ONI_WORDMARK_CODE.gap }}
      />
    </Link>
  );
}

function SidebarBrandMark() {
  return <OniLockup aria-hidden className="h-3.5 w-auto shrink-0" text="oni" />;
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
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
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
    <SidebarMenu className="flex-row flex-wrap items-center">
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
            icon={<SettingsIcon />}
            label={gt("Settings")}
            onClick={handleSettingsClick}
          />
          {pullRequestsSupported ? (
            <SidebarUtilityItem
              icon={<PullRequestGlyph.pullRequest />}
              label={gt("Pull requests")}
              onClick={handlePullRequestsClick}
            />
          ) : null}
          {issuesSupported ? (
            <SidebarUtilityItem
              icon={<IssueGlyph.issue />}
              label={gt("Issues", { $context: "sidebar link to the list of issues" })}
              onClick={handleIssuesClick}
            />
          ) : null}
          <SidebarUtilityItem
            icon={<ChartNoAxesColumnIcon />}
            label={gt("Usage")}
            onClick={handleUsageClick}
          />
        </>
      )}
      <SidebarHostPressureWarning />
      <SidebarThreadUndoNotice />
      <SidebarUpdatePill />
    </SidebarMenu>
  );
});

export const SidebarChromeFooter = memo(function SidebarChromeFooter() {
  return (
    <SidebarFooter>
      <SidebarProviderUpdatePill />
      <SidebarUpdateArchitectureWarning />
      <SidebarUtilityMenu />
    </SidebarFooter>
  );
});
