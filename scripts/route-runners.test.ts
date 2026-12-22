import { describe, expect, it } from "vite-plus/test";

import {
  GCE,
  HOSTED,
  IOS_HOSTED,
  MAC,
  MAC_HOSTED,
  idleGceRunners,
  macRunsOn,
  overrideFor,
  parseJobArgs,
  parseRunnerVms,
  plan,
  syncAndWakeGceVms,
  waitForGceRunners,
} from "../.github/scripts/route-runners.cjs";

const repository = "aislopware/onicode";
const pullRequest = (head: string | null, labels: ReadonlyArray<string> = []) => ({
  pull_request: {
    head: { repo: head === null ? null : { full_name: head } },
    labels: labels.map((name) => ({ name })),
  },
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("route-runners", () => {
  it("gives idle GCE runners to the first jobs and hosted runners to the rest", () => {
    expect(plan({ jobs: ["a", "b", "c"], idle: 2, override: undefined })).toEqual({
      a: GCE,
      b: GCE,
      c: HOSTED,
    });
    expect(plan({ jobs: ["a", "b"], idle: 0, override: "gce" })).toEqual({
      a: GCE,
      b: GCE,
    });
    expect(plan({ jobs: ["a", "b"], idle: 4, override: "hosted" })).toEqual({
      a: HOSTED,
      b: HOSTED,
    });
  });

  it("pins test_server shards to matching idle gce-shard labels and falls back cleanly", () => {
    expect(
      plan({
        jobs: ["test_server-1", "test_server-2", "test_server-3", "test_server-4"],
        idle: 3,
        idleShards: [2, 4],
        override: undefined,
      }),
    ).toEqual({
      "test_server-1": GCE,
      "test_server-2": [...GCE, "gce-shard-2"],
      "test_server-3": HOSTED,
      "test_server-4": [...GCE, "gce-shard-4"],
    });
    expect(
      plan({
        jobs: ["test_server-1", "test_server-2"],
        idle: 0,
        override: "gce",
      }),
    ).toEqual({
      "test_server-1": [...GCE, "gce-shard-1"],
      "test_server-2": [...GCE, "gce-shard-2"],
    });
  });

  it.each([
    ["a fork's pull request", "pull_request", pullRequest("someone/onicode", ["ci:gce"]), "hosted"],
    ["a pull request whose fork was deleted", "pull_request", pullRequest(null), "hosted"],
    ["an event that can run a fork's code", "pull_request_target", {}, "hosted"],
    ["a same-repository pull request", "pull_request", pullRequest(repository), undefined],
    ["a ci:gce label", "pull_request", pullRequest(repository, ["ci:gce"]), "gce"],
    ["a legacy ci:office label", "pull_request", pullRequest(repository, ["ci:office"]), "gce"],
    ["a ci:hosted label", "pull_request", pullRequest(repository, ["ci:hosted"]), "hosted"],
    ["a push to main", "push", {}, undefined],
  ] as const)("routes %s", (_, eventName, event, expected) => {
    expect(overrideFor({ repository, eventName, event })).toBe(expected);
  });

  it("forces hosted when paused is true", () => {
    expect(
      overrideFor({
        repository,
        eventName: "pull_request",
        event: pullRequest(repository, ["ci:gce"]),
        paused: true,
      }),
    ).toBe("hosted");
  });

  it("parses GCE_RUNNER_VMS entries", () => {
    expect(parseRunnerVms("proj/us-central1-a/vm-1, proj/us-east1-b/vm-2 , malformed")).toEqual([
      { project: "proj", zone: "us-central1-a", instance: "vm-1" },
      { project: "proj", zone: "us-east1-b", instance: "vm-2" },
    ]);
    expect(parseRunnerVms(undefined)).toEqual([]);
  });

  it("returns null from idleGceRunners when token is missing or API fails", async () => {
    expect(await idleGceRunners(undefined)).toBeNull();
    const failingFetch = (async () => jsonResponse({}, 401)) as typeof fetch;
    expect(await idleGceRunners("bad-token", failingFetch)).toBeNull();
  });

  it("keeps initialIdle when waitForGceRunners hits transient poll errors", async () => {
    let calls = 0;
    const flakyFetch = (async () => {
      calls += 1;
      if (calls === 1) return jsonResponse({}, 503);
      return jsonResponse({
        runners: [
          {
            status: "online",
            busy: false,
            labels: [{ name: "gce-linux" }, { name: "gce-shard-1" }],
          },
          {
            status: "online",
            busy: false,
            labels: [{ name: "gce-linux" }, { name: "gce-shard-2" }],
          },
          {
            status: "online",
            busy: false,
            labels: [{ name: "gce-linux" }, { name: "gce-shard-3" }],
          },
        ],
      });
    }) as typeof fetch;

    expect(
      await waitForGceRunners({
        token: "tok",
        initialIdle: 2,
        targetIdle: 3,
        waitMs: 500,
        pollMs: 5,
        fetchImpl: flakyFetch,
      }),
    ).toEqual({ total: 3, idleShards: [1, 2, 3] });
  });

  it("wakes TERMINATED VMs even when GitHub still reports stale online runners", async () => {
    const startedUrls: string[] = [];
    const nowMs = Date.parse("2026-12-10T08:10:00Z");
    const mockFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://oidc.local")) return jsonResponse({ value: "oidc-jwt" });
      if (url === "https://sts.googleapis.com/v1/token")
        return jsonResponse({ access_token: "fed-tok" });
      if (url.includes(":generateAccessToken")) return jsonResponse({ accessToken: "gcp-tok" });
      if (url.endsWith("/instances/vm-1")) {
        return jsonResponse({ status: "TERMINATED" });
      }
      if (url.endsWith("/instances/vm-2")) {
        return jsonResponse({ status: "RUNNING", lastStartTimestamp: "2026-12-10T08:09:30Z" });
      }
      if (url.endsWith("/start") && init?.method === "POST") {
        startedUrls.push(url);
        return jsonResponse({});
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    const result = await syncAndWakeGceVms(
      {
        vms: [
          { project: "p", zone: "us-central1-a", instance: "vm-1" },
          { project: "p", zone: "us-east1-b", instance: "vm-2" },
        ],
        neededJobs: 6,
        githubIdle: 6,
        githubIdleShards: [1, 2, 3, 4, 5, 6],
        wifProvider: "projects/1/locations/global/workloadIdentityPools/p/providers/g",
        wifSa: "sa@p.iam.gserviceaccount.com",
        oidcUrl: "https://oidc.local/token?x=1",
        oidcToken: "gh-oidc",
        nowMs,
      },
      mockFetch,
    );

    expect(result).toEqual({
      checked: true,
      readyVms: 0,
      started: 1,
      staging: 1,
      effectiveIdle: 0,
      effectiveShards: [],
      allowedShards: new Set([1, 2, 3, 4, 5, 6]),
    });
    expect(startedUrls).toHaveLength(1);
    expect(startedUrls[0]).toContain("/instances/vm-1/start");
  });

  it.each([
    ["a heartbeat a minute old", {}, MAC],
    ["a heartbeat four minutes old", { heartbeat: "760" }, MAC_HOSTED],
    ["no heartbeat", { heartbeat: undefined }, MAC_HOSTED],
    ["a heartbeat that is not a number", { heartbeat: "soon" }, MAC_HOSTED],
    ["a branch other than main", { ref: "refs/heads/fix" }, MAC_HOSTED],
    ["a pull request", { eventName: "pull_request" }, MAC_HOSTED],
    ["a push, which the agent does not watch for", { eventName: "push" }, MAC_HOSTED],
    ["another repository", { repository: "someone/onicode" }, MAC_HOSTED],
    ["a scheduled run", { eventName: "schedule" }, MAC],
  ] as const)("sends Mac jobs with %s to %j", (_, change, expected) => {
    expect(
      macRunsOn({
        repository,
        ref: "refs/heads/main",
        eventName: "workflow_dispatch",
        heartbeat: "940",
        now: 1000,
        ...change,
      }),
    ).toEqual(expected);
  });

  it("routes macOS and iOS jobs to xcode-27 when self-hosted Mac is unavailable and to MAC when fresh", () => {
    expect(MAC_HOSTED).toBe("xcode-27");
    expect(
      macRunsOn({
        repository,
        ref: "refs/heads/main",
        eventName: "workflow_dispatch",
        heartbeat: undefined,
        now: 1000,
        hosted: MAC_HOSTED,
      }),
    ).toBe("xcode-27");
    expect(
      macRunsOn({
        repository,
        ref: "refs/heads/main",
        eventName: "workflow_dispatch",
        heartbeat: undefined,
        now: 1000,
        hosted: IOS_HOSTED,
      }),
    ).toBe("xcode-27");
    expect(
      macRunsOn({
        repository,
        ref: "refs/heads/main",
        eventName: "workflow_dispatch",
        heartbeat: "940",
        now: 1000,
        hosted: IOS_HOSTED,
      }),
    ).toEqual(MAC);
  });

  it("splits positional Linux, --mac, and --ios job flags cleanly", () => {
    expect(parseJobArgs(["test_server-1", "--mac", "macos", "--ios", "ios", "build"])).toEqual({
      jobs: ["test_server-1"],
      macJobs: ["macos"],
      iosJobs: ["ios", "build"],
    });
    expect(parseJobArgs(["--ios", "mobile_native_ios"])).toEqual({
      jobs: [],
      macJobs: [],
      iosJobs: ["mobile_native_ios"],
    });
  });

  it("keeps another repository off GCE runners", () => {
    expect(overrideFor({ repository: "someone/onicode", eventName: "push", event: {} })).toBe(
      "hosted",
    );
  });
});
