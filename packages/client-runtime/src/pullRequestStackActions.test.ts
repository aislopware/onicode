import { describe, expect, it } from "vite-plus/test";

import { allowsSinglePullRequestAutoMergeCancel } from "./pullRequestStackActions.ts";

describe("single-PR auto-merge cancel beside a stack", () => {
  // A stack's auto-merge cancelled as one pull request's skips the stack and its refresh.
  it.each([
    [false, true, false, true],
    [false, false, false, true],
    [true, true, false, true],
    [true, false, false, false],
    [true, false, true, true],
  ] as const)(
    "stackAutoMerge=%s singleMerge=%s inMergeQueue=%s permits=%s",
    (stackAutoMerge, canMergeSinglePullRequest, inMergeQueue, allowed) => {
      expect(
        allowsSinglePullRequestAutoMergeCancel({
          stackAutoMerge,
          canMergeSinglePullRequest,
          inMergeQueue,
        }),
      ).toBe(allowed);
    },
  );
});
