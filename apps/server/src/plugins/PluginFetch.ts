import { PluginError } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

/** https, ssh, or scp-style `user@host:path`; never a local path or a transport helper (`ext::`). */
const GIT_URL = /^(?:https:\/\/|ssh:\/\/|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:(?!\/\/))[^\s]+$/;
const GIT_REF = /^(?!-)[A-Za-z0-9._/-]{1,200}$/;
const FULL_COMMIT = /^[0-9a-f]{40}$/;

export function isPluginGitUrl(url: string): boolean {
  return GIT_URL.test(url) && !url.includes("::");
}

/**
 * Fetches one commit of a repository into `destination`, shallow and without submodules, with
 * Git's hooks and transport helpers off and no prompt for credentials. Returns the commit.
 */
export const fetchPluginRepository = Effect.fn("PluginFetch.git")(function* (input: {
  readonly url: string;
  readonly ref: string | undefined;
  readonly destination: string;
}) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const path = yield* Path.Path;
  if (!isPluginGitUrl(input.url)) {
    return yield* new PluginError({
      reason: "invalid_source",
      detail: "Use an https:// or ssh Git URL.",
    });
  }
  if (input.ref !== undefined && !GIT_REF.test(input.ref)) {
    return yield* new PluginError({ reason: "invalid_source", detail: "That ref is not valid." });
  }
  const run = (operation: string, args: ReadonlyArray<string>) =>
    git
      .execute({
        operation: `PluginFetch.${operation}`,
        cwd: input.destination,
        args: [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "protocol.ext.allow=never",
          "-c",
          "protocol.file.allow=never",
          "-c",
          "submodule.recurse=false",
          ...args,
        ],
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" },
        timeoutMs: 120_000,
        maxOutputBytes: 64 * 1024,
      })
      .pipe(
        Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }),
        Effect.mapError(
          (error) =>
            new PluginError({
              reason: "fetch_failed",
              detail: `git ${operation} failed: ${error.message}`.slice(0, 2_000),
            }),
        ),
      );
  yield* run("init", ["init", "--quiet", path.resolve(input.destination)]);
  yield* run("remote", ["remote", "add", "origin", input.url]);
  yield* run("fetch", [
    "fetch",
    "--quiet",
    "--depth",
    "1",
    "--no-recurse-submodules",
    "--no-tags",
    "origin",
    input.ref ?? "HEAD",
  ]);
  yield* run("checkout", ["checkout", "--quiet", "--detach", "FETCH_HEAD"]);
  const commit = (yield* run("rev-parse", ["rev-parse", "HEAD"])).stdout.trim();
  if (input.ref !== undefined && FULL_COMMIT.test(input.ref) && commit !== input.ref) {
    return yield* new PluginError({
      reason: "fetch_failed",
      detail: `The repository returned ${commit} for ${input.ref}.`,
    });
  }
  return commit;
});
