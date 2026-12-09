import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import {
  decodeAwardEmojiJson,
  decodeGraphqlListSupportJson,
  decodeMergeRequestGraphqlListJson,
  decodeMergeRequestDetailJson,
  decodeMergeRequestDiffsJson,
  decodeMergeRequestListJson,
  decodeMergeRequestWatchFingerprintJson,
  decodeReferenceCandidatesJson,
  decodeNotesJson,
  decodeListStatesJson,
  decodeTriggerJobChecksJson,
  decodePipelineStageChecksJson,
} from "./gitLabMergeRequestJson.ts";

function listJson(entries: ReadonlyArray<Record<string, unknown>>): string {
  return JSON.stringify(
    entries.map((entry) => ({
      iid: 1,
      title: "Add the merge requests page",
      web_url: "https://gitlab.com/acme/web/-/merge_requests/1",
      source_branch: "feat/page",
      target_branch: "main",
      created_at: "2026-07-01T00:00:00Z",
      updated_at: "2026-07-02T00:00:00Z",
      ...entry,
    })),
  );
}

function detailJson(entry: Record<string, unknown>): string {
  return JSON.stringify({
    iid: 1,
    title: "Add the merge requests page",
    web_url: "https://gitlab.com/acme/web/-/merge_requests/1",
    source_branch: "feat/page",
    target_branch: "main",
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-07-02T00:00:00Z",
    ...entry,
  });
}

function expectSuccess<A>(result: Result.Result<A, unknown>): A {
  expect(Result.isSuccess(result)).toBe(true);
  if (!Result.isSuccess(result)) throw new Error("expected a successful decode");
  return result.success;
}

describe("decodeMergeRequestListJson", () => {
  it("reads a merge request as a change request", () => {
    const batch = expectSuccess(
      decodeMergeRequestListJson(
        listJson([
          {
            iid: 42,
            author: { username: "bilal", name: "Bilal" },
            state: "opened",
            merge_status: "can_be_merged",
            draft: false,
            reviewers: [{ username: "julius" }],
            labels: ["backend", "  "],
          },
          {
            iid: 43,
            labels: [
              { name: "bug", color: "#E24329", description: "Something is broken" },
              { name: " ", color: "#000000" },
            ],
          },
        ]),
      ),
    );

    expect(batch.items).toHaveLength(2);
    expect(batch.items[0]).toMatchObject({
      number: 42,
      author: { login: "bilal", name: "Bilal" },
      headBranch: "feat/page",
      baseBranch: "main",
      state: "open",
      isDraft: false,
      mergeability: "mergeable",
      reviewRequestLogins: ["julius"],
      labels: [{ name: "backend", color: null }],
    });
    expect(batch.items[1]?.labels).toEqual([
      { name: "bug", color: "#E24329", description: "Something is broken" },
    ]);
  });
});

