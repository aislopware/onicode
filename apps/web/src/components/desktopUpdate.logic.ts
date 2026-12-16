import type {
  DesktopBridge,
  DesktopUpdateActionResult,
  DesktopUpdateRequiredReason,
  DesktopUpdateState,
  VersionMismatchDetails,
} from "@onicode/contracts";
import { compareSemverVersions } from "@onicode/shared/semver";
import { mSource, msg } from "gt-react";

import { type MessageResolver } from "../i18n/messages";

export type DesktopUpdateButtonAction = "download" | "install" | "none";

const DEFAULT_DESKTOP_RELEASE_REPOSITORY = "aislopware/onicode";
const GITHUB_REPOSITORY_SEGMENT = /^[A-Za-z0-9._-]+$/u;

function isValidRepositorySegment(value: string | undefined): value is string {
  return (
    value !== undefined && value !== "." && value !== ".." && GITHUB_REPOSITORY_SEGMENT.test(value)
  );
}

function desktopReleaseRepositoryUrl(repository: string | undefined): string {
  const configuredRepository = repository?.trim() ?? "";
  const [owner, name, ...extra] = configuredRepository.split("/");
  const releaseRepository =
    isValidRepositorySegment(owner) && isValidRepositorySegment(name) && extra.length === 0
      ? configuredRepository
      : DEFAULT_DESKTOP_RELEASE_REPOSITORY;
  return `https://github.com/${releaseRepository}/releases`;
}

/** The download RPC can beat the updater's downloadedVersion event; fall back to the requested version. */
export function getDesktopUpdateDownloadedVersion(state: DesktopUpdateState): string | null {
  return state.downloadedVersion ?? state.availableVersion;
}

export function getDesktopUpdateReleaseUrl(
  version: string | null,
  repository: string | undefined = import.meta.env.ONICODE_DESKTOP_UPDATE_REPOSITORY,
): string | null {
  const normalizedVersion = version?.trim();
  if (!normalizedVersion) return null;
  return `${desktopReleaseRepositoryUrl(repository)}/tag/v${encodeURIComponent(normalizedVersion)}`;
}

export function getDesktopUpdateReleaseHistoryUrl(
  repository: string | undefined = import.meta.env.ONICODE_DESKTOP_UPDATE_REPOSITORY,
): string {
  return desktopReleaseRepositoryUrl(repository);
}

export function resolveDesktopUpdateButtonAction(
  state: DesktopUpdateState,
): DesktopUpdateButtonAction {
  if (
    state.downloadedVersion &&
    (state.status === "downloaded" ||
      (state.status === "error" &&
        (state.errorContext === null || state.errorContext === "install")))
  ) {
    return "install";
  }
  if (state.status === "available") {
    return "download";
  }
  if (state.status === "error") {
    if (state.errorContext === "download" && state.availableVersion) {
      return "download";
    }
  }
  return "none";
}

export function shouldShowArm64IntelBuildWarning(state: DesktopUpdateState | null): boolean {
  return state?.hostArch === "arm64" && state.appArch === "x64";
}

export function isDesktopUpdateButtonDisabled(state: DesktopUpdateState | null): boolean {
  return state?.status === "downloading";
}

export function getArm64IntelBuildWarningDescription(
  state: DesktopUpdateState,
  resolve: MessageResolver = mSource,
): string {
  if (!shouldShowArm64IntelBuildWarning(state)) {
    return resolve(msg("This install is using the correct architecture."));
  }

  const action = resolveDesktopUpdateButtonAction(state);
  if (action === "download") {
    return resolve(
      msg(
        "This Mac has Apple Silicon, but Onicode is still running the Intel build under Rosetta. Download the available update to switch to the native Apple Silicon build.",
      ),
    );
  }
  if (action === "install") {
    return resolve(
      msg(
        "This Mac has Apple Silicon, but Onicode is still running the Intel build under Rosetta. Restart to install the downloaded Apple Silicon build.",
      ),
    );
  }
  return resolve(
    msg(
      "This Mac has Apple Silicon, but Onicode is still running the Intel build under Rosetta. The next app update will replace it with the native Apple Silicon build.",
    ),
  );
}

