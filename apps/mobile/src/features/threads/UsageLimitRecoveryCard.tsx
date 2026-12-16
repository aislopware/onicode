import { squashAtomCommandFailure } from "@onicode/client-runtime/state/runtime";
import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import { AsyncResult } from "effect/reactivity";
import type { EnvironmentThreadShell } from "@onicode/client-runtime/state/shell";
import {
  limitRecoveryOwnsSnooze,
  limitRecoveryResumeTiming,
} from "@onicode/client-runtime/state/thread-execution";
import { isIndefiniteSnooze } from "@onicode/client-runtime/state/thread-settled";
import type { EnvironmentId } from "@onicode/contracts";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_USAGE_URL,
  CHATGPT_WORKSPACE_ADMIN_REQUEST,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@onicode/shared/usageLimits";
import * as Clipboard from "expo-clipboard";
import { T, useGT, useMessages } from "gt-react-native";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { useDeadlinePassed } from "../../lib/clock";
import { notifyClipboardWriteStart } from "../../lib/clipboardWriteObserver";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { hourCycleOption } from "./messageTimestamp";
import { useSystem24HourClock } from "./useMessageTimeFormatter";

export interface MobileLimitRecoverySwitchSuggestion {
  readonly targetName: string;
  readonly headroomPercent: number | null;
  readonly startsFreshSession: boolean;
  readonly onContinueOnAccount: () => Promise<void>;
}

