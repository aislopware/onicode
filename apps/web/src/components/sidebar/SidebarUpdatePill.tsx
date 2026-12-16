import { thrownErrorMessage } from "@onicode/client-runtime/errors";
import { managedUpdatesDenial } from "@onicode/client-runtime/contract-labels";
import { type DesktopBridge, type DesktopUpdateState, EnvironmentId } from "@onicode/contracts";
import { desktopDownloadPage } from "@onicode/shared/cliRelease";
import { CircleArrowUpIcon, TriangleAlertIcon } from "~/icons";
import { getMessages, msg, T, useGT, useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { type ComponentProps, useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { settlePromise, squashAtomCommandFailure } from "@onicode/client-runtime/state/runtime";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import {
  desktopUpdateRestartingVersionAtom,
  markDesktopUpdateRestarting,
  useDesktopUpdateState,
} from "../../state/desktopUpdate";
import { usePrimaryManagedPolicy } from "../../state/managedPolicy";
import { useEnvironments } from "../../state/environments";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { environmentThreadShells } from "../../state/threads";
import { primaryServerSettingsAtom } from "../../state/server";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  canCheckForUpdate,
  getArm64IntelBuildWarningDescription,
  getDesktopUpdateActionError,
  getDesktopUpdateAwayInstallVersion,
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateDisabledReason,
  getDesktopUpdateDownloadedVersion,
  getDesktopUpdateIdleTooltip,
  getDesktopUpdateInstallConfirmationMessage,
  getDesktopUpdatePromptSnoozeMs,
  getDesktopUpdatePromptVersion,
  getDesktopUpdateReleaseHistoryUrl,
  getDesktopUpdateReleaseUrl,
  getDesktopUpdateRestartNote,
  getRequiredDesktopUpdateView,
  installDesktopUpdate,
  isDesktopUpdateButtonDisabled,
  isThreadBusyForRestart,
  manualUpdateGuidance,
  resolveClientRequiredVersionMismatch,
  resolveDesktopUpdateButtonAction,
  shouldShowArm64IntelBuildWarning,
} from "../desktopUpdate.logic";
import { showDesktopUpdatePrompt } from "../desktopUpdate.toast";
import { providerUpdateCheckFailedAtom, useCheckProviderUpdates } from "../ProviderUpdatesAction";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import {
  Popover,
  PopoverCreateHandle,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "../ui/popover";
import { SidebarMenuItem } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  DesktopUpdateStatusIcon,
  type DesktopUpdateStatusIconState,
  shouldContinueDesktopUpdateCheckAnimation,
  shouldShowDesktopUpdateCheckIcon,
} from "./DesktopUpdateStatusIcon";
import { RequiredUpdateDialog } from "./RequiredUpdateDialog";
import { SidebarUpdateReleaseNotes } from "./SidebarUpdateReleaseNotes";
import { SidebarUpdateCapsule } from "./SidebarUpdateCapsule";
import { UpdateEverythingDialog } from "./UpdateEverythingDialog";
import type { UpdateEverythingRun, UpdateRunLocalState } from "./updateEverything.logic";
import {
  clearSavedUpdateEverythingResult,
  saveUpdateEverythingResult,
  useUpdateEverythingRun,
} from "./updateEverythingRun";
import { type ReportLocalUpdateError, useUpdateEverything } from "./useUpdateEverything";

type SidebarUpdatePopoverChangeDetails = Parameters<
  NonNullable<ComponentProps<typeof Popover>["onOpenChange"]>
>[1];
type SidebarUpdatePopoverHandle = ReturnType<typeof PopoverCreateHandle>;

function shouldUseSidebarUpdateReleaseNotesPopover(
  showUpdateDetails: boolean,
  state: DesktopUpdateState | null,
): boolean {
  return showUpdateDetails && (state?.releaseNotes.length ?? 0) > 0;
}

function handleSidebarUpdateReleaseNotesPopoverOpenChange(
  _open: boolean,
  details: Pick<SidebarUpdatePopoverChangeDetails, "reason" | "cancel">,
): void {
  if (details.reason === "trigger-press") details.cancel();
}

function openSidebarUpdateReleaseNotesPopoverOnForwardTab(
  event: { readonly key: string; readonly shiftKey: boolean },
  handle: Pick<SidebarUpdatePopoverHandle, "open">,
  triggerId: string,
): void {
  if (event.key !== "Tab" || event.shiftKey) return;
  // Hover-open popovers do not manage focus. Promote this one before native Tab runs.
  flushSync(() => handle.open(triggerId));
}

function resolveSidebarUpdatePresentation({
  action,
  showsEverything,
  run,
  isDownloading,
  showCheckIcon,
}: {
  readonly action: ReturnType<typeof resolveDesktopUpdateButtonAction>;
  readonly showsEverything: boolean;
  readonly run: UpdateEverythingRun | null;
  readonly isDownloading: boolean;
  readonly showCheckIcon: boolean;
}) {
  const showUpdateDetails = action !== "none" || showsEverything || run !== null || isDownloading;
  const iconStatus: DesktopUpdateStatusIconState = showCheckIcon
    ? "checking"
    : isDownloading
      ? "downloading"
      : run !== null
        ? run.localVersion !== null && action === "install"
          ? "downloaded"
          : "everything"
        : showsEverything
          ? "everything"
          : action === "install"
            ? "downloaded"
            : action === "download"
              ? "available"
              : "idle";

  return {
    iconStatus,
    showUpdateDetails,
    showUpdateIconState: showUpdateDetails && !showCheckIcon,
  } as const;
}

export function SidebarUpdateArchitectureWarning() {
  const state = useDesktopUpdateState();
  const messages = useMessages();
  const visible = shouldShowArm64IntelBuildWarning(state);
  const description =
    state && visible ? getArm64IntelBuildWarningDescription(state, messages) : null;

  if (!visible || !description) return null;

  return (
    <Alert variant="warning">
      <TriangleAlertIcon />
      <AlertTitle>
        <T>Intel build on Apple Silicon</T>
      </AlertTitle>
      <AlertDescription>{description}</AlertDescription>
    </Alert>
  );
}

const toastUpdateError: ReportLocalUpdateError = (title, description) => {
  toastManager.add(stackedThreadToast({ type: "error", title, description }));
};

// Long enough to read the dialog, short enough that an unattended machine updates the same minute.
const REQUIRED_UPDATE_RESTART_DELAY_MS = 60_000;
// Rides out a screen saver or a quick lock; coming back before it ends cancels the restart.
const AWAY_INSTALL_DELAY_MS = 2 * 60_000;

// This app's restart only stops the threads of the server it runs.
const localThreadsBusyAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  return environmentId === null
    ? false
    : get(environmentThreadShells.environmentThreadsAtom(EnvironmentId.make(environmentId))).some(
        isThreadBusyForRestart,
      );
}).pipe(Atom.withLabel("desktop-update-local-threads-busy"));
const PROMPT_SNOOZE_KEY = "onicode:desktop-update-prompt:snooze";
const PromptSnooze = Schema.NullOr(Schema.Struct({ version: Schema.String, until: Schema.Number }));

