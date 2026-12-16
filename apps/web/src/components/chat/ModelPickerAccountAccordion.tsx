import type { ProviderInstanceId } from "@onicode/contracts";
import { poolMeterScopeForModel } from "@onicode/shared/providerPools";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { CheckIcon, ChevronDownIcon, PauseIcon, Settings2Icon, ShieldIcon, ZapIcon } from "~/icons";
import { cn } from "~/lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { accountStripHeadroom, type ModelPickerRailItem } from "./modelPickerPools";

export type AccountChoiceValue = "auto" | ProviderInstanceId;

/**
 * Quiet 28px collapsible `Account` accordion inside the single-popup Model Picker.
 * Keeps accounts out of sight in Auto mode while offering 1-click pinning and pool configuration
 * inline without opening a nested submenu or flyout.
 */
export function ModelPickerAccountAccordion(props: {
  readonly poolItem: Extract<ModelPickerRailItem, { readonly kind: "pool" }>;
  readonly value: AccountChoiceValue;
  readonly resolvedAutoInstanceId: ProviderInstanceId;
  readonly showAuto: boolean;
  readonly autoDisabled?: boolean | undefined;
  readonly highlightedModelSlug?: string | undefined;
  readonly nowMs: number;
  readonly isLockedOut?: ((entry: ProviderInstanceEntry) => boolean) | undefined;
  readonly onValueChange: (value: AccountChoiceValue) => void;
  readonly onConfigurePool?: (() => void) | undefined;
  readonly className?: string | undefined;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);

  const memberMetaById = new Map(
    props.poolItem.pool.members.map((member) => [member.instanceId, member]),
  );
  const resolvedEntry =
    props.poolItem.members.find((entry) => entry.instanceId === props.resolvedAutoInstanceId) ??
    props.poolItem.representative;
  const pinnedEntry =
    props.value !== "auto"
      ? props.poolItem.members.find((entry) => entry.instanceId === props.value)
      : undefined;

  const summaryLabel =
    props.value === "auto"
      ? gt`Auto · ${{ account: resolvedEntry.displayName }}`
      : (pinnedEntry?.displayName ?? resolvedEntry.displayName);

  const selectValue = (next: AccountChoiceValue) => {
    props.onValueChange(next);
    setExpanded(false);
  };

  return (
    <div
      data-model-picker-account-accordion="true"
      className={cn("shrink-0 border-t border-border", props.className)}
    >
      <button
        type="button"
        aria-expanded={expanded}
        data-model-picker-account-toggle="true"
        onClick={() => setExpanded((current) => !current)}
        className="flex h-7 w-full items-center justify-between gap-2 px-3 text-xs transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="shrink-0 text-muted-foreground">
          <T context="account routing row label inside model picker">Account</T>
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-foreground">
          {props.value !== "auto" && pinnedEntry?.accentColor ? (
            <span
              aria-hidden
              className="size-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: pinnedEntry.accentColor }}
            />
          ) : null}
          <span className="truncate font-normal">{summaryLabel}</span>
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0 text-muted-foreground transition-transform duration-150",
              expanded && "rotate-180",
            )}
          />
        </span>
      </button>

      {expanded ? (
        <div
          role="radiogroup"
          aria-label={gt`Account for ${{ pool: props.poolItem.label }}`}
          data-model-picker-account-panel="true"
          className="max-h-48 overflow-y-auto border-t border-border/60 bg-secondary/25 p-1"
        >
          {props.showAuto ? (
            <button
              type="button"
              role="radio"
              aria-checked={props.value === "auto"}
              disabled={props.autoDisabled}
              data-model-picker-account-option="auto"
              onClick={() => selectValue("auto")}
              className={cn(
                "flex h-7 w-full items-center justify-between gap-2 rounded-md px-2 text-xs transition-colors",
                props.value === "auto"
                  ? "bg-accent text-foreground font-medium"
                  : "text-foreground hover:bg-accent/60",
                props.autoDisabled && "cursor-not-allowed opacity-45",
              )}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <CheckIcon
                  aria-hidden
                  className={cn(
                    "size-3 shrink-0",
                    props.value === "auto" ? "opacity-100" : "opacity-0",
                  )}
                />
                <span className="truncate">
                  <T context="automatic account routing inside a provider pool">Auto</T>
                </span>
              </span>
              <span className="max-w-28 truncate text-2xs font-normal text-muted-foreground">
                {resolvedEntry.displayName}
              </span>
            </button>
          ) : null}

          {props.poolItem.members.map((entry) => {
            const checked = props.value === entry.instanceId;
            const lockedOut = props.isLockedOut?.(entry) === true;
            const meta = memberMetaById.get(entry.instanceId);
            const tier = meta?.tier ?? "balanced";
            const headroom = accountStripHeadroom({
              entry,
              model: props.highlightedModelSlug,
              nowMs: props.nowMs,
            });
            const expectedScope = poolMeterScopeForModel(
              entry.snapshot.driver,
              entry.snapshot,
              props.highlightedModelSlug,
            );
            const marks = entry.snapshot.poolHealth ?? [];
            const authBroken =
              marks.some((mark) => mark.kind === "auth_broken" && mark.state === "closed") ||
              entry.snapshot.auth.status === "unauthenticated";
            const checkingReset = marks.some(
              (mark) =>
                mark.state === "unproven" &&
                (mark.scope === "*" || expectedScope === null || mark.scope === expectedScope),
            );

            return (
              <button
                key={entry.instanceId}
                type="button"
                role="radio"
                aria-checked={checked}
                disabled={lockedOut}
                data-model-picker-account-option={entry.instanceId}
                onClick={() => selectValue(entry.instanceId)}
                className={cn(
                  "flex h-7 w-full items-center justify-between gap-2 rounded-md px-2 text-xs transition-colors",
                  checked
                    ? "bg-accent text-foreground font-medium"
                    : "text-foreground hover:bg-accent/60",
                  tier === "paused" && !checked && "opacity-65",
                  lockedOut && "cursor-not-allowed opacity-40",
                )}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <CheckIcon
                    aria-hidden
                    className={cn("size-3 shrink-0", checked ? "opacity-100" : "opacity-0")}
                  />
                  {entry.accentColor ? (
                    <span
                      aria-hidden
                      className="size-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: entry.accentColor }}
                    />
                  ) : null}
                  <span className="truncate">{entry.displayName}</span>
                  {tier === "burn_first" ? (
                    <ZapIcon className="size-3 shrink-0 text-warning" aria-hidden />
                  ) : tier === "reserve" ? (
                    <ShieldIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                  ) : tier === "paused" ? (
                    <PauseIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                  ) : null}
                </span>

                <span
                  className={cn(
                    "shrink-0 text-2xs tabular-nums",
                    authBroken || headroom.exhausted
                      ? "text-destructive"
                      : checkingReset
                        ? "text-warning"
                        : "text-muted-foreground",
                  )}
                >
                  {authBroken
                    ? gt`Sign in`
                    : checkingReset
                      ? gt`Checking…`
                      : headroom.exhausted
                        ? gt`0%`
                        : headroom.percent !== null
                          ? `${headroom.percent}%`
                          : null}
                </span>
              </button>
            );
          })}

          {props.onConfigurePool ? (
            <div className="mt-1 border-t border-border/60 pt-1">
              <button
                type="button"
                data-model-picker-configure-pool="true"
                onClick={() => {
                  setExpanded(false);
                  props.onConfigurePool?.();
                }}
                className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
              >
                <Settings2Icon className="size-3.5 shrink-0" aria-hidden />
                <span>
                  <T>Configure pool…</T>
                </span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