describe("decodeMergeRequestDetailJson", () => {
  it("preserves a required rebase while CI is running or successful", () => {
    for (const status of ["running", "success"]) {
      const detail = expectSuccess(
        decodeMergeRequestDetailJson(
          detailJson({
            merge_status: "can_be_merged",
            detailed_merge_status: "need_rebase",
            has_conflicts: false,
            head_pipeline: { status },
          }),
        ),
      );
      expect(detail.rebaseRequired).toBe(true);
      expect(detail.mergeability).toBe("mergeable");
    }
  });

  it("reads the description, file count and pipeline", () => {
    const detail = expectSuccess(
      decodeMergeRequestDetailJson(
        detailJson({
          description: "Ships the page.",
          changes_count: "3",
          reviewers: [{ username: "julius", name: "Julius" }],
          head_pipeline: {
            status: "success",
            web_url: "https://gitlab.com/acme/web/-/pipelines/9",
            source: "merge_request_event",
          },
        }),
      ),
    );

    expect(detail.body).toBe("Ships the page.");
    expect(detail.changedFiles).toBe(3);
    expect(detail.reviewers).toEqual([{ login: "julius", name: "Julius", avatarUrl: null }]);
    expect(detail.checks).toEqual([
      {
        name: "Pipeline",
        status: "success",
        description: "merge_request_event",
        url: "https://gitlab.com/acme/web/-/pipelines/9",
      },
    ]);
  });

  it("reads who merged and the commit the merge landed, squash or not", () => {
    const merged = (entry: Record<string, unknown>) => {
      const detail = expectSuccess(decodeMergeRequestDetailJson(detailJson(entry)));
      return { sha: detail.mergeCommitSha, by: detail.mergedBy?.login };
    };
    const merge = "1".repeat(40);
    const squash = "2".repeat(40);

    expect(merged({ merge_commit_sha: merge, merge_user: { username: "ada" } })).toEqual({
      sha: merge,
      by: "ada",
    });
    expect(merged({ merge_commit_sha: null, squash_commit_sha: squash })).toEqual({
      sha: squash,
      by: undefined,
    });
    expect(merged({ merged_by: { username: "grace" } }).by).toBe("grace");
    expect(merged({})).toEqual({ sha: undefined, by: undefined });
  });

  it("reads either auto-merge field, and says nothing where GitLab named neither", () => {
    const armed = (entry: Record<string, unknown>) =>
      expectSuccess(decodeMergeRequestDetailJson(detailJson(entry))).autoMergeEnabled;

    expect(armed({ merge_when_pipeline_succeeds: true })).toBe(true);
    expect(armed({ auto_merge_enabled: true })).toBe(true);
    expect(armed({ merge_when_pipeline_succeeds: false })).toBe(false);
    expect(armed({})).toBeUndefined();
  });
});

