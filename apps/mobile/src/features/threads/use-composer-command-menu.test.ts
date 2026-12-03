import { describe, expect, it, vi } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@onicode/contracts";
import { detectComposerTrigger } from "@onicode/shared/composerTrigger";

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));

vi.mock("../../state/queries", () => ({
  useComposerPathSearch: () => ({ entries: [], isPending: false }),
  useComposerPullRequestSearch: () => ({ entries: [], isPending: false, error: null }),
}));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerDraftSnapshot: vi.fn(),
  setComposerDraftContext: vi.fn(),
  useComposerDraftSelection: vi.fn(),
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "context-id" }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providersValueAtom: vi.fn(),
    refreshProviders: Symbol("refreshProviders"),
  },
}));

import type { ModelOption } from "../../lib/modelOptions";
import {
  buildComposerModelItems,
  buildComposerSlashCommandItems,
  detectComposerMenuTrigger,
  resolveComposerCommandSelection,
  resolveComposerMenuSelection,
  resolveComposerMenuTrigger,
} from "./use-composer-command-menu";

describe("detectComposerMenuTrigger", () => {
  it.each([
    { text: "`see #4 more`", cursor: 7, suppressed: true },
    { text: "see #4 more", cursor: 6, suppressed: false },
    { text: "`see` #4 more", cursor: 8, suppressed: false },
    { text: "```c\n#4", cursor: 7, suppressed: true },
    { text: "- ```c\n  #4\n\nsee #4", cursor: 11, suppressed: true },
    { text: "- ```c\n  #4\n\nsee #4", cursor: 19, suppressed: false },
  ])("suppresses triggers inside code in $text", ({ text, cursor, suppressed }) => {
    const trigger = detectComposerMenuTrigger(text, cursor);
    expect(trigger === null).toBe(suppressed);
    if (!suppressed) expect(trigger).toMatchObject({ kind: "pull-request", query: "4" });
  });
});

describe("resolveComposerMenuSelection", () => {
  it("prefers the caret an insertion placed in the current draft text", () => {
    expect(
      resolveComposerMenuSelection({
        draftMessage: "hello @chip ",
        ownerKey: "draft-a",
        inserted: { start: 12, end: 12 },
        local: { ownerKey: "draft-a", start: 2, end: 2 },
      }),
    ).toEqual({ start: 12, end: 12 });
  });

  it("clamps the composer's own caret when the draft shrinks", () => {
    expect(
      resolveComposerMenuSelection({
        draftMessage: "hi",
        ownerKey: "draft-a",
        inserted: null,
        local: { ownerKey: "draft-a", start: 5, end: 9 },
      }),
    ).toEqual({ start: 2, end: 2 });
  });

  it("starts at the end of the draft after switching owners", () => {
    expect(
      resolveComposerMenuSelection({
        draftMessage: "other draft",
        ownerKey: "draft-b",
        inserted: null,
        local: { ownerKey: "draft-a", start: 1, end: 1 },
      }),
    ).toEqual({ start: 11, end: 11 });
  });
});

describe("resolveComposerMenuTrigger", () => {
  const draft = "/mod ab";
  const onCommand = detectComposerTrigger(draft, 4);
  const resolve = (previousTrigger: ReturnType<typeof detectComposerTrigger>, caret: number) =>
    resolveComposerMenuTrigger({
      previous: { ownerKey: "draft-a", draftMessage: draft, trigger: previousTrigger },
      ownerKey: "draft-a",
      draftMessage: draft,
      candidate: detectComposerTrigger(draft, caret),
    });

  it("does not open suggestions when only the caret moves onto a trigger", () => {
    expect(onCommand).not.toBeNull();
    expect(resolve(null, 4)).toBeNull();
  });

  it("keeps an open trigger while the caret moves within it and closes it when the caret leaves", () => {
    expect(resolve(onCommand, 2)).toMatchObject({ kind: "slash-command", rangeStart: 0 });
    expect(resolve(onCommand, draft.length)).toBeNull();
  });

  it.each([
    ["an edit", "draft-a", "/mo"],
    ["a new draft owner", "draft-b", draft],
  ])("opens the trigger at the caret after %s", (_, ownerKey, draftMessage) => {
    expect(
      resolveComposerMenuTrigger({
        previous: { ownerKey, draftMessage, trigger: null },
        ownerKey: "draft-a",
        draftMessage: draft,
        candidate: onCommand,
      }),
    ).toBe(onCommand);
  });
});

