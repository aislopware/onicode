import { describe, expect, it } from "vite-plus/test";

import {
  createInitialDesktopUpdateState,
  DESKTOP_UPDATE_OVERDUE_AFTER_MS,
  isUpdateRequired,
  reduceDesktopUpdateStateOnCheckFailure,
  reduceDesktopUpdateStateOnClock,
  reduceDesktopUpdateStateOnCheckStart,
  reduceDesktopUpdateStateOnDownloadComplete,
  reduceDesktopUpdateStateOnDownloadFailure,
  reduceDesktopUpdateStateOnInstallFailure,
  reduceDesktopUpdateStateOnNoUpdate,
  reduceDesktopUpdateStateOnUpdateAvailable,
} from "./updateMachine.ts";

const runtimeInfo = {
  hostArch: "x64",
  appArch: "x64",
  runningUnderArm64Translation: false,
} as const;

describe("updateMachine", () => {
  it("preserves an already-downloaded update while checking the feed", () => {
    const downloadedState = {
      ...createInitialDesktopUpdateState("1.0.0", runtimeInfo),
      enabled: true,
      status: "downloaded" as const,
      availableVersion: "1.1.0",
      downloadedVersion: "1.1.0",
      releaseNotes: [{ version: "1.1.0", items: ["fix: queued update"], totalItems: 1 }],
      omittedReleaseCount: 2,
      downloadPercent: 100,
    };
    const checking = reduceDesktopUpdateStateOnCheckStart(
      downloadedState,
      "2026-03-04T00:00:00.000Z",
    );
    const failed = reduceDesktopUpdateStateOnCheckFailure(
      checking,
      "network unavailable",
      "2026-03-04T00:00:01.000Z",
    );

    expect(checking.status).toBe("checking");
    expect(checking.downloadedVersion).toBe("1.1.0");
    expect(checking.releaseNotes).toEqual(downloadedState.releaseNotes);
    expect(checking.omittedReleaseCount).toBe(2);
    expect(failed.status).toBe("downloaded");
    expect(failed.downloadedVersion).toBe("1.1.0");
    expect(failed.releaseNotes).toEqual(downloadedState.releaseNotes);
    expect(failed.omittedReleaseCount).toBe(2);
    expect(failed.message).toBeNull();
  });

  it("preserves available version on download failure for retry", () => {
    const state = reduceDesktopUpdateStateOnDownloadFailure(
      {
        ...createInitialDesktopUpdateState("1.0.0", runtimeInfo),
        enabled: true,
        status: "downloading",
        availableVersion: "1.1.0",
        downloadPercent: 43,
      },
      "checksum mismatch",
    );

    expect(state.status).toBe("available");
    expect(state.availableVersion).toBe("1.1.0");
    expect(state.errorContext).toBe("download");
    expect(state.canRetry).toBe(true);
  });

  it("transitions to downloaded and then preserves install retry state", () => {
    const downloaded = reduceDesktopUpdateStateOnDownloadComplete(
      {
        ...createInitialDesktopUpdateState("1.0.0", runtimeInfo),
        enabled: true,
        status: "downloading",
        availableVersion: "1.1.0",
      },
      "1.1.0",
    );
    const failedInstall = reduceDesktopUpdateStateOnInstallFailure(
      downloaded,
      "backend shutdown timed out",
    );

    expect(downloaded.status).toBe("downloaded");
    expect(downloaded.downloadedVersion).toBe("1.1.0");
    expect(failedInstall.status).toBe("downloaded");
    expect(failedInstall.errorContext).toBe("install");
    expect(failedInstall.canRetry).toBe(true);
  });

  it("clears stale available state when no update is available", () => {
    const state = reduceDesktopUpdateStateOnNoUpdate(
      {
        ...createInitialDesktopUpdateState("1.0.0", runtimeInfo),
        enabled: true,
        status: "error",
        availableVersion: "1.1.0",
        releaseNotes: [{ version: "1.1.0", items: ["fix: stale update"], totalItems: 1 }],
        omittedReleaseCount: 2,
        message: "old failure",
        errorContext: "download",
        canRetry: true,
      },
      "2026-03-04T00:00:00.000Z",
    );

    expect(state.status).toBe("up-to-date");
    expect(state.availableVersion).toBeNull();
    expect(state.downloadedVersion).toBeNull();
    expect(state.releaseNotes).toEqual([]);
    expect(state.omittedReleaseCount).toBe(0);
    expect(state.message).toBeNull();
    expect(state.errorContext).toBeNull();
  });

  it.each([
    { minimum: "1.1.0", required: true },
    { minimum: "v1.1", required: true },
    { minimum: "1.0.0", required: false },
    { minimum: "0.9.0", required: false },
    { minimum: "latest", required: false },
    { minimum: 2, required: false },
    { minimum: undefined, required: false },
  ])("requires an update below the feed's minimum $minimum: $required", ({ minimum, required }) => {
    expect(isUpdateRequired("1.0.0", minimum)).toBe(required);
  });

  it("keeps a required offer required until the feed stops offering it", () => {
    const offered = reduceDesktopUpdateStateOnUpdateAvailable(
      { ...createInitialDesktopUpdateState("1.0.0", runtimeInfo), enabled: true, status: "idle" },
      "1.1.0",
      "2026-03-04T00:00:00.000Z",
      [],
      0,
      "unsupported",
    );
    expect(offered.required).toBe(true);
    expect(reduceDesktopUpdateStateOnDownloadComplete(offered, "1.1.0").required).toBe(true);
    expect(
      reduceDesktopUpdateStateOnUpdateAvailable(offered, "1.1.0", "2026-03-04T01:00:00.000Z"),
    ).not.toHaveProperty("required");
    expect(
      reduceDesktopUpdateStateOnNoUpdate(offered, "2026-03-04T01:00:00.000Z"),
    ).not.toHaveProperty("required");
  });

  it("dates a pending update from its first offer and forgets it once up to date", () => {
    const idle = { ...createInitialDesktopUpdateState("1.0.0", runtimeInfo), enabled: true };
    const first = reduceDesktopUpdateStateOnUpdateAvailable(idle, "1.1.0", "2026-03-04T00:00:00Z");
    const newer = reduceDesktopUpdateStateOnUpdateAvailable(first, "1.2.0", "2026-03-05T00:00:00Z");
    expect(newer.pendingSince).toBe("2026-03-04T00:00:00Z");

    const since = Date.parse("2026-03-04T00:00:00Z");
    expect(
      reduceDesktopUpdateStateOnClock(newer, since + DESKTOP_UPDATE_OVERDUE_AFTER_MS - 1),
    ).toBe(newer);
    expect(
      reduceDesktopUpdateStateOnClock(newer, since + DESKTOP_UPDATE_OVERDUE_AFTER_MS),
    ).toMatchObject({ required: true, requiredReason: "overdue" });
    // Nothing offered, nothing to require.
    expect(
      reduceDesktopUpdateStateOnClock(
        { ...idle, pendingSince: "2026-03-04T00:00:00Z" },
        since + DESKTOP_UPDATE_OVERDUE_AFTER_MS,
      ),
    ).not.toHaveProperty("required");

    const upToDate = reduceDesktopUpdateStateOnNoUpdate(newer, "2026-03-06T00:00:00Z");
    expect(upToDate).not.toHaveProperty("pendingSince");
  });

  it("tracks feed minimumSupportedVersion across available and up-to-date transitions", () => {
    const idle = createInitialDesktopUpdateState("1.0.0", runtimeInfo);
    expect(idle.minimumSupportedVersion).toBeNull();

    const offered = reduceDesktopUpdateStateOnUpdateAvailable(
      { ...idle, enabled: true },
      "1.2.0",
      "2026-03-04T00:00:00.000Z",
      [],
      0,
      "unsupported",
      "1.1.0",
    );
    expect(offered.minimumSupportedVersion).toBe("1.1.0");

    const upToDate = reduceDesktopUpdateStateOnNoUpdate(
      offered,
      "2026-03-05T00:00:00.000Z",
      "1.1.0",
    );
    expect(upToDate.status).toBe("up-to-date");
    expect(upToDate.minimumSupportedVersion).toBe("1.1.0");

    const cleared = reduceDesktopUpdateStateOnNoUpdate(upToDate, "2026-03-06T00:00:00.000Z", null);
    expect(cleared.minimumSupportedVersion).toBeNull();
  });
});
