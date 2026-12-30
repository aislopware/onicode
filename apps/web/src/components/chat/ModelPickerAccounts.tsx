import type { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { resolveMemberHealthStatus } from "@onicode/client-runtime/state/provider-pool-ui";
import { providerHeadroom } from "@onicode/shared/providerPools";
import { useGT } from "gt-react";
import { cn } from "~/lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { usePoolMemberText } from "../settings/usePoolMemberText";
import type { AccountChoice, ModelPickerPoolItem } from "./modelPickerPools";

/** Picks which account of a provider pool runs the thread: Auto, or one pinned account. */
export function ModelPickerAccounts(props: {
  readonly pool: ModelPickerPoolItem;
  readonly value: AccountChoice;
  readonly shownInstanceId: ProviderInstanceId;
  /** The account Auto moves the thread to with its next message, when that is another one. */
  readonly nextInstanceId: ProviderInstanceId | null;
  readonly autoDisabled: boolean;
  readonly model: string | undefined;
  readonly nowMs: number;
  readonly isLockedOut: (entry: ProviderInstanceEntry) => boolean;
  readonly onValueChange: (value: AccountChoice) => void;
}) {
  const gt = useGT();
  const memberText = usePoolMemberText(props.nowMs);
  const accountName = (instanceId: ProviderInstanceId | null) =>
    props.pool.members.find((entry) => entry.instanceId === instanceId)?.displayName;
  const shownName = accountName(props.shownInstanceId);
  const nextName = accountName(props.nextInstanceId);

  /** Short state after an account's name: what is left of its plan, or why it cannot run. */
  const memberState = (entry: ProviderInstanceEntry) => {
    const member = props.pool.pool.members.find(
      (candidate) => candidate.instanceId === entry.instanceId,
    );
    const status = member && resolveMemberHealthStatus(member, props.nowMs, props.model);
    const closed = status ? memberText.status(status) : null;
    if (closed !== null) {
      return { label: closed, failed: status?.kind !== "pay_per_use" };
    }
    if (member?.tier === "paused") {
      return { label: gt({ context: "provider pool priority tier" })`Paused`, failed: false };
    }
    const { headroomPercent, stale } = providerHeadroom(entry.snapshot, props.nowMs, props.model);
    return stale || headroomPercent === null
      ? null
      : { label: gt`${{ percent: Math.round(headroomPercent) }}% left`, failed: false };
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
        aria-label={state ? `${label}, ${state.label}` : label}
        checked={props.value === value}
        disabled={disabled}
        onChange={() => props.onValueChange(value)}
      />
      <span className="shrink-0">{label}</span>
      {state ? (
        <span
          className={cn(
            "min-w-0 truncate tabular-nums",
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
        props.value !== "auto"
          ? null
          : nextName
            ? { label: gt`next message: ${{ account: nextName }}`, failed: false }
            : shownName
              ? { label: shownName, failed: false }
              : null,
      )}
      {props.pool.members.map((entry) =>
        option(entry.instanceId, entry.displayName, props.isLockedOut(entry), memberState(entry)),
      )}
    </div>
  );
}
