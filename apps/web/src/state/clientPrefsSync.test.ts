import { ProfileId } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { sameClientSyncShadow } from "./clientPrefsSync";

describe("sameClientSyncShadow", () => {
  const profileId = ProfileId.make("profile-1");
  const base = {
    version: 1 as const,
    profileId,
    keys: {
      glassOpacity: { hlcWall: 100, hlcCnt: 0, valueHash: "abcd:2" },
      theme: { hlcWall: 200, hlcCnt: 1, valueHash: "ef01:6" },
    },
  };

  it("returns true for structurally identical shadows", () => {
    expect(
      sameClientSyncShadow(base, {
        version: 1,
        profileId,
        keys: {
          theme: { hlcWall: 200, hlcCnt: 1, valueHash: "ef01:6" },
          glassOpacity: { hlcWall: 100, hlcCnt: 0, valueHash: "abcd:2" },
        },
      }),
    ).toBe(true);
  });

  it("returns false when null or when profile, keys, HLC, or hash differ", () => {
    expect(sameClientSyncShadow(null, base)).toBe(false);
    expect(sameClientSyncShadow(base, { ...base, profileId: ProfileId.make("profile-2") })).toBe(
      false,
    );
    expect(
      sameClientSyncShadow(base, {
        ...base,
        keys: { glassOpacity: base.keys.glassOpacity },
      }),
    ).toBe(false);
    expect(
      sameClientSyncShadow(base, {
        ...base,
        keys: {
          ...base.keys,
          glassOpacity: { ...base.keys.glassOpacity, hlcCnt: 1 },
        },
      }),
    ).toBe(false);
    expect(
      sameClientSyncShadow(base, {
        ...base,
        keys: {
          ...base.keys,
          glassOpacity: { ...base.keys.glassOpacity, valueHash: "9999:2" },
        },
      }),
    ).toBe(false);
  });
});
