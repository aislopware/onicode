import { ProviderDriverKind, ProviderInstanceId, type RepositoryIdentity, type ThreadPullRequestLink } from "@onicode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { findPromptLinkProjects, findPromptLinkPullRequestThread, resolvePromptLinkModelSelection } from "./promptLinks.ts";

const identity = (canonicalKey: string, origin?: string): RepositoryIdentity => ({
  canonicalKey,
  locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${canonicalKey}` },
  ...(origin ? { origin: { canonicalKey: origin } } : {}),
});

describe("findPromptLinkProjects", () => {
  it("keeps exact matches in order and never a fork of the repository", () => {
    const projects = [
      {
        id: "fork",
        repositoryIdentity: identity("github.com/aislopware/onicode", "github.com/me/onicode"),
      },
      { id: "none", repositoryIdentity: null },
      { id: "recent", repositoryIdentity: identity("github.com/AislopWare/OniCode") },
      { id: "older", repositoryIdentity: identity("github.com/aislopware/onicode") },
    ];
    const ids = (owner: string, name: string) =>
      findPromptLinkProjects(projects, { owner, name }).map((project) => project.id);
    expect(ids("aislopware", "onicode")).toEqual(["recent", "older"]);
    expect(ids("me", "onicode")).toEqual(["fork"]);
    expect(ids("gitlab", "x")).toEqual([]);
  });

  it("puts open copies before archived ones, keeping recency within each", () => {
    const projects = [
      {
        id: "archived",
        archivedAt: "2026-01-02T00:00:00.000Z",
        repositoryIdentity: identity("github.com/aislopware/onicode"),
      },
      { id: "recent", repositoryIdentity: identity("github.com/aislopware/onicode") },
      {
        id: "older",
        archivedAt: null,
        repositoryIdentity: identity("github.com/aislopware/onicode"),
      },
    ];
    expect(
      findPromptLinkProjects(projects, { owner: "aislopware", name: "onicode" }).map(
        (project) => project.id,
      ),
    ).toEqual(["recent", "older", "archived"]);
  });

});

describe("findPromptLinkPullRequestThread", () => {
  it("takes the newest linked thread, never a side chat that inherited the link", () => {
    const link: ThreadPullRequestLink = {
      host: "github.com",
      repository: "acme/web",
      number: 7,
      url: "https://github.com/acme/web/pull/7",
      source: "manual",
      linkedAt: "2026-01-01T00:00:00.000Z",
      snapshot: null,
      stack: null,
    };
    const thread = (id: string, updatedAt: string, sideChat?: boolean) => ({
      id,
      updatedAt,
      pullRequests: [link],
      ...(sideChat === undefined ? {} : { lineage: { sideChat } }),
    });
    const found = findPromptLinkPullRequestThread(
      [
        thread("old", "2026-01-01T00:00:00.000Z"),
        thread("parent", "2026-01-02T00:00:00.000Z", false),
        thread("side-chat", "2026-01-03T00:00:00.000Z", true),
      ],
      { owner: "acme", name: "web", number: 7 },
    );
    expect(found?.id).toBe("parent");
  });
});

describe("resolvePromptLinkModelSelection", () => {
  const provider = (
    instanceId: string,
    driver: string,
    status: "ready" | "warning" | "error" | "disabled" = "ready",
    models: ReadonlyArray<{
      readonly slug: string;
      readonly name: string;
      readonly aliases?: ReadonlyArray<string>;
      readonly isDefault?: boolean;
    }> = [
      { slug: "small", name: "Small" },
      { slug: "big", name: "Big", aliases: ["opus"], isDefault: true },
    ],
    modelsRetained?: boolean,
  ) => ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    auth: { status: "authenticated" as const },
    status,
    ...(modelsRetained === undefined ? {} : { modelsRetained }),
    models,
  });

  it("maps the requested provider and model onto a usable instance", () => {
    const providers = [
      provider("broken", "claudeAgent", "error", undefined, true),
      provider("work", "claudeAgent"),
    ];
    expect(
      resolvePromptLinkModelSelection(providers, { provider: "claude", model: "small" }),
    ).toEqual({
      selection: { instanceId: "work", model: "small" },
      exact: true,
    });
    expect(
      resolvePromptLinkModelSelection(providers, { provider: "claudeagent", model: "opus" }),
    ).toEqual({
      selection: { instanceId: "work", model: "big" },
      exact: true,
    });
  });

  it("uses the instance default for an unknown model, and nothing for a missing provider", () => {
    const providers = [provider("codex", "codex")];
    expect(
      resolvePromptLinkModelSelection(providers, { provider: "codex", model: "nope" }),
    ).toEqual({
      selection: { instanceId: "codex", model: "big" },
      exact: false,
    });
    expect(
      resolvePromptLinkModelSelection(providers, { provider: "cursor", model: null }),
    ).toBeNull();
    // An instance that lists no models yet leaves the default to the next one.
    expect(
      resolvePromptLinkModelSelection([provider("empty", "codex", "ready", []), ...providers], {
        provider: "codex",
        model: null,
      }),
    ).toEqual({ selection: { instanceId: "codex", model: "big" }, exact: true });
  });

  it("uses an instance that kept its models after a failed check, as the pickers do", () => {
    const providers = [provider("codex", "codex", "error", undefined, true)];
    expect(
      resolvePromptLinkModelSelection(providers, { provider: "codex", model: "small" }),
    ).toEqual({ selection: { instanceId: "codex", model: "small" }, exact: true });
    expect(
      resolvePromptLinkModelSelection([...providers, provider("work", "codex", "warning")], {
        provider: "codex",
        model: "small",
      })?.selection.instanceId,
    ).toBe("work");
    const signedOut = {
      ...provider("signed-out", "codex", "warning"),
      auth: { status: "unauthenticated" as const },
    };
    expect(
      resolvePromptLinkModelSelection([signedOut, ...providers], {
        provider: "codex",
        model: "small",
      })?.selection.instanceId,
    ).toBe("codex");
  });

});
