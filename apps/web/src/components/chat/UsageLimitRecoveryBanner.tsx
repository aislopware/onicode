import { mSource, useMessages, T, msg, useGT } from "gt-react";
import { thrownErrorMessage } from "@onicode/client-runtime/errors";
import type { MessageResolver } from "~/i18n/messages";
import {
  type OrchestrationV2LimitRecovery,
  type OrchestrationV2LimitRecoveryUpdate,
  type RunId,
} from "@onicode/contracts";
import { type TimestampFormat } from "@onicode/contracts/settings";
import { deadlineStore } from "@onicode/client-runtime/clock";
import { isIndefiniteSnooze } from "@onicode/client-runtime/state/thread-settled";
import {
  limitRecoveryOwnsSnooze,
  limitRecoveryResumeTiming,
} from "@onicode/client-runtime/state/thread-execution";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@onicode/shared/usageLimits";
import { GaugeIcon, ZapIcon } from "~/icons";
import { useState } from "react";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { OpenAI } from "../Icons";
import { ChatGptUsageButton } from "../settings/ChatGptUsageButton";
import { Button, InlineButton } from "../ui/button";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { copyAdminRequest } from "./ThreadErrorBanner";

export interface LimitRecoverySwitchSuggestion {
  readonly targetName: string;
  readonly headroomPercent: number | null;
  readonly startsFreshSession: boolean;
  readonly onContinueOnAccount: () => Promise<void>;
}

type RecoveryProps = {
  runId: RunId;
  errorCode: string | null;
  resetAt: string | null;
  /** Optional earliest reset timestamp across the Auto pool for display only; recovery identity stays `resetAt`. */
  displayResetAt?: string | null;
  stoppedAt: string;
  settled: boolean;
  requestPending: boolean;
  snoozedUntil: string | null;
  recovery: OrchestrationV2LimitRecovery | null;
  timestampFormat: TimestampFormat;
  resetPassed?: boolean;
  shownResetPassed?: boolean;
  displayPassed?: boolean;
  switchSuggestion?: LimitRecoverySwitchSuggestion | null;
  onChange: (recovery: OrchestrationV2LimitRecoveryUpdate) => Promise<void>;
};

function parseEpochMs(isoDate: string | null): number | null {
  if (isoDate === null) return null;
  const parsed = Date.parse(isoDate);
  return Number.isFinite(parsed) ? parsed : null;
}

function limitRecoveryScheduleState(
  props: Pick<
    RecoveryProps,
    "runId" | "resetAt" | "stoppedAt" | "settled" | "requestPending" | "recovery" | "snoozedUntil"
  >,
) {
  // The server refuses recovery changes while a request is pending.
  const canSchedule =
    !props.settled &&
    !props.requestPending &&
    props.resetAt !== null &&
    Date.parse(props.resetAt) > Date.parse(props.stoppedAt);
  const resumes =
    canSchedule &&
    props.recovery?.runId === props.runId &&
    props.recovery.resetAt === props.resetAt &&
    props.recovery.autoResume;
  const displayAt =
    resumes &&
    props.resetAt &&
    props.snoozedUntil &&
    Date.parse(props.snoozedUntil) > Date.parse(props.resetAt)
      ? props.snoozedUntil
      : props.resetAt;
  return { canSchedule, resumes, displayAt };
}

export function burnFirstSnapBackBannerItem(
  input: {
    readonly id: string;
    readonly targetName: string;
    readonly currentName: string;
    readonly headroomPercent: number | null;
    readonly onSwitch: () => void;
    readonly onDismiss: () => void;
  },
  resolve: MessageResolver,
): ComposerBannerStackItem {
  const title =
    input.headroomPercent !== null
      ? resolve(
          msg`${{ account: input.targetName }} recovered (${{ percent: Math.round(input.headroomPercent) }}%)`,
        )
      : resolve(msg`${{ account: input.targetName }} recovered`);
  return {
    id: `burn-first-snap-back:${input.id}`,
    variant: "info",
    group: "environment",
    icon: <ZapIcon className="text-warning" />,
    title,
    description: resolve(msg("Switch this thread back to your Burn First account?")),
    actions: (
      <>
        <Button size="xs" variant="outline" onClick={input.onSwitch}>
          {resolve(msg`Switch to ${{ account: input.targetName }}`)}
        </Button>
        <Button size="xs" variant="ghost" onClick={input.onDismiss}>
          {resolve(msg`Stay on ${{ account: input.currentName }}`)}
        </Button>
      </>
    ),
  };
}

