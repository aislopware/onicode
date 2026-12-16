import { describe, expect, it } from "vite-plus/test";
import type { DesktopUpdateState } from "@onicode/contracts";

import {
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateCardTitle,
  getDesktopUpdateInstallConfirmationMessage,
  getDesktopUpdatePromptVersion,
  getDesktopUpdateActionError,
  getDesktopUpdateAwayInstallVersion,
  getDesktopUpdatePromptSnoozeMs,
  getRequiredDesktopUpdateView,
  installDesktopUpdate,
  isThreadBusyForRestart,
  resolveClientRequiredVersionMismatch,
  resolveDesktopUpdateButtonAction,
} from "./desktopUpdate.logic";

const baseState: DesktopUpdateState = {
  enabled: true,
  status: "idle",
  currentVersion: "1.0.0",
  hostArch: "x64",
  appArch: "x64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

describe("desktop update button state", () => {
  it("explains a restart refused because the downloaded version changed", () => {
    const result = {
      accepted: false,
      completed: false,
      state: { ...baseState, status: "downloaded" as const, downloadedVersion: "1.2.0" },
    };
    expect(getDesktopUpdateActionError(result, "1.1.0")).toContain("1.2.0");
    expect(getDesktopUpdateActionError(result, "1.2.0")).toBeNull();
    expect(getDesktopUpdateActionError(result)).toBeNull();
  });

  it("keeps retry action available after a download error", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "error",
      availableVersion: "1.1.0",
      message: "network timeout",
      errorContext: "download",
      canRetry: true,
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
    expect(getDesktopUpdateButtonTooltip(state)).toContain("Click to retry");
  });

  it("reports an install the desktop refuses after accepting it", async () => {
    const downloaded: DesktopUpdateState = {
      ...baseState,
      status: "downloaded",
      availableVersion: "1.1.0",
      downloadedVersion: "1.1.0",
    };
    const failed: DesktopUpdateState = {
      ...downloaded,
      message: "OSStatus error -60006.",
      errorContext: "install",
      canRetry: true,
    };
    const listeners = new Set<(state: DesktopUpdateState) => void>();
    const emit = (state: DesktopUpdateState) => listeners.forEach((listener) => listener(state));
    const acceptedVersions: Array<string | null> = [];
    const install = installDesktopUpdate(
      {
        onUpdateState: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        installUpdate: async () => {
          // A retry's pre-install check can restore the previous failure before the restart starts.
          emit(failed);
          return { accepted: true, completed: false, state: downloaded };
        },
      },
      undefined,
      (accepted) => acceptedVersions.push(accepted.state.downloadedVersion),
    );
    let settled = false;
    void install.then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(acceptedVersions).toEqual(["1.1.0"]);
    emit(failed);
    const result = await install;
    expect(getDesktopUpdateActionError(result)).toBe("OSStatus error -60006.");
    expect(listeners.size).toBe(0);
  });

  it("reports an install that failed before restarting without a message", async () => {
    const downloaded: DesktopUpdateState = {
      ...baseState,
      status: "downloaded",
      availableVersion: "1.1.0",
      downloadedVersion: "1.1.0",
    };
    const listeners = new Set<(state: DesktopUpdateState) => void>();
    let markWaitingForRestart: (waiting: "waiting for restart") => void = () => {};
    const waitingForRestart = new Promise<"waiting for restart">((resolve) => {
      markWaitingForRestart = resolve;
    });
    const install = installDesktopUpdate(
      {
        onUpdateState: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        installUpdate: async () => ({
          accepted: true,
          completed: false,
          failed: true,
          state: downloaded,
        }),
      },
      undefined,
      () => markWaitingForRestart("waiting for restart"),
    );
    const result = await Promise.race([install, waitingForRestart]);
    expect(result).not.toBe("waiting for restart");
    expect(getDesktopUpdateActionError(await install)).toBe("An unexpected error occurred.");
    expect(listeners.size).toBe(0);
  });

  it("prefers a newly available release over a stale downloaded version", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "available",
      availableVersion: "1.2.0",
      downloadedVersion: "1.1.0",
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
  });
});