describe("mobile slash commands", () => {
  it("keeps a provider's native /plan", () => {
    const items = buildComposerSlashCommandItems({
      query: "pl",
      atMessageStart: true,
      hasThread: true,
      selectedProviderStatus: {
        driver: ProviderDriverKind.make("antigravity"),
        slashCommands: [{ name: "plan", description: "Plan with Antigravity" }],
      },
    });

    expect(items).toHaveLength(1);
    expect(items[0]?.type).toBe("provider-slash-command");
    const item = items[0];
    if (!item) throw new Error("Expected the native plan command");
    expect(
      resolveComposerCommandSelection({
        draftMessage: "/pl",
        trigger: { rangeStart: 0, rangeEnd: 3 },
        item,
      }),
    ).toEqual({ text: "/plan ", cursor: 6 });
  });

  it("offers Onicode's /clear in place of the provider's, only at the message start", () => {
    const claude = {
      driver: ProviderDriverKind.make("claudeAgent"),
      slashCommands: [{ name: "clear", description: "Clear conversation history" }],
    };
    const build = (
      offersFreshSession: boolean,
      atMessageStart = true,
      freshSessionSupported = true,
    ) =>
      buildComposerSlashCommandItems({
        query: "cle",
        atMessageStart,
        hasThread: true,
        offersFreshSession,
        freshSessionSupported,
        selectedProviderStatus: claude,
      }).map((item) => item.id);
    expect(build(true)).toEqual(["cmd:clear"]);
    // A question, approval or queued edit hides Onicode's /clear; the provider's stays hidden too.
    expect(build(false)).toEqual([]);
    expect(build(false, true, false)).toEqual(["pcmd:clear"]);
    expect(build(true, false)).toEqual([]);
  });

  it("opens Onicode's /context and /mcp views in place of the provider's text output", () => {
    const claude = {
      driver: ProviderDriverKind.make("claudeAgent"),
      slashCommands: [
        { name: "context", description: "Show context usage" },
        { name: "mcp", description: "Manage MCP servers" },
      ],
    };
    const build = (providerSessionViews?: ReadonlyArray<"context" | "mcp">) =>
      buildComposerSlashCommandItems({
        query: "",
        atMessageStart: true,
        hasThread: true,
        ...(providerSessionViews ? { providerSessionViews } : {}),
        selectedProviderStatus: claude,
      })
        .filter((item) => item.id !== "cmd:model")
        .map((item) => item.id);
    expect(build(["context", "mcp"])).toEqual(["cmd:context", "cmd:mcp"]);
    expect(build()).toEqual(["pcmd:context", "pcmd:mcp"]);
  });
});

describe("mobile model mentions", () => {
  const provider = (
    instanceId: string,
    overrides: Partial<ServerProvider> = {},
  ): ServerProvider => ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  });
  const option = (key: string, overrides: Partial<ModelOption> = {}): ModelOption => {
    const [instanceId = "", model = ""] = key.split(":");
    return {
      key,
      label: "GPT-6.1",
      subtitle: "",
      providerKey: instanceId,
      providerLabel: "Traex",
      providerDriver: "codex",
      isDefault: false,
      isLegacy: false,
      capabilities: null,
      selection: { instanceId: ProviderInstanceId.make(instanceId), model },
      ...overrides,
    };
  };

  it("offers current, visible models labelled with their provider", () => {
    const items = buildComposerModelItems(
      [
        option("traex:gpt-6.1"),
        option("opencode:traex/gpt-6.1", {
          subtitle: "Traex",
          providerLabel: "OpenCode",
          providerDriver: "opencode",
        }),
        option("hidden:gpt-6.1", { isHidden: true }),
        option("gone:gpt-6.1", { isUnavailable: true }),
        option("old:gpt-5", { label: "GPT-5", isLegacy: true }),
      ],
      "gpt",
      ["traex", "opencode", "hidden", "gone", "old"].map((id) => provider(id)),
    );
    expect(items.map((item) => [item.id, item.description]).toSorted()).toEqual([
      ["model:opencode:traex/gpt-6.1", "OpenCode · Traex"],
      ["model:traex:gpt-6.1", "Traex"],
    ]);
  });

  it.each([
    ["missing", []],
    ["not installed", [provider("traex", { installed: false })]],
    ["signed out", [provider("traex", { auth: { status: "unauthenticated" } })]],
    ["not ready", [provider("traex", { status: "error" })]],
    ["unavailable", [provider("traex", { availability: "unavailable" })]],
  ] as const)("does not suggest a preserved selection whose provider is %s", (_, providers) => {
    expect(buildComposerModelItems([option("traex:gpt-6.1")], "gpt", providers)).toEqual([]);
  });

  it("suggests the models a provider kept after a failed check", () => {
    const retained = provider("traex", { status: "error", modelsRetained: true });
    expect(
      buildComposerModelItems([option("traex:gpt-6.1")], "gpt", [retained]).map((item) => item.id),
    ).toEqual(["model:traex:gpt-6.1"]);
  });
});
