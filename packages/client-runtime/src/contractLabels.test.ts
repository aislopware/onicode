import { RUN_STOPPED_BY_PROVIDER_REASON, RUN_STOPPED_BY_USER_REASON } from "@onicode/contracts";
import { mFallback } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { describe, expect, it } from "vite-plus/test";

import { projectCloneProgressSummary, runStopReasonLabel } from "./contractLabels.ts";

it("translates Git LFS clone progress from its bytes, not the server's English detail", () => {
  const resolve = ((message, options) => `[fr] ${mFallback(message, options)}`) as MFunctionType;
  const clone = {
    stage: "checkout",
    percent: 50,
    detail: "Downloading Git LFS objects: 1.5 MiB in progress",
    lfsDownloadBytes: 1536 * 1024,
  } as const;
  expect(projectCloneProgressSummary(clone, resolve)).toBe(
    "[fr] Checking out files · 50% · [fr] Downloading Git LFS objects: 1.5 MiB in progress",
  );
  expect(projectCloneProgressSummary({ ...clone, lfsDownloadBytes: null }, resolve)).toBe(
    "[fr] Checking out files · 50% · Downloading Git LFS objects: 1.5 MiB in progress",
  );
});

describe("runStopReasonLabel", () => {
  const german = ((message, options) => `de: ${mFallback(message, options)}`) as MFunctionType;

  it("translates the reasons the server writes when no one gave one", () => {
    expect(runStopReasonLabel(RUN_STOPPED_BY_USER_REASON, german)).toBe("de: Stopped by user");
    expect(runStopReasonLabel(RUN_STOPPED_BY_PROVIDER_REASON, german)).toBe(
      "de: Stopped by the provider",
    );
  });

  it("shows an agent's own reason as written", () => {
    expect(runStopReasonLabel("Stopped by an agent: tests pass", german)).toBe(
      "Stopped by an agent: tests pass",
    );
  });
});