describe("desktop update restart prompt", () => {
  const downloaded: DesktopUpdateState = {
    ...baseState,
    status: "downloaded",
    availableVersion: "1.1.0",
    downloadedVersion: "1.1.0",
    downloadPercent: 100,
  };
  const snooze = { version: "1.1.0", until: 1_000 };

  it.each([
    { name: "a downloaded update", state: downloaded, snooze: null, expected: "1.1.0" },
    { name: "a running snooze", state: downloaded, snooze, expected: null },
    {
      name: "a snooze that ran out",
      state: downloaded,
      snooze: { ...snooze, until: 500 },
      expected: "1.1.0",
    },
    {
      name: "a snooze for an older version",
      state: downloaded,
      snooze: { ...snooze, version: "1.0.9" },
      expected: "1.1.0",
    },
    {
      name: "an update still downloading",
      state: { ...downloaded, status: "downloading", downloadedVersion: null },
      snooze: null,
      expected: null,
    },
    {
      name: "an install that failed",
      state: { ...downloaded, errorContext: "install", message: "denied" },
      snooze: null,
      expected: null,
    },
    {
      name: "a version that did not apply",
      state: { ...downloaded, notAppliedVersion: "1.1.0" },
      snooze: null,
      expected: null,
    },
    {
      name: "a version still within its apply grace window",
      state: { ...downloaded, pendingInstallVersion: "1.1.0" },
      snooze: null,
      expected: null,
    },
    {
      name: "a newer version than the pending install",
      state: {
        ...downloaded,
        availableVersion: "1.2.0",
        downloadedVersion: "1.2.0",
        pendingInstallVersion: "1.1.0",
      },
      snooze: null,
      expected: "1.2.0",
    },
    {
      name: "a required update",
      state: { ...downloaded, required: true },
      snooze: null,
      expected: null,
    },
  ] as const)("offers $expected for $name", ({ state, snooze: active, expected }) => {
    expect(getDesktopUpdatePromptVersion(state, active, 500)).toBe(expected);
  });

  it("says whether running threads continue after the restart", () => {
    const on = getDesktopUpdateInstallConfirmationMessage(downloaded, true);
    const off = getDesktopUpdateInstallConfirmationMessage(downloaded, false);
    expect(on).toContain("1.1.0");
    expect(on).toContain("continue on their own");
    expect(off).toContain("stop until you message them again");
  });
});