describe("decodePipelineStageChecksJson", () => {
  function stagesJson(
    stages: ReadonlyArray<Record<string, unknown> | null> | null,
    hasNextPage = false,
    projectId?: string,
  ): string {
    return JSON.stringify({
      data: {
        project: {
          mergeRequest: {
            headPipeline:
              stages === null
                ? null
                : {
                    id: "gid://gitlab/Ci::Pipeline/9",
                    path: "/fork/web/-/pipelines/9",
                    ...(projectId === undefined ? {} : { project: { id: projectId } }),
                    stages: { nodes: stages, pageInfo: { hasNextPage } },
                  },
          },
        },
      },
    });
  }

  it("shows every job under its stage", () => {
    const stages = expectSuccess(
      decodePipelineStageChecksJson(
        stagesJson([
          {
            name: "build",
            status: "success",
            jobs: {
              nodes: [
                { name: "compile", status: "FAILED", retried: true, webPath: "/acme/web/-/jobs/1" },
                {
                  name: "compile",
                  status: "SUCCESS",
                  detailedStatus: { label: "passed" },
                  webPath: "/acme/web/-/jobs/2",
                },
              ],
            },
          },
          {
            name: "test",
            status: "failed",
            jobs: {
              nodes: [
                {
                  name: "unit",
                  status: "FAILED",
                  allowFailure: false,
                  webPath: "/acme/web/-/jobs/3",
                },
                {
                  name: "lint",
                  status: "FAILED",
                  allowFailure: true,
                  webPath: "/acme/web/-/jobs/4",
                },
                { name: "slow", status: "CANCELED", webPath: "/acme/web/-/jobs/5" },
                { name: "e2e", status: "RUNNING", webPath: "/acme/web/-/jobs/6" },
                {
                  name: "flaky",
                  status: "CANCELED",
                  allowFailure: true,
                  webPath: "/acme/web/-/jobs/8",
                },
              ],
            },
          },
          {
            name: "deploy",
            status: "manual",
            jobs: { nodes: [{ name: "release", status: "MANUAL", webPath: "/acme/web/-/jobs/7" }] },
          },
          {
            name: "external",
            status: "success",
            jobs: {
              nodes: [
                {
                  id: "gid://gitlab/GenericCommitStatus/9",
                  name: "Workers Builds: web",
                  status: "SUCCESS",
                  webPath: "/acme/web/-/jobs/9",
                  detailedStatus: {
                    label: "passed",
                    detailsPath: "https://dash.cloudflare.com/account/workers/builds/abc",
                  },
                },
              ],
            },
          },
        ]),
        "https://gitlab.example.com",
      ),
    );
    const checks = stages?.checks;

    expect(stages?.pipelineId).toBe(9);
    expect(stages?.unlistedStages).toEqual([]);
    expect(checks?.map((check) => [check.name, check.status, check.url])).toEqual([
      ["build / compile", "success", "https://gitlab.example.com/acme/web/-/jobs/2"],
      ["test / unit", "failure", "https://gitlab.example.com/acme/web/-/jobs/3"],
      ["test / lint", "neutral", "https://gitlab.example.com/acme/web/-/jobs/4"],
      ["test / slow", "cancelled", "https://gitlab.example.com/acme/web/-/jobs/5"],
      ["test / e2e", "pending", "https://gitlab.example.com/acme/web/-/jobs/6"],
      ["test / flaky", "neutral", "https://gitlab.example.com/acme/web/-/jobs/8"],
      ["deploy / release", "neutral", "https://gitlab.example.com/acme/web/-/jobs/7"],
      [
        "external / Workers Builds: web",
        "success",
        "https://dash.cloudflare.com/account/workers/builds/abc",
      ],
    ]);
    expect(checks?.[0]?.description).toBe("passed");
  });

  it("validates external detailsPath URLs and falls back to webPath when unusable", () => {
    const stages = expectSuccess(
      decodePipelineStageChecksJson(
        stagesJson([
          {
            name: "external",
            status: "success",
            jobs: {
              nodes: [
                {
                  name: "uppercase scheme",
                  status: "SUCCESS",
                  webPath: "/acme/web/-/jobs/10",
                  detailedStatus: {
                    label: "passed",
                    detailsPath: "HTTPS://ci.example.org/runs/10",
                  },
                },
                {
                  name: "malformed url",
                  status: "SUCCESS",
                  webPath: "/acme/web/-/jobs/11",
                  detailedStatus: {
                    label: "passed",
                    detailsPath: "https://bad host/runs/11",
                  },
                },
                {
                  name: "unsafe scheme",
                  status: "SUCCESS",
                  webPath: "/acme/web/-/jobs/12",
                  detailedStatus: {
                    label: "passed",
                    detailsPath: "javascript:alert(1)",
                  },
                },
              ],
            },
          },
        ]),
        "https://gitlab.example.com",
      ),
    );

    expect(stages?.checks.map((check) => [check.name, check.url])).toEqual([
      ["external / uppercase scheme", "https://ci.example.org/runs/10"],
      ["external / malformed url", "https://gitlab.example.com/acme/web/-/jobs/11"],
      ["external / unsafe scheme", "https://gitlab.example.com/acme/web/-/jobs/12"],
    ]);
  });
});

describe("decodeNotesJson", () => {
  it("keeps comments and drops GitLab's own activity notes", () => {
    const notes = expectSuccess(
      decodeNotesJson(
        JSON.stringify([
          {
            id: 1,
            body: "assigned to @bilal",
            system: true,
            created_at: "2026-07-01T00:00:00Z",
          },
          {
            id: 2,
            body: "Looks good.",
            author: { username: "julius" },
            created_at: "2026-07-02T00:00:00Z",
          },
          { id: 3, body: "   ", created_at: "2026-07-03T00:00:00Z" },
        ]),
      ),
    );

    expect(notes.comments).toHaveLength(1);
    expect(notes.comments[0]).toMatchObject({
      id: "2",
      kind: "issue-comment",
      body: "Looks good.",
    });
    expect(notes.rawCount).toBe(3);
  });

  it("reads a line note as a review comment on its file", () => {
    const notes = expectSuccess(
      decodeNotesJson(
        JSON.stringify([
          {
            id: 7,
            type: "DiffNote",
            body: "Rename this.",
            created_at: "2026-07-02T00:00:00Z",
            position: { new_path: "src/app.ts", old_path: "src/old.ts" },
          },
        ]),
      ),
    );

    expect(notes.comments[0]).toMatchObject({ kind: "review-comment", path: "src/app.ts" });
  });
});

