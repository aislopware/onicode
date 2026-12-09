import { T, useGT, Var } from "gt-react";
import { ShieldCheckIcon, TriangleAlertIcon } from "~/icons";
import { memo } from "react";

import { cn } from "../../lib/utils";
import { useProfileSyncAttentionSummary } from "../../state/profileSync";
import { openNeedsAttentionSheet } from "../profileSync/needsAttentionStore";
import { ThreadHoverCard, ThreadHoverCardTrigger } from "../ThreadHoverCard";
import { SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";

/**
 * Compact footer icon badge surfacing pending Profile Sync approvals and machine-local attention
 * items without adding hooks or memo dependencies to `Sidebar.tsx`.
 */
export const SidebarSyncAttentionBadge = memo(function SidebarSyncAttentionBadge() {
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const summary = useProfileSyncAttentionSummary();

  if (summary.totalCount === 0 && !summary.hasCritical) {
    return null;
  }

  const primaryBucket = summary.buckets[0];
  const label =
    summary.buckets.length === 1 && primaryBucket !== undefined
      ? gt`Needs attention on ${{ machine: primaryBucket.label }} (${{ count: summary.totalCount }})`
      : gt`Sync needs attention (${{ count: summary.totalCount }})`;

  const card = (
    <ThreadHoverCard
      title={
        summary.buckets.length === 1 && primaryBucket !== undefined
          ? gt`Needs attention on ${{ machine: primaryBucket.label }}`
          : gt`Sync needs attention`
      }
      footer={
        <p className="text-2xs text-muted-foreground">
          <T>Click to review approvals and local actions</T>
        </p>
      }
    >
      {summary.buckets.slice(0, 3).map((bucket) => (
        <div key={bucket.environmentId} className="flex items-center justify-between gap-2">
          <span className="truncate font-medium text-foreground">{bucket.label}</span>
          <span className="shrink-0 tabular-nums text-muted-foreground">
            <T>
              <Var>{bucket.totalCount}</Var> pending
            </T>
          </span>
        </div>
      ))}
    </ThreadHoverCard>
  );

  const Icon = summary.hasCritical ? TriangleAlertIcon : ShieldCheckIcon;

  return (
    <SidebarMenuItem className="shrink-0">
      <ThreadHoverCardTrigger
        side="top"
        align="start"
        card={card}
        render={
          <SidebarMenuButton
            aria-label={label}
            size="icon"
            data-sync-attention-count={summary.totalCount}
            onClick={() => {
              if (isMobile) setOpenMobile(false);
              openNeedsAttentionSheet(
                summary.buckets.length === 1 ? (primaryBucket?.environmentId ?? null) : null,
              );
            }}
          >
            <span
              className={cn(
                "relative flex size-6 items-center justify-center rounded-md",
                summary.hasCritical
                  ? "bg-warning/12 text-warning-foreground"
                  : "bg-info/12 text-info-foreground",
              )}
            >
              <Icon className="size-3.5" />
              {summary.totalCount > 0 ? (
                <span className="absolute -end-1 -top-1 flex min-w-3.5 items-center justify-center rounded-full bg-primary px-0.5 text-3xs leading-3.5 font-medium text-primary-foreground tabular-nums">
                  {summary.totalCount > 9 ? "9+" : summary.totalCount}
                </span>
              ) : null}
            </span>
          </SidebarMenuButton>
        }
      />
    </SidebarMenuItem>
  );
});