describe("required desktop update", () => {
  const required: DesktopUpdateState = {
    ...baseState,
    status: "available",
    availableVersion: "1.1.0",
    required: true,
  };

  it.each([
    { name: "an optional update", state: { ...required, required: false }, expected: null },
    {
      name: "an update just found",
      state: required,
      expected: { phase: "downloading", version: "1.1.0", percent: null },
    },
    {
      name: "a download in progress",
      state: { ...required, status: "downloading", downloadPercent: 40 },
      expected: { phase: "downloading", version: "1.1.0", percent: 40 },
    },
    {
      name: "a downloaded update",
      state: { ...required, status: "downloaded", downloadedVersion: "1.1.0" },
      expected: { phase: "ready", version: "1.1.0" },
    },
    {
      name: "a failed download",
      state: { ...required, errorContext: "download", message: "offline" },
      expected: { phase: "failed", version: "1.1.0", retry: "download" },
    },
    {
      name: "a failed install",
      state: {
        ...required,
        status: "downloaded",
        downloadedVersion: "1.1.0",
        errorContext: "install",
        message: "denied",
      },
      expected: { phase: "failed", version: "1.1.0", retry: "install" },
    },
    {
      name: "a version that did not apply",
      state: {
        ...required,
        status: "downloaded",
        downloadedVersion: "1.1.0",
        notAppliedVersion: "1.1.0",
      },
      expected: { phase: "failed", version: "1.1.0", retry: "install" },
    },
    {
      name: "a version still within its apply grace window",
      state: {
        ...required,
        status: "downloaded",
        downloadedVersion: "1.1.0",
        pendingInstallVersion: "1.1.0",
      },
      expected: { phase: "ready", version: "1.1.0" },
    },
    {
      name: "a failed check",
      state: { ...required, status: "error", errorContext: "check", message: "offline" },
      expected: { phase: "failed", version: "1.1.0", retry: "check" },
    },
  ] as const)("shows $name", ({ state, expected }) => {
    expect(getRequiredDesktopUpdateView(state)).toEqual(
      expected && { reason: "unsupported", ...expected },
    );
  });

  it("says when an update is required because it waited too long", () => {
    expect(
      getRequiredDesktopUpdateView({
        ...required,
        status: "downloaded",
        downloadedVersion: "1.1.0",
        requiredReason: "overdue",
      }),
    ).toEqual({ reason: "overdue", phase: "ready", version: "1.1.0" });
  });

  it("shows server-enforced version-mismatch required updates for auto-update and manual builds", () => {
    const mismatch = {
      reason: "client_below_min_version" as const,
      outdatedSide: "client" as const,
      action: "update_client" as const,
      serverVersion: "0.42.0",
      clientVersion: "0.39.0",
      minClientVersion: "0.41.0",
      guidance: "Update Onicode to continue.",
    };
    const clientMismatch = { hostLabel: "Studio", mismatch };

    expect(
      getRequiredDesktopUpdateView(
        { ...baseState, enabled: false, status: "disabled" },
        clientMismatch,
      ),
    ).toEqual({
      reason: "version-mismatch",
      phase: "manual",
      version: "0.41.0",
      hostLabel: "Studio",
      mismatch,
    });

    expect(
      getRequiredDesktopUpdateView(
        { ...baseState, enabled: true, status: "manual" },
        clientMismatch,
      ),
    ).toEqual({
      reason: "version-mismatch",
      phase: "manual",
      version: "0.41.0",
      hostLabel: "Studio",
      mismatch,
    });

    // A stale downloaded update below the required target must not auto-restart into a blocked build.
    expect(
      getRequiredDesktopUpdateView(
        {
          ...baseState,
          status: "downloaded",
          availableVersion: "0.40.5",
          downloadedVersion: "0.40.5",
        },
        clientMismatch,
      ),
    ).toEqual({
      reason: "version-mismatch",
      phase: "failed",
      version: "0.41.0",
      retry: "check",
      hostLabel: "Studio",
      mismatch,
    });

    expect(
      getRequiredDesktopUpdateView(
        {
          ...baseState,
          status: "downloaded",
          availableVersion: "0.42.0",
          downloadedVersion: "0.42.0",
        },
        clientMismatch,
      ),
    ).toEqual({
      reason: "version-mismatch",
      phase: "ready",
      version: "0.42.0",
      hostLabel: "Studio",
      mismatch,
    });

    expect(
      getRequiredDesktopUpdateView({ ...baseState, status: "checking" }, clientMismatch),
    ).toEqual({
      reason: "version-mismatch",
      phase: "downloading",
      version: "0.41.0",
      percent: null,
      hostLabel: "Studio",
      mismatch,
    });
  });

  it("resolves client required mismatch for minClientVersion, primary, or all-blocked environments", () => {
    const clientBelowMin = {
      reason: "client_below_min_version" as const,
      outdatedSide: "client" as const,
      action: "update_client" as const,
      serverVersion: "0.42.0",
      clientVersion: "0.39.0",
      minClientVersion: "0.40.0",
      guidance: "Update Onicode to continue.",
    };
    const clientOutdated = {
      reason: "client_outdated" as const,
      outdatedSide: "client" as const,
      action: "update_client" as const,
      serverVersion: "0.42.0",
      clientVersion: "0.41.0",
      minClientVersion: "0.42.0",
      guidance: "Update Onicode to connect.",
    };

    expect(
      resolveClientRequiredVersionMismatch(
        [
          {
            environmentId: "local",
            label: "Local",
            entry: { enabled: true },
            connection: { phase: "connected" },
          },
          {
            environmentId: "vps",
            label: "VPS",
            entry: { enabled: false },
            connection: { phase: "unsupported", versionMismatch: clientOutdated },
          },
        ],
        "local",
      ),
    ).toBeNull();

    // Disabled environments or a secondary remote mismatch when local primary is usable
    // must not lock out the entire Desktop app with a full-screen modal.
    expect(
      resolveClientRequiredVersionMismatch(
        [
          {
            environmentId: "local",
            label: "Local",
            entry: { enabled: true },
            connection: { phase: "connected" },
          },
          {
            environmentId: "vps",
            label: "VPS",
            entry: { enabled: false },
            connection: { phase: "unsupported", versionMismatch: clientBelowMin },
          },
        ],
        "local",
      ),
    ).toBeNull();

    // When every enabled environment is blocked, prioritize minClientVersion enforcement.
    expect(
      resolveClientRequiredVersionMismatch(
        [
          {
            environmentId: "vps-a",
            label: "VPS A",
            entry: { enabled: true },
            connection: { phase: "unsupported", versionMismatch: clientOutdated },
          },
          {
            environmentId: "vps-b",
            label: "VPS B",
            entry: { enabled: true },
            connection: { phase: "unsupported", versionMismatch: clientBelowMin },
          },
        ],
        "local",
      ),
    ).toEqual({ hostLabel: "VPS B", mismatch: clientBelowMin });

    // Primary environment mismatch always blocks immediately when enabled.
    expect(
      resolveClientRequiredVersionMismatch(
        [
          {
            environmentId: "local",
            label: "Local",
            entry: { enabled: true },
            connection: { phase: "unsupported", versionMismatch: clientOutdated },
          },
          {
            environmentId: "vps",
            label: "VPS",
            entry: { enabled: true },
            connection: { phase: "connected" },
          },
        ],
        "local",
      ),
    ).toEqual({ hostLabel: "Local", mismatch: clientOutdated });
  });
});

