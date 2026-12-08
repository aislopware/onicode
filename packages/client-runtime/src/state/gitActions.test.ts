import {
  type GitRunStackedActionResult,
  SourceControlProviderKind,
  type VcsStatusResult,
} from "@onicode/contracts";
import { mFallback, type M } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { sourceControlClients } from "../sourceControlClients.ts";
import { gitActionResultTitle, resolveQuickAction } from "./gitActions.ts";

function status(overrides: Partial<VcsStatusResult> = {}): VcsStatusResult {
  return {
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "feature/test",
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
    ...overrides,
  };
}

const gitLab = {
  sourceControlProvider: {
    kind: SourceControlProviderKind.make("gitlab"),
    name: "GitLab",
    baseUrl: "https://gitlab.com",
  },
};

const openPr = {
  number: 7,
  title: "Feature",
  url: "https://example.com/pr/7",
  baseRef: "main",
  headRef: "feature/test",
  state: "open" as const,
};

describe("git action copy", () => {

  it("offers creating a PR after the feature branch has been fully pushed", () => {
    const pushed = status({ aheadCount: 0, behindCount: 0, aheadOfDefaultCount: 1 });
    expect(resolveQuickAction(pushed, false)).toMatchObject({
      disabled: false,
      kind: "run_action",
      action: "create_pr",
    });
    expect(resolveQuickAction({ ...pushed, isDefaultRef: true }, false, true).disabled).toBe(true);
  });

  it.each([
    { tracking: "with an upstream", hasUpstream: true },
    { tracking: "without an upstream", hasUpstream: false },
  ])("pushes existing commits from a clean default branch $tracking", ({ hasUpstream }) => {
    const cleanDefaultBranch = status({
      refName: "main",
      isDefaultRef: true,
      hasUpstream,
      aheadCount: 1,
    });
    expect(resolveQuickAction(cleanDefaultBranch, false, true)).toMatchObject({
      disabled: false,
      kind: "run_action",
      action: "push",
    });
  });

});

describe("gitActionResultTitle", () => {
  // Brackets show the title went through the app's resolver rather than coming from the server.
  const translated = ((message, options) => `[${mFallback(message, options)}]`) as M;
  const title = (result: Partial<Pick<GitRunStackedActionResult, "commit" | "push" | "pr">>) =>
    gitActionResultTitle(
      {
        commit: { status: "skipped_no_changes" },
        push: { status: "skipped_not_requested" },
        pr: { status: "skipped_not_requested" },
        ...result,
      },
      sourceControlClients.get("gitlab").changeRequest,
      translated,
    );

  it("words what the action did in the app's language", () => {
    expect(title({ pr: { status: "created", number: 12 } })).toBe("[Created MR #12]");
    expect(title({ pr: { status: "opened_existing" } })).toBe("[Opened MR]");
    expect(
      title({
        commit: { status: "created", commitSha: "0123456789abcdef" },
        push: { status: "pushed", branch: "feature", upstreamBranch: "origin/feature" },
      }),
    ).toBe("[Pushed 0123456 to origin/feature]");
    expect(title({ push: { status: "pushed" } })).toBe("[Pushed]");
    expect(title({ commit: { status: "created", commitSha: "0123456789abcdef" } })).toBe(
      "[Committed 0123456]",
    );
    expect(title({ commit: { status: "created" } })).toBe("[Committed changes]");
    expect(title({})).toBe("[Done]");
  });
});