describe("decodeMergeRequestDiffsJson", () => {
  it("assembles a unified patch GitLab does not return", () => {
    const result = expectSuccess(
      decodeMergeRequestDiffsJson(
        JSON.stringify([
          {
            old_path: "src/app.ts",
            new_path: "src/app.ts",
            diff: "@@ -1 +1 @@\n-old\n+new\n",
          },
        ]),
      ),
    );

    expect(result.patch).toBe(
      [
        "diff --git a/src/app.ts b/src/app.ts",
        "--- a/src/app.ts",
        "+++ b/src/app.ts",
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "",
      ].join("\n"),
    );
    expect(result.truncated).toBe(false);
  });

  it("points a new file at /dev/null on the left and a deleted file on the right", () => {
    const result = expectSuccess(
      decodeMergeRequestDiffsJson(
        JSON.stringify([
          {
            old_path: "src/new.ts",
            new_path: "src/new.ts",
            new_file: true,
            b_mode: "100755",
            diff: "@@ -0,0 +1 @@\n+hello\n",
          },
          {
            old_path: "src/gone.ts",
            new_path: "src/gone.ts",
            deleted_file: true,
            diff: "@@ -1 +0,0 @@\n-bye\n",
          },
        ]),
      ),
    );

    expect(result.patch).toContain("new file mode 100755");
    expect(result.patch).toContain("--- /dev/null");
    expect(result.patch).toContain("deleted file mode 100644");
    expect(result.patch).toContain("+++ /dev/null");
  });
});

describe("decodeTriggerJobChecksJson", () => {
  it("reads a downstream failure or cancellation GitLab was told to allow as neutral", () => {
    const result = expectSuccess(
      decodeTriggerJobChecksJson(
        JSON.stringify([
          { name: "e2e", allow_failure: true, downstream_pipeline: { status: "failed" } },
          { name: "deploy", allow_failure: false, downstream_pipeline: { status: "running" } },
          { name: "smoke", allow_failure: true, downstream_pipeline: { status: "canceled" } },
          { name: 7 },
        ]),
      ),
    );

    expect(result.checks.map((check) => [check.name, check.status])).toEqual([
      ["e2e", "neutral"],
      ["deploy", "pending"],
      ["smoke", "neutral"],
    ]);
    expect(result.rawCount).toBe(4);
    expect(result.unreadable).toBe(1);
  });

  it("reads only the stages asked for, named as the stage checks name them", () => {
    const result = expectSuccess(
      decodeTriggerJobChecksJson(
        JSON.stringify([
          { name: "docs", stage: "build", downstream_pipeline: { status: "failed" } },
          { name: "child", stage: "deploy", downstream_pipeline: { status: "failed" } },
          // Its stage is unknown, so it could be in one asked for.
          { name: "other", downstream_pipeline: { status: "success" } },
        ]),
        ["build"],
      ),
    );

    expect(result.checks.map((check) => [check.name, check.status])).toEqual([
      ["build / docs", "failure"],
    ]);
    expect(result.unreadable).toBe(1);
  });
});

