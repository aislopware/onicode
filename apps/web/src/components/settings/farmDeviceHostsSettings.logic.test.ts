import { describe, expect, it } from "vite-plus/test";

import { SecretProviderId, type EnvironmentId } from "@onicode/contracts";

import { newFarmDeviceHost, planFarmDeviceHostSave } from "./farmDeviceHostsSettings.logic";

const host = {
  ...newFarmDeviceHost("farm"),
  hubUrl: "https://devicefarm.ts.example.dev/",
  token: "",
};

describe("Device Farm host settings", () => {
  it("normalizes hubUrl and saves each environment's own optional token", () => {
    const mbp = "mbp" as EnvironmentId;
    const mini = "mini" as EnvironmentId;
    const environments = [
      { environmentId: mbp, label: "mbp", hosts: [{ ...host, token: "<redacted>" }] },
      { environmentId: mini, label: "mini", hosts: [] },
    ];
    const draft = { ...host, label: "Office Farm", stopOnRelease: true, iosMode: "full" as const };
    const expected = { ...draft, hubUrl: "https://devicefarm.ts.example.dev" };

    expect(
      planFarmDeviceHostSave(environments, draft, new Map([[mbp, { kind: "saved" }]])),
    ).toEqual({
      patches: [
        { environmentId: mbp, hosts: [{ ...expected, token: "<redacted>" }] },
        { environmentId: mini, hosts: [{ ...expected, token: "" }] },
      ],
    });
    expect(
      planFarmDeviceHostSave(
        environments,
        draft,
        new Map([
          [mbp, { kind: "saved" }],
          [mini, { kind: "new", value: " farm-token " }],
        ]),
      ),
    ).toEqual({
      patches: [
        { environmentId: mbp, hosts: [{ ...expected, token: "<redacted>" }] },
        { environmentId: mini, hosts: [{ ...expected, token: "farm-token" }] },
      ],
    });
    const reference = { provider: SecretProviderId.make("homelab"), reference: "farm#token" };
    expect(
      planFarmDeviceHostSave(
        environments,
        draft,
        new Map([[mini, { kind: "new", value: reference }]]),
      ),
    ).toMatchObject({
      patches: [{}, { environmentId: mini, hosts: [{ ...expected, token: reference }] }],
    });
  });
});
