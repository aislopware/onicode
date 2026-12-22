import type { ProviderInstanceId } from "@onicode/contracts";
import {
  derivePoolHealthViewFromProvider,
  poolMeterScopeForModel,
} from "@onicode/shared/providerPools";
import { useGT } from "gt-react";
import { cn } from "~/lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { accountStripHeadroom, type ModelPickerPoolItem } from "./modelPickerPools";

export type AccountChoice = "auto" | ProviderInstanceId;

/** Picks which account of a provider pool runs the thread: Auto, or one pinned account. */
export function ModelPickerAccounts(props: {
  readonly pool: ModelPickerPoolItem;
  readonly value: AccountChoice;
  readonly shownInstanceId: ProviderInstanceId;
  readonly autoDisabled: boolean;
  readonly model: string | undefined;
  readonly nowMs: number;
  readonly isLockedOut: (entry: ProviderInstanceEntry) => boolean;
  readonly onValueChange: (value: AccountChoice) => void;
}) {
  const gt = useGT();
  const shownName = props.pool.members.find(
    (entry) => entry.instanceId === props.shownInstanceId,
  )?.displayName;

  /** Short state after an account's name: what is left of its plan, or why it cannot run. */
  const memberState = (entry: ProviderInstanceEntry) => {
    const { snapshot } = entry;
    const health = derivePoolHealthViewFromProvider(
      snapshot,
      poolMeterScopeForModel(snapshot.driver, snapshot, props.model),
      props.nowMs,
    );
    if (health?.authBroken === true || snapshot.auth.status === "unauthenticated") {
      return { label: gt`Sign in`, failed: true };
    }
    if (health?.state === "unproven") return { label: gt`Checking...`, failed: false };
    const headroom = accountStripHeadroom({ entry, model: props.model, nowMs: props.nowMs });
    if (headroom.exhausted) return { label: "0%", failed: true };
    return headroom.percent === null ? null : { label: `${headroom.percent}%`, failed: false };
  };

  const option = (
    value: AccountChoice,
    label: string,
    disabled: boolean,
    state: { readonly label: string; readonly failed: boolean } | null,
  ) => (
    <label
      key={value}
      className={cn(
        "flex h-6 max-w-full cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs has-focus-visible:ring-2 has-focus-visible:ring-inset has-focus-visible:ring-ring",
        props.value === value ? "bg-accent text-foreground" : "text-muted-foreground",
        disabled ? "cursor-not-allowed opacity-50" : "hover:text-foreground",
      )}
    >
      <input
        type="radio"
        name={`model-picker-account:${props.pool.poolId}`}
        className="sr-only"
        checked={props.value === value}
        disabled={disabled}
        onChange={() => props.onValueChange(value)}
      />
      <span className="truncate">{label}</span>
      {state ? (
        <span
          className={cn(
            "shrink-0 tabular-nums",
            state.failed ? "text-destructive-foreground" : "text-muted-foreground",
          )}
        >
          {state.label}
        </span>
      ) : null}
    </label>
  );

  return (
    <div
      role="radiogroup"
      aria-label={gt`Account for ${{ pool: props.pool.label }}`}
      data-model-picker-accounts="true"
      className="flex max-h-20 shrink-0 flex-wrap gap-0.5 overflow-y-auto border-t border-border/70 p-1.5"
    >
      {option(
        "auto",
        gt({ context: "automatic account routing inside a provider pool" })`Auto`,
        props.autoDisabled,
        props.value === "auto" && shownName ? { label: shownName, failed: false } : null,
      )}
      {props.pool.members.map((entry) =>
        option(entry.instanceId, entry.displayName, props.isLockedOut(entry), memberState(entry)),
      )}
    </div>
  );
}