describe("decodeAwardEmojiJson", () => {
  it("reads MR-level awards, keys per-note awards by the REST id inside their gid, ignores an award outside the eight, and collects bot note authors", () => {
    const result = expectSuccess(
      decodeAwardEmojiJson(
        JSON.stringify({
          data: {
            currentUser: { username: "bilal" },
            project: {
              mergeRequest: {
                awardEmoji: {
                  nodes: [
                    { name: "thumbsup", user: { username: "bilal" } },
                    { name: "thumbsup", user: { username: "julius" } },
                  ],
                },
                notes: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "gid://gitlab/DiffNote/42",
                      author: { username: "julius", bot: false },
                      awardEmoji: { nodes: [{ name: "heart", user: { username: "julius" } }] },
                    },
                    {
                      id: "gid://gitlab/Note/7",
                      author: { username: "project_278964_bot_89f97e2c", bot: true },
                      awardEmoji: {
                        nodes: [{ name: "partyparrot", user: { username: "bilal" } }],
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
      ),
    );

    expect(result.reactions).toEqual([
      { content: "thumbs-up", count: 2, actors: ["julius"], viewerHasReacted: true },
    ]);
    expect([...result.reactionsByNoteId]).toEqual([
      ["42", [{ content: "heart", count: 1, actors: ["julius"], viewerHasReacted: false }]],
    ]);
    expect([...result.botLogins]).toEqual(["project_278964_bot_89f97e2c"]);
    expect(result.nextCursor).toBeNull();
  });
});

describe("decodeListStatesJson", () => {
  const statesOf = (enterprise: boolean | null, nodes: ReadonlyArray<unknown>) =>
    expectSuccess(
      decodeListStatesJson(
        JSON.stringify({
          data: {
            metadata: enterprise === null ? null : { enterprise },
            project: { mergeRequests: { nodes } },
          },
        }),
      ),
    );
  const approvedBy = (...usernames: ReadonlyArray<string>) => ({
    nodes: usernames.map((username) => ({ username })),
  });
  const reviewers = (...reviewStates: ReadonlyArray<string>) => ({
    nodes: reviewStates.map((reviewState) => ({ mergeRequestInteraction: { reviewState } })),
  });

  it.each([
    {
      reading: "an approval short of Enterprise approval rules",
      enterprise: true,
      approval: { approved: false, approvedBy: approvedBy("GitLabDuo") },
      decision: "review-required",
    },
    {
      reading: "Enterprise approval rules no one has approved against",
      enterprise: true,
      approval: { approved: false, approvedBy: approvedBy() },
      decision: "review-required",
    },
    {
      reading: "Enterprise approval rules met",
      enterprise: true,
      approval: { approved: true, approvedBy: approvedBy("julius") },
      decision: "approved",
    },
    {
      reading: "Enterprise without approval rules or approvals",
      enterprise: true,
      approval: { approved: true, approvedBy: approvedBy() },
      decision: null,
    },
    {
      reading: "Community Edition with an approval",
      enterprise: false,
      approval: { approved: true, approvedBy: approvedBy("julius") },
      decision: "approved",
    },
    {
      reading: "Community Edition without approvals",
      enterprise: false,
      approval: { approved: false, approvedBy: approvedBy() },
      decision: null,
    },
    {
      reading: "a reviewer requesting changes after another approved",
      enterprise: true,
      approval: {
        approved: true,
        approvedBy: approvedBy("julius"),
        reviewers: reviewers("APPROVED", "REQUESTED_CHANGES"),
      },
      decision: "changes-requested",
    },
    {
      reading: "a Community Edition reviewer requesting changes",
      enterprise: false,
      approval: {
        approved: false,
        approvedBy: approvedBy(),
        reviewers: reviewers("REQUESTED_CHANGES"),
      },
      decision: "changes-requested",
    },
    {
      reading: "reviewers who have not asked for changes",
      enterprise: false,
      approval: {
        approved: true,
        approvedBy: approvedBy("julius"),
        reviewers: reviewers("UNREVIEWED", "REVIEWED"),
      },
      decision: "approved",
    },
  ])("reads $reading as $decision", ({ enterprise, approval, decision }) => {
    expect([...statesOf(enterprise, [{ iid: "7", ...approval }])]).toEqual([
      [7, { reviewDecision: decision, checksState: null }],
    ]);
  });

  it.each([
    { pipeline: { status: "SUCCESS" }, checksState: "passing" },
    { pipeline: { status: "FAILED" }, checksState: "failing" },
    { pipeline: { status: "CANCELED" }, checksState: "failing" },
    { pipeline: { status: "RUNNING" }, checksState: "pending" },
    {
      pipeline: { status: "RUNNING", failed: { nodes: [{ allowFailure: false }] } },
      checksState: "failing",
    },
    {
      pipeline: { status: "RUNNING", failed: { nodes: [{ allowFailure: true }] } },
      checksState: "pending",
    },
    {
      pipeline: { status: "RUNNING", failed: { count: 25, nodes: [{ allowFailure: true }] } },
      checksState: "pending",
    },
    { pipeline: { status: "WAITING_FOR_RESOURCE" }, checksState: "pending" },
    { pipeline: { status: "MANUAL" }, checksState: null },
    { pipeline: { status: "SKIPPED" }, checksState: null },
    { pipeline: null, checksState: null },
  ])(
    "reads a $pipeline.status head pipeline with failed jobs $pipeline.failed.nodes as $checksState checks",
    ({ pipeline, checksState }) => {
      expect([
        ...statesOf(false, [
          { iid: "7", approved: false, approvedBy: approvedBy(), headPipeline: pipeline },
        ]),
      ]).toEqual([[7, { reviewDecision: null, checksState }]]);
    },
  );
});

describe("decodeReferenceCandidatesJson", () => {
  it("prefixes merge requests with ! and skips malformed entries", () => {
    const raw = JSON.stringify([
      { iid: 5, title: "Ship it", state: "merged" },
      { iid: 6, title: "Draft", state: "opened" },
      { iid: 7, title: "Locked", state: "locked" },
      { title: "No iid", state: "opened" },
    ]);
    const decoded = decodeReferenceCandidatesJson(raw, "change-request");
    expect(Result.isSuccess(decoded) && decoded.success).toEqual({
      items: [
        { reference: "!5", kind: "change-request", number: 5, title: "Ship it", state: "merged" },
        { reference: "!6", kind: "change-request", number: 6, title: "Draft", state: "open" },
        { reference: "!7", kind: "change-request", number: 7, title: "Locked", state: "closed" },
      ],
      rawCount: 4,
    });
    const issues = decodeReferenceCandidatesJson(raw, "issue");
    expect(Result.isSuccess(issues) && issues.success.items[0]?.reference).toBe("#5");
  });
});

describe("decodeMergeRequestGraphqlListJson", () => {
  it("reads a row and its review state in one page, counting rows it cannot read", () => {
    const page = expectSuccess(
      decodeMergeRequestGraphqlListJson(
        JSON.stringify({
          data: {
            metadata: { enterprise: false },
            project: {
              mergeRequests: {
                pageInfo: { hasNextPage: true, endCursor: "eyJpZCI6IjcifQ" },
                nodes: [
                  {
                    iid: "7",
                    title: "Add the merge requests page",
                    webUrl: "https://gitlab.com/acme/web/-/merge_requests/7",
                    state: "opened",
                    draft: true,
                    createdAt: "2026-07-01T00:00:00Z",
                    updatedAt: "2026-07-02T00:00:00Z",
                    sourceBranch: "feat/page",
                    targetBranch: "main",
                    conflicts: true,
                    mergeStatusEnum: "CHECKING",
                    author: {
                      username: "bilal",
                      name: "Bilal",
                      avatarUrl: "/uploads/-/system/user/avatar/42/avatar.png?v=1",
                    },
                    labels: { nodes: [{ title: "bug", color: "#E24329", description: null }] },
                    approved: false,
                    approvedBy: { nodes: [] },
                    reviewers: {
                      nodes: [
                        {
                          username: "julius",
                          mergeRequestInteraction: { reviewState: "REQUESTED_CHANGES" },
                        },
                      ],
                    },
                    headPipeline: { status: "FAILED" },
                  },
                  { iid: "8" },
                ],
              },
            },
          },
        }),
      ),
    );

    expect(page.items).toEqual([
      expect.objectContaining({
        number: 7,
        author: {
          login: "bilal",
          name: "Bilal",
          avatarUrl: "https://gitlab.com/uploads/-/system/user/avatar/42/avatar.png?v=1",
        },
        state: "open",
        isDraft: true,
        mergeability: "conflicting",
        reviewRequestLogins: ["julius"],
        labels: [{ name: "bug", color: "#E24329", description: null }],
      }),
    ]);
    expect([...page.states]).toEqual([
      [7, { reviewDecision: "changes-requested", checksState: "failing" }],
    ]);
    expect(page).toMatchObject({ rawCount: 2, hasNextPage: true, endCursor: "eyJpZCI6IjcifQ" });
  });
});

describe("decodeGraphqlListSupportJson", () => {
  it.each([
    { version: "17.8.4", supported: false },
    { version: "17.9.0", supported: true },
    { version: "19.6.0-pre", supported: true },
    { version: null, supported: false },
  ])("reads GitLab $version as supported: $supported", ({ version, supported }) => {
    expect(
      expectSuccess(
        decodeGraphqlListSupportJson(JSON.stringify({ data: { metadata: { version } } })),
      ),
    ).toBe(supported);
  });
});

describe("decodeMergeRequestWatchFingerprintJson", () => {
  const pipeline = (
    status: string,
    downstream: string,
    failed: ReadonlyArray<string> = [],
    moreBridges = false,
  ) => ({
    id: "gid://gitlab/Ci::Pipeline/9",
    status,
    succeeded: { count: 3 },
    failed: { count: failed.length, nodes: failed.map((id) => ({ id })) },
    stopped: { count: 0 },
    jobs: {
      pageInfo: { hasNextPage: moreBridges },
      nodes: [
        {
          name: "deploy",
          status,
          downstreamPipeline: { id: "gid://gitlab/Ci::Pipeline/10", status: downstream },
        },
      ],
    },
  });
  const edit = (at: string, resolved = false) => ({
    lastEditedAt: at,
    lastEditedBy: { username: "reviewer" },
    resolved,
  });
  const read = (overrides: Record<string, unknown>) =>
    expectSuccess(
      decodeMergeRequestWatchFingerprintJson(
        JSON.stringify({
          data: {
            project: {
              mergeRequest: {
                state: "opened",
                mergeStatusEnum: "CAN_BE_MERGED",
                detailedMergeStatus: "MERGEABLE",
                conflicts: false,
                diffHeadSha: "a".repeat(40),
                userPermissions: { updateMergeRequest: true },
                headPipeline: pipeline("RUNNING", "RUNNING"),
                userNotesCount: 2,
                notes: {
                  nodes: [
                    edit("2026-07-02T00:00:00Z"),
                    { lastEditedAt: null, lastEditedBy: null, resolved: null },
                    edit("2026-07-01T00:00:00Z"),
                  ],
                },
                ...overrides,
              },
            },
          },
        }),
      ),
    );

  // A remarks change makes the watch reread every comment, so pipeline progress must not touch it.
  it("moves pipeline progress into status and comment edits into remarks", () => {
    const base = read({});
    const passed = read({ headPipeline: pipeline("SUCCESS", "RUNNING") });
    const downstreamPassed = read({ headPipeline: pipeline("SUCCESS", "SUCCESS") });
    const jobFailed = read({ headPipeline: pipeline("RUNNING", "RUNNING", ["job/1"]) });
    // A retried failure running again while another job fails leaves every count unchanged.
    const otherJobFailed = read({ headPipeline: pipeline("RUNNING", "RUNNING", ["job/2"]) });
    const edited = read({ notes: { nodes: [edit("2026-07-03T00:00:00Z")] } });
    // Resolving a thread restamps its notes without an edit, so it must not reread comments.
    const resolved = read({
      notes: { nodes: [edit("2026-07-02T00:00:00Z"), edit("2026-07-03T00:00:00Z", true)] },
    });

    expect(base?.remarks).toBe("2 2026-07-02T00:00:00Z");
    expect(passed?.status).not.toBe(base?.status);
    expect(downstreamPassed?.status).not.toBe(passed?.status);
    expect(jobFailed?.status).not.toBe(base?.status);
    expect(otherJobFailed?.status).not.toBe(jobFailed?.status);
    expect(passed?.remarks).toBe(base?.remarks);
    expect(edited?.status).toBe(base?.status);
    expect(edited?.remarks).not.toBe(base?.remarks);
    expect(resolved?.remarks).toBe(base?.remarks);
    expect(read({ userNotesCount: 3 })?.remarks).not.toBe(base?.remarks);
    // A target branch moving on leaves merge_status at can_be_merged on fast-forward projects.
    expect(read({ detailedMergeStatus: "NEED_REBASE" })?.status).not.toBe(base?.status);
  });

  // Only the REST read asks GitLab to recheck mergeability, and only for viewers who can update.
});
