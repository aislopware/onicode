import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, afterEach, expect, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";

import { VcsProcessExitError, VcsProcessTimeoutError } from "@onicode/contracts";

import * as HostProcess from "@onicode/shared/HostProcess";
import * as MacOsKeychain from "@onicode/shared/macosKeychain";
import type * as SourceControlHost from "@onicode/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@onicode/source-control-testing/TestSourceControlHost";
import * as GitLabCli from "./GitLabCli.ts";
import { userFacingSourceControlDetail } from "@onicode/source-control-core/server/SourceControlProvider";

const mockedRun = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>();
const layer = it.layer(
  GitLabCli.layer.pipe(
    Layer.provide(TestSourceControlHost.layer({ process: { run: mockedRun } })),
    // The default host as GITLAB_HOST may spell it, with its default port.
    Layer.provide(
      Layer.succeed(HostProcess.Environment, { GITLAB_HOST: "https://gitlab.com:443" }),
    ),
    Layer.provideMerge(NodeServices.layer),
  ),
);

function processOutput(stdout: string): SourceControlHost.SourceControlProcessOutput {
  return {
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

afterEach(() => {
  mockedRun.mockReset();
});

layer("GitLabCli.layer", (it) => {
  it.effect("parses merge request view output", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            JSON.stringify({
              iid: 42,
              title: "Add MR thread creation",
              web_url: "https://gitlab.com/aislopware/onicode/-/merge_requests/42",
              target_branch: "main\u00a0",
              source_branch: "feature/mr-threads",
              sha: "a".repeat(40),
              state: "closed",
              closed_at: "2026-08-23T10:00:00Z",
              source_project_id: 101,
              target_project_id: 100,
              source_project: {
                path_with_namespace: "octocat/onicode",
              },
            }),
          ),
        ),
      );

      const result = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.getMergeRequest({
          cwd: "/repo",
          reference: "42",
        });
      });

      assert.deepStrictEqual(result, {
        number: 42,
        title: "Add MR thread creation",
        url: "https://gitlab.com/aislopware/onicode/-/merge_requests/42",
        baseRefName: "main\u00a0",
        headRefName: "feature/mr-threads",
        headSha: "a".repeat(40),
        state: "closed",
        closedAt: "2026-08-23T10:00:00Z",
        mergedAt: null,
        isCrossRepository: true,
        headRepositoryNameWithOwner: "octocat/onicode",
        headRepositoryOwnerLogin: "octocat",
      });
      expect(mockedRun).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: ["mr", "view", "--output", "json", "--", "42"],
        }),
      );
      const classifyFailure = mockedRun.mock.calls.at(-1)?.[0].classifyFailure;
      assert.strictEqual(
        classifyFailure?.(
          "x gitlab.example.test has not been authenticated with glab. Run `glab auth login`",
        ),
        "authentication",
      );
      assert.strictEqual(
        classifyFailure?.(
          'Failed to get merge request 42: oauth2: "invalid_grant" "The provided authorization grant is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client."',
        ),
        "authentication",
      );
    }),
  );

  it.effect("keeps a nonbreaking space at the end of the default branch", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(
        Effect.succeed(processOutput(JSON.stringify({ default_branch: "main\u00a0" }))),
      );
      const glab = yield* GitLabCli.GitLabCli;
      assert.strictEqual(yield* glab.getDefaultBranch({ cwd: "/repo" }), "main\u00a0");
    }),
  );

  // A strictly confined glab (Snap) has a private /tmp, so it cannot open the server's body file.
  it.effect("sends the merge request description to glab on stdin, not as a file path", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bodyDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-gitlab-mr-body-" });
      const bodyFile = path.join(bodyDir, "onicode-pr-body.md");
      yield* fileSystem.writeFileString(bodyFile, "## Summary\n\nFixes the thing.\n");
      mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));

      const glab = yield* GitLabCli.GitLabCli;
      yield* glab.createMergeRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "feature/mr",
        title: "Add MR",
        bodyFile,
      });

      const call = mockedRun.mock.calls.at(-1)?.[0];
      expect(call?.args.join(" ")).not.toContain(bodyFile);
      expect(call?.args).toContain("description=@-");
      expect(call?.args).toContain("title=Add MR");
      assert.strictEqual(call?.stdin, "## Summary\n\nFixes the thing.\n");

      mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));
      yield* glab.createMergeRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "feature/mr",
        title: "Add MR",
        bodyFile,
        draft: true,
      });
      expect(mockedRun.mock.calls.at(-1)?.[0]?.args).toContain("title=Draft: Add MR");

      mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));
      yield* glab.createMergeRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "feature/mr",
        title: "[Draft] Add MR",
        bodyFile,
        draft: true,
      });
      expect(mockedRun.mock.calls.at(-1)?.[0]?.args).toContain("title=[Draft] Add MR");

      mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));
      yield* glab.createMergeRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "feature/mr",
        title: "draft: Add MR",
        bodyFile,
        draft: true,
      });
      expect(mockedRun.mock.calls.at(-1)?.[0]?.args).toContain("title=draft: Add MR");

      // GitLab 14.8 stopped treating WIP: as a draft marker.
      mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));
      yield* glab.createMergeRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "feature/mr",
        title: "WIP: Add MR",
        bodyFile,
        draft: true,
      });
      expect(mockedRun.mock.calls.at(-1)?.[0]?.args).toContain("title=Draft: WIP: Add MR");
    }).pipe(Effect.scoped),
  );

  it.effect("fails with a typed error and skips glab when the description cannot be read", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bodyDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-gitlab-mr-body-" });
      const glab = yield* GitLabCli.GitLabCli;
      const error = yield* glab
        .createMergeRequest({
          cwd: "/repo",
          baseBranch: "main",
          headSelector: "feature/mr",
          title: "Add MR",
          bodyFile: path.join(bodyDir, "missing.md"),
        })
        .pipe(Effect.flip);

      assert.strictEqual(error._tag, "GitLabMergeRequestBodyReadError");
      assert.strictEqual(error.detail, "The merge request description could not be read.");
      expect(mockedRun).not.toHaveBeenCalled();
    }).pipe(Effect.scoped),
  );

  it.effect("skips invalid entries when parsing MR lists", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            JSON.stringify([
              {
                iid: 0,
                title: "invalid",
                web_url: "https://gitlab.com/aislopware/onicode/-/merge_requests/0",
                target_branch: "main",
                source_branch: "feature/invalid",
              },
              {
                iid: 43,
                title: "  Valid MR  ",
                web_url: " https://gitlab.com/aislopware/onicode/-/merge_requests/43 ",
                target_branch: " main ",
                source_branch: " feature/mr-list ",
                state: "merged",
                merged_at: "2026-08-23T11:00:00Z",
              },
            ]),
          ),
        ),
      );

      const result = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.listMergeRequests({
          cwd: "/repo",
          headSelector: "feature/mr-list",
          state: "all",
        });
      });

      assert.deepStrictEqual(result, [
        {
          number: 43,
          title: "Valid MR",
          url: "https://gitlab.com/aislopware/onicode/-/merge_requests/43",
          baseRefName: "main",
          headRefName: "feature/mr-list",
          state: "merged",
          closedAt: null,
          mergedAt: "2026-08-23T11:00:00Z",
        },
      ]);
      expect(mockedRun).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: [
            "mr",
            "list",
            "--source-branch",
            "feature/mr-list",
            "--all",
            "--per-page",
            "20",
            "--output",
            "json",
          ],
        }),
      );
    }),
  );

  it.effect(
    "retries oversized MR lists with smaller pages without losing same-named branches",
    () =>
      Effect.gen(function* () {
        const entries = Array.from({ length: 4 }, (_, index) => ({
          iid: index + 1,
          title: "MR " + index,
          // The first alone escapes past the default 1 MB cap; together they pass the list cap.
          description: index === 0 ? '"'.repeat(600_000) : "x".repeat(3_000_000),
          web_url: "https://gitlab.com/acme/web/-/merge_requests/" + (index + 1),
          target_branch: "main",
          source_branch: "feature",
          source_project_id: index === 3 ? 100 : 101,
          target_project_id: 100,
        }));
        mockedRun.mockImplementation((input) => {
          const size = Number(input.args[input.args.indexOf("--per-page") + 1]);
          const pageIndex = input.args.indexOf("--page");
          const page = pageIndex < 0 ? 1 : Number(input.args[pageIndex + 1]);
          const raw = JSON.stringify(entries.slice((page - 1) * size, page * size));
          const cap = input.maxOutputBytes ?? 1_000_000;
          return Effect.succeed({
            ...processOutput(raw.slice(0, cap)),
            stdoutTruncated: raw.length > cap,
          });
        });
        const glab = yield* GitLabCli.GitLabCli;
        const result = yield* glab.listMergeRequests({
          cwd: "/repo",
          headSelector: "feature",
          state: "open",
          limit: 4,
        });
        assert.deepStrictEqual(
          result.map((mr) => mr.number),
          [1, 2, 3, 4],
        );
        assert.strictEqual(result[3]?.isCrossRepository, false);
      }),
  );

  it.effect("lists another project's MRs through the checkout's host", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("[]")));
      const glab = yield* GitLabCli.GitLabCli;
      yield* glab.listMergeRequests({
        cwd: "/repo",
        headSelector: "feature/fork-work",
        state: "all",
        repository: "you/repo",
      });
      expect(mockedRun).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          args: [
            "api",
            "projects/you%2Frepo/merge_requests?source_branch=feature%2Ffork-work&state=all&per_page=20&page=1",
          ],
        }),
      );
    }),
  );

  it.effect("creates same-project MRs without a repository lookup", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const bodyFile = yield* fileSystem.makeTempFileScoped({ prefix: "oni-gitlab-mr-body-" });
      mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));
      const glab = yield* GitLabCli.GitLabCli;
      yield* glab.createMergeRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "feature/fix",
        title: "Fix remote flow",
        bodyFile,
      });
      expect(mockedRun).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          args: [
            "api",
            "--method",
            "POST",
            "projects/:fullpath/merge_requests",
            "--raw-field",
            "source_branch=feature/fix",
            "--raw-field",
            "target_branch=main",
            "--raw-field",
            "title=Fix remote flow",
            "--field",
            "description=@-",
          ],
        }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("surfaces a friendly error when the merge request is not found", () =>
    Effect.gen(function* () {
      const cause = new VcsProcessExitError({
        operation: "GitLabCli.execute",
        command: "glab",
        cwd: "/repo",
        exitCode: 1,
        detail: "GET 404 merge request not found",
        failureKind: "not-found",
      });
      mockedRun.mockReturnValueOnce(Effect.fail(cause));

      const error = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.getMergeRequest({
          cwd: "/repo",
          reference: "4888",
        });
      }).pipe(Effect.flip);

      assert.equal(error.message.includes("Merge request 4888 was not found"), true);
      assert.strictEqual(error._tag, "GitLabMergeRequestNotFoundError");
      assert.strictEqual(error.command, "glab");
      assert.strictEqual(error.cwd, "/repo");
      assert.strictEqual(error.cause, cause);
      assert.equal(error.message.includes(cause.detail), false);
    }),
  );

  it.effect.each([
    { repository: "group/project", args: ["api", "projects/group%2Fproject"], env: {} },
    {
      repository: "https://gitlab.example.com:8443/group/sub/project.git",
      args: ["api", "--hostname", "gitlab.example.com:8443", "projects/group%2Fsub%2Fproject"],
      // The environment token is the default host's login, not this host's.
      env: { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" },
    },
    {
      repository: "https://gitlab.com/group/project/-/tree/main",
      args: ["api", "--hostname", "gitlab.com", "projects/group%2Fproject"],
      env: {},
    },
  ])("looks up $repository by its project path", ({ repository, args, env }) =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            JSON.stringify({
              path_with_namespace: "group/project",
              web_url: "https://sourcecontrol.example.com/group/project",
              http_url_to_repo: "https://sourcecontrol.example.com/group/project.git",
              ssh_url_to_repo: "git@sourcecontrol.example.com:group/project.git",
            }),
          ),
        ),
      );

      const glab = yield* GitLabCli.GitLabCli;
      yield* glab.getRepositoryCloneUrls({ cwd: "/repo", repository });

      expect(mockedRun).toHaveBeenCalledWith(
        expect.objectContaining({ command: "glab", args, env }),
      );
    }),
  );

  it.effect.each(
    (["getMergeRequest", "checkoutMergeRequest"] as const).flatMap((method) => [
      { method, reference: "42", env: {} },
      { method, reference: "feature/mr-threads", env: {} },
      { method, reference: "https://gitlab.com/group/project/-/merge_requests/42", env: {} },
      {
        method,
        reference: "https://gitlab.example.com/group/project/-/merge_requests/42",
        // The environment token is the default host's login, not this host's.
        env: { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" },
      },
      {
        method,
        reference: "//gitlab.example.com/group/project/-/merge_requests/42",
        env: { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" },
      },
      {
        method,
        // Another port on the default host, which glab still reaches over https.
        reference: "http://gitlab.com:80/group/project/-/merge_requests/42",
        env: { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" },
      },
    ]),
  )(
    "$method $reference keeps the environment token only for its host",
    ({ method, reference, env }) =>
      Effect.gen(function* () {
        mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("")));

        const glab = yield* GitLabCli.GitLabCli;
        yield* glab[method]({ cwd: "/repo", reference }).pipe(Effect.ignore);

        expect(mockedRun).toHaveBeenCalledWith(expect.objectContaining({ command: "glab", env }));
      }),
  );

  it.effect.each([
    { host: "gitlab.com", withheld: {} },
    {
      host: "gitlab.example.com",
      withheld: { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" },
    },
  ])(
    "sends the environment token to a project on $host only when it is glab's default host",
    ({ host, withheld }) =>
      Effect.gen(function* () {
        mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));

        const glab = yield* GitLabCli.GitLabCli;
        yield* glab.execute({ cwd: "/repo", host, args: ["api", "user"] });

        expect(mockedRun).toHaveBeenCalledWith(
          expect.objectContaining({ env: { GITLAB_HOST: host, ...withheld } }),
        );
      }),
  );

  it.effect.each([
    { remote: "git@gitlab.com:group/project.git", reference: "42", withheld: {} },
    {
      remote: "https://gitlab.example.com/group/project.git",
      reference: "42",
      withheld: { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" },
    },
    {
      remote: "git+ssh://git@gitlab.example.com/project.git",
      reference: "42",
      withheld: { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" },
    },
    {
      remote: "git@gitlab.com:group/project.git",
      reference: "https://gitlab.example.com/group/project/-/merge_requests/42",
      withheld: { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" },
    },
    { remote: "https://gitlab.com/group/project.git", reference: "42", withheld: {} },
    {
      remote: "https://gitlab.com:8443/group/project.git",
      reference: "42",
      withheld: { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" },
    },
    {
      remote: "",
      reference: "42",
      environment: { GITLAB_HOST: " " },
      withheld: { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" },
    },
  ] as ReadonlyArray<{
    remote: string;
    reference: string;
    environment?: NodeJS.ProcessEnv;
    withheld: Record<string, string>;
  }>)(
    "keeps the environment token from the host glab picks for $reference in a $remote checkout",
    ({ remote, reference, environment, withheld }) =>
      Effect.gen(function* () {
        const environments: Array<unknown> = [];
        const glab = yield* GitLabCli.make.pipe(
          Effect.provide(
            TestSourceControlHost.layer({
              process: {
                run: (input) => {
                  if (input.command === "git")
                    return Effect.succeed(
                      processOutput(remote === "" ? "" : `origin\t${remote} (fetch)\n`),
                    );
                  environments.push(input.env);
                  return Effect.succeed(processOutput("{}"));
                },
              },
            }),
          ),
          Effect.provideService(HostProcess.Environment, {
            GITLAB_TOKEN: "default-host-token",
            ...environment,
          }),
        );
        yield* glab.checkoutMergeRequest({ cwd: "/repo", reference });

        assert.deepStrictEqual(environments, [withheld]);
      }),
  );

  it.effect.each([
    {
      failureKind: "not-found",
      repository: "missing/\tproject",
      auth: processOutput("gitlab.com\n  ✓ Logged in to gitlab.com as alice (GITLAB_TOKEN)\n"),
      authCall: { args: ["auth", "status", "--hostname", "gitlab.com"], env: {} },
      detail: "Repository missing/ project was not found. Check the owner and name and try again.",
    },
    // A login for another host does not reach a private project on the default host.
    {
      failureKind: "not-found",
      repository: "group/private",
      auth: processOutput(
        "gitlab.work.internal\n  ✓ Logged in to gitlab.work.internal as alice (keyring)\ngitlab.com\n  x gitlab.com has not been authenticated with glab.\n",
      ),
      authCall: { args: ["auth", "status", "--hostname", "gitlab.com"], env: {} },
      detail:
        "Repository group/private was not found, or gitlab.com hides it because glab is not signed in there. Run `glab auth login --hostname gitlab.com` and try again.",
    },
    {
      failureKind: "command-failed",
      repository: "missing/\tproject",
      auth: null,
      authCall: null,
      detail: undefined,
    },
    // GitLab reads a private project as missing to glab with no login for its host, and the
    // environment token belongs to the default host.
    {
      failureKind: "not-found",
      repository: "https://gitlab.example.com/group/private",
      auth: {
        ...processOutput(""),
        exitCode: ChildProcessSpawner.ExitCode(1),
        stderr:
          "x gitlab.example.com has not been authenticated with glab. Run `glab auth login --hostname gitlab.example.com` to authenticate.",
      },
      authCall: {
        args: ["auth", "status", "--hostname", "gitlab.example.com"],
        env: { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" },
      },
      detail:
        "Repository https://gitlab.example.com/group/private was not found, or gitlab.example.com hides it because glab is not signed in there. Run `glab auth login --hostname gitlab.example.com` and try again.",
    },
  ] as const)(
    "exposes fixed repository lookup details only for not-found ($failureKind $repository)",
    ({ failureKind, repository, auth, authCall, detail }) =>
      Effect.gen(function* () {
        const cause = new VcsProcessExitError({
          operation: "GitLabCli.execute",
          command: "glab",
          cwd: "/repo",
          exitCode: 1,
          detail: "GET 404 project not found",
          failureKind,
        });
        mockedRun.mockReturnValueOnce(Effect.fail(cause));
        if (auth !== null) mockedRun.mockReturnValueOnce(Effect.succeed(auth));

        const error = yield* Effect.gen(function* () {
          const glab = yield* GitLabCli.GitLabCli;
          return yield* glab.getRepositoryCloneUrls({ cwd: "/repo", repository });
        }).pipe(Effect.flip);

        assert.strictEqual(error._tag, "GitLabCliCommandError");
        assert.strictEqual(error.cause, cause);
        assert.strictEqual(userFacingSourceControlDetail(error), detail);
        if (authCall === null) expect(mockedRun).toHaveBeenCalledTimes(1);
        else expect(mockedRun).toHaveBeenLastCalledWith(expect.objectContaining(authCall));
      }),
  );

  it.effect("tells rate limits and an unreachable GitLab from other failures", () =>
    Effect.gen(function* () {
      const cause = new VcsProcessExitError({
        operation: "GitLabCli.execute",
        command: "glab",
        cwd: "/repo",
        exitCode: 1,
        detail: "API rate limit exceeded.",
        failureKind: "rate-limited",
      });
      mockedRun.mockReturnValueOnce(Effect.fail(cause));

      const glab = yield* GitLabCli.GitLabCli;
      const error = yield* glab
        .execute({ cwd: "/repo", args: ["api", "projects"] })
        .pipe(Effect.flip);

      assert.strictEqual(error._tag, "GitLabCliRateLimitError");
      assert.strictEqual(error.cause, cause);

      const refused = new VcsProcessExitError({
        operation: "GitLabCli.execute",
        command: "glab",
        cwd: "/repo",
        exitCode: 1,
        detail: "Process exited with a non-zero status.",
        failureKind: "command-failed",
      });
      for (const [stderr, tag] of [
        ["glab: 502 Bad Gateway", "GitLabCliUnreachableError"],
        ["glab: 507 Insufficient Storage", "GitLabCliUnreachableError"],
        [
          "POST https://gitlab.example.com/api/v4/projects/1/jobs/507/retry: 403 Forbidden",
          "GitLabCliCommandError",
        ],
        [
          'Post "https://gitlab.example.com/api/graphql": dial tcp: lookup gitlab.example.com: no such host',
          "GitLabCliUnreachableError",
        ],
        ["glab: Field 'awardEmoji' doesn't exist on type 'Note'", "GitLabCliCommandError"],
        ["glab: 403 Forbidden", "GitLabCliCommandError"],
        // A 5xx-looking number in a URL is not a server error, and not-found still wins.
        [
          "GET https://gitlab.example.com/api/v4/projects/1/merge_requests/502: 404 Not Found",
          "GitLabCliCommandError",
        ],
      ] as const) {
        mockedRun.mockImplementationOnce((input) => {
          input.classifyFailure?.(stderr);
          return Effect.fail(refused);
        });
        const failure = yield* glab
          .execute({ cwd: "/repo", args: ["api", "graphql"] })
          .pipe(Effect.flip);
        assert.strictEqual(failure._tag, tag);
      }
      mockedRun.mockReturnValueOnce(
        Effect.fail(
          new VcsProcessTimeoutError({
            operation: "GitLabCli.execute",
            command: "glab",
            cwd: "/repo",
            timeoutMs: 30_000,
          }),
        ),
      );
      const timedOut = yield* glab
        .execute({ cwd: "/repo", args: ["api", "graphql"] })
        .pipe(Effect.flip);
      assert.strictEqual(timedOut._tag, "GitLabCliUnreachableError");
    }),
  );
});

it.effect.each([
  // glab takes the first set variable, so a blank one is its (unusable) default host.
  {
    environment: { GITLAB_HOST: " ", GL_HOST: "gitlab.com" },
    reference: "https://gitlab.com/group/project/-/merge_requests/42",
    stripped: true,
  },
  {
    environment: { GL_HOST: "gitlab.example.com" },
    reference: "https://gitlab.example.com/group/project/-/merge_requests/42",
    stripped: false,
  },
  // Over http API calls, an explicit :443 is another port than the default host's.
  {
    environment: { GITLAB_HOST: "gitlab.example.com", GLAB_API_PROTOCOL: "http" },
    reference: "https://gitlab.example.com:443/group/project/-/merge_requests/42",
    stripped: true,
  },
  {
    environment: { GITLAB_HOST: "gitlab.example.com", GLAB_API_PROTOCOL: "http" },
    reference: "http://gitlab.example.com:80/group/project/-/merge_requests/42",
    stripped: false,
  },
])(
  "names the default host as glab does: $environment, $reference",
  ({ environment, reference, stripped }) =>
    Effect.gen(function* () {
      const run = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>(() =>
        Effect.succeed(processOutput("")),
      );
      const glab = yield* GitLabCli.make.pipe(
        Effect.provideService(HostProcess.Environment, environment),
        Effect.provide(
          Layer.mergeAll(TestSourceControlHost.layer({ process: { run } }), NodeServices.layer),
        ),
      );
      yield* glab.checkoutMergeRequest({ cwd: "/repo", reference }).pipe(Effect.ignore);

      expect(run).toHaveBeenCalledWith(
        expect.objectContaining({
          env: stripped ? { GITLAB_TOKEN: "", GITLAB_ACCESS_TOKEN: "", OAUTH_TOKEN: "" } : {},
        }),
      );
    }),
);

it.effect(
  "blocks keyring-backed hosts on macOS when the login keychain is locked while allowing plaintext hosts",
  () =>
    Effect.gen(function* () {
      const run = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>(() =>
        Effect.succeed(processOutput('{"username":"plain"}')),
      );
      const configYml = [
        "hosts: # configured hosts",
        "  gitlab.keyring.example.com:8443:",
        "    use_keyring: 'true'",
        "  gitlab.plain.example.com:",
        "    token: glpat-plain",
        "    use_keyring: false",
      ].join("\n");
      const glab = yield* GitLabCli.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "darwin"),
            Layer.succeed(HostProcess.HomeDirectory, "/Users/dev"),
            Layer.succeed(HostProcess.Environment, {}),
            MacOsKeychain.layerConstant("locked"),
            FileSystem.layerNoop({
              readFileString: (filePath) =>
                filePath === "/Users/dev/Library/Application Support/glab-cli/config.yml"
                  ? Effect.succeed(configYml)
                  : Effect.fail(new Error("not found") as never),
            }),
            TestSourceControlHost.layer({ process: { run } }),
          ),
        ),
      );
      const error = yield* glab
        .execute({ cwd: "/repo", host: "gitlab.keyring.example.com:8443", args: ["api", "user"] })
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "GitLabCliUnreachableError");
      expect(error.detail).toContain("macOS login keychain is locked");
      expect(run).not.toHaveBeenCalled();

      const plain = yield* glab.execute({
        cwd: "/repo",
        host: "https://gitlab.plain.example.com/group/project/-/merge_requests/12",
        args: ["api", "user"],
      });
      expect(plain.stdout).toBe('{"username":"plain"}');

      const unconfigured = yield* glab.execute({
        cwd: "/repo",
        host: "gitea.internal",
        args: ["api", "user"],
      });
      expect(unconfigured.stdout).toBe('{"username":"plain"}');
      expect(run).toHaveBeenCalledTimes(2);
    }),
);

it.effect(
  "allows glab on macOS while locked when GITLAB_TOKEN is provided for the default host",
  () =>
    Effect.gen(function* () {
      const run = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>(() =>
        Effect.succeed(processOutput('{"username":"dev"}')),
      );
      const glab = yield* GitLabCli.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "darwin"),
            Layer.succeed(HostProcess.HomeDirectory, "/Users/dev"),
            Layer.succeed(HostProcess.Environment, {
              GITLAB_HOST: "gitlab.example.com",
              GITLAB_TOKEN: "env-token",
            }),
            MacOsKeychain.layerConstant("locked"),
            FileSystem.layerNoop({
              readFileString: () =>
                Effect.succeed('hosts:\n  gitlab.example.com:\n    use_keyring: "true"\n'),
            }),
            TestSourceControlHost.layer({ process: { run } }),
          ),
        ),
      );
      const result = yield* glab.execute({
        cwd: "/repo",
        host: "gitlab.example.com",
        args: ["api", "user"],
      });
      expect(result.stdout).toBe('{"username":"dev"}');
      expect(run).toHaveBeenCalledTimes(1);
    }),
);
