import type {
  DesktopRuntimeInfo,
  DesktopUpdateReleaseNote,
  DesktopUpdateRequiredReason,
  DesktopUpdateState,
} from "@onicode/contracts";
import { compareSemverVersions, parseSemver } from "@onicode/shared/semver";

function nextStatusAfterDownloadFailure(
  currentState: DesktopUpdateState,
): DesktopUpdateState["status"] {
  return currentState.availableVersion ? "available" : "error";
}

function getCanRetryAfterDownloadFailure(currentState: DesktopUpdateState): boolean {
  return currentState.availableVersion !== null;
}

export function createInitialDesktopUpdateState(
  currentVersion: string,
  runtimeInfo: DesktopRuntimeInfo,
): DesktopUpdateState {
  return {
    enabled: false,
    status: "disabled",
    currentVersion,
    hostArch: runtimeInfo.hostArch,
    appArch: runtimeInfo.appArch,
    runningUnderArm64Translation: runtimeInfo.runningUnderArm64Translation,
    availableVersion: null,
    downloadedVersion: null,
    minimumSupportedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnCheckStart(
  state: DesktopUpdateState,
  checkedAt: string,
): DesktopUpdateState {
  const hasDownloadedUpdate = state.downloadedVersion !== null;
  return {
    ...state,
    status: "checking",
    checkedAt,
    releaseNotes: hasDownloadedUpdate ? state.releaseNotes : [],
    omittedReleaseCount: hasDownloadedUpdate ? state.omittedReleaseCount : 0,
    message: null,
    downloadPercent: hasDownloadedUpdate ? 100 : null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnCheckFailure(
  state: DesktopUpdateState,
  message: string,
  checkedAt: string,
): DesktopUpdateState {
  if (state.downloadedVersion !== null) {
    return {
      ...state,
      status: "downloaded",
      message: null,
      checkedAt,
      downloadPercent: 100,
      errorContext: null,
      canRetry: true,
    };
  }

  return {
    ...state,
    status: "error",
    message,
    checkedAt,
    downloadPercent: null,
    errorContext: "check",
    canRetry: true,
  };
}

/** A feed's `minimumSupportedVersion` makes its update required for every older app. */
export function isUpdateRequired(currentVersion: string, minimumSupportedVersion: unknown) {
  return (
    typeof minimumSupportedVersion === "string" &&
    parseSemver(minimumSupportedVersion) !== null &&
    compareSemverVersions(currentVersion, minimumSupportedVersion) < 0
  );
}

/** An update this run has offered for this long blocks the app as if the feed required it. */
export const DESKTOP_UPDATE_OVERDUE_AFTER_MS = 48 * 60 * 60 * 1000;

function isUpdateOverdue(pendingSince: string | undefined, nowMs: number): boolean {
  const since = pendingSince === undefined ? Number.NaN : Date.parse(pendingSince);
  return Number.isFinite(since) && nowMs - since >= DESKTOP_UPDATE_OVERDUE_AFTER_MS;
}

export function resolveRequiredReason(
  currentVersion: string,
  minimumSupportedVersion: unknown,
  pendingSince: string | undefined,
  nowMs: number,
): DesktopUpdateRequiredReason | null {
  if (isUpdateRequired(currentVersion, minimumSupportedVersion)) return "unsupported";
  return isUpdateOverdue(pendingSince, nowMs) ? "overdue" : null;
}

/** Makes a waiting update required once it is overdue; anything else is returned unchanged. */
export function reduceDesktopUpdateStateOnClock(
  state: DesktopUpdateState,
  nowMs: number,
): DesktopUpdateState {
  if (
    state.required === true ||
    (state.availableVersion === null && state.downloadedVersion === null) ||
    !isUpdateOverdue(state.pendingSince, nowMs)
  ) {
    return state;
  }
  return { ...state, required: true, requiredReason: "overdue" };
}

export function reduceDesktopUpdateStateOnUserAway(
  state: DesktopUpdateState,
  userAway: boolean,
): DesktopUpdateState {
  return (state.userAway ?? false) === userAway ? state : { ...state, userAway };
}

export function reduceDesktopUpdateStateOnUpdateAvailable(
  state: DesktopUpdateState,
  version: string,
  checkedAt: string,
  releaseNotes: ReadonlyArray<DesktopUpdateReleaseNote> = [],
  omittedReleaseCount = 0,
  requiredReason: DesktopUpdateRequiredReason | null = null,
  minimumSupportedVersion: string | null = null,
): DesktopUpdateState {
  const isDownloadedVersion = state.downloadedVersion === version;
  const preserveReleaseNotes = isDownloadedVersion && releaseNotes.length === 0;
  const { required: _required, requiredReason: _requiredReason, ...offer } = state;
  return {
    ...offer,
    ...(requiredReason === null ? {} : { required: true, requiredReason }),
    pendingSince: state.pendingSince ?? checkedAt,
    status: isDownloadedVersion ? "downloaded" : "available",
    availableVersion: version,
    downloadedVersion: isDownloadedVersion ? version : null,
    minimumSupportedVersion,
    releaseNotes: preserveReleaseNotes ? state.releaseNotes : releaseNotes,
    omittedReleaseCount: preserveReleaseNotes ? state.omittedReleaseCount : omittedReleaseCount,
    downloadPercent: isDownloadedVersion ? 100 : null,
    checkedAt,
    message: null,
    errorContext: null,
    canRetry: isDownloadedVersion,
  };
}

export function reduceDesktopUpdateStateOnNoUpdate(
  state: DesktopUpdateState,
  checkedAt: string,
  minimumSupportedVersion?: string | null,
): DesktopUpdateState {
  const nextMinimumSupportedVersion =
    minimumSupportedVersion === undefined
      ? (state.minimumSupportedVersion ?? null)
      : minimumSupportedVersion;
  if (state.downloadedVersion !== null) {
    return {
      ...state,
      status: "downloaded",
      availableVersion: state.downloadedVersion,
      minimumSupportedVersion: nextMinimumSupportedVersion,
      downloadPercent: 100,
      checkedAt,
      message: null,
      errorContext: null,
      canRetry: true,
    };
  }

  const {
    required: _required,
    requiredReason: _requiredReason,
    pendingSince: _pendingSince,
    ...current
  } = state;
  return {
    ...current,
    status: "up-to-date",
    availableVersion: null,
    downloadedVersion: null,
    minimumSupportedVersion: nextMinimumSupportedVersion,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnDownloadStart(
  state: DesktopUpdateState,
): DesktopUpdateState {
  return {
    ...state,
    status: "downloading",
    downloadPercent: 0,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnDownloadFailure(
  state: DesktopUpdateState,
  message: string,
): DesktopUpdateState {
  return {
    ...state,
    status: nextStatusAfterDownloadFailure(state),
    message,
    downloadPercent: null,
    errorContext: "download",
    canRetry: getCanRetryAfterDownloadFailure(state),
  };
}

export function reduceDesktopUpdateStateOnDownloadProgress(
  state: DesktopUpdateState,
  percent: number,
): DesktopUpdateState {
  return {
    ...state,
    status: "downloading",
    downloadPercent: percent,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnDownloadComplete(
  state: DesktopUpdateState,
  version: string,
): DesktopUpdateState {
  return {
    ...state,
    status: "downloaded",
    availableVersion: version,
    downloadedVersion: version,
    downloadPercent: 100,
    message: null,
    errorContext: null,
    canRetry: true,
  };
}

export function reduceDesktopUpdateStateOnDownloadLost(
  state: DesktopUpdateState,
): DesktopUpdateState {
  if (state.downloadedVersion === null) return state;
  return {
    ...state,
    status: "available",
    availableVersion: state.downloadedVersion,
    downloadedVersion: null,
    downloadPercent: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

export function reduceDesktopUpdateStateOnInstallFailure(
  state: DesktopUpdateState,
  message: string,
): DesktopUpdateState {
  return {
    ...state,
    status: "downloaded",
    message,
    errorContext: "install",
    canRetry: true,
  };
}

export interface DesktopUpdateInstallRecord {
  readonly fromVersion: string;
  readonly targetVersion: string;
}

export function resolveNotAppliedInstallVersion(
  record: DesktopUpdateInstallRecord,
  appVersion: string,
): string | null {
  return record.fromVersion === appVersion && record.targetVersion !== appVersion
    ? record.targetVersion
    : null;
}
