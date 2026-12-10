import { describe, expect, it } from "vite-plus/test";

import { unwrapLocalEnvironmentBootstrapsResult } from "./localEnvironmentBootstraps.ts";

describe("unwrapLocalEnvironmentBootstrapsResult", () => {
  it("returns the bootstrap array when sync IPC succeeds", () => {
    const bootstraps = [
      {
        id: "primary",
        label: "Local",
        httpBaseUrl: "http://127.0.0.1:3773/",
        wsBaseUrl: "ws://127.0.0.1:3773/",
      },
    ];
    expect(unwrapLocalEnvironmentBootstrapsResult(bootstraps)).toBe(bootstraps);
    expect(unwrapLocalEnvironmentBootstrapsResult([])).toEqual([]);
  });

  it("throws instead of returning an empty topology when sync IPC is rejected or invalid", () => {
    expect(() => unwrapLocalEnvironmentBootstrapsResult(undefined)).toThrow(
      /local environment bootstraps/i,
    );
    expect(() => unwrapLocalEnvironmentBootstrapsResult(null)).toThrow(
      /local environment bootstraps/i,
    );
  });
});
