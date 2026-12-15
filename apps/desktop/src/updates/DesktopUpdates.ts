import {
  DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  DESKTOP_UPDATE_IN_PROGRESS_TTL_MS,
  type DesktopRuntimeInfo,
  type DesktopUpdateActionResult,
  type DesktopUpdateCheckResult,
  type DesktopUpdateState,
} from "@onicode/contracts";
import { errorTag } from "@onicode/shared/observability";
import { compareSemverVersions } from "@onicode/shared/semver";
import * as HostProcess from "@onicode/shared/HostProcess";
import { normalizeStrictSemver } from "@onicode/shared/versionSync";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m, onLocaleChange } from "../i18n/messages.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";
import { normalizeDesktopUpdateReleaseNotes } from "./releaseNotes.ts";
import {
  createInitialDesktopUpdateState,
  reduceDesktopUpdateStateOnCheckFailure,
  reduceDesktopUpdateStateOnClock,
  reduceDesktopUpdateStateOnCheckStart,
  reduceDesktopUpdateStateOnDownloadComplete,
  reduceDesktopUpdateStateOnDownloadFailure,
  reduceDesktopUpdateStateOnDownloadLost,
  reduceDesktopUpdateStateOnDownloadProgress,
  reduceDesktopUpdateStateOnDownloadStart,
  reduceDesktopUpdateStateOnInstallFailure,
  reduceDesktopUpdateStateOnNoUpdate,
  reduceDesktopUpdateStateOnUpdateAvailable,
  reduceDesktopUpdateStateOnUserAway,
  resolveNotAppliedInstallVersion,
  resolveRequiredReason,
} from "./updateMachine.ts";

const AUTO_UPDATE_STARTUP_DELAY = "15 seconds";
const AUTO_UPDATE_POLL_INTERVAL_MS = Duration.toMillis(Duration.hours(1));
// A failed check is usually a network that is not back yet, so it retries well before the next poll.
const AUTO_UPDATE_RETRY_INTERVAL_MS = Duration.toMillis(Duration.minutes(15));
// Waking or unlocking fires before Wi-Fi reconnects.
const AUTO_UPDATE_WAKE_DELAY_MS = Duration.toMillis(Duration.seconds(30));
// Timers stand still while the machine sleeps, so the poller wakes often and reads the wall clock.
const AUTO_UPDATE_POLL_TICK = "1 minute";
const USER_AWAY_IDLE_SECONDS = 15 * 60;
const UPDATE_CHECK_WAIT = Duration.seconds(90);
const INSTALL_CHECK_FRESH_MS = 60_000;
// The Windows installer can take over a minute to replace the app (Defender scans the payload), and
// an old-version launch in that window is not a failed install.
const INSTALL_APPLY_GRACE_MS = 5 * 60_000;

type UpdateAction = "check" | "download" | "install" | "install-recovery";

/** A retained download whose file is gone. */
interface LostDownload {
  readonly version: string;
  readonly file: string;
}

interface DesktopPreparedUpdateInstallResult extends DesktopUpdateActionResult {
  readonly failed: boolean;
}

const AppUpdateYmlConfig = Schema.Record(Schema.String, Schema.String);
type AppUpdateYmlConfig = typeof AppUpdateYmlConfig.Type;

const UpdateInfo = Schema.Struct({
  version: Schema.String,
  // Malformed notes must not block update-state decoding; normalizeDesktopUpdateReleaseNotes validates separately.
  releaseNotes: Schema.optional(Schema.Unknown),
  releaseDate: Schema.optional(Schema.String),
  // Not electron-updater's own field; a malformed one must not hide the update either.
  minimumSupportedVersion: Schema.optional(Schema.Unknown),
  downloadedFile: Schema.optional(Schema.String),
});

const DownloadProgressInfo = Schema.Struct({
  percent: Schema.Number,
});
export const DESKTOP_UPDATE_INSTALL_RECORD_FILE = "desktop-update-install.json";
const DesktopUpdateInstallRecord = Schema.fromJsonString(
  Schema.Struct({
    fromVersion: Schema.String,
    targetVersion: Schema.String,
    startedAt: Schema.optional(Schema.Number),
  }),
);
const decodeInstallRecord = Schema.decodeUnknownEffect(DesktopUpdateInstallRecord);
const encodeInstallRecord = Schema.encodeEffect(DesktopUpdateInstallRecord);

const decodeAppUpdateYmlConfig = Schema.decodeUnknownEffect(AppUpdateYmlConfig);
const decodeUpdateInfo = Schema.decodeUnknownEffect(UpdateInfo);
const decodeDownloadProgressInfo = Schema.decodeUnknownEffect(DownloadProgressInfo);

function parseFeedMinimumSupportedVersion(raw: unknown): string | null {
  return typeof raw === "string" ? (normalizeStrictSemver(raw) ?? null) : null;
}

function readOptionalMinimumSupportedVersion(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null || typeof raw !== "object") return undefined;
  return parseFeedMinimumSupportedVersion(
    (raw as { readonly minimumSupportedVersion?: unknown }).minimumSupportedVersion,
  );
}

const currentIsoTimestamp = DateTime.now.pipe(Effect.map(DateTime.formatIso));

