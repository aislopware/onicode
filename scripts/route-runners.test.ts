import { describe, expect, it } from "vite-plus/test";

import {
  HOSTED,
  MAC,
  MAC_HOSTED,
  OFFICE,
  macRunsOn,
  overrideFor,
  plan,
} from "../.github/scripts/route-runners.cjs";

const repository = "aislopware/onicode";
const pullRequest = (head: string | null, labels: ReadonlyArray<string> = []) => ({
  pull_request: {
    head: { repo: head === null ? null : { full_name: head } },
    labels: labels.map((name) => ({ name })),
  },
});

describe("route-runners", () => {
  it("gives idle office runners to the first jobs and hosted runners to the rest", () => {
    expect(plan({ jobs: ["a", "b", "c"], idle: 2, override: undefined })).toEqual({
      a: OFFICE,
      b: OFFICE,
      c: HOSTED,
    });
    expect(plan({ jobs: ["a", "b"], idle: 0, override: "office" })).toEqual({
      a: OFFICE,
      b: OFFICE,
    });
    expect(plan({ jobs: ["a", "b"], idle: 4, override: "hosted" })).toEqual({
      a: HOSTED,
      b: HOSTED,
    });
  });

  it.each([
    [
      "a fork's pull request",
      "pull_request",
      pullRequest("someone/onicode", ["ci:office"]),
      "hosted",
    ],
    ["a pull request whose fork was deleted", "pull_request", pullRequest(null), "hosted"],
    ["an event that can run a fork's code", "pull_request_target", {}, "hosted"],
    ["a same-repository pull request", "pull_request", pullRequest(repository), undefined],
    ["a ci:office label", "pull_request", pullRequest(repository, ["ci:office"]), "office"],
    ["a ci:hosted label", "pull_request", pullRequest(repository, ["ci:hosted"]), "hosted"],
    ["a push to main", "push", {}, undefined],
  ] as const)("routes %s", (_, eventName, event, expected) => {
    expect(overrideFor({ repository, eventName, event })).toBe(expected);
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

  it("keeps another repository off office-1", () => {
    expect(overrideFor({ repository: "someone/onicode", eventName: "push", event: {} })).toBe(
      "hosted",
    );
  });
});