export const manualUpdateGuidance = msg(
  "This copy can’t install updates. Run the AppImage directly or install the .deb on Ubuntu or Debian.",
);

export function getDesktopUpdateButtonTooltip(
  state: DesktopUpdateState,
  resolve: MessageResolver = mSource,
): string {
  if (
    state.notAppliedVersion !== undefined &&
    (state.status === "available" || state.status === "downloaded") &&
    getDesktopUpdateDownloadedVersion(state) === state.notAppliedVersion
  ) {
    return resolve(
      msg`Update ${{ version: state.notAppliedVersion }} did not apply. Click to retry.`,
    );
  }
  if (
    (state.status === "available" || state.status === "error") &&
    state.errorContext === "download" &&
    state.availableVersion
  ) {
    return resolve(
      msg`Download failed for ${{ version: state.availableVersion }}. Click to retry.`,
    );
  }
  if (state.status === "available") {
    return state.availableVersion === null
      ? resolve(msg("Update available ready to download"))
      : resolve(msg`Update ${{ version: state.availableVersion }} ready to download`);
  }
  if (state.status === "downloading") {
    return typeof state.downloadPercent === "number"
      ? resolve(msg`Downloading update (${{ percent: Math.floor(state.downloadPercent) }}%)`)
      : resolve(msg("Downloading update"));
  }
  if (state.status === "downloaded") {
    if (state.errorContext === "install" && state.downloadedVersion) {
      return resolve(
        msg`Install failed for ${{ version: state.downloadedVersion }}. Click to retry.`,
      );
    }
    const version = state.downloadedVersion ?? state.availableVersion;
    return version === null
      ? resolve(msg("Update ready downloaded. Click to restart and install."))
      : resolve(msg`Update ${{ version }} downloaded. Click to restart and install.`);
  }
  if (state.status === "error") {
    if (state.errorContext === "install" && state.downloadedVersion) {
      return resolve(
        msg`Install failed for ${{ version: state.downloadedVersion }}. Click to retry.`,
      );
    }
    if (state.downloadedVersion) {
      return resolve(
        msg`Update ${{ version: state.downloadedVersion }} downloaded. Click to restart and install.`,
      );
    }
    return state.message ?? resolve(msg("Update failed"));
  }
  if (state.status === "manual") return resolve(msg("Manual update required"));
  const disabledReason = getDesktopUpdateDisabledReason(state, undefined, resolve);
  if (disabledReason) {
    return disabledReason;
  }
  return resolve(msg("Up to date"));
}

/** The hover card prints the version on its own line, so the plain titles leave it out. */
export function getDesktopUpdateCardTitle(
  state: DesktopUpdateState,
  resolve: MessageResolver = mSource,
): string {
  if (
    state.errorContext === null &&
    state.notAppliedVersion !== getDesktopUpdateDownloadedVersion(state)
  ) {
    if (state.status === "available") return resolve(msg("Update ready to download"));
    if (state.status === "downloaded") return resolve(msg("Update ready to install"));
  }
  return getDesktopUpdateButtonTooltip(state, resolve);
}

export function getDesktopUpdateRestartNote(
  continuesThreads: boolean,
  resolve: MessageResolver = mSource,
): string {
  return continuesThreads
    ? resolve(
        msg(
          "Restarting takes a moment. Your threads and drafts are saved, and running threads continue on their own.",
        ),
      )
    : resolve(
        msg(
          "Restarting takes a moment. Your threads and drafts are saved, but running threads stop until you message them again.",
        ),
      );
}

