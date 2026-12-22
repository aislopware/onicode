import {
  formatCompactCountdown,
  type MemberHealthStatus,
  type MemberScopedLimit,
} from "@onicode/client-runtime/state/provider-pool-ui";
import { useGT, useMessages } from "gt-react";
import * as DateTime from "effect/DateTime";
import { usePrimarySettings } from "../../hooks/useSettings";
import { formatUpcomingTimestamp } from "../../timestampFormat";

const DAY_MS = 24 * 60 * 60_000;

/** Why a pool account cannot take a run and until when, in the words every pool view uses. */
export function usePoolMemberText(nowMs: number) {
  const gt = useGT();
  const resolve = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const untilText = (untilMs: number) =>
    untilMs - nowMs > DAY_MS
      ? formatUpcomingTimestamp(
          DateTime.formatIso(DateTime.makeUnsafe(untilMs)),
          timestampFormat,
          nowMs,
          undefined,
          resolve,
        )
      : gt`in ${{ time: formatCompactCountdown(untilMs - nowMs) }}`;

  return {
    status: ({ kind, resetsAtMs }: MemberHealthStatus): string | null => {
      const time = resetsAtMs === null ? null : untilText(resetsAtMs);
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
          return time ? gt`Weekly limit · resets ${{ time }}` : gt`Weekly limit reached`;
        case "exhausted_short":
          return time ? gt`Limit reached · resets ${{ time }}` : gt`Limit reached`;
        case "throttled":
          return time ? gt`Rate limited · opens ${{ time }}` : gt`Rate limited`;
        case "overage":
          return time
            ? gt`Stopped before extra charges · resets ${{ time }}`
            : gt`Stopped before extra charges`;
      }
    },
    scopedLimit: ({ name, untilMs }: MemberScopedLimit): string =>
      untilMs === null
        ? gt`${{ model: name }} limit reached`
        : gt`${{ model: name }} limit · resets ${{ time: untilText(untilMs) }}`,
  };
}
