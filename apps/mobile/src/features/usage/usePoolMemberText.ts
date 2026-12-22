import {
  resolveMemberScopedLimits,
  type MemberHealthStatus,
  type MemberScopedLimit,
} from "@onicode/client-runtime/state/provider-pool-ui";
import { poolHealthViewFromMarks } from "@onicode/shared/providerPools";
import type { LimitAccount } from "@onicode/shared/usageLimits";
import { formatDuration } from "@onicode/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react-native";

/** Why a pool account cannot take a run and until when, in the words every pool view uses. */
export function usePoolMemberText(nowMs: number) {
  const gt = useGT();
  const m = useMessages();
  const duration = (untilMs: number) => formatDuration(untilMs - nowMs, m);

  const status = ({ kind, resetsAtMs }: MemberHealthStatus): string | null => {
    const time = resetsAtMs === null ? null : duration(resetsAtMs);
    switch (kind) {
      case "healthy":
        return null;
      case "disabled":
        return gt({ context: "provider account that is turned off" })`Disabled`;
      case "not_installed":
        return gt`Not installed`;
      case "auth_broken":
        return gt`Sign-in expired`;
      case "checking_account":
        return gt`Account not checked yet`;
      case "pay_per_use":
        return gt`Billed per use · Auto skips it`;
      case "model_unavailable":
        return gt`Does not have this model`;
      case "exhausted_weekly":
        return time ? gt`Weekly limit · resets in ${{ time }}` : gt`Weekly limit reached`;
      case "exhausted_short":
        return time ? gt`Limit reached · resets in ${{ time }}` : gt`Limit reached`;
      case "throttled":
        return time ? gt`Rate limited · opens in ${{ time }}` : gt`Rate limited`;
      case "overage":
        return time
          ? gt`Stopped before extra charges · resets in ${{ time }}`
          : gt`Stopped before extra charges`;
    }
  };

  const scopedLimit = ({ name, untilMs }: MemberScopedLimit): string =>
    untilMs === null
      ? gt`${{ model: name }} limit reached`
      : gt`${{ model: name }} limit · resets in ${{ time: duration(untilMs) }}`;

  /** What a provider's refusal closes on a Usage account; its percentages stay as measured. */
  const closedAccount = (account: LimitAccount): ReadonlyArray<string> => {
    const { driver, poolHealth = [] } = account;
    const whole = poolHealthViewFromMarks(
      poolHealth,
      // Limits on one model family carry their own scope, such as `claude:opus`.
      driver === "claudeAgent" ? "claude" : driver,
      nowMs,
    );
    if (whole?.authBroken) return [gt`Sign-in expired`];
    return [
      ...(whole?.state === "closed"
        ? [
            whole.untilMs == null
              ? gt`Limit reached`
              : gt`Limit reached · resets in ${{ time: duration(whole.untilMs) }}`,
          ]
        : []),
      ...resolveMemberScopedLimits(
        { driver, models: [], poolHealth, usageLimits: undefined },
        nowMs,
      ).map(scopedLimit),
    ];
  };

  return { status, scopedLimit, closedAccount };
}
