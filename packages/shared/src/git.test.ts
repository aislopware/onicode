import { SourceControlProviderKind } from "@onicode/contracts";
import type { VcsStatusRemoteResult, VcsStatusResult } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyGitStatusStreamEvent,
  formatGeneratedBranchName,
  flattenTemporaryWorktreeBranchName,
  isBareGitConfig,
  isTemporaryWorktreeBranch,
  normalizeGitRemoteUrl,
  parseGitRemoteRepository,
  parseOriginUrlFromGitConfig,
  refSearchMatches,
  resolveAutoFeatureBranchName,
  sanitizeFeatureBranchName,
  WORKTREE_BRANCH_PREFIX,
} from "./git.ts";

describe("normalizeGitRemoteUrl", () => {
  it("canonicalizes equivalent GitHub remotes across protocol variants", () => {
    expect(normalizeGitRemoteUrl("git@github.com:Onicode/Onicode.git")).toBe(
      "github.com/onicode/onicode",
    );
    expect(normalizeGitRemoteUrl("https://github.com/Onicode/Onicode.git")).toBe(
      "github.com/onicode/onicode",
    );
    expect(normalizeGitRemoteUrl("ssh://git@github.com/Onicode/Onicode")).toBe(
      "github.com/onicode/onicode",
    );
    expect(normalizeGitRemoteUrl("https://github.com/Onicode/Onicode.git?view=compact")).toBe(
      "github.com/onicode/onicode",
    );
    expect(normalizeGitRemoteUrl("https://github.com/Onicode/Onicode.git#section")).toBe(
      "github.com/onicode/onicode",
    );
    expect(normalizeGitRemoteUrl("https://code.example.test/team/%C3%84pp.git")).toBe(
      normalizeGitRemoteUrl("git@code.example.test:team/Äpp.git"),
    );
    for (const remote of ["git@gitlab.bücher.de:grp/proj.git", "ssh://gitlab.bücher.de/grp/proj"]) {
      expect(normalizeGitRemoteUrl(remote)).toBe("gitlab.xn--bcher-kva.de/grp/proj");
    }
    expect(normalizeGitRemoteUrl("ssh://git@code.example.test/owner/repo.git.git")).toBe(
      normalizeGitRemoteUrl("git@code.example.test:owner/repo.git.git"),
    );
  });

  it("preserves nested group paths for providers like GitLab", () => {
    expect(normalizeGitRemoteUrl("git@gitlab.com:Onicode/platform/Onicode.git")).toBe(
      "gitlab.com/onicode/platform/onicode",
    );
    expect(normalizeGitRemoteUrl("https://gitlab.com/Onicode/platform/Onicode.git")).toBe(
      "gitlab.com/onicode/platform/onicode",
    );
  });

  it("drops explicit ports from URL-shaped remotes", () => {
    expect(normalizeGitRemoteUrl("https://gitlab.company.com:8443/team/project.git")).toBe(
      "gitlab.company.com/team/project",
    );
    expect(normalizeGitRemoteUrl("ssh://git@gitlab.company.com:2222/team/project.git")).toBe(
      "gitlab.company.com/team/project",
    );
  });

  it("keys a remote helper's address without its login", () => {
    expect(
      normalizeGitRemoteUrl("helper::https://deploy:s3cr3ttok@git.example.com/team/repo.git"),
    ).toBe("helper::git.example.com/team/repo");
    expect(normalizeGitRemoteUrl("Helper::ftp://deploy:s3cr3ttok@git.example.com/repo.git")).toBe(
      "helper::ftp://git.example.com/repo",
    );
    expect(
      parseGitRemoteRepository("helper::https://deploy:s3cr3ttok@git.example.com/team/repo"),
    ).toBe(null);
  });

  it("keys a one-segment URL remote by what names the repository", () => {
    expect(normalizeGitRemoteUrl("https://deploy:s3cr3ttok@git.example.com/Repo.git")).toBe(
      "https://git.example.com/repo",
    );
    expect(normalizeGitRemoteUrl("https://alice@corp.com:s3cr3ttok@git.example.com/repo.git")).toBe(
      "https://git.example.com/repo",
    );
    expect(normalizeGitRemoteUrl("https://0123abcd@git.example.com/repo.git?key=0123abcd#x")).toBe(
      "https://git.example.com/repo",
    );
    expect(normalizeGitRemoteUrl("ftp://deploy:s3cr3ttok@git.example.com/team/repo.git")).toBe(
      "ftp://git.example.com/team/repo",
    );
    expect(normalizeGitRemoteUrl("ssh://git:s3cr3ttok@git.example.com:2222/repo.git")).toBe(
      "ssh://git@git.example.com:2222/repo",
    );
    expect(normalizeGitRemoteUrl("ssh://alice@corp.com:s3cr3ttok@git.example.com/repo.git")).toBe(
      "ssh://alice@corp.com@git.example.com/repo",
    );
    expect(normalizeGitRemoteUrl("ssh://git@git.example.com/repo.git")).toBe(
      "ssh://git@git.example.com/repo",
    );
    expect(normalizeGitRemoteUrl("https://git.example.com/repo.git")).toBe(
      "https://git.example.com/repo",
    );
    expect(normalizeGitRemoteUrl("https://git.example.com/repo@v2.git")).toBe(
      "https://git.example.com/repo@v2",
    );
    expect(normalizeGitRemoteUrl("/srv/git/Repo.git")).toBe("/srv/git/repo");
    expect(normalizeGitRemoteUrl("https://alice@corp.com:s3cr3t@git.example.com/repo.git")).toBe(
      "https://git.example.com/repo",
    );
    expect(normalizeGitRemoteUrl("ssh://alice@corp.com:s3cr3t@git.example.com/repo.git")).toBe(
      "ssh://alice@corp.com@git.example.com/repo",
    );
  });
});