export function getDesktopUpdateInstallConfirmationMessage(
  state: Pick<DesktopUpdateState, "availableVersion" | "downloadedVersion">,
  continuesThreads: boolean,
  resolve: MessageResolver = mSource,
): string {
  const version = state.downloadedVersion ?? state.availableVersion;
  const question = version
    ? resolve(msg`Restart Onicode to install update ${{ version }}?`)
    : resolve(msg("Restart Onicode to install the update?"));
  return `${question}\n\n${getDesktopUpdateRestartNote(continuesThreads, resolve)}`;
}

const HOUR_MS = 60 * 60 * 1000;
// "Later" holds the prompt back for less time once the update has waited a day.
const DESKTOP_UPDATE_PROMPT_SNOOZE_MS = 4 * HOUR_MS;
const DESKTOP_UPDATE_STALE_PROMPT_SNOOZE_MS = HOUR_MS;
const DESKTOP_UPDATE_STALE_AFTER_MS = 24 * HOUR_MS;

export function getDesktopUpdatePromptSnoozeMs(
  state: Pick<DesktopUpdateState, "pendingSince"> | null,
  now: number,
): number {
  const since = state?.pendingSince === undefined ? Number.NaN : Date.parse(state.pendingSince);
  return Number.isFinite(since) && now - since >= DESKTOP_UPDATE_STALE_AFTER_MS
    ? DESKTOP_UPDATE_STALE_PROMPT_SNOOZE_MS
    : DESKTOP_UPDATE_PROMPT_SNOOZE_MS;
}

/** A restart would stop this thread's work or drop a question it waits on. */
export function isThreadBusyForRestart(thread: {
  readonly status: string;
  readonly pendingRuntimeRequest: unknown;
}): boolean {
  return (
    thread.pendingRuntimeRequest !== null ||
    ["preparing", "queued", "starting", "running", "waiting"].includes(thread.status)
  );
}

/**
 * The downloaded version to install while the user is away, or null. Never while a local thread is
 * busy: an agent mid-turn or a question waiting on the user would stop for a restart nobody chose.
 */
export function getDesktopUpdateAwayInstallVersion(
  state: DesktopUpdateState | null,
  localThreadsBusy: boolean,
): string | null {
  if (!state || state.userAway !== true || state.required === true || localThreadsBusy) return null;
  const version = state.downloadedVersion;
  if (state.status !== "downloaded" || version === null || state.errorContext !== null) return null;
  return state.notAppliedVersion === version || state.pendingInstallVersion === version
    ? null
    : version;
}

export interface DesktopUpdatePromptSnooze {
  readonly version: string;
  readonly until: number;
}

/** The downloaded version the restart prompt offers, or null while the prompt stays away. */
export function getDesktopUpdatePromptVersion(
  state: DesktopUpdateState | null,
  snooze: DesktopUpdatePromptSnooze | null,
  now: number,
): string | null {
  if (!state || state.required === true) return null;
  const version = state.downloadedVersion;
  if (state.status !== "downloaded" || version === null || state.errorContext !== null) return null;
  // A restart already failed to apply this version, or its installer is still finishing.
  if (state.notAppliedVersion === version || state.pendingInstallVersion === version) return null;
  if (snooze !== null && snooze.version === version && now < snooze.until) return null;
  return version;
}

export interface ClientRequiredVersionMismatch {
  readonly hostLabel: string;
  readonly mismatch: VersionMismatchDetails;
}