describe("desktop update while the user is away", () => {
  const away: DesktopUpdateState = {
    ...baseState,
    status: "downloaded",
    availableVersion: "1.1.0",
    downloadedVersion: "1.1.0",
    downloadPercent: 100,
    userAway: true,
  };

  it.each([
    { name: "a downloaded update", state: away, busy: false, expected: "1.1.0" },
    {
      name: "a user at the machine",
      state: { ...away, userAway: false },
      busy: false,
      expected: null,
    },
    { name: "a busy local thread", state: away, busy: true, expected: null },
    {
      name: "an update still downloading",
      state: { ...away, status: "downloading", downloadedVersion: null },
      busy: false,
      expected: null,
    },
    {
      name: "a failed install",
      state: { ...away, errorContext: "install", message: "denied" },
      busy: false,
      expected: null,
    },
    {
      name: "a version that did not apply",
      state: { ...away, notAppliedVersion: "1.1.0" },
      busy: false,
      expected: null,
    },
    {
      name: "a version still within its apply grace window",
      state: { ...away, pendingInstallVersion: "1.1.0" },
      busy: false,
      expected: null,
    },
    {
      name: "a newer version than the pending install",
      state: {
        ...away,
        availableVersion: "1.2.0",
        downloadedVersion: "1.2.0",
        pendingInstallVersion: "1.1.0",
      },
      busy: false,
      expected: "1.2.0",
    },
    // The required dialog restarts it on its own countdown.
    { name: "a required update", state: { ...away, required: true }, busy: false, expected: null },
  ] as const)("installs $expected for $name", ({ state, busy, expected }) => {
    expect(getDesktopUpdateAwayInstallVersion(state, busy)).toBe(expected);
  });

  it("does not report a pending install as failed in tooltip or card title", () => {
    const pending: DesktopUpdateState = {
      ...away,
      pendingInstallVersion: "1.1.0",
    };
    expect(getDesktopUpdateButtonTooltip(pending)).not.toContain("did not apply");
    expect(getDesktopUpdateCardTitle(pending)).toBe("Update ready to install");
  });

  it.each([
    { status: "idle", pendingRuntimeRequest: null, busy: false },
    { status: "completed", pendingRuntimeRequest: null, busy: false },
    { status: "running", pendingRuntimeRequest: null, busy: true },
    { status: "queued", pendingRuntimeRequest: null, busy: true },
    { status: "waiting", pendingRuntimeRequest: null, busy: true },
    { status: "idle", pendingRuntimeRequest: { id: "request" }, busy: true },
  ])("treats a $status thread as busy: $busy", ({ busy, ...thread }) => {
    expect(isThreadBusyForRestart(thread)).toBe(busy);
  });

  it("snoozes the prompt for less time once the update has waited a day", () => {
    const since = Date.parse("2026-03-04T00:00:00Z");
    const state = { pendingSince: "2026-03-04T00:00:00Z" };
    expect(getDesktopUpdatePromptSnoozeMs(state, since + 60_000)).toBe(4 * 60 * 60 * 1000);
    expect(getDesktopUpdatePromptSnoozeMs(state, since + 24 * 60 * 60 * 1000)).toBe(60 * 60 * 1000);
    expect(getDesktopUpdatePromptSnoozeMs({}, since)).toBe(4 * 60 * 60 * 1000);
  });
});
