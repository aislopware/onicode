import type { ProviderInstanceId } from "@onicode/contracts";
import { useGT } from "gt-react";
import type { RefObject } from "react";
import { cn } from "~/lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { accountStripHeadroom, type ModelPickerRailItem } from "./modelPickerPools";

export type AccountStripValue = "auto" | ProviderInstanceId;

/**
 * Compact horizontal Linear-style radio strip shown at the top of a multi-account pool in the
 * single-popup Model Picker: `[Auto] [Main 88%] [Team 40%] [AU 96%]`.
 */
export function ModelPickerAccountStrip({
  poolItem,
  value,
  showAuto,
  autoDisabled = false,
  highlightedModelSlug,
  nowMs,
  isLockedOut,
  onValueChange,
  onReturnFocusToSearch,
  stripRef,
}: {
  readonly poolItem: Extract<ModelPickerRailItem, { readonly kind: "pool" }>;
  readonly value: AccountStripValue;
  readonly showAuto: boolean;
  readonly autoDisabled?: boolean | undefined;
  readonly highlightedModelSlug?: string | undefined;
  readonly nowMs: number;
  readonly isLockedOut?: ((entry: ProviderInstanceEntry) => boolean) | undefined;
  readonly onValueChange: (value: AccountStripValue) => void;
  readonly onReturnFocusToSearch?: (() => void) | undefined;
  readonly stripRef?: RefObject<HTMLDivElement | null> | undefined;
}) {
  const gt = useGT();
  const options: Array<{
    readonly value: AccountStripValue;
    readonly label: string;
    readonly accentColor?: string | undefined;
    readonly percent: number | null;
    readonly exhausted: boolean;
    readonly disabled: boolean;
  }> = [
    ...(showAuto
      ? [
          {
            value: "auto" as const,
            label: gt({ context: "automatic account routing inside a provider pool" })`Auto`,
            percent: null,
            exhausted: false,
            disabled: autoDisabled,
          },
        ]
      : []),
    ...poolItem.members.map((member) => {
      const headroom = accountStripHeadroom({
        entry: member,
        model: highlightedModelSlug,
        nowMs,
      });
      return {
        value: member.instanceId,
        label: member.displayName,
        accentColor: member.accentColor,
        percent: headroom.percent,
        exhausted: headroom.exhausted,
        disabled: isLockedOut?.(member) === true,
      };
    }),
  ];

  const focusableValue = options.some((option) => option.value === value && !option.disabled)
    ? value
    : options.find((option) => !option.disabled)?.value;

  return (
    <div
      ref={stripRef}
      role="radiogroup"
      aria-label={gt`Account for ${{ pool: poolItem.label }}`}
      data-account-strip="true"
      className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border bg-secondary/50 px-1.5 py-1 [scrollbar-width:none] dark:bg-white/3"
      onKeyDown={(event) => {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          event.stopPropagation();
          onReturnFocusToSearch?.();
          return;
        }
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        const buttons = Array.from(
          event.currentTarget.querySelectorAll<HTMLButtonElement>(
            'button[role="radio"]:not(:disabled)',
          ),
        );
        const currentIndex = buttons.findIndex((button) => button === document.activeElement);
        if (currentIndex < 0 || buttons.length === 0) return;
        const delta = event.key === "ArrowRight" ? 1 : -1;
        const nextButton = buttons[(currentIndex + delta + buttons.length) % buttons.length];
        if (!nextButton) return;
        event.preventDefault();
        event.stopPropagation();
        nextButton.focus();
        nextButton.click();
      }}
    >
      {options.map((option) => {
        const checked = value === option.value;
        const isAuto = option.value === "auto";
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={checked}
            disabled={option.disabled}
            tabIndex={option.value === focusableValue ? 0 : -1}
            data-account-strip-option={option.value}
            onClick={() => {
              if (!option.disabled) onValueChange(option.value);
            }}
            className={cn(
              "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-(--control-radius) px-2 text-xs font-medium whitespace-nowrap outline-none transition-colors duration-100 focus-visible:outline-ring-inset disabled:cursor-not-allowed disabled:opacity-40",
              checked
                ? "bg-card text-foreground shadow-raised dark:bg-white/8"
                : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
            )}
          >
            {option.accentColor ? (
              <span
                aria-hidden
                className="size-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: option.accentColor }}
              />
            ) : null}
            <span className="max-w-20 truncate">{option.label}</span>
            {isAuto ? null : option.percent !== null ? (
              <span
                className={cn(
                  "text-2xs tabular-nums",
                  option.exhausted
                    ? "text-warning-foreground"
                    : checked
                      ? "text-muted-foreground"
                      : "text-muted-foreground/80",
                )}
              >
                {option.percent}%
              </span>
            ) : (
              <span aria-hidden className="text-2xs text-muted-foreground/70">
                -
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