export function resolveClientRequiredVersionMismatch(
  environments: ReadonlyArray<{
    readonly environmentId: string;
    readonly label: string;
    readonly entry: { readonly enabled: boolean };
    readonly connection: {
      readonly phase: string;
      readonly versionMismatch?: VersionMismatchDetails;
    };
  }>,
  primaryEnvironmentId: string | null,
): ClientRequiredVersionMismatch | null {
  const clientBlocked = environments.filter(
    (
      environment,
    ): environment is (typeof environments)[number] & {
      readonly connection: {
        readonly phase: "unsupported";
        readonly versionMismatch: VersionMismatchDetails;
      };
    } =>
      environment.entry.enabled &&
      environment.connection.phase === "unsupported" &&
      environment.connection.versionMismatch !== undefined &&
      (environment.connection.versionMismatch.outdatedSide === "client" ||
        environment.connection.versionMismatch.outdatedSide === "both"),
  );
  if (clientBlocked.length === 0) return null;

  // Primary environment version mismatch blocks the app immediately.
  if (primaryEnvironmentId !== null) {
    const primaryHit = clientBlocked.find(
      (environment) => environment.environmentId === primaryEnvironmentId,
    );
    if (primaryHit !== undefined) {
      return { hostLabel: primaryHit.label, mismatch: primaryHit.connection.versionMismatch };
    }
  }

  // If every enabled environment is blocked (none usable), force the client update —
  // prioritizing a minimum-version enforcement policy when present.
  const hasUsableEnvironment = environments.some(
    (environment) => environment.entry.enabled && environment.connection.phase !== "unsupported",
  );
  if (!hasUsableEnvironment) {
    const minVersionHit = clientBlocked.find(
      (environment) => environment.connection.versionMismatch.reason === "client_below_min_version",
    );
    const chosen = minVersionHit ?? clientBlocked[0]!;
    return { hostLabel: chosen.label, mismatch: chosen.connection.versionMismatch };
  }
  return null;
}

export type RequiredDesktopUpdateView = {
  readonly reason: DesktopUpdateRequiredReason;
  readonly hostLabel?: string;
  readonly mismatch?: VersionMismatchDetails;
} & (
  | {
      readonly phase: "downloading";
      readonly version: string | null;
      readonly percent: number | null;
    }
  | { readonly phase: "ready"; readonly version: string | null }
  | {
      readonly phase: "manual";
      readonly version: string | null;
    }
  | {
      readonly phase: "failed";
      readonly version: string | null;
      readonly retry: "check" | "download" | "install";
    }
);

/** What the blocking dialog shows for a required update, or null when none is required. */
export function getRequiredDesktopUpdateView(
  state: DesktopUpdateState | null,
  clientMismatch: ClientRequiredVersionMismatch | null = null,
): RequiredDesktopUpdateView | null {
  if (state?.required === true) {
    const reason = state.requiredReason ?? "unsupported";
    const version = getDesktopUpdateDownloadedVersion(state);
    const action = resolveDesktopUpdateButtonAction(state);
    if (action === "install") {
      return state.errorContext === "install" || state.notAppliedVersion === version
        ? { reason, phase: "failed", version, retry: "install" }
        : { reason, phase: "ready", version };
    }
    if (state.status === "downloading") {
      return { reason, phase: "downloading", version, percent: state.downloadPercent };
    }
    // A found update starts downloading on its own, and a check leads to one.
    if (
      state.status === "checking" ||
      (state.status === "available" && state.errorContext === null)
    ) {
      return { reason, phase: "downloading", version, percent: null };
    }
    return {
      reason,
      phase: "failed",
      version,
      retry: action === "download" ? "download" : "check",
    };
  }

  if (clientMismatch === null) return null;
  const { hostLabel, mismatch } = clientMismatch;
  const targetVersion = mismatch.minClientVersion ?? mismatch.serverVersion;
  if (!state || !state.enabled || state.status === "disabled" || state.status === "manual") {
    return {
      reason: "version-mismatch",
      phase: "manual",
      version: targetVersion,
      hostLabel,
      mismatch,
    };
  }
  const downloadedVersion = getDesktopUpdateDownloadedVersion(state);
  const downloadedSatisfiesTarget =
    downloadedVersion !== null &&
    (targetVersion === null || compareSemverVersions(downloadedVersion, targetVersion) >= 0);
  const version = downloadedSatisfiesTarget ? downloadedVersion : targetVersion;
  const action = resolveDesktopUpdateButtonAction(state);
  if (action === "install" && downloadedSatisfiesTarget) {
    return state.errorContext === "install" || state.notAppliedVersion === version
      ? {
          reason: "version-mismatch",
          phase: "failed",
          version,
          retry: "install",
          hostLabel,
          mismatch,
        }
      : { reason: "version-mismatch", phase: "ready", version, hostLabel, mismatch };
  }
  if (state.status === "downloading") {
    return {
      reason: "version-mismatch",
      phase: "downloading",
      version,
      percent: state.downloadPercent,
      hostLabel,
      mismatch,
    };
  }
  if (
    state.status === "checking" ||
    (state.status === "available" && state.errorContext === null)
  ) {
    return {
      reason: "version-mismatch",
      phase: "downloading",
      version,
      percent: null,
      hostLabel,
      mismatch,
    };
  }
  return {
    reason: "version-mismatch",
    phase: "failed",
    version,
    retry: action === "download" ? "download" : "check",
    hostLabel,
    mismatch,
  };
}