export class DesktopUpdatePollerError extends Schema.TaggedError<DesktopUpdatePollerError>()(
  "DesktopUpdatePollerError",
  {
    poller: Schema.Literals(["startup", "poll"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop update ${this.poller} poller failed.`;
  }
}

export class DesktopUpdateEventHandlingError extends Schema.TaggedError<DesktopUpdateEventHandlingError>()(
  "DesktopUpdateEventHandlingError",
  {
    event: Schema.Literals(["update-available", "download-progress", "update-downloaded"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to handle desktop update ${this.event} event.`;
  }
}

export class DesktopUpdaterReportedError extends Schema.TaggedError<DesktopUpdaterReportedError>()(
  "DesktopUpdaterReportedError",
  {
    operation: Schema.Literals(["check", "download", "install", "background"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop updater ${this.operation} operation reported an error.`;
  }
}

export class DesktopUpdateUnexpectedActionError extends Schema.TaggedError<DesktopUpdateUnexpectedActionError>()(
  "DesktopUpdateUnexpectedActionError",
  {
    action: Schema.Literals(["download", "install"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop update ${this.action} action failed unexpectedly.`;
  }
}

export class DesktopUpdates extends Context.Service<
  DesktopUpdates,
  {
    readonly getState: Effect.Effect<DesktopUpdateState>;
    readonly isActionActive: Effect.Effect<boolean>;
    readonly isInstallActive: Effect.Effect<boolean>;
    readonly subscribe: Effect.Effect<
      {
        readonly latest: DesktopUpdateState;
        readonly changes: Stream.Stream<DesktopUpdateState>;
      },
      never,
      Scope.Scope
    >;
    readonly emitState: Effect.Effect<void>;
    readonly disabledReason: Effect.Effect<Option.Option<string>>;
    readonly configure: Effect.Effect<void, never, Scope.Scope>;
    readonly check: (reason: string) => Effect.Effect<DesktopUpdateCheckResult>;
    /** Checks, then downloads what it found without holding the caller. */
    readonly checkAndDownload: (reason: string) => Effect.Effect<DesktopUpdateCheckResult>;
    readonly download: Effect.Effect<DesktopUpdateActionResult>;
    readonly install: Effect.Effect<DesktopUpdateActionResult>;
    /** Marks a retained download whose file is gone as lost, so it is downloaded again. */
    readonly forgetLostDownload: Effect.Effect<boolean>;
    /** `pinned` installs exactly `expectedVersion`, without first looking for a newer release. */
    readonly installPrepared: (
      expectedVersion: string,
      options?: { readonly pinned?: boolean },
    ) => Effect.Effect<DesktopPreparedUpdateInstallResult>;
  }
>()("@onicode/desktop/updates/DesktopUpdates") {}

const updaterLogger = DesktopObservability.makeComponentLogger("desktop-updater");
const { logInfo: logUpdaterInfo, logWarning: logUpdaterWarning } = updaterLogger;

// Sentry reads a log's text and the Errors in its cause, never its annotations; the redacted cause
// rides along as an Error so a failed update says why there too.
const logUpdaterError = (
  message: string,
  annotations?: { readonly errorTag?: string; readonly cause?: string } & Record<string, unknown>,
) => {
  if (annotations?.cause === undefined) return updaterLogger.logError(message, annotations);
  const reported = new Error(annotations.cause);
  reported.name = annotations.errorTag ?? "DesktopUpdaterError";
  // The logger's own frames would merge every updater failure into one issue.
  reported.stack = `${reported.name}: ${reported.message}`;
  return updaterLogger.annotate(Effect.logError(message, Cause.fail(reported)), annotations);
};

function redactMessage(message: string): string {
  return (message.split(/[\r\n]/, 1)[0] ?? "")
    .replace(/\b(?:https?|file):\/\/[^\s"'<>]+/gi, "[redacted URL]")
    .replace(/(?:\/Users|\/home)\/[^/\s"'<>]+/g, "~")
    .replace(/\b[A-Z]:\\Users\\[^\\\s"'<>]+/gi, "~")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, "[redacted credential]")
    .replace(
      /\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=].*$/gi,
      "[redacted header]",
    )
    .replace(
      /\b[\w-]*(?:token|password|secret|credential|api[_-]?key)[\w-]*\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "[redacted credential]",
    )
    .slice(0, 512)
    .replace(/\p{Surrogate}$/u, "");
}

function summarizeCause(cause: unknown, depth: number): string {
  if (depth >= 3) return "[truncated cause]";
  if (Cause.isCause(cause)) {
    return cause.reasons
      .slice(0, 3)
      .map((reason) =>
        reason._tag === "Fail"
          ? summarizeCause(reason.error, depth + 1)
          : reason._tag === "Die"
            ? summarizeCause(reason.defect, depth + 1)
            : "Interrupted",
      )
      .join("; ");
  }
  if (typeof cause === "string") return redactMessage(cause);
  if (typeof cause !== "object" || cause === null) return errorTag(cause);

  const error = cause as {
    readonly message?: unknown;
    readonly code?: unknown;
    readonly cause?: unknown;
  };
  const code =
    typeof error.code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/.test(error.code)
      ? ` [${error.code}]`
      : "";
  const message = typeof error.message === "string" ? `: ${redactMessage(error.message)}` : "";
  const nested =
    error.cause === undefined ? "" : `; caused by ${summarizeCause(error.cause, depth + 1)}`;
  return `${errorTag(cause)}${code}${message}${nested}`;
}

export function describeUpdateErrorCause(cause: unknown): string {
  try {
    return summarizeCause(cause, 0)
      .slice(0, 1024)
      .replace(/\p{Surrogate}$/u, "");
  } catch {
    return "UnknownError";
  }
}

function parseAppUpdateYml(raw: string): Effect.Effect<Option.Option<AppUpdateYmlConfig>> {
  const entries: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const match = line.match(/^(\w+):\s*(.+)$/);
    if (match?.[1] && match[2]) {
      entries[match[1]] = match[2].trim();
    }
  }

  return decodeAppUpdateYmlConfig(entries).pipe(
    Effect.map((config) => (config.provider ? Option.some(config) : Option.none())),
    Effect.orElseSucceed(() => Option.none<AppUpdateYmlConfig>()),
  );
}

function createBaseUpdateState(
  disabledReason: Option.Option<string>,
  manualInstall: boolean,
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
): DesktopUpdateState {
  const canCheck = Option.isNone(disabledReason);
  return {
    ...createInitialDesktopUpdateState(environment.appVersion, environment.runtimeInfo),
    enabled: canCheck && !manualInstall,
    status: canCheck ? "idle" : "disabled",
    message: Option.getOrNull(disabledReason),
  };
}

function getCanRetryFromState(state: DesktopUpdateState): boolean {
  return state.availableVersion !== null || state.downloadedVersion !== null;
}

function isOffered(state: DesktopUpdateState): boolean {
  return state.status === "available" || state.status === "manual" || state.status === "downloaded";
}

function shouldBroadcastDownloadProgress(
  currentState: DesktopUpdateState,
  nextPercent: number,
): boolean {
  if (currentState.status !== "downloading") {
    return true;
  }

  const currentPercent = currentState.downloadPercent;
  if (currentPercent === null) {
    return true;
  }

  const previousStep = Math.floor(currentPercent / 10);
  const nextStep = Math.floor(nextPercent / 10);
  return nextStep !== previousStep || nextPercent === 100;
}

function getAutoUpdateDisabledReason(args: {
  policy: DesktopUpdatePolicy.UpdatePolicy;
  isDevelopment: boolean;
  isPackaged: boolean;
  platform: NodeJS.Platform;
  appImage?: string | undefined;
  isDebPackage: boolean;
  manualInstall: boolean;
  disabledByEnv: boolean;
  hasUpdateFeedConfig: boolean;
}): string | null {
  if (args.policy.mode === "off") {
    return args.policy.message ?? "Updates are turned off on this machine.";
  }
  if (!args.hasUpdateFeedConfig) {
    return "Automatic updates are not available because no update feed is configured.";
  }
  if (args.isDevelopment || !args.isPackaged) {
    return "Automatic updates are only available in packaged production builds.";
  }
  if (args.disabledByEnv) {
    return "Automatic updates are disabled by the ONICODE_DISABLE_AUTO_UPDATE setting.";
  }
  if (args.manualInstall) return null;
  if (args.platform === "linux" && !args.appImage && !args.isDebPackage) {
    return m(
      msg(
        "If you extracted an AppImage, point your shortcut to the original AppImage or install the .deb on Ubuntu or Debian. If you used a package manager, update through it.",
      ),
    );
  }
  return null;
}

function isArm64HostRunningIntelBuild(runtimeInfo: DesktopRuntimeInfo): boolean {
  return runtimeInfo.hostArch === "arm64" && runtimeInfo.appArch === "x64";
}

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* DesktopConfig.DesktopConfig;
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
  const desktopState = yield* DesktopState.DesktopState;
  const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const policy = yield* DesktopUpdatePolicy.DesktopUpdatePolicy;
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const scope = yield* Effect.scope;
  // Any user can set the mock flag, so it never replaces an administrator's update source.
  const mockUpdates = config.mockUpdates && policy.message === null;

  const activeUpdateActionRef = yield* Ref.make<Option.Option<UpdateAction>>(Option.none());
  const installRunningBackendsRef = yield* Ref.make<
    ReadonlyArray<DesktopBackendPool.DesktopBackendInstance>
  >([]);
  const finishedUpdateActions = yield* PubSub.unbounded<UpdateAction>();
  const updaterConfiguredRef = yield* Ref.make(false);
  const lastLoggedDownloadMilestoneRef = yield* Ref.make(-1);
  const notAppliedVersionRef = yield* Ref.make(Option.none<string>());
  const pendingInstallVersionRef = yield* Ref.make(Option.none<string>());
  const pendingInstallWaiterRef = yield* Ref.make(Option.none<Fiber.Fiber<void>>());
  const installRecordGenerationRef = yield* Ref.make(0);
  const downloadedFileRef = yield* Ref.make(Option.none<string>());
  const lastCheckFailedRef = yield* Ref.make(false);
  const nextPollAtRef = yield* Ref.make(Number.POSITIVE_INFINITY);
  const downloadCheckRef = yield* Ref.make<{
    version: string;
    checkedAt: number;
  } | null>(null);
  const updateStateRef = yield* Ref.make<DesktopUpdateState>(
    createInitialDesktopUpdateState(environment.appVersion, environment.runtimeInfo),
  );

  const stateChanges = yield* PubSub.sliding<DesktopUpdateState>(16);
  // Serialize writes and publishes against subscription so snapshots cannot overlap the first change.
  const stateMutex = yield* Semaphore.make(1);
  // Serialize install-record file I/O against waiter reads without nesting with stateMutex.
  const installRecordMutex = yield* Semaphore.make(1);

  const emitState = Ref.get(updateStateRef).pipe(
    Effect.flatMap((state) => electronWindow.sendMain(IpcChannels.UPDATE_STATE_CHANNEL, state)),
  );

  const setState = (state: DesktopUpdateState): Effect.Effect<void> =>
    stateMutex
      .withPermits(1)(
        Ref.set(updateStateRef, state).pipe(Effect.andThen(PubSub.publish(stateChanges, state))),
      )
      .pipe(Effect.andThen(emitState));

  // Caller must hold stateMutex.
  const updateStateLocked = (
    f: (state: DesktopUpdateState) => DesktopUpdateState,
  ): Effect.Effect<DesktopUpdateState> =>
    Ref.updateAndGet(updateStateRef, f).pipe(
      Effect.tap((nextState) => PubSub.publish(stateChanges, nextState)),
    );

  const updateState = (
    f: (state: DesktopUpdateState) => DesktopUpdateState,
  ): Effect.Effect<DesktopUpdateState> =>
    stateMutex
      .withPermits(1)(updateStateLocked(f))
      .pipe(Effect.tap(() => emitState));

  const withoutPendingInstallVersion = (state: DesktopUpdateState): DesktopUpdateState => {
    if (state.pendingInstallVersion === undefined) return state;
    const { pendingInstallVersion: _pendingInstallVersion, ...rest } = state;
    return rest;
  };

  // Preserves current install-grace/failure flags when restoring a pre-action snapshot.
  const withInstallFlags = (
    snapshot: DesktopUpdateState,
    current: DesktopUpdateState,
  ): DesktopUpdateState => {
    const {
      notAppliedVersion: _notAppliedVersion,
      pendingInstallVersion: _pendingInstallVersion,
      ...rest
    } = snapshot;
    return {
      ...rest,
      ...(current.notAppliedVersion === undefined
        ? {}
        : { notAppliedVersion: current.notAppliedVersion }),
      ...(current.pendingInstallVersion === undefined
        ? {}
        : { pendingInstallVersion: current.pendingInstallVersion }),
    };
  };

  const appUpdateYmlConfig = yield* fileSystem
    .readFileString(environment.appUpdateYmlPath, "utf-8")
    .pipe(
      Effect.option,
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(Option.none<AppUpdateYmlConfig>()),
          onSome: parseAppUpdateYml,
        }),
      ),
    );

  // electron-updater uses this marker to install .deb updates with dpkg.
  const isDebPackage =
    environment.platform === "linux" && environment.isPackaged
      ? yield* fileSystem
          .readFileString(environment.path.join(environment.resourcesPath, "package-type"))
          .pipe(
            Effect.map((packageType) => packageType.trim() === "deb"),
            Effect.orElseSucceed(() => false),
          )
      : false;

  const officialFeed = Option.exists(
    appUpdateYmlConfig,
    (feed) =>
      feed.provider === "generic" &&
      typeof feed.url === "string" &&
      feed.url.startsWith(
        "https://updates.jmango360.dev/feeds/59625ece-aea5-49b4-8978-1f045f907d92/",
      ),
  );
  // AUR also unpacks AppImages. Leave system-owned copies to their package manager.
  const userId = yield* HostProcess.UserId;
  const manualInstall =
    (mockUpdates || officialFeed) &&
    environment.platform === "linux" &&
    environment.isPackaged &&
    !isDebPackage &&
    Option.isNone(config.appImagePath) &&
    policy.message === null &&
    policy.feedUrl === undefined &&
    userId !== undefined &&
    userId !== 0 &&
    (yield* fileSystem.stat(environment.path.join(environment.resourcesPath, "..", "AppRun")).pipe(
      Effect.map((info) => info.type === "File" && Option.contains(info.uid, userId)),
      Effect.orElseSucceed(() => false),
    ));

  const resolveDisabledReason = Effect.sync(() =>
    Option.fromNullishOr(
      getAutoUpdateDisabledReason({
        policy,
        isDevelopment: environment.isDevelopment,
        isPackaged: environment.isPackaged,
        platform: environment.platform,
        appImage: Option.getOrUndefined(config.appImagePath),
        isDebPackage,
        manualInstall,
        disabledByEnv: config.disableAutoUpdate,
        hasUpdateFeedConfig:
          Option.isSome(appUpdateYmlConfig) || mockUpdates || policy.feedUrl !== undefined,
      }),
    ),
  );

  const activeUpdateAction = Ref.get(activeUpdateActionRef);

  const tryStartUpdateAction = (action: UpdateAction): Effect.Effect<boolean> =>
    Ref.modify(activeUpdateActionRef, (activeAction) =>
      Option.isSome(activeAction) ? [false, activeAction] : [true, Option.some(action)],
    );

  const finishUpdateAction = (action: UpdateAction): Effect.Effect<void> =>
    Ref.modify(activeUpdateActionRef, (activeAction) => {
      const finished = Option.isSome(activeAction) && activeAction.value === action;
      return [finished, finished ? Option.none() : activeAction] as const;
    }).pipe(
      Effect.flatMap((finished) =>
        finished ? PubSub.publish(finishedUpdateActions, action).pipe(Effect.asVoid) : Effect.void,
      ),
    );

  // Re-runs admit after each finished action, so a caller waiting on a check decides on its result.
  const admitAfterCheck = Effect.fn("desktop.updates.admitAfterCheck")(function* (
    admit: Effect.Effect<"admitted" | "refused" | "wait-for-check">,
  ) {
    const actionCompletions = yield* PubSub.subscribe(finishedUpdateActions);
    let admission = yield* stateMutex.withPermits(1)(admit);
    while (admission === "wait-for-check") {
      const finishedAction = yield* PubSub.take(actionCompletions).pipe(
        Effect.timeoutOption(UPDATE_CHECK_WAIT),
      );
      admission = Option.isNone(finishedAction)
        ? "refused"
        : yield* stateMutex.withPermits(1)(admit);
    }
    return admission;
  });

  const checkForUpdates = Effect.fn("desktop.updates.checkForUpdates")(function* (reason: string) {
    yield* Effect.annotateCurrentSpan({ reason });
    if (yield* Ref.get(desktopState.quitting)) return false;
    if (!(yield* Ref.get(updaterConfiguredRef))) return false;

    const state = yield* Ref.get(updateStateRef);
    if (state.status === "downloading") {
      yield* logUpdaterInfo("skipping update check while update is active", {
        reason,
        status: state.status,
      });
      return false;
    }

    if (!(yield* tryStartUpdateAction("check"))) {
      yield* logUpdaterInfo("skipping update check while another update action runs", { reason });
      return false;
    }

    return yield* Effect.gen(function* () {
      // An offer stays on screen while re-checking, so finding it again changes nothing.
      if (!isOffered(state)) {
        const checkedAt = yield* currentIsoTimestamp;
        yield* updateState((current) => reduceDesktopUpdateStateOnCheckStart(current, checkedAt));
      }
      yield* logUpdaterInfo("checking for updates", { reason });
      yield* Ref.set(downloadCheckRef, null);

      return yield* electronUpdater.checkForUpdates(manualInstall).pipe(
        Effect.andThen(Ref.set(lastCheckFailedRef, false)),
        Effect.as(true),
        Effect.catchTags({
          ElectronUpdaterCheckForUpdatesError: Effect.fn(
            "desktop.updates.handleCheckForUpdatesFailure",
          )(function* (error) {
            yield* Ref.set(lastCheckFailedRef, true);
            const failedAt = yield* currentIsoTimestamp;
            yield* updateState((current) =>
              // A failed check does not withdraw the offer an earlier check found.
              current.status === "available" || current.status === "manual"
                ? { ...current, checkedAt: failedAt }
                : reduceDesktopUpdateStateOnCheckFailure(current, error.message, failedAt),
            );
            yield* logUpdaterError(error.message, {
              errorTag: error._tag,
              cause: describeUpdateErrorCause(error.cause),
              channel: error.channel,
            });
            return true;
          }),
        }),
      );
    }).pipe(
      Effect.onInterrupt(() =>
        updateState((current) => withInstallFlags(state, current)).pipe(Effect.asVoid),
      ),
      Effect.ensuring(finishUpdateAction("check")),
    );
  });

  // Holds stateMutex. Forgets the download `lost` names, if it is still the retained one.
  const dropLostDownload = Effect.fn("desktop.updates.dropLostDownload")(function* (
    lost: LostDownload,
  ) {
    const current = yield* Ref.get(updateStateRef);
    if (
      current.downloadedVersion !== lost.version ||
      Option.getOrNull(yield* Ref.get(downloadedFileRef)) !== lost.file
    ) {
      return false;
    }
    const next = reduceDesktopUpdateStateOnDownloadLost(current);
    yield* Ref.set(downloadedFileRef, Option.none());
    yield* Ref.set(updateStateRef, next);
    yield* PubSub.publish(stateChanges, next);
    return true;
  });

  const announceLostDownload = (version: string) =>
    emitState.pipe(
      Effect.andThen(
        logUpdaterWarning("the downloaded update file is gone; it will be downloaded again", {
          version,
        }),
      ),
    );

  const failDownload = Effect.fn("desktop.updates.failDownload")(function* (message: string) {
    yield* updateState((current) => reduceDesktopUpdateStateOnDownloadFailure(current, message));
    yield* logUpdaterWarning(message);
  });

  // Install refreshes before downloading, and a second check could pick a stale, older release.
  // With `lost`, the download it names is forgotten only once this download holds the action.
  const downloadAvailableUpdate = Effect.fn("desktop.updates.downloadAvailableUpdate")(function* (
    refresh: boolean,
    lost?: LostDownload,
    minimumVersion?: string,
  ) {
    let forgot = false;
    const admission = yield* Effect.scoped(
      admitAfterCheck(
        Effect.gen(function* () {
          const state = yield* Ref.get(updateStateRef);
          const retainedLost =
            lost !== undefined &&
            state.downloadedVersion === lost.version &&
            Option.getOrNull(yield* Ref.get(downloadedFileRef)) === lost.file
              ? lost
              : undefined;
          if (
            !state.enabled ||
            !(yield* Ref.get(updaterConfiguredRef)) ||
            (state.status !== "available" && retainedLost === undefined)
          ) {
            return "refused" as const;
          }
          const activeAction = yield* Ref.get(activeUpdateActionRef);
          if (Option.isSome(activeAction)) {
            return activeAction.value === "check"
              ? ("wait-for-check" as const)
              : ("refused" as const);
          }
          if (!(yield* tryStartUpdateAction("download"))) return "refused" as const;
          if (retainedLost !== undefined) forgot = yield* dropLostDownload(retainedLost);
          return "admitted" as const;
        }),
      ),
    );
    if (admission === "refused") {
      return { accepted: false, completed: false };
    }

    const offered = yield* Ref.get(updateStateRef);
    let state = offered;
    return yield* Effect.gen(function* () {
      if (forgot && lost !== undefined) yield* announceLostDownload(lost.version);
      if (refresh) {
        // electron-updater downloads what its last check found, which can be hours old.
        yield* logUpdaterInfo("checking for updates", { reason: "download" });
        yield* Ref.set(downloadCheckRef, null);
        const checked = yield* electronUpdater.checkForUpdates(false).pipe(
          Effect.as(true),
          // A failed check keeps electron-updater's earlier result, so the known offer still downloads.
          Effect.catchTags({
            ElectronUpdaterCheckForUpdatesError: (error) =>
              logUpdaterWarning(error.message, {
                errorTag: error._tag,
                cause: describeUpdateErrorCause(error.cause),
              }).pipe(Effect.as(false)),
          }),
        );
        if (checked) {
          const current = yield* Ref.get(updateStateRef);
          if (current.status === "available" && current.availableVersion !== null) {
            yield* Ref.set(downloadCheckRef, {
              version: current.availableVersion,
              checkedAt: DateTime.toEpochMillis(yield* DateTime.now),
            });
          }
        }
        // That earlier result can be older than the version a recovery must restore.
        if (!checked && minimumVersion !== undefined) {
          yield* failDownload(`Could not check for ${minimumVersion} again.`);
          return { accepted: true, completed: false };
        }
      }
      state = yield* Ref.get(updateStateRef);
      if (
        minimumVersion !== undefined &&
        (state.status !== "available" ||
          state.availableVersion === null ||
          compareSemverVersions(state.availableVersion, minimumVersion) < 0)
      ) {
        yield* failDownload(`The update feed no longer offers ${minimumVersion}.`);
        return { accepted: true, completed: false };
      }
      if (state.status !== "available") {
        return { accepted: true, completed: false };
      }
      yield* setState(reduceDesktopUpdateStateOnDownloadStart(state));
      yield* electronUpdater.setDisableDifferentialDownload(
        isArm64HostRunningIntelBuild(environment.runtimeInfo),
      );
      yield* logUpdaterInfo("downloading update");
      yield* electronUpdater.downloadUpdate;
      return { accepted: true, completed: true };
    }).pipe(
      Effect.catchTags({
        ElectronUpdaterDownloadUpdateError: Effect.fn("desktop.updates.handleDownloadFailure")(
          function* (error) {
            const cause = describeUpdateErrorCause(error.cause);
            yield* updateState((current) =>
              reduceDesktopUpdateStateOnDownloadFailure(current, `${error.message} ${cause}`),
            );
            yield* logUpdaterError(error.message, {
              errorTag: error._tag,
              cause,
              channel: error.channel,
            });
            return { accepted: true, completed: false };
          },
        ),
      }),
      Effect.onInterrupt(() =>
        updateState((current) =>
          current.status === "downloading" ? withInstallFlags(state, current) : current,
        ).pipe(Effect.asVoid),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        const error = new DesktopUpdateUnexpectedActionError({ action: "download", cause });
        return Effect.gen(function* () {
          yield* updateState((current) =>
            reduceDesktopUpdateStateOnDownloadFailure(current, error.message),
          );
          yield* logUpdaterError(error.message, {
            errorTag: error._tag,
            cause: describeUpdateErrorCause(error.cause),
            action: error.action,
          });
          return { accepted: true, completed: false };
        });
      }),
      Effect.ensuring(finishUpdateAction("download")),
    );
  });

  const runtimeDir = environment.path.join(environment.baseDir, "runtime");
  const installRecordPath = environment.path.join(runtimeDir, DESKTOP_UPDATE_INSTALL_RECORD_FILE);
  const updateInProgressMarkerPath = environment.path.join(
    runtimeDir,
    DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  );
  const encodeUpdateMarker = Schema.encodeEffect(
    Schema.fromJsonString(Schema.Struct({ startedAt: Schema.Number, expiresAt: Schema.Number })),
  );
  const updateInProgressTempPath = `${updateInProgressMarkerPath}.tmp`;
  const writeUpdateInProgressMarker = Effect.gen(function* () {
    const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
    const contents = yield* encodeUpdateMarker({
      startedAt,
      expiresAt: startedAt + DESKTOP_UPDATE_IN_PROGRESS_TTL_MS,
    });
    yield* fileSystem.makeDirectory(runtimeDir, { recursive: true });
    yield* fileSystem.writeFileString(updateInProgressTempPath, contents);
    yield* fileSystem.rename(updateInProgressTempPath, updateInProgressMarkerPath);
  }).pipe(
    Effect.ensuring(
      fileSystem.remove(updateInProgressTempPath, { force: true }).pipe(Effect.ignore),
    ),
    Effect.catch((error) =>
      logUpdaterWarning("Could not write the update-in-progress marker.", { errorTag: error._tag }),
    ),
  );
  // Failed or interrupted installs leave no replacement backend to clear it.
  const removeUpdateInProgressMarker = fileSystem
    .remove(updateInProgressMarkerPath, { force: true })
    .pipe(Effect.ignore);
  const writeInstallRecord = (targetVersion: string) =>
    installRecordMutex
      .withPermits(1)(
        DateTime.now.pipe(
          Effect.flatMap((now) =>
            encodeInstallRecord({
              fromVersion: environment.appVersion,
              targetVersion,
              startedAt: DateTime.toEpochMillis(now),
            }),
          ),
          Effect.flatMap((text) =>
            fileSystem
              .makeDirectory(runtimeDir, { recursive: true })
              .pipe(
                Effect.andThen(fileSystem.writeFileString(installRecordPath, text)),
                Effect.andThen(
                  Ref.update(installRecordGenerationRef, (generation) => generation + 1),
                ),
              ),
          ),
        ),
      )
      .pipe(
        Effect.catch((error) =>
          logUpdaterWarning("Could not record the update install.", { errorTag: error._tag }),
        ),
      );
  const removeInstallRecord = fileSystem
    .remove(installRecordPath, { force: true })
    .pipe(Effect.ignore);

  // Caller must hold installRecordMutex.
  const readNotAppliedInstallLocked = Effect.fn("desktop.updates.readNotAppliedInstall")(function* (
    cleanupStale: boolean,
  ) {
    const record = yield* fileSystem
      .readFileString(installRecordPath)
      .pipe(Effect.flatMap(decodeInstallRecord), Effect.option);
    const version = Option.flatMap(record, (value) =>
      Option.fromNullishOr(resolveNotAppliedInstallVersion(value, environment.appVersion)),
    );
    if (Option.isNone(record) || Option.isNone(version)) {
      if (cleanupStale) yield* removeInstallRecord;
      return { version, pendingMs: 0 };
    }
    const { startedAt } = record.value;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const pendingMs =
      startedAt === undefined || !Number.isFinite(startedAt)
        ? 0
        : Math.min(INSTALL_APPLY_GRACE_MS, Math.max(0, startedAt + INSTALL_APPLY_GRACE_MS - now));
    return { version, pendingMs };
  });
  const logNotAppliedInstall = (version: string) =>
    logUpdaterWarning("the last update install did not apply", {
      version: environment.appVersion,
      targetVersion: version,
    });
  const flagNotAppliedInstall = (version: string) =>
    Ref.set(notAppliedVersionRef, Option.some(version)).pipe(
      Effect.andThen(logNotAppliedInstall(version)),
    );

  const baseUpdateState = (disabledReason: Option.Option<string>) =>
    Effect.all([Ref.get(notAppliedVersionRef), Ref.get(pendingInstallVersionRef)]).pipe(
      Effect.map(([notAppliedVersion, pendingInstallVersion]) => ({
        ...createBaseUpdateState(disabledReason, manualInstall, environment),
        ...Option.match(notAppliedVersion, {
          onNone: () => ({}),
          onSome: (version) => ({ notAppliedVersion: version }),
        }),
        ...Option.match(pendingInstallVersion, {
          onNone: () => ({}),
          onSome: (version) => ({ pendingInstallVersion: version }),
        }),
      })),
    );

  const waitForPendingInstall = Effect.fn("desktop.updates.waitForPendingInstall")(function* (
    initialPendingMs: number,
  ) {
    let sleepMs = initialPendingMs;
    while (true) {
      if (sleepMs > 0) {
        yield* Effect.sleep(Duration.millis(sleepMs));
      }
      const { generation, version, pendingMs } = yield* installRecordMutex.withPermits(1)(
        Effect.gen(function* () {
          const result = yield* readNotAppliedInstallLocked(false);
          const generation = yield* Ref.get(installRecordGenerationRef);
          return { ...result, generation };
        }),
      );
      const outcome = yield* stateMutex.withPermits(1)(
        Effect.gen(function* () {
          // A concurrent local install wrote or removed the record; re-read instead of publishing stale state.
          if ((yield* Ref.get(installRecordGenerationRef)) !== generation) {
            return "retry" as const;
          }
          if (Option.isNone(version)) {
            yield* Ref.set(pendingInstallVersionRef, Option.none());
            yield* updateStateLocked(withoutPendingInstallVersion);
            return "done" as const;
          }
          if (pendingMs > 0) {
            yield* Ref.set(pendingInstallVersionRef, version);
            yield* updateStateLocked((state) => ({
              ...state,
              pendingInstallVersion: version.value,
            }));
            return "wait" as const;
          }
          yield* Ref.set(pendingInstallVersionRef, Option.none());
          yield* Ref.set(notAppliedVersionRef, version);
          yield* updateStateLocked((state) => ({
            ...withoutPendingInstallVersion(state),
            notAppliedVersion: version.value,
          }));
          return "not-applied" as const;
        }),
      );
      if (outcome === "retry") {
        sleepMs = 0;
        continue;
      }
      if (outcome === "not-applied" && Option.isSome(version)) {
        yield* logNotAppliedInstall(version.value);
      }
      yield* emitState;
      if (outcome === "wait") {
        sleepMs = pendingMs;
        continue;
      }
      return;
    }
  });

  const clearPendingInstallRecord = Effect.fn("desktop.updates.clearPendingInstallRecord")(
    function* (publishState: boolean) {
      const waiter = yield* Ref.getAndSet(pendingInstallWaiterRef, Option.none());
      if (Option.isSome(waiter)) yield* Fiber.interrupt(waiter.value);
      yield* installRecordMutex.withPermits(1)(
        removeInstallRecord.pipe(
          Effect.andThen(Ref.update(installRecordGenerationRef, (generation) => generation + 1)),
        ),
      );
      const changed = yield* stateMutex.withPermits(1)(
        Effect.gen(function* () {
          yield* Ref.set(pendingInstallVersionRef, Option.none());
          if (!publishState) return false;
          const current = yield* Ref.get(updateStateRef);
          const next = withoutPendingInstallVersion(current);
          if (next === current) return false;
          yield* Ref.set(updateStateRef, next);
          yield* PubSub.publish(stateChanges, next);
          return true;
        }),
      );
      if (changed) yield* emitState;
    },
  );

  const resetInstallAction = Effect.all(
    [
      finishUpdateAction("install"),
      Ref.set(desktopState.quitting, false),
      Ref.set(installRunningBackendsRef, []),
      removeUpdateInProgressMarker,
      clearPendingInstallRecord(true),
    ],
    { discard: true },
  );

  const recoverFailedInstall = Effect.fn("desktop.updates.recoverFailedInstall")(function* (
    message: string,
  ) {
    const ownsRecovery = yield* Ref.modify(activeUpdateActionRef, (activeAction) =>
      Option.isSome(activeAction) && activeAction.value === "install"
        ? ([true, Option.some<UpdateAction>("install-recovery")] as const)
        : ([false, activeAction] as const),
    );
    if (!ownsRecovery) return;

    yield* Ref.set(desktopState.quitting, false);
    yield* removeUpdateInProgressMarker;
    yield* clearPendingInstallRecord(false);
    yield* Effect.gen(function* () {
      const runningInstances = yield* Ref.getAndSet(installRunningBackendsRef, []);
      const instances = (yield* pool.list).filter((instance) =>
        runningInstances.includes(instance),
      );
      const restartExit = yield* Effect.forEach(instances, (instance) => instance.start, {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.exit);
      yield* updateState((current) =>
        reduceDesktopUpdateStateOnInstallFailure(withoutPendingInstallVersion(current), message),
      );
      if (Exit.isFailure(restartExit)) {
        yield* logUpdaterError("Desktop update install recovery could not restart every backend.");
      }
    }).pipe(
      Effect.catchCause(() =>
        logUpdaterError("Desktop update install recovery failed unexpectedly."),
      ),
      Effect.ensuring(finishUpdateAction("install-recovery")),
    );
  });

  let preparingInstall: { error: Option.Option<unknown> } | undefined;
  const installDownloadedUpdate = (expectedVersion?: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const admission = yield* admitAfterCheck(
          Effect.gen(function* () {
            const state = yield* Ref.get(updateStateRef);
            const activeAction = yield* Ref.get(activeUpdateActionRef);
            const hasExpectedDownload =
              state.downloadedVersion !== null &&
              (expectedVersion === undefined || state.downloadedVersion === expectedVersion);
            if (
              (yield* Ref.get(desktopState.quitting)) ||
              !(yield* Ref.get(updaterConfiguredRef)) ||
              !state.enabled ||
              !hasExpectedDownload
            ) {
              return "refused" as const;
            }
            if (Option.isSome(activeAction)) {
              return activeAction.value === "check"
                ? ("wait-for-check" as const)
                : ("refused" as const);
            }
            const hasInstallableDownload =
              state.status === "downloaded" ||
              (state.status === "error" &&
                (state.errorContext === null || state.errorContext === "install"));
            if (!hasInstallableDownload) return "refused" as const;
            return (yield* tryStartUpdateAction("install"))
              ? ("admitted" as const)
              : ("refused" as const);
          }),
        );
        if (admission === "refused") {
          return { accepted: false, completed: false, failed: false };
        }

        yield* Ref.set(desktopState.quitting, true);
        yield* Ref.set(installRunningBackendsRef, []);

        return yield* Effect.gen(function* () {
          yield* writeUpdateInProgressMarker;
          const { downloadedVersion } = yield* Ref.get(updateStateRef);
          if (downloadedVersion !== null) yield* writeInstallRecord(downloadedVersion);
          // Stop pooled backends and SSH tunnels before quitAndInstall can outrun their scope finalizers.
          const instances = yield* pool.list;
          // stop clears desiredRunning, so retain the recovery set beforehand.
          const runningInstances = yield* Effect.filter(instances, (instance) =>
            instance.snapshot.pipe(Effect.map((snapshot) => snapshot.desiredRunning)),
          );
          yield* Ref.set(installRunningBackendsRef, runningInstances);
          // Finish stopping the backends even when native staging fails. Recovery restarts them.
          const preparation = { error: Option.none<unknown>() };
          preparingInstall = preparation;
          const [prepared] = yield* Effect.all(
            [
              Effect.exit(electronUpdater.prepareInstall),
              Effect.forEach(
                instances,
                (instance) =>
                  instance.stop({ timeout: DesktopBackendManager.BACKEND_QUIT_STOP_TIMEOUT }),
                { concurrency: "unbounded" },
              ),
              sshEnvironment.closeAllTunnels,
            ],
            { concurrency: "unbounded" },
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                preparingInstall = undefined;
              }),
            ),
          );
          yield* prepared;
          if (Option.isSome(preparation.error)) {
            yield* handleUpdaterError(preparation.error.value);
            return { accepted: true, completed: false, failed: true };
          }
          yield* electronUpdater.quitAndInstall({
            isSilent: true,
            isForceRunAfter: true,
          });
          return { accepted: true, completed: false, failed: false };
        }).pipe(
          Effect.catchTags({
            ElectronUpdaterQuitAndInstallError: Effect.fn("desktop.updates.handleInstallFailure")(
              function* (error) {
                yield* recoverFailedInstall(error.message);
                yield* logUpdaterError(error.message, {
                  errorTag: error._tag,
                  cause: describeUpdateErrorCause(error.cause),
                  channel: error.channel,
                  isSilent: error.isSilent,
                  isForceRunAfter: error.isForceRunAfter,
                });
                return { accepted: true, completed: false, failed: true };
              },
            ),
          }),
          Effect.onInterrupt(() => resetInstallAction),
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              if (Cause.hasInterruptsOnly(cause)) {
                return yield* Effect.failCause(cause);
              }
              const error = new DesktopUpdateUnexpectedActionError({ action: "install", cause });
              yield* recoverFailedInstall(error.message);
              yield* logUpdaterError(error.message, {
                errorTag: error._tag,
                cause: describeUpdateErrorCause(error.cause),
                action: error.action,
              });
              return { accepted: true, completed: false, failed: true };
            }),
          ),
        );
      }),
    ).pipe(Effect.withSpan("desktop.updates.installDownloadedUpdate"));

  const downloadedFileMissing = Ref.get(downloadedFileRef).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(false),
        onSome: (path) =>
          fileSystem.exists(path).pipe(
            Effect.map((exists) => !exists),
            Effect.orElseSucceed(() => false),
          ),
      }),
    ),
  );

  const lostDownload = Effect.gen(function* () {
    const file = Option.getOrNull(yield* Ref.get(downloadedFileRef));
    const version = (yield* Ref.get(updateStateRef)).downloadedVersion;
    if (file === null || version === null || !(yield* downloadedFileMissing)) return undefined;
    return { version, file } satisfies LostDownload;
  });

  const forgetLostDownload = Effect.gen(function* () {
    if (Option.isSome(yield* activeUpdateAction)) return false;
    const lost = yield* lostDownload;
    if (lost === undefined) return false;
    // The existence check is async: a download, check or install may have started meanwhile.
    const forgotten = yield* stateMutex.withPermits(1)(
      Effect.gen(function* () {
        if (Option.isSome(yield* activeUpdateAction)) return false;
        return yield* dropLostDownload(lost);
      }),
    );
    if (!forgotten) return false;
    yield* announceLostDownload(lost.version);
    return true;
  }).pipe(Effect.withSpan("desktop.updates.forgetLostDownload"));

  const installWithExpectedVersion = Effect.fn("desktop.updates.install")(function* (
    expectedVersion?: string,
    pinned = false,
  ) {
    if (yield* Ref.get(desktopState.quitting)) {
      return {
        accepted: false,
        completed: false,
        failed: false,
        state: yield* Ref.get(updateStateRef),
      };
    }
    let installVersion = expectedVersion;
    const retained = yield* Ref.get(updateStateRef);
    const retainedVersion = retained.downloadedVersion;
    const check = yield* Ref.get(downloadCheckRef);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const freshlyChecked =
      retained.status === "downloaded" &&
      check !== null &&
      check.version === retainedVersion &&
      now >= check.checkedAt &&
      now - check.checkedAt < INSTALL_CHECK_FRESH_MS;
    const retainsExpectedDownload =
      retainedVersion !== null &&
      (expectedVersion === undefined || retainedVersion === expectedVersion);
    // A cache cleaner can delete the archive; Squirrel.Mac would then fail every install attempt.
    const lost = retainsExpectedDownload ? yield* lostDownload : undefined;
    if (lost !== undefined) {
      // A pinned install is a remote commit with a short deadline; its prepare step downloads.
      if (pinned) {
        yield* forgetLostDownload;
        return {
          accepted: false,
          completed: false,
          failed: true,
          state: {
            ...(yield* Ref.get(updateStateRef)),
            message: "The downloaded update file is gone. Update again to download it.",
          },
        };
      }
      const download = yield* downloadAvailableUpdate(true, lost, lost.version);
      if (!download.completed) {
        return {
          accepted: download.accepted,
          completed: false,
          failed: download.accepted,
          state: yield* Ref.get(updateStateRef),
        };
      }
      if (expectedVersion !== undefined) {
        installVersion = (yield* Ref.get(updateStateRef)).downloadedVersion ?? expectedVersion;
      }
    } else if (
      // A download can be hours old: a release published since replaces it before restarting.
      !pinned &&
      retainsExpectedDownload &&
      !freshlyChecked &&
      (yield* checkForUpdates("install")) &&
      (yield* Ref.get(updateStateRef)).status === "available"
    ) {
      const refreshed = yield* Ref.get(updateStateRef);
      // electron-updater compares a stale feed with the running build, not the retained download.
      if (
        refreshed.availableVersion === null ||
        compareSemverVersions(refreshed.availableVersion, retainedVersion) <= 0
      ) {
        yield* updateState((current) => withInstallFlags(retained, current));
      } else {
        const download = yield* downloadAvailableUpdate(false);
        if (!download.completed) {
          return {
            accepted: download.accepted,
            completed: false,
            failed: download.accepted,
            state: yield* Ref.get(updateStateRef),
          };
        }
        if (expectedVersion !== undefined) {
          installVersion = (yield* Ref.get(updateStateRef)).downloadedVersion ?? expectedVersion;
        }
      }
    }
    const result = yield* installDownloadedUpdate(installVersion);
    return {
      accepted: result.accepted,
      completed: result.completed,
      failed: result.failed,
      state: yield* Ref.get(updateStateRef),
    };
  });

  // Unattended checks fetch what they find, so an offer always installs with one restart. Not from
  // the update-available event: installs and remote updates check too, then run their own download.
  const downloadFoundUpdate = downloadAvailableUpdate(false).pipe(Effect.asVoid);

  const nowMs = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));

  const pollForUpdates = Effect.fn("desktop.updates.poll")(function* (poller: "startup" | "poll") {
    yield* Ref.set(lastCheckFailedRef, false);
    yield* checkForUpdates(poller);
    const failed = yield* Ref.get(lastCheckFailedRef);
    yield* Ref.set(
      nextPollAtRef,
      (yield* nowMs) + (failed ? AUTO_UPDATE_RETRY_INTERVAL_MS : AUTO_UPDATE_POLL_INTERVAL_MS),
    );
    if (!failed) yield* downloadFoundUpdate;
  });

  const reportPollerFailure = (poller: "startup" | "poll") => (cause: Cause.Cause<unknown>) => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.void;
    const error = new DesktopUpdatePollerError({ poller, cause });
    return logUpdaterError(error.message, {
      errorTag: error._tag,
      cause: describeUpdateErrorCause(error.cause),
      poller: error.poller,
    });
  };

  const setUserAway = (userAway: boolean) =>
    Ref.get(updateStateRef).pipe(
      Effect.flatMap((state) => {
        const next = reduceDesktopUpdateStateOnUserAway(state, userAway);
        return next === state ? Effect.void : setState(next);
      }),
    );

  // Each tick reads presence and the wall clock: away and overdue drive the renderer's restarts.
  const tick = Effect.gen(function* () {
    const now = yield* nowMs;
    const idleState = yield* powerMonitor.getSystemIdleState(USER_AWAY_IDLE_SECONDS);
    const state = yield* Ref.get(updateStateRef);
    const next = reduceDesktopUpdateStateOnClock(
      reduceDesktopUpdateStateOnUserAway(state, idleState === "idle" || idleState === "locked"),
      now,
    );
    if (next !== state) yield* setState(next);
    if (next.required === true && state.required !== true) {
      yield* logUpdaterInfo("a waiting update is overdue", {
        version: next.downloadedVersion ?? next.availableVersion,
      });
    }
    if (now >= (yield* Ref.get(nextPollAtRef))) yield* pollForUpdates("poll");
  });

  const requestWakeCheck = Effect.gen(function* () {
    const dueAt = (yield* nowMs) + AUTO_UPDATE_WAKE_DELAY_MS;
    yield* Ref.update(nextPollAtRef, (next) => Math.min(next, dueAt));
  });

  const startUpdatePollers: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
    yield* Effect.sleep(AUTO_UPDATE_STARTUP_DELAY).pipe(
      Effect.andThen(pollForUpdates("startup")),
      Effect.catchCause(reportPollerFailure("startup")),
      Effect.forkScoped,
    );
    yield* Effect.sleep(AUTO_UPDATE_POLL_TICK).pipe(
      Effect.andThen(tick),
      Effect.forever,
      Effect.catchCause(reportPollerFailure("poll")),
      Effect.forkScoped,
    );
  }).pipe(Effect.withSpan("desktop.updates.startPollers"));

  const handleUpdateAvailable = Effect.fn("desktop.updates.handleUpdateAvailable")(function* (
    raw: unknown,
  ) {
    yield* decodeUpdateInfo(raw).pipe(
      Effect.flatMap(
        Effect.fn("desktop.updates.applyUpdateAvailable")(function* (info) {
          const state = yield* Ref.get(updateStateRef);
          const minimumSupportedVersion = parseFeedMinimumSupportedVersion(
            info.minimumSupportedVersion,
          );
          const requiredReason = resolveRequiredReason(
            environment.appVersion,
            minimumSupportedVersion,
            state.pendingSince,
            yield* nowMs,
          );
          if (
            isOffered(state) &&
            state.availableVersion === info.version &&
            (state.requiredReason ?? null) === requiredReason &&
            (state.minimumSupportedVersion ?? null) === minimumSupportedVersion
          ) {
            return;
          }

          const checkedAt = yield* currentIsoTimestamp;
          if (manualInstall) {
            if (compareSemverVersions(info.version, environment.appVersion) <= 0) return;
            yield* setState({
              ...reduceDesktopUpdateStateOnUpdateAvailable(state, info.version, checkedAt),
              status: "manual",
            });
            return;
          }
          const { releaseNotes, omittedReleaseCount } = normalizeDesktopUpdateReleaseNotes(
            info.releaseNotes,
            info.version,
            info.releaseDate,
          );
          yield* setState(
            reduceDesktopUpdateStateOnUpdateAvailable(
              state,
              info.version,
              checkedAt,
              releaseNotes,
              omittedReleaseCount,
              requiredReason,
              minimumSupportedVersion,
            ),
          );
          yield* Ref.set(lastLoggedDownloadMilestoneRef, -1);
          yield* logUpdaterInfo("update available", {
            version: info.version,
            minimumSupportedVersion,
            requiredReason,
            releaseNoteGroups: releaseNotes.length,
            omittedReleaseCount,
          });
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdateEventHandlingError({ event: "update-available", cause });
        return logUpdaterWarning(error.message, {
          errorTag: error._tag,
          cause: describeUpdateErrorCause(error.cause),
          event: error.event,
        });
      }),
    );
  });

  const handleUpdateNotAvailable = Effect.fn("desktop.updates.handleUpdateNotAvailable")(function* (
    raw?: unknown,
  ) {
    const checkedAt = yield* currentIsoTimestamp;
    const state = yield* Ref.get(updateStateRef);
    const minimumSupportedVersion = readOptionalMinimumSupportedVersion(raw);
    yield* setState(reduceDesktopUpdateStateOnNoUpdate(state, checkedAt, minimumSupportedVersion));
    yield* Ref.set(lastLoggedDownloadMilestoneRef, -1);
    yield* logUpdaterInfo(
      "no updates available",
      minimumSupportedVersion !== undefined ? { minimumSupportedVersion } : {},
    );
  });

  const handleUpdaterError = Effect.fn("desktop.updates.handleUpdaterError")(function* (
    cause: unknown,
  ) {
    const activeAction = yield* activeUpdateAction;
    const error = new DesktopUpdaterReportedError({
      operation: Option.match(activeAction, {
        onNone: () => "background" as const,
        onSome: (action) => (action === "install-recovery" ? "install" : action),
      }),
      cause,
    });
    if (Option.isSome(activeAction) && activeAction.value === "install") {
      yield* recoverFailedInstall(error.message);
      yield* logUpdaterError(error.message, {
        errorTag: error._tag,
        cause: describeUpdateErrorCause(error.cause),
        operation: error.operation,
      });
      return;
    }

    if (Option.isNone(activeAction)) {
      const checkedAt = yield* currentIsoTimestamp;
      yield* updateState((current) => ({
        ...current,
        status: "error",
        message: error.message,
        checkedAt,
        downloadPercent: null,
        errorContext: current.errorContext,
        canRetry: getCanRetryFromState(current),
      }));
    }

    yield* logUpdaterError(error.message, {
      errorTag: error._tag,
      cause: describeUpdateErrorCause(error.cause),
      operation: error.operation,
    });
  });

  const handleDownloadProgress = Effect.fn("desktop.updates.handleDownloadProgress")(function* (
    raw: unknown,
  ) {
    yield* decodeDownloadProgressInfo(raw).pipe(
      Effect.flatMap(
        Effect.fn("desktop.updates.applyDownloadProgress")(function* (progress) {
          const state = yield* Ref.get(updateStateRef);
          const percent = Math.floor(progress.percent);
          if (shouldBroadcastDownloadProgress(state, progress.percent) || state.message !== null) {
            yield* setState(reduceDesktopUpdateStateOnDownloadProgress(state, progress.percent));
          }
          const milestone = percent - (percent % 10);
          const lastLoggedMilestone = yield* Ref.get(lastLoggedDownloadMilestoneRef);
          if (milestone > lastLoggedMilestone) {
            yield* Ref.set(lastLoggedDownloadMilestoneRef, milestone);
            yield* logUpdaterInfo("download progress", { percent });
          }
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdateEventHandlingError({ event: "download-progress", cause });
        return logUpdaterWarning(error.message, {
          errorTag: error._tag,
          cause: describeUpdateErrorCause(error.cause),
          event: error.event,
        });
      }),
    );
  });

  const handleUpdateDownloaded = Effect.fn("desktop.updates.handleUpdateDownloaded")(function* (
    raw: unknown,
  ) {
    yield* decodeUpdateInfo(raw).pipe(
      Effect.flatMap(
        Effect.fn("desktop.updates.applyUpdateDownloaded")(function* (info) {
          const state = yield* Ref.get(updateStateRef);
          yield* Ref.set(downloadedFileRef, Option.fromNullishOr(info.downloadedFile));
          yield* setState(reduceDesktopUpdateStateOnDownloadComplete(state, info.version));
          yield* logUpdaterInfo("update downloaded", { version: info.version });
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdateEventHandlingError({ event: "update-downloaded", cause });
        return logUpdaterWarning(error.message, {
          errorTag: error._tag,
          cause: describeUpdateErrorCause(error.cause),
          event: error.event,
        });
      }),
    );
  });

  const check = Effect.fn("desktop.updates.check")(function* (reason: string) {
    yield* Effect.annotateCurrentSpan({ reason });
    if (!(yield* Ref.get(updaterConfiguredRef))) {
      return {
        checked: false,
        state: yield* Ref.get(updateStateRef),
      };
    }
    const checked = yield* checkForUpdates(reason);
    return {
      checked,
      state: yield* Ref.get(updateStateRef),
    };
  });

  return DesktopUpdates.of({
    getState: Ref.get(updateStateRef),
    forgetLostDownload,
    isActionActive: activeUpdateAction.pipe(Effect.map(Option.isSome)),
    isInstallActive: activeUpdateAction.pipe(
      Effect.map((action) => Option.isSome(action) && action.value === "install"),
    ),
    subscribe: stateMutex.withPermits(1)(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(stateChanges);
        const latest = yield* Ref.get(updateStateRef);
        return { latest, changes: Stream.fromSubscription(subscription) };
      }),
    ),
    emitState,
    disabledReason: resolveDisabledReason,
    configure: Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      // Runs synchronously up to the first await, so a check's outcome is applied before the
      // check's promise resolves and wakes the actions waiting on it.
      const runEffect = (effect: Effect.Effect<void>) => {
        void Effect.runPromiseWith(context)(effect);
      };

      const notAppliedInstall = yield* installRecordMutex.withPermits(1)(
        readNotAppliedInstallLocked(true),
      );
      if (Option.isSome(notAppliedInstall.version)) {
        if (notAppliedInstall.pendingMs === 0) {
          yield* flagNotAppliedInstall(notAppliedInstall.version.value);
        } else {
          yield* Ref.set(pendingInstallVersionRef, notAppliedInstall.version);
        }
      }

      if (mockUpdates) {
        yield* electronUpdater.setFeedURL({
          provider: "generic",
          url: `http://localhost:${config.mockUpdateServerPort}`,
        } as ElectronUpdater.ElectronUpdaterFeedUrl);
      } else if (policy.feedUrl !== undefined) {
        // The administrator's mirror replaces the better-update feed baked into app-update.yml.
        yield* electronUpdater.setFeedURL({
          provider: "generic",
          url: policy.feedUrl,
        } as ElectronUpdater.ElectronUpdaterFeedUrl);
      }

      const disabledReason = yield* resolveDisabledReason;
      yield* Ref.set(
        desktopState.canInstallUpdates,
        !manualInstall && Option.isNone(disabledReason),
      );
      yield* setState(yield* baseUpdateState(disabledReason));
      if (Option.isSome(notAppliedInstall.version) && notAppliedInstall.pendingMs > 0) {
        // Decide once the installer has had time to finish; it usually ends this process first.
        const waiter = yield* waitForPendingInstall(notAppliedInstall.pendingMs).pipe(
          Effect.forkScoped,
        );
        yield* Ref.set(pendingInstallWaiterRef, Option.some(waiter));
      }
      if (Option.isSome(disabledReason)) {
        // The menu loads the saved language after the updater publishes its initial state.
        const refreshMessage = Effect.gen(function* () {
          const message = Option.getOrNull(yield* resolveDisabledReason);
          const state = yield* Ref.get(updateStateRef);
          if (state.status === "disabled" && state.message !== message) {
            yield* setState({ ...state, message });
          }
        });
        const unsubscribe = onLocaleChange(() => runEffect(refreshMessage));
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        return;
      }
      yield* Ref.set(updaterConfiguredRef, true);

      yield* electronUpdater.setAutoDownload(false);
      // macOS hands each download to Squirrel at once, so any quit installs it and a restart is quick.
      // Elsewhere the installer would run on quit, even during OS shutdown or behind a pkexec prompt.
      yield* electronUpdater.setAutoInstallOnAppQuit(environment.platform === "darwin");
      // An older build can lack migrations this one ran.
      yield* electronUpdater.setAllowDowngrade(false);
      yield* electronUpdater.setDisableDifferentialDownload(
        isArm64HostRunningIntelBuild(environment.runtimeInfo),
      );

      if (isArm64HostRunningIntelBuild(environment.runtimeInfo)) {
        yield* logUpdaterInfo(
          "Apple Silicon host detected while running Intel build; updates will switch to arm64 packages",
        );
      }

      yield* electronUpdater.on("checking-for-update", () => {
        runEffect(
          logUpdaterInfo("looking for updates").pipe(
            Effect.withSpan("desktop.updates.handleCheckingForUpdate"),
          ),
        );
      });
      yield* electronUpdater.on("update-available", (info: unknown) => {
        runEffect(handleUpdateAvailable(info));
      });
      yield* electronUpdater.on("update-not-available", (info: unknown) => {
        runEffect(handleUpdateNotAvailable(info));
      });
      yield* electronUpdater.on("error", (error: unknown) => {
        // A forwarded native error must not restart a backend that is still stopping.
        if (preparingInstall) preparingInstall.error = Option.some(error);
        else runEffect(handleUpdaterError(error));
      });
      if (manualInstall) return yield* startUpdatePollers;
      yield* electronUpdater.on("download-progress", (progress: unknown) => {
        runEffect(handleDownloadProgress(progress));
      });
      yield* electronUpdater.on("update-downloaded", (info: unknown) => {
        runEffect(handleUpdateDownloaded(info));
      });

      yield* powerMonitor.onSimpleEvent("resume", () => runEffect(requestWakeCheck));
      yield* powerMonitor.onSimpleEvent("unlock-screen", () =>
        runEffect(Effect.andThen(setUserAway(false), requestWakeCheck)),
      );
      yield* powerMonitor.onSimpleEvent("lock-screen", () => runEffect(setUserAway(true)));

      yield* startUpdatePollers;
    }).pipe(Effect.withSpan("desktop.updates.configure")),
    check,
    checkAndDownload: Effect.fn("desktop.updates.checkAndDownload")(function* (reason: string) {
      const result = yield* check(reason);
      yield* downloadFoundUpdate.pipe(Effect.forkIn(scope));
      return result;
    }),
    download: Effect.gen(function* () {
      const result = yield* downloadAvailableUpdate(true);
      return {
        accepted: result.accepted,
        completed: result.completed,
        state: yield* Ref.get(updateStateRef),
      };
    }).pipe(Effect.withSpan("desktop.updates.download")),
    install: installWithExpectedVersion(),
    installPrepared: Effect.fn("DesktopUpdates.installPrepared")(
      function (expectedVersion, options) {
        return installWithExpectedVersion(expectedVersion, options?.pinned ?? false);
      },
    ),
  });
});

export const layer = Layer.effect(DesktopUpdates, make);