describe("parseGitRemoteRepository", () => {
  it("reads a remote helper address as naming no host", () => {
    expect(parseGitRemoteRepository("ext::ssh -i /key host %S/repo")).toBeNull();
  });
});

describe("isBareGitConfig", () => {
  it("reads Git's numeric booleans without accepting invalid or overflowing values", () => {
    for (const value of [
      "true",
      "yes",
      "on",
      "1",
      "2",
      "-1",
      "+1",
      "01",
      "0x10",
      "1k",
      "1m",
      "1g",
      "2147483647",
      "-2147483648",
    ]) {
      expect(isBareGitConfig(`[core]\nbare = ${value}\n`), value).toBe(true);
    }
    for (const value of [
      "false",
      "no",
      "off",
      "0",
      "-0",
      "00",
      "0x0",
      "0k",
      "08",
      "1.5",
      "2no",
      "2g",
      "2147483648",
      "-2147483649",
    ]) {
      expect(isBareGitConfig(`[core]\nbare = ${value}\n`), value).toBe(false);
    }
    expect(isBareGitConfig("[core]\nbare = 2\nbare = 0\n")).toBe(false);
    expect(isBareGitConfig("[core]\nbare = false\nbare = -2\n")).toBe(true);
  });

  // A backtracking header match blocks for tens of seconds here, well past the test timeout.
  it("rejects a long unclosed section header in linear time", () => {
    expect(isBareGitConfig(`[core${" ".repeat(200_000)}x\nbare = true\n`)).toBe(false);
  });

  it("does not take Unicode spaces for the whitespace Git skips", () => {
    expect(isBareGitConfig("[core]\n\u00a0bare = true\n")).toBe(false);
    expect(isBareGitConfig("[core]\nbare\u2028= true\n")).toBe(false);
  });
});