export function getDesktopUpdateActionError(
  result: DesktopUpdateActionResult,
  expectedVersion?: string,
  resolve: MessageResolver = mSource,
): string | null {
  if (!result.accepted) {
    return expectedVersion !== undefined && result.state.downloadedVersion !== expectedVersion
      ? getDesktopUpdateButtonTooltip(result.state, resolve)
      : null;
  }
  if (result.completed) return null;
  const message = result.state.message?.trim() ?? "";
  if (message.length > 0) return message;
  return result.failed === true ? resolve(msg("An unexpected error occurred.")) : null;
}

/**
 * macOS can refuse the restart after installUpdate resolves; the desktop then reports it as a
 * later state with errorContext "install". Success quits the app, so this never resolves then.
 */
export async function installDesktopUpdate(
  bridge: Pick<DesktopBridge, "installUpdate" | "onUpdateState">,
  expectedVersion?: string,
  onAccepted?: (result: DesktopUpdateActionResult) => void,
): Promise<DesktopUpdateActionResult> {
  let awaitingFailure = false;
  let reportFailure: (state: DesktopUpdateState) => void = () => {};
  const failure = new Promise<DesktopUpdateState>((resolve) => {
    reportFailure = resolve;
  });
  const unsubscribe = bridge.onUpdateState((state) => {
    if (awaitingFailure && state.errorContext === "install") reportFailure(state);
  });
  try {
    const result = await bridge.installUpdate(expectedVersion);
    if (!result.accepted || result.completed || getDesktopUpdateActionError(result) !== null) {
      return result;
    }
    awaitingFailure = true;
    onAccepted?.(result);
    return { ...result, state: await failure };
  } finally {
    unsubscribe();
  }
}

export function canCheckForUpdate(state: DesktopUpdateState | null): boolean {
  if (!state) return false;
  return (
    state.status !== "checking" && state.status !== "downloading" && state.status !== "disabled"
  );
}

/** `managedDenial` is this machine's policy refusing updates (`managedUpdatesDenial`); it wins. */
export function getDesktopUpdateDisabledReason(
  state: Pick<DesktopUpdateState, "enabled" | "status" | "message"> | null,
  managedDenial?: string,
  resolve: MessageResolver = mSource,
): string | null {
  if (managedDenial !== undefined) return managedDenial;
  if (!state || state.status !== "disabled") return null;
  return (
    state.message?.trim() || resolve(msg("Automatic updates are not available in this build."))
  );
}

export function getDesktopUpdateIdleTooltip(
  state: DesktopUpdateState | null,
  managedDenial?: string,
  resolve: MessageResolver = mSource,
) {
  const disabledReason = getDesktopUpdateDisabledReason(state, managedDenial, resolve);
  if (disabledReason) {
    return { title: resolve(msg("Updates unavailable")), detail: disabledReason };
  }
  return {
    title: resolve(msg("Check for updates")),
    // A failed check leaves no offer to show, so the idle button says why.
    detail: state?.status === "error" ? getDesktopUpdateButtonTooltip(state, resolve) : null,
  };
}