export async function downloadLocalUpdate(
  bridge: DesktopBridge,
  reportError: ReportLocalUpdateError = toastUpdateError,
): Promise<string | null> {
  try {
    const result = await bridge.downloadUpdate();
    const m = await getMessages();
    const actionError = getDesktopUpdateActionError(result, undefined, m);
    if (actionError) reportError(m(msg("Could not download update")), actionError);
    return result.completed ? getDesktopUpdateDownloadedVersion(result.state) : null;
  } catch (error) {
    const m = await getMessages();
    reportError(
      m(msg("Could not start update download")),
      thrownErrorMessage(error, m) ?? m(msg("An unexpected error occurred.")),
    );
    return null;
  }
}

async function installLocalUpdate(
  bridge: DesktopBridge,
  expectedVersion?: string,
  reportError: ReportLocalUpdateError = toastUpdateError,
): Promise<boolean> {
  try {
    // The app quits on success; mark it restarting once the desktop accepts the install.
    const result = await installDesktopUpdate(bridge, expectedVersion, (accepted) =>
      markDesktopUpdateRestarting(accepted.state.downloadedVersion),
    );
    if (!result.accepted) {
      const m = await getMessages();
      const actionError = getDesktopUpdateActionError(result, expectedVersion, m);
      reportError(
        m(msg("Could not install update")),
        actionError ?? m(msg("Onicode is busy with another update step. Try again in a moment.")),
      );
      return false;
    }
    const m = await getMessages();
    const actionError = getDesktopUpdateActionError(result, expectedVersion, m);
    if (!actionError) {
      markDesktopUpdateRestarting(result.state.downloadedVersion);
      return true;
    }
    markDesktopUpdateRestarting(null);
    reportError(m(msg("Could not install update")), actionError);
    return false;
  } catch (error) {
    markDesktopUpdateRestarting(null);
    const m = await getMessages();
    reportError(
      m(msg("Could not install update")),
      thrownErrorMessage(error, m) ?? m(msg("An unexpected error occurred.")),
    );
    return false;
  }
}