export function useUsageLimitRecoveryBannerItem(
  props: RecoveryProps | null,
  providedResolve?: MessageResolver,
): ComposerBannerStackItem | null {
  const currentMessages = useMessages();
  const resolve = providedResolve ?? currentMessages;
  const displayAt = props === null ? null : limitRecoveryScheduleState(props).displayAt;
  const shownResetAt = props === null ? null : (props.displayResetAt ?? props.resetAt);
  const resetPassed = useDeadlinePassed(props === null ? null : parseEpochMs(props.resetAt));
  const shownResetPassed = useDeadlinePassed(parseEpochMs(shownResetAt));
  const displayPassed = useDeadlinePassed(parseEpochMs(displayAt));
  if (props === null) return null;
  return usageLimitRecoveryBannerItem(
    { ...props, resetPassed, shownResetPassed, displayPassed },
    resolve,
  );
}

function usageLimitRecoveryBannerItem(
  props: RecoveryProps,
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  const { runId, errorCode, resetAt, timestampFormat } = props;
  const { canSchedule, resumes, displayAt } = limitRecoveryScheduleState(props);
  const shownResetAt = props.displayResetAt ?? resetAt;
  const shownResetAtMs = parseEpochMs(shownResetAt);
  const displayAtMs = parseEpochMs(displayAt);
  const shownResetPassed =
    props.shownResetPassed ?? (shownResetAtMs !== null && shownResetAtMs <= Date.now());
  const displayPassed = props.displayPassed ?? (displayAtMs !== null && displayAtMs <= Date.now());
  const workspaceLimit = errorCode === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE;
  const chatGptLimit = workspaceLimit || errorCode === CHATGPT_USAGE_LIMIT_CODE;
  const canSwitch = !props.settled && !props.requestPending && props.switchSuggestion != null;
  const recoveryActions =
    canSwitch || canSchedule ? (
      <RecoveryActions
        key={`${runId}:${resetAt ?? ""}`}
        {...props}
        canSchedule={canSchedule}
        canSwitch={canSwitch}
      />
    ) : null;
  const resumesUpcoming = resumes && !displayPassed;
  const shownAt = resumesUpcoming ? displayAt : shownResetAt;
  const formattedTime = shownAt
    ? formatUpcomingTimestamp(shownAt, timestampFormat, undefined, undefined, resolve)
    : null;
  const baseResetDescription =
    resumesUpcoming && displayAt !== null && isIndefiniteSnooze(displayAt)
      ? resolve(msg({ context: "an indefinitely snoozed thread" })`Resumes when woken`)
      : formattedTime !== null
        ? resumesUpcoming
          ? resolve(msg`Resumes ${{ time: formattedTime }}`)
          : shownResetPassed
            ? resolve(msg`Reset ${{ time: formattedTime }}`)
            : resolve(msg`Resets ${{ time: formattedTime }}`)
        : resolve(msg("Reset time unavailable; retry manually"));
  const resetDescription =
    canSwitch && props.switchSuggestion?.startsFreshSession
      ? `${baseResetDescription} · ${resolve(msg("Switching starts a fresh session with a summary"))}`
      : baseResetDescription;
  if (!chatGptLimit) {
    return {
      id: `usage-limit-recovery:${runId}`,
      variant: "warning",
      group: "environment",
      icon: <GaugeIcon />,
      title: resolve(msg("Usage limit reached")),
      description: resetDescription,
      actions: recoveryActions,
    };
  }
  // OpenAI's partner guidelines specify this ChatGPT notice and its actions.
  return {
    id: `usage-limit-recovery:${runId}`,
    variant: "warning",
    group: "environment",
    icon: <OpenAI aria-hidden="true" />,
    title: resolve(msg("ChatGPT usage limit reached")),
    description: workspaceLimit
      ? resolve(
          msg("You've reached your workspace's limit for using your ChatGPT plan in other apps."),
        )
      : resetDescription,
    actions: (
      <>
        {recoveryActions}
        {workspaceLimit ? (
          <Button size="xs" variant="ghost" onClick={copyAdminRequest}>
            <T>Copy request for admin</T>
          </Button>
        ) : (
          <ChatGptUsageButton size="xs" variant="ghost" />
        )}
      </>
    ),
  };
}