describe("parseOriginUrlFromGitConfig", () => {
  it("reads the origin url and ignores other remotes", () => {
    const config = [
      "[core]",
      "\trepositoryformatversion = 0",
      '[remote "upstream"]',
      "\turl = https://github.com/other/repo.git",
      '[remote "origin"]',
      "\turl = git@github.com:aislopware/onicode.git",
      "\tfetch = +refs/heads/*:refs/remotes/origin/*",
      '[branch "main"]',
      "\tremote = origin",
    ].join("\n");
    expect(parseOriginUrlFromGitConfig(config)).toBe("git@github.com:aislopware/onicode.git");
  });

  // Git skips only spaces, tabs and line ends around `=`, so a leading separator stays in the value.
  it.each(["\u2028", "\u2029", "\u00a0", "\f", "\v"])(
    "preserves separators Git does not skip in remote urls: %j",
    (separator) => {
      const url = `${separator}ssh://git@forge.example/org/first${separator}last.git${separator}`;
      for (const gap of ["\n", "\r\n", " "]) {
        expect(parseOriginUrlFromGitConfig(`[remote "origin"]${gap}url = ${url}\n`)).toBe(url);
        expect(parseOriginUrlFromGitConfig(`[remote "origin"]${gap}url = "${url}"\n`)).toBe(url);
      }
    },
  );

  it("forgets only the remote whose URL list Git resets", () => {
    const config = [
      '[remote "origin"]',
      "url = https://example.com/acme/old.git",
      '[remote "upstream"]',
      "url = https://example.com/acme/upstream.git",
      '[remote "origin"]',
      "url =",
    ].join("\n");
    expect(parseOriginUrlFromGitConfig(config)).toBe("https://example.com/acme/upstream.git");
    const moved = [
      config,
      "url = https://example.com/acme/new.git",
      "url = https://example.com/acme/mirror.git",
    ].join("\n");
    expect(parseOriginUrlFromGitConfig(moved)).toBe("https://example.com/acme/new.git");
    expect(parseOriginUrlFromGitConfig(`${moved}\nurl = " " # keep`)).toBe(
      "https://example.com/acme/new.git",
    );
    expect(parseOriginUrlFromGitConfig(`${moved}\nurl = "" # clear`)).toBe(
      "https://example.com/acme/upstream.git",
    );
  });

  it("reads a remote header that follows a UTF-8 BOM", () => {
    const config = '\uFEFF[remote "origin"]\n\turl = https://github.com/acme/repo.git';
    expect(parseOriginUrlFromGitConfig(config)).toBe("https://github.com/acme/repo.git");
  });

  it.each(["upstream", String.raw`team\"mirror`])(
    "falls back to the first remote when there is no origin: %s",
    (remoteName) => {
      const config = [
        `[remote "${remoteName}"]`,
        "\turl = https://github.com/acme/repo.git",
        '[remote "fork"]',
        "\turl = https://github.com/me/repo.git",
      ].join("\n");
      expect(parseOriginUrlFromGitConfig(config)).toBe("https://github.com/acme/repo.git");
    },
  );
});

describe("refSearchMatches", () => {
  it("matches composed and decomposed accents and keeps literal matches", () => {
    expect(refSearchMatches("fix/cafe\u0301", "CAF\u00c9")).toBe(true);
    expect(refSearchMatches("fix/caf\u00e9", "cafe\u0301")).toBe(true);
    expect(refSearchMatches("fix/caf\u00e9\u0327", "caf\u00e9")).toBe(true);
  });
});