/** Installs outside an update-everything run; the relaunched app then confirms the new version. */
export async function installLocalUpdateWithNotice(
  bridge: DesktopBridge,
  version: string | null,
): Promise<boolean> {
  saveUpdateEverythingResult({
    localVersion: version,
    updatedServers: 0,
    updatedProviders: 0,
    failures: [],
    restarting: [],
  });
  const installed = await installLocalUpdate(bridge, version ?? undefined);
  if (!installed) clearSavedUpdateEverythingResult();
  return installed;
}

function ManualUpdateNotice({ version }: { version: string }) {
  const gt = useGT();
  const messages = useMessages();
  const [dismissed, dismiss] = useLocalStorage(
    "onicode:dismissed-manual-update",
    "",
    Schema.String,
  );
  if (dismissed === version) return null;
  const title = gt`Update ${{ version }} available`;
  return (
    <SidebarMenuItem data-sidebar-update="" className="ms-auto shrink-0">
      <Popover>
        <PopoverTrigger
          render={
            <Button
              variant="warning-outline"
              size="icon-sm-pill"
              aria-label={gt`Manual update required`}
            />
          }
        >
          <CircleArrowUpIcon />
        </PopoverTrigger>
        <PopoverPopup side="top" align="end" width="md">
          <PopoverTitle>{title}</PopoverTitle>
          <p className="mt-2 text-sm text-muted-foreground">{messages(manualUpdateGuidance)}</p>
          <div className="mt-3 flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => dismiss(version)}>
              <T>Dismiss</T>
            </Button>
            <Button
              size="sm"
              onClick={() => void ensureLocalApi().shell.openExternal(desktopDownloadPage())}
            >
              <T>Open downloads</T>
            </Button>
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}

export function SidebarUpdatePill() {
  return <SidebarUpdateControl />;
}

function SidebarUpdateControl() {
  const state = useDesktopUpdateState();
  const gt = useGT();
  const messages = useMessages();
  // The desktop updates this machine, whose policy the primary environment reports.
  const updatesDenial = managedUpdatesDenial(usePrimaryManagedPolicy(), messages);
  const continuesThreads = useAtomValue(primaryServerSettingsAtom).continueThreadsAfterServerUpdate;
  const localThreadsBusy = useAtomValue(localThreadsBusyAtom);
  const restartNote = getDesktopUpdateRestartNote(continuesThreads, messages);
  const [promptSnooze, setPromptSnooze] = useLocalStorage(PROMPT_SNOOZE_KEY, null, PromptSnooze);
  const restartingVersion = useAtomValue(desktopUpdateRestartingVersionAtom);
  const [promptClock, setPromptClock] = useState(() => Date.now());
  const [requiredSkipped, setRequiredSkipped] = useState(false);
  const [isActionPending, setIsActionPending] = useState(false);
  const [providerCheck, setProviderCheck] = useState<"button" | "dialog" | null>(null);
  const isCheckingProviders = providerCheck === "button";
  const [isConfirmingEverything, setIsConfirmingEverything] = useState(false);
  const [checkAnimationKey, setCheckAnimationKey] = useState(0);
  const [releaseNotesPopoverHandle] = useState(() => PopoverCreateHandle());
  const suppressReleaseNotesFocusOpen = useRef(false);
  const releaseNotesPopupRef = useRef<HTMLDivElement>(null);
  const releaseNotesTriggerId = useId();
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");

  const updateStatus = state?.enabled ? state.status : undefined;
  const [isCheckAnimationLatched, setIsCheckAnimationLatched] = useState(
    () => !prefersReducedMotion && updateStatus === "checking",
  );
  const [latchInputs, setLatchInputs] = useState({ prefersReducedMotion, updateStatus });
  if (
    latchInputs.prefersReducedMotion !== prefersReducedMotion ||
    latchInputs.updateStatus !== updateStatus
  ) {
    setLatchInputs({ prefersReducedMotion, updateStatus });
    if (prefersReducedMotion) {
      setIsCheckAnimationLatched(false);
    } else if (updateStatus === "checking") {
      setIsCheckAnimationLatched(true);
    }
  }

  const action = state ? resolveDesktopUpdateButtonAction(state) : "none";
  const isDownloading = state?.status === "downloading";
  const localUpdateVersion =
    state && action !== "none" ? getDesktopUpdateDownloadedVersion(state) : null;
  const everything = useUpdateEverything(localUpdateVersion);
  const checkProviderUpdates = useCheckProviderUpdates();
  const providerCheckFailed = useAtomValue(providerUpdateCheckFailedAtom);
  const runsEverything = everything.hasUpdates && !isDownloading;
  // A local update alone still confirms through the dialog when it would leave servers behind.
  const confirmsEverything =
    runsEverything ||
    (localUpdateVersion !== null &&
      !isDownloading &&
      everything.rows.some((row) => row.skipped !== null));
  const run = useUpdateEverythingRun();
  const isRunningEverything = run !== null;
  const showCheckIcon = shouldShowDesktopUpdateCheckIcon({
    isAnimationLatched: isCheckAnimationLatched,
    isChecking: updateStatus === "checking" || isCheckingProviders,
    prefersReducedMotion,
  });
  const { iconStatus, showUpdateDetails, showUpdateIconState } = resolveSidebarUpdatePresentation({
    action,
    showsEverything: runsEverything,
    run,
    isDownloading,
    showCheckIcon,
  });
  const idleTooltip =
    !showUpdateDetails && !showCheckIcon
      ? getDesktopUpdateIdleTooltip(state, updatesDenial, messages)
      : null;
  const tooltip = runsEverything
    ? everything.summary
    : showUpdateDetails
      ? state
        ? getDesktopUpdateButtonTooltip(state, messages)
        : gt`Update available`
      : showCheckIcon
        ? gt`Checking for updates…`
        : (idleTooltip?.title ?? gt`Check for updates`);
  const disabled = showCheckIcon
    ? true
    : runsEverything
      ? false
      : showUpdateDetails
        ? isDesktopUpdateButtonDisabled(state)
        : !canCheckForUpdate(state);
  const isInteractionDisabled = disabled || isActionPending || isRunningEverything;
  const showReleaseNotesPopover =
    !isRunningEverything && shouldUseSidebarUpdateReleaseNotesPopover(showUpdateDetails, state);

  const [releaseNotesOpen, setReleaseNotesOpen] = useState(false);
  const [releaseNotesTriggerFocusVisible, setReleaseNotesTriggerFocusVisible] = useState(false);
  // Release notes close when they stop applying, and open when they start
  // applying while the trigger already holds keyboard focus.
  const [releaseNotesShownBefore, setReleaseNotesShownBefore] = useState(showReleaseNotesPopover);
  if (releaseNotesShownBefore !== showReleaseNotesPopover) {
    setReleaseNotesShownBefore(showReleaseNotesPopover);
    setReleaseNotesOpen(showReleaseNotesPopover && releaseNotesTriggerFocusVisible);
  }

  const handleAction = async ({ skipConfirm = false }: { readonly skipConfirm?: boolean } = {}) => {
    const bridge = window.desktopBridge;
    if (isInteractionDisabled) return;

    if (confirmsEverything) {
      setIsConfirmingEverything(true);
      // Machines that still cache an older latest version add their rows while the dialog is open.
      setProviderCheck("dialog");
      // With no app update on offer, a newer build found now adds this app's row too.
      const appCheck =
        bridge && action === "none" && canCheckForUpdate(state)
          ? bridge.checkForUpdate()
          : undefined;
      void Promise.allSettled([appCheck, checkProviderUpdates({ quiet: true })]).then(() =>
        setProviderCheck(null),
      );
      return;
    }

    if (!bridge || !state) return;
    setIsActionPending(true);

    if (action === "download") {
      void downloadLocalUpdate(bridge).finally(() => setIsActionPending(false));
      return;
    }

    if (action === "install") {
      let confirmed = skipConfirm;
      try {
        if (!confirmed) {
          confirmed = await ensureLocalApi().dialogs.confirm(
            getDesktopUpdateInstallConfirmationMessage(state, continuesThreads, messages),
            { initialFocus: "confirm" },
          );
        }
      } catch (error) {
        setIsActionPending(false);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not confirm update`,
            description: thrownErrorMessage(error, messages) ?? gt`Update confirmation failed.`,
          }),
        );
        return;
      }
      if (!confirmed) {
        setIsActionPending(false);
        return;
      }
      void installLocalUpdateWithNotice(bridge, localUpdateVersion).finally(() =>
        setIsActionPending(false),
      );
      return;
    }

    if (!prefersReducedMotion) {
      setIsCheckAnimationLatched(true);
      setCheckAnimationKey((key) => key + 1);
    }
    const appCheck = bridge
      .checkForUpdate()
      .then((result) => {
        if (result.checked) return;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not check for updates`,
            description:
              updatesDenial ??
              result.state.message ??
              gt`Automatic updates are not available in this build.`,
          }),
        );
      })
      .catch((error) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not check for updates`,
            description: thrownErrorMessage(error, messages) ?? gt`Update check failed.`,
          }),
        );
      });
    setProviderCheck("button");
    const providersChecked = checkProviderUpdates().finally(() => setProviderCheck(null));
    void Promise.allSettled([appCheck, providersChecked]).then(() => setIsActionPending(false));
  };

  const runEverything = async () => {
    if (!everything.hasUpdates && localUpdateVersion === null) return;
    const bridge = window.desktopBridge;
    setIsConfirmingEverything(false);
    setIsActionPending(true);
    const result = await settlePromise(() =>
      everything.run({
        ...(bridge && action === "download"
          ? {
              downloadLocal: (reportError) => downloadLocalUpdate(bridge, reportError),
            }
          : {}),
        ...(bridge && action !== "none"
          ? {
              installLocal: (reportError, version) =>
                installLocalUpdate(bridge, version, reportError),
            }
          : {}),
      }),
    );
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update everything`,
          description: thrownErrorMessage(error, messages) ?? gt`An unexpected error occurred.`,
        }),
      );
    }
    setIsActionPending(false);
  };

  const readyVersion =
    run === null && !isActionPending && !isConfirmingEverything
      ? getDesktopUpdatePromptVersion(state, promptSnooze, promptClock)
      : null;
  const promptVersion = readyVersion === restartingVersion ? null : readyVersion;
  const promptTitle = gt`Onicode ${{ version: promptVersion ?? "" }} is ready`;
  const promptActionLabel = runsEverything
    ? gt({ context: "verb, confirms the update" })`Update`
    : gt`Restart to update`;
  const promptNote = `${gt`If you leave it, Onicode restarts to update while you are away.`} ${restartNote}`;
  const runPromptAction = useEffectEvent(() => void handleAction({ skipConfirm: true }));
  const snoozePrompt = useEffectEvent((version: string) => {
    const now = Date.now();
    setPromptSnooze({ version, until: now + getDesktopUpdatePromptSnoozeMs(state, now) });
  });
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- toasts live in a manager outside React; the prompt stays up while a downloaded update waits
  useEffect(() => {
    if (promptVersion === null) return;
    return showDesktopUpdatePrompt({
      shell: window.desktopBridge,
      version: promptVersion,
      title: promptTitle,
      note: promptNote,
      actionLabel: promptActionLabel,
      onAction: runPromptAction,
      onDismiss: () => snoozePrompt(promptVersion),
      m: messages,
    });
  }, [promptVersion, promptTitle, promptNote, promptActionLabel, messages]);
  const snoozedUntil = promptSnooze?.until ?? null;
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- only a timer knows when the snooze runs out and the prompt is due again
  useEffect(() => {
    if (snoozedUntil === null) return;
    const timer = window.setTimeout(
      () => setPromptClock(Date.now()),
      Math.max(0, snoozedUntil - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [snoozedUntil]);

  const awayInstallVersion =
    run === null && !isActionPending && !isConfirmingEverything
      ? getDesktopUpdateAwayInstallVersion(state, localThreadsBusy)
      : null;
  const installWhileAway = useEffectEvent(() => {
    const bridge = window.desktopBridge;
    if (!bridge || awayInstallVersion === null) return;
    setIsActionPending(true);
    void installLocalUpdateWithNotice(bridge, awayInstallVersion).finally(() =>
      setIsActionPending(false),
    );
  });
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- only a timer can restart while nobody is at the machine; their return or a busy thread clears it
  useEffect(() => {
    if (awayInstallVersion === null) return;
    const timer = window.setTimeout(installWhileAway, AWAY_INSTALL_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [awayInstallVersion]);

  const { environments } = useEnvironments();
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const clientVersionMismatch = resolveClientRequiredVersionMismatch(
    environments,
    primaryEnvironmentId,
  );
  const clientMismatchTarget =
    clientVersionMismatch === null
      ? null
      : (clientVersionMismatch.mismatch.minClientVersion ??
        clientVersionMismatch.mismatch.serverVersion);
  const autoCheckedVersionMismatchRef = useRef<string | null>(null);
  const syncVersionMismatchUpdateCheck = useEffectEvent((target: string | null) => {
    if (target === null) {
      autoCheckedVersionMismatchRef.current = null;
      return;
    }
    if (autoCheckedVersionMismatchRef.current === target) return;
    autoCheckedVersionMismatchRef.current = target;
    setRequiredSkipped(false);
    const bridge = window.desktopBridge;
    if (!bridge || !canCheckForUpdate(state)) return;
    void bridge.checkForUpdate().catch(() => {});
  });
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- server-enforced version mismatch must immediately trigger an app update check once per required target version
  useEffect(() => {
    syncVersionMismatchUpdateCheck(clientMismatchTarget);
  }, [clientMismatchTarget]);

  const requiredUpdate = getRequiredDesktopUpdateView(state, clientVersionMismatch);
  const handleRequiredAction = async () => {
    const bridge = window.desktopBridge;
    if (!bridge || requiredUpdate === null || isActionPending) return;
    if (requiredUpdate.phase === "downloading" || requiredUpdate.phase === "manual") return;
    setIsActionPending(true);
    if (requiredUpdate.phase === "ready" || requiredUpdate.retry === "install") {
      await installLocalUpdateWithNotice(bridge, requiredUpdate.version);
    } else if (requiredUpdate.retry === "download") {
      await downloadLocalUpdate(bridge);
    } else {
      await bridge
        .checkForUpdate()
        .catch((error: unknown) =>
          toastUpdateError(
            gt`Could not check for updates`,
            thrownErrorMessage(error, messages) ?? gt`Update check failed.`,
          ),
        );
    }
    setIsActionPending(false);
  };
  const handleOpenDownloads = () => {
    const url =
      getDesktopUpdateReleaseUrl(requiredUpdate?.version ?? null) ??
      getDesktopUpdateReleaseHistoryUrl();
    if (window.desktopBridge) {
      void window.desktopBridge.openExternal(url);
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  };
  // Restarting by itself is only safe when running threads pick up again afterwards.
  const restartsRequiredUpdate =
    requiredUpdate?.phase === "ready" &&
    continuesThreads &&
    !isActionPending &&
    state?.pendingInstallVersion !== requiredUpdate.version;
  const requiredDialog = (
    <RequiredUpdateDialog
      view={
        requiredSkipped &&
        (requiredUpdate?.phase === "failed" || requiredUpdate?.phase === "manual")
          ? null
          : requiredUpdate
      }
      note={restartNote}
      pending={isActionPending}
      restartDelayMs={restartsRequiredUpdate ? REQUIRED_UPDATE_RESTART_DELAY_MS : null}
      onAction={() => void handleRequiredAction()}
      onOpenDownloads={handleOpenDownloads}
      onSkip={() => setRequiredSkipped(true)}
    />
  );

  const handleCheckAnimationIteration = () => {
    setIsCheckAnimationLatched(
      shouldContinueDesktopUpdateCheckAnimation({
        isChecking: updateStatus === "checking" || isCheckingProviders,
        prefersReducedMotion,
      }),
    );
  };

  const statusIcon = (
    <DesktopUpdateStatusIcon
      key={showCheckIcon ? checkAnimationKey : iconStatus}
      downloadPercent={state?.downloadPercent ?? null}
      isCheckAnimating={showCheckIcon && !prefersReducedMotion}
      onCheckAnimationIteration={handleCheckAnimationIteration}
      status={iconStatus}
    />
  );
  const manualVersion =
    state?.status === "manual" && !updatesDenial ? state.availableVersion : null;
  const confirmDialog = (
    <UpdateEverythingDialog
      open={isConfirmingEverything}
      onOpenChange={setIsConfirmingEverything}
      version={everything.version}
      serversOnly={localUpdateVersion === null}
      providerCount={everything.providerCount}
      rows={everything.rows}
      notes={
        manualVersion
          ? [gt`Update Onicode to ${{ version: manualVersion }} manually on this machine.`]
          : []
      }
      restarts={everything.restarts}
      checking={providerCheck === "dialog"}
      onConfirm={() => void runEverything()}
    />
  );

  const canRetryUpdateCheck =
    state?.enabled === true &&
    (state.status === "error" || providerCheckFailed) &&
    getDesktopUpdateDisabledReason(state, updatesDenial, messages) === null;
  const showControl = canRetryUpdateCheck || showUpdateDetails || showCheckIcon;

  if (run !== null) {
    const local: UpdateRunLocalState =
      run.localVersion === null
        ? null
        : state?.status === "downloading"
          ? { status: "downloading", percent: state.downloadPercent }
          : { status: "waiting" };
    return (
      <>
        <SidebarMenuItem data-sidebar-update="" className="ms-auto shrink-0">
          <SidebarUpdateCapsule
            run={run}
            current={everything.machines}
            local={local}
            {...(run.localVersion === null &&
            action === "install" &&
            localUpdateVersion !== null &&
            window.desktopBridge
              ? {
                  onRestart: async () => {
                    await installLocalUpdateWithNotice(window.desktopBridge!, localUpdateVersion);
                  },
                }
              : {})}
          />
        </SidebarMenuItem>
        {confirmDialog}
        {requiredDialog}
      </>
    );
  }

  const updateButton = (
    <button
      type="button"
      aria-label={
        idleTooltip?.detail ? gt`${{ tooltip }}: ${{ detail: idleTooltip.detail }}` : tooltip
      }
      aria-disabled={isInteractionDisabled || undefined}
      className={cn(
        "inline-flex size-8 items-center justify-center rounded-full outline-hidden ring-ring transition-colors focus-visible:ring-2 focus-visible:ring-inset",
        isInteractionDisabled ? "cursor-not-allowed" : "cursor-pointer",
        showUpdateIconState
          ? cn(
              "bg-sidebar-control-surface text-sidebar-foreground",
              !isInteractionDisabled && "hover:bg-sidebar-row-hover active:bg-sidebar-row-active",
            )
          : cn(
              "text-(--sidebar-icon-color)",
              !isInteractionDisabled &&
                "hover:bg-sidebar-row-hover hover:text-sidebar-foreground active:bg-sidebar-row-active",
            ),
        disabled && !showUpdateIconState && "opacity-55",
      )}
      onClick={() => void handleAction()}
      onBlur={() => {
        suppressReleaseNotesFocusOpen.current = false;
        setReleaseNotesTriggerFocusVisible(false);
      }}
      onFocus={(event) => {
        const focusVisible = event.currentTarget.matches(":focus-visible");
        setReleaseNotesTriggerFocusVisible(focusVisible);
        if (!showReleaseNotesPopover || !focusVisible) return;
        if (suppressReleaseNotesFocusOpen.current) {
          suppressReleaseNotesFocusOpen.current = false;
          return;
        }
        flushSync(() => releaseNotesPopoverHandle.open(releaseNotesTriggerId));
      }}
      onKeyDown={(event) => {
        if (!showReleaseNotesPopover) return;
        openSidebarUpdateReleaseNotesPopoverOnForwardTab(
          event,
          releaseNotesPopoverHandle,
          releaseNotesTriggerId,
        );
      }}
    >
      {statusIcon}
    </button>
  );

  return (
    <>
      {manualVersion && state && !run ? <ManualUpdateNotice version={manualVersion} /> : null}
      {showControl ? (
        <SidebarMenuItem
          data-sidebar-update=""
          className="ms-auto shrink-0 [[data-sidebar-update]+&]:ms-0"
        >
          <Popover
            handle={releaseNotesPopoverHandle}
            open={releaseNotesOpen && showReleaseNotesPopover}
            triggerId={releaseNotesTriggerId}
            onOpenChange={(open, details) => {
              if (open && !showReleaseNotesPopover) {
                details.cancel();
                return;
              }
              handleSidebarUpdateReleaseNotesPopoverOpenChange(open, details);
              if (!details.isCanceled) setReleaseNotesOpen(open);
            }}
          >
            <Tooltip disabled={showReleaseNotesPopover}>
              <TooltipTrigger
                id={releaseNotesTriggerId}
                render={
                  <PopoverTrigger
                    {...(!showReleaseNotesPopover
                      ? {
                          "aria-controls": undefined,
                          "aria-expanded": undefined,
                          "aria-haspopup": undefined,
                        }
                      : {})}
                    closeDelay={150}
                    handle={releaseNotesPopoverHandle}
                    id={releaseNotesTriggerId}
                    openOnHover={showReleaseNotesPopover}
                    render={updateButton}
                  />
                }
              />
              {!showReleaseNotesPopover ? (
                <TooltipPopup
                  align="center"
                  side="top"
                  variant={showUpdateDetails ? "glass" : "default"}
                  {...(idleTooltip?.detail ? { description: idleTooltip.detail } : {})}
                >
                  {idleTooltip?.detail ? (
                    idleTooltip.title
                  ) : (
                    <span className="whitespace-pre-line tabular-nums">{tooltip}</span>
                  )}
                </TooltipPopup>
              ) : null}
            </Tooltip>
            {showReleaseNotesPopover && state ? (
              <PopoverPopup
                align="center"
                aria-label={gt`Update release notes`}
                initialFocus={false}
                onKeyDownCapture={(event) => {
                  if (
                    event.key === "Escape" &&
                    releaseNotesPopupRef.current?.contains(document.activeElement)
                  ) {
                    suppressReleaseNotesFocusOpen.current = true;
                  }
                }}
                ref={releaseNotesPopupRef}
                side="top"
                tooltipStyle
              >
                <SidebarUpdateReleaseNotes shell={window.desktopBridge} state={state} />
              </PopoverPopup>
            ) : null}
          </Popover>
        </SidebarMenuItem>
      ) : null}
      {confirmDialog}
      {requiredDialog}
    </>
  );
}