function RecoveryActions({
  runId,
  resetAt,
  recovery,
  snoozedUntil,
  switchSuggestion,
  canSchedule,
  canSwitch,
  onChange,
}: RecoveryProps & { readonly canSchedule: boolean; readonly canSwitch: boolean }) {
  const m = useMessages();
  const gt = useGT();
  const [pending, setPending] = useState(false);
  const [switching, setSwitching] = useState(false);

  const scheduled =
    recovery?.runId === runId && recovery.resetAt === resetAt && recovery.autoResume;
  // The server leaves snoozedUntil in place after the timer wakes the thread,
  // so a snooze whose reset has passed is no longer active.
  const resetPassed = useDeadlinePassed(resetAt === null ? null : Date.parse(resetAt));
  const snoozePassed = useDeadlinePassed(snoozedUntil === null ? null : Date.parse(snoozedUntil));
  const snoozed =
    limitRecoveryOwnsSnooze({ runId, resetAt, recovery, snoozedUntil }) && !resetPassed;
  const resumeTiming =
    resetAt === null
      ? "atReset"
      : limitRecoveryResumeTiming({ resetAt, snoozedUntil, resetPassed, snoozePassed });
  async function continueOnAlternateAccount() {
    if (!switchSuggestion || switching || pending) return;
    setSwitching(true);
    try {
      await switchSuggestion.onContinueOnAccount();
    } catch (cause) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not switch account")),
        description: thrownErrorMessage(cause, m) ?? m(msg("An error occurred.")),
      });
    }
    setSwitching(false);
  }
  async function toggle(action: "resume" | "snooze") {
    if (resetAt === null) return;
    if (action === "snooze" && !snoozed && Date.parse(resetAt) <= Date.now()) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not snooze thread")),
        description: m(msg("The reset time has passed. Retry the thread manually.")),
      });
      // The deadline timer can lag after a throttled tab or sleep; disable now.
      deadlineStore(Date.parse(resetAt)).refresh();
      return;
    }
    setPending(true);
    try {
      await onChange({
        runId,
        resetAt,
        ...(action === "resume" ? { autoResume: !scheduled } : { snooze: !snoozed }),
      });
    } catch (cause) {
      toastManager.add({
        type: "error",
        title:
          action === "resume"
            ? m(msg("Could not change auto-resume"))
            : m(msg("Could not snooze thread")),
        description: thrownErrorMessage(cause, m) ?? m(msg("An error occurred.")),
      });
    }
    setPending(false);
  }
  const continueLabel = switchSuggestion
    ? switchSuggestion.headroomPercent !== null
      ? gt`Continue on ${{ account: switchSuggestion.targetName }} (${{ percent: Math.round(switchSuggestion.headroomPercent) }}% left)`
      : gt`Continue on ${{ account: switchSuggestion.targetName }}`
    : null;
  // Inline errors would widen the actions column and crush the title.
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1">
      {canSwitch && continueLabel ? (
        <Button
          size="xs"
          variant="outline"
          disabled={switching || pending}
          onClick={() => void continueOnAlternateAccount()}
        >
          {switching ? gt`Switching…` : continueLabel}
        </Button>
      ) : null}
      {canSchedule ? (
        <>
          <InlineButton
            touchTarget="padded"
            disabled={pending || switching}
            onClick={() => void toggle("resume")}
          >
            {pending
              ? gt`Saving…`
              : scheduled
                ? gt`Cancel auto-resume`
                : resumeTiming === "afterSnooze"
                  ? gt`Resume after snooze`
                  : resumeTiming === "now"
                    ? gt`Resume now`
                    : gt`Resume at reset`}
          </InlineButton>
          <InlineButton
            touchTarget="padded"
            disabled={pending || switching || (!snoozed && resetPassed)}
            onClick={() => void toggle("snooze")}
          >
            {pending ? gt`Saving…` : snoozed ? gt`Wake now` : gt`Snooze until reset`}
          </InlineButton>
        </>
      ) : null}
    </span>
  );
}