describe("isTemporaryWorktreeBranch", () => {
  it("matches generated temporary worktree refs", () => {
    expect(isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}/deadbeef`)).toBe(true);
    expect(isTemporaryWorktreeBranch(` ${WORKTREE_BRANCH_PREFIX}/deadbeef `)).toBe(true);
    expect(isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}/DEADBEEF`)).toBe(true);
  });

  it("does not treat a UUID-named ref as temporary", () => {
    expect(
      isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}/f4ae4e0e-f971-4d48-b4f2-9cf0aa54ab12`),
    ).toBe(false);
  });

  it("matches the flat fallback used when a plain onicode branch exists", () => {
    const flat = flattenTemporaryWorktreeBranchName(`${WORKTREE_BRANCH_PREFIX}/deadbeef`);
    expect(flat).toBe(`${WORKTREE_BRANCH_PREFIX}-deadbeef`);
    expect(isTemporaryWorktreeBranch(flat)).toBe(true);
    expect(isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}-deadbeef-extra`)).toBe(false);
    expect(isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}-feature`)).toBe(false);
    expect(flattenTemporaryWorktreeBranchName("onicode/f4ae4e0e-f971-4d48-b4f2-9cf0aa54ab12")).toBe(
      `${WORKTREE_BRANCH_PREFIX}-f4ae4e0e`,
    );
    expect(flattenTemporaryWorktreeBranchName("onicode-deadbeef")).toBe(
      `${WORKTREE_BRANCH_PREFIX}-deadbeef`,
    );
    expect(flattenTemporaryWorktreeBranchName("onicode/deadbeef")).toBe(
      `${WORKTREE_BRANCH_PREFIX}-deadbeef`,
    );
  });

  it("rejects non-temporary refName names", () => {
    expect(isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}/feature/demo`)).toBe(false);
    expect(isTemporaryWorktreeBranch("main")).toBe(false);
    expect(isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}/deadbeef-extra`)).toBe(false);
  });
});

describe("applyGitStatusStreamEvent", () => {
  it("preserves local-only fields when applying a remote update", () => {
    const current: VcsStatusResult = {
      isRepo: true,
      sourceControlProvider: {
        kind: SourceControlProviderKind.make("github"),
        name: "GitHub",
        baseUrl: "https://github.com",
      },
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: "feature/demo",
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [{ path: "src/demo.ts", insertions: 1, deletions: 0 }],
        insertions: 1,
        deletions: 0,
      },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    };

    const remote: VcsStatusRemoteResult = {
      hasUpstream: true,
      aheadCount: 2,
      behindCount: 1,
      pr: null,
    };

    expect(applyGitStatusStreamEvent(current, { _tag: "remoteUpdated", remote })).toEqual({
      ...current,
      hasUpstream: true,
      aheadCount: 2,
      behindCount: 1,
      pr: null,
    });
  });
});

describe("sanitizeFeatureBranchName", () => {
  it("sanitizes an explicit namespace before preserving it", () => {
    expect(sanitizeFeatureBranchName(' "FIX//Calendar recruitment filter" ')).toBe(
      "fix/calendar-recruitment-filter",
    );
  });

  // regression: #15615 generated branch namespaces are preserved
  it.each([
    ["refine toolbar", "feature/refine-toolbar"],
    [" /?. / ", "feature/update"],
    ["fix///", "feature/fix"],
  ])("keeps the fallback for unprefixed input %s", (input, expected) => {
    expect(sanitizeFeatureBranchName(input)).toBe(expected);
  });
});

describe("resolveAutoFeatureBranchName", () => {
  it("resolves case-insensitive collisions within the generated namespace", () => {
    expect(
      resolveAutoFeatureBranchName(
        ["FIX/refine-toolbar", "fix/refine-toolbar-2"],
        "fix/refine-toolbar",
      ),
    ).toBe("fix/refine-toolbar-3");
  });

  // regression: #15615 generated branch namespaces are preserved
  it.each([
    ["fix/name", ["fix"], "fix-2/name"],
    ["fix/name", ["fix/name/child"], "fix/name-2"],
    ["fix/name", ["fixes", "fix/name-extra/child"], "fix/name"],
  ])("resolves %s against namespace blockers %j", (preferredBranch, existingNames, expected) => {
    expect(resolveAutoFeatureBranchName(existingNames, preferredBranch)).toBe(expected);
  });
});

describe("formatGeneratedBranchName", () => {
  it.each([
    [" Team / Jules.lock/", "Team/Jules-lock/add-search"],
    ["-team//feature@{new}", "team/feature-new/add-search"],
    [" /?. / ", "add-search"],
  ])("normalizes invalid static prefix %s", (prefix, expected) => {
    expect(
      formatGeneratedBranchName("Add Search", { mode: "static", prefix, instructions: "" }),
    ).toBe(expected);
  });
  it("uses the model's semantic prefix without the stored static prefix", () => {
    expect(
      formatGeneratedBranchName("feat/Add Search", {
        mode: "semantic",
        prefix: "onicode",
        instructions: "",
      }),
    ).toBe("feat/add-search");
  });
});