export function UsageLimitRecoveryCard({
  thread,
  environmentId,
  requestPending = false,
  displayResetAt,
  switchSuggestion,
}: {
  thread: EnvironmentThreadShell;
  environmentId: EnvironmentId;
  requestPending?: boolean;
  /** Optional earliest reset timestamp across the Auto pool for display only; recovery identity stays runtime.usageLimitResetAt. */
  displayResetAt?: string | null;
  switchSuggestion?: MobileLimitRecoverySwitchSuggestion | null;
}) {
  const m = useMessages();
  const gt = useGT();
  const is24Hour = useSystem24HourClock();
  const locale = useFormattingLocale();
  const updateMetadata = useAtomCommand(threadEnvironment.updateMetadata);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const resetAt = thread.runtime?.usageLimitResetAt ?? null;
  const shownResetAt = displayResetAt ?? resetAt;
  const canSchedule =
    thread.settledOverride !== "settled" &&
    resetAt !== null &&
    Date.parse(resetAt) > Date.parse(thread.latestRun?.completedAt ?? thread.updatedAt);
  const resetPassed = useDeadlinePassed(resetAt === null ? null : Date.parse(resetAt));
  const shownResetPassed = useDeadlinePassed(
    shownResetAt === null ? null : Date.parse(shownResetAt),
  );
  const runId = thread.latestRun?.runId;
  const recovery = thread.limitRecovery;
  const scheduled =
    recovery?.runId === runId && recovery?.resetAt === resetAt && recovery?.autoResume;
  const displayAt =
    canSchedule &&
    scheduled &&
    resetAt &&
    thread.snoozedUntil &&
    Date.parse(thread.snoozedUntil) > Date.parse(resetAt)
      ? thread.snoozedUntil
      : resetAt;
  const displayPassed = useDeadlinePassed(displayAt === null ? null : Date.parse(displayAt));
  const snoozePassed = useDeadlinePassed(
    thread.snoozedUntil == null ? null : Date.parse(thread.snoozedUntil),
  );
  const [copied, setCopied] = useState(false);
  const [actionPending, setActionPending] = useState(false);
  const [switching, setSwitching] = useState(false);
  const code = thread.runtime?.lastErrorCode;
  // OpenAI's partner guidelines specify the ChatGPT notice and its action.
  const workspaceLimit = code === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE;
  const chatGptLimit = workspaceLimit || code === CHATGPT_USAGE_LIMIT_CODE;
  if (
    thread.runtime?.status !== "failed" ||
    // Older servers report ChatGPT sharing limits as provider errors.
    (thread.runtime.lastErrorClass !== "usage_limit" && !chatGptLimit) ||
    !runId
  )
    return null;
  const resumes = canSchedule && scheduled;
  const resumesUpcoming = resumes && !displayPassed;
  const shownAt = resumesUpcoming ? displayAt : shownResetAt;
  const resetDate = shownAt
    ? new Date(shownAt).toLocaleString(locale, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        ...hourCycleOption(is24Hour),
      })
    : null;
  const resumesWhenWoken = resumesUpcoming && displayAt !== null && isIndefiniteSnooze(displayAt);
  const resetText = resumesWhenWoken
    ? gt({ context: "an indefinitely snoozed thread" })`Resumes when woken.`
    : resetDate === null
      ? null
      : resumesUpcoming
        ? gt`Resumes ${{ date: resetDate }}.`
        : shownResetPassed
          ? gt`Reset ${{ date: resetDate }}.`
          : gt`Resets ${{ date: resetDate }}.`;
  const snoozed =
    limitRecoveryOwnsSnooze({
      runId,
      resetAt,
      recovery,
      snoozedUntil: thread.snoozedUntil,
    }) && !resetPassed;
  const resumeTiming =
    resetAt === null
      ? "atReset"
      : limitRecoveryResumeTiming({
          resetAt,
          snoozedUntil: thread.snoozedUntil,
          resetPassed,
          snoozePassed,
        });
  async function toggle(action: "resume" | "snooze") {
    if (!resetAt || !runId || !canSchedule) return;
    if (action === "snooze" && !snoozed && Date.parse(resetAt) <= Date.now()) {
      setError(gt`The reset time has passed. Retry the thread manually.`);
      return;
    }
    setPending(true);
    setError(null);
    const result = await updateMetadata({
      environmentId,
      input: {
        threadId: thread.id,
        limitRecovery: {
          runId,
          resetAt,
          ...(action === "resume" ? { autoResume: !scheduled } : { snooze: !snoozed }),
        },
      },
    });
    setPending(false);
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(errorDisplayMessage(cause, m) ?? gt`Could not change limit recovery.`);
    }
  }
  const action = workspaceLimit
    ? {
        label: gt`Copy request for admin`,
        role: "button" as const,
        run: () => {
          setError(null);
          setCopied(false);
          setActionPending(true);
          notifyClipboardWriteStart();
          void Clipboard.setStringAsync(CHATGPT_WORKSPACE_ADMIN_REQUEST)
            .then(
              () => setCopied(true),
              () => setError(gt`Could not copy the request. Try again.`),
            )
            .finally(() => setActionPending(false));
        },
      }
    : {
        label: gt`Manage usage`,
        role: "link" as const,
        run: () => {
          setError(null);
          setActionPending(true);
          void tryOpenExternalUrl(CHATGPT_USAGE_URL)
            .then((opened) => {
              if (!opened)
                setError(gt`Could not open ChatGPT. Go to chatgpt.com → Settings → Usage.`);
            })
            .finally(() => setActionPending(false));
        },
      };
  const canSwitch =
    thread.settledOverride !== "settled" && !requestPending && switchSuggestion != null;
  const continueLabel = switchSuggestion
    ? switchSuggestion.headroomPercent !== null
      ? gt`Continue on ${{ account: switchSuggestion.targetName }} (${{ percent: Math.round(switchSuggestion.headroomPercent) }}% left)`
      : gt`Continue on ${{ account: switchSuggestion.targetName }}`
    : null;
  async function continueOnAlternateAccount() {
    if (!switchSuggestion || switching || pending) return;
    setSwitching(true);
    setError(null);
    try {
      await switchSuggestion.onContinueOnAccount();
    } catch (cause) {
      setError(errorDisplayMessage(cause, m) ?? gt`Could not switch account.`);
    }
    setSwitching(false);
  }
  return (
    <View
      accessibilityRole={chatGptLimit ? "alert" : undefined}
      className="mx-3 mb-2 flex-row gap-2 rounded-xl border border-warning-foreground/25 bg-screen p-3"
    >
      {chatGptLimit ? (
        <View className="pt-0.5">
          <ProviderIcon provider="codex" size={16} />
        </View>
      ) : null}
      <View className="min-w-0 flex-1 gap-1">
        {chatGptLimit ? (
          <Text className="text-sm font-oni-medium text-foreground">
            <T>ChatGPT usage limit reached</T>
          </Text>
        ) : null}
        <Text
          className={
            chatGptLimit ? "text-sm text-foreground-muted" : "text-sm text-warning-foreground"
          }
        >
          {workspaceLimit
            ? copied
              ? gt`Request copied. Send it to your workspace admin.`
              : gt`You've reached your workspace's limit for using your ChatGPT plan in other apps. Copy a request to ask your workspace admin for increased usage limits.`
            : chatGptLimit
              ? (resetText ?? gt`Review your usage settings in ChatGPT.`)
              : resumesWhenWoken
                ? gt({
                    context: "an indefinitely snoozed thread",
                  })`Usage limit reached. Resumes when woken.`
                : resetDate !== null
                  ? resumesUpcoming
                    ? gt`Usage limit reached. Resumes ${{ date: resetDate }}.`
                    : shownResetPassed
                      ? gt`Usage limit reached. Reset ${{ date: resetDate }}.`
                      : gt`Usage limit reached. Resets ${{ date: resetDate }}.`
                  : gt`Usage limit reached. The provider did not report a reset time. Retry manually when your limit is available.`}
          {!workspaceLimit && canSwitch && switchSuggestion?.startsFreshSession
            ? ` ${gt`Switching starts a fresh session with a summary.`}`
            : ""}
        </Text>
        {canSwitch || chatGptLimit || canSchedule ? (
          // The margins cancel the 44pt touch height so the links sit 8pt under the text.
          <View className="-mb-3 -mt-2 flex-row flex-wrap gap-x-4">
            {canSwitch && continueLabel ? (
              <RecoveryAction
                label={switching ? gt`Switching…` : continueLabel}
                disabled={switching || pending}
                onPress={() => void continueOnAlternateAccount()}
              />
            ) : null}
            {chatGptLimit ? (
              <RecoveryAction
                label={action.label}
                role={action.role}
                disabled={actionPending || switching}
                onPress={action.run}
              />
            ) : null}
            {canSchedule ? (
              <>
                <RecoveryAction
                  label={
                    scheduled
                      ? gt`Cancel auto-resume`
                      : resumeTiming === "afterSnooze"
                        ? gt`Resume after snooze`
                        : resumeTiming === "now"
                          ? gt`Resume now`
                          : gt`Resume at reset`
                  }
                  disabled={pending || switching}
                  onPress={() => void toggle("resume")}
                />
                <RecoveryAction
                  label={snoozed ? gt`Wake now` : gt`Snooze until reset`}
                  disabled={pending || switching || (!snoozed && resetPassed)}
                  onPress={() => void toggle("snooze")}
                />
              </>
            ) : null}
          </View>
        ) : null}
        {error ? (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function RecoveryAction(props: {
  readonly label: string;
  readonly role?: "button" | "link";
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole={props.role ?? "button"}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      hitSlop={{ left: 8, right: 8 }}
      onPress={props.onPress}
      className="min-h-11 justify-center active:opacity-70"
    >
      <Text
        className={
          props.disabled
            ? "text-sm font-oni-medium text-foreground-muted"
            : "text-sm font-oni-medium text-primary"
        }
      >
        {props.label}
      </Text>
    </Pressable>
  );
}
