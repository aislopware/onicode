import { describe, expect, it } from "vite-plus/test";

import { HOSTED, OFFICE, overrideFor, plan } from "../.github/scripts/route-runners.cjs";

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

  it("keeps another repository off office-1", () => {
    expect(overrideFor({ repository: "someone/onicode", eventName: "push", event: {} })).toBe(
      "hosted",
    );
  });
});
