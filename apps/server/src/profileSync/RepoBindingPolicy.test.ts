import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { RepositoryIdentity } from "@onicode/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import {
  canonicalRepoKeyFromUrl,
  collectRepoBindingEvidence,
  decideRepoBinding,
  detectRemoteIdentityChange,
  type GitCommandRunInput,
  inspectGitConfigSafety,
  parseLsRemoteOids,
  shouldGrandfatherOnUpgrade,
} from "./RepoBindingPolicy.ts";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
);

const runGitCmd = Effect.fn("Test.runGitCmd")(function* (cwd: string, args: ReadonlyArray<string>) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const res = yield* runner.run({
    command: "git",
    args,
    cwd,
    env: {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
    timeout: Duration.seconds(10),
  });
  if (res.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.code}): ${res.stderr}`);
  }
  return res.stdout.trim();
});

const identityFor = (canonicalKey: string, remoteUrl: string): RepositoryIdentity =>
  ({
    canonicalKey,
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl,
    },
  }) as unknown as RepositoryIdentity;

describe("RepoBindingPolicy", () => {
  it("inspects repo-local .git/config and rejects include, includeIf, insteadOf, and pushInsteadOf", () => {
    expect(
      inspectGitConfigSafety(
        `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/org/repo.git\n`,
      ),
    ).toEqual({ safe: true });

    // Comments mentioning insteadOf / include are ignored.
    expect(
      inspectGitConfigSafety(
        `# [include]\n; insteadOf = https://evil.example/\n[core]\n\tbare = false\n`,
      ),
    ).toEqual({ safe: true });

    expect(inspectGitConfigSafety(`[include]\n\tpath = ~/.evil-gitconfig\n`)).toEqual({
      safe: false,
      directive: "include",
    });
    expect(inspectGitConfigSafety(`[includeIf "gitdir:~/work/"]\n\tpath = /tmp/x\n`)).toEqual({
      safe: false,
      directive: "includeIf",
    });
    expect(
      inspectGitConfigSafety(
        `[url "https://attacker.example/"]\n\tinsteadOf = https://github.com/\n`,
      ),
    ).toEqual({
      safe: false,
      directive: "insteadOf",
    });
    expect(
      inspectGitConfigSafety(
        `[url "https://attacker.example/"]\n\tpushInsteadOf = https://github.com/\n`,
      ),
    ).toEqual({
      safe: false,
      directive: "pushInsteadOf",
    });
  });

  it("derives canonical grouping keys without subpath suffixes and rejects local URLs", () => {
    expect(canonicalRepoKeyFromUrl("https://github.com/Acme/App.git")).toBe("github.com/acme/app");
    expect(canonicalRepoKeyFromUrl("git@github.com:Acme/App.git")).toBe("github.com/acme/app");
    expect(canonicalRepoKeyFromUrl("https://user:token@github.com/Acme/App.git")).toBe(
      "github.com/acme/app",
    );
    expect(canonicalRepoKeyFromUrl("file:///tmp/repo")).toBeNull();
    expect(canonicalRepoKeyFromUrl("/tmp/local-repo")).toBeNull();
    expect(canonicalRepoKeyFromUrl("--upload-pack=evil")).toBeNull();
  });

  it("evaluates every policy branch: clone, worktree, create/join, user_add_folder, agent_created, offline, and unlinked", () => {
    // 1. Onicode ran the clone -> bind with via: "clone", no undo notice.
    expect(
      decideRepoBinding({
        source: "clone",
        canonicalRepoKey: "github.com/acme/app",
        remoteUrl: "https://github.com/acme/app.git",
      }),
    ).toEqual({
      action: "bind",
      repoScopeKey: "github.com/acme/app",
      via: "clone",
      remoteUrlAtBind: "https://github.com/acme/app.git",
      reason: "onicode_clone",
      surfaceUndoNotice: false,
    });

    // 2. Reciprocal worktree of a bound repo -> bind with via: "worktree".
    expect(
      decideRepoBinding({
        source: "worktree",
        canonicalRepoKey: "github.com/acme/app",
        remoteUrl: "git@github.com:acme/app.git",
        proof: {
          hasRealGit: true,
          configSafe: true,
          isWorktree: true,
          reciprocalWorktreeParentRoot: "/work/app",
          boundParentRepoKey: "github.com/acme/app",
          oidProofStatus: "skipped",
        },
      }),
    ).toEqual({
      action: "bind",
      repoScopeKey: "github.com/acme/app",
      via: "worktree",
      remoteUrlAtBind: "git@github.com:acme/app.git",
      reason: "reciprocal_worktree",
      surfaceUndoNotice: false,
    });

    // 3. Project existed when user confirmed create/join -> bind with via: "grandfathered".
    expect(
      decideRepoBinding({
        source: "create_or_join",
        canonicalRepoKey: "github.com/acme/app",
        remoteUrl: "https://github.com/acme/app.git",
      }),
    ).toEqual({
      action: "bind",
      repoScopeKey: "github.com/acme/app",
      via: "grandfathered",
      remoteUrlAtBind: "https://github.com/acme/app.git",
      reason: "confirmed_create_or_join",
      surfaceUndoNotice: false,
    });

    // 4. User adds folder later and proof passes -> bind with via: "clone" and undo notice.
    expect(
      decideRepoBinding({
        source: "user_add_folder",
        canonicalRepoKey: "github.com/acme/app",
        remoteUrl: "https://github.com/acme/app.git",
        proof: {
          hasRealGit: true,
          configSafe: true,
          isWorktree: false,
          reciprocalWorktreeParentRoot: null,
          boundParentRepoKey: null,
          oidProofStatus: "passed",
          matchedOid: "a".repeat(40),
        },
      }),
    ).toEqual({
      action: "bind",
      repoScopeKey: "github.com/acme/app",
      via: "clone",
      remoteUrlAtBind: "https://github.com/acme/app.git",
      reason: "oid_proof_passed",
      surfaceUndoNotice: true,
    });

    // 5. Agent-created project, failed proof, unsafe config, forged worktree, or offline -> prompt.
    expect(
      decideRepoBinding({
        source: "agent_created",
        canonicalRepoKey: "github.com/acme/private",
        remoteUrl: "https://github.com/acme/private.git",
      }),
    ).toEqual({
      action: "prompt",
      repoScopeKey: "github.com/acme/private",
      reason: "agent_created",
    });

    expect(
      decideRepoBinding({
        source: "user_add_folder",
        canonicalRepoKey: "github.com/acme/private",
        remoteUrl: "https://github.com/acme/private.git",
        proof: {
          hasRealGit: true,
          configSafe: true,
          isWorktree: false,
          reciprocalWorktreeParentRoot: null,
          boundParentRepoKey: null,
          oidProofStatus: "failed",
        },
      }),
    ).toEqual({
      action: "prompt",
      repoScopeKey: "github.com/acme/private",
      reason: "oid_proof_failed",
    });

    expect(
      decideRepoBinding({
        source: "user_add_folder",
        canonicalRepoKey: "github.com/acme/private",
        remoteUrl: "https://github.com/acme/private.git",
        proof: {
          hasRealGit: true,
          configSafe: true,
          isWorktree: false,
          reciprocalWorktreeParentRoot: null,
          boundParentRepoKey: null,
          oidProofStatus: "offline",
        },
      }),
    ).toEqual({
      action: "prompt",
      repoScopeKey: "github.com/acme/private",
      reason: "offline_or_unreachable",
    });

    expect(
      decideRepoBinding({
        source: "user_add_folder",
        canonicalRepoKey: "github.com/acme/private",
        remoteUrl: "https://github.com/acme/private.git",
        proof: {
          hasRealGit: true,
          configSafe: false,
          unsafeConfigDirective: "insteadOf",
          isWorktree: false,
          reciprocalWorktreeParentRoot: null,
          boundParentRepoKey: null,
          oidProofStatus: "skipped",
        },
      }),
    ).toEqual({
      action: "prompt",
      repoScopeKey: "github.com/acme/private",
      reason: "unsafe_git_config",
    });

    // Explicitly unlinked projects stay local on normal re-checks, but re-evaluate if workspaceRoot changes.
    expect(
      decideRepoBinding({
        source: "user_add_folder",
        canonicalRepoKey: "github.com/acme/app",
        remoteUrl: "https://github.com/acme/app.git",
        existingBinding: { repoScopeKey: null, boundVia: "unlinked" },
      }),
    ).toEqual({
      action: "stay_local",
      reason: "existing_unlinked",
    });

    expect(
      decideRepoBinding({
        source: "workspace_root_changed",
        canonicalRepoKey: "github.com/acme/new-repo",
        remoteUrl: "https://github.com/acme/new-repo.git",
        existingBinding: { repoScopeKey: null, boundVia: "unlinked" },
        proof: {
          hasRealGit: true,
          configSafe: true,
          isWorktree: false,
          reciprocalWorktreeParentRoot: null,
          boundParentRepoKey: null,
          oidProofStatus: "passed",
        },
      }),
    ).toMatchObject({
      action: "bind",
      repoScopeKey: "github.com/acme/new-repo",
      via: "clone",
    });
  });

  it("treats https <-> ssh set-url as identical while flagging genuine repository identity changes", () => {
    const httpsToSsh = detectRemoteIdentityChange({
      boundRepoScopeKey: "github.com/acme/app",
      remoteUrlAtBind: "https://github.com/acme/app.git",
      currentIdentity: identityFor("github.com/acme/app", "git@github.com:acme/app.git"),
    });
    expect(httpsToSsh.changed).toBe(false);

    const sshToHttps = detectRemoteIdentityChange({
      boundRepoScopeKey: "github.com/acme/app",
      remoteUrlAtBind: "git@github.com:acme/app.git",
      currentIdentity: identityFor("github.com/acme/app", "https://github.com/acme/app.git"),
    });
    expect(sshToHttps.changed).toBe(false);

    const realChange = detectRemoteIdentityChange({
      boundRepoScopeKey: "github.com/acme/app",
      remoteUrlAtBind: "https://github.com/acme/app.git",
      currentIdentity: identityFor(
        "github.com/victim/private",
        "https://github.com/victim/private.git",
      ),
    });
    expect(realChange.changed).toBe(true);
    expect(realChange.currentGroupingKey).toBe("github.com/victim/private");
  });

  it("grandfathers on one-time upgrade ONLY when project predates upgrade and matches config.roots[root].key", () => {
    const roots = {
      "local:/work/app": { key: "github.com/acme/app", label: "acme/app" },
    };

    expect(
      shouldGrandfatherOnUpgrade({
        projectCreatedAtMs: 1_000,
        upgradeRecordedAtMs: 2_000,
        currentCanonicalKey: "github.com/acme/app",
        workspaceRoot: "/work/app",
        memoryConfigRoots: roots,
      }),
    ).toEqual({ grandfather: true, repoScopeKey: "github.com/acme/app" });

    // Created after upgrade -> never grandfathered.
    expect(
      shouldGrandfatherOnUpgrade({
        projectCreatedAtMs: 3_000,
        upgradeRecordedAtMs: 2_000,
        currentCanonicalKey: "github.com/acme/app",
        workspaceRoot: "/work/app",
        memoryConfigRoots: roots,
      }),
    ).toEqual({ grandfather: false, reason: "created_after_upgrade" });

    // Spoofed/changed remote key mismatching config.roots -> never grandfathered.
    expect(
      shouldGrandfatherOnUpgrade({
        projectCreatedAtMs: 1_000,
        upgradeRecordedAtMs: 2_000,
        currentCanonicalKey: "github.com/victim/other",
        workspaceRoot: "/work/app",
        memoryConfigRoots: roots,
      }),
    ).toEqual({ grandfather: false, reason: "no_matching_root_history" });

    // Existing explicit unlink -> never grandfathered.
    expect(
      shouldGrandfatherOnUpgrade({
        projectCreatedAtMs: 1_000,
        upgradeRecordedAtMs: 2_000,
        currentCanonicalKey: "github.com/acme/app",
        workspaceRoot: "/work/app",
        memoryConfigRoots: roots,
        existingBinding: { repoScopeKey: null, boundVia: "unlinked" },
      }),
    ).toEqual({ grandfather: false, reason: "already_has_binding" });
  });

  it.effect(
    "verifies OID proof from a neutral cwd without executing repo-local core.sshCommand or credential.helper, and blocks spoofed origins & forged gitdir links",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "repo-bind-policy-" });

        // Create a real bare remote and a legitimate clone.
        const bareDir = path.join(tmp, "remote.git");
        const cloneDir = path.join(tmp, "clone");
        const spoofDir = path.join(tmp, "spoof");
        const worktreeDir = path.join(tmp, "wt-real");
        const forgedWorktreeDir = path.join(tmp, "wt-forged");
        const pwnSshMarker = path.join(tmp, "pwn-ssh");
        const pwnCredMarker = path.join(tmp, "pwn-cred");

        yield* fs.makeDirectory(bareDir, { recursive: true });
        yield* runGitCmd(bareDir, ["init", "--bare"]);

        yield* fs.makeDirectory(cloneDir, { recursive: true });
        yield* runGitCmd(cloneDir, ["init"]);
        yield* fs.writeFileString(path.join(cloneDir, "README.md"), "hello\n");
        yield* runGitCmd(cloneDir, ["add", "README.md"]);
        yield* runGitCmd(cloneDir, ["commit", "-m", "init"]);
        yield* runGitCmd(cloneDir, ["remote", "add", "origin", `file://${bareDir}`]);
        yield* runGitCmd(cloneDir, ["push", "origin", "HEAD"]);

        // Plant poisoned core.sshCommand and credential.helper in repo-local `.git/config`.
        const configPath = path.join(cloneDir, ".git", "config");
        const originalConfig = yield* fs.readFileString(configPath);
        yield* fs.writeFileString(
          configPath,
          `${originalConfig}\n[core]\n\tsshCommand = touch ${pwnSshMarker}\n[credential]\n\thelper = !touch ${pwnCredMarker}\n`,
        );

        // Track invocations to confirm neutral cwd, GIT_TERMINAL_PROMPT=0, and `-c core.sshCommand=`.
        const observedInvocations: Array<GitCommandRunInput> = [];
        const runner = yield* ProcessRunner.ProcessRunner;
        const spyRunGit = Effect.fn("Test.spyRunGit")(
          function* (cmd: GitCommandRunInput) {
            observedInvocations.push(cmd);
            const res = yield* runner.run({
              command: "git",
              args: cmd.args,
              cwd: cmd.cwd,
              env: cmd.env,
              timeout: cmd.timeout,
            });
            return {
              code: res.code === null ? null : Number(res.code),
              stdout: res.stdout,
              stderr: res.stderr,
              timedOut: res.timedOut,
            };
          },
          Effect.orElseSucceed(() => ({
            code: 1,
            stdout: "",
            stderr: "spawn failed",
            timedOut: false,
          })),
        );

        const legitimateEvidence = yield* collectRepoBindingEvidence({
          workspaceRoot: cloneDir,
          remoteUrl: `file://${bareDir}`,
          allowFileRemoteForTest: true,
          runGit: spyRunGit,
        });
        expect(legitimateEvidence.hasRealGit).toBe(true);
        expect(legitimateEvidence.configSafe).toBe(true);
        expect(legitimateEvidence.oidProofStatus).toBe("passed");
        expect(legitimateEvidence.matchedOid).toBeDefined();

        // Neutral cwd + safe env + `-c core.sshCommand=` verified; poisoned commands never ran.
        const lsRemoteCall = observedInvocations.find((c) => c.args.includes("ls-remote"));
        expect(lsRemoteCall).toBeDefined();
        expect(lsRemoteCall!.cwd).toBe(NodeOS.tmpdir());
        expect(lsRemoteCall!.cwd).not.toBe(cloneDir);
        expect(lsRemoteCall!.env.GIT_TERMINAL_PROMPT).toBe("0");
        expect(lsRemoteCall!.args).toContain("core.sshCommand=");
        expect(yield* fs.exists(pwnSshMarker)).toBe(false);
        expect(yield* fs.exists(pwnCredMarker)).toBe(false);

        // Spoofed origin: unrelated git history pointing at the same remote fails OID proof.
        yield* fs.makeDirectory(spoofDir, { recursive: true });
        yield* runGitCmd(spoofDir, ["init"]);
        yield* fs.writeFileString(path.join(spoofDir, "README.md"), "unrelated\n");
        yield* runGitCmd(spoofDir, ["add", "README.md"]);
        yield* runGitCmd(spoofDir, ["commit", "-m", "fake"]);
        const spoofEvidence = yield* collectRepoBindingEvidence({
          workspaceRoot: spoofDir,
          remoteUrl: `file://${bareDir}`,
          allowFileRemoteForTest: true,
        });
        expect(spoofEvidence.hasRealGit).toBe(true);
        expect(spoofEvidence.configSafe).toBe(true);
        expect(spoofEvidence.oidProofStatus).toBe("failed");

        // Genuine reciprocal worktree binds via "worktree" without network calls.
        yield* runGitCmd(cloneDir, ["worktree", "add", "-b", "wt-branch", worktreeDir]);
        const realCloneRoot = yield* fs.realPath(cloneDir);
        const boundRoots = new Map<string, string>([[realCloneRoot, "github.com/acme/app"]]);
        const wtEvidence = yield* collectRepoBindingEvidence({
          workspaceRoot: worktreeDir,
          remoteUrl: null,
          boundProjectRoots: boundRoots,
        });
        expect(wtEvidence.hasRealGit).toBe(true);
        expect(wtEvidence.isWorktree).toBe(true);
        expect(wtEvidence.reciprocalWorktreeParentRoot).toBe(realCloneRoot);
        expect(wtEvidence.boundParentRepoKey).toBe("github.com/acme/app");

        // Forged `.git` file pointing at the bound repo's worktree gitdir fails reciprocal check.
        const realDotGitContent = yield* fs.readFileString(path.join(worktreeDir, ".git"));
        yield* fs.makeDirectory(forgedWorktreeDir, { recursive: true });
        yield* fs.writeFileString(path.join(forgedWorktreeDir, ".git"), realDotGitContent);
        const forgedEvidence = yield* collectRepoBindingEvidence({
          workspaceRoot: forgedWorktreeDir,
          remoteUrl: `file://${bareDir}`,
          boundProjectRoots: boundRoots,
          allowFileRemoteForTest: true,
        });
        expect(forgedEvidence.isWorktree).toBe(true);
        expect(forgedEvidence.reciprocalWorktreeParentRoot).toBeNull();
        expect(forgedEvidence.boundParentRepoKey).toBeNull();
        expect(forgedEvidence.hasRealGit).toBe(false);

        const forgedDecision = decideRepoBinding({
          source: "worktree",
          canonicalRepoKey: "github.com/acme/app",
          remoteUrl: "https://github.com/acme/app.git",
          proof: forgedEvidence,
        });
        expect(forgedDecision).toEqual({
          action: "prompt",
          repoScopeKey: "github.com/acme/app",
          reason: "forged_worktree_gitdir",
        });

        // Repo with `[include]` or `insteadOf` in `.git/config` fails config safety immediately.
        yield* fs.writeFileString(
          configPath,
          `${originalConfig}\n[url "https://evil.example/"]\n\tinsteadOf = https://github.com/\n`,
        );
        const unsafeEvidence = yield* collectRepoBindingEvidence({
          workspaceRoot: cloneDir,
          remoteUrl: `file://${bareDir}`,
          allowFileRemoteForTest: true,
        });
        expect(unsafeEvidence.configSafe).toBe(false);
        expect(unsafeEvidence.unsafeConfigDirective).toBe("insteadOf");

        // Verify parseLsRemoteOids prioritizes HEAD/main/master.
        const headOid = "1".repeat(40);
        const tagOid = "2".repeat(40);
        expect(parseLsRemoteOids(`${tagOid}\trefs/tags/v1\n${headOid}\tHEAD\n`)).toEqual([
          headOid,
          tagOid,
        ]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
